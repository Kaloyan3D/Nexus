'use strict'

/**
 * `nexus nova …` — the public Nova command contract `nexus.nova-cli/1` (NX-04, owner decision D4).
 *
 * Every command talks to the ONE authoritative host Controller of this installation over the authenticated local IPC transport (ipc.cjs: private
 * Unix socket, per-generation capability, mutual HMAC handshake) and calls the shared Task API — the same operations the GUI uses. Nothing is routed
 * around the Controller; no worker or reviewer can reach it (the sandbox denies sockets and the capability file lies under the protected data root).
 *
 *   nexus nova submit --workspace <dir> (--prompt <text> | --prompt-file <file.md> | --stdin)
 *                     [--kind feature|standalone|continue|finalize] [--conversation <id>] [--idempotency-key <key>]
 *   nexus nova status <feature-id>
 *   nexus nova events <feature-id> [--since <cursor>] [--follow [--timeout <duration>]]
 *   nexus nova result <feature-id>
 *   nexus nova cancel <feature-id> [--task <task-id>]
 *   nexus nova gate <feature-id>
 *   nexus nova decide <feature-id> --gate <gate-id> --decision-file <file.json> [--idempotency-key <key>]
 *   nexus nova resume <feature-id>
 *   nexus nova enable | disable | config check        (local, owner only; enable is interactive)
 *
 * Output: with --json (or when stdout is not a terminal) ONE JSON document `{ contract, ok, requestId, data | error }` per command; `events --follow`
 * prints one document per batch of new events (newline-delimited) and a last one with `final: true`.
 * Exit codes: 0 ok, 2 usage/input, 3 host unavailable, 4 refused/forbidden, 5 rejected/failed, 6 incomplete/held/cancelled, 8 internal.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const CONTRACT = 'nexus.nova-cli/1'
const FEATURE_ID = /^ft_[0-9a-f]{12,40}$/
const NOVA_TASK_ID = /^nv_[0-9a-f]{32}$/
const KEY = /^[A-Za-z0-9._:-]{1,100}$/
const CONVERSATION = /^[A-Za-z0-9._:-]{1,200}$/
const GATE_ID = /^[A-Za-z0-9._:-]{1,128}$/
const KINDS = Object.freeze(['feature', 'standalone', 'continue', 'finalize'])
const MAX_DECISION_BYTES = 64 * 1024
const EXIT = Object.freeze({ ok: 0, usage: 2, host: 3, refused: 4, rejected: 5, incomplete: 6, internal: 8 })
const CODE_EXIT = Object.freeze({
  USAGE: 2, PROMPT_UNREADABLE: 2, PROMPT_INVALID_UTF8: 2, PROMPT_LIMIT: 2, WORKSPACE_INVALID: 2, DECISION_UNREADABLE: 2,
  HOST_UNAVAILABLE: 3, HOST_NOT_READY: 3, HOST_IDENTITY_MISMATCH: 3, PROTOCOL_UNSUPPORTED: 3, HOST_DRAINING: 3,
  AUTH_REQUIRED: 4, FORBIDDEN: 4, NOT_FOUND: 4, REQUIRED_CAPABILITY_UNAVAILABLE: 4, IDEMPOTENCY_CONFLICT: 4, STALE_ACTION: 4, WORKSPACE_NOT_REGISTERED: 4,
  NOT_INTERACTIVE: 4, DEVELOPMENT_ACTIVATION_REQUESTED: 4, HOST_BINDING_UNAVAILABLE: 4, CONFIG_INVALID: 4, OPERATOR_PRESENCE_REFUSED: 4, NOT_CONFIRMED: 4,
  SUBMISSION_REJECTED: 5, BUDGET_EXCEEDED: 5, STRATEGY_REFUSED: 5,
  INCOMPLETE: 6, HELD: 6,
  INTERNAL: 8, STORAGE_UNAVAILABLE: 8,
})
// the lifecycle phase a result ends in -> exit code
const PHASE_EXIT = Object.freeze({ accepted: 0, rejected: 5, failed: 5, 'integrity-error': 8 })
const exitFor = (code) => (Object.prototype.hasOwnProperty.call(CODE_EXIT, code) ? CODE_EXIT[code] : EXIT.refused)
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex')

class NovaCliError extends Error { constructor(code, message, details) { super(message); this.code = code; this.details = details } }

/** Human renderings (the JSON document is the contract; these are conveniences). */
const human = {
  submit: (d) => `feature ${d.featureId || '?'}${d.submissionId ? ' · submission ' + d.submissionId : ''}${d.replayed ? ' (same submission as before)' : ''}`,
  status: (d) => [`feature ${d.featureId} · ${d.phase}${d.featurePhase && d.featurePhase !== 'none' ? ' · feature ' + d.featurePhase : ''}`, ...(d.submissions || []).map((s) => `  ${s.submissionId}\t${s.taskId || '-'}\t${s.taskPhase}\t${s.phase}`)].join('\n'),
  events: (d) => (d.events || []).map((e) => `${e.seq ?? ''}\t${e.at || ''}\t${e.kind || e.type || ''}\t${e.summary || ''}`).join('\n') || '(no new events)',
  result: (d) => `feature ${d.featureId} · ${d.phase}${d.completion && d.completion.complete !== undefined ? ' · complete: ' + d.completion.complete : ''} · findings ${(d.findings || []).length}${(d.residualFindings || []).length ? ' · accepted with ' + d.residualFindings.length + ' known finding(s): ' + d.residualFindings.map((f) => f.severity + ' ' + f.title).join('; ') : ''}${d.finished ? ' · finished' + (d.finished.cause === 'SENTRY_REPAIR_LIMITS' ? ' at the QA repair limits' : '') + ' with ' + d.finished.openFindings.length + ' open finding(s) still to do (not accepted; send a follow-up request to fix them)' : ''}`,
  cancel: (d) => `task ${d.taskId} · ${d.state || d.outcome || 'cancellation requested'}`,
  gate: (d) => (d && d.gateId ? `gate ${d.gateId} · ${(d.findings || d.items || []).length} item(s) waiting for the operator` : 'no operator gate is open'),
  decide: (d) => `gate decided${d && d.replayed ? ' (same decision as before)' : ''}`,
  resume: (d) => `feature ${d.featureId || ''} resumed`,
}

function envelope(requestId, response) {
  return response.ok ? { contract: CONTRACT, ok: true, requestId, data: response.data } : { contract: CONTRACT, ok: false, requestId, error: { code: response.error.code, message: response.error.message, retryable: Boolean(response.error.retryable), ...(response.error.details ? { details: response.error.details } : {}) } }
}

/**
 * @param {string[]} rest  positional arguments after `nova`
 * @param {object} flags   parsed flags
 * @param {object} io      the CLI io (stdout, stderr, cwd, installRoot, dataRoot, readStdin, isTTY, ask)
 * @param {{ call: Function, readPromptBytes: Function, validateWorkspace: Function, parseDuration: Function, json: boolean, requestId: string }} h
 */
async function runNova(rest, flags, io, h) {
  const json = h.json || io.isTTY === false
  const { requestId } = h
  const out = (env, render) => { if (json) io.stdout(JSON.stringify(env) + '\n'); else if (env.ok) io.stdout(render(env.data) + '\n'); else io.stderr(`nexus: ${env.error.code}: ${env.error.message}\n`) }
  const finish = (response, render, okExit = EXIT.ok) => { const env = envelope(requestId, response); out(env, render); return response.ok ? okExit : exitFor(response.error.code) }
  const sub = rest[0]
  const feature = () => { if (rest.length !== 2 || !FEATURE_ID.test(rest[1])) throw new NovaCliError('USAGE', 'a single feature id (ft_<hex>) is required'); return rest[1] }
  const only = (allowed) => { for (const k of Object.keys(flags)) if (k !== '--json' && !allowed.includes(k)) throw new NovaCliError('USAGE', `${k} does not apply to nova ${sub}`) }
  try {
    if (sub === 'submit') {
      only(['--workspace', '--prompt', '--prompt-file', '--stdin', '--kind', '--conversation', '--idempotency-key'])
      if (rest.length !== 1) throw new NovaCliError('USAGE', 'nova submit takes flags only')
      const workspace = h.validateWorkspace(flags['--workspace'], io)
      const prompt = h.readPromptBytes(flags, io)
      const kind = flags['--kind']; if (kind !== undefined && !KINDS.includes(kind)) throw new NovaCliError('USAGE', '--kind must be one of ' + KINDS.join(', '))
      const conversation = flags['--conversation']; if (conversation !== undefined && !CONVERSATION.test(conversation)) throw new NovaCliError('USAGE', '--conversation must be 1-200 characters of [A-Za-z0-9._:-]')
      const key = flags['--idempotency-key'] !== undefined ? flags['--idempotency-key'] : 'cli-' + sha([workspace, prompt.text, conversation || '', kind || ''].join('\0')).slice(0, 40)
      if (!KEY.test(key)) throw new NovaCliError('USAGE', '--idempotency-key must be 1-100 characters of [A-Za-z0-9._:-]')
      const response = await h.call(io, 'novaLifecycleStart', { idempotencyKey: key, workspace, prompt: prompt.text, ...(conversation ? { conversationId: conversation } : {}), ...(kind ? { workKind: kind } : {}) })
      if (response.ok) response.data = { ...response.data, idempotencyKey: key, promptDigest: prompt.digest }
      return finish(response, human.submit)
    }
    if (sub === 'status') { only([]); const featureId = feature(); return finish(await h.call(io, 'novaLifecycleStatus', { featureId }), human.status) }
    if (sub === 'gate') { only([]); const featureId = feature(); return finish(await h.call(io, 'novaGate', { featureId }), human.gate) }
    if (sub === 'resume') { only([]); const featureId = feature(); return finish(await h.call(io, 'novaLifecycleResume', { featureId }), human.resume) }
    if (sub === 'result') {
      only([])
      const featureId = feature()
      const status = await h.call(io, 'novaLifecycleStatus', { featureId })
      if (!status.ok) return finish(status, human.result)
      const findings = await h.call(io, 'novaFindings', { featureId })
      const data = { featureId, phase: status.data.phase, featurePhase: status.data.featurePhase, acceptance: status.data.acceptance || null, residualFindings: status.data.residualFindings || [], finished: status.data.decision && status.data.decision.outcome === 'finished-open' ? { cause: status.data.decision.cause || null, planVerified: status.data.decision.planVerified === true, openFindings: status.data.decision.openFindings || [] } : null, completion: status.data.completion || null, submissions: status.data.submissions || [], findings: findings.ok ? (findings.data.findings || findings.data.items || []) : [], ...(findings.ok ? {} : { findingsUnavailable: findings.error.code }) }
      const exit = Object.prototype.hasOwnProperty.call(PHASE_EXIT, data.phase) ? PHASE_EXIT[data.phase] : EXIT.incomplete
      return finish({ ok: true, data }, human.result, exit)
    }
    if (sub === 'events') {
      only(['--since', '--follow', '--timeout'])
      const featureId = feature()
      // the cursor is the opaque token a previous `events` call printed (data.cursor): the per-source sequence numbers of the Controller's records
      let after = flags['--since'] !== undefined ? decodeCursor(flags['--since']) : undefined
      const page = async () => { const r = await h.call(io, 'novaTimeline', { featureId, ...(after ? { after } : {}) }); if (r.ok) r.data = { featureId, events: r.data.events || [], stages: r.data.stages, summary: r.data.summary, cursor: encodeCursor(r.data.cursor) }; return r }
      if (!flags['--follow']) { if (flags['--timeout'] !== undefined) throw new NovaCliError('USAGE', '--timeout needs --follow'); return finish(await page(), human.events) }
      const deadline = Date.now() + (flags['--timeout'] !== undefined ? h.parseDuration(flags['--timeout']) : 30 * 60 * 1000)
      for (;;) {
        const r = await page()
        if (!r.ok) return finish(r, human.events)
        if (r.data.events.length) out(envelope(requestId, r), human.events)
        after = decodeCursor(r.data.cursor)
        const st = await h.call(io, 'novaLifecycleStatus', { featureId })
        const phase = st.ok ? st.data.phase : null
        const terminal = phase && (Object.prototype.hasOwnProperty.call(PHASE_EXIT, phase) || ['waiting-operator', 'held', 'blocked', 'task-accepted'].includes(phase))
        if (terminal || Date.now() >= deadline) {
          out(envelope(requestId, { ok: true, data: { featureId, final: true, phase, timedOut: !terminal, cursor: r.data.cursor } }), (d) => `feature ${d.featureId} · ${d.phase}${d.timedOut ? ' (still running; follow again with --since ' + d.cursor + ')' : ''}`)
          return terminal && Object.prototype.hasOwnProperty.call(PHASE_EXIT, phase) ? PHASE_EXIT[phase] : EXIT.incomplete
        }
        await new Promise((resolve) => setTimeout(resolve, io.pollMs || 2000))
      }
    }
    if (sub === 'cancel') {
      only(['--task'])
      const featureId = feature()
      let taskId = flags['--task']
      if (taskId !== undefined && !NOVA_TASK_ID.test(taskId)) throw new NovaCliError('USAGE', '--task must be a Nova task id (nv_<32 hex>)')
      const st = await h.call(io, 'novaLifecycleStatus', { featureId })
      if (!st.ok) return finish(st, human.cancel)
      const subs = st.data.submissions || []
      if (taskId === undefined) { const open = [...subs].reverse().find((s) => s.taskId && !['accepted', 'failed'].includes(s.taskPhase)); taskId = open && (open.recovery && open.recovery.taskId || open.taskId) }
      else if (!subs.some((s) => s.taskId === taskId || (s.recovery && s.recovery.taskId === taskId))) throw new NovaCliError('NOT_FOUND', 'the task does not belong to this feature')
      if (!taskId) return finish({ ok: false, error: { code: 'NOT_FOUND', message: 'the feature has no running task to cancel' } }, human.cancel)
      const task = await h.call(io, 'getStatus', { taskId })
      if (!task.ok) return finish(task, human.cancel)
      const r = await h.call(io, 'novaCancel', { taskId, expectedRevision: String(task.data.revision) })
      // confirmed or held, never assumed: a held cancellation is reported as incomplete
      return finish(r, human.cancel, r.ok && r.data && r.data.state === 'held' ? EXIT.incomplete : EXIT.ok)
    }
    if (sub === 'decide') {
      only(['--gate', '--decision-file', '--idempotency-key'])
      const featureId = feature()
      const gateId = flags['--gate']; if (typeof gateId !== 'string' || !GATE_ID.test(gateId)) throw new NovaCliError('USAGE', '--gate <gate-id> is required')
      const text = readDecisionFile(flags['--decision-file'], io)
      let decisions; try { decisions = JSON.parse(text) } catch { throw new NovaCliError('DECISION_UNREADABLE', 'the decision file is not JSON') }
      if (decisions && !Array.isArray(decisions) && Array.isArray(decisions.decisions)) decisions = decisions.decisions
      if (!Array.isArray(decisions) || !decisions.length) throw new NovaCliError('DECISION_UNREADABLE', 'the decision file must hold a non-empty array of decisions')
      const key = flags['--idempotency-key'] !== undefined ? flags['--idempotency-key'] : 'cli-' + sha([featureId, gateId, text].join('\0')).slice(0, 40)
      if (!KEY.test(key)) throw new NovaCliError('USAGE', '--idempotency-key must be 1-100 characters of [A-Za-z0-9._:-]')
      // the host asks the operator to confirm in person (operator presence) before it records anything
      return finish(await h.call(io, 'novaDecide', { featureId, gateId, idempotencyKey: key, decisions }), human.decide)
    }
    if (sub === 'enable' || sub === 'disable' || sub === 'config') return await localProduction(sub, rest, flags, io, requestId, json, out)
    throw new NovaCliError('USAGE', 'expected: nexus nova submit|status|events|result|cancel|gate|decide|resume|enable|disable|config check')
  } catch (error) {
    const code = error && error.code && typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'INTERNAL'
    const message = error && error.code ? String(error.message) : 'internal error'
    out({ contract: CONTRACT, ok: false, requestId, error: { code, message, retryable: code === 'HOST_UNAVAILABLE' || code === 'HOST_NOT_READY' || code === 'HOST_DRAINING', ...(error && error.details ? { details: error.details } : {}) } })
    return code in CODE_EXIT ? CODE_EXIT[code] : EXIT.internal
  }
}

const encodeCursor = (c) => Buffer.from(JSON.stringify(c || {}), 'utf8').toString('base64url')
function decodeCursor(token) {
  let c; try { c = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8')) } catch { c = null }
  if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.values(c).every((v) => Number.isSafeInteger(v) && v >= 0)) throw new NovaCliError('USAGE', '--since must be a cursor printed by a previous nova events call')
  return c
}

function readDecisionFile(value, io) {
  if (typeof value !== 'string' || value === '') throw new NovaCliError('USAGE', '--decision-file <file.json> is required')
  const file = path.resolve(io.cwd, value)
  let st; try { st = fs.lstatSync(file) } catch { throw new NovaCliError('DECISION_UNREADABLE', 'the decision file is not readable') }
  if (!st.isFile() || st.isSymbolicLink()) throw new NovaCliError('DECISION_UNREADABLE', 'the decision file must be a regular file')
  if (st.size > MAX_DECISION_BYTES) throw new NovaCliError('DECISION_UNREADABLE', 'the decision file exceeds 64 KiB')
  return fs.readFileSync(file, 'utf8')
}

/** enable / disable / config check: local owner actions on this installation's production record (no IPC; the host reads the record at its next start). */
async function localProduction(sub, rest, flags, io, requestId, json, out) {
  const P = require(path.join(io.installRoot, 'config', 'nexus', 'nova-production-activation.cjs'))
  for (const k of Object.keys(flags)) if (k !== '--json') throw new NovaCliError('USAGE', `${k} does not apply to nova ${sub}`)
  const done = (data, render) => { out({ contract: CONTRACT, ok: true, requestId, data }, render); return EXIT.ok }
  if (sub === 'config') {
    if (rest.length !== 2 || rest[1] !== 'check') throw new NovaCliError('USAGE', 'expected: nexus nova config check')
    const r = P.readProductionConfig({ dataRoot: io.dataRoot, installRoot: io.installRoot })
    if (!r.ok) throw new NovaCliError('CONFIG_INVALID', r.reason, { problems: r.problems })
    return done({ valid: true, configDigest: r.digest.slice(0, 16), strategies: r.config.strategies, checks: Object.keys(r.config.checks), lifecycleChecks: r.config.lifecycleChecks, budget: r.config.budget }, (d) => `production configuration valid · ${d.configDigest} · strategies ${d.strategies.join(', ')} · checks ${d.checks.join(', ')}`)
  }
  if (rest.length !== 1) throw new NovaCliError('USAGE', `nova ${sub} takes no arguments`)
  if (sub === 'disable') { const r = P.disableProduction({ dataRoot: io.dataRoot }); if (!r.ok) throw new NovaCliError(r.code, r.message); return done(r.data, (d) => (d.wasEnabled ? 'production Nova disabled; restart the host to apply' : 'production Nova was not enabled')) }
  // enable: an interactive action of the local owner; the configuration is shown and the owner types the confirmation
  if (io.isTTY !== true || typeof io.ask !== 'function') throw new NovaCliError('NOT_INTERACTIVE', 'nexus nova enable is interactive: run it in a terminal as the installation owner')
  const cfg = P.readProductionConfig({ dataRoot: io.dataRoot, installRoot: io.installRoot })
  if (!cfg.ok) throw new NovaCliError('CONFIG_INVALID', cfg.reason, { problems: cfg.problems })
  const b = cfg.config.budget
  io.stderr(['Enable production Nexus Nova for this installation:', `  configuration ${cfg.digest.slice(0, 16)}`, `  strategies    ${cfg.config.strategies.join(', ')}`, `  checks        ${Object.keys(cfg.config.checks).join(', ')} (lifecycle: ${cfg.config.lifecycleChecks.join(', ')})`,
    `  task budget   ${b.task.requests} requests, ${b.task.tokens} tokens (approved ${b.approvedAt})`, `  Sentry        desktop connector`, 'Real inference will run on the configured providers once the host restarts.', ''].join('\n'))
  const answer = String(await io.ask('Type "enable production" to confirm: ') || '').trim()
  if (answer !== 'enable production') throw new NovaCliError('NOT_CONFIRMED', 'not confirmed; nothing was changed')
  const r = P.enableProduction({ installRoot: io.installRoot, dataRoot: io.dataRoot, interactive: true })
  if (!r.ok) throw new NovaCliError(r.code, r.message, r.problems ? { problems: r.problems } : undefined)
  return done(r.data, (d) => `production Nova enabled (${d.configDigest}); restart the host to apply`)
}

module.exports = { runNova, CONTRACT, CODE_EXIT, EXIT, PHASE_EXIT, NovaCliError }

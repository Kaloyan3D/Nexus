'use strict'

/**
 * nexus/nova-complex — Nova Complex: one ORCHESTRATOR plus one primary WORKER (roadmap P5, first package).
 *
 * Nova Complex reuses what Nova Simple already proved and adds only the coordination layer:
 *   worker ........ the existing EMv2 Muse session (Nova Simple adapter: bound session, per-request N02 admission,
 *                   default-deny tool surface, OS-confined shell). Not a second coding harness.
 *   orchestrator .. a Controller-side planner, NOT a DSH agent and NOT a continuously running model. It makes a few
 *                   bounded, N02-admitted model calls at MEANINGFUL DECISION POINTS only:
 *                     1. plan       once, before the worker starts
 *                     2. assess     when the worker's turn ENDS (never while it executes): ready / continue / abort
 *                   It has no tools, no workspace access and no write path to the journal: its output is JSON that the
 *                   Controller validates strictly and records as trusted Controller observations.
 *   everything else is unchanged: one authoritative N01 task, separate agent identities and budget scopes (child scopes
 *   carved from the controller root), every model call needs an N02 permit, N03 captures the candidate and verifies it
 *   with deterministic checks and an independent reviewer, N04 completes. The orchestrator cannot forge worker evidence
 *   and the worker cannot approve itself; an orchestrator "ready" only lets the Controller START verification.
 *
 * COST DISCIPLINE. Orchestrator calls are bounded by (1 + maxRounds) and by its own N02 budget scope, tracked separately
 * from the worker's. The plan is persisted as evidence BEFORE the worker intent exists, so a re-run after a crash reuses it
 * (no second planning call) and never restarts an uncertain worker session (an `agent-session` effect without an outcome
 * is held by N01 recovery).
 *
 * FAIL CLOSED. An orchestrator reply that is not valid JSON of the expected schema, was truncated, or came from a refused/
 * failed call never becomes a plan or a "ready": the run stops with a typed error. An ambiguous orchestrator call settles
 * uncertain (N02) and holds the task; nothing is retried.
 *
 * Provider/model choice is not made here: routes come from the provider-neutral role registry (model-roles).
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./contracts.cjs')
const snapshots = require('./snapshot.cjs')
const { createModelCallAdapter } = require('./model-call-adapter.cjs')

const INTERNAL = { kind: 'internal' }
const STRATEGY = 'complex'
const PLAN_KIND = 'orchestration-plan'
const DECISION_KIND = 'orchestration-decision'
const READY_DECISIONS = new Set(['ready', 'round-limit'])
const LIMITS = Object.freeze({ summary: 600, steps: 8, stepTitle: 120, stepDetail: 400, acceptance: 8, acceptanceItem: 200, risks: 5, riskItem: 200, brief: 2400, reason: 300, guidance: 1200, digestChars: 6000, fileExcerpt: 1200, files: 6, workerReported: 2500 })
const EXCLUDED_TOP = new Set(['.git', '.ai-harness', 'node_modules'])

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const text = (v, max) => String(v === undefined || v === null ? '' : v).slice(0, max)

// ── strict schemas (pure) ────────────────────────────────────────────────────────────────────────────────────────────
function extractJson(source) {
  const s = String(source || '')
  const a = s.indexOf('{'); const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return { error: 'no-json-object' }
  try { const doc = JSON.parse(s.slice(a, b + 1)); return doc && typeof doc === 'object' && !Array.isArray(doc) ? { doc } : { error: 'not-an-object' } } catch { return { error: 'unparseable-json' } }
}

/** The orchestrator's plan. Anything off-schema is refused, never coerced into a plan. */
function parsePlan(reply) {
  const { doc, error } = extractJson(reply); if (error) return { ok: false, reason: error }
  if (typeof doc.workerBrief !== 'string' || doc.workerBrief.trim() === '') return { ok: false, reason: 'worker-brief-missing' }
  if (typeof doc.summary !== 'string' || doc.summary.trim() === '') return { ok: false, reason: 'summary-missing' }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0 || doc.steps.length > LIMITS.steps) return { ok: false, reason: 'steps-invalid' }
  const steps = []
  for (const [i, step] of doc.steps.entries()) {
    if (!step || typeof step.title !== 'string' || step.title.trim() === '') return { ok: false, reason: 'step-title-missing' }
    steps.push({ id: text(step.id === undefined ? 's' + (i + 1) : step.id, 16), title: text(step.title, LIMITS.stepTitle), detail: text(step.detail, LIMITS.stepDetail) })
  }
  const list = (value, max, item) => (Array.isArray(value) ? value.slice(0, max).map((x) => text(x, item)) : [])
  return { ok: true, plan: { summary: text(doc.summary, LIMITS.summary), steps, acceptance: list(doc.acceptance, LIMITS.acceptance, LIMITS.acceptanceItem), risks: list(doc.risks, LIMITS.risks, LIMITS.riskItem), workerBrief: text(doc.workerBrief, LIMITS.brief) } }
}

/** The orchestrator's readiness decision at a turn end. `continue` needs guidance; unknown decisions are refused. */
function parseDecision(reply) {
  const { doc, error } = extractJson(reply); if (error) return { ok: false, reason: error }
  if (!['ready', 'continue', 'abort'].includes(doc.decision)) return { ok: false, reason: 'decision-missing-or-unknown' }
  const guidance = text(doc.guidance, LIMITS.guidance)
  if (doc.decision === 'continue' && guidance.trim() === '') return { ok: false, reason: 'continue-without-guidance' }
  return { ok: true, decision: { decision: doc.decision, reason: text(doc.reason, LIMITS.reason), guidance: doc.decision === 'continue' ? guidance : '' } }
}

// ── bounded views the orchestrator may see (Controller-built; the worker cannot author them) ─────────────────────────
function listTree(root) {
  const out = new Map()
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (!rel && EXCLUDED_TOP.has(entry.name)) continue
      const r = rel ? rel + '/' + entry.name : entry.name
      const full = path.join(root, r)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) walk(r)
      else if (st.isFile()) out.set(r, { size: st.size, hash: sha256(fs.readFileSync(full)) })
    }
  }
  walk('')
  return out
}
function diffTrees(before, after) {
  const changed = []
  for (const [p, v] of after) { const b = before.get(p); if (!b) changed.push({ path: p, status: 'added', size: v.size }); else if (b.hash !== v.hash) changed.push({ path: p, status: 'modified', size: v.size }) }
  for (const p of before.keys()) if (!after.has(p)) changed.push({ path: p, status: 'deleted', size: 0 })
  return changed.sort((a, b) => a.path.localeCompare(b.path))
}
function workspaceSummary(root) {
  const tree = listTree(root); const names = [...tree.entries()].slice(0, 60).map(([p, v]) => p + ' (' + v.size + ' bytes)')
  let readme = ''
  for (const name of ['README.md', 'readme.md']) { try { readme = fs.readFileSync(path.join(root, name), 'utf8').slice(0, 1500); break } catch { /* none */ } }
  return { files: names, fileCount: tree.size, readme }
}
/**
 * What the worker did, as the orchestrator may see it. Two kinds of fact, never mixed:
 *   controllerObserved  built by the Controller from the N01 journal and the workspace: changed files (with short excerpts) and the
 *                       shell commands the worker ran with their recorded outcome. The worker cannot forge these.
 *   workerReported      optional, supplied by the trusted host composition from the worker's own session (tool names, command
 *                       previews, last message). These are the worker's CLAIMS: bounded, labelled, and only ever an input to a
 *                       decision that can do nothing more than let verification start.
 */
function shellFacts(view) {
  const commands = (view && Array.isArray(view.effects) ? view.effects : []).filter((e) => e.kind === 'shell-command')
  const result = (e) => (e.outcome && e.outcome.result) || {}
  return { ran: commands.length, succeeded: commands.filter((e) => e.state === 'succeeded' && !result(e).isError).length, reportedError: commands.filter((e) => e.state === 'succeeded' && result(e).isError).length, failedOrHeld: commands.filter((e) => e.state !== 'succeeded' && e.state !== 'intended').length, last: commands.length ? (commands[commands.length - 1].state === 'succeeded' ? (result(commands[commands.length - 1]).isError ? 'ended-with-error' : 'ok') : commands[commands.length - 1].state) : null }
}
async function progressDigest({ root, baseline, ports, sessionId, view }) {
  const changed = diffTrees(baseline, listTree(root))
  const excerpts = changed.filter((c) => c.status !== 'deleted').slice(0, LIMITS.files).map((c) => { let body = ''; try { body = fs.readFileSync(path.join(root, c.path), 'utf8').slice(0, LIMITS.fileExcerpt) } catch { body = '(unreadable)' } return { path: c.path, status: c.status, excerpt: body } })
  let workerReported = null
  if (ports && typeof ports.progressDigest === 'function') { try { workerReported = boundedValue(await ports.progressDigest(sessionId), LIMITS.workerReported) } catch { workerReported = null } }
  // key order matters: the prompt clips the serialized digest, so the small decisive facts come first and the bulky excerpts last
  return { controllerObserved: { changedFiles: changed.map((c) => c.status + ' ' + c.path), shellCommands: shellFacts(view) }, workerReported: workerReported === null ? null : { note: 'the worker\'s own claims; unverified', ...workerReported }, fileExcerpts: { note: 'read by the Controller from the workspace (reliable), clipped', files: excerpts } }
}
/** Bounded, JSON-safe copy of host-supplied detail: strings clipped, arrays and key counts capped, depth limited, then shrunk until it fits `max`. */
function boundedValue(value, max) {
  const clip = (v, depth, str, arr) => {
    if (typeof v === 'string') return v.slice(0, str)
    if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v
    if (depth >= 3) return null
    if (Array.isArray(v)) return v.slice(0, arr).map((x) => clip(x, depth + 1, str, arr))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 20).map(([k, x]) => [String(k).slice(0, 40), clip(x, depth + 1, str, arr)]))
    return null
  }
  if (!v0(value)) return null
  for (const [str, arr] of [[400, 40], [200, 20], [120, 10], [80, 5], [40, 3]]) { const out = clip(value, 0, str, arr); if (JSON.stringify(out).length <= max) return out }
  return { truncated: true }
  function v0(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v) }
}

// ── prompts (pure) ──────────────────────────────────────────────────────────────────────────────────────────────────
function planPrompt({ objective, summary }) {
  return [
    'You are the ORCHESTRATOR of a two-agent coding team. A separate WORKER agent (with file and shell tools) will implement the task; you plan and supervise, you do not write code.',
    'Reply with ONE JSON object and nothing else:',
    '{"summary":"<one paragraph>","steps":[{"id":"s1","title":"<short>","detail":"<optional>"}],"acceptance":["<observable criterion>"],"risks":["<risk>"],"workerBrief":"<the complete instruction for the worker: what to inspect, what to change, how to test, how to know it is done>"}',
    'Keep it short: at most ' + LIMITS.steps + ' steps. The worker brief must be self-contained and must tell the worker to run the project tests and fix failures.',
    'OBJECTIVE:\n' + objective,
    'WORKSPACE (' + summary.fileCount + ' files):\n' + summary.files.join('\n') + (summary.readme ? '\nREADME:\n' + summary.readme : ''),
  ].join('\n\n')
}
function workerPrompt({ objective, plan }) {
  return ['OBJECTIVE:\n' + objective, 'PLAN (from your orchestrator):\n' + plan.steps.map((s) => '- ' + s.title + (s.detail ? ': ' + s.detail : '')).join('\n'), plan.acceptance.length ? 'ACCEPTANCE:\n' + plan.acceptance.map((a) => '- ' + a).join('\n') : '', 'INSTRUCTIONS:\n' + plan.workerBrief].filter(Boolean).join('\n\n')
}
function assessPrompt({ objective, plan, round, maxRounds, digest }) {
  const body = JSON.stringify(digest, null, 1).slice(0, LIMITS.digestChars)
  return [
    'You are the ORCHESTRATOR. The worker has just finished a turn. Decide whether its candidate is ready for INDEPENDENT verification (deterministic checks and an independent reviewer will judge it; you are not the judge).',
    'Reply with ONE JSON object and nothing else: {"decision":"ready"|"continue"|"abort","reason":"<one sentence>","guidance":"<what the worker must do next; required for continue>"}',
    'Use "ready" if the objective appears implemented and the worker ran its tests (the controller-observed shell commands show whether it ran any). Use "continue" only for a concrete, fixable gap (round ' + round + ' of at most ' + maxRounds + '). Use "abort" only if the objective cannot be met.',
    'OBJECTIVE:\n' + objective, 'PLAN SUMMARY:\n' + plan.summary, 'WORKER PROGRESS (bounded). `controllerObserved` is built by the Controller from its journal and the workspace and is reliable (it lists the shell commands the worker ran and whether each ended in error). `workerReported`, when present, is the worker\'s own claim and may be wrong.\n' + body,
  ].join('\n\n')
}

/**
 * @param {object} options
 * @param {{route:(role:string)=>{provider:string,model:string}}} options.roles provider-neutral role routing
 * @param {{call:Function}} options.transport provider transport for orchestrator calls (same trusted transport as the reviewer)
 * @param {number} [options.maxRounds] assessments per run (default 2; bounded)
 * @param {number} [options.callOutputTokens] output cap per orchestrator call (default 8192: a reasoning model can spend 4096 on reasoning alone and return no text)
 */
function createNovaComplex(options) {
  const { roles, transport } = options
  const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds >= 1 && options.maxRounds <= 4 ? options.maxRounds : 2
  const callOutputTokens = options.callOutputTokens || 8192
  if (!roles || typeof roles.route !== 'function') throw new Error('Nova Complex needs a role registry')
  if (!transport || typeof transport.call !== 'function') throw new Error('Nova Complex needs a provider transport for the orchestrator')
  const stats = { orchestratorCalls: 0, plans: 0, assessments: 0, continuations: 0, abstentions: 0 }
  let adapter = null

  /** One N02-admitted orchestrator model call. Never throws; never retries; refusals make no provider contact. */
  async function orchestratorCall(host, view, attempt, kind, input) {
    const parts = host.parts()
    const budget = view.budgets.find((b) => b.ownerAgentId === host.agents.orchestrator.agentId)
    if (!budget) return { ok: false, code: 'BUDGET_INVALID', message: 'The task has no orchestrator budget scope.' }
    const route = roles.route('orchestrator')
    if (!adapter) adapter = createModelCallAdapter({ admission: parts.admission, transport })
    const ordinal = parts.admission.status(INTERNAL, view.taskId).operations.filter((o) => o.agentId === host.agents.orchestrator.agentId).length
    const decision = parts.admission.admit(INTERNAL, {
      taskId: view.taskId, attemptId: attempt.attemptId, expectedRevision: view.revision,
      idempotencyKey: 'oc-' + sha256(view.taskId + ':' + attempt.attemptId + ':' + kind + ':' + ordinal).slice(0, 40),
      principalId: view.principalId, agent: { agentId: host.agents.orchestrator.agentId, role: 'orchestrator' }, budgetId: budget.budgetId, operation: 'model-call',
      provider: route.provider, model: route.model, workspaceId: view.workspace.id, expected: { inputTokensUpperBound: Math.ceil(Buffer.byteLength(input) / 2) + 64, maxOutputTokens: callOutputTokens },
    })
    if (decision.decision !== 'admitted') return { ok: false, code: 'ORCHESTRATOR_REFUSED', message: 'Admission refused the orchestrator call before any provider contact.', details: { decision: decision.decision, reason: decision.reason, providerContacted: false } }
    stats.orchestratorCalls += 1
    // Structured output (json_object) only for a model the registry has VERIFIED for it: it removes the stray-bracket / extra-brace failures
    // seen from plain-text replies. The strict schema parse below still decides; a model without the capability gets plain text + the same parse.
    const structured = typeof roles.supports === 'function' && roles.supports('orchestrator', 'json-object')
    const run = await adapter.run(decision.permit, { taskId: view.taskId, agentId: host.agents.orchestrator.agentId }, { input, sessionId: view.taskId + ':orchestrator', maxOutputTokens: callOutputTokens, ...(structured ? { responseFormat: 'json_object' } : {}) })
    if (!run.ok) return run.code === 'outcome-uncertain'
      ? { ok: false, code: 'OUTCOME_UNCERTAIN', message: 'The orchestrator call outcome is uncertain; the task is held and nothing is retried.', details: { stage: run.stage, providerContacted: run.providerContacted } }
      : { ok: false, code: 'ORCHESTRATOR_UNAVAILABLE', message: 'The orchestrator call did not complete.', details: { stage: run.stage, code: run.code, providerContacted: run.providerContacted } }
    if (run.finish && run.finish.truncated && !String(run.text || '').includes('}')) return { ok: false, code: 'ORCHESTRATOR_INVALID', message: 'The orchestrator reply was truncated.', details: { reason: 'reply-truncated', permitId: decision.permit.permitId } }
    return { ok: true, text: String(run.text || ''), permitId: decision.permit.permitId, route }
  }

  function record(host, view, attempt, kind, opKey, payload) {
    const parts = host.parts()
    return parts.store.recordObservation(INTERNAL, { taskId: view.taskId, attemptId: attempt.attemptId, kind, opKey, subjectDigest: sha256(C.canonicalize(payload)), payload })
  }
  const evidenceOf = (view, kind, attemptId) => view.evidence.filter((e) => e.trusted && e.kind === kind && e.attemptId === attemptId)

  /** The Controller-side readiness fact for verification: the latest decision of the current attempt. */
  function readiness(view) {
    const decisions = evidenceOf(view, DECISION_KIND, view.currentAttemptId)
    const last = decisions[decisions.length - 1]
    return last ? { ready: READY_DECISIONS.has(last.payload.decision), decision: last.payload.decision, round: last.payload.round } : { ready: false, decision: null, round: 0 }
  }

  /** Orchestration view for status: plan summary, decisions, per-agent usage is read from the N02 projection by the caller. */
  function orchestrationView(view) {
    const attemptId = view.currentAttemptId || (view.attempts[view.attempts.length - 1] || {}).attemptId
    const plan = evidenceOf(view, PLAN_KIND, attemptId).slice(-1)[0]
    const decisions = evidenceOf(view, DECISION_KIND, attemptId).map((e) => ({ round: e.payload.round, decision: e.payload.decision, reason: e.payload.reason, forcedByLimit: Boolean(e.payload.forcedByLimit), model: e.payload.model }))
    return { strategy: STRATEGY, plan: plan ? { summary: plan.payload.plan.summary, steps: plan.payload.plan.steps.map((s) => ({ id: s.id, title: s.title })), acceptance: plan.payload.plan.acceptance, planDigest: plan.payload.planDigest, model: plan.payload.model } : null, rounds: decisions.length, decisions }
  }

  /**
   * The Complex run: plan -> worker session -> (assess -> continue)* -> ready. The host facade (from the Foundation) supplies
   * the store/admission/session ports; this function owns only the orchestration sequence.
   */
  async function run(host, actor, input) {
    // The live entry exists for the whole run (planning included) so a stop request is always honoured: before the worker starts it
    // prevents the worker from starting; once a session exists it stops the session; between rounds it prevents another turn.
    const entry = { sessionId: null, cancelRequested: false, cancelOutcome: null }
    host.live.set(input.taskId, entry)
    try { return await execute(host, actor, input, entry) } finally { host.live.delete(input.taskId) }
  }

  async function execute(host, actor, input, entry) {
    const { fail, ok } = host
    const { store } = host.parts()
    const e = host.config.complex
    let view = host.viewOf(input.taskId)
    const stale = host.revisionOk(view, input.expectedRevision); if (stale) return stale
    if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
    if (view.state !== 'executing') return fail('TASK_NOT_RUNNABLE', 'run needs an executing task, not ' + view.state + '.', { state: view.state })
    if (view.effects.some((x) => x.kind === 'agent-session')) return fail('TASK_NOT_RUNNABLE', 'A worker session already ran for this attempt.', { reason: 'already-executed' })
    let attempt = host.attemptOf(view)
    const worker = view.budgets.find((b) => b.ownerAgentId === host.agents.engineer.agentId)
    if (!worker) return fail('BUDGET_INVALID', 'The task has no worker budget scope.')
    host.metrics.runs += 1
    const objective = String(view.request && view.request.prompt || '')

    // 1. PLAN (one orchestrator call; reused if one is already persisted for this attempt)
    let plan = (evidenceOf(view, PLAN_KIND, attempt.attemptId).slice(-1)[0] || {}).payload
    plan = plan && plan.plan ? plan : null
    let planEvidence = plan ? plan : null
    if (!plan) {
      const call = await orchestratorCall(host, view, attempt, 'plan', planPrompt({ objective, summary: workspaceSummary(view.workspace.root) }))
      host.faultPoint('complex:after-plan-call')
      if (!call.ok) return fail(call.code, call.message, call.details)
      const parsed = parsePlan(call.text)
      if (!parsed.ok) return fail('ORCHESTRATOR_INVALID', 'The orchestrator plan is not valid: ' + parsed.reason + '; no worker was started.', { reason: parsed.reason, permitId: call.permitId })
      stats.plans += 1
      planEvidence = { plan: parsed.plan, planDigest: sha256(C.canonicalize(parsed.plan)), model: { provider: call.route.provider, model: call.route.model }, permitId: call.permitId }
      record(host, view, attempt, PLAN_KIND, 'nc-plan-' + attempt.attemptId, planEvidence)
      host.faultPoint('complex:after-plan-record')
      view = host.viewOf(input.taskId)
    }
    attempt = host.attemptOf(view)   // evidence and permits advanced the attempt revision
    if (entry.cancelRequested) return fail('RUN_CANCELLED', 'The run was stopped before the worker started: nothing was started and the task remains runnable.', { workerStarted: false, cancel: 'stopped-before-worker', ...(plan ? {} : { planRecorded: true }) })

    // 2. WORKER SESSION (the existing EMv2 path; intent is durable before any session exists)
    const brief = workerPrompt({ objective, plan: planEvidence.plan })
    const sessionId = 'nova_' + sha256(input.taskId + ':' + attempt.attemptId).slice(0, 32)
    let baselineDigest
    try { baselineDigest = snapshots.workspaceDigest(view.workspace.root, { git: false }) } catch { return fail('WORKSPACE_INVALID', 'The workspace cannot be read.') }
    const baseline = listTree(view.workspace.root)
    const intent = store.beginEffect(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision, opKey: 'nc-session-intent', kind: 'agent-session', params: { sessionId, preset: 'aih-muse', promptDigest: sha256(brief), baselineDigest, planDigest: planEvidence.planDigest, executorKind: 'nova-complex' }, replay: { policy: 'never' } })
    host.faultPoint('complex:after-intent')
    entry.sessionId = sessionId
    let end = null; let bound = false; let rounds = 0; let finalDecision = null; let orchestrationFailure = null
    const awaitEnd = async () => e.ports.awaitTurnEnd(sessionId, { timeoutMs: host.config.sessionTimeoutMs || 15 * 60 * 1000 })
    try {
      await e.ports.createSession({ sessionId, workspaceId: view.workspace.id, workspaceRoot: view.workspace.root, agentPreset: 'aih-muse' })
      await e.ports.prepare({ sessionId, cwd: view.workspace.root, preset: 'aih-muse' })
      e.simple.bindSession({ sessionId, taskId: input.taskId, agentId: host.agents.engineer.agentId, workspaceRoot: view.workspace.root }); bound = true
      host.faultPoint('complex:after-bind')
      await e.ports.prompt({ sessionId, requestId: 'nova-' + sha256(sessionId + ':0').slice(0, 24), text: brief })
      end = await awaitEnd()
      host.faultPoint('complex:after-first-turn')
      // 3. EVENT-DRIVEN ASSESSMENT at each turn end (never while the worker executes)
      while (end && end.reason === 'end' && !entry.cancelRequested) {
        rounds += 1
        const v = host.viewOf(input.taskId)
        const digest = await progressDigest({ root: view.workspace.root, baseline, ports: e.ports, sessionId, view: v })
        const call = await orchestratorCall(host, v, attempt, 'assess-' + rounds, assessPrompt({ objective, plan: planEvidence.plan, round: rounds, maxRounds, digest }))
        host.faultPoint('complex:after-assessment')
        if (!call.ok) { orchestrationFailure = call; break }
        const parsed = parseDecision(call.text)
        if (!parsed.ok) { orchestrationFailure = { ok: false, code: 'ORCHESTRATOR_INVALID', message: 'The orchestrator decision is not valid: ' + parsed.reason + '; the candidate is not marked ready.', details: { reason: parsed.reason, permitId: call.permitId } }; break }
        stats.assessments += 1
        let decision = parsed.decision
        const forcedByLimit = decision.decision === 'continue' && rounds >= maxRounds
        const recorded = forcedByLimit ? { ...decision, decision: 'round-limit' } : decision
        record(host, v, attempt, DECISION_KIND, 'nc-decision-' + attempt.attemptId + '-' + rounds, { round: rounds, decision: recorded.decision, reason: recorded.reason, guidance: recorded.guidance, forcedByLimit, model: { provider: call.route.provider, model: call.route.model }, permitId: call.permitId, digestHash: sha256(C.canonicalize(digest)) })
        finalDecision = recorded
        if (recorded.decision !== 'continue') break
        if (entry.cancelRequested) break   // a stop request never dispatches another worker turn
        stats.continuations += 1
        await e.ports.prompt({ sessionId, requestId: 'nova-' + sha256(sessionId + ':' + rounds).slice(0, 24), text: 'ORCHESTRATOR GUIDANCE:\n' + recorded.guidance })
        end = await awaitEnd()
      }
    } catch (error) {
      if (error && error.name === 'SimulatedCrash') throw error
      end = { reason: 'unknown', error: String(error && error.message ? error.message : error).slice(0, 200) }
    }
    if (entry.cancelRequested && (!end || end.reason !== 'end' || finalDecision === null || finalDecision.decision === 'continue')) { try { await e.ports.cancelTurn(sessionId) } catch { /* outcome decided below */ } }
    if (bound) { try { e.simple.turnEnded(sessionId) } catch { /* settled below */ } e.simple.unbindSession(sessionId) }
    host.faultPoint('complex:before-settle')
    const confirmed = end && ['end', 'error', 'aborted'].includes(end.reason)
    const heldByOrchestrator = orchestrationFailure && orchestrationFailure.code === 'OUTCOME_UNCERTAIN'
    const outcome = !confirmed || heldByOrchestrator ? 'uncertain' : (end.reason === 'end' && !(finalDecision && finalDecision.decision === 'abort')) ? 'succeeded' : 'failed'
    store.settleEffect(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, opId: intent.opId, opKey: 'nc-session-outcome', outcome, result: { turnEnd: end && end.reason, rounds, decision: finalDecision && finalDecision.decision, cancelRequested: entry.cancelRequested }, ...(outcome === 'uncertain' ? { reason: heldByOrchestrator ? 'orchestrator-call-uncertain' : 'session-outcome-unconfirmed' } : {}) })
    entry.cancelOutcome = entry.cancelRequested ? (confirmed ? 'confirmed-stopped' : 'outcome-unknown') : null
    view = host.viewOf(input.taskId)
    const ops = host.parts().admission.status(INTERNAL, input.taskId).operations
    const usage = { workerRequests: ops.filter((o) => o.agentId === host.agents.engineer.agentId).length, orchestratorRequests: ops.filter((o) => o.agentId === host.agents.orchestrator.agentId).length }
    if (heldByOrchestrator) return fail('OUTCOME_UNCERTAIN', orchestrationFailure.message, { ...orchestrationFailure.details, sessionId, cancel: entry.cancelOutcome })
    if (!confirmed) return fail('OUTCOME_UNCERTAIN', 'The worker session outcome is unconfirmed; the task is held and nothing is retried.', { turnEnd: end && end.reason, cancel: entry.cancelOutcome, sessionId })
    if (orchestrationFailure) return fail(orchestrationFailure.code, orchestrationFailure.message, { ...(orchestrationFailure.details || {}), sessionId, rounds, ...usage, workerFinished: true })
    if (end.reason !== 'end') return fail('SESSION_FAILED', 'The worker session ended without completing its turn (' + end.reason + ').', { turnEnd: end.reason, cancel: entry.cancelOutcome, sessionId, ...usage })
    if (finalDecision && finalDecision.decision === 'abort') return fail('ORCHESTRATOR_ABORTED', 'The orchestrator judged the objective unachievable: ' + finalDecision.reason, { sessionId, rounds, ...usage })
    if (!finalDecision || finalDecision.decision === 'continue') return fail('ORCHESTRATOR_NOT_READY', 'The run was stopped before the orchestrator judged the candidate ready; verification is not available.', { sessionId, rounds, cancel: entry.cancelOutcome, ...usage })
    return ok({ taskId: input.taskId, revision: String(view.revision), state: view.state, sessionId, strategy: STRATEGY, rounds, decision: finalDecision.decision, ...usage, turnEnd: end.reason })
  }

  return Object.freeze({ strategy: STRATEGY, run, readiness, orchestrationView, stats: () => ({ ...stats }), maxRounds })
}

module.exports = { createNovaComplex, parsePlan, parseDecision, planPrompt, workerPrompt, assessPrompt, listTree, diffTrees, progressDigest, shellFacts, workspaceSummary, STRATEGY, PLAN_KIND, DECISION_KIND, LIMITS }

'use strict'

/**
 * DEVELOPMENT-ONLY composition of Nexus Nova on a REAL DSH-hosted Controller. It is loaded by the Controller host plugin ONLY when
 * nova-activation.cjs accepted an explicit development activation that pins this file's SHA-256; it is not part of the shipped require graph (the host
 * loads it by a computed path), and the shipped host never reaches it.
 *
 * What is real: the DSH host, its session controller, workspace registry, agent loop, tools, sandbox and session persistence; the Controller core with
 * enforced ownership; the Nova Foundation, strategy router, Simple strategy, N01-N04; the Sentry feature verifier, ledger, repair controller; the
 * Controller-owned lifecycle manager (nova-lifecycle.cjs, the ONLY orchestration authority; this file builds it, it adds none).
 * (`provider` activation mode: see compose(); the worker and the reviewer are real, the classifier and the QA runtime stay doubles.)
 * What is scripted (and labelled so in the activation summary shown by the dashboard): the MODEL. Worker turns are answered by a listener on
 * `llm/stream` that handles ONLY sessions this composition created; the classifier and the independent reviewer are a scripted transport; the Sentry
 * runtime is the deterministic fake `sentry` executable of the project's own test kit. No provider is called and no credential is read.
 *
 * Scenarios (activation.scenario): `tools` (a deterministic mix of successful and FAILED tool calls so the activity view has real DSH tool records of every shape; ends clean), `clean` (the worker's change has nothing to report), `defect` (a strong, actionable seeded defect: detect -> repair ->
 * retest -> final Full QA), `speculative` (probable findings: they reach the authenticated operator gate; nothing is repaired or accepted by itself).
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const nexusDir = path.join(__dirname, '..')
const { loadModelRoles } = require('../model-roles.cjs')
const { createNovaSimple, classifyTurnEnd } = require('../nova-simple.cjs')
const { createStrategyRouter } = require('../strategy-router.cjs')
const { createSentryHoldBridge, createSentryShadow } = require('../sentry-integration.cjs')
const { createLifecycleManager } = require('../nova-lifecycle.cjs')
const sessionOrigin = require('../session-origin.cjs')
const { createNovaShell } = require('../nova-shell.cjs')

const GOOD = 'exports.add = (a, b) => a + b\n'
const SEEDED = {
  clean: GOOD,
  defect: 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref\n',
  speculative: 'exports.add = (a, b) => a + b // BUG:medium:probable:overflow-on-large-input\n// BUG:low:speculative:rounding-assumption\n',
  tools: GOOD,   // the `tools` scenario exercises the DSH tools (a failed read, a refused read outside the workspace, a failing command, a command that outlives its timeout, an edit, a write, a read) and ends clean
}
const UNIT_CHECK = { kind: 'test', version: '1', argv: [process.execPath, '-e', "const {add}=require('./add.js');if(add(2,3)!==5){console.error('FAIL');process.exit(1)};console.log('TESTS DONE: 1 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }
const CLASSIFICATION = JSON.stringify({ recommendedStrategy: 'simple', rationale: 'One agent can reasonably finish it (development scripted classifier).', difficulty: 'low', planningNeed: 'none', couplingRisk: 'low', components: [{ id: 'c1', title: 'Component c1', paths: ['c1.js'], size: 's', dependsOn: [] }], parallelOpportunities: [], uncertainties: ['code not inspected'], resourceImplications: { verificationWorkload: 'light', notes: 'unit test' }, selfReportedConfidence: 'medium' })
// the scripted transport is a test double: its usage is an ESTIMATE, never reported as provider-measured usage
const USAGE = { tokens: { input: 100, output: 30, source: 'estimate' }, cost: { source: 'unknown' } }

/**
 * @param {{ ctx: object, installRoot: string, dataRoot: string, activation: object, log?: Function }} args
 * @returns {{ nova: object, afterCore: (core: object) => object }}
 */
function compose({ ctx, installRoot, dataRoot, activation, log = () => {} }) {
  const scenario = activation.summary.scenario
  // `provider` mode (owner-authorized paid inference): the WORKER runs on its real DSH route and the independent reviewer on the real provider; the strategy classifier stays the
  // scripted double (it always answers Simple: only Simple is wired here) and the QA runtime stays the deterministic fake `sentry`. The key is read BY NAME from the host's own
  // environment when a call is made, never logged, returned or written; without it the composition refuses to load and nothing is enabled.
  const providerMode = activation.summary.mode === 'provider'
  if (providerMode && !process.env.OPENCODE_API_KEY) throw new Error('provider mode: the host environment has no OPENCODE_API_KEY')
  const doc = JSON.parse(fs.readFileSync(path.join(nexusDir, 'nova-models.json'), 'utf8'))
  const regs = { simple: loadModelRoles(doc, { strategy: 'simple' }), complex: loadModelRoles(doc, { strategy: 'complex' }), parallel: loadModelRoles(doc, { strategy: 'parallel' }) }
  if (!regs.simple.ok) throw new Error('the development composition needs a valid model role registry: ' + regs.simple.problems.join('; '))
  const roles = regs.parallel.ok ? regs.parallel : regs.simple
  const worker = roles.route('primaryWorker'); const reviewer = roles.route('reviewer')
  const service = (name) => { try { return ctx.get(name) } catch { return undefined } }
  let core = null

  // ── the scripted provider for the Controller-side roles (classifier, independent reviewer) ──
  const scriptedTransport = { async call(request) {
    const input = String(request.input)
    if (/STRATEGY CLASSIFIER/.test(input)) return { ok: true, text: CLASSIFICATION, usage: USAGE, reportedModel: request.model }
    const candidate = /candidateId: (\S+)/.exec(input); const digest = /snapshotDigest: (\S+)/.exec(input)
    if (!candidate || !digest) return { ok: false, status: 400, error: 'development transport: unsupported prompt' }
    const bad = /a - b/.test(input)
    return { ok: true, text: JSON.stringify({ candidateId: candidate[1], snapshotDigest: digest[1], verdict: bad ? 'fail' : 'pass', summary: 'development scripted review', findings: [] }), usage: USAGE, reportedModel: request.model }
  } }

  const transport = providerMode
    ? (() => { const real = require(path.join(installRoot, 'tests', 'lib', 'ResponsesTransport.cjs')).createResponsesTransport({ baseURL: 'https://opencode.ai/zen/go/v1', getApiKey: () => process.env.OPENCODE_API_KEY, timeoutMs: 120000 }); return { call: (request, signal) => (/STRATEGY CLASSIFIER/.test(String(request.input)) ? scriptedTransport.call(request) : real.call(request, signal)) } })()
    : scriptedTransport

  // ── worker sessions: real DSH sessions whose model turns are scripted; only sessions THIS composition created are intercepted ──
  const owned = new Map()   // sessionId -> { workspaceRoot }
  const turnEnds = new Map()
  const armTurn = (sessionId) => { const entry = { done: false, promise: null, resolve: null }; entry.promise = new Promise((resolve) => { entry.resolve = (v) => { entry.done = true; resolve(v) } }); turnEnds.set(sessionId, entry) }
  const eventsOf = async (sessionId) => {
    const live = (() => { try { const s = service('sessions'); return s && s.get(sessionId) } catch { return undefined } })()
    if (live) { try { return require('../../Dsh-SessionEvents.cjs').sessionEvents(live) } catch { /* fall through to the durable record */ } }
    const persistence = service('sessionPersistence'); if (!persistence) return null
    const handle = await persistence.open(sessionId, 'read')
    try { const result = await handle.read(0); return Array.isArray(result) ? result : (result && Array.isArray(result.events) ? result.events : null) } finally { await handle.close() }
  }
  const ports = {
    async createSession(r) {
      // The durable execution-origin classification is written BEFORE the first turn, by the party that knows: this composition answers the session's model turns itself.
      // It is never relabelled; the session keeps its real transport identity (route, record) and the classification is added beside it.
      sessionOrigin.writeOrigin(dataRoot, { sessionId: r.sessionId, origin: providerMode ? 'provider' : 'scripted-test-double', basis: providerMode ? 'development activation (provider mode): the worker turns run on the configured DSH provider route; this composition does not intercept them' : 'development activation: worker model answers are produced by the composition test double (llm/stream listener)', activationId: activation.summary.activationId, scenario })
      armTurn(r.sessionId); owned.set(r.sessionId, { workspaceRoot: r.workspaceRoot })
      const registry = service('workspaceRegistry'); const controller = service('sessionController')
      if (!registry || !controller) throw new Error('DSH services unavailable')
      const workspace = await registry.resolveByPath(r.workspaceRoot)
      if (!workspace) throw new Error('the task workspace is not registered with DSH')
      const created = await controller.create({ sessionId: r.sessionId, workspaceId: workspace.id ?? workspace.workspaceId, agentPreset: r.agentPreset })
      return created && created.sessionId
    },
    async prepare() {},
    async prompt(r) {
      const prior = turnEnds.get(r.sessionId); if (prior && prior.done) armTurn(r.sessionId)
      await service('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal)
    },
    async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); return { reason: await Promise.race([t ? t.promise : timeout, timeout]) } },
    async cancelTurn(sessionId) { service('sessionController').cancel({ sessionId }) },
    async inspectSession(sessionId) {
      const events = await eventsOf(sessionId).catch(() => null)
      if (!Array.isArray(events) || !events.length) return Array.isArray(events) ? { status: 'absent' } : null
      const ends = events.filter((e) => e.type === 'turn/end'); if (ends.length) { const kind = String(ends[ends.length - 1].data && ends[ends.length - 1].data.reason && ends[ends.length - 1].data.reason.kind || '').toLowerCase(); return { status: 'ended', turnEnd: ['completed', 'end', 'done'].includes(kind) ? 'completed' : kind || 'unknown' } }
      return null
    },
    async progressDigest(sessionId) {
      const events = (await eventsOf(sessionId).catch(() => null)) || []
      const calls = events.filter((e) => e.type === 'assistant/message').flatMap((e) => ((e.data.message && e.data.message.content) || []).filter((b) => b.type === 'tool-call'))
      return { toolCalls: calls.map((b) => b.name).slice(-30), bashCommands: [], lastMessage: '', turnsEnded: events.filter((e) => e.type === 'turn/end').length }
    },
  }
  const modelListener = function scriptedWorker(options, next) {
    const sessionId = String(options && options.sessionId || '')
    const info = owned.get(sessionId)
    if (!info) return next()   // every other session of this host keeps its real route
    const messages = Array.isArray(options.messages) ? options.messages : []
    const stream = (parts) => (async function* reply() { for (const part of parts) yield part })()
    if (options.purpose) return stream([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'Task' }, { type: 'block-end', index: 0, block: { type: 'text', text: 'Task' } }, { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }, { type: 'finish', reason: { kind: 'stop' } }])
    const usage = { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } }
    const toolCount = messages.filter((m) => m && m.role === 'tool').length
    const call = (name, argsObject) => { const id = 'call_' + crypto.randomBytes(6).toString('hex'); const args = JSON.stringify(argsObject); return stream([{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }, { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }, usage, { type: 'finish', reason: { kind: 'tool-calls' } }]) }
    const repair = /NEXUS REPAIR TASK/.test(JSON.stringify(messages))   // the repair brief is the user turn, wherever the host places it among its own system messages
    const addJs = path.join(info.workspaceRoot, 'add.js')
    if (scenario === 'tools' && !repair) {
      const steps = [
        () => call('read', { file_path: path.join(info.workspaceRoot, 'does-not-exist.js') }),                       // a read that fails (no such file)
        () => call('read', { file_path: '/etc/hosts' }),                                                              // a read outside the task workspace (the tool boundary decides; the view only shows the path as outside)
        () => call('bash', { command: "sh -c 'echo working; exit 3'", description: 'run a command that exits with status 3' }),                                                 // a command that exits non-zero
        () => call('bash', { command: 'sleep 30', timeoutMs: 1500, description: 'run a command that outlives its timeout' }),                                                 // a command that outlives its timeout
        () => call('edit', { file_path: addJs, old_string: 'a - b', new_string: 'a + b' }),                           // an edit of a file that does not exist yet (fails)
        () => call('write', { file_path: addJs, content: GOOD }),                                                     // a write
        () => call('read', { file_path: addJs }),                                                                     // a read that succeeds
        () => call('edit', { file_path: addJs, old_string: 'a + b', new_string: 'Number(a) + Number(b)' }),         // an edit that succeeds (after the read)
      ]
      if (toolCount < steps.length) return steps[toolCount]()
    } else if (toolCount === 0) return call('write', { file_path: addJs, content: repair ? GOOD : SEEDED[scenario] })
    return stream([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'Done (development scripted worker).' }, { type: 'block-end', index: 0, block: { type: 'text', text: 'Done (development scripted worker).' } }, usage, { type: 'finish', reason: { kind: 'stop' } }])
  }
  if (!providerMode) ctx.on('llm/stream', modelListener, { prepend: true })   // provider mode: no interception, the session keeps its real route
  ctx.on('session/event', (session, event) => { if (event && event.type === 'turn/end' && owned.has(session.id) && turnEnds.has(session.id)) turnEnds.get(session.id).resolve(classifyTurnEnd(event.data && event.data.reason && event.data.reason.kind)) })

  // ── the Nova composition: router + the Simple strategy over the ports above ──
  // the OS-confined shell (macOS Seatbelt; fails closed elsewhere): bash is available to the worker only where it can be confined, exactly as on the live hosts
  const shell = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [dataRoot] })
  const simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: worker, perRequestInputTokens: 24000, perRequestOutputTokens: 4096, protectedRoots: [dataRoot], shell })
  const attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'development-composition: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
  const router = createStrategyRouter({ registries: regs, roles, transport })
  const holdBridge = createSentryHoldBridge()
  const agents = { engineer: { ...worker }, reviewer: { ...reviewer }, orchestrator: { ...roles.route('orchestrator') }, classifier: (() => { try { return { ...roles.route('classifier') } } catch { return {} } })() }
  const nova = {
    enabled: true, models: roles.catalog(), agents, transport, checks: { unit: UNIT_CHECK }, executorKind: 'nova-adaptive',
    adaptive: { router, strategies: { simple: { simple, attest, ports } }, defaultBudget: providerMode ? { requests: 60, tokens: 800000 } : { requests: 150, tokens: 3000000 } },
    sessionTimeoutMs: providerMode ? 600000 : 120000, limits: providerMode ? { maxRequests: 100, maxTokens: 2000000 } : { maxRequests: 200, maxTokens: 6000000 }, reviewerPolicy: roles.reviewerPolicy(), sentryHold: holdBridge,
  }

  return {
    nova,
    /** Called once the Foundation is ready (the host holds ownership): the Sentry shadow and THE lifecycle manager. Returns the manager; the host attaches it. */
    afterCore(controllerCore) {
      core = controllerCore
      const detach = simple.attach(ctx)
      const Fake = require(path.join(installRoot, 'tests', 'lib', 'FakeSentryCli.cjs'))
      const sentryDir = path.join(dataRoot, 'nexus', 'nova', 'dev-sentry')
      const fake = Fake.install(sentryDir, { reuse: true })   // a restarted host talks to the SAME (fake) Sentry, so its projects and runs survive the restart
      const shadow = createSentryShadow({ core, holdBridge, cli: { executable: fake.executable, baseEnv: { PATH: process.env.PATH } }, importRoot: path.join(dataRoot, 'nexus', 'nova', 'dev-sentry-import'), runtimeProbe: async () => ({ includeAllImport: 'unset' }), allowFakeEvidence: true, timing: { pollMs: 50, monitorDeadlineMs: 15000, settleMs: 50, settleAttempts: 4, readRetries: 3, cancelWaitMs: 500, maxStatusErrors: 5 } })
      const manager = createLifecycleManager({ core, shadow, scratchDir: path.join(dataRoot, 'nexus', 'nova', 'lifecycle-scratch'), checks: ['unit'], log })
      log({ event: 'nova-dev-composition-ready', scenario, mode: activation.summary.mode })
      return { manager, shadow, detach, fakeSentry: fake.executable }
    },
  }
}

module.exports = { compose, SEEDED, UNIT_CHECK }

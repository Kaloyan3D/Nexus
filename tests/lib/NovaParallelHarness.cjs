'use strict'

/**
 * Shared fixture for the Nova Parallel suites: a real Controller core (enforced ownership, Nova Foundation enabled the way a trusted
 * host would) with the nova-parallel kind wired to a FAKE DSH agent surface (the EMv2 worker emulated at the agent-loop EVENT level;
 * tools really edit each worker's isolated directory) and a scripted provider transport (orchestrator and reviewer). N01-N04, the
 * model/role registry, the Simple adapter and the Parallel driver are the real modules. No network, no credential, no model.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const H = require('./NovaControllerHarness.cjs')
const { createFakeCtx, runTurn } = require('./FakeDshAgent.cjs')
const { createNovaSimple } = require('../../config/nexus/nova-simple.cjs')
const { createNovaParallel } = require('../../config/nexus/nova-parallel.cjs')
const { loadModelRoles } = require('../../config/nexus/model-roles.cjs')

const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'nexus', 'nova-models.json'), 'utf8'))
const ROLES = loadModelRoles(DOC, { strategy: 'parallel' })
if (!ROLES.ok) throw new Error('registry is not valid for parallel: ' + ROLES.problems.join(';'))

const NODE = process.execPath
// A tiny project: two independent modules (add, mul), an entry that needs both, a shared config file, docs.
const GOOD_ADD = 'exports.add = (a, b) => a + b\n'
const GOOD_MUL = 'exports.mul = (a, b) => a * b\n'
const BAD_ADD = 'exports.add = (a, b) => a - b\n'
const BAD_MUL = 'exports.mul = (a, b) => a + b\n'
const GOOD_INDEX = "const { add } = require('./add.js')\nconst { mul } = require('./mul.js')\nexports.calc = (a, b) => ({ sum: add(a, b), product: mul(a, b) })\n"
const SHARED = 'exports.config = {\n  alpha: 1,\n  beta: 2,\n  gamma: 3,\n  delta: 4,\n  epsilon: 5,\n  zeta: 6,\n  eta: 7,\n  theta: 8,\n}\n'
const FIXTURE = { 'README.md': 'A tiny calculator library: add, mul and an entry.\n', 'add.js': BAD_ADD, 'mul.js': BAD_MUL, 'shared.js': SHARED }
const UNIT = { kind: 'test', version: '1', argv: [NODE, '-e', "const {add}=require('./add.js');const {mul}=require('./mul.js');if(add(2,3)!==5||mul(2,3)!==6){console.error('FAIL');process.exit(1)};console.log('TESTS DONE: 2 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }
const BUDGET = { engineerRequests: 9, engineerTokens: 90000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 90000 }
const LIMITS = { maxRequests: 60, maxTokens: 1000000 }

const node = (id, over = {}) => ({ id, title: 'Part ' + id, brief: 'BRIEF-' + id + ': do part ' + id + ', run the tests, fix failures.', dependsOn: [], paths: [], weight: 1, ...over })
const PLAN_NODES = [node('add', { paths: ['add.js'] }), node('mul', { paths: ['mul.js'] }), node('idx', { dependsOn: ['add', 'mul'], paths: ['index.js'] })]
const planText = (nodes = PLAN_NODES, over = {}) => JSON.stringify({ summary: 'Fix add and mul, then wire them into index.', nodes, acceptance: ['add(2,3)===5', 'mul(2,3)===6'], risks: ['none'], ...over })
const READY = { decision: 'ready', reason: 'integrated result implements the objective' }
/** What each default fake worker does (node id -> steps). One step = one model request; tools really edit the worker's directory. */
const DEFAULT_STEPS = {
  add: () => [{ tools: [{ write: ['add.js', GOOD_ADD] }] }],
  mul: () => [{ tools: [{ write: ['mul.js', GOOD_MUL] }] }],
  idx: () => [{ tools: [{ write: ['index.js', GOOD_INDEX] }] }],
}

const sha = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex')
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
/** Resolves for everybody once `n` parties arrived; rejects after `timeoutMs` (a sequential scheduler can never satisfy it). */
function makeBarrier(n, timeoutMs = 4000) {
  let arrived = 0; const waiters = []; let failed = null
  const timer = setTimeout(() => { failed = new Error('barrier timeout: workers did not run concurrently'); for (const w of waiters) w.reject(failed) }, timeoutMs)
  timer.unref()
  return { arrive() { if (failed) return Promise.reject(failed); arrived += 1; return new Promise((resolve, reject) => { waiters.push({ resolve, reject }); if (arrived >= n) { clearTimeout(timer); for (const w of waiters.splice(0)) w.resolve() } }) }, get arrived() { return arrived } }
}

/** Scripted provider: plan / assess replies from `hooks`; review requests use the shared N03 reviewer behaviours. */
function makeTransport(state, hooks) {
  const base = H.makeTransport(state.base)
  return {
    async call(request) {
      const input = String(request.input)
      const kind = /ORCHESTRATOR of a parallel coding team\. Several WORKER/.test(input) ? 'plan' : /All worker nodes have finished and their results were integrated/.test(input) ? 'assess' : 'review'
      state.calls.push({ kind, model: request.model, provider: request.provider, maxOutputTokens: request.maxOutputTokens, responseFormat: request.responseFormat, reasoningEffort: request.reasoningEffort, timeoutMs: request.timeoutMs, workersRunning: state.active.size, input, at: Date.now() })
      if (kind === 'review') { state.base.reviewMode = state.reviewMode; state.base.varyFindings = state.varyFindings; return base.call(request) }
      const n = state.calls.filter((c) => c.kind === kind).length
      const script = kind === 'plan' ? (hooks.plan || (() => ({ text: planText() }))) : (hooks.assess || (() => ({ text: JSON.stringify(READY) })))
      const spec = await script(n, input, state)
      if (spec.throw) throw new Error(spec.throw)
      if (spec.http) return { ok: false, status: spec.http, error: 'down' }
      return { ok: true, text: spec.text, usage: { tokens: { input: 200, output: 80, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: request.model, ...(spec.finish ? { finish: spec.finish } : {}) }
    },
  }
}

/** Project files into a fresh task directory pair (data root + workspace). */
function dirsWith(scratch, label, files = FIXTURE) {
  const d = H.dirs(scratch, label)
  for (const [rel, text] of Object.entries(files)) { const f = path.join(d.workspace, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
  return d
}

/**
 * A Controller core with the Parallel kind. `hooks`: plan, assess, steps(nodeId, info) -> steps, onCreate(info, state), faultPoint,
 * awaitTurnEnd, onCancel, maxConcurrent, maxNodes, maxNodeAttempts, roles, generation, dirs, attest, novaExtra.
 */
function boot(scratch, label, hooks = {}) {
  const roles = hooks.roles || ROLES
  const d = hooks.dirs || dirsWith(scratch, label)
  const state = { calls: [], base: { calls: [] }, active: new Set(), starts: [], ends: [], prompts: new Map(), sessionsByNode: new Map(), workspaces: new Map(), reviewMode: undefined, taskId: null, peak: 0 }
  const ctx = createFakeCtx(); const sessions = new Map(); const turns = new Map()
  const transport = makeTransport(state, hooks)
  const driver = createNovaParallel({ roles, transport, maxConcurrent: hooks.maxConcurrent, maxNodes: hooks.maxNodes, maxNodeAttempts: hooks.maxNodeAttempts, callOutputTokens: hooks.callOutputTokens, planOutputTokens: hooks.planOutputTokens, assessOutputTokens: hooks.assessOutputTokens, orchestratorReasoningEffort: hooks.orchestratorReasoningEffort })
  const wsRoot = hooks.workspacesRoot || path.join(d.root, 'worker-workspaces')
  const parallel = { driver, simple: null, ports: null, workspacesRoot: wsRoot, attest: hooks.attest || (() => ({ ok: true, reason: 'test-composition' })) }
  parallel.ports = {
    sessions,
    async createSession(r) {
      const attempt = (state.sessionsByNode.get(r.nodeId) || []).length + 1
      const info = { sessionId: r.sessionId, nodeId: r.nodeId, attempt, workspace: r.workspaceRoot, files: fs.readdirSync(r.workspaceRoot).sort() }
      sessions.set(r.sessionId, info); state.sessionsByNode.set(r.nodeId, [...(state.sessionsByNode.get(r.nodeId) || []), r.sessionId]); state.workspaces.set(r.sessionId, r.workspaceRoot)
      if (hooks.onCreate) await hooks.onCreate(info, state)
    },
    async prepare() {},
    async prompt(r) {
      const info = sessions.get(r.sessionId); state.prompts.set(r.sessionId, r.text)
      const binding = parallel.simple.bindingOf(r.sessionId)
      const steps = hooks.steps ? hooks.steps(info.nodeId, info) : (DEFAULT_STEPS[info.nodeId] ? DEFAULT_STEPS[info.nodeId]() : [{ tools: [] }])
      state.active.add(r.sessionId); state.starts.push({ nodeId: info.nodeId, attempt: info.attempt, at: Date.now() }); state.peak = Math.max(state.peak, state.active.size)
      const route = hooks.route ? hooks.route(info, binding) : { provider: binding.provider, model: binding.model }
      turns.set(r.sessionId, runTurn({ ctx, sessionId: r.sessionId, workspace: info.workspace, steps, route, turn: 1, retryPlugin: hooks.retryPlugin !== false }).finally(() => { state.active.delete(r.sessionId); state.ends.push({ nodeId: info.nodeId, attempt: info.attempt, at: Date.now() }) }))
    },
    async awaitTurnEnd(sessionId, options) {
      if (hooks.awaitTurnEnd) return hooks.awaitTurnEnd(sessionId, options, () => turns.get(sessionId), sessions.get(sessionId))
      const record = await turns.get(sessionId)
      return { reason: record.error ? 'error' : 'end', error: record.error && record.error.message }
    },
    async cancelTurn(sessionId) { state.cancelled = (state.cancelled || []).concat(sessionId); if (hooks.onCancel) hooks.onCancel(sessionId, sessions.get(sessionId)) },
    ...(hooks.inspectSession ? { async inspectSession(sessionId) { return hooks.inspectSession(sessionId, sessions.get(sessionId), state) } } : {}),
  }
  const worker = roles.route('primaryWorker')
  const agents = { engineer: { ...worker }, reviewer: { ...roles.route('reviewer') }, orchestrator: { ...roles.route('orchestrator') } }
  const core = H.bootCore(d, state.base, { executor: undefined, transport, generation: hooks.generation, faultPoint: hooks.faultPoint, novaExtra: { models: roles.catalog(), agents, executorKind: 'nova-parallel', executor: undefined, parallel, checks: { unit: UNIT }, limits: LIMITS, ...(hooks.novaExtra || {}) } })
  parallel.simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: worker, perRequestInputTokens: 500, perRequestOutputTokens: 100, protectedRoots: [core.dataRoot], isolatedRoots: hooks.isolatedRoots === undefined ? [wsRoot] : hooks.isolatedRoots })
  parallel.simple.attach(ctx)
  return { d, state, core, api: core.tasks, simple: parallel.simple, ctx, driver, parallel, sessions, roles, wsRoot }
}

module.exports = { H, boot, dirsWith, makeBarrier, makeTransport, planText, node, PLAN_NODES, READY, DEFAULT_STEPS, BUDGET, FIXTURE, UNIT, GOOD_ADD, GOOD_MUL, BAD_ADD, BAD_MUL, GOOD_INDEX, SHARED, ROLES, DOC, tick, sha, createNovaParallel, createNovaSimple }

'use strict'

/**
 * Shared fixture for the strategy-router suites: a REAL Controller core (enforced ownership, Nova Foundation enabled the way a trusted host would) with the
 * ADAPTIVE kind: the real router, the real Simple/Complex/Parallel drivers and the real Simple adapter, wired to a FAKE DSH agent surface (the EMv2 worker
 * emulated at the agent-loop event level; its tools really edit the task directory) and a SCRIPTED provider (classifier, orchestrator planner/assessor,
 * independent reviewer). N01-N04, the model/role registry and the Task API are the real modules. No network, no credential, no model.
 */

const fs = require('node:fs')
const path = require('node:path')

const H = require('./NovaControllerHarness.cjs')
const P = require('./NovaParallelHarness.cjs')
const { createFakeCtx, runTurn } = require('./FakeDshAgent.cjs')
const { createNovaSimple } = require('../../config/nexus/nova-simple.cjs')
const { createNovaComplex } = require('../../config/nexus/nova-complex.cjs')
const { createNovaParallel } = require('../../config/nexus/nova-parallel.cjs')
const { loadModelRoles } = require('../../config/nexus/model-roles.cjs')
const { createStrategyRouter } = require('../../config/nexus/strategy-router.cjs')

const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'nexus', 'nova-models.json'), 'utf8'))
const STRATS = ['simple', 'complex', 'parallel']
const registries = (doc = DOC) => Object.fromEntries(STRATS.map((s) => [s, loadModelRoles(doc, { strategy: s })]))

const READY = { decision: 'ready', reason: 'objective implemented' }
const comp = (id, size, dependsOn = [], extra = {}) => ({ id, title: 'Component ' + id, paths: [id + '.js'], size, dependsOn, ...extra })
/** A schema-valid classifier reply. `over` replaces any field. */
const classification = (over = {}) => JSON.stringify({ recommendedStrategy: 'simple', rationale: 'One agent can reasonably finish it.', difficulty: 'low', planningNeed: 'none', couplingRisk: 'low', components: [comp('c1', 's')], parallelOpportunities: [], uncertainties: ['code not inspected'], resourceImplications: { verificationWorkload: 'light', notes: 'unit tests' }, selfReportedConfidence: 'medium', ...over })
/** Three large independent modules and an integrator: the shape for which Parallel's measured overhead is worth paying. */
const PARALLEL_CLASSIFICATION = () => classification({ recommendedStrategy: 'parallel', rationale: 'Three big independent modules and an integrator.', difficulty: 'medium', planningNeed: 'helpful', components: [comp('add', 'xl'), comp('mul', 'xl'), comp('sub', 'xl'), comp('idx', 's', ['add', 'mul', 'sub'])], parallelOpportunities: [['add', 'mul', 'sub']] })
const COMPLEX_CLASSIFICATION = () => classification({ recommendedStrategy: 'complex', rationale: 'Coupled, hard, needs planning.', difficulty: 'high', planningNeed: 'required', couplingRisk: 'high', components: [comp('core', 'l'), comp('api', 'l', ['core'])] })

const AMBIGUOUS_PROMPT = 'Read README.md and implement what it asks: the modules add.js, mul.js and the entry index.js.'
const AMBIGUOUS_README = 'Implement:\n1. add.js exports add(a, b)\n2. mul.js exports mul(a, b)\n3. index.js re-exports add and mul.\n'
const FIX_PROMPT = 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.'
const FIX_FILES = { 'README.md': 'A tiny library.\n', 'add.js': H.BAD, 'add.test.js': "console.log('x')\n" }
const AMBIGUOUS_FILES = { 'README.md': AMBIGUOUS_README, 'index.js': 'module.exports = {}\n', 'add.test.js': "console.log('x')\n", 'mul.test.js': "console.log('x')\n" }

function makeTransport(state, hooks) {
  const base = H.makeTransport(state.base)
  return {
    async call(request) {
      const input = String(request.input)
      const kind = /STRATEGY CLASSIFIER/.test(input) ? 'classify' : /ORCHESTRATOR of a parallel coding team\. Several WORKER/.test(input) ? 'plan-parallel' : /You are the ORCHESTRATOR of a two-agent/.test(input) ? 'plan-complex' : /All worker nodes have finished and their results were integrated/.test(input) ? 'assess-parallel' : /The worker has just finished a turn/.test(input) ? 'assess-complex' : 'review'
      state.calls.push({ kind, model: request.model, provider: request.provider, maxOutputTokens: request.maxOutputTokens, responseFormat: request.responseFormat, reasoningEffort: request.reasoningEffort, timeoutMs: request.timeoutMs, input, at: Date.now(), workersRunning: state.active.size })
      if (kind === 'review') { state.base.reviewMode = state.reviewMode; state.base.varyFindings = state.varyFindings; return base.call(request) }
      const n = state.calls.filter((c) => c.kind === kind).length
      const usage = { tokens: { input: 200, output: 80, source: 'provider' }, cost: { source: 'unknown' } }
      const script = {
        classify: hooks.classify || (() => ({ text: classification() })),
        'plan-complex': hooks.planComplex || (() => ({ text: JSON.stringify({ summary: 'Fix it.', steps: [{ id: 's1', title: 'implement' }], acceptance: ['add works'], risks: [], workerBrief: 'Implement the task, run the tests, fix failures.' }) })),
        'assess-complex': hooks.assessComplex || (() => ({ text: JSON.stringify(READY) })),
        'plan-parallel': hooks.planParallel || (() => ({ text: P.planText() })),
        'assess-parallel': hooks.assessParallel || (() => ({ text: JSON.stringify(READY) })),
      }[kind]
      const spec = await script(n, input, state)
      if (spec.throw) throw new Error(spec.throw)
      if (spec.http) return { ok: false, status: spec.http, error: 'down' }
      return { ok: true, text: spec.text, usage: spec.usage || usage, reportedModel: request.model, ...(spec.finish ? { finish: spec.finish } : {}) }
    },
  }
}

function dirsWith(scratch, label, files) {
  const d = H.dirs(scratch, label)
  for (const [rel, text] of Object.entries(files)) { const f = path.join(d.workspace, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
  return d
}

/**
 * hooks: files, classify, planComplex, assessComplex, planParallel, assessParallel, steps(nodeId,info), simpleSteps, complexSteps, route{...policy overrides}, force,
 *        noClassifier, registries, available{parallel:false...}, isolation:false, attest, faultPoint, generation, dirs, defaultBudget, limits, maxConcurrent, requireConfinedShell.
 */
function boot(scratch, label, hooks = {}) {
  const d = hooks.dirs || dirsWith(scratch, label, hooks.files || FIX_FILES)
  const regs = hooks.registries || registries(hooks.doc)
  const roles = regs.parallel.ok ? regs.parallel : regs.simple
  const state = { calls: [], base: { calls: [] }, active: new Set(), starts: [], prompts: new Map(), sessions: new Map(), peak: 0, reviewMode: undefined, cancelled: [] }
  const ctx = createFakeCtx(); const turns = new Map()
  const transport = makeTransport(state, hooks)
  const wsRoot = hooks.workspacesRoot || path.join(d.root, 'worker-workspaces')
  const worker = roles.route('primaryWorker')
  const attest = hooks.attest || (() => ({ ok: true, reason: 'test-composition' }))
  const ports = {
    sessions: state.sessions,
    async createSession(r) { state.sessions.set(r.sessionId, { workspace: r.workspaceRoot, nodeId: r.nodeId || null, strategy: r.nodeId ? 'parallel' : 'single' }); if (hooks.onCreate) await hooks.onCreate(r, state) },
    async prepare() {},
    async prompt(r) {
      const info = state.sessions.get(r.sessionId); state.prompts.set(r.sessionId, r.text)
      const steps = info.nodeId
        ? (hooks.steps ? hooks.steps(info.nodeId, info) : (P.DEFAULT_STEPS[info.nodeId] ? P.DEFAULT_STEPS[info.nodeId]() : [{ tools: [] }]))
        : (hooks.simpleSteps ? hooks.simpleSteps(r) : [{ tools: [{ write: ['add.js', H.GOOD] }] }])
      state.active.add(r.sessionId); state.starts.push({ sessionId: r.sessionId, nodeId: info.nodeId, at: Date.now() }); state.peak = Math.max(state.peak, state.active.size)
      const binding = adaptiveSimple.bindingOf(r.sessionId)
      turns.set(r.sessionId, runTurn({ ctx, sessionId: r.sessionId, workspace: info.workspace, steps, route: binding ? { provider: binding.provider, model: binding.model, reasoningEffort: binding.reasoningEffort } : worker, turn: 1 }).finally(() => { state.active.delete(r.sessionId) }))
    },
    async awaitTurnEnd(sessionId, options) {
      if (hooks.awaitTurnEnd) return hooks.awaitTurnEnd(sessionId, options, () => turns.get(sessionId))
      const record = await turns.get(sessionId)
      return { reason: record.error ? 'error' : 'end', error: record.error && record.error.message }
    },
    async cancelTurn(sessionId) { state.cancelled.push(sessionId); if (hooks.onCancel) hooks.onCancel(sessionId) },
    ...(hooks.inspectSession ? { async inspectSession(sessionId) { return hooks.inspectSession(sessionId, state.sessions.get(sessionId), state) } } : {}),
  }
  const complexDriver = createNovaComplex({ roles: regs.complex.ok ? regs.complex : roles, transport })
  const parallelDriver = createNovaParallel({ roles: regs.parallel.ok ? regs.parallel : roles, transport, maxConcurrent: hooks.maxConcurrent || 3, maxNodes: hooks.maxNodes || 4 })
  const adaptiveSimple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: worker, perRequestInputTokens: 500, perRequestOutputTokens: 100, protectedRoots: [d.dataRoot], isolatedRoots: hooks.isolation === false ? [] : [wsRoot], ...(hooks.shell ? { shell: hooks.shell } : {}), ...(hooks.jobs ? { jobs: hooks.jobs } : {}) })
  const built = createStrategyRouter({ registries: regs, roles, transport: hooks.noClassifier ? undefined : transport, policy: hooks.policy, force: hooks.force })
  const router = hooks.routerWrap ? hooks.routerWrap(built) : built
  const strategies = {
    simple: { simple: adaptiveSimple, attest, ports },
    complex: { driver: complexDriver, simple: adaptiveSimple, attest, ports },
    parallel: { driver: parallelDriver, simple: adaptiveSimple, attest, ports, workspacesRoot: wsRoot },
  }
  for (const [s, off] of Object.entries(hooks.available || {})) if (off === false) delete strategies[s]
  const agents = { engineer: { ...worker }, reviewer: { ...roles.route('reviewer') }, orchestrator: { ...roles.route('orchestrator') }, classifier: (() => { try { return { ...roles.route('classifier') } } catch { return {} } })() }
  const core = H.bootCore(d, state.base, { executor: undefined, transport, generation: hooks.generation, faultPoint: hooks.faultPoint, novaExtra: { models: roles.catalog(), agents, reviewerPolicyFor: (route) => roles.reviewerPolicy({ route }), executorKind: 'nova-adaptive', executor: undefined, adaptive: { router, strategies, defaultBudget: hooks.defaultBudget || { requests: 120, tokens: 3000000 }, ...(hooks.requireConfinedShell ? { requireConfinedShell: true } : {}) }, checks: { unit: H.UNIT_CHECK, calc: P.UNIT }, limits: hooks.limits || { maxRequests: 200, maxTokens: 6000000 }, ...(hooks.novaExtra || {}) } })
  adaptiveSimple.attach(ctx)
  return { d, state, core, api: core.tasks, simple: adaptiveSimple, ctx, router, strategies, roles, regs, wsRoot, ports, transport }
}

const PRINCIPALS = H.principals
const calls = (state, kind) => state.calls.filter((c) => c.kind === kind)

module.exports = { H, P, boot, dirsWith, registries, DOC, STRATS, classification, comp, PARALLEL_CLASSIFICATION, COMPLEX_CLASSIFICATION, READY, FIX_PROMPT, FIX_FILES, AMBIGUOUS_PROMPT, AMBIGUOUS_FILES, AMBIGUOUS_README, PRINCIPALS, calls, makeTransport }

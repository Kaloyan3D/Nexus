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
const { createNovaContinuum, ANCHOR_KIND } = require('../nova-continuum.cjs')
const { readNovaSettings, CONTINUUM_MODES } = require('../continuum-settings.cjs')
const { readNovaJobs } = require('../nova-jobs-settings.cjs')
const { createNovaComplex } = require('../nova-complex.cjs')
const { createNovaParallel } = require('../nova-parallel.cjs')
const { createStrategyRouter } = require('../strategy-router.cjs')
const { createSentryHoldBridge, createSentryShadow, createLimaRuntimeProbe } = require('../sentry-integration.cjs')
const { createSentryCli } = require('../sentry-cli.cjs')
const { createLifecycleManager } = require('../nova-lifecycle.cjs')
const sessionOrigin = require('../session-origin.cjs')
const { createOperatorPresence, osDialogProvider } = require('../operator-presence.cjs')
const { createNovaShell } = require('../nova-shell.cjs')
const { createNovaSettings, ORCHESTRATOR_OUTPUT_CAP } = require('../nova-settings.cjs')
const { discoverCatalog, findModel } = require('../model-catalog.cjs')
const { createDshModelTransport, scrub } = require('../dsh-model-transport.cjs')
const SentryContract = require('../sentry-contract.cjs')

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

// real mode: the N03 deterministic check is the synthetic project's OWN smoke test (the independent acceptance of the qualification fixtures is never given to any agent)
const SMOKE_CHECK = { kind: 'test', version: '1', argv: [process.execPath, 'test/smoke.test.js'], expect: { completionMarker: '^smoke ok$' } }
// real mode ALSO admits the versioned deterministic security regression (nexus.security-regression/1): a reproduced critical defect class (prototype pollution through attacker-controlled text) must not be
// accepted because one stochastic QA scan missed it. The composition is hash-pinned by the activation, so it pins the exact pack bytes too.
const SECURITY_PACK = require('./security-regression-pack.cjs')
const SECURITY_PACK_DIGEST = '9104fd8aa353d2fcc906500d26e1657eabf66fea750536d9290020cea58e9aee'
if (SECURITY_PACK.digest() !== SECURITY_PACK_DIGEST || SECURITY_PACK.VERSION !== 'nexus.security-regression/1') throw new Error('the security regression pack is not the version this composition pins')
const SECURITY_CHECK = SECURITY_PACK.SECURITY_CHECK
// the bounded repair policy of the audited P2.5 single-agent S3 plan (tests/fixtures/sentry-qualification/campaign-plan.json, scenario S3 repairPolicy)
// The P2.5 plan's repair budget (17 requests / 220k tokens) drove Nova Simple directly; with the REAL strategy router the repair task is routed like any task, and the router refuses
// Simple below 240,000 tokens (it includes the reviewer): the first real run of this composition hit exactly that (STRATEGY_REFUSED, repair budget-exceeded). The repair budget therefore
// stays bounded but above the router's minimum; cycles and scans keep the audited single-agent limits (one cycle, one finding per cycle), a second pass per finding is allowed only if an operator grants a cycle.
// The SAME policy must reach both the repair controller (task budget) and the verifier (the limits the ledger records and enforces): the first real run passed it to the manager only, so
// the ledger enforced the defaults. One cycle plus one more only if an operator grants it or a final-QA finding needs it within the second allowed cycle.
// Scan budget arithmetic (every Sentry run after a repair began counts, the final Full QA included; an operator grant raises maxCycles but never maxScans). Units: a cycle = verification run + its own
// retest (2), its in-cycle revalidation (1, optional, skipped when it would not fit), the final Full QA (1, mandatory, reserved by the admission policy). With maxCycles 2 and ONE granted cycle that is
// 3 cycles x (2 + 1) + the final QA = 10, so a granted cycle stays fundable even when every cycle revalidated. 6 stranded the first two gated features (the granted cycle's final QA was refused); 8 funded
// the grant only while no revalidation ran. The value applies to NEW features only: a ledger freezes its limits when its first repair cycle starts.
const REAL_REPAIR = { repair: { maxCycles: 2, maxPerFinding: 2, maxScans: 10, maxRequests: 40, maxTokens: 500000, timeMs: 1800000, findingsPerCycle: 1 } }
const AUTHORIZED_QA_AGENTS = Object.freeze(['opencode'])
/**
 * OWNER DECISION for the paired Continuum benchmark (stage 1): no benchmark or per-agent token ceiling may end a valid task. Every budget and
 * time allowance below is raised far beyond what a task can use; admission, accounting, tool, route and egress policy are unchanged. Only the
 * activation scenarios `bench-force-simple` and `bench-force-complex` select it, and both compared arms run with the same scenario.
 */
const BENCH_STAGE1 = Object.freeze({
  task: { requests: 2000, tokens: 200000000 },
  sessionTimeoutMs: 60 * 60 * 1000,
  policy: { ceiling: { requests: 1000, tokens: 150000000 }, shapes: { reviewer: { requests: 1, tokens: 2000000 }, simple: { worker: { preferred: { requests: 1000, tokens: 150000000 } } }, complex: { orchestrator: { preferred: { requests: 40, tokens: 4000000 } }, worker: { preferred: { requests: 1000, tokens: 150000000 } } } } },
  repair: { repair: { ...REAL_REPAIR.repair, maxRequests: 1000, maxTokens: 100000000, timeMs: 60 * 60 * 1000 } },
})
/**
 * The guard in front of every mutating Sentry call of real and intercepted mode: a run or retest may name ONLY the agents pinned to the
 * feature that owns the Sentry project, all of them for a start, and only agents the connected runtime was set up to offer.
 */
function pinnedAgentGuard(offered, pinnedForProject) {
  const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && [...a].sort().join() === [...b].sort().join()
  return (method, args) => {
    if (method !== 'runStart' && method !== 'runRetest') return null
    const o = (args && args[0]) || {}
    const pinned = pinnedForProject(o.projectId)
    if (!pinned) return 'no pinned Sentry agent selection is known for project ' + String(o.projectId)
    const outside = pinned.filter((a) => !offered().includes(a))
    if (outside.length) return 'the pinned agent(s) ' + JSON.stringify(outside) + ' are not offered by the connected Sentry runtime'
    if (method === 'runStart' && !sameSet(o.agents, pinned)) return 'a Sentry start must name exactly the pinned agents ' + JSON.stringify(pinned) + ', not ' + JSON.stringify(o.agents === undefined ? null : o.agents)
    if (method === 'runRetest' && !(o.who === 'all' && sameSet(o.agents, pinned))) return 'a Sentry retest must use the explicit form (who all) naming exactly the pinned agents ' + JSON.stringify(pinned) + ', not who ' + JSON.stringify(o.who) + ' agents ' + JSON.stringify(o.agents === undefined ? null : o.agents)
    return null
  }
}
const FAKE_TIMING = { pollMs: 50, monitorDeadlineMs: 15000, settleMs: 50, settleAttempts: 4, readRetries: 3, cancelWaitMs: 500, maxStatusErrors: 5 }

/** Why DSH says a turn failed (the provider's or adapter's own words), bounded and with anything key-shaped removed; null when it says nothing. */
function turnFailure(reason) {
  const f = reason && (reason.failure || reason.error)
  const said = typeof f === 'string' ? f : f && (f.message || f.code)
  return said ? scrub((f && f.status ? 'HTTP ' + f.status + ': ' : '') + said) : null
}

/** The descriptor a broker wrote: owner-only regular file, schema, a live broker process, the single authorized provider/agent, names and paths only (no credential). */
function readBrokerDescriptor(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('real mode: no broker descriptor')
  let st; try { st = fs.lstatSync(file) } catch { throw new Error('real mode: the Sentry broker descriptor is missing (start tests/live/NovaSentryLimaBroker.mjs first)') }
  if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || st.size > 8192 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw new Error('real mode: the broker descriptor must be an owner-only regular file')
  const d = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!d || d.schema !== 'nexus.sentry-broker/1' || !Number.isInteger(d.pid)) throw new Error('real mode: unrecognized broker descriptor')
  try { process.kill(d.pid, 0) } catch { throw new Error('real mode: the Sentry broker process is not running') }
  // the only provider the QA runtime may be set up with is unchanged; WHICH agents it set up is now its own (a non-empty set of known identities)
  if (d.provider !== 'opencode-go') throw new Error('real mode: the broker is not the OpenCode Go configuration')
  if (!Array.isArray(d.agents) || !d.agents.length || d.agents.some((a) => !SentryContract.AGENTS.includes(a)) || new Set(d.agents).size !== d.agents.length) throw new Error('real mode: the broker does not name the Sentry agents it set up')
  for (const k of ['executable', 'importRoot']) if (typeof d[k] !== 'string' || !path.isAbsolute(d[k]) || !fs.existsSync(d[k])) throw new Error('real mode: broker descriptor path missing: ' + k)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(String(d.instance)) || !d.cliEnv || typeof d.cliEnv.HOME !== 'string' || typeof d.cliEnv.TMPDIR !== 'string') throw new Error('real mode: broker descriptor is incomplete')
  return Object.freeze({ executable: d.executable, importRoot: d.importRoot, instance: d.instance, cliEnv: Object.freeze({ HOME: d.cliEnv.HOME, TMPDIR: d.cliEnv.TMPDIR }), agents: Object.freeze([...d.agents]), provider: String(d.provider || ''), model: d.model, variant: d.variant, runtimeVersion: d.runtimeVersion })
}

/** The Continuum runtime over the task journal, or null. A settings file that cannot be read leaves Continuum off and says so. */
function continuumFor({ installRoot, dataRoot, log, parts }) {
  const file = path.join(dataRoot, 'nexus-settings.yaml')
  if (!fs.existsSync(file)) return null
  const load = require('node:module').createRequire(path.join(installRoot, 'app', 'package.json'))
  let settings = null
  try { settings = readNovaSettings(load('js-yaml').load(fs.readFileSync(file, 'utf8'))) } catch (error) { log({ event: 'nova-continuum-settings-unreadable', error: String(error && error.message).slice(0, 200) }); return null }
  if (!settings.continuum) return null
  const INTERNAL = { kind: 'internal' }
  const runtime = createNovaContinuum({
    log,
    config: CONTINUUM_MODES[settings.mode],
    records: {
      view: (taskId) => parts().store.getTask(INTERNAL, taskId),
      anchor: ({ taskId, attemptId, opKey, payload }) => parts().store.recordObservation(INTERNAL, { taskId, attemptId, kind: ANCHOR_KIND, opKey, subjectDigest: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex'), payload }),
    },
  })
  log({ event: 'nova-continuum-enabled', mode: settings.mode })
  return { runtime, adapterOptions: { continuum: runtime, createUserMessage: load('@deepseek-ai/dsh-llm').createUserMessage } }
}

/**
 * @param {{ ctx: object, installRoot: string, dataRoot: string, activation: object, log?: Function }} args
 * @returns {{ nova: object, afterCore: (core: object) => object }}
 */
/**
 * OWNER DECISION for this DEVELOPMENT activation only: model pre-verification is not a prerequisite for selecting a model. Every model DSH
 * lists may serve any role. Provider authorization, existence, DSH reasoning levels and limits, pins, request guards and budgets still apply,
 * and a model that cannot do its job fails the task. Production code defaults to `required`; set this back to `required` to restore it here.
 */
const MODEL_VERIFICATION = 'optional'

function compose({ ctx, installRoot, dataRoot, activation, log = () => {} }) {
  const scenario = activation.summary.scenario
  // `provider` mode (owner-authorized paid inference): the WORKER runs on its real DSH route and the independent reviewer on the real provider; the strategy classifier stays the
  // scripted double (it always answers Simple: only Simple is wired here) and the QA runtime stays the deterministic fake `sentry`. The key is read BY NAME from the host's own
  // environment when a call is made, never logged, returned or written; without it the composition refuses to load and nothing is enabled.
  // `real` mode goes further: the strategy router's classifier is the real role-routed model too, and the QA runtime is the REAL audited Sentry runtime in the Lima guest, reached
  // only through the real `sentry cli` launcher of a broker the operator started (tests/live/NovaSentryLimaBroker.mjs; the activation record names its descriptor). The Nexus
  // side keeps its single-agent guard: a start must name exactly the one authorized QA agent and a retest must use the explicit form.
  const liveMode = activation.summary.mode === 'real'
  // `intercepted` (test only): the real mode composition with all three strategies and the DSH transport, but the deterministic fake `sentry`
  // instead of the Lima runtime. It is meant for a host whose provider requests are answered by a test interceptor.
  const intercepted = activation.summary.mode === 'intercepted'
  // `simulated-sentry`: the real mode composition with real inference, and the same fake `sentry` in place of the Lima runtime
  const simulatedQA = activation.summary.mode === 'simulated-sentry'
  // `desktop` (R4/R5): real inference and the INSTALLED Sentry desktop app (its own runtime and Lima VM) through the desktop connector; the benchmark
  // modes above stay as they are
  const desktopMode = activation.summary.mode === 'desktop'
  const realMode = liveMode || intercepted || simulatedQA || desktopMode
  const providerMode = activation.summary.mode === 'provider' || realMode
  if (providerMode && !process.env.OPENCODE_API_KEY) throw new Error('provider mode: the host environment has no OPENCODE_API_KEY')   // intercepted mode runs with a placeholder
  const broker = liveMode ? readBrokerDescriptor(activation.brokerDescriptor) : null
  const forced = /^(bench-)?force-(simple|complex|parallel)$/.exec(scenario)
  const bench = forced && forced[1] ? BENCH_STAGE1 : null
  if (bench) log({ event: 'nova-bench-profile', profile: 'stage1', task: bench.task, sessionTimeoutMs: bench.sessionTimeoutMs, ceiling: bench.policy.ceiling })
  if (forced && !realMode) throw new Error('a forced strategy scenario needs real mode')
  const forceStrategy = forced ? forced[2] : null
  const doc = JSON.parse(fs.readFileSync(path.join(nexusDir, 'nova-models.json'), 'utf8'))
  const regs = Object.fromEntries(['simple', 'complex', 'parallel'].map((strategy) => [strategy, loadModelRoles(doc, { strategy, verification: MODEL_VERIFICATION })]))
  if (!regs.simple.ok) throw new Error('the development composition needs a valid model role registry: ' + regs.simple.problems.join('; '))
  const roles = regs.parallel.ok ? regs.parallel : regs.simple
  const worker = roles.route('primaryWorker'); const reviewer = roles.route('reviewer')
  const service = (name) => { try { return ctx.get(name) } catch { return undefined } }
  let core = null

  // ── the scripted provider for the Controller-side roles (classifier, independent reviewer) ──
  const scriptedTransport = { async call(request) {
    const input = String(request.input)
    if (/STRATEGY CLASSIFIER/.test(input)) return { ok: true, text: CLASSIFICATION, usage: USAGE, reportedModel: request.model }
    const nonce = /reviewNonce: (\S+)/.exec(input)
    if (!nonce) return { ok: false, status: 400, error: 'development transport: unsupported prompt' }
    const bad = /a - b/.test(input.includes('=== FILES OF THE CANDIDATE') ? input.slice(input.indexOf('=== FILES OF THE CANDIDATE')) : input)
    return { ok: true, text: JSON.stringify({ reviewNonce: nonce[1], verdict: bad ? 'fail' : 'pass', summary: 'development scripted review', findings: [] }), usage: USAGE, reportedModel: request.model }
  } }

  // The classifier, orchestrator and reviewer calls go through DSH's own model service: whatever provider a route names, with DSH's endpoint and key.
  const transport = providerMode
    ? (() => { const real = createDshModelTransport({ llm: () => service('llm'), timeoutMs: 120000, log }); return { call: (request, signal) => (!realMode && /STRATEGY CLASSIFIER/.test(String(request.input)) ? scriptedTransport.call(request) : real.call(request, signal)) } })()
    : scriptedTransport

  // THE Nova assignment configuration (Settings, Model Registry) and the two live sources it is checked against: DSH's catalog and Sentry's agent list.
  const settings = createNovaSettings({ file: path.join(dataRoot, 'nexus', 'nova', 'model-settings.json'), document: doc, knownAgents: SentryContract.AGENTS, verification: MODEL_VERIFICATION })
  // the last catalog DSH reported; refreshed by every settings read, lifecycle start and lifecycle step
  let lastCatalog = null
  const catalog = async () => { const c = await discoverCatalog(service('llm'), { providerState: core && typeof core.providerState === 'function' ? (id) => core.providerState(id) : null }); if (c.ok) lastCatalog = c; return c }
  /** The live facts admission needs about a route with no verification record: it exists only if DSH lists it. */
  const declaredRoute = (provider, model) => {
    const found = findModel(lastCatalog, provider, model).model
    if (!found) return null
    const recorded = doc.providers[provider] || {}
    return { contextTokens: found.contextWindow, maxOutputTokens: found.outputLimit, usageReporting: recorded.usageReporting || 'partial', billing: recorded.billing || 'unknown' }
  }
  let sentryCli = null
  let lifecycleManager = null
  async function sentryAgents() {
    if (!sentryCli) return { connected: false, reason: 'the Sentry runtime is not attached yet', agents: [] }
    let r
    try { r = await sentryCli.agentList() } catch (error) { return { connected: false, reason: 'the Sentry runtime did not answer: ' + String(error && error.message || error).slice(0, 120), agents: [] } }
    if (!r || r.kind !== 'ok' || !r.data || !Array.isArray(r.data.agents)) return { connected: false, reason: 'the Sentry runtime did not return its agent list', agents: [] }
    return {
      connected: true, runtime: liveMode ? 'Sentry ' + String(broker.runtimeVersion || '') + ' (Lima)' : 'development test double (no QA agent runs)',
      agents: r.data.agents.filter((a) => a && SentryContract.AGENTS.includes(a.id)).map((a) => {
        const offered = !liveMode || broker.agents.includes(a.id)
        return {
          id: a.id, name: String(a.displayName || a.id).slice(0, 80), harness: String(a.harness || '').slice(0, 60),
          connection: liveMode && offered && a.id === 'opencode' && broker.provider ? broker.provider + '/' + String(broker.model || '') : null,
          status: !offered ? 'not set up on this host' : String(a.status || (a.configured ? 'configured' : 'unconfigured')).slice(0, 40),
          ready: offered && a.configured === true && a.binaryAvailable !== false,
        }
      }),
    }
  }
  const settingsService = Object.freeze({
    async view() { const [c, a] = await Promise.all([catalog(), sentryAgents()]); return { ...settings.view(c, a), sentryRuntime: a.runtime || null } },
    async save(input) { const [c, a] = await Promise.all([catalog(), sentryAgents()]); return settings.save(input, { catalog: c, agents: a }) },
    reset() { return settings.reset() },
    /** What a lifecycle start takes and checks (nova-lifecycle.cjs). */
    snapshot: async () => settings.snapshot(await catalog()),
    async problems(snapshot) { const [c, a] = await Promise.all([catalog(), sentryAgents()]); return settings.snapshotProblems(snapshot, c, a) },
  })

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
      sessionOrigin.writeOrigin(dataRoot, { sessionId: r.sessionId, origin: providerMode && !intercepted ? 'provider' : 'scripted-test-double', basis: intercepted ? 'development activation (intercepted mode): the worker turns run on the configured DSH route and a test interceptor answers the provider requests' : providerMode ? 'development activation (provider mode): the worker turns run on the configured DSH provider route; this composition does not intercept them' : 'development activation: worker model answers are produced by the composition test double (llm/stream listener)', activationId: activation.summary.activationId, scenario })
      armTurn(r.sessionId); owned.set(r.sessionId, { workspaceRoot: r.workspaceRoot })
      const registry = service('workspaceRegistry'); const controller = service('sessionController')
      if (!registry || !controller) throw new Error('DSH services unavailable')
      let workspace
      if (r.nodeId) {
        // a Parallel worker's isolated directory is its OWN DSH workspace: the real tool executor and sandbox resolve paths against it (the directory was allocated by the Controller)
        const wc = service('workspaceController'); if (!wc) throw new Error('the DSH workspace controller is unavailable')
        const registered = await wc.create({ path: r.workspaceRoot }); workspace = registered && registered.workspace
      } else workspace = await registry.resolveByPath(r.workspaceRoot)
      if (!workspace) throw new Error('the task workspace is not registered with DSH')
      const created = await controller.create({ sessionId: r.sessionId, workspaceId: workspace.id ?? workspace.workspaceId, agentPreset: r.agentPreset })
      return created && created.sessionId
    },
    async prepare() {},
    async prompt(r) {
      // declared BEFORE it is sent: the native chat guard drops every other input a worker session receives
      if (core && typeof core.authorizeWorkerPrompt === 'function') core.authorizeWorkerPrompt(r.sessionId, r.requestId)
      const prior = turnEnds.get(r.sessionId); if (prior && prior.done) armTurn(r.sessionId)
      await service('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal)
    },
    async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); const reason = await Promise.race([t ? t.promise : timeout, timeout]); return reason === 'error' && t && t.detail ? { reason, error: t.detail } : { reason } },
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
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end' || !owned.has(session.id) || !turnEnds.has(session.id)) return
    const turn = turnEnds.get(session.id); const reason = (event.data && event.data.reason) || {}
    turn.detail = turnFailure(reason)
    turn.resolve(classifyTurnEnd(reason.kind))
  })

  // ── the Nova composition: router + the Simple strategy over the ports above ──
  // the OS-confined shell (macOS Seatbelt; fails closed elsewhere): bash is available to the worker only where it can be confined, exactly as on the live hosts
  const shell = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [dataRoot] })
  // NX-08: the same `nova-jobs` setting the preset composer read; a previous host's leftover process groups are ended before any session exists
  let jobs = { enabled: false, maxProcesses: 4 }
  try { jobs = readNovaJobs(require('node:module').createRequire(path.join(installRoot, 'app', 'package.json'))('js-yaml').load(fs.readFileSync(path.join(dataRoot, 'nexus-settings.yaml'), 'utf8'))) } catch (error) { if (!error || error.code !== 'ENOENT') log({ event: 'nova-jobs-settings-unreadable', error: String(error && error.message).slice(0, 200) }) }
  if (shell.available() && typeof shell.sweep === 'function') shell.sweep().then((r) => { if (r.killed) log({ event: 'nova-processes-swept', killed: r.killed, confirmed: r.confirmed }) }, () => {})
  // Real mode composes ALL THREE strategies behind the one router (the existing drivers, unchanged). Parallel workers run in isolated directories OUTSIDE the Controller's data root,
  // under the adapter's trusted isolated root; each directory is registered as its own DSH workspace when its session is created.
  const wsRoot = realMode ? (() => { const d = path.join(process.env.TMPDIR || require('node:os').tmpdir(), 'nova-worker-workspaces'); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return fs.realpathSync(d) })() : null
  // Nexus Continuum V3, only when this installation's settings enable it (the same file the preset composer read)
  const continuum = continuumFor({ installRoot, dataRoot, log, parts: () => { const r = core.nova.ensure(); if (!r.ok) throw new Error('the Nova Foundation is not ready'); return r.data } })
  const simple = createNovaSimple({ ...(continuum ? continuum.adapterOptions : {}), log, foundation: { ensure: () => core.nova.ensure() }, route: worker, perRequestInputTokens: 24000, perRequestOutputTokens: realMode ? 8192 : 4096, protectedRoots: [dataRoot], jobs, ...(wsRoot ? { isolatedRoots: [wsRoot] } : {}), shell })
  const attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'development-composition: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
  const router = createStrategyRouter({ registries: regs, roles, transport, configFor: (host, view) => settings.configForTask(host, view, lastCatalog), ...(forceStrategy ? { force: forceStrategy } : {}), ...(bench ? { policy: bench.policy } : {}) })
  const holdBridge = createSentryHoldBridge()
  const agents = { engineer: { ...worker }, reviewer: { ...reviewer }, orchestrator: { ...roles.route('orchestrator') }, classifier: (() => { try { return { ...roles.route('classifier') } } catch { return {} } })() }
  // limits and orchestrator settings are those of the audited router live campaign (tests/live/NexusNovaRouter.Live.mjs)
  const complexDriver = realMode ? createNovaComplex({ roles: regs.complex, transport, maxRounds: 2, callOutputTokens: ORCHESTRATOR_OUTPUT_CAP, orchestratorReasoningEffort: 'low' }) : null
  const parallelDriver = realMode ? createNovaParallel({ roles: regs.parallel, transport, maxConcurrent: 3, maxNodes: 6, callOutputTokens: ORCHESTRATOR_OUTPUT_CAP, orchestratorReasoningEffort: 'low' }) : null
  const strategies = { simple: { simple, attest, ports }, ...(realMode ? { complex: { driver: complexDriver, simple, attest, ports }, parallel: { driver: parallelDriver, simple, attest, ports, workspacesRoot: wsRoot } } : {}) }
  const nova = {
    modelPolicy: { verification: MODEL_VERIFICATION, declared: declaredRoute },
    enabled: true, models: roles.catalog(), agents, transport, checks: { unit: realMode ? SMOKE_CHECK : UNIT_CHECK, ...(realMode ? { security: SECURITY_CHECK } : {}) }, checkSandbox: shell, executorKind: 'nova-adaptive',
    adaptive: { router, strategies, defaultBudget: bench ? { ...bench.task } : realMode ? { requests: 150, tokens: 3000000 } : providerMode ? { requests: 60, tokens: 800000 } : { requests: 150, tokens: 3000000 } },
    sessionTimeoutMs: bench ? bench.sessionTimeoutMs : realMode ? 900000 : providerMode ? 600000 : 120000, limits: bench ? { maxRequests: bench.task.requests, maxTokens: bench.task.tokens } : realMode ? { maxRequests: 200, maxTokens: 4000000 } : providerMode ? { maxRequests: 100, maxTokens: 2000000 } : { maxRequests: 200, maxTokens: 6000000 }, ...(realMode ? { reviewerMaxOutputTokens: 12288 } : {}), reviewerPolicy: roles.reviewerPolicy(), reviewerPolicyFor: (route) => roles.reviewerPolicy({ route }), sentryHold: holdBridge,
  }

  // Provider and real modes spend real money and act on real agents: every privileged OPERATOR action (gate decisions, hold resolution, override, review waiver) needs a human at the host
  // to approve a native dialog (operator-presence.cjs). The owner principal alone is not proof of a person: an AI agent driving the owner's browser session holds it too.
  const operatorPresence = providerMode ? createOperatorPresence({ provider: osDialogProvider(), log }) : null

  return {
    nova,
    settings: settingsService,
    ...(operatorPresence ? { operatorPresence } : {}),
    /** Called once the Foundation is ready (the host holds ownership): the Sentry shadow and THE lifecycle manager. Returns the manager; the host attaches it. */
    afterCore(controllerCore) {
      core = controllerCore
      const detach = simple.attach(ctx)
      let shadow; let fakeSentry = null
      // every Sentry step of a feature uses the agents pinned to it when its lifecycle started
      const agentsFor = (featureId) => (lifecycleManager ? lifecycleManager.sentryAgentsOf(featureId) : null)
      const pinnedForProject = (projectId) => {
        for (const featureId of shadow.ledger.listFeatures()) if (shadow.ledger.view(featureId).projectId === projectId) return agentsFor(featureId) || [...AUTHORIZED_QA_AGENTS]
        return null
      }
      // real and intercepted mode: every start/retest is checked against the feature's pinned agents BEFORE it is sent, and every mutating CLI call and
      // run-status change is appended to a durable evidence log (request summaries and response envelopes, no credential: the CLI never sees one)
      const guarded = (rawCli, offered) => {
        const S3E = require(path.join(installRoot, 'tests', 'lib', 'S3Evidence.cjs'))
        const cliLog = []; const logFile = path.join(dataRoot, 'nexus', 'nova', 'sentry-cli-evidence.jsonl'); fs.mkdirSync(path.dirname(logFile), { recursive: true })
        cliLog.push = function (...entries) { fs.appendFileSync(logFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 }); return Array.prototype.push.apply(this, entries) }
        return S3E.recordingCli(rawCli, cliLog, undefined, { guard: pinnedAgentGuard(offered, pinnedForProject) })
      }
      if (desktopMode) {
        // the installed desktop app: discovered from the OPERATOR's home and temp directory (the host process runs with isolated ones), the packaged
        // 2.0.4 CLI launcher (digest-pinned by its build record), started in the background when needed, the guest probe on the app's own Lima
        const Desktop = require('../sentry-desktop-connector.cjs')
        const launcher = process.env.NEXUS_SENTRY_CLI_LAUNCHER || path.join(installRoot, 'runtime', 'sentry-cli', '2.0.4', 'sentry')
        let pinned = null; try { pinned = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'BUILD.json'), 'utf8')).launcherSha256 } catch { throw new Error('desktop mode: the packaged Sentry CLI has no build record next to ' + launcher + ' (scripts/Build-SentryCli.mjs)') }
        const home = process.env.NEXUS_SENTRY_DESKTOP_HOME; const tmp = process.env.NEXUS_SENTRY_DESKTOP_TMPDIR || Desktop.operatorTmpdir()
        if (!home || !tmp) throw new Error('desktop mode: the operator HOME and TMPDIR are required (NEXUS_SENTRY_DESKTOP_HOME / NEXUS_SENTRY_DESKTOP_TMPDIR)')
        const connector = Desktop.createDesktopConnector({ home, tmpdir: tmp, launcher, allowedSha256: [pinned], log })
        sentryCli = connector.cli
        const probe = async () => { const r = await connector.ensureReady(); if (!r.ok) return { includeAllImport: 'unknown', via: 'desktop-not-ready' }; const o = await connector.observe(); return createLimaRuntimeProbe({ instance: o.instance || 'sentry-linux', limactl: connector.lima.limactl, limaHome: connector.lima.limaHome, home })() }
        shadow = createSentryShadow({ core, holdBridge, cli: guarded(sentryCli, () => SentryContract.AGENTS), importRoot: path.join(dataRoot, 'nexus', 'nova', 'desktop-sentry-import'), runtimeProbe: probe, agentsFor, allowFakeEvidence: false,
          timing: { pollMs: 3000, monitorDeadlineMs: 1500000, settleMs: 3000, runTimeoutMs: 1200000, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4 } })
      } else if (liveMode) {
        // the REAL Sentry runtime (Lima) through the real launcher
        sentryCli = createSentryCli({ executable: broker.executable, baseEnv: { PATH: process.env.PATH, LIMA_HOME: process.env.LIMA_HOME }, env: { HOME: broker.cliEnv.HOME, TMPDIR: broker.cliEnv.TMPDIR } })
        shadow = createSentryShadow({ core, holdBridge, cli: guarded(sentryCli, () => broker.agents), importRoot: broker.importRoot, runtimeProbe: createLimaRuntimeProbe({ instance: broker.instance }), agents: [...AUTHORIZED_QA_AGENTS], agentsFor, retestWho: 'all', triage: REAL_REPAIR, allowFakeEvidence: false, skipAgentReadiness: false,
          timing: { pollMs: 3000, monitorDeadlineMs: 1500000, settleMs: 3000, runTimeoutMs: 1200000, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4 } })
      } else {
        const Fake = require(path.join(installRoot, 'tests', 'lib', 'FakeSentryCli.cjs'))
        const sentryDir = path.join(dataRoot, 'nexus', 'nova', 'dev-sentry')
        const fake = Fake.install(sentryDir, { reuse: true })   // a restarted host talks to the SAME (fake) Sentry, so its projects and runs survive the restart
        fakeSentry = fake.executable
        sentryCli = createSentryCli({ executable: fake.executable, baseEnv: { PATH: process.env.PATH } })
        shadow = createSentryShadow({ core, holdBridge, cli: intercepted || simulatedQA ? guarded(sentryCli, () => SentryContract.AGENTS) : sentryCli, importRoot: path.join(dataRoot, 'nexus', 'nova', 'dev-sentry-import'), runtimeProbe: async () => ({ includeAllImport: 'unset' }), agentsFor, allowFakeEvidence: true, timing: FAKE_TIMING, ...(intercepted || simulatedQA ? { retestWho: 'all', triage: REAL_REPAIR } : {}) })
      }
      const scratchDir = path.join(dataRoot, 'nexus', 'nova', 'lifecycle-scratch'); fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })   // the repair controller restores the workspace from a scratch directory after a refused repair; it must exist (the first real run found it missing)
      // a lifecycle takes the settings snapshot at its start; where inference is real (or intercepted) the snapshot must be runnable as DSH and Sentry report it now.
      // The scripted scenarios answer every model turn themselves, so no provider needs to be connected for them.
      const manager = createLifecycleManager({ core, shadow, scratchDir, checks: realMode ? ['unit', 'security'] : ['unit'], ...(realMode ? { repairConfig: bench ? bench.repair : REAL_REPAIR } : {}), settings: { snapshot: settingsService.snapshot, problems: providerMode ? settingsService.problems : async () => [] }, beforeStep: async () => { await catalog() }, log })
      lifecycleManager = manager
      log({ event: 'nova-dev-composition-ready', scenario, mode: activation.summary.mode })
      return { manager, shadow, detach, fakeSentry }
    },
  }
}

module.exports = { compose, pinnedAgentGuard, SEEDED, UNIT_CHECK, REAL_REPAIR, SECURITY_CHECK, SECURITY_PACK_DIGEST }

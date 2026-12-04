'use strict'

/**
 * nexus/nova-production-composition — Nexus Nova on the production DSH-hosted Controller (NX-03). Loaded by controller.cjs ONLY when
 * nova-production-activation.cjs accepted the owner's production record; never by a development activation, never by a benchmark.
 *
 * It assembles the SAME building blocks the development composition's real mode uses — the Foundation (N01–N04) through the Controller core, the
 * strategy router, Simple/Complex/Parallel, the reviewer, the lifecycle manager and completion gate, the Sentry feature verifier through the
 * installed Sentry desktop app — from the owner's validated production configuration only:
 *   - routing: the Model Registry (nova-models.json + the owner's model settings) with model verification REQUIRED, no fallback;
 *   - budgets: the owner-approved budget of the configuration (there are no built-in production defaults);
 *   - checks: the owner-configured N03 checks, run inside the platform sandbox (D7); no development smoke check, no security pack of the
 *     development composition;
 *   - Sentry: the desktop connector only, digest-pinned packaged CLI, pinned-agent guard and a durable CLI evidence log; fake evidence refused;
 *   - every privileged operator action needs operator presence (native dialog).
 * Nothing here answers a model turn, scripts a provider, or imports from config/nexus/dev, tests or benchmark code (NexusNovaProductionActivation
 * walks this file's require graph and fails on any such edge). Platforms without the confined shell (Windows, Linux in this macOS-first release)
 * refuse to compose: Nova stays off there.
 */

const fs = require('node:fs')
const path = require('node:path')

const { loadModelRoles } = require('./model-roles.cjs')
const { createNovaSimple, classifyTurnEnd } = require('./nova-simple.cjs')
const { readNovaJobs } = require('./nova-jobs-settings.cjs')
const { createNovaComplex } = require('./nova-complex.cjs')
const { createNovaParallel } = require('./nova-parallel.cjs')
const { createStrategyRouter } = require('./strategy-router.cjs')
const { createSentryHoldBridge, createSentryShadow, createLimaRuntimeProbe } = require('./sentry-integration.cjs')
const { createLifecycleManager } = require('./nova-lifecycle.cjs')
const { createOperatorPresence, osDialogProvider } = require('./operator-presence.cjs')
const { createNovaShell } = require('./nova-shell.cjs')
const { createNovaSettings, ORCHESTRATOR_OUTPUT_CAP } = require('./nova-settings.cjs')
const { discoverCatalog, findModel } = require('./model-catalog.cjs')
const { createDshModelTransport } = require('./dsh-model-transport.cjs')
const { createDshWorkerSessions } = require('./nova-dsh-sessions.cjs')
const { pinnedAgentGuard, guardedCli } = require('./sentry-cli-evidence.cjs')
const SentryContract = require('./sentry-contract.cjs')

const MODEL_VERIFICATION = 'required'
const SENTRY_TIMING = Object.freeze({ pollMs: 3000, monitorDeadlineMs: 1500000, settleMs: 3000, runTimeoutMs: 1200000, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4 })
const DEFAULT_QA_AGENTS = Object.freeze(['opencode'])

/**
 * @param {{ ctx: object, installRoot: string, dataRoot: string, activation: { active: true, config: object, summary: object }, log?: Function,
 *           deps?: { createShell?: Function, operatorPresence?: object } }} args  `deps` are the trusted seams of the composition tests only
 */
function compose({ ctx, installRoot, dataRoot, activation, log = () => {}, deps = {} }) {
  if (!activation || activation.active !== true || !activation.config || !activation.summary || activation.summary.kind !== 'production-activation') throw new Error('no accepted production activation')
  const config = activation.config
  const strategiesOn = new Set(config.strategies)
  const service = (name) => { try { return ctx.get(name) } catch { return undefined } }
  let core = null

  // ── the platform sandbox first: no confined shell, no production Nova (bash and the N03 checks run only where they can be confined) ──
  // read roots: the pinned Node runtime and the installation's own check scripts (the configured N03 checks run them inside this sandbox)
  const shell = (deps.createShell || createNovaShell)({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath))), path.join(installRoot, 'config', 'nexus', 'checks')], protectedRoots: [dataRoot] })
  if (!shell || typeof shell.available !== 'function' || !shell.available()) throw new Error('the platform sandbox is unavailable on this host: production Nova stays off')

  // ── routing: the Model Registry, verification required ──
  // the installation's own registry (the host runs this module from its prepared closure copy, which carries code, not data files)
  const doc = JSON.parse(fs.readFileSync(path.join(installRoot, 'config', 'nexus', 'nova-models.json'), 'utf8'))
  const regs = Object.fromEntries(['simple', 'complex', 'parallel'].map((strategy) => [strategy, loadModelRoles(doc, { strategy, verification: MODEL_VERIFICATION })]))
  if (!regs.simple.ok) throw new Error('the production composition needs a valid model role registry: ' + regs.simple.problems.join('; '))
  const roles = regs.parallel.ok ? regs.parallel : regs.simple
  const worker = roles.route('primaryWorker'); const reviewer = roles.route('reviewer')
  const transport = createDshModelTransport({ llm: () => service('llm'), timeoutMs: 120000, log })

  // ── the Nova assignment configuration (Settings, Model Registry) checked against DSH's catalog and the Sentry agent list ──
  const settings = createNovaSettings({ file: path.join(dataRoot, 'nexus', 'nova', 'model-settings.json'), document: doc, knownAgents: SentryContract.AGENTS, verification: MODEL_VERIFICATION })
  let lastCatalog = null
  const catalog = async () => { const c = await discoverCatalog(service('llm'), { providerState: core && typeof core.providerState === 'function' ? (id) => core.providerState(id) : null }); if (c.ok) lastCatalog = c; return c }
  const declaredRoute = (provider, model) => {
    const found = findModel(lastCatalog, provider, model).model
    if (!found) return null
    const recorded = doc.providers[provider] || {}
    return { contextTokens: found.contextWindow, maxOutputTokens: found.outputLimit, usageReporting: recorded.usageReporting || 'partial', billing: recorded.billing || 'unknown' }
  }
  let sentryCli = null
  let lifecycleManager = null
  async function sentryAgents() {
    if (!sentryCli) return { connected: false, reason: 'the Sentry desktop app is not attached yet', agents: [] }
    let r
    try { r = await sentryCli.agentList() } catch (error) { return { connected: false, reason: 'the Sentry desktop app did not answer: ' + String(error && error.message || error).slice(0, 120), agents: [] } }
    if (!r || r.kind !== 'ok' || !r.data || !Array.isArray(r.data.agents)) return { connected: false, reason: 'the Sentry desktop app did not return its agent list', agents: [] }
    return {
      connected: true, runtime: 'Sentry desktop',
      agents: r.data.agents.filter((a) => a && SentryContract.AGENTS.includes(a.id)).map((a) => ({
        id: a.id, name: String(a.displayName || a.id).slice(0, 80), harness: String(a.harness || '').slice(0, 60), connection: null,
        status: String(a.status || (a.configured ? 'configured' : 'unconfigured')).slice(0, 40), ready: a.configured === true && a.binaryAvailable !== false,
      })),
    }
  }
  const settingsService = Object.freeze({
    async view() { const [c, a] = await Promise.all([catalog(), sentryAgents()]); return { ...settings.view(c, a), sentryRuntime: a.runtime || null } },
    async save(input) { const [c, a] = await Promise.all([catalog(), sentryAgents()]); return settings.save(input, { catalog: c, agents: a }) },
    reset() { return settings.reset() },
    snapshot: async () => settings.snapshot(await catalog()),
    async problems(snapshot) { const [c, a] = await Promise.all([catalog(), sentryAgents()]); return settings.snapshotProblems(snapshot, c, a) },
  })

  // ── worker sessions: real DSH sessions on their configured provider route; nothing intercepts them ──
  const sessions = createDshWorkerSessions({
    service, dataRoot, classifyTurnEnd, core: () => core,
    origin: () => ({ origin: 'provider', basis: 'production activation: the worker turns run on the configured DSH provider route', activationId: activation.summary.installationId, scenario: null }),
  })
  sessions.listen(ctx)

  // ── background jobs: the owner's `nova-jobs` setting (off unless enabled and qualified); a previous host's leftover process groups are ended first ──
  let jobs = { enabled: false, maxProcesses: 4 }
  try { jobs = readNovaJobs(require('node:module').createRequire(path.join(installRoot, 'app', 'package.json'))('js-yaml').load(fs.readFileSync(path.join(dataRoot, 'nexus-settings.yaml'), 'utf8'))) } catch (error) { if (!error || error.code !== 'ENOENT') log({ event: 'nova-jobs-settings-unreadable', error: String(error && error.message).slice(0, 200) }) }
  if (typeof shell.sweep === 'function') shell.sweep().then((r) => { if (r.killed) log({ event: 'nova-processes-swept', killed: r.killed, confirmed: r.confirmed }) }, () => {})

  // Parallel workers run in isolated directories outside the data root, each registered as its own DSH workspace when its session is created
  const wsRoot = strategiesOn.has('parallel') ? (() => { const d = path.join(process.env.TMPDIR || require('node:os').tmpdir(), 'nova-worker-workspaces'); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return fs.realpathSync(d) })() : null
  const simple = createNovaSimple({ log, foundation: { ensure: () => core.nova.ensure() }, route: worker, perRequestInputTokens: 24000, perRequestOutputTokens: 8192, protectedRoots: [dataRoot], jobs, ...(wsRoot ? { isolatedRoots: [wsRoot] } : {}), shell })
  const attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'production-composition: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
  const router = createStrategyRouter({ registries: regs, roles, transport, configFor: (host, view) => settings.configForTask(host, view, lastCatalog), ...(config.routerPolicy ? { policy: config.routerPolicy } : {}) })
  const holdBridge = createSentryHoldBridge()
  const agents = { engineer: { ...worker }, reviewer: { ...reviewer }, orchestrator: { ...roles.route('orchestrator') }, classifier: (() => { try { return { ...roles.route('classifier') } } catch { return {} } })() }
  const ports = sessions.ports
  const strategies = {
    simple: { simple, attest, ports },
    ...(strategiesOn.has('complex') ? { complex: { driver: createNovaComplex({ roles: regs.complex, transport, maxRounds: 2, callOutputTokens: ORCHESTRATOR_OUTPUT_CAP, orchestratorReasoningEffort: 'low' }), simple, attest, ports } } : {}),
    ...(strategiesOn.has('parallel') ? { parallel: { driver: createNovaParallel({ roles: regs.parallel, transport, maxConcurrent: 3, maxNodes: 6, callOutputTokens: ORCHESTRATOR_OUTPUT_CAP, orchestratorReasoningEffort: 'low' }), simple, attest, ports, workspacesRoot: wsRoot } } : {}),
  }
  const budget = config.budget
  const nova = {
    modelPolicy: { verification: MODEL_VERIFICATION, declared: declaredRoute },
    enabled: true, models: roles.catalog(), agents, transport, checks: config.checks, checkSandbox: shell, executorKind: 'nova-adaptive',
    // the N03 reviewer request asks only for options the registry verified for the routed model (e.g. kimi-k3: effort low, JSON output); without
    // it DSH would fill in the provider route's default effort, which that model refuses
    reviewerPolicy: roles.reviewerPolicy(), reviewerPolicyFor: (target) => roles.reviewerPolicy({ route: target, ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}), ...(target.maxOutputTokens ? { maxOutputTokens: target.maxOutputTokens } : {}) }),
    adaptive: { router, strategies, defaultBudget: { ...budget.task } },
    sessionTimeoutMs: budget.sessionTimeoutMs, limits: { maxRequests: budget.limits.maxRequests, maxTokens: budget.limits.maxTokens },
  }
  const operatorPresence = deps.operatorPresence || createOperatorPresence({ provider: osDialogProvider(), log })

  return {
    nova,
    settings: settingsService,
    operatorPresence,
    /** Called once the Foundation is ready (the host holds ownership): the Sentry verifier over the desktop app and THE lifecycle manager. */
    afterCore(controllerCore) {
      core = controllerCore
      const detach = simple.attach(ctx)
      const agentsFor = (featureId) => (lifecycleManager ? lifecycleManager.sentryAgentsOf(featureId) : null)
      let shadow
      const pinnedForProject = (projectId) => {
        for (const featureId of shadow.ledger.listFeatures()) if (shadow.ledger.view(featureId).projectId === projectId) return agentsFor(featureId) || [...DEFAULT_QA_AGENTS]
        return null
      }
      const Desktop = require('./sentry-desktop-connector.cjs')
      const launcher = config.sentry.launcher || path.join(installRoot, 'runtime', 'sentry-cli', '2.0.4', 'sentry')
      let pinned = null; try { pinned = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'BUILD.json'), 'utf8')).launcherSha256 } catch { throw new Error('the packaged Sentry CLI has no build record next to its launcher') }
      const home = config.sentry.home; const tmp = config.sentry.tmpdir || Desktop.operatorTmpdir()
      if (!home || !tmp) throw new Error('the operator HOME and TMPDIR of the Sentry desktop app are required')
      const connector = Desktop.createDesktopConnector({ home, tmpdir: tmp, launcher, allowedSha256: [pinned], log })
      sentryCli = connector.cli
      const probe = async () => { const r = await connector.ensureReady(); if (!r.ok) return { includeAllImport: 'unknown', via: 'desktop-not-ready' }; const o = await connector.observe(); return createLimaRuntimeProbe({ instance: o.instance || 'sentry-linux', limactl: connector.lima.limactl, limaHome: connector.lima.limaHome, home })() }
      const cli = guardedCli(sentryCli, { file: path.join(dataRoot, 'nexus', 'nova', 'sentry-cli-evidence.jsonl'), guard: pinnedAgentGuard(() => SentryContract.AGENTS, pinnedForProject) })
      // retests use the explicit form the pinned-agent guard requires (who all + the pinned agents), and the verifier enforces the SAME repair limits as
      // the repair controller (the ledger records and enforces `triage.repair`; without it the defaults would apply)
      const { acceptResidualUpTo, onLimit, ...repairLimits } = config.repair   // the residual policy is the lifecycle's; the ledger and the repair controller take the limits only
      shadow = createSentryShadow({ core, holdBridge, cli, importRoot: path.join(dataRoot, 'nexus', 'nova', 'desktop-sentry-import'), runtimeProbe: probe, agents: [...DEFAULT_QA_AGENTS], agentsFor, retestWho: 'all', triage: { repair: repairLimits }, allowFakeEvidence: false, timing: SENTRY_TIMING })
      const scratchDir = path.join(dataRoot, 'nexus', 'nova', 'lifecycle-scratch'); fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
      const manager = createLifecycleManager({ core, shadow, scratchDir, checks: [...config.lifecycleChecks], repairConfig: { repair: repairLimits }, residualPolicy: { upTo: acceptResidualUpTo || 'low', onLimit: onLimit || 'finish-open' }, settings: { snapshot: settingsService.snapshot, problems: settingsService.problems }, beforeStep: async () => { await catalog() }, log })
      lifecycleManager = manager
      log({ event: 'nova-production-composition-ready', strategies: [...strategiesOn], configDigest: activation.summary.configDigest })
      return { manager, shadow, detach }
    },
  }
}

module.exports = { compose, MODEL_VERIFICATION }

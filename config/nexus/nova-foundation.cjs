'use strict'

/**
 * nexus/nova-foundation — Nova (P3/N04) Foundation service of the trusted Controller.
 *
 * This module INTEGRATES N01 (journal/evidence), N02 (admission/models/budgets)
 * and N03 (snapshots/verification/review) behind the Controller and its shared
 * Task API. It owns no state and no authority of its own:
 *   task lifecycle ........ N01 journal (`task-store`), the only lifecycle authority
 *   budgets/permits ....... N02 admission, committed in the N01 journal
 *   candidate/verification  N03, committed in the N01 journal
 *   completion ............ `completion-policy`, enforced by the journal's reducer
 * Every mutation goes through this service with the INTERNAL principal; the
 * Task API derives who the caller is (GUI/IPC `local-owner`) and never lets a
 * client pick it. A client can never write the journal, mint a permit, record
 * evidence or decide completion.
 *
 * NOT AN AGENT LOOP. `run` performs ONE controlled execution step: an N02-admitted
 * model call through the injected provider transport, followed by a host-supplied
 * `executor` that stands in for the future Nova agent loop. Without a configured
 * executor and transport the step is refused. No strategy selection, no
 * workers, no repair loop. The service is created only when the trusted host
 * enables it (`options.nova.enabled === true`); the shipped host never does.
 *
 * Lifecycle driven here (each step is resumable and idempotent):
 *   submit   task + attempt + budgets                prepared -> executing
 *   run      admission -> permit -> model -> effect  (executing)
 *   verify   capture -> plan -> checks -> review -> verdict
 *            executing -> candidate_frozen -> verifying
 *            -> reviewing_or_exempt (PASS) | repair_pending (FAIL/INCOMPLETE/UNVERIFIABLE) | held (INTERRUPTED)
 *   override operator waiver of an UNAVAILABLE/INVALID required review (never a reviewer pass)
 *   complete completion policy -> ready_to_complete -> complete (durable)
 */

const Brief = require('./nova-conversation-brief.cjs')
const crypto = require('node:crypto')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./contracts.cjs')
const ReviewContext = require('./review-context.cjs')
const N03Repair = require('./n03-repair.cjs')
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const { NovaError } = C
const taskStoreModule = require('./task-store.cjs')
const modelEligibility = require('./model-eligibility.cjs')
const admissionModule = require('./admission.cjs')
const verificationModule = require('./verification.cjs')
const reviewModule = require('./review.cjs')
const { snapshotOfTask, recordTaskSnapshot } = require('./nova-settings.cjs')
const snapshots = require('./snapshot.cjs')
const { createModelCallAdapter } = require('./model-call-adapter.cjs')
const holdModule = require('./hold-resolution.cjs')
const { NOVA_WORKER_PRESET, sessionRoute } = require('./nova-simple.cjs')
const { ROLE_PIN_KIND, ROLE_PIN_SCHEMA } = require('./strategy-router.cjs')

const INTERNAL = { kind: 'internal' }
const MODE = 'nova-foundation'
const NOVA_TASK_ID = /^nv_[0-9a-f]{32}$/
const REVIEW_CHECK_ID = 'independent-review'
const REVIEW_OVERRIDABLE_OUTCOMES = new Set(['unavailable', 'invalid'])
const MAX_PROMPT = 4000
// The only executor this build accepts is a SYNTHETIC test stand-in. There is no production
// executor kind yet, so a production Nova run cannot exist; a synthetic one additionally needs
// an explicit isolation marker in the process environment and a data root under the OS temp
// directory. This is a guard against accidental enablement by trusted code, not a boundary
// against code running with the host's privileges (see the N04 report).
const SYNTHETIC_KIND = 'synthetic-test'
const SYNTHETIC_ENV = 'NEXUS_NOVA_SYNTHETIC_EXECUTOR'
const SYNTHETIC_ENV_VALUE = 'isolated-test'
// The REAL executor kind: the existing EMv2 Muse main agent through the Nova Simple adapter. It is a
// separate kind with its own gate; it is never reachable through the synthetic gate or its marker,
// and it needs trusted-composition objects (adapter + DSH session ports + a protection attestation)
// that no client request can supply.
const EMV2_KIND = 'emv2-muse'
/** NX-09: a provider stream that stopped producing tokens (DSH's per-provider `streamIdleTimeoutMs`), as the session's turn-end error reports it. */
const STREAM_TIMEOUT = /stream idle timeout|LLM_STREAM_IDLE_TIMEOUT/i
const RECOVERY_KIND = 'execution-recovery'
// Nova Complex (orchestrator + one worker): a separate trusted-composition kind. The worker is the same EMv2 session path as
// emv2-muse; the orchestrator is a Controller-side planner whose calls are N02-admitted (see nova-complex.cjs).
const COMPLEX_KIND = 'nova-complex'
// Nova Parallel (one orchestrator + several concurrent workers in isolated workspaces + one integration owner): a third
// trusted-composition kind with its own gate. Workers are the same EMv2 session path, one session per node.
const PARALLEL_KIND = 'nova-parallel'
const STRATEGY_KINDS = new Set([COMPLEX_KIND, PARALLEL_KIND])
// ADAPTIVE (the unified "Nexus Nova"): ONE trusted composition holds all three strategies and the Controller-owned strategy router; each task runs under the
// strategy the router recorded for it (a trusted `strategy-decision` observation), never under a request field and never under a different one later.
const ADAPTIVE_KIND = 'nova-adaptive'
const KIND_OF_STRATEGY = Object.freeze({ simple: EMV2_KIND, complex: COMPLEX_KIND, parallel: PARALLEL_KIND })
const STRATEGY_OF_KIND = Object.freeze({ [EMV2_KIND]: 'simple', [COMPLEX_KIND]: 'complex', [PARALLEL_KIND]: 'parallel' })
const DEFAULT_LIMITS = Object.freeze({ maxRequests: 20, maxTokens: 400000 })

const ok = (data) => ({ ok: true, data })
const fail = (code, message, details, retryable = false) => ({ ok: false, code, message, ...(details ? { details } : {}), retryable })
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const isCount = (n) => Number.isSafeInteger(n) && n >= 0

const FENCE_CODES = new Set(['stale-generation', 'not-owner', 'host-not-owner', 'store-closed'])
/** A verifier/admission refusal because this host is no longer the writer is a host-readiness failure, not a task failure. */
function refusal(defaultCode, message, result) {
  if (FENCE_CODES.has(result.code)) return fail('HOST_NOT_READY', 'This host no longer owns the Nova task store.', { reason: result.code }, true)
  return fail(defaultCode, message, { reason: result.code, message: result.message })
}

function mapError(error) {
  if (error && error.name === 'NovaError') {
    const code = error.code
    if (code === 'STALE_REVISION' || code === 'STALE_ATTEMPT' || code === 'STALE_ATTEMPT_REVISION') return fail('STALE_ACTION', 'The task changed; re-read its status and retry.', { reason: String(code).toLowerCase().replace(/_/g, '-') })
    if (code === 'COMPLETION_DENIED') return fail('COMPLETION_DENIED', error.message, { reasons: (error.details && error.details.reasons) || [] })
    if (code === 'NOT_OWNER' || code === 'STALE_GENERATION' || code === 'STORE_CLOSED') return fail('HOST_NOT_READY', 'This host no longer owns the Nova task store.', { reason: String(code).toLowerCase().replace(/_/g, '-') }, true)
    if (code === 'TASK_UNHEALTHY') return fail('TASK_UNHEALTHY', error.message, error.details)
    if (code === 'IDEMPOTENCY_CONFLICT') return fail('IDEMPOTENCY_CONFLICT', 'That idempotency key was used for a different submission.')
    if (code === 'WORKSPACE_INVALID' || code === 'STATE_INSIDE_WORKSPACE') return fail('WORKSPACE_INVALID', error.message)
    return fail('REFUSED', String(error.message).slice(0, 300), { reason: String(code).toLowerCase().replace(/_/g, '-') })
  }
  return fail('INTERNAL', 'internal error')
}

function createNovaFoundation(options) {
  const { core } = options
  const config = options.config || {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const dataRoot = options.dataRoot
  const limits = { ...DEFAULT_LIMITS, ...(config.limits || {}) }
  const agents = { engineer: { agentId: 'engineer-1', ...(config.agents && config.agents.engineer) }, reviewer: { agentId: 'reviewer-1', ...(config.agents && config.agents.reviewer) }, orchestrator: { agentId: 'orchestrator-1', ...(config.agents && config.agents.orchestrator) }, classifier: { agentId: 'classifier-1', ...(config.agents && config.agents.classifier) } }
  const faultPoint = typeof config.faultPoint === 'function' ? config.faultPoint : () => {}
  const metrics = { submits: 0, runs: 0, verifies: 0, completions: 0, completionsDenied: 0, busy: 0, refused: 0, recoveries: 0 }
  const inFlight = new Set()
  const adaptive = config.executorKind === ADAPTIVE_KIND
  const adaptiveCfg = adaptive ? (config.adaptive || null) : null
  const router = adaptiveCfg ? adaptiveCfg.router : null
  const scopedConfigs = new Map()
  /** The execution kind of a task: under the adaptive host the strategy the router RECORDED for it (null until routed), otherwise the host's single kind. */
  function kindOf(view) {
    if (!adaptive) return config.executorKind
    const d = router ? router.decisionOf(view) : null
    return d ? KIND_OF_STRATEGY[d.strategy] : null
  }
  /** The configuration the existing strategy drivers see: the host config itself, or (adaptive) the host config narrowed to ONE strategy's composition. */
  function scopedConfig(kind) {
    if (!adaptive) return config
    if (!kind) return null
    if (!scopedConfigs.has(kind)) { const S = (adaptiveCfg && adaptiveCfg.strategies) || {}; scopedConfigs.set(kind, Object.freeze({ ...config, executorKind: kind, emv2: S.simple, complex: S.complex, parallel: S.parallel })) }
    return scopedConfigs.get(kind)
  }

  let parts = null          // { store, admission, verifier, reviewer, adapter, snapshotsDir, generation }
  let initProblem = null
  let recoveryReport = null

  // ── lazy, ownership-gated construction (the store opens only under the host lock) ──
  function ensure() {
    if (core.closed) return fail('HOST_NOT_READY', 'The Nexus Controller is shutting down.', undefined, true)
    const fence = taskStoreModule.fenceFromCore(core)
    if (!fence.held()) return fail('HOST_NOT_READY', 'This host does not hold installation ownership; Nova authority is read-only.', { reason: 'host-ownership-' + String(core.ownership && core.ownership.state) }, true)
    if (parts && parts.generation !== fence.generation()) return fail('HOST_NOT_READY', 'The host generation changed; restart the Controller.', { reason: 'host-generation-changed' }, true)
    if (parts) return ok(parts)
    try {
      const store = taskStoreModule.createTaskStore({ dataRoot, fence, log, faultPoint: config.storeFaultPoint })
      store.open()
      // `modelPolicy` is set by a DEVELOPMENT composition only (optional verification); without it the production rule applies
      const models = modelEligibility.createModelPolicy({ catalog: config.models || [], ...(config.modelPolicy || {}) })
      const admission = admissionModule.createAdmission({ store, fence, models, policy: { roles: { engineer: { operations: ['model-call'], tools: [] }, reviewer: { operations: ['model-call'], tools: [] }, orchestrator: { operations: ['model-call'], tools: [] }, classifier: { operations: ['model-call'], tools: [] } } } })
      const snapshotsDir = path.join(store.root, 'snapshots')
      const scratchRoot = path.join(store.root, 'scratch'); fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 })
      const verifier = verificationModule.createVerifier({ store, fence, snapshotsDir, catalog: config.checks || {}, scratchRoot, faultPoint: config.verifierFaultPoint, sandbox: config.checkSandbox || null })   // D7: no sandbox => checks unavailable
      const adapter = config.transport ? createModelCallAdapter({ admission, transport: config.transport }) : null
      const reviewer = config.transport ? reviewModule.createReviewer({ verifier, admission, store, snapshotsDir, transport: config.transport }) : null
      parts = { store, admission, verifier, reviewer, adapter, snapshotsDir, models, generation: fence.generation() }
      // Restart recovery, in dependency order: journal tails, N02 permits/reservations, N03 checks.
      const t0 = process.hrtime.bigint()
      // N02 recovery drives the journal's own recovery in the right order (tails first, then permits
      // classified from their durable evidence, then every other unsettled effect becomes uncertain/held).
      const admissionReport = admission.recover(INTERNAL)
      const verifierReport = verifier.recover(INTERNAL)
      recoveryReport = { store: admissionReport.store, admission: admissionReport, verifier: verifierReport, durationMs: Number(process.hrtime.bigint() - t0) / 1e6 }
      metrics.recoveries += 1
      initProblem = null
      return ok(parts)
    } catch (error) {
      parts = null
      initProblem = String(error && error.message ? error.message : error).slice(0, 300)
      log({ event: 'nova-foundation-init-failed', error: initProblem })
      return fail('HOST_NOT_READY', 'The Nova task store could not be opened: ' + initProblem, undefined, true)
    }
  }

  const viewOf = (taskId) => parts.store.getTask(INTERNAL, taskId)
  /**
   * THE target of one role for one task. A routed task is PINNED to what its strategy decision recorded: a configuration change never moves a
   * running or later step of that task to another model, effort or cap. A decision recorded before role pins existed names routes only; if the
   * configured route no longer equals it, the step is refused rather than silently moved. Eligibility stays N02's job on every call.
   */
  function taskTarget(view, role, configured) {
    const decision = router && typeof router.decisionOf === 'function' ? router.decisionOf(view) : null
    if (!decision) return configured || null
    const pin = decision.rolePins && decision.rolePins[role]
    if (pin) return pin
    const recorded = decision.routes && decision.routes.selected && decision.routes.selected[role]
    if (recorded && configured && recorded !== configured.provider + '/' + configured.model) throw new C.NovaError('PINNED_ROUTE_CHANGED', role + ' was routed to ' + recorded + ' for this task, and the configuration now names ' + configured.provider + '/' + configured.model)
    return configured || null
  }
  /** The reviewer request options of the PINNED reviewer: the configured policy when the pin is the configured route, else that of the pinned model. */
  function reviewerPolicyOf(target) {
    // a pin that fixes its own effort or cap (a settings choice) is asked for exactly; otherwise the unchanged policy of the route
    if (!target || (!target.reasoningEffort && !target.maxOutputTokens && agents.reviewer.provider === target.provider && agents.reviewer.model === target.model)) return config.reviewerPolicy || null
    return typeof config.reviewerPolicyFor === 'function' ? config.reviewerPolicyFor(target) : null
  }
  /** Internal (trusted composition code, never a request): a follow-up task of the same execution keeps the role targets of its origin task. */
  function inheritRolePins(taskId, originTaskId) {
    if (!router) return ok({ taskId, inherited: false, reason: 'no-router' })
    const target = locateTask(taskId); if (target.error) return target.error
    const origin = locateTask(originTaskId); if (origin.error) return origin.error
    const decision = router.decisionOf(origin.view)
    if (!decision) return ok({ taskId, inherited: false, reason: 'origin-not-routed' })
    // a decision from before role pins: its recorded routes are all it fixed (effort and cap come from the defaults of that route)
    const pins = decision.rolePins || Object.fromEntries(Object.entries((decision.routes && decision.routes.selected) || {}).filter(([, v]) => typeof v === 'string').map(([role, v]) => [role, { provider: v.slice(0, v.indexOf('/')), model: v.slice(v.indexOf('/') + 1) }]))
    if (router.decisionOf(target.view)) return fail('PIN_TOO_LATE', 'The task is already routed.')
    // the follow-up also keeps the settings snapshot of its origin, so nothing about it is read from the settings as they are now
    let originSettings = null
    try { originSettings = snapshotOfTask(origin.view); if (originSettings) { recordTaskSnapshot(parts.store, target.view, originSettings); target.view = viewOf(taskId) } } catch (error) { return mapError(error) }
    const attempt = attemptOf(target.view)
    const payload = { schema: ROLE_PIN_SCHEMA, taskId, fromTaskId: originTaskId, pins }
    try { parts.store.recordObservation(INTERNAL, { taskId, attemptId: attempt.attemptId, kind: ROLE_PIN_KIND, opKey: 'ns-role-pin-' + attempt.attemptId, subjectDigest: sha256(C.canonicalize(payload)), payload }) } catch (error) { return mapError(error) }
    return ok({ taskId, inherited: true, revision: String(viewOf(taskId).revision) })
  }
  /** Internal (the lifecycle manager): pin the settings snapshot a lifecycle took at its start to one of its tasks, before it is routed. */
  function pinSettings(taskId, snapshot) {
    const target = locateTask(taskId); if (target.error) return target.error
    if (router && router.decisionOf(target.view) && !snapshotOfTask(target.view)) return ok({ taskId, pinned: false, reason: 'already-routed' })
    try { recordTaskSnapshot(parts.store, target.view, snapshot) } catch (error) { return mapError(error) }
    return ok({ taskId, pinned: true, revision: String(viewOf(taskId).revision) })
  }
  const attemptOf = (view) => view.attempts.find((a) => a.attemptId === view.currentAttemptId) || null
  const revisionOk = (view, expected) => {
    if (typeof expected !== 'string' || !/^\d+$/.test(expected)) return fail('USAGE', 'expectedRevision must be a decimal string from getStatus.')
    if (expected !== String(view.revision)) return fail('STALE_ACTION', 'The task changed since revision ' + expected + ' (now ' + view.revision + ').', { revision: String(view.revision) })
    return null
  }

  /** One mutation per task at a time; a concurrent one is refused, never interleaved. */
  async function exclusive(taskId, work) {
    if (inFlight.has(taskId)) { metrics.busy += 1; return fail('TASK_BUSY', 'Another operation is already running for this task.', { retryAfterMs: 250 }, true) }
    inFlight.add(taskId)
    try { return await work() } catch (error) {
      if (error && error.name === 'SimulatedCrash') throw error
      log({ event: 'nova-op-failed', error: String(error && error.message ? error.message : error) })
      return mapError(error)
    } finally { inFlight.delete(taskId) }
  }

  function locateTask(taskId) {
    if (typeof taskId !== 'string' || !NOVA_TASK_ID.test(taskId)) return { error: fail('USAGE', 'taskId must be a Nova task id.') }
    const ready = ensure(); if (!ready.ok) return { error: ready }
    try { return { view: viewOf(taskId) } } catch (error) { return { error: error && error.code === 'UNKNOWN_TASK' ? fail('NOT_FOUND', 'No authorized task with that id.') : mapError(error) } }
  }

  function executorGate(kind = config.executorKind) {
    const refuse = (reason, message) => { metrics.refused += 1; return fail('REQUIRED_CAPABILITY_UNAVAILABLE', message, { reason }) }
    return gateFor(kind, scopedConfig(kind) || config, refuse)
  }
  function gateFor(kind, cfg, refuse) {
    if (kind === EMV2_KIND) return emv2Gate(refuse, cfg.emv2)
    if (kind === COMPLEX_KIND) return strategyGate(refuse, cfg.complex, 'Nova Complex', kind)
    if (kind === PARALLEL_KIND) return strategyGate(refuse, cfg.parallel, 'Nova Parallel', kind)
    if (adaptive) return refuse('nova-executor-not-configured', 'run is unavailable: the adaptive host has no strategy for this task yet.')
    if (typeof config.executor !== 'function' || !config.transport) return refuse('nova-executor-not-configured', 'run is unavailable: no controlled executor/transport is configured on this host.')
    if (kind !== SYNTHETIC_KIND) return refuse('executor-kind-unsupported', 'run is unavailable: this build has no production executor; only an isolated synthetic test executor exists.')
    if (process.env[SYNTHETIC_ENV] !== SYNTHETIC_ENV_VALUE) return refuse('synthetic-executor-not-isolated', 'run is unavailable: a synthetic executor is accepted only in an isolated test process.')
    let inside = false
    try { const tmp = fs.realpathSync(os.tmpdir()); const data = fs.realpathSync(dataRoot); inside = data === tmp || data.startsWith(tmp.endsWith(path.sep) ? tmp : tmp + path.sep) } catch { inside = false }
    if (!inside) return refuse('synthetic-executor-outside-temp', 'run is unavailable: a synthetic executor is accepted only with a data root under the OS temp directory.')
    return null
  }

  function strategyGate(refuse, c, label, kind) {
    if (!c || !c.driver || typeof c.driver.run !== 'function' || typeof c.driver.readiness !== 'function') return refuse('nova-executor-not-configured', 'run is unavailable: the ' + label + ' driver is not configured.')
    if (!config.transport) return refuse('nova-executor-not-configured', 'run is unavailable: ' + label + ' needs a provider transport for the orchestrator and the reviewer.')
    const gate = emv2Gate(refuse, c); if (gate) return gate
    if (kind === PARALLEL_KIND) {
      // Concurrent workers need isolated workspaces: a trusted root for them and an adapter that was composed to allow them.
      if (typeof c.workspacesRoot !== 'string' || c.workspacesRoot === '') return refuse('nova-executor-not-configured', 'run is unavailable: Nova Parallel has no isolated workspaces root.')
      if (typeof c.simple.isolationAvailable !== 'function' || !c.simple.isolationAvailable()) return refuse('nova-executor-not-configured', 'run is unavailable: the Nova Simple adapter is not composed for isolated worker workspaces.')
    }
    return null
  }

  function emv2Gate(refuse, e) {
    if (!e || !e.simple || !e.ports || typeof e.attest !== 'function') return refuse('nova-executor-not-configured', 'run is unavailable: the EMv2 executor is not fully configured.')
    for (const name of ['createSession', 'prepare', 'prompt', 'awaitTurnEnd', 'cancelTurn']) if (typeof e.ports[name] !== 'function') return refuse('nova-executor-not-configured', 'run is unavailable: the EMv2 session port ' + name + ' is missing.')
    let attested
    try { attested = e.attest() } catch { attested = { ok: false, reason: 'attestation-failed' } }
    // Same protection requirement as managed submission: peers must not be able to drive a Nova session
    // around the Controller. The attestation is computed by trusted host code (verified gateway hook or a
    // composition with no remote client surface); it is never an environment marker or a request field.
    if (!attested || attested.ok !== true) return refuse('protection-not-verified', 'run is unavailable: the host cannot prove peers are unable to mutate the Nova session (' + String(attested && attested.reason || 'unverified') + ').')
    return null
  }
  const live = new Map()   // taskId -> { sessionId, cancelRequested, cancelOutcome }
  const strategyConfig = (kind = config.executorKind) => { const c = scopedConfig(kind); return c ? (kind === COMPLEX_KIND ? c.complex : kind === PARALLEL_KIND ? c.parallel : null) : null }
  const sessionPorts = (kind = config.executorKind) => { const c = scopedConfig(kind); return STRATEGY_KINDS.has(kind) ? strategyConfig(kind) && strategyConfig(kind).ports : c && c.emv2 && c.emv2.ports }
  const complexHost = (kind = config.executorKind) => ({ captureBaseline: (root) => captureBaseline(root), baselineOf: (root) => baselineOf(root), captureOptions, taskTarget, INTERNAL, dataRoot, parts: () => parts, viewOf, attemptOf, revisionOk, agents, config: scopedConfig(kind) || config, faultPoint, live, metrics, ok, fail })

  // ── adaptive routing: the facade the strategy router sees (it can read, record and carve scopes; it cannot run, verify or complete) ──
  function availabilityOf(registries) {
    const out = {}
    for (const strategy of Object.keys(KIND_OF_STRATEGY)) {
      const kind = KIND_OF_STRATEGY[strategy]; const reasons = []
      const sc = adaptiveCfg && adaptiveCfg.strategies && adaptiveCfg.strategies[strategy]
      if (!sc) reasons.push('strategy-not-composed')
      else {
        const gate = gateFor(kind, scopedConfig(kind), (reason, message) => ({ reason, message }))
        if (gate) reasons.push(gate.reason)
        if (adaptiveCfg.requireConfinedShell === true && !(sc.simple && typeof sc.simple.shellAvailable === 'function' && sc.simple.shellAvailable())) reasons.push('confined-shell-unavailable-on-this-platform')
      }
      reasons.push(...router.registryProblems(strategy, registries))
      out[strategy] = { available: reasons.length === 0, reasons }
    }
    return out
  }
  function parallelLimitsOf() { const p = adaptiveCfg && adaptiveCfg.strategies && adaptiveCfg.strategies.parallel; const d = p && p.driver; return d && Number.isInteger(d.maxConcurrent) ? { slots: d.maxConcurrent, nodes: d.maxNodes } : undefined }
  function classifierAdmissibleOf(route, policy) {
    const r = route || router.classifierRoute(); if (!r || !parts) return false
    return parts.models.check({ provider: r.provider, model: r.model, role: 'classifier', maxOutputTokens: (policy || router.classifierPolicy).maxOutputTokens, inputTokensUpperBound: 4700 }).ok === true
  }
  function routerHost(taskId) {
    return { ...complexHost(null), availability: availabilityOf, parallelLimits: parallelLimitsOf, classifierAdmissible: classifierAdmissibleOf, ensureScope: (opKey, parentBudgetId, ownerAgentId, lim) => {
      const view = viewOf(taskId)
      const existing = view.budgets.find((b) => b.ownerAgentId === ownerAgentId && b.parentBudgetId === parentBudgetId)
      if (existing) return existing.budgetId
      const d = parts.admission.allocate(INTERNAL, { taskId, expectedRevision: view.revision, opKey, parentBudgetId, ownerAgentId, limits: lim })
      if (d.decision !== 'admitted' && !d.budgetId) throw new NovaError('BUDGET_INVALID', 'budget allocation refused: ' + d.reason)
      return d.budgetId
    } }
  }

  /**
   * NX-05: capture the attempt baseline (git-aware at a repository's top level, with its ignored index; directory mode elsewhere), stored under its
   * digest: the reviewer diffs against it and every later capture of the attempt is bound to its policy. Throws a snapshot error (the caller refuses).
   */
  function baselineOf(root) {
    if (parts && parts.snapshotsDir) return snapshots.captureSnapshot({ root, storeDir: parts.snapshotsDir }).snapshotDigest
    return snapshots.workspaceDigest(root, { git: false })
  }
  /** NX-05: a capture refusal names its cause (`snapshot-too-large`, `snapshot-ignored-change-unassessable`, …) and the snapshot's own message. */
  const captureRefusalMessage = (cap) => 'The candidate could not be captured' + (cap && (cap.code || cap.reason) ? ' (' + String(cap.code || cap.reason).slice(0, 60) + ')' : '') + (cap && cap.message ? ': ' + String(cap.message).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300) : '.')
  /** Kept for callers that only want the stored baseline (best effort). */
  function captureBaseline(root) { try { return baselineOf(root) } catch { return null } }
  /** Options that capture or recompute a snapshot with the policy of `digest` (a baseline or a candidate); directory mode when it has none. */
  const captureOptions = (digest) => (parts && parts.snapshotsDir && digest ? snapshots.optionsFor(parts.snapshotsDir, digest) : { git: false })
  /** The baseline digest an attempt was run against (session or publish intent, or the Parallel baseline evidence). */
  function baselineDigestOf(view, attemptId) {
    const eff = (view.effects || []).filter((e) => e.attemptId === attemptId && e.params && e.params.baselineDigest).slice(-1)[0]
    if (eff) return eff.params.baselineDigest
    const par = (view.evidence || []).filter((e) => e.trusted && e.attemptId === attemptId && e.payload && e.payload.snapshotDigest && e.payload.treeDigest).slice(-1)[0]
    return par ? par.payload.snapshotDigest : null
  }
  /** The context every Nova reviewer receives (nexus/review-context.cjs), from the Controller's own records only. */
  function reviewContextOf(taskId, planId) {
    // a repair's request is its feature's: the origin task named by the role-pin evidence
    const requestOfTask = (id) => { const o = locateTask(id); return o.error ? null : String(o.view.request && o.view.request.prompt || '') || null }
    // a carried conversation brief is rendered for the reviewer exactly as for the worker (Conversation Continuity)
    const view = viewOf(taskId); const context = ReviewContext.buildReviewContext(view, planId, { requestOfTask, renderConversation: (brief) => Brief.renderBrief(brief) })
    // a feature's reviews also assess its plan (batched); a plan that cannot be read yields no assessment, so nothing is verified by it (fail closed)
    let plan = null
    if (planProvider) { try { plan = planProvider({ taskId, candidate: attemptOf(view) && attemptOf(view).candidate, checks: context.checks }) } catch (error) { log({ event: 'nova-feature-plan-unavailable', taskId, error: clip(error && error.message, 160) }) } }
    return plan ? { ...context, plan: plan.spec, planBaseDigest: plan.baseDigest, ...(plan.request ? { request: plan.request, instructions: null, scope: plan.scope, baselineDigest: plan.baseDigest } : {}) } : context
  }
  let planProvider = null
  /** The Controller-owned lifecycle attaches the feature plan's source once (trusted composition code; never reachable from a request). */
  function attachFeaturePlan(provider) { if (planProvider) throw new Error('a feature plan provider is already attached'); if (typeof provider !== 'function') throw new Error('a feature plan provider is a function'); planProvider = provider }

  /**
   * One batched, review-only N03 verification of a feature's accepted head candidate (no executor, no change): the existing checks and ONE independent review that
   * assesses every requirement that still lacks evidence. Controller-internal, idempotent, resumable; a check that started without a result is never repeated.
   */
  async function runPlanAssessment(principal, input) {
    if (!principal || principal.kind !== 'internal') return fail('UNAUTHORIZED', 'a plan assessment is run by the Controller only')
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    return exclusive(input.taskId, async () => {
      const { store, verifier, reviewer, admission } = parts
      if (!reviewer) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'a plan assessment needs the independent reviewer')
      const move = (to, opKey) => { const t = viewOf(input.taskId); store.transition(INTERNAL, { taskId: t.taskId, expectedRevision: t.revision, attemptId: t.currentAttemptId, expectedAttemptRevision: attemptOf(t).revision, opKey, to, ...(to === 'held' ? { reason: 'plan-assessment-interrupted' } : {}) }) }
      let view = viewOf(input.taskId)
      if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
      if (view.state === 'prepared') { move('executing', 'plan-assess-executing'); view = viewOf(input.taskId) }
      if (view.state === 'executing') {
        let liveHead = null; try { liveHead = snapshots.workspaceDigest(view.workspace.root, captureOptions(input.snapshotDigest)) } catch { liveHead = null }
        if (liveHead !== input.snapshotDigest) return fail('WORKSPACE_NOT_HEAD_CANDIDATE', 'the workspace is not the feature\'s accepted head candidate')
        const cap = verifier.captureCandidate(INTERNAL, { taskId: input.taskId, attemptId: view.currentAttemptId, ...captureOptions(input.snapshotDigest) }); if (!cap.ok) return refusal('CAPTURE_REFUSED', captureRefusalMessage(cap), cap)
        view = viewOf(input.taskId)
      }
      if (attemptOf(view).candidate.identity.snapshotDigest !== input.snapshotDigest) return fail('WORKSPACE_NOT_HEAD_CANDIDATE', 'the captured content is not the feature\'s accepted head candidate')
      if (view.state === 'candidate_frozen') { move('verifying', 'plan-assess-verifying'); view = viewOf(input.taskId) }
      const candidate = attemptOf(view).candidate
      let plan = view.verifications.filter((v) => v.candidateId === candidate.candidateId).pop()
      if (view.state === 'verifying') {
        if (!plan) {
          const pl = verifier.plan(INTERNAL, { taskId: input.taskId, attemptId: view.currentAttemptId, implementerAgentId: agents.engineer.agentId, idempotencyKey: 'plan-assess-' + candidate.candidateId, checks: [...(input.checks || []).map((checkId) => ({ checkId: String(checkId), required: true })), { checkId: REVIEW_CHECK_ID, kind: 'review', required: true, overridable: true }] })
          if (!pl.ok) return refusal('PLAN_REFUSED', 'The verification plan was refused.', pl)
          view = viewOf(input.taskId); plan = view.verifications.find((v) => v.planId === pl.planId)
        }
        if (!plan.verdict) {
          const missing = (checkId) => { const s = verifier.checkStates(INTERNAL, input.taskId, plan.planId).find((x) => x.checkId === checkId); return !s || s.state === 'missing' }
          for (const check of plan.checks) if (check.kind !== 'review' && missing(check.checkId)) await verifier.runCheck(INTERNAL, { taskId: input.taskId, planId: plan.planId, checkId: check.checkId })
          faultPoint('plan-assess:before-review')
          if (missing(REVIEW_CHECK_ID)) {
            view = viewOf(input.taskId); const root = view.budgets.find((b) => b.parentBudgetId === null)
            let scope = view.budgets.find((b) => b.ownerAgentId === agents.reviewer.agentId)
            if (!scope) {
              const a = root && admission.allocate(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, opKey: 'plan-assess-budget-reviewer', parentBudgetId: root.budgetId, ownerAgentId: agents.reviewer.agentId, limits: { requests: 1, tokens: 40000 } })
              if (!a || (a.decision !== 'admitted' && !a.budgetId)) return fail('PLAN_ASSESSMENT_BUDGET', 'the task has no budget for the review')
              scope = { budgetId: a.budgetId }
            }
            const target = taskTarget(viewOf(input.taskId), 'reviewer', agents.reviewer); const policy = reviewerPolicyOf(target)
            await reviewer.runReview(INTERNAL, { taskId: input.taskId, planId: plan.planId, checkId: REVIEW_CHECK_ID, reviewContext: reviewContextOf(input.taskId, plan.planId), reviewer: { agentId: agents.reviewer.agentId, role: 'reviewer', budgetId: scope.budgetId, provider: target.provider, model: target.model }, maxOutputTokens: (policy && policy.maxOutputTokens) || config.reviewerMaxOutputTokens, ...(policy ? { responseFormat: policy.responseFormat || undefined, reasoningEffort: policy.reasoningEffort || undefined, timeoutMs: policy.timeoutMs || undefined, fitInputToBudget: policy.fitInputToBudget === true } : {}) })
          }
          faultPoint('plan-assess:after-review')
          const res = viewOf(input.taskId).evidence.find((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.result && e.payload.planId === plan.planId && e.payload.checkId === REVIEW_CHECK_ID)
          if (!res || REVIEW_OVERRIDABLE_OUTCOMES.has(res.payload.outcome)) return ok({ taskId: input.taskId, outcome: res ? res.payload.outcome : 'interrupted', reason: res ? res.payload.reason || null : 'review-without-a-result' })
          const fin = verifier.finalize(INTERNAL, { taskId: input.taskId, planId: plan.planId }); if (!fin.ok) return refusal('VERDICT_NOT_READY', 'The verification verdict could not be recorded yet.', fin)
        }
        plan = viewOf(input.taskId).verifications.find((v) => v.planId === plan.planId)
        move(plan.verdict.outcome === 'passed' ? 'reviewing_or_exempt' : plan.verdict.outcome === 'interrupted' ? 'held' : 'repair_pending', 'plan-assess-verdict-' + plan.planId)
      }
      return ok({ taskId: input.taskId, outcome: plan && plan.verdict ? plan.verdict.outcome : 'none', planId: plan && plan.planId, revision: String(viewOf(input.taskId).revision), state: viewOf(input.taskId).state })
    })
  }

  // ── submit ──
  async function submit(actor, input) {
    const ready = ensure(); if (!ready.ok) return ready
    const { store, admission } = parts
    const workspaceRoot = input.workspaceRoot
    // a Controller-built conversation brief travels WITH the request (validated by the Task API), so every role of this task renders the same context
    const request = { prompt: String(input.prompt || '').slice(0, MAX_PROMPT), ...(input.context ? { context: input.context } : {}) }
    if (adaptive) return submitAdaptive(actor, input)
    if (input.budget && (input.budget.totalRequests !== undefined || input.budget.totalTokens !== undefined)) return fail('USAGE', 'totalRequests and totalTokens apply only to an adaptive Nova host.')
    // Under Nova Parallel the engineer scope is the WORKER POOL: the driver carves one child scope per node out of it after the plan.
    const engDefault = config.executorKind === PARALLEL_KIND ? { requests: 9, tokens: 90000 } : { requests: 2, tokens: 20000 }
    const eng = { requests: input.budget && input.budget.engineerRequests !== undefined ? input.budget.engineerRequests : engDefault.requests, tokens: input.budget && input.budget.engineerTokens !== undefined ? input.budget.engineerTokens : engDefault.tokens }
    const rev = { requests: input.budget && input.budget.reviewerRequests !== undefined ? input.budget.reviewerRequests : 1, tokens: input.budget && input.budget.reviewerTokens !== undefined ? input.budget.reviewerTokens : 20000 }
    if (!STRATEGY_KINDS.has(config.executorKind) && input.budget && (input.budget.orchestratorRequests !== undefined || input.budget.orchestratorTokens !== undefined)) return fail('USAGE', 'An orchestrator budget applies only to a Nova Complex or Nova Parallel task on this host.')
    const orch = STRATEGY_KINDS.has(config.executorKind) ? { requests: input.budget && input.budget.orchestratorRequests !== undefined ? input.budget.orchestratorRequests : 4, tokens: input.budget && input.budget.orchestratorTokens !== undefined ? input.budget.orchestratorTokens : 80000 } : { requests: 0, tokens: 0 }
    for (const n of [eng.requests, eng.tokens, rev.requests, rev.tokens, orch.requests, orch.tokens]) if (!isCount(n)) return fail('USAGE', 'budget values must be non-negative integers.')
    if (eng.requests + rev.requests + orch.requests > limits.maxRequests || eng.tokens + rev.tokens + orch.tokens > limits.maxTokens) return fail('BUDGET_INVALID', 'The requested budget exceeds the Controller limit.', { maxRequests: limits.maxRequests, maxTokens: limits.maxTokens })
    metrics.submits += 1
    let receipt
    try {
      const real = fs.realpathSync(workspaceRoot)
      receipt = store.createTask(INTERNAL, { principalId: actor.principalId, idempotencyKey: input.idempotencyKey, mode: MODE, workspace: { id: 'ws_' + sha256(real).slice(0, 32), root: real }, request })
    } catch (error) { return error && error.code === 'ENOENT' ? fail('WORKSPACE_INVALID', 'The workspace does not exist.') : mapError(error) }
    const taskId = receipt.taskId
    return exclusive(taskId, async () => {
      const step = (view, fn) => fn(view.revision)
      let view = viewOf(taskId)
      if (view.attempts.length === 0) { const r = store.openAttempt(INTERNAL, { taskId, expectedRevision: view.revision, opKey: 'n04-attempt-1' }); view = viewOf(taskId); void r }
      const ensureBudget = (opKey, parentBudgetId, ownerAgentId, lim) => {
        view = viewOf(taskId)
        const existing = view.budgets.find((b) => b.ownerAgentId === ownerAgentId && b.parentBudgetId === parentBudgetId)
        if (existing) return existing.budgetId
        const d = admission.allocate(INTERNAL, { taskId, expectedRevision: view.revision, opKey, parentBudgetId, ownerAgentId, limits: lim })
        if (d.decision !== 'admitted' && !d.budgetId) throw new NovaError('BUDGET_INVALID', 'budget allocation refused: ' + d.reason)
        return d.budgetId
      }
      void step
      const root = ensureBudget('n04-budget-root', null, 'controller', { requests: eng.requests + rev.requests + orch.requests, tokens: eng.tokens + rev.tokens + orch.tokens })
      ensureBudget('n04-budget-engineer', root, agents.engineer.agentId, { requests: eng.requests, tokens: eng.tokens })
      ensureBudget('n04-budget-reviewer', root, agents.reviewer.agentId, { requests: rev.requests, tokens: rev.tokens })
      if (STRATEGY_KINDS.has(config.executorKind)) ensureBudget('nc-budget-orchestrator', root, agents.orchestrator.agentId, { requests: orch.requests, tokens: orch.tokens })
      view = viewOf(taskId)
      return ok({ taskId, revision: String(view.revision), state: view.state, attemptId: view.currentAttemptId, replayed: Boolean(receipt.replayed) })
    })
  }

  /**
   * Adaptive submit: the task gets ONE parent budget (the authorized total) and nothing else. Which scopes exist, and how big each is, is decided by the
   * router AFTER it picks a strategy, and only out of this parent: the router can never enlarge it.
   */
  async function submitAdaptive(actor, input) {
    const { store, admission } = parts
    if (!router || !adaptiveCfg || !adaptiveCfg.strategies) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'submit is unavailable: the adaptive host has no router.', { reason: 'nova-executor-not-configured' })
    const b = input.budget || {}
    if (Object.keys(b).some((k) => !['totalRequests', 'totalTokens'].includes(k))) return fail('USAGE', 'On the adaptive Nova host the budget is the task\'s parent budget: totalRequests and totalTokens only; the router decides the split.')
    const d = adaptiveCfg.defaultBudget || { requests: 120, tokens: 3000000 }
    // D5: the configured default may bound each physical token class too (absent = unlimited, as before); the router's role scopes take their share
    const total = { requests: b.totalRequests !== undefined ? b.totalRequests : d.requests, tokens: b.totalTokens !== undefined ? b.totalTokens : d.tokens, ...Object.fromEntries(['uncachedInputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'].filter((k) => isCount(d[k])).map((k) => [k, d[k]])) }
    if (!isCount(total.requests) || !isCount(total.tokens)) return fail('USAGE', 'budget values must be non-negative integers.')
    if (total.requests > limits.maxRequests || total.tokens > limits.maxTokens) return fail('BUDGET_INVALID', 'The requested budget exceeds the Controller limit.', { maxRequests: limits.maxRequests, maxTokens: limits.maxTokens })
    metrics.submits += 1
    let receipt
    try {
      const real = fs.realpathSync(input.workspaceRoot)
      receipt = store.createTask(INTERNAL, { principalId: actor.principalId, idempotencyKey: input.idempotencyKey, mode: MODE, workspace: { id: 'ws_' + sha256(real).slice(0, 32), root: real }, request: { prompt: String(input.prompt || '').slice(0, MAX_PROMPT), ...(input.context ? { context: input.context } : {}) } })
    } catch (error) { return error && error.code === 'ENOENT' ? fail('WORKSPACE_INVALID', 'The workspace does not exist.') : mapError(error) }
    const taskId = receipt.taskId
    return exclusive(taskId, async () => {
      let view = viewOf(taskId)
      if (view.attempts.length === 0) store.openAttempt(INTERNAL, { taskId, expectedRevision: view.revision, opKey: 'n04-attempt-1' })
      view = viewOf(taskId)
      if (!view.budgets.some((x) => x.parentBudgetId === null)) {
        const r = admission.allocate(INTERNAL, { taskId, expectedRevision: view.revision, opKey: 'n04-budget-root', parentBudgetId: null, ownerAgentId: 'controller', limits: total })
        if (r.decision !== 'admitted' && !r.budgetId) throw new NovaError('BUDGET_INVALID', 'budget allocation refused: ' + r.reason)
      }
      view = viewOf(taskId)
      return ok({ taskId, revision: String(view.revision), state: view.state, attemptId: view.currentAttemptId, replayed: Boolean(receipt.replayed) })
    })
  }

  /**
   * Adaptive run: ROUTE (idempotent, durable), then hand the task to the strategy the router recorded. The caller's `expectedRevision` is checked against the
   * task as the caller saw it; the routing steps advance the revision, so the strategy receives the new one.
   */
  async function runAdaptive(actor, input) {
    if (!router || !adaptiveCfg || !adaptiveCfg.strategies) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'run is unavailable: the adaptive host has no router.', { reason: 'nova-executor-not-configured' })
    let view = viewOf(input.taskId)
    const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
    const routed = await router.route(routerHost(input.taskId), input.taskId)
    if (!routed.ok) { if (routed.code === 'STRATEGY_REFUSED') metrics.refused += 1; return routed }
    const strategy = routed.data.decision.strategy
    const kind = KIND_OF_STRATEGY[strategy]
    const gate = executorGate(kind); if (gate) return gate
    view = viewOf(input.taskId)
    const next = { ...input, expectedRevision: String(view.revision) }
    const sc = scopedConfig(kind)
    const result = kind === EMV2_KIND ? await runEmv2(actor, next, sc) : await (kind === COMPLEX_KIND ? sc.complex : sc.parallel).driver.run(complexHost(kind), actor, next)
    return result.ok ? ok({ ...result.data, strategy, routing: router.summarize(routed.data.decision), routingReplayed: routed.data.replayed }) : { ...result, details: { ...(result.details || {}), strategy } }
  }

  // ── run: one controlled execution step ──
  async function run(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    // a later attempt never runs without its repair brief, under any strategy
    if (loc.view.state === 'executing' && N03Repair.briefMissing(loc.view)) return fail('N03_REPAIR_INCOMPLETE', 'The repair attempt has no recorded brief (its opening was interrupted); the Controller must recover it first.', { reason: 'n03-brief-missing' })
    if (adaptive) return exclusive(input.taskId, () => runAdaptive(actor, input))
    const gate = executorGate(); if (gate) return gate
    if (config.executorKind === EMV2_KIND) return exclusive(input.taskId, () => runEmv2(actor, input))
    if (config.executorKind === COMPLEX_KIND) return exclusive(input.taskId, () => config.complex.driver.run(complexHost(), actor, input))
    if (config.executorKind === PARALLEL_KIND) return exclusive(input.taskId, () => config.parallel.driver.run(complexHost(), actor, input))
    return exclusive(input.taskId, async () => {
      const { store, admission, adapter } = parts
      let view = viewOf(input.taskId)
      const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
      if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
      if (view.state !== 'executing') return fail('TASK_NOT_RUNNABLE', 'run needs an executing task, not ' + view.state + '.', { state: view.state })
      if (view.effects.some((e) => e.kind === 'workspace-execution' && e.attemptId === view.currentAttemptId)) return fail('TASK_NOT_RUNNABLE', 'The controlled execution step already ran for this attempt.', { reason: 'already-executed' })
      const attempt = attemptOf(view)
      const budget = view.budgets.find((b) => b.ownerAgentId === agents.engineer.agentId)
      if (!budget) return fail('BUDGET_INVALID', 'The task has no engineer budget.')
      metrics.runs += 1
      const prompt = Brief.composeTaskText({ ...view.request, prompt: N03Repair.taskTextOf(view) })   // the request (+ the N03 repair brief of this attempt) with the conversation brief when one was carried
      const model = config.models && config.models.find((m) => m.provider === agents.engineer.provider && m.model === agents.engineer.model)
      const expected = { inputTokensUpperBound: Math.ceil(Buffer.byteLength(prompt) / 2) + 64, maxOutputTokens: config.engineerMaxOutputTokens || 256 }
      const decision = admission.admit(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, expectedRevision: view.revision, idempotencyKey: 'n04-run-' + sha256(input.taskId + attempt.attemptId + ':' + view.effects.filter((e) => e.kind === 'model-permit').length).slice(0, 32), principalId: view.principalId, agent: { agentId: agents.engineer.agentId, role: 'engineer' }, budgetId: budget.budgetId, operation: 'model-call', provider: agents.engineer.provider, model: agents.engineer.model, workspaceId: view.workspace.id, expected })
      void model
      if (decision.decision !== 'admitted') { metrics.refused += 1; return fail('ADMISSION_REFUSED', 'Admission refused the model call before any provider contact.', { decision: decision.decision, reason: decision.reason, providerContacted: false }) }
      faultPoint('run:after-admit')
      const call = await adapter.run(decision.permit, { taskId: input.taskId, agentId: agents.engineer.agentId }, { input: prompt, sessionId: input.taskId })
      faultPoint('run:after-model')
      if (!call.ok) {
        return fail(call.code === 'outcome-uncertain' ? 'OUTCOME_UNCERTAIN' : 'MODEL_CALL_FAILED', call.code === 'outcome-uncertain' ? 'The model call outcome is uncertain; the task is held and the budget stays charged.' : 'The model call did not complete.', { code: call.code, stage: call.stage, providerContacted: call.providerContacted, detail: call.detail })
      }
      // The execution step is an external effect on the workspace: durable intent first, outcome after.
      view = viewOf(input.taskId)
      const intent = store.beginEffect(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attemptOf(view).revision, opKey: N03Repair.attemptOpKey(view, 'n04-exec-intent'), kind: 'workspace-execution', params: { permitId: decision.permit.permitId, replyDigest: sha256(String(call.text || '')), executorKind: SYNTHETIC_KIND }, replay: { policy: 'never' } })
      faultPoint('run:after-intent')
      let result
      try { result = await config.executor({ taskId: input.taskId, attemptId: attempt.attemptId, workspaceRoot: view.workspace.root, replyText: String(call.text || ''), prompt }) } catch (error) {
        if (error && error.name === 'SimulatedCrash') throw error
        view = viewOf(input.taskId)
        store.settleEffect(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, opId: intent.opId, opKey: N03Repair.attemptOpKey(view, 'n04-exec-outcome'), outcome: 'uncertain', reason: 'executor-threw' })
        return fail('OUTCOME_UNCERTAIN', 'The execution step failed part-way; the task is held and nothing is retried.', { reason: 'executor-threw' })
      }
      faultPoint('run:before-settle')
      store.settleEffect(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, opId: intent.opId, opKey: N03Repair.attemptOpKey(view, 'n04-exec-outcome'), outcome: 'succeeded', result: { summary: String(result && result.summary || '').slice(0, 200) } })
      view = viewOf(input.taskId)
      return ok({ taskId: input.taskId, revision: String(view.revision), state: view.state, permitId: decision.permit.permitId, usage: call.settled && call.settled.disposition })
    })
  }

  // ── run (real): one Nova worker session, every model request admitted by N02 through the adapter (`emv2` is the historical name of this executor kind) ──
  async function runEmv2(actor, input, cfg = config) {
    const { store } = parts
    const e = cfg.emv2
    let view = viewOf(input.taskId)
    const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
    if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
    if (view.state !== 'executing') return fail('TASK_NOT_RUNNABLE', 'run needs an executing task, not ' + view.state + '.', { state: view.state })
    if (view.effects.some((x) => x.kind === 'agent-session' && x.attemptId === view.currentAttemptId)) return fail('TASK_NOT_RUNNABLE', 'A session already ran for this attempt.', { reason: 'already-executed' })
    const attempt = attemptOf(view)
    const budget = view.budgets.find((b) => b.ownerAgentId === agents.engineer.agentId)
    if (!budget) return fail('BUDGET_INVALID', 'The task has no engineer budget.')
    metrics.runs += 1
    const prompt = Brief.composeTaskText({ ...view.request, prompt: N03Repair.taskTextOf(view) })   // the request (+ the N03 repair brief of this attempt) with the conversation brief when one was carried
    const sessionId = 'nova_' + sha256(input.taskId + ':' + attempt.attemptId).slice(0, 32)
    const workerRoute = taskTarget(view, 'primaryWorker', e.simple && typeof e.simple.defaultRoute === 'function' ? e.simple.defaultRoute() : null)
    let baselineDigest = null
    try { baselineDigest = baselineOf(view.workspace.root) } catch (error) { const f = snapshots.captureFailure(error); return fail('WORKSPACE_INVALID', f.message, f.details) }   // stored: the reviewer diffs against it, later captures are bound to it
    // Durable intent BEFORE any session exists; an intent without an outcome becomes uncertain/held on restart.
    const intent = store.beginEffect(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision, opKey: N03Repair.attemptOpKey(view, 'n05-session-intent'), kind: 'agent-session', params: { sessionId, preset: NOVA_WORKER_PRESET, ...(workerRoute ? { target: sessionRoute(workerRoute) } : {}), promptDigest: sha256(prompt), baselineDigest, executorKind: EMV2_KIND }, replay: { policy: 'never' } })
    faultPoint('run:after-intent')
    const entry = { sessionId, cancelRequested: false, cancelOutcome: null }
    live.set(input.taskId, entry)
    let end
    let bound = false
    try {
      await e.ports.createSession({ sessionId, workspaceId: view.workspace.id, workspaceRoot: view.workspace.root, agentPreset: NOVA_WORKER_PRESET })
      await e.ports.prepare({ sessionId, cwd: view.workspace.root, preset: NOVA_WORKER_PRESET })
      e.simple.bindSession({ sessionId, taskId: input.taskId, agentId: agents.engineer.agentId, workspaceRoot: view.workspace.root, ...(workerRoute ? { route: workerRoute } : {}) }); bound = true
      faultPoint('run:after-bind')
      await e.ports.prompt({ sessionId, requestId: 'nova-' + sha256(sessionId).slice(0, 24), text: prompt })
      end = await e.ports.awaitTurnEnd(sessionId, { timeoutMs: cfg.sessionTimeoutMs || 15 * 60 * 1000 })
    } catch (error) {
      if (error && error.name === 'SimulatedCrash') throw error
      end = { reason: 'unknown', error: String(error && error.message ? error.message : error).slice(0, 200) }
    }
    const confirmedEnd = end && (end.reason === 'end' || end.reason === 'error' || end.reason === 'aborted')
    // A session whose end is NOT confirmed is stopped (best effort) and stays BOUND: it keeps passing through the Nova gates (no request is admitted
    // while the task is held, tools stay default-deny and confined) instead of continuing unmanaged. Held-task resolution stops and unbinds it.
    if (entry.cancelRequested ? end.reason !== 'end' : !confirmedEnd) {
      try { await e.ports.cancelTurn(sessionId) } catch { /* outcome decided below */ }
    }
    // NX-08: the turn end also ends the session's background processes and waits for the confirmation
    let processesEnded = { confirmed: true }
    if (bound) { try { processesEnded = (await e.simple.turnEnded(sessionId)) || { confirmed: true } } catch { processesEnded = { confirmed: false } } if (confirmedEnd) e.simple.unbindSession(sessionId) }
    live.delete(input.taskId)
    faultPoint('run:before-settle')
    // Only a confirmed turn end proves the agent stopped, and only with every background process confirmed ended (NX-08). Anything else leaves
    // the effect UNCERTAIN (held, never re-run).
    const leftover = typeof e.simple.liveJobs === 'function' ? e.simple.liveJobs(sessionId) : 0
    const confirmed = end && (end.reason === 'end' || end.reason === 'error' || end.reason === 'aborted') && processesEnded.confirmed !== false && leftover === 0
    const outcome = !confirmed ? 'uncertain' : end.reason === 'end' ? 'succeeded' : 'failed'
    // NX-09: a CONFIRMED end by a provider stream timeout (not a cancellation) is recorded as such, permanently; it stays a failure, never a success
    const streamTimeout = outcome === 'failed' && end.reason === 'error' && !entry.cancelRequested && STREAM_TIMEOUT.test(String(end.error || '') + ' ' + String(end.code || ''))
    store.settleEffect(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, opId: intent.opId, opKey: N03Repair.attemptOpKey(viewOf(input.taskId), 'n05-session-outcome'), outcome, result: { turnEnd: end.reason, cancelRequested: entry.cancelRequested, ...(streamTimeout ? { streamTimeout: true } : {}) }, ...(outcome === 'uncertain' ? { reason: (processesEnded.confirmed === false || leftover > 0 ? 'background-processes-not-confirmed-ended:' + leftover : 'session-outcome-unconfirmed:' + String(end && (end.error || end.reason)).slice(0, 80)) } : {}) })
    entry.cancelOutcome = entry.cancelRequested ? (confirmed ? 'confirmed-stopped' : 'outcome-unknown') : null
    view = viewOf(input.taskId)
    const permits = view.effects.filter((x) => x.kind === 'model-permit').length
    if (outcome === 'uncertain') return fail('OUTCOME_UNCERTAIN', 'The session outcome is unconfirmed; the task is held and nothing is retried.', { turnEnd: end.reason, cancel: entry.cancelOutcome, sessionId })
    if (outcome === 'failed') return fail('SESSION_FAILED', (streamTimeout ? 'The provider stream timed out; ' : '') + 'The agent session ended without completing its turn (' + end.reason + ')' + (workerRoute ? ' on ' + workerRoute.provider + '/' + workerRoute.model : '') + (end.error ? ': ' + String(end.error).slice(0, 200) : '') + '.', { turnEnd: end.reason, cancel: entry.cancelOutcome, modelRequests: permits, sessionId })
    return ok({ taskId: input.taskId, revision: String(view.revision), state: view.state, sessionId, modelRequests: permits, turnEnd: end.reason })
  }

  /** Cancellation of a LIVE session in this host. Distinguishes a confirmed stop from an unknown outcome. */
  async function cancel(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    const entry = live.get(input.taskId)
    if (!entry) return fail('NOT_CANCELLABLE', 'The task has no live session in this host. A held task is inspected and resolved with novaInspectHold / novaResolveHold, or closed with novaAbandon (operator only).', { reason: 'no-live-session' })
    // A stop request is a safety control: it is deliberately NOT revision-gated (the revision moves with every
    // model request of the running session). It targets the one live session of this task in this host.
    entry.cancelRequested = true
    // Nova Parallel keeps SEVERAL live sessions in `entry.sessions`; every one of them is stopped, and the run observes each outcome.
    const liveSessions = entry.sessions ? [...entry.sessions] : entry.sessionId ? [entry.sessionId] : []
    for (const sessionId of liveSessions) { try { await sessionPorts(kindOf(loc.view)).cancelTurn(sessionId) } catch { /* the run observes the outcome */ } }
    return ok({ taskId: input.taskId, requested: true, sessionId: entry.sessionId || null, ...(entry.sessions ? { sessions: liveSessions.length } : {}), note: liveSessions.length ? 'The stop is confirmed only when each session ends; until then the outcome is unknown.' : 'No worker session has started yet; the run stops before starting one.' })
  }

  // ── held-task resolution: inspect / resolve / abandon (authenticated, Controller-owned; see hold-resolution.cjs) ──
  // Trusted-composition option (absent = byte-for-byte the previous behavior): a held Sentry effect (`sentry-*`) is classified by the Sentry verifier's own
  // READ-ONLY observation; every other effect kind keeps the strategy driver's classification.
  const sentryHold = config.sentryHold && typeof config.sentryHold.classifyHeldEffect === 'function' ? config.sentryHold : null
  function withSentryHold(driver) {
    if (!sentryHold) return driver
    return Object.create(driver || null, { classifyHeldEffect: { value: async (h, v, effect) => (String(effect && effect.kind).startsWith('sentry-') ? sentryHold.classifyHeldEffect(h, v, effect) : (driver && typeof driver.classifyHeldEffect === 'function' ? driver.classifyHeldEffect(h, v, effect) : null)) } })
  }
  function holdContext(view, actor) {
    const kind = kindOf(view)
    const cfg = STRATEGY_KINDS.has(kind) ? strategyConfig(kind) : (kind === EMV2_KIND ? (scopedConfig(kind) || {}).emv2 : null)
    return { parts, view, taskId: view.taskId, generation: parts.generation, simple: cfg && cfg.simple, ports: cfg && cfg.ports, driver: withSentryHold(cfg && cfg.driver), host: complexHost(kind), actor, faultPoint, attemptOf, viewOf: () => viewOf(view.taskId), stopTimeoutMs: config.holdStopTimeoutMs }
  }
  async function inspectHold(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    try { return ok(await holdModule.inspect(holdContext(loc.view, actor))) } catch (error) { return mapError(error) }
  }
  async function resolveHold(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    return exclusive(input.taskId, async () => {
      const view = viewOf(input.taskId)
      const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
      if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
      const r = await holdModule.resolve(holdContext(view, actor), input)
      return r.ok ? ok(r.data) : fail(r.code, r.message, r.details)
    })
  }
  async function abandonHold(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    return exclusive(input.taskId, async () => {
      const view = viewOf(input.taskId)
      const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
      const r = await holdModule.abandon(holdContext(view, actor), input)
      return r.ok ? ok(r.data) : fail(r.code, r.message, r.details)
    })
  }

  // ── verify: capture -> plan -> checks -> review -> verdict (resumable) ──
  async function verify(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    return exclusive(input.taskId, async () => {
      const { store, verifier, reviewer, snapshotsDir } = parts
      let view = viewOf(input.taskId)
      const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
      if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
      if (!['executing', 'candidate_frozen', 'verifying'].includes(view.state)) return fail('TASK_NOT_VERIFIABLE', 'verify needs an executing or verifying task, not ' + view.state + '.', { state: view.state })
      const kind = kindOf(view)
      if (adaptive) {
        if (!kind) return fail('STRATEGY_NOT_SELECTED', 'The task has no recorded strategy decision; run it first.', { reason: 'no-strategy-decision' })
        if (!router.consistent(view, router.decisionOf(view))) return fail('ROUTING_MISMATCH', 'A recorded execution of this task does not belong to its decided strategy.', { decided: STRATEGY_OF_KIND[kind] })
      }
      metrics.verifies += 1
      const attempt = attemptOf(view)
      const requested = Array.isArray(input.checks) ? input.checks : []
      const reviewRequired = input.review !== 'none'
      if (reviewRequired && !reviewer) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'Independent review is required but no reviewer transport is configured.', { reason: 'nova-reviewer-not-configured' })
      if (view.state === 'executing' && STRATEGY_KINDS.has(kind)) {
        // The orchestrator's readiness only lets the Controller START verification; N03/N04 decide everything else.
        const ready = strategyConfig(kind).driver.readiness(view)
        if (!ready.ready) return fail('ORCHESTRATOR_NOT_READY', 'The orchestrator has not judged the candidate ready for verification.', { decision: ready.decision, reason: 'no-ready-decision' })
      }
      if (view.state === 'executing') {
        // Nova Parallel: a worker node's own success is NOT an execution to verify. Only the integrated candidate PUBLISHED to the task
        // workspace is (a succeeded `workspace-publish` effect), so a task whose workers all succeeded but whose integration did not
        // finish has nothing to verify.
        let execEffect = kind === PARALLEL_KIND
          ? view.effects.find((e) => e.kind === 'workspace-publish' && e.state === 'succeeded' && e.attemptId === view.currentAttemptId)
          : view.effects.find((e) => (e.kind === 'workspace-execution' || e.kind === 'agent-session') && e.state === 'succeeded' && e.attemptId === view.currentAttemptId)
        // NX-09: ONE Controller-authorized verification of what a session left behind when the provider stream timed out. The timeout is not a
        // success: the candidate goes through the normal capture, N03 checks, independent review and Sentry policy, and fails like any other.
        let recovery = null
        if (!execEffect && input.recovery === 'stream-timeout') {
          if (!actor || actor.kind !== 'internal') return fail('UNAUTHORIZED', 'A stream-timeout recovery is authorized by the Controller only.')
          const sessions = view.effects.filter((e) => e.kind === 'agent-session' && e.attemptId === view.currentAttemptId)
          const s = sessions.length === 1 ? sessions[0] : null
          const why = kind !== EMV2_KIND ? 'only a Simple worker session is recovered (Complex and Parallel keep failing closed)'
            : !s ? 'the attempt has no single worker session'
              : s.state !== 'failed' || !(s.outcome && s.outcome.result && s.outcome.result.streamTimeout === true) ? 'the session did not end by a confirmed provider stream timeout'
                : live.has(input.taskId) ? 'a session of the task is still live in this host'
                  : view.effects.some((e) => e.attemptId === view.currentAttemptId && (e.state === 'intended' || e.state === 'held')) ? 'an operation of the attempt is unsettled'
                    : (() => { const e2 = (scopedConfig(kind) || config).emv2 || {}; return typeof (e2.simple || {}).liveJobs === 'function' && e2.simple.liveJobs(s.params && s.params.sessionId) > 0 })() ? 'a background job of the session is still running'
                      : null
          if (why) return fail('RECOVERY_NOT_ELIGIBLE', 'The timed-out session cannot be verified: ' + why + '.', { reason: why })
          const payload = { schema: 'nexus.execution-recovery/1', cause: 'stream-timeout', sessionOpId: s.opId, baselineDigest: (s.params && s.params.baselineDigest) || null }
          try { store.recordObservation(INTERNAL, { taskId: input.taskId, attemptId: view.currentAttemptId, kind: RECOVERY_KIND, operationId: s.opId, opKey: 'n09-recovery-' + view.currentAttemptId, subjectDigest: sha256(C.canonicalize(payload)), payload }) } catch (error) { return mapError(error) }
          faultPoint('verify:after-recovery-record')
          view = viewOf(input.taskId)
          execEffect = s; recovery = payload
        }
        // NX-08: nothing is captured while a background process of the session is still alive (it could still change the candidate)
        if (execEffect && kind === EMV2_KIND) { const e2 = (scopedConfig(kind) || config).emv2 || {}; const n = e2.simple && typeof e2.simple.liveJobs === 'function' ? e2.simple.liveJobs(execEffect.params && execEffect.params.sessionId) : 0; if (n > 0) return fail('EXECUTION_NOT_SETTLED', n + ' background process group(s) of the session are still alive; nothing is captured until they end.', { liveProcessGroups: n }) }
        const executed = Boolean(execEffect)
        if (!executed) return fail('EXECUTION_NOT_RECORDED', 'There is no recorded, successful execution step to verify.', { reason: 'no-execution-effect' })
        if (execEffect.kind === 'agent-session' || execEffect.kind === 'workspace-publish') {
          // A final message is not proof of work: the real executor must have changed the workspace.
          let live2 = null
          try { live2 = snapshots.workspaceDigest(view.workspace.root, captureOptions(execEffect.params && execEffect.params.baselineDigest)) } catch { live2 = null }
          if (live2 && execEffect.params && live2 === execEffect.params.baselineDigest) return fail('NO_WORKSPACE_CHANGE', 'The session finished without changing the workspace; there is no candidate to verify.', { reason: 'workspace-unchanged' })
        }
        const cap = verifier.captureCandidate(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, ...captureOptions(baselineDigestOf(view, attempt.attemptId)) })
        if (!cap.ok) return refusal('CAPTURE_REFUSED', captureRefusalMessage(cap), cap)
        faultPoint('verify:after-capture')
        view = viewOf(input.taskId)
      }
      if (view.state === 'candidate_frozen') {
        store.transition(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attemptOf(view).revision, opKey: N03Repair.attemptOpKey(view, 'n04-to-verifying'), to: 'verifying' })
        view = viewOf(input.taskId)
      }
      const candidate = attemptOf(view).candidate
      let plan = view.verifications.filter((v) => v.candidateId === candidate.candidateId).pop()
      if (!plan) {
        const checks = requested.map((checkId) => ({ checkId: String(checkId), required: true }))
        if (reviewRequired) checks.push({ checkId: REVIEW_CHECK_ID, kind: 'review', required: true, overridable: true })
        const pl = verifier.plan(INTERNAL, { taskId: input.taskId, attemptId: attempt.attemptId, implementerAgentId: agents.engineer.agentId, idempotencyKey: 'n04-plan-' + candidate.candidateId, checks })
        if (!pl.ok) return refusal('PLAN_REFUSED', 'The verification plan was refused.', pl)
        view = viewOf(input.taskId)
        plan = view.verifications.find((v) => v.planId === pl.planId)
      }
      if (!plan.verdict) {
        for (const check of plan.checks) {
          if (check.kind === 'review') continue
          const states = verifier.checkStates(INTERNAL, input.taskId, plan.planId).find((s) => s.checkId === check.checkId)
          if (states && states.state !== 'missing') continue
          await verifier.runCheck(INTERNAL, { taskId: input.taskId, planId: plan.planId, checkId: check.checkId })
        }
        faultPoint('verify:after-checks')
        const review = plan.checks.find((c) => c.kind === 'review')
        if (review) {
          const state = verifier.checkStates(INTERNAL, input.taskId, plan.planId).find((s) => s.checkId === review.checkId)
          if (!state || state.state === 'missing') {
            const reviewerBudget = reviewerBudgetOf(input.taskId)
            const reviewerTarget = taskTarget(viewOf(input.taskId), 'reviewer', agents.reviewer)
            const policy = reviewerPolicyOf(reviewerTarget)
            await reviewer.runReview(INTERNAL, { taskId: input.taskId, planId: plan.planId, checkId: review.checkId, reviewContext: reviewContextOf(input.taskId, plan.planId), reviewer: { agentId: agents.reviewer.agentId, role: 'reviewer', budgetId: reviewerBudget && reviewerBudget.budgetId, provider: reviewerTarget.provider, model: reviewerTarget.model }, maxOutputTokens: (policy && policy.maxOutputTokens) || config.reviewerMaxOutputTokens, ...(policy ? { responseFormat: policy.responseFormat || undefined, reasoningEffort: policy.reasoningEffort || undefined, timeoutMs: policy.timeoutMs || undefined, fitInputToBudget: policy.fitInputToBudget === true } : {}) })
            faultPoint('verify:after-review')
          }
          const after = verifier.checkStates(INTERNAL, input.taskId, plan.planId).find((s) => s.checkId === review.checkId)
          const resultEvidence = viewOf(input.taskId).evidence.find((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.result && e.payload.planId === plan.planId && e.payload.checkId === review.checkId)
          const overridden = viewOf(input.taskId).evidence.some((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.override && e.payload.planId === plan.planId)
          if (resultEvidence && REVIEW_OVERRIDABLE_OUTCOMES.has(resultEvidence.payload.outcome) && !overridden) {
            return ok({ taskId: input.taskId, revision: String(viewOf(input.taskId).revision), state: viewOf(input.taskId).state, planId: plan.planId, verdict: null, awaiting: 'review-resolution', reviewOutcome: resultEvidence.payload.outcome, reason: resultEvidence.payload.reason || null, guidance: 'The required independent review produced no usable verdict. Override it explicitly (novaOverride, recorded as an operator override, never as a reviewer pass) or leave the task unverified.' })
          }
          void after
        }
        const fin = verifier.finalize(INTERNAL, { taskId: input.taskId, planId: plan.planId })
        if (!fin.ok) return refusal('VERDICT_NOT_READY', 'The verification verdict could not be recorded yet.', fin)
        faultPoint('verify:after-verdict')
      }
      view = viewOf(input.taskId)
      plan = view.verifications.find((v) => v.planId === plan.planId)
      // Lifecycle follows the verdict. A verdict never completes anything.
      if (view.state === 'verifying') {
        const to = plan.verdict.outcome === 'passed' ? 'reviewing_or_exempt' : plan.verdict.outcome === 'interrupted' ? 'held' : 'repair_pending'
        store.transition(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: attemptOf(view).attemptId, expectedAttemptRevision: attemptOf(view).revision, opKey: 'n04-after-verdict-' + plan.planId, to, reason: to === 'held' ? 'verification-interrupted' : undefined })
        view = viewOf(input.taskId)
      }
      return ok({ taskId: input.taskId, revision: String(view.revision), state: view.state, planId: plan.planId, verdict: plan.verdict.outcome, reviewDisposition: plan.verdict.reviewDisposition, reasons: plan.verdict.reasons })
    })
  }

  // ── override: operator waiver of an UNAVAILABLE/INVALID required review ──
  async function override(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    return exclusive(input.taskId, async () => {
      const { verifier } = parts
      const view = viewOf(input.taskId)
      const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
      const plan = view.verifications.filter((v) => v.candidateId === (attemptOf(view) && attemptOf(view).candidate && attemptOf(view).candidate.candidateId)).pop()
      if (!plan || plan.verdict) return fail('OVERRIDE_NOT_APPLICABLE', 'There is no open verification plan awaiting a review resolution.')
      const review = plan.checks.find((c) => c.kind === 'review')
      if (!review || !review.overridable) return fail('OVERRIDE_NOT_APPLICABLE', 'The plan has no overridable review check.')
      const result = view.evidence.find((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.result && e.payload.planId === plan.planId && e.payload.checkId === review.checkId)
      if (!result || !REVIEW_OVERRIDABLE_OUTCOMES.has(result.payload.outcome)) return fail('OVERRIDE_NOT_APPLICABLE', 'A review override is possible only after an unavailable or invalid review; a reviewer verdict stands.', { reviewOutcome: result ? result.payload.outcome : 'none' })
      if (typeof input.reason !== 'string' || input.reason.trim() === '') return fail('USAGE', 'An override needs a reason.')
      const r = verifier.overrideReview(INTERNAL, { taskId: input.taskId, planId: plan.planId, checkId: review.checkId, operatorId: actor.operatorId, reason: input.reason.slice(0, 300) })
      if (!r.ok) return fail('OVERRIDE_REFUSED', 'The override was refused.', { reason: r.code, message: r.message })
      return ok({ taskId: input.taskId, revision: String(viewOf(input.taskId).revision), planId: plan.planId, disposition: 'override-recorded', operatorId: actor.operatorId })
    })
  }

  // ── complete: the Controller completion decision ──
  async function complete(actor, input) {
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    return exclusive(input.taskId, async () => {
      const { store } = parts
      let view = viewOf(input.taskId)
      if (view.state === 'complete' && view.completion) return ok({ taskId: input.taskId, revision: String(view.revision), state: 'complete', completion: view.completion, replayed: true })
      const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
      if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
      metrics.completions += 1
      const deny = (reasons) => { metrics.completionsDenied += 1; return fail('COMPLETION_DENIED', 'The completion policy denies completion.', { reasons }) }
      // Freshness the journal cannot see: the verified snapshot must still be intact and the workspace must still be that snapshot.
      const attempt = attemptOf(view)
      if (attempt && attempt.candidate) {
        const digest = attempt.candidate.identity.snapshotDigest
        try { snapshots.openSnapshot(parts.snapshotsDir, digest) } catch { return deny(['snapshot-store-corrupt-or-missing']) }
        let live
        try { live = snapshots.workspaceDigest(view.workspace.root, captureOptions(digest)) } catch { return deny(['workspace-not-capturable']) }
        if (live !== digest) return deny(['workspace-changed-since-capture'])
      }
      if (view.state === 'reviewing_or_exempt') {
        store.decideCompletion(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: view.currentAttemptId, expectedAttemptRevision: attemptOf(view).revision, stage: 'ready', opKey: 'n04-ready' })
        faultPoint('complete:after-ready')
        view = viewOf(input.taskId)
      }
      if (view.state === 'ready_to_complete') {
        store.decideCompletion(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, attemptId: view.currentAttemptId, expectedAttemptRevision: attemptOf(view).revision, stage: 'complete', opKey: 'n04-complete' })
        view = viewOf(input.taskId)
      } else if (view.state !== 'complete') {
        const preview = store.previewCompletion(INTERNAL, input.taskId, 'ready')
        return deny(preview.reasons.length ? preview.reasons : ['lifecycle-state:' + view.state])
      }
      return ok({ taskId: input.taskId, revision: String(view.revision), state: view.state, completion: view.completion })
    })
  }

  // ── status projection (read-only, journal-derived) ──
  /** The reviewer scope a review uses: the newest one with requests left (an N03 repair attempt carves its own; the first review keeps the routed one). */
  function reviewerBudgetOf(taskId) {
    const view = viewOf(taskId)
    const scopes = view.budgets.filter((b) => b.ownerAgentId === agents.reviewer.agentId)
    if (scopes.length <= 1) return scopes[0]
    let state = {}; try { state = parts.admission.status(INTERNAL, taskId).budgets } catch { /* the newest scope then */ }
    const open = scopes.filter((b) => { const s = state[b.budgetId]; return !s || !s.remaining || s.remaining.requests === null || s.remaining.requests > 0 })
    return (open.length ? open : scopes)[(open.length ? open : scopes).length - 1]
  }

  // ── N03 repair (Controller-internal, trusted callers only: the lifecycle stepper) ──
  /** Read-only: is the failed N03 verification of the current attempt actionable, and how many repair attempts remain? (n03-repair.cjs) */
  function n03RepairFacts(taskId) {
    const loc = locateTask(taskId); if (loc.error) return loc.error
    return ok(N03Repair.repairFacts(loc.view, { maxAttempts: config.n03Repair && config.n03Repair.maxAttempts }))
  }
  /** Read-only: the defects of the task's most recently verified candidate (any state), for the final report of a task that could not be finished. */
  function n03OpenDefects(taskId) {
    const loc = locateTask(taskId); if (loc.error) return loc.error
    return ok(N03Repair.latestDefects(loc.view))
  }
  /**
   * Open the next attempt of a task whose N03 verification failed with an ACTIONABLE defect (`repair_pending → executing`, the existing state machine)
   * and record the Controller's repair brief on it as trusted evidence. Nothing else changes: the request, the budgets, the pinned roles and every
   * verification rule stay; the new candidate is verified from scratch. Refuses anything that is not actionable or over the attempt limit.
   */
  function openN03Repair(principal, input) {
    if (!principal || principal.kind !== 'internal') return fail('UNAUTHORIZED', 'an N03 repair attempt is opened by the Controller only')
    const ready = ensure(); if (!ready.ok) return ready
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    let view = loc.view
    const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
    if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
    const facts = N03Repair.repairFacts(view, { maxAttempts: config.n03Repair && config.n03Repair.maxAttempts })
    if (!facts.actionable) return fail(facts.refusal === 'repair-limit-reached' ? 'N03_REPAIR_LIMIT' : 'N03_NOT_REPAIRABLE', 'no N03 repair: ' + facts.refusal, { facts: { refusal: facts.refusal, kinds: facts.kinds, attemptsUsed: facts.attemptsUsed, limit: facts.limit } })
    const fromAttemptId = view.currentAttemptId || (view.attempts.slice(-1)[0] || {}).attemptId
    // Budget: the new attempt runs inside the task's OWN budget. The worker continues on its existing scope (it must have requests left); the new
    // independent review needs one more reviewer scope, sized like the routed reviewer allocation and carved from the task's root budget. If the root
    // has no room, there is no repair (fail closed): nothing is ever granted beyond what the task was authorized.
    const root = view.budgets.find((b) => b.parentBudgetId === null)
    if (!root) return fail('N03_REPAIR_BUDGET', 'no N03 repair: the task has no root budget')
    let budgetState; try { budgetState = parts.admission.status(INTERNAL, input.taskId).budgets } catch (error) { return mapError(error) }
    // requests and tokens are POOLED (owner decision 2026-12-03): a scope's own remaining and the task pool's remaining both bound it
    const rem = (id, dim) => { const s = budgetState[id]; return !s || !s.remaining || s.remaining[dim] === null || s.remaining[dim] === undefined ? Infinity : s.remaining[dim] }
    const left = (b) => rem(b.budgetId, 'requests') > 0 && rem(root.budgetId, 'requests') > 0
    if (!view.budgets.some((b) => b.ownerAgentId === agents.engineer.agentId && left(b))) return fail('N03_REPAIR_BUDGET', 'no N03 repair: the worker budget of the task is exhausted')
    const decisionEv = (view.evidence || []).filter((e) => e.trusted && e.kind === 'strategy-decision' && e.payload && e.payload.budget && e.payload.budget.allocation).slice(-1)[0]
    const shape = (decisionEv && decisionEv.payload.budget.allocation.reviewer) || { requests: 1, tokens: 40000 }
    // the pool must still hold a whole independent review on top of at least one more worker request
    if (rem(root.budgetId, 'requests') < shape.requests + 1 || rem(root.budgetId, 'tokens') < shape.tokens) return fail('N03_REPAIR_BUDGET', 'no N03 repair: the task\'s root budget has no room for another independent review (pool ' + rem(root.budgetId, 'requests') + ' requests left)')
    let carved
    try { carved = parts.admission.allocate(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, opKey: 'n03-budget-reviewer-' + (facts.attemptsUsed + 1), parentBudgetId: root.budgetId, ownerAgentId: agents.reviewer.agentId, limits: { requests: shape.requests, tokens: shape.tokens } }) } catch (error) { return mapError(error) }
    if (!carved || (carved.decision !== 'admitted' && !carved.budgetId)) return fail('N03_REPAIR_BUDGET', 'no N03 repair: the task\'s root budget has no room for another independent review (' + clip(carved && carved.reason, 80) + ')')
    faultPoint('n03-repair:after-allocate')
    view = viewOf(input.taskId)
    try {
      parts.store.openAttempt(INTERNAL, { taskId: input.taskId, expectedRevision: view.revision, opKey: 'n03-repair-attempt-' + (facts.attemptsUsed + 1) })
      faultPoint('n03-repair:after-attempt')
      view = viewOf(input.taskId)
      parts.store.recordObservation(INTERNAL, { taskId: input.taskId, attemptId: view.currentAttemptId, ...N03Repair.briefRecord(facts, fromAttemptId) })
    } catch (error) { return mapError(error) }
    faultPoint('n03-repair:after-brief')
    view = viewOf(input.taskId)
    return ok({ taskId: input.taskId, attemptId: view.currentAttemptId, revision: String(view.revision), state: view.state, repair: facts.attemptsUsed + 1, limit: facts.limit, kinds: facts.kinds })
  }

  /**
   * Finish an N03 repair opening that a crash interrupted after the attempt was opened and before its brief was recorded. Idempotent (the same operation key and
   * the same content as the interrupted opening: the brief is a pure function of older journal evidence), opens nothing, spends nothing and never raises a limit.
   */
  function recoverN03Repair(principal, input) {
    if (!principal || principal.kind !== 'internal') return fail('UNAUTHORIZED', 'an N03 repair attempt is recovered by the Controller only')
    const ready = ensure(); if (!ready.ok) return ready
    const loc = locateTask(input.taskId); if (loc.error) return loc.error
    const view = loc.view
    const stale = revisionOk(view, input.expectedRevision); if (stale) return stale
    if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
    const past = N03Repair.recoverableView(view)
    if (!past) return fail('N03_REPAIR_NOT_RECOVERABLE', 'the current attempt is not an N03 repair attempt whose brief was lost before it did anything')
    const facts = N03Repair.repairFacts(past, { maxAttempts: config.n03Repair && config.n03Repair.maxAttempts })
    if (!facts.actionable) return fail('N03_REPAIR_NOT_RECOVERABLE', 'the repair brief cannot be rebuilt: ' + facts.refusal)
    try { parts.store.recordObservation(INTERNAL, { taskId: input.taskId, attemptId: view.currentAttemptId, ...N03Repair.briefRecord(facts, past.currentAttemptId) }) } catch (error) { return mapError(error) }
    faultPoint('n03-repair:after-recovery')
    return ok({ taskId: input.taskId, attemptId: view.currentAttemptId, repair: facts.attemptsUsed + 1, limit: facts.limit, kinds: facts.kinds })
  }

  const STATUS_OF = Object.freeze({ prepared: 'queued', executing: 'running', candidate_frozen: 'verifying', verifying: 'verifying', reviewing_or_exempt: 'verifying', ready_to_complete: 'verifying', complete: 'completed', repair_pending: 'failed', held: 'held', cancelling: 'cancelling', interrupted: 'interrupted' })
  function projectView(view) {
    const attempt = attemptOf(view) || view.attempts[view.attempts.length - 1] || null
    const candidate = attempt && attempt.candidate
    const candidateId = candidate && candidate.candidateId
    const plan = candidateId ? view.verifications.filter((v) => v.candidateId === candidateId).pop() : null
    let budget = { scopes: [], problems: [] }
    try {
      const s = parts.admission.status(INTERNAL, view.taskId)
      budget = { scopes: Object.values(s.budgets).map((b) => ({ budgetId: b.budgetId, ownerAgentId: b.ownerAgentId, parentBudgetId: b.parentBudgetId, limits: b.limits, remaining: b.remaining, ledger: b.ledger })), operations: s.operations.map((o) => ({ opId: o.opId, budgetId: o.budgetId, agentId: o.agentId, state: o.state })), problems: s.problems }
    } catch { budget = { scopes: [], problems: ['budget-unreadable'] } }
    const verification = { state: 'none', planId: null, checks: [], verdict: null, reviewDisposition: null, awaiting: null }
    if (plan) {
      const derived = parts.verifier.stateOf(INTERNAL, view.taskId, candidateId)
      verification.state = derived.state; verification.planId = plan.planId
      verification.checks = parts.verifier.checkStates(INTERNAL, view.taskId, plan.planId).map((c) => ({ checkId: c.checkId, state: c.state }))
      if (plan.verdict) { verification.verdict = plan.verdict.outcome; verification.reviewDisposition = plan.verdict.reviewDisposition }
    }
    const reviewCheck = plan && plan.checks.find((c) => c.kind === 'review')
    const reviewResult = reviewCheck ? view.evidence.find((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.result && e.payload.planId === plan.planId && e.payload.checkId === reviewCheck.checkId) : null
    const overrideEvidence = plan ? view.evidence.find((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.override && e.payload.planId === plan.planId) : null
    if (plan && !plan.verdict && reviewResult && REVIEW_OVERRIDABLE_OUTCOMES.has(reviewResult.payload.outcome) && !overrideEvidence) verification.awaiting = 'review-resolution'
    const counts = { total: view.evidence.length, trusted: 0, agentClaims: 0, byKind: {} }
    for (const e of view.evidence) { if (e.trusted) counts.trusted += 1; else counts.agentClaims += 1; counts.byKind[e.kind] = (counts.byKind[e.kind] || 0) + 1 }
    let preview = null
    if (['reviewing_or_exempt', 'ready_to_complete'].includes(view.state)) { try { preview = parts.store.previewCompletion(INTERNAL, view.taskId, view.state === 'reviewing_or_exempt' ? 'ready' : 'complete') } catch { preview = null } }
    const status = STATUS_OF[view.state]
    const statusReason = view.hold ? view.hold.reason : view.state === 'repair_pending' ? 'verification-' + ((plan && plan.verdict && plan.verdict.outcome) || 'failed') : null
    return {
      taskId: view.taskId, cohort: 'nova', mode: MODE, status, statusReason, lifecycleState: view.state, revision: String(view.revision), health: view.health, createdAt: view.createdAt, updatedAt: view.updatedAt,
      workspace: { id: view.workspace.id },
      attempt: attempt ? { attemptId: attempt.attemptId, ordinal: attempt.ordinal, revision: attempt.revision, open: attempt.open } : null,
      candidate: candidate ? { candidateId, snapshotDigest: candidate.identity.snapshotDigest } : null,
      execution: { effects: view.effects.filter((e) => e.kind !== 'model-permit').map((e) => ({ opId: e.opId, kind: e.kind, state: e.state, executorKind: e.params && e.params.executorKind ? e.params.executorKind : null })), synthetic: view.effects.some((e) => e.kind === 'workspace-execution') },
      budget,
      verification,
      review: { required: Boolean(reviewCheck && reviewCheck.required), outcome: reviewResult ? reviewResult.payload.outcome : null, reason: reviewResult ? reviewResult.payload.reason || null : null, independent: reviewResult ? reviewResult.payload.independent === true : null, disposition: plan && plan.verdict ? plan.verdict.reviewDisposition : null, inputTruncated: reviewResult ? reviewResult.payload.inputTruncated === true : null, policy: reviewResult && reviewResult.payload.policy ? reviewResult.payload.policy : null, override: overrideEvidence ? { operatorId: overrideEvidence.payload.operatorId, reason: overrideEvidence.payload.reason } : null },
      completion: { decided: view.completion || null, policy: preview },
      evidence: counts,
      hold: view.hold,
      integrity: view.integrity,
      strategy: STRATEGY_OF_KIND[kindOf(view)] || null,
      routing: router ? router.routingView(view) : null,
      agents: agentsView(view, budget, kindOf(view)),
      orchestration: STRATEGY_KINDS.has(kindOf(view)) && strategyConfig(kindOf(view)) && strategyConfig(kindOf(view)).driver.orchestrationView ? strategyConfig(kindOf(view)).driver.orchestrationView(view) : null,
      operatorActions: [],
    }
  }

  /** Who is working on the task, in which role, on which route, and what each has consumed (from the N02 projection). */
  function agentsView(view, budget, kind) {
    const row = (role, agent) => { const scope = budget.scopes.find((b) => b.ownerAgentId === agent.agentId); return scope ? { role, agentId: agent.agentId, route: agent.provider && agent.model ? agent.provider + '/' + agent.model : null, budgetId: scope.budgetId, limits: scope.limits, remaining: scope.remaining, usage: scope.ledger } : null }
    if (kind === PARALLEL_KIND) {
      // One row per worker node (stable identity `worker-<node>`, its own carved scope and route); the pool they are carved from is not an agent.
      const pool = budget.scopes.find((b) => b.ownerAgentId === agents.engineer.agentId)
      const pdriver = strategyConfig(kind).driver
      const nodes = (pdriver.orchestrationView ? pdriver.orchestrationView(view).nodes : null) || []
      const workers = budget.scopes.filter((b) => pool && b.parentBudgetId === pool.budgetId).map((scope) => { const n = nodes.find((x) => x.agentId === scope.ownerAgentId); return { role: 'worker', agentId: scope.ownerAgentId, nodeId: n ? n.id : null, route: n && n.route ? n.route : null, budgetId: scope.budgetId, limits: scope.limits, remaining: scope.remaining, usage: scope.ledger } })
      return [row('classifier', agents.classifier), row('orchestrator', agents.orchestrator), ...workers, row('reviewer', agents.reviewer)].filter(Boolean)
    }
    return [row('classifier', agents.classifier), kind === COMPLEX_KIND ? row('orchestrator', agents.orchestrator) : null, row('worker', agents.engineer), row('reviewer', agents.reviewer)].filter(Boolean)
  }

  function status(taskId) {
    const loc = locateTask(taskId); if (loc.error) return loc.error
    return ok(projectView(loc.view))
  }

  function health() {
    return { enabled: true, executor: (typeof config.executor === 'function' || (adaptive && adaptiveCfg && adaptiveCfg.strategies && router) || (config.executorKind === EMV2_KIND && config.emv2) || (config.executorKind === COMPLEX_KIND && config.complex) || (config.executorKind === PARALLEL_KIND && config.parallel)) ? String(config.executorKind || 'unsupported') : 'none', ready: Boolean(parts), problem: initProblem, generation: parts ? parts.generation : null, recovery: recoveryReport ? { durationMs: recoveryReport.durationMs, interrupted: recoveryReport.verifier.interrupted.length } : null }
  }

  function workspaceOf(taskId) {
    const loc = locateTask(taskId); if (loc.error) return { error: loc.error }
    return { root: loc.view.workspace.root }
  }
  function close() { if (parts) { try { parts.store.close() } catch { /* already closed */ } } }

  /** Tasks with a live session in this host (the host's safe shutdown stops them; a restart recovers whatever did not settle). */
  const liveTaskIds = () => [...live.keys()]

  return Object.freeze({ enabled: true, liveTaskIds, ensure, inheritRolePins, pinSettings, workspaceOf, close, cancel, submit, run, verify, n03RepairFacts, n03OpenDefects, openN03Repair, recoverN03Repair, attachFeaturePlan, runPlanAssessment, override, complete, inspectHold, resolveHold, abandonHold, status, health, metrics: () => ({ ...metrics }), recoveryReport: () => recoveryReport, parts: () => parts, isNovaTaskId: (id) => typeof id === 'string' && NOVA_TASK_ID.test(id) })
}

module.exports = { createNovaFoundation, MODE, REVIEW_CHECK_ID }

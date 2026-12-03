'use strict'

/**
 * nexus/task-api — internal shared task API foundation (P2-A, Task D).
 *
 * One set of operations that the GUI host routes and the future Nexus CLI
 * transport will both call on the SAME trusted host Controller. P2-A exposes
 * NO transport: this is an in-process contract on the `nexusController`
 * service, callable only by trusted host code with an internal principal.
 *
 * Implemented now (read-only projections over existing authorities, no new
 * store, no subprocess, no inference):
 *   hello, listModes, getStatus, getResult, follow
 * Contract-shaped but refused now (managed admission is disabled until the
 * P2-B gates pass — owner-peer mutation coverage and enforced single-host
 * ownership):
 *   submit, cancel, respond  -> REQUIRED_CAPABILITY_UNAVAILABLE
 *
 * Authorities read (never written): the host binding store (session -> task),
 * the TaskController ledger `<workspace>/.ai-harness/state/tasks.json`
 * (schema 1), `runs/<displayId>/attempts.jsonl`, `evidence.json` and
 * `review-result.json`. A task is `completed` only when the TaskController
 * ledger says `complete`; a DSH turn ending never completes a Nexus task.
 * For the legacy cohort the opaque external task id is the immutable
 * TaskController lifecycle identity (`task_<32 hex>`); the display id is
 * informational and never a lookup key.
 */

const briefModule = require('./nova-conversation-brief.cjs')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const managedTasksModule = require('./managed-tasks.cjs')

const SCHEMA_MAJOR = 1
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const LEGACY_STATUS = Object.freeze({ ready: 'queued', implementing: 'running', verifying: 'verifying', complete: 'completed', failed: 'failed' })
const MODE_OF_ENGINE = Object.freeze({ dual: 'engineering-v1', muse: 'engineering-v2' })
const TASK_ID = /^(task|nt)_[0-9a-f]{32}$/
const MANAGED_TASK_ID = /^nt_[0-9a-f]{32}$/
// What an operator can do about each hold (shown with the task view).
const HOLD_GUIDANCE = Object.freeze({
  'review-running': 'The independent review of the current candidate is running; wait for its verdict.',
  'review-gate-pending': 'Deterministic verification passed but the required independent review failed. Answer the review gate (approve = complete with the review overridden by the operator, exactly as in the Control Room; reject = keep completion blocked), or close the task.',
  'review-rejected': 'The operator rejected the review gate; completion stays blocked. Close the task and start a new one for further work.',
  'review-required': 'The TaskController requires a passing independent review of this candidate, and none was recorded for it before verification. A review cannot be added after verification in this version: close the task and start a new one (review before verifying).',
  'review-approved-completion-pending': 'The review gate was approved but the TaskController completion check did not finish (e.g. interrupted). Re-run the completion check (operator action) or close the task.',
  'visual-revise': 'The controller-owned visual review requested repairs. A repair needs a new engineering turn and a fresh verification, which a managed task cannot do after verification in this version: open the visual report, then close the task and start a new one with the repair instructions.',
  'visual-exhausted': 'The visual iteration budget is exhausted (HUMAN_REVIEW_PENDING). The existing policy has no operator override: completion stays blocked. Close the task.',
  'visual-unavailable': 'Visual verification is required but this environment could not produce the visual evidence (runtime capture or visual reviewer unavailable). No PASS is fabricated: completion stays blocked. Fix the environment and run the work as a new task, or close this one.',
  'visual-pending': 'Visual verification is required and has not reached PASS; completion stays blocked until the controller-owned visual loop passes. Close the task to stop.',
  'continuation-delivering': 'A follow-up turn is being delivered to the task\'s session; wait for it to be accepted.',
  'turn-completed-awaiting-verification': 'The engineering turn finished. Run verification (operator action run-verification) when the candidate is final, send another instruction (nexus continue), or close the task.',
  'verification-failed': 'Required verification failed; completion is denied. The failing checks are in taskVerification. A new attempt requires a new task (multi-turn continuation is not available).',
  'verification-incomplete': 'Verification did not finish (error or host restart); no result was recorded and it is never treated as a pass. Close the task.',
  'verification-rejected': 'Verification could not start (no open attempt or registry refusal). Close the task.',
  'completion-denied': 'Verification passed but the TaskController denied completion (see taskVerification.completion.reason). Close the task or resolve the gate in the Nexus app.',
  interrupted: 'The task was executing when the host stopped. It may have had side effects, so it is never resumed automatically. Inspect the workspace, then close the task.',
  'restored-input-not-resumed': 'The input was durably accepted but never ran; this host cannot resume it safely. Close the task and submit again if needed.',
  'delivery-not-durable': 'The input was not durably found after delivery. Close the task and submit again with a new idempotency key.',
  'delivery-rejected': 'DSH refused the input. Close the task.',
  'delivery-evidence-unreadable': 'Delivery evidence could not be read. Close the task.',
  'duplicate-input': 'The input appears more than once durably; nothing runs. Close the task.',
  'session-history-retired-source-kind': 'The session history uses a retired message format and cannot be restored. Close the task; the history stays readable with scripts/NexusSessionAudit.cjs.',
  'session-history-notice-before-head': 'The session history violates the DSH 0.2 head rule and cannot be restored. Close the task.',
  'session-history-notice-before-head-pending': 'The session history would become unreadable on its next step, so it is held. Close the task.',
  'session-history-unreadable': 'The session history cannot be read. Close the task.',
  'intake-record-missing': 'The task\'s intake record is missing; the session stays protected. Restore the record file from backup to recover the task (no action is possible without it).',
  'operator-closed': 'Closed by an operator. Identity, history and tombstone are kept.',
})
const CAPABILITY_OF = Object.freeze({ hello: 'tasks:read', listModes: 'tasks:read', getStatus: 'tasks:read', getResult: 'tasks:read', follow: 'tasks:read', submit: 'tasks:submit', continueTask: 'tasks:submit', cancel: 'tasks:cancel', respond: 'tasks:respond', registerWorkspace: 'workspaces:register', listCredentials: 'credentials:read', setCredential: 'credentials:write', unsetCredential: 'credentials:write', checkSession: 'tasks:read', novaSubmit: 'nova:operate', novaRun: 'nova:operate', novaVerify: 'nova:operate', novaOverride: 'nova:operate', novaComplete: 'nova:operate', novaCancel: 'nova:operate', novaInspectHold: 'nova:operate', novaResolveHold: 'nova:resolve', novaAbandon: 'nova:resolve', novaTimeline: 'tasks:read', novaLifecycleStart: 'nova:operate', novaLifecycleStatus: 'tasks:read', novaFindings: 'tasks:read', novaGate: 'tasks:read', novaDecide: 'nova:resolve', novaLifecycleResume: 'nova:operate', hostDrain: 'host:control' })
// Credential references Nexus providers resolve (shown by `nexus credentials list`).
const DEFAULT_CREDENTIAL_REFS = Object.freeze(['OPENCODE_API_KEY', 'DEEPSEEK_API_KEY', 'ZAI_API_KEY', 'MODEL_API_KEY'])
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const MAX_CREDENTIAL_BYTES = 16384
// One installation owner: GUI and CLI share idempotency and task authority.
const OWNER_PRINCIPAL_ID = 'local-owner'
// The ONE definition of the host-derived owner principal. The IPC transport
// (CLI) and the GUI route both call this; neither lets a client choose it, and
// both therefore carry exactly the same capabilities.
const OWNER_CAPABILITIES = Object.freeze(['tasks:read', 'tasks:submit', 'tasks:cancel', 'tasks:respond', 'workspaces:register', 'credentials:read', 'credentials:write', 'nova:operate', 'nova:resolve', 'host:control'])
function localOwnerPrincipal(via) { return Object.freeze({ kind: 'local-owner', via, capabilities: OWNER_CAPABILITIES }) }
const NOVA_TASK_ID = /^nv_[0-9a-f]{32}$/
const NOVA_KEY = /^[A-Za-z0-9._:-]{1,100}$/

function ok(data) { return Object.freeze({ schemaVersion: SCHEMA_MAJOR, ok: true, data: Object.freeze(data) }) }
function fail(code, message, retryable = false, details) {
  return Object.freeze({ schemaVersion: SCHEMA_MAJOR, ok: false, error: Object.freeze({ code, message, retryable, ...(details ? { details: Object.freeze(details) } : {}) }) })
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) { return error && error.code === 'ENOENT' ? undefined : null }
}

function readJsonLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

function createTaskApi(options) {
  const core = options.core
  const projections = new Map() // taskId -> { fingerprint, revision, view }
  const metrics = { reads: 0, follows: 0, refusedMutations: 0, notFound: 0 }

  // Principals are constructed by trusted host code only: `internal` (host
  // code) or `local-owner` (derived by the authenticated IPC transport, never
  // supplied by a client). P2-B1 grants `tasks:read` only.
  function authorize(principal, operation = 'getStatus') {
    if (principal && principal.kind === 'internal') return null
    if (principal && principal.kind === 'local-owner' && Array.isArray(principal.capabilities) && principal.capabilities.includes(CAPABILITY_OF[operation])) return null
    return fail('AUTH_REQUIRED', 'The task API accepts only host-derived principals with the required capability.')
  }

  // A local-owner may observe only tasks whose workspace is registered with
  // the host (DSH workspace registry, re-resolved on every request). Foreign
  // or unregistered workspaces answer NOT_FOUND (concealed), never data.
  async function workspaceAllowed(principal, binding) {
    if (principal.kind === 'internal') return true
    if (typeof core.workspaceAuthorizer !== 'function') return false
    try { return Boolean(await core.workspaceAuthorizer(binding.workspace)) } catch { return false }
  }

  function bindingForTask(taskId) {
    for (const sessionId of core.bindings.list()) {
      const binding = core.bindings.read(sessionId)
      if (binding && binding.taskInstanceId === taskId) return binding
    }
    return null
  }

  function project(binding) {
    const taskId = binding.taskInstanceId
    const workspace = binding.workspace
    const ledger = readJson(path.join(workspace, '.ai-harness', 'state', 'tasks.json'))
    const runs = path.join(workspace, '.ai-harness', 'runs', String(binding.taskId || ''))
    const unreadable = ledger === null || (ledger !== undefined && (ledger.schemaVersion !== 1 || !Array.isArray(ledger.tasks)))
    const task = !unreadable && ledger ? ledger.tasks.find((item) => item && item.taskInstanceId === taskId) : undefined
    const attempts = readJsonLines(path.join(runs, 'attempts.jsonl')).filter((record) => record.taskId === binding.taskId)
    const latest = attempts.length ? attempts[attempts.length - 1] : null
    const evidence = readJson(path.join(runs, 'evidence.json'))
    const review = readJson(path.join(runs, 'review-result.json'))
    let status
    let reason = null
    if (unreadable) { status = 'blocked'; reason = 'ledger-unreadable' }
    else if (!task) { status = 'blocked'; reason = 'ledger-task-missing' }
    else if (Object.prototype.hasOwnProperty.call(LEGACY_STATUS, task.status)) status = LEGACY_STATUS[task.status]
    else { status = 'blocked'; reason = 'ledger-status-unknown:' + String(task.status) }
    const checks = evidence && Array.isArray(evidence.verification) ? evidence.verification : []
    const verificationState = !evidence ? (status === 'verifying' ? 'running' : 'pending')
      : checks.length && checks.every((check) => String(check.status || '').toUpperCase() === 'PASS') ? 'passed'
        : checks.some((check) => String(check.status || '').toUpperCase() === 'FAIL') ? 'failed' : 'pending'
    const reviewRequired = Boolean(binding.reviewRequired || (task && (task.reviewRequested || task.risk === 'critical')))
    const engine = binding.engine
    const view = {
      taskId,
      sessionId: binding.sessionId,
      workspaceId: binding.workspaceId || null,
      mode: MODE_OF_ENGINE[engine] || null,
      strategyId: (() => { try { return core.strategies.forEngine(engine).descriptor.id } catch { return null } })(),
      status,
      ...(reason ? { statusReason: reason } : {}),
      attemptId: latest ? String(latest.sequence) : null,
      attemptStatus: latest && typeof latest.status === 'string' ? latest.status : null,
      displayId: binding.taskId || null,
      verification: { state: verificationState, required: true, snapshotDigest: null, checks: checks.length },
      review: engine === 'muse'
        ? { state: 'not_required', required: false, policyReason: 'muse-engine-has-no-independent-reviewer' }
        : { state: review ? (review.verdict === 'pass' || review.passed === true ? 'passed' : 'findings') : (reviewRequired ? 'pending' : 'not_required'), required: reviewRequired },
      operatorActions: [],
      cohort: 'legacy',
    }
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([task || null, latest, evidence || null, review || null, binding.executionClass, binding.needsRouteCheck])).digest('hex')
    const previous = projections.get(taskId)
    const revision = !previous ? 1 : previous.fingerprint === fingerprint ? previous.revision : previous.revision + 1
    const entry = { fingerprint, revision, view: Object.freeze({ ...view, revision: String(revision), updatedAt: new Date().toISOString() }) }
    if (!previous || previous.fingerprint !== fingerprint) projections.set(taskId, entry)
    return (projections.get(taskId) || entry).view
  }

  async function locate(principal, input) {
    const taskId = input && input.taskId
    // P3/N01: a Nova identity belongs to the Nova journal. Nova admission is
    // disabled (N04 exposes it), so this API answers explicitly and never
    // routes it to the legacy ledger or the managed intake.
    if (typeof taskId === 'string' && NOVA_TASK_ID.test(taskId) && core.nova) {
      // N04: an enabled Nova Foundation exposes its own journal's tasks read-only here.
      // Workspace authorization is re-resolved on every request; foreign tasks are concealed.
      const located = core.nova.workspaceOf(taskId)
      if (located.error && located.error.code === 'HOST_NOT_READY') return { error: fail('HOST_NOT_READY', located.error.message, true, located.error.details) }
      const root = located.root
      if (!root || !(await workspaceAllowed(principal, { workspace: root }))) { metrics.notFound += 1; return { error: fail('NOT_FOUND', 'No authorized task with that id.') } }
      return { nova: taskId }
    }
    if (typeof taskId === 'string' && /^(nv|nova|na|nop|ne)_[0-9a-f]{32}$/.test(taskId)) return { error: fail('MODE_UNAVAILABLE', 'Nova tasks are not exposed through this API yet.') }
    if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) return { error: fail('USAGE', 'taskId must be an opaque Nexus task id.') }
    if (MANAGED_TASK_ID.test(taskId)) {
      const record = core.intake ? core.intake.byTaskId(taskId) : null
      if (!record) {
        // A retained identity whose record is gone (deleted, lost): still a
        // managed task, reported as an explicit hold — never NOT_FOUND-as-free.
        const identity = core.intake && typeof core.intake.identityStatus === 'function' ? core.intake.identityStatus().find((item) => item.taskId === taskId && item.disposition === 'record-missing') : null
        if (identity && (principal.kind === 'internal' || (identity.workspacePath && await workspaceAllowed(principal, { workspace: identity.workspacePath })))) return { orphan: identity }
        metrics.notFound += 1
        return { error: fail('NOT_FOUND', 'No authorized task with that id.') }
      }
      if (!(await workspaceAllowed(principal, { workspace: record.canonical.workspacePath }))) { metrics.notFound += 1; return { error: fail('NOT_FOUND', 'No authorized task with that id.') } }
      return { record }
    }
    const binding = bindingForTask(taskId)
    if (!binding || !(await workspaceAllowed(principal, binding))) { metrics.notFound += 1; return { error: fail('NOT_FOUND', 'No authorized task with that id.') } }
    return { binding }
  }

  /**
   * Managed task view: the intake state and live broker actions overlaid on
   * the legacy projection of the bound TaskController task. Completion is
   * still only the TaskController ledger's `complete`.
   */
  function projectManaged(taskId) {
    const record = core.intake.byTaskId(taskId)
    const binding = record.taskInstanceId ? bindingForTask(record.taskInstanceId) : null
    const base = binding ? project(binding) : null
    const actions = core.broker ? core.broker.pendingFor(taskId) : []
    let status
    let reason = null
    const health = core.sessionHealth ? core.sessionHealth.peek(record.sessionId) : null
    const verifying = Boolean(core.managedTasks && core.managedTasks.isVerifying && core.managedTasks.isVerifying(taskId))
    const turn = managedTasksModule.currentTurn(record)
    const reviewing = Boolean(core.managedTasks && core.managedTasks.isReviewing && core.managedTasks.isReviewing(taskId))
    const snapshot = binding ? gateSnapshot(record, binding) : null
    const vstate = record.verification ? record.verification.state : null
    // An operator close is final: identity, intake and tombstone stay.
    if (record.closedAt) { status = vstate === 'failed' ? 'failed' : 'cancelled'; reason = 'operator-closed' }
    else if (health && health.state === 'held') { status = 'blocked'; reason = health.reason }
    else if (record.state === 'failed') { status = 'failed'; reason = record.failure ? record.failure.code : 'intake-failed' }
    else if (record.cancelledAt || (record.state === 'parked' && record.hold && record.hold.reason === 'cancelled-before-delivery')) status = 'cancelled'
    else if (record.cancelRequestedAt) status = 'cancelling'
    else if (record.state === 'parked') { reason = record.hold ? record.hold.reason : 'held'; status = reason === 'interrupted' ? 'interrupted' : 'blocked' }
    else if (record.state !== 'accepted') status = 'queued'
    else if (actions.length) status = 'awaiting_operator'
    else if (core.managedTasks && core.managedTasks.isTurnLive(record.sessionId)) status = base && ['verifying', 'completed', 'failed'].includes(base.status) ? base.status : 'running'
    // P2-B2E: a continuation being delivered (intent durable, not yet accepted).
    else if (turn && turn.state !== 'accepted') { status = 'queued'; reason = 'continuation-delivering' }
    else if (!turn || !turn.executionStartedAt) status = 'accepted'
    // A managed verification in flight is reported until its outcome is
    // durable: the ledger can turn terminal mid-pipeline (failure recorded
    // before the outcome annotation), which must not end `wait` early.
    else if (verifying || vstate === 'running') status = 'verifying'
    // P2-B2F: an explicitly requested review of the current candidate.
    else if (reviewing || (record.review && record.review.state === 'running')) { status = 'verifying'; reason = 'review-running' }
    // Completion is the TaskController ledger's decision only.
    else if (base && TERMINAL.has(base.status)) { status = base.status; if (base.status === 'failed' && vstate === 'failed') reason = 'verification-failed' }
    else if (vstate === 'failed') { status = 'blocked'; reason = 'verification-failed' }
    else if (vstate === 'incomplete' || vstate === 'interrupted') { status = 'blocked'; reason = 'verification-incomplete' }
    else if (vstate === 'rejected') { status = 'blocked'; reason = 'verification-rejected' }
    else if (vstate === 'passed') { status = 'blocked'; reason = completionDeniedReason(record, snapshot) }
    else if (base && base.status === 'blocked') { status = 'blocked'; reason = base.statusReason || null }
    // A turn that ended in an error (e.g. a missing provider credential) is a
    // failed attempt; report the error instead of a generic hold.
    else if (turn.turnEndReason === 'error') { status = 'failed'; reason = 'turn-error' }
    // A successful turn without ledger completion: work done, verification
    // pending (or another explicitly requested turn).
    else if (turn.turnEndReason === 'completed') { status = 'blocked'; reason = 'turn-completed-awaiting-verification' }
    else if (!turn.turnEndedAt) status = 'running'
    else { status = 'blocked'; reason = 'turn-ended-without-ledger-completion' }
    const derived = derivedActions(record, { status, reason, base, verifying, snapshot, turn, reviewing })
    const allActions = [...actions, ...derived]
    const view = {
      taskId,
      sessionId: record.sessionId,
      workspaceId: record.canonical.workspaceId,
      mode: record.canonical.mode,
      strategyId: base ? base.strategyId : null,
      status,
      ...(reason ? { statusReason: reason } : {}),
      attemptId: base ? base.attemptId : null,
      displayId: record.displayId || null,
      verification: base ? base.verification : { state: 'pending', required: true, snapshotDigest: null, checks: 0 },
      review: base ? base.review : { state: 'not_required', required: false },
      operatorActions: allActions,
      intake: { state: record.state, acceptedAt: record.acceptedAt || null, hold: record.hold ? record.hold.reason : null },
      ...(record.verification ? { taskVerification: verificationView(record.verification) } : {}),
      ...(record.closedAt ? { closed: { at: record.closedAt, reason: record.closeReason || null, attemptClosed: Boolean(record.attemptClosed) } } : {}),
      ...(reason && HOLD_GUIDANCE[reason] ? { guidance: HOLD_GUIDANCE[reason] } : {}),
      ...(health ? { sessionHealth: { state: health.state, reason: health.reason, repair: health.repair } } : {}),
      ...(turn && turn.turnEndedAt ? { turn: { endedAt: turn.turnEndedAt, reason: turn.turnEndReason || null, ...(turn.turnError ? { error: turn.turnError } : {}) } } : {}),
      turns: { total: managedTasksModule.turnsOf(record).filter((item) => item.acceptedAt).length, current: managedTasksModule.publicTurn(turn) },
      continuation: continuationView(record, { status, base, health }),
      ...(snapshot ? { gates: { review: reviewView(record, snapshot, turn), gate: snapshot.gate, visual: snapshot.visual } } : {}),
      // Completion provenance (only for a TaskController-completed task):
      // the authority, the verification it rests on and the review basis.
      ...(status === 'completed' ? { completionProvenance: {
        authority: 'task-controller',
        ledgerStatus: snapshot ? snapshot.ledgerStatus : (base ? 'complete' : null),
        verification: record.verification ? { state: record.verification.state, checks: record.verification.checks || null, attempt: record.verification.attempt || null } : null,
        reviewBasis: snapshot ? reviewDisposition(record, snapshot, turn) : 'not-required',
        ...(snapshot && snapshot.gate && snapshot.gate.status === 'approved' ? { gate: { gateId: snapshot.gate.gateId, revision: snapshot.gate.revision, resolvedBy: snapshot.gate.resolvedBy, resolvedAt: snapshot.gate.resolvedAt, reviewVerdict: snapshot.gate.reviewVerdict } } : {}),
      } } : {}),
      cohort: 'managed',
    }
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([record.revision, record.state, base ? base.revision : null, status, reason, allActions.map((action) => action.id), view.continuation.allowed, snapshot ? [snapshot.gate, snapshot.visual && [snapshot.visual.status, snapshot.visual.iteration], snapshot.reviewOnDisk, snapshot.ledgerStatus] : null, record.review ? record.review.state : null])).digest('hex')
    const previous = projections.get(taskId)
    const revision = !previous ? 1 : previous.fingerprint === fingerprint ? previous.revision : previous.revision + 1
    // Derived actions are bound to the view revision (stale answers refused).
    const bound = allActions.map((action) => (action.derived ? Object.freeze({ ...action, revision: String(revision) }) : action))
    const entry = { fingerprint, revision, view: Object.freeze({ ...view, operatorActions: bound, revision: String(revision), updatedAt: new Date().toISOString() }) }
    if (!previous || previous.fingerprint !== fingerprint) projections.set(taskId, entry)
    return (projections.get(taskId) || entry).view
  }
  /**
   * P2-B2F read-only gate snapshot of the bound TaskController task: the
   * engine's review policy (strategy capability), the review requirement and
   * the review result for this lifecycle instance, the current controller
   * review gate (journal) and the visual loop state. Nothing here decides
   * completion; it explains it and derives the advertised operator actions.
   */
  function gateSnapshot(record, binding) {
    if (!binding || !binding.workspace || !binding.taskId) return null
    const instance = binding.taskInstanceId
    const runs = path.join(binding.workspace, '.ai-harness', 'runs', String(binding.taskId))
    const ledger = readJson(path.join(binding.workspace, '.ai-harness', 'state', 'tasks.json'))
    const task = ledger && Array.isArray(ledger.tasks) ? ledger.tasks.find((item) => item && item.taskInstanceId === instance) : null
    let independentReview = false
    try { independentReview = Boolean(core.strategies.forEngine(binding.engine).descriptor.capabilities.independentReview) } catch { independentReview = false }
    const reviewRequired = Boolean(task && (task.risk === 'critical' || task.reviewRequested === true || String(task.executionClassOverride || '') === 'reviewer'))
    const reviewFile = readJson(path.join(runs, 'review-result.json'))
    const reviewOnDisk = reviewFile && (!reviewFile.taskInstanceId || reviewFile.taskInstanceId === instance) ? { verdict: String(reviewFile.verdict || ''), completedAt: reviewFile.completedAtUtc || null } : null
    const normalized = path.resolve(binding.workspace)
    let gate = null
    for (const item of readJsonLines(path.join(core.dataRoot || '', 'completion', 'gates.jsonl'))) {
      if (!item || item.sessionId !== record.sessionId || String(item.taskId) !== String(binding.taskId)) continue
      if (typeof item.workspace !== 'string' || path.resolve(item.workspace) !== normalized) continue
      if (instance && item.taskInstanceId !== instance) continue
      gate = item
    }
    const visualState = readJson(path.join(runs, 'visual', 'state.json'))
    const visual = visualState && typeof visualState === 'object'
      ? { required: visualState.required === true, requirement: visualState.requirement || null, status: String(visualState.status || 'unknown'), iteration: Number.isInteger(visualState.iteration) ? visualState.iteration : 0, maxIterations: Number.isInteger(visualState.maxIterations) ? visualState.maxIterations : null, reasons: Array.isArray(visualState.reasons) ? visualState.reasons.slice(-3).map((item) => String(item).slice(0, 200)) : [], updatedAt: visualState.updatedAtUtc || null }
      : null
    return {
      reviewPolicy: independentReview ? 'independent-review' : 'unavailable-for-engine',
      reviewRequired,
      reviewOnDisk,
      gate: gate ? { gateId: gate.gateId, status: gate.status, revision: gate.revision, attempt: gate.attempt, reviewVerdict: gate.reviewVerdict || null, resolvedBy: gate.resolvedBy || null, createdAt: gate.createdAtUtc || null, resolvedAt: gate.resolvedAtUtc || null } : null,
      visual,
      ledgerStatus: task ? task.status : null,
    }
  }
  /**
   * Review provenance, kept distinct from completion: what the independent
   * reviewer said for this candidate versus what the operator decided at the
   * existing gate. An approved gate over a reviewer FAIL is an operator
   * override (Control Room policy); it is never reported as a reviewer PASS,
   * even though the TaskController records that completion with its
   * review-passed flag.
   */
  function reviewDisposition(record, snapshot, turn) {
    const review = record.review || null
    const current = Boolean(review && turn && review.turnId === turn.turnId)
    const gate = snapshot && snapshot.gate
    const verdict = current ? review.verdict : null
    if (current && verdict === 'fail' && gate && gate.status === 'approved') return 'operator-override-of-reviewer-fail'
    if (current && verdict === 'fail' && gate && gate.status === 'rejected') return 'reviewer-fail-gate-rejected'
    if (current && verdict === 'fail') return 'reviewer-fail'
    if (current && verdict === 'pass') return 'reviewer-pass'
    if (current && verdict) return 'reviewer-' + verdict
    if (review && !current && ['passed', 'failed', 'uncertain'].includes(review.state)) return 'stale-review-ignored'
    return snapshot && snapshot.reviewPolicy === 'unavailable-for-engine' ? 'not-available-for-engine' : snapshot && snapshot.reviewRequired ? 'missing' : 'not-required'
  }
  function reviewView(record, snapshot, turn) {
    if (!snapshot) return null
    const review = record.review || null
    const current = Boolean(review && turn && review.turnId === turn.turnId)
    return {
      policy: snapshot.reviewPolicy,
      required: snapshot.reviewRequired,
      disposition: reviewDisposition(record, snapshot, turn),
      ...(review ? { state: review.state, verdict: review.verdict || null, attempt: review.attempt || null, current, findings: Number.isInteger(review.findings) ? review.findings : null, blockingFindings: Number.isInteger(review.blockingFindings) ? review.blockingFindings : null, startedAt: review.startedAt || null, finishedAt: review.finishedAt || null, ...(review.reason ? { reason: review.reason } : {}) } : { state: snapshot.reviewPolicy === 'unavailable-for-engine' ? 'unavailable' : 'not-run' }),
    }
  }

  /** P2-B2E: whether another explicitly requested user turn is allowed now. */
  function continuationView(record, { status, base, health }) {
    if (!core.managedTasks || typeof core.managedTasks.continuationRefusal !== 'function') return { allowed: false, reason: 'continuation-unavailable' }
    if (core.admission && core.admission.state !== 'active') return { allowed: false, reason: 'managed-admission-inactive' }
    const reason = core.managedTasks.continuationRefusal(record, { healthHeld: health && health.state === 'held' ? health.reason : null, terminal: Boolean(base && TERMINAL.has(base.status)) || TERMINAL.has(status) })
    return reason ? { allowed: false, reason } : { allowed: true }
  }
  /**
   * P2-B2D operator actions derived from durable state (not broker requests):
   *   run-verification  executed turn ended normally, attempt still `started`,
   *                     no verification running/recorded -> the existing
   *                     /verify pipeline through the plane bridge;
   *   close-task        a held or stalled task (interrupted, restored input,
   *                     delivery holds, historical damage, verification
   *                     incomplete/rejected, completion denied, awaiting
   *                     verification) -> closed, nothing resumes.
   * Never offered: resume of an interrupted turn, re-verification after an
   * outcome, anything on a live turn or a completed/failed/cancelled task.
   */
  /** Why the TaskController denied completion after a passed verification. */
  function completionDeniedReason(record, snapshot) {
    if (!snapshot) return 'completion-denied'
    const visual = snapshot.visual
    // The completion tail stops at an unsatisfied visual requirement before
    // the review gate is considered, so visual is reported first.
    if (visual && visual.required && visual.status !== 'pass') return ['revise', 'exhausted', 'unavailable'].includes(visual.status) ? 'visual-' + visual.status : 'visual-pending'
    const gate = snapshot.gate
    const reviewCurrent = Boolean(core.managedTasks && core.managedTasks.reviewIsCurrent && core.managedTasks.reviewIsCurrent(record)) && !(record.verification && record.verification.reviewUsable === false)
    if (gate && reviewCurrent && gate.status === 'approved') return 'review-approved-completion-pending'
    if (gate && reviewCurrent && gate.status === 'waiting') return 'review-gate-pending'
    if (gate && reviewCurrent && gate.status === 'rejected') return 'review-rejected'
    if (snapshot.reviewRequired) return 'review-required'
    return 'completion-denied'
  }

  function derivedActions(record, { status, reason, base, verifying, snapshot, turn, reviewing }) {
    if (!core.managedTasks || record.closedAt || verifying || reviewing || record.state === 'failed') return []
    if (core.managedTasks.isTurnLive(record.sessionId) || ['completed', 'failed', 'cancelled', 'cancelling', 'running', 'verifying', 'accepted', 'queued'].includes(status)) return []
    const list = []
    const attempt = base && base.attemptId ? base.attemptId : null
    // P2-B2F: explicit independent review of the current candidate — only
    // where the engine's strategy has an independent reviewer (EMv1 Dual).
    // A verdict-producing review is not repeated for the same candidate; an
    // incomplete/interrupted/rejected one may be re-run explicitly.
    if (status === 'blocked' && reason === 'turn-completed-awaiting-verification' && attempt && base.attemptStatus === 'started' && !record.verification && snapshot && snapshot.reviewPolicy === 'independent-review' && turn) {
      const prior = record.review && record.review.turnId === turn.turnId ? record.review : null
      if (!prior || ['incomplete', 'interrupted', 'rejected', 'unavailable'].includes(prior.state)) {
        const run = prior ? (prior.runs || 1) + 1 : 1
        list.push({ id: 'act_review_' + taskShort(record.taskId) + '_t' + turn.seq + '_n' + run, kind: 'review', label: 'Run the independent review of the current candidate (turn ' + turn.seq + ', attempt ' + attempt + '; existing reviewer; read-only; one reviewer request)' + (prior ? ' — re-run: the previous review produced no verdict (' + prior.state + ')' : ''), choices: [{ id: 'run', label: 'Run review' }], attempt, derived: true })
      }
    }
    // P2-B2F: the existing review gate after a passed verification of the
    // current candidate (gate journal is the authority).
    if (status === 'blocked' && reason === 'review-gate-pending' && snapshot && snapshot.gate) {
      list.push({ id: 'act_gate_' + String(snapshot.gate.gateId).replace(/^gate-/, '').slice(0, 12) + '_r' + snapshot.gate.revision, kind: 'gate', label: 'Review gate (verdict ' + String(snapshot.gate.reviewVerdict || 'fail').toUpperCase() + '): approve = complete with the review overridden by the operator (Control Room policy); reject = keep completion blocked', choices: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }], gateId: snapshot.gate.gateId, derived: true })
    }
    if (status === 'blocked' && reason === 'review-approved-completion-pending' && snapshot && snapshot.gate) {
      list.push({ id: 'act_complete_' + String(snapshot.gate.gateId).replace(/^gate-/, '').slice(0, 12) + '_r' + snapshot.gate.revision, kind: 'completion', label: 'Re-run the TaskController completion check for the approved review gate', choices: [{ id: 'run', label: 'Run completion check' }], gateId: snapshot.gate.gateId, derived: true })
    }
    if (status === 'blocked' && reason === 'turn-completed-awaiting-verification' && attempt && base.attemptStatus === 'started' && !record.verification) {
      list.push({ id: 'act_verify_' + taskShort(record.taskId) + '_a' + attempt, kind: 'verification', label: 'Run Nexus verification for attempt ' + attempt + ' (existing /verify pipeline; the TaskController decides completion)', choices: [{ id: 'run', label: 'Run verification' }], attempt, derived: true })
    }
    if (status === 'blocked' || status === 'interrupted') {
      list.push({ id: 'act_close_' + taskShort(record.taskId) + '_r' + record.revision, kind: 'recovery', label: 'Close this task (' + (reason || status) + '): nothing resumes; identity and history are kept', choices: [{ id: 'close', label: 'Close task' }], derived: true })
    }
    return list
  }
  function taskShort(taskId) { return String(taskId).replace(/^nt_/, '').slice(0, 12) }
  function verificationView(v) {
    return { state: v.state, attempt: v.attempt || null, startedAt: v.startedAt || null, finishedAt: v.finishedAt || null, ...(v.checks ? { checks: v.checks } : {}), ...(v.failingChecks ? { failingChecks: v.failingChecks } : {}), ...(v.completion ? { completion: v.completion } : {}), ...(v.reason ? { reason: v.reason } : {}), ...(v.evidencePath ? { evidencePath: v.evidencePath } : {}) }
  }
  const orphanView = (identity) => Object.freeze({
    taskId: identity.taskId, sessionId: identity.sessionId, workspaceId: null, mode: null, strategyId: null,
    status: 'blocked', statusReason: 'intake-record-missing', attemptId: null, displayId: null,
    verification: { state: 'unavailable', required: true, snapshotDigest: null, checks: 0 }, review: { state: 'not_required', required: false },
    operatorActions: [], intake: { state: 'record-missing', acceptedAt: null, hold: 'intake-record-missing' }, guidance: HOLD_GUIDANCE['intake-record-missing'], cohort: 'managed', revision: '1', updatedAt: new Date().toISOString(),
  })
  const novaView = (located) => { const r = core.nova.status(located.nova); return r.ok ? r.data : null }
  const viewOf = (located) => located.nova ? novaView(located) : located.orphan ? orphanView(located.orphan) : located.record ? projectManaged(located.record.taskId) : project(located.binding)
  // Fill the session-health cache before projecting a managed task, so a held
  // history is never reported as a healthy task.
  async function ensureHealth(located) {
    if (located && located.record && core.sessionHealth) { try { await core.sessionHealth.check(located.record.sessionId) } catch { /* projection stays as is */ } }
  }
  // Read-only enrichment (outside the revision fingerprint): Nexus's last reply.
  async function withReply(view) {
    if (!view || view.cohort !== 'managed' || !core.managedTasks || view.status === 'queued') return view
    const reply = await core.managedTasks.lastReply(view.sessionId)
    return reply ? { ...view, reply } : view
  }

  function hello(principal) {
    const denied = authorize(principal, 'hello'); if (denied) return denied
    const readiness = core.readiness()
    const active = core.admission.state === 'active'
    return ok({
      negotiatedMajor: SCHEMA_MAJOR,
      controllerBuild: core.build,
      ready: readiness.ready,
      ownership: { state: readiness.ownership.state, enforced: readiness.ownership.enforced, generation: readiness.ownership.generation || null },
      transport: readiness.transport ? readiness.transport.state : 'none',
      operations: active ? ['hello', 'listModes', 'getStatus', 'getResult', 'follow', 'submit', 'continueTask', 'cancel', 'respond'] : ['hello', 'listModes', 'getStatus', 'getResult', 'follow', 'cancel', 'respond'],
      refusedOperations: active ? [] : ['submit'],
      managedAdmission: core.admission.state,
      managedBlockedBy: active ? [] : core.activation ? core.activation().problems : ['managed-intake-not-configured'],
      ...(core.novaActivation ? { novaActivation: core.novaActivation } : {}),
      ...(core.nova ? { nova: { enabled: true, ready: core.nova.health().ready, executor: core.nova.health().executor, lifecycle: Boolean(core.lifecycle), operations: ['novaSubmit', 'novaRun', 'novaVerify', 'novaOverride', 'novaComplete', 'novaCancel'] } } : {}),
    })
  }

  function listModes(principal) {
    const denied = authorize(principal, 'listModes'); if (denied) return denied
    const rows = core.readiness().strategies
    const active = core.admission.state === 'active'
    const novaRow = core.nova ? [{ id: 'nova-foundation', strategyId: 'nova-foundation', ready: core.nova.health().ready, submittable: false, blockedReason: 'nova-foundation-controlled-lifecycle-only' }] : []
    return ok({
      modes: novaRow.concat(rows.filter((row) => row.engines.some((engine) => MODE_OF_ENGINE[engine])).map((row) => {
        const id = MODE_OF_ENGINE[row.engines.find((engine) => MODE_OF_ENGINE[engine])]
        const profile = active && row.ready ? core.managedTasks.modeProfile(id) : null
        const blockedReason = !active ? 'managed-admission-disabled' : !row.ready ? 'strategy-not-ready' : !profile ? 'mode-profile-unresolved' : null
        return { id, strategyId: row.id, ready: row.ready, submittable: blockedReason === null, blockedReason }
      })),
    })
  }

  // Nova Foundation tasks: the view is the journal-derived projection (read-only).
  function novaRead(located) {
    const r = core.nova.status(located.nova)
    return r.ok ? { view: r.data } : { error: fail(r.code, r.message, Boolean(r.retryable), r.details) }
  }

  async function getStatus(principal, input) {
    const denied = authorize(principal, 'getStatus'); if (denied) return denied
    metrics.reads += 1
    const located = await locate(principal, input); if (located.error) return located.error
    if (located.nova) { const n = novaRead(located); return n.error || ok(n.view) }
    await ensureHealth(located)
    return ok(await withReply(viewOf(located)))
  }

  async function getResult(principal, input) {
    const denied = authorize(principal, 'getResult'); if (denied) return denied
    metrics.reads += 1
    const located = await locate(principal, input); if (located.error) return located.error
    if (located.nova) { const n = novaRead(located); if (n.error) return n.error; return ok({ ...n.view, outcome: TERMINAL.has(n.view.status) ? n.view.status : 'pending', summary: null, artifacts: [] }) }
    await ensureHealth(located)
    const view = await withReply(viewOf(located))
    const outcome = TERMINAL.has(view.status) ? view.status : 'pending'
    return ok({ ...view, outcome, summary: view.reply ? view.reply.text : null, artifacts: [] })
  }

  async function follow(principal, input) {
    const denied = authorize(principal, 'follow'); if (denied) return denied
    metrics.follows += 1
    const located = await locate(principal, input); if (located.error) return located.error
    if (located.nova) {
      const after = input.afterRevision === undefined ? null : String(input.afterRevision)
      if (after !== null && !/^\d+$/.test(after)) return fail('USAGE', 'afterRevision must be a decimal string.')
      const deadline = Date.now() + Math.max(0, Math.min(Number.isFinite(input.waitMs) ? input.waitMs : 0, 30000))
      for (;;) {
        const n = novaRead(located); if (n.error) return n.error
        if (after === null || n.view.revision !== after || TERMINAL.has(n.view.status)) return ok({ view: n.view, unchanged: false })
        if (Date.now() >= deadline) return ok({ unchanged: true, revision: n.view.revision })
        if (core.closed) return fail('HOST_NOT_READY', 'The Nexus Controller is shutting down.', true)
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))))
      }
    }
    await ensureHealth(located)
    const after = input.afterRevision === undefined ? null : String(input.afterRevision)
    if (after !== null && !/^\d+$/.test(after)) return fail('USAGE', 'afterRevision must be a decimal string.')
    const waitMs = Math.max(0, Math.min(Number.isFinite(input.waitMs) ? input.waitMs : 0, 30000))
    const deadline = Date.now() + waitMs
    for (;;) {
      const view = viewOf(located)
      if (after === null || view.revision !== after || TERMINAL.has(view.status)) return ok({ view: await withReply(view), unchanged: false })
      if (Date.now() >= deadline) return ok({ unchanged: true, revision: view.revision })
      if (core.closed) return fail('HOST_NOT_READY', 'The Nexus Controller is shutting down.', true)
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))))
    }
  }

  function refused(principal, operation) {
    const denied = authorize(principal, operation); if (denied) return denied
    metrics.refusedMutations += 1
    const problems = core.activation ? core.activation().problems : ['managed-intake-not-configured']
    return fail('REQUIRED_CAPABILITY_UNAVAILABLE', `${operation} is not available: managed Nexus submission stays disabled until every activation gate passes.`, false, { reason: 'managed-admission-disabled', problems })
  }

  /** submit — only through the managed engine, only with activation active. */
  async function submit(principal, input) {
    const denied = authorize(principal, 'submit'); if (denied) return denied
    if (!core.managedTasks || core.admission.state !== 'active') return refused(principal, 'submit')
    const result = await core.managedTasks.submit(OWNER_PRINCIPAL_ID, input || {})
    if (result.ok) return ok(result.data)
    if (result.code === 'REQUIRED_CAPABILITY_UNAVAILABLE') metrics.refusedMutations += 1
    return fail(result.code, result.message, Boolean(result.retryable), result.details)
  }

  /**
   * continueTask — one more user turn in an existing managed task (P2-B2E).
   * Same internal operation for IPC (CLI) and the GUI task route. The expected
   * revision is checked synchronously immediately before the durable
   * reservation, so continuation, run-verification and close arbitrate
   * atomically: only one wins for a given task revision.
   */
  async function continueTask(principal, input) {
    const denied = authorize(principal, 'continueTask'); if (denied) return denied
    if (!core.managedTasks || core.admission.state !== 'active') return refused(principal, 'continueTask')
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['taskId', 'idempotencyKey', 'prompt', 'expectedRevision'].includes(key))) return fail('USAGE', 'continueTask accepts taskId, idempotencyKey, prompt and expectedRevision only.')
    if (typeof input.expectedRevision !== 'string' || !/^\d+$/.test(input.expectedRevision)) return fail('USAGE', 'continueTask needs a decimal expectedRevision (from getStatus).')
    const located = await locate(principal, input); if (located.error) return located.error
    if (located.nova) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'continueTask is not available for Nova Foundation tasks.', false, { reason: 'nova-continueTask-not-available' })
    if (located.orphan) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'The task\'s intake record is missing; no turn is possible until it is restored.', false, { reason: 'intake-record-missing' })
    if (!located.record) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'continue is available for Nexus-managed tasks only.', false, { reason: 'legacy-task' })
    await ensureHealth(located)
    const taskId = located.record.taskId
    const health = core.sessionHealth ? core.sessionHealth.peek(located.record.sessionId) : null
    let view = null
    const result = await core.managedTasks.continueTask(OWNER_PRINCIPAL_ID, taskId, { idempotencyKey: input.idempotencyKey, prompt: input.prompt }, {
      healthHeld: health && health.state === 'held' ? health.reason : null,
      precheck() {
        view = projectManaged(taskId)
        if (input.expectedRevision !== view.revision) return { ok: false, code: 'STALE_ACTION', message: 'The task changed since revision ' + input.expectedRevision + ' (now ' + view.revision + ').', details: { revision: view.revision } }
        return TERMINAL.has(view.status) && view.status !== 'interrupted' ? { ok: false, code: 'TASK_NOT_CONTINUABLE', message: 'The task is ' + view.status + '; start a new task.', details: { reason: 'task-terminal', status: view.status } } : null
      },
    })
    if (!result.ok) return fail(result.code, result.message, Boolean(result.retryable), result.details)
    const after = projectManaged(taskId)
    return ok({ ...result.data, revision: after.revision, taskStatus: after.status })
  }

  /**
   * registerWorkspace — owner-only: register an existing directory with the
   * DSH workspace registry (idempotent; canonical realpath). Grants no other
   * principal anything; required before `submit` can target the directory.
   */
  async function registerWorkspace(principal, input) {
    const denied = authorize(principal, 'registerWorkspace'); if (denied) return denied
    const target = input && input.path
    if (typeof target !== 'string' || !path.isAbsolute(target)) return fail('USAGE', 'path must be an absolute directory path.')
    if (typeof core.workspaceRegistrar !== 'function') return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'workspace registration is unavailable on this host.')
    try {
      const result = await core.workspaceRegistrar(target)
      return ok({ workspaceId: result.workspaceId, path: result.path, disposition: result.disposition })
    } catch (error) {
      return fail('WORKSPACE_INVALID', String(error && error.message ? error.message : error).slice(0, 300))
    }
  }

  /**
   * Credentials — owner-only, through DSH's own credentials controller (the
   * service behind the GUI Models page). Values are write-only: no response,
   * log or error ever contains one. Changes are refused while a managed task is
   * live or pending (a running task must not have its provider swapped).
   */
  function credentialsPort() { return typeof core.credentials === 'object' && core.credentials ? core.credentials : null }
  function credentialMutationBlocked() {
    return core.admission && typeof core.admission.activeManagedSessions === 'function' && core.admission.activeManagedSessions().length > 0
  }
  async function listCredentials(principal, input) {
    const denied = authorize(principal, 'listCredentials'); if (denied) return denied
    const refs = input && input.refs !== undefined ? input.refs : DEFAULT_CREDENTIAL_REFS
    if (!Array.isArray(refs) || refs.length === 0 || refs.length > 32 || refs.some((ref) => typeof ref !== 'string' || !CREDENTIAL_REF.test(ref))) return fail('USAGE', 'refs must be 1-32 credential names (letters, digits, underscore).')
    const port = credentialsPort(); if (!port) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'the credentials service is unavailable on this host.')
    try {
      const described = await port.describe([...new Set(refs)])
      return ok({ credentials: [...new Set(refs)].map((ref) => ({ ref, configured: Boolean(described[ref] && described[ref].configured), source: described[ref] && described[ref].source ? String(described[ref].source) : null, writable: Boolean(described[ref] && described[ref].writable) })) })
    } catch (error) { return fail('INTERNAL', 'credentials could not be described.') }
  }
  async function setCredential(principal, input) {
    const denied = authorize(principal, 'setCredential'); if (denied) return denied
    const ref = input && input.ref
    const value = input && input.value
    if (typeof ref !== 'string' || !CREDENTIAL_REF.test(ref)) return fail('USAGE', 'ref must be a credential name (letters, digits, underscore).')
    if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value, 'utf8') > MAX_CREDENTIAL_BYTES || /[\u0000\r\n]/.test(value)) return fail('USAGE', 'value must be one non-empty line of at most 16 KiB.')
    if (credentialMutationBlocked()) return fail('FORBIDDEN', 'credentials cannot change while a Nexus task is running.', false, { reason: 'nexus-host-protected-while-active' })
    const port = credentialsPort(); if (!port) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'the credentials service is unavailable on this host.')
    try { await port.set(ref, value) } catch { return fail('CREDENTIAL_REJECTED', 'the credentials service refused the value for ' + ref + '.') }
    let configured = true
    try { const described = await port.describe([ref]); configured = Boolean(described[ref] && described[ref].configured) } catch { /* best effort */ }
    return ok({ ref, configured, disposition: 'stored' })
  }
  async function unsetCredential(principal, input) {
    const denied = authorize(principal, 'unsetCredential'); if (denied) return denied
    const ref = input && input.ref
    if (typeof ref !== 'string' || !CREDENTIAL_REF.test(ref)) return fail('USAGE', 'ref must be a credential name (letters, digits, underscore).')
    if (credentialMutationBlocked()) return fail('FORBIDDEN', 'credentials cannot change while a Nexus task is running.', false, { reason: 'nexus-host-protected-while-active' })
    const port = credentialsPort(); if (!port) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'the credentials service is unavailable on this host.')
    try { await port.unset(ref) } catch { return fail('CREDENTIAL_REJECTED', 'the credentials service refused to remove ' + ref + '.') }
    return ok({ ref, configured: false, disposition: 'removed' })
  }

  /**
   * checkSession — read-only history check for one stored session (no agent is
   * activated, nothing is written). Concealed unless the session's workspace is
   * authorized, like task reads.
   */
  async function checkSession(principal, input) {
    const denied = authorize(principal, 'checkSession'); if (denied) return denied
    const sessionId = input && input.sessionId
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId)) return fail('USAGE', 'sessionId is required.')
    if (!core.sessionHealth) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'session checks are unavailable on this host.')
    if (principal.kind !== 'internal') {
      const record = core.intake ? core.intake.bySessionId(sessionId) : null
      const binding = core.bindings.read(sessionId)
      const workspace = record ? record.canonical.workspacePath : binding ? binding.workspace : await core.sessionHealth.cwdOf(sessionId)
      if (!workspace || !(await workspaceAllowed(principal, { workspace }))) { metrics.notFound += 1; return fail('NOT_FOUND', 'No authorized session with that id.') }
    }
    const result = await core.sessionHealth.check(sessionId)
    if (result.state === 'unknown') return fail('NOT_FOUND', 'No stored session with that id.')
    return ok({ sessionId, state: result.state, reason: result.reason, repair: result.repair, source: result.source, managed: Boolean(core.admission && core.admission.isManaged(sessionId)) })
  }

  /** cancel — managed tasks only (legacy GUI tasks keep their own controls). */
  async function cancel(principal, input) {
    const denied = authorize(principal, 'cancel'); if (denied) return denied
    const located = await locate(principal, input); if (located.error) return located.error
    if (located.nova) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'cancel is not available for Nova Foundation tasks.', false, { reason: 'nova-cancel-not-available' })
    if (located.orphan) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'the task\'s intake record is missing; it is held until the record is restored.', false, { reason: 'intake-record-missing' })
    if (!located.record) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'cancel is available for Nexus-managed tasks only.', false, { reason: 'legacy-task' })
    const result = await core.managedTasks.cancel(located.record.taskId)
    if (!result.ok) return fail(result.code, result.message)
    const view = projectManaged(located.record.taskId)
    return ok({ taskId: view.taskId, revision: view.revision, status: view.status, disposition: result.data.disposition })
  }

  /** respond — first valid authorized answer to a live broker action wins. */
  async function respond(principal, input) {
    const denied = authorize(principal, 'respond'); if (denied) return denied
    if (!input || typeof input.actionId !== 'string' || typeof input.choiceId !== 'string' || typeof input.expectedRevision !== 'string' || !/^\d+$/.test(input.expectedRevision)) return fail('USAGE', 'respond needs taskId, actionId, decimal expectedRevision and choiceId.')
    const located = await locate(principal, input); if (located.error) return located.error
    if (located.nova) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'respond is not available for Nova Foundation tasks.', false, { reason: 'nova-respond-not-available' })
    if (located.orphan) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'The task\'s intake record is missing; no action is possible until it is restored.', false, { reason: 'intake-record-missing' })
    if (!located.record || !core.broker) return fail('NOT_FOUND', 'No such operator action.')
    const responder = principal.kind === 'internal' ? { kind: 'local-owner', via: 'internal', capabilities: ['tasks:respond'] } : principal
    if (/^act_(verify|close|review|gate|complete)_/.test(input.actionId)) return respondDerived(responder, located.record, input)
    const result = core.broker.respond(responder, { taskId: located.record.taskId, actionId: input.actionId, expectedRevision: input.expectedRevision, choiceId: input.choiceId })
    if (!result.ok) return fail(result.code, result.code === 'STALE_ACTION' ? 'The operator action is no longer pending at that revision.' : result.code === 'USAGE' ? 'Unknown choice for that action.' : 'No such operator action.')
    const view = projectManaged(located.record.taskId)
    return ok({ taskId: view.taskId, actionId: input.actionId, revision: view.revision, disposition: result.disposition })
  }

  /** Revision-checked answer to a Controller-derived action (verification, close). */
  async function respondDerived(principal, located, input) {
    await ensureHealth({ record: located })
    // Re-read after the await: a concurrent answer may have just been accepted.
    const record = core.intake.byTaskId(located.taskId)
    // Duplicate of an already-accepted answer: the prior receipt.
    if (record.verification && record.verification.actionId === input.actionId && input.choiceId === 'run') return ok({ taskId: record.taskId, actionId: input.actionId, revision: projectManaged(record.taskId).revision, disposition: 'duplicate' })
    if (record.closedAt && record.closeActionId === input.actionId && input.choiceId === 'close') return ok({ taskId: record.taskId, actionId: input.actionId, revision: projectManaged(record.taskId).revision, disposition: 'duplicate' })
    if (record.review && record.review.actionId === input.actionId && input.choiceId === 'run') return ok({ taskId: record.taskId, actionId: input.actionId, revision: projectManaged(record.taskId).revision, disposition: 'duplicate', review: record.review.state })
    if (record.gateAction && record.gateAction.actionId === input.actionId && record.gateAction.state !== 'running') return ok({ taskId: record.taskId, actionId: input.actionId, revision: projectManaged(record.taskId).revision, disposition: 'duplicate', gateStatus: record.gateAction.gateStatus || null })
    const view = projectManaged(record.taskId)
    const action = view.operatorActions.find((item) => item.id === input.actionId)
    if (!action) return fail('STALE_ACTION', 'That operator action is not offered for the task\'s current state.')
    if (input.expectedRevision !== view.revision) return fail('STALE_ACTION', 'The task changed since that action was offered (revision ' + view.revision + ').')
    if (!action.choices.some((choice) => choice.id === input.choiceId)) return fail('USAGE', 'Unknown choice for that action.')
    const operator = principal.via || principal.kind
    if (action.kind === 'verification') {
      const started = core.managedTasks.runVerification(record.taskId, { actionId: action.id, attempt: action.attempt, operator })
      if (!started.ok) return fail(started.code || 'STALE_ACTION', started.reason === 'verification-in-progress' ? 'Verification is already running for this task.' : 'Verification could not start.', false, started.reason ? { reason: started.reason } : undefined)
      return ok({ taskId: record.taskId, actionId: action.id, revision: projectManaged(record.taskId).revision, disposition: 'accepted', verification: 'running' })
    }
    if (action.kind === 'review') {
      const started = core.managedTasks.runReview(record.taskId, { actionId: action.id, attempt: action.attempt, operator })
      if (!started.ok) return fail(started.code || 'STALE_ACTION', 'The review could not start (' + (started.reason || 'refused') + ').', false, started.reason ? { reason: started.reason } : undefined)
      return ok({ taskId: record.taskId, actionId: action.id, revision: projectManaged(record.taskId).revision, disposition: 'accepted', review: 'running' })
    }
    if (action.kind === 'gate' || action.kind === 'completion') {
      const resolved = await core.managedTasks.resolveGateAction(record.taskId, { actionId: action.id, gateId: action.gateId, choice: action.kind === 'completion' ? 'approve' : input.choiceId, mode: action.kind === 'completion' ? 'complete-approved' : 'resolve', operator })
      if (!resolved.ok) return fail(resolved.code || 'STALE_ACTION', 'The gate action did not apply (' + (resolved.gateAction && resolved.gateAction.reason ? resolved.gateAction.reason : resolved.disposition) + ').', false, { reason: resolved.disposition })
      const after = projectManaged(record.taskId)
      return ok({ taskId: record.taskId, actionId: action.id, revision: after.revision, disposition: resolved.disposition, gateStatus: resolved.gateAction.gateStatus || null, status: after.status, ...(resolved.gateAction.completion ? { completion: resolved.gateAction.completion } : {}) })
    }
    const closed = await core.managedTasks.closeTask(record.taskId, { actionId: action.id, reason: view.statusReason || view.status, operator })
    if (!closed.ok) return fail(closed.code || 'STALE_ACTION', 'The task cannot be closed in its current state.', false, closed.reason ? { reason: closed.reason } : undefined)
    return ok({ taskId: record.taskId, actionId: action.id, revision: projectManaged(record.taskId).revision, disposition: closed.disposition })
  }

  // ── Nova Foundation (N04): the controlled lifecycle behind the shared API ──
  // Every mutation: capability `nova:operate` -> enabled Foundation -> input
  // validation -> workspace authorization -> the Foundation service (which uses
  // the INTERNAL principal against the N01 journal). The caller identity is
  // derived from the transport; a client cannot supply or widen it.
  function novaActor(principal) { return { principalId: OWNER_PRINCIPAL_ID, operatorId: principal.kind === 'internal' ? 'internal' : OWNER_PRINCIPAL_ID + ':' + principal.via } }
  function novaDisabled(principal, operation) {
    metrics.refusedMutations += 1
    return fail('REQUIRED_CAPABILITY_UNAVAILABLE', `${operation} is not available: the Nova Foundation is not enabled on this host.`, false, { reason: 'nova-foundation-disabled' })
  }
  const strictFields = (input, allowed) => input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every((key) => allowed.includes(key))
  const fromResult = (r) => r.ok ? ok(r.data) : fail(r.code, r.message, Boolean(r.retryable), r.details)
  /**
   * Privileged OPERATOR actions (gate decisions, hold resolution/abandon, check override, waiving the independent review) need a human-presence confirmation when the trusted host
   * configured one (operator-presence.cjs; mandatory in the real/provider development activations): the operator identity is derived from the authenticated owner principal, which an
   * AI agent driving the owner's browser session also holds, so the principal alone is not proof that a person decided. Returns { presence } (to be recorded) or { refusal } (a manager-
   * or result-shaped refusal). Hosts without the control behave as before.
   */
  async function presenceFor(operation, subject, lines) {
    const gate = core.operatorPresence; if (!gate) return { presence: null }
    const r = await gate.confirm({ operation, subject, lines })
    return r.ok ? { presence: r.presence } : { refusal: { ok: false, code: r.code, message: r.message, retryable: true, details: { reason: 'operator-presence' } } }
  }

  const drainingRefusal = () => fail('HOST_DRAINING', 'The Nexus host is shutting down: no new work is admitted.', true)
  /** NX-04: the safe-shutdown drain (`nexus host stop`); the owner only. The host process is stopped by the CLI afterwards. */
  async function hostDrain(principal, input) {
    const denied = authorize(principal, 'hostDrain'); if (denied) return denied
    const q = input === undefined ? {} : input
    if (!strictFields(q, ['waitMs'])) return fail('USAGE', 'hostDrain accepts waitMs only.')
    if (q.waitMs !== undefined && !(Number.isInteger(q.waitMs) && q.waitMs >= 0 && q.waitMs <= 300000)) return fail('USAGE', 'waitMs must be an integer from 0 to 300000.')
    if (typeof core.drain !== 'function') return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'This host cannot drain.')
    return ok({ ...(await core.drain({ waitMs: q.waitMs === undefined ? 30000 : q.waitMs })), pid: process.pid })
  }

  async function novaSubmit(principal, input) {
    const denied = authorize(principal, 'novaSubmit'); if (denied) return denied
    if (!core.nova) return novaDisabled(principal, 'novaSubmit')
    if (core.draining) return drainingRefusal()
    if (!strictFields(input, ['idempotencyKey', 'workspace', 'prompt', 'budget', 'context'])) return fail('USAGE', 'novaSubmit accepts idempotencyKey, workspace, prompt, budget and context only.')
    // `context`: a Controller-built conversation brief (nova-conversation-brief.cjs). The IPC boundary does not accept it; only in-process Controller code passes one.
    const briefCheck = briefModule.validateBrief(input.context); if (!briefCheck.ok) return fail('USAGE', 'context is not a valid conversation brief (' + briefCheck.reason + ').')
    if (typeof input.idempotencyKey !== 'string' || !NOVA_KEY.test(input.idempotencyKey)) return fail('USAGE', 'idempotencyKey must be 1-100 of letters, digits . _ : -.')
    if (typeof input.workspace !== 'string' || !path.isAbsolute(input.workspace)) return fail('USAGE', 'workspace must be an absolute directory path.')
    if (typeof input.prompt !== 'string' || input.prompt.trim() === '' || input.prompt.length > 4000) return fail('USAGE', 'prompt must be 1-4000 characters.')
    if (input.budget !== undefined && !(strictFields(input.budget, ['engineerRequests', 'engineerTokens', 'reviewerRequests', 'reviewerTokens', 'orchestratorRequests', 'orchestratorTokens', 'totalRequests', 'totalTokens']) && Object.values(input.budget).every((n) => Number.isSafeInteger(n) && n >= 0))) return fail('USAGE', 'budget accepts non-negative integer engineerRequests, engineerTokens, reviewerRequests, reviewerTokens, orchestratorRequests, orchestratorTokens, totalRequests, totalTokens only (the adaptive host takes totalRequests and totalTokens only).')
    if (!(await workspaceAllowed(principal, { workspace: input.workspace }))) { metrics.notFound += 1; return fail('WORKSPACE_NOT_REGISTERED', 'The workspace is not registered with this host.') }
    return fromResult(await core.nova.submit(novaActor(principal), { idempotencyKey: input.idempotencyKey, workspaceRoot: input.workspace, prompt: input.prompt, budget: input.budget, ...(briefCheck.brief ? { context: briefCheck.brief } : {}) }))
  }

  async function novaOperation(principal, operation, input, extra, run) {
    const denied = authorize(principal, operation); if (denied) return denied
    if (!core.nova) return novaDisabled(principal, operation)
    if (!strictFields(input, ['taskId', 'expectedRevision', ...extra])) return fail('USAGE', `${operation} accepts taskId, expectedRevision${extra.length ? ', ' + extra.join(', ') : ''} only.`)
    if (typeof input.expectedRevision !== 'string' || !/^\d+$/.test(input.expectedRevision)) return fail('USAGE', `${operation} needs a decimal expectedRevision (from getStatus).`)
    const located = await locate(principal, input); if (located.error) return located.error
    if (!located.nova) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', `${operation} applies to Nova Foundation tasks only.`, false, { reason: 'not-a-nova-task' })
    return fromResult(await run(novaActor(principal)))
  }
  const novaRun = (principal, input) => novaOperation(principal, 'novaRun', input, [], (actor) => core.nova.run(actor, { taskId: input.taskId, expectedRevision: input.expectedRevision }))
  const novaCancel = (principal, input) => novaOperation(principal, 'novaCancel', input, [], (actor) => core.nova.cancel(actor, { taskId: input.taskId, expectedRevision: input.expectedRevision }))
  const novaComplete = (principal, input) => novaOperation(principal, 'novaComplete', input, [], (actor) => core.nova.complete(actor, { taskId: input.taskId, expectedRevision: input.expectedRevision }))
  const novaOverride = (principal, input) => novaOperation(principal, 'novaOverride', input, ['reason'], async (actor) => { const pr = await presenceFor('Override a failed verification check', input.taskId, ['Reason given: ' + input.reason]); return pr.refusal || core.nova.override(actor, { taskId: input.taskId, expectedRevision: input.expectedRevision, reason: input.reason }) })
  // HELD-TASK RESOLUTION (authenticated, Controller-owned). Resolving or abandoning needs `nova:resolve`, which only the host-derived local-owner
  // principal carries (never a plugin principal), and the operator named in the journal is derived HERE from that principal, never from the request.
  const holdActor = (principal) => ({ ...novaActor(principal), via: principal.kind === 'internal' ? 'internal' : principal.via })
  const DECISION_OPID = /^nop_[0-9a-f]{32}$/
  async function novaInspectHold(principal, input) {
    const denied = authorize(principal, 'novaInspectHold'); if (denied) return denied
    if (!core.nova) return novaDisabled(principal, 'novaInspectHold')
    if (!strictFields(input, ['taskId'])) return fail('USAGE', 'novaInspectHold accepts taskId only.')
    const located = await locate(principal, input); if (located.error) return located.error
    if (!located.nova) return fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'novaInspectHold applies to Nova Foundation tasks only.', false, { reason: 'not-a-nova-task' })
    return fromResult(await core.nova.inspectHold(holdActor(principal), { taskId: input.taskId }))
  }
  const decisionsValid = (d) => Array.isArray(d) && d.length >= 0 && d.length <= 64 && d.every((x) => strictFields(x, ['opId', 'decision']) && typeof x.opId === 'string' && DECISION_OPID.test(x.opId) && ['confirm', 'assert-failed'].includes(x.decision))
  const reasonValid = (r) => typeof r === 'string' && r.trim() !== '' && r.length <= 300
  function novaResolveHold(principal, input) {
    if (principal && principal.kind === 'local-owner' && !authorize(principal, 'novaResolveHold') && input && typeof input === 'object') {
      if (!decisionsValid(input.decisions)) return Promise.resolve(fail('USAGE', 'decisions must be up to 64 of {opId, decision: confirm|assert-failed}.'))
      if (!reasonValid(input.reason)) return Promise.resolve(fail('USAGE', 'a resolution needs a reason of 1-300 characters.'))
      if (input.release !== undefined && typeof input.release !== 'boolean') return Promise.resolve(fail('USAGE', 'release must be true or false.'))
    }
    return novaOperation(principal, 'novaResolveHold', input, ['decisions', 'release', 'reason'], async (actor) => { const pr = await presenceFor('Resolve a held task', input.taskId, [(input.decisions || []).length + ' effect decision(s)', input.release === true ? 'release the hold' : 'keep the hold', 'Reason given: ' + input.reason]); if (pr.refusal) return pr.refusal; return core.nova.resolveHold(holdActor(principal), { taskId: input.taskId, expectedRevision: input.expectedRevision, decisions: input.decisions, release: input.release === true, reason: input.reason }) })
  }
  function novaAbandon(principal, input) {
    if (principal && principal.kind === 'local-owner' && !authorize(principal, 'novaAbandon') && input && typeof input === 'object' && !reasonValid(input.reason)) return Promise.resolve(fail('USAGE', 'abandoning a task needs a reason of 1-300 characters.'))
    return novaOperation(principal, 'novaAbandon', input, ['reason'], async (actor) => { const pr = await presenceFor('Abandon a held task', input.taskId, ['Reason given: ' + input.reason]); return pr.refusal || core.nova.abandonHold(holdActor(principal), { taskId: input.taskId, expectedRevision: input.expectedRevision, reason: input.reason }) })
  }
  const novaVerify = (principal, input) => {
    if (input && typeof input === 'object' && input.checks !== undefined && !(Array.isArray(input.checks) && input.checks.length <= 16 && input.checks.every((id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(id)))) return Promise.resolve(authorize(principal, 'novaVerify') || fail('USAGE', 'checks must be up to 16 catalog check ids.'))
    if (input && typeof input === 'object' && input.review !== undefined && !['required', 'none'].includes(input.review)) return Promise.resolve(authorize(principal, 'novaVerify') || fail('USAGE', 'review must be required or none.'))
    return novaOperation(principal, 'novaVerify', input, ['checks', 'review'], async (actor) => { if (input.review === 'none') { const pr = await presenceFor('Waive the independent review', input.taskId, ['The verification would run WITHOUT the independent reviewer']); if (pr.refusal) return pr.refusal } return core.nova.verify(actor, { taskId: input.taskId, expectedRevision: input.expectedRevision, checks: input.checks, review: input.review }) })
  }

  /**
   * novaTimeline — READ-ONLY execution history (tasks:read). Projects the durable, hash-chained Nova task journals and the feature verification ledger
   * (replayed through the stores' own integrity checks, never written, never repaired) into the model the execution dashboard renders. It starts
   * nothing, decides nothing and acknowledges nothing.
   *   {}                          index of Nova tasks and verified features
   *   { taskId }                  the task's lifecycle (the whole feature when a ledger registered the task)
   *   { featureId }               the whole feature: every task journal it registered + its ledger
   *   + after: { <source>: seq }  only events newer than the client's per-source cursor (stages and summary are always complete)
   *   + activity: true            ALSO project the DSH session records of the sessions the task's own journal links (session-activity.cjs): supplementary,
   *                               observational, trust `dsh-session-record`; bounded by `activityLimit` and resumable with `activityAfter: { "session:<id>": seq }`.
   *                               Session ids come only from the verified journal, never from this request.
   */
  let activityReader = null
  const activityReaderOf = () => {
    if (activityReader) return activityReader
    if (typeof core.sessionRecords !== 'function') return null
    activityReader = require('./session-activity.cjs').createSessionActivityReader({ persistence: core.sessionRecords, dataRoot: core.dataRoot, authorizeWorkspace: typeof core.workspaceAuthorizer === 'function' ? core.workspaceAuthorizer : undefined })
    return activityReader
  }
  const timelineRecords = require('./execution-records.cjs')
  const timelineProjection = require('./nova-timeline.cjs')
  async function novaTimeline(principal, input) {
    const denied = authorize(principal, 'novaTimeline'); if (denied) return denied
    metrics.reads += 1
    const q = input === undefined ? {} : input
    if (!strictFields(q, ['taskId', 'featureId', 'after', 'activity', 'activityAfter', 'activityLimit'])) return fail('USAGE', 'novaTimeline accepts taskId, featureId, after, activity, activityAfter and activityLimit only.')
    if (q.activity !== undefined && typeof q.activity !== 'boolean') return fail('USAGE', 'activity must be a boolean.')
    if ((q.activityAfter !== undefined || q.activityLimit !== undefined) && q.activity !== true) return fail('USAGE', 'activityAfter and activityLimit need activity: true.')
    if (q.activityLimit !== undefined && !(Number.isInteger(q.activityLimit) && q.activityLimit >= 1 && q.activityLimit <= 1000)) return fail('USAGE', 'activityLimit must be an integer from 1 to 1000.')
    if (q.activityAfter !== undefined && !(q.activityAfter && typeof q.activityAfter === 'object' && !Array.isArray(q.activityAfter) && Object.keys(q.activityAfter).length <= 64 && Object.entries(q.activityAfter).every(([k, v]) => /^session:nova_[0-9a-f]{32}$/.test(k) && Number.isInteger(v) && v >= -1 && v < 1e12))) return fail('USAGE', 'activityAfter must map "session:<nova session id>" to an integer seq (-1 or more).')
    if (q.taskId !== undefined && !NOVA_TASK_ID.test(String(q.taskId))) return fail('USAGE', 'taskId must be a Nova task id.')
    if (q.featureId !== undefined && !/^ft_[0-9a-f]{12,40}$/.test(String(q.featureId))) return fail('USAGE', 'featureId must be a feature id.')
    if (q.taskId !== undefined && q.featureId !== undefined) return fail('USAGE', 'give a taskId or a featureId, not both.')
    if (q.after !== undefined && !(q.after && typeof q.after === 'object' && !Array.isArray(q.after) && Object.keys(q.after).length <= 256 && Object.entries(q.after).every(([k, v]) => /^(journal|ledger|lifecycle):[A-Za-z0-9_]{1,64}$/.test(k) && Number.isInteger(v) && v >= 0))) return fail('USAGE', 'after must map "<journal|ledger|lifecycle>:<id>" to a non-negative integer seq.')
    const dataRoot = core.dataRoot
    if (!dataRoot) return fail('HOST_NOT_READY', 'The Controller has no data root.', true)
    const R = timelineRecords; const P = timelineProjection
    const featureTasks = (l) => [...new Set(l.records.filter((r) => ['task_registered', 'repair_task_bound', 'owner_bound'].includes(r.type)).map((r) => r.taskId))]
    if (q.taskId === undefined && q.featureId === undefined) {
      const features = R.listFeatureIds(dataRoot).map((featureId) => {
        const l = R.readLedger(dataRoot, featureId); if (!l.ok) return { featureId, problem: l.problem }
        const m = P.project({ ledgers: { [featureId]: l }, lifecycles: { [featureId]: R.readLifecycle(dataRoot, featureId) } })   // the Controller's own observations count: a lifecycle it ended as failed is not listed as in progress
        return { featureId, outcome: m.summary.outcome, taskIds: featureTasks(l), createdAt: l.records[0] && l.records[0].at, updatedAt: l.records.at(-1) && l.records.at(-1).at, records: l.records.length }
      })
      const inFeature = new Map(); for (const f of features) for (const t of f.taskIds || []) inFeature.set(t, f.featureId)
      const tasks = R.listTaskIds(dataRoot).map((taskId) => {
        const j = R.readJournal(dataRoot, taskId); if (!j.ok) return { taskId, problem: j.problem }
        const first = j.records[0] || {}; const dec = j.records.find((r) => r.type === 'evidence_recorded' && r.evidence && r.evidence.kind === 'strategy-decision')
        return { taskId, state: j.state, hold: j.hold, createdAt: first.at, updatedAt: j.records.at(-1) && j.records.at(-1).at, prompt: String(first.request && first.request.prompt || '').slice(0, 200), strategy: dec ? dec.evidence.payload.strategy : null, featureId: inFeature.get(taskId) || null, records: j.records.length }
      })
      return ok({ subject: { kind: 'index' }, tasks, features })
    }
    let featureId = q.featureId || null; const viaTask = q.taskId || null
    if (!featureId && viaTask) featureId = R.featureOfTask(dataRoot, viaTask)
    const ledgers = {}; const journals = {}; const lifecycles = {}
    if (featureId) {
      const l = R.readLedger(dataRoot, featureId)
      if (!l.ok && l.problem === 'not-found') return fail('NOT_FOUND', 'No such feature.')
      ledgers[featureId] = l; lifecycles[featureId] = R.readLifecycle(dataRoot, featureId)
      for (const t of l.ok ? featureTasks(l) : []) journals[t] = R.readJournal(dataRoot, t)
    } else {
      const j = R.readJournal(dataRoot, viaTask)
      if (!j.ok && j.problem === 'not-found') return fail('NOT_FOUND', 'No such task.')
      journals[viaTask] = j
    }
    let model = P.project({ journals, ledgers, lifecycles })
    const cursor = P.cursorOf(model.events)
    let activityPart = {}
    if (q.activity === true) {
      // Supplementary DSH session activity. Read-only: the reader opens DSH persistence READ handles only; it never writes, flushes, resumes or settles anything.
      const activityModule = require('./session-activity.cjs')
      const links = activityModule.linksFromJournals(journals).filter((l) => !(principal && principal.kind === 'local-owner' && l.principalId && l.principalId !== OWNER_PRINCIPAL_ID))
      const reader = activityReaderOf()
      const activity = reader ? await reader.read(links, { after: q.activityAfter, limit: q.activityLimit }) : { schema: activityModule.SCHEMA, trust: activityModule.TRUST, integrity: activityModule.INTEGRITY, sessions: [], events: [], cursor: {}, truncated: false, unavailable: 'DSH session persistence is not available on this host' }
      model = P.mergeActivity(model, activity, links, activityModule.shellEffectsFromJournals(journals))
      activityPart = { activityShell: model.activityShell, activity: model.activity, activitySessions: model.activitySessions, activityCursor: model.activityCursor, activityTruncated: model.activityTruncated, activityTrust: model.activityTrust, activityIntegrity: model.activityIntegrity, ...(activity.unavailable ? { activityUnavailable: activity.unavailable } : {}) }
    }
    return ok({ subject: featureId ? { kind: 'feature', featureId, viaTask } : { kind: 'task', taskId: viaTask }, schema: model.schema, cursor, eventCount: model.events.length, events: P.eventsAfter(model.events, q.after), stages: model.stages, summary: model.summary, ...activityPart })
  }

  // ── Controller-owned lifecycle (nova-lifecycle.cjs): these operations only DELEGATE to the manager the trusted host attached; they never accept, verify or
  // acknowledge by themselves, derive the actor from the authenticated principal and refuse while no manager is attached. ──
  const lifecycleOf = () => core.lifecycle || null
  const lifecycleMissing = () => fail('REQUIRED_CAPABILITY_UNAVAILABLE', 'The Nexus Nova lifecycle is not enabled on this host: the trusted host has not attached a lifecycle manager.', false, { reason: 'lifecycle-not-attached' })
  const actorOfPrincipal = (principal) => ({ principalId: principal && principal.kind === 'local-owner' ? OWNER_PRINCIPAL_ID : 'internal', via: principal && principal.kind === 'internal' ? 'internal' : principal && principal.via })
  const fromManager = (r) => (r.ok ? ok(r.data) : fail(r.code, r.message, false, r.details))
  async function lifecycleOperation(principal, operation, input, fields, run) {
    const denied = authorize(principal, operation); if (denied) return denied
    const m = lifecycleOf(); if (!core.nova || !m) return lifecycleMissing()
    if (!strictFields(input === undefined ? {} : input, fields)) return fail('USAGE', operation + ' accepts ' + fields.join(', ') + ' only.')
    if (core.closed) return fail('HOST_NOT_READY', 'The Nexus Controller is shutting down.', true)
    metrics.reads += 1
    return fromManager(await run(m, input || {}, actorOfPrincipal(principal)))
  }
  const novaLifecycleStart = (principal, input) => (core.draining && !authorize(principal, 'novaLifecycleStart') ? drainingRefusal() : lifecycleOperation(principal, 'novaLifecycleStart', input, ['idempotencyKey', 'workspace', 'prompt', 'budget', 'conversationId', 'workKind', 'context'], (m, i, actor) => m.start({ idempotencyKey: i.idempotencyKey, workspace: i.workspace, prompt: i.prompt, budget: i.budget, context: i.context, conversationId: i.conversationId, workKind: i.workKind, actor })))
  const novaLifecycleResume = (principal, input) => lifecycleOperation(principal, 'novaLifecycleResume', input, ['featureId'], (m, i) => m.resume(i.featureId))
  const novaLifecycleStatus = (principal, input) => lifecycleOperation(principal, 'novaLifecycleStatus', input, ['featureId'], (m, i) => m.status(i.featureId))
  const novaFindings = (principal, input) => lifecycleOperation(principal, 'novaFindings', input, ['featureId', 'findingKey'], (m, i) => m.findings(i.featureId, i.findingKey))
  const novaGate = (principal, input) => lifecycleOperation(principal, 'novaGate', input, ['featureId'], (m, i) => m.gate(i.featureId))
  const decisionLines = (ds) => (Array.isArray(ds) ? ds : []).slice(0, 8).map((d) => d && d.decision === 'resolve-escalation' ? 'resolve an escalation' + (d.grantCycles ? ' and GRANT ' + Number(d.grantCycles) + ' more repair cycle(s)' : '') + ': ' + String(d.reason || '').slice(0, 100)
    : d && d.decision === 'acknowledge' ? 'ACKNOWLEDGE a finding as ' + String(d.verdict || '?').slice(0, 40) + ': ' + String(d.reason || '').slice(0, 100)
      : d && d.decision === 'reject-feature' ? 'REJECT the feature: ' + String(d.reason || '').slice(0, 100) : String(d && d.decision || '?').slice(0, 40))
  const novaDecide = (principal, input) => lifecycleOperation(principal, 'novaDecide', input, ['featureId', 'gateId', 'idempotencyKey', 'decisions'], async (m, i, actor) => {
    const pr = await presenceFor('Gate decision', i.featureId, decisionLines(i.decisions)); if (pr.refusal) return pr.refusal
    return m.decide({ featureId: i.featureId, gateId: i.gateId, idempotencyKey: i.idempotencyKey, decisions: i.decisions, actor: { ...actor, ...m.actorOf(actor), ...(pr.presence ? { presence: pr.presence } : {}) } })
  })

  return Object.freeze({
    hello,
    listModes,
    getStatus,
    getResult,
    follow,
    submit,
    continueTask,
    cancel,
    respond,
    registerWorkspace,
    listCredentials,
    checkSession,
    setCredential,
    unsetCredential,
    novaSubmit,
    novaRun,
    novaVerify,
    novaOverride,
    novaComplete,
    novaCancel,
    novaInspectHold,
    novaResolveHold,
    novaAbandon,
    novaTimeline,
    novaLifecycleStart,
    novaLifecycleStatus,
    hostDrain,
    novaLifecycleResume,
    novaFindings,
    novaGate,
    novaDecide,
    metrics: () => ({ ...metrics }),
  })
}

module.exports = { createTaskApi, localOwnerPrincipal, OWNER_CAPABILITIES, LEGACY_STATUS, MODE_OF_ENGINE, SCHEMA_MAJOR, CAPABILITY_OF, OWNER_PRINCIPAL_ID, DEFAULT_CREDENTIAL_REFS }

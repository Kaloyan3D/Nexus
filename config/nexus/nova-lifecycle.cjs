'use strict'

/**
 * nexus/nova-lifecycle — the Controller-owned Nexus ↔ Sentry LIFECYCLE STEPPER (see docs/architecture/NEXUS-NOVA-LIFECYCLE-ADR.md).
 *
 * This is NOT an orchestrator with state of its own. The authoritative lifecycle state is, and stays, the Nova task journals (N01) and the feature ledger;
 * `verifier.featureStatus()` is the state machine and `verifier.acceptanceBlockers()` says what still blocks acceptance. `advance(featureId)` reads that state and
 * performs exactly the next EXISTING trusted call (Nova submit/run/verify/complete through the Task API, `shadow.verifyTask` under the adaptive policy, the bounded
 * repair controller, `completeFeature`, the owner task, the final Full QA, `acceptFeature`). It never chooses a QA profile, never reads finding text for a decision,
 * never acknowledges a finding and never accepts anything the verifier does not accept.
 *
 * Durability. Per lifecycle `<data>/nexus/nova/lifecycle/<ft_…>/`: `intake.json` (identity, workspace and prompt, written once, atomically, BEFORE any effect) and
 * `log.jsonl` (hash-chained, fsynced: the stepper's own observations — refusals, waits, restarts — and the receipts of operator decisions). A restart resumes every
 * non-terminal lifecycle through `verifier.recover` and the same stepper; a repeated start with the same idempotency key is the same lifecycle.
 *
 * Operator gate. The pending decisions are DERIVED from the ledger (blocking findings after the final QA, open escalations). A decision names the gate (hash of the
 * feature, attempt, finding keys, escalations and ledger revision), expires, goes stale when the ledger moves, comes from a closed list and applies only through the
 * verifier's own operator operations, with the actor derived from the authenticated principal. There is no operation that accepts a feature.
 */

const Brief = require('./nova-conversation-brief.cjs')
const crypto = require('node:crypto')
const LifecycleLog = require('./lifecycle-log.cjs')
const fs = require('node:fs')
const path = require('node:path')
const taskApiModule = require('./task-api.cjs')
const { createFoundationNovaFacade, createSnapshotCandidateSource } = require('./sentry-integration.cjs')
const { FEATURE_ID, OPEN_FINDING, residualEligible, RESIDUAL_LEVELS, RESIDUAL_ESCALATIONS } = require('./sentry-ledger.cjs')
const Classification = require('./nova-work-classification.cjs')
const N03Repair = require('./n03-repair.cjs')
const Plan = require('./nova-feature-plan.cjs')
const Scope = require('./sentry-scope.cjs')

const INTERNAL = { kind: 'internal' }
const RECOVERY_NOTE = 'NEXUS RECOVERY TASK. A previous task for this exact request failed and stays failed in the history: '
const SCHEMA = 'nexus.nova-lifecycle/1'
const KEY = /^[A-Za-z0-9._:-]{1,100}$/
const CONVERSATION = /^[A-Za-z0-9._:-]{1,200}$/
const SUBMISSION_SCHEMA = 'nexus.nova-lifecycle-submission/1'
const MAX_PROMPT = 4000
const ACK_VERDICTS = Object.freeze(['reproduced-by-design', 'reproduced-outside-contract', 'not-reproduced'])
const MIN_ACK_REASON = 60
const MAX_REASON = 300
const { sha256, canonical, recordHash, GENESIS } = LifecycleLog
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const ok = (data) => ({ ok: true, data })
const fail = (code, message, details) => ({ ok: false, code, message, ...(details ? { details } : {}) })

function createLifecycleManager(options) {
  const { core, shadow } = options
  if (!core || !core.nova || !shadow || !shadow.verifier) throw new Error('the lifecycle manager needs a Controller core with Nova and the feature verifier')
  const verifier = shadow.verifier; const ledger = shadow.ledger
  const parts = core.nova.parts(); const store = parts.store
  const root = path.join(store.root, 'lifecycle')
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const gateTtlMs = options.gateTtlMs || 24 * 3600 * 1000
  const checks = options.checks || ['unit']
  const maxSteps = options.maxSteps || 40
  const logFn = typeof options.log === 'function' ? options.log : () => {}
  const principal = taskApiModule.localOwnerPrincipal('lifecycle')
  const api = () => core.tasks
  const candidates = createSnapshotCandidateSource({ snapshotsDir: parts.snapshotsDir })
  const flights = new Map(); const again = new Set(); const repairs = new Map()
  // an idle feature becomes DORMANT (a reported fact): it stays open and joinable, and time alone never completes it
  const featureIdleTtlMs = Number.isInteger(options.featureIdleTtlMs) && options.featureIdleTtlMs > 0 ? options.featureIdleTtlMs : 24 * 3600 * 1000
  let closed = false

  // ── durable files ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const dirOf = (fid) => path.join(root, fid)
  function fsyncFile(file) { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
  function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } } catch { /* best effort on platforms without directory fsync */ } }
  function readIntake(fid) { try { const r = JSON.parse(fs.readFileSync(path.join(dirOf(fid), 'intake.json'), 'utf8')); return r && r.schema === SCHEMA && r.featureId === fid ? r : null } catch { return null } }
  function writeIntake(rec) {
    const dir = dirOf(rec.featureId); fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error && error.code === 'EEXIST') return false; throw error }
    const tmp = path.join(dir, 'intake.json.tmp'); fs.writeFileSync(tmp, JSON.stringify(rec, null, 1), { mode: 0o600 }); fsyncFile(tmp); fs.renameSync(tmp, path.join(dir, 'intake.json')); fsyncDir(dir)
    return true
  }
  function readLog(fid) {
    let text; try { text = fs.readFileSync(path.join(dirOf(fid), 'log.jsonl'), 'utf8') } catch (error) { return error && error.code === 'ENOENT' ? { ok: true, health: 'ok', records: [], valid: 0, head: GENESIS } : { ok: false, health: 'unreadable', records: [] } }
    return LifecycleLog.replayText(fid, text)
  }
  function appendLog(fid, type, body) {
    const l = readLog(fid); if (!l.ok) return fail('LIFECYCLE_LOG_' + String(l.health).toUpperCase(), 'the lifecycle log is ' + l.health)
    const file = path.join(dirOf(fid), 'log.jsonl')
    if (l.health === 'torn-tail') { fs.truncateSync(file, l.valid) }
    const rec = { v: 1, seq: l.records.length + 1, prev: l.records.length ? l.records.at(-1).hash : GENESIS, type, featureId: fid, at: now(), ...body }
    rec.hash = recordHash(rec)
    const fd = fs.openSync(file, 'a', 0o600); try { fs.writeSync(fd, JSON.stringify(rec) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    return ok(rec)
  }
  /** One note per distinct (step, outcome, code): the stepper reports a wait or a refusal once, not on every attempt. */
  function note(fid, step, outcome, code, message) {
    const l = readLog(fid); if (!l.ok) return
    const last = [...l.records].reverse().find((r) => r.type === 'driver_note')
    if (last && last.step === step && last.outcome === outcome && last.code === (code || null)) return
    appendLog(fid, 'driver_note', { step, outcome, code: code || null, message: clip(message, 300) })
  }

  // ── submissions (R2: a feature spans submissions; each submission is its own task) ───────────────────────────────────────────────────────────────────
  const subDir = path.join(root, 'submissions')
  const submissionIdFor = (p, key) => sha256('nova-lifecycle-sub|' + (p && p.principalId || p && p.kind || 'owner') + '|' + key).slice(0, 32)
  function readSubmission(id) { try { const r = JSON.parse(fs.readFileSync(path.join(subDir, id + '.json'), 'utf8')); return r && r.schema === SUBMISSION_SCHEMA && r.submissionId === id ? r : null } catch { return null } }
  /** Create-once, atomic, BEFORE any effect (its prompt is what a restart re-submits). */
  function writeSubmission(rec) {
    fs.mkdirSync(subDir, { recursive: true, mode: 0o700 })
    const file = path.join(subDir, rec.submissionId + '.json')
    if (fs.existsSync(file)) return false
    const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(rec, null, 1), { mode: 0o600 }); fsyncFile(tmp)
    try { fs.linkSync(tmp, file) } catch (error) { fs.rmSync(tmp, { force: true }); if (error && error.code === 'EEXIST') return false; throw error }
    fs.rmSync(tmp, { force: true }); fsyncDir(subDir); return true
  }
  /** The submission records of a unit, in order, from its own hash-chained log (the first submission of a pre-R2 lifecycle is its first ledger task). */
  function submissionsOf(fid) {
    const l = readLog(fid); if (!l.ok) return []
    const out = []; const byId = new Map()
    for (const r of l.records) {
      if (r.type === 'submission_added') { const s = { submissionId: r.submissionId, taskId: null, finalize: Boolean(r.finalize), finalizeOnly: Boolean(r.finalizeOnly), first: Boolean(r.first), at: r.at }; out.push(s); byId.set(r.submissionId, s) }
      if (r.type === 'recovery_planned' || r.type === 'recovery_task') { const s = out.find((x) => x.taskId === r.failedTaskId); if (s) s.recovery = { failedTaskId: r.failedTaskId, code: (s.recovery && s.recovery.code) || r.code || null, taskId: r.type === 'recovery_task' ? r.taskId : (s.recovery && s.recovery.taskId) || null } }
      if (r.type === 'submission_task') { const s = byId.get(r.submissionId); if (s) s.taskId = r.taskId; else { const n = { submissionId: r.submissionId, taskId: r.taskId, finalize: false, finalizeOnly: false, first: Boolean(r.first), at: r.at }; out.push(n); byId.set(r.submissionId, n) } }
    }
    if (!out.length && ledger.view(fid).exists && ledger.view(fid).tasks.length) out.push({ submissionId: null, taskId: ledger.view(fid).tasks[0].taskId, finalize: false, finalizeOnly: false, first: true, at: null })
    return out
  }
  /** The task that currently carries each submission: its own, or (NX-01A) the recovery task linked to it after it failed. */
  const submissionTasks = (fid) => submissionsOf(fid).filter((s) => s.taskId).map((s) => (s.recovery && s.recovery.taskId) || s.taskId)
  // NX-01A: which failures a recovery task may resolve, and how many recoveries one feature may have (never a recovery of a recovery)
  // Owner decision 2026-12-03: a task whose N03 repairs are used up (or changed nothing) is NOT re-run as a new recovery task (that looped, with a fresh
  // budget each time): the feature finishes with the open defects reported as skipped (finishUnfinishable). Recovery stays for execution failures.
  const RECOVERABLE = new Set(['EXECUTION_FAILED', 'TASK_VERIFICATION_FAILED', 'NO_WORKSPACE_CHANGE', 'STREAM_TIMEOUT_NO_CHANGE'])
  // what cannot be done within this task: reported as skipped in the final message instead of an error (never an acceptance: the defects stay open)
  const UNFINISHABLE = new Set(['N03_REPAIR_LIMIT', 'N03_REPAIR_NO_CHANGE', 'N03_NO_PROGRESS', 'N03_REPAIR_BUDGET'])
  const BUDGET_STOP = /ADMISSION_REFUSED|budget-exhausted|requests-exhausted|tokens-exhausted|[a-zA-Z]+Tokens-exhausted|retries-exhausted/
  const unfinishable = (r) => Boolean(r && ['failed', 'blocked', 'refused'].includes(r.stop) && (UNFINISHABLE.has(r.code) || (r.repairAttempt === true && r.code !== 'OUTCOME_UNCERTAIN') || (['SESSION_FAILED', 'EXECUTION_FAILED'].includes(r.code) && BUDGET_STOP.test(String(r.message || '')))))
  /** Residual policy (owner request 2026-12-03, production-config `repair.acceptResidualUpTo`): the highest finding severity accepted as a known residual once
   *  the repair limits are used up. 'none' turns it off; 'medium' is the most it may be. High, critical, sensitive and unknown-severity findings always wait. */
  const residualUpTo = RESIDUAL_LEVELS.includes(options.residualPolicy && options.residualPolicy.upTo) ? options.residualPolicy.upTo : 'low'
  /** Limit policy (owner decision 2026-12-04, production-config `repair.onLimit`): when the repair limits are used up and findings above the residual policy
   *  remain, 'finish-open' (default) ends the feature "finished with open issues" (never an acceptance: the findings stay open and a follow-up request lists
   *  them); 'wait' leaves it at the operator gate as before. */
  const onLimit = ['finish-open', 'wait'].includes(options.residualPolicy && options.residualPolicy.onLimit) ? options.residualPolicy.onLimit : 'finish-open'
  const recoveryLimit = Number.isSafeInteger(options.recoveryLimit) && options.recoveryLimit >= 0 && options.recoveryLimit <= 2 ? options.recoveryLimit : 2
  const logHas = (fid, type) => { const l = readLog(fid); return l.ok && l.records.some((r) => r.type === type) }
  /** Owner decision 2026-12-03: resolving an escalation with NO further repair cycle ends the feature "finished with open issues" (it re-escalated for ever
   *  before). Terminal like an acceptance or a rejection, but never an acceptance: its open findings stay open and are listed as still to do. */
  const finishedOpenOf = (fid) => { const l = readLog(fid); return l.ok ? l.records.find((r) => r.type === 'feature_finished_open') || null : null }
  const closedFeature = (fid, v) => Boolean(v.featureAccepted || v.featureRejected || finishedOpenOf(fid))
  const lastActivityOf = (fid) => { const l = readLog(fid); const at = l.ok ? l.records.filter((r) => ['submission_added', 'submission_task', 'lifecycle_started'].includes(r.type)).map((r) => r.at) : []; return at.sort().slice(-1)[0] || now() }
  /** The Controller's own record of the open features (R1 input): a feature unit whose ledger is neither completed, accepted nor rejected. */
  function openFeatures() {
    let ids = []; try { ids = fs.readdirSync(root).filter((n) => FEATURE_ID.test(n)) } catch { return [] }
    const out = []
    for (const fid of ids) {
      const rec = readIntake(fid); if (!rec || rec.kind === 'standalone') continue
      const v = ledger.view(fid); if (!v.exists || v.completed || closedFeature(fid, v)) continue
      out.push({ featureId: fid, conversationId: rec.conversationId || null, workspace: rec.workspace, open: true, lastActivityAt: lastActivityOf(fid) })
    }
    return out
  }

  // ── authoritative reads ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const taskOf = (taskId) => { try { return store.getTask(INTERNAL, taskId) } catch { return null } }
  const featureTasks = (fid) => ledger.view(fid).tasks.map((t) => t.taskId)
  const statusOf = (fid) => { const s = verifier.featureStatus(fid); return s.ok ? s.data : null }
  const lastAt = (fid) => { try { const text = fs.readFileSync(ledger.fileOf(fid), 'utf8').trim().split('\n'); return JSON.parse(text.at(-1)).at } catch { return now() } }

  // ── the stepper ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const repairFor = (fid, rec) => {
    if (repairs.has(fid)) return repairs.get(fid)
    const facade = createFoundationNovaFacade({ core, api: api(), principal, workspace: rec.workspace, checks: rec.checks || checks, scratchDir: options.scratchDir || path.join(root, '.scratch') })
    const r = shadow.createRepair(facade, options.repairConfig, options.repairOptions); repairs.set(fid, r); return r
  }
  // progress = a change of the authoritative STATUS (state, reasons, counts) or of a task's state; appending diagnostic records to the ledger is not progress
  const signature = (fid) => { const v = ledger.view(fid); return JSON.stringify([v.exists ? statusOf(fid) : null, v.exists ? [Boolean(v.completed), v.reopened, Boolean(v.owner), Boolean(v.finalDone), Object.values(v.retests || {}).filter((t) => t.conclusion).length] : null, v.tasks.map((t) => { const x = taskOf(t.taskId); return x ? [x.state, x.revision] : null }), assessmentsOf(fid).map((a) => [a.n, a.taskId, a.done && a.done.outcome])]) }   // a finished plan assessment is progress

  /** The settings the lifecycle took at its start, pinned to a task before it is routed (idempotent; repeated after a restart). */
  const pinSettings = (taskId, rec) => (rec.settings && typeof core.nova.pinSettings === 'function' ? core.nova.pinSettings(taskId, rec.settings) : { ok: true })

  /** The first task of the lifecycle, driven through the existing Task API and the Sentry verification of the adaptive policy. Returns { progress } or { stop }. */
  /** A verification that ended HELD (an uncertain Sentry effect) is a wait for the authenticated hold resolution, not a block. */
  const stopFor = (r) => ({ stop: /HELD/.test(String(r.code)) ? 'held' : 'blocked', code: r.code || 'FAILED', message: r.message })
  /** One submission's task: submit (first task of a pre-R2 lifecycle only), run, N03 (with the R3 repair), Sentry verification under the policy, N04 completion. */
  async function taskStep(fid, taskId, rec) {
    const pinned = pinSettings(taskId, rec)
    if (!pinned.ok) return { stop: 'blocked', code: pinned.error.code, message: pinned.error.message }
    const t = taskOf(taskId); if (!t) return { stop: 'blocked', code: 'UNKNOWN_TASK', message: 'the task has no journal' }
    const rev = String(t.revision)
    switch (t.state) {
      case 'prepared': case 'executing': {
        // a crash between opening an N03 repair attempt and recording its brief: rebuild the brief (idempotent) before anything runs
        if (N03Repair.briefMissing(t)) {
          const r = core.nova.recoverN03Repair(INTERNAL, { taskId, expectedRevision: rev })
          if (!r.ok) return { stop: 'blocked', code: r.code || (r.error && r.error.code), message: r.message || (r.error && r.error.message) }
          appendLog(fid, 'n03_repair_recovered', { taskId, attemptId: r.data.attemptId, repair: r.data.repair, limit: r.data.limit })
          return { progress: true }
        }
        // a run leaves the task `executing` with a SETTLED executor session; the capture and the N03 verification (novaVerify) freeze the candidate
        const sessions = t.effects.filter((e) => ['agent-session', 'workspace-execution'].includes(e.kind) && e.attemptId === t.currentAttemptId)   // this attempt's (an N03 repair attempt runs again)
        if (sessions.some((e) => e.state !== 'succeeded' && e.state !== 'failed')) return { stop: 'held', code: 'RUN_INTERRUPTED', message: 'an executor session of the task has no recorded outcome: it is never run a second time automatically; inspect the hold' }
        // NX-09: a single worker session that ended by a provider stream timeout: ONE Controller-authorized verification of what it left behind
        // (never a replay of the session, never a success by itself; the review is never waived on this path)
        const s0 = sessions.length === 1 ? sessions[0] : null
        if (s0 && s0.state === 'failed' && s0.outcome && s0.outcome.result && s0.outcome.result.streamTimeout === true) {
          const logged = (readLog(fid).records || []).some((x) => x.type === 'stream_timeout_recovery' && x.taskId === taskId && x.attemptId === t.currentAttemptId)
          if (!logged) { const w = appendLog(fid, 'stream_timeout_recovery', { taskId, attemptId: t.currentAttemptId, sessionOpId: s0.opId }); if (!w.ok) return { stop: 'blocked', code: w.code, message: w.message } }
          const r = await core.nova.verify(INTERNAL, { taskId, expectedRevision: rev, checks: rec.checks || checks, recovery: 'stream-timeout' })
          if (r.ok) return { progress: true }
          const code = r.code || (r.error && r.error.code); const message = r.message || (r.error && r.error.message) || ''
          if (code === 'NO_WORKSPACE_CHANGE') return { stop: 'failed', code: 'STREAM_TIMEOUT_NO_CHANGE', message: 'the provider stream timed out before the session changed the workspace: there is nothing to verify' }
          return { stop: 'failed', code: 'EXECUTION_FAILED', message: 'the executor session timed out and its work could not be verified (' + code + '): ' + clip(message, 160) }
        }
        if (sessions.length && sessions.every((e) => e.state === 'failed')) return { stop: 'failed', code: 'EXECUTION_FAILED', message: 'the executor session of the task failed' }
        if (!sessions.length) {
          const r = await api().novaRun(principal, { taskId, expectedRevision: rev }); if (r.ok) return { progress: true }
          // NX-09: a session the journal shows SETTLED by a provider stream timeout goes on to the one recovery verification (next step)
          const after = taskOf(taskId); const settled = after && after.effects.filter((e) => e.kind === 'agent-session' && e.attemptId === after.currentAttemptId)
          if (settled && settled.length === 1 && settled[0].state === 'failed' && settled[0].outcome && settled[0].outcome.result && settled[0].outcome.result.streamTimeout === true) return { progress: true }
          // a REPAIR attempt that cannot even start (its plan stayed unreadable, its call was refused for budget): the earlier candidate's defects are what is left
          return { stop: 'refused', code: r.error.code, message: r.error.message, ...(t.attempts.length > 1 ? { repairAttempt: true } : {}) }
        }
        const r = await api().novaVerify(principal, { taskId, expectedRevision: rev, checks: rec.checks || checks, ...(rec.review ? { review: rec.review } : {}) })
        if (!r.ok && r.error.code === 'NO_WORKSPACE_CHANGE' && t.attempts.length > 1) return { stop: 'failed', code: 'N03_REPAIR_NO_CHANGE', message: 'the N03 repair attempt did not change the workspace: the verification failure of the previous candidate stands' }
        return r.ok ? { progress: true } : { stop: r.error.code === 'NO_WORKSPACE_CHANGE' ? 'failed' : 'blocked', code: r.error.code, message: r.error.message }
      }
      case 'candidate_frozen': {
        const r = await api().novaVerify(principal, { taskId, expectedRevision: rev, checks: rec.checks || checks, ...(rec.review ? { review: rec.review } : {}) })
        return r.ok ? { progress: true } : { stop: 'blocked', code: r.error.code, message: r.error.message }
      }
      case 'reviewing_or_exempt': case 'ready_to_complete': {
        const accepted = ledger.view(fid).tasks.find((x) => x.taskId === taskId).accepted
        if (!accepted) {
          const v = await shadow.verifyTask({ taskId, featureId: fid, classifiedStandalone: rec.kind === 'standalone' })
          if (!v.ok) return stopFor(v)
          if (!v.data.usable || v.data.acceptedIntoFeature !== true) return { stop: 'blocked', code: 'EVIDENCE_NOT_USABLE', message: 'the verification of the candidate concluded without usable evidence (' + clip(v.data.disposition, 60) + ')' }
          return { progress: true }
        }
        const c = await api().novaComplete(principal, { taskId, expectedRevision: rev })
        return c.ok ? { progress: true } : { stop: 'blocked', code: c.error.code, message: c.error.message }
      }
      case 'complete': return { done: true, taskId }
      case 'verifying': return { stop: 'held', code: 'VERIFICATION_INTERRUPTED', message: 'the N03 verification was interrupted; the task is held for inspection' }
      case 'repair_pending': return n03Repair(fid, taskId, rev)
      case 'held': return { stop: 'held', code: 'TASK_HELD', message: 'the task is held: ' + clip(t.hold && t.hold.reason, 120) }
      default: return { stop: 'failed', code: 'TASK_' + String(t.state).toUpperCase(), message: 'the task ended ' + t.state }
    }
  }

  /**
   * R3: the N03 verification of a task failed. An ACTIONABLE failure (a failed deterministic check, or a review rejection with concrete blocking findings)
   * opens the next attempt of the SAME task with the Controller's repair brief, within the attempt limit and the task's own budget; the new candidate is
   * verified from scratch (N03 is never bypassed). Anything else ends the task, fail closed, with the precise reason.
   */
  function n03Repair(fid, taskId, rev) {
    const facts = typeof core.nova.n03RepairFacts === 'function' ? core.nova.n03RepairFacts(taskId) : null
    const f = facts && facts.ok ? facts.data : null
    if (f && f.actionable) {
      const r = core.nova.openN03Repair(INTERNAL, { taskId, expectedRevision: rev })
      if (!r.ok) return { stop: r.code === 'N03_REPAIR_LIMIT' ? 'failed' : 'blocked', code: r.code, message: r.message }
      appendLog(fid, 'n03_repair_opened', { taskId, attemptId: r.data.attemptId, repair: r.data.repair, limit: r.data.limit, kinds: r.data.kinds })
      return { progress: true }
    }
    const why = f ? f.refusal : 'facts-unavailable'
    const cause = f && f.kinds.length ? f.kinds.join(' and ') : 'verification'
    const messages = {
      'repair-limit-reached': 'the ' + cause + ' verification of the task still fails after ' + (f && f.attemptsUsed) + ' N03 repair attempt(s): no candidate can be accepted',
      'candidate-integrity-failed': 'the candidate failed its integrity check: no repair is attempted',
      'verification-without-verdict': 'a verification check produced no verdict (provider, identity or infrastructure failure): nothing concrete to repair',
      'no-concrete-defect': 'the verification failed without a concrete, repairable defect (no failed check, no blocking regression or requirement finding)',
      'no-progress': 'the N03 repair attempt ended with the same ' + cause + ' defects as the attempt before it: another repair would not make progress',
    }
    return { stop: 'failed', code: why === 'repair-limit-reached' ? 'N03_REPAIR_LIMIT' : why === 'no-progress' ? 'N03_NO_PROGRESS' : 'TASK_VERIFICATION_FAILED', message: messages[why] || ('the verification of the task failed: ' + why) }
  }

  /** A repair call can succeed as a call and still report that the cycle is HELD (Sentry unavailable, an uncertain effect): that is a wait for the existing recovery, not progress. */
  function repairResult(out) {
    if (!out.ok) return { stop: 'blocked', code: out.code, message: out.message }
    const held = out.data && out.data.outcome === 'held' ? out.data : (out.data && Array.isArray(out.data.steps) ? out.data.steps.find((x) => x && x.outcome === 'held') : null)
    if (held) return { stop: 'held', code: held.code || 'REPAIR_HELD', message: clip(held.message || 'the repair cycle is held: its verification could not be completed', 300) }
    return { progress: true }
  }

  // ── the feature plan and the completion gate (nova-feature-plan.cjs) ───────────────────────────────────────────────────────────────────────────────
  const ASSESSMENT_PROMPT = 'NEXUS FEATURE PLAN ASSESSMENT of feature '
  const MAX_ASSESSMENTS = 8
  const isFeature = (rec) => Boolean(rec) && rec.kind !== 'standalone'
  const scopeOf = (rec) => (rec.classification && rec.classification.certainty === 'uncertain' ? 'unresolved' : rec.plan && rec.plan.openEnded ? 'open' : 'closed')
  const submissionPrompt = (sub, rec) => { const r = sub.submissionId ? readSubmission(sub.submissionId) : null; return r ? r.prompt : sub.submissionId ? null : rec.prompt }
  const submissionKey = (sub) => sub.submissionId || 'first'
  /**
   * The authoritative plan of a feature. Every submission that asks for work has exactly one plan record in the hash-chained log; a record a crash prevented is rebuilt
   * from the submission's durable words (the same record: the extraction is deterministic); only the stepper and a submission write it, a read never does. A log, a submission or a record that cannot be read makes the plan unusable.
   */
  function ensurePlan(fid, rec, write = false) {
    const l = readLog(fid); if (!l.ok) return { ...Plan.empty(), ok: false, problem: 'lifecycle-log-' + l.health }
    let plan = Plan.fold(l.records); if (!plan.ok) return plan
    for (const sub of submissionsOf(fid)) {
      if (sub.finalizeOnly || plan.submissions.includes(submissionKey(sub))) continue
      const prompt = submissionPrompt(sub, rec); if (prompt === null) return { ...plan, ok: false, problem: 'submission-unreadable' }
      const next = Plan.nextVersion(plan, { submissionId: submissionKey(sub), prompt, scope: scopeOf(rec) }); if (!next.ok) return { ...plan, ok: false, problem: next.code }
      if (write) { const w = appendLog(fid, 'plan_version', next.record); if (!w.ok) return { ...plan, ok: false, problem: w.code } }
      plan = Plan.next(plan, next.record); if (!plan.ok) return plan
    }
    return plan
  }
  const finalizations = (fid) => submissionsOf(fid).filter((x) => x.finalize || x.finalizeOnly)
  /** The scope is closed by the request itself, or by the user's explicit finalization (which closes the scope; it verifies nothing). */
  const effectiveScope = (fid, plan) => (finalizations(fid).length ? 'closed' : plan.scope)
  const snapshotOf = (digest) => { try { const m = verifier.inspectCandidate({ candidateId: 'snapshot_' + digest.slice(0, 24), snapshotDigest: digest }); return { snapshotDigest: digest, files: m.tree.files, graph: m.graph } } catch { return null } }
  const baseOf = (fid) => { const first = submissionsOf(fid).find((x) => x.taskId); const b = first && shadow.baselineOf(first.taskId); return b ? b.snapshotDigest : null }
  const assessmentsOf = (fid) => { const l = readLog(fid); const by = new Map(); if (l.ok) for (const r of l.records) { if (r.type === 'plan_assessment_planned') by.set(r.n, { n: r.n, snapshotDigest: r.snapshotDigest, planDigest: r.planDigest, verified: r.verified, afterAccepted: r.afterAccepted, finalizations: r.finalizations, taskId: null, done: null }); const a = by.get(r.n); if (a && r.type === 'plan_assessment_task') a.taskId = r.taskId; if (a && r.type === 'plan_assessment_done') a.done = { outcome: r.outcome, reason: r.reason } } return [...by.values()] }
  /** One N03 verification of a task as the plan sees it: only trusted Controller records, never anything the worker said. */
  function verificationOf(taskId, candidate) {
    const t = taskOf(taskId); if (!t || t.health !== 'ok') return null
    const a = t.attempts.find((x) => x.candidate && x.candidate.identity.snapshotDigest === candidate.snapshotDigest && (!candidate.candidateId || x.candidate.candidateId === candidate.candidateId)); if (!a) return null
    const p = t.verifications.filter((x) => x.candidateId === a.candidate.candidateId && x.verdict).pop(); if (!p) return null
    const results = t.evidence.filter((e) => e.trusted && e.kind === 'check-result' && e.payload && e.payload.planId === p.planId && e.payload.snapshotDigest === candidate.snapshotDigest).map((e) => e.payload)
    const review = results.find((r) => r.kind === 'review') || null
    return { candidate: { candidateId: a.candidate.candidateId, snapshotDigest: candidate.snapshotDigest }, planId: p.planId, passed: p.verdict.outcome === 'passed', independent: Boolean(review && review.independent === true && review.outcome === 'pass'), checks: results.filter((r) => r.kind !== 'review').map((r) => ({ checkId: r.checkId, outcome: r.outcome })), assessment: review && review.planAssessment || null }
  }
  /** Every verification of the feature's ACCEPTED candidates, in order (an abandoned or rejected candidate contributes nothing), and the batched assessments of them. */
  function sourcesOf(fid) {
    const v = ledger.view(fid); const bySub = new Map(submissionsOf(fid).filter((x) => x.taskId).flatMap((x) => [[x.taskId, submissionKey(x)], ...(x.recovery && x.recovery.taskId ? [[x.recovery.taskId, submissionKey(x)]] : [])])); const out = []
    v.accepted.forEach((a, i) => { if (v.abandoned[a.taskId]) return; const n = verificationOf(a.taskId, a.candidate); if (n) out.push({ ...n, order: i, role: bySub.has(a.taskId) ? 'work' : 'repair', taskId: a.taskId, submissionId: bySub.get(a.taskId) || null, accepted: true }) })
    for (const a of assessmentsOf(fid)) { if (!a.taskId || !a.done || a.done.outcome !== 'passed') continue; if (!v.accepted.some((x) => x.candidate.snapshotDigest === a.snapshotDigest)) continue; const n = verificationOf(a.taskId, { snapshotDigest: a.snapshotDigest }); if (n) out.push({ ...n, order: a.afterAccepted - 0.5 + a.n / 1000, role: 'assessment', taskId: a.taskId, submissionId: null, accepted: true }) }
    return out.sort((x, y) => x.order - y.order)
  }
  /** The Sentry evidence of the head candidate, as the ledger accepted it (a final Full Full when there is one). `not-required` is the adaptive policy's own decision. */
  function sentryOf(fid, head) {
    const v = ledger.view(fid); if (!head) return null
    const a = Object.values(v.attempts).filter((x) => x.candidate && x.candidate.snapshotDigest === head.snapshotDigest && x.conclusion && ['evidence-accepted', 'not-required'].includes(x.conclusion.disposition)).pop()
    return a ? { basis: 'feature-ledger', attemptKey: a.key, profile: a.profile, disposition: a.conclusion.disposition, revisionId: a.revisionId || null, evidenceClass: a.evidence ? a.evidence.evidenceClass : null } : null
  }
  const evaluatePlan = (fid, plan, head, extra) => Plan.evaluate({ plan, sources: sourcesOf(fid), head, snapshot: snapshotOf, base: baseOf(fid), buildConfig: Scope.isBuildConfig, sentry: sentryOf(fid, head), ...extra })
  /** Open blocking defects. A finding whose evidence is STALE (a later revision may have fixed it) is not a known defect: the existing P2 revalidation asks Sentry about it. */
  function openDefects(fid, rec) {
    const v = ledger.view(fid); const keys = v.blockingFindings.map((k) => (typeof k === 'string' ? k : k.key)); if (!keys.length) return []
    const rp = repairFor(fid, rec).revalidationPlan({ featureId: fid }); const stale = new Set(rp.ok && rp.wanted ? rp.stale.map((x) => x.findingKey) : [])
    return keys.filter((k) => !stale.has(k))
  }
  /**
   * THE feature completion gate. Eligible only when the plan is readable and its scope settled, EVERY required item is verified on the head candidate, every task is accepted
   * and complete and no known defect is open. Used by the stepper, by a finalization request (which asks this same question) and, through the verifier, by every completion and
   * acceptance, so no caller can go around it. Null = not a feature with a plan (a standalone unit, or one no lifecycle owns).
   */
  function completionGate(fid, stage = 'complete') {
    const rec = readIntake(fid); if (!isFeature(rec)) return null
    const refuse = (code, message, extra = {}) => ({ ok: false, code, message, details: { stage, ...extra } })
    const plan = ensurePlan(fid, rec); if (!plan.ok) return refuse('FEATURE_PLAN_UNREADABLE', 'the feature plan cannot be used: ' + plan.problem)
    const v = ledger.view(fid); if (!v.exists || v.health !== 'ok') return refuse('FEATURE_LEDGER_UNHEALTHY', 'the feature ledger is not readable')
    const head = stage === 'accept' ? v.completed && v.completed.headCandidate : v.baseline && v.baseline.candidate
    const scope = effectiveScope(fid, plan); const ev = evaluatePlan(fid, plan, head || null); const extra = { scope, evaluation: ev }
    const live = v.tasks.filter((t) => !v.abandoned[t.taskId])
    if (!live.length || !live.every((t) => t.accepted && ['ready_to_complete', 'complete'].includes((taskOf(t.taskId) || {}).state))) return refuse('FEATURE_TASKS_OPEN', 'a task of the feature is neither accepted nor complete', extra)
    if (!ev.allVerified) { const open = ev.items.filter((i) => i.required && i.state !== 'verified'); return refuse('FEATURE_PLAN_INCOMPLETE', open.length + ' of ' + ev.counts.required + ' required item(s) are not verified: ' + open.slice(0, 4).map((i) => i.id + ' ' + i.state + (i.reasons[0] ? ' (' + clip(i.reasons[0], 60) + ')' : '')).join(', '), extra) }
    if (scope === 'unresolved') return refuse('FEATURE_PLAN_UNRESOLVED', 'the request did not make clear whether it is the whole feature: continue it, or finalize it to confirm that nothing else is wanted', extra)
    if (scope === 'open') return refuse('FEATURE_SCOPE_OPEN', 'every requirement so far is verified; the feature was announced as spanning several requests and completes when it is finalized', extra)
    if (!sentryOf(fid, head)) return refuse('FEATURE_SENTRY_EVIDENCE_MISSING', 'the head candidate has no accepted Sentry evidence and no recorded exemption', extra)
    const defects = openDefects(fid, rec); if (defects.length) return refuse('FEATURE_DEFECTS_OPEN', defects.length + ' finding(s) are neither resolved by a retest nor acknowledged', { ...extra, defects })
    return { ok: true, data: { planVersion: ev.planVersion, planDigest: ev.planDigest, evaluationDigest: ev.digest, candidate: { candidateId: head.candidateId, snapshotDigest: head.snapshotDigest }, verified: ev.counts.verified, required: ev.counts.required, sentry: sentryOf(fid, head) }, details: extra }
  }
  /** What the review of a feature's candidate is asked to assess: every requirement without current evidence, the task's own first (batched, bounded). */
  function reviewPlanOf({ taskId, candidate, checks: results }) {
    const t = taskOf(taskId); const m = t && new RegExp('^' + ASSESSMENT_PROMPT + '(ft_[0-9a-f]{12,40})$').exec(String(t.request && t.request.prompt || ''))
    const assessing = m && assessmentsOf(m[1]).some((a) => a.taskId === taskId) ? m[1] : null
    const fid = assessing || shadow.featureOf(taskId); const rec = fid && readIntake(fid); if (!isFeature(rec) || !candidate) return null
    const plan = ensurePlan(fid, rec); if (!plan.ok) throw new Error('the feature plan cannot be used: ' + plan.problem)
    const head = { candidateId: candidate.candidateId, snapshotDigest: candidate.identity.snapshotDigest }; const v = ledger.view(fid)
    const ev = evaluatePlan(fid, plan, head, { headChecks: (results || []).map((c) => ({ checkId: c.checkId, outcome: c.outcome })) })
    const before = v.baseline ? evaluatePlan(fid, plan, v.baseline.candidate) : null
    const own = new Set(submissionsOf(fid).filter((x) => x.taskId === taskId).map(submissionKey))
    const mine = (i) => own.has(i.submissionId); const was = (id) => Boolean(before && before.items.some((i) => i.id === id && i.state === 'verified'))
    const ask = ev.items.filter((i) => i.required && i.state !== 'verified').sort((a, b) => Number(mine(b)) - Number(mine(a)))
    if (!ask.length) return null
    // this candidate has to satisfy its own request, and must not lose what was verified before it; an item a later request will deliver is only observed
    const mustHold = new Set(assessing ? [] : ask.filter((i) => i.kind !== 'residual' && (mine(i) || was(i.id))).map((i) => i.id))   // background can keep a feature incomplete; it never rejects a candidate
    const spec = Plan.assessmentSpec(plan, ask, mustHold)
    return { spec, baseDigest: baseOf(fid), ...(assessing ? { request: submissionsOf(fid).filter((x) => !x.finalizeOnly).map((x) => submissionPrompt(x, rec)).filter(Boolean).join('\n\n'), scope: 'This is the accepted candidate of a whole feature; this task changed nothing. Judge the complete change (the diff is against the workspace before the feature) and assess the plan items.' } : {}) }
  }
  core.nova.attachFeaturePlan(reviewPlanOf)
  shadow.attachCompletionGate(completionGate)

  /**
   * May one batched review close the gap? Only evidence can be missing (nothing undelivered, no failed check) and the question must be new: a candidate or plan not assessed yet, or the last
   * assessment made progress (more items than one review holds), or the user asked again by finalizing. Bounded per feature. Otherwise the feature stays explicitly incomplete.
   */
  function assessmentDue(fid, gate) {
    if (!gate || gate.ok || gate.code !== 'FEATURE_PLAN_INCOMPLETE' || gate.details.scope !== 'closed') return false
    const ev = gate.details.evaluation; const open = ev.items.filter((i) => i.required && i.state !== 'verified'); const done = assessmentsOf(fid)
    if (!ev.head || done.length >= MAX_ASSESSMENTS || open.some((i) => i.reasons.some((r) => /^file-missing|^deterministic-checks/.test(r)))) return false
    const last = done.filter((a) => a.snapshotDigest === ev.head.snapshotDigest && a.planDigest === ev.planDigest).pop(); const asked = finalizations(fid).length
    const again = Boolean(last) && asked > last.finalizations
    if (open.some((i) => i.state === 'blocked') && !again) return false        // a requirement the review calls unmet is work, not missing evidence
    return !last || again || ev.counts.verified > last.verified
  }
  async function planAssessment(fid, rec, gate) {
    const stop = (code, message) => ({ stop: 'blocked', code, message }); let a = assessmentsOf(fid).find((x) => !x.done)
    if (!a) {
      const ev = gate.details.evaluation
      const w = appendLog(fid, 'plan_assessment_planned', { n: assessmentsOf(fid).length + 1, snapshotDigest: ev.head.snapshotDigest, planVersion: ev.planVersion, planDigest: ev.planDigest, verified: ev.counts.verified, afterAccepted: ledger.view(fid).accepted.length, finalizations: finalizations(fid).length }); if (!w.ok) return stop(w.code, w.message)
      a = assessmentsOf(fid).find((x) => !x.done)
    }
    const head = ledger.view(fid).baseline
    const finish = (outcome, reason) => { const w = appendLog(fid, 'plan_assessment_done', { n: a.n, outcome, reason: reason ? clip(reason, 160) : null }); return w.ok ? { progress: true } : stop(w.code, w.message) }
    if (!head || head.candidate.snapshotDigest !== a.snapshotDigest) return finish('superseded', 'the head candidate moved')
    if (!a.taskId) {
      const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-assess-' + fid.slice(3) + '-' + a.n, workspace: rec.workspace, prompt: ASSESSMENT_PROMPT + fid }); if (!s.ok) return stop(s.error.code, s.error.message)
      const w = appendLog(fid, 'plan_assessment_task', { n: a.n, taskId: s.data.taskId }); if (!w.ok) return stop(w.code, w.message)
      a.taskId = s.data.taskId
    }
    const pinned = pinSettings(a.taskId, rec); if (!pinned.ok) return stop(pinned.error.code, pinned.error.message)
    const r = await core.nova.runPlanAssessment(INTERNAL, { taskId: a.taskId, snapshotDigest: a.snapshotDigest, checks: rec.checks || checks })
    if (!r.ok) { const e = r.error || r; return finish('refused', e.code + ': ' + e.message) }
    if (r.data.state === 'reviewing_or_exempt') { const c = await api().novaComplete(principal, { taskId: a.taskId, expectedRevision: r.data.revision }); if (!c.ok) return stop(c.error.code, c.error.message) }
    return finish(r.data.outcome, r.data.reason)
  }
  /** Complete the feature if the gate allows it, or get the missing evidence if a batched review can, or stop with the precise, explicit incomplete state. */
  async function completeThroughGate(fid, rec) {
    if (assessmentsOf(fid).some((x) => !x.done)) return planAssessment(fid, rec, null)
    const gate = completionGate(fid, 'complete')
    if (!gate.ok) {
      if (assessmentDue(fid, gate)) return planAssessment(fid, rec, gate)
      return { stop: gate.code === 'FEATURE_DEFECTS_OPEN' ? 'waiting-operator' : ['FEATURE_PLAN_INCOMPLETE', 'FEATURE_PLAN_UNRESOLVED', 'FEATURE_SCOPE_OPEN'].includes(gate.code) ? 'feature-open' : 'blocked', code: gate.code, message: gate.message }
    }
    const l = appendLog(fid, 'feature_completion_decided', { reason: 'plan-verified', requested: finalizations(fid).length > 0, ...gate.data }); if (!l.ok) return { stop: 'blocked', code: l.code, message: l.message }
    const r = shadow.completeFeature({ featureId: fid, authority: { kind: 'controller' } }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message }
  }
  /** Submit one recorded submission as its own task (independent admission and budget) and register it in the unit. Idempotent by the submission's key. */
  async function submitSubmission(fid, rec, sub) {
    if (!sub) return fail('SUBMISSION_MISSING', 'the submission record is missing')
    // the FIRST submission keeps the key start() used, so a concurrent driver and start() can only ever produce ONE first task
    const key = sub.first ? 'lc-first-' + fid.slice(3) : 'lc-sub-' + sub.submissionId.slice(0, 40)
    const s = await api().novaSubmit(principal, { idempotencyKey: key, workspace: sub.workspace, prompt: sub.prompt, ...(sub.budget ? { budget: sub.budget } : {}), ...(sub.context ? { context: sub.context } : {}) })
    if (!s.ok) return fail(s.error.code, s.error.message)
    const reg = shadow.registerTask(fid, s.data.taskId); if (!reg.ok) return fail(reg.code, reg.message)
    if (!submissionsOf(fid).some((x) => x.submissionId === sub.submissionId && x.taskId)) appendLog(fid, 'submission_task', { submissionId: sub.submissionId, taskId: s.data.taskId })
    const pinned = pinSettings(s.data.taskId, rec); if (!pinned.ok) return fail(pinned.error.code, pinned.error.message)
    return ok({ taskId: s.data.taskId })
  }

  /**
   * NX-01A: a feature task that failed for a recoverable reason gets ONE linked recovery task: the same request (and budget) as its submission,
   * with the failure as Controller instructions, freshly executed, verified (N03 checks, independent review, Sentry) and only then accepted.
   * Its failed task stays in history; nothing is accepted or completed by this step. Returns a step result, or null to keep the failure.
   */
  async function recoverFailedTask(fid, rec, failedTaskId, failure) {
    if (!isFeature(rec) || !RECOVERABLE.has(failure.code)) return null
    const subs = submissionsOf(fid); const sub = subs.find((s) => s.taskId === failedTaskId)
    if (!sub) return null                                                               // a recovery task itself (or an unknown task): never recovered again
    const used = subs.filter((s) => s.recovery && s.recovery.failedTaskId !== failedTaskId).length
    if (!sub.recovery && used >= recoveryLimit) return null
    if (!sub.recovery) { const w = appendLog(fid, 'recovery_planned', { failedTaskId, code: failure.code }); if (!w.ok) return { stop: 'blocked', code: w.code, message: w.message } }
    if (typeof options.faultPoint === 'function') options.faultPoint('lifecycle:recovery-planned')
    const stored = sub.submissionId ? readSubmission(sub.submissionId) : null
    const prompt = (stored ? stored.prompt : rec.prompt) + '\n\n' + RECOVERY_NOTE + failure.code + ': ' + clip(failure.message, 300) + '\nDo the requested work again from the current workspace and verify it with the project\'s own tests.'
    const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-recover-' + failedTaskId.slice(3, 43), workspace: (stored && stored.workspace) || rec.workspace, prompt, ...(((stored && stored.budget) || rec.budget) ? { budget: (stored && stored.budget) || rec.budget } : {}), ...(((stored && stored.context) || rec.context) ? { context: (stored && stored.context) || rec.context } : {}) })
    if (!s.ok) return { stop: 'refused', code: s.error.code, message: s.error.message }
    const reg = shadow.registerTask(fid, s.data.taskId); if (!reg.ok) return { stop: 'blocked', code: reg.code, message: reg.message }
    const link = shadow.linkRecovery({ featureId: fid, failedTaskId, recoveryTaskId: s.data.taskId, cause: failure.code }); if (!link.ok) return { stop: 'blocked', code: link.code, message: link.message }
    if (!(submissionsOf(fid).find((x) => x.taskId === failedTaskId) || {}).recovery || !submissionsOf(fid).find((x) => x.taskId === failedTaskId).recovery.taskId) appendLog(fid, 'recovery_task', { failedTaskId, taskId: s.data.taskId })
    const pinned = pinSettings(s.data.taskId, rec); if (!pinned.ok) return { stop: 'blocked', code: pinned.error.code, message: pinned.error.message }
    return { progress: true }
  }

  async function step(fid, rec) {
    if (!ledger.view(fid).exists) { const r = verifier.registerFeature({ multiTask: rec.kind !== 'standalone', principal: { kind: 'controller' }, featureId: fid }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message } }
    const v = ledger.view(fid)
    if (closedFeature(fid, v)) return { stop: 'terminal' }
    if (rec.kind === 'standalone' && logHas(fid, 'standalone_completed')) return { stop: 'terminal' }
    if (isFeature(rec)) { const p = ensurePlan(fid, rec, true); if (!p.ok) return { stop: 'blocked', code: 'FEATURE_PLAN_UNREADABLE', message: 'the feature plan cannot be used: ' + p.problem } }
    // a submission recorded before a crash but never submitted: submit it now (idempotent by its key)
    const pending = submissionsOf(fid).find((s) => !s.taskId && !s.finalizeOnly && s.submissionId)
    if (pending) { const r = await submitSubmission(fid, rec, readSubmission(pending.submissionId)); return r.ok ? { progress: true } : { stop: 'refused', code: r.code, message: r.message } }
    // a pre-R2 lifecycle that never got its first task submitted (a crash between intake and submit): submit it exactly as before
    if (!submissionsOf(fid).length) {
      const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-first-' + fid.slice(3), workspace: rec.workspace, prompt: rec.prompt, ...(rec.budget ? { budget: rec.budget } : {}), ...(rec.context ? { context: rec.context } : {}) })
      if (!s.ok) return { stop: 'refused', code: s.error.code, message: s.error.message }
      shadow.registerTask(fid, s.data.taskId); return { progress: true }
    }
    // every submission's task, in order, through the same per-task lifecycle (N03, R3 repair, Sentry under the policy, completion)
    for (const taskId of submissionTasks(fid)) {
      const tr = await taskStep(fid, taskId, rec)
      if (!tr.done) { if (tr.stop === 'failed') { const rr = await recoverFailedTask(fid, rec, taskId, tr); if (rr) return rr } return tr }
      // NX-01A: an ACCEPTED recovery task resolves its failed task's completion blocker (the ledger re-checks the link and the acceptance)
      const sub = submissionsOf(fid).find((s) => s.recovery && s.recovery.taskId === taskId)
      if (sub && !ledger.view(fid).abandoned[sub.taskId]) {
        const r = shadow.supersedeByRecovery({ featureId: fid, failedTaskId: sub.taskId }); if (!r.ok) return { stop: 'blocked', code: r.code, message: r.message }
        appendLog(fid, 'recovery_superseded', { failedTaskId: sub.taskId, recoveryTaskId: taskId }); return { progress: true }
      }
    }
    const st = statusOf(fid); if (!st) return { stop: 'blocked', code: 'NO_FEATURE_STATUS', message: 'the feature has no status' }
    if (gateOf(fid)) { const res = acceptResidualByPolicy(fid, rec) || finishOpenAtLimit(fid, rec); if (res) return res; return { stop: 'waiting-operator' } }
    switch (st.state) {
      case 'needs-repair': {
        const repair = repairFor(fid, rec); const open = ledger.view(fid).repair.cycles.find((c) => c.status === 'open')
        if (open) {
          const rt = open.taskId ? taskOf(open.taskId) : null
          // a held task is released only by an authenticated operator through the existing hold resolution; the lifecycle then resumes (novaLifecycleResume)
          if (rt && rt.state === 'held') return { stop: 'held', code: 'REPAIR_TASK_HELD', message: 'the repair task of iteration ' + open.cycle + ' is held (' + clip(rt.hold && rt.hold.reason, 100) + '): inspect and resolve the hold (novaInspectHold / novaResolveHold), then resume' }
          // a cycle that already produced its candidate finishes its verification (no executor run, no second scan); otherwise settle recovers it (abandoned, never replayed)
          if (open.taskId && open.candidate && !(open.violations && open.violations.length)) { const out = await repair.resumeCycle({ featureId: fid }); return repairResult(out) }
        }
        // every actionable finding is STALE (a later revision may have fixed it): the feature goes to its final QA, whose accepted attempt carries an independent EVIDENCE-ONLY retest on the unchanged
        // head candidate; nothing is repaired, accepted or acknowledged by this step (a finding that still reproduces then follows the normal reopen-for-repair path, within its limits)
        if (!open && ledger.view(fid).completed) {
          const rp = repair.revalidationPlan({ featureId: fid })
          if (rp.ok && rp.wanted) {
            const vv = ledger.view(fid)
            if (!vv.owner) { const o = await shadow.createOwner({ featureId: fid, workspace: rec.workspace, api: api(), principal }); if (!o.ok) return { stop: 'blocked', code: o.code, message: o.message } }
            if (!vv.finalDone) { const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f) }
            const rv = await repair.revalidateEvidenceOnly({ featureId: fid })
            return rv.ok ? { progress: true } : stopFor(rv)
          }
          // an actionable finding of the FINAL QA arrives in a completed feature: reopen it (bounded by the repair limits; at a limit an operator decides) before any repair cycle
          const r = repair.reopenForRepair({ featureId: fid }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message }
        }
        const settled = await repair.settle({ featureId: fid })
        if (settled.ok && settled.data.steps.some((x) => x && x.stopped === 'revalidate')) return completeThroughGate(fid, rec)
        return repairResult(settled)
      }
      case 'tasks-in-progress': {
        const all = ledger.view(fid).tasks.filter((t) => !ledger.view(fid).abandoned[t.taskId])
        if (!all.every((t) => t.accepted && (taskOf(t.taskId) || {}).state === 'complete')) return { stop: 'blocked', code: 'TASKS_NOT_ACCEPTED', message: 'a task of the feature is neither accepted nor complete' }
        // R1: a standalone unit ends with its task (its verification was the adaptive policy's standalone profile); it has no feature QA
        if (rec.kind === 'standalone') {
          if (ledger.view(fid).blockingFindings.length) return { stop: 'waiting-operator', code: 'STANDALONE_FINDINGS_OPEN', message: 'the standalone task has Sentry findings that are neither resolved by a retest nor acknowledged' }
          const l = appendLog(fid, 'standalone_completed', { tasks: all.map((x) => x.taskId) }); return l.ok ? { stop: 'terminal' } : { stop: 'blocked', code: l.code, message: l.message }
        }
        // R2: a feature completes only through the completion gate: every required plan item verified on the head candidate (or it stays explicitly incomplete)
        return completeThroughGate(fid, rec)
      }
      case 'implementation-completed': {
        const o = await shadow.createOwner({ featureId: fid, workspace: rec.workspace, api: api(), principal }); if (!o.ok) return { stop: 'blocked', code: o.code, message: o.message }
        const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f)
      }
      case 'final-qa-pending': { const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f) }
      case 'final-qa-passed': {
        const blockers = verifier.acceptanceBlockers(fid)
        if (blockers.length && blockers.every((b) => /^findings-not-resolved-or-acknowledged/.test(b))) return { stop: 'waiting-operator' }
        const gate = completionGate(fid, 'accept'); if (gate && !gate.ok) return { stop: gate.code === 'FEATURE_DEFECTS_OPEN' ? 'waiting-operator' : 'blocked', code: gate.code, message: gate.message }
        const a = await shadow.acceptFeature({ featureId: fid, api: api(), principal })
        return a.ok ? { progress: true } : { stop: 'blocked', code: a.code, message: a.message }
      }
      case 'held': { const r = await shadow.recover(fid); return signature(fid) !== lastSig.get(fid) ? { progress: true } : { stop: 'held', code: 'FEATURE_HELD', message: (st.reasons || []).join(', ') } }
      case 'accepted': case 'rejected': return { stop: 'terminal' }
      default: return { stop: 'blocked', code: 'UNHANDLED_STATE', message: String(st.state) }
    }
  }
  const lastSig = new Map()

  /** The findings left as known residuals (never resolved, never acknowledged), as status/result report them. */
  function residualFindingsOf(v) {
    const keys = [...new Set((v.residuals || []).flatMap((r) => r.findingKeys))]
    return keys.map((k) => v.findings[k]).filter(Boolean).map((f) => { const l = (f.locations || [])[0]; return { key: f.key, severity: f.severity || null, category: f.category || null, title: clip(f.title || f.message, 300), location: l ? clip(l.path, 200) + (Number.isInteger(l.line) ? ':' + l.line : '') : null, state: f.state, acceptedBy: 'policy' } })
  }
  /**
   * When the Sentry repair limits are used up and every required plan item is verified (deterministic checks and the independent review passed), a gate that holds
   * only minor findings does not wait for the operator: the Controller records them as known residuals under the configured policy and the feature goes on to its
   * acceptance. Anything above the policy, sensitive, of unknown severity, or a non-limit escalation still waits. Returns a step result, or null to wait.
   */
  function acceptResidualByPolicy(fid, rec) {
    if (residualUpTo === 'none' || !isFeature(rec)) return null
    const v = ledger.view(fid); const ex = limitsExhausted(v); if (!ex) return null
    const esc = ex.esc
    const open = Object.values(v.findings).filter((f) => !f.residual && !['resolved-by-retest', 'acknowledged'].includes(f.state) && v.blockingFindings.some((k) => (typeof k === 'string' ? k : k.key) === f.key))
    if (open.some((f) => !residualEligible(f, residualUpTo))) return null
    const g = completionGate(fid, v.completed ? 'accept' : 'complete')
    if (!g || !(g.ok || g.code === 'FEATURE_DEFECTS_OPEN')) return null
    if (!open.length && !esc.length) return null
    const reason = 'repair limits used up; ' + open.length + ' remaining finding(s) at or below "' + residualUpTo + '" accepted as known residuals by policy (repair.acceptResidualUpTo)'
    const r = verifier.acceptResidual({ featureId: fid, authority: { kind: 'controller' }, upTo: residualUpTo, findingKeys: open.map((f) => f.key), escalationIndexes: esc.map((e) => e.index), reason })
    if (!r.ok) { logFn({ event: 'nova-lifecycle-residual-refused', featureId: fid, code: r.code }); return null }
    appendLog(fid, 'residual_accepted_by_policy', { upTo: residualUpTo, actor: { operatorId: 'controller', via: 'policy' }, reason, findings: open.slice(0, 64).map((f) => ({ key: f.key, severity: f.severity || null, title: clip(f.title || f.message, 200) })), escalations: esc.map((e) => ({ index: e.index, code: e.code })) })
    return { progress: true }
  }

  /** The repair limits are used up: no repair cycle is open, every open escalation is a repair limit, and the limits are spent. */
  function limitsExhausted(v) {
    if (!v.exists || v.health !== 'ok' || v.featureAccepted || v.featureRejected) return null
    if (!v.repair.cycles.length || v.repair.cycles.some((c) => c.status === 'open') || v.unresolvedEffects.length) return null
    const esc = v.escalations.filter((e) => !e.resolved)
    if (esc.some((e) => !RESIDUAL_ESCALATIONS.includes(e.code))) return null
    const lim = v.repair.limits
    const exhausted = esc.length > 0 || Boolean(lim && (v.repair.cycles.length >= lim.maxCycles || v.repair.scans + 3 > lim.maxScans))
    return exhausted ? { esc } : null
  }
  /**
   * Owner decision 2026-12-04: at the repair limits, findings the residual policy does not accept do not hold the feature for an operator: it finishes
   * "with open issues" (what was done, what is still to do, a follow-up request that starts a second run). Nothing is accepted, resolved or acknowledged.
   * Only Sentry repair limits qualify; any other escalation (an inconclusive retest, a ledger problem) still waits for the operator.
   */
  function finishOpenAtLimit(fid, rec) {
    if (onLimit !== 'finish-open' || !isFeature(rec) || finishedOpenOf(fid)) return null
    const v = ledger.view(fid); const ex = limitsExhausted(v); if (!ex) return null
    const open = v.blockingFindings.map((k) => (typeof k === 'string' ? k : k.key)).sort()
    if (!open.length && !ex.esc.length) return null
    const g = completionGate(fid, v.completed ? 'accept' : 'complete'); const planVerified = Boolean(g && (g.ok || g.code === 'FEATURE_DEFECTS_OPEN'))
    const reason = 'the Sentry repair limits are used up; ' + open.length + ' open finding(s) are listed as still to do (repair.onLimit = finish-open)'
    const w = appendLog(fid, 'feature_finished_open', { gateId: null, actor: { operatorId: 'controller', via: 'policy' }, cause: 'SENTRY_REPAIR_LIMITS', planVerified, reason, openFindings: open.slice(0, 64), escalations: ex.esc.map((e) => ({ index: e.index, code: e.code })), skipped: [] })
    if (!w.ok) { logFn({ event: 'nova-lifecycle-error', featureId: fid, error: 'finish-open record failed: ' + w.code }); return null }
    return { stop: 'terminal' }
  }

  /**
   * Owner decision 2026-12-03: when something cannot be done (the N03 repairs are used up or make no progress, or the task budget ran out), the feature
   * does not end in an error or loop: it finishes "with open issues", and the final message lists exactly what was skipped and why. This is never an
   * acceptance: nothing is accepted into the feature, and every open defect stays open (a follow-up request can pick them up).
   */
  function finishUnfinishable(fid, r) {
    if (finishedOpenOf(fid)) return
    const skipped = []
    for (const taskId of submissionTasks(fid)) {
      const d = typeof core.nova.n03OpenDefects === 'function' ? core.nova.n03OpenDefects(taskId) : null
      const def = d && d.ok ? d.data : null
      if (!def) continue
      for (const c of def.failedChecks) skipped.push({ source: 'check', title: 'The ' + clip(c.checkId, 48) + ' check still fails' + (c.exitCode !== null && c.exitCode !== undefined ? ' (exit code ' + c.exitCode + ')' : '') + (c.reason ? ': ' + clip(c.reason, 120) : ''), location: null, severity: 'high' })
      for (const f of def.findings) skipped.push({ source: 'review', title: clip(f.message, 300), location: f.path || null, severity: f.severity || null })
    }
    const open = ledger.view(fid).blockingFindings.map((k) => (typeof k === 'string' ? k : k.key))
    const w = appendLog(fid, 'feature_finished_open', { gateId: null, actor: { operatorId: 'controller', via: 'controller' }, cause: r.code, reason: clip(r.message, 300), openFindings: open.slice(0, 64), skipped: skipped.slice(0, 32) })
    if (!w.ok) logFn({ event: 'nova-lifecycle-error', featureId: fid, error: 'finish-open record failed: ' + w.code })
  }

  async function advance(fid) {
    const rec = readIntake(fid); if (!rec) return
    for (let i = 0; i < maxSteps && !closed; i += 1) {
      if (typeof options.beforeStep === 'function') await options.beforeStep(fid, i)   // composition hook (the development demo paces the steps so a person can watch them)
      const before = signature(fid); lastSig.set(fid, before)
      let r; try { r = await step(fid, rec) } catch (error) { note(fid, 'driver', 'failed', 'DRIVER_EXCEPTION', String(error && error.message || error)); logFn({ event: 'nova-lifecycle-error', featureId: fid, error: String(error && error.message || error) }); return }
      if (r.stop) { if (r.stop !== 'terminal') note(fid, 'driver', r.stop, r.code, r.message); if (unfinishable(r)) finishUnfinishable(fid, r); return }
      if (!r.progress) return
      if (signature(fid) === before && ledger.view(fid).exists && i > 0) { note(fid, 'driver', 'blocked', 'NO_PROGRESS', 'a step completed without changing any authoritative state'); return }
    }
  }
  function kick(fid) {
    if (closed) return Promise.resolve()
    if (flights.has(fid)) { again.add(fid); return flights.get(fid) }
    const p = advance(fid).catch(() => {}).finally(() => { flights.delete(fid); if (again.delete(fid) && !closed) void kick(fid) })
    flights.set(fid, p); return p
  }

  // ── operator gate ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function gateOf(fid) {
    const v = ledger.view(fid); if (!v.exists || closedFeature(fid, v)) return null
    const st = statusOf(fid); if (!st) return null
    const escalations = v.escalations.filter((e) => !e.resolved)
    const finalQa = st.state === 'final-qa-passed'
    // R1: a standalone unit has no final QA; once its tasks are accepted and complete, its open findings need the same operator decision before it can end
    const standaloneEnd = st.state === 'tasks-in-progress' && (readIntake(fid) || {}).kind === 'standalone' && !logHas(fid, 'standalone_completed')
      && v.tasks.filter((t) => !v.abandoned[t.taskId]).every((t) => t.accepted && (taskOf(t.taskId) || {}).state === 'complete')
    // a feature whose plan is otherwise complete waits for the same decision BEFORE its final verification: no known blocking defect enters the final QA undecided
    const g0 = st.state === 'tasks-in-progress' && v.blockingFindings.length ? completionGate(fid, 'complete') : null
    const defectsOnly = Boolean(g0 && !g0.ok && g0.code === 'FEATURE_DEFECTS_OPEN')
    const findings = defectsOnly ? g0.details.defects.slice().sort() : finalQa || standaloneEnd ? v.blockingFindings.map((k) => (typeof k === 'string' ? k : k.key)).sort() : []
    if (!findings.length && !escalations.length) return null
    const finalAttempt = Object.values(v.attempts).find((a) => a.positionKind === 'feature-final')
    const gateId = 'gate_' + sha256(canonical({ f: fid, seq: v.seq, a: finalAttempt && finalAttempt.key, findings, esc: escalations.map((e) => e.index) })).slice(0, 32)
    const createdAt = lastAt(fid)
    return { featureId: fid, gateId, revision: String(v.seq), createdAt, expiresAt: new Date(Date.parse(createdAt) + gateTtlMs).toISOString(), attemptKey: finalAttempt ? finalAttempt.key : null, kind: findings.length ? 'findings' : 'escalation', findingKeys: findings, escalations: escalations.map((e) => ({ index: e.index, code: e.code, reason: e.reason, findingKeys: e.findingKeys })), allowed: { finding: ['acknowledge', 'keep-open'], escalation: ['resolve-escalation'], feature: ['reject-feature'] }, verdicts: ACK_VERDICTS, minReason: MIN_ACK_REASON, maxReason: MAX_REASON }
  }
  const actorOf = (p) => ({ operatorId: 'op_' + String(p && (p.principalId || p.kind) || 'owner').replace(/[^A-Za-z0-9]+/g, '_').slice(0, 30), via: p && p.via || 'unknown' })

  function excerptsOf(fid, f) {
    const v = ledger.view(fid); const attempt = v.attempts[f.attemptKey]; const out = []
    if (!attempt || !attempt.candidate) return out
    let open; try { open = candidates.open(attempt.candidate) } catch { return out }
    for (const l of (f.locations || []).slice(0, 4)) {
      const rel = String(l.path || '').replace(/^\.\//, ''); const e = (open.manifest.entries || []).find((x) => !x.deleted && x.path === rel && x.blob)
      if (!e) { out.push({ path: rel, line: l.line || null, available: false }); continue }
      let text; try { text = open.readBlob(e.blob).toString('utf8') } catch { out.push({ path: rel, line: l.line || null, available: false }); continue }
      const lines = text.split('\n'); const at = Number.isInteger(l.line) && l.line >= 1 ? l.line : 1; const from = Math.max(1, at - 4); const to = Math.min(lines.length, at + 4)
      out.push({ path: rel, line: l.line || null, from, to, available: true, lines: lines.slice(from - 1, to).map((t, i) => ({ n: from + i, text: clip(t, 240), hit: from + i === l.line })) })
    }
    return out
  }
  function findingView(fid, key, withSource) {
    const v = ledger.view(fid); const f = v.findings[key]; if (!f) return null
    const attempt = v.attempts[f.attemptKey]
    return { key, findingId: f.findingId, runId: f.runId, title: clip(f.title, 200), severity: f.severity, confidence: f.confidence, category: f.category, agent: f.sourceAgentStackId, locations: (f.locations || []).slice(0, 6), evidenceIds: (f.evidenceIds || []).slice(0, 12), description: clip(f.description, 800), expectedBehavior: clip(f.expectedBehavior, 400), actualBehavior: clip(f.actualBehavior, 400), reproductionSteps: (f.reproductionSteps || []).slice(0, 8).map((x) => clip(x, 240)), rootCause: f.rootCause ? clip(f.rootCause, 400) : null, recommendedFix: f.recommendedFix ? clip(f.recommendedFix, 400) : null, state: f.state, triage: f.triage ? { class: f.triage.class, reasons: f.triage.reasons, duplicateOf: f.triage.duplicateOf } : null, retest: f.retest ? { verdict: f.retest.verdict, revisionId: f.retest.revisionId } : null, acknowledged: f.acknowledged ? { operatorId: f.acknowledged.operatorId, reason: f.acknowledged.reason } : null, revisionId: f.revisionId || (attempt && attempt.revisionId) || null, attemptKey: f.attemptKey, candidate: attempt && attempt.candidate ? { candidateId: attempt.candidate.candidateId, snapshotDigest: attempt.candidate.snapshotDigest } : null, ...(withSource ? { source: excerptsOf(fid, f) } : {}) }
  }

  // ── public commands ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const featureIdFor = (p, key) => 'ft_' + sha256('nova-lifecycle|' + (p && p.principalId || p && p.kind || 'owner') + '|' + key).slice(0, 24)

  async function start({ idempotencyKey, workspace, prompt, budget, actor, conversationId, workKind, context }) {
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) return fail('USAGE', 'idempotencyKey must be 1-100 characters of [A-Za-z0-9._:-].')
    if (typeof workspace !== 'string' || !workspace.trim() || workspace.length > 1024) return fail('USAGE', 'workspace is required.')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return fail('USAGE', 'prompt is required (at most ' + MAX_PROMPT + ' characters).')
    if (conversationId !== undefined && conversationId !== null && (typeof conversationId !== 'string' || !CONVERSATION.test(conversationId))) return fail('USAGE', 'conversationId must be 1-200 characters of [A-Za-z0-9._:-].')
    if (workKind !== undefined && workKind !== null && !['feature', 'standalone', 'continue', 'finalize'].includes(workKind)) return fail('USAGE', 'workKind must be feature, standalone, continue or finalize.')
    // Conversation Continuity: a Controller-built brief of the earlier turns travels with the submission (validated; never from IPC clients)
    const checked = Brief.validateBrief(context); if (!checked.ok) return fail('USAGE', 'context is not a valid conversation brief (' + checked.reason + ').')
    if (checked.brief && checked.brief.workspace !== workspace) return fail('USAGE', 'the conversation brief belongs to another workspace.')
    const contextDigest = checked.brief ? checked.brief.digest : null
    const carried = checked.brief ? { context: checked.brief, contextDigest } : {}
    const conv = conversationId || null
    const promptDigest = sha256(prompt)   // of the submission as sent (idempotency)
    const taskPrompt = Classification.taskTextOf(prompt)   // a leading directive (/feature, /standalone, /continue, /finalize) is for the Controller, not the worker
    // an identical repeated request is the same submission (and a pre-R2 lifecycle keeps its old identity)
    const subId = submissionIdFor(actor, idempotencyKey)
    const knownSub = readSubmission(subId)
    if (knownSub) {
      if (knownSub.promptDigest !== promptDigest || knownSub.workspace !== workspace || (knownSub.contextDigest || null) !== contextDigest) return fail('IDEMPOTENCY_CONFLICT', 'this idempotency key was used for a different task.')
      if (!flights.has(knownSub.featureId)) void kick(knownSub.featureId)
      const sub = submissionsOf(knownSub.featureId).find((x) => x.submissionId === subId)
      return ok({ featureId: knownSub.featureId, taskId: sub && sub.taskId || null, submissionId: subId, replayed: true, ...status(knownSub.featureId).data })
    }
    const legacyFid = featureIdFor(actor, idempotencyKey); const legacy = readIntake(legacyFid)
    if (legacy && !legacy.kind) {
      if (legacy.promptDigest !== promptDigest || legacy.workspace !== workspace) return fail('IDEMPOTENCY_CONFLICT', 'this idempotency key was used for a different task.')
      if (!flights.has(legacyFid)) void kick(legacyFid)
      return ok({ featureId: legacyFid, replayed: true, ...status(legacyFid).data })
    }
    // R1: the Controller classifies the submission (standalone / feature / subsequent) from the request and its own record of the open features
    const classification = Classification.classify({ prompt, conversationId: conv, workspace, openFeatures: openFeatures(), explicit: workKind || null })
    const summary = { version: classification.version, digest: classification.digest, kind: classification.kind, certainty: classification.certainty, reasons: classification.reasons.slice(0, 8) }
    if (classification.kind === 'subsequent') {
      const fid = classification.featureId; const rec = readIntake(fid)
      if (!rec) return fail('LIFECYCLE_STORE_FAILED', 'the open feature has no intake')
      if (!classification.finalizeOnly) {
        const plan = ensurePlan(fid, rec); if (!plan.ok) return fail('FEATURE_PLAN_UNREADABLE', 'the feature plan cannot be used: ' + plan.problem, { featureId: fid })
        const next = Plan.nextVersion(plan, { submissionId: subId, prompt: taskPrompt, scope: plan.scope || scopeOf(rec) }); if (!next.ok) return fail(next.code, next.message, { featureId: fid })
      }
      const sub = { schema: SUBMISSION_SCHEMA, submissionId: subId, featureId: fid, keyHash: sha256(idempotencyKey), workspace, prompt: taskPrompt, promptDigest, conversationId: conv, ...carried, ...(budget ? { budget } : {}), classification: summary, finalize: classification.finalize, finalizeOnly: classification.finalizeOnly, createdAt: now() }
      let wrote; try { wrote = writeSubmission(sub) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the submission could not be recorded: ' + clip(error && error.message, 120)) }
      if (!wrote) return start({ idempotencyKey, workspace, prompt, budget, actor, conversationId, workKind, context })
      appendLog(fid, 'submission_added', { submissionId: subId, promptDigest, finalize: classification.finalize, finalizeOnly: classification.finalizeOnly, classification: summary })
      if (!classification.finalizeOnly) { const p = ensurePlan(fid, rec, true); if (!p.ok) return fail('FEATURE_PLAN_UNREADABLE', 'the feature plan cannot be used: ' + p.problem, { featureId: fid }) }
      if (classification.finalizeOnly) { void kick(fid); return ok({ featureId: fid, taskId: null, submissionId: subId, kind: 'subsequent', finalizeOnly: true, replayed: false }) }
      const s = await submitSubmission(fid, rec, sub)
      if (!s.ok) { note(fid, 'start', 'refused', s.code, s.message); return fail(s.code, s.message, { featureId: fid }) }
      void kick(fid)
      return ok({ featureId: fid, taskId: s.data.taskId, submissionId: subId, kind: 'subsequent', replayed: false })
    }
    const fid = legacyFid
    // THE settings snapshot: taken once, before anything is routed. An assignment or Sentry agent that cannot run now refuses the start with its
    // reason; nothing is substituted and no agent is dropped. (A subsequent task runs under the snapshot of its feature.)
    let settings = null
    if (options.settings) {
      let problems
      try { settings = await options.settings.snapshot(); problems = await options.settings.problems(settings) } catch (error) { problems = [clip(error && error.message, 200) || 'the model settings cannot be read'] }
      if (problems.length) return fail('MODEL_SETTINGS_INVALID', 'Nexus Nova cannot start with the current settings (Settings, Model Registry): ' + problems.slice(0, 3).join('; ') + (problems.length > 3 ? ' (and ' + (problems.length - 3) + ' more)' : ''), { problems: problems.slice(0, 12) })
    }
    const kind = classification.kind === 'standalone' ? 'standalone' : 'feature'
    const rec = { schema: SCHEMA, featureId: fid, principalId: actor && actor.principalId || 'local-owner', keyHash: sha256(idempotencyKey), workspace, prompt: taskPrompt, promptDigest, ...carried, checks, ...(budget ? { budget } : {}), ...(settings ? { settings } : {}), kind, conversationId: conv, classification: summary, ...(kind === 'feature' ? { plan: classification.plan } : {}), createdAt: now() }
    if (kind === 'feature') { const first = Plan.nextVersion(Plan.empty(), { submissionId: subId, prompt: taskPrompt, scope: scopeOf(rec) }); if (!first.ok) return fail(first.code, first.message) }
    let wrote; try { wrote = writeIntake(rec) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the lifecycle intake could not be written: ' + clip(error && error.message, 120)) }
    if (!wrote) return start({ idempotencyKey, workspace, prompt, budget, actor, conversationId, workKind, context })
    const sub = { schema: SUBMISSION_SCHEMA, submissionId: subId, featureId: fid, keyHash: rec.keyHash, workspace, prompt: taskPrompt, promptDigest, conversationId: conv, ...carried, ...(budget ? { budget } : {}), classification: summary, finalize: classification.finalize, finalizeOnly: false, first: true, createdAt: rec.createdAt }
    try { writeSubmission(sub) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the submission could not be recorded: ' + clip(error && error.message, 120)) }
    appendLog(fid, 'lifecycle_started', { keyHash: rec.keyHash, promptDigest, workspace: path.basename(workspace), kind, classification: summary })
    appendLog(fid, 'submission_added', { submissionId: subId, promptDigest, finalize: classification.finalize, finalizeOnly: false, first: true, classification: summary })
    if (kind === 'feature') { const p = ensurePlan(fid, rec, true); if (!p.ok) return fail('FEATURE_PLAN_UNREADABLE', 'the feature plan cannot be used: ' + p.problem, { featureId: fid }) }
    // register the unit (a feature is multi-task; a standalone unit is the adaptive policy's standalone position) and submit the first task NOW
    const reg = verifier.registerFeature({ multiTask: kind === 'feature', principal: { kind: 'controller' }, featureId: fid }); if (!reg.ok) { note(fid, 'start', 'blocked', reg.code, reg.message); return fail(reg.code, reg.message) }
    const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-first-' + fid.slice(3), workspace, prompt: taskPrompt, ...(budget ? { budget } : {}), ...(checked.brief ? { context: checked.brief } : {}) })
    if (!s.ok) { note(fid, 'start', 'refused', s.error.code, s.error.message); return fail(s.error.code, s.error.message, { featureId: fid }) }
    shadow.registerTask(fid, s.data.taskId)
    if (!submissionsOf(fid).some((x) => x.submissionId === subId && x.taskId)) appendLog(fid, 'submission_task', { submissionId: subId, taskId: s.data.taskId, first: true })
    const pinned = pinSettings(s.data.taskId, rec)
    if (!pinned.ok) { note(fid, 'start', 'refused', pinned.error.code, pinned.error.message); return fail(pinned.error.code, pinned.error.message, { featureId: fid }) }
    void kick(fid)
    return ok({ featureId: fid, taskId: s.data.taskId, submissionId: subId, kind, replayed: false })
  }

  function status(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    const rec = readIntake(fid); if (!rec) return fail('NOT_FOUND', 'no such lifecycle.')
    const v = ledger.view(fid); const st = v.exists ? statusOf(fid) : null; const log = readLog(fid)
    const lastNote = log.ok ? [...log.records].reverse().find((r) => r.type === 'driver_note') : null
    const gate = v.exists ? gateOf(fid) : null
    const taskIds = v.exists ? featureTasks(fid) : []
    const standaloneDone = rec.kind === 'standalone' && log.ok && log.records.some((r) => r.type === 'standalone_completed')
    let phase
    const finished = finishedOpenOf(fid)
    if (v.featureAccepted || standaloneDone) phase = 'accepted'; else if (v.featureRejected) phase = 'rejected'; else if (finished) phase = 'finished-open'
    else if (!log.ok || (v.exists && v.health !== 'ok')) phase = 'integrity-error'
    else if (gate) phase = 'waiting-operator'
    else if (flights.has(fid)) phase = 'running'
    else if (lastNote && ['failed', 'refused'].includes(lastNote.outcome)) phase = 'failed'
    else if (lastNote && lastNote.outcome === 'held') phase = 'held'
    else if (lastNote && lastNote.outcome === 'blocked') phase = 'blocked'
    else if (lastNote && lastNote.outcome === 'feature-open') phase = 'task-accepted'
    else if (st && st.state === 'held') phase = 'held'
    else phase = 'idle'
    // R2: task completion and feature completion are DISTINCT states
    const featurePhase = rec.kind === 'standalone' ? (finished ? 'finished-open' : 'none') : v.featureAccepted ? 'accepted' : v.featureRejected ? 'rejected' : finished ? 'finished-open' : !v.exists ? 'open' : !v.completed ? 'open' : v.finalDone ? 'final-qa-passed' : 'final-qa'
    const lastFailed = lastNote && ['failed', 'refused'].includes(lastNote.outcome)
    const submissions = submissionsOf(fid).map((s, i, arr) => {
      const eff = (s.recovery && s.recovery.taskId) || s.taskId   // NX-01A: the recovery task carries a failed submission
      const tv = eff ? taskOf(eff) : null
      const accepted = Boolean(eff && v.exists && v.tasks.some((x) => x.taskId === eff && x.accepted) && tv && tv.state === 'complete')
      const taskPhase = !s.taskId ? (s.finalizeOnly ? 'finalization' : 'pending') : accepted ? 'accepted' : !tv ? 'unknown' : tv.state === 'held' ? 'held' : tv.state === 'repair_pending' ? (lastFailed ? 'failed' : 'n03-repair') : ['prepared', 'executing', 'candidate_frozen'].includes(tv.state) ? 'running' : 'verifying'
      const last = i === arr.length - 1
      const own = taskPhase === 'accepted' || taskPhase === 'finalization'
        ? (rec.kind === 'standalone' ? (standaloneDone ? 'accepted' : v.featureRejected ? 'rejected' : phase === 'waiting-operator' ? phase : 'running') : v.featureAccepted ? 'accepted' : v.featureRejected ? 'rejected' : (featurePhase === 'open' ? (s.finalizeOnly || (last && phase === 'waiting-operator') ? phase : 'task-accepted') : (last ? phase : 'task-accepted')))
        // the LAST submission of a feature whose lifecycle stopped as failed (e.g. NO_WORKSPACE_CHANGE leaves the task executing) is failed, not running: a chat would stay busy for ever
        : taskPhase === 'failed' || (last && phase === 'failed') ? 'failed' : taskPhase === 'held' ? 'held' : (phase === 'idle' ? 'running' : ['running', 'blocked', 'waiting-operator', 'integrity-error'].includes(phase) ? phase : 'running')
      return { submissionId: s.submissionId, taskId: s.taskId, finalize: s.finalize, finalizeOnly: s.finalizeOnly, taskPhase, phase: finished && !['accepted', 'task-accepted'].includes(own) ? 'finished-open' : own, ...(s.recovery ? { recovery: { failedTaskId: s.recovery.failedTaskId, cause: s.recovery.code, taskId: s.recovery.taskId, resolved: Boolean(v.exists && v.abandoned[s.recovery.failedTaskId]) } } : {}) }
    })
    // the explicit completion state of a feature: what is required, what is verified and by what evidence, and why it is not complete
    let completion = null
    if (isFeature(rec) && v.exists) {
      const g = completionGate(fid, v.completed ? 'accept' : 'complete'); const ev = g && g.details && g.details.evaluation; const idle = Date.parse(now()) - Date.parse(lastActivityOf(fid))
      completion = { eligible: Boolean(g && g.ok), code: g && !g.ok ? g.code : null, message: g && !g.ok ? g.message : null, scope: g && g.details ? g.details.scope || null : null, planVersion: ev ? ev.planVersion : null, planDigest: ev ? ev.planDigest : null, counts: ev ? ev.counts : null, dormant: !v.completed && !v.featureAccepted && !v.featureRejected && idle >= featureIdleTtlMs, items: ev ? ev.items : [], assessments: assessmentsOf(fid).map((a) => ({ n: a.n, taskId: a.taskId, outcome: a.done && a.done.outcome })) }
    }
    const residualFindings = v.exists ? residualFindingsOf(v) : []
    const acceptance = v.featureAccepted ? (residualFindings.length ? 'accepted-with-residual-findings' : 'accepted') : null
    return ok({ featureId: fid, completion, phase, acceptance, residualFindings, kind: rec.kind || 'feature', conversationId: rec.conversationId || null, classification: rec.classification || null, plan: rec.plan ? { items: rec.plan.items.length, openEnded: rec.plan.openEnded } : null, featurePhase, submissions, driverActive: flights.has(fid), reason: lastNote ? { step: lastNote.step, outcome: lastNote.outcome, code: lastNote.code, message: lastNote.message, at: lastNote.at } : null, feature: st ? { state: st.state, reasons: st.reasons, findings: st.findings, repair: st.repair, retests: st.retests, acceptedFeature: st.acceptedFeature } : null, taskIds, gate: gate ? { gateId: gate.gateId, kind: gate.kind, expiresAt: gate.expiresAt } : null, decision: v.featureAccepted ? { outcome: 'accepted', authority: v.featureAccepted.authority, finalTreeDigest: v.featureAccepted.finalTreeDigest } : v.featureRejected ? { outcome: 'refused', authority: v.featureRejected.authority, reason: v.featureRejected.reason } : finished ? { outcome: 'finished-open', authority: finished.gateId === null ? { kind: 'controller' } : { kind: 'operator', operatorId: finished.actor && finished.actor.operatorId }, cause: finished.cause || null, planVerified: finished.planVerified === true, skipped: finished.skipped || [], reason: finished.reason, at: finished.at, openFindings: finished.openFindings } : null })
  }

  function gate(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const g = gateOf(fid); if (!g) return ok({ featureId: fid, pending: false })
    return ok({ pending: true, ...g, expired: Date.parse(g.expiresAt) < Date.parse(now()), findings: g.findingKeys.map((k) => findingView(fid, k, true)) })
  }

  function findings(fid, key) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid) || !ledger.view(fid).exists) return fail('NOT_FOUND', 'no such lifecycle.')
    if (key !== undefined) { if (typeof key !== 'string') return fail('USAGE', 'findingKey must be a string.'); const f = findingView(fid, key, true); return f ? ok({ featureId: fid, findings: [f] }) : fail('NOT_FOUND', 'no such finding.') }
    return ok({ featureId: fid, findings: Object.keys(ledger.view(fid).findings).sort().map((k) => findingView(fid, k, false)) })
  }

  function decide({ featureId: fid, gateId, idempotencyKey, decisions, actor }) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) return fail('USAGE', 'idempotencyKey must be 1-100 characters of [A-Za-z0-9._:-].')
    if (typeof gateId !== 'string' || !/^gate_[0-9a-f]{32}$/.test(gateId)) return fail('USAGE', 'gateId is required.')
    if (!Array.isArray(decisions) || decisions.length < 1 || decisions.length > 64) return fail('USAGE', 'decisions must list 1-64 decisions.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const log = readLog(fid); if (!log.ok) return fail('LIFECYCLE_LOG_' + String(log.health).toUpperCase(), 'the lifecycle log is ' + log.health)
    const payloadDigest = sha256(canonical({ gateId, decisions }))
    const prior = log.records.find((r) => r.type === 'operator_decision' && r.idempotencyKey === idempotencyKey && r.actor.operatorId === actor.operatorId)
    if (prior) return prior.payloadDigest === payloadDigest ? ok({ ...prior.receipt, replayed: true }) : fail('IDEMPOTENCY_CONFLICT', 'this idempotency key was used for a different decision.')
    const g = gateOf(fid)
    if (!g) return fail('NO_PENDING_GATE', 'there is no pending operator decision for this feature.')
    if (g.gateId !== gateId) return fail('GATE_STALE', 'the gate changed since it was shown; reload it and decide again.', { current: g.gateId })
    if (Date.parse(g.expiresAt) < Date.parse(now())) return fail('GATE_EXPIRED', 'the gate expired at ' + g.expiresAt + '; it must be reviewed again before any decision.')
    // strict validation of EVERYTHING before anything is applied
    const seenF = new Set(); const seenE = new Set(); const plan = { ack: [], keep: [], esc: [], reject: null }
    for (const d of decisions) {
      if (!d || typeof d !== 'object' || Array.isArray(d)) return fail('USAGE', 'a decision must be an object.')
      const reason = typeof d.reason === 'string' ? d.reason.trim() : ''
      if (d.decision === 'acknowledge' || d.decision === 'keep-open') {
        if (typeof d.findingKey !== 'string' || !g.findingKeys.includes(d.findingKey)) return fail('FINDING_NOT_IN_GATE', 'finding ' + clip(d.findingKey, 80) + ' is not blocking in the current gate.')
        if (seenF.has(d.findingKey)) return fail('DUPLICATE_DECISION', 'finding ' + clip(d.findingKey, 80) + ' is decided twice.'); seenF.add(d.findingKey)
        if (d.decision === 'acknowledge') {
          if (!ACK_VERDICTS.includes(d.verdict)) return fail('USAGE', 'an acknowledgement needs a verdict from: ' + ACK_VERDICTS.join(', ') + '.')
          if (reason.length < MIN_ACK_REASON || reason.length > MAX_REASON) return fail('USAGE', 'the justification must be ' + MIN_ACK_REASON + '-' + MAX_REASON + ' characters.')
          plan.ack.push({ findingKey: d.findingKey, verdict: d.verdict, reason })
        } else plan.keep.push({ findingKey: d.findingKey, reason: clip(reason, MAX_REASON) })
      } else if (d.decision === 'resolve-escalation') {
        const e = g.escalations.find((x) => x.index === d.escalationIndex); if (!e) return fail('ESCALATION_NOT_IN_GATE', 'escalation ' + clip(d.escalationIndex, 20) + ' is not open in the current gate.')
        if (seenE.has(e.index)) return fail('DUPLICATE_DECISION', 'escalation ' + e.index + ' is decided twice.'); seenE.add(e.index)
        if (![0, 1].includes(d.grantCycles)) return fail('USAGE', 'grantCycles must be 0 or 1.')
        if (reason.length < 20 || reason.length > MAX_REASON) return fail('USAGE', 'the justification must be 20-' + MAX_REASON + ' characters.')
        plan.esc.push({ index: e.index, grantCycles: d.grantCycles, reason })
      } else if (d.decision === 'reject-feature') {
        if (plan.reject) return fail('DUPLICATE_DECISION', 'the feature is rejected twice.')
        if (reason.length < 20 || reason.length > MAX_REASON) return fail('USAGE', 'the justification must be 20-' + MAX_REASON + ' characters.')
        plan.reject = { reason }
      } else return fail('USAGE', 'unknown decision ' + clip(d.decision, 40) + '.')
    }
    const principalOp = { kind: 'operator', operatorId: actor.operatorId }; const results = []
    for (const a of plan.ack) { const r = verifier.acknowledge({ featureId: fid, findingKey: a.findingKey, principal: principalOp, reason: ('[' + a.verdict + '] ' + a.reason + ' | gate:' + gateId).slice(0, MAX_REASON) }); results.push({ decision: 'acknowledge', findingKey: a.findingKey, verdict: a.verdict, ok: r.ok, code: r.ok ? null : r.code }) }
    for (const k of plan.keep) results.push({ decision: 'keep-open', findingKey: k.findingKey, ok: true })
    for (const e of plan.esc) { const r = verifier.resolveEscalation({ featureId: fid, index: e.index, principal: principalOp, grantCycles: e.grantCycles, reason: e.reason + ' | gate:' + gateId }); results.push({ decision: 'resolve-escalation', escalationIndex: e.index, grantCycles: e.grantCycles, ok: r.ok, code: r.ok ? null : r.code }) }
    if (plan.reject) { const r = verifier.rejectFeature({ featureId: fid, authority: principalOp, reason: plan.reject.reason + ' | gate:' + gateId }); results.push({ decision: 'reject-feature', ok: r.ok, code: r.ok ? null : r.code }) }
    // no further repair cycle for an escalation (and no rejection): the feature ends here, finished with its open findings listed as still to do
    const finish = !plan.reject && plan.esc.some((e) => e.grantCycles === 0) && !plan.esc.some((e) => e.grantCycles > 0) && results.every((r) => r.ok)
    if (finish) results.push({ decision: 'finish-open', ok: true })
    const receipt = { receiptId: 'rcpt_' + sha256(canonical({ fid, idempotencyKey, payloadDigest })).slice(0, 24), featureId: fid, gateId, revisionAtGate: g.revision, actor, at: now(), results, appliedAll: results.every((r) => r.ok) }
    const logged = appendLog(fid, 'operator_decision', { idempotencyKey, payloadDigest, gateId, actor, receipt })
    if (!logged.ok) return fail(logged.code, logged.message)
    if (finish) {
      const open = ledger.view(fid).blockingFindings.map((k) => (typeof k === 'string' ? k : k.key)).sort()
      const done = appendLog(fid, 'feature_finished_open', { gateId, actor, reason: plan.esc.find((e) => e.grantCycles === 0).reason, openFindings: open.slice(0, 64) })
      if (!done.ok) return fail(done.code, done.message)
    }
    void kick(fid)
    return ok(receipt)
  }

  // ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Re-evaluate a non-terminal lifecycle (after an operator released a hold, or a repeated request): the same idempotent stepper, never a new execution. */
  function resume(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const v = ledger.view(fid); if (v.exists && closedFeature(fid, v)) return status(fid)
    const l = appendLog(fid, 'driver_resumed', { reason: 'requested' }); if (!l.ok) return fail(l.code, l.message)
    void kick(fid); return status(fid)
  }

  function recoverAll() {
    let ids = []; try { ids = fs.readdirSync(root).filter((n) => FEATURE_ID.test(n)) } catch { return [] }
    const resumed = []
    for (const fid of ids) {
      if (!readIntake(fid)) continue
      const v = ledger.view(fid); if (v.exists && closedFeature(fid, v)) continue
      const l = readLog(fid); if (!l.ok) continue
      appendLog(fid, 'driver_resumed', { reason: 'host-start' }); resumed.push(fid); void kick(fid)
    }
    return resumed
  }

  const api2 = {
    start, status, gate, findings, decide, resume, recoverAll, kick,
    featureIdFor, readLog, readIntake, gateOf, findingView,
    /** The Sentry agents this feature was started with, or null for a feature without a settings snapshot. */
    sentryAgentsOf: (fid) => { const rec = FEATURE_ID.test(String(fid)) ? readIntake(fid) : null; return rec && rec.settings ? [...rec.settings.sentryAgents] : null },
    /** Wait until no driver is active (tests, shutdown). */
    async idle() { while (flights.size) await Promise.allSettled([...flights.values()]) },
    close() { closed = true },
    actorOf,
    constants: Object.freeze({ ACK_VERDICTS, MIN_ACK_REASON, MAX_REASON }),
  }
  return Object.freeze(api2)
}

module.exports = { createLifecycleManager, ACK_VERDICTS, MIN_ACK_REASON }

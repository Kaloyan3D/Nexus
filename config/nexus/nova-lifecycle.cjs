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

const crypto = require('node:crypto')
const LifecycleLog = require('./lifecycle-log.cjs')
const fs = require('node:fs')
const path = require('node:path')
const taskApiModule = require('./task-api.cjs')
const { createFoundationNovaFacade, createSnapshotCandidateSource } = require('./sentry-integration.cjs')
const { FEATURE_ID, OPEN_FINDING } = require('./sentry-ledger.cjs')
const Classification = require('./nova-work-classification.cjs')
const N03Repair = require('./n03-repair.cjs')

const INTERNAL = { kind: 'internal' }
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
  const flights = new Map(); const again = new Set(); const repairs = new Map(); const timers = new Map()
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
      if (r.type === 'submission_task') { const s = byId.get(r.submissionId); if (s) s.taskId = r.taskId; else { const n = { submissionId: r.submissionId, taskId: r.taskId, finalize: false, finalizeOnly: false, first: Boolean(r.first), at: r.at }; out.push(n); byId.set(r.submissionId, n) } }
    }
    if (!out.length && ledger.view(fid).exists && ledger.view(fid).tasks.length) out.push({ submissionId: null, taskId: ledger.view(fid).tasks[0].taskId, finalize: false, finalizeOnly: false, first: true, at: null })
    return out
  }
  const submissionTasks = (fid) => submissionsOf(fid).filter((s) => s.taskId).map((s) => s.taskId)
  const logHas = (fid, type) => { const l = readLog(fid); return l.ok && l.records.some((r) => r.type === type) }
  const lastActivityOf = (fid) => { const l = readLog(fid); const at = l.ok ? l.records.filter((r) => ['submission_added', 'submission_task', 'lifecycle_started'].includes(r.type)).map((r) => r.at) : []; return at.sort().slice(-1)[0] || now() }
  /** The Controller's own record of the open features (R1 input): a feature unit whose ledger is neither completed, accepted nor rejected. */
  function openFeatures() {
    let ids = []; try { ids = fs.readdirSync(root).filter((n) => FEATURE_ID.test(n)) } catch { return [] }
    const out = []
    for (const fid of ids) {
      const rec = readIntake(fid); if (!rec || rec.kind === 'standalone') continue
      const v = ledger.view(fid); if (!v.exists || v.completed || v.featureAccepted || v.featureRejected) continue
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
  const signature = (fid) => { const v = ledger.view(fid); return JSON.stringify([v.exists ? statusOf(fid) : null, v.exists ? [Boolean(v.completed), v.reopened, Boolean(v.owner), Boolean(v.finalDone), Object.values(v.retests || {}).filter((t) => t.conclusion).length] : null, v.tasks.map((t) => { const x = taskOf(t.taskId); return x ? [x.state, x.revision] : null })]) }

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
        if (sessions.length && sessions.every((e) => e.state === 'failed')) return { stop: 'failed', code: 'EXECUTION_FAILED', message: 'the executor session of the task failed' }
        if (!sessions.length) { const r = await api().novaRun(principal, { taskId, expectedRevision: rev }); return r.ok ? { progress: true } : { stop: 'refused', code: r.error.code, message: r.error.message } }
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
    }
    return { stop: 'failed', code: why === 'repair-limit-reached' ? 'N03_REPAIR_LIMIT' : 'TASK_VERIFICATION_FAILED', message: messages[why] || ('the verification of the task failed: ' + why) }
  }

  /** A repair call can succeed as a call and still report that the cycle is HELD (Sentry unavailable, an uncertain effect): that is a wait for the existing recovery, not progress. */
  function repairResult(out) {
    if (!out.ok) return { stop: 'blocked', code: out.code, message: out.message }
    const held = out.data && out.data.outcome === 'held' ? out.data : (out.data && Array.isArray(out.data.steps) ? out.data.steps.find((x) => x && x.outcome === 'held') : null)
    if (held) return { stop: 'held', code: held.code || 'REPAIR_HELD', message: clip(held.message || 'the repair cycle is held: its verification could not be completed', 300) }
    return { progress: true }
  }

  /**
   * R2: is the feature's AUTHORITATIVE plan complete? The plan is the Controller's record of the request that created the feature:
   *   - a plan delivered within its submission (not open-ended): complete once every task of the feature is accepted (autonomous completion);
   *   - an open-ended feature ("over several requests"): complete only on an explicit finalization request, or after it stayed idle for the TTL
   *     (never kept open indefinitely). Every case still needs every task accepted and complete (the ledger enforces it again at completion).
   */
  function completionDue(fid, rec) {
    const subs = submissionsOf(fid)
    if (subs.some((s) => s.finalize || s.finalizeOnly)) return { due: true, reason: 'finalization-requested' }
    const openEnded = Boolean(rec.plan && rec.plan.openEnded)
    if (!openEnded) return { due: true, reason: 'plan-delivered' }
    const idle = Date.parse(now()) - Date.parse(lastActivityOf(fid))
    if (idle >= featureIdleTtlMs) return { due: true, reason: 'idle-expiry' }
    return { due: false, why: 'the feature is open: its plan spans several requests; it completes on an explicit finalization request or after ' + Math.round(featureIdleTtlMs / 3600000) + ' h without new work' }
  }
  function scheduleExpiry(fid) {
    if (options.timers === false || timers.has(fid) || closed) return
    const left = Math.max(1000, featureIdleTtlMs - (Date.parse(now()) - Date.parse(lastActivityOf(fid))))
    const h = setTimeout(() => { timers.delete(fid); void kick(fid) }, Math.min(left, 2 ** 31 - 1)); if (h.unref) h.unref(); timers.set(fid, h)
  }
  /** Submit one recorded submission as its own task (independent admission and budget) and register it in the unit. Idempotent by the submission's key. */
  async function submitSubmission(fid, rec, sub) {
    if (!sub) return fail('SUBMISSION_MISSING', 'the submission record is missing')
    // the FIRST submission keeps the key start() used, so a concurrent driver and start() can only ever produce ONE first task
    const key = sub.first ? 'lc-first-' + fid.slice(3) : 'lc-sub-' + sub.submissionId.slice(0, 40)
    const s = await api().novaSubmit(principal, { idempotencyKey: key, workspace: sub.workspace, prompt: sub.prompt, ...(sub.budget ? { budget: sub.budget } : {}) })
    if (!s.ok) return fail(s.error.code, s.error.message)
    const reg = shadow.registerTask(fid, s.data.taskId); if (!reg.ok) return fail(reg.code, reg.message)
    if (!submissionsOf(fid).some((x) => x.submissionId === sub.submissionId && x.taskId)) appendLog(fid, 'submission_task', { submissionId: sub.submissionId, taskId: s.data.taskId })
    const pinned = pinSettings(s.data.taskId, rec); if (!pinned.ok) return fail(pinned.error.code, pinned.error.message)
    return ok({ taskId: s.data.taskId })
  }

  async function step(fid, rec) {
    if (!ledger.view(fid).exists) { const r = verifier.registerFeature({ multiTask: rec.kind !== 'standalone', principal: { kind: 'controller' }, featureId: fid }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message } }
    const v = ledger.view(fid)
    if (v.featureAccepted || v.featureRejected) return { stop: 'terminal' }
    if (rec.kind === 'standalone' && logHas(fid, 'standalone_completed')) return { stop: 'terminal' }
    // a submission recorded before a crash but never submitted: submit it now (idempotent by its key)
    const pending = submissionsOf(fid).find((s) => !s.taskId && !s.finalizeOnly && s.submissionId)
    if (pending) { const r = await submitSubmission(fid, rec, readSubmission(pending.submissionId)); return r.ok ? { progress: true } : { stop: 'refused', code: r.code, message: r.message } }
    // a pre-R2 lifecycle that never got its first task submitted (a crash between intake and submit): submit it exactly as before
    if (!submissionsOf(fid).length) {
      const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-first-' + fid.slice(3), workspace: rec.workspace, prompt: rec.prompt, ...(rec.budget ? { budget: rec.budget } : {}) })
      if (!s.ok) return { stop: 'refused', code: s.error.code, message: s.error.message }
      shadow.registerTask(fid, s.data.taskId); return { progress: true }
    }
    // every submission's task, in order, through the same per-task lifecycle (N03, R3 repair, Sentry under the policy, completion)
    for (const taskId of submissionTasks(fid)) { const tr = await taskStep(fid, taskId, rec); if (!tr.done) return tr }
    const st = statusOf(fid); if (!st) return { stop: 'blocked', code: 'NO_FEATURE_STATUS', message: 'the feature has no status' }
    if (gateOf(fid)) return { stop: 'waiting-operator' }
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
        if (settled.ok && settled.data.steps.some((x) => x && x.stopped === 'revalidate')) { const c = shadow.completeFeature({ featureId: fid, authority: { kind: 'controller' } }); return c.ok ? { progress: true } : { stop: 'blocked', code: c.code, message: c.message } }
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
        // R2: a feature completes only when the Controller decides it is DUE (its plan delivered, or finalization requested, or an idle open-ended feature)
        const due = completionDue(fid, rec)
        if (!due.due) { scheduleExpiry(fid); return { stop: 'feature-open', code: 'FEATURE_OPEN', message: due.why } }
        appendLog(fid, 'feature_completion_decided', { reason: due.reason })
        const r = shadow.completeFeature({ featureId: fid, authority: { kind: 'controller' } }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message }
      }
      case 'implementation-completed': {
        const o = await shadow.createOwner({ featureId: fid, workspace: rec.workspace, api: api(), principal }); if (!o.ok) return { stop: 'blocked', code: o.code, message: o.message }
        const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f)
      }
      case 'final-qa-pending': { const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f) }
      case 'final-qa-passed': {
        const blockers = verifier.acceptanceBlockers(fid)
        if (blockers.length && blockers.every((b) => /^findings-not-resolved-or-acknowledged/.test(b))) return { stop: 'waiting-operator' }
        const a = await shadow.acceptFeature({ featureId: fid, api: api(), principal })
        return a.ok ? { progress: true } : { stop: 'blocked', code: a.code, message: a.message }
      }
      case 'held': { const r = await shadow.recover(fid); return signature(fid) !== lastSig.get(fid) ? { progress: true } : { stop: 'held', code: 'FEATURE_HELD', message: (st.reasons || []).join(', ') } }
      case 'accepted': case 'rejected': return { stop: 'terminal' }
      default: return { stop: 'blocked', code: 'UNHANDLED_STATE', message: String(st.state) }
    }
  }
  const lastSig = new Map()

  async function advance(fid) {
    const rec = readIntake(fid); if (!rec) return
    for (let i = 0; i < maxSteps && !closed; i += 1) {
      if (typeof options.beforeStep === 'function') await options.beforeStep(fid, i)   // composition hook (the development demo paces the steps so a person can watch them)
      const before = signature(fid); lastSig.set(fid, before)
      let r; try { r = await step(fid, rec) } catch (error) { note(fid, 'driver', 'failed', 'DRIVER_EXCEPTION', String(error && error.message || error)); logFn({ event: 'nova-lifecycle-error', featureId: fid, error: String(error && error.message || error) }); return }
      if (r.stop) { if (r.stop !== 'terminal') note(fid, 'driver', r.stop, r.code, r.message); return }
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
    const v = ledger.view(fid); if (!v.exists || v.featureAccepted || v.featureRejected) return null
    const st = statusOf(fid); if (!st) return null
    const escalations = v.escalations.filter((e) => !e.resolved)
    const finalQa = st.state === 'final-qa-passed'
    // R1: a standalone unit has no final QA; once its tasks are accepted and complete, its open findings need the same operator decision before it can end
    const standaloneEnd = st.state === 'tasks-in-progress' && (readIntake(fid) || {}).kind === 'standalone' && !logHas(fid, 'standalone_completed')
      && v.tasks.filter((t) => !v.abandoned[t.taskId]).every((t) => t.accepted && (taskOf(t.taskId) || {}).state === 'complete')
    const findings = finalQa || standaloneEnd ? v.blockingFindings.map((k) => (typeof k === 'string' ? k : k.key)).sort() : []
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

  async function start({ idempotencyKey, workspace, prompt, budget, actor, conversationId, workKind }) {
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) return fail('USAGE', 'idempotencyKey must be 1-100 characters of [A-Za-z0-9._:-].')
    if (typeof workspace !== 'string' || !workspace.trim() || workspace.length > 1024) return fail('USAGE', 'workspace is required.')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return fail('USAGE', 'prompt is required (at most ' + MAX_PROMPT + ' characters).')
    if (conversationId !== undefined && conversationId !== null && (typeof conversationId !== 'string' || !CONVERSATION.test(conversationId))) return fail('USAGE', 'conversationId must be 1-200 characters of [A-Za-z0-9._:-].')
    if (workKind !== undefined && workKind !== null && !['feature', 'standalone', 'continue', 'finalize'].includes(workKind)) return fail('USAGE', 'workKind must be feature, standalone, continue or finalize.')
    const conv = conversationId || null
    const promptDigest = sha256(prompt)   // of the submission as sent (idempotency)
    const taskPrompt = Classification.taskTextOf(prompt)   // a leading directive (/feature, /standalone, /continue, /finalize) is for the Controller, not the worker
    // an identical repeated request is the same submission (and a pre-R2 lifecycle keeps its old identity)
    const subId = submissionIdFor(actor, idempotencyKey)
    const knownSub = readSubmission(subId)
    if (knownSub) {
      if (knownSub.promptDigest !== promptDigest || knownSub.workspace !== workspace) return fail('IDEMPOTENCY_CONFLICT', 'this idempotency key was used for a different task.')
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
      const sub = { schema: SUBMISSION_SCHEMA, submissionId: subId, featureId: fid, keyHash: sha256(idempotencyKey), workspace, prompt: taskPrompt, promptDigest, conversationId: conv, ...(budget ? { budget } : {}), classification: summary, finalize: classification.finalize, finalizeOnly: classification.finalizeOnly, createdAt: now() }
      let wrote; try { wrote = writeSubmission(sub) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the submission could not be recorded: ' + clip(error && error.message, 120)) }
      if (!wrote) return start({ idempotencyKey, workspace, prompt, budget, actor, conversationId, workKind })
      appendLog(fid, 'submission_added', { submissionId: subId, promptDigest, finalize: classification.finalize, finalizeOnly: classification.finalizeOnly, classification: summary })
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
    const rec = { schema: SCHEMA, featureId: fid, principalId: actor && actor.principalId || 'local-owner', keyHash: sha256(idempotencyKey), workspace, prompt: taskPrompt, promptDigest, checks, ...(budget ? { budget } : {}), ...(settings ? { settings } : {}), kind, conversationId: conv, classification: summary, ...(kind === 'feature' ? { plan: classification.plan } : {}), createdAt: now() }
    let wrote; try { wrote = writeIntake(rec) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the lifecycle intake could not be written: ' + clip(error && error.message, 120)) }
    if (!wrote) return start({ idempotencyKey, workspace, prompt, budget, actor, conversationId, workKind })
    const sub = { schema: SUBMISSION_SCHEMA, submissionId: subId, featureId: fid, keyHash: rec.keyHash, workspace, prompt: taskPrompt, promptDigest, conversationId: conv, ...(budget ? { budget } : {}), classification: summary, finalize: classification.finalize, finalizeOnly: false, first: true, createdAt: rec.createdAt }
    try { writeSubmission(sub) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the submission could not be recorded: ' + clip(error && error.message, 120)) }
    appendLog(fid, 'lifecycle_started', { keyHash: rec.keyHash, promptDigest, workspace: path.basename(workspace), kind, classification: summary })
    appendLog(fid, 'submission_added', { submissionId: subId, promptDigest, finalize: classification.finalize, finalizeOnly: false, first: true, classification: summary })
    // register the unit (a feature is multi-task; a standalone unit is the adaptive policy's standalone position) and submit the first task NOW
    const reg = verifier.registerFeature({ multiTask: kind === 'feature', principal: { kind: 'controller' }, featureId: fid }); if (!reg.ok) { note(fid, 'start', 'blocked', reg.code, reg.message); return fail(reg.code, reg.message) }
    const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-first-' + fid.slice(3), workspace, prompt: taskPrompt, ...(budget ? { budget } : {}) })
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
    if (v.featureAccepted || standaloneDone) phase = 'accepted'; else if (v.featureRejected) phase = 'rejected'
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
    const featurePhase = rec.kind === 'standalone' ? 'none' : v.featureAccepted ? 'accepted' : v.featureRejected ? 'rejected' : !v.exists ? 'open' : !v.completed ? 'open' : v.finalDone ? 'final-qa-passed' : 'final-qa'
    const lastFailed = lastNote && ['failed', 'refused'].includes(lastNote.outcome)
    const submissions = submissionsOf(fid).map((s, i, arr) => {
      const tv = s.taskId ? taskOf(s.taskId) : null
      const accepted = Boolean(s.taskId && v.exists && v.tasks.some((x) => x.taskId === s.taskId && x.accepted) && tv && tv.state === 'complete')
      const taskPhase = !s.taskId ? (s.finalizeOnly ? 'finalization' : 'pending') : accepted ? 'accepted' : !tv ? 'unknown' : tv.state === 'held' ? 'held' : tv.state === 'repair_pending' ? (lastFailed ? 'failed' : 'n03-repair') : ['prepared', 'executing', 'candidate_frozen'].includes(tv.state) ? 'running' : 'verifying'
      const last = i === arr.length - 1
      const own = taskPhase === 'accepted' || taskPhase === 'finalization'
        ? (rec.kind === 'standalone' ? (standaloneDone ? 'accepted' : v.featureRejected ? 'rejected' : phase === 'waiting-operator' ? phase : 'running') : v.featureAccepted ? 'accepted' : v.featureRejected ? 'rejected' : (featurePhase === 'open' ? (s.finalizeOnly ? phase : 'task-accepted') : (last ? phase : 'task-accepted')))
        : taskPhase === 'failed' ? 'failed' : taskPhase === 'held' ? 'held' : (phase === 'idle' ? 'running' : ['running', 'blocked', 'waiting-operator', 'integrity-error'].includes(phase) ? phase : 'running')
      return { submissionId: s.submissionId, taskId: s.taskId, finalize: s.finalize, finalizeOnly: s.finalizeOnly, taskPhase, phase: own }
    })
    return ok({ featureId: fid, phase, kind: rec.kind || 'feature', conversationId: rec.conversationId || null, classification: rec.classification || null, plan: rec.plan ? { items: rec.plan.items.length, openEnded: rec.plan.openEnded } : null, featurePhase, submissions, driverActive: flights.has(fid), reason: lastNote ? { step: lastNote.step, outcome: lastNote.outcome, code: lastNote.code, message: lastNote.message, at: lastNote.at } : null, feature: st ? { state: st.state, reasons: st.reasons, findings: st.findings, repair: st.repair, retests: st.retests, acceptedFeature: st.acceptedFeature } : null, taskIds, gate: gate ? { gateId: gate.gateId, kind: gate.kind, expiresAt: gate.expiresAt } : null, decision: v.featureAccepted ? { outcome: 'accepted', authority: v.featureAccepted.authority, finalTreeDigest: v.featureAccepted.finalTreeDigest } : v.featureRejected ? { outcome: 'refused', authority: v.featureRejected.authority, reason: v.featureRejected.reason } : null })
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
    const receipt = { receiptId: 'rcpt_' + sha256(canonical({ fid, idempotencyKey, payloadDigest })).slice(0, 24), featureId: fid, gateId, revisionAtGate: g.revision, actor, at: now(), results, appliedAll: results.every((r) => r.ok) }
    const logged = appendLog(fid, 'operator_decision', { idempotencyKey, payloadDigest, gateId, actor, receipt })
    if (!logged.ok) return fail(logged.code, logged.message)
    void kick(fid)
    return ok(receipt)
  }

  // ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Re-evaluate a non-terminal lifecycle (after an operator released a hold, or a repeated request): the same idempotent stepper, never a new execution. */
  function resume(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const v = ledger.view(fid); if (v.exists && (v.featureAccepted || v.featureRejected)) return status(fid)
    const l = appendLog(fid, 'driver_resumed', { reason: 'requested' }); if (!l.ok) return fail(l.code, l.message)
    void kick(fid); return status(fid)
  }

  function recoverAll() {
    let ids = []; try { ids = fs.readdirSync(root).filter((n) => FEATURE_ID.test(n)) } catch { return [] }
    const resumed = []
    for (const fid of ids) {
      if (!readIntake(fid)) continue
      const v = ledger.view(fid); if (v.exists && (v.featureAccepted || v.featureRejected)) continue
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

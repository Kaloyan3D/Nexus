'use strict'

/**
 * nexus/sentry-integration — the TRUSTED-COMPOSITION adapters that connect the Sentry verifier to the real Nova Controller: the N03 candidate
 * snapshot store, the N01 task journal (effects and trusted observations) and the Foundation's hold resolution. Shadow/development only:
 *
 *   - nothing here is reachable through the Task API or IPC, no request field selects it, and it is not wired into the Foundation's
 *     verify/complete path. A caller with trusted authority invokes `verifyTask` for a task whose N03 verification PASSED and whose
 *     candidate is frozen; the result is evidence in the feature ledger and trusted observations in the task journal.
 *   - it never records a verdict, an attestation or a completion decision: the Sentry result cannot make a task complete, fail or repair
 *     (no mandatory gate, no auto-repair), and N03/N04 behave exactly as before whether or not it runs.
 *   - Sentry's external effects are recorded as N01 effects (`sentry-project-add|update`, `sentry-run-start|cancel`): an uncertain outcome
 *     holds the task through N01's own hold, and the authenticated hold resolution classifies it from the verifier's read-only observation.
 */

const Brief = require('./nova-conversation-brief.cjs')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const C = require('./contracts.cjs')
const Snapshot = require('./snapshot.cjs')
const Ledger = require('./sentry-ledger.cjs')
const Verifier = require('./sentry-verifier.cjs')
const Cli = require('./sentry-cli.cjs')
const Scope = require('./sentry-scope.cjs')
const Repair = require('./sentry-repair.cjs')
const { fenceFromCore } = require('./task-store.cjs')

const INTERNAL = { kind: 'internal' }
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const ok = (data) => ({ ok: true, data })
const fail = (code, message, details) => ({ ok: false, code, message, ...(details ? { details } : {}) })

/** Candidate material from the N03 snapshot store (verified on open: manifest digest and every blob). */
function createSnapshotCandidateSource({ snapshotsDir }) {
  return {
    open(candidate) {
      const snap = Snapshot.openSnapshot(snapshotsDir, candidate.snapshotDigest)
      return {
        manifest: snap.manifest,
        sizeOf: (blob) => fs.statSync(path.join(snap.dir, 'blobs', blob)).size,
        readBlob: (blob) => fs.readFileSync(path.join(snap.dir, 'blobs', blob)),
        materialize(dest) {
          Snapshot.materialize(snap, dest)
          // the Sentry runtime may read this directory through a read-only mount across a VM boundary: make the copy readable by any user
          const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) { fs.chmodSync(full, 0o755); walk(full) } else fs.chmodSync(full, (fs.statSync(full).mode & 0o111) ? 0o755 : 0o644) } }
          fs.chmodSync(dest, 0o755); walk(dest)
        },
      }
    },
  }
}

/** The N01 task journal as seen by the verifier: effects before/after the external call, trusted observations, and the task state. */
function createTaskJournalFacade({ parts }) {
  const store = parts.store
  const taskOf = (taskId) => store.getTask(INTERNAL, taskId)
  const attemptOf = (task, attemptId) => task.attempts.find((a) => a.attemptId === attemptId)
  return {
    beginEffect({ taskId, attemptId, opKey, kind, params, candidateId }) {
      const task = taskOf(taskId); const attempt = attemptOf(task, attemptId)
      const receipt = store.beginEffect(INTERNAL, { taskId, expectedRevision: task.revision, attemptId, expectedAttemptRevision: attempt.revision, opKey, kind, params, ...(candidateId ? { candidateId } : {}), replay: { policy: 'never' } })
      return { opId: receipt.opId }
    },
    settleEffect({ taskId, attemptId, opId, opKey, outcome, result, reason }) {
      store.settleEffect(INTERNAL, { taskId, attemptId, opId, opKey, outcome, ...(result === undefined ? {} : { result }), ...(reason ? { reason } : {}) })
    },
    observe({ taskId, attemptId, kind, opKey, payload, candidateId }) {
      store.recordObservation(INTERNAL, { taskId, attemptId, kind, opKey, subjectDigest: sha256(C.canonicalize(payload)), payload, ...(candidateId ? { candidateId } : {}) })
    },
    taskState(taskId) { try { return taskOf(taskId).state } catch { return null } },
  }
}

/**
 * The Nova side of the repair lifecycle, over the REAL Task API (authenticated principal, registered workspace, N02 admission/budget, the router's strategy,
 * N03 verification): the same operations any caller uses, nothing privileged. `runRepairTask` returns the frozen, N03-verified candidate or why there is none.
 */
function createFoundationNovaFacade({ core, api, principal, workspace, checks = ['unit'], scratchDir, review }) {
  const parts = core.nova.parts()
  const store = parts.store
  const candidates = createSnapshotCandidateSource({ snapshotsDir: parts.snapshotsDir })
  const msgOf = (r) => String(r && r.error && (r.error.message || r.error.code) || '')
  const codeOf = (r) => String(r && r.error && r.error.code || '')
  // N02 refuses a task whose authorized resources cannot cover any strategy as STRATEGY_REFUSED ("within the authorized resources")
  const classify = (r) => (/BUDGET/i.test(codeOf(r)) || /budget/i.test(msgOf(r)) || (codeOf(r) === 'STRATEGY_REFUSED' && /authorized resources/i.test(msgOf(r))) ? 'budget-exceeded' : codeOf(r) === 'NO_WORKSPACE_CHANGE' ? 'no-change' : 'failed')
  const statusOf = async (taskId) => { const s = await api.getStatus(principal, { taskId }); return s.ok ? s.data : null }
  const candidateOfTask = (taskId) => {
    const t = store.getTask(INTERNAL, taskId); const at = t.attempts.find((a) => a.attemptId === t.currentAttemptId)
    return at && at.candidate ? { candidateId: at.candidate.candidateId, snapshotDigest: at.candidate.identity.snapshotDigest, manifestDigest: at.candidate.manifestDigest || null } : null
  }
  return Object.freeze({
    async runRepairTask({ brief, budget, timeMs, key, onTask, originTaskId }) {
      // a repair of a feature that carried a conversation brief gets the same context (and the feature's own request as context); its assignment stays the repair brief
      let context = null
      if (originTaskId) { try { context = Brief.repairContext(store.getTask(INTERNAL, originTaskId).request) } catch { context = null } }
      const s = await api.novaSubmit(principal, { idempotencyKey: key, workspace, prompt: brief.text, budget, ...(context ? { context } : {}) })
      if (!s.ok) return { status: classify(s), reason: 'submit:' + codeOf(s) + ':' + msgOf(s).slice(0, 100) }
      const taskId = s.data.taskId
      onTask({ taskId })
      // A repair belongs to the execution it repairs: its models, efforts and caps are the ORIGINAL task's, recorded before it is routed.
      let revision = s.data.revision
      if (originTaskId && originTaskId !== taskId && typeof core.nova.inheritRolePins === 'function') {
        const pinned = core.nova.inheritRolePins(taskId, originTaskId)
        if (!pinned.ok) return { status: 'failed', reason: 'role-pin:' + String(pinned.code || (pinned.error && pinned.error.code) || 'refused'), taskId }
        if (pinned.data && pinned.data.revision) revision = pinned.data.revision
      }
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeMs) })
      const run = await Promise.race([api.novaRun(principal, { taskId, expectedRevision: revision }), timeout]).finally(() => clearTimeout(timer))
      if (run.timedOut) { const st = await statusOf(taskId); if (st) await api.novaCancel(principal, { taskId, expectedRevision: st.revision }).catch(() => {}); return { status: 'failed', reason: 'time-limit', taskId } }
      if (!run.ok) return { status: classify(run), reason: 'run:' + codeOf(run) + ':' + msgOf(run).slice(0, 100), taskId }
      const ver = await api.novaVerify(principal, { taskId, expectedRevision: run.data.revision, checks, ...(review ? { review } : {}) })
      if (!ver.ok) return { status: classify(ver), reason: 'verify:' + codeOf(ver) + ':' + msgOf(ver).slice(0, 100), taskId }
      if (ver.data.verdict !== 'passed') {
        const st = await statusOf(taskId); const t = st || {}
        return { status: /budget/i.test(JSON.stringify(ver.data.reasons || [])) || /budget/i.test(String(t.reason || '')) ? 'budget-exceeded' : 'failed', reason: 'n03:' + String(ver.data.verdict || ver.data.awaiting) + ':' + JSON.stringify(ver.data.reasons || []).slice(0, 100), taskId }
      }
      const candidate = candidateOfTask(taskId)
      if (!candidate) return { status: 'failed', reason: 'no-frozen-candidate', taskId }
      return { status: 'ready', taskId, candidate, usage: null }
    },
    async complete({ taskId }) {
      const st = await statusOf(taskId); if (!st) return { ok: false, code: 'UNKNOWN_TASK' }
      const r = await api.novaComplete(principal, { taskId, expectedRevision: st.revision })
      return r.ok ? { ok: true } : { ok: false, code: codeOf(r), message: msgOf(r).slice(0, 120) }
    },
    async cancel({ taskId }) { const st = await statusOf(taskId); if (st) await api.novaCancel(principal, { taskId, expectedRevision: st.revision }) },
    /** Put the workspace back to the head candidate: everything the repair added is removed, everything it changed or deleted is rewritten from the head snapshot. */
    async restore({ headCandidate }) {
      const open = candidates.open(headCandidate)
      const headTree = Scope.treeOf(open.manifest, open.sizeOf)
      const tmp = fs.mkdtempSync(path.join(scratchDir || require('node:os').tmpdir(), 'nx-restore-'))
      try {
        const opts = Snapshot.optionsFor(parts.snapshotsDir, headCandidate.snapshotDigest)   // NX-05: the head candidate's own capture policy
        const cap = Snapshot.captureSnapshot({ root: workspace, storeDir: tmp, ...opts })
        const curTree = Scope.treeOf(cap.manifest, (blob) => fs.statSync(path.join(cap.dir, 'blobs', blob)).size)
        const diff = Scope.diffTrees(headTree, curTree)
        const drop = [...diff.added, ...diff.renamed.map((r) => r.to)]
        const write = [...diff.modified, ...diff.modeOnly, ...diff.deleted, ...diff.renamed.map((r) => r.from)]
        for (const p of drop) fs.rmSync(path.join(workspace, p), { force: true })
        for (const p of write) {
          const e = headTree.files.get(p); const full = path.join(workspace, p)
          fs.mkdirSync(path.dirname(full), { recursive: true }); fs.rmSync(full, { force: true })
          if (e.type === 'symlink') fs.symlinkSync(e.target, full); else { fs.writeFileSync(full, open.readBlob(e.blob)); fs.chmodSync(full, e.mode === '100755' ? 0o755 : 0o644) }
        }
        const digest = Snapshot.workspaceDigest(workspace, opts)
        return digest === headCandidate.snapshotDigest ? { ok: true, restored: drop.length + write.length } : { ok: false, reason: 'workspace-digest-differs-from-the-head-candidate' }
      } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
    },
  })
}

/** Bridge handed to the Foundation (`config.sentryHold`) before the verifier exists; bound once the shadow is created. */
function createSentryHoldBridge() {
  let target = null
  return { bind(verifier) { target = verifier }, async classifyHeldEffect(host, view, effect) { return target ? target.classifyHeldEffect(host, view, effect) : { outcome: 'unknown', basis: null, reason: 'the Sentry verifier is not bound in this host', facts: {} } } }
}

/**
 * @param {object} options
 * @param {object} options.core the real Controller core (enforced ownership, Nova Foundation enabled)
 * @param {object} [options.cli] a ready adapter, or { executable, ... } to create one
 * @param {string} options.importRoot absolute directory the Sentry runtime can read (candidates are materialized under it)
 * @param {Function} options.runtimeProbe async () => ({ includeAllImport })
 * @param {object} [options.holdBridge] the bridge given to the Foundation
 */
function createSentryShadow(options) {
  const { core } = options
  const parts = core.nova.parts()
  const store = parts.store
  const ledger = Ledger.createLedger({ root: path.join(store.root, 'sentry'), fence: fenceFromCore(core), epochPath: store.epochPath, faultPoint: options.faultPoint })
  ledger.open()
  const cli = options.cli && typeof options.cli.capabilities === 'function' ? options.cli : Cli.createSentryCli(options.cli)
  const journal = createTaskJournalFacade({ parts })
  const verifier = Verifier.createSentryVerifier({ completionGate: (featureId, stage) => (completionGate ? completionGate(featureId, stage) : null), cli, ledger, candidates: createSnapshotCandidateSource({ snapshotsDir: parts.snapshotsDir }), journal, importRoot: options.importRoot, runtimeProbe: options.runtimeProbe, policy: options.policy, triage: options.triage, agents: options.agents, agentsFor: options.agentsFor, allowFakeEvidence: options.allowFakeEvidence, skipAgentReadiness: options.skipAgentReadiness, retestWho: options.retestWho, resourceGuard: options.resourceGuard, timing: options.timing, sleep: options.sleep, faultPoint: options.faultPoint, holder: options.holder, runNote: options.runNote })
  if (options.holdBridge) options.holdBridge.bind(verifier)

  let completionGate = null   // attached once by the Controller-owned lifecycle (the feature plan); without it a feature completes as in P1/P2
  const featureOf = (taskId) => { for (const id of ledger.listFeatures()) if (ledger.view(id).tasks.some((t) => t.taskId === taskId)) return id; return null }
  /** The workspace before a task: the baseline its FIRST attempt recorded (Simple/Complex session effect, or the Parallel baseline evidence), or null. */
  function baselineOf(task) {
    const first = task.attempts && task.attempts[0] && task.attempts[0].attemptId
    const effect = (task.effects || []).filter((e) => e.attemptId === first && e.params && e.params.baselineDigest).slice(-1)[0]
    const par = (task.evidence || []).filter((e) => e.trusted && e.attemptId === first && e.payload && e.payload.snapshotDigest && e.payload.treeDigest).slice(-1)[0]
    const digest = (effect && effect.params.baselineDigest) || (par && par.payload.snapshotDigest) || null
    return digest && /^[0-9a-f]{64}$/.test(digest) ? { candidateId: 'baseline_' + digest.slice(0, 24), snapshotDigest: digest, manifestDigest: null } : null
  }
  function taskFacts(taskId) {
    let task; try { task = store.getTask(INTERNAL, taskId) } catch (error) { return { error: fail('UNKNOWN_TASK', 'no such Nova task') } }
    if (task.health !== 'ok') return { error: fail('TASK_UNHEALTHY', 'the task journal is ' + task.health) }
    const attempt = task.attempts.find((a) => a.attemptId === task.currentAttemptId)
    if (!attempt || !attempt.open || !attempt.candidate) return { error: fail('NO_FROZEN_CANDIDATE', 'the task has no open attempt with a frozen candidate') }
    const plan = [...task.verifications].reverse().find((v) => v.candidateId === attempt.candidate.candidateId)
    if (!plan || !plan.verdict || plan.verdict.outcome !== 'passed' || plan.snapshotDigest !== attempt.candidate.identity.snapshotDigest) return { error: fail('N03_NOT_PASSED', 'Sentry verification follows a passed N03 verification of the frozen candidate') }
    return { task, attempt, plan }
  }

  const shadow = {
    verifier, ledger, cli,
    /** Register a feature (the Controller or an authenticated operator, never a request field). */
    registerFeature(args) { return verifier.registerFeature(args) },
    registerTask(featureId, taskId) { return verifier.registerTask(featureId, taskId) },
    linkRecovery(input) { return verifier.linkRecovery(input) },
    supersedeByRecovery(input) { return verifier.supersedeByRecovery(input) },
    featureOf,
    /** The workspace before a task (its first attempt's captured baseline), or null. */
    baselineOf(taskId) { try { return baselineOf(store.getTask(INTERNAL, taskId)) } catch { return null } },
    attachCompletionGate(fn) { if (completionGate) throw new Error('a completion gate is already attached'); completionGate = fn },
    /** Sentry verification of one task's frozen candidate: plan (policy), bind a revision, run, ingest, conclude, and accept into the feature baseline. Evidence only. */
    async verifyTask({ taskId, featureId, classifiedStandalone = false }) {
      const f = taskFacts(taskId); if (f.error) return f.error
      let fid = featureId || featureOf(taskId)
      if (!fid) { const r = verifier.registerFeature({ multiTask: false, principal: { kind: 'controller' } }); if (!r.ok) return r; fid = r.data.featureId; const t = verifier.registerTask(fid, taskId); if (!t.ok) return t }
      else if (!ledger.view(fid).tasks.some((t) => t.taskId === taskId)) { const t = verifier.registerTask(fid, taskId); if (!t.ok) return t }
      const candidate = { candidateId: f.attempt.candidate.candidateId, snapshotDigest: f.attempt.candidate.identity.snapshotDigest, manifestDigest: f.attempt.candidate.identity.baseDigest || null }
      // a unit the CONTROLLER classified standalone (R1; the lifecycle says so and the ledger agrees) is planned against the workspace before the task (its first
      // attempt's captured baseline), so the policy sees the real diff; an unavailable baseline leaves the diff unknown and the policy escalates (never the reverse).
      // A unit registered here by default (no classification) is planned exactly as in P1: no baseline, so the diff is unknown.
      const base = classifiedStandalone === true && verifier.isStandalone(fid) ? baselineOf(f.task) : null
      const r = await verifier.verify({ featureId: fid, taskId, attemptId: f.attempt.attemptId, candidate, prompt: String(f.task.request && f.task.request.prompt || ''), ...(base ? { baseCandidate: base } : {}) })
      if (!r.ok) return { ...r, featureId: fid }
      let accepted = null
      if (r.data.usable) { const a = verifier.accept({ featureId: fid, taskId, attemptId: f.attempt.attemptId, n03: { outcome: 'passed', verdictDigest: f.plan.verdict.verdictDigest } }); accepted = a.ok ? true : a.code }
      return ok({ ...r.data, featureId: fid, acceptedIntoFeature: accepted })
    },
    completeFeature(args) { return verifier.completeFeature(args) },
    verifyFinal(args) { return verifier.verifyFinal(args) },
    recover(featureId) { return verifier.recover(featureId) },
    view(featureId) { return ledger.view(featureId) },
    /** The bounded repair lifecycle over a Nova facade (see sentry-repair.cjs). */
    createRepair(nova, config, options) { return Repair.createRepairController({ shadow, nova, config, ...(options || {}) }) },
    /**
     * The feature OWNER: an N01 task of the same workspace that carries the feature-level effects (the final Full-depth QA) and is driven, with the trusted
     * N03/N04 calls, to completion on the exact final candidate. It never runs an executor and never changes the workspace.
     */
    async createOwner({ featureId, workspace, api, principal, authority }) {
      const existing = ledger.view(featureId).owner
      if (existing) return ok({ ...existing, replayed: true })
      const s = await api.novaSubmit(principal, { idempotencyKey: 'sentry-owner-' + featureId.slice(3, 40), workspace, prompt: 'NEXUS FEATURE OWNER: final verification and acceptance of feature ' + featureId })
      if (!s.ok) return fail('OWNER_SUBMIT_FAILED', String(s.error && s.error.message || 'submit failed'))
      const t = store.getTask(INTERNAL, s.data.taskId)
      if (t.state === 'prepared') store.transition(INTERNAL, { taskId: t.taskId, expectedRevision: t.revision, attemptId: t.currentAttemptId, expectedAttemptRevision: t.attempts.find((a) => a.attemptId === t.currentAttemptId).revision, opKey: 'sentry-owner-executing', to: 'executing' })
      const b = verifier.bindOwner({ featureId, taskId: t.taskId, attemptId: t.currentAttemptId, authority: authority || { kind: 'controller' } })
      return b.ok ? ok({ taskId: t.taskId, attemptId: t.currentAttemptId }) : b
    },
    /** Drive the owner to a COMPLETE N01 task on the workspace's current content (which must be the final candidate), then record the feature acceptance. */
    async acceptFeature({ featureId, authority, implementerAgentId, core: c = core, api, principal }) {
      const v = ledger.view(featureId)
      if (!v.owner) return fail('NO_OWNER_TASK', 'the feature has no owner task')
      if (!v.finalDone) return fail('FINAL_QA_NOT_ACCEPTED', 'the final Full-depth verification has no accepted evidence yet')
      // nothing is driven (the owner is never completed) while anything still blocks acceptance, and only on the exact final candidate content
      const blockers = verifier.acceptanceBlockers(featureId)
      if (blockers.length) return fail('ACCEPTANCE_BLOCKED', 'the feature cannot be accepted yet: ' + blockers.join(', '), { blockers })
      try { const root = store.getTask(INTERNAL, v.owner.taskId).workspace.root; if (Snapshot.workspaceDigest(root, Snapshot.optionsFor(core.nova.parts().snapshotsDir, v.completed.headCandidate.snapshotDigest)) !== v.completed.headCandidate.snapshotDigest) return fail('WORKSPACE_NOT_FINAL_CANDIDATE', 'the workspace is not the final candidate: the owner would complete on other content') } catch (error) { return fail('WORKSPACE_NOT_CAPTURABLE', 'the workspace could not be digested: ' + String(error && error.message).slice(0, 100)) }
      // the owner changes nothing, so the implementer identity is the one the feature's own tasks were verified under (read from their journals)
      let agentId = implementerAgentId
      if (!agentId) for (const t of v.tasks) { try { const pl = store.getTask(INTERNAL, t.taskId).verifications.find((x) => x.implementerAgentId); if (pl) { agentId = pl.implementerAgentId; break } } catch { /* next */ } }
      const driven = await driveOwner({ core: c, taskId: v.owner.taskId, implementerAgentId: agentId, api, principal, headDigest: v.completed.headCandidate.snapshotDigest })
      if (!driven.ok) return driven
      return verifier.acceptFeature({ featureId, authority: authority || { kind: 'controller' }, ownerCandidate: driven.data.candidate })
    },
  }
  return Object.freeze(shadow)
}

/** N03 → N04 for the owner task with the trusted calls the Foundation itself uses (no executor, no review: nothing was executed or changed). Idempotent. */
async function driveOwner({ core, taskId, implementerAgentId, api, principal, headDigest }) {
  const { store, verifier } = core.nova.parts()
  const view = () => store.getTask(INTERNAL, taskId)
  const attemptOf = (t) => t.attempts.find((a) => a.attemptId === t.currentAttemptId)
  let t = view()
  if (t.state === 'complete') return ok({ candidate: { candidateId: attemptOf(t).candidate.candidateId, snapshotDigest: attemptOf(t).candidate.identity.snapshotDigest, manifestDigest: attemptOf(t).candidate.manifestDigest || null } })
  if (t.state === 'executing') { const cap = verifier.captureCandidate(INTERNAL, { taskId, attemptId: t.currentAttemptId, ...(headDigest ? Snapshot.optionsFor(core.nova.parts().snapshotsDir, headDigest) : { git: false }) }); if (!cap.ok) return fail('OWNER_CAPTURE_REFUSED', String(cap.reason || cap.message || 'capture refused')); t = view() }
  if (t.state === 'candidate_frozen') { store.transition(INTERNAL, { taskId, expectedRevision: t.revision, attemptId: t.currentAttemptId, expectedAttemptRevision: attemptOf(t).revision, opKey: 'owner-to-verifying', to: 'verifying' }); t = view() }
  if (t.state === 'verifying') {
    const cand = attemptOf(t).candidate
    let plan = t.verifications.filter((v) => v.candidateId === cand.candidateId).pop()
    if (!plan) { const pl = verifier.plan(INTERNAL, { taskId, attemptId: t.currentAttemptId, implementerAgentId, idempotencyKey: 'owner-plan-' + cand.candidateId, checks: [] }); if (!pl.ok) return fail('OWNER_PLAN_REFUSED', String(pl.reason || pl.message)); t = view(); plan = t.verifications.find((v) => v.planId === pl.planId) }
    if (!plan.verdict) {
      for (const check of plan.checks) { const st = verifier.checkStates(INTERNAL, taskId, plan.planId).find((x) => x.checkId === check.checkId); if (!st || st.state === 'missing') await verifier.runCheck(INTERNAL, { taskId, planId: plan.planId, checkId: check.checkId }) }
      const fin = verifier.finalize(INTERNAL, { taskId, planId: plan.planId }); if (!fin.ok) return fail('OWNER_VERDICT_NOT_READY', String(fin.reason || fin.message))
      t = view(); plan = t.verifications.find((v) => v.planId === plan.planId)
    }
    if (plan.verdict.outcome !== 'passed') return fail('OWNER_NOT_VERIFIED', 'the owner task N03 verification did not pass: ' + plan.verdict.outcome)
    store.transition(INTERNAL, { taskId, expectedRevision: t.revision, attemptId: t.currentAttemptId, expectedAttemptRevision: attemptOf(t).revision, opKey: 'owner-after-verdict-' + plan.planId, to: 'reviewing_or_exempt' }); t = view()
  }
  const st = await api.getStatus(principal, { taskId })
  if (!st.ok) return fail('OWNER_STATUS_FAILED', 'the owner task status could not be read')
  const done = await api.novaComplete(principal, { taskId, expectedRevision: st.data.revision })
  if (!done.ok) return fail('OWNER_COMPLETION_DENIED', String(done.error && (done.error.message + ' ' + JSON.stringify(done.error.details || {}))).slice(0, 300))
  t = view(); const c = attemptOf(t).candidate
  return ok({ candidate: { candidateId: c.candidateId, snapshotDigest: c.identity.snapshotDigest, manifestDigest: c.manifestDigest || null } })
}

/**
 * The runtime-side import configuration. Scrubbing the host environment proves nothing: the Sentry runtime may live behind a VM boundary and a host
 * variable never crosses it. A probe therefore asks the RUNTIME's own side (read-only, one fixed question) and reports `unset`, `0`, `1` or `unknown`. The
 * verifier accepts only `unset`/`0` AND requires `hashVersion 2` in every result.
 *
 * `createRuntimeProbe` is backend-neutral: `readEnvironment` is supplied by the composition root for whichever backend runs Sentry and answers with the raw
 * value of SENTRY_IMPORT_INCLUDE_ALL as seen by the runtime ({ present:false } | { present:true, value } ), or throws/returns nothing when it cannot tell.
 */
function createRuntimeProbe({ readEnvironment, via = 'runtime' }) {
  if (typeof readEnvironment !== 'function') throw new Error('a runtime probe needs a readEnvironment function')
  return async function probe() {
    let r
    try { r = await readEnvironment() } catch { return { includeAllImport: 'unknown', via } }
    if (!r || typeof r !== 'object') return { includeAllImport: 'unknown', via }
    if (r.present === false) return { includeAllImport: 'unset', via }
    if (r.present === true && typeof r.value === 'string' && r.value !== '') return { includeAllImport: r.value.slice(0, 12), via }
    return { includeAllImport: 'unknown', via }
  }
}

/**
 * DEVELOPMENT-ONLY adapter for the previous (Lima) backend, kept so the P1 conformance harness keeps working. It is NOT part of the backend-independent
 * integration: nothing in the verifier, ledger, repair or acceptance code calls it, and the Native VZ backend supplies its own `readEnvironment`.
 */
/** `limactl`/`limaHome`/`home`: the Lima installation that RUNS the instance (the desktop app's bundled limactl and its own Lima home, R4); defaults: PATH's limactl, the process's LIMA_HOME and HOME. */
function createLimaRuntimeProbe({ instance, limactl = 'limactl', limaHome, home, run, timeoutMs = 20000 }) {
  if (typeof instance !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(instance)) throw new Error('invalid Lima instance name')
  const argv = ['shell', '--workdir', '/tmp', instance, 'sh', '-c', 'if [ -n "${SENTRY_IMPORT_INCLUDE_ALL+x}" ]; then printf "set:%s" "$SENTRY_IMPORT_INCLUDE_ALL"; else printf unset; fi']
  const exec = run || ((cmd, args) => new Promise((resolve) => {
    let child; try { child = require('node:child_process').spawn(cmd, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: home || process.env.HOME, LIMA_HOME: limaHome || process.env.LIMA_HOME } }) } catch { resolve({ code: null, out: '' }); return }
    let out = ''; const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, timeoutMs)
    child.stdout.on('data', (d) => { if (out.length < 200) out += d })
    child.on('error', () => { clearTimeout(timer); resolve({ code: null, out: '' }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }) })
  }))
  return async function probe() {
    const r = await exec(limactl, argv)
    if (!r || r.code !== 0) return { includeAllImport: 'unknown', via: 'limactl' }
    const text = String(r.out).trim()
    if (text === 'unset') return { includeAllImport: 'unset', via: 'limactl' }
    const m = /^set:(.*)$/.exec(text)
    return { includeAllImport: m ? (m[1] === '' ? 'unknown' : m[1].slice(0, 12)) : 'unknown', via: 'limactl' }
  }
}

module.exports = { createFoundationNovaFacade, driveOwner, createSnapshotCandidateSource, createTaskJournalFacade, createSentryHoldBridge, createSentryShadow, createRuntimeProbe, createLimaRuntimeProbe }

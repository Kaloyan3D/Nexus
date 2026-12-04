'use strict'

/**
 * nexus/sentry-ledger — the Controller-owned, durable FEATURE VERIFICATION LEDGER.
 *
 * A feature spans several Nova tasks (A1, A2, …), and a task journal is per task; the cross-task facts a Sentry integration needs —
 * which candidate is the accepted feature baseline, which Sentry revision holds which candidate, what is in flight, which findings are
 * outstanding, whether the final Full-depth QA is still required — therefore live here, in one append-only, hash-chained journal per
 * feature (`<data>/nexus/nova/sentry/features/<ft_…>/ledger.jsonl`). It reuses the N01 discipline and the N01 ownership fence:
 *   - one JSON record per line `{v,seq,prev,type,featureId,gen,at,…,hash}`; hash = sha256(canonical record without `hash`); every
 *     mutation is acknowledged only after the line is written and fsynced; a torn tail is `torn-tail` (valid prefix readable, writes
 *     refused until `recover()`); any other damage is `corrupt` and refuses every mutation; a mutation under an operation key replays
 *     idempotently;
 *   - writable only while the host holds the installation lock under the generation it opened under and `epoch.json` still names it;
 *   - the REDUCER enforces the rules, on every append AND every replay, so a hand-edited ledger that breaks them is `corrupt`, never
 *     believed: effects are intended before they are dispatched; an outcome is `succeeded|failed|uncertain` and an uncertain effect
 *     blocks every further effect until resolved from evidence; a project update never overlaps a non-terminal run; one holder owns the
 *     project lease; a run is registered only for a succeeded run-start; a candidate is accepted only after its verification concluded
 *     with a usable disposition; the feature is completed only by a trusted authority from accepted tasks; the final QA is planned only
 *     after that completion.
 * It is not Sentry's database (never read) and not the task authority (N01 still owns every task); it records what Nexus decided,
 * issued and observed, and it is the memory the verifier recovers from after a crash.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const SCHEMA = 'nexus.sentry-ledger/1'
const FEATURE_ID = /^ft_[0-9a-f]{12,40}$/
const TASK_ID = require('./contracts.cjs').ID_PATTERNS.task
const OP_KEY = /^[A-Za-z0-9._:-]{1,128}$/
const SHA = /^[0-9a-f]{64}$/
const EFFECT_KINDS = Object.freeze(['project-add', 'project-update', 'run-start', 'run-retest', 'run-cancel'])
const TERMINAL = Object.freeze(['completed', 'partial', 'failed', 'cancelled'])
const DISPOSITIONS = Object.freeze(['not-required', 'evidence-accepted', 'evidence-rejected', 'evidence-unavailable', 'unavailable', 'held', 'abandoned'])
const ACCEPTABLE = Object.freeze(['not-required', 'evidence-accepted'])
const TRUSTED_AUTHORITY = Object.freeze(['operator', 'controller'])
const FINDING_STATES = Object.freeze(['outstanding', 'still-reproduces', 'retest-inconclusive', 'resolved-by-retest', 'acknowledged'])
const OPEN_FINDING = Object.freeze(['outstanding', 'still-reproduces', 'retest-inconclusive'])
const TRIAGE_CLASSES = Object.freeze(['actionable', 'uncertain', 'potential-duplicate', 'insufficient-evidence', 'acknowledged-risk'])
const CYCLE_OUTCOMES = Object.freeze(['verified', 'unverified', 'no-change', 'allowance-violation', 'budget-exceeded', 'failed', 'abandoned'])
const RETEST_MAX = 12
const sameCandidate = (a, b) => Boolean(a && b && a.candidateId === b.candidateId && a.snapshotDigest === b.snapshotDigest)

class LedgerError extends Error { constructor(code, message, details) { super(message); this.name = 'LedgerError'; this.code = code; if (details) this.details = details } }
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))
const recordHash = (r) => { const { hash, ...rest } = r; return sha256(canonical(rest)) }
const newFeatureId = () => 'ft_' + crypto.randomBytes(12).toString('hex')

function fsyncDir(dir) { if (process.platform === 'win32') return; const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }

function blank(featureId) {
  return { featureId, residuals: [], seq: 0, headHash: null, created: null, tasks: {}, taskOrder: [], attempts: {}, accepted: [], revisions: {}, currentRevisionId: null, projectId: null, runs: {}, effects: {}, lease: null, findings: {}, completed: null, finalAttempts: 0, opKeys: {}, holds: [], retests: {}, retestOrder: [], repair: { limits: null, cycles: [], scans: 0 }, escalations: [], abandoned: {}, recoveries: {}, owner: null, featureAccepted: null, featureRejected: null, reopened: 0, triagePolicy: null }
}
const bad = (m) => { throw new LedgerError('ILLEGAL_RECORD', m) }
const need = (cond, m) => { if (!cond) bad(m) }
const unresolved = (s) => Object.values(s.effects).filter((e) => e.state === 'intended' || e.state === 'uncertain')

/** External Sentry scans spent after a repair began count against its budget (a retest and a run each are one scan). */
function countScan(s) {
  if (!s.repair.limits) return
  s.repair.scans += 1
  need(s.repair.scans <= s.repair.limits.maxScans, 'the external Sentry scan budget is exhausted')
}
/**
 * Residual acceptance by policy (owner request 2026-12-03): when the repair limits are used up and only minor findings are left, the Controller may accept the
 * feature WITH those findings. They are not resolved and not acknowledged: they stay in their own state, carry `residual`, and are reported as known findings.
 * Never above the configured severity, never a finding of unknown severity, and never anything that looks like security or data integrity.
 */
const SEVERITY_RANK = Object.freeze({ info: 1, low: 2, medium: 3, high: 4, critical: 5 })
const RESIDUAL_LEVELS = Object.freeze(['none', 'info', 'low', 'medium'])
const RESIDUAL_ESCALATIONS = Object.freeze(['cycle-limit', 'scan-budget', 'time-limit', 'repair-budget-exceeded', 'recurring-finding'])
const SENSITIVE = /secur|vulnerab|auth|permission|privilege|access[- ]?control|inject|xss|csrf|ssrf|secret|credential|password|token|leak|exposure|privacy|pii|personal data|encrypt|crypto|integrity|data[- ]?loss|\blost\b|\bloses?\b|overwrit|wipe|corrupt|payment|billing|money/i
function residualEligible(f, upTo) {
  const max = SEVERITY_RANK[upTo] || 0; const rank = SEVERITY_RANK[String(f && f.severity || '').toLowerCase()] || 0
  if (!max || !rank || rank > max) return false
  return !SENSITIVE.test([f.category, f.title, f.message].filter((x) => typeof x === 'string').join(' '))
}
/** A finding no longer blocks acceptance: a trustworthy retest resolved it, an operator acknowledged it, it was accepted as a residual by policy, or it duplicates one that is clear. */
function findingClear(s, f) {
  if (f.state === 'resolved-by-retest' || f.state === 'acknowledged' || f.residual) return true
  if (f.triage && f.triage.class === 'potential-duplicate' && f.triage.duplicateOf && s.findings[f.triage.duplicateOf] && s.findings[f.triage.duplicateOf] !== f) { const p = s.findings[f.triage.duplicateOf]; return p.state === 'resolved-by-retest' || p.state === 'acknowledged' }
  return false
}

/** The reducer: applies one record to the reduced feature state, enforcing the ledger's rules. Throws ILLEGAL_RECORD. */
function reduce(s, r) {
  switch (r.type) {
    case 'feature_created':
      need(s.seq === 0 && !s.created, 'feature already created')
      s.created = { seq: r.seq, by: r.by }
      break
    case 'task_registered':
      need(s.created, 'no feature'); need(TASK_ID.test(r.taskId), 'bad task id'); need(!s.tasks[r.taskId], 'task already registered')
      s.tasks[r.taskId] = { order: s.taskOrder.length, registeredSeq: r.seq }; s.taskOrder.push(r.taskId)
      break
    case 'lease_acquired':
      need(typeof r.holder === 'string' && r.holder, 'lease needs a holder'); need(!s.lease || s.lease.holder === r.holder, 'the project lease is held by another holder')
      s.lease = { holder: r.holder, gen: r.gen, seq: r.seq, purpose: String(r.purpose || '') }
      break
    case 'lease_released':
      need(s.lease && s.lease.holder === r.holder, 'the lease is not held by this holder'); need(unresolved(s).length === 0, 'the lease cannot be released with an unresolved effect')
      s.lease = null
      break
    case 'lease_taken_over':
      need(s.lease && s.lease.gen !== r.gen, 'only a lease of a previous host generation can be taken over'); need(unresolved(s).length === 0, 'a lease with an unresolved effect cannot be taken over: reconcile first')
      s.lease = { holder: r.holder, gen: r.gen, seq: r.seq, purpose: 'takeover' }
      break
    case 'plan_recorded': {
      need(s.created, 'no feature'); const key = r.attemptKey
      need(typeof key === 'string' && OP_KEY.test(key.replace(/\//g, ':')), 'bad attempt key'); need(!s.attempts[key], 'attempt already planned')
      need(['standalone', 'feature-first', 'feature-subsequent', 'feature-final'].includes(r.positionKind), 'bad position')
      need(['deterministic-only', 'full-fast', 'targeted-fast', 'full-full'].includes(r.profile), 'bad profile')
      if (r.positionKind !== 'feature-final') { need(s.tasks[r.taskId], 'task is not registered in this feature'); need(!s.abandoned[r.taskId], 'the task was abandoned') }
      if (r.positionKind === 'feature-final') {
        need(s.completed, 'the final QA needs the feature to be completed first'); need(r.profile === 'full-full', 'the final QA profile is full-full')
        // an owner-backed final QA carries the feature-owner task's identity, so its effects are N01 effects of that task; the ownerless P1 form stays valid
        if (r.taskId) need(s.owner && s.owner.taskId === r.taskId && s.owner.attemptId === r.attemptId, 'the final QA names a task that is not the feature owner')
      } else need(r.profile !== 'full-full', 'only the final QA uses full-full')
      if (r.positionKind === 'feature-subsequent') need(s.accepted.length > 0, 'a subsequent task needs an accepted baseline')
      if (r.positionKind === 'feature-first') need(s.accepted.filter((a) => a.sentry).length === 0, 'the first Sentry task of a feature has no accepted Sentry baseline')
      if (r.positionKind === 'feature-final') s.finalAttempts += 1
      s.attempts[key] = { key, taskId: r.taskId || null, attemptId: r.attemptId, candidate: r.candidate, expectedHash: r.expectedHash || null, modeDigest: r.modeDigest || null, treeDigest: r.treeDigest || null, ownerBacked: r.positionKind === 'feature-final' && Boolean(r.taskId), positionKind: r.positionKind, profile: r.profile, policyVersion: r.policyVersion, policyDigest: r.policyDigest, baseline: r.baseline || null, plan: r.plan, planSeq: r.seq, revisionId: null, runs: [], evidence: null, conclusion: null, accepted: false }
      break
    }
    case 'effect_intent': {
      need(EFFECT_KINDS.includes(r.kind), 'bad effect kind'); need(OP_KEY.test(r.opKey), 'bad op key'); need(!s.effects[r.opKey], 'effect already intended')
      need(s.lease && s.lease.holder === r.holder, 'an effect needs the project lease'); need(s.attempts[r.attemptKey], 'unknown attempt')
      const open = unresolved(s)
      if (r.kind !== 'run-cancel') need(open.length === 0, 'an unresolved effect blocks every further effect: ' + (open[0] && open[0].kind))
      else need(!open.some((e) => e.kind === 'run-cancel') && !open.some((e) => e.state === 'uncertain'), 'an unresolved effect blocks cancellation')
      if (r.kind === 'project-add' || r.kind === 'project-update') need(!Object.values(s.runs).some((x) => !TERMINAL.includes(x.status)), 'a project update never overlaps an active Sentry run')
      if (r.kind === 'project-update') need(s.projectId, 'there is no Sentry project to update')
      if (r.kind === 'run-retest') {
        const t = s.retests[r.retestKey]; need(t && t.attemptKey === r.attemptKey, 'a retest effect names a planned retest of this attempt'); need(!t.runId, 'the retest already has a run')
        need(s.currentRevisionId === t.revisionId, 'a retest operates on the current revision, which is no longer the one it was planned for')
        need(!Object.values(s.runs).some((x) => !TERMINAL.includes(x.status)), 'a retest never overlaps an active Sentry run')
      }
      if (r.kind === 'project-add') need(!s.projectId, 'the feature already has a Sentry project')
      s.effects[r.opKey] = { opKey: r.opKey, kind: r.kind, attemptKey: r.attemptKey, retestKey: r.retestKey || null, state: 'intended', intentSeq: r.seq, params: r.params || {}, pre: r.pre || {}, nonce: r.nonce || null, gen: r.gen }
      break
    }
    case 'effect_outcome': {
      const e = s.effects[r.opKey]; need(e, 'unknown effect'); need(e.state === 'intended', 'the effect is not awaiting an outcome'); need(['succeeded', 'failed', 'uncertain'].includes(r.outcome), 'bad outcome')
      e.state = r.outcome; e.outcomeSeq = r.seq; e.result = r.result || {}; e.reason = r.reason || null
      break
    }
    case 'effect_resolved': {
      const e = s.effects[r.opKey]; need(e, 'unknown effect'); need(e.state === 'uncertain', 'only an uncertain effect is resolved'); need(['succeeded', 'failed'].includes(r.resolution), 'bad resolution')
      need(r.by && ['reconciliation', 'operator'].includes(r.by.kind), 'a resolution needs its basis'); if (r.by.kind === 'operator') need(typeof r.by.operatorId === 'string' && r.by.operatorId, 'an operator resolution names the operator')
      e.state = r.resolution; e.resolved = { by: r.by, observed: r.observed || {}, seq: r.seq }
      break
    }
    case 'project_bound':
      need(!s.projectId || s.projectId === r.projectId, 'the feature is bound to another Sentry project'); s.projectId = r.projectId
      break
    case 'revision_bound': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(/^rev_[0-9A-HJKMNP-TV-Z]{26}$/.test(r.revisionId), 'bad revision id'); need(SHA.test(r.contentHash), 'bad content hash')
      need(!s.revisions[r.revisionId], 'revision already bound'); need(r.projectId === s.projectId, 'revision of another project')
      const matches = r.hashMatches !== false && (!r.expectedHash || r.expectedHash === r.contentHash)
      need(matches || r.hashMatches === false, 'hashMatches must be recorded as false when the hashes differ')
      s.revisions[r.revisionId] = { revisionId: r.revisionId, projectId: r.projectId, contentHash: r.contentHash, expectedHash: r.expectedHash || null, modeDigest: r.modeDigest || null, hashMatches: matches, candidate: a.candidate, attemptKey: a.key, source: r.source, seq: r.seq }
      // Sentry's current revision is what it is; the attempt is bound to it only when the hash is the candidate's
      if (matches) a.revisionId = r.revisionId
      s.currentRevisionId = r.revisionId
      break
    }
    case 'revision_reused': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(s.revisions[r.revisionId] && s.revisions[r.revisionId].hashMatches !== false, 'unknown or hash-mismatched revision'); need(s.currentRevisionId === r.revisionId, 'only the revision Sentry currently holds can be reused')
      // Sentry's contentHash ignores file modes: a revision is reused only when the executable-permission digest is the candidate's too
      need((r.modeDigest || null) === (s.revisions[r.revisionId].modeDigest || null) && (a.modeDigest || null) === (s.revisions[r.revisionId].modeDigest || null), 'the revision was imported with different file modes')
      a.revisionId = r.revisionId
      break
    }
    case 'run_registered': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); const e = s.effects[r.opKey]
      need(e && e.kind === 'run-start' && e.attemptKey === a.key && (e.state === 'succeeded'), 'a run is registered only for a succeeded run-start of this attempt')
      need(a.revisionId === r.revisionId, 'the run names another revision than the attempt'); need(!s.runs[r.runId], 'run already registered')
      s.runs[r.runId] = { runId: r.runId, attemptKey: a.key, revisionId: r.revisionId, mode: r.mode, depth: r.depth, nonce: e.nonce, status: r.status || 'agents_running', seq: r.seq, opKey: r.opKey }; a.runs.push(r.runId)
      countScan(s)
      break
    }
    case 'run_observed': {
      const x = s.runs[r.runId]; need(x, 'unknown run'); need(!TERMINAL.includes(x.status), 'a terminal run does not change'); x.status = r.status; x.observedSeq = r.seq
      break
    }
    case 'evidence_ingested': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); const x = s.runs[r.runId]; need(x && x.attemptKey === a.key, 'unknown run for this attempt'); need(TERMINAL.includes(x.status), 'evidence needs a terminal run')
      a.evidence = { runId: r.runId, outcome: r.outcome, accepted: r.accepted === true, evidenceClass: r.evidenceClass, digest: r.digest, rawBytes: r.rawBytes, facts: r.facts, agents: r.agents, reasons: r.reasons, seq: r.seq }
      for (const f of r.findings || []) { const k = r.runId + ':' + f.findingId; need(!s.findings[k], 'finding already recorded'); s.findings[k] = { ...f, key: k, runId: r.runId, attemptKey: a.key, revisionId: x.revisionId, state: 'outstanding', triage: null, retest: null } }
      break
    }
    case 'verification_concluded': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(!a.conclusion, 'the verification already concluded'); need(DISPOSITIONS.includes(r.disposition), 'bad disposition')
      if (r.disposition === 'evidence-accepted') need(a.evidence && a.evidence.accepted === true, 'accepted disposition needs accepted evidence')
      if (r.disposition === 'not-required') need(a.profile === 'deterministic-only', 'only the deterministic profile is not-required')
      if (a.profile !== 'deterministic-only' && r.disposition === 'evidence-rejected') need(a.evidence && a.evidence.accepted !== true, 'rejected disposition needs rejected evidence')
      a.conclusion = { disposition: r.disposition, reason: r.reason || null, seq: r.seq }
      break
    }
    case 'candidate_accepted': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(a.positionKind !== 'feature-final', 'the final QA does not accept a candidate'); need(a.conclusion && ACCEPTABLE.includes(a.conclusion.disposition), 'a candidate is accepted only after a usable verification'); need(!a.accepted, 'already accepted')
      need(r.n03 && r.n03.outcome === 'passed', 'acceptance needs the N03 verdict')
      a.accepted = true
      s.accepted.push({ taskId: a.taskId, attemptKey: a.key, attemptId: a.attemptId, candidate: a.candidate, expectedHash: a.expectedHash, sentry: a.profile !== 'deterministic-only', revisionId: a.revisionId, profile: a.profile, evidenceClass: a.evidence ? a.evidence.evidenceClass : null, acceptedSeq: r.seq, n03: r.n03 })
      break
    }
    case 'candidate_rejected': { const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(!a.accepted, 'an accepted candidate is not rejected'); a.rejected = { reason: String(r.reason || ''), seq: r.seq }; break }
    case 'hold_marked': { const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); s.holds.push({ index: s.holds.length, attemptKey: a.key, reason: String(r.reason || ''), seq: r.seq, cleared: null }); break }
    case 'hold_cleared': { const h = s.holds[r.index]; need(h && !h.cleared, 'no such open hold'); need(r.by && r.by.kind === 'operator' && typeof r.by.operatorId === 'string' && r.by.operatorId, 'a hold is cleared by an authenticated operator'); need(typeof r.reason === 'string' && r.reason.length >= 10, 'clearing a hold states the reason'); h.cleared = { by: r.by, reason: r.reason, seq: r.seq }; break }
    case 'feature_completed': {
      need(!s.completed, 'the feature is already completed'); need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'the feature is completed only by a trusted authority, never by a claim')
      if (r.authority.kind === 'operator') need(typeof r.authority.operatorId === 'string' && r.authority.operatorId, 'an operator completion names the operator')
      const live = s.taskOrder.filter((t) => !s.abandoned[t])
      need(live.length > 0, 'a feature without tasks cannot be completed')
      need(!s.repair.cycles.some((c) => c.status === 'open'), 'a repair cycle is still open')
      need(!s.escalations.some((e) => !e.resolved), 'an escalation awaits an operator')
      for (const t of live) need(s.accepted.some((x) => x.taskId === t), 'task ' + t + ' has no accepted candidate')
      need(Array.isArray(r.taskStates) && r.taskStates.length === live.length && r.taskStates.every((x) => ['ready_to_complete', 'complete'].includes(x.state)), 'every task must be authoritatively ready or complete in its own journal')
      // a completion decided by the feature plan gate is bound to the exact candidate it was decided on
      if (r.gate) need(SHA.test(String(r.gate.planDigest)) && SHA.test(String(r.gate.evaluationDigest)) && sameCandidate(r.gate.candidate, s.accepted[s.accepted.length - 1].candidate), 'the completion gate was decided on another candidate')
      s.completed = { seq: r.seq, authority: r.authority, taskStates: r.taskStates, headCandidate: s.accepted[s.accepted.length - 1].candidate, gate: r.gate || null }
      break
    }
    // ── P2: findings, triage, retest, repair, ownership, feature acceptance ─────────────────────────────────────────────────────────
    case 'findings_triaged': {
      need(Array.isArray(r.entries) && r.entries.length > 0, 'a triage record names findings'); need(typeof r.policyVersion === 'string' && SHA.test(String(r.policyDigest)), 'a triage record names the policy version and digest')
      for (const en of r.entries) {
        const f = s.findings[en.key]; need(f, 'triage of an unknown finding'); need(TRIAGE_CLASSES.includes(en.class), 'bad triage class')
        // only an operator acknowledgement makes acknowledged-risk; the policy never does, and never re-triages away an acknowledgement
        need(en.class !== 'acknowledged-risk' || f.state === 'acknowledged', 'acknowledged-risk follows only an operator acknowledgement'); need(!(f.state === 'acknowledged' && en.class !== 'acknowledged-risk'), 'an acknowledged finding stays acknowledged-risk')
        f.triage = { class: en.class, reasons: (en.reasons || []).slice(0, 8), duplicateOf: en.duplicateOf || null, corroboration: en.corroboration || 1, fingerprint: String(en.fingerprint || ''), recurrence: en.recurrence || null, policyVersion: r.policyVersion, policyDigest: r.policyDigest, seq: r.seq }
      }
      s.triagePolicy = { version: r.policyVersion, digest: r.policyDigest }
      break
    }
    case 'finding_acknowledged': {
      const f = s.findings[r.findingKey]; need(f, 'unknown finding'); need(r.by && r.by.kind === 'operator' && typeof r.by.operatorId === 'string' && r.by.operatorId, 'a finding is acknowledged only by an authenticated operator'); need(typeof r.reason === 'string' && r.reason.length >= 10, 'an acknowledgement states its reason'); need(f.state !== 'acknowledged', 'already acknowledged')
      f.state = 'acknowledged'; f.acknowledged = { operatorId: r.by.operatorId, reason: r.reason, seq: r.seq }
      if (f.triage) f.triage = { ...f.triage, class: 'acknowledged-risk', reasons: ['acknowledged-by-an-authenticated-operator'] }
      break
    }
    case 'retest_planned': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(!s.retests[r.retestKey], 'retest already planned'); need(typeof r.retestKey === 'string' && OP_KEY.test(r.retestKey), 'bad retest key')
      need(Array.isArray(r.items) && r.items.length >= 1 && r.items.length <= RETEST_MAX, 'a retest takes 1..' + RETEST_MAX + ' findings'); need(r.who === 'reporter' || r.who === 'all', 'bad retest agent selection')
      // PROOF the current Sentry revision is the intended repaired candidate: the attempt is bound to it, it is hash-verified and imported with the candidate's own modes
      const rev = s.revisions[r.revisionId]
      need(rev && rev.hashMatches !== false && a.revisionId === r.revisionId && s.currentRevisionId === r.revisionId, 'the current Sentry revision is not the revision of the candidate to retest')
      need(rev.contentHash === r.contentHash && (!a.expectedHash || rev.contentHash === a.expectedHash), 'the revision content hash is not the candidate\'s'); need((rev.modeDigest || null) === (a.modeDigest || null), 'the revision file modes are not the candidate\'s')
      need(sameCandidate(rev.candidate, a.candidate) || (rev.expectedHash === a.expectedHash && (rev.modeDigest || null) === (a.modeDigest || null)), 'the revision does not hold this candidate')
      need(!s.abandoned[a.taskId], 'the candidate\'s task was abandoned')
      const seen = new Set()
      for (const it of r.items) {
        const f = s.findings[it.runId + ':' + it.findingId]; need(f, 'a retest names an unknown finding'); need(OPEN_FINDING.includes(f.state), 'a retest names only open findings (not resolved or acknowledged)'); need(!seen.has(it.findingId), 'a finding is listed once'); seen.add(it.findingId)
        need(it.agentStackId === f.sourceAgentStackId, 'a retest item names the finding\'s reporting agent')
      }
      s.retests[r.retestKey] = { retestKey: r.retestKey, attemptKey: a.key, revisionId: r.revisionId, contentHash: r.contentHash, items: r.items.map((x) => ({ runId: x.runId, findingId: x.findingId, agentStackId: x.agentStackId })), who: r.who, agents: r.agents || [], timeoutMs: r.timeoutMs || null, plannedSeq: r.seq, runId: null, conclusion: null }
      s.retestOrder.push(r.retestKey)
      break
    }
    case 'retest_run_registered': {
      const t = s.retests[r.retestKey]; need(t, 'unknown retest'); need(!t.runId, 'the retest already has a run'); const e = s.effects[r.opKey]
      need(e && e.kind === 'run-retest' && e.retestKey === t.retestKey && e.state === 'succeeded', 'a retest run is registered only for a succeeded run-retest effect of this retest'); need(!s.runs[r.runId], 'run already registered')
      need(s.currentRevisionId === t.revisionId, 'the current revision changed under the retest')
      s.runs[r.runId] = { runId: r.runId, attemptKey: t.attemptKey, revisionId: t.revisionId, mode: 'full', depth: null, retestKey: t.retestKey, nonce: null, status: r.status || 'agents_running', seq: r.seq, opKey: r.opKey }; t.runId = r.runId
      countScan(s)
      break
    }
    case 'retest_concluded': {
      const t = s.retests[r.retestKey]; need(t, 'unknown retest'); need(!t.conclusion, 'the retest already concluded'); const x = s.runs[r.runId]; need(x && x.retestKey === t.retestKey && t.runId === r.runId, 'the run is not this retest\'s run'); need(TERMINAL.includes(x.status), 'a retest conclusion needs a terminal run')
      // stale evidence is never accepted: the verdicts belong to the revision the retest was planned for, which must still be current
      need(r.revisionId === t.revisionId && s.currentRevisionId === t.revisionId, 'the retest result belongs to a revision that is not the current one')
      need(Array.isArray(r.verdicts), 'verdicts are required')
      for (const f of r.findings || []) { const k = r.runId + ':' + f.findingId; need(!s.findings[k], 'finding already recorded'); s.findings[k] = { ...f, key: k, runId: r.runId, attemptKey: t.attemptKey, revisionId: t.revisionId, state: 'outstanding', triage: null, retest: null } }
      const want = new Set(t.items.map((i) => i.runId + ':' + i.findingId))
      for (const v of r.verdicts) { need(want.has(v.sourceRunId + ':' + v.findingId), 'a verdict names a finding that was not retested'); need(['still_reproduces', 'no_longer_reproduces', 'cannot_tell'].includes(v.verdict), 'bad verdict') }
      need(new Set(r.verdicts.map((v) => v.findingId)).size === r.verdicts.length, 'a finding has one verdict')
      if (r.accepted === true) need(r.verdicts.length === t.items.length, 'an accepted retest answers every finding')
      t.conclusion = { runId: r.runId, outcome: r.outcome, accepted: r.accepted === true, evidenceClass: r.evidenceClass, digest: r.digest, rawBytes: r.rawBytes, reasons: r.reasons || [], agents: r.agents || [], seq: r.seq }
      for (const it of t.items) {
        const k = it.runId + ':' + it.findingId; const f = s.findings[k]; const v = r.verdicts.find((y) => y.findingId === it.findingId)
        // a rejected/partial/failed retest leaves every finding open: nothing is resolved without trustworthy evidence
        const verdict = r.accepted === true && v ? v.verdict : 'cannot_tell'
        if (f.state === 'acknowledged') continue
        f.state = verdict === 'no_longer_reproduces' ? 'resolved-by-retest' : verdict === 'still_reproduces' ? 'still-reproduces' : 'retest-inconclusive'
        f.retest = { retestKey: t.retestKey, runId: r.runId, revisionId: t.revisionId, contentHash: t.contentHash, verdict, perAgent: v ? (v.perAgent || []).slice(0, 6) : [], accepted: r.accepted === true, seq: r.seq }
      }
      break
    }
    case 'repair_cycle_started': {
      const rp = s.repair; need(Array.isArray(r.findingKeys) && r.findingKeys.length >= 1, 'a repair cycle names findings'); need(r.cycle === rp.cycles.length + 1, 'cycles are numbered in order')
      need(!rp.cycles.some((c) => c.status === 'open'), 'a repair cycle is already open'); need(!s.completed, 'a repair does not start in a completed feature (it must be reopened first)')
      const lim = r.limits; need(lim && Number.isInteger(lim.maxCycles) && Number.isInteger(lim.maxPerFinding) && Number.isInteger(lim.maxScans) && Number.isInteger(lim.findingsPerCycle), 'a repair cycle carries its limits')
      if (!rp.limits) rp.limits = { ...lim }; else need(canonical(Object.fromEntries(Object.entries(lim).filter(([k]) => k !== 'maxCycles'))) === canonical(Object.fromEntries(Object.entries(rp.limits).filter(([k]) => k !== 'maxCycles'))), 'the repair limits cannot be changed by a cycle')
      need(rp.cycles.length < rp.limits.maxCycles, 'the repair cycle limit is reached'); need(r.findingKeys.length <= rp.limits.findingsPerCycle, 'too many findings in one repair cycle'); need(!s.escalations.some((e) => !e.resolved), 'an escalation awaits an operator')
      need(rp.scans < rp.limits.maxScans, 'the external Sentry scan budget is exhausted')
      const prints = []
      for (const k of r.findingKeys) {
        const f = s.findings[k]; need(f, 'unknown finding in a repair'); need(f.triage && f.triage.class === 'actionable', 'only a substantiated actionable finding is repaired automatically'); need(['outstanding', 'still-reproduces'].includes(f.state), 'the finding is not open for repair')
        const attempts = rp.cycles.filter((c) => c.fingerprints.includes(f.triage.fingerprint)).length
        need(attempts < rp.limits.maxPerFinding, 'a recurring finding exceeded its repair attempts: escalate to an operator'); prints.push(f.triage.fingerprint)
      }
      rp.cycles.push({ cycle: r.cycle, status: 'open', findingKeys: r.findingKeys.slice(), fingerprints: prints, baseAttemptKey: r.baseAttemptKey || null, allowanceDigest: r.allowanceDigest || null, briefDigest: r.briefDigest || null, taskId: null, attemptKey: null, outcome: null, startedSeq: r.seq, startedAt: r.at || null })
      break
    }
    case 'repair_candidate_recorded': {
      const c = s.repair.cycles.find((x) => x.cycle === r.cycle); need(c && c.status === 'open' && c.taskId, 'no open repair cycle with a task'); need(!c.candidate, 'the repair candidate was already recorded')
      c.candidate = r.candidate || null; c.changedPaths = (r.changedPaths || []).slice(0, 40); c.diffDigest = r.diffDigest || null; c.violations = (r.violations || []).slice(0, 8)
      break
    }
    case 'retest_abandoned': {
      const t = s.retests[r.retestKey]; need(t && !t.conclusion, 'no such open retest'); const x = t.runId && s.runs[t.runId]; need(!x || TERMINAL.includes(x.status), 'a retest with an active run is not abandoned')
      t.conclusion = { abandoned: true, reason: String(r.reason || '').slice(0, 200), seq: r.seq }
      break
    }
    case 'repair_task_bound': {
      const c = s.repair.cycles.find((x) => x.cycle === r.cycle); need(c && c.status === 'open', 'no such open repair cycle'); need(!c.taskId, 'the cycle already has a task'); need(TASK_ID.test(r.taskId), 'bad task id'); need(!Object.values(s.repair.cycles).some((x) => x.taskId === r.taskId), 'the task belongs to another cycle')
      c.taskId = r.taskId; c.workspaceDigest = r.workspaceDigest || null
      break
    }
    case 'repair_cycle_ended': {
      const c = s.repair.cycles.find((x) => x.cycle === r.cycle); need(c && c.status === 'open', 'no such open repair cycle'); need(CYCLE_OUTCOMES.includes(r.outcome), 'bad repair outcome')
      if (r.outcome === 'verified' || r.outcome === 'unverified') { need(typeof r.attemptKey === 'string' && s.attempts[r.attemptKey] && s.attempts[r.attemptKey].taskId === c.taskId, 'a produced repair candidate names its attempt'); c.attemptKey = r.attemptKey }
      if (r.outcome === 'verified') { const a = s.attempts[c.attemptKey]; need(a.accepted === true, 'a verified repair candidate is accepted into the baseline') }
      c.status = 'ended'; c.outcome = r.outcome; c.reason = String(r.reason || '').slice(0, 300); if (r.violations) c.violations = r.violations.slice(0, 8); if (r.changedPaths) c.changedPaths = r.changedPaths.slice(0, 40); if (r.diffDigest) c.diffDigest = r.diffDigest; c.usage = r.usage || null; c.endedSeq = r.seq
      break
    }
    // NX-01A: a Controller-planned recovery task is linked to ONE failed task of this feature. No chains: a recovery task is never itself
    // recovered, and a task already linked (or recovering another) is never linked again.
    case 'task_recovery_linked': {
      need(s.tasks[r.failedTaskId] && s.tasks[r.recoveryTaskId], 'both tasks must be registered in this feature'); need(r.failedTaskId !== r.recoveryTaskId, 'a task does not recover itself')
      need(!s.accepted.some((x) => x.taskId === r.failedTaskId), 'an accepted task needs no recovery'); need(!s.abandoned[r.failedTaskId], 'an abandoned task is not recovered')
      need(!(s.recoveries || {})[r.failedTaskId], 'the failed task already has a recovery'); need(!Object.values(s.recoveries || {}).some((x) => x.recoveryTaskId === r.recoveryTaskId || x.recoveryTaskId === r.failedTaskId), 'no recovery chains')
      need(!s.accepted.some((x) => x.taskId === r.recoveryTaskId), 'the recovery task must be linked before it is accepted')
      s.recoveries = s.recoveries || {}; s.recoveries[r.failedTaskId] = { recoveryTaskId: r.recoveryTaskId, cause: String(r.cause || '').slice(0, 80), seq: r.seq }
      break
    }
    case 'task_abandoned': {
      need(s.tasks[r.taskId], 'unknown task'); need(!s.accepted.some((x) => x.taskId === r.taskId), 'an accepted task is not abandoned'); need(!s.abandoned[r.taskId], 'already abandoned'); need(['repair-cycle', 'operator', 'superseded-by-recovery'].includes(r.cause), 'bad cause')
      // only the linked recovery task, once ACCEPTED (fresh N03, review and Sentry evidence), supersedes the failed task; its history stays
      if (r.cause === 'superseded-by-recovery') { const link = (s.recoveries || {})[r.taskId]; need(link && r.by === link.recoveryTaskId, 'superseded only by its linked recovery task'); need(s.accepted.some((x) => x.taskId === link.recoveryTaskId), 'the recovery task is not accepted') }
      need(r.cause !== 'repair-cycle' || s.repair.cycles.some((c) => c.taskId === r.taskId && c.status === 'ended' && !['verified', 'unverified'].includes(c.outcome)) || s.repair.cycles.some((c) => c.taskId === r.taskId && c.outcome === 'unverified'), 'only a task of an ended, unsuccessful repair cycle is abandoned by the Controller')
      if (r.cause === 'operator') need(r.by && r.by.kind === 'operator' && r.by.operatorId, 'an operator abandonment names the operator')
      s.abandoned[r.taskId] = { cause: r.cause, reason: String(r.reason || '').slice(0, 200), seq: r.seq, ...(r.by ? { by: r.by } : {}) }
      break
    }
    case 'escalation_recorded': {
      need(typeof r.code === 'string' && r.code, 'an escalation has a code'); need(Array.isArray(r.findingKeys), 'an escalation names findings')
      s.escalations.push({ index: s.escalations.length, code: r.code, findingKeys: r.findingKeys.slice(0, 20), reason: String(r.reason || '').slice(0, 300), seq: r.seq, resolved: null })
      break
    }
    case 'escalation_resolved': {
      const e = s.escalations[r.index]; need(e && !e.resolved, 'no such open escalation'); need(r.by && r.by.kind === 'operator' && typeof r.by.operatorId === 'string' && r.by.operatorId, 'an escalation is resolved by an authenticated operator')
      need(Number.isInteger(r.grantCycles) && r.grantCycles >= 0 && r.grantCycles <= 2, 'an operator grants at most two more repair cycles'); need(typeof r.reason === 'string' && r.reason.length >= 10, 'a resolution states its reason')
      if (r.grantCycles > 0) { need(s.repair.limits, 'there is no repair budget to extend'); s.repair.limits.maxCycles += r.grantCycles; s.repair.limits.maxPerFinding += r.grantCycles }
      e.resolved = { by: r.by, grantCycles: r.grantCycles, reason: r.reason, seq: r.seq }
      break
    }
    case 'residual_accepted': {
      need(s.created, 'no feature'); need(!s.featureAccepted && !s.featureRejected, 'the feature is already decided')
      need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'a residual is accepted only by a trusted authority')
      need(RESIDUAL_LEVELS.includes(r.upTo) && r.upTo !== 'none', 'a residual acceptance names its policy level')
      need(typeof r.reason === 'string' && r.reason.length >= 10, 'a residual acceptance states its reason')
      need(Array.isArray(r.findingKeys) && Array.isArray(r.escalationIndexes) && (r.findingKeys.length + r.escalationIndexes.length) > 0, 'a residual acceptance names what it accepts')
      need(s.repair.cycles.length > 0 && !s.repair.cycles.some((c) => c.status === 'open'), 'a residual is accepted only after repair was tried and no cycle is open')
      for (const k of r.findingKeys) { const f = s.findings[k]; need(f && !findingClear(s, f), 'a residual names an open finding'); need(residualEligible(f, r.upTo), 'finding ' + k + ' is above the residual policy or sensitive') }
      for (const i of r.escalationIndexes) { const e = s.escalations[i]; need(e && !e.resolved, 'a residual names an open escalation'); need(RESIDUAL_ESCALATIONS.includes(e.code), 'escalation ' + i + ' (' + e.code + ') is not a repair limit') }
      for (const k of r.findingKeys) s.findings[k].residual = { seq: r.seq, upTo: r.upTo }
      for (const i of r.escalationIndexes) s.escalations[i].resolved = { by: { kind: r.authority.kind, policy: 'accept-residual' }, grantCycles: 0, reason: r.reason, seq: r.seq }
      s.residuals.push({ seq: r.seq, upTo: r.upTo, findingKeys: r.findingKeys.slice(), escalationIndexes: r.escalationIndexes.slice(), reason: r.reason })
      break
    }
    case 'owner_bound': {
      need(s.created, 'no feature'); need(!s.owner, 'the feature already has an owner task'); need(TASK_ID.test(r.taskId) && typeof r.attemptId === 'string' && r.attemptId, 'bad owner identity'); need(!s.tasks[r.taskId], 'a feature task cannot be the owner')
      need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'the owner is bound by a trusted authority')
      s.owner = { taskId: r.taskId, attemptId: r.attemptId, seq: r.seq }
      break
    }
    case 'feature_reopened': {
      need(s.completed, 'only a completed feature is reopened'); need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'a feature is reopened by a trusted authority'); need(!s.featureAccepted, 'an accepted feature is not reopened'); need(typeof r.reason === 'string' && r.reason, 'a reopening states its reason')
      s.completed = null; s.reopened += 1
      break
    }
    case 'feature_accepted': {
      need(s.completed, 'the feature is not completed'); need(!s.featureAccepted, 'the feature is already accepted'); need(!s.featureRejected, 'a rejected feature is not accepted')
      need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'a feature is accepted only by a trusted authority, never by a claim'); if (r.authority.kind === 'operator') need(typeof r.authority.operatorId === 'string' && r.authority.operatorId, 'an operator acceptance names the operator')
      need(s.owner && r.owner && r.owner.taskId === s.owner.taskId && r.owner.state === 'complete', 'the feature owner task must be complete in its own journal')
      const fin = s.attempts[r.finalAttemptKey]; need(fin && fin.positionKind === 'feature-final' && fin.profile === 'full-full', 'acceptance names the final Full-depth verification')
      need(fin.conclusion && fin.conclusion.disposition === 'evidence-accepted' && fin.evidence && fin.evidence.accepted === true, 'the final verification has no accepted evidence')
      need(sameCandidate(fin.candidate, s.completed.headCandidate), 'the final verification is not of the exact final candidate'); need(sameCandidate(s.accepted[s.accepted.length - 1].candidate, s.completed.headCandidate), 'the feature baseline moved after completion')
      need(fin.taskId === s.owner.taskId, 'the final verification is not the owner\'s'); need(fin.revisionId && s.revisions[fin.revisionId] && s.revisions[fin.revisionId].hashMatches !== false, 'the final verification has no hash-verified revision')
      need(r.finalTreeDigest && r.finalTreeDigest === fin.treeDigest && r.ownerTreeDigest === fin.treeDigest, 'the owner task\'s candidate content is not the final candidate\'s')
      need(unresolved(s).length === 0, 'an unresolved Sentry effect blocks acceptance'); need(s.holds.every((h) => h.cleared || (h.reason.startsWith('uncertain-sentry-effect:') && unresolved(s).length === 0)), 'an open hold blocks acceptance'); need(!s.escalations.some((e) => !e.resolved), 'an escalation awaits an operator'); need(!s.repair.cycles.some((c) => c.status === 'open'), 'a repair cycle is still open')
      const blocking = Object.values(s.findings).filter((f) => !findingClear(s, f)); need(blocking.length === 0, blocking.length + ' finding(s) are neither resolved by a retest nor acknowledged by an operator')
      if (s.completed.gate) need(r.gate && sameCandidate(r.gate.candidate, s.completed.headCandidate), 'a feature completed through its plan gate is accepted through it, on the same candidate')
      s.featureAccepted = { seq: r.seq, authority: r.authority, finalAttemptKey: fin.key, candidate: fin.candidate, revisionId: fin.revisionId, ownerTaskId: s.owner.taskId, retestsUsed: s.retestOrder.length }
      break
    }
    case 'feature_rejected': {
      need(!s.featureAccepted, 'an accepted feature is not rejected'); need(!s.featureRejected, 'already rejected'); need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'a feature is rejected by a trusted authority'); need(typeof r.reason === 'string' && r.reason, 'a rejection states its reason')
      s.featureRejected = { seq: r.seq, authority: r.authority, reason: String(r.reason).slice(0, 300) }
      break
    }
    default: bad('unknown record type ' + r.type)
  }
  s.seq = r.seq; s.headHash = r.hash
  return s
}

function replayText(featureId, text) {
  const state = blank(featureId)
  if (text === '') return { state, health: 'ok', validBytes: 0 }
  const lines = text.split('\n'); const endsClean = text.endsWith('\n'); if (endsClean) lines.pop()
  let valid = 0; let prev = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]; const last = i === lines.length - 1
    let r
    try { r = JSON.parse(line) } catch { if (last && !endsClean) return { state, health: 'torn-tail', validBytes: valid }; return { state, health: 'corrupt', reason: 'record ' + (i + 1) + ' is not JSON', validBytes: valid } }
    if (!r || r.v !== 1 || r.featureId !== featureId || r.seq !== i + 1 || r.prev !== prev || r.hash !== recordHash(r)) return { state, health: 'corrupt', reason: 'record ' + (i + 1) + ' breaks the hash chain', validBytes: valid }
    try { reduce(state, r) } catch (error) { return { state, health: 'corrupt', reason: 'record ' + (i + 1) + ': ' + error.message, validBytes: valid } }
    prev = r.hash; valid += Buffer.byteLength(line, 'utf8') + 1
    if (r.opKey) state.opKeys[r.opKey] = { fp: r.fp, receipt: { seq: r.seq, hash: r.hash, type: r.type } }
  }
  if (!endsClean) return { state, health: 'torn-tail', validBytes: valid }
  return { state, health: 'ok', validBytes: valid }
}

/** @param {{root:string, fence:{held:Function,generation:Function}, epochPath:string, faultPoint?:Function, now?:Function}} options */
function createLedger(options) {
  const root = path.join(options.root, 'features'); const fence = options.fence; const faultPoint = options.faultPoint || (() => {}); const now = options.now || (() => new Date().toISOString())
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  let ownGeneration = null; let closed = false
  const cache = new Map()
  const fileOf = (id) => { if (!FEATURE_ID.test(id)) throw new LedgerError('USAGE', 'invalid feature id'); return path.join(root, id, 'ledger.jsonl') }
  const readEpoch = () => { try { return JSON.parse(fs.readFileSync(options.epochPath, 'utf8')) } catch { return null } }

  function open() { if (!fence.held()) throw new LedgerError('NOT_OWNER', 'the host does not hold the installation lock'); ownGeneration = fence.generation(); if (ownGeneration === null) throw new LedgerError('NOT_OWNER', 'no host generation'); return { generation: ownGeneration } }
  function assertWritable() {
    if (closed) throw new LedgerError('STORE_CLOSED', 'the ledger is closed')
    if (ownGeneration === null) throw new LedgerError('NOT_OWNER', 'the ledger was not opened')
    if (!fence.held()) throw new LedgerError('NOT_OWNER', 'the host no longer holds the installation lock')
    if (fence.generation() !== ownGeneration) throw new LedgerError('STALE_GENERATION', 'the host generation changed')
    const epoch = readEpoch(); if (!epoch || epoch.generation !== ownGeneration) throw new LedgerError('STALE_GENERATION', 'the writer epoch names another generation')
  }
  function load(id) {
    const file = fileOf(id)
    let st = null; try { st = fs.statSync(file) } catch { /* absent */ }
    if (!st) { cache.delete(id); return { state: blank(id), health: 'ok', exists: false, validBytes: 0 } }
    const c = cache.get(id)
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.value
    const value = { ...replayText(id, fs.readFileSync(file, 'utf8')), exists: true }
    cache.set(id, { size: st.size, mtimeMs: st.mtimeMs, value })
    return value
  }
  function commit(id, type, body, { opKey, fp } = {}) {
    assertWritable()
    const loaded = load(id)
    if (loaded.health !== 'ok') throw new LedgerError(loaded.health === 'torn-tail' ? 'TORN_TAIL' : 'CORRUPT', 'the ledger is ' + loaded.health + (loaded.reason ? ': ' + loaded.reason : ''))
    const state = structuredClone(loaded.state)
    const record = { v: 1, seq: state.seq + 1, prev: state.headHash, type, featureId: id, gen: ownGeneration, at: now(), ...body, ...(opKey ? { opKey, fp } : {}) }
    record.hash = recordHash(record)
    try { reduce(state, record) } catch (error) { if (error instanceof LedgerError && error.code === 'ILLEGAL_RECORD') throw new LedgerError('RULE_VIOLATION', error.message); throw error }
    const file = fileOf(id); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const fd = fs.openSync(file, 'a', 0o600)
    try { fs.writeSync(fd, JSON.stringify(record) + '\n'); faultPoint('ledger:before-fsync'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    if (state.seq === 1) fsyncDir(path.dirname(file))
    faultPoint('ledger:after-write')
    if (opKey) state.opKeys[opKey] = { fp, receipt: { seq: record.seq, hash: record.hash, type } }
    const st = fs.statSync(file); cache.set(id, { size: st.size, mtimeMs: st.mtimeMs, value: { state, health: 'ok', exists: true, validBytes: st.size } })
    return { seq: record.seq, hash: record.hash, type }
  }
  /** Idempotent append under an operation key: an identical retry returns the original receipt, a different payload is a conflict. */
  function append(id, type, body, opKey) {
    if (opKey !== undefined && !OP_KEY.test(opKey)) throw new LedgerError('USAGE', 'invalid operation key')
    const fp = opKey ? sha256(canonical({ type, body })) : undefined
    if (opKey) { const prior = load(id).state.opKeys[opKey]; if (prior) { if (prior.fp !== fp) throw new LedgerError('IDEMPOTENCY_CONFLICT', 'the operation key was used for a different request'); return { ...prior.receipt, replayed: true } } }
    return commit(id, type, body, { opKey, fp })
  }
  function view(id) {
    const l = load(id)
    const s = l.state
    const head = s.accepted.length ? s.accepted[s.accepted.length - 1] : null
    const sentryBaseline = [...s.accepted].reverse().find((a) => a.sentry) || null
    const outstanding = Object.values(s.findings).filter((f) => f.state === 'outstanding')
    const finalDone = Boolean(s.completed) && Object.values(s.attempts).some((a) => a.positionKind === 'feature-final' && a.conclusion && a.conclusion.disposition === 'evidence-accepted' && sameCandidate(a.candidate, s.completed.headCandidate))
    const blockingFindings = Object.values(s.findings).filter((f) => !findingClear(s, f))
    const actionable = blockingFindings.filter((f) => f.triage && f.triage.class === 'actionable' && ['outstanding', 'still-reproduces'].includes(f.state))
    return structuredClone({ featureId: id, exists: l.exists, health: l.health, reason: l.reason || null, seq: s.seq, headHash: s.headHash, projectId: s.projectId, currentRevisionId: s.currentRevisionId, tasks: s.taskOrder.map((t) => ({ taskId: t, ...s.tasks[t], accepted: s.accepted.some((a) => a.taskId === t) })), attempts: s.attempts, accepted: s.accepted, baseline: head, sentryBaseline, revisions: s.revisions, runs: s.runs, effects: s.effects, unresolvedEffects: unresolved(s), lease: s.lease, findings: s.findings, outstandingFindings: outstanding, completed: s.completed, finalRequired: Boolean(s.completed) && !finalDone, finalDone, holds: s.holds, retests: s.retests, retestOrder: s.retestOrder, repair: s.repair, escalations: s.escalations, residuals: s.residuals || [], abandoned: s.abandoned, recoveries: s.recoveries || {}, owner: s.owner, featureAccepted: s.featureAccepted, featureRejected: s.featureRejected, reopened: s.reopened, triagePolicy: s.triagePolicy, blockingFindings, actionableFindings: actionable })
  }
  function recover(id) {
    assertWritable(); const l = load(id)
    if (l.health === 'ok') return { recovered: false, health: 'ok' }
    if (l.health !== 'torn-tail') throw new LedgerError('CORRUPT', 'a corrupt ledger is never repaired')
    const file = fileOf(id); fs.truncateSync(file, l.validBytes); const fd = fs.openSync(file, 'r+'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    cache.delete(id)
    return { recovered: true, truncatedTo: l.validBytes }
  }
  const listFeatures = () => { try { return fs.readdirSync(root).filter((d) => FEATURE_ID.test(d)).sort() } catch { return [] } }
  /** Which feature a Sentry project is bound to (a project is never shared between features). */
  function projectOwner(projectId) { for (const id of listFeatures()) { const v = load(id); if (v.state.projectId === projectId) return id } return null }

  return Object.freeze({ root, open, close() { closed = true }, append, view, recover, listFeatures, projectOwner, fileOf, health: (id) => load(id).health, generation: () => ownGeneration })
}

module.exports = { createLedger, replayText, reduce, blank, newFeatureId, LedgerError, SCHEMA, FEATURE_ID, TASK_ID, EFFECT_KINDS, DISPOSITIONS, ACCEPTABLE, TERMINAL, FINDING_STATES, OPEN_FINDING, TRIAGE_CLASSES, CYCLE_OUTCOMES, RETEST_MAX, findingClear, sameCandidate, residualEligible, SEVERITY_RANK, RESIDUAL_LEVELS, RESIDUAL_ESCALATIONS }

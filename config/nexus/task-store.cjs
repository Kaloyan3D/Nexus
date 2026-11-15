'use strict'

/**
 * nexus/task-store — Controller-owned Nova task journal (P3/N01).
 *
 * AUTHORITY. For a Nova task identity (`nv_…`) this journal is the ONLY
 * lifecycle authority. It never holds, mirrors or mutates a legacy
 * TaskController task (`TASK-NNNN`/`task_…`) or a P2 managed intake record
 * (`nt_…`); those keep their own stores and their own single owner each. The
 * stores are disjoint by identity shape, so no task has two lifecycles.
 *
 * Layout (outside every workspace, dir 0700, files 0600):
 *   <data>/nexus/nova/epoch.json                    writer generation (host fence)
 *   <data>/nexus/nova/tasks/<nv_…>/journal.jsonl    AUTHORITATIVE, append-only
 *   <data>/nexus/nova/index.json                    DERIVED, rebuildable, never trusted
 *
 * Journal: one JSON record per line — { v, seq, prev, type, taskId, gen, at, …,
 * hash } — hash = sha256(canonical record without `hash`), `prev` chains to the
 * previous record's hash. A mutation is acknowledged only after the line is
 * written and fsynced. Torn final line → `torn-tail` (valid prefix readable,
 * mutation refused until `recover()` truncates it under the writer and records
 * an integrity event). Any other damage (bad JSON, chain break, seq gap, illegal
 * transition) → `corrupt`: refused for every mutation, never auto-repaired.
 *
 * Concurrency. `revision` is the task's journal seq; every mutation presents an
 * expected revision and, for attempt-scoped work, the exact attempt id and
 * attempt revision (compare-and-swap). The store is synchronous end to end, so
 * two callers in one process serialize on the JS thread; the loser sees
 * STALE_REVISION. Every mutation also carries an operation key: an identical
 * retry returns the original receipt (`replayed`), a different payload under the
 * same key is IDEMPOTENCY_CONFLICT.
 *
 * Ownership. Reuses the P2 host lifetime lock (`host-ownership.cjs`): the store
 * is writable only while `fence.held()` and `fence.generation()` is the
 * generation it opened under, and `epoch.json` still names that generation. A
 * store whose host lost the lock, or was superseded by a newer host
 * generation, refuses every write (NOT_OWNER / STALE_GENERATION).
 *
 * Effects. `beginEffect` is durable BEFORE the external effect; the effect
 * result is recorded by `settleEffect`. N01 never claims exactly-once: an
 * intent without an outcome after a crash becomes `uncertain/held` and is never
 * re-dispatched by this module. `recover()` only reports ops whose intent
 * declared an external idempotency contract as replay-eligible.
 *
 * Lifecycle. `ready_to_complete` and `complete` are reserved for N03: evidence
 * (any class) is data only and no N01 code path enters those states.
 *
 * Not provided: protection against a process with the same OS privileges that
 * edits the files directly (tamper is DETECTED through the hash chain and the
 * derived index, not prevented), or against a compromised host process. See the
 * N01 report §10.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./contracts.cjs')
const evidenceModule = require('./evidence.cjs')
const B = require('./budget.cjs')
const completionPolicy = require('./completion-policy.cjs')

const { NovaError } = C
const MODE = /^[a-z][a-z0-9.-]{0,63}$/
const EFFECT_ADMITTING = new Set(['executing', 'candidate_frozen', 'verifying', 'reviewing_or_exempt'])

class SimulatedCrash extends Error {
  constructor(point) { super('simulated crash at ' + point); this.name = 'SimulatedCrash'; this.point = point }
}

// ── durable IO (same discipline as intake-store: fsync file, fsync directory) ──
function fsyncDir(dir) {
  if (process.platform === 'win32') return
  const fd = fs.openSync(dir, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
function writeAtomic(file, value) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp'
  const fd = fs.openSync(temporary, 'w', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(temporary, file)
  fsyncDir(path.dirname(file))
}

// ── task state and the reducer (shared by replay and live commits) ────────────
function blankTask(taskId) {
  return {
    taskId, taskInstanceId: null, principalId: null, intakeKeyHash: null, fingerprint: null, workspace: null, mode: null,
    createdAt: null, updatedAt: null, state: null, seq: 0, headHash: C.ZERO_HASH, bytes: 0,
    attempts: new Map(), currentAttemptId: null, attemptOrdinal: 0,
    effects: new Map(), evidence: new Map(), attestationNonces: new Map(), opKeys: new Map(), budgets: new Map(), verifications: new Map(),
    hold: null, holdReleases: [], completion: null, request: null, createdReceipt: null, integrity: [],
    health: 'ok', healthDetail: null, tornBytes: 0, tornDigest: null,
  }
}

function holdDangling(task, attemptId, reason) {
  for (const effect of task.effects.values()) {
    if (effect.attemptId === attemptId && effect.state === 'intended') { effect.state = 'held'; effect.uncertain = true; effect.heldReason = reason }
  }
}
function enterHeld(task, reason) {
  if (C.TERMINAL.includes(task.state) || task.state === 'held') return
  task.hold = { reason: String(reason).slice(0, C.LIMITS.reasonChars), from: task.state }
  task.state = 'held'
}

function reduce(task, r) {
  const bad = (message) => { throw new NovaError('JOURNAL_INVALID', 'seq ' + r.seq + ' ' + r.type + ': ' + message) }
  const attemptRef = () => {
    const attempt = task.attempts.get(r.attemptId)
    if (!attempt) bad('unknown attempt')
    return attempt
  }
  const currentOpen = () => {
    const attempt = attemptRef()
    if (!attempt.open || task.currentAttemptId !== r.attemptId) bad('attempt is not the current open attempt')
    return attempt
  }
  if (r.type !== 'task_created' && task.state === null) bad('journal does not start with task_created')
  switch (r.type) {
    case 'task_created': {
      if (task.seq !== 0) bad('task already created')
      if (!C.ID_PATTERNS.taskInstance.test(r.taskInstanceId) || typeof r.principalId !== 'string' || !C.SHA256_HEX.test(String(r.intakeKeyHash)) ||
          !C.SHA256_HEX.test(String(r.fingerprint)) || !r.workspace || typeof r.workspace.id !== 'string' || typeof r.workspace.root !== 'string' || !MODE.test(String(r.mode))) bad('invalid task_created body')
      Object.assign(task, { taskInstanceId: r.taskInstanceId, principalId: r.principalId, intakeKeyHash: r.intakeKeyHash, fingerprint: r.fingerprint, workspace: { id: r.workspace.id, root: r.workspace.root }, mode: r.mode, request: r.request === undefined ? null : r.request, createdAt: r.at, state: 'prepared' })
      return
    }
    case 'attempt_opened': {
      if (!C.ID_PATTERNS.attempt.test(r.attemptId) || task.attempts.has(r.attemptId)) bad('invalid or duplicate attempt id')
      if (!['prepared', 'repair_pending'].includes(task.state)) bad('cannot open an attempt from ' + task.state)
      if (task.currentAttemptId && task.attempts.get(task.currentAttemptId).open) bad('previous attempt is still open')
      if (r.ordinal !== task.attemptOrdinal + 1) bad('attempt ordinal out of sequence')
      task.attemptOrdinal = r.ordinal
      task.attempts.set(r.attemptId, { attemptId: r.attemptId, ordinal: r.ordinal, revision: 1, open: true, closedReason: null, candidate: null, openedSeq: r.seq })
      task.currentAttemptId = r.attemptId
      task.state = 'executing'
      return
    }
    case 'candidate_registered': {
      const attempt = currentOpen()
      if (task.state !== 'executing') bad('candidate can only be registered while executing')
      if (attempt.candidate) bad('the attempt already has a candidate')
      if (!r.identity || r.identity.attemptId !== r.attemptId || r.identity.taskId !== task.taskId || r.identity.taskInstanceId !== task.taskInstanceId || r.identity.workspaceId !== task.workspace.id) bad('candidate identity does not match the task')
      if (C.candidateId(r.identity) !== r.candidateId) bad('candidateId does not match its identity')
      attempt.candidate = { candidateId: r.candidateId, identity: r.identity, manifestDigest: r.manifestDigest || null, registeredSeq: r.seq }
      task.state = 'candidate_frozen'
      return
    }
    case 'state_transition': {
      if (r.from !== task.state) bad('from-state mismatch (' + r.from + ' vs ' + task.state + ')')
      if (!C.STATES.includes(r.to) || !C.TRANSITIONS[task.state].includes(r.to)) bad('illegal transition ' + task.state + ' -> ' + r.to)
      if (C.RESERVED_STATES.includes(r.to)) bad(r.to + ' is reserved for N03')
      if (C.DEDICATED_ENTRY[r.to]) bad(r.to + ' is entered only through ' + C.DEDICATED_ENTRY[r.to])
      if (r.to === 'interrupted' && task.state !== 'cancelling') bad('interrupted follows cancelling')
      const liveAttempt = task.currentAttemptId ? task.attempts.get(task.currentAttemptId) : null
      if (liveAttempt && liveAttempt.open ? r.attemptId !== task.currentAttemptId : r.attemptId) bad('transition does not name the current open attempt')
      if (r.to === 'held') {
        if (typeof r.reason !== 'string' || r.reason === '') bad('a hold needs a reason')
        task.hold = { reason: r.reason.slice(0, C.LIMITS.reasonChars), from: task.state }
      } else if (task.state === 'held') task.hold = null
      if (C.ATTEMPT_CLOSING_STATES.includes(r.to) && task.currentAttemptId) {
        const attempt = task.attempts.get(task.currentAttemptId)
        if (attempt.open) { attempt.open = false; attempt.closedReason = r.to; holdDangling(task, attempt.attemptId, 'attempt-closed-before-outcome') }
      }
      task.state = r.to
      return
    }
    case 'effect_intent': {
      const attempt = currentOpen()
      if (!EFFECT_ADMITTING.has(task.state)) bad('state ' + task.state + ' admits no effects')
      if (!C.ID_PATTERNS.operation.test(r.opId) || task.effects.has(r.opId)) bad('invalid or duplicate operation id')
      if (typeof r.kind !== 'string' || !C.KIND.test(r.kind) || !C.SHA256_HEX.test(String(r.paramsDigest))) bad('invalid effect body')
      if (!r.replay || !C.REPLAY_POLICIES.includes(r.replay.policy) || (r.replay.policy === 'safe-by-contract' && !(typeof r.replay.contractRef === 'string' && r.replay.contractRef))) bad('invalid replay declaration')
      if (r.candidateId !== null && (!attempt.candidate || attempt.candidate.candidateId !== r.candidateId)) bad('effect names a candidate the attempt does not have')
      task.effects.set(r.opId, { opId: r.opId, opKey: r.opKey || null, kind: r.kind, attemptId: r.attemptId, candidateId: r.candidateId, paramsDigest: r.paramsDigest, params: r.params === undefined ? null : r.params, replay: { policy: r.replay.policy, contractRef: r.replay.contractRef || null }, state: 'intended', outcome: null, uncertain: false, conflict: false, heldReason: null, resolution: null, intentSeq: r.seq, intentGen: r.gen || null, intentAt: r.at || null, outcomeReceipt: null })
      return
    }
    case 'effect_outcome': {
      currentOpen()
      const effect = task.effects.get(r.opId)
      if (!effect || effect.attemptId !== r.attemptId) bad('unknown operation for this attempt')
      if (effect.state !== 'intended') bad('operation already has an outcome')
      if (!C.EFFECT_OUTCOMES.includes(r.outcome) || !C.SHA256_HEX.test(String(r.resultDigest))) bad('invalid outcome')
      effect.outcome = { outcome: r.outcome, resultDigest: r.resultDigest, result: r.result === undefined ? null : r.result, seq: r.seq }
      if (r.outcome === 'uncertain') {
        effect.state = 'held'; effect.uncertain = true; effect.heldReason = String(r.reason || 'uncertain').slice(0, C.LIMITS.reasonChars)
        enterHeld(task, 'uncertain-effect:' + r.opId)
      } else effect.state = r.outcome
      return
    }
    case 'effect_conflict': {
      const effect = task.effects.get(r.opId)
      if (!effect || effect.attemptId !== r.attemptId) bad('unknown operation for this attempt')
      if (effect.state === 'intended') bad('nothing to conflict with: no outcome recorded')
      effect.conflict = true; effect.conflictingResponse = { outcome: r.attempted.outcome, resultDigest: r.attempted.resultDigest, seq: r.seq }
      effect.state = 'held'; effect.heldReason = 'conflicting-response'
      enterHeld(task, 'effect-conflict:' + r.opId)
      return
    }
    case 'effect_resolution': {
      const effect = task.effects.get(r.opId)
      if (!effect || effect.attemptId !== r.attemptId) bad('unknown operation for this attempt')
      if (effect.state !== 'held') bad('only a held operation can be resolved')
      if (!C.EFFECT_RESOLUTIONS.includes(r.resolution)) bad('invalid resolution')
      const evidence = task.evidence.get(r.evidenceId)
      if (!evidence || !evidence.trusted || evidence.operationId !== r.opId) bad('resolution needs trusted evidence bound to the operation')
      effect.state = r.resolution; effect.resolution = { resolution: r.resolution, evidenceId: r.evidenceId, seq: r.seq }; effect.uncertain = false
      return
    }
    case 'hold_released': {
      // The ONLY way out of `held` other than cancelling. Journal-enforced like the completion policy: replay and live commits apply the same rules.
      const attempt = currentOpen()
      if (task.state !== 'held' || !task.hold) bad('the task is not held')
      if (!String(task.hold.reason).startsWith('uncertain-effect:')) bad('only a hold caused by an uncertain effect can be released')
      if (!C.HOLD_RELEASABLE_TO.includes(task.hold.from) || r.to !== task.hold.from || r.from !== 'held') bad('a hold is released only back to the state it interrupted')
      const unresolved = [...task.effects.values()].filter((e) => e.state === 'held' || (e.state === 'intended' && e.attemptId === attempt.attemptId))
      if (unresolved.length) bad('operation ' + unresolved[0].opId + ' is unresolved')
      const evidence = task.evidence.get(r.evidenceId)
      if (!evidence || evidence.trusted !== true || evidence.kind !== C.HOLD_RELEASE_EVIDENCE_KIND || evidence.attemptId !== r.attemptId || evidence.operationId) bad('a release needs a trusted hold-release observation of this attempt')
      task.holdReleases.push({ seq: r.seq, to: r.to, evidenceId: r.evidenceId, reason: task.hold.reason, at: r.at })
      task.state = r.to; task.hold = null
      return
    }
    case 'evidence_recorded': {
      const attempt = attemptRef()
      const evidence = r.evidence
      if (!evidence || !C.ID_PATTERNS.evidence.test(evidence.evidenceId) || task.evidence.has(evidence.evidenceId) || evidence.attemptId !== r.attemptId) bad('invalid evidence record')
      if (!attempt.open || task.currentAttemptId !== r.attemptId) {
        const effect = evidence.operationId && task.effects.get(evidence.operationId)
        if (!(effect && effect.state === 'held' && evidence.class === C.EVIDENCE_CLASSES.observation)) bad('evidence for a closed attempt')
      }
      if (evidence.workspaceId !== task.workspace.id) bad('evidence workspace mismatch')
      task.evidence.set(evidence.evidenceId, { ...evidence, seq: r.seq })
      if (evidence.attestation) task.attestationNonces.set(evidence.attestation.verifierId + '\n' + evidence.attestation.binding.nonce, { evidenceId: evidence.evidenceId, bindingDigest: evidence.attestation.bindingDigest })
      return
    }
    case 'budget_allocated': {
      // N02: structural rules only. Availability (what the parent has actually
      // left after usage) is admission's job; the journal refuses anything that
      // could never be valid, even in a hand-built file.
      if (C.TERMINAL.includes(task.state)) bad('no allocations on a terminal task')
      if (!C.ID_PATTERNS.budget.test(r.budgetId) || task.budgets.has(r.budgetId)) bad('invalid or duplicate budget id')
      if (typeof r.ownerAgentId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(r.ownerAgentId)) bad('invalid owner')
      let limits
      try { limits = B.validateLimits(r.limits) } catch (error) { bad(error.message) }
      if (r.parentBudgetId === null) {
        if ([...task.budgets.values()].some((b) => b.parentBudgetId === null)) bad('a task has exactly one root budget')
      } else {
        const parent = task.budgets.get(r.parentBudgetId)
        if (!parent) bad('unknown parent budget')
        const siblings = [...task.budgets.values()].filter((b) => b.parentBudgetId === r.parentBudgetId).map((b) => b.limits)
        try { B.checkCarveOut(parent.limits, siblings, limits) } catch (error) { bad(error.message) }
      }
      task.budgets.set(r.budgetId, { budgetId: r.budgetId, parentBudgetId: r.parentBudgetId, ownerAgentId: r.ownerAgentId, label: r.label ? String(r.label).slice(0, 80) : null, limits, seq: r.seq })
      return
    }
    case 'verification_planned': {
      // N03. An immutable plan binds required checks to ONE captured candidate.
      const attempt = currentOpen()
      if (!['candidate_frozen', 'verifying'].includes(task.state)) bad('verification is planned for a frozen candidate, not in ' + task.state)
      if (!C.ID_PATTERNS.plan.test(r.planId) || task.verifications.has(r.planId)) bad('invalid or duplicate plan id')
      if (!attempt.candidate || attempt.candidate.candidateId !== r.candidateId) bad('plan names a candidate the attempt does not have')
      if (r.snapshotDigest !== attempt.candidate.identity.snapshotDigest) bad('plan snapshot is not the candidate snapshot')
      if ([...task.verifications.values()].some((v) => v.candidateId === r.candidateId && !v.verdict)) bad('this candidate already has an active verification plan')
      if (typeof r.implementerAgentId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(r.implementerAgentId)) bad('invalid implementer identity')
      if (!Array.isArray(r.checks) || r.checks.length === 0 || r.checks.length > 64) bad('a plan needs 1-64 checks')
      const seen = new Set()
      for (const check of r.checks) {
        if (!check || !/^[A-Za-z0-9._:-]{1,64}$/.test(String(check.checkId)) || seen.has(check.checkId) || !C.CHECK_KINDS.includes(check.kind) || typeof check.version !== 'string' || check.version === '' || typeof check.required !== 'boolean') bad('invalid check declaration')
        seen.add(check.checkId)
      }
      if (C.digest({ candidateId: r.candidateId, implementerAgentId: r.implementerAgentId, snapshotDigest: r.snapshotDigest, checks: r.checks }) !== r.planDigest) bad('plan digest mismatch')
      task.verifications.set(r.planId, { planId: r.planId, candidateId: r.candidateId, attemptId: r.attemptId, planDigest: r.planDigest, implementerAgentId: r.implementerAgentId, snapshotDigest: r.snapshotDigest, checks: r.checks, journalRevision: r.journalRevision, seq: r.seq, verdict: null })
      return
    }
    case 'verification_verdict': {
      const attempt = currentOpen()
      const plan = task.verifications.get(r.planId)
      if (!plan || plan.attemptId !== r.attemptId) bad('unknown plan for this attempt')
      if (plan.verdict) bad('the plan already has a verdict')
      if (!attempt.candidate || attempt.candidate.candidateId !== plan.candidateId) bad('the plan candidate is no longer the attempt candidate')
      if (!C.VERDICT_OUTCOMES.includes(r.outcome) || !C.REVIEW_DISPOSITIONS.includes(r.reviewDisposition) || !Array.isArray(r.reasons) || !Array.isArray(r.results)) bad('invalid verdict body')
      const body = { planId: r.planId, outcome: r.outcome, reviewDisposition: r.reviewDisposition, reasons: r.reasons, results: r.results }
      if (C.digest(body) !== r.verdictDigest) bad('verdict digest mismatch')
      const resultsOf = (checkId) => [...task.evidence.values()].filter((e) => e.trusted === true && e.kind === C.EVIDENCE_KINDS.result && e.payload && e.payload.planId === r.planId && e.payload.checkId === checkId)
      if (r.outcome === 'passed') {
        // The journal itself refuses a PASS that is not backed by one valid, trusted,
        // candidate-bound result per required check. (Reviewer independence and the
        // operator-override rule are part of that invariant.)
        let independentReviews = 0
        let overridden = 0
        for (const check of plan.checks) {
          if (!check.required) continue
          const found = resultsOf(check.checkId)
          const ok = found.length === 1 && found[0].trusted === true && found[0].candidateId === plan.candidateId && found[0].attemptId === plan.attemptId && found[0].payload.outcome === 'pass' && found[0].payload.candidateId === plan.candidateId
          if (check.kind === 'review') {
            const review = ok && found[0].payload.independent === true && found[0].payload.reviewer && found[0].payload.reviewer.agentId !== plan.implementerAgentId
            if (review) { independentReviews += 1; continue }
            const override = [...task.evidence.values()].find((e) => e.kind === C.EVIDENCE_KINDS.override && e.trusted === true && e.payload && e.payload.planId === r.planId && e.payload.checkId === check.checkId && e.candidateId === plan.candidateId)
            if (override && check.overridable === true) { overridden += 1; continue }
            bad('required review ' + check.checkId + ' has neither an independent pass nor an authorized override')
          } else if (!ok) bad('required check ' + check.checkId + ' has no valid passing result for this candidate')
        }
        const expected = overridden ? 'operator-override' : independentReviews ? 'independent-pass' : 'not-required'
        if (r.reviewDisposition !== expected) bad('review disposition ' + r.reviewDisposition + ' does not match the evidence (' + expected + ')')
      }
      plan.verdict = { outcome: r.outcome, reviewDisposition: r.reviewDisposition, reasons: r.reasons, results: r.results, verdictDigest: r.verdictDigest, seq: r.seq }
      return
    }
    case 'completion_decided': {
      // N04. The ONLY way into ready_to_complete / complete. The journal re-evaluates the
      // Controller completion policy against its own reduced state on every append and replay.
      const attempt = currentOpen()
      const verdict = completionPolicy.evaluate(task, r.stage)
      if (!verdict.allowed) bad('completion policy denies ' + r.stage + ': ' + verdict.reasons.join(','))
      if (r.attemptId !== task.currentAttemptId || r.from !== task.state || r.to !== verdict.to) bad('completion record does not match the lifecycle')
      if (r.policyDigest !== verdict.policyDigest || r.planId !== verdict.planId || r.candidateId !== verdict.candidateId || r.snapshotDigest !== verdict.snapshotDigest || r.reviewDisposition !== verdict.reviewDisposition) bad('completion record does not match the policy decision')
      task.completion = { stage: r.stage, state: r.to, planId: r.planId, candidateId: r.candidateId, snapshotDigest: r.snapshotDigest, reviewDisposition: r.reviewDisposition, override: verdict.override, policyDigest: r.policyDigest, seq: r.seq, at: r.at }
      if (r.to === 'complete') { attempt.open = false; attempt.closedReason = 'complete'; holdDangling(task, attempt.attemptId, 'attempt-closed-before-outcome') }
      task.state = r.to
      return
    }
    case 'integrity_event': {
      if (!['tail-repaired', 'rollback-acknowledged'].includes(r.kind)) bad('unknown integrity event')
      task.integrity.push({ kind: r.kind, seq: r.seq, details: r.details || null })
      return
    }
    default: bad('unknown record type')
  }
}

function receiptOf(task, r) {
  const receipt = { receiptId: 'nr_' + C.sha256Hex(r.taskId + '|' + r.seq + '|' + r.hash).slice(0, 32), taskId: r.taskId, taskInstanceId: task.taskInstanceId, revision: r.seq, seq: r.seq, type: r.type, recordId: r.hash, opKey: r.opKey || null }
  if (r.attemptId) { receipt.attemptId = r.attemptId; receipt.attemptRevision = task.attempts.get(r.attemptId).revision }
  if (r.opId) receipt.opId = r.opId
  if (r.type === 'budget_allocated') receipt.budgetId = r.budgetId
  if (r.type === 'verification_planned' || r.type === 'verification_verdict' || r.type === 'completion_decided') receipt.planId = r.planId
  if (r.evidence) receipt.evidenceId = r.evidence.evidenceId
  if (r.candidateId) receipt.candidateId = r.candidateId
  return Object.freeze(receipt)
}

function applyRecord(task, r, lineBytes) {
  reduce(task, r)
  if (r.attemptId && r.type !== 'attempt_opened') task.attempts.get(r.attemptId).revision += 1
  task.seq = r.seq; task.headHash = r.hash; task.bytes += lineBytes; task.updatedAt = r.at
  const receipt = receiptOf(task, r)
  if (r.opKey) task.opKeys.set(r.opKey, { fp: r.fp, receipt })
  if (r.type === 'task_created') task.createdReceipt = receipt
  if (r.type === 'effect_outcome') task.effects.get(r.opId).outcomeReceipt = receipt
  if (r.type === 'evidence_recorded') task.evidence.get(r.evidence.evidenceId).receipt = receipt
  return receipt
}

function recordHash(r) {
  const { hash, ...rest } = r
  return C.sha256Hex(C.canonicalize(rest))
}

/**
 * Replay one journal buffer. Never throws: damage is reported in `health`.
 * @returns the reduced task (with health ok | torn-tail | corrupt)
 */
function replay(taskId, buffer, indexEntry) {
  const task = blankTask(taskId)
  const text = buffer.toString('utf8')
  const endsClean = text === '' || text.endsWith('\n')
  const parts = text.split('\n')
  const fragment = endsClean ? '' : parts.pop()
  if (endsClean) parts.pop() // the empty string after the last newline
  let line = 0
  for (const raw of parts) {
    line += 1
    let r
    try {
      r = JSON.parse(raw)
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('not an object')
      if (r.v !== C.SCHEMA.record) throw new Error('unsupported record schema')
      if (r.taskId !== taskId) throw new Error('record names a different task')
      if (!C.RECORD_TYPES.includes(r.type)) throw new Error('unknown record type')
      if (r.seq !== task.seq + 1) throw new Error('sequence gap (expected ' + (task.seq + 1) + ', got ' + r.seq + ')')
      if (r.prev !== task.headHash) throw new Error('hash chain broken')
      if (typeof r.hash !== 'string' || recordHash(r) !== r.hash) throw new Error('record hash mismatch')
      if (Buffer.byteLength(raw, 'utf8') + 1 > C.LIMITS.recordBytes) throw new Error('record too large')
      applyRecord(task, r, Buffer.byteLength(raw, 'utf8') + 1)
    } catch (error) {
      task.health = 'corrupt'
      task.healthDetail = 'line ' + line + ': ' + String(error && error.message ? error.message : error)
      return task
    }
    if (indexEntry && r.seq === indexEntry.seq && r.hash !== indexEntry.hash) {
      task.health = 'rolled-back'; task.healthDetail = 'history diverges from the derived index at seq ' + r.seq
    }
  }
  if (fragment !== '') { task.health = 'torn-tail'; task.healthDetail = 'unterminated final record (' + Buffer.byteLength(fragment, 'utf8') + ' bytes)'; task.tornBytes = Buffer.byteLength(fragment, 'utf8'); task.tornDigest = C.sha256Hex(fragment) }
  if (indexEntry && task.health === 'ok' && indexEntry.seq > task.seq) { task.health = 'rolled-back'; task.healthDetail = 'journal (seq ' + task.seq + ') is behind the derived index (seq ' + indexEntry.seq + ')' }
  return task
}

// ── public store ──────────────────────────────────────────────────────────────
/**
 * @param {object} options
 * @param {string} options.dataRoot installation data root (outside any workspace)
 * @param {{held:()=>boolean, generation:()=>string|null}} options.fence host ownership
 * @param {object} [options.evidence] evidence policy (`createEvidencePolicy`)
 * @param {(name:string, context:object)=>void} [options.faultPoint] in-process crash injection (code only)
 * @param {Function} [options.log]
 * @param {() => string} [options.now]
 */
function createTaskStore(options) {
  const root = path.join(options.dataRoot, 'nexus', 'nova')
  const tasksDir = path.join(root, 'tasks')
  const epochPath = path.join(root, 'epoch.json')
  const indexPath = path.join(root, 'index.json')
  const fence = options.fence
  if (!fence || typeof fence.held !== 'function' || typeof fence.generation !== 'function') throw new NovaError('USAGE', 'a host ownership fence is required')
  const policy = options.evidence || evidenceModule.createEvidencePolicy()
  const fault = typeof options.faultPoint === 'function' ? options.faultPoint : () => {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()

  const tasks = new Map()
  const intake = new Map()    // intakeKeyHash -> taskId
  const retired = new Map()   // intakeKeyHash -> taskId (journal gone but the index remembers it)
  let problems = []
  let indexStatus = 'absent'
  let ownGeneration = null
  let writable = false
  let closed = false
  let crashed = false
  let superseded = false
  let opened = false

  // ── authorization (same principal convention as the P2 task API) ──
  function assertOpen() {
    if (!opened) throw new NovaError('USAGE', 'the store is not open')
    if (crashed) throw new NovaError('STORE_CRASHED', 'the store latched after a simulated crash; reopen it')
  }
  function authorizeWrite(principal) {
    assertOpen()
    if (!principal || principal.kind !== 'internal') throw new NovaError('UNAUTHORIZED', 'only the trusted Controller may mutate Nova authority')
  }
  function authorizeRead(principal) {
    assertOpen()
    if (principal && principal.kind === 'internal') return
    if (principal && principal.kind === 'local-owner' && Array.isArray(principal.capabilities) && principal.capabilities.includes('tasks:read')) return
    throw new NovaError('UNAUTHORIZED', 'reads need a host-derived principal with tasks:read')
  }

  // ── fencing ──
  function readEpoch() {
    try { return JSON.parse(fs.readFileSync(epochPath, 'utf8')) } catch { return null }
  }
  function assertWritable() {
    if (closed) throw new NovaError('STORE_CLOSED', 'the Nova task store is closed')
    if (crashed) throw new NovaError('STORE_CRASHED', 'the store latched after a simulated crash; reopen it')
    if (!writable) throw new NovaError('NOT_OWNER', 'this store was opened read-only (the host did not hold the installation lock)')
    if (superseded) throw new NovaError('STALE_GENERATION', 'a newer host generation owns the store')
    if (!fence.held()) throw new NovaError('NOT_OWNER', 'the host no longer holds the installation lock')
    const generation = fence.generation()
    if (generation !== ownGeneration) { superseded = true; throw new NovaError('STALE_GENERATION', 'the host generation changed since this store opened') }
    const epoch = readEpoch()
    if (!epoch || epoch.generation !== ownGeneration) { superseded = true; throw new NovaError('STALE_GENERATION', 'the writer epoch on disk names a different host generation') }
  }
  function assertHealthy(task) {
    if (task.health !== 'ok') throw new NovaError('TASK_UNHEALTHY', 'the task journal is ' + task.health + ': ' + task.healthDetail, { health: task.health })
  }

  // ── load / open ──
  function journalPath(taskId) { return path.join(tasksDir, taskId, 'journal.jsonl') }

  function readIndex() {
    let parsed
    try { parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) } catch (error) { indexStatus = error && error.code === 'ENOENT' ? 'absent' : 'unreadable'; return null }
    if (!parsed || parsed.v !== 1 || !parsed.tasks || typeof parsed.tasks !== 'object' || Array.isArray(parsed.tasks)) { indexStatus = 'unreadable'; return null }
    indexStatus = 'ok'
    return parsed
  }

  function loadTask(taskId, indexEntry) {
    const buffer = fs.readFileSync(journalPath(taskId))
    return replay(taskId, buffer, indexEntry)
  }

  function register(task) {
    tasks.set(task.taskId, task)
    if (task.intakeKeyHash) intake.set(task.intakeKeyHash, task.taskId)
  }

  function load() {
    problems = []
    tasks.clear(); intake.clear(); retired.clear()
    const index = readIndex()
    const seen = new Set()
    let names = []
    try { names = fs.readdirSync(tasksDir) } catch { /* no tasks yet */ }
    for (const name of names) {
      if (!C.ID_PATTERNS.task.test(name)) { problems.push('foreign-entry:' + name); continue }
      let stat
      try { stat = fs.statSync(journalPath(name)) } catch { problems.push('orphan-empty:' + name); continue }
      if (stat.size === 0) { problems.push('orphan-empty:' + name); continue }
      seen.add(name)
      const task = loadTask(name, index && index.tasks[name])
      if (task.health !== 'ok') problems.push(task.health + ':' + name + ': ' + task.healthDetail)
      register(task)
      // A journal whose very first record is damaged cannot name its intake key;
      // the derived index still remembers it, so the key stays taken.
      const entry = index && index.tasks[name]
      if (task.seq === 0 && task.health === 'corrupt' && entry && typeof entry.intakeKeyHash === 'string') retired.set(entry.intakeKeyHash, name)
    }
    if (index) {
      for (const [taskId, entry] of Object.entries(index.tasks)) {
        if (seen.has(taskId)) continue
        problems.push('journal-missing:' + taskId)
        if (entry && typeof entry.intakeKeyHash === 'string') { retired.set(entry.intakeKeyHash, taskId); intake.delete(entry.intakeKeyHash) }
      }
    }
  }

  function open() {
    if (opened) throw new NovaError('USAGE', 'the store is already open')
    opened = true
    fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 })
    if (fence.held()) {
      const generation = fence.generation()
      if (typeof generation !== 'string' || generation === '') throw new NovaError('NOT_OWNER', 'the fence reports no generation')
      ownGeneration = generation
      writeAtomic(epochPath, { v: 1, generation, openedAt: now(), pid: process.pid })
      writable = true
    }
    load()
    return health()
  }

  // ── derived index ──
  function writeIndex() {
    const view = {}
    for (const task of tasks.values()) view[task.taskId] = { taskInstanceId: task.taskInstanceId, seq: task.seq, hash: task.headHash, state: task.state, intakeKeyHash: task.intakeKeyHash, health: task.health }
    for (const [keyHash, taskId] of retired) if (!view[taskId]) view[taskId] = { taskInstanceId: null, seq: Number.MAX_SAFE_INTEGER, hash: null, state: null, intakeKeyHash: keyHash, health: 'journal-missing' }
    try {
      writeAtomic(indexPath, { v: 1, derivedFrom: 'journals', generation: ownGeneration, writtenAt: now(), tasks: view })
      indexStatus = 'ok'
    } catch (error) { indexStatus = 'unwritable'; log({ event: 'nova-index-write-failed', error: String(error && error.message) }) }
  }

  // ── the one commit path ──
  /**
   * Append one record durably and apply it. `task` is the live state (or a
   * blank one for creation). The state is validated on a clone BEFORE any byte
   * is written, so a record the reducer would reject never reaches the disk.
   */
  function commit(task, type, body, meta = {}) {
    const record = { v: C.SCHEMA.record, seq: task.seq + 1, prev: task.headHash, type, taskId: task.taskId, ...(meta.attemptId ? { attemptId: meta.attemptId } : {}), ...(meta.opKey ? { opKey: meta.opKey, fp: meta.fp } : {}), gen: ownGeneration, at: now(), by: 'controller', ...body }
    record.hash = recordHash(record)
    const line = JSON.stringify(record) + '\n'
    const bytes = Buffer.from(line, 'utf8')
    if (bytes.length > C.LIMITS.recordBytes) throw new NovaError('RECORD_TOO_LARGE', 'record exceeds ' + C.LIMITS.recordBytes + ' bytes')
    const draft = structuredClone(task)
    const receipt = applyRecord(draft, record, bytes.length)
    const file = journalPath(task.taskId)
    const creating = task.seq === 0
    let fd
    try {
      fault('before-append', { taskId: task.taskId, type })
      if (creating) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        fault('after-mkdir', { taskId: task.taskId, type })
      }
      fd = fs.openSync(file, creating ? 'ax' : 'a', 0o600)
      if (!creating) {
        const size = fs.fstatSync(fd).size
        if (size !== task.bytes) { task.health = 'corrupt'; task.healthDetail = 'external write: journal is ' + size + ' bytes, expected ' + task.bytes; throw new NovaError('TASK_UNHEALTHY', task.healthDetail, { health: 'corrupt' }) }
      }
      const half = Math.floor(bytes.length / 2)
      fs.writeSync(fd, bytes, 0, half)
      fault('mid-write', { taskId: task.taskId, type })
      fs.writeSync(fd, bytes, half, bytes.length - half)
      fault('before-fsync', { taskId: task.taskId, type })
      fs.fsyncSync(fd)
      fs.closeSync(fd); fd = undefined
      if (creating) fsyncDir(path.dirname(file))
      fault('after-fsync', { taskId: task.taskId, type })
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
      if (error instanceof SimulatedCrash) { crashed = true; throw error }
      if (error instanceof NovaError) throw error
      task.health = 'io-error'; task.healthDetail = String(error && error.message ? error.message : error)
      throw new NovaError('IO_ERROR', 'the journal write failed; the outcome on disk is unknown until reload: ' + task.healthDetail)
    }
    tasks.set(draft.taskId, draft)
    if (draft.intakeKeyHash) intake.set(draft.intakeKeyHash, draft.taskId)
    writeIndex()
    try { fault('after-index', { taskId: task.taskId, type }) } catch (error) { if (error instanceof SimulatedCrash) crashed = true; throw error }
    return receipt
  }

  // ── helpers for mutation entry points ──
  function lookup(taskId) {
    if (typeof taskId !== 'string' || !C.ID_PATTERNS.task.test(taskId)) throw new NovaError('USAGE', 'taskId must be a Nova task identity')
    const task = tasks.get(taskId)
    if (!task || (task.seq === 0 && task.health === 'torn-tail')) throw new NovaError('NOT_FOUND', 'no such Nova task')
    return task
  }
  function checkOpKey(opKey) {
    if (typeof opKey !== 'string' || !C.OP_KEY.test(opKey)) throw new NovaError('USAGE', 'opKey must match ' + String(C.OP_KEY))
  }
  /** Idempotent replay: identical retry -> original receipt; different payload -> conflict. */
  function replayOf(task, opKey, fp) {
    const prior = task.opKeys.get(opKey)
    if (!prior) return null
    if (prior.fp !== fp) throw new NovaError('IDEMPOTENCY_CONFLICT', 'the operation key was used for a different request')
    return { ...prior.receipt, replayed: true }
  }
  function checkRevision(task, expected) {
    if (!Number.isSafeInteger(expected)) throw new NovaError('USAGE', 'expectedRevision must be an integer')
    if (expected !== task.seq) throw new NovaError('STALE_REVISION', 'the task changed (expected revision ' + expected + ', actual ' + task.seq + ')', { expected, actual: task.seq })
  }
  function checkAttempt(task, attemptId, expectedAttemptRevision) {
    const attempt = task.attempts.get(attemptId)
    if (!attempt) throw new NovaError('UNKNOWN_ATTEMPT', 'the attempt does not belong to this task')
    if (task.currentAttemptId !== attemptId || !attempt.open) throw new NovaError('STALE_ATTEMPT', 'the attempt is not the current open attempt')
    if (!Number.isSafeInteger(expectedAttemptRevision)) throw new NovaError('USAGE', 'expectedAttemptRevision must be an integer')
    if (expectedAttemptRevision !== attempt.revision) throw new NovaError('STALE_ATTEMPT_REVISION', 'the attempt changed (expected ' + expectedAttemptRevision + ', actual ' + attempt.revision + ')', { expected: expectedAttemptRevision, actual: attempt.revision })
    return attempt
  }
  const fingerprint = (op, fields) => C.digest({ op, ...fields })

  // ── mutations ──
  /** Create a Nova task identity (idempotent per principal + key). */
  function createTask(principal, input) {
    authorizeWrite(principal)
    if (!input || typeof input.principalId !== 'string' || input.principalId === '' || typeof input.idempotencyKey !== 'string' || !C.OP_KEY.test(input.idempotencyKey)) throw new NovaError('USAGE', 'createTask needs principalId and a valid idempotencyKey')
    if (typeof input.mode !== 'string' || !MODE.test(input.mode)) throw new NovaError('USAGE', 'invalid mode')
    const workspace = input.workspace
    if (!workspace || typeof workspace.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workspace.id) || typeof workspace.root !== 'string' || !path.isAbsolute(workspace.root)) throw new NovaError('USAGE', 'workspace needs an id and an absolute root')
    const request = input.request === undefined ? {} : input.request
    const keyHash = C.sha256Hex(input.principalId + '\n' + input.idempotencyKey)
    const fp = fingerprint('createTask', { principalId: input.principalId, mode: input.mode, workspaceId: workspace.id, workspaceRoot: workspace.root, request })
    if (retired.has(keyHash)) throw new NovaError('IDEMPOTENCY_RETIRED', 'the idempotency key belongs to a Nova identity whose journal is missing')
    const existingId = intake.get(keyHash)
    if (existingId) {
      const existing = tasks.get(existingId)
      assertHealthy(existing)
      if (existing.fingerprint !== fp) throw new NovaError('IDEMPOTENCY_CONFLICT', 'the idempotency key was used for a different submission')
      return { ...existing.createdReceipt, replayed: true }
    }
    assertWritable()
    let realWorkspace
    try { realWorkspace = fs.realpathSync(workspace.root); if (!fs.statSync(realWorkspace).isDirectory()) throw new Error('not a directory') } catch { throw new NovaError('WORKSPACE_INVALID', 'the workspace root does not exist') }
    const realStore = fs.realpathSync(root)
    const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
    if (inside(realStore, realWorkspace) || inside(realWorkspace, realStore)) throw new NovaError('STATE_INSIDE_WORKSPACE', 'Nova authority state must live outside every workspace (and a workspace outside the authority root)')
    const task = blankTask(C.newTaskId())
    return commit(task, 'task_created', { taskInstanceId: C.newTaskInstanceId(), principalId: input.principalId, intakeKeyHash: keyHash, fingerprint: fp, workspace: { id: workspace.id, root: realWorkspace }, mode: input.mode, request })
  }

  /** Open the next attempt (first, or after repair_pending). Task-revision CAS. */
  function openAttempt(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('openAttempt', { taskId: task.taskId })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    if (!['prepared', 'repair_pending'].includes(task.state)) throw new NovaError('ILLEGAL_TRANSITION', 'cannot open an attempt from ' + task.state)
    const attemptId = C.newAttemptId()
    return commit(task, 'attempt_opened', { attemptId, ordinal: task.attemptOrdinal + 1 }, { attemptId, opKey: input.opKey, fp })
  }

  /** Register the frozen candidate of the current attempt (identity contract only; capture is N03). */
  function registerCandidate(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    if (typeof input.snapshotDigest !== 'string' && !input.manifest) throw new NovaError('USAGE', 'registerCandidate needs a snapshotDigest or a manifest')
    const fp = fingerprint('registerCandidate', { taskId: task.taskId, attemptId: input.attemptId, workspaceId: input.workspaceId, snapshotDigest: input.snapshotDigest || null, baseDigest: input.baseDigest === undefined ? null : input.baseDigest, manifest: input.manifest || null })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    checkAttempt(task, input.attemptId, input.expectedAttemptRevision)
    if (input.workspaceId !== task.workspace.id) throw new NovaError('WORKSPACE_MISMATCH', 'the candidate names a different workspace than the task')
    if (task.state !== 'executing') throw new NovaError('ILLEGAL_TRANSITION', 'a candidate is registered while executing, not in ' + task.state)
    if (task.attempts.get(input.attemptId).candidate) throw new NovaError('CANDIDATE_EXISTS', 'the attempt already froze a candidate; a repair is a new attempt')
    let digestValue = input.snapshotDigest
    let manifestDigest = null
    if (input.manifest) {
      const computed = C.snapshotDigest(input.manifest)
      if (digestValue !== undefined && digestValue !== computed) throw new NovaError('CANDIDATE_MISMATCH', 'the supplied snapshotDigest does not match the manifest')
      digestValue = computed; manifestDigest = computed
    }
    const identity = C.candidateIdentity({ taskId: task.taskId, taskInstanceId: task.taskInstanceId, attemptId: input.attemptId, workspaceId: task.workspace.id, baseDigest: input.baseDigest, snapshotDigest: digestValue })
    return commit(task, 'candidate_registered', { attemptId: input.attemptId, identity, candidateId: C.candidateId(identity), manifestDigest }, { attemptId: input.attemptId, opKey: input.opKey, fp })
  }

  /** Generic lifecycle transition (revision CAS + exact attempt CAS). */
  function transition(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('transition', { taskId: task.taskId, to: input.to, reason: input.reason || null, attemptId: input.attemptId || null })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    if (!C.STATES.includes(input.to)) throw new NovaError('USAGE', 'unknown target state')
    if (C.RESERVED_STATES.includes(input.to)) throw new NovaError('RESERVED_FOR_N03', input.to + ' is decided by the N03 completion gate; N01 never enters it')
    if (C.DEDICATED_ENTRY[input.to]) throw new NovaError('ILLEGAL_TRANSITION', input.to + ' is entered only through ' + C.DEDICATED_ENTRY[input.to])
    if (!C.TRANSITIONS[task.state].includes(input.to)) throw new NovaError('ILLEGAL_TRANSITION', task.state + ' -> ' + input.to + ' is not allowed')
    if (input.to === 'interrupted' && task.state !== 'cancelling') throw new NovaError('ILLEGAL_TRANSITION', 'interrupted follows cancelling')
    if (input.to === 'held' && (typeof input.reason !== 'string' || input.reason === '')) throw new NovaError('USAGE', 'a hold needs a reason')
    let attemptId = null
    const liveAttempt = task.currentAttemptId ? task.attempts.get(task.currentAttemptId) : null
    if (liveAttempt && liveAttempt.open) {
      checkAttempt(task, input.attemptId, input.expectedAttemptRevision)
      attemptId = input.attemptId
    } else if (input.attemptId) throw new NovaError('STALE_ATTEMPT', 'there is no open attempt to name')
    return commit(task, 'state_transition', { from: task.state, to: input.to, reason: input.reason ? String(input.reason).slice(0, C.LIMITS.reasonChars) : null, attemptId }, { attemptId, opKey: input.opKey, fp })
  }

  /**
   * Allocate a budget scope (N02). Task-revision CAS and an idempotent receipt
   * like every mutation. Allocation is a Controller act: no agent holds the
   * internal principal, so no worker can create or enlarge a budget.
   */
  function allocateBudget(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('allocateBudget', { taskId: task.taskId, parentBudgetId: input.parentBudgetId === undefined ? null : input.parentBudgetId, ownerAgentId: input.ownerAgentId, limits: input.limits, label: input.label || null })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    let limits
    try { limits = B.validateLimits(input.limits) } catch (error) { throw error instanceof NovaError ? error : new NovaError('BUDGET_INVALID', String(error && error.message)) }
    const parentBudgetId = input.parentBudgetId === undefined ? null : input.parentBudgetId
    if (parentBudgetId === null ? [...task.budgets.values()].some((b) => b.parentBudgetId === null) : !task.budgets.has(parentBudgetId)) throw new NovaError(parentBudgetId === null ? 'BUDGET_ROOT_EXISTS' : 'UNKNOWN_BUDGET', parentBudgetId === null ? 'the task already has a root budget' : 'unknown parent budget')
    if (parentBudgetId !== null) {
      const parent = task.budgets.get(parentBudgetId)
      B.checkCarveOut(parent.limits, [...task.budgets.values()].filter((b) => b.parentBudgetId === parentBudgetId).map((b) => b.limits), limits)
    }
    if (typeof input.ownerAgentId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.ownerAgentId)) throw new NovaError('USAGE', 'invalid ownerAgentId')
    return commit(task, 'budget_allocated', { budgetId: C.newBudgetId(), parentBudgetId, ownerAgentId: input.ownerAgentId, limits, label: input.label ? String(input.label).slice(0, 80) : undefined }, { opKey: input.opKey, fp })
  }

  /**
   * N03: record an immutable verification plan for the current attempt's
   * candidate (task-revision CAS, exact attempt CAS, idempotent). Does not
   * change the task lifecycle.
   */
  function planVerification(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const plan = input.plan || {}
    const fp = fingerprint('planVerification', { taskId: task.taskId, attemptId: input.attemptId, plan })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    const attempt = checkAttempt(task, input.attemptId, input.expectedAttemptRevision)
    if (!attempt.candidate) throw new NovaError('NO_CANDIDATE', 'the attempt has no registered candidate')
    if (plan.candidateId !== attempt.candidate.candidateId) throw new NovaError('CANDIDATE_MISMATCH', 'the plan names a different candidate than the attempt registered')
    const snapshotDigest = attempt.candidate.identity.snapshotDigest
    const checks = (plan.checks || []).map((c) => ({ checkId: c.checkId, kind: c.kind, version: c.version, required: c.required, ...(c.overridable ? { overridable: true } : {}) }))
    const planDigest = C.digest({ candidateId: plan.candidateId, implementerAgentId: plan.implementerAgentId, snapshotDigest, checks })
    return commit(task, 'verification_planned', { planId: C.newPlanId(), candidateId: plan.candidateId, implementerAgentId: plan.implementerAgentId, snapshotDigest, checks, planDigest, journalRevision: attempt.candidate.registeredSeq }, { attemptId: input.attemptId, opKey: input.opKey, fp })
  }

  /** N03: record the authoritative verification verdict of a plan. The reducer re-checks every PASS against the evidence. */
  function recordVerdict(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const v = input.verdict || {}
    const fp = fingerprint('recordVerdict', { taskId: task.taskId, planId: input.planId, verdict: v })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    const plan = task.verifications.get(input.planId)
    if (!plan) throw new NovaError('UNKNOWN_PLAN', 'no such verification plan')
    if (plan.verdict) throw new NovaError('VERDICT_EXISTS', 'the plan already has a verdict')
    const attempt = task.attempts.get(plan.attemptId)
    if (!attempt.open || task.currentAttemptId !== plan.attemptId) throw new NovaError('STALE_ATTEMPT', 'the plan belongs to a closed attempt')
    const body = { planId: input.planId, outcome: v.outcome, reviewDisposition: v.reviewDisposition, reasons: v.reasons || [], results: v.results || [] }
    return commit(task, 'verification_verdict', { ...body, verdictDigest: C.digest(body) }, { attemptId: plan.attemptId, opKey: input.opKey, fp })
  }

  /**
   * N04: preview the completion policy for a stage (read-only, no record).
   */
  function previewCompletion(principal, taskId, stage) {
    authorizeRead(principal)
    const task = lookup(taskId)
    const v = completionPolicy.evaluate(task, stage)
    return structuredClone({ allowed: v.allowed, reasons: v.reasons, stage, to: v.to, planId: v.planId, candidateId: v.candidateId, snapshotDigest: v.snapshotDigest, reviewDisposition: v.reviewDisposition, override: v.override })
  }

  /**
   * N04: record the Controller's completion decision (`ready` then `complete`).
   * The caller supplies NO outcome: the store evaluates the policy itself, refuses
   * with COMPLETION_DENIED (and the reasons) when it does not hold, and the
   * reducer re-checks it. Task-revision and exact-attempt CAS, idempotent receipt.
   */
  function decideCompletion(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('decideCompletion', { taskId: task.taskId, stage: input.stage, attemptId: input.attemptId })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    checkAttempt(task, input.attemptId, input.expectedAttemptRevision)
    if (!completionPolicy.STAGES[input.stage]) throw new NovaError('USAGE', 'stage must be ready or complete')
    const verdict = completionPolicy.evaluate(task, input.stage)
    if (!verdict.allowed) throw new NovaError('COMPLETION_DENIED', 'the completion policy denies ' + input.stage + ': ' + verdict.reasons.join(', '), { reasons: verdict.reasons })
    return commit(task, 'completion_decided', { stage: input.stage, from: verdict.from, to: verdict.to, planId: verdict.planId, candidateId: verdict.candidateId, snapshotDigest: verdict.snapshotDigest, reviewDisposition: verdict.reviewDisposition, policyDigest: verdict.policyDigest, attemptId: input.attemptId }, { attemptId: input.attemptId, opKey: input.opKey, fp })
  }

  /** Durable intent, recorded BEFORE the external effect is dispatched. */
  function beginEffect(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    if (typeof input.kind !== 'string' || !C.KIND.test(input.kind)) throw new NovaError('USAGE', 'invalid effect kind')
    const replayPolicy = input.replay || { policy: 'never' }
    if (!C.REPLAY_POLICIES.includes(replayPolicy.policy) || (replayPolicy.policy === 'safe-by-contract' && !(typeof replayPolicy.contractRef === 'string' && /^[A-Za-z0-9._:/-]{1,128}$/.test(replayPolicy.contractRef)))) throw new NovaError('USAGE', 'safe-by-contract replay needs the contractRef of the external idempotency contract')
    const paramsText = C.canonicalize(input.params === undefined ? null : input.params)
    if (Buffer.byteLength(paramsText, 'utf8') > C.LIMITS.paramsBytes) throw new NovaError('USAGE', 'effect params exceed ' + C.LIMITS.paramsBytes + ' bytes; pass a digest instead')
    const candidateId = input.candidateId === undefined ? null : input.candidateId
    const fp = fingerprint('beginEffect', { taskId: task.taskId, attemptId: input.attemptId, kind: input.kind, params: input.params === undefined ? null : input.params, candidateId, replay: replayPolicy })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    checkAttempt(task, input.attemptId, input.expectedAttemptRevision)
    if (!EFFECT_ADMITTING.has(task.state)) throw new NovaError('STATE_REFUSES_EFFECT', 'state ' + task.state + ' admits no external effect')
    const attempt = task.attempts.get(input.attemptId)
    if (candidateId !== null && (!attempt.candidate || attempt.candidate.candidateId !== candidateId)) throw new NovaError('CANDIDATE_MISMATCH', 'the effect names a candidate the attempt does not have')
    return commit(task, 'effect_intent', { opId: C.newOperationId(), kind: input.kind, attemptId: input.attemptId, candidateId, paramsDigest: C.sha256Hex(paramsText), params: input.params === undefined ? undefined : input.params, replay: { policy: replayPolicy.policy, ...(replayPolicy.contractRef ? { contractRef: replayPolicy.contractRef } : {}) } }, { attemptId: input.attemptId, opKey: input.opKey, fp })
  }

  /** Record the result of a dispatched effect; closes admission to stale results. */
  function settleEffect(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    if (!C.EFFECT_OUTCOMES.includes(input.outcome)) throw new NovaError('USAGE', 'outcome must be succeeded, failed or uncertain')
    const resultText = C.canonicalize(input.result === undefined ? null : input.result)
    if (Buffer.byteLength(resultText, 'utf8') > C.LIMITS.payloadBytes) throw new NovaError('USAGE', 'effect result exceeds ' + C.LIMITS.payloadBytes + ' bytes; pass a digest instead')
    const resultDigest = C.sha256Hex(resultText)
    const fp = fingerprint('settleEffect', { taskId: task.taskId, opId: input.opId, outcome: input.outcome, resultDigest, reason: input.reason || null })
    const prior = task.opKeys.get(input.opKey)
    if (prior) {
      if (prior.fp !== fp) throw new NovaError('IDEMPOTENCY_CONFLICT', 'the operation key was used for a different request')
      if (prior.receipt.type === 'effect_conflict') throw new NovaError('EFFECT_CONFLICT', 'a conflicting response for this operation is already held', { receipt: { ...prior.receipt, replayed: true } })
      return { ...prior.receipt, replayed: true }
    }
    const effect = task.effects.get(input.opId)
    if (!effect) throw new NovaError('UNKNOWN_OPERATION', 'no such operation on this task')
    if (typeof input.attemptId !== 'string' || input.attemptId !== effect.attemptId) throw new NovaError('UNKNOWN_ATTEMPT', 'the operation belongs to a different attempt')
    const attempt = task.attempts.get(effect.attemptId)
    if (!attempt.open || task.currentAttemptId !== effect.attemptId) throw new NovaError('STALE_ATTEMPT', 'the attempt was closed; its effect results are no longer admitted (the operation stays held)')
    if (effect.outcome && !effect.conflict) {
      // A second response: an identical one is a duplicate delivery, a different one is a conflict.
      if (effect.outcome.outcome === input.outcome && effect.outcome.resultDigest === resultDigest) return { ...effect.outcomeReceipt, replayed: true }
    }
    assertHealthy(task); assertWritable()
    if (effect.state === 'intended') {
      return commit(task, 'effect_outcome', { opId: input.opId, attemptId: effect.attemptId, outcome: input.outcome, resultDigest, result: input.result === undefined ? undefined : input.result, reason: input.reason ? String(input.reason).slice(0, C.LIMITS.reasonChars) : undefined }, { attemptId: effect.attemptId, opKey: input.opKey, fp })
    }
    const receipt = commit(task, 'effect_conflict', { opId: input.opId, attemptId: effect.attemptId, attempted: { outcome: input.outcome, resultDigest } }, { attemptId: effect.attemptId, opKey: input.opKey, fp })
    throw new NovaError('EFFECT_CONFLICT', 'a conflicting response was recorded; the operation and task are held', { receipt })
  }

  /**
   * Release a task held for an uncertain effect back to the state it was held from. N01 only records it: every unresolved operation must
   * already be resolved from trusted evidence, and a trusted `hold-release` observation (operator provenance) must name the release.
   */
  function releaseHold(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('releaseHold', { taskId: task.taskId, attemptId: input.attemptId, evidenceId: input.evidenceId })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    checkRevision(task, input.expectedRevision)
    checkAttempt(task, input.attemptId, input.expectedAttemptRevision)
    if (task.state !== 'held' || !task.hold) throw new NovaError('NOT_HELD', 'the task is not held')
    if (!String(task.hold.reason).startsWith('uncertain-effect:') || !C.HOLD_RELEASABLE_TO.includes(task.hold.from)) throw new NovaError('HOLD_NOT_RELEASABLE', 'a hold for ' + String(task.hold.reason).split(':')[0] + ' cannot be released; it can only be abandoned', { reason: task.hold.reason })
    const unresolved = [...task.effects.values()].filter((e) => e.state === 'held' || (e.state === 'intended' && e.attemptId === input.attemptId))
    if (unresolved.length) throw new NovaError('UNRESOLVED_OPERATIONS', unresolved.length + ' operation(s) are still unresolved', { opIds: unresolved.slice(0, 20).map((e) => e.opId) })
    const evidence = task.evidence.get(input.evidenceId)
    if (!evidence || !evidence.trusted || evidence.kind !== C.HOLD_RELEASE_EVIDENCE_KIND || evidence.attemptId !== input.attemptId || evidence.operationId) throw new NovaError('EVIDENCE_UNTRUSTED', 'a release needs a trusted hold-release observation of this attempt')
    return commit(task, 'hold_released', { attemptId: input.attemptId, from: 'held', to: task.hold.from, evidenceId: input.evidenceId }, { attemptId: input.attemptId, opKey: input.opKey, fp })
  }

  /** Resolve a HELD operation from trusted evidence bound to it. Never from a claim. */
  function resolveEffect(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('resolveEffect', { taskId: task.taskId, opId: input.opId, resolution: input.resolution, evidenceId: input.evidenceId })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertHealthy(task); assertWritable()
    if (!C.EFFECT_RESOLUTIONS.includes(input.resolution)) throw new NovaError('USAGE', 'resolution must be succeeded or failed')
    const effect = task.effects.get(input.opId)
    if (!effect) throw new NovaError('UNKNOWN_OPERATION', 'no such operation on this task')
    if (effect.state !== 'held') throw new NovaError('NOT_HELD', 'only a held operation can be resolved')
    const evidence = task.evidence.get(input.evidenceId)
    if (!evidence) throw new NovaError('EVIDENCE_NOT_FOUND', 'unknown evidence')
    if (!evidence.trusted) throw new NovaError('EVIDENCE_UNTRUSTED', 'an untrusted claim cannot resolve a held operation')
    if (evidence.operationId !== input.opId) throw new NovaError('OPERATION_MISMATCH', 'the evidence is bound to a different operation')
    return commit(task, 'effect_resolution', { opId: input.opId, attemptId: effect.attemptId, resolution: input.resolution, evidenceId: input.evidenceId }, { attemptId: effect.attemptId, opKey: input.opKey, fp })
  }

  function commitEvidence(task, opKey, fp, admitted) {
    if (admitted.duplicateOf) return { ...task.evidence.get(admitted.duplicateOf).receipt, replayed: true }
    assertHealthy(task); assertWritable()
    return commit(task, 'evidence_recorded', { attemptId: admitted.attemptId, evidence: admitted }, { attemptId: admitted.attemptId, opKey, fp })
  }
  function evidenceEntry(name, principal, input, admit) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const { opKey, taskId, ...rest } = input
    const fp = fingerprint(name, { taskId: task.taskId, input: rest })
    const replayed = replayOf(task, opKey, fp)
    if (replayed) return replayed
    assertHealthy(task)
    return commitEvidence(task, opKey, fp, admit(task, input))
  }
  /** An untrusted agent/tool statement. Recorded as such; satisfies nothing. */
  const recordClaim = (principal, input) => evidenceEntry('recordClaim', principal, input, policy.admitClaim)
  /** A fact the trusted Controller itself observed. */
  const recordObservation = (principal, input) => evidenceEntry('recordObservation', principal, input, policy.admitObservation)
  /** A verifier-signed statement, checked against the host key registry and the exact bindings. */
  const recordAttestation = (principal, input) => evidenceEntry('recordAttestation', principal, input, policy.admitAttestation)

  // ── reads ──
  function view(task) {
    return Object.freeze(structuredClone({
      taskId: task.taskId, taskInstanceId: task.taskInstanceId, principalId: task.principalId, mode: task.mode, request: task.request, workspace: task.workspace, state: task.state, revision: task.seq,
      hold: task.hold, holdReleases: task.holdReleases, health: task.health, healthDetail: task.healthDetail, headHash: task.headHash, createdAt: task.createdAt, updatedAt: task.updatedAt,
      currentAttemptId: task.currentAttemptId, integrity: task.integrity, completion: task.completion || null,
      budgets: [...task.budgets.values()].map((budget) => ({ ...budget })),
      verifications: [...task.verifications.values()].map((v) => ({ ...v })),
      attempts: [...task.attempts.values()].map((attempt) => ({ ...attempt })),
      effects: [...task.effects.values()].map(({ outcomeReceipt, ...effect }) => effect),
      evidence: [...task.evidence.values()].map(({ receipt, ...evidence }) => evidence),
    }))
  }
  function getTask(principal, taskId) { authorizeRead(principal); return view(lookup(taskId)) }
  function list(principal) { authorizeRead(principal); return [...tasks.values()].filter((task) => !(task.seq === 0 && task.health === 'torn-tail')).map((task) => ({ taskId: task.taskId, state: task.state, revision: task.seq, health: task.health })) }
  function evidenceSummary(principal, taskId, query) { authorizeRead(principal); return policy.summarize(lookup(taskId), query) }
  /** The operation keys each retry must reuse: idempotent receipts survive restart (they are in the journal). */
  function receiptFor(principal, taskId, opKey) { authorizeRead(principal); const prior = lookup(taskId).opKeys.get(opKey); return prior ? { ...prior.receipt } : null }

  // ── recovery ──
  function repairTail(task) {
    const file = journalPath(task.taskId)
    const { tornBytes, tornDigest } = task
    if (task.seq === 0) {
      // The very first record never completed, so no one was ever acknowledged
      // this identity: discard the whole unacknowledged creation.
      fs.rmSync(path.dirname(file), { recursive: true, force: true })
      tasks.delete(task.taskId)
      return
    }
    fs.truncateSync(file, task.bytes)
    const fd = fs.openSync(file, 'r+'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    const live = structuredClone(task)
    Object.assign(live, { health: 'ok', healthDetail: null, tornBytes: 0, tornDigest: null })
    tasks.set(task.taskId, live)
    commit(live, 'integrity_event', { kind: 'tail-repaired', details: { truncatedBytes: tornBytes, discardedDigest: tornDigest } }, {})
  }

  /**
   * Deterministic restart recovery, under the writer only. Repairs torn tails,
   * turns every intent without an outcome into `uncertain/held` (never
   * re-dispatching it), reports ops that declared an external idempotency
   * contract as replay-eligible, and rebuilds the derived index. Idempotent: a
   * crash during recovery is safe to recover again.
   */
  function recover(principal, options = {}) {
    authorizeWrite(principal)
    assertWritable()
    const report = { tailsRepaired: [], effectsHeld: [], replayEligible: [], corrupt: [], rolledBack: [], ioReloaded: [], indexRebuilt: false }
    for (const taskId of [...tasks.keys()]) {
      let task = tasks.get(taskId)
      if (task.health === 'io-error') { task = loadTask(taskId, null); register(task); report.ioReloaded.push(taskId) }
      if (task.health === 'torn-tail') {
        repairTail(task)
        report.tailsRepaired.push({ taskId, truncatedBytes: task.tornBytes, discardedUnacknowledgedCreation: task.seq === 0 })
        task = tasks.get(taskId)
        if (!task) continue
      }
      if (task.health === 'corrupt') { report.corrupt.push({ taskId, detail: task.healthDetail }); continue }
      if (task.health === 'rolled-back') { report.rolledBack.push({ taskId, detail: task.healthDetail }); continue }
      if (C.TERMINAL.includes(task.state)) continue
      if (options.effects === false) continue   // N02: a caller that classifies effects itself runs this pass first
      for (const effect of [...task.effects.values()]) {
        if (effect.state !== 'intended') continue
        const attempt = task.attempts.get(effect.attemptId)
        if (effect.replay.policy === 'safe-by-contract' && effect.replay.contractRef) { report.replayEligible.push({ taskId, opId: effect.opId, contractRef: effect.replay.contractRef }); continue }
        const opKey = 'recovery:' + effect.opId
        const fp = fingerprint('recoverEffect', { opId: effect.opId })
        const current = tasks.get(taskId)
        commit(current, 'effect_outcome', { opId: effect.opId, attemptId: effect.attemptId, outcome: 'uncertain', resultDigest: C.sha256Hex(C.canonicalize(null)), reason: 'recovered-without-outcome' }, { attemptId: attempt.attemptId, opKey, fp })
        report.effectsHeld.push({ taskId, opId: effect.opId })
      }
    }
    writeIndex(); report.indexRebuilt = indexStatus === 'ok'
    log({ event: 'nova-recovery', ...Object.fromEntries(Object.entries(report).map(([key, value]) => [key, Array.isArray(value) ? value.length : value])) })
    return report
  }

  /**
   * Explicit operator acknowledgement that the journal is behind or diverges
   * from the derived index (restore from backup, deliberate truncation). The
   * journal stays authoritative; the acknowledgement is itself journaled.
   */
  function acknowledgeRollback(principal, input) {
    authorizeWrite(principal)
    checkOpKey(input.opKey)
    const task = lookup(input.taskId)
    const fp = fingerprint('acknowledgeRollback', { taskId: task.taskId, reason: input.reason || null })
    const replayed = replayOf(task, input.opKey, fp)
    if (replayed) return replayed
    assertWritable()
    if (task.health !== 'rolled-back') throw new NovaError('USAGE', 'the task is not flagged rolled-back')
    const live = structuredClone(task); live.health = 'ok'; live.healthDetail = null
    const receipt = commit(live, 'integrity_event', { kind: 'rollback-acknowledged', details: { reason: String(input.reason || '').slice(0, C.LIMITS.reasonChars), indexWas: task.healthDetail } }, { opKey: input.opKey, fp })
    return receipt
  }

  /** Rebuild the derived index from the journals (never the other way). */
  function rebuildIndex(principal) {
    authorizeWrite(principal)
    assertWritable()
    writeIndex()
    return { status: indexStatus, tasks: tasks.size }
  }

  /** Re-read one task's journal from disk (after IO_ERROR, or to detect out-of-band edits). */
  function reload(principal, taskId) {
    authorizeWrite(principal)
    lookup(taskId)
    const task = loadTask(taskId, null)
    register(task)
    return view(task)
  }

  /** Compare every in-memory task with its journal on disk. */
  function verifyIntegrity(principal) {
    authorizeRead(principal)
    const result = []
    for (const task of tasks.values()) {
      const disk = loadTask(task.taskId, null)
      result.push({ taskId: task.taskId, ok: disk.health === 'ok' && disk.seq === task.seq && disk.headHash === task.headHash, disk: { health: disk.health, seq: disk.seq }, memory: { health: task.health, seq: task.seq } })
    }
    return result
  }

  function health() {
    const degraded = problems.length > 0 || indexStatus === 'unreadable' || [...tasks.values()].some((task) => task.health !== 'ok')
    return { state: closed ? 'closed' : degraded ? 'degraded' : 'ok', writable: writable && !superseded && !closed, generation: ownGeneration, tasks: tasks.size, indexStatus, problems: [...problems] }
  }

  return Object.freeze({
    root, tasksDir, indexPath, epochPath, journalPath,
    open, close() { closed = true },
    createTask, openAttempt, registerCandidate, transition,
    allocateBudget, planVerification, recordVerdict, previewCompletion, decideCompletion, beginEffect, settleEffect, resolveEffect, releaseHold,
    recordClaim, recordObservation, recordAttestation,
    getTask, list, evidenceSummary, receiptFor,
    recover, acknowledgeRollback, rebuildIndex, reload, verifyIntegrity, health,
  })
}

/**
 * Adapter from the P2 host Controller core to the store's fence: the store is
 * writable only while the core holds the installation lock (`ownershipHeld`,
 * which already folds in `enforceOwnership`) and is not closed, under the lock
 * generation the host acquired. No new ownership mechanism.
 */
function fenceFromCore(core) {
  const generation = () => (core.ownership && core.ownership.generation) || null
  // No lock generation (an unenforced test core, or ownership not acquired) means no write authority.
  return { held: () => core.ownershipHeld === true && core.closed !== true && generation() !== null, generation }
}

module.exports = { createTaskStore, fenceFromCore, SimulatedCrash, replay, reduce, blankTask }

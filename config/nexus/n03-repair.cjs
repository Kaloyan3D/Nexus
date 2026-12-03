'use strict'

/**
 * nexus/n03-repair — when a task's N03 verification fails, decide (from the Controller's own trusted records only) whether the failure is
 * ACTIONABLE, and build the bounded repair brief for the next attempt of the SAME task (`repair_pending → executing`, the existing state machine).
 *
 * Actionable:
 *   - a deterministic check (unit/smoke, security, …) that ran and FAILED (outcome `fail`): its exit code and output tails are concrete;
 *   - an independent review that REJECTED the candidate with at least one blocking finding (high/medium) of class `regression` or `requirement`
 *     (or, from a reviewer that does not classify, any high/medium finding naming a file).
 * Never actionable (fail closed, no repair):
 *   - a candidate-integrity failure (the stored bytes are not the registered candidate);
 *   - a check or a review that did not produce a verdict (`unavailable`, `interrupted`, `invalid` — a provider error, an identity/nonce mismatch, a
 *     truncated reply): that is not a defect of the candidate, and repairing it would hide the verification failure;
 *   - a review whose only findings are `pre-existing` / `out-of-scope`, or low severity (a rejection without a concrete reason).
 * The repair never relaxes anything: the request is unchanged, the attempt runs inside the task's remaining budget, and the new candidate is verified
 * again from scratch (every deterministic check and a new independent review). The number of N03 repair attempts per task is bounded.
 */

const crypto = require('node:crypto')

const BRIEF_KIND = 'n03-repair-brief'
const SCHEMA = 'nexus.n03-repair-brief/1'
const DEFAULTS = Object.freeze({ maxAttempts: 2, maxFindings: 12, maxBriefChars: 6000, tailChars: 1200 })
const BLOCKING = new Set(['high', 'medium'])
const REPAIRABLE_CLASSES = new Set(['regression', 'requirement'])
const NO_VERDICT = new Set(['unavailable', 'interrupted', 'invalid', 'error'])
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex')

/** The brief recorded on an attempt (trusted Controller evidence), or null. */
function briefOf(view, attemptId) {
  const id = attemptId || (view && view.currentAttemptId)
  const e = ((view && view.evidence) || []).filter((x) => x.trusted && x.kind === BRIEF_KIND && x.attemptId === id).slice(-1)[0]
  return e ? e.payload : null
}
/** N03 repair attempts already opened for this task. */
function attemptsUsed(view) { return ((view && view.evidence) || []).filter((x) => x.trusted && x.kind === BRIEF_KIND).length }

/** The text a worker or an orchestrator receives: the immutable request, plus the Controller's repair brief of the CURRENT attempt when there is one. */
function taskTextOf(view) {
  const prompt = String(view && view.request && view.request.prompt || '')
  const b = briefOf(view)
  return b && b.brief ? prompt + '\n\n' + b.brief : prompt
}

/**
 * Facts about the failed N03 verification of the current attempt. Pure over the task view.
 * @returns {{ actionable: boolean, refusal: string|null, kinds: string[], failedChecks: object[], findings: object[], attemptsUsed: number, limit: number, planId: string|null }}
 */
/** The defects the N03 verification found in ONE attempt's candidate (its latest verified plan), or null when that candidate has no verdict. Pure. */
function defectsOf(view, attempt, options = {}) {
  const candidateId = attempt && attempt.candidate && attempt.candidate.candidateId
  if (!candidateId) return null
  const plan = ((view && view.verifications) || []).filter((p) => p.candidateId === candidateId && p.verdict).slice(-1)[0]
  if (!plan) return null
  const out = { planId: plan.planId, kinds: [], failedChecks: [], findings: [], ignoredFindings: 0, noVerdict: false, integrity: false }
  const results = ((view && view.evidence) || []).filter((e) => e.trusted && e.kind === 'check-result' && e.payload && e.payload.planId === plan.planId)
  const latest = new Map(); for (const e of results) latest.set(e.payload.checkId, e.payload)
  const kinds = new Set()
  for (const [checkId, r] of latest) {
    if (checkId === 'candidate-integrity') { if (r.outcome !== 'pass') out.integrity = true; continue }
    if (r.kind === 'review' || checkId === 'independent-review' || Array.isArray(r.findings)) {
      if (r.outcome === 'fail') {
        const all = (r.findings || []).map((f) => ({ class: f.class || null, severity: f.severity, path: clip(f.path, 200), message: clip(f.message, 600) }))
        const blocking = all.filter((f) => BLOCKING.has(f.severity) && (f.class ? REPAIRABLE_CLASSES.has(f.class) : Boolean(f.path)))
        out.ignoredFindings += all.length - blocking.length
        if (blocking.length) { kinds.add('reviewer'); out.findings.push(...blocking) }
      } else if (NO_VERDICT.has(r.outcome)) out.noVerdict = true
      continue
    }
    if (r.outcome === 'fail') { kinds.add('deterministic'); out.failedChecks.push({ checkId, reason: clip(r.reason, 120) || null, exitCode: r.exitCode === undefined ? null : r.exitCode, timedOut: Boolean(r.timedOut), stdoutTail: clip(r.stdoutTail, DEFAULTS.tailChars), stderrTail: clip(r.stderrTail, DEFAULTS.tailChars) }) } else if (NO_VERDICT.has(r.outcome)) out.noVerdict = true
  }
  out.findings = out.findings.slice(0, options.maxFindings || DEFAULTS.maxFindings)
  out.kinds = [...kinds].sort()
  return out
}
/** What a set of defects is, for comparing two attempts: the failed checks and, per reviewer finding, its file, class and severity (the wording varies). */
const defectSignature = (d) => JSON.stringify([d.failedChecks.map((c) => c.checkId).sort(), d.findings.map((f) => [f.path, f.class, f.severity].join('|')).sort()])
/** The defects of the most recent attempt whose candidate was verified (a later attempt that produced no candidate has none of its own). Pure. */
function latestDefects(view, options = {}) {
  const attempts = ((view && view.attempts) || []).slice().sort((a, b) => (b.ordinal || 0) - (a.ordinal || 0))
  for (const a of attempts) { const d = defectsOf(view, a, options); if (d) return { ...d, attemptId: a.attemptId } }
  return null
}

function repairFacts(view, options = {}) {
  const limit = Number.isInteger(options.maxAttempts) && options.maxAttempts >= 0 ? options.maxAttempts : DEFAULTS.maxAttempts
  const used = attemptsUsed(view)
  const base = { actionable: false, refusal: null, kinds: [], failedChecks: [], findings: [], ignoredFindings: 0, attemptsUsed: used, limit, planId: null }
  if (!view || view.state !== 'repair_pending') return { ...base, refusal: 'not-repair-pending' }
  const attemptId = view.currentAttemptId || ((view.attempts || []).slice(-1)[0] || {}).attemptId
  const attempt = (view.attempts || []).find((a) => a.attemptId === attemptId)
  const d = defectsOf(view, attempt, options)
  if (!d) return { ...base, refusal: 'no-verdict' }
  Object.assign(base, { planId: d.planId, kinds: d.kinds, failedChecks: d.failedChecks, findings: d.findings, ignoredFindings: d.ignoredFindings })
  if (d.integrity) return { ...base, refusal: 'candidate-integrity-failed' }
  if (!d.kinds.length) return { ...base, refusal: d.noVerdict ? 'verification-without-verdict' : 'no-concrete-defect' }
  if (used >= limit) return { ...base, refusal: 'repair-limit-reached' }
  // owner decision 2026-12-03: a repair that ends with the SAME defects as the attempt before it made no progress; another one would only spend budget
  if (used >= 1 && attempt && attempt.ordinal > 1) {
    const prev = (view.attempts || []).find((a) => a.ordinal === attempt.ordinal - 1)
    const before = prev ? defectsOf(view, prev, options) : null
    if (before && before.kinds.length && defectSignature(before) === defectSignature(d)) return { ...base, refusal: 'no-progress' }
  }
  return { ...base, actionable: true }
}

/**
 * The crash window of opening a repair attempt: the attempt is durable but its brief is not (the Controller died in between). True only for a later attempt
 * that has done NOTHING yet (no brief, no effect, no candidate). Everything the brief is made of is older, immutable journal evidence, so it can be rebuilt.
 */
function briefMissing(view) {
  const cur = view && (view.attempts || []).find((a) => a.attemptId === view.currentAttemptId)
  return Boolean(cur && cur.ordinal > 1 && !briefOf(view, cur.attemptId))
}
function recoverableView(view) {
  const cur = briefMissing(view) ? view.attempts.find((a) => a.attemptId === view.currentAttemptId) : null
  const prev = cur && view.attempts.find((a) => a.ordinal === cur.ordinal - 1)
  if (!prev || view.state !== 'executing' || cur.candidate || (view.effects || []).some((e) => e.attemptId === cur.attemptId)) return null
  // the task exactly as the Controller decided on it: the failed attempt current, nothing of the new attempt recorded
  return { ...view, state: 'repair_pending', currentAttemptId: prev.attemptId, evidence: (view.evidence || []).filter((e) => e.attemptId !== cur.attemptId), attempts: view.attempts.filter((a) => a.ordinal < cur.ordinal) }
}
/** The trusted brief record of the next attempt: one definition, so a recovery writes exactly what the interrupted opening would have written. */
function briefRecord(facts, fromAttemptId) {
  const { brief, digest } = repairBrief(facts); const repair = facts.attemptsUsed + 1
  return { kind: BRIEF_KIND, opKey: 'n03-repair-brief-' + repair, subjectDigest: digest, payload: { schema: SCHEMA, fromAttemptId, fromPlanId: facts.planId, repair, limit: facts.limit, kinds: facts.kinds, failedChecks: facts.failedChecks.map((c) => ({ checkId: c.checkId, exitCode: c.exitCode, reason: c.reason })), findings: facts.findings.map((f) => ({ class: f.class, severity: f.severity, path: f.path })), brief, briefDigest: digest } }
}

/** The bounded brief for the next attempt (never contains the request itself: the request is already the worker's text). */
function repairBrief(facts, options = {}) {
  const max = options.maxBriefChars || DEFAULTS.maxBriefChars
  const n = facts.attemptsUsed + 1
  const lines = [
    '=== NEXUS N03 REPAIR (attempt ' + (n + 1) + ' of this task; N03 repair ' + n + ' of at most ' + facts.limit + ') ===',
    'The previous candidate of THIS task did not pass the Controller\'s verification. Your assignment is still the request above, in full: keep every',
    'requirement of it. Fix the defects listed below in the workspace as it is now, without changing unrelated code. When you finish, the whole',
    'task is verified again from scratch: every deterministic check runs again and a new independent reviewer reviews the complete change.',
  ]
  if (facts.failedChecks.length) {
    lines.push('', 'Failed deterministic checks:')
    for (const c of facts.failedChecks) {
      lines.push('- ' + c.checkId + ': failed' + (c.exitCode !== null ? ' (exit ' + c.exitCode + ')' : '') + (c.timedOut ? ' (timed out)' : '') + (c.reason ? ' — ' + c.reason : ''))
      if (c.stdoutTail) lines.push('  output (end): ' + c.stdoutTail.replace(/\s+/g, ' ').slice(-600))
      if (c.stderrTail) lines.push('  errors (end): ' + c.stderrTail.replace(/\s+/g, ' ').slice(-600))
    }
  }
  if (facts.findings.length) {
    lines.push('', 'Blocking findings of the independent review:')
    for (const f of facts.findings) lines.push('- [' + (f.class || 'finding') + '/' + f.severity + '] ' + f.path + ': ' + f.message)
  }
  let brief = lines.join('\n')
  if (brief.length > max) brief = brief.slice(0, max - 40) + '\n[brief truncated to its bound]'
  return { brief, digest: sha256(brief) }
}

/**
 * Per-attempt journal operation keys: an attempt after the first (an N03 repair attempt) suffixes the keys its executor uses once per attempt, so the
 * idempotent journal never mistakes the second session for a replay of the first. The FIRST attempt keeps its historical keys byte for byte.
 */
function attemptOpKey(view, key, attemptId) {
  const id = attemptId || (view && view.currentAttemptId)
  const first = view && view.attempts && view.attempts[0] && view.attempts[0].attemptId
  return !id || id === first ? key : key + '.' + id
}

module.exports = { BRIEF_KIND, SCHEMA, DEFAULTS, briefOf, attemptsUsed, taskTextOf, repairFacts, defectsOf, latestDefects, defectSignature, repairBrief, briefMissing, recoverableView, briefRecord, attemptOpKey }

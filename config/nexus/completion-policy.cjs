'use strict'

/**
 * nexus/completion-policy — Nova (P3/N04) Controller completion policy.
 *
 * A verification PASS is evidence, not completion. This is the ONE place that
 * decides whether a task may enter `ready_to_complete` / `complete`, and it is
 * evaluated in two places that must agree:
 *   - by the Controller, before it asks the journal to record the decision;
 *   - by the journal's own reducer (`completion_decided`), on every append AND
 *     on every replay, so a hand-built or tampered journal that "completes" a
 *     task without satisfying the policy is `corrupt`, never believed.
 * It is a pure function of the reduced task (no clock, no I/O), so replay is
 * deterministic. It reads only journal facts; it creates no state and no
 * authority.
 *
 * The task may be completed only when ALL hold (every failed rule is reported):
 *   lifecycle   the task is in the stage's source state and not held;
 *   attempt     the current attempt is open and owns the candidate;
 *   candidate   the candidate's snapshot is the one the plan verified (fresh);
 *   verdict     the latest plan of that candidate has a final PASS verdict;
 *   evidence    every required check has exactly one TRUSTED, candidate-bound
 *               PASS result (agent claims never count), and any required review
 *               is an independent pass (reviewer != implementer) or an
 *               authorized operator override, matching the verdict's recorded
 *               review disposition;
 *   effects     no operation is held, uncertain, conflicting or still in flight.
 */

const C = require('./contracts.cjs')

const STAGES = Object.freeze({ ready: { from: 'reviewing_or_exempt', to: 'ready_to_complete' }, complete: { from: 'ready_to_complete', to: 'complete' } })

function evaluate(task, stage) {
  const spec = STAGES[stage]
  const reasons = []
  const deny = (code) => { reasons.push(code) }
  if (!spec) return { allowed: false, reasons: ['unknown-stage'] }
  if (task.state !== spec.from) deny('lifecycle-state:' + task.state)
  if (task.hold) deny('task-held')
  const attempt = task.currentAttemptId ? task.attempts.get(task.currentAttemptId) : null
  if (!attempt || !attempt.open) deny('no-open-attempt')
  const candidate = attempt && attempt.candidate
  if (attempt && !candidate) deny('no-candidate')

  let plan = null
  let disposition = null
  let override = null
  if (candidate) {
    const plans = [...task.verifications.values()].filter((v) => v.candidateId === candidate.candidateId)
    plan = plans.length ? plans[plans.length - 1] : null
    if (!plan) deny('no-verification-plan')
    else if (plan.attemptId !== attempt.attemptId) deny('plan-from-another-attempt')
    else if (plan.snapshotDigest !== candidate.identity.snapshotDigest) deny('snapshot-not-current')
    else if (!plan.verdict) deny('verification-not-final')
    else if (plan.verdict.outcome !== 'passed') deny('verdict-' + plan.verdict.outcome)
    else {
      // Independent re-derivation from the evidence: the verdict record alone is not trusted.
      let reviews = 0
      let overridden = 0
      const resultsOf = (checkId) => [...task.evidence.values()].filter((e) => e.trusted === true && e.kind === C.EVIDENCE_KINDS.result && e.payload && e.payload.planId === plan.planId && e.payload.checkId === checkId)
      for (const check of plan.checks) {
        if (!check.required) continue
        const found = resultsOf(check.checkId)
        const good = found.length === 1 && found[0].candidateId === plan.candidateId && found[0].attemptId === plan.attemptId && found[0].payload.outcome === 'pass' && found[0].payload.candidateId === plan.candidateId
        if (check.kind === 'review') {
          if (good && found[0].payload.independent === true && found[0].payload.reviewer && found[0].payload.reviewer.agentId !== plan.implementerAgentId) { reviews += 1; continue }
          const found2 = [...task.evidence.values()].find((e) => e.kind === C.EVIDENCE_KINDS.override && e.trusted === true && e.payload && e.payload.planId === plan.planId && e.payload.checkId === check.checkId && e.candidateId === plan.candidateId)
          if (found2 && check.overridable === true) { overridden += 1; override = { evidenceId: found2.evidenceId, operatorId: String(found2.payload.operatorId || ''), checkId: check.checkId }; continue }
          deny('review-not-satisfied:' + check.checkId)
        } else if (!good) deny('check-evidence-missing-or-invalid:' + check.checkId)
      }
      disposition = overridden ? 'operator-override' : reviews ? 'independent-pass' : 'not-required'
      if (plan.verdict.reviewDisposition !== disposition) deny('review-disposition-mismatch')
    }
  }

  for (const effect of task.effects.values()) {
    if (effect.state === 'held' || effect.uncertain) deny('effect-held:' + effect.opId)
    else if (effect.state === 'intended') deny('effect-in-flight:' + effect.opId)
    else if (effect.conflict) deny('effect-conflict:' + effect.opId)
  }

  const allowed = reasons.length === 0
  const body = allowed ? { stage, planId: plan.planId, candidateId: plan.candidateId, snapshotDigest: plan.snapshotDigest, verdictDigest: plan.verdict.verdictDigest, reviewDisposition: disposition, override } : null
  return { allowed, reasons, stage, from: spec.from, to: spec.to, planId: plan ? plan.planId : null, candidateId: candidate ? candidate.candidateId : null, snapshotDigest: candidate ? candidate.identity.snapshotDigest : null, reviewDisposition: disposition, override, policyDigest: body ? C.digest(body) : null }
}

module.exports = { evaluate, STAGES }

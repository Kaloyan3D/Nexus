'use strict'

/**
 * nexus/review-context — the context every Nova reviewer receives, built by the Controller from its own records only (never from the worker):
 * the current user request (for a Sentry repair: the request of the feature it repairs), the Controller's instructions when they differ from
 * it, the intended scope, applicable conversation context, the deterministic check results of this plan, and the baseline the candidate is
 * diffed against. Pure: the caller supplies the task view and the two lookups. Used by the Foundation (nova-foundation.cjs reviewContextOf) and
 * by the reviewer qualification (tests/live/reviewer-qual), so both build exactly the same context.
 */

const C = require('./contracts.cjs')

const REPAIR = /^NEXUS REPAIR TASK/
const SCOPE = Object.freeze({
  task: 'This candidate should implement the current request. Work the request does not ask for (including later work planned in the repository\'s own documents) is out of scope.',
  repair: 'This candidate is a REPAIR: it should fix exactly the defects listed in the Controller instructions, within the allowed files, without changing anything else. Other work is out of scope.',
})

/**
 * @param {object} v the task view (store.getTask)
 * @param {string} planId the verification plan under review
 * @param {object} [lookups]
 * @param {(taskId: string) => (string|null)} [lookups.requestOfTask] the request prompt of another task (a repair's origin), or null
 * @param {(context: object) => (string|null)} [lookups.renderConversation] renders a carried conversation brief; absent in a build without Conversation Continuity
 */
function buildReviewContext(v, planId, lookups = {}) {
  const prompt = String(v.request && v.request.prompt || '')
  const repair = REPAIR.test(prompt)
  let featureRequest = null
  if (repair) {
    const pin = (v.evidence || []).find((e) => e.trusted && e.payload && e.payload.fromTaskId)
    if (pin && typeof lookups.requestOfTask === 'function') featureRequest = lookups.requestOfTask(pin.payload.fromTaskId) || null
  }
  const effect = (v.effects || []).filter((e) => e.attemptId === v.currentAttemptId && e.params && e.params.baselineDigest).slice(-1)[0]
  const parallelBase = (v.evidence || []).filter((e) => e.trusted && e.payload && e.payload.snapshotDigest && e.payload.treeDigest && e.attemptId === v.currentAttemptId).slice(-1)[0]
  const baselineDigest = (effect && effect.params.baselineDigest) || (parallelBase && parallelBase.payload.snapshotDigest) || null
  const checks = (v.evidence || []).filter((e) => e.trusted && e.kind === C.EVIDENCE_KINDS.result && e.payload && e.payload.planId === planId && e.payload.kind !== 'review').map((e) => ({ checkId: e.payload.checkId, outcome: e.payload.outcome, reason: e.payload.reason || null, exitCode: e.payload.exitCode === undefined ? null : e.payload.exitCode }))
  const brief = v.request && v.request.context
  const conversation = brief && typeof lookups.renderConversation === 'function' ? lookups.renderConversation(brief) || null : null
  return {
    request: repair ? featureRequest : prompt,
    instructions: repair ? prompt : null,
    scope: repair ? SCOPE.repair : SCOPE.task,
    conversation, checks, baselineDigest,
  }
}

module.exports = { buildReviewContext, SCOPE, REPAIR }

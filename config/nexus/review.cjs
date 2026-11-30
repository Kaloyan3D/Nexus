'use strict'

/**
 * nexus/review — Nova (P3/N03) minimal independent-reviewer contract.
 *
 * A review is a model call, so it goes through N02 exactly like any other:
 * the reviewer is an agent with its own id, role `reviewer` and its own budget
 * scope, the route must be eligible, and the call needs an N02 permit
 * (`begin` before contact, one settlement). N03 adds no budget, no permit and
 * no model policy of its own.
 *
 * INDEPENDENCE is part of the authorization and evidence model:
 *   - the reviewer's `agentId` must differ from the plan's implementer; a
 *     reviewer that is the implementer is refused before any model call;
 *   - the evidence records the reviewer identity, the N02 permit and the
 *     provider/model that actually answered; the journal's PASS invariant and
 *     the verifier's per-check state both require `independent: true` and
 *     `reviewer.agentId !== implementerAgentId`;
 *   - the reviewer is shown, and must echo, the exact `candidateId` and
 *     `snapshotDigest`. A reply that names another candidate/snapshot, is not
 *     valid JSON, or has no verdict is `invalid`, never PASS;
 *   - the review input is built from the CAPTURED snapshot, never the live
 *     workspace, so a review cannot certify content that changed afterwards.
 *
 * Outcomes: `pass`, `fail`, `unavailable` (admission refused, provider error,
 * no usable route), `interrupted` (outcome uncertain: N02 holds the task and
 * nothing is retried), `invalid` (stale/mismatched/unparseable reply). An
 * operator override is NOT a review outcome and is recorded separately by
 * `verification.overrideReview`.
 *
 * Retrying the same review operation cannot call the provider twice: the check
 * starts once per plan, and the N02 idempotency key is derived from the plan
 * and check.
 */

const crypto = require('node:crypto')
const C = require('./contracts.cjs')
const snapshots = require('./snapshot.cjs')
const { createModelCallAdapter } = require('./model-call-adapter.cjs')

const INTERNAL = { kind: 'internal' }
const MAX_INPUT_CHARS = 16000
// Reasoning models spend output tokens on hidden reasoning before the reply; the
// first live run hit a 400-token cap with no reply. Bounded, still N02-reserved.
const DEFAULT_MAX_OUTPUT_TOKENS = 2048
const MAX_FINDINGS = 20
// With a reviewer policy the input is sized to the reviewer's OWN budget (never beyond it), up to this ceiling; without one the historical fixed cap applies.
const INPUT_CHARS_CEILING = 120000
const MIN_INPUT_CHARS = 2000

const TEXT = /^[\x09\x0a\x0d\x20-\x7e -￿]*$/

/** Build the bounded review input from a CAPTURED snapshot. */
function buildReviewInput(snapshot, binding, maxChars = MAX_INPUT_CHARS, taskContext = null) {
  // with a conversation brief the reviewer gets the same carried context as the worker (and the request it applies to); without one the input is unchanged
  // (rendered by the caller: N03 loads no Nova module)
  const contextLines = taskContext && taskContext.text ? ['THE REQUEST this change was made for (judge the change against it):\n' + String(taskContext.prompt || ''), String(taskContext.text), 'Use "fail" also if the change violates an instruction from the conversation context that the current request did not change.'] : []
  const head = [
    'You are an independent code reviewer. You did not write this change.',
    'Review ONLY the candidate below. Reply with a single JSON object and nothing else:',
    '{"candidateId":"<echo>","snapshotDigest":"<echo>","verdict":"pass"|"fail","summary":"<one sentence>","findings":[{"severity":"high|medium|low","path":"<file>","message":"<text>"}]}',
    'Output ONLY that JSON object: no reasoning, no preamble, no markdown fence.',
    'Use "fail" if you find a defect that should block acceptance; otherwise "pass".',
    ...contextLines,
    'candidateId: ' + binding.candidateId,
    'snapshotDigest: ' + binding.snapshotDigest,
    'files (' + snapshot.manifest.entries.filter((e) => !e.deleted).length + ', deleted: ' + snapshot.manifest.entries.filter((e) => e.deleted).length + '):',
  ].join('\n')
  const parts = [head]
  let used = head.length
  let truncated = false
  const fs = require('node:fs')
  const path = require('node:path')
  for (const entry of snapshot.manifest.entries) {
    if (entry.deleted) { parts.push('--- deleted: ' + entry.path); continue }
    if (entry.mode === '120000') { parts.push('--- symlink: ' + entry.path + ' -> ' + entry.target); continue }
    const data = fs.readFileSync(path.join(snapshot.dir, 'blobs', entry.blob), 'utf8')
    if (!TEXT.test(data.slice(0, 4000))) { parts.push('--- binary (not shown): ' + entry.path); continue }
    const room = maxChars - used
    if (room <= 200) { truncated = true; break }
    const shown = data.length > room - 100 ? data.slice(0, room - 100) : data
    if (shown.length < data.length) truncated = true
    const block = '--- file: ' + entry.path + '\n' + shown
    parts.push(block); used += block.length
  }
  if (truncated) parts.push('--- NOTE: the input was truncated to fit the review budget; say so in your summary if it limits your review.')
  return { text: parts.join('\n'), truncated, chars: used }
}

/** Strict reply parsing: one JSON object, echoed binding, valid verdict. */
function parseReview(text, binding) {
  const invalid = (reason) => ({ ok: false, reason })
  const source = String(text || '')
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start < 0 || end <= start) return invalid('no-json-object')
  let doc
  try { doc = JSON.parse(source.slice(start, end + 1)) } catch { return invalid('unparseable-json') }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return invalid('not-an-object')
  if (doc.candidateId !== binding.candidateId) return invalid('candidate-id-mismatch')
  if (doc.snapshotDigest !== binding.snapshotDigest) return invalid('snapshot-digest-mismatch')
  if (doc.verdict !== 'pass' && doc.verdict !== 'fail') return invalid('verdict-missing-or-unknown')
  const findings = Array.isArray(doc.findings) ? doc.findings.slice(0, MAX_FINDINGS).map((f) => ({ severity: ['high', 'medium', 'low'].includes(f && f.severity) ? f.severity : 'low', path: String((f && f.path) || '').slice(0, 200), message: String((f && f.message) || '').slice(0, 300) })) : []
  return { ok: true, verdict: doc.verdict, summary: String(doc.summary || '').slice(0, 300), findings }
}

/**
 * @param {object} options
 * @param {object} options.verifier the verification module instance
 * @param {object} options.admission the N02 admission engine
 * @param {object} options.store N01 store
 * @param {string} options.snapshotsDir
 * @param {{call:Function}} options.transport provider transport (injected)
 */
function createReviewer(options) {
  const { verifier, admission, store, snapshotsDir, transport } = options
  const adapter = createModelCallAdapter({ admission, transport })
  const I = verifier.internals

  /**
   * Run the review check of a plan. `reviewer` = { agentId, role, budgetId, provider, model, principalId }.
   * Returns { ok, outcome, reason } after recording the result evidence.
   */
  async function runReview(principal, input) {
    if (!principal || principal.kind !== 'internal') return { ok: false, code: 'principal-not-trusted' }
    const g = I.guardRun(input.taskId, input.planId, input.checkId)
    if (g.error) return g.error
    const { task, p, check } = g
    if (check.kind !== 'review') return { ok: false, code: 'not-a-review-check' }
    const reviewer = input.reviewer || {}
    if (reviewer.agentId === p.implementerAgentId) return { ok: false, code: 'reviewer-not-independent' }
    if (reviewer.role !== 'reviewer') return { ok: false, code: 'reviewer-role-required' }
    const started = I.startCheck(task, p, check, { reviewer: { agentId: reviewer.agentId } })
    if (!started.ok) return started
    const publish = (body) => I.publishResult(task, p, check, started.runId, { startedAt: body.startedAt, completedAt: new Date().toISOString(), ...body })
    const startedAt = new Date().toISOString()
    let body
    try {
      let snapshot
      try { snapshot = snapshots.openSnapshot(snapshotsDir, p.snapshotDigest) } catch { snapshot = null }
      if (!snapshot) { body = { outcome: 'unavailable', reason: 'snapshot-unavailable' } }
      else {
        const binding = { candidateId: p.candidateId, snapshotDigest: p.snapshotDigest }
        const maxOutputTokens = input.maxOutputTokens || DEFAULT_MAX_OUTPUT_TOKENS
        // The review input is as large as the reviewer's remaining N02 budget allows (reservation = input upper bound + output cap): a larger candidate is
        // shown in full where the budget permits and is otherwise truncated AND DISCLOSED, never silently cut at a fixed size that ignores the budget.
        let maxChars = input.maxInputChars
        if (input.fitInputToBudget === true) {
          const scopeNow = admission.status(INTERNAL, input.taskId).budgets[reviewer.budgetId]
          const remaining = scopeNow && scopeNow.remaining ? scopeNow.remaining.tokens : null
          const ceiling = input.maxInputChars || INPUT_CHARS_CEILING
          maxChars = remaining === null || remaining === undefined ? ceiling : Math.max(MIN_INPUT_CHARS, Math.min(ceiling, Math.floor((remaining - maxOutputTokens - 64) * 2 * 0.9)))
        }
        const built = buildReviewInput(snapshot, binding, maxChars, input.taskContext || null)
        const policy = { maxOutputTokens, responseFormat: input.responseFormat === 'json_object' ? 'json_object' : null, reasoningEffort: ['low', 'medium', 'high'].includes(input.reasoningEffort) ? input.reasoningEffort : null, timeoutMs: Number.isInteger(input.timeoutMs) ? input.timeoutMs : null, inputChars: built.chars, inputCharsAllowed: maxChars || MAX_INPUT_CHARS, fitInputToBudget: input.fitInputToBudget === true }
        const fresh = store.getTask(INTERNAL, input.taskId)
        const decision = admission.admit(INTERNAL, {
          taskId: input.taskId, attemptId: p.attemptId, expectedRevision: fresh.revision, idempotencyKey: 'rv-' + crypto.createHash('sha256').update(p.planId + ':' + check.checkId).digest('hex').slice(0, 40),
          principalId: reviewer.principalId || fresh.principalId, agent: { agentId: reviewer.agentId, role: reviewer.role }, budgetId: reviewer.budgetId, operation: 'model-call',
          provider: reviewer.provider, model: reviewer.model, workspaceId: fresh.workspace.id, expected: { inputTokensUpperBound: Math.ceil(Buffer.byteLength(built.text) / 2), maxOutputTokens },
        })
        if (decision.decision !== 'admitted') body = { outcome: 'unavailable', reason: 'admission:' + decision.decision + ':' + decision.reason }
        else {
          const run = await adapter.run(decision.permit, { taskId: input.taskId, agentId: reviewer.agentId }, { input: built.text, sessionId: p.planId, maxOutputTokens, ...(policy.responseFormat ? { responseFormat: policy.responseFormat } : {}), ...(policy.reasoningEffort ? { reasoningEffort: policy.reasoningEffort } : {}), ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}) })
          const identity = { agentId: reviewer.agentId, role: reviewer.role, provider: decision.permit.provider, model: decision.permit.model, permitId: decision.permit.permitId }
          if (run.ok) {
            const parsed = parseReview(run.text, binding)
            const settledIncomplete = run.settled && run.settled.disposition !== 'settled-trusted'
            body = parsed.ok
              ? { outcome: parsed.verdict === 'pass' ? 'pass' : 'fail', reason: parsed.verdict === 'fail' ? 'reviewer-findings' : null, independent: true, reviewer: identity, summary: parsed.summary, findings: parsed.findings, inputTruncated: built.truncated, usageDisposition: run.settled && run.settled.disposition, diagnostics: run.diagnostics }
              : { outcome: 'invalid', reason: run.finish && run.finish.truncated && parsed.reason === 'no-json-object' ? 'review-reply-truncated' : 'review-reply-' + parsed.reason, independent: false, reviewer: identity, diagnostics: run.diagnostics, replyChars: String(run.text || '').length }
            if (parsed.ok && settledIncomplete && run.settled.issues && run.settled.issues.includes('model-identity-mismatch')) body = { outcome: 'invalid', reason: 'review-answered-by-unauthorized-model', independent: false, reviewer: identity }
          } else if (run.code === 'outcome-uncertain') body = { outcome: 'interrupted', reason: 'review-outcome-uncertain', reviewer: identity, detail: run.detail }
          else if (run.stage === 'begin') body = { outcome: 'unavailable', reason: 'permit:' + run.code, reviewer: identity }
          else body = { outcome: 'unavailable', reason: 'provider:' + (run.code || 'error') + (run.status ? ':' + run.status : ''), reviewer: identity }
          body.policy = policy   // what was asked of the reviewer, recorded with its result (audit and measurement)
        }
      }
    } catch (error) {
      body = { outcome: 'interrupted', reason: 'reviewer-failed:' + String(error && error.code || 'error') }
    }
    publish({ startedAt, ...body })
    return { ok: true, outcome: body.outcome, reason: body.reason || null }
  }

  return Object.freeze({ runReview, adapterStats: () => adapter.stats() })
}

module.exports = { createReviewer, buildReviewInput, parseReview }

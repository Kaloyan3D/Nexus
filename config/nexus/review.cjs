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
const PlanAssessment = require('./nova-plan-assessment.cjs')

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

/** The short Controller-bound token the reviewer echoes instead of the long candidate id and digest (see `reviewNonce`). */
const NONCE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/**
 * The review nonce of ONE review run: 8 base32 characters derived from the run's random id and the plan, check, candidate and snapshot it
 * is bound to. Deterministic for that run (a restart reproduces it), different for every run (a reply recorded for another run cannot pass),
 * never derivable from the candidate's own content.
 */
function reviewNonce({ runId, planId, checkId, candidateId, snapshotDigest }) {
  const h = crypto.createHash('sha256').update(['nexus-review-nonce/1', runId, planId, checkId, candidateId, snapshotDigest].join('|')).digest()
  let out = ''; for (let i = 0; i < 8; i += 1) out += NONCE_ALPHABET[h[i] % 32]
  return out
}

/** A bounded line diff (unified, 3 lines of context) of two texts, or null when it would be too large to compute. */
function lineDiff(oldText, newText, maxCells = 4000000) {
  const a = oldText.split('\n'); const b = newText.split('\n')
  let pre = 0; while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1
  let suf = 0; while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1
  const A = a.slice(pre, a.length - suf); const B = b.slice(pre, b.length - suf)
  if ((A.length + 1) * (B.length + 1) > maxCells) return null
  const L = Array.from({ length: A.length + 1 }, () => new Int32Array(B.length + 1))
  for (let i = A.length - 1; i >= 0; i -= 1) for (let j = B.length - 1; j >= 0; j -= 1) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const ops = []; let i = 0; let j = 0
  while (i < A.length && j < B.length) { if (A[i] === B[j]) { ops.push([' ', A[i]]); i += 1; j += 1 } else if (L[i + 1][j] >= L[i][j + 1]) { ops.push(['-', A[i]]); i += 1 } else { ops.push(['+', B[j]]); j += 1 } }
  while (i < A.length) ops.push(['-', A[i++]]); while (j < B.length) ops.push(['+', B[j++]])
  // up to 3 unchanged lines around the changed region come from the trimmed prefix and suffix
  const k1 = Math.min(3, pre); const k2 = Math.min(3, suf)
  ops.unshift(...a.slice(pre - k1, pre).map((l) => [' ', l])); ops.push(...a.slice(a.length - suf, a.length - suf + k2).map((l) => [' ', l]))
  const lines = []; const ctx = 3; let lastShown = -1
  ops.forEach((op, k) => {
    if (op[0] === ' ') return
    for (let c = Math.max(lastShown + 1, k - ctx); c < k; c += 1) lines.push(' ' + ops[c][1])
    lines.push(op[0] + op[1]); lastShown = k
    for (let c = k + 1; c <= Math.min(ops.length - 1, k + ctx) && ops[c][0] === ' '; c += 1) { lines.push(' ' + ops[c][1]); lastShown = c }
  })
  return '@@ after line ' + (pre - k1) + ' @@\n' + lines.join('\n')
}

/** Files of a snapshot by path: { blob, mode, target, deleted }. */
const entriesOf = (snapshot) => new Map((snapshot ? snapshot.manifest.entries : []).map((e) => [e.path, e]))
const TEXT_OK = (data) => TEXT.test(data.slice(0, 4000))

/**
 * Build the bounded review input from a CAPTURED snapshot.
 * `context` (Controller-built; every field optional): { request, instructions, featureRequest, scope, conversation, checks: [{checkId,
 * outcome, reason, exitCode}], baseline: <opened baseline snapshot or null> }. With a context the reviewer gets the task it judges, the
 * Controller's evidence and the change as a diff against the workspace before the task; without one the historical input is kept.
 * `binding.nonce` (when present) replaces the long identity echo.
 */
function buildReviewInput(snapshot, binding, maxChars = MAX_INPUT_CHARS, context = null) {
  const fs = require('node:fs')
  const path = require('node:path')
  const read = (snap, e) => fs.readFileSync(path.join(snap.dir, 'blobs', e.blob), 'utf8')
  const parts = []; let used = 0; let truncated = false; let changesTruncated = false
  const push = (text) => { parts.push(text); used += text.length + 1 }
  if (!context) {
    push([
      'You are an independent code reviewer. You did not write this change.',
      'Review ONLY the candidate below. Reply with a single JSON object and nothing else:',
      binding.nonce ? '{"reviewNonce":"<echo>","verdict":"pass"|"fail","summary":"<one sentence>","findings":[{"severity":"high|medium|low","path":"<file>","message":"<text>"}]}' : '{"candidateId":"<echo>","snapshotDigest":"<echo>","verdict":"pass"|"fail","summary":"<one sentence>","findings":[{"severity":"high|medium|low","path":"<file>","message":"<text>"}]}',
      'Output ONLY that JSON object: no reasoning, no preamble, no markdown fence.',
      'Use "fail" if you find a defect that should block acceptance; otherwise "pass".',
      ...(binding.nonce ? ['reviewNonce: ' + binding.nonce] : ['candidateId: ' + binding.candidateId, 'snapshotDigest: ' + binding.snapshotDigest]),
      'files (' + snapshot.manifest.entries.filter((e) => !e.deleted).length + ', deleted: ' + snapshot.manifest.entries.filter((e) => e.deleted).length + '):',
    ].join('\n'))
    for (const entry of snapshot.manifest.entries) {
      if (entry.deleted) { push('--- deleted: ' + entry.path); continue }
      if (entry.mode === '120000') { push('--- symlink: ' + entry.path + ' -> ' + entry.target); continue }
      const data = read(snapshot, entry)
      if (!TEXT_OK(data)) { push('--- binary (not shown): ' + entry.path); continue }
      const room = maxChars - used
      if (room <= 200) { truncated = true; break }
      const shown = data.length > room - 100 ? data.slice(0, room - 100) : data
      if (shown.length < data.length) truncated = true
      push('--- file: ' + entry.path + '\n' + shown)
    }
    if (truncated) parts.push('--- NOTE: the input was truncated to fit the review budget; say so in your summary if it limits your review.')   // not counted, as before
    return { text: parts.join('\n'), truncated, chars: used }
  }
  const c = context
  push([
    'You are an independent code reviewer. You did not write this change. Judge whether THIS candidate change correctly does what the current request asks, without introducing defects.',
    'Classify every finding with "class":',
    '- "regression": a defect the change introduces (in changed code or in behaviour it affects)',
    '- "requirement": something the current request (or the Controller instructions) requires that the change does not do, or does wrongly',
    '- "pre-existing": a real defect that was already there before this change, in code the change did not touch',
    '- "out-of-scope": work the request does not ask for (for example later work the repository\'s own specs plan); never a reason to fail',
    'Verdict "fail" when there is a "regression" or "requirement" finding of high or medium severity, or any security or data-integrity problem in the changed code. Otherwise "pass". Report every genuine correctness problem you notice, including pre-existing ones (class "pre-existing"); a pre-existing defect fails the change only if the change makes it worse.',
    'Reply with a single JSON object and nothing else (no reasoning, no preamble, no markdown fence):',
    '{"reviewNonce":"<echo>","verdict":"pass"|"fail","summary":"<one sentence>","findings":[{"class":"regression|requirement|pre-existing|out-of-scope","severity":"high|medium|low","path":"<file>","message":"<text>"}]}',
    'reviewNonce: ' + binding.nonce,
  ].join('\n'))
  if (c.request) push('=== THE CURRENT REQUEST (the user\'s own words) ===\n' + String(c.request))
  if (c.instructions) push('=== CONTROLLER INSTRUCTIONS FOR THIS TASK (what the worker was told to do) ===\n' + String(c.instructions))
  if (c.scope) push('=== INTENDED SCOPE OF THIS CANDIDATE ===\n' + String(c.scope))
  if (c.conversation) push('=== APPLICABLE CONVERSATION CONTEXT ===\n' + String(c.conversation))
  if (Array.isArray(c.checks) && c.checks.length) push('=== VERIFICATION EVIDENCE (deterministic checks the Controller ran on this exact candidate) ===\n' + c.checks.map((k) => '- ' + k.checkId + ': ' + k.outcome + (k.exitCode !== undefined && k.exitCode !== null ? ' (exit ' + k.exitCode + ')' : '') + (k.reason ? ' — ' + k.reason : '')).join('\n'))
  if (c.plan) push(PlanAssessment.renderSpec(c.plan))
  // NX-05: ignored paths the attempt created, changed or removed (outside the candidate): paths and classifications only, never content.
  // A credential-like or possibly-source ignored change never gets here: it refuses the capture.
  const ign = snapshot && snapshot.meta && snapshot.meta.provenance && snapshot.meta.provenance.ignored
  if (ign && Array.isArray(ign.changes) && ign.changes.length) {
    const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 200)
    const shown = ign.changes.slice(0, 50).map((x) => '- ' + clean(x.change) + ' ' + clean(x.category) + (Number.isSafeInteger(x.size) ? ' ' + x.size + ' bytes' : '') + ': ' + clean(x.path))
    push('=== IGNORED PATHS THIS ATTEMPT CREATED OR CHANGED (git ignores them, so they are NOT part of the candidate you review; listed so you can judge whether the change depends on them) ===\n' + shown.join('\n') + (ign.changeCount > shown.length ? '\n(' + (ign.changeCount - shown.length) + ' more not listed)' : ''))
  }
  const cand = entriesOf(snapshot); const base = c.baseline ? entriesOf(c.baseline) : null
  const live = (m, p) => m.has(p) && !m.get(p).deleted
  const changed = []
  if (base) {
    for (const [p, e] of cand) { if (e.deleted) { if (live(base, p)) changed.push({ p, status: 'deleted' }); continue } if (!live(base, p)) changed.push({ p, status: 'added' }); else if (base.get(p).blob !== e.blob || base.get(p).mode !== e.mode) changed.push({ p, status: 'modified' }) }
    for (const [p] of base) if (live(base, p) && !cand.has(p)) changed.push({ p, status: 'deleted' })
    push('=== CHANGES (against the workspace before this task) ===\n' + (changed.length ? changed.map((x) => x.status + ' ' + x.p).join('\n') : '(no file changed)'))
    for (const x of changed) {
      if (used > maxChars - 400) { truncated = true; changesTruncated = true; break }
      if (x.status === 'deleted') { push('--- deleted: ' + x.p); continue }
      const e = cand.get(x.p); if (e.mode === '120000') { push('--- symlink: ' + x.p + ' -> ' + e.target); continue }
      const now = read(snapshot, e); if (!TEXT_OK(now)) { push('--- binary (not shown): ' + x.p); continue }
      const before = x.status === 'modified' ? read(c.baseline, base.get(x.p)) : ''
      const diff = x.status === 'modified' ? lineDiff(before, now) : null
      const body = x.status === 'added' ? now : (diff || now)
      const label = x.status === 'added' ? '--- added: ' : diff ? '--- diff: ' : '--- modified (full new content): '
      const room = maxChars - used - 200; const shown = body.length > room ? body.slice(0, Math.max(0, room)) : body
      if (shown.length < body.length) { truncated = true; changesTruncated = true }
      push(label + x.p + '\n' + shown)
    }
  } else push('=== CHANGES ===\n(the workspace before this task is not available: every file is shown as it is now)')
  // context: the changed files in full, then the rest, while the budget allows
  const changedSet = new Set(changed.map((x) => x.p))
  // unchanged files the plan items refer to come next (the reviewer must be able to cite code that was already there), then the rest
  const itemText = context && context.plan && Array.isArray(context.plan.items) ? context.plan.items.map((i) => [i.text, ...(i.criteria || [])].join(' ')).join('\n').toLowerCase() : ''
  const words = new Set(itemText.split(/[^a-z0-9]+/).filter((w) => w.length >= 4))
  const relevance = (p) => {
    if (!itemText) return 0
    const lower = p.toLowerCase(); const name = lower.split('/').pop()
    if (itemText.includes(lower) || itemText.includes(name)) return 2
    return lower.split(/[^a-z0-9]+/).some((w) => w.length >= 4 && words.has(w)) ? 1 : 0
  }
  const rest = [...cand.keys()].filter((p) => !changedSet.has(p)).map((p, i) => ({ p, i, r: relevance(p) })).sort((a, b) => b.r - a.r || a.i - b.i).map((x) => x.p)
  const order = [...[...cand.keys()].filter((p) => changedSet.has(p)), ...rest]
  push('=== FILES OF THE CANDIDATE (changed files first, then files the plan items refer to; for context) ===')
  const omitted = []
  for (const p of order) {
    const e = cand.get(p); if (e.deleted || e.mode === '120000') continue
    if (used > maxChars - 300) { omitted.push(p); continue }
    const data = read(snapshot, e); if (!TEXT_OK(data)) { push('--- binary (not shown): ' + p); continue }
    const room = maxChars - used - 120
    if (room < 200) { omitted.push(p); continue }
    const shown = data.length > room ? data.slice(0, room) : data
    if (shown.length < data.length) truncated = true
    push('--- file: ' + p + '\n' + shown)
  }
  if (omitted.length) { truncated = true; push('--- not shown (budget): ' + omitted.slice(0, 200).join(', ')) }
  if (truncated) parts.push('--- NOTE: the input was truncated to fit the review budget; say so in your summary if it limits your review.')
  return { text: parts.join('\n'), truncated, changesTruncated, chars: used, changed: changed.length }
}

const CLASSES = ['regression', 'requirement', 'pre-existing', 'out-of-scope']
/** Echo diagnostics for an identity mismatch (evidence only; never changes the outcome). */
function echoDiagnostics(field, echoed, expected) {
  const value = typeof echoed === 'string' ? echoed : echoed === undefined ? null : JSON.stringify(echoed)
  if (value === null) return { field, missing: true }
  let prefix = 0; while (prefix < Math.min(value.length, expected.length) && value[prefix] === expected[prefix]) prefix += 1
  return { field, echoed: value.replace(/[^\x20-\x7e]/g, '?').slice(0, 120), echoedLength: value.length, expectedLength: expected.length, commonPrefix: prefix }
}

/**
 * Strict reply parsing: one JSON object, the exact binding, a valid verdict. With a nonce the reviewer must echo it exactly; a candidate id or
 * snapshot digest it also echoes must still match exactly. Any mismatch is invalid (fail closed), never repaired.
 */
function parseReview(text, binding) {
  const invalid = (reason, extra) => ({ ok: false, reason, ...(extra ? { echo: extra } : {}) })
  const source = String(text || '')
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start < 0 || end <= start) return invalid('no-json-object')
  let doc
  try { doc = JSON.parse(source.slice(start, end + 1)) } catch { return invalid('unparseable-json') }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return invalid('not-an-object')
  if (binding.nonce) {
    if (doc.reviewNonce === undefined) return invalid('nonce-missing')
    if (doc.reviewNonce !== binding.nonce) return invalid('nonce-mismatch', echoDiagnostics('reviewNonce', doc.reviewNonce, binding.nonce))
    if (doc.candidateId !== undefined && doc.candidateId !== binding.candidateId) return invalid('candidate-id-mismatch', echoDiagnostics('candidateId', doc.candidateId, binding.candidateId))
    if (doc.snapshotDigest !== undefined && doc.snapshotDigest !== binding.snapshotDigest) return invalid('snapshot-digest-mismatch', echoDiagnostics('snapshotDigest', doc.snapshotDigest, binding.snapshotDigest))
  } else {
    if (doc.candidateId !== binding.candidateId) return invalid('candidate-id-mismatch', echoDiagnostics('candidateId', doc.candidateId, binding.candidateId))
    if (doc.snapshotDigest !== binding.snapshotDigest) return invalid('snapshot-digest-mismatch', echoDiagnostics('snapshotDigest', doc.snapshotDigest, binding.snapshotDigest))
  }
  if (doc.verdict !== 'pass' && doc.verdict !== 'fail') return invalid('verdict-missing-or-unknown')
  const findings = Array.isArray(doc.findings) ? doc.findings.slice(0, MAX_FINDINGS).map((f) => ({ ...(f && CLASSES.includes(f.class) ? { class: f.class } : f && f.class !== undefined ? { class: 'unclassified' } : {}), severity: ['high', 'medium', 'low'].includes(f && f.severity) ? f.severity : 'low', path: String((f && f.path) || '').slice(0, 200), message: String((f && f.message) || '').slice(0, 300) })) : []
  return { ok: true, verdict: doc.verdict, summary: String(doc.summary || '').slice(0, 300), findings, items: doc.items }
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

  /** Validate the reviewer's per-item statements against the captured candidate (never the live workspace) and the workspace before the feature. */
  function assessPlan(spec, items, snapshot, context, truncated) {
    const fs = require('node:fs'); const path = require('node:path')
    const filesOf = (snap) => new Map(snap.manifest.entries.filter((e) => !e.deleted && e.mode !== '120000').map((e) => [e.path, { blob: e.blob, mode: e.mode }]))
    const files = filesOf(snapshot); let base = null
    if (context.planBaseDigest) { try { base = filesOf(snapshots.openSnapshot(snapshotsDir, context.planBaseDigest)) } catch { base = null } }
    const read = (p) => { const t = fs.readFileSync(path.join(snapshot.dir, 'blobs', files.get(p).blob), 'utf8'); return TEXT_OK(t) ? t : null }
    return PlanAssessment.validateAssessment(spec, items, { files, base, read, checks: context.checks, truncated })
  }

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
        const binding = { candidateId: p.candidateId, snapshotDigest: p.snapshotDigest, nonce: reviewNonce({ runId: started.runId, planId: p.planId, checkId: check.checkId, candidateId: p.candidateId, snapshotDigest: p.snapshotDigest }) }
        // the Controller-built review context (the request, instructions, scope, evidence) and the baseline the candidate is diffed against
        let context = input.reviewContext || null
        if (context && context.baselineDigest) { let baseline = null; try { baseline = snapshots.openSnapshot(snapshotsDir, context.baselineDigest) } catch { baseline = null } context = { ...context, baseline } }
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
        const built = buildReviewInput(snapshot, binding, maxChars, context)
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
              : { outcome: 'invalid', reason: run.finish && run.finish.truncated && parsed.reason === 'no-json-object' ? 'review-reply-truncated' : 'review-reply-' + parsed.reason, ...(parsed.echo ? { echo: parsed.echo } : {}), independent: false, reviewer: identity, diagnostics: run.diagnostics, replyChars: String(run.text || '').length }
            // the plan assessment (batched into this same review): the model's statements, validated by the Controller against the candidate's own bytes. It never turns a
            // rejection into a pass; a reviewer that passes the candidate and calls a requirement of it unmet has rejected it.
            if (parsed.ok && context && context.plan) {
              const assessment = assessPlan(context.plan, parsed.items, snapshot, context, Boolean(built.changesTruncated || (run.finish && run.finish.truncated)))
              body.planAssessment = assessment
              const against = assessment.usable ? PlanAssessment.contradictions(context.plan, assessment) : []
              if (against.length && body.outcome === 'pass') { body.outcome = 'fail'; body.reason = 'plan-item-unmet'; body.modelVerdict = 'pass'; body.findings = [...against.map((id) => ({ class: 'requirement', severity: 'high', path: '', message: ('plan item ' + id + ' is not met: ' + context.plan.items.find((i) => i.id === id).text).slice(0, 300) })), ...body.findings].slice(0, MAX_FINDINGS) }
            }
            if (parsed.ok && settledIncomplete && run.settled.issues && run.settled.issues.includes('model-identity-mismatch')) body = { outcome: 'invalid', reason: 'review-answered-by-unauthorized-model', independent: false, reviewer: identity }
          } else if (run.code === 'outcome-uncertain') body = { outcome: 'interrupted', reason: 'review-outcome-uncertain', reviewer: identity, detail: run.detail }
          else if (run.stage === 'begin') body = { outcome: 'unavailable', reason: 'permit:' + run.code, reviewer: identity }
          else body = { outcome: 'unavailable', reason: 'provider:' + (run.code || 'error') + (run.status ? ':' + run.status : ''), reviewer: identity }
          body.policy = policy   // what was asked of the reviewer, recorded with its result (audit and measurement)
          body.context = context ? { request: Boolean(context.request), instructions: Boolean(context.instructions), scope: Boolean(context.scope), conversation: Boolean(context.conversation), checks: (context.checks || []).length, baseline: Boolean(context.baseline), changedFiles: built.changed === undefined ? null : built.changed } : null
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

module.exports = { createReviewer, buildReviewInput, parseReview, reviewNonce, lineDiff, CLASSES }

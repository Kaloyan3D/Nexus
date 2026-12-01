'use strict'

/**
 * Reviewer correctness (P0): every Nova reviewer receives the current user request, the Controller's instructions, the intended scope, any
 * applicable conversation context, the deterministic check results and the candidate's changes against the workspace before the task, and
 * classifies findings (regression / requirement / pre-existing / out-of-scope). Identity: a short Controller-bound review nonce replaces the
 * long candidate id / digest echo; exact validation, replay protection and fail-closed behaviour are kept.
 */
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { reviewNonce, parseReview, buildReviewInput, lineDiff, CLASSES } = require('../config/nexus/review.cjs')
const F = require('./lib/NovaUiFixtures.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const OWNER = localOwnerPrincipal('gui')

// ── 1. the nonce ──
{
  const id = { runId: 'a1b2c3d4e5f60718', planId: 'nvp_' + '1'.repeat(32), checkId: 'independent-review', candidateId: 'cand_' + 'c'.repeat(64), snapshotDigest: 'd'.repeat(64) }
  const n = reviewNonce(id)
  assert.match(n, /^[0-9A-HJKMNP-TV-Z]{8}$/); assert.equal(reviewNonce(id), n, 'deterministic for one run (a restart reproduces it)')
  for (const k of Object.keys(id)) assert.notEqual(reviewNonce({ ...id, [k]: id[k] + 'x' }), n, k + ' changes the nonce')
  const binding = { candidateId: id.candidateId, snapshotDigest: id.snapshotDigest, nonce: n }
  const reply = (o) => JSON.stringify({ verdict: 'pass', summary: 's', findings: [], ...o })
  assert.equal(parseReview(reply({ reviewNonce: n }), binding).ok, true)
  assert.equal(parseReview(reply({ reviewNonce: n, candidateId: id.candidateId, snapshotDigest: id.snapshotDigest }), binding).ok, true, 'echoing the long ids as well is fine when they are exact')
  const other = reviewNonce({ ...id, runId: 'ffffffffffffffff' })
  const replayed = parseReview(reply({ reviewNonce: other }), binding)
  assert.deepEqual([replayed.ok, replayed.reason], [false, 'nonce-mismatch'], 'a reply recorded for another run of the same candidate cannot pass (replay protection)')
  assert.equal(replayed.echo.commonPrefix >= 0 && replayed.echo.echoedLength, 8)
  assert.equal(parseReview(reply({}), binding).reason, 'nonce-missing')
  assert.equal(parseReview(reply({ reviewNonce: n.toLowerCase() }), binding).reason, 'nonce-mismatch', 'exact, case-sensitive')
  assert.equal(parseReview(reply({ reviewNonce: n, candidateId: 'cand_' + 'f'.repeat(64) }), binding).reason, 'candidate-id-mismatch', 'a wrong long id is still a mismatch')
  assert.equal(parseReview(reply({ reviewNonce: n, snapshotDigest: 'f'.repeat(64) }), binding).reason, 'snapshot-digest-mismatch')
  assert.equal(parseReview(reply({ reviewNonce: n, verdict: 'maybe' }), binding).reason, 'verdict-missing-or-unknown')
  assert.equal(parseReview(JSON.stringify({ candidateId: id.candidateId, snapshotDigest: id.snapshotDigest, verdict: 'pass' }), { candidateId: id.candidateId, snapshotDigest: id.snapshotDigest }).ok, true, 'a binding without a nonce keeps the old exact echo')
  const classed = parseReview(reply({ reviewNonce: n, verdict: 'fail', findings: [{ class: 'regression', severity: 'high', path: 'a.js', message: 'm' }, { class: 'bogus', severity: 'low', path: 'b', message: 'x' }, { severity: 'low', path: 'c', message: 'y' }] }), binding)
  assert.deepEqual(classed.findings.map((f) => f.class), ['regression', 'unclassified', undefined])
  assert.deepEqual(CLASSES, ['regression', 'requirement', 'pre-existing', 'out-of-scope'])
  pass('nonce: 8 base32 characters bound to run, plan, check, candidate and snapshot; deterministic per run; exact; a reply for another run, a missing nonce or a wrong echoed id fails closed; findings keep their class')
}

// ── 2. the review input ──
function snap(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-snap-')); fs.mkdirSync(path.join(dir, 'blobs'))
  const entries = Object.entries(files).map(([p, text]) => { const blob = crypto.createHash('sha256').update(text).digest('hex'); fs.writeFileSync(path.join(dir, 'blobs', blob), text); return { path: p, blob, mode: '100644' } })
  return { dir, manifest: { entries } }
}
{
  assert.equal(lineDiff('a\nb\nc\n', 'a\nB\nc\n'), '@@ after line 0 @@\n a\n-b\n+B\n c\n ')
  const before = snap({ 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': '# r\n', 'old.js': 'gone\n' })
  const after = snap({ 'add.js': 'exports.add = (a, b) => a + b\n', 'README.md': '# r\n', 'mul.js': 'exports.mul = (a, b) => a * b\n' })
  const ctx = { request: 'Fix add.js: add(2, 3) must return 5.', instructions: null, scope: 'This candidate should implement the current request.', conversation: 'Earlier: never touch README.md', checks: [{ checkId: 'unit', outcome: 'pass', exitCode: 0 }, { checkId: 'security', outcome: 'pass' }], baseline: before }
  const built = buildReviewInput(after, { candidateId: 'cand_x', snapshotDigest: 'd', nonce: 'ABCD1234' }, 20000, ctx)
  const t = built.text
  for (const s of ['=== THE CURRENT REQUEST', 'Fix add.js: add(2, 3) must return 5.', '=== INTENDED SCOPE', '=== APPLICABLE CONVERSATION CONTEXT', 'never touch README.md', '- unit: pass (exit 0)', '- security: pass', 'reviewNonce: ABCD1234', '"class":"regression|requirement|pre-existing|out-of-scope"']) assert.ok(t.includes(s), s)
  assert.match(t, /=== CHANGES \(against the workspace before this task\) ===\nmodified add\.js\nadded mul\.js\ndeleted old\.js/)
  assert.match(t, /--- diff: add\.js\n@@ after line 0 @@\n-exports\.add = \(a, b\) => a - b\n\+exports\.add = \(a, b\) => a \+ b/)
  assert.ok(t.indexOf('--- file: add.js') < t.indexOf('--- file: README.md'), 'changed files first')
  assert.match(t, /Report every genuine correctness problem you notice, including pre-existing ones/, 'never told to ignore genuine problems')
  assert.match(t, /"out-of-scope": work the request does not ask for .*; never a reason to fail/)
  assert.ok(!/candidateId: cand_x/.test(t), 'the long id is not asked for')
  assert.equal(built.changed, 3)
  // a tiny budget keeps the request, scope, evidence and change list, and discloses the cut
  const tiny = buildReviewInput(after, { candidateId: 'c', snapshotDigest: 'd', nonce: 'ABCD1234' }, 1500, ctx)
  assert.ok(tiny.text.includes('Fix add.js') && tiny.text.includes('INTENDED SCOPE') && tiny.text.includes('modified add.js') && tiny.truncated && /truncated to fit the review budget/.test(tiny.text))
  // no baseline: said so, every file shown
  const noBase = buildReviewInput(after, { candidateId: 'c', snapshotDigest: 'd', nonce: 'ABCD1234' }, 20000, { ...ctx, baseline: null })
  assert.match(noBase.text, /the workspace before this task is not available/)
  pass('review input: the current request, instructions, scope, conversation context, the Controller\'s check results, the change list and line diffs against the baseline, changed files first; classification without permission to ignore genuine defects; budget-bounded with the essentials first')
}

// ── 3. end to end on the real Controller (UI fixture: a first task with a planted defect, then a Sentry repair) ──
async function main() {
  const c = await F.boot(F.scratchDir(), { noFeature: true })
  const PROMPT = 'Fix the bug in add.js: add(2, 3) must return 5. Keep the module format.'
  const started = await c.core.tasks.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'rv-ctx-1', workspace: c.workspace, prompt: PROMPT })
  assert.equal(started.ok, true, JSON.stringify(started.error)); await c.lifecycle.idle()
  const reviews = c.b.state.calls.filter((k) => k.kind === 'review').map((k) => String(k.input))
  assert.ok(reviews.length >= 2, 'the first candidate and the repair were reviewed: ' + reviews.length)
  const first = reviews[0]
  assert.ok(first.includes('=== THE CURRENT REQUEST (the user\'s own words) ===\n' + PROMPT), 'the first task of a conversation-less lifecycle gets its request')
  assert.match(first, /=== INTENDED SCOPE OF THIS CANDIDATE ===\nThis candidate should implement the current request/)
  assert.match(first, /=== VERIFICATION EVIDENCE[^\n]*\n(- [^\n]*\n)*- unit: pass/)
  assert.match(first, /=== CHANGES \(against the workspace before this task\) ===\nmodified add\.js/)
  assert.match(first, /--- diff: add\.js/); assert.match(first, /reviewNonce: [0-9A-HJKMNP-TV-Z]{8}\n/)
  assert.ok(!/=== APPLICABLE CONVERSATION CONTEXT/.test(first), 'no conversation context when there is none')
  const repair = reviews.find((r) => /=== CONTROLLER INSTRUCTIONS FOR THIS TASK[^\n]*\nNEXUS REPAIR TASK/.test(r))
  assert.ok(repair, 'a repair review carries the repair brief as Controller instructions')
  assert.ok(repair.includes('=== THE CURRENT REQUEST (the user\'s own words) ===\n' + PROMPT), 'and the feature\'s own request as the current user request')
  assert.match(repair, /This candidate is a REPAIR: it should fix exactly the defects listed/)
  // the recorded results say what each reviewer received
  const store = c.core.nova.parts().store
  const results = []
  for (const tid of (await c.core.tasks.novaLifecycleStatus(OWNER, { featureId: started.data.featureId })).data.taskIds) for (const e of store.getTask({ kind: 'internal' }, tid).evidence) if (e.kind === 'check-result' && e.payload.checkId === 'independent-review') results.push(e.payload)
  assert.ok(results.length >= 2 && results.every((r) => r.context && r.context.request && r.context.scope && r.context.baseline && r.context.changedFiles >= 1 && r.context.checks >= 1), JSON.stringify(results.map((r) => r.context)))
  assert.ok(results.some((r) => r.context.instructions), 'the repair review recorded its Controller instructions')
  await c.core.dispose()
  pass('end to end: the first task and a Sentry repair are reviewed with the current request (for the repair: the feature\'s request plus the repair brief as Controller instructions), scope, check results and the diff against the captured baseline; every result records what the reviewer received')
  console.log('NexusNovaReviewerContext: ' + passed + ' groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exitCode = 1 })

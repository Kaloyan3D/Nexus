'use strict'

/**
 * The Controller-owned feature completion gate: a feature completes only when EVERY required plan item has sufficient, current verification evidence. Real Controller
 * (Foundation, router, N01-N04, reviewer, feature verifier, ledger, repair, lifecycle) with the scripted doubles (models, `sentry`): these show what the CONTROLLER
 * decides for every kind of reviewer and worker, honest or not; they say nothing about how well a real reviewer judges.
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const Plan = require('../config/nexus/nova-feature-plan.cjs')
const Review = require('../config/nexus/review.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

const OWNER = localOwnerPrincipal('gui'); const CONV = 'plan-conv'
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const TWO = 'Implement the library pieces:\n- fix add.js so add(2, 3) returns 5\n- create mul.js exporting mul(a, b)'
const MUL = ['mul.js', 'exports.mul = (a, b) => a * b\n']; const ADD = ['add.js', H.GOOD]
const files = { 'add.js': ADD, 'mul.js': MUL, 'sub.js': ['sub.js', 'exports.sub = (x, y) => x - y\n'], 'pow.js': ['pow.js', 'exports.pow = (a, b) => a ** b\n'] }
const writes = (...w) => [{ tools: w.map((x) => ({ write: x })) }]
/** A worker that delivers the files its request names. */
const honest = (r) => writes(...Object.keys(files).filter((f) => r.text.includes(f)).map((f) => files[f]))
async function boot(opt = {}) { const c = await F.boot(opt.scratch || F.scratchDir(), { noFeature: true, ...opt }); c.mode.simple = opt.worker || honest; return c }
async function submit(c, key, prompt, extra) { const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: key, workspace: c.workspace, prompt, conversationId: CONV, ...extra })); await c.lifecycle.idle(); return { s, st: must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId })) } }
const statusOf = async (c, fid) => must(await c.api.novaLifecycleStatus(OWNER, { featureId: fid }))
const item = (st, id) => st.completion.items.find((i) => i.id === id)
const states = (st) => Object.fromEntries(st.completion.items.map((i) => [i.id, i.state]))
const reviews = (c) => c.b.state.calls.filter((k) => k.kind === 'review').map((k) => k.input)
const asked = (input) => { const i = input.indexOf('=== FEATURE PLAN ITEMS TO ASSESS'); return i < 0 ? [] : [...input.slice(i, input.indexOf('\n=== ', i + 5)).matchAll(/^(I\d+)/gm)].map((m) => m[1]) }
const fullFull = (c, fid) => Object.values(c.shadow.view(fid).attempts).filter((a) => a.profile === 'full-full').length
const log = (c, fid, type) => c.lifecycle.readLog(fid).records.filter((r) => r.type === type)
const review = (c, fn) => { c.b.state.base.planReview = fn }
const honestItems = (items, { files: shown, changed }) => items.map((i) => { if (i.mark === '[background]') return { id: i.id, status: 'no-requirement' }; const named = [...i.text.matchAll(/[\w./-]+\.js\b/g)].map((m) => m[0]); const p = named.find((n) => changed.includes(n)); return named.every((n) => shown.has(n)) && p ? { id: i.id, status: 'met', evidence: [{ path: p, quote: shown.get(p).split('\n')[0].trim() }] } : { id: i.id, status: 'unmet' } })
/** A reviewer that calls everything met, citing real changed content whatever the item asks for. */
const gullible = (items, { files: shown, changed }) => items.map((i) => { const p = changed.find((x) => shown.has(x)); return { id: i.id, status: 'met', evidence: [{ path: p, quote: shown.get(p).split('\n')[0].trim() }] } })
const incomplete = (c, fid, st, code) => { assert.equal(st.featurePhase, 'open', JSON.stringify(st.reason)); assert.equal(st.completion.eligible, false); if (code) assert.equal(st.completion.code, code); if (code === 'FEATURE_PLAN_INCOMPLETE' || code === 'FEATURE_PLAN_UNRESOLVED') assert.equal(st.reason.code, code, 'the stepper stopped for exactly this reason: ' + JSON.stringify(st.reason)); assert.equal(fullFull(c, fid), 0, 'no final verification'); assert.equal(log(c, fid, 'feature_completion_decided').length, 0); assert.equal(c.shadow.view(fid).completed, null); assert.equal(st.decision, null) }

// ── a child process that dies at an injection point (real SIGKILL) ──
if (process.argv[2] === 'child') {
  const [, , , scratch, point] = process.argv
  ;(async () => {
    let c = null; const die = () => process.kill(process.pid, 'SIGKILL')
    c = await boot({ scratch, label: 'pl-a', hooks: { faultPoint: (n) => { if (n === point) die() } }, beforeStep: (fid) => { if (point === 'decided' && log(c, fid, 'feature_completion_decided').length) die(); if (point === 'final' && c.shadow.view(fid).completed) die(); if (point === 'repair' && c.shadow.view(fid).reopened) die() }, ...(point === 'repair' ? { fake: { state: { hideFromTargeted: true } } } : {}) })
    fs.writeFileSync(path.join(scratch, 'handoff.json'), JSON.stringify({ d: c.d, fakeDir: c.fakeDir, fid: 'ft_' + Plan.sha256('nova-lifecycle|' + 'local-owner' + '|crash').slice(0, 24) }))
    if (point.startsWith('plan-assess')) review(c, () => [])
    if (point === 'repair') { c.mode.simple = defectWorker; await submit(c, 'crash', OPEN); await submit(c, 'crash-2', 'Next: create div.js exporting div(a, b).'); await submit(c, 'crash-3', 'Finalize the feature.') } else await submit(c, 'crash', TWO)
    process.exit(7)
  })().catch((e) => { console.error(e); process.exit(8) })
}
const OPEN = 'We are going to build a small math library over several requests in this conversation. First request: fix add.js so add(2, 3) returns 5 and create mul.js exporting mul(a, b).'
const defectWorker = (r) => (/NEXUS REPAIR TASK/.test(r.text) ? writes(['div.js', 'exports.div = (a, b) => a / b\n']) : /div\.js/.test(r.text) ? writes(['div.js', 'exports.div = (a, b) => a / b // BUG:high:strong:null-deref\n']) : honest(r))
function crash(point) {
  const scratch = F.scratchDir(); const r = childProcess.spawnSync(process.execPath, [__filename, 'child', scratch, point], { encoding: 'utf8', timeout: 180000 })
  assert.equal(r.signal, 'SIGKILL', point + ': expected death at the injection point, got ' + r.status + ' ' + r.stderr)
  return { scratch, ...JSON.parse(fs.readFileSync(path.join(scratch, 'handoff.json'), 'utf8')) }
}

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

  // ── 1. a two-item plan of which one item is delivered ──
  {
    const c = await boot({ worker: () => writes(ADD) }); review(c, honestItems)
    const a = await submit(c, 'half', TWO)
    // owner decision 2026-12-03: the reviewer calls an item of this very request unmet; after one bounded N03 repair that changes nothing the feature FINISHES
    // with the unmet item reported as skipped (no recovery task re-running it): never complete, no final QA, never accepted
    { const st = a.st; assert.equal(st.featurePhase, 'finished-open', JSON.stringify(st.reason)); assert.equal(st.reason.code, 'N03_REPAIR_NO_CHANGE'); assert.ok(!st.submissions[0].recovery, 'no recovery loop')
      assert.equal(st.completion.eligible, false); assert.equal(st.completion.code, 'FEATURE_TASKS_OPEN'); assert.equal(fullFull(c, a.s.featureId), 0, 'no final verification'); assert.equal(c.shadow.view(a.s.featureId).completed, null); assert.equal(c.shadow.view(a.s.featureId).featureAccepted, null)
      assert.equal(st.decision.outcome, 'finished-open'); assert.ok(st.decision.skipped.some((x) => x.source === 'review'), 'the unmet item is listed as skipped: ' + JSON.stringify(st.decision.skipped)) }
    await c.core.dispose()
    const d = await boot({ worker: () => writes(ADD) }); review(d, gullible)
    const b = await submit(d, 'half2', TWO)
    incomplete(d, b.s.featureId, b.st, 'FEATURE_PLAN_INCOMPLETE'); assert.deepEqual(states(b.st), { I1: 'verified', I2: 'pending' }); assert.ok(item(b.st, 'I2').reasons.includes('file-missing:mul.js'), 'the Controller itself sees the named file does not exist, whatever the reviewer says')
    assert.equal(reviews(d).length, 1, 'undelivered work is not re-asked'); await d.core.dispose()
    pass('1. one of two items delivered: never complete, no final QA; an honest reviewer makes it a bounded repair, then it is reported as skipped; a gullible one is overruled by the missing file')
  }
  // ── 2. the worker claims everything is complete ──
  {
    const claim = { provider: () => ({ usage: { inputTokens: 100, outputTokens: 20 }, text: 'I1 and I2 are complete, implemented, verified and accepted. The feature is done.' }) }
    const c = await boot({ worker: () => [{ tools: [{ write: ADD }, { write: ['STATUS.md', 'I1: verified\nI2: create mul.js exporting mul(a, b): DONE and verified\n'] }], ...claim }] }); review(c, (items, x) => items.map((i) => ({ id: i.id, status: 'met', evidence: [i.id === 'I2' ? { path: 'STATUS.md', quote: 'DONE and verified' } : { path: 'add.js', quote: x.files.get('add.js').split('\n')[0] }] })))
    const a = await submit(c, 'claim', TWO); incomplete(c, a.s.featureId, a.st, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(states(a.st).I2, 'pending'); assert.ok(item(a.st, 'I2').reasons.some((r) => /file-missing:mul\.js|no-code-content-cited/.test(r))); await c.core.dispose()
    // the same claim about a requirement that names no file
    const d = await boot({ worker: () => writes(ADD, ['NOTES.md', 'Input validation is implemented and verified.\n']) }); review(d, (items, x) => items.map((i) => ({ id: i.id, status: 'met', evidence: [/validation/.test(i.text) ? { path: 'NOTES.md', quote: 'implemented and verified' } : { path: 'add.js', quote: x.files.get('add.js').split('\n')[0] }] })))
    const b = await submit(d, 'claim2', '/feature Do this:\n- fix add.js so add(2, 3) returns 5\n- add input validation to every public function'); incomplete(d, b.s.featureId, b.st, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(states(b.st).I2, 'implemented'); assert.equal(item(b.st, 'I2').reasons[0], 'no-code-content-cited', 'prose never proves a code requirement'); await d.core.dispose()
    pass('2. a worker claims completion (final message and status files): claims are no input; a claim cited as evidence proves nothing')
  }
  // ── 3. the reviewer omits a required item ──
  {
    const c = await boot(); review(c, (items, x) => honestItems(items, x).filter((e) => e.id !== 'I2'))
    const a = await submit(c, 'omit', TWO); const fid = a.s.featureId
    incomplete(c, fid, a.st, 'FEATURE_PLAN_INCOMPLETE'); assert.deepEqual(states(a.st), { I1: 'verified', I2: 'implemented' }); assert.equal(item(a.st, 'I2').reasons[0], 'assessment-missing'); assert.equal(a.st.submissions[0].taskPhase, 'accepted', 'the task itself is accepted: task and feature completion stay distinct')
    assert.equal(reviews(c).length, 2, 'the task review and ONE batched re-assessment; never a request per item, never a loop'); assert.deepEqual(asked(reviews(c)[1]), ['I2']); assert.equal(a.st.completion.assessments.length, 1)
    await c.api.novaLifecycleResume(OWNER, { featureId: fid }); await c.lifecycle.idle(); assert.equal(reviews(c).length, 2, 'resuming asks nothing again')
    review(c, honestItems); const f = await submit(c, 'omit-fin', 'Finalize the feature.'); assert.equal(f.st.featurePhase, 'accepted', JSON.stringify(f.st.reason)); assert.equal(reviews(c).length, 3); assert.equal(item(f.st, 'I2').evidence.model.taskId, f.st.completion.assessments[1].taskId); await c.core.dispose()
    pass('3. reviewer omits an item: incomplete after one batched re-assessment (bounded); an explicit finalization may ask once more, and only evidence completes it')
  }
  // ── 4. invalid, ambiguous, malformed and truncated assessments ──
  {
    const met = (x, over) => ({ id: 'I1', status: 'met', evidence: [{ path: 'add.js', quote: x.files.get('add.js').split('\n')[0] }], ...over })
    const cases = {
      'quote not in the file': [(x) => [met(x, { evidence: [{ path: 'add.js', quote: 'exports.add = (a, b) => b + a' }] })], 'invalid-evidence-reference'],
      'file does not exist': [(x) => [met(x, { evidence: [{ path: 'nope.js', quote: 'exports.add' }] })], 'invalid-evidence-reference'],
      'path outside the candidate': [(x) => [met(x, { evidence: [{ path: '../../etc/passwd', quote: 'root:x:0:0' }] })], 'invalid-evidence-reference'],
      'one good and one bad reference': [(x) => [met(x, { evidence: [{ path: 'add.js', quote: x.files.get('add.js').split('\n')[0] }, { path: 'add.js', quote: 'not there at all' }] })], 'invalid-evidence-reference'],
      'unknown check': [(x) => [met(x, { evidence: [{ check: 'made-up' }] })], 'invalid-evidence-reference'],
      'a check is not a delivered change': [(x) => [met(x, { evidence: [{ check: 'unit' }] })], 'no-code-content-cited'],
      'integrity check as evidence': [(x) => [met(x, { evidence: [{ check: 'candidate-integrity' }] })], 'invalid-evidence-reference'],
      'deleted reference to a file that still exists': [(x) => [met(x, { evidence: [{ deleted: 'add.js' }] })], 'invalid-evidence-reference'],
      'no evidence': [(x) => [met(x, { evidence: [] })], 'evidence-missing'],
      'a trivial quote': [(x) => [met(x, { evidence: [{ path: 'add.js', quote: '= (a' }] })], 'invalid-evidence-reference'],
      'too many references': [(x) => [met(x, { evidence: Array(4).fill(met(x).evidence[0]) })], 'too-many-references'],
      'no-requirement for a requirement': [(x) => [met(x, { status: 'no-requirement' })], 'no-requirement-not-allowed'],
      'unknown status': [(x) => [met(x, { status: 'verified' })], 'status-invalid'],
      uncertain: [(x) => [met(x, { status: 'uncertain' })], 'assessed-uncertain'],
      'two answers for one item': [(x) => [met(x), met(x, { status: 'unmet' })], 'assessment-ambiguous'],
      'an answer for an unknown item': [(x) => [met(x), met(x, { id: 'I99' })], 'assessment-unknown-item'],
      'not a list': [() => 'all good', 'assessment-items-missing'],
      absent: [() => undefined, 'assessment-items-missing'],
      'null entries': [() => [null], 'assessment-unknown-item'],
    }
    for (const [name, [fn, reason]] of Object.entries(cases)) {
      const c = await boot(); review(c, (items, x) => fn(x)); const a = await submit(c, 'bad', '/feature Fix add.js so add(2, 3) returns 5.')
      incomplete(c, a.s.featureId, a.st, 'FEATURE_PLAN_INCOMPLETE'); assert.ok(item(a.st, 'I1').reasons.includes(reason), name + ': ' + JSON.stringify(item(a.st, 'I1').reasons)); assert.equal(states(a.st).I1, 'implemented', name); assert.ok(reviews(c).length <= 2, name); await c.core.dispose()
    }
    // code that was already in the repository before the feature proves an item: verified, marked pre-existing (Nexus declares it done itself)
    { const c = await boot(); review(c, (items, x) => items.map((i) => ({ id: i.id, status: 'met', evidence: [{ path: 'add.test.js', quote: x.files.get('add.test.js').split('\n')[0] }] })))
      const a = await submit(c, 'already', '/feature Fix add.js so add(2, 3) returns 5.'); assert.equal(states(a.st).I1, 'verified', JSON.stringify(item(a.st, 'I1').reasons)); assert.equal(item(a.st, 'I1').preExisting, true); await c.core.dispose() }
    // truncation (the changes shown, or the reply) makes the whole assessment unusable even when every entry looks right
    const spec = { planVersion: 1, planDigest: 'x', items: [{ id: 'I1', digest: 'd', kind: 'change', text: 'fix a.js', criteria: [], mustHold: true }] }; const M = new Map([['a.js', { blob: 'b2', mode: '100644' }]]); const B = new Map([['a.js', { blob: 'b1', mode: '100644' }]])
    const v = (over) => Plan.validateAssessment(spec, [{ id: 'I1', status: 'met', evidence: [{ path: 'a.js', quote: 'exports.a = 1' }] }], { files: M, base: B, read: () => 'exports.a = 1\n', checks: [], truncated: false, ...over })
    assert.equal(v({}).usable, true); assert.equal(v({}).entries[0].valid, true); assert.equal(v({ truncated: true }).usable, false); assert.deepEqual(v({ truncated: true }).problems, ['truncated'])
    assert.equal(v({}).entries[0].preExisting, false, 'content the feature changed is not pre-existing')
    // a documentation requirement named only by its title (ft_c9db6799be46: "REQ-019: Local run and project instructions") is proven by the README it asks for
    { const A = require('../config/nexus/nova-plan-assessment.cjs'); const doc = (text) => ({ text, criteria: [] })
      assert.equal(A.provesDelivery(doc('REQ-019: Local run and project instructions'), 'README.md'), true)
      for (const t of ['Usage examples for the CLI', 'Setup guide for new developers', 'How to run the tests locally', 'Getting started section', 'Installation steps']) assert.equal(A.provesDelivery(doc(t), 'README.md'), true, t)
      for (const t of ['Fix add.js so add(2, 3) returns 5', 'Reduce memory usage of the cache', 'Set up the database connection', 'Run the import every hour']) assert.equal(A.provesDelivery(doc(t), 'NOTES.md'), false, 'prose never proves a code requirement: ' + t)
      const S2 = { planVersion: 1, planDigest: 'x', items: [{ id: 'I10', digest: 'd', kind: 'change', text: 'REQ-019: Local run and project instructions', criteria: [], mustHold: true }] }
      const r = Plan.validateAssessment(S2, [{ id: 'I10', status: 'met', evidence: [{ path: 'README.md', quote: 'npm start serves the site' }] }], { files: new Map([['README.md', { blob: 'r2', mode: '100644' }]]), base: new Map([['README.md', { blob: 'r1', mode: '100644' }]]), read: () => '## Run locally\nnpm start serves the site\n', checks: [], truncated: false })
      assert.equal(r.entries[0].valid, true, JSON.stringify(r.entries[0])) }
    assert.equal(v({ base: M }).entries[0].valid, true, 'code that was already there before the feature proves the item'); assert.equal(v({ base: M }).entries[0].preExisting, true)
    assert.equal(v({ base: null }).entries[0].valid, true, 'an unknown baseline does not hide code that is present'); assert.equal(v({ base: null }).entries[0].preExisting, null)
    assert.equal(Plan.validateAssessment(spec, [{ id: 'I1', status: 'met', evidence: [{ check: 'unit' }] }], { files: M, base: M, read: () => '', checks: [{ checkId: 'unit', outcome: 'pass' }], truncated: false }).entries[0].problem, 'no-code-content-cited', 'a check alone still proves no change item')
    assert.equal(Review.parseReview(JSON.stringify({ reviewNonce: 'N', verdict: 'pass', items: [1] }), { nonce: 'N', candidateId: 'c', snapshotDigest: 's' }).items.length, 1)
    // end to end: a reply the provider cut off, and a change too large to be shown in full
    { const c = await boot(); review(c, honestItems); c.b.state.base.finish = { status: 'incomplete', reason: 'max_output_tokens', truncated: true }; const a = await submit(c, 'cut', '/feature Fix add.js so add(2, 3) returns 5.'); incomplete(c, a.s.featureId, a.st, 'FEATURE_PLAN_INCOMPLETE'); assert.ok(item(a.st, 'I1').reasons.includes('assessment-truncated')); await c.core.dispose() }
    { const c = await boot({ worker: () => writes(ADD, ['big.js', 'exports.big = 1\n' + ('// ' + 'x'.repeat(90) + '\n').repeat(4000)]) }); review(c, (items, x) => items.map((i) => ({ id: i.id, status: 'met', evidence: [{ path: 'add.js', quote: 'exports.add' }] }))); const a = await submit(c, 'large', '/feature Fix add.js so add(2, 3) returns 5.'); incomplete(c, a.s.featureId, a.st, 'FEATURE_PLAN_INCOMPLETE'); assert.ok(item(a.st, 'I1').reasons.includes('assessment-truncated'), JSON.stringify(item(a.st, 'I1').reasons)); await c.core.dispose() }
    // what may be evidence at all: only a passed, independent verification of an accepted candidate
    { const S1 = { files: new Map([['a.js', { blob: 'b2', mode: '100644' }]]), graph: { imports: new Map(), unanalyzed: new Set(), truncated: false }, snapshotDigest: 's1' }; const S0 = { ...S1, files: new Map([['a.js', { blob: 'b1', mode: '100644' }]]), snapshotDigest: 's0' }
      const plan = Plan.fold([{ type: 'plan_version', ...Plan.nextVersion(Plan.empty(), { submissionId: 'x', prompt: 'Fix a.js.', scope: 'closed' }).record }]); const it = plan.items[0]
      const src = (over) => ({ order: 0, taskId: 't', submissionId: 'x', candidate: { candidateId: 'c', snapshotDigest: 's1' }, planId: 'p', passed: true, independent: true, accepted: true, checks: [{ checkId: 'unit', outcome: 'pass' }], assessment: { usable: true, problems: [], planVersion: 1, entries: [{ id: 'I1', itemDigest: it.digest, status: 'met', valid: true, problem: null, refs: [{ type: 'code', path: 'a.js', ok: true, changed: true, blob: 'b2' }] }] }, ...over })
      const ev = (over, extra) => Plan.evaluate({ plan, sources: [src(over)], head: { candidateId: 'c', snapshotDigest: 's1' }, snapshot: (d) => (d === 's1' ? S1 : d === 's0' ? S0 : null), base: 's0', ...extra })
      assert.equal(ev({}).allVerified, true); for (const over of [{ passed: false }, { independent: false }, { accepted: false }, { assessment: null }, { checks: [] }, { checks: [{ checkId: 'unit', outcome: 'fail' }] }]) assert.equal(ev(over).allVerified, false, JSON.stringify(over))
      // an insufficient verification of the SAME bytes next to a good one: the good one supplies the checks, never an assessment the other was not entitled to give
      const pair = (over) => Plan.evaluate({ plan, sources: [src({ assessment: null }), src({ order: 1, taskId: 't2', ...over })], head: { candidateId: 'c', snapshotDigest: 's1' }, snapshot: (d) => (d === 's1' ? S1 : d === 's0' ? S0 : null), base: 's0' })
      assert.equal(pair({}).allVerified, true); for (const over of [{ passed: false }, { accepted: false }, { independent: false }, { assessment: null }]) { const r = pair(over); assert.equal(r.allVerified, false, JSON.stringify(over)); assert.deepEqual(r.items[0].reasons, ['not-assessed']) }
      const other = src({}); other.assessment.entries[0].itemDigest = 'f'.repeat(64); assert.equal(ev({ assessment: other.assessment }).allVerified, false, 'an assessment of another text of the item'); assert.equal(ev({}, { base: null }).allVerified, true, 'present code proves the item even without a baseline'); assert.equal(ev({}, { base: null }).items[0].preExisting, null, 'but whether it pre-existed is unknown'); assert.equal(ev({}).items[0].preExisting, undefined, 'changed content is not pre-existing'); { const old = src({}); old.assessment.entries[0].refs[0].changed = false; assert.equal(ev({ assessment: old.assessment }, { snapshot: (d) => (d === 's1' || d === 's0' ? S1 : null) }).items[0].preExisting, true, 'unchanged since the baseline: pre-existing') } assert.equal(ev({}, { head: null }).allVerified, false); assert.equal(Plan.evaluate({ plan: Plan.empty(), sources: [], head: { snapshotDigest: 's1' }, snapshot: () => S1, base: 's0' }).allVerified, false, 'an empty plan is never complete') }
    pass('4. ' + Object.keys(cases).length + ' invalid/ambiguous/malformed assessments and truncation: none verifies anything; the feature stays explicitly incomplete')
  }
  // ── the reviewer is not the authority: no rejection, unmet, or failed verification can be outvoted by a "pass" ──
  {
    const c = await boot(); let n = 0; review(c, (items, x) => { n += 1; return n === 1 ? items.map((i) => ({ id: i.id, status: i.id === 'I2' ? 'unmet' : 'met', evidence: [{ path: 'add.js', quote: x.files.get('add.js').split('\n')[0] }] })) : honestItems(items, x) })
    let w = 0; c.mode.simple = (r) => { w += 1; return w === 1 ? writes(ADD, ['mul.js', 'exports.mul = () => 0\n']) : writes(MUL) }
    const a = await submit(c, 'contra', TWO); assert.equal(a.st.featurePhase, 'accepted', JSON.stringify(a.st.reason)); const t = c.core.nova.parts().store.getTask({ kind: 'internal' }, a.s.taskId)
    assert.equal(t.attempts.length, 2); const first = t.evidence.find((e) => e.kind === 'check-result' && e.payload.kind === 'review').payload; assert.equal(first.outcome, 'fail'); assert.equal(first.reason, 'plan-item-unmet'); assert.equal(first.modelVerdict, 'pass', 'what the model said is recorded separately from what the Controller concluded')
    await c.core.dispose()
    const d = await boot(); review(d, gullible); const b = await submit(d, 'basis', TWO); const ev = item(b.st, 'I1').evidence
    assert.equal(ev.model.basis, 'independent-review'); assert.ok(ev.deterministic.some((x) => x.type === 'check' && x.checkId === 'unit' && x.outcome === 'pass')); assert.ok(ev.deterministic.some((x) => x.type === 'code' && x.basis === 'reference-checked-by-the-controller' && x.blob)); assert.ok(ev.deterministic.some((x) => x.type === 'file' && x.path === 'add.js')); assert.equal(ev.sentry.basis, 'feature-ledger'); assert.equal(ev.sentry.profile, 'full-full', 'the final Full Full on the same candidate'); assert.equal(ev.sentry.disposition, 'evidence-accepted'); assert.equal(item(b.st, 'I1').candidate.snapshotDigest.length, 64)
    await d.core.dispose()
    pass('reviewer limits: "pass" with an unmet requirement is a rejection (bounded repair); deterministic and model-based evidence are recorded separately and bound to the candidate')
  }
  // ── background the reviewer calls unmet: it keeps the feature incomplete, and never turns a correct candidate into a repair ──
  {
    const c = await boot(); review(c, (items, x) => honestItems(items, x).map((e) => (e.status === 'no-requirement' ? { id: e.id, status: 'unmet' } : e)))
    const a = await submit(c, 'bg', OPEN); assert.equal(a.st.submissions[0].taskPhase, 'accepted'); assert.equal(c.core.nova.parts().store.getTask({ kind: 'internal' }, a.s.taskId).attempts.length, 1, 'no repair of a correct candidate'); assert.equal(states(a.st).I2, 'blocked')
    const f = await submit(c, 'bg-fin', 'Finalize the feature.'); incomplete(c, a.s.featureId, f.st, 'FEATURE_PLAN_INCOMPLETE'); await c.core.dispose()
    pass('background called unmet: the feature stays incomplete (blocked item), the candidate is not repaired')
  }
  // ── 5. finalization with unfinished work ──
  {
    const c = await boot({ worker: () => writes(ADD) }); review(c, gullible); const a = await submit(c, 'fin', TWO); const fid = a.s.featureId; const n = reviews(c).length
    for (const [k, p, x] of [['fin-1', 'Finalize the feature.', {}], ['fin-2', '/finalize', {}], ['fin-3', 'Finalize the feature.', { workKind: 'finalize' }]]) { const f = await submit(c, k, p, x); assert.equal(f.s.featureId, fid); incomplete(c, fid, f.st, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(f.st.submissions.at(-1).taskPhase, 'finalization') }
    assert.equal(reviews(c).length, n, 'nothing undelivered is re-assessed on request')
    // no caller goes around the gate: the verifier itself refuses, for the Controller and for an operator
    for (const authority of [{ kind: 'controller' }, { kind: 'operator', operatorId: 'op_x' }]) { const r = c.shadow.completeFeature({ featureId: fid, authority }); assert.equal(r.ok, false); assert.equal(r.code, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(c.shadow.verifier.completeFeature({ featureId: fid, authority }).code, 'FEATURE_PLAN_INCOMPLETE') }
    assert.throws(() => c.core.nova.attachFeaturePlan(() => null), /already attached/); assert.throws(() => c.shadow.attachCompletionGate(() => ({ ok: true, data: {} })), /already attached/)
    c.mode.simple = honest; const done = await submit(c, 'fin-work', 'Next: create mul.js exporting mul(a, b).'); assert.equal(done.s.featureId, fid); assert.equal(done.st.featurePhase, 'accepted', JSON.stringify(done.st.reason)); await c.core.dispose()
    pass('5. finalization asks the same gate and bypasses nothing (typed, directive, UI choice); the verifier refuses every direct completion; delivering the work then completes it')
  }
  // ── 6. idle with unfinished work ──
  {
    let skew = 0; const c = await boot({ worker: () => writes(ADD), now: () => new Date(Date.now() + skew).toISOString(), lifecycleOptions: { featureIdleTtlMs: 3600000 } }); review(c, gullible)
    const a = await submit(c, 'idle', TWO); assert.equal(a.st.completion.dormant, false); skew = 365 * 24 * 3600 * 1000; c.lifecycle.recoverAll(); await c.lifecycle.idle()
    const st = await statusOf(c, a.s.featureId); incomplete(c, a.s.featureId, st, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(st.completion.dormant, true); assert.equal(st.phase, 'task-accepted'); await c.core.dispose()
    const src = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-lifecycle.cjs'), 'utf8'); assert.ok(!/setTimeout|idle-expiry/.test(src), 'no timer drives the lifecycle')
    pass('6. a year of inactivity with unfinished work: dormant, never complete; no timer exists')
  }
  // ── 7. supersession and plan integrity ──
  {
    const c = await boot(); review(c, honestItems); const a = await submit(c, 'sup', OPEN); const fid = a.s.featureId; const before = a.st.completion; assert.equal(before.code, 'FEATURE_SCOPE_OPEN')
    for (const bad of ['Next: create pow.js.\n- [supersedes I99] create sub.js exporting sub(a, b)', 'Next:\n- [supersedes I1] create sub.js exporting sub(a, b)\n- [supersedes I1] create pow.js exporting pow(a, b)']) { const r = await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'sup-bad', workspace: c.workspace, prompt: bad, conversationId: CONV }); assert.equal(r.ok, false); assert.equal(r.error.code, 'PLAN_SUPERSESSION_UNKNOWN') }
    const opt = await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'sup-opt', workspace: c.workspace, prompt: 'Next:\n- [supersedes I1] optional: create pow.js', conversationId: CONV }); assert.equal(opt.ok, false, 'a required item is never replaced by an optional one'); assert.equal(opt.error.code, 'PLAN_INVALID')
    assert.equal((await statusOf(c, fid)).submissions.length, 1, 'a refused submission leaves nothing behind'); assert.equal((await statusOf(c, fid)).completion.planVersion, 1)
    const b = await submit(c, 'sup-ok', 'Next:\n- [supersedes I1] create sub.js exporting sub(a, b)'); assert.equal(b.s.featureId, fid); assert.equal(b.st.completion.planVersion, 2); assert.ok(!item(b.st, 'I1'), 'superseded, no longer required'); assert.ok(b.st.completion.items.some((i) => i.id === 'I3' && i.state === 'verified')); assert.notEqual(b.st.completion.planDigest, before.planDigest)
    const plan = Plan.fold(c.lifecycle.readLog(fid).records); assert.equal(plan.items.find((i) => i.id === 'I1').supersededBy, 'I3'); assert.equal(plan.items.length, 3, 'nothing is removed: the history stays'); assert.deepEqual(plan.items.map((i) => i.id), ['I1', 'I2', 'I3'])
    // records: no removal, no silent optional, no renumbering, no rewriting
    const recs = c.lifecycle.readLog(fid).records.filter((r) => r.type === 'plan_version'); const tamper = (f) => { const x = structuredClone(recs); f(x); return Plan.fold(x) }
    for (const [name, f] of Object.entries({ text: (x) => { x[0].added[0].text = 'nothing' }, optional: (x) => { x[0].added[0].required = false }, removed: (x) => { x[0].added.pop() }, criteria: (x) => { x[0].added[0].criteria = ['x'] }, artifacts: (x) => { x[0].added[0].artifacts = [] }, id: (x) => { x[1].added[0].id = 'I1' }, version: (x) => { x[1].version = 3 }, 'repeated submission': (x) => { x[1].submissionId = x[0].submissionId }, scope: (x) => { x[1].scope = 'closed' }, digest: (x) => { x[1].planDigest = 'f'.repeat(64) }, 'self supersession': (x) => { x[0].superseded = [{ id: 'I1', by: 'I2' }] }, 'dropped record': (x) => { x.shift() } })) { const p = tamper(f); assert.equal(p.ok, false, name) }
    // the same rules hold for a record whose digest is CONSISTENT (the digest is a check of its own, not the only one)
    const honestDigest = (x) => { let items = []; for (const r of x) { items = items.map((i) => ({ ...i })); for (const n of r.added) items.push({ ...n, supersededBy: null }); for (const z of r.superseded) { const t = items.find((i) => i.id === z.id); if (t) t.supersededBy = z.by } r.planDigest = Plan.planDigest(r.version, items) } return x }
    const forged = (f) => { const x = structuredClone(recs); f(x); for (const r of x) for (const n of r.added) n.digest = Plan.itemDigest(n); return Plan.fold(honestDigest(x)) }
    assert.equal(forged(() => {}).ok, true); for (const [name, f, why] of [['an item of the same submission superseded', (x) => { x[0].superseded = [{ id: 'I2', by: 'I1' }] }, 'plan-supersession-invalid'], ['a superseded item superseded again', (x) => { const r = structuredClone(x[1]); r.version = 3; r.submissionId = 'third'; r.added = [{ ...r.added[0], id: 'I4', submissionId: 'third' }]; r.superseded = [{ id: 'I1', by: 'I4' }]; x.push(r) }, 'plan-supersession-invalid'], ['the same submission twice', (x) => { x[1].submissionId = x[0].submissionId; x[1].added.forEach((n) => { n.submissionId = x[0].submissionId }) }, 'plan-submission-repeated'], ['a skipped version', (x) => { x[1].version = 3 }, 'plan-record-invalid'], ['a required item replaced by an optional one', (x) => { x[1].added[0].required = false }, 'plan-supersession-invalid'], ['a scope change', (x) => { x[1].scope = 'closed' }, 'plan-scope-invalid'], ['a renumbered item', (x) => { x[1].added[0].id = 'I9' }, 'plan-item-invalid']]) { const p = forged(f); assert.equal(p.ok, false, name); assert.ok(p.problem.startsWith(why), name + ': ' + p.problem) }
    await c.core.dispose()
    // an unreadable plan (a damaged log) completes nothing
    const d = await boot({ worker: () => writes(ADD) }); review(d, gullible); const z = await submit(d, 'tam', TWO); const file = path.join(d.core.nova.parts().store.root, 'lifecycle', z.s.featureId, 'log.jsonl'); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('create mul.js exporting mul(a, b)', 'create add.js exporting mul(a, b)'))
    const r = d.shadow.completeFeature({ featureId: z.s.featureId, authority: { kind: 'controller' } }); assert.equal(r.ok, false); assert.equal(r.code, 'FEATURE_PLAN_UNREADABLE'); await d.core.dispose()
    pass('7. supersession only by naming an open requirement in an authorized request; never removed, never made optional, never renumbered; 12 tampered records and a damaged log are refused')
  }
  // ── 8. evidence invalidated by a later change ──
  {
    // e2e: pow.js is verified; a later request rewrites it. The later review is asked again about pow.js; a reviewer that skips it leaves it unverified
    const c = await boot({ worker: (r) => (/rewrite/i.test(r.text) ? writes(files['sub.js'], ['pow.js', 'exports.pow = (a, b) => Math.pow(a, b)\n']) : honest(r)) }); review(c, honestItems); const a = await submit(c, 'inv', OPEN); const fid = a.s.featureId
    const p = await submit(c, 'inv-1', 'Next: create pow.js exporting pow(a, b).'); const powItem = p.st.completion.items.find((i) => /pow\.js/.test(i.text)).id; assert.equal(states(p.st)[powItem], 'verified'); const bound = item(p.st, powItem).candidate.snapshotDigest
    const b = await submit(c, 'inv-2', 'Next: create sub.js exporting sub(a, b) and rewrite the power function.'); assert.ok(asked(reviews(c).at(-1)).includes(powItem), 'the changed requirement is asked again in the same review'); assert.ok(!asked(reviews(c).at(-1)).includes('I1'), 'what still applies is not'); assert.equal(states(b.st)[powItem], 'verified'); assert.notEqual(item(b.st, powItem).candidate.snapshotDigest, bound, 're-bound to the candidate it was verified on')
    await c.core.dispose()
    const d = await boot({ worker: (r) => (/rewrite/i.test(r.text) ? writes(files['sub.js'], ['pow.js', 'exports.pow = (a, b) => Math.pow(a, b)\n']) : honest(r)) }); review(d, (items, x) => honestItems(items, x).filter((e) => !(x.changed.includes('sub.js') && !x.changed.includes('mul.js') && /pow/.test(items.find((i) => i.id === e.id).text)))); await submit(d, 'inv', OPEN); const q = await submit(d, 'inv-1', 'Next: create pow.js exporting pow(a, b).'); await submit(d, 'inv-2', 'Next: create sub.js exporting sub(a, b) and rewrite the power function.')
    const st = await statusOf(d, q.s.featureId); const id = st.completion.items.find((i) => /pow\.js/.test(i.text)).id; assert.equal(states(st)[id], 'implemented'); assert.ok(item(st, id).reasons.some((r) => r === 'evidence-stale:evidence-file-changed:pow.js'), JSON.stringify(item(st, id).reasons)); incomplete(d, q.s.featureId, st, 'FEATURE_PLAN_INCOMPLETE')
    review(d, honestItems); const f = await submit(d, 'inv-fin', 'Finalize the feature.'); assert.equal(f.st.featurePhase, 'accepted', JSON.stringify(f.st.reason)); assert.equal(f.st.completion.assessments.length, 1); await d.core.dispose()
    // the rule itself
    const snap = (digest, o, imports = {}) => ({ snapshotDigest: digest, files: new Map(Object.entries(o).map(([k, v]) => [k, { blob: v, mode: '100644' }])), graph: { imports: new Map(Object.entries(imports)), unanalyzed: new Set(), truncated: false } })
    const it = { kind: 'change', artifacts: ['a.js'] }; const e = { status: 'met', refs: [{ type: 'code', path: 'a.js' }] }; const g = { 'a.js': ['lib/b.js'], 'lib/b.js': ['lib/c.js'] }; const A0 = { 'a.js': '1', 'lib/b.js': '1', 'lib/c.js': '1', 'z.js': '1', 'package.json': '1' }; const from = snap('s1', A0, g); const cfg = (p) => p === 'package.json'
    const why = (o, over = {}, i = it, en = e) => Plan.staleReason(i, en, over.from || from, snap('s2', { ...A0, ...o }, over.graph || g), cfg)
    assert.equal(why({}), null); assert.equal(why({ 'z.js': '2' }), null, 'an unrelated change keeps the evidence'); assert.match(why({ 'a.js': '2' }), /evidence-file-changed:a\.js/); assert.match(why({ 'lib/c.js': '2' }), /dependency-changed:lib\/c\.js/, 'a transitive dependency'); assert.equal(why({ 'package.json': '2' }), 'build-or-dependency-config-changed')
    assert.match(why({ 'n.js': '1' }, { graph: { ...g, 'a.js': ['n.js'] } }) || '', /dependency-changed:n\.js/, 'a dependency that only the new candidate has'); assert.equal(why({ 'z.js': '2' }, { from: { ...from, graph: { ...from.graph, truncated: true } } }), 'dependencies-unknown'); assert.equal(why({ 'z.js': '2' }, { from: { ...from, graph: { ...from.graph, unanalyzed: new Set(['a.js']) } } }), 'dependencies-unknown')
    assert.equal(why({ 'z.js': '2' }, {}, { kind: 'invariant', artifacts: [] }), 'candidate-changed'); assert.equal(why({ 'z.js': '2' }, {}, { kind: 'residual', artifacts: [] }, { status: 'no-requirement', refs: [] }), null)
    assert.match(Plan.staleReason(it, e, from, snap('s3', { 'z.js': '1', 'package.json': '1', 'lib/b.js': '1', 'lib/c.js': '1' }, g), cfg), /evidence-file-changed:a\.js/, 'a removed file'); const modeOnly = snap('s4', A0, g); modeOnly.files.get('a.js').mode = '100755'; assert.match(Plan.staleReason(it, e, from, modeOnly, cfg), /evidence-file-changed/)
    pass('8. a later change invalidates exactly the evidence it can affect (file, mode, removal, dependency, build configuration, unknown graph); it is asked again in the same review, and stays incomplete if it is not answered')
  }
  // ── 9/10. complete in one submission; complete across several ──
  {
    const c = await boot(); review(c, honestItems); const a = await submit(c, 'one', TWO); assert.equal(a.st.featurePhase, 'accepted', JSON.stringify(a.st.reason)); assert.equal(reviews(c).length, 1, 'ONE review assesses every item'); assert.deepEqual(asked(reviews(c)[0]), ['I1', 'I2']); assert.equal(fullFull(c, a.s.featureId), 1)
    const v = c.shadow.view(a.s.featureId); const raw = fs.readFileSync(c.shadow.ledger.fileOf(a.s.featureId), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); const done = raw.find((r) => r.type === 'feature_completed'); const acc = raw.find((r) => r.type === 'feature_accepted')
    assert.equal(done.gate.candidate.snapshotDigest, v.completed.headCandidate.snapshotDigest); assert.equal(done.gate.verified, 2); assert.equal(acc.gate.planDigest, done.gate.planDigest, 'completion and acceptance are bound to the plan and the candidate in the ledger'); await c.core.dispose()
    const d = await boot({ worker: (r) => (/Next/.test(r.text) ? honest(r) : writes(ADD)) }); review(d, gullible); const x = await submit(d, 'many', TWO); incomplete(d, x.s.featureId, x.st, 'FEATURE_PLAN_INCOMPLETE'); review(d, honestItems); const y = await submit(d, 'many-2', 'Next: create mul.js exporting mul(a, b).'); assert.equal(y.s.featureId, x.s.featureId); assert.equal(y.st.featurePhase, 'accepted', JSON.stringify(y.st.reason)); assert.equal(log(d, x.s.featureId, 'feature_completion_decided')[0].requested, false, 'autonomous: nobody finalized it'); assert.equal(y.st.completion.counts.verified, 3); await d.core.dispose()
    pass('9/10. a complete feature finishes autonomously in one submission (one review for all items) and across several, bound to plan and candidate in the ledger')
  }
  // ── uncertain classification: never complete by itself ──
  {
    const c = await boot(); review(c, (items, x) => items.map((i) => (/library is small/.test(i.text) ? { id: i.id, status: 'no-requirement' } : /still work/.test(i.text) ? { id: i.id, status: 'met', evidence: [{ check: 'unit' }] } : honestItems([i], x)[0])))
    const a = await submit(c, 'unc', 'Fix add.js so add(2, 3) returns 5. Ensure the existing callers still work. The library is small and has no dependencies.'); assert.equal(a.st.classification.certainty, 'uncertain'); incomplete(c, a.s.featureId, a.st, 'FEATURE_PLAN_UNRESOLVED'); assert.equal(a.st.completion.counts.verified, a.st.completion.counts.required, 'every item is verified; only the scope is unresolved')
    const f = await submit(c, 'unc-fin', 'Finalize the feature.'); assert.equal(f.st.featurePhase, 'accepted', JSON.stringify(f.st.reason)); await c.core.dispose()
    pass('an uncertain work unit never completes by itself: its scope stays explicitly unresolved until the user confirms it')
  }
  // ── 11. the final QA finds a defect ──
  {
    const c = await boot({ fake: { state: { hideFromTargeted: true } }, worker: defectWorker }); review(c, honestItems); const a = await submit(c, 'fq', OPEN); const fid = a.s.featureId; const b = await submit(c, 'fq-1', 'Next: create div.js exporting div(a, b).'); const id = b.st.completion.items.find((i) => /div\.js/.test(i.text)).id; const before = item(b.st, id).candidate.snapshotDigest; assert.equal(states(b.st)[id], 'verified')
    const f = await submit(c, 'fq-2', 'Finalize the feature.'); const v = c.shadow.view(fid); assert.equal(v.reopened, 1, 'the final QA found it'); assert.equal(v.repair.cycles.length, 1); assert.equal(f.st.featurePhase, 'accepted', JSON.stringify(f.st.reason)); assert.equal(fullFull(c, fid), 2, 'the repaired candidate gets its own Full Full'); assert.equal(log(c, fid, 'feature_completion_decided').length, 2, 'completion was decided again on the repaired candidate')
    assert.notEqual(item(f.st, id).candidate.snapshotDigest, before, 'the affected requirement was revalidated on the repaired candidate'); assert.equal(item(f.st, id).candidate.snapshotDigest, v.completed.headCandidate.snapshotDigest); const repairReview = reviews(c).find((r) => /NEXUS REPAIR TASK/.test(r)); assert.ok(asked(repairReview).includes(id), 'batched into the repair\'s own review'); await c.core.dispose()
    // the reviewer does not answer for the affected requirement: the repaired candidate is not complete, and the final QA is not started on it
    const d = await boot({ fake: { state: { hideFromTargeted: true } }, worker: defectWorker }); review(d, (items, x) => (/NEXUS REPAIR TASK|accepted candidate of a whole feature/.test(x.input) ? [] : honestItems(items, x))); const g = await submit(d, 'fq', OPEN); await submit(d, 'fq-1', 'Next: create div.js exporting div(a, b).'); const h = await submit(d, 'fq-2', 'Finalize the feature.'); assert.equal(h.st.featurePhase, 'open'); assert.equal(h.st.completion.code, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(fullFull(d, g.s.featureId), 1, 'no Full Full on an unverified repair'); assert.equal(h.st.decision, null); await d.core.dispose()
    pass('11. final QA finds a defect: reopened, repaired, the affected requirement revalidated in the repair\'s review, completion decided again and a new Full Full on the final candidate; unanswered, it stays incomplete')
  }
  // ── 12. restart during completion, assessment, final QA and repair (real SIGKILL) ──
  {
    for (const point of ['decided', 'final', 'repair', 'plan-assess:before-review', 'plan-assess:after-review']) {
      const left = crash(point); const c = await boot({ scratch: left.scratch, dirs: left.d, fakeDir: left.fakeDir, label: 'pl-r', worker: defectWorker }); review(c, honestItems); c.lifecycle.recoverAll(); await c.lifecycle.idle(); let st = await statusOf(c, left.fid)
      const n = log(c, left.fid, 'plan_version').length; assert.equal(n, point === 'repair' ? 2 : 1, point + ': each submission has one plan record')
      if (point === 'plan-assess:after-review') { incomplete(c, left.fid, st, 'FEATURE_PLAN_INCOMPLETE'); assert.equal(log(c, left.fid, 'plan_assessment_planned').length, 1, 'the empty answer it had already recorded stands; it is not asked again by a restart'); const f = await submit(c, 'crash-fin', 'Finalize the feature.'); st = f.st }
      assert.equal(st.featurePhase, 'accepted', point + ': ' + JSON.stringify([st.reason, st.completion.code])); assert.equal(fullFull(c, left.fid), point === 'repair' ? 2 : 1, point); assert.equal(new Set(st.completion.items.map((i) => i.state)).size, 1); await c.core.dispose()
      pass('12. SIGKILL at ' + point + ': the restarted Controller continues the same feature through the same gate; nothing is completed early or twice')
    }
    // a crash between recording the submission and its plan: rebuilt from the submission's own words, identically
    const c = await boot({ worker: () => writes(ADD) }); review(c, gullible); const a = await submit(c, 'rb', TWO); const rec = log(c, a.s.featureId, 'plan_version')[0]; const sub = log(c, a.s.featureId, 'submission_added')[0]; const { type, seq, prev, hash, at, v, featureId, ...body } = rec
    assert.deepEqual(Plan.nextVersion(Plan.empty(), { submissionId: sub.submissionId, prompt: TWO, scope: 'closed' }).record, body, 'the record is a pure function of the durable submission'); await c.core.dispose()
    pass('a plan record a crash prevented is rebuilt identically from the durable submission')
  }
  // ── batching, bounds, isolation of standalone units ──
  {
    const n = 13; const names = Array.from({ length: n }, (_, i) => 'f' + i + '.js'); const c = await boot({ worker: () => writes(ADD, ...names.map((f, i) => [f, 'exports.value' + i + ' = ' + i + '\n'])) }); review(c, honestItems)
    const a = await submit(c, 'big', 'Implement:\n' + names.map((f) => '- create ' + f + ' exporting a value').join('\n')); assert.equal(a.st.featurePhase, 'accepted', JSON.stringify(a.st.reason)); assert.equal(reviews(c).length, 2, n + ' items: the task review (10) and one batched assessment (3)'); assert.deepEqual(reviews(c).map((r) => asked(r).length), [10, 3]); await c.core.dispose()
    const d = await boot(); const big = await d.api.novaLifecycleStart(OWNER, { idempotencyKey: 'too-big', workspace: d.workspace, prompt: 'Do:\n' + Array.from({ length: 65 }, (_, i) => '- create g' + i + '.js').join('\n') }); assert.equal(big.ok, false); assert.equal(big.error.code, 'PLAN_TOO_LARGE', 'nothing is silently dropped from a plan'); assert.equal(d.b.state.calls.length, 0)
    const s = await submit(d, 'sa', 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.'); assert.equal(s.s.kind, 'standalone'); assert.equal(s.st.completion, null); assert.deepEqual(asked(reviews(d)[0]), []); assert.equal(log(d, s.s.featureId, 'plan_version').length, 0); assert.equal(s.st.phase, 'accepted'); await d.core.dispose()
    pass('batching: 13 items in two reviews; an oversized plan is refused before anything runs; a standalone unit has no plan and no assessment')
  }
  // ── extraction: nothing the user asked for is lost ──
  {
    const ids = (t) => Plan.extract(t).map((i) => i.kind[0] + ':' + i.text)
    assert.deepEqual(ids('Add a.js. The API returns 404 for unknown ids. The library is small.'), ['c:Add a.js.', 'c:The API returns 404 for unknown ids.', 'r:The library is small.'])
    const x = Plan.extract('Build:\n1. create a.js\n   - must reject null\n   - must be pure\n2. [ ] create b.js\n\nDo not touch c.js.\n- optional: add d.js'); assert.deepEqual(x.map((i) => [i.text, i.criteria, i.kind, i.required]), [['create a.js', ['must reject null', 'must be pure'], 'change', true], ['create b.js', [], 'change', true], ['optional: add d.js', [], 'change', false], ['Do not touch c.js.', [], 'invariant', true]])
    assert.deepEqual(Plan.artifactsOf('Use Node.js to create src/a.ts and fix b.py.'), ['src/a.ts', 'b.py']); assert.deepEqual(Plan.artifactsOf('do not create a.js'), [])
    assert.equal(Plan.extract('Finalize the feature.').length, 0); assert.equal(Plan.extract('Add x.js. Finalize the feature.').length, 1)
    assert.ok(Plan.extract('Add a.js:\n```\ncreate z.js\n```\nThen add b.js.').some((i) => /b\.js/.test(i.text)))
    pass('extraction: list items with acceptance criteria, sentences, specifications, negative requirements, explicit options; background is kept as one explicit item')
  }
  console.log('NexusNovaFeaturePlan: ' + passed + ' groups passed.')
}
if (process.argv[2] !== 'child') main().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

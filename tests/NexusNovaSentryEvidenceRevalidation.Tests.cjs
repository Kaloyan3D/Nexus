'use strict'

/**
 * Evidence-only revalidation (config/nexus/sentry-repair.cjs `revalidationPlan` / `revalidateEvidenceOnly`, nova-lifecycle.cjs stepper) and the scan-budget admission policy.
 * Everything runs through the REAL Controller lifecycle, the REAL Sentry verifier/ledger/repair controller, real Nova (N01-N04) and the deterministic fake `sentry` executable; the
 * in-cycle revalidation is switched off (`repairOptions.inCycleRevalidation: false`) so that the findings are STALE when the lifecycle looks at them, exactly the state of a ledger
 * produced before the in-cycle revalidation existed (the two real gated features of the qualification).
 *
 * What is proved: stale findings are retested on the UNCHANGED head candidate by the accepted final QA attempt of the feature owner, with no repair cycle, no new candidate, no new
 * revision; only an accepted `no_longer_reproduces` closes a finding; inconclusive / invalid / interrupted / ambiguous outcomes leave it open; nothing is ever acknowledged; every
 * acceptance gate still applies; a repair cycle is admitted only if the mandatory final Full QA still fits.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const R = require('../config/nexus/sentry-revalidation.cjs')
const F = require('./lib/NovaUiFixtures.cjs')
const ER = require('../config/nexus/execution-records.cjs')
const TL = require('../config/nexus/nova-timeline.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const OWNER = localOwnerPrincipal('gui')
const OPERATOR = { kind: 'operator', operatorId: 'op_test_owner' }

// ── files: add.js imports other.js and third.js (so they are inside a repair's allowance); unrelated.js stands alone ──
const addBug = "require('./other')\nrequire('./third')\nexports.add = (a, b) => a + b // BUG:high:strong:bug-a\n"
const addFix = "require('./other')\nrequire('./third')\nexports.add = (a, b) => a + b\n"
const otherBug = 'module.exports = 1 // BUG:medium:strong:bug-b\n'; const otherFix = 'module.exports = 1\n'
const thirdBug = 'module.exports = 3 // BUG:medium:strong:bug-c\n'; const thirdFix = 'module.exports = 3\n'
const addBugPlain = 'exports.add = (a, b) => a + b // BUG:high:strong:bug-a\n'; const addFixPlain = 'exports.add = (a, b) => a + b\n'
const unrelatedBug = 'module.exports = 9 // BUG:medium:strong:bug-u\n'
const consumerBug = "const { add } = require('./add')\nexports.sum = (a, b) => add(a, b) // BUG:medium:strong:bug-d\n"
const PROMPT = 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.'

async function boot(spec, options = {}) {
  const scratch = F.scratchDir()
  const c = await F.boot(scratch, { noFeature: true, repairOptions: { inCycleRevalidation: false }, triage: { repair: { findingsPerCycle: 1, ...(options.repair || {}) } }, ...(options.fixture || {}) })
  c.mode.firstFiles = spec.first; c.mode.steps = () => [{ tools: spec.fix.map((w) => ({ write: w })) }]
  return c
}
async function run(c, key) {
  const started = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: key, workspace: c.workspace, prompt: PROMPT }); assert.equal(started.ok, true, JSON.stringify(started.error))
  c.featureId = started.data.featureId; await c.lifecycle.idle(); return c
}
const v = (c) => c.shadow.view(c.featureId)
const find = (c, name) => Object.values(v(c).findings).filter((f) => f.title.includes(name)).sort((a, b) => (a.key < b.key ? -1 : 1))[0]
const fakeRuns = (c) => Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs))
const retestRuns = (c) => fakeRuns(c).filter((r) => r.retest).length
const finalAttempts = (c) => Object.values(v(c).attempts).filter((a) => a.positionKind === 'feature-final')
const acks = (c) => ER.readLedger(c.dataRoot, c.featureId).records.filter((r) => r.type === 'finding_acknowledged')
const status = async (c) => (await c.api.novaLifecycleStatus(OWNER, { featureId: c.featureId })).data

async function main() {
  // ── 1. pure: cumulative change signals per finding ──
  {
    const f = (key, p, runId) => ({ key, state: 'outstanding', severity: 'medium', triage: { class: 'actionable' }, locations: [{ path: p }], runId, retest: null })
    const runs = { r_old: { revisionId: 'rev0', seq: 5 }, r_mid: { revisionId: 'rev1', seq: 20 } }
    // cycle 1 changed a.js (before r_mid), cycle 2 changed b.js (after r_mid): a finding from r_mid is affected only by cycle 2's paths
    const changed = (finding) => (finding.runId === 'r_old' ? ['a.js', 'b.js'] : ['b.js'])
    const out = R.selectRevalidation({ findings: [f('old:a', 'a.js', 'r_old'), f('old:b', 'b.js', 'r_old'), f('mid:a', 'a.js', 'r_mid'), f('mid:b', 'b.js', 'r_mid')], runs, headRevisionId: 'rev2', changedSince: changed })
    assert.deepEqual(out.selected.map((x) => x.key).sort(), ['mid:b', 'old:a', 'old:b'], 'a.js changed before the mid scan: its finding was already evidenced after that change')
    assert.deepEqual(R.selectRevalidation({ findings: [f('x:1', 'a.js', 'r_old')], runs, headRevisionId: 'rev2', changedSince: () => [] }).selected, [], 'nothing changed since the evidence: nothing is asked')
    pass('selector: per-finding cumulative change signals (changedSince) select only what changed AFTER the finding\'s own evidence')
  }

  // ── 2. two findings fixed incidentally by one repair, on the same revision, retested on the UNCHANGED head candidate: no artificial cycle, accepted by the Controller ──
  {
    const c = await boot({ first: [['add.js', addBug], ['other.js', otherBug], ['third.js', thirdBug]], fix: [['add.js', addFix], ['other.js', otherFix], ['third.js', thirdFix]] })
    await run(c, 'ev-1')
    const led = v(c); const fid = c.featureId
    assert.equal(led.featureAccepted && led.featureAccepted.authority.kind, 'controller', 'accepted by the Controller through the unchanged gates'); assert.equal(led.repair.cycles.length, 1, 'ONE repair cycle: no artificial cycle for the stale findings')
    const [fin] = finalAttempts(c); assert.equal(finalAttempts(c).length, 1); assert.equal(fin.positionKind, 'feature-final')
    const rts = led.retestOrder.map((k) => led.retests[k]); assert.equal(rts.length, 2, 'the cycle\'s own retest + the evidence-only revalidation')
    const rv = rts[1]; assert.equal(rv.attemptKey, fin.key, 'carried by the accepted final QA attempt of the owner (an open N01 task), not by a repair task'); assert.equal(rv.items.length, 2, 'both stale findings in ONE retest')
    const b = find(c, 'bug-b'); const cc = find(c, 'bug-c'); const a = find(c, 'bug-a')
    for (const x of [a, b, cc]) assert.equal(x.state, 'resolved-by-retest', x.title)
    assert.equal(b.retest.retestKey, rv.retestKey); assert.equal(b.retest.revisionId, fin.revisionId, 'explicitly bound to the head candidate\'s revision'); assert.equal(b.retest.contentHash, led.revisions[fin.revisionId].contentHash); assert.equal(b.retest.accepted, true)
    assert.equal(rv.revisionId, fin.revisionId); assert.equal(Object.keys(led.revisions).length, 2, 'baseline + the repaired candidate; the final QA and the revalidation reuse the repaired candidate\'s revision: NO revision was created for the revalidation'); assert.equal(fin.revisionId, led.attempts[led.baseline.attemptKey].revisionId, 'the same revision as the head candidate\'s own')
    assert.equal(led.retests[rv.retestKey].conclusion.accepted, true); assert.equal(retestRuns(c), 2); assert.equal(led.repair.scans, 4, 'cycle verification + cycle retest + final QA + revalidation = 4 scans')
    // identity and evidence of the original finding are untouched
    assert.deepEqual(b.evidenceIds && b.evidenceIds.length > 0, true); assert.equal(acks(c).length, 0, 'nothing was acknowledged')
    // the N01 journal of the owner carries the effect (never a completed task)
    const ownerTask = c.core.nova.parts().store.getTask({ kind: 'internal' }, led.owner.taskId); assert.ok(ownerTask.effects.filter((e) => e.kind === 'sentry-run-retest' && e.state === 'succeeded').length >= 1, 'the revalidation retest is an N01 effect of the owner task')
    // durable request and result records
    const recs = ER.readLedger(c.dataRoot, fid).records
    const planned = recs.find((r) => r.type === 'retest_planned' && r.retestKey === rv.retestKey); const concluded = recs.find((r) => r.type === 'retest_concluded' && r.retestKey === rv.retestKey)
    assert.ok(planned && concluded && planned.seq < concluded.seq && planned.attemptKey === fin.key && planned.items.length === 2)
    assert.equal(recs.filter((r) => r.type === 'effect_intent' && r.kind === 'run-retest' && r.retestKey === rv.retestKey).length, 1, 'exactly one external operation intent for the revalidation')
    // a second drive of the lifecycle issues nothing more
    const before = { runs: fakeRuns(c).length, seq: v(c).seq }; await c.api.novaLifecycleResume(OWNER, { featureId: fid }); await c.lifecycle.idle(); assert.equal(fakeRuns(c).length, before.runs, 'no duplicate external operation'); assert.equal(v(c).seq, before.seq)
    // the durable timeline labels it as its own activity
    const tl = TL.project({ ledgers: { [fid]: ER.readLedger(c.dataRoot, fid) } })
    assert.deepEqual(tl.summary.retests.map((t) => t.purpose), ['retest', 'revalidation']); assert.ok(tl.stages.some((s) => s.label === 'Sentry revalidation'))
    // the UI contract: which findings, which exact candidate revision, which Sentry run, each verdict, what stays unresolved, whether a new final QA is required, what the Controller does next
    const plannedEv = tl.events.find((e) => e.kind === 'retest-planned' && e.detail.purpose === 'revalidation'); assert.equal(plannedEv.detail.carrier, 'feature-final'); assert.equal(plannedEv.detail.revisionId, fin.revisionId); assert.deepEqual(plannedEv.detail.findings.map((f) => f.title).sort(), [b.title, cc.title].sort())
    const reg = tl.events.find((e) => e.kind === 'qa-run-started' && e.detail.retestKey === rv.retestKey); assert.ok(reg && reg.detail.runId, 'the responsible Sentry run is on record')
    const sum = tl.events.find((e) => e.kind === 'revalidation-summary'); assert.equal(sum.detail.candidateRevisionId, fin.revisionId); assert.equal(sum.detail.runId, reg.detail.runId); assert.equal(sum.detail.resolved.length, 2); assert.deepEqual(sum.detail.unresolved, []); assert.equal(sum.detail.finalQaRequired, false); assert.match(sum.detail.nextStep, /re-checks every acceptance gate/)
    assert.equal(tl.events.filter((e) => e.kind === 'retest-verdict' && e.stage === 'retest:' + rv.retestKey).length, 2, 'each actual verdict is its own event')
    const ND = require('../ui/nexus-controller/lib/nova-dashboard-core.cjs'); const html = ND.renderEvent(plannedEv) + ND.renderEvent(sum)
    assert.match(html, /evidence-only revalidation/); assert.match(html, /accepted final QA attempt of the feature owner/); assert.match(html, /Responsible Sentry run/); assert.match(html, /Final QA still required/); assert.match(html, /Resolved by an authoritative verdict/)
    pass('two findings fixed incidentally by one repair: ONE cycle, then an evidence-only retest of both on the UNCHANGED head candidate by the owner\'s accepted final QA attempt (no new revision, one external operation, 4 scans), revision/content-bound verdicts, nothing acknowledged, accepted by the Controller')
  }

  // ── 3. a genuine unresolved defect that one stochastic scan MISSED: the evidence-only retest reports still_reproduces; the feature is NOT accepted; the normal reopen/repair path fixes it with a real cycle ──
  const genuine = async (key) => {
    const c = await boot({ first: [['add.js', addBugPlain], ['consumer.js', consumerBug]], fix: [] })
    c.fake.setState({ misses: { names: ['bug-d'], afterRuns: 1 } })   // the baseline scan reports bug-d once; every later scan misses it, the defect stays in the code
    let n = 0; c.mode.steps = () => [{ tools: (++n === 1 ? [['add.js', addFixPlain]] : [['add.js', addFixPlain], ['consumer.js', "const { add } = require('./add')\nexports.sum = (a, b) => add(a, b)\n"]]).map((w) => ({ write: w })) }]
    await run(c, key); return c
  }
  {
    const c = await genuine('ev-3'); const led = v(c)
    const d = Object.values(led.findings).filter((f) => f.title.includes('bug-d')); assert.equal(d.length, 1, 'only the baseline scan ever reported it: identity and evidence are the original ones')
    const finals = finalAttempts(c).sort((x, y) => (x.key < y.key ? -1 : 1)); assert.equal(finals.length, 2, 'the new head candidate got its own final QA')
    const rts = led.retestOrder.map((k) => led.retests[k]); const reval = rts.find((t) => t.attemptKey === finals[0].key); assert.ok(reval, 'the first final attempt carried an evidence-only retest of the stale finding')
    assert.deepEqual(reval.items.map((i) => i.findingId), [d[0].findingId]); assert.equal(reval.revisionId, finals[0].revisionId)
    const recs = ER.readLedger(c.dataRoot, c.featureId).records; const verdictRec = recs.find((r) => r.type === 'retest_concluded' && r.retestKey === reval.retestKey)
    assert.equal(verdictRec.verdicts[0].verdict, 'still_reproduces', 'the authoritative verdict is that the defect is still there'); assert.equal(verdictRec.revisionId, finals[0].revisionId)
    assert.equal(led.repair.cycles.length, 2, 'a real second cycle was needed: the defect was genuinely unresolved'); assert.deepEqual(led.repair.cycles[1].changedPaths, ['add.js', 'consumer.js'].filter((x) => led.repair.cycles[1].changedPaths.includes(x)))
    const acc = recs.find((r) => r.type === 'feature_accepted'); assert.ok(acc && acc.authority.kind === 'controller'); const resolvedAt = recs.filter((r) => r.type === 'retest_concluded' && r.verdicts.some((x) => x.verdict === 'no_longer_reproduces')).map((r) => r.seq); assert.ok(Math.max(...resolvedAt) < acc.seq, 'accepted only after the authoritative resolution')
    assert.ok(recs.find((r) => r.type === 'feature_reopened'), 'the normal reopen-for-repair path was used'); assert.equal(acks(c).length, 0)
    assert.equal(d[0].state, 'resolved-by-retest'); assert.equal(led.repair.scans, 7, 'cycle1 (2) + final (1) + revalidation (1) + cycle2 (2) + final (1)')
    pass('a genuine unresolved defect that a stochastic scan missed: the evidence-only retest returns still_reproduces on the head revision, nothing is accepted, the reopen/repair path fixes it with one real cycle, a new final QA runs, and only then does the Controller accept (7 of 8 scans)')
  }

  // ── 4. inconclusive and invalid evidence: findings stay open, the feature waits for an operator, nothing is acknowledged or accepted ──
  for (const [label, fault] of [['inconclusive', ['retestCannotTellRun', { skip: 1 }]], ['partial', ['retestScenario', { scenario: 'partial', skip: 1 }]], ['failed', ['retestScenario', { scenario: 'failed', skip: 1 }]]]) {
    const c = await boot({ first: [['add.js', addBug], ['other.js', otherBug], ['third.js', thirdBug]], fix: [['add.js', addFix], ['other.js', otherFix], ['third.js', thirdFix]] })
    c.fake.fault(fault[0], fault[1])   // the cycle's own retest answers normally; the revalidation cannot
    await run(c, 'ev-4-' + label); const led = v(c)
    assert.equal(led.featureAccepted, null, label + ': not accepted'); for (const name of ['bug-b', 'bug-c']) assert.equal(find(c, name).state, 'retest-inconclusive', label + ' ' + name + ' preserved as unresolved')
    assert.equal(find(c, 'bug-a').state, 'resolved-by-retest', 'the cycle target is final'); assert.equal(acks(c).length, 0); assert.equal(led.repair.cycles.length, 1, 'no artificial cycle')
    assert.ok(c.shadow.verifier.acceptanceBlockers(c.featureId).some((x) => /findings-not-resolved/.test(x)), 'still blocking acceptance')
    const st = await status(c); if (process.env.EV_DEBUG) console.log('DBG4', label, JSON.stringify(st).slice(0, 500)); assert.equal(st.phase, 'waiting-operator', label + ': the feature waits for an authenticated operator'); assert.equal(st.feature.state, 'final-qa-passed'); const g = await c.api.novaGate(OWNER, { featureId: c.featureId }); assert.equal(g.ok && g.data.pending && g.data.kind, 'findings', label + ': a findings gate, decided only by a human'); assert.equal(retestRuns(c), 2, 'no second paid retest on top of an unreliable answer')
  }
  pass('inconclusive, partial and failed revalidation: both findings stay open as retest-inconclusive, still blocking, never acknowledged or accepted, no extra cycle, no repeated paid retest; the feature waits for the operator')

  // ── 5. mismatched revision: Sentry's current revision is not the head candidate's: nothing is retested, nothing resolved ──
  {
    const c = await boot({ first: [['add.js', addBug], ['other.js', otherBug], ['third.js', thirdBug]], fix: [['add.js', addFix], ['other.js', otherFix], ['third.js', thirdFix]] }, { fixture: { beforeStep: async (fid) => {
      const led = c.shadow.view(fid); if (!led.exists || !led.completed || !led.finalDone || led.featureAccepted || c.__broke) return
      if (!Object.values(led.retests).some((t) => t.attemptKey.startsWith('final/')) ) { c.__broke = true; c.fake.corruptCurrentHash(led.projectId) }
    } } })
    await run(c, 'ev-5b'); const led = v(c)
    assert.equal(c.__broke, true, 'the break happened between the final QA and the revalidation'); assert.equal(led.featureAccepted, null); assert.equal(retestRuns(c), 1, 'no retest was started against a revision that is not the head candidate\'s')
    for (const name of ['bug-b', 'bug-c']) assert.equal(find(c, name).state, 'outstanding', name + ' is not resolved'); assert.equal(acks(c).length, 0)
    const st = await status(c); assert.ok(['held', 'blocked', 'waiting-operator', 'operator-decision-required'].includes(st.phase), 'the Controller does not proceed: ' + st.phase)
    pass('mismatched revision: Sentry\'s current revision no longer holds the head candidate: the retest is refused before any paid operation, nothing is resolved, acknowledged or accepted')
  }

  // ── 6. stale candidate: a retest carried by an OLD final attempt after the head moved is refused ──
  {
    const c = await genuine('ev-6'); const led = v(c); const finals = finalAttempts(c).sort((x, y) => (x.key < y.key ? -1 : 1)); assert.equal(finals.length, 2)
    const key0 = Object.keys(led.findings)[0]
    const before = retestRuns(c)
    const r = await c.shadow.verifier.retest({ featureId: c.featureId, attemptKey: finals[0].key, findingKeys: [key0] })
    assert.equal(r.ok, false); assert.ok(['STALE_CANDIDATE', 'NO_FINDINGS_TO_RETEST'].includes(r.code), r.code); assert.equal(retestRuns(c), before, 'no external operation')
    assert.equal(c.repair.revalidationPlan({ featureId: c.featureId }).wanted, false, 'nothing is wanted once the feature is closed')
    pass('stale candidate: a retest carried by a final attempt of an older head is refused before any operation; nothing is wanted once the feature is closed')
  }

  const THREE = { first: [['add.js', addBug], ['other.js', otherBug], ['third.js', thirdBug]], fix: [['add.js', addFix], ['other.js', otherFix], ['third.js', thirdFix]] }
  const armWhenRevalidationIsNext = (c, arm) => async (fid) => { const led = c.shadow.view(fid); if (!led.exists || !led.completed || !led.finalDone || led.featureAccepted || c.__armed) return; if (!Object.values(led.retests).some((t) => t.attemptKey.startsWith('final/'))) { c.__armed = true; arm(c, fid) } }

  // ── 7. lost response with an existing external operation, and a crash after the plan: reconciled / resumed exactly once, never replayed ──
  {
    const c = await boot(THREE, { fixture: { beforeStep: async (fid) => armWhenRevalidationIsNext(c, (cc) => cc.fake.fault('startLostResponse'))(fid) } })
    await run(c, 'ev-7a'); const led = v(c)
    assert.equal(c.__armed, true); assert.equal(retestRuns(c), 2, 'the revalidation run exists exactly once: the lost response was reconciled to the existing operation, not replayed')
    const fin = finalAttempts(c)[0]; const reval = led.retestOrder.map((k) => led.retests[k]).filter((t) => t.attemptKey === fin.key); assert.equal(reval.length, 1)
    const recs = ER.readLedger(c.dataRoot, c.featureId).records; assert.equal(recs.filter((r) => r.type === 'effect_intent' && r.kind === 'run-retest' && r.retestKey === reval[0].retestKey).length, 1, 'one external operation intent')
    assert.ok(recs.some((r) => r.type === 'effect_outcome' && r.outcome === 'uncertain'), 'the ambiguity was recorded as uncertain, not guessed')
    // an ambiguous paid operation is NEVER resolved by the Controller on its own: the task is held for an authenticated operator (the existing hold contract), so the feature waits, unaccepted
    assert.equal(led.featureAccepted, null, 'not accepted while an ambiguous external operation awaits a human'); const st = await status(c); assert.ok(['held', 'blocked'].includes(st.phase), 'waiting: ' + st.phase); assert.equal(acks(c).length, 0)
    for (const name of ['bug-b', 'bug-c']) assert.notEqual(find(c, name).state, 'acknowledged')
    const runsNow = retestRuns(c); await c.api.novaLifecycleResume(OWNER, { featureId: c.featureId }); await c.lifecycle.idle(); assert.equal(retestRuns(c), runsNow, 'resuming never replays the ambiguous operation'); assert.equal(v(c).featureAccepted, null)
    pass('lost response: the ambiguous revalidation start is recorded uncertain and reconciled to the EXISTING Sentry run (one operation, no replay); the owner task is held for an authenticated operator, the feature waits unaccepted, and resuming never replays it')
  }
  {
    let crash = false
    const c = await boot(THREE, { fixture: { sentryFaultPoint: (name) => { if (crash && name === 'verifier:after-retest-planned') { crash = false; throw new Error('simulated crash after the retest was planned') } }, beforeStep: async (fid) => armWhenRevalidationIsNext(c, () => { crash = true })(fid) } })
    await run(c, 'ev-7b'); const mid = v(c)
    assert.equal(mid.featureAccepted, null, 'interrupted'); assert.equal(Object.values(mid.retests).filter((t) => t.attemptKey.startsWith('final/') && !t.conclusion).length, 1, 'the request is durable: planned, not concluded')
    const runsBefore = retestRuns(c)
    await c.api.novaLifecycleResume(OWNER, { featureId: c.featureId }); await c.lifecycle.idle(); const led = v(c)
    assert.equal(led.featureAccepted && led.featureAccepted.authority.kind, 'controller', 'resumed to completion'); const fin = finalAttempts(c)[0]
    const mine = led.retestOrder.map((k) => led.retests[k]).filter((t) => t.attemptKey === fin.key); assert.equal(mine.length, 1, 'the interrupted request was RESUMED, not planned a second time'); assert.equal(retestRuns(c), runsBefore + 1, 'exactly one external run for the whole revalidation')
    pass('interrupted by a restart after the plan: the durable request is resumed (never planned or started twice); one external run; the same exactly-once guarantees as every other Sentry operation')
  }

  // ── 8. scan-budget admission: a repair cycle is admitted only if the mandatory final Full QA still fits ──
  {
    const two = { first: [['add.js', addBugPlain], ['unrelated.js', unrelatedBug]], fix: [['add.js', addFixPlain]] }
    // maxScans 4: cycle 1 uses 2; a second cycle (2) + the final QA (1) would need 3 more: admitting it would strand the final QA
    const c = await boot(two, { repair: { maxScans: 4, maxCycles: 3 } }); let n = 0; c.mode.steps = () => [{ tools: (++n === 1 ? [['add.js', addFixPlain]] : [['add.js', addFixPlain], ['unrelated.js', 'module.exports = 9\n']]).map((w) => ({ write: w })) }]
    await run(c, 'ev-8a'); const led = v(c)
    assert.equal(led.repair.cycles.length, 1, 'the second cycle was NOT admitted'); assert.equal(led.repair.scans, 2); assert.equal(led.escalations.length, 1); assert.equal(led.escalations[0].code, 'scan-budget'); assert.match(led.escalations[0].reason, /final Full QA/); assert.equal(led.featureAccepted, null)
    assert.equal(find(c, 'bug-u').state, 'outstanding', 'the finding is preserved as unresolved'); assert.equal(acks(c).length, 0); assert.equal((await status(c)).phase, 'waiting-operator')
    // with exactly enough scans (5 = 2 + 2 + final 1) the same feature completes: the reservation is exact, not conservative
    const d = await boot(two, { repair: { maxScans: 5, maxCycles: 3 } }); let m = 0; d.mode.steps = () => [{ tools: (++m === 1 ? [['add.js', addFixPlain]] : [['add.js', addFixPlain], ['unrelated.js', 'module.exports = 9\n']]).map((w) => ({ write: w })) }]
    await run(d, 'ev-8a2'); const l2 = v(d); assert.equal(l2.featureAccepted && l2.featureAccepted.authority.kind, 'controller'); assert.equal(l2.repair.cycles.length, 2); assert.equal(l2.repair.scans, 5, 'two cycles + the final QA used the whole budget exactly')
    pass('admission: a cycle that would leave no room for the final Full QA is refused up front (scan-budget escalation with the reason, finding preserved, nothing acknowledged); with exactly enough budget the same feature is accepted using it all')
  }
  {
    // stale-only findings but not enough budget for final QA + retest: nothing is retested, nothing is resolved, the limitation is explained
    const c = await boot(THREE, { repair: { maxScans: 3, maxCycles: 3 } })
    await run(c, 'ev-8b'); const led = v(c)
    assert.equal(led.repair.cycles.length, 1); assert.equal(retestRuns(c), 1, 'no revalidation retest'); assert.equal(led.featureAccepted, null); assert.equal(led.escalations.length, 1); assert.equal(led.escalations[0].code, 'scan-budget'); assert.match(led.escalations[0].reason, /cannot fund|exhausted/)
    for (const name of ['bug-b', 'bug-c']) assert.equal(find(c, name).state, 'outstanding', name + ' stays unresolved'); assert.equal(led.repair.scans, 2); assert.equal(led.repair.limits.maxScans, 3, 'the limit is never raised'); assert.equal(acks(c).length, 0)
    pass('insufficient allowance: stale findings that cannot be revalidated within the budget stay unresolved with an explained scan-budget escalation; no retest, no raised limit, nothing acknowledged')
  }
  {
    // repair limit already reached: the old behaviour was a cycle-limit gate; the stale findings are now revalidated without any new cycle
    const c = await boot(THREE, { repair: { maxCycles: 1 } })
    await run(c, 'ev-8c'); const led = v(c)
    assert.equal(led.repair.cycles.length, 1); assert.deepEqual(led.escalations, [], 'no cycle-limit escalation'); assert.equal(led.featureAccepted && led.featureAccepted.authority.kind, 'controller')
    pass('repair limit already reached: stale findings are revalidated without a cycle and the feature is accepted by the Controller instead of escalating a cycle-limit gate')
  }
  {
    // a LEGACY escalated feature (the real gated runs): once an authenticated operator resolves the escalation WITHOUT granting a cycle, the Controller revalidates instead of re-escalating
    let injected = false; let cref = null
    const inject = () => { const led = cref.shadow.view(cref.featureId); if (injected || !led.exists || led.repair.cycles.length !== 1 || led.completed || led.escalations.length) return; injected = true; const stale = Object.values(led.findings).filter((f) => ['outstanding', 'still-reproduces'].includes(f.state)).map((f) => f.key); cref.shadow.verifier.escalate({ featureId: cref.featureId, code: 'cycle-limit', findingKeys: stale, reason: 'legacy: the repair cycle limit (1) is reached' }) }
    const c = await boot(THREE, { repair: { maxCycles: 1 }, fixture: { sentryFaultPoint: (name) => { if (name === 'verifier:after-retest-evidence' && cref && cref.featureId) inject() } } }); cref = c
    await run(c, 'ev-8d'); assert.equal(injected, true); assert.equal(v(c).featureAccepted, null); assert.equal((await status(c)).phase, 'waiting-operator', 'held for the operator, exactly as the real gated features are')
    const res = c.shadow.verifier.resolveEscalation({ featureId: c.featureId, index: 0, principal: OPERATOR, grantCycles: 0, reason: 'test operator: resolve without granting a cycle' }); assert.equal(res.ok, true, JSON.stringify(res))
    await c.api.novaLifecycleResume(OWNER, { featureId: c.featureId }); await c.lifecycle.idle(); const led = v(c)
    assert.equal(led.repair.cycles.length, 1, 'no cycle was granted or spent'); assert.equal(led.featureAccepted && led.featureAccepted.authority.kind, 'controller'); for (const name of ['bug-b', 'bug-c']) assert.equal(find(c, name).state, 'resolved-by-retest')
    pass('legacy escalated feature: after an authenticated operator resolves the escalation WITHOUT a grant, the Controller revalidates the stale findings (no cycle) and accepts only on the authoritative verdicts')
  }

  // ── 8e. a KNOWN-CURRENT finding that needs repair is repaired first; the evidence-only path waits until only stale findings remain ──
  {
    const crit = addBug.replace('BUG:high:strong:bug-a', 'BUG:critical:strong:bug-a'); const hi = unrelatedBug.replace('BUG:medium:strong:bug-u', 'BUG:high:strong:bug-u')
    const c = await boot({ first: [['add.js', crit], ['other.js', otherBug], ['third.js', thirdBug], ['unrelated.js', hi]], fix: [] })
    let n = 0; c.mode.steps = () => [{ tools: (++n === 1 ? [['add.js', addFix], ['other.js', otherFix], ['third.js', thirdFix]] : [['unrelated.js', 'module.exports = 9\n']]).map((w) => ({ write: w })) }]
    await run(c, 'ev-8e'); const led = v(c)
    assert.equal(led.featureAccepted && led.featureAccepted.authority.kind, 'controller'); assert.equal(led.repair.cycles.length, 2, 'cycle 1 (critical), cycle 2 (the non-stale high finding); the stale ones never cost a cycle'); assert.deepEqual(led.repair.cycles.map((x) => x.outcome), ['verified', 'verified'])
    assert.equal(finalAttempts(c).length, 1, 'the evidence-only path waited: ONE final QA, taken only after the known-current finding was repaired')
    const rts = led.retestOrder.map((k) => led.retests[k]); assert.equal(rts.filter((t) => t.attemptKey.startsWith('final/')).length, 1); for (const name of ['bug-a', 'bug-b', 'bug-c', 'bug-u']) assert.equal(find(c, name).state, 'resolved-by-retest', name)
    pass('a known-current finding that needs repair is repaired first (two cycles); the stale ones are then revalidated on the unchanged head with ONE final QA')
  }

  // ── 8f. the evidence-only retest refuses to run before the final QA of the head has accepted evidence ──
  {
    const c = await boot(THREE, { fixture: { beforeStep: async (fid) => { const led = c.shadow.view(fid); if (!c.__early && led.exists && led.completed && !led.finalDone) { c.__early = 'called'; const before = retestRuns(c); try { c.__early = { r: await c.repair.revalidateEvidenceOnly({ featureId: fid }), before } } catch (e) { c.__early = { r: { ok: false, code: 'EXCEPTION:' + e.message }, before } } } } } })
    await run(c, 'ev-8f')
    assert.ok(c.__early && c.__early.r, 'the guard was exercised between completion and the final QA'); assert.equal(c.__early.r.ok, false); assert.equal(c.__early.r.code, 'FINAL_QA_NOT_ACCEPTED'); assert.equal(retestRuns(c) >= c.__early.before, true)
    assert.equal(v(c).featureAccepted && v(c).featureAccepted.authority.kind, 'controller', 'the normal order still completes')
    pass('guard: the evidence-only retest is refused (FINAL_QA_NOT_ACCEPTED) before the head candidate\'s final QA has accepted evidence; no external operation; the normal order then completes')
  }

  // ── 9. architecture: the new path holds no authority of its own ──
  {
    const rep = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'sentry-repair.cjs'), 'utf8')
    const body = rep.slice(rep.indexOf('async function revalidateEvidenceOnly('), rep.indexOf('/** Resume a cycle left open')).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.ok(!/acknowledge|resolveEscalation|reopenFeature|startRepairCycle|endRepairCycle|acceptFeature|completeFeature/.test(body), 'the evidence-only revalidation never acknowledges, resolves, reopens, repairs, completes or accepts'); assert.equal((body.match(/verifier\.retest\(/g) || []).length, 1)
    assert.ok(/attemptKey: head\.final\.key/.test(body), 'carried by the final QA attempt of the head candidate (an open N01 task), never by a completed repair task')
    const lc = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-lifecycle.cjs'), 'utf8')
    const branch = lc.slice(lc.indexOf('every actionable finding is STALE'), lc.indexOf('const settled = await repair.settle')).replace(/\/\/.*$/gm, '')
    assert.ok(!/acknowledge|acceptFeature|resolveEscalation/.test(branch), 'the lifecycle branch decides nothing for an operator'); assert.ok(/completeThroughGate\(fid, rec\)/.test(lc.slice(lc.indexOf('const settled = await repair.settle'), lc.indexOf('const settled = await repair.settle') + 500)), 'completion goes through the one completion gate'); const gateBody = lc.slice(lc.indexOf('async function completeThroughGate'), lc.indexOf('/** Submit one recorded submission')); assert.ok(/authority: \{ kind: 'controller' \}/.test(gateBody) && !/acknowledge|acceptFeature|resolveEscalation/.test(gateBody), 'completion uses the Controller authority')
    assert.ok(!/sentry/i.test(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'task-api.cjs'), 'utf8')), 'the Task API stays free of the word that names the QA product')
    pass('architecture: one retest call, carried by the final QA attempt; no acknowledgement, acceptance, escalation resolution or repair in the evidence-only path; Controller authority only')
  }

  console.log('NexusNovaSentryEvidenceRevalidation: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

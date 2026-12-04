'use strict'

/**
 * Scan-budget invariants of the Controller lifecycle, checked over a grid of (maxScans x maxCycles x revalidation mode x scenario) with the REAL lifecycle, the REAL repair controller and
 * verifier and the deterministic fake Sentry:
 *   I1 the ledger never exceeds `maxScans` (and the Controller never asks it to: no LEDGER_REFUSED anywhere);
 *   I2 the mandatory final Full QA ALWAYS keeps its reserved capacity: when the feature is completed, the scans spent before the completion leave at least one scan, and the final QA concludes;
 *   I3 the work is bounded: total external runs <= maxScans + 1 (the one baseline scan precedes the repair budget), cycles <= maxCycles, and every run ends (escalation or acceptance), including
 *      the pathological case where a finding is never fixed and revalidation keeps asking;
 *   I4 an escalation caused by the budget says so, with the numbers; nothing is ever acknowledged.
 */

const assert = require('node:assert/strict')
const F = require('./lib/NovaUiFixtures.cjs')
const ER = require('../config/nexus/execution-records.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

const OWNER = localOwnerPrincipal('gui')
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const addBug = "require('./other')\nrequire('./third')\nexports.add = (a, b) => a + b // BUG:high:strong:bug-a\n"; const addFix = "require('./other')\nrequire('./third')\nexports.add = (a, b) => a + b\n"
const otherBug = 'module.exports = 1 // BUG:medium:strong:bug-b\n'; const otherFix = 'module.exports = 1\n'; const thirdBug = 'module.exports = 3 // BUG:medium:strong:bug-c\n'; const thirdFix = 'module.exports = 3\n'
const plainBug = 'exports.add = (a, b) => a + b // BUG:high:strong:bug-a\n'; const plainFix = 'exports.add = (a, b) => a + b\n'
const unrelatedBug = 'module.exports = 9 // BUG:medium:strong:bug-u\n'; const consumerBug = "const { add } = require('./add')\nexports.sum = (a, b) => add(a, b) // BUG:medium:strong:bug-d\n"
const SCENARIOS = {
  incidental: { first: [['add.js', addBug], ['other.js', otherBug], ['third.js', thirdBug]], fix: () => [['add.js', addFix], ['other.js', otherFix], ['third.js', thirdFix]] },
  independent: { first: [['add.js', plainBug], ['unrelated.js', unrelatedBug]], fix: (n) => (n === 1 ? [['add.js', plainFix]] : [['add.js', plainFix], ['unrelated.js', 'module.exports = 9\n']]) },
  // a defect that is NEVER repaired (the worker only ever fixes add.js) and that later scans miss: stale -> evidence-only retest says still_reproduces -> reopen -> ... until the limits stop it
  neverFixed: { first: [['add.js', plainBug], ['consumer.js', consumerBug]], fix: () => [['add.js', plainFix]], misses: true },
}

async function cell(scn, { maxScans, maxCycles, inCycle }) {
  const S = SCENARIOS[scn]
  const c = await F.boot(F.scratchDir(), { noFeature: true, repairOptions: { inCycleRevalidation: inCycle }, triage: { repair: { findingsPerCycle: 1, maxScans, maxCycles } } })
  c.mode.firstFiles = S.first; let n = 0; c.mode.steps = () => [{ tools: S.fix(++n).map((w) => ({ write: w })) }]
  if (S.misses) c.fake.setState({ misses: { names: ['bug-d'], afterRuns: 1 } })
  const started = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'inv-' + scn + maxScans + maxCycles + inCycle, workspace: c.workspace, prompt: 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' })
  const fid = started.data.featureId; await c.lifecycle.idle()
  const v = c.shadow.view(fid); const st = (await c.api.novaLifecycleStatus(OWNER, { featureId: fid })).data
  const recs = ER.readLedger(c.dataRoot, fid).records; const runs = Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs)).length
  // scans counted after the first repair cycle began (the ledger's own rule), and those spent before the completion record
  let counting = false; let scansBeforeCompletion = null; let scans = 0
  for (const r of recs) { if (r.type === 'repair_cycle_started') counting = true; if (r.type === 'feature_completed' && scansBeforeCompletion === null) scansBeforeCompletion = scans; if (counting && (r.type === 'run_registered' || r.type === 'retest_run_registered')) scans += 1 }
  const out = { scn, maxScans, maxCycles, inCycle, phase: st.phase, code: st.reason && st.reason.code, scans: v.repair.scans, cycles: v.repair.cycles.length, runs, accepted: Boolean(v.featureAccepted), completed: Boolean(v.completed), finalDone: v.finalDone, esc: v.escalations.map((e) => e.code + ':' + e.reason), scansBeforeCompletion, limits: v.repair.limits, acks: recs.filter((r) => r.type === 'finding_acknowledged').length, fid, finals: Object.values(v.attempts).filter((a) => a.positionKind === 'feature-final').length }
  await c.core.dispose(); return out
}
const check = (o) => {
  const tag = JSON.stringify({ scn: o.scn, maxScans: o.maxScans, maxCycles: o.maxCycles, inCycle: o.inCycle, phase: o.phase })
  if (o.limits) { assert.ok(o.scans <= o.limits.maxScans, 'I1 scans within the budget ' + tag); assert.ok(o.cycles <= o.limits.maxCycles, 'I3 cycles within the limit ' + tag) }
  assert.notEqual(o.code, 'LEDGER_REFUSED', 'I1 the Controller never asks the ledger to exceed the budget ' + tag)
  if (o.completed) { assert.ok(o.scansBeforeCompletion <= o.maxScans - 1, 'I2 the final QA kept its reserved scan at completion ' + tag + ' used ' + o.scansBeforeCompletion); assert.ok(o.finalDone, 'I2 the final QA concluded ' + tag) }
  assert.ok(o.runs <= o.maxScans + 1, 'I3 total external runs bounded by maxScans + 1 ' + tag + ' runs ' + o.runs); assert.ok(['accepted', 'waiting-operator', 'finished-open'].includes(o.phase), 'I3 every run ends in acceptance, an operator gate or finished with open issues at the limits (repair.onLimit) ' + tag)
  assert.equal(o.acks, 0, 'I4 nothing is acknowledged ' + tag); for (const e of o.esc) if (/^scan-budget:/.test(e)) assert.match(e, /\d+ used|exhausted|remain/, 'I4 a budget escalation states the numbers ' + tag)
  assert.ok(o.finals <= o.cycles + 1, 'I3 at most one final QA per head ' + tag)
}

async function main() {
  const results = []
  // ── grid: the real default mode (in-cycle revalidation on) over budgets and cycle limits ──
  for (const maxScans of [3, 5, 7, 10]) for (const maxCycles of [1, 3]) results.push(await cell('incidental', { maxScans, maxCycles, inCycle: true }))
  for (const maxScans of [3, 5, 10]) results.push(await cell('incidental', { maxScans, maxCycles: 2, inCycle: false }))   // legacy-like: stale findings reach the evidence-only path
  for (const maxScans of [4, 5, 6, 10]) results.push(await cell('independent', { maxScans, maxCycles: 3, inCycle: true }))
  for (const o of results) check(o)
  // the table is part of the evidence
  console.log('scenario | maxScans | maxCycles | in-cycle | phase | scans | cycles | runs | finals | escalation')
  for (const o of results) console.log([o.scn, o.maxScans, o.maxCycles, o.inCycle, o.phase, o.scans, o.cycles, o.runs, o.finals, o.esc.join(';').slice(0, 60) || '-'].join(' | '))
  pass('grid of ' + results.length + ' lifecycles: the ledger budget is never exceeded and the Controller never asks for more than it allows, the final Full QA keeps its reserved scan whenever a feature completes and always concludes, total runs stay <= maxScans + 1, every run ends in acceptance, an operator gate or finished with open issues at the limits, nothing is acknowledged, budget escalations state their numbers')

  // ── a stricter reading of the reserve: at the smallest admitting budget exactly one scan is left for the final QA ──
  {
    const o = await cell('incidental', { maxScans: 3, maxCycles: 3, inCycle: true }); check(o)
    assert.equal(o.accepted, false); assert.ok(o.scans <= 2, 'with maxScans 3 only the cycle (2) was spent before the final QA')
    const exact = results.find((x) => x.scn === 'independent' && x.maxScans === 5); assert.equal(exact.accepted, true); assert.equal(exact.scans, 5, 'two cycles + the final QA use a budget of 5 exactly')
    pass('reserve: the smallest admitting budget leaves exactly the final QA\'s scan; a budget of 5 funds two cycles and the final QA to the last scan')
  }

  // ── a revalidation can never make a run unbounded: a defect that is never fixed ends at an operator gate within the limits ──
  {
    for (const [maxScans, maxCycles] of [[10, 3], [30, 3]]) {
      const o = await cell('neverFixed', { maxScans, maxCycles, inCycle: true }); check(o)
      assert.equal(o.accepted, false, 'a never-fixed defect is never accepted'); assert.equal(o.phase, 'finished-open', 'default repair.onLimit = finish-open'); assert.ok(o.cycles <= maxCycles); assert.ok(o.finals <= maxCycles + 1)
      assert.ok(o.scans <= 3 * maxCycles + 2, 'bounded by the structure of the loop, not only by the budget: ' + o.scans)
    }
    pass('unbounded work is impossible: a defect that is never fixed and that later scans miss ends finished with open issues (default repair.onLimit), within the cycle limit, with at most one final QA per head and scans bounded by the loop\'s structure even with a budget of 30')
  }

  console.log('NexusNovaScanBudgetInvariants: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

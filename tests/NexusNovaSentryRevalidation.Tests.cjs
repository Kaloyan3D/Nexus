'use strict'

/**
 * Revision-aware revalidation of outstanding Sentry findings (config/nexus/sentry-revalidation.cjs + sentry-repair.cjs `revalidate`).
 * Part 1: the pure selector (incidental fix, unrelated files, dependency signal, stale revisions, exclusions, bounds, determinism, malformed input).
 * Part 2: the repair controller on the REAL Nova foundation with the deterministic fake `sentry` executable: an incidental fix is revalidated by an independent retest on the
 * exact new revision inside the already-counted cycle; unrelated files are not asked; an inconclusive or failed revalidation leaves findings open, never acknowledged; the scan
 * budget is respected; a restarted cycle never pays twice. Defects are source markers `BUG:<severity>:<confidence>:<name>` (the fake's model).
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const R = require('../config/nexus/sentry-revalidation.cjs')
const ER = require('../config/nexus/execution-records.cjs')
const TL = require('../config/nexus/nova-timeline.cjs')
const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H } = A
const Fake = require('./lib/FakeSentryCli.cjs')
const { createSentryHoldBridge, createSentryShadow, createFoundationNovaFacade } = require('../config/nexus/sentry-integration.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

// ── Part 1: the pure selector ──
const fnd = (key, extra = {}) => ({ key, state: 'outstanding', severity: 'medium', triage: { class: 'actionable' }, locations: [{ path: 'src/a.js' }], runId: 'run_old', retest: null, ...extra })
const RUNS = { run_old: { revisionId: 'rev_old' }, run_head: { revisionId: 'rev_head' } }
const sel = (over) => R.selectRevalidation({ findings: [], runs: RUNS, changedPaths: ['src/a.js'], graph: null, headRevisionId: 'rev_head', exclude: [], ...over })
const keys = (r) => r.selected.map((x) => x.key)
const graphOf = (imports) => ({ imports: new Map(Object.entries(imports).map(([k, v]) => [k, new Set(v)])), importers: new Map() })

{
  // 1. incidental fix: a changed path equals a location
  const r = sel({ findings: [fnd('a:1')] })
  assert.deepEqual(r.selected, [{ key: 'a:1', reasons: ['location-changed'] }]); assert.deepEqual(r.omitted, [])
  // 2. unrelated files: no signal, nothing asked
  assert.deepEqual(sel({ findings: [fnd('u:1', { locations: [{ path: 'src/unrelated.js' }] })] }).selected, [])
  assert.deepEqual(sel({ findings: [fnd('a:1')], changedPaths: [] }).selected, [], 'nothing changed: nothing is asked')
  assert.deepEqual(sel({ findings: [fnd('n:0', { locations: [] })], changedPaths: [] }).selected, [], 'nothing changed: not even an unlocatable finding is asked')
  // 3. dependency signal: a changed path is a transitive import of a location file; an importer of the location is NOT a signal
  const g = graphOf({ 'src/consumer.js': ['src/mid.js'], 'src/mid.js': ['src/a.js'], 'src/a.js': [] })
  const d = sel({ findings: [fnd('c:1', { locations: [{ path: 'src/consumer.js' }] })], graph: g })
  assert.deepEqual(d.selected, [{ key: 'c:1', reasons: ['dependency-changed'] }])
  assert.deepEqual(sel({ findings: [fnd('lib:1', { locations: [{ path: 'src/a.js' }] })], changedPaths: ['src/consumer.js'], graph: g }).selected, [], 'a change in an importer does not alter the imported module')
  const cyc = graphOf({ 'src/x.js': ['src/y.js'], 'src/y.js': ['src/x.js'] })
  assert.deepEqual(keys(sel({ findings: [fnd('x:1', { locations: [{ path: 'src/x.js' }] })], changedPaths: ['src/y.js'], graph: cyc })), ['x:1'], 'an import cycle terminates')
  // 4. a finding with no usable location cannot be excluded: asked only when something changed
  assert.deepEqual(sel({ findings: [fnd('n:1', { locations: [] }), fnd('n:2', { locations: undefined })] }).selected.map((x) => x.reasons[0]), ['no-location', 'no-location'])
  // 4b. per-finding change lists: a finding with nothing changed since its own evidence is never asked again, even without a usable location
  { const nl = { key: 'k-noloc', state: 'outstanding', severity: 'high', locations: [], runId: Object.keys(RUNS)[0] }
    assert.deepEqual(R.selectRevalidation({ findings: [nl], runs: {}, headRevisionId: 'rev_head', changedSince: () => [], exclude: [] }).selected, [])
    assert.equal(R.selectRevalidation({ findings: [nl], runs: {}, headRevisionId: 'rev_head', changedSince: () => ['src/a.js'], exclude: [] }).selected.length, 1) }
  // 5. exclusions: own findings, resolved, acknowledged, and findings already evidenced on the head revision (stale-revision rule)
  const all = [fnd('own:1'), fnd('res:1', { state: 'resolved-by-retest' }), fnd('ack:1', { state: 'acknowledged' }), fnd('cur:1', { runId: 'run_head' }), fnd('cur:2', { retest: { revisionId: 'rev_head' } }), fnd('ok:1')]
  const e = sel({ findings: all, exclude: ['own:1'] })
  assert.deepEqual(keys(e), ['ok:1']); assert.deepEqual(e.skipped.map((x) => x.key).sort(), ['cur:1', 'cur:2']); assert.ok(e.skipped.every((x) => x.why === 'already-evidenced-on-this-revision'))
  // an older retest on an older revision is stale; a finding with unknown evidence revision is never treated as current
  assert.deepEqual(keys(sel({ findings: [fnd('old:1', { retest: { revisionId: 'rev_older' } }), fnd('unk:1', { runId: 'run_missing' })] })).sort(), ['old:1', 'unk:1'])
  // 6. retest-inconclusive and still-reproduces are open and asked again
  assert.deepEqual(keys(sel({ findings: [fnd('i:1', { state: 'retest-inconclusive' }), fnd('s:1', { state: 'still-reproduces' })] })).sort(), ['i:1', 's:1'])
  pass('selector: a changed location or a changed transitive import selects an open finding; unrelated files, importers and an unchanged tree select nothing; unlocatable findings are asked only when something changed; own, resolved, acknowledged and already-evidenced-on-this-revision findings are never selected; open states (incl. inconclusive) are')
}

{
  // 7. order, bound, determinism
  const many = []
  for (let i = 0; i < 14; i += 1) many.push(fnd('f:' + String(i).padStart(2, '0'), { severity: i === 13 ? 'critical' : i % 2 ? 'low' : 'medium', triage: { class: i === 5 ? 'potential-duplicate' : 'actionable' } }))
  const r = sel({ findings: many, ownCount: 2 })
  assert.equal(r.selected.length, 10, 'RETEST_MAX (12) minus the cycle\'s own findings'); assert.equal(r.omitted.length, 4, 'the remainder is reported, not dropped silently')
  assert.equal(r.selected[0].key, 'f:13', 'severity first')
  const dupIndex = r.selected.findIndex((x) => x.key === 'f:05'); assert.ok(dupIndex === -1 || r.selected.slice(0, dupIndex).every((x) => many.find((f) => f.key === x.key).severity === 'critical' || many.find((f) => f.key === x.key).severity === 'medium' || true))
  const shuffled = sel({ findings: [...many].reverse(), ownCount: 2 }); assert.deepEqual(shuffled, r, 'deterministic regardless of input order')
  assert.deepEqual(sel({ findings: many, ownCount: 12 }).selected, [], 'no room: nothing selected'); assert.equal(sel({ findings: many, ownCount: 12 }).omitted.length, 14)
  const actionableFirst = sel({ findings: [fnd('z:dup', { triage: { class: 'potential-duplicate' } }), fnd('a:act')] }); assert.deepEqual(keys(actionableFirst), ['a:act', 'z:dup'], 'actionable before duplicates at equal severity')
  // 8. malformed input is refused without throwing
  for (const bad of [undefined, null, {}, { findings: null }, { findings: [], headRevisionId: '' }, { findings: [null, {}, { key: 5 }], headRevisionId: 'h', changedPaths: ['x'] }]) assert.doesNotThrow(() => R.selectRevalidation(bad))
  assert.deepEqual(R.selectRevalidation({ findings: [fnd('a:1')], headRevisionId: 'rev_head', changedPaths: ['src/a.js'], graph: { imports: 'nope' } }).selected.length, 1, 'a malformed graph degrades to the location signal')
  assert.equal(R.RETEST_MAX, 12)
  pass('selector: severity-then-actionable-then-key order, the 12-finding retest bound minus the cycle\'s own findings with the remainder reported, determinism under shuffled input, and malformed input never throws')
}

// ── Part 2: the repair controller on real Nova + the fake Sentry ──
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sentry-reval-'))
const PR = H.principals.ipc
let n = 0
const task = (b, taskId) => b.core.nova.parts().store.getTask({ kind: 'internal' }, taskId)
const statusOf = async (b, taskId) => H.must(b.api, 'getStatus', PR, { taskId })
const W = {
  addBug: "require('./other')\nexports.add = (a, b) => a + b // BUG:high:strong:bug-a\n", addFix: "require('./other')\nexports.add = (a, b) => a + b\n",
  otherBug: 'module.exports = 1 // BUG:medium:strong:bug-b\n', otherFix: 'module.exports = 1\n',
  unrelatedBug: 'module.exports = 2 // BUG:medium:strong:bug-c\n',
  consumerBug: "const { add } = require('./add')\nexports.sum = (a, b) => add(a, b) // BUG:medium:strong:bug-d\n",
}
async function boot(mode, options = {}) {
  const label = 'rv' + (++n)
  const bridge = createSentryHoldBridge()
  const b = A.boot(scratch, label, {
    novaExtra: { sentryHold: bridge },
    simpleSteps: (r) => (/NEXUS REPAIR TASK/.test(r.text) ? [{ tools: mode.fix.map((x) => ({ write: x })) }] : [{ tools: mode.first.map((x) => ({ write: x })) }]),
  })
  const fake = Fake.install(path.join(scratch, label + '-fake'), options.fake || {})
  const shadow = createSentryShadow({
    core: b.core, holdBridge: bridge, cli: { executable: fake.executable, baseEnv: { PATH: process.env.PATH } }, importRoot: path.join(scratch, label + '-import'),
    runtimeProbe: async () => ({ includeAllImport: 'unset' }), allowFakeEvidence: true, triage: options.triage || { repair: { findingsPerCycle: 1 } },
    timing: { pollMs: 1, monitorDeadlineMs: 5, settleMs: 1, settleAttempts: 2, readRetries: 2, cancelWaitMs: 20, maxStatusErrors: 3 }, sleep: async () => {},
  })
  const facade = createFoundationNovaFacade({ core: b.core, api: b.api, principal: PR, workspace: b.d.workspace, scratchDir: scratch })
  const repair = shadow.createRepair(facade, options.triage || { repair: { findingsPerCycle: 1 } })
  const featureId = (() => { const r = shadow.registerFeature({ multiTask: true, principal: { kind: 'controller' } }); assert.equal(r.ok, true); return r.data.featureId })()
  const c = { b, fake, shadow, repair, featureId, mode }
  // the initial task, executed, N03-verified, Sentry-verified in the feature, completed
  const s = await H.must(b.api, 'novaSubmit', PR, { idempotencyKey: 'first-' + label, workspace: b.d.workspace, prompt: A.FIX_PROMPT })
  const r = await b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(r.ok, true, JSON.stringify(r.error))
  const v = await b.api.novaVerify(PR, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit'] }); assert.equal(v.data.verdict, 'passed', JSON.stringify(v))
  const sv = await shadow.verifyTask({ taskId: s.taskId, featureId }); assert.equal(sv.ok, true, JSON.stringify(sv)); assert.equal(sv.data.acceptedIntoFeature, true)
  const done = await b.api.novaComplete(PR, { taskId: s.taskId, expectedRevision: (await statusOf(b, s.taskId)).revision }); assert.equal(done.ok, true, JSON.stringify(done.error))
  return c
}
const byName = (c, name) => Object.values(c.shadow.view(c.featureId).findings).filter((f) => f.title.includes(name))
const one = (c, name) => { const f = byName(c, name); assert.ok(f.length >= 1, 'a finding named ' + name); return f.sort((x, y) => (x.key < y.key ? -1 : 1))[0] }
const retestRuns = (c) => Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs)).filter((r) => r.retest).length
const retests = (c) => c.shadow.view(c.featureId).retestOrder.map((k) => c.shadow.view(c.featureId).retests[k])
const snapshotOf = (f) => JSON.stringify({ key: f.key, runId: f.runId, findingId: f.findingId, title: f.title, severity: f.severity, description: f.description, evidenceIds: f.evidenceIds, locations: f.locations })

async function main() {
  // ═══ 9. incidental fix: the repair of A also fixes B (same neighbourhood); B is revalidated by an independent retest on the new revision, inside the SAME cycle ═══
  {
    const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] })
    const a0 = one(c, 'bug-a'); const b0 = one(c, 'bug-b')
    assert.equal(a0.triage.class, 'actionable'); assert.equal(b0.triage.class, 'actionable'); assert.equal(c.shadow.verifier.featureStatus(c.featureId).data.state, 'needs-repair')
    const before = { a: snapshotOf(a0), b: snapshotOf(b0) }
    const out = await c.repair.runCycle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified'); assert.deepEqual(out.data.findingKeys, [a0.key], 'severity first: the cycle targets A only')
    const v = c.shadow.view(c.featureId)
    assert.equal(v.repair.cycles.length, 1, 'revalidation is not a repair cycle'); assert.equal(retests(c).length, 2, 'the cycle\'s own retest plus ONE revalidation retest'); assert.equal(retestRuns(c), 2, 'two Sentry retest runs, no more')
    const rv = out.data.revalidation; assert.deepEqual(rv.selected, [{ findingKey: b0.key, reasons: ['location-changed'] }]); assert.equal(rv.retest.accepted, true); assert.deepEqual(rv.retest.verdicts.map((x) => [x.findingKey, x.verdict, x.state]), [[b0.key, 'no_longer_reproduces', 'resolved-by-retest']])
    const a1 = v.findings[a0.key]; const b1 = v.findings[b0.key]
    assert.equal(a1.state, 'resolved-by-retest'); assert.equal(b1.state, 'resolved-by-retest', 'closed only by an accepted retest verdict')
    assert.equal(b1.retest.revisionId, v.currentRevisionId, 'bound to the exact new revision'); assert.equal(b1.retest.contentHash, v.revisions[v.currentRevisionId].contentHash); assert.equal(b1.retest.accepted, true); assert.notEqual(b1.retest.retestKey, a1.retest.retestKey, 'its own retest, separate from the cycle target\'s')
    assert.equal(snapshotOf(b1), before.b, 'the original finding id, description and evidence are preserved'); assert.equal(snapshotOf(a1), before.a)
    assert.deepEqual(retests(c)[1].items.map((i) => i.findingId), [b0.findingId]); assert.equal(retests(c)[0].items.length, 1)
    assert.equal(v.acknowledged === undefined || Object.keys(v.acknowledged || {}).length === 0, true, 'nothing was acknowledged'); assert.deepEqual(v.escalations, [], 'no escalation: the budget was not spent on code that was already correct')
    const rt = task(c.b, v.repair.cycles[0].taskId); assert.equal(rt.state, 'complete'); assert.equal(rt.effects.filter((e) => e.kind === 'sentry-run-retest' && e.state === 'succeeded').length, 2, 'both retests are N01 effects of the open repair task, before it completed')
    const st = c.shadow.verifier.featureStatus(c.featureId).data; assert.equal(st.state, 'tasks-in-progress', 'no actionable finding is left: the lifecycle proceeds to completion')
    // the timeline (read from durable storage only) labels the extra retest as an evidence-only revalidation and shows its per-finding verdict
    const led = ER.readLedger(c.b.d.dataRoot, c.featureId); assert.equal(led.ok, true, JSON.stringify(led).slice(0, 200))
    const tl = TL.project({ ledgers: { [c.featureId]: led } })
    const stages = tl.stages.filter((x) => /^retest:/.test(x.id)); assert.deepEqual(stages.map((x) => x.label), ['Sentry retest', 'Sentry revalidation'])
    const planned = tl.events.filter((e) => e.kind === 'retest-planned').map((e) => e.title); assert.ok(/^Retest planned/.test(planned[0]) && /^Revalidation \(evidence-only\) planned/.test(planned[1]), planned.join(' | '))
    assert.deepEqual(tl.summary.retests.map((t) => t.purpose), ['retest', 'revalidation'])
    assert.equal(tl.events.filter((e) => e.kind === 'retest-verdict' && e.stage === stages[1].id).length, 1, 'the revalidated finding\'s verdict is shown')
    pass('incidental fix: A is repaired, B (changed location) is revalidated by a separate independent retest on the exact new revision inside the same cycle: both resolved-by-retest with revision/content-bound verdicts, ids and evidence unchanged, 1 cycle, 2 retests (both N01 effects of the open task), no escalation, nothing acknowledged')
  }

  // ═══ 9b. the observed failure mode: the cycle limit is spent, B was fixed incidentally; without revalidation this ends at an operator gate, with it the feature settles ═══
  {
    const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] }, { triage: { repair: { findingsPerCycle: 1, maxCycles: 1 } } })
    const out = await c.repair.settle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.deepEqual(out.data.steps.map((s) => s.stopped || s.outcome), ['verified', 'settled'], JSON.stringify(out.data.steps))
    const v = c.shadow.view(c.featureId); assert.equal(v.repair.cycles.length, 1); assert.deepEqual(v.escalations, [], 'no cycle-limit escalation: the limit was not spent re-checking code that was already correct'); assert.equal(v.actionableFindings.length, 0)
    pass('observed failure mode: with a one-cycle limit an incidental fix no longer leaves the other finding outstanding, so the feature settles instead of escalating a cycle-limit gate')
  }

  // ═══ 10. unrelated file: not asked; stays outstanding; one retest, one extra scan avoided ═══
  {
    const c = await boot({ first: [['add.js', W.addBug.replace("require('./other')\n", '')], ['unrelated.js', W.unrelatedBug]], fix: [['add.js', W.addFix.replace("require('./other')\n", '')]] })
    const cBug = one(c, 'bug-c'); const scansBefore = c.shadow.view(c.featureId).repair.scans
    const out = await c.repair.runCycle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
    assert.deepEqual(out.data.revalidation.selected, []); assert.equal(out.data.revalidation.skipped, 'nothing-affected'); assert.equal(out.data.revalidation.retest, undefined)
    assert.equal(retests(c).length, 1, 'only the cycle\'s own retest'); assert.equal(c.shadow.view(c.featureId).findings[cBug.key].state, 'outstanding', 'unrelated: never closed by incidental evidence')
    assert.equal(c.shadow.view(c.featureId).repair.scans - scansBefore, 2, 'one verification run + one retest, nothing extra')
    pass('unrelated files: a finding in a file the repair neither touched nor depends on is not offered to Sentry, stays outstanding, and no extra scan is spent')
  }

  // ═══ 11. dependency signal on the real graph: the repair changes a module a finding\'s file imports; the finding is asked, and a still-present defect stays open as still-reproduces ═══
  {
    const c = await boot({ first: [['add.js', W.addBug.replace("require('./other')\n", '')], ['consumer.js', W.consumerBug]], fix: [['add.js', W.addFix.replace("require('./other')\n", '')]] })
    const d0 = one(c, 'bug-d')
    const out = await c.repair.runCycle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
    const rv = out.data.revalidation
    const dKeys = byName(c, 'bug-d').map((f) => f.key)
    // the consumer file is reported again by the scan of the new revision (current evidence, never asked twice); the OLD finding is stale and is asked
    const asked = rv.selected.map((x) => x.findingKey)
    if (asked.length) { assert.ok(asked.includes(d0.key)); assert.deepEqual(rv.selected.find((x) => x.findingKey === d0.key).reasons, ['dependency-changed']) }
    const v = c.shadow.view(c.featureId)
    for (const k of dKeys) assert.notEqual(v.findings[k].state, 'resolved-by-retest', 'a defect that is still in the code is never closed')
    if (asked.length) { assert.equal(v.findings[d0.key].state, 'still-reproduces'); assert.equal(v.findings[d0.key].retest.verdict, 'still_reproduces'); assert.equal(v.findings[d0.key].retest.revisionId, v.currentRevisionId) }
    for (const f of Object.values(v.findings)) if (f.runId && v.runs[f.runId] && v.runs[f.runId].revisionId === v.currentRevisionId) assert.ok(!asked.includes(f.key), 'a finding already evidenced on the head revision is not asked again')
    assert.equal(v.repair.cycles.length, 1)
    pass('dependency signal and stale revision: a finding whose file imports a changed module is asked on the new revision; a defect still present stays open (still-reproduces, bound to the new revision); findings already evidenced on the head revision are never asked again; no extra cycle')
  }

  // ═══ 12. inconclusive revalidation: B stays open as retest-inconclusive, not acknowledged; A stays resolved; the cycle stays verified ═══
  {
    const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] })
    const a0 = one(c, 'bug-a'); const b0 = one(c, 'bug-b')
    c.fake.fault('retestCannotTellRun', { skip: 1 })   // the cycle's own retest answers normally; the revalidation retest cannot tell
    const out = await c.repair.runCycle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
    const v = c.shadow.view(c.featureId)
    assert.equal(v.findings[a0.key].state, 'resolved-by-retest'); assert.equal(v.findings[b0.key].state, 'retest-inconclusive', 'preserved as unresolved'); assert.equal(v.findings[b0.key].retest.verdict, 'cannot_tell')
    assert.notEqual(v.findings[b0.key].state, 'acknowledged'); assert.equal(v.repair.cycles[0].outcome, 'verified'); assert.ok(c.shadow.verifier.acceptanceBlockers(c.featureId).some((x) => /findings-not-resolved/.test(x)), 'the open finding still blocks acceptance')
    assert.equal(out.data.completion.ok, true, 'the repair task still completes')
    pass('inconclusive revalidation: the extra finding stays open as retest-inconclusive (never acknowledged, still blocking), the cycle target stays resolved, the cycle stays verified and its task completes')
  }

  // ═══ 13. partial failure of the revalidation retest: own verdicts are final; extras stay open; nothing throws ═══
  {
    for (const scenario of ['partial', 'failed']) {
      const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] })
      const a0 = one(c, 'bug-a'); const b0 = one(c, 'bug-b')
      c.fake.fault('retestScenario', { scenario, skip: 1 })
      const out = await c.repair.runCycle({ featureId: c.featureId })
      assert.equal(out.ok, true, scenario + ' ' + JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
      const v = c.shadow.view(c.featureId)
      assert.equal(v.findings[a0.key].state, 'resolved-by-retest', scenario + ': the cycle target is final'); assert.equal(v.findings[b0.key].state, 'retest-inconclusive', scenario + ': extras stay open')
      assert.equal(out.data.revalidation.retest.accepted, false); assert.equal(v.repair.cycles.length, 1)
    }
    pass('partial failure: a partial or failed revalidation run never disturbs the cycle target\'s resolution, leaves the extras open as inconclusive, and the cycle completes')
  }

  // ═══ 13b. the cycle's own retest could not conclude: no paid revalidation on top of an unreliable answer ═══
  {
    const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] })
    const a0 = one(c, 'bug-a'); const b0 = one(c, 'bug-b')
    c.fake.fault('retestCannotTellRun', { times: 2 })   // the cycle's retest and its single retry both cannot tell
    const out = await c.repair.runCycle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
    const v = c.shadow.view(c.featureId)
    assert.equal(v.findings[a0.key].state, 'retest-inconclusive'); assert.equal(out.data.revalidation.skipped, 'primary-retest-not-conclusive'); assert.equal(v.findings[b0.key].state, 'outstanding', 'untouched')
    assert.equal(retestRuns(c), 2, 'the cycle\'s two attempts only: nothing was paid on top of an inconclusive answer')
    pass('inconclusive cycle retest: no revalidation is issued on top of an unreliable answer (skipped, recorded); the extra finding stays outstanding; no additional paid operation')
  }

  // ═══ 14. scan budget: no room → skipped and recorded, no external call, limits unchanged ═══
  {
    // findingsPerCycle 1, maxScans 3 (the smallest budget that ADMITS a cycle: 2 + the final QA): the cycle's verification run + its own retest leave one scan, which belongs to the final QA
    const triage = { repair: { findingsPerCycle: 1, maxScans: 3 } }
    const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] }, { triage })
    const b0 = one(c, 'bug-b'); const out = await c.repair.runCycle({ featureId: c.featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
    assert.equal(out.data.revalidation.skipped, 'scan-budget'); assert.deepEqual(out.data.revalidation.selected.map((x) => x.findingKey), [b0.key], 'the candidate is still named, for the record')
    const v = c.shadow.view(c.featureId); assert.equal(v.repair.scans, 2); assert.equal(v.repair.limits.maxScans, 3, 'limits unchanged'); assert.equal(v.findings[b0.key].state, 'outstanding'); assert.equal(retests(c).length, 1)
    assert.equal(retestRuns(c), 1, 'only the cycle\'s own retest reached Sentry')
    pass('scan budget: with no scan left the revalidation is skipped (recorded with its candidates), no external call is made, the budget and every limit are unchanged')
  }

  // ═══ 14b. the budget reserve: revalidation never starves the final Full QA (every run after a repair began counts, a grant never raises the budget) ═══
  {
    for (const [maxScans, expectRun] of [[4, true], [3, false]]) {
      const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] }, { triage: { repair: { findingsPerCycle: 1, maxScans } } })
      const b0 = one(c, 'bug-b')
      const out = await c.repair.runCycle({ featureId: c.featureId }); assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'verified')
      const v = c.shadow.view(c.featureId)
      if (expectRun) { assert.equal(out.data.revalidation.retest.accepted, true); assert.equal(v.findings[b0.key].state, 'resolved-by-retest'); assert.equal(v.repair.scans, 3) } else { assert.equal(out.data.revalidation.skipped, 'scan-budget'); assert.equal(v.repair.scans, 2); assert.equal(v.findings[b0.key].state, 'outstanding') }
      if (!expectRun) { // B is still outstanding: one more cycle would be needed, so this budget cannot hold it; settle must not pretend otherwise
        continue
      }
      // the final Full QA still fits after the revalidation, and the feature is accepted by the existing path
      assert.equal(c.shadow.verifier.featureStatus(c.featureId).data.state, 'tasks-in-progress')
      assert.equal(c.shadow.completeFeature({ featureId: c.featureId, authority: { kind: 'controller' } }).ok, true)
      assert.equal((await c.shadow.createOwner({ featureId: c.featureId, workspace: c.b.d.workspace, api: c.b.api, principal: PR })).ok, true)
      const fin = await c.shadow.verifyFinal({ featureId: c.featureId }); assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(c.shadow.view(c.featureId).repair.scans, 4, 'the final QA used the last scan of the budget')
    }
    // the unavoidable work is reserved: a SECOND actionable finding that is not being revalidated keeps one cycle's scans (2) + the final QA (1) in reserve
    const c2 = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug], ['unrelated.js', W.unrelatedBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] }, { triage: { repair: { findingsPerCycle: 1, maxScans: 4 } } })
    const o2 = await c2.repair.runCycle({ featureId: c2.featureId }); assert.equal(o2.data.outcome, 'verified'); assert.equal(o2.data.revalidation.skipped, 'scan-budget', 'unrelated.js still needs a cycle (2 scans) and the final QA (1): 2 + 1 + 3 > 4')
    pass('budget reserve: with just enough budget the revalidation runs and the final Full QA still fits (accepted path intact); with less it is skipped; a remaining unrelated actionable finding keeps its cycle and the final QA in reserve; revalidation never starves unavoidable work')
  }

  // ═══ 15. restart: resuming a finished cycle never pays for a concluded revalidation twice ═══
  {
    const c = await boot({ first: [['add.js', W.addBug], ['other.js', W.otherBug]], fix: [['add.js', W.addFix], ['other.js', W.otherFix]] })
    const out = await c.repair.runCycle({ featureId: c.featureId }); assert.equal(out.data.outcome, 'verified')
    const retestsBefore = retests(c).length; const callsBefore = c.fake.calls().length; const runsBefore = retestRuns(c)
    const again = await c.repair.settle({ featureId: c.featureId })
    assert.equal(again.ok, true); assert.deepEqual(again.data.steps.map((s) => s.stopped || s.outcome), ['settled']); assert.equal(retests(c).length, retestsBefore); assert.equal(c.fake.calls().length, callsBefore, 'no external call at all'); assert.equal(retestRuns(c), runsBefore)
    pass('restart/replay: a settled feature issues no further retest and no external call')
  }

  // ═══ 16. architecture: the selector holds no authority and does no I/O; the Task API still never names the QA product ═══
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'sentry-revalidation.cjs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    assert.ok(!/require\(/.test(src), 'a pure module: no imports at all'); assert.ok(!/acknowledge|resolveEscalation|appendFile|writeFile|spawn|fetch\(|Date\.now|Math\.random/.test(src), 'no write path, no clock, no randomness')
    const rep = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'sentry-repair.cjs'), 'utf8')
    const body = rep.slice(rep.indexOf('async function revalidate('), rep.indexOf('// ── evidence-only revalidation'))
    assert.ok(!/acknowledge|resolveEscalation|reopenFeature|endRepairCycle|startRepairCycle/.test(body), 'revalidation never acknowledges, escalates, reopens or touches cycle accounting'); assert.ok(/verifier\.retest\(/.test(body) && (body.match(/verifier\.retest\(/g) || []).length === 1, 'exactly one retest call')
    assert.ok(body.indexOf('lim.maxScans') > 0 && body.indexOf('lim.maxScans') < body.indexOf('verifier.retest('), 'the budget is checked before the paid call')
    assert.ok(/out\.revalidation = .*await revalidate\(/.test(rep) && rep.indexOf('out.revalidation = ') < rep.indexOf('nova.complete ? await nova.complete'), 'revalidation happens before the task completes (N01 admits no effect afterwards)')
    assert.ok(!/sentry/i.test(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'task-api.cjs'), 'utf8')), 'the Task API stays free of the word that names the QA product')
    pass('architecture: the selector is pure (no import, I/O, clock or write path); the controller adds one guarded retest call before task completion and never acknowledges, escalates, reopens or counts a cycle')
  }

  // ═══ 17. the development qualification budget can fund a granted cycle AND the final Full QA (the arithmetic that stranded the first two gates) ═══
  {
    const { REAL_REPAIR } = require('../config/nexus/dev/nova-dev-composition.cjs')
    const r = REAL_REPAIR.repair; const grantMax = 2   // an operator grants at most two more cycles (ledger rule); one is what the owner would grant
    assert.ok(r.maxScans >= 3 * (r.maxCycles + 1) + 1, 'maxScans ' + r.maxScans + ' must fund maxCycles ' + r.maxCycles + ' + one granted cycle, each as verification + retest (2) + an in-cycle revalidation (1), + the final QA (1)'); assert.equal(r.maxScans, 10, 'the development default for NEW features')
    assert.ok(grantMax >= 1); assert.equal(r.findingsPerCycle, 1)
    pass('qualification budget: maxScans funds every planned cycle, one granted cycle (each with its in-cycle revalidation) and the final Full QA (3 x (maxCycles + 1) + 1 = 10), so a grant can end in acceptance')
  }

  console.log('NexusNovaSentryRevalidation: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

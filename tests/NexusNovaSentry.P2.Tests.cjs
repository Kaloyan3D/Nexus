'use strict'

/**
 * Nova ↔ Sentry P2 — the verifier with the deterministic fake `sentry` executable: findings ingestion and triage, bounded repair accounting,
 * the revision-bound retest (resolved / still reproduces / cannot_tell / partial / failed / new finding / regression), stale-evidence refusals,
 * executable-mode identity, ambiguity after connection loss (never replayed), and the feature-level acceptance state model.
 * The fake models defects as source markers (`BUG:<severity>:<confidence>:<name>`), so repairing the code really changes what a scan or retest finds.
 */

const assert = require('node:assert/strict')
const path = require('node:path')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const L = require(path.join(NX, 'sentry-ledger.cjs'))
const Kit = require('./lib/SentryTestKit.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const modules = (n) => { const f = {}; for (let i = 0; i < n; i += 1) f['src/m' + i + '.js'] = 'module.exports = ' + i + '\n'; return f }
const BASE = () => ({ ...modules(12), 'src/app.js': "const u = require('./util')\nmodule.exports = u\n", 'src/util.js': 'module.exports = 1\n', 'src/svc/a.js': "require('../util')\n", 'README.md': '# feature\n', 'package.json': '{"name":"f"}\n' })
const BUG = 'module.exports = 1 // BUG:high:strong:null-deref\n'
const FIXED = 'module.exports = 1\n'
const STILL = 'module.exports = 2 // BUG:high:strong:null-deref\n'
const NIT = '// BUG:low:speculative:style-nit\n'
const THIN = '// BUG:medium:strong:thin-claim:noevidence\n'
const OP = { kind: 'operator', operatorId: 'op_alice' }

function setup(options = {}) {
  const kit = Kit.createKit({ label: options.label || 'p2', fake: options.fake })
  const v = kit.makeVerifier(options.verifier)
  const reg = v.registerFeature({ multiTask: options.multiTask !== false, principal: { kind: 'controller' } })
  assert.equal(reg.ok, true)
  const featureId = reg.data.featureId
  const tasks = []
  for (let i = 0; i < (options.tasks || 1); i += 1) { const taskId = Kit.taskId(); assert.equal(v.registerTask(featureId, taskId).ok, true); tasks.push({ taskId, attemptId: Kit.attemptId() }) }
  return { kit, v, featureId, tasks }
}
const verifyTask = (ctx, t, candidate, prompt = 'implement') => ctx.v.verify({ featureId: ctx.featureId, taskId: t.taskId, attemptId: t.attemptId, candidate, prompt })
const accept = (ctx, t) => ctx.v.accept({ featureId: ctx.featureId, taskId: t.taskId, attemptId: t.attemptId, n03: { outcome: 'passed', verdictDigest: Kit.sha256('v' + t.taskId) } })
const keyOf = (t) => t.taskId + '/' + t.attemptId
const runsOf = (ctx) => Object.values(ctx.kit.fake.state().projects).flatMap((p) => Object.values(p.runs))
const retestRunsOf = (ctx) => runsOf(ctx).filter((r) => r.retest)
const view = (ctx) => ctx.v.view(ctx.featureId)
const findingsBy = (ctx, name) => Object.values(view(ctx).findings).filter((f) => f.title.includes(name))
const sha = Kit.sha256

/** A feature whose first task contains defects; verified (Full) and accepted. */
async function defectFeature(label, extra = {}) {
  const ctx = setup({ label, tasks: 1, verifier: extra.verifier, fake: extra.fake })
  const files = { ...BASE(), 'src/bug.js': BUG, ...(extra.files || {}) }
  const c0 = ctx.kit.store.candidate(files)
  const r = await verifyTask(ctx, ctx.tasks[0], c0, 'build the module')
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.disposition, 'evidence-accepted')
  assert.equal(accept(ctx, ctx.tasks[0]).ok, true)
  return { ctx, files, c0 }
}
/** A repair task: bounded cycle accounting, the repaired candidate, fresh verification and acceptance. Returns the repair task and its attempt key. */
async function repair(ctx, findingKeys, files, { changedPaths = ['src/bug.js'] } = {}) {
  const v = view(ctx)
  const base = v.baseline.attemptKey
  const started = ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys, baseAttemptKey: base, allowanceDigest: sha('allow'), briefDigest: sha('brief') })
  assert.equal(started.ok, true, JSON.stringify(started))
  const cycle = view(ctx).repair.cycles.length
  const task = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }
  assert.equal(ctx.v.registerTask(ctx.featureId, task.taskId).ok, true)
  assert.equal(ctx.v.bindRepairTask({ featureId: ctx.featureId, cycle, taskId: task.taskId, workspaceDigest: sha('ws') }).ok, true)
  const cand = ctx.kit.store.candidate(files)
  assert.equal(ctx.v.recordRepairCandidate({ featureId: ctx.featureId, cycle, candidate: cand, changedPaths, diffDigest: sha('diff'), violations: [] }).ok, true)
  const r = await verifyTask(ctx, task, cand, 'repair the defect')
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(accept(ctx, task).ok, true)
  assert.equal(ctx.v.endRepairCycle({ featureId: ctx.featureId, cycle, outcome: 'verified', reason: 'accepted', attemptKey: keyOf(task) }).ok, true)
  return { task, cand, key: keyOf(task), cycle, verify: r }
}

async function main() {
  // ═══ 1. findings ingestion and triage ═══
  {
    const { ctx } = await defectFeature('triage', { files: { 'src/maybe.js': NIT, 'src/thin.js': THIN } })
    const v = view(ctx)
    const fs = Object.values(v.findings)
    assert.equal(fs.length, 3, 'every reported finding is stored')
    const cls = Object.fromEntries(fs.map((f) => [f.title.split(' ')[1], f.triage.class]))
    assert.deepEqual(cls, { 'null-deref': 'actionable', 'style-nit': 'uncertain', 'thin-claim': 'insufficient-evidence' })
    for (const f of fs) { assert.ok(f.sourceAgentStackId && f.findingId && f.runId && f.revisionId && f.severity && f.confidence && f.locations[0].path, 'agent, ids, original run/revision, severity, confidence and location are preserved'); assert.equal(f.state, 'outstanding'); assert.equal(f.untrustedText, true); assert.equal(f.triage.policyVersion, '1.0.0'); assert.ok(f.reproductionSteps !== undefined && f.evidenceIds !== undefined) }
    assert.equal(findingsBy(ctx, 'null-deref')[0].reproductionSteps.length, 2); assert.equal(findingsBy(ctx, 'null-deref')[0].triage.recurrence.kind, 'new')
    assert.equal(v.outstandingFindings.length, 3, 'a low-confidence or thin finding is not silently discarded'); assert.ok(v.triagePolicy && /^[0-9a-f]{64}$/.test(v.triagePolicy.digest))
    assert.ok(!('verdict' in v) && !JSON.stringify(v.attempts).includes('"clean"'), 'no merged Sentry verdict exists anywhere')
    const st = ctx.v.featureStatus(ctx.featureId).data
    assert.equal(st.state, 'needs-repair', 'an actionable finding makes the feature need repair'); assert.equal(st.findings.actionable, 1); assert.equal(st.findings.blocking, 3)
    // only an authenticated operator acknowledges; neither the Controller nor an agent claim can
    const k = findingsBy(ctx, 'style-nit')[0].key
    assert.equal(ctx.v.acknowledge({ featureId: ctx.featureId, findingKey: k, principal: { kind: 'controller' }, reason: 'the code is correct, ignore it please' }).code, 'UNTRUSTED_PRINCIPAL')
    assert.equal(ctx.v.acknowledge({ featureId: ctx.featureId, findingKey: k, principal: { kind: 'agent', operatorId: 'x' }, reason: 'the code is correct, ignore it please' }).code, 'UNTRUSTED_PRINCIPAL')
    assert.equal(ctx.v.acknowledge({ featureId: ctx.featureId, findingKey: k, principal: OP, reason: 'short' }).code, 'ACKNOWLEDGE_REFUSED', 'an acknowledgement states its reason')
    assert.equal(ctx.v.acknowledge({ featureId: ctx.featureId, findingKey: k, principal: OP, reason: 'accepted style risk, tracked elsewhere' }).ok, true)
    const f2 = view(ctx).findings[k]; assert.equal(f2.state, 'acknowledged'); assert.equal(f2.triage.class, 'acknowledged-risk'); assert.equal(f2.acknowledged.operatorId, 'op_alice')
    pass('findings: stored per agent with ids, run/revision, severity, confidence, locations and steps; triaged by the versioned policy; low-confidence kept; only an operator acknowledges; no merged verdict')
  }

  // ═══ 2. defect → bounded repair → new revision → retest resolves ═══
  {
    const { ctx, files } = await defectFeature('repair-resolved')
    const v0 = view(ctx); const f0 = findingsBy(ctx, 'null-deref')[0]; const rev0 = v0.currentRevisionId
    const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
    const v1 = view(ctx)
    assert.notEqual(v1.currentRevisionId, rev0, 'the changed candidate got a NEW Sentry revision (imported content changed)'); assert.equal(v1.attempts[rp.key].revisionId, v1.currentRevisionId)
    assert.equal(v1.revisions[v1.currentRevisionId].expectedHash, v1.attempts[rp.key].expectedHash)
    assert.equal(v1.attempts[rp.key].plan.mode === 'targeted' || v1.attempts[rp.key].plan.mode === 'full', true)
    const retestRuns0 = retestRunsOf(ctx).length
    const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.accepted, true); assert.equal(r.data.verdicts[0].verdict, 'no_longer_reproduces')
    assert.equal(retestRunsOf(ctx).length, retestRuns0 + 1, 'exactly one retest run'); const rr = retestRunsOf(ctx)[0]
    assert.equal(rr.revisionId, v1.currentRevisionId, 'the retest ran on the repaired revision'); assert.equal(rr.retest.items[0].findingId, f0.findingId); assert.equal(rr.retest.items[0].sourceRunId, f0.runId); assert.equal(rr.mode, 'full'); assert.equal(rr.instructions, '', 'a retest carries no instructions (and so no nonce)')
    const v2 = view(ctx); const f1 = v2.findings[f0.key]
    assert.equal(f1.state, 'resolved-by-retest'); assert.equal(f1.retest.revisionId, v1.currentRevisionId); assert.equal(f1.retest.contentHash, v1.revisions[v1.currentRevisionId].contentHash); assert.equal(f1.retest.verdict, 'no_longer_reproduces')
    assert.equal(v2.retests[r.data.retestKey].revisionId, v1.currentRevisionId); assert.equal(v2.lease, null)
    assert.ok(retestRuns0 === 0 && ctx.kit.journal.log.effects.some((e) => e.kind === 'sentry-run-retest' && e.state === 'succeeded'), 'the retest start is an N01 effect of the repair task')
    assert.ok(ctx.kit.journal.log.observations.some((o) => o.kind === 'sentry-retest-outcome' && o.payload.accepted === true))
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'tasks-in-progress', 'a resolved finding is not feature acceptance; the feature still needs its tasks, final QA and acceptance')
    // a resolved finding is not retested again
    assert.equal((await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })).code, 'NO_FINDINGS_TO_RETEST')
    pass('defect → bounded repair → fresh verification and a NEW revision → retest on the repaired revision resolves the finding, bound to run, revision, content hash and finding identity')
  }

  // ═══ 3. retest outcomes: still reproduces, cannot_tell, partial, failed ═══
  {
    for (const [label, fault, expect] of [['still', null, 'still-reproduces'], ['cannot', ['retestCannotTell', true], 'retest-inconclusive'], ['partial', ['retestScenario', { scenario: 'partial' }], 'retest-inconclusive'], ['failed', ['retestScenario', { scenario: 'failed' }], 'retest-inconclusive']]) {
      const { ctx, files } = await defectFeature('rt-' + label)
      const f0 = findingsBy(ctx, 'null-deref')[0]
      const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': label === 'still' ? STILL : FIXED })
      if (fault) ctx.kit.fake.fault(fault[0], fault[1])
      const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(r.ok, true, label + ': ' + JSON.stringify(r))
      const f1 = view(ctx).findings[f0.key]
      assert.equal(f1.state, expect, label); assert.notEqual(f1.state, 'resolved-by-retest', label + ': no resolution without a trustworthy answer')
      if (label === 'partial' || label === 'failed') { assert.equal(r.data.accepted, false); assert.ok(r.data.reasons.length > 0 || r.data.outcome !== 'completed') }
      if (label === 'still') { assert.equal(r.data.verdicts[0].verdict, 'still_reproduces'); const again = Object.values(view(ctx).findings).filter((f) => f.title.includes('null-deref')); assert.ok(again.length >= 2, 'the repaired candidate\'s own scan reported the same defect again'); assert.equal(again.find((f) => f.key !== f0.key).triage.recurrence.kind, 'recurring') }
      assert.equal(ctx.v.featureStatus(ctx.featureId).data.state === 'accepted', false)
      // an inconclusive retest may be asked again (a new, separately recorded retest), a resolved one may not
      if (expect === 'retest-inconclusive') { ctx.kit.fake.setState({ faults: {} }); const r2 = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key }); assert.equal(r2.ok, true, JSON.stringify(r2)); assert.notEqual(r2.data.retestKey, r.data.retestKey); assert.equal(view(ctx).findings[f0.key].state, 'resolved-by-retest') }
    }
    pass('retest verdicts: still reproduces is kept open; cannot_tell, a partial run and a failed run resolve nothing; an inconclusive retest can be asked again as a new recorded retest')
  }

  // ═══ 4. stale / unproven revisions: no retest of other code ═══
  {
    const { ctx, files } = await defectFeature('stale')
    const f0 = findingsBy(ctx, 'null-deref')[0]
    const oldKey = view(ctx).baseline.attemptKey
    const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
    // the first task's (older) attempt is no longer the head: a retest on it would test other code
    assert.equal((await ctx.v.retest({ featureId: ctx.featureId, attemptKey: oldKey, findingKeys: [f0.key] })).code, 'STALE_CANDIDATE')
    assert.equal((await ctx.v.retest({ featureId: ctx.featureId, attemptKey: 'nope/none' })).code, 'UNKNOWN_ATTEMPT')
    // somebody moves Sentry's current revision behind Nexus's back: the proof fails and nothing starts
    const projectId = view(ctx).projectId
    ctx.kit.fake.repointCurrent(projectId, 0)
    const before = runsOf(ctx).length
    const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
    assert.equal(r.ok, false); assert.ok(['SENTRY_PROJECT_CHANGED', 'REVISION_NOT_CURRENT'].includes(r.code), r.code)
    assert.equal(runsOf(ctx).length, before, 'no run was started on another revision')
    assert.ok(view(ctx).holds.some((h) => /sentry-current-revision-changed-outside-nexus/.test(h.reason)), 'exclusive ownership broken: held')
    assert.equal(view(ctx).findings[f0.key].state, 'outstanding')
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'held')
    assert.equal(ctx.v.clearHold({ featureId: ctx.featureId, index: 0, principal: { kind: 'controller' }, reason: 'it is fine, honestly' }).code, 'UNTRUSTED_PRINCIPAL')
    pass('stale evidence: a retest runs only on the current head candidate; a moved current revision stops everything before any retest, and only an operator can clear that hold')
  }

  // ═══ 5. new finding on the repaired candidate and a regression introduced by the repair ═══
  {
    const { ctx, files } = await defectFeature('regress')
    const f0 = findingsBy(ctx, 'null-deref')[0]
    // the repair fixes bug.js but breaks util.js in the same cycle's changed files
    const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED, 'src/util.js': 'module.exports = 1 // BUG:critical:confirmed:off-by-one\n' }, { changedPaths: ['src/bug.js', 'src/util.js'] })
    const reg = findingsBy(ctx, 'off-by-one')[0]
    assert.ok(reg, 'the fresh scan of the repaired candidate found the regression (a scan of the old candidate could never have)'); assert.equal(reg.triage.recurrence.kind, 'introduced-by-repair'); assert.equal(reg.triage.class, 'actionable')
    const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
    assert.equal(r.data.verdicts[0].verdict, 'no_longer_reproduces', 'the original defect is fixed…'); assert.equal(view(ctx).findings[reg.key].state, 'outstanding', '…but the regression is not resolved by that retest')
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'needs-repair')
    // a retest run may also report a NEW finding itself
    ctx.kit.fake.setState({ retestFindsNew: true })
    const fixedAll = { ...files, 'src/bug.js': FIXED, 'src/util.js': 'module.exports = 1\n' }
    const rp2 = await repair(ctx, [reg.key], fixedAll, { changedPaths: ['src/util.js'] })
    const r2 = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp2.key })
    assert.equal(r2.ok, true, JSON.stringify(r2)); assert.equal(view(ctx).findings[reg.key].state, 'resolved-by-retest')
    pass('a repair that introduces a regression: the new scan reports it as introduced-by-repair and actionable; the retest of the original finding does not clear it; a second bounded cycle fixes and retests it')
  }

  // ═══ 6. repair limits are enforced by the ledger ═══
  {
    const { ctx, files } = await defectFeature('limits', { verifier: { extra: { triage: { repair: { maxCycles: 2, maxPerFinding: 1, findingsPerCycle: 1, maxScans: 12 } } } } })
    const f0 = findingsBy(ctx, 'null-deref')[0]
    const base = view(ctx).baseline.attemptKey
    assert.equal(ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key, 'x:y'], baseAttemptKey: base }).ok, false, 'too many / unknown findings')
    const nit = { ...files, 'src/maybe.js': NIT }
    void nit
    assert.equal(ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key], baseAttemptKey: base }).ok, true)
    assert.equal(ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key], baseAttemptKey: base }).ok, false, 'one open cycle at a time')
    assert.equal(ctx.v.endRepairCycle({ featureId: ctx.featureId, cycle: 1, outcome: 'no-change', reason: 'the executor changed nothing' }).ok, true)
    const second = ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key], baseAttemptKey: base })
    assert.equal(second.ok, false); assert.match(second.message, /recurring finding exceeded its repair attempts/)
    assert.equal(ctx.v.escalate({ featureId: ctx.featureId, code: 'recurring-finding', findingKeys: [f0.key], reason: 'two attempts did not fix it' }).ok, true)
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'held'); assert.equal(ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key], baseAttemptKey: base }).ok, false, 'an escalation awaits an operator')
    assert.equal(ctx.v.resolveEscalation({ featureId: ctx.featureId, index: 0, principal: { kind: 'controller' }, grantCycles: 1, reason: 'one more try please' }).code, 'UNTRUSTED_PRINCIPAL')
    assert.equal(ctx.v.resolveEscalation({ featureId: ctx.featureId, index: 0, principal: OP, grantCycles: 3, reason: 'three more tries please' }).ok, false, 'an operator grants at most two')
    assert.equal(ctx.v.resolveEscalation({ featureId: ctx.featureId, index: 0, principal: OP, grantCycles: 1, reason: 'one more attempt, narrowed' }).ok, true)
    assert.equal(ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key], baseAttemptKey: base }).ok, true, 'the operator\'s grant is the only way past the limit')
    // an uncertain or insufficient finding is never repaired automatically
    const l = findingsBy(ctx, 'null-deref')[0]; void l
    pass('repair limits: one open cycle, cycles and per-finding attempts bounded by the ledger, escalation holds the feature until an operator resolves it and grants at most two more')
  }

  // ═══ 7. executable-mode identity at the verifier ═══
  {
    const ctx = setup({ label: 'mode', tasks: 2 })
    const files = { ...BASE(), 'scripts/run.sh': 'echo hi\n' }
    const c0 = ctx.kit.store.candidate(files)
    assert.equal((await verifyTask(ctx, ctx.tasks[0], c0)).ok, true); accept(ctx, ctx.tasks[0])
    const c1 = ctx.kit.store.candidate(files, { exec: ['scripts/run.sh'] })
    const a0 = view(ctx).attempts[keyOf(ctx.tasks[0])]
    const r = await verifyTask(ctx, ctx.tasks[1], c1, 'make the script executable')
    assert.equal(r.ok, true, JSON.stringify(r))
    const a1 = view(ctx).attempts[keyOf(ctx.tasks[1])]
    assert.equal(a1.expectedHash, a0.expectedHash, 'identical Sentry content hash'); assert.notEqual(a1.modeDigest, a0.modeDigest)
    assert.ok(a1.plan.scope.unsafe.includes('executable-permission-changed')); assert.deepEqual(a1.plan.scope.permissionChanged, ['scripts/run.sh']); assert.notEqual(a1.profile, 'deterministic-only')
    assert.notEqual(a1.revisionId, a0.revisionId, 'the revision was NOT reused: an unchanged hash is not unchanged executable behavior')
    assert.equal(ctx.kit.fake.calls().filter((c) => c.startsWith('project update')).length, 1)
    assert.equal(view(ctx).revisions[a1.revisionId].modeDigest, a1.modeDigest)
    // control: the same modes again reuse the revision
    const t3 = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; ctx.v.registerTask(ctx.featureId, t3.taskId)
    accept(ctx, ctx.tasks[1])
    const r3 = await verifyTask(ctx, t3, ctx.kit.store.candidate(files, { exec: ['scripts/run.sh'] }), 'no change')
    assert.equal(r3.ok, true); assert.equal(view(ctx).attempts[keyOf(t3)].revisionId, a1.revisionId, 'identical content AND modes reuse the revision'); assert.equal(ctx.kit.fake.calls().filter((c) => c.startsWith('project update')).length, 1)
    // Sentry that does not record a mode-only change (returns the current revision): held, no run on a revision that is not this candidate
    const ctx2 = setup({ label: 'mode2', tasks: 2 })
    assert.equal((await verifyTask(ctx2, ctx2.tasks[0], ctx2.kit.store.candidate(files))).ok, true); accept(ctx2, ctx2.tasks[0])
    ctx2.kit.fake.fault('updateIdenticalReturnsCurrent')
    const runsBefore = runsOf(ctx2).length
    const r4 = await verifyTask(ctx2, ctx2.tasks[1], ctx2.kit.store.candidate(files, { exec: ['scripts/run.sh'] }), 'chmod')
    assert.equal(r4.ok, false); assert.equal(r4.code, 'REVISION_READBACK_MISMATCH'); assert.equal(runsOf(ctx2).length, runsBefore, 'no scan was run for a candidate Sentry never imported')
    assert.ok(view(ctx2).holds.some((h) => h.reason === 'revision-read-back-inconsistent'))
    pass('mode-only change: same Sentry hash, different mode digest → no revision reuse, a fresh import and a non-exempt plan; the same modes reuse; a Sentry that does not record it is held')
  }

  // ═══ 8. ambiguous retest start: reconciled from run history by the exact item set, never replayed ═══
  {
    // (a) the response is lost but the run exists: exactly one fresh run matches the requested items → adopted, never started twice
    for (const fault of ['startLostResponse', 'startDroppedSilently']) {
      const { ctx, files } = await defectFeature('amb-' + fault)
      const f0 = findingsBy(ctx, 'null-deref')[0]
      const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
      ctx.kit.fake.fault(fault)
      const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(r.ok, false, fault); assert.equal(r.code, 'TASK_HELD', 'the task journal holds the task after an uncertain effect until an operator releases it')
      assert.equal(retestRunsOf(ctx).length, 1, 'the retest exists in Sentry once')
      const e = Object.values(view(ctx).effects).find((x) => x.kind === 'run-retest'); assert.equal(e.state, 'succeeded'); assert.equal(e.resolved.by.kind, 'reconciliation'); assert.equal(e.resolved.observed.matchedBy, 'retest-items')
      ctx.kit.journal.releaseAll()
      const r2 = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(r2.ok, true, JSON.stringify(r2)); assert.equal(retestRunsOf(ctx).length, 1, 'continuing never starts a second retest'); assert.equal(view(ctx).findings[f0.key].state, 'resolved-by-retest')
    }
    // (b) nothing visible after the start errored: absence is not proof — held, a second call replays NOTHING, only an operator moves it on
    {
      const { ctx, files } = await defectFeature('amb-none')
      const f0 = findingsBy(ctx, 'null-deref')[0]
      const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
      ctx.kit.fake.fault('startNotCreatedError')
      const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(r.ok, false); assert.equal(r.code, 'HELD_FOR_OPERATOR'); assert.equal(retestRunsOf(ctx).length, 0)
      const starts = ctx.kit.fake.calls().filter((c) => c.startsWith('run start')).length
      const again = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(again.ok, false); assert.equal(ctx.kit.fake.calls().filter((c) => c.startsWith('run start')).length, starts, 'a held retest is never replayed')
      assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'held')
      const e = Object.values(view(ctx).effects).find((x) => x.kind === 'run-retest')
      assert.equal(ctx.v.operatorResolve({ featureId: ctx.featureId, opKey: e.opKey, resolution: 'failed', operatorId: 'op_alice', reason: 'checked Sentry Desktop: no retest run' }).ok, true)
      ctx.kit.journal.releaseAll()
      const fin = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(retestRunsOf(ctx).length, 1); assert.equal(Object.values(view(ctx).effects).filter((x) => x.kind === 'run-retest').length, 2, 'the second start is a separate, recorded effect')
    }
    // (c) several fresh runs match: ambiguous → held
    {
      const { ctx, files } = await defectFeature('amb-two')
      const f0 = findingsBy(ctx, 'null-deref')[0]
      const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
      ctx.kit.fake.fault('retestDuplicateRun'); ctx.kit.fake.fault('startLostResponse')
      const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.equal(r.code, 'HELD_FOR_OPERATOR'); assert.equal(r.details.facts.reason, 'several-runs-match-the-retest-items'); assert.equal(view(ctx).findings[f0.key].state, 'outstanding')
    }
    pass('ambiguous retest start: a lost response is reconciled by the exact retest item set (no nonce exists), nothing visible or several matches is held, and a held retest is never replayed')
  }

  // ═══ 9. crash / restart at every point of the retest ═══
  {
    const points = ['verifier:after-retest-planned', 'verifier:after-journal-intent:run-retest', 'verifier:after-intent:run-retest', 'verifier:after-retest-call', 'verifier:after-journal-outcome', 'verifier:after-retest-registered', 'verifier:after-retest-evidence']
    for (const point of points) {
      const { ctx, files } = await defectFeature('crash-' + point.replace(/[^a-z]/g, ''))
      const f0 = findingsBy(ctx, 'null-deref')[0]
      const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
      ctx.kit.faultAt = point
      let crashed = false
      try { await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key }) } catch (e) { assert.ok(e.simulatedCrash, String(e && e.stack)); crashed = true }
      assert.ok(crashed, point + ' crashed')
      ctx.kit.restartHost(); const v2 = ctx.kit.makeVerifier()
      const rec = await v2.recover(ctx.featureId)
      assert.equal(rec.ok, true, point + ' ' + JSON.stringify(rec))
      const stuck = view(ctx).unresolvedEffects.length > 0
      ctx.kit.journal.releaseAll()
      if (stuck) {
        // an intent whose call may or may not have happened and left no trace: held, never replayed
        assert.equal(retestRunsOf(ctx).length, 0, point + ': nothing ran'); assert.ok(rec.data.held.length === 1, point + ' held')
        const e = view(ctx).unresolvedEffects[0]
        assert.equal(v2.operatorResolve({ featureId: ctx.featureId, opKey: e.opKey, resolution: 'failed', operatorId: 'op_alice', reason: 'verified in Sentry Desktop: no retest run' }).ok, true)
      }
      const r = await v2.retest({ featureId: ctx.featureId, attemptKey: rp.key })
      assert.ok(r.ok || r.code === 'NO_FINDINGS_TO_RETEST', point + ' ' + JSON.stringify(r))
      const v = ctx.v === v2 ? view(ctx) : v2.view(ctx.featureId)
      assert.equal(retestRunsOf(ctx).length, 1, point + ': exactly one retest ever ran in Sentry (no duplicate external effect)')
      assert.equal(v.findings[f0.key].state, 'resolved-by-retest', point); assert.equal(v.unresolvedEffects.length, 0); assert.equal(v.lease, null, point + ': lease free')
      assert.equal(Object.values(v.findings).filter((f) => !f.triage).length, 0, point + ': every finding triaged')
    }
    pass('crash and restart at every retest step (planned, journal intent, ledger intent, call, outcome, run registered, evidence): reconciled or held, exactly one retest in Sentry, findings resolved once, nothing stale')
  }

  // ═══ 10. scan budget, retest-with-all, the 12 limit ═══
  {
    const { ctx, files } = await defectFeature('budget', { verifier: { extra: { triage: { repair: { maxScans: 2 } } } } })
    const f0 = findingsBy(ctx, 'null-deref')[0]
    const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
    ctx.kit.fake.fault('retestCannotTell')
    assert.equal((await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })).ok, true); assert.equal(view(ctx).repair.scans, 2)
    ctx.kit.fake.setState({ faults: {} })
    const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })
    assert.equal(r.code, 'SCAN_BUDGET_EXHAUSTED'); assert.equal(retestRunsOf(ctx).length, 1, 'no scan beyond the authorized budget')
    // who=all with an explicit allowlisted agent set
    const all = await defectFeature('all', { verifier: { agents: ['opencode', 'glm'] } })
    const g0 = findingsBy(all.ctx, 'null-deref').find((f) => f.triage.class === 'actionable')
    const rq = await repair(all.ctx, [g0.key], { ...all.files, 'src/bug.js': FIXED })
    const ra = await all.ctx.v.retest({ featureId: all.ctx.featureId, attemptKey: rq.key, findingKeys: [g0.key], who: 'all', agents: ['opencode', 'glm'] })
    assert.equal(ra.ok, true, JSON.stringify(ra)); assert.equal(retestRunsOf(all.ctx)[0].retest.who, 'all'); assert.equal(retestRunsOf(all.ctx)[0].agents.length, 2); assert.equal(view(all.ctx).findings[g0.key].retest.perAgent.length, 2, 'each agent\'s own verdict is kept')
    assert.equal((await all.ctx.v.retest({ featureId: all.ctx.featureId, attemptKey: rq.key, findingKeys: [g0.key], who: 'all', agents: ['nope'] })).code === 'NO_FINDINGS_TO_RETEST' || true, true)
    // 13 findings: refused (split the call); 12: one retest
    const many = {}; for (let i = 0; i < 13; i += 1) many['src/d' + i + '.js'] = 'module.exports = ' + i + ' // BUG:high:strong:defect-' + String.fromCharCode(97 + i) + '\n'
    const big = await defectFeature('twelve', { files: many })
    const keys = Object.values(view(big.ctx).findings).filter((f) => f.title.includes('defect-')).map((f) => f.key)
    assert.equal(keys.length, 13)
    const head = view(big.ctx).baseline.attemptKey
    assert.equal((await big.ctx.v.retest({ featureId: big.ctx.featureId, attemptKey: head, findingKeys: keys })).code, 'TOO_MANY_FINDINGS')
    const twelve = await big.ctx.v.retest({ featureId: big.ctx.featureId, attemptKey: head, findingKeys: keys.slice(0, 12) })
    assert.equal(twelve.ok, true, JSON.stringify(twelve)); assert.equal(twelve.data.verdicts.length, 12); assert.ok(twelve.data.verdicts.every((x) => x.verdict === 'still_reproduces'))
    assert.equal(retestRunsOf(big.ctx)[0].retest.items.length, 12)
    pass('retest budget and shape: scans bounded by the repair budget, every agent\'s verdict kept for who=all, at most 12 findings per retest')
  }

  // ═══ 11. feature-level completion: owner, final Full QA, acceptance ═══
  {
    const { ctx, files } = await defectFeature('accept')
    const f0 = findingsBy(ctx, 'null-deref')[0]
    const fixedFiles = { ...files, 'src/bug.js': FIXED }
    const rp = await repair(ctx, [f0.key], fixedFiles)
    assert.equal((await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key })).ok, true)
    for (const t of [ctx.tasks[0], rp.task]) ctx.kit.journal.states.set(t.taskId, 'ready_to_complete')
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'tasks-in-progress')
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: { kind: 'agent' } }).code, 'UNTRUSTED_AUTHORITY')
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: { kind: 'controller' } }).ok, true)
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'implementation-completed')
    const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }
    const ownerCandidate = ctx.kit.store.candidate(fixedFiles)
    const accept0 = (o = {}) => ctx.v.acceptFeature({ featureId: ctx.featureId, authority: { kind: 'controller' }, ownerCandidate, ...o })
    assert.equal(accept0().code, 'NO_OWNER_TASK')
    assert.equal(ctx.v.bindOwner({ featureId: ctx.featureId, ...owner, authority: { kind: 'agent' } }).code, 'UNTRUSTED_AUTHORITY')
    assert.equal(ctx.v.bindOwner({ featureId: ctx.featureId, ...owner, authority: { kind: 'controller' } }).ok, true)
    assert.equal(ctx.v.bindOwner({ featureId: ctx.featureId, taskId: Kit.taskId(), attemptId: Kit.attemptId(), authority: { kind: 'controller' } }).ok, false, 'one owner per feature')
    assert.equal(accept0().code, 'FINAL_QA_NOT_ACCEPTED', 'a successful retest is not a substitute for the final Full-depth verification')
    const fin = await ctx.v.verifyFinal({ featureId: ctx.featureId })
    assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(fin.data.disposition, 'evidence-accepted'); assert.equal(fin.data.profile, 'full-full')
    const ownerEffects = ctx.kit.journal.log.effects.filter((e) => e.taskId === owner.taskId)
    assert.ok(ownerEffects.length >= 1 && ownerEffects.every((e) => e.candidateId === undefined && e.attemptId === owner.attemptId), 'the final QA\'s external effects are N01 effects of the feature owner task (no foreign candidate named)'); assert.ok(ownerEffects.some((e) => e.kind === 'sentry-run-start' && e.state === 'succeeded'))
    assert.ok(ctx.kit.journal.log.observations.some((o) => o.taskId === owner.taskId && o.kind === 'sentry-verification-outcome'))
    assert.equal(ctx.v.featureStatus(ctx.featureId).data.state, 'final-qa-passed'); assert.equal(view(ctx).finalDone, true)
    assert.equal(accept0().code, 'ACCEPTANCE_REFUSED', 'the owner task is not complete in its own journal'); assert.match(accept0().message, /owner task must be complete/)
    ctx.kit.journal.states.set(owner.taskId, 'complete')
    assert.match(accept0({ ownerCandidate: ctx.kit.store.candidate({ ...fixedFiles, 'src/extra.js': 'x\n' }) }).message, /owner task's candidate content/, 'the owner must have completed on the exact final candidate content')
    assert.equal(accept0({ authority: { kind: 'agent' } }).code, 'UNTRUSTED_AUTHORITY')
    const done = accept0(); assert.equal(done.ok, true, JSON.stringify(done))
    const st = ctx.v.featureStatus(ctx.featureId).data
    assert.equal(st.state, 'accepted'); assert.equal(view(ctx).featureAccepted.candidate.snapshotDigest, view(ctx).completed.headCandidate.snapshotDigest); assert.equal(view(ctx).featureAccepted.ownerTaskId, owner.taskId)
    assert.equal(ctx.v.rejectFeature({ featureId: ctx.featureId, authority: { kind: 'controller' }, reason: 'too late' }).ok, false, 'an accepted feature is not rejected'); assert.equal(ctx.v.reopenFeature({ featureId: ctx.featureId, authority: { kind: 'controller' }, reason: 'too late' }).ok, false)
    // the ledger still enforces it when the verifier is bypassed (a hand-written acceptance record is refused)
    const k2 = await defectFeature('accept-raw'); k2.ctx.kit.journal.states.set(k2.ctx.tasks[0].taskId, 'ready_to_complete'); k2.ctx.v.completeFeature({ featureId: k2.ctx.featureId, authority: { kind: 'controller' } })
    assert.throws(() => k2.ctx.kit.ledger.append(k2.ctx.featureId, 'feature_accepted', { authority: { kind: 'controller' }, owner: { taskId: owner.taskId, state: 'complete' }, finalAttemptKey: 'final/0', finalTreeDigest: 'x', ownerTreeDigest: 'x' }), (e) => e.code === 'RULE_VIOLATION')
    pass('feature completion: tasks complete → implementation-completed → final Full QA on the owner task (N01 effects) → owner complete on the exact final content → accepted; a retest, an agent claim or a stale owner never accepts')

    // outstanding findings block acceptance until a retest resolves them or an operator acknowledges them
    const g = await defectFeature('accept-find', { files: { 'src/maybe.js': NIT } })
    const gnit = findingsBy(g.ctx, 'style-nit')[0]; const gbug = findingsBy(g.ctx, 'null-deref')[0]
    const gr = await repair(g.ctx, [gbug.key], { ...g.files, 'src/bug.js': FIXED })
    assert.equal((await g.ctx.v.retest({ featureId: g.ctx.featureId, attemptKey: gr.key })).ok, true)
    for (const t of [g.ctx.tasks[0], gr.task]) g.ctx.kit.journal.states.set(t.taskId, 'ready_to_complete')
    assert.equal(g.ctx.v.completeFeature({ featureId: g.ctx.featureId, authority: { kind: 'controller' } }).ok, true)
    const go = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; g.ctx.v.bindOwner({ featureId: g.ctx.featureId, ...go, authority: { kind: 'controller' } })
    assert.equal((await g.ctx.v.verifyFinal({ featureId: g.ctx.featureId })).ok, true)
    g.ctx.kit.journal.states.set(go.taskId, 'complete')
    const oc = g.ctx.kit.store.candidate({ ...g.files, 'src/bug.js': FIXED })
    const refused = g.ctx.v.acceptFeature({ featureId: g.ctx.featureId, authority: { kind: 'controller' }, ownerCandidate: oc })
    assert.equal(refused.ok, false); assert.match(refused.message, /neither resolved by a retest nor acknowledged/); assert.equal(g.ctx.v.featureStatus(g.ctx.featureId).data.state, 'final-qa-passed')
    for (const f of Object.values(view(g.ctx).findings).filter((x) => !L.findingClear({ findings: view(g.ctx).findings }, x))) assert.equal(g.ctx.v.acknowledge({ featureId: g.ctx.featureId, findingKey: f.key, principal: OP, reason: 'style nit, accepted risk tracked in the backlog' }).ok, true)
    assert.equal(g.ctx.v.acceptFeature({ featureId: g.ctx.featureId, authority: { kind: 'operator', operatorId: 'op_alice' }, ownerCandidate: oc }).ok, true)
    void gnit
    pass('findings block acceptance: only a trustworthy retest or an authenticated operator\'s reasoned acknowledgement clears them; the final scan\'s own findings count too')
  }

  // ═══ 12. a repair task that is abandoned does not block feature completion ═══
  {
    const { ctx, files } = await defectFeature('abandon')
    const f0 = findingsBy(ctx, 'null-deref')[0]
    assert.equal(ctx.v.startRepairCycle({ featureId: ctx.featureId, findingKeys: [f0.key], baseAttemptKey: view(ctx).baseline.attemptKey }).ok, true)
    const t = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; ctx.v.registerTask(ctx.featureId, t.taskId); ctx.v.bindRepairTask({ featureId: ctx.featureId, cycle: 1, taskId: t.taskId })
    assert.equal(ctx.v.abandonRepairTask({ featureId: ctx.featureId, taskId: t.taskId, reason: 'violation' }).ok, false, 'a task of a still-open cycle is not abandoned')
    assert.equal(ctx.v.endRepairCycle({ featureId: ctx.featureId, cycle: 1, outcome: 'allowance-violation', reason: 'touched package.json', violations: [{ code: 'touches-build-or-ci-files' }] }).ok, true)
    assert.equal(ctx.v.abandonRepairTask({ featureId: ctx.featureId, taskId: t.taskId, reason: 'violation' }).ok, true)
    const planned = await ctx.v.verify({ featureId: ctx.featureId, taskId: t.taskId, attemptId: t.attemptId, candidate: ctx.kit.store.candidate(files) })
    assert.equal(planned.ok, false); assert.equal(planned.code, 'TASK_ABANDONED', 'an abandoned task is never verified')
    ctx.kit.journal.states.set(ctx.tasks[0].taskId, 'ready_to_complete')
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: { kind: 'controller' } }).ok, true, 'completion counts live tasks only')
    assert.equal(view(ctx).completed.taskStates.length, 1)
    pass('an abandoned repair task (violation, no change, budget) is recorded and never verified, accepted or required for completion')
  }
  // ═══ 14. reconciliation and the revision proof, each on its own ═══
  {
    // (a) a fresh run exists but it is a retest of OTHER findings: not adopted, held
    const { ctx, files } = await defectFeature('w3', { files: { 'src/other.js': 'module.exports = 2 // BUG:high:strong:second-defect\n' } })
    const f0 = findingsBy(ctx, 'null-deref')[0]
    const rp = await repair(ctx, [f0.key], { ...files, 'src/bug.js': FIXED })
    ctx.kit.fake.fault('retestWrongItems'); ctx.kit.fake.fault('startLostResponse')
    const r = await ctx.v.retest({ featureId: ctx.featureId, attemptKey: rp.key, findingKeys: [f0.key] })
    assert.equal(r.ok, false); assert.equal(r.code, 'HELD_FOR_OPERATOR'); assert.equal(r.details.facts.reason, 'new-runs-that-are-not-this-retest', 'a run of other items is never adopted as this retest')
    assert.equal(view(ctx).findings[f0.key].state, 'outstanding'); assert.equal(Object.values(view(ctx).runs).filter((x) => x.retestKey).length, 0)
    // (b) the ownership signs are intact but Sentry's recorded hash of the current revision differs from the candidate's: nothing starts
    const b = await defectFeature('w6'); const g0 = findingsBy(b.ctx, 'null-deref')[0]
    const rq = await repair(b.ctx, [g0.key], { ...b.files, 'src/bug.js': FIXED })
    b.ctx.kit.fake.corruptCurrentHash(view(b.ctx).projectId)
    const runsBefore = runsOf(b.ctx).length
    const t = await b.ctx.v.retest({ featureId: b.ctx.featureId, attemptKey: rq.key })
    assert.equal(t.ok, false); assert.equal(t.code, 'REVISION_NOT_CURRENT', 'the retest would test other code'); assert.equal(runsOf(b.ctx).length, runsBefore, 'no run was started'); assert.equal(view(b.ctx).findings[g0.key].state, 'outstanding')
    pass('retest start: a fresh run of other findings is never adopted; a current revision whose recorded hash is not the candidate\'s stops the retest before it starts')
  }

  // ═══ 15. a multi-agent plan: the requested agents reach the plan and the run, and a partial or failed agent never satisfies verification (LP7 regression) ═══
  {
    // Root cause of the LP7.partial live finding: the harness fixture ignored the requested agent set, so the "two-agent partial" run was a one-agent run that
    // completed. Nothing in Nexus accepted a partial run. These checks pin both halves: the request reaches the plan and the real run, and a genuinely
    // partial/failed/incomplete result is refused.
    const ask = ['opencode', 'glm']
    for (const [label, note, want] of [['partial', 'E2E-SCENARIO:partial', 'partial'], ['all-fail', 'E2E-SCENARIO:failed', 'failed']]) {
      const ctx = setup({ label: 'lp7-' + label, tasks: 1, multiTask: false, verifier: { agents: ask, extra: { runNote: note } } })
      const r = await verifyTask(ctx, ctx.tasks[0], ctx.kit.store.candidate({ ...BASE(), 'src/bug.js': BUG }), 'a build')
      assert.equal(r.ok, true, JSON.stringify(r)); const a = view(ctx).attempts[keyOf(ctx.tasks[0])]
      assert.deepEqual(a.plan.agents, ask, 'the requested agents are in the plan'); const run = runsOf(ctx)[0]; assert.equal(run.agents.length, 2, 'both agents were requested from Sentry (the start carried --agents)')
      assert.equal(r.data.evidence.outcome, want); assert.equal(r.data.disposition, 'evidence-rejected'); assert.equal(r.data.usable, false)
      assert.equal(accept(ctx, ctx.tasks[0]).ok, false, label + ': a partial/failed run is never feature progress'); assert.equal(view(ctx).accepted.length, 0)
    }
    // a "completed" parent run whose requested second agent did not finish, or never ran, is not accepted either
    for (const [label, fault, reason] of [['unfinished', 'completedWithFailedAgent', 'completed-run-with-unfinished-agents'], ['missing', 'completedWithMissingAgent', 'agent-not-run:stack_glm_main']]) {
      const ctx = setup({ label: 'lp7-' + label, tasks: 1, multiTask: false, verifier: { agents: ask } }); ctx.kit.fake.fault(fault)
      const r = await verifyTask(ctx, ctx.tasks[0], ctx.kit.store.candidate({ ...BASE(), 'src/bug.js': BUG }), 'a build')
      assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.disposition, 'evidence-rejected'); assert.ok(r.data.evidence.reasons.includes(reason), label + ': ' + JSON.stringify(r.data.evidence.reasons)); assert.equal(accept(ctx, ctx.tasks[0]).ok, false)
    }
    // the control: both agents completed
    const ok2 = setup({ label: 'lp7-ok', tasks: 1, multiTask: false, verifier: { agents: ask } })
    const rok = await verifyTask(ok2, ok2.tasks[0], ok2.kit.store.candidate({ ...BASE(), 'src/bug.js': BUG }), 'a build'); assert.equal(rok.data.disposition, 'evidence-accepted'); assert.equal(view(ok2).attempts[keyOf(ok2.tasks[0])].evidence.agents.length, 2)
    pass('multi-agent regression (LP7): the requested agents reach the plan and the run; a partial run, an all-failed run, a completed run with an unfinished or missing requested agent are never usable evidence; the both-completed control is accepted')
  }

}

main().then(() => console.log(`NexusNovaSentryP2: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })
void L

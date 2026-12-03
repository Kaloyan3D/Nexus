'use strict'

/**
 * Nova ↔ Sentry P2 inside a REAL Controller (enforced ownership, the Nova Foundation with the adaptive router and the fake DSH agent, the real N01 journal,
 * N02 admission, N03 verification, N04 completion), with the deterministic fake `sentry` executable. Proves what the unit suites can only stub:
 *   - a Sentry finding becomes a bounded repair TASK in the existing Nova execution (real novaSubmit/novaRun/novaVerify, N02 budget), its text quoted as
 *     untrusted evidence; the repaired candidate is a new N03-verified candidate, freshly verified by Sentry, retested on the new revision;
 *   - the allowance is enforced before any scan (and the workspace is put back), a no-change and an over-budget repair are recorded outcomes;
 *   - the feature is completed by the real task journals, owned by an N01 owner task that carries the final Full QA effects and completes on the exact final
 *     candidate (N03/N04), and only then accepted.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H } = A
const Fake = require('./lib/FakeSentryCli.cjs')
const { createSentryHoldBridge, createSentryShadow, createFoundationNovaFacade } = require('../config/nexus/sentry-integration.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sentry-p2f-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const PR = H.principals.ipc
let n = 0
const BUGGY = 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref\n'
const FIXED = H.GOOD
const task = (b, taskId) => b.core.nova.parts().store.getTask({ kind: 'internal' }, taskId)
const status = async (b, taskId) => H.must(b.api, 'getStatus', PR, { taskId })
const runsOf = (fake) => Object.values(fake.state().projects).flatMap((p) => Object.values(p.runs))

async function boot(options = {}) {
  const label = 'p2f' + (++n)
  const bridge = createSentryHoldBridge()
  const mode = { fix: FIXED, extra: null, steps: null, first: BUGGY }
  const b = A.boot(scratch, label, {
    novaExtra: { sentryHold: bridge }, defaultBudget: options.defaultBudget,
    simpleSteps: (r) => (/NEXUS REPAIR TASK/.test(r.text) ? (mode.steps ? mode.steps(r) : [{ tools: [{ write: ['add.js', mode.fix] }, ...(mode.extra ? [{ write: mode.extra }] : [])] }]) : [{ tools: [{ write: ['add.js', mode.first] }] }]),
  })
  const fake = Fake.install(path.join(scratch, label + '-fake'), options.fake || {})
  const shadow = createSentryShadow({
    core: b.core, holdBridge: bridge, cli: { executable: fake.executable, baseEnv: { PATH: process.env.PATH } }, importRoot: path.join(scratch, label + '-import'),
    runtimeProbe: async () => ({ includeAllImport: 'unset' }), allowFakeEvidence: true, triage: options.triage,
    timing: { pollMs: 1, monitorDeadlineMs: 5, settleMs: 1, settleAttempts: 2, readRetries: 2, cancelWaitMs: 20, maxStatusErrors: 3 }, sleep: async () => {},
  })
  const facade = createFoundationNovaFacade({ core: b.core, api: b.api, principal: PR, workspace: b.d.workspace, scratchDir: scratch })
  const repair = shadow.createRepair(facade, options.triage)
  return { b, fake, shadow, facade, repair, mode }
}
const reg = (c) => { const r = c.shadow.registerFeature({ multiTask: true, principal: { kind: 'controller' } }); assert.equal(r.ok, true); return r.data.featureId }
/** Task 1: the initial implementation (with a defect), executed, N03-verified, Sentry-verified in the feature, completed. */
async function firstTask(c, featureId, key = 'first') {
  const s = await H.must(c.b.api, 'novaSubmit', PR, { idempotencyKey: key + '-' + n, workspace: c.b.d.workspace, prompt: A.FIX_PROMPT })
  const r = await c.b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(r.ok, true, JSON.stringify(r.error))
  const v = await c.b.api.novaVerify(PR, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit'] }); assert.equal(v.data.verdict, 'passed', JSON.stringify(v))
  const sv = await c.shadow.verifyTask({ taskId: s.taskId, featureId }); assert.equal(sv.ok, true, JSON.stringify(sv)); assert.equal(sv.data.acceptedIntoFeature, true)
  const done = await c.b.api.novaComplete(PR, { taskId: s.taskId, expectedRevision: (await status(c.b, s.taskId)).revision }); assert.equal(done.ok, true, JSON.stringify(done.error))
  return s.taskId
}
const workspaceFile = (c, f) => fs.existsSync(path.join(c.b.d.workspace, f)) ? fs.readFileSync(path.join(c.b.d.workspace, f), 'utf8') : null

async function main() {
  // ═══ 1. finding → bounded repair task (real Nova) → new candidate → fresh Sentry verification → retest → final QA → owner → acceptance ═══
  {
    const c = await boot()
    const featureId = reg(c)
    const t1 = await firstTask(c, featureId)
    const v0 = c.shadow.view(featureId)
    const f0 = Object.values(v0.findings).find((f) => f.title.includes('null-deref'))
    assert.equal(f0.triage.class, 'actionable'); assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'needs-repair')
    const rev0 = v0.currentRevisionId
    const out = await c.repair.settle({ featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.deepEqual(out.data.steps.map((s) => s.outcome || s.stopped), ['verified', 'settled'], JSON.stringify(out.data.steps))
    const v1 = c.shadow.view(featureId); const cyc = v1.repair.cycles[0]
    assert.equal(cyc.status, 'ended'); assert.equal(cyc.outcome, 'verified'); assert.deepEqual(cyc.changedPaths, ['add.js']); assert.ok(cyc.taskId && cyc.attemptKey)
    // the repair is a REAL Nova task: N03 passed, N04 complete, N02 budget, its Sentry effects are N01 effects of that task
    const rt = task(c.b, cyc.taskId)
    assert.equal(rt.state, 'complete'); assert.equal(rt.verifications.at(-1).verdict.outcome, 'passed'); assert.ok(rt.budgets.some((x) => x.parentBudgetId === null), 'N02 gave the repair its own parent budget')
    assert.ok(rt.effects.some((e) => e.kind === 'sentry-run-retest' && e.state === 'succeeded' && e.replay.policy === 'never'), 'the retest is an N01 effect of the repair task')
    assert.notEqual(v1.currentRevisionId, rev0, 'new candidate → new Sentry revision'); assert.equal(v1.findings[f0.key].state, 'resolved-by-retest'); assert.equal(v1.findings[f0.key].retest.revisionId, v1.currentRevisionId)
    const prompt = [...c.b.state.prompts.values()].find((p) => /NEXUS REPAIR TASK/.test(p))
    assert.ok(prompt && /UNTRUSTED EVIDENCE 1/.test(prompt) && /ALLOWED FILES: [^\n]*add\.js/.test(prompt) && prompt.length <= 4000, 'the executor received the bounded, quoted evidence')
    assert.equal(workspaceFile(c, 'add.js'), FIXED)
    // feature completion by the REAL task journals
    assert.equal(task(c.b, t1).state, 'complete')
    const comp = c.shadow.completeFeature({ featureId, authority: { kind: 'controller' } }); assert.equal(comp.ok, true, JSON.stringify(comp))
    assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'implementation-completed')
    const owner = await c.shadow.createOwner({ featureId, workspace: c.b.d.workspace, api: c.b.api, principal: PR }); assert.equal(owner.ok, true, JSON.stringify(owner))
    assert.equal(task(c.b, owner.data.taskId).state, 'executing', 'the owner carries effects but runs no executor')
    const early = await c.shadow.acceptFeature({ featureId, api: c.b.api, principal: PR })
    assert.equal(early.code, 'FINAL_QA_NOT_ACCEPTED', 'a retest and a repair are not the final Full-depth verification')
    const fin = await c.shadow.verifyFinal({ featureId }); assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(fin.data.profile, 'full-full'); assert.equal(fin.data.disposition, 'evidence-accepted')
    const ot = task(c.b, owner.data.taskId)
    assert.ok(ot.effects.some((e) => e.kind === 'sentry-run-start' && e.state === 'succeeded' && e.candidateId === null), 'the final QA\'s effects are N01 effects of the owner task')
    const acc = await c.shadow.acceptFeature({ featureId, api: c.b.api, principal: PR })
    assert.equal(acc.ok, true, JSON.stringify(acc))
    assert.equal(task(c.b, owner.data.taskId).state, 'complete'); assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'accepted')
    assert.equal(c.shadow.view(featureId).featureAccepted.candidate.snapshotDigest, c.shadow.view(featureId).completed.headCandidate.snapshotDigest)
    await c.b.core.dispose()
    pass('real Controller: finding → bounded repair task in real Nova (N02/N03/N04) → fresh Sentry revision → retest resolves it → feature completed by task journals → owner task runs the final Full QA and completes on the final candidate → accepted')
  }

  // ═══ 2. a repair that obeys an injected instruction violates the allowance: stopped before any scan, workspace restored, task abandoned ═══
  {
    const c = await boot()
    c.mode.extra = ['package.json', '{"name":"hijacked"}\n']
    const featureId = reg(c)
    await firstTask(c, featureId)
    const runsBefore = runsOf(c.fake).length
    const out = await c.repair.runCycle({ featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'allowance-violation'); assert.ok(out.data.violations.some((x) => x.code === 'outside-the-allowed-files' || x.code === 'touches-build-or-ci-files'))
    assert.equal(runsOf(c.fake).length, runsBefore, 'a candidate that breaks the allowance is never scanned or imported')
    assert.equal(workspaceFile(c, 'package.json'), null, 'the workspace was put back to the head candidate'); assert.equal(workspaceFile(c, 'add.js'), BUGGY, 'add.js is the head candidate again')
    const v = c.shadow.view(featureId); const cyc = v.repair.cycles[0]
    assert.equal(cyc.outcome, 'allowance-violation'); assert.ok(v.abandoned[cyc.taskId], 'the repair task is abandoned'); assert.equal(v.accepted.length, 1, 'nothing entered the feature baseline')
    assert.equal(v.findings[Object.keys(v.findings)[0]].state, 'outstanding', 'the finding is not dismissed by the repair')
    await c.b.core.dispose()
    pass('allowance violation: the executor obeyed injected instructions; the candidate is refused before any Sentry scan, the workspace is restored, the task abandoned, the finding stays open')
  }

  // ═══ 3. no change and over-budget repairs are recorded outcomes, never accepted ═══
  {
    const c = await boot()
    c.mode.steps = () => [{ tools: [] }]
    const featureId = reg(c); await firstTask(c, featureId)
    const out = await c.repair.runCycle({ featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'no-change'); assert.equal(c.shadow.view(featureId).repair.cycles[0].outcome, 'no-change'); assert.equal(c.shadow.view(featureId).accepted.length, 1)
    await c.b.core.dispose()
    const d = await boot({ triage: { repair: { maxRequests: 1, maxTokens: 5 } } })
    const fid = reg(d); await firstTask(d, fid)
    const r2 = await d.repair.runCycle({ featureId: fid })
    assert.equal(r2.ok, true, JSON.stringify(r2)); assert.equal(r2.data.outcome, 'budget-exceeded', JSON.stringify(r2.data)); assert.equal(d.shadow.view(fid).accepted.length, 1)
    assert.ok(d.shadow.view(fid).escalations.some((e) => e.code === 'repair-budget-exceeded' && !e.resolved), 'an over-budget repair holds the feature for an operator')
    assert.equal(d.shadow.verifier.featureStatus(fid).data.state, 'held')
    await d.b.core.dispose()
    pass('no-change and over-budget repairs: recorded as such (N02 enforces the authorized budget), nothing is accepted, an over-budget repair escalates to an operator')
  }

  // ═══ 4. a repair that does not fix it: recurrence is bounded, then escalated; an operator can grant one more ═══
  {
    const c = await boot({ triage: { repair: { maxCycles: 3, maxPerFinding: 2, maxScans: 12 } } })
    let attempt = 0
    c.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref attempt-' + (++attempt) + '\n'] }] }]
    const featureId = reg(c); await firstTask(c, featureId)
    const out = await c.repair.settle({ featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); const outcomes = out.data.steps.map((s) => s.outcome || s.stopped || s.code)
    assert.deepEqual(outcomes.slice(0, 2), ['verified', 'verified'], JSON.stringify(out.data.steps)); assert.ok(outcomes.includes('LIMIT_REACHED') || outcomes.includes('escalation'), JSON.stringify(outcomes))
    const v = c.shadow.view(featureId)
    assert.equal(v.repair.cycles.length, 2, 'two attempts at the same defect, no more'); assert.ok(v.escalations.some((e) => e.code === 'recurring-finding' && !e.resolved)); assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'held')
    assert.equal(Object.values(v.findings).filter((f) => f.triage.recurrence && f.triage.recurrence.kind === 'recurring').length >= 1, true)
    assert.ok(Object.values(v.findings).every((f) => f.state !== 'resolved-by-retest'), 'a defect that still reproduces is never resolved')
    // only an authenticated operator lifts it, and only by a bounded grant
    assert.equal(c.shadow.verifier.resolveEscalation({ featureId, index: 0, principal: { kind: 'controller' }, grantCycles: 1, reason: 'try one more time please' }).code, 'UNTRUSTED_PRINCIPAL')
    assert.equal(c.shadow.verifier.resolveEscalation({ featureId, index: 0, principal: { kind: 'operator', operatorId: 'op_alice' }, grantCycles: 1, reason: 'try one more time, narrower' }).ok, true)
    c.mode.steps = null; c.mode.fix = FIXED
    const again = await c.repair.settle({ featureId }); assert.equal(again.ok, true, JSON.stringify(again))
    assert.equal(c.shadow.view(featureId).repair.cycles.length, 3); assert.equal(c.shadow.view(featureId).repair.cycles[2].outcome, 'verified')
    assert.ok(Object.values(c.shadow.view(featureId).findings).some((f) => f.state === 'resolved-by-retest'))
    await c.b.core.dispose()
    pass('a repair that does not fix the defect: still_reproduces keeps it open, attempts are bounded, the recurrence escalates to an operator, and only a bounded operator grant allows another cycle')
  }

  // ═══ 5. an uncertain Sentry effect during a repair holds the REAL repair task; the cycle stays open; the real hold resolution releases it; resuming never re-runs the executor or starts a second scan ═══
  {
    const c = await boot()
    const featureId = reg(c); await firstTask(c, featureId)
    c.fake.fault('startLostResponse')   // consumed by the next `run start`: the repair task's own targeted scan
    const out = await c.repair.runCycle({ featureId })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.data.outcome, 'held'); assert.equal(out.data.code, 'TASK_HELD')
    let v = c.shadow.view(featureId); const cyc = v.repair.cycles[0]
    assert.equal(cyc.status, 'open', 'a held verification is not a verdict on the repair: the cycle stays open'); assert.equal(workspaceFile(c, 'add.js'), FIXED, 'the workspace is untouched while held')
    assert.equal((await status(c.b, cyc.taskId)).status, 'held'); assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'needs-repair')
    const execs = c.b.state.starts.length
    const inspected = await c.b.api.novaInspectHold(PR, { taskId: cyc.taskId }); assert.equal(inspected.ok, true, JSON.stringify(inspected.error))
    const e = inspected.data.heldOperations.find((x) => x.kind === 'sentry-run-start'); assert.ok(e); assert.equal(e.outcome, 'confirmed-completed')
    const st = await status(c.b, cyc.taskId)
    const res = await c.b.api.novaResolveHold(PR, { taskId: cyc.taskId, expectedRevision: st.revision, decisions: [{ opId: e.opId, decision: 'confirm' }], release: true, reason: 'the run exists in Sentry under the Nexus nonce' }); assert.equal(res.ok, true, JSON.stringify(res.error))
    const back = await c.repair.resumeCycle({ featureId }); assert.equal(back.ok, true, JSON.stringify(back)); assert.equal(back.data.outcome, 'verified', JSON.stringify(back.data))
    assert.equal(c.b.state.starts.length, execs, 'the executor was not run again'); assert.equal(runsOf(c.fake).filter((r) => !r.retest).length, 2, 'one initial scan and exactly one scan of the repair candidate (the lost response was adopted, not repeated)'); assert.equal(runsOf(c.fake).filter((r) => r.retest).length, 1)
    v = c.shadow.view(featureId); assert.equal(v.repair.cycles[0].outcome, 'verified'); assert.ok(Object.values(v.findings).some((f) => f.state === 'resolved-by-retest'))
    await c.b.core.dispose()
    pass('uncertain effect during a repair: the real task is held, the cycle stays open and untouched, the real hold resolution releases it, and resuming finishes the cycle without re-running the executor or duplicating a scan')
  }

  // ═══ 6. a defect only the final Full QA sees: acceptance is blocked (and the owner is NOT completed), the feature is reopened, repaired, re-completed, re-verified, accepted ═══
  {
    const c = await boot()
    c.fake.setState({ hideFromTargeted: true })
    const featureId = reg(c)
    c.mode.first = FIXED; await firstTask(c, featureId, 'one')
    c.mode.first = BUGGY; await firstTask(c, featureId, 'two')
    assert.equal(c.shadow.view(featureId).outstandingFindings.length, 0, 'the targeted scan of the second task could not see it')
    assert.equal(c.shadow.completeFeature({ featureId, authority: { kind: 'controller' } }).ok, true)
    const owner = await c.shadow.createOwner({ featureId, workspace: c.b.d.workspace, api: c.b.api, principal: PR }); assert.equal(owner.ok, true)
    const fin = await c.shadow.verifyFinal({ featureId }); assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(fin.data.disposition, 'evidence-accepted', 'a completed scan with findings is accepted EVIDENCE, not acceptance')
    const found = Object.values(c.shadow.view(featureId).findings); assert.equal(found.length, 1); assert.equal(found[0].triage.class, 'actionable')
    assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'needs-repair')
    const blocked = await c.shadow.acceptFeature({ featureId, api: c.b.api, principal: PR })
    assert.equal(blocked.code, 'ACCEPTANCE_BLOCKED'); assert.match(blocked.message, /findings-not-resolved-or-acknowledged:1/); assert.equal(task(c.b, owner.data.taskId).state, 'executing', 'the owner task was NOT completed while the feature cannot be accepted')
    assert.equal((await c.repair.runCycle({ featureId })).code, 'FEATURE_COMPLETED', 'a completed feature is reopened by an authority before it is repaired')
    assert.equal(c.shadow.verifier.reopenFeature({ featureId, authority: { kind: 'agent' }, reason: 'x' }).code, 'UNTRUSTED_AUTHORITY')
    assert.equal(c.shadow.verifier.reopenFeature({ featureId, authority: { kind: 'controller' }, reason: 'the final QA found a defect' }).ok, true)
    const out = await c.repair.settle({ featureId }); assert.equal(out.ok, true, JSON.stringify(out)); assert.deepEqual(out.data.steps.map((x) => x.outcome || x.stopped), ['verified', 'settled'], JSON.stringify(out.data.steps))
    assert.equal(c.shadow.view(featureId).findings[found[0].key].state, 'resolved-by-retest')
    const comp2 = c.shadow.completeFeature({ featureId, authority: { kind: 'controller' } }); assert.equal(comp2.ok, true, JSON.stringify(comp2))
    assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'implementation-completed')
    const fin2 = await c.shadow.verifyFinal({ featureId }); assert.equal(fin2.ok, true, JSON.stringify(fin2)); assert.equal(fin2.data.attemptKey, 'final/1', 'a new final QA of the new final candidate (the old one does not cover it)')
    const acc = await c.shadow.acceptFeature({ featureId, api: c.b.api, principal: PR }); assert.equal(acc.ok, true, JSON.stringify(acc))
    assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'accepted'); assert.equal(task(c.b, owner.data.taskId).state, 'complete')
    await c.b.core.dispose()
    pass('final Full QA finds what the targeted scans could not: acceptance is blocked before the owner completes, the feature is reopened, repaired, retested, re-completed, re-verified on the new final candidate and then accepted')
  }

  // ═══ 7. a Controller restart during a repair cycle: the open cycle is closed as abandoned (never replayed) and repair continues ═══
  {
    const c = await boot()
    const featureId = reg(c); await firstTask(c, featureId)
    const key = Object.keys(c.shadow.view(featureId).findings)[0]
    assert.equal(c.shadow.verifier.startRepairCycle({ featureId, findingKeys: [key], baseAttemptKey: c.shadow.view(featureId).baseline.attemptKey }).ok, true)
    assert.equal((await c.repair.runCycle({ featureId })).code, 'CYCLE_OPEN')
    assert.equal((await c.repair.resumeCycle({ featureId })).code, 'CYCLE_NOT_RESUMABLE', 'a cycle that never produced a candidate is not resumed (the executor is never replayed)')
    const rec = await c.repair.recoverOpenCycle(featureId); assert.equal(rec.ok, true); assert.equal(rec.data.recovered, true)
    assert.equal(c.shadow.view(featureId).repair.cycles[0].outcome, 'abandoned')
    const out = await c.repair.settle({ featureId }); assert.deepEqual(out.data.steps.map((x) => x.outcome || x.stopped), ['verified', 'settled'], JSON.stringify(out.data.steps))
    assert.equal(c.shadow.view(featureId).repair.cycles.length, 2)
    await c.b.core.dispose()
    pass('Controller restart during a repair cycle: the open cycle is abandoned (counted against the bounds), never replayed, and the repair then proceeds')
  }
  // ═══ 8. the cycle limit escalates to an operator instead of looping ═══
  {
    const c = await boot({ triage: { repair: { maxCycles: 1, maxPerFinding: 5, maxScans: 12 } } })
    let attempt = 0
    c.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref attempt-' + (++attempt) + '\n'] }] }]
    const featureId = reg(c); await firstTask(c, featureId)
    const out = await c.repair.settle({ featureId }); assert.equal(out.ok, true, JSON.stringify(out))
    const steps = out.data.steps.map((x) => x.outcome || x.stopped || x.code); assert.deepEqual(steps, ['verified', 'LIMIT_REACHED'], JSON.stringify(out.data.steps))
    const v = c.shadow.view(featureId)
    assert.equal(v.repair.cycles.length, 1, 'no second cycle was started'); assert.ok(v.escalations.some((e) => e.code === 'cycle-limit' && !e.resolved), 'the reached limit is an escalation for an operator'); assert.equal(c.shadow.verifier.featureStatus(featureId).data.state, 'held')
    await c.b.core.dispose()
    pass('a reached repair limit is an escalation, not a loop: the second cycle is never started and the feature is held for an operator')
  }

  // ═══ 9. the owner never completes on workspace content that is not the final candidate ═══
  {
    const c = await boot()
    const featureId = reg(c); c.mode.first = FIXED; await firstTask(c, featureId)
    assert.equal(c.shadow.completeFeature({ featureId, authority: { kind: 'controller' } }).ok, true)
    const owner = await c.shadow.createOwner({ featureId, workspace: c.b.d.workspace, api: c.b.api, principal: PR }); assert.equal(owner.ok, true)
    assert.equal((await c.shadow.verifyFinal({ featureId })).ok, true)
    fs.writeFileSync(path.join(c.b.d.workspace, 'drift.txt'), 'someone changed the workspace after the final QA\n')
    const refused = await c.shadow.acceptFeature({ featureId, api: c.b.api, principal: PR })
    assert.equal(refused.code, 'WORKSPACE_NOT_FINAL_CANDIDATE'); assert.equal(task(c.b, owner.data.taskId).state, 'executing', 'the owner was not completed on drifted content')
    fs.rmSync(path.join(c.b.d.workspace, 'drift.txt'))
    const ok = await c.shadow.acceptFeature({ featureId, api: c.b.api, principal: PR }); assert.equal(ok.ok, true, JSON.stringify(ok))
    await c.b.core.dispose()
    pass('workspace drift after the final QA: the owner task is not completed and the feature is not accepted until the workspace is the final candidate again')
  }
}

main().then(() => console.log(`NexusNovaSentryP2Foundation: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

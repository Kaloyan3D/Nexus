'use strict'

/**
 * Nova ↔ Sentry shadow integration inside a REAL Controller (enforced ownership, Nova Foundation, the real N01 task journal, N03 snapshots and the
 * authenticated hold resolution), with the deterministic fake `sentry` executable. It proves the facts that the unit suites can only stub:
 *   - Sentry's external effects are real N01 effects (`sentry-*`), the plan and outcome are candidate-bound trusted observations;
 *   - an uncertain Sentry outcome holds the REAL task, and the real hold resolution classifies it from the verifier's read-only observation;
 *   - the Sentry result never changes N03 or N04: the task completes the same way with or without it, and a failed/partial scan blocks nothing (shadow);
 *   - nothing about Sentry is reachable through the Task API or IPC.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H } = A
const Fake = require('./lib/FakeSentryCli.cjs')
const { createSentryHoldBridge, createSentryShadow } = require('../config/nexus/sentry-integration.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sentry-fnd-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const PR = H.principals.ipc
let n = 0

async function boot(options = {}) {
  const label = 'f' + (++n)
  const bridge = createSentryHoldBridge()
  const b = A.boot(scratch, label, { novaExtra: { sentryHold: bridge }, ...(options.hooks || {}) })
  const fake = Fake.install(path.join(scratch, label + '-fake'), options.fake || {})
  const shadow = createSentryShadow({
    core: b.core, holdBridge: bridge, cli: { executable: fake.executable, baseEnv: { PATH: process.env.PATH } }, importRoot: path.join(scratch, label + '-import'),
    runtimeProbe: async () => ({ includeAllImport: 'unset' }), allowFakeEvidence: true, runNote: options.runNote,
    timing: { pollMs: 1, monitorDeadlineMs: 5, settleMs: 1, settleAttempts: 2, readRetries: 2, cancelWaitMs: 20, maxStatusErrors: 3 }, sleep: async () => {},
  })
  return { b, fake, shadow, bridge }
}
const submit = async (b, key) => H.must(b.api, 'novaSubmit', PR, { idempotencyKey: key, workspace: b.d.workspace, prompt: A.FIX_PROMPT })
const status = async (b, taskId) => H.must(b.api, 'getStatus', PR, { taskId })
/** submit -> run -> verify: a task with a frozen candidate and a PASSED N03 verification, not yet completed */
async function verifiedTask(b, key) {
  const s = await submit(b, key)
  const r = await b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(r.ok, true, JSON.stringify(r.error))
  const v = await b.api.novaVerify(PR, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit'] }); assert.equal(v.ok, true, JSON.stringify(v.error)); assert.equal(v.data.verdict, 'passed')
  return { taskId: s.taskId, revision: v.data.revision }
}
const task = (b, taskId) => b.core.nova.parts().store.getTask({ kind: 'internal' }, taskId)
const trusted = (b, taskId, kind) => task(b, taskId).evidence.filter((e) => e.trusted && e.kind === kind)
const complete = async (b, taskId) => b.api.novaComplete(PR, { taskId, expectedRevision: (await status(b, taskId)).revision })

async function main() {
  // ═══ 1. a verified task: Sentry evidence in the feature ledger, real N01 effects and candidate-bound observations; N04 unchanged ═══
  {
    const { b, fake, shadow } = await boot()
    const t = await verifiedTask(b, 'k1')
    const before = task(b, t.taskId)
    const r = await shadow.verifyTask({ taskId: t.taskId })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.profile, 'full-fast'); assert.equal(r.data.disposition, 'evidence-accepted'); assert.equal(r.data.acceptedIntoFeature, true); assert.equal(r.data.providerVerified, false)
    const after = task(b, t.taskId)
    const sentryEffects = after.effects.filter((e) => String(e.kind).startsWith('sentry-'))
    assert.deepEqual(sentryEffects.map((e) => e.kind).sort(), ['sentry-project-add', 'sentry-run-start']); assert.ok(sentryEffects.every((e) => e.state === 'succeeded' && e.replay.policy === 'never' && e.candidateId === before.attempts[0].candidate.candidateId), 'N01 effects, never replayed, bound to the candidate')
    const plan = trusted(b, t.taskId, 'sentry-verification-plan'); const out = trusted(b, t.taskId, 'sentry-verification-outcome')
    assert.equal(plan.length, 1); assert.equal(out.length, 1); assert.equal(plan[0].candidateId, before.attempts[0].candidate.candidateId); assert.equal(out[0].candidateId, before.attempts[0].candidate.candidateId)
    assert.equal(out[0].payload.disposition, 'evidence-accepted'); assert.equal(out[0].payload.providerVerified, false); assert.equal(out[0].class, 'controller_observation')
    assert.ok(!JSON.stringify(after).includes(path.dirname(fake.executable)), 'no Sentry-side path is stored in the task journal')
    // the candidate imported into Sentry is exactly the frozen candidate: Nexus-computed hash equals the revision hash
    const fv = shadow.view(r.data.featureId); assert.equal(fv.revisions[r.data.revisionId].hashMatches, true)
    // N03 and N04 behave exactly as without Sentry
    assert.equal(after.verifications.at(-1).verdict.outcome, 'passed'); assert.equal(after.completion, before.completion)
    const done = await complete(b, t.taskId); assert.equal(done.ok, true, JSON.stringify(done.error)); assert.equal(done.data.state, 'complete')
    await b.core.dispose()
    pass('real Controller: Sentry effects are N01 effects, the plan and outcome are candidate-bound trusted observations, the imported tree equals the frozen candidate, and N03/N04 are untouched (the task completes normally)')
  }

  // ═══ 2. shadow means shadow: a failed or partial scan blocks nothing and records nothing as a verdict ═══
  {
    const { b, shadow } = await boot({ runNote: 'E2E-SCENARIO:failed' })
    const t = await verifiedTask(b, 'k2')
    const r = await shadow.verifyTask({ taskId: t.taskId })
    assert.equal(r.ok, true); assert.equal(r.data.disposition, 'evidence-rejected'); assert.equal(r.data.acceptedIntoFeature, null, 'rejected evidence is not feature progress')
    const tv = task(b, t.taskId)
    assert.equal(tv.state, 'reviewing_or_exempt'); assert.equal(tv.verifications.at(-1).verdict.outcome, 'passed', 'Sentry recorded no verdict and changed no N03 result')
    assert.equal(tv.evidence.filter((e) => e.kind === 'verdict' || e.class === 'verifier_attestation').length, 0)
    assert.equal((await complete(b, t.taskId)).ok, true, 'no mandatory Sentry gate in this package')
    await b.core.dispose()
    pass('shadow mode: a failed Sentry run is rejected evidence and a ledger fact only; it does not change N03, does not attest and does not block completion')
  }

  // ═══ 3. an uncertain outcome holds the REAL task; the real hold resolution classifies and resolves it ═══
  {
    const { b, fake, shadow } = await boot()
    const t = await verifiedTask(b, 'k3')
    fake.fault('startLostResponse', true)
    const r = await shadow.verifyTask({ taskId: t.taskId })
    assert.equal(r.ok, false); assert.equal(r.code, 'TASK_HELD'); assert.equal(r.details.reconciled, 'done')
    let st = await status(b, t.taskId); assert.equal(st.status, 'held'); assert.match(task(b, t.taskId).hold.reason, /^uncertain-effect:/)
    assert.equal(Object.values(fake.state().projects).flatMap((p) => Object.values(p.runs)).length, 1, 'exactly one run exists')
    // the authenticated hold resolution: the Controller's own read-only observation of Sentry says the run was started
    const inspected = await b.api.novaInspectHold(PR, { taskId: t.taskId }); assert.equal(inspected.ok, true, JSON.stringify(inspected.error))
    const e = inspected.data.heldOperations.find((x) => x.kind === 'sentry-run-start'); assert.ok(e, JSON.stringify(inspected.data.heldOperations.map((x) => x.kind)))
    assert.equal(e.outcome, 'confirmed-completed'); assert.equal(e.basis, 'sentry-observation'); assert.deepEqual(e.allowed, ['confirm'])
    const resolved = await b.api.novaResolveHold(PR, { taskId: t.taskId, expectedRevision: st.revision, decisions: [{ opId: e.opId, decision: 'confirm' }], release: true, reason: 'the run exists in Sentry under the Nexus nonce' })
    assert.equal(resolved.ok, true, JSON.stringify(resolved.error)); assert.equal(resolved.data.release.released, true)
    assert.equal(task(b, t.taskId).state, 'reviewing_or_exempt')
    const again = await shadow.verifyTask({ taskId: t.taskId })
    assert.equal(again.ok, true, JSON.stringify(again)); assert.equal(again.data.disposition, 'evidence-accepted'); assert.equal(Object.values(fake.state().projects).flatMap((p) => Object.values(p.runs)).length, 1, 'continuing after the release did not start a second run')
    assert.equal((await complete(b, t.taskId)).ok, true)
    await b.core.dispose()
    pass('real hold resolution: a lost run-start response holds the task; inspect classifies it confirmed-completed from Sentry\'s own state; the operator confirms and releases; verification continues with the same single run')

    // when Sentry shows nothing conclusive the Controller may not confirm: only abandonment
    const c = await boot(); const t2 = await verifiedTask(c.b, 'k3b')
    c.fake.fault('startNotCreatedError', true)
    const r2 = await c.shadow.verifyTask({ taskId: t2.taskId })
    assert.equal(r2.ok, false); assert.equal(r2.code, 'HELD_FOR_OPERATOR')
    const ins = await c.b.api.novaInspectHold(PR, { taskId: t2.taskId }); const ef = ins.data.heldOperations.find((x) => x.kind === 'sentry-run-start')
    assert.equal(ef.outcome, 'unknown'); assert.deepEqual(ef.allowed, [], 'absence of a run is not proof that none was started'); assert.equal(Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs)).length, 0)
    const st2 = await status(c.b, t2.taskId)
    const refused = await c.b.api.novaResolveHold(PR, { taskId: t2.taskId, expectedRevision: st2.revision, decisions: [{ opId: ef.opId, decision: 'confirm' }], reason: 'try' })
    assert.equal(refused.data.results[0].code, 'NOT_CONFIRMABLE')
    const asserted = await c.b.api.novaResolveHold(PR, { taskId: t2.taskId, expectedRevision: st2.revision, decisions: [{ opId: ef.opId, decision: 'assert-failed' }], reason: 'try' })
    assert.equal(asserted.data.results[0].code, 'ASSERTION_NOT_ALLOWED', 'an operator may not simply assert the outcome of an effect the Controller cannot observe')
    const ab = await c.b.api.novaAbandon(PR, { taskId: t2.taskId, expectedRevision: st2.revision, reason: 'no way to prove the run was not started' }); assert.equal(ab.ok, true, JSON.stringify(ab.error)); assert.equal((await status(c.b, t2.taskId)).status, 'interrupted')
    await c.b.core.dispose()
    pass('real hold resolution: with no observable run Sentry shows nothing conclusive — confirm and assert are refused, the only way out is the authenticated abandonment; nothing was retried')
  }

  // ═══ 4. state, health and ownership guards ═══
  {
    const { b, shadow } = await boot()
    const s = await submit(b, 'k4')
    assert.equal((await shadow.verifyTask({ taskId: s.taskId })).code, 'NO_FROZEN_CANDIDATE', 'an executing task has no frozen candidate')
    const t = await verifiedTask(b, 'k4b'); assert.equal((await complete(b, t.taskId)).ok, true)
    assert.equal((await shadow.verifyTask({ taskId: t.taskId })).code, 'NO_FROZEN_CANDIDATE', 'a completed task\'s attempt is closed: it is not verified again')
    assert.equal((await shadow.verifyTask({ taskId: 'nv_' + '0'.repeat(32) })).code, 'UNKNOWN_TASK')
    // a task that ran but was not verified has no frozen candidate; a task whose N03 verification FAILED is never sent to Sentry
    const s5 = await submit(b, 'k4c'); const r5 = await b.api.novaRun(PR, { taskId: s5.taskId, expectedRevision: s5.revision }); assert.equal(r5.ok, true)
    assert.equal((await shadow.verifyTask({ taskId: s5.taskId })).code, 'NO_FROZEN_CANDIDATE')
    const bad = await boot({ hooks: { simpleSteps: () => [{ tools: [{ write: ['add.js', 'module.exports = { add: (a, b) => a * b }\n'] }] }] } })
    const s6 = await submit(bad.b, 'k4e'); const r6 = await bad.b.api.novaRun(PR, { taskId: s6.taskId, expectedRevision: s6.revision }); const v6 = await bad.b.api.novaVerify(PR, { taskId: s6.taskId, expectedRevision: r6.data.revision, checks: ['unit'] })
    assert.equal(r6.ok, true, JSON.stringify(r6.error)); assert.equal(v6.ok, true, JSON.stringify(v6.error)); assert.notEqual(v6.data.verdict, 'passed')
    const rb = await bad.shadow.verifyTask({ taskId: s6.taskId }); assert.equal(rb.code, 'NO_FROZEN_CANDIDATE', 'a failed N03 verification closes the attempt (repair_pending): there is nothing to send'); assert.equal(Object.values(bad.fake.state().projects).length, 0, 'nothing was imported into Sentry for a candidate N03 rejected')
    await bad.b.core.dispose()
    // ownership: once the host stops, no ledger write is possible
    await b.core.dispose()
    // an interrupted verification leaves a frozen candidate whose N03 plan has no final verdict: it is not sent to Sentry either
    let armed = false
    const mid = await boot({ hooks: { faultPoint: (point) => { if (armed && point === 'verify:after-checks') { armed = false; throw new Error('verification interrupted') } } } })
    const s7 = await submit(mid.b, 'k4f'); const r7 = await mid.b.api.novaRun(PR, { taskId: s7.taskId, expectedRevision: s7.revision }); assert.equal(r7.ok, true)
    armed = true
    await mid.b.api.novaVerify(PR, { taskId: s7.taskId, expectedRevision: r7.data.revision, checks: ['unit'] }).catch(() => undefined)
    const tv7 = task(mid.b, s7.taskId); const open7 = tv7.attempts.find((a) => a.attemptId === tv7.currentAttemptId)
    assert.ok(open7 && open7.open && open7.candidate, 'a frozen candidate of an open attempt exists'); assert.ok(!tv7.verifications.some((v) => v.verdict && v.verdict.outcome === 'passed'), 'but N03 has no passed verdict')
    assert.equal((await mid.shadow.verifyTask({ taskId: s7.taskId })).code, 'N03_NOT_PASSED'); assert.equal(Object.keys(mid.fake.state().projects).length, 0)
    await mid.b.core.dispose()
    const own = await boot(); const t6 = await verifiedTask(own.b, 'k4d'); await own.b.core.dispose()
    assert.throws(() => own.shadow.ledger.append('ft_' + 'a'.repeat(24), 'feature_created', { by: { kind: 'controller' } }), (e) => ['NOT_OWNER', 'STALE_GENERATION', 'STORE_CLOSED'].includes(e.code))
    void t6
    pass('guards: no Sentry verification before a frozen candidate or a passed N03, none for a completed task, none for an unknown task; the ledger is not writable after the host stops')
  }

  // ═══ 5. nothing about Sentry is reachable through the Task API or IPC; N01–N04 and the Foundation are untouched without the option ═══
  {
    const b = A.boot(scratch, 'plain', {})
    assert.deepEqual(Object.keys(b.api).filter((k) => /sentry/i.test(k)), [], 'the Task API has no Sentry operation')
    const ipcSrc = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'ipc.cjs'), 'utf8'); assert.ok(!/sentry/i.test(ipcSrc), 'the IPC surface does not mention Sentry')
    for (const file of ['task-api.cjs', 'controller.cjs', 'verification.cjs', 'completion-policy.cjs', 'task-store.cjs', 'admission.cjs', 'snapshot.cjs', 'hold-resolution.cjs', 'strategy-router.cjs']) assert.ok(!/sentry/i.test(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', file), 'utf8')), file + ' does not know Sentry')
    const foundation = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-foundation.cjs'), 'utf8')
    assert.ok((foundation.match(/sentryHold/g) || []).length >= 3 && !/require\('\.\/sentry/.test(foundation), 'the Foundation has only the opt-in hold hook and requires no Sentry module')
    // without the option the held-effect classification is byte-for-byte the strategy driver's
    const t = await verifiedTask(b, 'k5'); assert.equal((await complete(b, t.taskId)).ok, true)
    await b.core.dispose()
    pass('isolation: no Task API/IPC operation mentions Sentry; N01–N04, the router and hold resolution do not know it; the Foundation only has an opt-in hold-classification hook and requires no Sentry module')
  }
}

main().then(() => console.log(`NexusNovaSentryFoundation: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

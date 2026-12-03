'use strict'

/**
 * Nova ↔ Sentry integration — the verifier end to end against the DETERMINISTIC fake `sentry` executable (spawned through the same
 * argv-array path as the real CLI): adaptive profiles, revision binding, diff/scope/Targeted QA, the feature ledger, explicit
 * revision selection, locking, result ingestion and every non-clean outcome. Fake agents only; no provider, no network.
 * Crash/recovery and uncertain-outcome behaviour is in NexusNovaSentry.Recovery.Tests.cjs; the real macOS/Lima broker is exercised
 * by the disposable harness (tests/live/NexusNovaSentry.Lima.mjs), which is outside the production lane.
 */

const assert = require('node:assert/strict')
const path = require('node:path')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const L = require(path.join(NX, 'sentry-ledger.cjs'))
const Kit = require('./lib/SentryTestKit.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

const modules = (n) => { const f = {}; for (let i = 0; i < n; i += 1) f['src/m' + i + '.js'] = 'module.exports = ' + i + '\n'; return f }
const BASE = () => ({ ...modules(12), 'src/app.js': "const u = require('./util')\nmodule.exports = u\n", 'src/util.js': 'module.exports = 1\n', 'src/types.js': 'module.exports = {}\n', 'src/svc/a.js': "require('../util')\n", 'src/svc/b.js': "require('../util')\n", 'README.md': '# feature\n', 'package.json': '{"name":"f"}\n' })
const ULID = (p, c) => p + '_' + c.repeat(26)

/** A feature with N registered tasks, a verifier and the kit. */
function setup(options = {}) {
  const kit = Kit.createKit({ label: options.label || 'v', fake: options.fake })
  const v = kit.makeVerifier(options.verifier)
  const reg = v.registerFeature({ multiTask: options.multiTask !== false, principal: { kind: 'controller' } })
  assert.equal(reg.ok, true)
  const featureId = reg.data.featureId
  const tasks = []
  for (let i = 0; i < (options.tasks || 3); i += 1) { const taskId = Kit.taskId(); assert.equal(v.registerTask(featureId, taskId).ok, true); tasks.push({ taskId, attemptId: Kit.attemptId() }) }
  return { kit, v, featureId, tasks }
}
const verify = (ctx, i, candidate, extra = {}) => ctx.v.verify({ featureId: ctx.featureId, taskId: ctx.tasks[i].taskId, attemptId: ctx.tasks[i].attemptId, candidate, prompt: 'implement the feature step ' + (i + 1), ...extra })
const accept = (ctx, i, outcome = 'passed') => ctx.v.accept({ featureId: ctx.featureId, taskId: ctx.tasks[i].taskId, attemptId: ctx.tasks[i].attemptId, n03: { outcome, verdictDigest: Kit.sha256('verdict' + i) } })
const runsOf = (ctx) => Object.values(ctx.kit.fake.state().projects).flatMap((p) => Object.values(p.runs))
const callsOf = (ctx, prefix) => ctx.kit.fake.calls().filter((c) => c.startsWith(prefix)).length
const attemptOf = (ctx, i) => ctx.v.view(ctx.featureId).attempts[ctx.tasks[i].taskId + '/' + ctx.tasks[i].attemptId]

async function main() {
  // ═══ 1. small standalone task: deterministic only, no Sentry at all ═══
  {
    const ctx = setup({ label: 'small', multiTask: false, tasks: 1 })
    const base = ctx.kit.store.candidate({ 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'README.md': 'r\n' })
    const cand = ctx.kit.store.candidate({ 'src/a.js': 'a2\n', 'src/b.js': 'b\n', 'README.md': 'r\n' })
    const r = await verify(ctx, 0, cand, { baseCandidate: base, prompt: 'fix the off-by-one in a.js' })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.profile, 'deterministic-only'); assert.equal(r.data.disposition, 'not-required'); assert.equal(r.data.runId, null)
    assert.deepEqual(ctx.kit.fake.calls(), [], 'a deterministic-only task makes no Sentry call at all')
    assert.equal(accept(ctx, 0).ok, true)
    assert.equal(ctx.kit.journal.log.observations.some((o) => o.kind === 'sentry-verification-plan' && o.payload.profile === 'deterministic-only'), true, 'the decision is recorded as a trusted observation')
    // the same task without a known baseline diff cannot be exempted
    const ctx2 = setup({ label: 'small2', multiTask: false, tasks: 1 })
    const r2 = await verify(ctx2, 0, ctx2.kit.store.candidate({ 'src/a.js': 'a2\n' }), { prompt: 'fix a' })
    assert.equal(r2.ok, true); assert.equal(r2.data.profile, 'full-fast', 'an unknown diff is never exempt')
    pass('small, bounded, low-risk standalone task: deterministic-only with no Sentry call; an unknown diff is not exempt')
  }

  // ═══ 2. larger standalone task: Full Fast; preflight precedes every mutation; explicit revision; evidence bound ═══
  {
    const ctx = setup({ label: 'large', multiTask: false, tasks: 1 })
    const r = await verify(ctx, 0, ctx.kit.store.candidate(BASE()), { prompt: 'build a service' })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.profile, 'full-fast'); assert.equal(r.data.positionKind, 'standalone'); assert.equal(r.data.disposition, 'evidence-accepted'); assert.equal(r.data.usable, true)
    const calls = ctx.kit.fake.calls()
    assert.ok(calls.indexOf('capabilities') >= 0 && calls.indexOf('capabilities') < calls.findIndex((c) => c.startsWith('project add')), 'capabilities are checked before the first mutation: ' + calls.join(' | '))
    const run = runsOf(ctx)[0]
    assert.equal(run.mode, 'full'); assert.equal(run.depth, 'fast'); assert.equal(run.revisionId, r.data.revisionId, 'the scan is bound explicitly to the revision'); assert.ok(run.instructions.includes('NEXUS-CORRELATION nx-'))
    const a = attemptOf(ctx, 0); const rev = ctx.v.view(ctx.featureId).revisions[r.data.revisionId]
    assert.equal(rev.contentHash, a.expectedHash, 'the contentHash read back equals the hash Nexus computed for the candidate'); assert.equal(rev.hashMatches, true)
    assert.equal(r.data.providerVerified, false, 'fake agents are never provider verification'); assert.equal(r.data.evidence.evidenceClass, 'fake-agent')
    assert.ok(ctx.kit.journal.log.effects.some((e) => e.kind === 'sentry-project-add' && e.state === 'succeeded') && ctx.kit.journal.log.effects.some((e) => e.kind === 'sentry-run-start' && e.state === 'succeeded'), 'the external effects are journaled as N01 effects with their outcomes')
    assert.ok(ctx.kit.journal.log.observations.some((o) => o.kind === 'sentry-verification-outcome' && o.payload.disposition === 'evidence-accepted' && o.payload.providerVerified === false))
    assert.equal(ctx.v.view(ctx.featureId).lease, null, 'the lease is released')
    // fake evidence is refused when the composition does not allow it (production posture)
    const prod = setup({ label: 'prod', multiTask: false, tasks: 1, verifier: { allowFakeEvidence: false } })
    const rp = await verify(prod, 0, prod.kit.store.candidate(BASE()), { prompt: 'build' })
    assert.equal(rp.ok, true); assert.equal(rp.data.disposition, 'evidence-rejected'); assert.ok(rp.data.evidence.reasons.includes('fake-agent-evidence-not-allowed')); assert.equal(rp.data.usable, false)
    assert.equal(accept(prod, 0).ok, false, 'rejected evidence cannot be accepted')
    // a real-looking adapter is accepted and recorded as a provider-verification candidate
    const real = setup({ label: 'real', multiTask: false, tasks: 1, fake: { state: { adapterId: 'opencode' } }, verifier: { allowFakeEvidence: false } })
    const rr = await verify(real, 0, real.kit.store.candidate(BASE()), { prompt: 'build' })
    assert.equal(rr.data.disposition, 'evidence-accepted'); assert.equal(rr.data.providerVerified, true); assert.equal(rr.data.evidence.evidenceClass, 'real-provider-candidate')
    pass('larger standalone task: Full Fast, capabilities before any mutation, run bound to the revision, hash read back equals the computed one, fake evidence never provider verification')
  }

  // ═══ 3. multi-task feature: A1 Full Fast, A2/A3 Targeted Fast with the right diff, final Full Full without a new revision ═══
  {
    const ctx = setup({ label: 'feature', tasks: 3 })
    const c1 = ctx.kit.store.candidate(BASE())
    const r1 = await verify(ctx, 0, c1)
    assert.equal(r1.ok, true, JSON.stringify(r1)); assert.equal(r1.data.profile, 'full-fast'); assert.equal(r1.data.positionKind, 'feature-first')
    assert.equal(accept(ctx, 0).ok, true)
    assert.equal(accept(ctx, 0).data.accepted, true, 'idempotent'); assert.equal(callsOf(ctx, 'project add'), 1)
    // A2: new revision, correct diff, Targeted Fast
    const c2 = ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'module.exports = 33\n', 'src/new.js': 'module.exports = "n"\n' })
    const r2 = await verify(ctx, 1, c2)
    assert.equal(r2.ok, true, JSON.stringify(r2)); assert.equal(r2.data.profile, 'targeted-fast'); assert.equal(r2.data.positionKind, 'feature-subsequent'); assert.notEqual(r2.data.revisionId, r1.data.revisionId, 'a changed candidate gets a new revision')
    let a2 = attemptOf(ctx, 1); assert.deepEqual(a2.plan.scope.paths, ['src/m3.js', 'src/new.js']); assert.equal(a2.baseline.candidateId, c1.candidateId, 'the baseline is the accepted A1 candidate')
    let fakeRun = runsOf(ctx).find((x) => x.id === r2.data.runId)
    assert.deepEqual([fakeRun.mode, fakeRun.depth, fakeRun.revisionId, fakeRun.paths.join(',')], ['targeted', 'fast', r2.data.revisionId, 'src/m3.js,src/new.js'])
    assert.equal(callsOf(ctx, 'project update'), 1); assert.equal(callsOf(ctx, 'project add'), 1, 'the feature reuses its one Sentry project')
    assert.equal(accept(ctx, 1).ok, true)
    // A3: next revision, still targeted, baseline = A2
    const c3 = ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'module.exports = 33\n', 'src/new.js': 'module.exports = "n"\n', 'src/m5.js': 'module.exports = 555\n' })
    const r3 = await verify(ctx, 2, c3)
    assert.equal(r3.data.profile, 'targeted-fast'); assert.equal(attemptOf(ctx, 2).baseline.candidateId, c2.candidateId); assert.deepEqual(attemptOf(ctx, 2).plan.scope.paths, ['src/m5.js'])
    assert.equal(accept(ctx, 2).ok, true)
    const view = ctx.v.view(ctx.featureId)
    assert.equal(Object.keys(view.revisions).length, 3); assert.deepEqual(view.accepted.map((x) => x.taskId), ctx.tasks.map((t) => t.taskId)); assert.equal(view.baseline.taskId, ctx.tasks[2].taskId)
    assert.equal(new Set(Object.values(view.runs).map((r) => r.revisionId)).size, 3, 'each run is bound to its own revision; earlier associations are preserved')
    // the final Full Full needs authoritative completion
    assert.equal((await ctx.v.verifyFinal({ featureId: ctx.featureId })).code, 'FEATURE_NOT_COMPLETED')
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: { kind: 'agent', claim: 'the feature is complete' } }).code, 'UNTRUSTED_AUTHORITY')
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: undefined }).code, 'UNTRUSTED_AUTHORITY')
    ctx.kit.journal.states.set(ctx.tasks[0].taskId, 'complete'); ctx.kit.journal.states.set(ctx.tasks[2].taskId, 'ready_to_complete')
    ctx.kit.journal.states.set(ctx.tasks[1].taskId, 'executing')
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: { kind: 'controller' } }).code, 'COMPLETION_REFUSED', 'a task that is not authoritatively ready/complete in its own journal blocks completion')
    ctx.kit.journal.states.set(ctx.tasks[1].taskId, 'ready_to_complete')
    assert.equal(ctx.v.view(ctx.featureId).finalRequired, false)
    assert.equal(ctx.v.completeFeature({ featureId: ctx.featureId, authority: { kind: 'controller' } }).ok, true)
    assert.equal(ctx.v.view(ctx.featureId).finalRequired, true)
    const updatesBefore = callsOf(ctx, 'project update'); const addsBefore = callsOf(ctx, 'project add')
    const fin = await ctx.v.verifyFinal({ featureId: ctx.featureId })
    assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(fin.data.profile, 'full-full'); assert.equal(fin.data.positionKind, 'feature-final'); assert.equal(fin.data.disposition, 'evidence-accepted')
    assert.equal(callsOf(ctx, 'project update'), updatesBefore, 'the final QA reuses the existing final revision: no update'); assert.equal(callsOf(ctx, 'project add'), addsBefore)
    assert.equal(Object.keys(ctx.v.view(ctx.featureId).revisions).length, 3, 'no unnecessary revision')
    fakeRun = runsOf(ctx).find((x) => x.id === fin.data.runId); assert.deepEqual([fakeRun.mode, fakeRun.depth, fakeRun.revisionId], ['full', 'full', r3.data.revisionId])
    assert.equal(ctx.v.view(ctx.featureId).finalRequired, false); assert.equal(ctx.v.view(ctx.featureId).finalDone, true)
    assert.equal((await ctx.v.verifyFinal({ featureId: ctx.featureId })).code, 'FINAL_ALREADY_DONE')
    pass('feature: A1 Full Fast (new project+revision), A2 and A3 Targeted Fast with the exact derived diff against the accepted baseline, one project, one revision per candidate, final Full Full on the existing revision (no redundant update)')

    // the feature ledger distinguishes per-task verification, baseline, revisions, findings and the final-QA state
    assert.ok(view.tasks.every((t) => t.accepted) && view.sentryBaseline.taskId === ctx.tasks[2].taskId)
    assert.equal(view.outstandingFindings.length, 0); assert.equal(view.health, 'ok')
    pass('ledger view: per-task acceptance, baseline, current revision, outstanding findings and whether the final QA is still required')
  }

  // ═══ 4. failed and unaccepted attempts stay distinct from accepted feature progress ═══
  {
    const ctx = setup({ label: 'failed', tasks: 3 })
    const c1 = ctx.kit.store.candidate(BASE())
    await verify(ctx, 0, c1); accept(ctx, 0)
    void c1
    const ctxB = setup({ label: 'failed2', tasks: 3, verifier: { extra: { runNote: 'E2E-SCENARIO:partial' } } })
    const cb1 = ctxB.kit.store.candidate(BASE())
    const okRun = await ctxB.v.verify({ featureId: ctxB.featureId, taskId: ctxB.tasks[0].taskId, attemptId: ctxB.tasks[0].attemptId, candidate: cb1, prompt: 'p' })
    assert.equal(okRun.data.disposition, 'evidence-rejected', 'a partial run is never accepted evidence'); assert.equal(okRun.data.runStatus, 'partial')
    assert.equal(accept(ctxB, 0).code, 'VERIFICATION_NOT_USABLE'); assert.equal(ctxB.v.view(ctxB.featureId).accepted.length, 0, 'an unaccepted attempt is not feature progress')
    // a later task is therefore still the FIRST accepted baseline: position is derived from accepted progress, not from labels
    const rNext = await ctxB.v.verify({ featureId: ctxB.featureId, taskId: ctxB.tasks[1].taskId, attemptId: ctxB.tasks[1].attemptId, candidate: ctxB.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }), prompt: 'p' })
    assert.equal(rNext.data.positionKind, 'feature-first'); assert.equal(rNext.data.profile, 'full-fast')
    pass('failed/unaccepted attempts never become feature progress; the position of a task derives from accepted baseline progress, not from its label or order')

    // the diff baseline of a later task is the last ACCEPTED candidate, not the last imported Sentry revision
    const ctxC = setup({ label: 'baseline', tasks: 3 })
    const k1 = ctxC.kit.store.candidate(BASE()); await verify(ctxC, 0, k1); accept(ctxC, 0)
    const kFailed = ctxC.kit.store.candidate({ ...BASE(), 'src/m4.js': 'FAILED ATTEMPT\n' })
    const rFailed = await verify(ctxC, 1, kFailed)
    assert.equal(rFailed.ok, true)
    ctxC.v.reject({ featureId: ctxC.featureId, taskId: ctxC.tasks[1].taskId, attemptId: ctxC.tasks[1].attemptId, reason: 'n03 failed' })
    const lastImported = ctxC.v.view(ctxC.featureId).currentRevisionId
    assert.equal(lastImported, rFailed.data.revisionId, 'Sentry\'s last imported revision belongs to the failed attempt')
    const kNext = ctxC.kit.store.candidate({ ...BASE(), 'src/m6.js': 'second try\n' })
    const rNext2 = await verify(ctxC, 2, kNext)
    const aN = attemptOf(ctxC, 2)
    assert.equal(aN.baseline.candidateId, k1.candidateId, 'the baseline is the accepted A1 candidate'); assert.deepEqual(aN.plan.scope.paths, ['src/m6.js'], 'the diff is computed against the accepted baseline, not against the failed attempt that Sentry last imported')
    assert.notEqual(rNext2.data.revisionId, lastImported)
    pass('diff baseline: the previous accepted candidate, never "the last imported Sentry revision"')
  }

  // ═══ 5. escalation: shared interface, deleted/renamed/excluded files ═══
  {
    const ctx = setup({ label: 'escalate', tasks: 6 })
    const c1 = ctx.kit.store.candidate(BASE()); await verify(ctx, 0, c1); accept(ctx, 0)
    // a changed shared interface (imported by 4 files) escalates to Full QA
    const r = await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/util.js': 'module.exports = 2\n' }))
    assert.equal(r.data.profile, 'full-fast'); assert.ok(attemptOf(ctx, 1).plan.escalations.includes('shared-interface-changed')); assert.deepEqual(runsOf(ctx).find((x) => x.id === r.data.runId).paths, [])
    assert.equal(runsOf(ctx).find((x) => x.id === r.data.runId).mode, 'full'); accept(ctx, 1)
    // a deleted file: its path is never targeted, the run stays targeted when nothing imported it
    const afterUtil = { ...BASE(), 'src/util.js': 'module.exports = 2\n' }
    const del = { ...afterUtil }; delete del['src/m9.js']; del['src/m1.js'] = 'changed\n'
    const rd = await verify(ctx, 2, ctx.kit.store.candidate(del))
    assert.equal(rd.data.profile, 'targeted-fast'); assert.deepEqual(attemptOf(ctx, 2).plan.scope.paths, ['src/m1.js']); assert.ok(attemptOf(ctx, 2).plan.scope.changed.deleted.includes('src/m9.js')); assert.ok(!attemptOf(ctx, 2).plan.scope.paths.includes('src/m9.js'))
    assert.equal(accept(ctx, 2).ok, true)
    // a deleted file that others import: escalate to Full
    const del2 = { ...del }; delete del2['src/svc/a.js']; del2['src/app.js'] = "const u = require('./util')\nrequire('./svc/a')\nmodule.exports = u\n"
    const base2 = { ...del, 'src/app.js': "const u = require('./util')\nrequire('./svc/a')\nmodule.exports = u\n" }
    const rBase = await verify(ctx, 3, ctx.kit.store.candidate(base2)); assert.equal(rBase.data.profile, 'targeted-fast'); accept(ctx, 3)
    const delImported = { ...base2 }; delete delImported['src/svc/a.js']
    const rdi = await verify(ctx, 4, ctx.kit.store.candidate(delImported))
    assert.equal(rdi.data.profile, 'full-fast'); assert.ok(attemptOf(ctx, 4).plan.escalations.includes('deleted-file-with-importers'))
    accept(ctx, 4)
    // a rename with importers: new path targeted at most, old path never; escalates
    const ctxR = setup({ label: 'rename', tasks: 3 })
    const r0 = { ...BASE(), 'src/lonely.js': 'unique lonely content\n' }; await verify(ctxR, 0, ctxR.kit.store.candidate(r0)); accept(ctxR, 0)
    const ren = { ...r0 }; delete ren['src/lonely.js']; ren['src/renamed.js'] = 'unique lonely content\n'
    const rr = await verify(ctxR, 1, ctxR.kit.store.candidate(ren))
    assert.equal(rr.data.profile, 'targeted-fast'); assert.deepEqual(attemptOf(ctxR, 1).plan.scope.paths, ['src/renamed.js']); assert.deepEqual(attemptOf(ctxR, 1).plan.scope.changed.renamed, [{ from: 'src/lonely.js', to: 'src/renamed.js' }])
    pass('escalation: a changed shared interface or a deleted file with importers escalates to Full; deleted and renamed-from paths are never targeted; a rename targets only the new path')

    // excluded-only change and an unchanged candidate: no relevant change, so NO project update and the existing revision is reused
    const ctxE = setup({ label: 'excluded', tasks: 3 })
    const e1 = ctxE.kit.store.candidate(BASE()); const re1 = await verify(ctxE, 0, e1); accept(ctxE, 0)
    const updatesBefore = callsOf(ctxE, 'project update')
    const re2 = await verify(ctxE, 1, ctxE.kit.store.candidate({ ...BASE(), 'node_modules/dep/index.js': 'x\n', 'dist/out.js': 'o\n', 'build.log': 'l\n' }))
    assert.equal(re2.ok, true, JSON.stringify(re2)); assert.equal(re2.data.revisionId, re1.data.revisionId, 'the existing revision is reused'); assert.equal(callsOf(ctxE, 'project update'), updatesBefore, 'no redundant project update when no relevant source content changed')
    assert.equal(attemptOf(ctxE, 1).plan.scope.excludedOnly, true); assert.equal(re2.data.profile, 'full-fast', 'an empty scope is never a Targeted scan'); assert.equal(Object.keys(ctxE.v.view(ctxE.featureId).revisions).length, 1)
    accept(ctxE, 1)
    const re3 = await verify(ctxE, 2, ctxE.kit.store.candidate(BASE()))
    assert.equal(re3.data.revisionId, re1.data.revisionId); assert.equal(callsOf(ctxE, 'project update'), updatesBefore)
    pass('no redundant update: an excluded-only or unchanged candidate reuses Sentry\'s existing revision (an identical update would create a new revision with the same hash)')
  }

  // ═══ 6. wrong or missing data from Sentry ═══
  {
    // the revision Sentry creates has another contentHash than the candidate: no run
    const sha64 = (v) => require('node:crypto').createHash('sha256').update(v).digest('hex')
    const ctx2 = setup({ label: 'hash2', tasks: 2 })
    await verify(ctx2, 0, ctx2.kit.store.candidate(BASE())); accept(ctx2, 0)
    ctx2.kit.fake.fault('forceHash', sha64('other'))
    const runsBefore = runsOf(ctx2).length
    const bad = await verify(ctx2, 1, ctx2.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }))
    assert.equal(bad.ok, false); assert.equal(bad.code, 'REVISION_HASH_MISMATCH'); assert.equal(runsOf(ctx2).length, runsBefore, 'no run is started on an import that is not the candidate')
    const vw = ctx2.v.view(ctx2.featureId); assert.equal(Object.values(vw.revisions).filter((x) => x.hashMatches === false).length, 1); assert.equal(attemptOf(ctx2, 1).revisionId, null)
    pass('revision binding: an import whose contentHash differs from the candidate\'s computed hash is recorded, never bound, and no run starts on it')

    // revision identity changed outside Nexus: hold (exclusive ownership is broken)
    const ctx3 = setup({ label: 'external', tasks: 2 })
    await verify(ctx3, 0, ctx3.kit.store.candidate(BASE())); accept(ctx3, 0)
    const dir = Kit.tmp('ext'); require('node:fs').writeFileSync(path.join(dir, 'x.txt'), 'outside')
    ctx3.kit.fake.externalUpdate(ctx3.v.view(ctx3.featureId).projectId, dir)
    const callsBefore = ctx3.kit.fake.calls().length
    const ext = await verify(ctx3, 1, ctx3.kit.store.candidate({ ...BASE(), 'src/m2.js': 'x\n' }))
    assert.equal(ext.ok, false); assert.equal(ext.code, 'SENTRY_PROJECT_CHANGED'); assert.ok(!ctx3.kit.fake.calls().slice(callsBefore).some((c) => c.startsWith('project update') || c.startsWith('run start')), 'nothing is issued against a project changed outside Nexus')
    assert.equal(ctx3.v.view(ctx3.featureId).holds.length, 1)
    pass('exclusive ownership: a Sentry project changed outside Nexus (unrecorded revision/current revision) is held, never updated or scanned')

    // each single sign of a change made outside Nexus is enough on its own: (a) only the current-revision pointer moved to an older recorded revision
    const ptr = setup({ label: 'pointer', tasks: 3 })
    await verify(ptr, 0, ptr.kit.store.candidate(BASE())); accept(ptr, 0); await verify(ptr, 1, ptr.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' })); accept(ptr, 1)
    ptr.kit.fake.repointCurrent(ptr.v.view(ptr.featureId).projectId, 0)
    const callsP = ptr.kit.fake.calls().length
    const rp1 = await verify(ptr, 2, ptr.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n', 'src/m2.js': 'y\n' }))
    assert.equal(rp1.code, 'SENTRY_PROJECT_CHANGED'); assert.equal(rp1.details.recorded !== rp1.details.observed, true); assert.ok(!ptr.kit.fake.calls().slice(callsP).some((c) => /^(project update|run start)/.test(c)))
    // (b) a revision Nexus never recorded appeared while the current pointer did not move
    const stray = setup({ label: 'stray', tasks: 2 }); await verify(stray, 0, stray.kit.store.candidate(BASE())); accept(stray, 0)
    stray.kit.fake.addStrayRevision(stray.v.view(stray.featureId).projectId)
    const callsS = stray.kit.fake.calls().length
    const rs1 = await verify(stray, 1, stray.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }))
    assert.equal(rs1.code, 'SENTRY_PROJECT_CHANGED'); assert.equal(rs1.details.count, 1); assert.ok(!stray.kit.fake.calls().slice(callsS).some((c) => /^(project update|run start)/.test(c)))
    pass('exclusive ownership, each sign alone: a moved current-revision pointer or an unrecorded revision (with the pointer unmoved) stops everything before any update or run')

    // a result whose run does not carry the Nexus correlation nonce is another run's result, never adopted
    const nn = setup({ label: 'nonce', tasks: 1, multiTask: false }); nn.kit.fake.fault('resultInstructionsStripped', true)
    const rn = await verify(nn, 0, nn.kit.store.candidate(BASE()))
    assert.equal(rn.ok, true); assert.equal(rn.data.disposition, 'evidence-rejected'); assert.ok(rn.data.evidence.reasons.includes('correlation-nonce-missing')); assert.equal(rn.data.usable, false)
    pass('a canonical result without the run\'s correlation nonce is rejected (it could be another run\'s result)')

    // cross-feature / cross-project confusion
    // two features of one Controller sharing one ledger root: B's import must never adopt A's project
    const shared = Kit.createKit({ label: 'confShared' })
    const vS = shared.makeVerifier()
    const fa = vS.registerFeature({ principal: { kind: 'controller' } }).data.featureId; const fb = vS.registerFeature({ principal: { kind: 'controller' } }).data.featureId
    const ta = Kit.taskId(); const tb = Kit.taskId(); vS.registerTask(fa, ta); vS.registerTask(fb, tb)
    const ra = await vS.verify({ featureId: fa, taskId: ta, attemptId: Kit.attemptId(), candidate: shared.store.candidate(BASE()), prompt: 'a' })
    assert.equal(ra.ok, true)
    shared.fake.fault('addReturnsExisting', { projectId: shared.fake.state().projects ? Object.keys(shared.fake.state().projects)[0] : null })
    const rb = await vS.verify({ featureId: fb, taskId: tb, attemptId: Kit.attemptId(), candidate: shared.store.candidate({ ...BASE(), 'src/other.js': 'b' }), prompt: 'b' })
    assert.equal(rb.ok, false); assert.equal(rb.code, 'PROJECT_CONFUSION'); assert.notEqual(vS.view(fb).projectId, vS.view(fa).projectId)
    assert.equal(shared.ledger.projectOwner(vS.view(fa).projectId), fa)
    assert.equal(runsOf({ kit: shared }).length, 1, 'no run was started for the confused feature')
    pass('cross-feature confusion: a Sentry project already bound to another feature is never adopted; each feature owns its own project, revisions and runs')

    // a hand-planned scope that is not valid for the revision never reaches `run start` (it would fail later without a reason)
    const ctxP = setup({ label: 'badpath', tasks: 2 })
    await verify(ctxP, 0, ctxP.kit.store.candidate(BASE())); accept(ctxP, 0)
    const cand = ctxP.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' })
    const key = ctxP.tasks[1].taskId + '/' + ctxP.tasks[1].attemptId
    const c1v = ctxP.v.view(ctxP.featureId).baseline
    ctxP.kit.ledger.append(ctxP.featureId, 'plan_recorded', { attemptKey: key, taskId: ctxP.tasks[1].taskId, attemptId: ctxP.tasks[1].attemptId, candidate: cand, expectedHash: (() => { const S2 = require(path.join(NX, 'sentry-scope.cjs')); const o = ctxP.kit.store.open(cand); return S2.expectedContentHash(S2.importedTree(S2.treeOf(o.manifest, o.sizeOf))) })(), positionKind: 'feature-subsequent', profile: 'targeted-fast', policyVersion: '1.0.0', policyDigest: 'x'.repeat(64).replace(/x/g, 'a'), baseline: { candidateId: c1v.candidate.candidateId, snapshotDigest: c1v.candidate.snapshotDigest }, plan: { mode: 'targeted', depth: 'fast', agents: ['opencode'], timeoutMs: 60000, allowFakeEvidence: true, scope: { paths: ['src/deleted-long-ago.js'] } } })
    const runsBefore2 = runsOf(ctxP).length
    const rp = await ctxP.v.verify({ featureId: ctxP.featureId, taskId: ctxP.tasks[1].taskId, attemptId: ctxP.tasks[1].attemptId, candidate: cand })
    assert.equal(rp.ok, false); assert.equal(rp.code, 'INVALID_TARGET_SCOPE')
    assert.equal(runsOf(ctxP).length, runsBefore2, 'no run was created for an invalid scope')
    pass('invalid paths are caught before `run start`: no run is created for a scope that Sentry would accept and then fail without a diagnostic')

    // a run that nevertheless fails before execution (zero agent runs) is a distinct, non-acceptable outcome
    const ctxF = setup({ label: 'preexec', tasks: 1 })
    ctxF.kit.fake.fault('forceInvalidPaths', true)
    const rf = await verify(ctxF, 0, ctxF.kit.store.candidate(BASE()))
    assert.equal(rf.ok, true); assert.equal(rf.data.disposition, 'evidence-rejected'); assert.equal(rf.data.evidence.outcome, 'pre-execution-failure'); assert.equal(rf.data.usable, false); assert.equal(accept(ctxF, 0).ok, false)
    pass('a run that fails with zero agent runs is a pre-execution failure: terminal, never acceptable evidence')
  }

  // ═══ 7. result ingestion: findings, partial/failed/cancelled, size, missing, malformed, wrong identity ═══
  {
    const run = async (label, scenarioNote, faults = {}, verifierOpts = {}) => {
      const ctx = setup({ label, tasks: 1, multiTask: false, verifier: { extra: scenarioNote ? { runNote: scenarioNote } : {}, ...verifierOpts } })
      for (const [k, val] of Object.entries(faults)) ctx.kit.fake.fault(k, val)
      const r = await verify(ctx, 0, ctx.kit.store.candidate(BASE()))
      return { ctx, r }
    }
    // a completed scan with findings: accepted evidence, findings preserved per agent, never a merged verdict
    let { ctx, r } = await run('findings', 'E2E-SCENARIO:findings', {}, { agents: ['opencode', 'glm'] })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.disposition, 'evidence-accepted', 'a completed scan may contain findings'); assert.equal(r.data.evidence.findingCount, 2)
    const vw = ctx.v.view(ctx.featureId)
    assert.equal(vw.outstandingFindings.length, 2); assert.deepEqual(vw.outstandingFindings.map((f) => f.sourceAgentStackId).sort(), ['stack_glm_main', 'stack_opencode_main']); assert.deepEqual(vw.outstandingFindings.map((f) => f.severity).sort(), ['high', 'low']); assert.ok(vw.outstandingFindings.every((f) => f.confidence === 'probable' && f.state === 'outstanding' && f.revisionId === r.data.revisionId))
    assert.ok(!JSON.stringify(vw).includes('/Users/someone'), 'host paths are redacted before storage'); assert.ok(!('verdict' in r.data) && !('clean' in r.data))
    pass('a completed scan with findings: accepted evidence, findings kept per agent with severity, confidence and run/revision binding, outstanding for triage, host paths redacted, no merged verdict')

    for (const [label, note, status] of [['partial', 'E2E-SCENARIO:partial', 'partial'], ['failed', 'E2E-SCENARIO:failed', 'failed']]) {
      ({ ctx, r } = await run(label, note, {}, { agents: ['opencode', 'glm'] }))
      assert.equal(r.ok, true); assert.equal(r.data.runStatus, status); assert.equal(r.data.disposition, 'evidence-rejected'); assert.equal(r.data.usable, false); assert.equal(accept(ctx, 0).ok, false, status + ' is never a clean scan')
    }
    pass('partial and failed runs conclude evidence-rejected and can never be accepted as a clean scan')

    // too large: evidence NOT obtained
    ;({ ctx, r } = await run('big', null, { resultTooLarge: true }))
    assert.equal(r.ok, true); assert.equal(r.data.disposition, 'evidence-unavailable'); assert.equal(r.data.usable, false); assert.ok(r.data.evidence.reasons.some((x) => x.startsWith('canonical-result-not-retrievable'))); assert.equal(accept(ctx, 0).code, 'VERIFICATION_NOT_USABLE')
    ;({ ctx, r } = await run('missing', null, { resultMissing: true })); assert.equal(r.data.disposition, 'evidence-unavailable'); assert.equal(r.data.usable, false)
    ;({ ctx, r } = await run('malformed', null, { resultMalformed: true })); assert.equal(r.data.disposition, 'evidence-unavailable'); assert.equal(r.data.usable, false)
    pass('an oversized, missing or malformed canonical result is evidence-unavailable: never a success, never acceptable')

    // wrong identities
    const c2 = setup({ label: 'wrongsnap2', tasks: 2 }); await verify(c2, 0, c2.kit.store.candidate(BASE())); accept(c2, 0)
    c2.kit.fake.fault('wrongSnapshotRevision', true)
    const w = await verify(c2, 1, c2.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }))
    assert.equal(w.data.disposition, 'evidence-rejected'); assert.ok(w.data.evidence.reasons.includes('snapshot-revision-mismatch')); assert.equal(w.data.usable, false)
    const c3 = setup({ label: 'wrongrev', tasks: 2 }); await verify(c3, 0, c3.kit.store.candidate(BASE())); accept(c3, 0)
    c3.kit.fake.fault('wrongRevisionInResult', true)
    const w3 = await verify(c3, 1, c3.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }))
    assert.equal(w3.data.disposition, 'evidence-rejected'); assert.ok(w3.data.evidence.reasons.includes('revision-id-mismatch')); assert.equal(w3.data.usable, false)
    ;({ ctx, r } = await run('mixed', null, { mixedAdapters: true }, { agents: ['opencode', 'glm'] })); assert.equal(r.data.disposition, 'evidence-rejected'); assert.ok(r.data.evidence.reasons.includes('mixed-adapter-classes'))
    const nh = setup({ label: 'nohash2', tasks: 1, multiTask: false, fake: { state: { hashVersion: null } } }); const rnh = await verify(nh, 0, nh.kit.store.candidate(BASE()))
    assert.equal(rnh.data.disposition, 'evidence-rejected'); assert.ok(rnh.data.evidence.reasons.includes('hash-version-not-2'))
    pass('a result with another snapshot/revision identity, mixed adapter classes or no hashVersion 2 is rejected evidence')

    // cancelled by Nexus after the monitoring deadline: asynchronous cancellation, terminal state waited for
    ;({ ctx, r } = await run('cancel', 'E2E-SCENARIO:hold'))
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.runStatus, 'cancelled'); assert.equal(r.data.disposition, 'evidence-rejected')
    const vc = ctx.v.view(ctx.featureId); assert.ok(Object.values(vc.effects).some((e) => e.kind === 'run-cancel' && e.state === 'succeeded')); assert.equal(vc.lease, null); assert.equal(vc.unresolvedEffects.length, 0)
    pass('cancellation: after the monitor deadline Nexus cancels, waits for the terminal cancelled state and records it; the evidence is rejected and the lease released')
  }

  // ═══ 8. installation and runtime compatibility: nothing is mutated on a mismatch ═══
  {
    const mismatch = async (label, fakeState, verifierOpts, code) => {
      const ctx = setup({ label, tasks: 1, multiTask: false, fake: { state: fakeState }, verifier: verifierOpts })
      const r = await verify(ctx, 0, ctx.kit.store.candidate(BASE()))
      assert.equal(r.ok, false, label); assert.equal(r.code, code, label + ': ' + JSON.stringify(r).slice(0, 200))
      assert.ok(!ctx.kit.fake.calls().some((c) => /^(project add|project update|run start)/.test(c)), label + ': no mutating call was made: ' + ctx.kit.fake.calls().join(' | '))
      assert.equal(ctx.v.view(ctx.featureId).unresolvedEffects.length, 0); return ctx
    }
    await mismatch('contract2', { cliContractVersion: 2 }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('ipc2', { ipcProtocolVersion: 2 }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('version', { productVersion: '9.9.9' }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('direct', { productVersion: null }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('nofeature', { features: { projectLifecycle: true, targetedExecution: false, runDepth: true, runCancellation: true, realAgentExecution: true } }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('noasync', { topLevel: { asyncRunStart: false, runResultExport: true } }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('noexport', { topLevel: { asyncRunStart: true, runResultExport: false } }, {}, 'CAPABILITY_MISMATCH')
    await mismatch('noprobe', {}, { noProbe: true }, 'RUNTIME_CONFIG_UNVERIFIED')
    await mismatch('includeall', {}, { runtimeProbe: async () => ({ includeAllImport: '1' }) }, 'RUNTIME_CONFIG_INCOMPATIBLE')
    await mismatch('probe-unknown', {}, { runtimeProbe: async () => ({ includeAllImport: 'unknown' }) }, 'RUNTIME_CONFIG_INCOMPATIBLE')
    await mismatch('probe-throws', {}, { runtimeProbe: async () => { throw new Error('guest unreachable') } }, 'RUNTIME_CONFIG_UNVERIFIED')
    // an unconfigured agent
    const ctxA = setup({ label: 'agents', tasks: 1, multiTask: false, verifier: { agents: ['opencode'] } })
    ctxA.kit.fake.fault('agentsUnconfigured', { persistent: true })
    const ra = await verify(ctxA, 0, ctxA.kit.store.candidate(BASE())); assert.equal(ra.code, 'AGENT_NOT_CONFIGURED'); assert.ok(!ctxA.kit.fake.calls().some((c) => /^(project add|run start)/.test(c)))
    assert.throws(() => Kit.createKit({ label: 'skip' }).makeVerifier({ allowFakeEvidence: false, extra: { skipAgentReadiness: true } }), /development option/, 'the readiness skip cannot be enabled without fake evidence')
    const skip = setup({ label: 'skip2', tasks: 1, multiTask: false, verifier: { extra: { skipAgentReadiness: true } } }); skip.kit.fake.fault('agentsUnconfigured', { persistent: true })
    const rsk = await verify(skip, 0, skip.kit.store.candidate(BASE())); assert.equal(rsk.ok, true, JSON.stringify(rsk))
    pass('compatibility: unsupported contract/IPC version, unapproved or direct-transport product version, missing capability, unverifiable or incompatible runtime hash configuration all stop before any mutating Sentry call')
    // Sentry is down: definite, retryable, nothing held
    const d = setup({ label: 'down', tasks: 1, multiTask: false })
    d.kit.fake.fault('desktopDown', true)
    const rd = await verify(d, 0, d.kit.store.candidate(BASE()))
    assert.equal(rd.ok, false); assert.equal(rd.code, 'SENTRY_UNAVAILABLE'); assert.equal(rd.retryable, true); assert.equal(d.v.view(d.featureId).unresolvedEffects.length, 0); assert.equal(d.v.view(d.featureId).holds.length, 0)
    const again = await verify(d, 0, d.kit.store.candidate(BASE())); assert.equal(again.ok, true, 'verifying again after Sentry is back continues the planned attempt'); assert.equal(again.data.disposition, 'evidence-accepted')
    pass('Sentry Desktop not running: a definite retryable refusal; nothing recorded as uncertain; a later call continues the same planned attempt')
  }

  // ═══ 9. concurrency, locking, provider usage ═══
  {
    const ctx = setup({ label: 'concurrent', tasks: 2 })
    await verify(ctx, 0, ctx.kit.store.candidate(BASE())); accept(ctx, 0)
    const cA = ctx.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' })
    // two Controller operations on the same feature at once: one owns the lease, the other is refused without touching Sentry
    const [x, y] = await Promise.all([verify(ctx, 1, cA), verify(ctx, 1, cA)])
    const results = [x, y]; assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code || 'ok'))); const busy = results.find((r) => !r.ok); assert.equal(busy.code, 'LEASE_HELD'); assert.equal(busy.retryable, true)
    assert.equal(callsOf(ctx, 'project update'), 1); assert.equal(runsOf(ctx).filter((r) => r.revisionId === results.find((q) => q.ok).data.revisionId).length, 1, 'exactly one run for the candidate')
    // an external active run blocks any update (project locking): the verifier refuses without a mutation
    const ctx2 = setup({ label: 'locked', tasks: 2 }); await verify(ctx2, 0, ctx2.kit.store.candidate(BASE())); accept(ctx2, 0)
    const pid = ctx2.v.view(ctx2.featureId).projectId; const rev = ctx2.v.view(ctx2.featureId).currentRevisionId
    const sh = require('node:child_process').spawnSync(ctx2.kit.fake.executable, ['cli', 'run', 'start', pid, '--mode', 'full', '--revision', rev, '--instructions', 'E2E-SCENARIO:hold', '--json'], { encoding: 'utf8' }); assert.equal(JSON.parse(sh.stdout).ok, true)
    const updatesBefore = callsOf(ctx2, 'project update')
    const blocked = await verify(ctx2, 1, ctx2.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }))
    assert.equal(blocked.ok, false); assert.equal(blocked.code, 'SENTRY_BUSY'); assert.equal(blocked.retryable, true); assert.equal(callsOf(ctx2, 'project update'), updatesBefore, 'a project update never overlaps an active Sentry run')
    assert.equal(ctx2.v.view(ctx2.featureId).unresolvedEffects.length, 0)
    // cancel externally, then the same attempt proceeds
    const runId = Object.values(ctx2.kit.fake.state().projects[pid].runs).find((r) => !['completed', 'partial', 'failed', 'cancelled'].includes(r.status)).id
    require('node:child_process').spawnSync(ctx2.kit.fake.executable, ['cli', 'run', 'cancel', runId, '--json'])
    ctx2.kit.fake.runtimeRestart()
    const ok = await verify(ctx2, 1, ctx2.kit.store.candidate({ ...BASE(), 'src/m1.js': 'x\n' })); assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.data.disposition, 'evidence-accepted')
    pass('concurrency and locking: two simultaneous Controller operations are serialized by the lease (one refused, no duplicate run); an active Sentry run blocks the update and nothing is mutated')

    // provider usage observations: numeric usage per agent is kept with the evidence
    const u = setup({ label: 'usage', tasks: 1, multiTask: false, fake: { state: { usage: { inputTokens: 1200, outputTokens: 300, reasoning: 'secret text' } } } })
    const ru = await verify(u, 0, u.kit.store.candidate(BASE())); assert.equal(ru.ok, true)
    const ev = u.v.view(u.featureId).attempts[u.tasks[0].taskId + '/' + u.tasks[0].attemptId].evidence
    assert.deepEqual(ev.agents[0].usage, { inputTokens: 1200, outputTokens: 300 }); assert.ok(!JSON.stringify(ev).includes('secret text'))
    pass('provider usage observations: numeric usage per agent is recorded with the evidence; text is dropped')
  }
}

main().then(() => console.log(`NexusNovaSentry: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

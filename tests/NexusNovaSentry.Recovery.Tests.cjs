'use strict'

/**
 * Nova ↔ Sentry integration — uncertain outcomes, fault injection and crash recovery. Every external effect (project add/update, run start,
 * run cancel) has no caller-provided idempotency key in Sentry, so this suite pins the safety properties instead of exactly-once:
 *   - the intent is durable BEFORE the call and an interrupted call is never replayed by the verifier itself;
 *   - an uncertain outcome is reconciled from observation under the project lease (revision-id set difference, nonce match) and resolved
 *     only when the observation is unambiguous; absence of evidence is not proof, so the effect is held for an authenticated operator;
 *   - a Nexus crash at every durable boundary recovers from the ledger alone, to the same single run / single revision;
 *   - a Sentry that cannot be observed concludes nothing and holds nothing (retryable);
 *   - there is never a second run or a second revision created by recovery.
 * Fake `sentry` executable and deterministic crash points (the ledger and verifier fault points); no provider, no network.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const childProcess = require('node:child_process')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const HoldResolution = require(path.join(NX, 'hold-resolution.cjs'))
const Kit = require('./lib/SentryTestKit.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const BASE = () => { const f = {}; for (let i = 0; i < 12; i += 1) f['src/m' + i + '.js'] = 'module.exports = ' + i + '\n'; return { ...f, 'src/util.js': 'module.exports = 1\n', 'README.md': '# f\n' } }

function setup(options = {}) {
  const kit = Kit.createKit({ label: options.label || 'rec', fake: options.fake })
  const v = kit.makeVerifier(options.verifier)
  const featureId = v.registerFeature({ multiTask: options.multiTask !== false, principal: { kind: 'controller' } }).data.featureId
  const tasks = []
  for (let i = 0; i < (options.tasks || 2); i += 1) { const taskId = Kit.taskId(); v.registerTask(featureId, taskId); tasks.push({ taskId, attemptId: Kit.attemptId() }) }
  return { kit, v, featureId, tasks }
}
const verify = (ctx, i, candidate, v = ctx.v) => v.verify({ featureId: ctx.featureId, taskId: ctx.tasks[i].taskId, attemptId: ctx.tasks[i].attemptId, candidate, prompt: 'step ' + (i + 1) })
const accept = (ctx, i) => ctx.v.accept({ featureId: ctx.featureId, taskId: ctx.tasks[i].taskId, attemptId: ctx.tasks[i].attemptId, n03: { outcome: 'passed', verdictDigest: Kit.sha256('v' + i) } })
const fakeProjects = (ctx) => Object.values(ctx.kit.fake.state().projects)
const runsOf = (ctx) => fakeProjects(ctx).flatMap((p) => Object.values(p.runs))
const callsOf = (ctx, prefix) => ctx.kit.fake.calls().filter((c) => c.startsWith(prefix)).length
const attemptOf = (ctx, i, v = ctx.v) => v.view(ctx.featureId).attempts[ctx.tasks[i].taskId + '/' + ctx.tasks[i].attemptId]
const crashAt = async (ctx, point, fn) => { ctx.kit.faultAt = point; try { await fn(); assert.fail('expected a simulated crash at ' + point) } catch (error) { assert.equal(error.simulatedCrash, true, 'expected the simulated crash at ' + point + ', got: ' + (error && error.stack)) } }
/** After a crash: a NEW host generation, a NEW verifier (no memory of the old one), the same ledger directory and the same Sentry. */
const restart = (ctx, opts = {}) => { const ledger = ctx.kit.restartHost(); return ctx.kit.makeVerifier({ ledger, ...opts }) }
const direct = (ctx, args) => JSON.parse(childProcess.spawnSync(ctx.kit.fake.executable, ['cli', ...args, '--json'], { encoding: 'utf8' }).stdout)

async function main() {
  // ═══ 1. an update that committed in Sentry but reported an error ═══
  {
    const ctx = setup({ label: 'upd-commit' }); await verify(ctx, 0, ctx.kit.store.candidate(BASE())); accept(ctx, 0)
    ctx.kit.fake.fault('updateCommittedThenError', true)
    const before = callsOf(ctx, 'project update')
    const cand1 = ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' })
    const paused = await verify(ctx, 1, cand1)
    assert.equal(paused.code, 'TASK_HELD', 'N01 holds the task on an uncertain effect: the verifier pauses until an authenticated operator releases it'); assert.equal(paused.details.reconciled, 'done')
    assert.equal(ctx.kit.journal.taskState(ctx.tasks[1].taskId), 'held')
    assert.equal(ctx.v.view(ctx.featureId).effects[Object.keys(ctx.v.view(ctx.featureId).effects).find((k) => ctx.v.view(ctx.featureId).effects[k].kind === 'project-update')].state, 'succeeded', 'the ledger already holds the reconciled truth')
    assert.equal(ctx.v.view(ctx.featureId).lease, null)
    ctx.kit.journal.releaseAll()
    const r = await verify(ctx, 1, cand1)
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.disposition, 'evidence-accepted')
    assert.equal(callsOf(ctx, 'project update') - before, 1, 'the update was NOT retried: one call, reconciled from observation')
    const view = ctx.v.view(ctx.featureId); const eff = Object.values(view.effects).find((e) => e.kind === 'project-update')
    assert.equal(eff.state, 'succeeded'); assert.equal(eff.resolved.by.kind, 'reconciliation'); assert.equal(eff.resolved.observed.newRevisions, 1)
    assert.equal(Object.keys(view.revisions).length, 2, 'exactly one revision per candidate'); assert.equal(view.revisions[r.data.revisionId].hashMatches, true)
    assert.ok(ctx.kit.journal.log.effects.some((e) => e.kind === 'sentry-project-update' && ['uncertain', 'resolved'].includes(e.state) && e.preState === 'reviewing_or_exempt'), 'the journal effect was recorded uncertain first (and resolved only by the operator release)')
    assert.ok(ctx.kit.journal.log.observations.some((o) => o.kind === 'sentry-effect-reconciled' && o.payload.resolution === 'succeeded'))
    pass('interrupted update after the Sentry commit: recorded uncertain, reconciled by the revision-id set difference (exactly one new current revision with the expected hash), adopted, never retried')
  }

  // ═══ 2. an ambiguous update (two new revisions) is held, never guessed ═══
  {
    const ctx = setup({ label: 'upd-two' }); await verify(ctx, 0, ctx.kit.store.candidate(BASE())); accept(ctx, 0)
    ctx.kit.fake.fault('updateCommittedThenTwoRevisions', true)
    const before = callsOf(ctx, 'project update'); const runsBefore = runsOf(ctx).length
    const r = await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' }))
    assert.equal(r.ok, false); assert.equal(r.code, 'HELD_FOR_OPERATOR'); assert.equal(r.details.facts.reason, 'several-new-revisions')
    assert.equal(callsOf(ctx, 'project update') - before, 1, 'no retry'); assert.equal(runsOf(ctx).length, runsBefore, 'no run was started on an unknown revision')
    const view = ctx.v.view(ctx.featureId); assert.equal(view.unresolvedEffects.length, 1); assert.equal(view.holds.length, 1); assert.ok(view.lease, 'the lease stays with the unresolved effect')
    // while held, nothing else proceeds: another verify is refused without touching Sentry
    const calls1 = ctx.kit.fake.calls().length
    const again = await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' }))
    assert.equal(again.ok, false); assert.ok(['HELD_FOR_OPERATOR', 'LEASE_HELD'].includes(again.code), again.code)
    assert.equal(ctx.kit.fake.calls().slice(calls1).filter((c) => /^(project update|project add|run start)/.test(c)).length, 0)
    // the hold-resolution hook sees only "unknown": the Controller may not confirm it
    const effect = { kind: 'sentry-project-update', opId: 'nop_1', state: 'held', params: { featureId: ctx.featureId, opKey: view.unresolvedEffects[0].opKey } }
    const cls = await HoldResolution.classify({ view: { evidence: [] }, generation: 'g', driver: { classifyHeldEffect: ctx.v.classifyHeldEffect }, host: {}, taskId: 't' }, effect)
    assert.equal(cls.outcome, 'unknown'); assert.deepEqual(cls.allowed, [], 'only abandonment is possible while Sentry shows nothing conclusive')
    // only a named operator resolves it; an unnamed or agent-claimed resolution is refused
    assert.equal(ctx.v.operatorResolve({ featureId: ctx.featureId, opKey: view.unresolvedEffects[0].opKey, resolution: 'failed', operatorId: '', reason: 'x' }).code, 'UNTRUSTED_PRINCIPAL')
    assert.equal(ctx.v.operatorResolve({ featureId: ctx.featureId, opKey: view.unresolvedEffects[0].opKey, resolution: 'failed', operatorId: 'op-7', reason: 'inspected Sentry Desktop' }).ok, true)
    assert.equal(ctx.v.view(ctx.featureId).effects[view.unresolvedEffects[0].opKey].resolved.by.operatorId, 'op-7')
    // Sentry now holds revisions Nexus never recorded: the next attempt stops (exclusive ownership is broken), it does not adopt them
    const stillHeld = await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' }))
    assert.equal(stillHeld.code, 'TASK_STATE_REFUSES_SENTRY', 'the ledger resolution does not release the task journal\'s hold: that stays with the authenticated hold resolution')
    ctx.kit.journal.releaseAll()
    const after = await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' }))
    assert.equal(after.ok, false); assert.equal(after.code, 'SENTRY_PROJECT_CHANGED')
    pass('ambiguous update (several new revisions): held for the operator with the lease kept; the hold hook reports unknown (only abandonment); a named operator resolves; unrecorded revisions are never adopted')
  }

  // ═══ 3. an update that did not commit; a stuck update ═══
  {
    const ctx = setup({ label: 'upd-none' }); await verify(ctx, 0, ctx.kit.store.candidate(BASE())); accept(ctx, 0)
    ctx.kit.fake.fault('updateNotCommittedError', true)
    const cand = ctx.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' })
    const r = await verify(ctx, 1, cand)
    assert.equal(r.ok, false); assert.equal(r.code, 'TASK_HELD'); assert.equal(r.details.reconciled, 'not-done')
    ctx.kit.journal.releaseAll()
    const v1 = ctx.v.view(ctx.featureId); assert.equal(Object.values(v1.effects).find((e) => e.kind === 'project-update').state, 'failed'); assert.equal(v1.holds.length, 0); assert.equal(v1.unresolvedEffects.length, 0); assert.equal(v1.lease, null)
    assert.equal(callsOf(ctx, 'project update'), 1)
    const r2 = await verify(ctx, 1, cand)
    assert.equal(r2.ok, true, JSON.stringify(r2)); assert.equal(callsOf(ctx, 'project update'), 2, 'a deliberate second call issues a NEW separately recorded attempt'); assert.equal(Object.values(ctx.v.view(ctx.featureId).effects).filter((e) => e.kind === 'project-update').length, 2)
    // a project that is not quiescent after the error cannot be judged: held
    const s2 = setup({ label: 'upd-stuck' }); await verify(s2, 0, s2.kit.store.candidate(BASE())); accept(s2, 0)
    s2.kit.fake.fault('updateStuckUpdating', true)
    const rs = await verify(s2, 1, s2.kit.store.candidate({ ...BASE(), 'src/m3.js': 'x\n' }))
    assert.equal(rs.ok, false); assert.equal(rs.code, 'HELD_FOR_OPERATOR'); assert.equal(rs.details.facts.reason, 'project-not-quiescent')
    pass('update that did not commit: proven by a quiescent project with no new revision, resolved failed, retryable as a NEW attempt; a project still updating is held')
  }

  // ═══ 4. run start: lost response with a row, no row, silent drop ═══
  {
    const lost = setup({ label: 'start-lost' })
    lost.kit.fake.fault('startLostResponse', true)
    const lostCand = lost.kit.store.candidate(BASE())
    const pausedLost = await verify(lost, 0, lostCand); assert.equal(pausedLost.code, 'TASK_HELD'); assert.equal(pausedLost.details.reconciled, 'done'); lost.kit.journal.releaseAll()
    const r = await verify(lost, 0, lostCand)
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.disposition, 'evidence-accepted'); assert.equal(runsOf(lost).length, 1, 'exactly one run; the lost response never caused a second one'); assert.equal(callsOf(lost, 'run start'), 1)
    const e = Object.values(lost.v.view(lost.featureId).effects).find((x) => x.kind === 'run-start'); assert.equal(e.resolved.by.kind, 'reconciliation'); assert.equal(e.resolved.observed.matchedBy, 'nonce')
    const silent = setup({ label: 'start-silent' }); silent.kit.fake.fault('startDroppedSilently', true)
    const silentCand = silent.kit.store.candidate(BASE()); assert.equal((await verify(silent, 0, silentCand)).code, 'TASK_HELD'); silent.kit.journal.releaseAll()
    const rs = await verify(silent, 0, silentCand); assert.equal(rs.ok, true); assert.equal(runsOf(silent).length, 1); assert.equal(callsOf(silent, 'run start'), 1)
    pass('lost run-start response (with and without any output): the run is found by its nonce, adopted and monitored; exactly one run and one start call')

    const none = setup({ label: 'start-none' }); none.kit.fake.fault('startNotCreatedError', true)
    const rn = await verify(none, 0, none.kit.store.candidate(BASE()))
    assert.equal(rn.ok, false); assert.equal(rn.code, 'HELD_FOR_OPERATOR'); assert.match(rn.details.facts.reason, /absence-is-not-proof/); assert.equal(runsOf(none).length, 0); assert.equal(callsOf(none, 'run start'), 1, 'never retried')
    const vn = none.v.view(none.featureId); assert.equal(vn.unresolvedEffects.length, 1); assert.equal(vn.holds.length, 1)
    assert.ok(none.kit.journal.log.held.has(none.tasks[0].taskId), 'the task journal holds the task on the uncertain effect')
    // the operator checks Sentry Desktop, resolves "did not start", and only then does a verify issue exactly one new start
    const opKey = vn.unresolvedEffects[0].opKey
    assert.equal(none.v.operatorResolve({ featureId: none.featureId, opKey, resolution: 'failed', operatorId: 'op-1', reason: 'no run in Desktop' }).ok, true)
    none.kit.journal.releaseAll()
    const rr = await verify(none, 0, none.kit.store.candidate(BASE()))
    assert.equal(rr.ok, true, JSON.stringify(rr)); assert.equal(runsOf(none).length, 1); assert.equal(callsOf(none, 'run start'), 2)
    pass('uncertain run start with no observable run: absence is not proof — held for an authenticated operator, never retried; after the operator resolves, exactly one new start')
  }

  // ═══ 5. reconciliation edge cases against real Sentry state ═══
  {
    const ctx = setup({ label: 'edge', tasks: 1 })
    await verify(ctx, 0, ctx.kit.store.candidate(BASE()))   // establishes the project and revision
    const view = ctx.v.view(ctx.featureId); const pid = view.projectId; const rev = view.currentRevisionId
    const key = ctx.tasks[0].taskId + '/' + ctx.tasks[0].attemptId
    const mkEffect = (opKey, nonce) => { ctx.kit.ledger.append(ctx.featureId, 'lease_acquired', { holder: 'h-' + opKey, purpose: 't' }); ctx.kit.ledger.append(ctx.featureId, 'effect_intent', { opKey, kind: 'run-start', attemptKey: key, holder: 'h-' + opKey, params: {}, pre: { runIds: Object.keys(ctx.kit.fake.state().projects[pid].runs) }, nonce }); ctx.kit.ledger.append(ctx.featureId, 'effect_outcome', { opKey, outcome: 'uncertain', result: {}, reason: 'x' }) }
    const startWith = (instructions) => direct(ctx, ['run', 'start', pid, '--mode', 'full', '--revision', rev, '--instructions', instructions])
    // finish any earlier run so another can start
    const nonce = 'nx-' + 'b'.repeat(24)
    // (a) a new run WITHOUT the nonce: Sentry shows something Nexus did not start — unknown, never adopted
    mkEffect('edge-a', nonce); startWith('someone else E2E-SCENARIO:hold')
    assert.equal((await ctx.v.observeEffect(ctx.featureId, 'edge-a')).facts.reason, 'new-runs-without-the-nonce')
    // (b) two runs carrying the nonce: ambiguous (cannot be produced by one start)
    ctx.kit.fake.runtimeRestart(); ctx.kit.ledger.append(ctx.featureId, 'effect_resolved', { opKey: 'edge-a', resolution: 'failed', by: { kind: 'operator', operatorId: 'op' } }); ctx.kit.ledger.append(ctx.featureId, 'lease_released', { holder: 'h-edge-a' })
    mkEffect('edge-b', nonce); startWith('NEXUS-CORRELATION ' + nonce + ' one'); ctx.kit.fake.runtimeRestart(); startWith('NEXUS-CORRELATION ' + nonce + ' two')
    assert.equal((await ctx.v.observeEffect(ctx.featureId, 'edge-b')).facts.reason, 'several-runs-match-the-nonce')
    // (c) exactly one run with the nonce: done
    ctx.kit.fake.runtimeRestart(); ctx.kit.ledger.append(ctx.featureId, 'effect_resolved', { opKey: 'edge-b', resolution: 'failed', by: { kind: 'operator', operatorId: 'op' } }); ctx.kit.ledger.append(ctx.featureId, 'lease_released', { holder: 'h-edge-b' })
    const nonce2 = 'nx-' + 'c'.repeat(24); mkEffect('edge-c', nonce2); startWith('NEXUS-CORRELATION ' + nonce2)
    const obs = await ctx.v.observeEffect(ctx.featureId, 'edge-c'); assert.equal(obs.verdict, 'done'); assert.equal(obs.facts.matchedBy, 'nonce')
    // the hold hook confirms it from the Controller's own observation (read-only)
    const cls = await HoldResolution.classify({ view: { evidence: [] }, generation: 'g', driver: { classifyHeldEffect: ctx.v.classifyHeldEffect }, host: {}, taskId: 't' }, { kind: 'sentry-run-start', opId: 'nop_2', state: 'held', params: { featureId: ctx.featureId, opKey: 'edge-c' } })
    assert.equal(cls.outcome, 'confirmed-completed'); assert.deepEqual(cls.allowed, ['confirm']); assert.equal(cls.basis, 'sentry-observation')
    pass('reconciliation: a run without the nonce, or two runs with it, are unknown (never adopted); exactly one nonce match is done; the hold-resolution hook confirms only from read-only observation')
  }

  // ═══ 6. Nexus crashes at every durable boundary ═══
  {
    // (a) crash after the run-start intent, before the call: intent without outcome, no run in Sentry
    const a = setup({ label: 'crash-a' })
    await crashAt(a, 'verifier:after-intent:run-start', () => verify(a, 0, a.kit.store.candidate(BASE())))
    assert.equal(runsOf(a).length, 0); assert.equal(a.v.view(a.featureId).unresolvedEffects[0].state, 'intended')
    const va = restart(a)
    const ra = await va.recover(a.featureId)
    assert.equal(ra.ok, true); assert.equal(ra.data.held.length, 1, JSON.stringify(ra.data)); assert.equal(runsOf(a).length, 0, 'recovery does not replay the interrupted start')
    assert.equal(va.view(a.featureId).effects[ra.data.held[0].opKey].state, 'uncertain'); assert.equal(callsOf(a, 'run start'), 0)
    const again = await verify(a, 0, a.kit.store.candidate(BASE()), va); assert.equal(again.ok, false, 'still held for the operator: absence is not proof'); assert.equal(runsOf(a).length, 0)
    assert.equal(va.operatorResolve({ featureId: a.featureId, opKey: ra.data.held[0].opKey, resolution: 'failed', operatorId: 'op-a', reason: 'Desktop shows no run' }).ok, true); a.kit.journal.releaseAll()
    const done = await verify(a, 0, a.kit.store.candidate(BASE()), va); assert.equal(done.ok, true, JSON.stringify(done)); assert.equal(runsOf(a).length, 1)
    pass('crash after the run-start intent: recovered as uncertain, not replayed, held (no run observable); after the operator resolves, exactly one run')

    // (b) crash after the call: the run exists in Sentry; recovery finds it by nonce and finishes the attempt
    const b = setup({ label: 'crash-b' })
    await crashAt(b, 'verifier:after-start-call', () => verify(b, 0, b.kit.store.candidate(BASE())))
    assert.equal(runsOf(b).length, 1)
    const vb = restart(b); assert.equal(b.kit.journal.taskState(b.tasks[0].taskId), 'held', 'N01 holds the task on the unsettled run-start effect'); b.kit.journal.releaseAll() /* the operator confirmed it from the Controller\'s own observation */
    const rb = await vb.recover(b.featureId)
    assert.equal(rb.ok, true); assert.equal(rb.data.reconciled.length, 1); assert.equal(rb.data.reconciled[0].verdict, 'done'); assert.equal(rb.data.resumed[0].disposition, 'evidence-accepted')
    assert.equal(runsOf(b).length, 1, 'recovery adopted the existing run; no second paid run'); assert.equal(callsOf(b, 'run start'), 1)
    assert.equal(vb.view(b.featureId).lease, null)
    pass('crash after the run-start call: recovery adopts the run by its nonce, resumes monitoring and concludes — one run, one start call')

    // (c) crash after the run is registered and while monitoring; Sentry's runtime restarts meanwhile
    const c = setup({ label: 'crash-c', verifier: { extra: { runNote: 'E2E-SCENARIO:hold' }, timing: { monitorDeadlineMs: 100000 } } })
    c.kit.faultAt = null
    let ticks = 0; c.kit.fault = (point) => { if (point === 'verifier:monitor-tick' && ++ticks === 2) c.kit.crash(point) }
    await assert.rejects(() => verify(c, 0, c.kit.store.candidate(BASE())), (e) => e.simulatedCrash === true)
    assert.equal(runsOf(c).length, 1); c.kit.fake.runtimeRestart()
    c.kit.fault = () => {}
    const vc = restart(c, { timing: { monitorDeadlineMs: 100000 } }); const rc = await vc.recover(c.featureId)
    assert.equal(rc.ok, true); assert.equal(rc.data.resumed[0].disposition, 'evidence-rejected', 'a run killed by a Sentry runtime restart is terminal failed evidence, never a pass')
    const evc = attemptOf(c, 0, vc).evidence; assert.equal(evc.outcome, 'failed'); assert.equal(runsOf(c).length, 1)
    pass('crash during monitoring plus a Sentry runtime restart: recovery observes the terminal failed run and rejects the evidence; no new run')

    // (d) crash after the update call: the update committed in Sentry
    const d = setup({ label: 'crash-d' }); await verify(d, 0, d.kit.store.candidate(BASE())); accept(d, 0)
    await crashAt(d, 'verifier:after-import-call', () => verify(d, 1, d.kit.store.candidate({ ...BASE(), 'src/m2.js': 'x\n' })))
    assert.equal(Object.keys(fakeProjects(d)[0].revisions).length, 2)
    const vd = restart(d); d.kit.journal.releaseAll()
    const rd = await vd.recover(d.featureId)
    assert.equal(rd.ok, true, JSON.stringify(rd)); assert.equal(rd.data.reconciled[0].kind, 'project-update'); assert.equal(rd.data.resumed[0].disposition, 'evidence-accepted'); assert.equal(callsOf(d, 'project update'), 1, 'the committed update was not repeated')
    assert.equal(Object.keys(vd.view(d.featureId).revisions).length, 2, 'no extra revision')
    pass('crash after the update call: recovery reconciles the committed update by set difference and continues; the update is not repeated and no extra revision appears')

    // (e) crash after evidence and before the conclusion; (f) crash right after the revision is bound
    const e1 = setup({ label: 'crash-e' })
    await crashAt(e1, 'verifier:after-evidence', () => verify(e1, 0, e1.kit.store.candidate(BASE())))
    const ve = restart(e1); const re = await ve.recover(e1.featureId)
    assert.equal(re.data.resumed[0].disposition, 'evidence-accepted'); assert.equal(runsOf(e1).length, 1); assert.equal(callsOf(e1, 'run result'), 1, 'the result is not fetched again')
    const f1 = setup({ label: 'crash-f' })
    await crashAt(f1, 'verifier:after-revision-bound', () => verify(f1, 0, f1.kit.store.candidate(BASE())))
    const vf = restart(f1); const rf = await vf.recover(f1.featureId)
    assert.equal(rf.data.resumed[0].disposition, 'evidence-accepted'); assert.equal(callsOf(f1, 'project add'), 1); assert.equal(runsOf(f1).length, 1)
    pass('crash after the evidence and after the revision binding: recovery continues from the ledger without repeating the import, the run or the result fetch')

    // (g) crash with a stale lease and nothing unresolved: the next generation takes over
    const g = setup({ label: 'crash-g' })
    await crashAt(g, 'verifier:after-materialize', () => verify(g, 0, g.kit.store.candidate(BASE())))
    assert.ok(g.v.view(g.featureId).lease, 'the crashed host left its lease')
    const vg = restart(g); const rg = await verify(g, 0, g.kit.store.candidate(BASE()), vg)
    assert.equal(rg.ok, true, JSON.stringify(rg)); assert.equal(callsOf(g, 'project add'), 1); assert.equal(vg.view(g.featureId).lease, null)
    // a stale lease WITH an unresolved effect is never taken over by a verify call
    const h = setup({ label: 'crash-h' })
    await crashAt(h, 'verifier:after-intent:project-add', () => verify(h, 0, h.kit.store.candidate(BASE())))
    const vh = restart(h); const rh = await verify(h, 0, h.kit.store.candidate(BASE()), vh)
    assert.equal(rh.ok, false); assert.equal(rh.code, 'LEASE_HELD_UNRESOLVED'); assert.equal(callsOf(h, 'project add'), 0, 'nothing was issued while an effect of the previous generation is unresolved')
    const rhr = await vh.recover(h.featureId)
    assert.equal(rhr.ok, true); assert.equal(rhr.data.held.length, 1, 'an import that has not committed is invisible, so absence proves nothing: held')
    pass('stale lease: taken over by the next generation when nothing is unresolved; never when an effect of the previous generation is unresolved (reconcile or hold first)')

    // (i) Sentry cannot be observed during recovery: nothing concluded, nothing held, retryable; later it reconciles
    const i = setup({ label: 'crash-i' })
    await crashAt(i, 'verifier:after-start-call', () => verify(i, 0, i.kit.store.candidate(BASE())))
    const vi = restart(i); i.kit.fake.fault('desktopDown', { times: 40 })
    const ri = await vi.recover(i.featureId)
    assert.equal(ri.ok, true); assert.equal(ri.data.held[0].deferred, true); assert.equal(vi.view(i.featureId).holds.length, 0, 'an unobservable Sentry is not a hold'); assert.equal(vi.view(i.featureId).unresolvedEffects.length, 1)
    i.kit.fake.mutate((s) => { delete s.faults.desktopDown }); i.kit.journal.releaseAll()
    const ri2 = await vi.recover(i.featureId); assert.equal(ri2.ok, true); assert.equal(ri2.data.reconciled.length, 1); assert.equal(vi.view(i.featureId).attempts[Object.keys(vi.view(i.featureId).attempts)[0]].conclusion.disposition, 'evidence-accepted'); assert.equal(runsOf(i).length, 1)
    pass('recovery while Sentry is unreachable concludes nothing and holds nothing (retryable); once reachable it reconciles to the same single run')
  }

  // ═══ 6b. recovery never starts new paid work ═══
  {
    const ctx = setup({ label: 'noinflight' })
    const planned = ctx.v.plan({ featureId: ctx.featureId, taskId: ctx.tasks[0].taskId, attemptId: ctx.tasks[0].attemptId, candidate: ctx.kit.store.candidate(BASE()), prompt: 'p' })
    assert.equal(planned.ok, true)
    const vr = restart(ctx); const rr = await vr.recover(ctx.featureId)
    assert.equal(rr.ok, true); assert.deepEqual(rr.data.resumed, [], 'a merely planned attempt waits for its caller'); assert.equal(ctx.kit.fake.calls().length, 0, 'recovery made no Sentry call at all'); assert.equal(attemptOf(ctx, 0, vr).conclusion, null); assert.equal(attemptOf(ctx, 0, vr).revisionId, null)
    pass('recovery resumes only attempts that were already in flight; a planned attempt starts no import and no run')
  }

  // ═══ 7. torn ledger, monitor read errors, a revision removed behind Nexus ═══
  {
    const ctx = setup({ label: 'torn' }); await verify(ctx, 0, ctx.kit.store.candidate(BASE())); accept(ctx, 0)
    const file = ctx.kit.ledger.fileOf(ctx.featureId); fs.appendFileSync(file, '{"v":1,"seq":99,"pre')
    assert.equal(ctx.v.view(ctx.featureId).health, 'torn-tail')
    assert.equal((await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/m2.js': 'x\n' }))).code, 'LEDGER_UNHEALTHY')
    const rec = await ctx.v.recover(ctx.featureId); assert.equal(rec.ok, true); assert.equal(ctx.v.view(ctx.featureId).health, 'ok')
    assert.equal((await verify(ctx, 1, ctx.kit.store.candidate({ ...BASE(), 'src/m2.js': 'x\n' }))).ok, true)
    // a corrupt ledger is never repaired and refuses everything
    const c2 = setup({ label: 'corrupt' }); await verify(c2, 0, c2.kit.store.candidate(BASE()))
    const f2 = c2.kit.ledger.fileOf(c2.featureId); fs.writeFileSync(f2, fs.readFileSync(f2, 'utf8').replace('"profile":"full-fast"', '"profile":"full-full"'))
    assert.equal(c2.v.view(c2.featureId).health, 'corrupt'); assert.equal((await verify(c2, 0, c2.kit.store.candidate(BASE()))).code, 'LEDGER_UNHEALTHY'); assert.equal((await c2.v.recover(c2.featureId)).ok, false)
    pass('torn ledger tail: refused until recovered and then continues; a tampered ledger is corrupt, never repaired, refuses every operation')

    const m = setup({ label: 'mon', verifier: { timing: { maxStatusErrors: 3 } } })
    m.kit.fake.fault('statusReadError', { times: 2 })
    const rm = await verify(m, 0, m.kit.store.candidate(BASE())); assert.equal(rm.ok, true, JSON.stringify(rm)); assert.equal(rm.data.disposition, 'evidence-accepted', 'transient status read errors are retried')
    const m2 = setup({ label: 'mon2', verifier: { timing: { maxStatusErrors: 3 } } })
    m2.kit.fake.fault('statusReadError', { times: 50 })
    const rm2 = await verify(m2, 0, m2.kit.store.candidate(BASE())); assert.equal(rm2.ok, false); assert.equal(rm2.code, 'MONITOR_UNAVAILABLE'); assert.equal(rm2.retryable, true); assert.equal(runsOf(m2).length, 1)
    m2.kit.fake.mutate((s) => { delete s.faults.statusReadError })
    const rm3 = await verify(m2, 0, m2.kit.store.candidate(BASE())); assert.equal(rm3.ok, true); assert.equal(runsOf(m2).length, 1, 'resuming monitors the same run; no second run'); assert.equal(rm3.data.disposition, 'evidence-accepted')
    pass('monitoring: transient status read errors are retried; persistent ones leave the run running and resumable, never duplicated')

    const st = setup({ label: 'stale' }); await verify(st, 0, st.kit.store.candidate(BASE())); accept(st, 0)
    const cand = st.kit.store.candidate({ ...BASE(), 'src/m2.js': 'x\n' })
    st.kit.faultAt = 'verifier:after-revision-bound'; await assert.rejects(() => verify(st, 1, cand), (e) => e.simulatedCrash === true)
    st.kit.fake.mutate((s) => { const p = Object.values(s.projects)[0]; p.revisions = p.revisions.filter((r) => r.revisionId !== attemptOf(st, 1).revisionId); p.currentRevisionId = p.revisions[p.revisions.length - 1].revisionId })
    const vs = restart(st); const rs = await vs.recover(st.featureId)
    assert.equal(rs.ok, true); assert.equal(runsOf(st).length, 1, 'only the first feature task\'s run exists'); assert.ok(rs.data.resumed[0].code === 'SENTRY_PROJECT_CHANGED' || rs.data.resumed[0].code === 'REVISION_CHANGED', JSON.stringify(rs.data.resumed))
    pass('a bound revision that vanished or changed in Sentry is detected before a run starts (stale revision id): no run is issued')
  }

  // ═══ 8. cancellation and unresolved cancel ═══
  {
    const ctx = setup({ label: 'cancel-unres', verifier: { extra: { runNote: 'E2E-SCENARIO:hold' } } })
    const r = await verify(ctx, 0, ctx.kit.store.candidate(BASE()))
    assert.equal(r.data.runStatus, 'cancelled'); assert.ok(r.data.disposition === 'evidence-rejected')
    assert.equal(callsOf(ctx, 'run cancel'), 1, 'exactly one cancel; the cancellation was awaited, not assumed')
    const ledgerView = ctx.v.view(ctx.featureId); assert.equal(Object.values(ledgerView.runs)[0].status, 'cancelled')
    pass('cancellation is asynchronous: one cancel request, the terminal cancelled state is waited for and recorded')
  }
}

main().then(() => console.log(`NexusNovaSentryRecovery: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

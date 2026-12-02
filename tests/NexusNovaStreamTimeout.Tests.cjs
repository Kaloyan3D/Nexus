'use strict'

/**
 * NX-09 (D2): a provider stream timeout after the worker changed the workspace gets ONE Controller-authorized verification of what it left behind.
 * Real Controller (Foundation, router, N01-N04, reviewer, lifecycle, Sentry verifier) with scripted doubles: they show the Controller's decisions.
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')
const { build, STREAM_IDLE_TIMEOUT_BOUNDS } = require('../scripts/Build-NexusHomePatch.cjs')

const OWNER = localOwnerPrincipal('gui'); const I = { kind: 'internal' }; const OP = H.principals.ipc
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const TIMEOUT = { failure: { message: 'pi-ai stream idle timeout after 300000ms', code: 'TIMEOUT' } }
const steps = (files, failure) => [{ tools: files.map((w) => ({ write: w })) }, { provider: () => failure }]
const PROMPT = 'Fix add.js so add(2, 3) returns 5.'
async function boot(opt = {}) { const c = await F.boot(opt.scratch || F.scratchDir(), { noFeature: true, ...opt }); c.mode.simple = opt.worker || (() => steps([['add.js', H.GOOD]], TIMEOUT)); return c }
const statusOf = async (c, fid) => { const st = must(await c.api.novaLifecycleStatus(OWNER, { featureId: fid })); return { st, task: c.core.nova.parts().store.getTask(I, st.taskIds[0]) } }
/**
 * The timed-out model request has no recorded answer: it settles uncertain (charged in full) and HOLDS the task (fail closed). An operator confirms it
 * with the Controller's own classification ("no delivery possible") and releases the task; only then does the lifecycle run the one recovery.
 */
async function operatorResolves(c, fid) {
  const { st, task } = await statusOf(c, fid); assert.equal(st.reason && st.reason.code, 'TASK_HELD', 'the timed-out request holds the task: ' + JSON.stringify(st.reason))
  const ins = must(await c.api.novaInspectHold(OP, { taskId: task.taskId }))
  const held = ins.heldOperations || []
  assert.ok(held.length >= 1 && held.every((o) => o.kind === 'model-permit' && o.outcome === 'confirmed-failed'), 'only the timed-out request is held, classified confirmed-failed by the Controller: ' + JSON.stringify(held).slice(0, 400))
  must(await c.api.novaResolveHold(OP, { taskId: task.taskId, expectedRevision: String(task.revision), decisions: held.map((o) => ({ opId: o.opId, decision: 'confirm' })), release: true, reason: 'operator confirmed the timed-out request (Controller classification)' }))
  must(await c.api.novaLifecycleResume(OWNER, { featureId: fid })); await c.lifecycle.idle()
  return statusOf(c, fid)
}
async function submit(c, key) { const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: key, workspace: c.workspace, prompt: PROMPT, workKind: 'standalone' })); await c.lifecycle.idle(); return { s, ...(await operatorResolves(c, s.featureId)) } }
const recoveries = (task) => (task.evidence || []).filter((e) => e.trusted && e.kind === 'execution-recovery')
const sessionsOf = (task) => task.effects.filter((e) => e.kind === 'agent-session')
const logOf = (c, fid, type) => c.lifecycle.readLog(fid).records.filter((r) => r.type === type)
const workerRequests = (task) => task.effects.filter((e) => e.kind === 'model-permit' && !/review/i.test(String(e.params && e.params.agentId))).length

if (process.argv[2] === 'child') {
  const [, , , scratch] = process.argv
  ;(async () => {
    const c = await boot({ scratch, hooks: { faultPoint: (n) => { if (n === 'verify:after-recovery-record') process.kill(process.pid, 'SIGKILL') } } })
    fs.writeFileSync(path.join(scratch, 'handoff.json'), JSON.stringify({ d: c.d, fakeDir: c.fakeDir }))
    await submit(c, 'crash')
    process.exit(7)
  })().catch((e) => { console.error(e); process.exit(8) })
  return
}

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  // ── 1. the B1 shape: a correct change, then the provider stream times out ──
  {
    const c = await boot(); const { s, st, task } = await submit(c, 'ok')
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason))
    const sess = sessionsOf(task); assert.equal(sess.length, 1, 'the session is never replayed'); assert.equal(sess[0].state, 'failed', 'the timeout itself stays a failure'); assert.equal(sess[0].outcome.result.streamTimeout, true, 'recorded permanently')
    assert.equal(recoveries(task).length, 1); assert.equal(recoveries(task)[0].payload.cause, 'stream-timeout'); assert.equal(recoveries(task)[0].operationId, sess[0].opId)
    assert.equal(logOf(c, s.featureId, 'stream_timeout_recovery').length, 1)
    const att = task.attempts[0]; assert.ok(att.candidate, 'a candidate was captured'); assert.ok(task.verifications.some((v) => v.verdict && v.verdict.outcome === 'passed'), 'the normal N03 verification passed')
    assert.ok(task.evidence.some((e) => e.trusted && e.payload && e.payload.kind === 'review'), 'the independent review ran')
    await c.core.dispose()
    pass('1. B1 shape: a correct change then a provider stream timeout: the session stays failed (recorded as a timeout, never replayed), one recovery is recorded, the normal capture, N03 checks and independent review run, and the task is accepted')
  }
  // ── 2. a timed-out session whose change is wrong is NOT accepted ──
  {
    const c = await boot({ worker: () => steps([['add.js', 'exports.add = (a, b) => a * b\n']], TIMEOUT) }); const { st, task } = await submit(c, 'bad')
    assert.notEqual(st.phase, 'accepted'); assert.ok(recoveries(task).length >= 1)
    assert.ok(task.verifications.some((v) => v.verdict && v.verdict.outcome === 'failed'), 'the recovered candidate failed its verification like any other')
    await c.core.dispose()
    pass('2. a wrong change behind a timeout fails its normal verification: a timeout never makes a candidate acceptable')
  }
  // ── 3. a timeout before any change: nothing to verify ──
  {
    const c = await boot({ worker: () => [{ provider: () => TIMEOUT }] }); const { st, task } = await submit(c, 'none')
    assert.notEqual(st.phase, 'accepted'); assert.equal(st.reason.code, 'STREAM_TIMEOUT_NO_CHANGE', JSON.stringify(st.reason)); assert.equal(task.attempts[0].candidate || null, null, 'no candidate')
    await c.core.dispose()
    pass('3. a timeout before the workspace changed: STREAM_TIMEOUT_NO_CHANGE, no candidate')
  }
  // ── 4. any other provider failure keeps failing closed, exactly as before ──
  {
    const c = await boot({ worker: () => steps([['add.js', H.GOOD]], { failure: { message: 'HTTP 500: upstream error', code: 'HTTP' } }) })
    const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'other', workspace: c.workspace, prompt: PROMPT, workKind: 'standalone' })); await c.lifecycle.idle()
    const { st, task } = await statusOf(c, s.featureId)
    assert.notEqual(st.phase, 'accepted'); assert.equal(st.reason.code, 'SESSION_FAILED', 'unchanged behaviour'); assert.equal(recoveries(task).length, 0); assert.ok(!sessionsOf(task)[0].outcome.result.streamTimeout); assert.equal(task.attempts[0].candidate || null, null)
    // even asked directly by the Controller, a session that did not time out is not recoverable
    if (task.state === 'held') { const ins = must(await c.api.novaInspectHold(OP, { taskId: task.taskId })); must(await c.api.novaResolveHold(OP, { taskId: task.taskId, expectedRevision: String(task.revision), decisions: ins.heldOperations.map((o) => ({ opId: o.opId, decision: 'confirm' })), release: true, reason: 'operator confirmed the failed request' })) }
    const t2 = c.core.nova.parts().store.getTask(I, task.taskId)
    const direct = await c.core.nova.verify(I, { taskId: task.taskId, expectedRevision: String(t2.revision), recovery: 'stream-timeout' }); assert.equal(direct.code, 'RECOVERY_NOT_ELIGIBLE', JSON.stringify(direct)); assert.match(direct.message, /did not end by a confirmed provider stream timeout/)
    await c.core.dispose()
    pass('4. another provider failure (HTTP 500) is not a stream timeout: no recovery, no candidate, the same SESSION_FAILED stop as before')
  }
  // ── 5. authority and eligibility ──
  {
    const c = await boot({ worker: () => steps([['add.js', H.GOOD]], TIMEOUT) })
    const sub = must(await c.api.novaSubmit(OWNER, { idempotencyKey: 'direct', workspace: c.workspace, prompt: PROMPT }))
    const run = await c.api.novaRun(OWNER, { taskId: sub.taskId, expectedRevision: sub.revision }); assert.equal(run.ok, false); assert.equal(run.error.code, 'SESSION_FAILED'); assert.match(run.error.message, /provider stream timed out/)
    const rev = () => String(c.core.nova.parts().store.getTask(I, sub.taskId).revision)
    assert.equal(c.core.nova.parts().store.getTask(I, sub.taskId).state, 'held', 'the timed-out request holds the task')
    assert.equal((await c.core.nova.verify(I, { taskId: sub.taskId, expectedRevision: rev(), recovery: 'stream-timeout' })).code, 'TASK_NOT_VERIFIABLE', 'nothing is verified while the request is unresolved')
    const ins = must(await c.api.novaInspectHold(OP, { taskId: sub.taskId }))
    must(await c.api.novaResolveHold(OP, { taskId: sub.taskId, expectedRevision: rev(), decisions: ins.heldOperations.map((o) => ({ opId: o.opId, decision: 'confirm' })), release: true, reason: 'operator confirmed the timed-out request' }))
    const pub = await c.api.novaVerify(OWNER, { taskId: sub.taskId, expectedRevision: rev(), recovery: 'stream-timeout' }); assert.equal(pub.ok, false, 'the public API has no recovery field'); assert.equal(pub.error.code, 'USAGE')
    const notInternal = await c.core.nova.verify({ kind: 'local-owner' }, { taskId: sub.taskId, expectedRevision: rev(), recovery: 'stream-timeout' }); assert.equal(notInternal.code, 'UNAUTHORIZED')
    const plain = await c.core.nova.verify(I, { taskId: sub.taskId, expectedRevision: rev() }); assert.equal(plain.ok, false, 'without the recovery a failed session is never verified'); assert.equal(plain.code, 'EXECUTION_NOT_RECORDED')
    const before = workerRequests(c.core.nova.parts().store.getTask(I, sub.taskId))
    const once = await c.core.nova.verify(I, { taskId: sub.taskId, expectedRevision: rev(), recovery: 'stream-timeout' }); assert.equal(once.ok, true, JSON.stringify(once))
    const t = c.core.nova.parts().store.getTask(I, sub.taskId); assert.equal(workerRequests(t), before, 'the recovery spends no worker request'); assert.equal(recoveries(t).length, 1)
    const again = await c.core.nova.verify(I, { taskId: sub.taskId, expectedRevision: rev(), recovery: 'stream-timeout' }); assert.notEqual(again.code, 'RECOVERY_NOT_ELIGIBLE'); assert.equal(recoveries(c.core.nova.parts().store.getTask(I, sub.taskId)).length, 1, 'never recorded twice')
    await c.core.dispose()
    pass('5. authority: the public API refuses the recovery field, a non-Controller principal is refused, a failed session is never verified without it, the recovery spends no worker request and is recorded once')
  }
  // ── 6. restart between recording the recovery and capturing the candidate (real SIGKILL) ──
  {
    const scratch = F.scratchDir(); const r = childProcess.spawnSync(process.execPath, [__filename, 'child', scratch], { encoding: 'utf8', timeout: 180000 })
    assert.equal(r.signal, 'SIGKILL', 'expected death at the injection point: ' + r.status + ' ' + r.stderr)
    const left = JSON.parse(fs.readFileSync(path.join(scratch, 'handoff.json'), 'utf8'))
    const c = await boot({ scratch, dirs: left.d, fakeDir: left.fakeDir }); c.lifecycle.recoverAll(); await c.lifecycle.idle()
    const fid = fs.readdirSync(path.join(c.core.nova.parts().store.root, 'lifecycle'))[0]; const st = must(await c.api.novaLifecycleStatus(OWNER, { featureId: fid })); const task = c.core.nova.parts().store.getTask(I, st.taskIds[0])
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(recoveries(task).length, 1, 'the recovery is not recorded twice'); assert.equal(sessionsOf(task).length, 1, 'the session is not replayed'); assert.equal(logOf(c, fid, 'stream_timeout_recovery').length, 1)
    assert.equal(task.verifications.filter((v) => v.verdict && v.verdict.outcome === 'passed').length, 1, 'one verification')
    await c.core.dispose()
    pass('6. SIGKILL after the recovery record: the restarted Controller verifies once, never replays the session and never records the recovery twice')
  }
  // ── 7. per-provider streamIdleTimeoutMs: optional, bounded, never global ──
  {
    assert.deepEqual(STREAM_IDLE_TIMEOUT_BOUNDS, { minMs: 30000, maxMs: 1800000 })
    const root = fs.mkdtempSync(path.join(F.scratchDir(), 'patch-')); const R = process.env.NEXUS_RUNTIME_ROOT
    if (!R || !fs.existsSync(path.join(R, 'app', 'package.json'))) console.log('SKIPPED part of 7: no installed runtime to build a patch with')
    else {
      fs.symlinkSync(path.join(R, 'app'), path.join(root, 'app')); fs.cpSync(path.join(__dirname, '..', 'config'), path.join(root, 'config'), { recursive: true }); fs.mkdirSync(path.join(root, 'data'))
      const yaml = require(require.resolve('js-yaml', { paths: [path.join(R, 'app')] }))
      const base = yaml.load(fs.readFileSync(path.join(root, 'config', 'settings.yaml'), 'utf8'))
      const withTimeout = (v) => { const s = structuredClone(base); s['llm-pi-ai'].providers['opencode-go'].streamIdleTimeoutMs = v; fs.writeFileSync(path.join(root, 'data', 'nexus-settings.yaml'), yaml.dump(s)); return () => build(root) }
      const code = (f) => { try { f(); return null } catch (e) { return e.message.split(':')[0] } }
      for (const bad of [0, 29999, 1800001, 600000.5, '600000', -1]) assert.equal(code(withTimeout(bad)), 'nexus-home-patch-stream-idle-timeout', String(bad))
      fs.writeFileSync(path.join(root, 'data', 'nexus-settings.yaml'), yaml.dump(base)); const plain = build(root)
      assert.doesNotMatch(typeof plain === 'string' ? plain : JSON.stringify(plain), /streamIdleTimeoutMs/, 'absent by default: DSH keeps its own 300 s default')
      const set = withTimeout(600000)(); const text = typeof set === 'string' ? set : JSON.stringify(set)
      assert.equal((text.match(/streamIdleTimeoutMs/g) || []).length, 1, 'set for the one provider only')
    }
    pass('7. per-provider streamIdleTimeoutMs: absent by default (DSH default kept), an integer within 30 s..30 min when set, for that provider only')
  }
  // ── 8. a session the operator stopped is a cancellation, not a recoverable timeout (even if its error text says timeout) ──
  {
    let c = null; let cancelled = 0
    c = await boot({ worker: () => steps([['add.js', H.GOOD]], TIMEOUT), hooks: { awaitTurnEnd: async (sessionId, o, turn) => { await turn(); const r = await c.api.novaCancel(OWNER, { taskId: c.__task, expectedRevision: String(c.core.nova.parts().store.getTask(I, c.__task).revision) }); c.__cancel = r; if (r.ok) cancelled += 1; return { reason: 'error', error: 'pi-ai stream idle timeout after 300000ms' } } } })
    const sub = must(await c.api.novaSubmit(OWNER, { idempotencyKey: 'cx', workspace: c.workspace, prompt: PROMPT })); c.__task = sub.taskId
    const run = await c.api.novaRun(OWNER, { taskId: sub.taskId, expectedRevision: sub.revision })
    const task = c.core.nova.parts().store.getTask(I, sub.taskId); const sess = sessionsOf(task)
    assert.equal(cancelled, 1, 'the stop was requested while the session ran: ' + JSON.stringify(c.__cancel)); assert.equal(run.ok, false)
    assert.ok(!(sess[0].outcome && sess[0].outcome.result && sess[0].outcome.result.streamTimeout), 'a cancelled session is never marked a stream timeout'); assert.equal(recoveries(task).length, 0)
    await c.core.dispose()
    pass('8. a stop requested during the session: its end is a cancellation, never marked a stream timeout, so it is never recovered')
  }
  console.log('NexusNovaStreamTimeout: ' + passed + ' assertion groups passed.')
}
main().catch((error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

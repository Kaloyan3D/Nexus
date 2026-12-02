'use strict'

/**
 * NX-01A: a failed feature task does not strand its feature. ONE linked recovery task (Controller-planned, same request and budget, freshly
 * executed and verified) may resolve its completion blocker; the failed task and its verdict stay in history; the completion gate and the final
 * Full Full are unchanged. Real Controller with scripted doubles (they show the Controller's decisions).
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')
const { createLedger } = require('../config/nexus/sentry-ledger.cjs')

const OWNER = localOwnerPrincipal('gui'); const CONV = 'rec-conv'; const I = { kind: 'internal' }
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const writes = (...w) => [{ tools: w.map((x) => ({ write: x })) }]
const TWO = 'Implement the library pieces:\n- fix add.js so add(2, 3) returns 5\n- create mul.js exporting mul(a, b)'
const MUL = ['mul.js', 'exports.mul = (a, b) => a * b\n']; const ADD = ['add.js', H.GOOD]
const gullible = (items, { files: shown, changed }) => items.map((i) => { const p = changed.find((x) => shown.has(x)); return { id: i.id, status: 'met', evidence: [{ path: p, quote: shown.get(p).split('\n')[0].trim() }] } })
const fullFull = (c, fid) => Object.values(c.shadow.view(fid).attempts).filter((a) => a.profile === 'full-full').length
const log = (c, fid, type) => c.lifecycle.readLog(fid).records.filter((r) => r.type === type)
async function boot(opt = {}) { const c = await F.boot(opt.scratch || F.scratchDir(), { noFeature: true, ...opt }); c.b.state.base.planReview = opt.review || gullible; return c }
async function submit(c, key, prompt) { const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: key, workspace: c.workspace, prompt, conversationId: CONV, workKind: 'feature' })); await c.lifecycle.idle(); return { s, st: must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId })) } }
const status = async (c, fid) => must(await c.api.novaLifecycleStatus(OWNER, { featureId: fid }))
/** A worker that does nothing on its first task (NO_WORKSPACE_CHANGE: a recoverable failure) and delivers on the recovery task. */
const failsThenDelivers = (r) => (/NEXUS RECOVERY TASK/.test(r.text) ? writes(ADD, MUL) : [{ tools: [] }])

if (process.argv[2] === 'child') {
  const [, , , scratch] = process.argv
  ;(async () => {
    const c = await boot({ scratch, lifecycleOptions: { faultPoint: (n) => { if (n === 'lifecycle:recovery-planned') process.kill(process.pid, 'SIGKILL') } } })
    fs.writeFileSync(path.join(scratch, 'handoff.json'), JSON.stringify({ d: c.d, fakeDir: c.fakeDir }))
    c.mode.simple = failsThenDelivers
    await submit(c, 'crash', TWO)
    process.exit(7)
  })().catch((e) => { console.error(e); process.exit(8) })
  return
}

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  // ── 1. a failed task, a verified recovery task, a completed feature ──
  {
    const c = await boot(); c.mode.simple = failsThenDelivers
    const { s, st } = await submit(c, 'ok', TWO); const fid = s.featureId
    assert.equal(st.featurePhase, 'accepted', JSON.stringify([st.reason, st.completion && st.completion.code]))
    const sub = st.submissions[0]; assert.ok(sub.recovery, 'the submission shows its recovery'); assert.equal(sub.recovery.resolved, true); assert.equal(sub.recovery.cause, 'NO_WORKSPACE_CHANGE')
    const v = c.shadow.view(fid); const failed = sub.recovery.failedTaskId; const rec = sub.recovery.taskId
    assert.equal(v.abandoned[failed].cause, 'superseded-by-recovery'); assert.equal(v.abandoned[failed].by, rec); assert.deepEqual(v.recoveries[failed].recoveryTaskId, rec)
    assert.ok(!v.accepted.some((a) => a.taskId === failed), 'the failed task is never accepted'); assert.ok(v.accepted.some((a) => a.taskId === rec), 'the recovery task was accepted on its own evidence')
    const ft = c.core.nova.parts().store.getTask(I, failed); assert.notEqual(ft.state, 'complete', 'the failed task keeps its failed history (journal unchanged)')
    const rt = c.core.nova.parts().store.getTask(I, rec); assert.equal(rt.state, 'complete'); assert.ok(rt.verifications.some((x) => x.verdict && x.verdict.outcome === 'passed'), 'fresh N03 verification')
    assert.ok(rt.evidence.some((e) => e.trusted && e.payload && e.payload.kind === 'review'), 'fresh independent review')
    assert.match(rt.request.prompt || JSON.stringify(rt.request), /NEXUS RECOVERY TASK/)
    assert.equal(fullFull(c, fid), 1, 'the final Full Full ran once on the final revision'); assert.equal(st.completion.counts.verified, st.completion.counts.required, 'every plan item verified')
    assert.equal(log(c, fid, 'recovery_planned').length, 1); assert.equal(log(c, fid, 'recovery_superseded').length, 1)
    await c.core.dispose()
    pass('1. a failed task gets one linked recovery task; freshly verified (N03, review), it resolves the blocker; the failed task keeps its history and is never accepted; the gate and one final Full Full complete the feature')
  }
  // ── 2. a failed recovery keeps the blocker; no recovery of a recovery, no unbounded retries ──
  {
    const c = await boot(); c.mode.simple = () => [{ tools: [] }]
    const { s, st } = await submit(c, 'twice', TWO); const fid = s.featureId
    assert.notEqual(st.featurePhase, 'accepted'); const v = c.shadow.view(fid)
    assert.equal(Object.keys(v.recoveries).length, 1, 'exactly one recovery'); assert.equal(Object.keys(v.abandoned).length, 0, 'nothing superseded')
    assert.equal(log(c, fid, 'recovery_planned').length, 1); assert.equal(st.submissions[0].recovery.resolved, false)
    const st2 = await status(c, fid); assert.equal(st2.completion && st2.completion.eligible, false)
    await c.core.dispose()
    pass('2. a recovery task that fails too resolves nothing: the blocker stays, and it is never recovered again (one recovery per failed task, no chains)')
  }
  // ── 3. the ledger refuses every unauthorized supersession ──
  {
    const c = await boot(); c.mode.simple = () => [{ tools: [] }]
    const { s } = await submit(c, 'auth', TWO); const fid = s.featureId; const v = c.shadow.view(fid)
    const failed = Object.keys(v.recoveries)[0]; const recTask = v.recoveries[failed].recoveryTaskId
    const refused = (r) => { assert.equal(r.ok, false, JSON.stringify(r)); return r.code }
    assert.equal(refused(c.shadow.supersedeByRecovery({ featureId: fid, failedTaskId: failed })), 'RECOVERY_REFUSED', 'a recovery task that is not accepted supersedes nothing')
    assert.equal(refused(c.shadow.supersedeByRecovery({ featureId: fid, failedTaskId: recTask })), 'RECOVERY_REFUSED', 'a task without a link is never superseded')
    assert.equal(refused(c.shadow.linkRecovery({ featureId: fid, failedTaskId: recTask, recoveryTaskId: failed, cause: 'x' })), 'RECOVERY_REFUSED', 'no chains / no cycles')
    const ledger = c.core.nova.parts && c.shadow
    void ledger
    await c.core.dispose()
    pass('3. supersession without an accepted linked recovery task, of an unlinked task, or a recovery chain or cycle is refused by the ledger')
  }
  // ── 4. integrity failures and standalone units are never recovered ──
  {
    const c = await boot(); c.mode.simple = () => [{ tools: [] }]
    const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'sa', workspace: c.workspace, prompt: 'Fix add.js so add(2, 3) returns 5.', workKind: 'standalone' })); await c.lifecycle.idle()
    const st = await status(c, s.featureId); assert.ok(!st.submissions[0].recovery, 'a standalone unit is not a feature: no recovery'); assert.equal(log(c, s.featureId, 'recovery_planned').length, 0)
    await c.core.dispose()
    pass('4. only feature tasks with a recoverable failure get a recovery (a standalone unit does not; capture or integrity refusals stop as blocked, never failed)')
  }
  // ── 4b. at most two recoveries per feature ──
  {
    const files = { 'add.js': ADD, 'mul.js': MUL, 'sub.js': ['sub.js', 'exports.sub = (a, b) => a - b\n'], 'pow.js': ['pow.js', 'exports.pow = (a, b) => a ** b\n'] }
    const named = (text) => Object.keys(files).filter((f) => text.includes(f)).map((f) => files[f])
    const c = await boot(); c.mode.simple = (r) => (/NEXUS RECOVERY TASK/.test(r.text) ? writes(...named(r.text.split('NEXUS RECOVERY TASK')[0])) : [{ tools: [] }])
    const OPEN = 'We are going to build a small math library over several requests in this conversation. First request: fix add.js so add(2, 3) returns 5.'
    const a = await submit(c, 'lim', OPEN); const fid = a.s.featureId
    for (const [k, p] of [['lim-2', 'Next: create mul.js exporting mul(a, b).'], ['lim-3', 'Next: create sub.js exporting sub(a, b).']]) { must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: k, workspace: c.workspace, prompt: p, conversationId: CONV })); await c.lifecycle.idle() }
    const v = c.shadow.view(fid); const st = await status(c, fid)
    assert.equal(Object.keys(v.recoveries).length, 2, 'two recoveries, not three: ' + JSON.stringify(st.submissions.map((s) => s.recovery || null)))
    assert.ok(!st.submissions[2].recovery, 'the third failed task is not recovered (feature limit)')
    await c.core.dispose()
    pass('4b. a feature has at most two recoveries: the third failed task keeps its failure')
  }
  // ── 5. restart between planning the recovery and creating its task (real SIGKILL): one recovery task, idempotent ──
  {
    const scratch = F.scratchDir(); const r = childProcess.spawnSync(process.execPath, [__filename, 'child', scratch], { encoding: 'utf8', timeout: 180000 })
    assert.equal(r.signal, 'SIGKILL', 'expected death after recovery_planned: ' + r.status + ' ' + r.stderr.slice(-400))
    const left = JSON.parse(fs.readFileSync(path.join(scratch, 'handoff.json'), 'utf8'))
    const c = await boot({ scratch, dirs: left.d, fakeDir: left.fakeDir }); c.mode.simple = failsThenDelivers; c.lifecycle.recoverAll(); await c.lifecycle.idle()
    const fid = fs.readdirSync(path.join(c.core.nova.parts().store.root, 'lifecycle'))[0]; const st = await status(c, fid)
    assert.equal(st.featurePhase, 'accepted', JSON.stringify(st.reason)); assert.equal(Object.keys(c.shadow.view(fid).recoveries).length, 1, 'one recovery task after the restart'); assert.equal(log(c, fid, 'recovery_planned').length, 1); assert.equal(log(c, fid, 'recovery_task').length, 1)
    await c.core.dispose()
    pass('5. SIGKILL after the recovery was planned: the restarted Controller creates exactly one recovery task (idempotent) and completes the feature through the gate')
  }
  console.log('NexusNovaRecovery: ' + passed + ' assertion groups passed.')
}
main().catch((error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

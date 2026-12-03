'use strict'

/**
 * Track B — the N03 repair crash window, with REAL process deaths (a child process running the real Controller, Foundation, journal and lifecycle kills itself
 * with SIGKILL at an injection point). Opening a repair attempt is three durable steps: carve the reviewer budget, open the attempt, record its brief. A crash
 * between any two must neither strand the task, nor run the attempt without its brief, nor spend a second budget or attempt, nor widen the attempt limit.
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const N03 = require('../config/nexus/n03-repair.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')
const OWNER = localOwnerPrincipal('gui')
const PROMPT = 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.'
const bad = (n) => 'exports.add = (a, b) => a - b // attempt ' + n + '\n'

if (process.argv[2] === 'recover') {
  (async () => {
    const scratch = process.argv[3]; const h = JSON.parse(fs.readFileSync(path.join(scratch, 'handoff.json'), 'utf8'))
    const c = await F.boot(scratch, { noFeature: true, dirs: h.d, fakeDir: h.fakeDir, label: 'crash-rec', hooks: { faultPoint: (n) => { if (n === 'n03-repair:after-recovery') process.kill(process.pid, 'SIGKILL') } } })
    c.b.state.varyFindings = true   // each attempt's defect differs: the attempt limit, not the no-progress rule, ends the task
    c.lifecycle.recoverAll(); await c.lifecycle.idle(); process.exit(7)
  })().catch((e) => { console.error(e); process.exit(8) })
} else if (process.argv[2] === 'child') {
  const [, , , scratch, point, nth, mode] = process.argv
  ;(async () => {
    let hits = 0
    const c = await F.boot(scratch, { noFeature: true, label: 'crash-a', hooks: { faultPoint: (n) => { if (n === point && ++hits === Number(nth)) process.kill(process.pid, 'SIGKILL') } } })
    c.b.state.varyFindings = true   // each attempt's defect differs: the attempt limit, not the no-progress rule, ends the task
    fs.writeFileSync(path.join(scratch, 'handoff.json'), JSON.stringify({ d: c.d, fakeDir: c.fakeDir }))
    let n = 0; c.mode.simple = () => [{ tools: [{ write: ['add.js', bad(++n)] }] }]; void mode
    const s = await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'crash', workspace: c.workspace, prompt: PROMPT })
    fs.writeFileSync(path.join(scratch, 'ids.json'), JSON.stringify({ featureId: s.data.featureId, taskId: s.data.taskId }))
    await c.lifecycle.idle()
    process.exit(7)   // reached the end: the injection point never fired
  })().catch((e) => { console.error(e); process.exit(8) })
}

/** Run the child until it kills itself; returns the durable state it left. */
function crash(point, nth = 1) {
  const scratch = F.scratchDir()
  const r = childProcess.spawnSync(process.execPath, [__filename, 'child', scratch, point, String(nth)], { encoding: 'utf8', timeout: 120000 })
  assert.equal(r.signal, 'SIGKILL', point + ': the child must die at the injection point, got ' + r.status + '/' + r.signal + ' ' + r.stderr)
  return { scratch, ...JSON.parse(fs.readFileSync(path.join(scratch, 'handoff.json'), 'utf8')), ...JSON.parse(fs.readFileSync(path.join(scratch, 'ids.json'), 'utf8')) }
}
let k = 0
async function restart(left, worker, options = {}) {
  const c = await F.boot(left.scratch, { noFeature: true, dirs: left.d, fakeDir: left.fakeDir, label: 'crash-r' + (++k), ...options })
  c.b.state.varyFindings = true   // each attempt's defect differs: the attempt limit, not the no-progress rule, ends the task
  const prompts = []; c.mode.simple = (r) => { prompts.push(r.text); return [{ tools: [{ write: ['add.js', worker(prompts.length)] }] }] }
  const task = () => c.core.nova.parts().store.getTask({ kind: 'internal' }, left.taskId)
  return { c, prompts, task, async settle() { c.lifecycle.recoverAll(); await c.lifecycle.idle(); return c.api.novaLifecycleStatus(OWNER, { featureId: left.featureId }).then((r) => r.data) } }
}
const briefs = (t) => t.evidence.filter((e) => e.trusted && e.kind === N03.BRIEF_KIND)
const reviewScopes = (t) => t.budgets.filter((b) => b.ownerAgentId === 'reviewer-1')

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  for (const point of ['n03-repair:after-allocate', 'n03-repair:after-attempt', 'n03-repair:after-brief']) {
    const left = crash(point)
    const r = await restart(left, () => H.GOOD); const before = r.task()
    const st = await r.settle(); const t = r.task()
    if (process.env.N03_CRASH_REPORT) { console.log(point, JSON.stringify({ before: { state: before.state, attempts: before.attempts.length, briefs: briefs(before).length, scopes: reviewScopes(before).length }, after: { phase: st.phase, reason: st.reason, attempts: t.attempts.length, briefs: briefs(t).length, scopes: reviewScopes(t).length, worker: r.prompts.map((p) => /NEXUS N03 REPAIR/.test(p)) } })); await r.c.core.dispose(); continue }
    assert.equal(st.phase, 'accepted', point + ': ' + JSON.stringify(st.reason))
    assert.equal(t.attempts.length, 2, point + ': exactly one repair attempt'); assert.equal(briefs(t).length, 1); assert.equal(briefs(t)[0].attemptId, t.attempts[1].attemptId)
    assert.equal(reviewScopes(t).length, 2, point + ': exactly one reviewer scope carved'); assert.equal(r.prompts.length, 1); assert.match(r.prompts[0], /NEXUS N03 REPAIR \(attempt 2 of this task; N03 repair 1 of at most 2\)/); assert.match(r.prompts[0], /add\.js: defect/)
    assert.ok(r.prompts[0].startsWith(PROMPT)); await r.c.core.dispose()
    pass('SIGKILL at ' + point + ': restart finishes the same repair (one attempt, one brief, one carved scope), the worker gets the brief, accepted')
  }
  // the second repair (the last one allowed): a crash in ITS window neither loses the repair nor widens the limit
  {
    const left = crash('n03-repair:after-attempt', 2); const r = await restart(left, (n) => bad('r' + n)); const st = await r.settle(); const t = r.task()
    assert.equal(st.reason.code, 'N03_REPAIR_LIMIT', JSON.stringify(st.reason)); assert.equal(t.attempts.length, 1 + N03.DEFAULTS.maxAttempts); assert.equal(briefs(t).length, N03.DEFAULTS.maxAttempts); assert.equal(r.prompts.length, 1, 'only the interrupted attempt runs')
    await r.c.core.dispose(); pass('crash in the LAST allowed repair: recovered once, then N03_REPAIR_LIMIT; the limit and the attempt count are unchanged')
  }
  // a crash DURING the recovery itself, then another restart
  {
    const left = crash('n03-repair:after-attempt'); const dead = childProcess.spawnSync(process.execPath, [__filename, 'recover', left.scratch], { encoding: 'utf8', timeout: 120000 }); assert.equal(dead.signal, 'SIGKILL', dead.stderr)
    const r = await restart(left, () => H.GOOD); const st = await r.settle(); const t = r.task()
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(t.attempts.length, 2); assert.equal(briefs(t).length, 1); assert.equal(reviewScopes(t).length, 2)
    await r.c.core.dispose(); pass('a second SIGKILL right after the recovery recorded the brief: the next restart continues, nothing is recorded twice')
  }
  // without the recovery nothing runs: the Foundation itself refuses a later attempt that has no brief; and the recovery is the Controller's only
  {
    const left = crash('n03-repair:after-attempt'); const r = await restart(left, () => H.GOOD); const t = r.task()
    const run = await r.c.api.novaRun(OWNER, { taskId: left.taskId, expectedRevision: String(t.revision) }); assert.equal(run.ok, false); assert.equal(run.error.code, 'N03_REPAIR_INCOMPLETE'); assert.equal(r.prompts.length, 0)
    for (const p of [undefined, OWNER, { kind: 'operator', operatorId: 'x' }]) { const x = r.c.core.nova.recoverN03Repair(p, { taskId: left.taskId, expectedRevision: String(t.revision) }); assert.equal((x.error || x).code, 'UNAUTHORIZED') }
    // the rebuilt brief is byte-identical to the one an uninterrupted opening records
    const whole = crash('n03-repair:after-brief'); const w = await restart(whole, () => H.GOOD); const expected = briefs(w.task())[0].payload
    const rec = r.c.core.nova.recoverN03Repair({ kind: 'internal' }, { taskId: left.taskId, expectedRevision: String(t.revision) }); assert.equal(rec.ok, true, JSON.stringify(rec))
    const norm = (p) => { const { fromAttemptId, fromPlanId, ...rest } = p; return rest }
    assert.deepEqual(norm(briefs(r.task())[0].payload), norm(expected)); assert.equal(briefs(r.task())[0].payload.fromAttemptId, r.task().attempts[0].attemptId)
    const twice = r.c.core.nova.recoverN03Repair({ kind: 'internal' }, { taskId: left.taskId, expectedRevision: String(r.task().revision) }); assert.equal((twice.error || twice).code, 'N03_REPAIR_NOT_RECOVERABLE')
    await r.c.core.dispose(); await w.c.core.dispose(); pass('no brief, no run (N03_REPAIR_INCOMPLETE); only the Controller recovers; the rebuilt brief equals the uninterrupted one; a second recovery is refused')
  }
  // an attempt that already did something is never given a brief after the fact
  {
    const v = { state: 'executing', currentAttemptId: 'a2', attempts: [{ attemptId: 'a1', ordinal: 1 }, { attemptId: 'a2', ordinal: 2 }], evidence: [], effects: [] }
    assert.ok(N03.recoverableView(v)); assert.equal(N03.recoverableView({ ...v, effects: [{ attemptId: 'a2' }] }), null); assert.equal(N03.recoverableView({ ...v, attempts: [v.attempts[0], { ...v.attempts[1], candidate: { candidateId: 'c' } }] }), null); assert.equal(N03.recoverableView({ ...v, state: 'held' }), null)
    assert.equal(N03.briefMissing({ ...v, currentAttemptId: 'a1' }), false, 'a first attempt has no brief')
    pass('a later attempt that has an effect, a candidate or a hold is not recoverable')
  }
  console.log('NexusNovaN03Crash: ' + passed + ' groups passed.')
}
if (!['child', 'recover'].includes(process.argv[2])) main().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

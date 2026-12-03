'use strict'

/**
 * Nova Parallel recovery, cancellation, fencing and composition gates (the deterministic emulation: the fake DSH agent surface and a
 * scripted transport; N01-N04 and the Parallel driver are real). A crash is a SimulatedCrash thrown from a journal-adjacent fault
 * point; the "restart" is a NEW Controller core over the same data root, whose recovery (N01/N02/N03) decides what the journal says.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const P = require('./lib/NovaParallelHarness.cjs')
const { H, boot, makeBarrier, planText, node, READY, BUDGET, tick } = P
const { PLAN_KIND, DECISION_KIND, NODE_RESULT_KIND, INTEGRATION_KIND } = require('../config/nexus/nova-parallel.cjs')
const W = require('../config/nexus/worktrees.cjs')
const { SimulatedCrash } = require('../config/nexus/task-store.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-parallel-recovery-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const I = { kind: 'internal' }
const { ipc: PR } = H.principals
const status = async (api, taskId) => { const r = await api.getStatus(PR, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }
const submit = async (b, key, budget = BUDGET) => { const s = await H.submitTask(b.api, PR, b.d, key, 'fix add and mul, then wire them into index', budget); b.state.taskId = s.taskId; return s }
const run = (b, s) => b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision })
const rerun = async (b, taskId) => run(b, { taskId, revision: (await status(b.api, taskId)).revision })
const verify = (b, taskId, revision) => b.api.novaVerify(PR, { taskId, expectedRevision: revision, checks: ['unit'] })
const count = (b, kind) => b.state.calls.filter((c) => c.kind === kind).length
const scope = (st, agentId) => st.budget.scopes.find((x) => x.ownerAgentId === agentId)
const viewOf = (b, taskId) => b.core.nova.parts().store.getTask(I, taskId)
const sessionsOf = (b, taskId) => viewOf(b, taskId).effects.filter((e) => e.kind === 'agent-session')
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8')
const untouched = (dir) => { for (const [f, t] of Object.entries(P.FIXTURE)) assert.equal(read(dir, f), t, 'the task workspace is untouched: ' + f); assert.equal(fs.readdirSync(dir).sort().join(','), Object.keys(P.FIXTURE).sort().join(',')) }
const writes = (files) => [{ tools: Object.entries(files).map(([f, t]) => ({ write: [f, t] })) }]
const digestOf = (dir) => W.treeDigest(W.scanTree(dir))

async function main() {
  // ───────────── 1. crash at EVERY Parallel boundary: what the journal says on restart, and what a resumed run does ─────────────
  {
    const classes = {
      // nothing a worker could have done exists yet: the task is runnable and resumes
      runnable: [['parallel:after-baseline', { plan: 1 }], ['parallel:after-plan-call', { plan: 2 }], ['parallel:after-plan-record', { plan: 1 }], ['parallel:after-budgets', { plan: 1 }], ['parallel:node-before-intent', { plan: 1 }]],
      // a worker session intent without an outcome: N01 holds the task; nothing is re-run, re-contacted or completed
      held: ['parallel:node-after-intent', 'parallel:node-after-bind', 'parallel:node-after-turn', 'parallel:node-before-settle'],
      // the node's session settled: the node is NOT restarted; its result is captured / integrated from durable artifacts
      resumable: ['parallel:node-after-settle', 'parallel:node-after-capture', 'parallel:node-after-result', 'parallel:before-integration-record', 'parallel:after-integration'],
      assessing: [['parallel:before-assess', 1], ['parallel:after-assess-call', 2], ['parallel:after-assessment', 1]],
    }
    const crashAndRestart = async (point, hooks = {}) => {
      let armed = true
      const b = boot(scratch, 'crash-' + point.replace(/\W+/g, '-'), { maxConcurrent: 1, generation: 'gen-1', faultPoint: (name) => { if (armed && name === point) throw new SimulatedCrash(name) }, ...hooks })
      const s = await submit(b, 'k'); let crashed = null; try { await run(b, s) } catch (e) { crashed = e }
      assert.ok(crashed instanceof SimulatedCrash, point + ': ' + String(crashed)); armed = false
      const after = boot(scratch, 'crash2-' + point.replace(/\W+/g, '-'), { dirs: b.d, workspacesRoot: b.wsRoot, maxConcurrent: 1, generation: 'gen-2', ...hooks })
      return { b, after, s, st: await status(after.api, s.taskId) }
    }
    for (const [point, expect] of classes.runnable) {
      const { b, after, s, st } = await crashAndRestart(point)
      assert.equal(st.status, 'running', point); assert.equal(sessionsOf(after, s.taskId).length, 0, point + ': no session exists'); untouched(b.d.workspace)
      const r = await rerun(after, s.taskId); assert.equal(r.ok, true, point + ': ' + JSON.stringify(r.error)); const planCalls = b.state.calls.filter((c) => c.kind === 'plan').length + count(after, 'plan')
      assert.equal(planCalls, expect.plan, point + ': a persisted plan is reused, an unpersisted one is bought again (disclosed, charged)'); assert.equal(sessionsOf(after, s.taskId).length, 3, point); assert.equal((await verify(after, s.taskId, r.data.revision)).data.verdict, 'passed', point)
      const done = await status(after.api, s.taskId); assert.equal(scope(done, 'orchestrator-1').ledger.authorizedCalls, expect.plan + 1, point + ': every orchestrator call that ran stays charged'); await after.core.dispose(); await b.core.dispose()
    }
    for (const point of classes.held) {
      const { b, after, s, st } = await crashAndRestart(point)
      assert.deepEqual([st.status, st.lifecycleState], ['held', 'held'], point); assert.match(st.statusReason, /^uncertain-effect:/, point); untouched(b.d.workspace)
      for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await after.api[op](PR, { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] })).ok, false, point + ' ' + op)
      assert.equal(after.state.calls.length, 0, point + ': nothing re-contacted a provider after the restart'); assert.equal(after.state.starts.length, 0, point + ': the worker was not re-started'); assert.equal(st.completion.decided, null)
      assert.equal(sessionsOf(after, s.taskId).filter((e) => e.state === 'held').length, 1, point + ': the unconfirmed session is held, not retried'); assert.ok(fs.readdirSync(path.join(b.wsRoot, s.taskId)).length >= 1, point + ': the worker\'s directory is kept (quarantined) for inspection')
      assert.ok(scope(st, 'orchestrator-1').ledger.authorizedCalls >= 1, point + ': what ran stays charged'); await after.core.dispose(); await b.core.dispose()
    }
    for (const point of classes.resumable) {
      const { b, after, s, st } = await crashAndRestart(point)
      assert.equal(st.status, 'running', point + ': nothing is uncertain: the node\'s session had settled'); untouched(b.d.workspace); const sessionsBefore = sessionsOf(after, s.taskId).length; assert.equal(sessionsBefore, 1, point)
      const r = await rerun(after, s.taskId); assert.equal(r.ok, true, point + ': ' + JSON.stringify(r.error))
      assert.deepEqual(after.state.starts.map((x) => x.nodeId + ':' + x.attempt), ['mul:1', 'idx:1'], point + ': the settled node was NOT restarted; only the remaining nodes ran'); assert.equal(sessionsOf(after, s.taskId).length, 3, point)
      assert.equal(viewOf(after, s.taskId).evidence.filter((e) => e.trusted && e.kind === NODE_RESULT_KIND && e.payload.nodeId === 'add').length, 1, point + ': one result per node attempt'); assert.equal(viewOf(after, s.taskId).evidence.filter((e) => e.trusted && e.kind === INTEGRATION_KIND && e.payload.nodeId === 'add').length, 1, point + ': one integration per node attempt')
      assert.equal(read(after.d.workspace, 'add.js'), P.GOOD_ADD, point + ': add\'s result survived the crash'); assert.equal((await verify(after, s.taskId, r.data.revision)).data.verdict, 'passed', point); await after.core.dispose(); await b.core.dispose()
    }
    for (const [point, expectAssess] of classes.assessing) {
      const { b, after, s, st } = await crashAndRestart(point)
      assert.equal(st.status, 'running', point); untouched(b.d.workspace); assert.equal(sessionsOf(after, s.taskId).length, 3, point + ': every worker finished before the crash')
      const r = await rerun(after, s.taskId); assert.equal(r.ok, true, point + ': ' + JSON.stringify(r.error)); assert.equal(after.state.starts.length, 0, point + ': no worker was restarted')
      assert.equal(b.state.calls.filter((c) => c.kind === 'assess').length + count(after, 'assess'), expectAssess, point + ': a recorded decision is reused; an unrecorded one is asked again (both charged)'); assert.equal((await verify(after, s.taskId, r.data.revision)).data.verdict, 'passed', point); await after.core.dispose(); await b.core.dispose()
    }
    // PUBLISH boundaries
    const pubPoints = [['parallel:before-publish', 'runnable'], ['parallel:publish-after-intent', 'baseline'], ['parallel:publish-op-first', 'baseline'], ['parallel:publish-op-mid', 'partial'], ['parallel:publish-op-last', 'partial'], ['parallel:publish-before-settle', 'integrated'], ['parallel:after-publish', 'settled']]
    for (const [point, where] of pubPoints) {
      const { b, after, s, st } = await crashAndRestart(point)
      const v = viewOf(after, s.taskId); const intent = v.effects.find((e) => e.kind === 'workspace-publish')
      if (where === 'runnable') {
        assert.equal(st.status, 'running', point); untouched(b.d.workspace); const r = await rerun(after, s.taskId); assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(after.state.starts.length, 0); assert.equal((await verify(after, s.taskId, r.data.revision)).data.verdict, 'passed')
      } else if (where === 'settled') {
        assert.equal(st.status, 'running', point); assert.equal(intent.state, 'succeeded'); const r = await rerun(after, s.taskId); assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(viewOf(after, s.taskId).effects.filter((e) => e.kind === 'workspace-publish').length, 1, 'a re-run does not publish twice'); assert.equal((await verify(after, s.taskId, r.data.revision)).data.verdict, 'passed')
      } else {
        // the publish intent has no outcome: held, never replayed. The destination state is CLASSIFIABLE from the recorded digests.
        assert.deepEqual([st.status, intent.state], ['held', 'held'], point); const dest = digestOf(b.d.workspace)
        const state = dest === intent.params.baselineTreeDigest ? 'baseline' : dest === intent.params.integratedTreeDigest ? 'integrated' : 'partial'; assert.equal(state, where, point + ': the destination is ' + where + ' and the digests say so')
        if (where === 'partial') assert.notEqual(read(b.d.workspace, 'add.js') + read(b.d.workspace, 'mul.js') + (fs.existsSync(path.join(b.d.workspace, 'index.js')) ? 'i' : ''), P.BAD_ADD + P.BAD_MUL + 'i'.repeat(0), point)
        for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await after.api[op](PR, { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] })).ok, false, point + ' ' + op)
        assert.equal(after.state.calls.length, 0, point + ': nothing re-contacted a provider'); assert.equal(after.state.starts.length, 0)
      }
      await after.core.dispose(); await b.core.dispose()
    }
    // an artifact that is lost or tampered with between the crash and the resume fails ITS node only; the node is re-run within its attempt bound
    for (const [label, damage] of [['missing', (f) => fs.rmSync(f)], ['tampered', (f) => fs.writeFileSync(f, '{"schema":"nexus.parallel-changeset/1","changes":[]}')]]) {
      const { b, after, s } = await crashAndRestart('parallel:node-after-result')
      const dir = path.join(after.core.nova.parts().store.root, 'parallel', s.taskId, 'changesets'); const file = path.join(dir, fs.readdirSync(dir)[0]); damage(file)
      const r = await rerun(after, s.taskId); assert.deepEqual([r.ok, r.error.code], [false, 'PARALLEL_INCOMPLETE'], label + ': ' + JSON.stringify(r.error)); const byId = Object.fromEntries(r.error.details.nodes.map((n) => [n.id, n]))
      assert.match(byId.add.reason, /^artifact-unusable:ARTIFACT_(MISSING|CORRUPT)/, label); assert.equal(byId.add.state, 'failed'); assert.equal((await status(after.api, s.taskId)).status, 'running', label + ': not held, not crashed'); untouched(b.d.workspace)
      assert.deepEqual(after.state.starts.map((x) => x.nodeId), ['mul'].concat(byId.idx.state === 'blocked' ? [] : ['idx']), label + ': the lost artifact is not silently re-created; independent nodes still ran')
      const again = await rerun(after, s.taskId); assert.equal(again.ok, true, label + ': ' + JSON.stringify(again.error)); assert.deepEqual(sessionsOf(after, s.taskId).filter((e) => e.params.nodeId === 'add').map((e) => [e.params.nodeAttempt, e.state]), [[1, 'succeeded'], [2, 'succeeded']], label + ': add ran again (its second attempt) because its first result could not be imported')
      assert.equal((await verify(after, s.taskId, again.data.revision)).data.verdict, 'passed', label); await after.core.dispose(); await b.core.dispose()
    }
    // a crash while TWO workers are live: both unsettled sessions are held; a worker that already integrated is safe
    const cb = makeBarrier(2); let armed = true
    const live = boot(scratch, 'crash-concurrent', { maxConcurrent: 2, generation: 'gen-1', faultPoint: (name) => { if (armed && name === 'parallel:node-after-turn') throw new SimulatedCrash(name) }, steps: (id) => (id === 'idx' ? P.DEFAULT_STEPS.idx() : [{ provider: async () => { await cb.arrive(); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: [id + '.js', id === 'add' ? P.GOOD_ADD : P.GOOD_MUL] }] }]) })
    const ls = await submit(live, 'k'); let lc = null; try { await run(live, ls) } catch (e) { lc = e } assert.ok(lc instanceof SimulatedCrash); armed = false
    const lafter = boot(scratch, 'crash-concurrent2', { dirs: live.d, workspacesRoot: live.wsRoot, generation: 'gen-2' }); const lst = await status(lafter.api, ls.taskId)
    assert.equal(lst.status, 'held'); assert.deepEqual(sessionsOf(lafter, ls.taskId).map((e) => e.state).sort(), ['held', 'held'], 'both live sessions are held, neither is re-run'); untouched(live.d.workspace); assert.equal(lafter.state.starts.length, 0); await lafter.core.dispose(); await live.core.dispose()
    pass('a crash at EVERY Parallel boundary is recovered from the journal: before any worker the task resumes (a persisted plan is reused, an unpersisted one re-bought and charged); with a live worker session the task is held and nothing is re-run, re-contacted or completed; once a node settled it is never restarted (result captured/integrated from durable artifacts); a recorded decision is reused; a crash mid-publish is held with the destination classifiable as baseline/partial/integrated from the recorded digests; two live workers are both held')
  }

  // ───────────── 2. cancellation: before workers, during them (all stopped), partially, and before publish ─────────────
  {
    // (a) during planning: honoured, nothing started, the task stays runnable and the paid plan is reused
    let release; const gate = new Promise((r) => { release = r }); let entered = false
    const a = boot(scratch, 'cancel-plan', { plan: async () => { entered = true; await gate; return { text: planText() } } }); const as = await submit(a, 'k')
    const running = run(a, as); for (let i = 0; i < 100 && !entered; i += 1) await tick(10); assert.equal(entered, true)
    const c1 = await a.api.novaCancel(PR, { taskId: as.taskId, expectedRevision: as.revision }); assert.deepEqual([c1.ok, c1.data.requested, c1.data.sessionId], [true, true, null]); release()
    const stopped = await running; assert.deepEqual([stopped.ok, stopped.error.code, stopped.error.details.workerStarted], [false, 'RUN_CANCELLED', false]); assert.equal(a.state.starts.length, 0); untouched(a.d.workspace)
    const ast = await status(a.api, as.taskId); assert.deepEqual([ast.status, ast.evidence.byKind[PLAN_KIND]], ['running', 1]); assert.equal((await a.api.novaCancel(PR, { taskId: as.taskId, expectedRevision: ast.revision })).error.code, 'NOT_CANCELLABLE', 'no run in flight: refused, never faked')
    const resumed = await rerun(a, as.taskId); assert.equal(resumed.ok, true, JSON.stringify(resumed.error)); assert.equal(count(a, 'plan'), 1, 'the stopped run left its plan; the next run reuses it'); await a.core.dispose()
    // (b) during the workers: EVERY live session is stopped; a confirmed stop is runnable, an unknown outcome is held
    for (const [label, confirmed] of [['confirmed', true], ['unknown', false]]) {
      const cancelled = new Set(); const releases = []; let inTurn = 0
      const w = boot(scratch, 'cancel-workers-' + label, {
        maxConcurrent: 2, steps: (id, info) => (id === 'idx' || info.attempt > 1 ? P.DEFAULT_STEPS[id]() : [{ provider: () => new Promise((resolve) => { inTurn += 1; releases.push(resolve) }), tools: [{ write: [id + '.js', id === 'add' ? P.GOOD_ADD : P.GOOD_MUL] }] }]),
        onCancel: (sid) => { cancelled.add(sid); if (confirmed) for (const r of releases) r({ failure: { code: 'RATE_LIMITED', message: 'stopped' } }) }, retryPlugin: false,
        awaitTurnEnd: async (sid, options, getTurn, info) => { if (info.attempt > 1 || info.nodeId === 'idx') { const rec = await getTurn(); return { reason: rec.error ? 'error' : 'end' } } return confirmed ? (await getTurn(), { reason: 'aborted' }) : (await tick(150), { reason: 'unknown', error: 'timeout' }) },
      })
      const ws = await submit(w, 'k'); const live = run(w, ws); for (let i = 0; i < 200 && inTurn < 2; i += 1) await tick(10); assert.equal(inTurn, 2, label + ': both workers are live')
      const cancel = await w.api.novaCancel(PR, { taskId: ws.taskId, expectedRevision: ws.revision }); assert.deepEqual([cancel.ok, cancel.data.sessions], [true, 2]); assert.equal(cancelled.size, 2, label + ': EVERY live session was told to stop')
      const result = await live; assert.equal(result.ok, false); assert.equal(count(w, 'assess'), 0, label + ': no assessment after a stop'); untouched(w.d.workspace)
      const wst = await status(w.api, ws.taskId)
      if (confirmed) { assert.deepEqual([result.error.code, result.error.details.cancel, wst.status], ['RUN_CANCELLED', 'confirmed-stopped', 'running']); assert.deepEqual(sessionsOf(w, ws.taskId).map((e) => e.state), ['failed', 'failed']) } else { assert.deepEqual([result.error.code, result.error.details.cancel, wst.status], ['OUTCOME_UNCERTAIN', 'outcome-unknown', 'held']) }
      assert.equal((await w.api.novaComplete(PR, { taskId: ws.taskId, expectedRevision: wst.revision })).ok, false)
      if (confirmed) { const again = await rerun(w, ws.taskId); assert.equal(again.ok, true, JSON.stringify(again.error)); assert.deepEqual(w.state.starts.map((x) => x.nodeId + ':' + x.attempt).slice(2).sort(), ['add:2', 'idx:1', 'mul:2'], 'after a confirmed stop the cancelled nodes run again (their second attempt)'); assert.equal((await verify(w, ws.taskId, again.data.revision)).data.verdict, 'passed') }
      await w.core.dispose()
    }
    // (c) PARTIAL cancellation: one node finished and integrated, another is live. The finished result is kept; the live one is stopped; only it runs again
    let relMul; let mulLive = false
    const p = boot(scratch, 'cancel-partial', { maxConcurrent: 2, retryPlugin: false, steps: (id, info) => (id === 'mul' && info.attempt === 1 ? [{ provider: () => new Promise((resolve) => { mulLive = true; relMul = resolve }), tools: [{ write: ['mul.js', P.GOOD_MUL] }] }] : P.DEFAULT_STEPS[id]()),
      onCancel: (sid, info) => { if (info.nodeId === 'mul' && relMul) relMul({ failure: { code: 'RATE_LIMITED', message: 'stopped' } }) } })
    const ps = await submit(p, 'k'); const prun = run(p, ps); for (let i = 0; i < 300 && !(mulLive && viewOf(p, ps.taskId).evidence.some((e) => e.kind === INTEGRATION_KIND && e.payload.nodeId === 'add')); i += 1) await tick(10)
    assert.ok(mulLive && viewOf(p, ps.taskId).evidence.some((e) => e.kind === INTEGRATION_KIND && e.payload.nodeId === 'add'), 'add finished and was integrated while mul is live')
    assert.equal((await p.api.novaCancel(PR, { taskId: ps.taskId, expectedRevision: ps.revision })).ok, true); const pr = await prun
    assert.deepEqual([pr.ok, pr.error.code, pr.error.details.cancel], [false, 'RUN_CANCELLED', 'confirmed-stopped']); assert.deepEqual(Object.fromEntries(pr.error.details.nodes.map((n) => [n.id, n.state])).add, 'integrated', 'the finished node\'s result is preserved'); untouched(p.d.workspace); assert.equal(count(p, 'assess'), 0)
    const pst = await status(p.api, ps.taskId); assert.equal(pst.status, 'running'); const pagain = await rerun(p, ps.taskId); assert.equal(pagain.ok, true, JSON.stringify(pagain.error))
    assert.deepEqual(p.state.starts.map((x) => x.nodeId + ':' + x.attempt).sort(), ['add:1', 'idx:1', 'mul:1', 'mul:2'], 'add was NOT restarted; mul ran again; then idx'); assert.equal((await verify(p, ps.taskId, pagain.data.revision)).data.verdict, 'passed'); await p.core.dispose()
    // (d) during the assessment: the (valid) decision is recorded, nothing is published, the workspace is untouched, and a later run publishes without asking again
    let rel2; const g2 = new Promise((r) => { rel2 = r }); let inAssess = false
    const m = boot(scratch, 'cancel-assess', { assess: async () => { inAssess = true; await g2; return { text: JSON.stringify(READY) } } }); const ms = await submit(m, 'k'); const mrun = run(m, ms)
    for (let i = 0; i < 400 && !inAssess; i += 1) await tick(10); assert.equal(inAssess, true); assert.equal((await m.api.novaCancel(PR, { taskId: ms.taskId, expectedRevision: ms.revision })).ok, true); rel2()
    const mr = await mrun; assert.deepEqual([mr.ok, mr.error.code, mr.error.details.cancel], [false, 'RUN_CANCELLED', 'stopped-before-publish']); untouched(m.d.workspace); assert.equal((await verify(m, ms.taskId, (await status(m.api, ms.taskId)).revision)).error.code, 'ORCHESTRATOR_NOT_READY', 'a stop before publish never counts as ready')
    const mresume = await rerun(m, ms.taskId); assert.equal(mresume.ok, true, JSON.stringify(mresume.error)); assert.deepEqual([count(m, 'assess'), m.state.starts.length], [1, 3], 'the recorded decision is reused: no second assessment, no worker restarted'); await m.core.dispose()
    pass('a stop during planning prevents any worker and leaves the plan; a stop during the workers is delivered to EVERY live session (confirmed -> runnable, nodes retried once; unknown -> held); a partial stop keeps the finished node\'s integrated result and re-runs only the stopped one; a stop during assessment publishes nothing and a later run reuses the recorded decision')
  }

  // ───────────── 3. fencing: a superseded host runs nothing, mid-run or before ─────────────
  {
    const a = boot(scratch, 'fence', { generation: 'gen-A' }); const s = await submit(a, 'k'); const newer = boot(scratch, 'fence2', { dirs: a.d, workspacesRoot: a.wsRoot, generation: 'gen-B' }); assert.equal((await newer.api.getStatus(PR, { taskId: s.taskId })).ok, true, 'the newer host takes ownership of the store')
    const r = await run(a, s); assert.equal(r.ok, false); assert.ok(['HOST_NOT_READY', 'ORCHESTRATOR_REFUSED'].includes(r.error.code), JSON.stringify(r.error)); assert.equal(a.state.calls.length, 0, 'the superseded host contacted no provider'); assert.equal(a.state.starts.length, 0); untouched(a.d.workspace)
    await newer.core.dispose(); await a.core.dispose()
    // superseded WHILE workers are live: their next admission is refused, nothing more is written by the old host, and the new host reads a consistent task
    let rel; let live = 0; const g = new Promise((res) => { rel = res }); let newer2 = null
    const b = boot(scratch, 'fence-mid', { generation: 'gen-A', maxConcurrent: 2, retryPlugin: false, steps: (id) => (id === 'idx' ? P.DEFAULT_STEPS.idx() : [{ provider: async () => { live += 1; await g; return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: [id + '.js', id === 'add' ? P.GOOD_ADD : P.GOOD_MUL] }] }, {}]) })
    const bs = await submit(b, 'k'); const brun = run(b, bs); for (let i = 0; i < 300 && live < 2; i += 1) await tick(10); assert.equal(live, 2)
    newer2 = boot(scratch, 'fence-mid2', { dirs: b.d, workspacesRoot: b.wsRoot, generation: 'gen-B' }); assert.equal((await newer2.api.getStatus(PR, { taskId: bs.taskId })).ok, true); rel()
    const br = await brun; assert.equal(br.ok, false, 'the superseded host\'s run ended in an error, never a success'); assert.equal(b.state.calls.filter((c) => c.kind === 'assess').length, 0, 'no assessment was bought by the superseded host'); untouched(b.d.workspace)
    const nst = await status(newer2.api, bs.taskId); assert.ok(['held', 'running'].includes(nst.status), 'the new host reads a consistent task: ' + nst.status); assert.equal(newer2.state.calls.length, 0, 'the new host did not re-contact a provider on its own'); await newer2.core.dispose(); await b.core.dispose()
    pass('a superseded host runs nothing (no provider contact, no worker), and a host superseded while workers are live ends its run in an error without assessing, publishing or touching the workspace; the new owner reads a consistent task')
  }

  // ───────────── 4. composition gates: Parallel is a trusted-composition kind, never client- or env-selectable ─────────────
  {
    const probe = async (label, mutate, reason, hooks = {}) => {
      const b = boot(scratch, 'gate-' + label, hooks); mutate(b); const s = await submit(b, 'k'); const r = await run(b, s)
      assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE', reason], label + ': ' + JSON.stringify(r.error)); assert.equal(b.state.calls.length, 0, label + ': no provider contact'); assert.equal(b.state.starts.length, 0); untouched(b.d.workspace)
      await b.core.dispose()
    }
    await probe('no-driver', (b) => { b.parallel.driver = undefined }, 'nova-executor-not-configured')
    await probe('driver-without-readiness', (b) => { b.parallel.driver = { run() {} } }, 'nova-executor-not-configured')
    await probe('no-simple', (b) => { b.parallel.simple = null }, 'nova-executor-not-configured')
    await probe('no-attest', (b) => { b.parallel.attest = undefined }, 'nova-executor-not-configured')
    await probe('port-missing', (b) => { b.parallel.ports = { ...b.parallel.ports, cancelTurn: undefined } }, 'nova-executor-not-configured')
    await probe('unattested', (b) => { b.parallel.attest = () => ({ ok: false, reason: 'peers-can-mutate-session' }) }, 'protection-not-verified')
    await probe('attest-throws', (b) => { b.parallel.attest = () => { throw new Error('x') } }, 'protection-not-verified')
    await probe('no-workspaces-root', (b) => { b.parallel.workspacesRoot = undefined }, 'nova-executor-not-configured')
    await probe('adapter-without-isolation', () => {}, 'nova-executor-not-configured', { isolatedRoots: [] })
    // an isolated root that overlaps the task workspace or Controller state is refused by the run itself
    for (const [label, rootOf] of [['inside-workspace', (b) => path.join(b.d.workspace, 'iso')], ['is-workspace', (b) => b.d.workspace], ['inside-state', (b) => path.join(b.core.dataRoot, 'iso')], ['contains-workspace', (b) => b.d.root]]) {
      const b = boot(scratch, 'root-' + label, {}); b.parallel.workspacesRoot = rootOf(b); const s = await submit(b, 'k'); const r = await run(b, s)
      assert.deepEqual([r.ok, r.error.code], [false, 'WORKSPACE_INVALID'], label + ': ' + JSON.stringify(r.error)); assert.equal(b.state.calls.length, 0, label); await b.core.dispose()
    }
    const sd = H.dirs(scratch, 'gate-shipped'); const shipped = H.bootCore(sd, { calls: [] }, { novaExtra: { executorKind: 'nova-parallel', executor: async () => ({}), parallel: undefined } })
    const shs = await H.submitTask(shipped.tasks, PR, sd, 'k'); const shr = await shipped.tasks.novaRun(PR, { taskId: shs.taskId, expectedRevision: shs.revision }); assert.deepEqual([shr.ok, shr.error.code, shr.error.details.reason], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE', 'nova-executor-not-configured']); await shipped.dispose()
    const plain = H.bootCore(H.dirs(scratch, 'gate-plain'), { calls: [] }, { nova: false }); assert.equal(plain.nova, undefined); const pr = await plain.tasks.novaRun(PR, { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1' }); assert.deepEqual([pr.ok, pr.error.code], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE']); await plain.dispose()
    pass('Parallel needs a configured driver, a Simple adapter composed for isolated workspaces, every EMv2 session port, a trusted workspaces root unrelated to the task workspace and Controller state, and a protection attestation; each missing or failing piece refuses the run with no provider contact; the shipped host has no Nova at all')
  }
}

main().then(() => { console.log('NexusNovaParallelRecovery: ' + passed + ' assertion groups passed.'); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } }, (error) => { console.error(error); process.exitCode = 1 })

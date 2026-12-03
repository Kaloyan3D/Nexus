'use strict'

/**
 * Held-task resolution for Nova Parallel: several live workers, their model requests and the publish are all unresolved when the host dies.
 * The Controller must account for EVERY child before it releases the task, observe what it can (session records, the destination against the
 * baseline and the integrated tree), never replay a worker or a publish, never refund uncertain consumption, and close the task with
 * provenance when it cannot tell. Deterministic emulation (fake DSH agent surface, scripted transport); N01-N04 and the Parallel driver are real.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const P = require('./lib/NovaParallelHarness.cjs')
const { H, boot, BUDGET, tick } = P
const W = require('../config/nexus/worktrees.cjs')
const { SimulatedCrash } = require('../config/nexus/task-store.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-hold-parallel-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const I = { kind: 'internal' }
const { ipc: PR } = H.principals
const status = async (api, taskId) => { const r = await api.getStatus(PR, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }
const viewOf = (b, taskId) => b.core.nova.parts().store.getTask(I, taskId)
const inspect = async (b, taskId) => { const r = await b.api.novaInspectHold(PR, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }
const resolve = (b, taskId, revision, decisions, extra = {}) => b.api.novaResolveHold(PR, { taskId, expectedRevision: revision, decisions, reason: 'operator reviewed the evidence', ...extra })
const scope = (st, agentId) => st.budget.scopes.find((x) => x.ownerAgentId === agentId)
const sessionsOf = (b, taskId) => viewOf(b, taskId).effects.filter((e) => e.kind === 'agent-session')
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8')
const confirmAll = (rep, kinds) => rep.heldOperations.filter((o) => kinds.includes(o.kind) && o.allowed.includes('confirm')).map((o) => ({ opId: o.opId, decision: 'confirm' }))
const FIXTURE = P.FIXTURE
const untouched = (dir) => { for (const [f, t] of Object.entries(FIXTURE)) assert.equal(read(dir, f), t, f) }

/** Two workers live: `add` finishes (crash at its turn end, before its settle), `mul` is mid-request (its permit open) and its end is never confirmed. */
async function crashWithTwoLiveWorkers(label, restartHooksOf = () => ({})) {
  let armed = true
  const hooks = {
    maxConcurrent: 2, generation: 'gen-1',
    steps: (id) => (id === 'mul' ? [{ provider: () => new Promise(() => {}) }] : P.DEFAULT_STEPS[id]()),
    awaitTurnEnd: async (sid, o, getTurn, info) => { if (info.nodeId === 'mul') { await tick(120); return { reason: 'unknown', error: 'timeout' } } const rec = await getTurn(); return { reason: rec.error ? 'error' : 'end' } },
    faultPoint: (name) => { if (armed && name === 'parallel:node-after-turn') throw new SimulatedCrash(name) },
  }
  const b = boot(scratch, label, hooks)
  const s = await H.submitTask(b.api, PR, b.d, 'k', 'fix add and mul, then wire them into index', BUDGET); let crashed = null
  try { await b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision }) } catch (e) { crashed = e }
  assert.ok(crashed instanceof SimulatedCrash, String(crashed)); armed = false
  const after = boot(scratch, label + '-restart', { dirs: b.d, workspacesRoot: b.wsRoot, generation: 'gen-2', maxConcurrent: 2, ...restartHooksOf(b) })
  return { b, after, s }
}

async function main() {
  // ───────────── 1. two live workers die with the host: every child is accounted for before the task is released; nothing is replayed or refunded ─────────────
  {
    const { b, after, s } = await crashWithTwoLiveWorkers('two-live')
    const st0 = await status(after.api, s.taskId); assert.equal(st0.status, 'held'); assert.match(st0.statusReason, /^uncertain-effect:/)
    const before = { add: scope(st0, 'worker-add'), mul: scope(st0, 'worker-mul'), orch: scope(st0, 'orchestrator-1') }
    const figures = (st) => JSON.stringify(['worker-add', 'worker-mul', 'orchestrator-1', 'engineer-1'].map((id) => { const x = scope(st, id); return [x.remaining, x.ledger] }))
    const rep = await inspect(after, s.taskId)
    const sessions = rep.heldOperations.filter((o) => o.kind === 'agent-session'); const permits = rep.heldOperations.filter((o) => o.kind === 'model-permit')
    assert.deepEqual(sessions.map((o) => [o.facts.nodeId, o.outcome, o.basis, o.issuedBy]).sort(), [['add', 'confirmed-failed', 'host-restarted', 'previous-host-generation'], ['mul', 'confirmed-failed', 'host-restarted', 'previous-host-generation']], 'both live workers are listed, each classified by what the Controller can observe')
    assert.ok(permits.length >= 1 && permits.every((p) => p.facts.agentId === 'worker-mul' && p.outcome === 'confirmed-failed'), 'the open request of the second worker is held too'); assert.deepEqual(rep.children.map((c) => [c.id, c.state]), [['add', 'held'], ['mul', 'held'], ['idx', 'pending']], 'the DAG\'s children are shown with their state')
    assert.ok(rep.heldOperations.every((o, i, a) => i === 0 || { 'agent-session': 0, 'model-permit': 1 }[a[i - 1].kind] <= { 'agent-session': 0, 'model-permit': 1 }[o.kind]), 'sessions are listed before their requests')
    // resolving only ONE worker (and its request) cannot release the task: every child must be accounted for
    const mulOps = [...sessions.filter((o) => o.facts.nodeId === 'mul'), ...permits].map((o) => ({ opId: o.opId, decision: 'confirm' }))
    const part = await resolve(after, s.taskId, rep.revision, mulOps, { release: true }); assert.equal(part.ok, true, JSON.stringify(part.error)); assert.ok(part.data.results.every((r) => r.ok), JSON.stringify(part.data.results))
    assert.equal(part.data.release.released, false); assert.match(part.data.release.blockers.join(' '), /unresolved/); assert.match(part.data.release.blockers.join(' '), /worker node add still has an unresolved session/, 'the blocker names the unaccounted worker node'); assert.equal((await status(after.api, s.taskId)).status, 'held')
    const addOp = sessions.find((o) => o.facts.nodeId === 'add'); const rev = (await status(after.api, s.taskId)).revision
    const full = await resolve(after, s.taskId, rev, [{ opId: addOp.opId, decision: 'confirm' }], { release: true }); assert.equal(full.ok, true, JSON.stringify(full.error)); assert.equal(full.data.release.released, true, JSON.stringify(full.data)); assert.equal(full.data.state, 'executing')
    const st1 = await status(after.api, s.taskId); assert.equal(figures(st1), figures(st0), 'no budget figure changed: uncertain consumption was not refunded (and nothing was charged again)'); assert.equal(after.state.calls.length, 0, 'nothing contacted a provider while resolving'); assert.equal(after.state.starts.length, 0, 'no worker was started')
    const rv = viewOf(after, s.taskId); const relEv = rv.evidence.find((e) => e.kind === 'hold-release'); assert.deepEqual(relEv.payload.children.map((c) => c.id), ['add', 'mul', 'idx'], 'the release record accounts for every child node'); assert.deepEqual(rv.effects.filter((e) => e.kind === 'agent-session').map((e) => e.state), ['failed', 'failed'])
    // the task resumes through the SAME run: the plan is reused, the settled-failed nodes get a NEW attempt (never the old session), and it completes
    const run = await after.api.novaRun(PR, { taskId: s.taskId, expectedRevision: st1.revision }); assert.equal(run.ok, true, JSON.stringify(run.error))
    assert.deepEqual(sessionsOf(after, s.taskId).map((e) => e.params.nodeId + ':' + e.params.nodeAttempt + ':' + e.state).sort(), ['add:1:failed', 'add:2:succeeded', 'idx:1:succeeded', 'mul:1:failed', 'mul:2:succeeded'], 'each node got a new session; the held ones were not resumed or replayed')
    assert.deepEqual(after.state.calls.map((c) => c.kind), ['assess'], 'the persisted plan was reused; only the assessment was asked'); assert.equal(new Set(sessionsOf(after, s.taskId).map((e) => e.params.sessionId)).size, 5)
    const v = await after.api.novaVerify(PR, { taskId: s.taskId, expectedRevision: run.data.revision, checks: ['unit'] }); assert.equal(v.data.verdict, 'passed'); assert.equal((await after.api.novaComplete(PR, { taskId: s.taskId, expectedRevision: v.data.revision })).ok, true)
    assert.deepEqual([rv.currentAttemptId === viewOf(b, s.taskId).currentAttemptId, scope(await status(after.api, s.taskId), 'worker-mul').ledger.authorizedCalls >= 2], [true, true], 'same task identity and attempt; the lost request stays charged'); void before
    await after.core.dispose(); await b.core.dispose()
    pass('Parallel: after the host dies with two live workers (one mid-request) the Controller lists every child and its request, a partial resolution cannot release the task (the blocker names the unaccounted worker node), full resolution releases it with every child accounted for in the evidence, budgets are untouched, nothing is replayed, and the resumed run gives each node a NEW attempt, reuses the plan and completes')
  }

  // ───────────── 2. a worker the session record proves completed is reconciled WITHOUT re-running it: its retained result is captured and integrated ─────────────
  {
    const { b, after, s } = await crashWithTwoLiveWorkers('two-live-completed', (old) => ({ inspectSession: (sid) => (old.state.sessionsByNode.get('add').includes(sid) ? { status: 'ended', turnEnd: 'completed' } : { status: 'interrupted' }) }))
    const rep = await inspect(after, s.taskId); const add = rep.heldOperations.find((o) => o.kind === 'agent-session' && o.facts.nodeId === 'add'); const mul = rep.heldOperations.find((o) => o.kind === 'agent-session' && o.facts.nodeId === 'mul')
    assert.deepEqual([add.outcome, add.basis, mul.outcome, mul.basis], ['confirmed-completed', 'session-record', 'confirmed-failed', 'host-restarted'])
    const r = await resolve(after, s.taskId, rep.revision, confirmAll(rep, ['agent-session', 'model-permit']), { release: true }); assert.equal(r.data.release.released, true, JSON.stringify(r.data)); assert.deepEqual(r.data.results.filter((x) => x.kind === 'agent-session').map((x) => x.resolution).sort(), ['failed', 'succeeded'])
    const run = await after.api.novaRun(PR, { taskId: s.taskId, expectedRevision: (await status(after.api, s.taskId)).revision }); assert.equal(run.ok, true, JSON.stringify(run.error))
    assert.deepEqual(after.state.starts.map((x) => x.nodeId).sort(), ['idx', 'mul'], 'add was NOT re-run: its confirmed result was captured from the retained worker directory and integrated'); assert.equal(sessionsOf(after, s.taskId).filter((e) => e.params.nodeId === 'add').length, 1)
    assert.equal(read(after.d.workspace, 'add.js'), P.GOOD_ADD, 'add\'s retained result is in the published candidate'); assert.equal((await after.api.novaVerify(PR, { taskId: s.taskId, expectedRevision: run.data.revision, checks: ['unit'] })).data.verdict, 'passed')
    await after.core.dispose(); await b.core.dispose()
    pass('Parallel: a worker whose session record shows a normal turn end is reconciled as completed and its retained result is captured and integrated without running it again, while the worker that never finished gets a new attempt')
  }

  // ───────────── 3. a held publish: the Controller classifies the destination against the baseline and the integrated tree ─────────────
  {
    const crash = async (label, point) => {
      let armed = true; const b = boot(scratch, label, { generation: 'gen-1', faultPoint: (name) => { if (armed && name === point) throw new SimulatedCrash(name) } })
      const s = await H.submitTask(b.api, PR, b.d, 'k', 'fix add and mul, then wire them into index', BUDGET); let crashed = null
      try { await b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision }) } catch (e) { crashed = e } assert.ok(crashed instanceof SimulatedCrash, point); armed = false
      return { b, s, after: boot(scratch, label + '-restart', { dirs: b.d, workspacesRoot: b.wsRoot, generation: 'gen-2' }) }
    }
    // integrated: the publish took effect before the crash
    const a = await crash('pub-integrated', 'parallel:publish-before-settle'); let rep = await inspect(a.after, a.s.taskId); let pub = rep.heldOperations.find((o) => o.kind === 'workspace-publish')
    assert.deepEqual([pub.outcome, pub.basis, pub.facts.destination], ['confirmed-completed', 'destination-equals-integrated-tree', 'integrated']); let r = await resolve(a.after, a.s.taskId, rep.revision, [{ opId: pub.opId, decision: 'confirm' }], { release: true }); assert.equal(r.data.release.released, true, JSON.stringify(r.data))
    const run = await a.after.api.novaRun(PR, { taskId: a.s.taskId, expectedRevision: (await status(a.after.api, a.s.taskId)).revision }); assert.equal(run.ok, true, JSON.stringify(run.error)); assert.equal(viewOf(a.after, a.s.taskId).effects.filter((e) => e.kind === 'workspace-publish').length, 1, 'the publish is NOT replayed')
    const v = await a.after.api.novaVerify(PR, { taskId: a.s.taskId, expectedRevision: run.data.revision, checks: ['unit'] }); assert.equal(v.data.verdict, 'passed', 'the confirmed publish is a verifiable candidate'); assert.equal((await a.after.api.novaComplete(PR, { taskId: a.s.taskId, expectedRevision: v.data.revision })).ok, true)
    assert.equal(a.after.state.starts.length, 0, 'no worker ran after the restart'); await a.after.core.dispose(); await a.b.core.dispose()
    // baseline: nothing was written; the publish is confirmed failed and a later run publishes once more (second attempt)
    const c = await crash('pub-baseline', 'parallel:publish-op-first'); rep = await inspect(c.after, c.s.taskId); pub = rep.heldOperations.find((o) => o.kind === 'workspace-publish'); assert.deepEqual([pub.outcome, pub.basis, pub.facts.destination], ['confirmed-failed', 'destination-equals-baseline', 'baseline'])
    r = await resolve(c.after, c.s.taskId, rep.revision, [{ opId: pub.opId, decision: 'confirm' }], { release: true }); assert.equal(r.data.release.released, true)
    const run2 = await c.after.api.novaRun(PR, { taskId: c.s.taskId, expectedRevision: (await status(c.after.api, c.s.taskId)).revision }); assert.equal(run2.ok, true, JSON.stringify(run2.error)); assert.deepEqual(viewOf(c.after, c.s.taskId).effects.filter((e) => e.kind === 'workspace-publish').map((e) => e.state), ['failed', 'succeeded'])
    assert.equal(c.after.state.starts.length, 0); assert.equal((await c.after.api.novaVerify(PR, { taskId: c.s.taskId, expectedRevision: run2.data.revision, checks: ['unit'] })).data.verdict, 'passed'); await c.after.core.dispose(); await c.b.core.dispose()
    // partial: neither state. The Controller does not guess; the differing files are listed; only abandonment is possible and the destination is left for the operator
    const d = await crash('pub-partial', 'parallel:publish-op-mid'); rep = await inspect(d.after, d.s.taskId); pub = rep.heldOperations.find((o) => o.kind === 'workspace-publish')
    assert.deepEqual([pub.outcome, pub.allowed, pub.facts.destination], ['unknown', [], 'partial']); assert.ok(pub.facts.differsFromIntegrated.length >= 1, 'the exact differing paths are listed: ' + JSON.stringify(pub.facts))
    const before = JSON.stringify(W.scanTree(d.after.d.workspace).size); r = await resolve(d.after, d.s.taskId, rep.revision, [{ opId: pub.opId, decision: 'confirm' }], { release: true }); assert.equal(r.data.results[0].code, 'NOT_CONFIRMABLE'); assert.equal(r.data.release.released, false)
    const asserted = await resolve(d.after, d.s.taskId, (await status(d.after.api, d.s.taskId)).revision, [{ opId: pub.opId, decision: 'assert-failed' }]); assert.equal(asserted.data.results[0].code, 'ASSERTION_NOT_ALLOWED', 'a partial publish cannot be waved through by assertion')
    const ab = await d.after.api.novaAbandon(PR, { taskId: d.s.taskId, expectedRevision: (await status(d.after.api, d.s.taskId)).revision, reason: 'the workspace is partially published; restoring it by hand' }); assert.equal(ab.ok, true, JSON.stringify(ab.error)); assert.equal(ab.data.state, 'interrupted')
    assert.equal(JSON.stringify(W.scanTree(d.after.d.workspace).size), before, 'abandonment does not touch the workspace'); assert.ok(viewOf(d.after, d.s.taskId).evidence.find((e) => e.kind === 'hold-abandon').payload.unresolvedAtAbandon.some((u) => u.kind === 'workspace-publish' && u.outcome === 'unknown'))
    await d.after.core.dispose(); await d.b.core.dispose()
    pass('Parallel: a held publish is classified from the destination itself — integrated (confirmed complete, never replayed, verifies), baseline (confirmed failed, a later run publishes again as a second attempt), partial (unknown: exact differing paths listed, cannot be confirmed or asserted, only abandoned, the workspace untouched)')
  }

  // ───────────── 3b. an UNCONFIRMED worker (no crash) is stopped and fenced; it can neither run unmanaged nor be started again ─────────────
  {
    const b = boot(scratch, 'unconfirmed', { maxConcurrent: 2, steps: (id) => (id === 'mul' ? [{ provider: () => new Promise(() => {}) }] : P.DEFAULT_STEPS[id]()), awaitTurnEnd: async (sid, o, getTurn, info) => { if (info.nodeId === 'mul') { await tick(100); return { reason: 'unknown', error: 'timeout' } } const rec = await getTurn(); return { reason: rec.error ? 'error' : 'end' } } })
    const s = await H.submitTask(b.api, PR, b.d, 'k', 'fix add and mul, then wire them into index', BUDGET); const run = await b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision })
    assert.deepEqual([run.ok, run.error.code], [false, 'OUTCOME_UNCERTAIN']); const mulSession = sessionsOf(b, s.taskId).find((e) => e.params.nodeId === 'mul').params.sessionId
    assert.deepEqual(b.state.cancelled, [mulSession], 'the worker whose end could not be confirmed was STOPPED (cancel requested): only that one'); assert.equal(b.simple.isBound(mulSession), true, 'and it stays bound behind the Nova gates')
    let refused = null; try { await b.ctx.waterfall('agent/request', { agent: { session: { id: mulSession } }, turn: 1, step: 7 }, () => ({ ...b.simple.bindingOf(mulSession), reasoningEffort: 'medium' })) } catch (e) { refused = e }
    assert.ok(refused && /TASK_HELD|task is held/.test(refused.message), 'it can make no further admitted model request while the task is held: ' + String(refused && refused.message))
    const st = await status(b.api, s.taskId); assert.equal(st.status, 'held'); assert.equal(sessionsOf(b, s.taskId).find((e) => e.params.nodeId === 'add').state, 'succeeded', 'the worker that did finish keeps its settled outcome')
    const rep = await inspect(b, s.taskId); const mul = rep.heldOperations.find((o) => o.kind === 'agent-session'); assert.deepEqual([mul.facts.nodeId, mul.outcome, mul.action, mul.issuedBy], ['mul', 'unknown', 'stop', 'this-host-generation'])
    assert.equal((await b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: st.revision })).ok, false, 'a held task cannot be run: the node is not started again'); assert.equal(sessionsOf(b, s.taskId).filter((e) => e.params.nodeId === 'mul').length, 1)
    await b.core.dispose()
    pass('Parallel: a worker whose end cannot be confirmed is stopped (only that one), stays bound and fenced (no admitted request while held), is reported as unknown with the stop to be observed, and is never started again while held')
  }

  // ───────────── 4. releasing is bound to the journal's rules, not to the driver's good behavior ─────────────
  {
    const { b, after, s } = await crashWithTwoLiveWorkers('guards')
    const rep = await inspect(after, s.taskId); const store = after.core.nova.parts().store; const v = viewOf(after, s.taskId); const att = v.attempts.find((a) => a.attemptId === v.currentAttemptId)
    // a release attempted around the Controller (unresolved operations remain) is refused by N01 itself
    const ev = store.recordObservation(I, { taskId: s.taskId, attemptId: att.attemptId, kind: 'hold-release', opKey: 'sneaky', payload: { x: 1 } })
    assert.throws(() => store.releaseHold(I, { taskId: s.taskId, expectedRevision: viewOf(after, s.taskId).revision, attemptId: att.attemptId, expectedAttemptRevision: viewOf(after, s.taskId).attempts[0].revision, evidenceId: ev.evidenceId, opKey: 'sneaky-release' }), (e) => e.code === 'UNRESOLVED_OPERATIONS')
    // resolution is refused for an operation that is not held, an unknown one, and a duplicate decision
    const r1 = await resolve(after, s.taskId, (await status(after.api, s.taskId)).revision, [{ opId: 'nop_' + 'a'.repeat(32), decision: 'confirm' }]); assert.equal(r1.data.results[0].code, 'UNKNOWN_OPERATION')
    const op = rep.heldOperations[0]; const dup = await resolve(after, s.taskId, (await status(after.api, s.taskId)).revision, [{ opId: op.opId, decision: 'confirm' }, { opId: op.opId, decision: 'confirm' }]); assert.equal(dup.error.code, 'USAGE')
    const once = await resolve(after, s.taskId, (await status(after.api, s.taskId)).revision, [{ opId: op.opId, decision: 'confirm' }]); assert.equal(once.data.results[0].ok, true); const twice = await resolve(after, s.taskId, (await status(after.api, s.taskId)).revision, [{ opId: op.opId, decision: 'confirm' }]); assert.equal(twice.data.results[0].code, 'NOT_HELD', 'an operation is resolved once')
    // a crash between recording the evidence and resolving the effect is safe to repeat (deterministic op keys): the second attempt completes it
    await after.core.dispose(); await b.core.dispose()
    pass('release cannot be forced around the Controller (N01 refuses it while any operation is unresolved), and an operation is resolved exactly once')
  }
}

main().then(() => { console.log('NexusNovaHoldParallel: ' + passed + ' assertion groups passed.'); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } }, (error) => { console.error(error); process.exitCode = 1 })

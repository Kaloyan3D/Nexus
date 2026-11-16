'use strict'

/**
 * Nova strategy router — restart, crash and hold recovery, driven through the real Controller and Task API. The invariant under test everywhere:
 * a crash or a restart before, during or after strategy selection can neither buy a second classification, change the strategy, duplicate a charge,
 * nor start a second execution; a task with an unresolved operation is resolved (authenticated, evidence-based) before it can be routed.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H } = A
const { SimulatedCrash } = require('../config/nexus/task-store.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-router-rec-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const PR = H.principals.ipc
let n = 0
const boot = (hooks = {}) => A.boot(scratch, 'r' + (++n), hooks)
const COMPLEX = { files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) }
const submit = (b, key, prompt = A.AMBIGUOUS_PROMPT, budget) => H.must(b.api, 'novaSubmit', PR, { idempotencyKey: key, workspace: b.d.workspace, prompt, ...(budget ? { budget } : {}) })
const run = (b, s, revision) => b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: revision === undefined ? s.revision : revision })
const status = (b, id) => H.must(b.api, 'getStatus', PR, { taskId: id })
const scopes = (st, agentId) => st.budget.scopes.filter((x) => x.ownerAgentId === agentId)
const decisions = (b, id) => b.core.nova.parts().store.getTask({ kind: 'internal' }, id).evidence.filter((e) => e.trusted && e.kind === 'strategy-decision')
const classCalls = (...boots) => boots.reduce((a, b) => a + A.calls(b.state, 'classify').length, 0)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // ───────────── 1. a crash at every router fault point: never a second classification, never a different strategy, never a duplicate charge ─────────────
  {
    const expectations = {
      'router:after-signals': { callsAfter: 1, stage: 'B', outcome: 'valid' },            // nothing durable yet: the restart makes the (only) classification
      'router:after-reserve': { callsAfter: 1, stage: 'B', outcome: 'valid' },            // the scope was carved; the restart reuses it and makes the (only) call
      'router:after-classifier-call': { callsAfter: 0, stage: 'A-fallback', outcome: 'lost' },    // paid for, answer never recorded: NEVER bought again
      'router:after-classification': { callsAfter: 0, stage: 'B', outcome: 'valid' },     // the recorded answer is reused
      'router:after-decision': { callsAfter: 0, stage: 'B', outcome: 'valid' },           // the decision is replayed; scopes are allocated from the recorded plan
      'router:after-allocation': { callsAfter: 0, stage: 'B', outcome: 'valid' },
    }
    for (const [point, want] of Object.entries(expectations)) {
      let armed = true
      const b = boot({ ...COMPLEX, generation: 'gen-1', faultPoint: (name) => { if (armed && name === point) throw new SimulatedCrash(name) } })
      const s = await submit(b, 'k'); let crashed = null; try { await run(b, s) } catch (e) { crashed = e }
      assert.ok(crashed instanceof SimulatedCrash, point); armed = false
      const callsBefore = classCalls(b)
      const after = boot({ ...COMPLEX, dirs: b.d, generation: 'gen-2' })
      const st0 = await status(after, s.taskId)
      assert.equal(st0.status, 'running', point + ': a crash at a router fault point leaves a runnable task (nothing uncertain exists)'); assert.equal(st0.execution.effects.filter((e) => e.kind === 'agent-session').length, 0, point + ': no execution started')
      const again = await run(after, { taskId: s.taskId }, st0.revision)
      assert.equal(again.ok, true, point + ': ' + JSON.stringify(again.error))
      assert.equal(classCalls(b, after), callsBefore + want.callsAfter, point + ': total classification calls across the crash'); assert.equal(classCalls(b, after) <= 1, true, point + ': at most ONE classification was ever bought')
      assert.equal(classCalls(after), want.callsAfter, point)
      const st = await status(after, s.taskId); const d = decisions(after, s.taskId); assert.equal(d.length, 1, point + ': exactly one decision'); assert.equal(d[0].payload.stage, want.stage, point)
      assert.equal(d[0].payload.classifier.outcome, want.outcome, point); assert.equal(st.routing.decision.strategy, again.data.strategy, point)
      assert.equal(scopes(st, 'classifier-1').length, point === 'router:after-signals' && false ? 0 : 1, point + ': one classifier scope'); for (const agent of again.data.strategy === 'complex' ? ['engineer-1', 'orchestrator-1', 'reviewer-1'] : ['engineer-1', 'reviewer-1']) assert.equal(scopes(st, agent).length, 1, point + ': one ' + agent + ' scope (allocation is idempotent)'); if (again.data.strategy !== 'complex') assert.equal(scopes(st, 'orchestrator-1').length, 0, point + ': a Simple task has no orchestrator scope')
      assert.equal(scopes(st, 'classifier-1')[0].ledger.authorizedCalls, 1, point + ': the classification is charged exactly once')
      assert.ok(['complex', 'simple'].includes(again.data.strategy)); if (want.stage === 'B') assert.equal(again.data.strategy, 'complex', point + ': the recorded structure leads to the same strategy')
      const executed = st.execution.effects.filter((e) => e.kind === 'agent-session'); assert.equal(executed.length, 1, point + ': one execution'); assert.equal(executed[0].executorKind, again.data.strategy === 'complex' ? 'nova-complex' : 'emv2-muse')
      await after.core.dispose(); await b.core.dispose()
    }
    pass('a crash at each of the six router fault points: one classification at most, one decision, one scope per agent, one execution, the same strategy; a paid-for lost answer is never bought again')
  }

  // ───────────── 2. a crash DURING the classification call: the permit may have run -> uncertain, held, charged in full, resolved by the operator, never re-bought ─────────────
  {
    const b = boot({ ...COMPLEX, generation: 'gen-1', classify: () => new Promise(() => {}) })   // the provider never answers: the host "dies" mid-call
    const s = await submit(b, 'k'); const inflight = run(b, s); inflight.catch(() => {})
    for (let i = 0; i < 100 && A.calls(b.state, 'classify').length === 0; i += 1) await sleep(20)
    assert.equal(A.calls(b.state, 'classify').length, 1, 'the call really started')
    const after = boot({ ...COMPLEX, dirs: b.d, generation: 'gen-2' })
    const st = await status(after, s.taskId)
    assert.deepEqual([st.status, st.lifecycleState], ['held', 'held']); assert.match(st.statusReason, /^uncertain-effect:/)
    const held = scopes(st, 'classifier-1')[0]; assert.equal(held.ledger.authorizedCalls, 1); assert.ok(held.remaining.tokens < held.limits.tokens, 'the reservation stays charged')
    // a held task is not routed (it would be an escape from the hold) and nothing is called
    const blocked = await run(after, { taskId: s.taskId }, st.revision); assert.equal(blocked.ok, false); assert.equal(blocked.error.code, 'TASK_HELD'); assert.equal(after.state.calls.length, 0)
    // the authenticated operator inspects exactly what is uncertain, resolves it from the Controller's own observation, releases
    const info = await H.must(after.api, 'novaInspectHold', PR, { taskId: s.taskId }); const op = info.heldOperations.find((o) => o.kind === 'model-permit'); assert.ok(op, 'the uncertain classifier request is listed with its history'); assert.equal(op.facts.agentId, 'classifier-1')
    const res = await after.api.novaResolveHold(PR, { taskId: s.taskId, expectedRevision: st.revision, decisions: [{ opId: op.opId, decision: 'confirm' }], release: true, reason: 'operator confirmed no process can still answer' })
    assert.equal(res.ok, true, JSON.stringify(res.error)); const st2 = await status(after, s.taskId); assert.equal(st2.status, 'running')
    const r = await run(after, { taskId: s.taskId }, st2.revision); assert.equal(r.ok, true, JSON.stringify(r.error))
    assert.equal(A.calls(after.state, 'classify').length, 0, 'after the release the classification is NOT bought again'); const d = decisions(after, s.taskId); assert.equal(d.length, 1)
    assert.equal(d[0].payload.stage, 'A-fallback'); assert.equal(d[0].payload.classifier.outcome, 'lost'); assert.notEqual(r.data.strategy, 'parallel')
    const st3 = await status(after, s.taskId); assert.equal(scopes(st3, 'classifier-1')[0].ledger.authorizedCalls, 1, 'charged once, in full, never refunded')
    await after.core.dispose(); await b.core.dispose()
    pass('a crash during the classification: held on restart, charged in full, resolved only by the authenticated operator, then routed WITHOUT a second classification')
  }

  // ───────────── 3. an ambiguous classification outcome (socket dropped after send) holds the task and is never retried ─────────────
  {
    const b = boot({ ...COMPLEX, classify: () => ({ throw: 'socket hang up' }) }); const s = await submit(b, 'k')
    const r = await run(b, s); assert.equal(r.ok, false); assert.equal(r.error.code, 'OUTCOME_UNCERTAIN'); assert.equal(A.calls(b.state, 'classify').length, 1)
    const st = await status(b, s.taskId); assert.deepEqual([st.status, st.lifecycleState], ['held', 'held']); assert.equal(decisions(b, s.taskId).length, 0, 'no decision from an unknown answer'); assert.equal(st.execution.effects.filter((e) => e.kind === 'agent-session').length, 0)
    const again = await run(b, s, st.revision); assert.equal(again.ok, false); assert.equal(again.error.code, 'TASK_HELD'); assert.equal(A.calls(b.state, 'classify').length, 1, 'never retried')
    await b.core.dispose()
    pass('an ambiguous classification outcome holds the task with the charge kept; nothing is retried and nothing is decided from it')
  }

  // ───────────── 4. a restart AFTER the decision never re-decides, even under a changed policy or changed availability ─────────────
  {
    const b = boot({ files: A.FIX_FILES, generation: 'gen-1' }); const s = await submit(b, 'k')
    const sd = await b.core.nova.ensure(); void sd
    // route only (the Foundation routes inside run; stop right after the decision by crashing before dispatch is impossible, so use the fault point)
    let armed = true
    const c = boot({ files: A.FIX_FILES, generation: 'gen-1', faultPoint: (name) => { if (armed && name === 'router:after-allocation') throw new SimulatedCrash(name) } })
    const s2 = await submit(c, 'k2'); let crashed = null; try { await run(c, s2) } catch (e) { crashed = e } assert.ok(crashed instanceof SimulatedCrash); armed = false
    const before = decisions(c, s2.taskId)[0].payload
    // restart under a DIFFERENT policy and with the strategy unavailable: the recorded decision still stands, and execution follows it
    const after = boot({ files: A.FIX_FILES, dirs: c.d, generation: 'gen-2', policy: { exchange: { secondsPerKiloToken: 0.01 } } })
    const st = await status(after, s2.taskId); assert.equal(st.routing.decision.strategy, before.strategy); assert.equal(st.routing.decision.policyVersion, before.policyVersion)
    const r = await run(after, { taskId: s2.taskId }, st.revision); assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(r.data.strategy, before.strategy); assert.equal(r.data.routingReplayed, true)
    const d = decisions(after, s2.taskId); assert.equal(d.length, 1); assert.equal(d[0].payload.policyConfigDigest, before.policyConfigDigest, 'the decision keeps the digest of the policy it was made under')
    // the same restart with the decided strategy's host composition REMOVED: the task is not silently executed by another strategy
    const c2 = boot({ files: A.FIX_FILES, generation: 'gen-1', faultPoint: (name) => { if (name === 'router:after-allocation' && !c2.__done) throw new SimulatedCrash(name) } })
    const s3 = await submit(c2, 'k3'); let crashed3 = null; try { await run(c2, s3) } catch (e) { crashed3 = e } assert.ok(crashed3 instanceof SimulatedCrash)
    const gone = boot({ files: A.FIX_FILES, dirs: c2.d, generation: 'gen-2', available: { simple: false } }); const stg = await status(gone, s3.taskId)
    const rg = await run(gone, { taskId: s3.taskId }, stg.revision); assert.equal(rg.ok, false); assert.equal(rg.error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE'); assert.equal(gone.state.sessions.size, 0, 'no other strategy ran the task'); assert.equal(gone.state.calls.length, 0)
    assert.equal(decisions(gone, s3.taskId).length, 1)
    for (const x of [after, c, b, gone, c2]) await x.core.dispose()
    pass('after a restart the recorded decision stands under a changed policy; a strategy that is gone is not silently replaced by another')
  }

  // ───────────── 5. a superseded host (older generation) can neither route nor spend ─────────────
  {
    const a = boot({ ...COMPLEX, generation: 'gen-A' }); const s = await submit(a, 'k'); const newer = boot({ ...COMPLEX, dirs: a.d, generation: 'gen-B' })
    assert.equal((await newer.api.getStatus(PR, { taskId: s.taskId })).ok, true, 'the newer host owns the store')
    const r = await run(a, s); assert.equal(r.ok, false); assert.equal(A.calls(a.state, 'classify').length, 0, 'the superseded host contacted no provider'); assert.equal(a.state.sessions.size, 0)
    assert.equal(decisions(newer, s.taskId).length, 0)
    await newer.core.dispose(); await a.core.dispose()
    pass('a superseded host cannot route, classify or execute')
  }

  // ───────────── 6. a host restart in the middle of an EXECUTION keeps the strategy and holds, exactly as the single-strategy hosts do ─────────────
  {
    const b = boot({ ...COMPLEX, generation: 'gen-1', awaitTurnEnd: () => new Promise(() => {}) }); const s = await submit(b, 'k'); const inflight = run(b, s); inflight.catch(() => {})
    for (let i = 0; i < 200 && b.state.sessions.size === 0; i += 1) await sleep(20)
    assert.equal(b.state.sessions.size, 1, 'the worker session started under Complex')
    const after = boot({ ...COMPLEX, dirs: b.d, generation: 'gen-2' }); const st = await status(after, s.taskId)
    assert.deepEqual([st.status, st.lifecycleState], ['held', 'held']); assert.equal(st.routing.decision.strategy, 'complex'); assert.equal(decisions(after, s.taskId).length, 1)
    const r = await run(after, { taskId: s.taskId }, st.revision); assert.equal(r.ok, false); assert.equal(r.error.code, 'TASK_NOT_RUNNABLE', 'a routed task is handed to its own strategy, which refuses a held task'); assert.equal(r.error.details.strategy, 'complex'); assert.equal(classCalls(after), 0); assert.equal(after.state.sessions.size, 0, 'the worker is not restarted')
    // the strategy's own held-task classification still applies: the Complex driver's session intent is resolvable with the same operator flow
    const info = await H.must(after.api, 'novaInspectHold', PR, { taskId: s.taskId }); assert.ok(info.heldOperations.some((o) => o.kind === 'agent-session'))
    await after.core.dispose(); await b.core.dispose()
    pass('a restart during execution holds the task under its decided strategy; nothing is re-routed, re-classified or restarted; held-task resolution sees the strategy\'s own operations')
  }
}

main().then(() => console.log(`NexusNovaRouterRecovery: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exitCode = 1 }).finally(() => { fs.rmSync(scratch, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode || 0), 50) })

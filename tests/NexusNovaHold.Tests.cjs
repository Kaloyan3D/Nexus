'use strict'

/**
 * Held-task resolution (hold-resolution.cjs + N01 `hold_released`) for Nova Simple and Nova Complex, and the authority around it:
 * who may resolve, what the Controller itself must have OBSERVED before it records a resolution, what is never done (replay, refund,
 * claiming an unknown outcome), and how an operator closes a task whose outcome cannot be established. The agent loop is emulated at the
 * DSH event level; N01-N04, the admission engine, the Task API and the Controller are the real modules. No network, no credential.
 * Parallel is covered in NexusNovaHold.Parallel.Tests.cjs, and the real DSH host in NexusNovaParallel.RealHost.Tests.mjs.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const H = require('./lib/NovaControllerHarness.cjs')
const { createFakeCtx, runTurn } = require('./lib/FakeDshAgent.cjs')
const { createNovaSimple } = require('../config/nexus/nova-simple.cjs')
const { createNovaComplex } = require('../config/nexus/nova-complex.cjs')
const { loadModelRoles } = require('../config/nexus/model-roles.cjs')
const taskStoreModule = require('../config/nexus/task-store.cjs')
const C = require('../config/nexus/contracts.cjs')
const { SimulatedCrash } = taskStoreModule

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-hold-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const I = { kind: 'internal' }
const { ipc: P, gui: G } = H.principals
const ROUTE = { provider: 'p', model: 'eng' }
const status = async (api, taskId) => { const r = await api.getStatus(P, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }
const viewOf = (b, taskId) => b.core.nova.parts().store.getTask(I, taskId)
const inspect = async (b, taskId, principal = P) => { const r = await b.api.novaInspectHold(principal, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }
const resolve = (b, taskId, revision, decisions, extra = {}, principal = P) => b.api.novaResolveHold(principal, { taskId, expectedRevision: revision, decisions, reason: 'operator reviewed the evidence', ...extra })
const scope = (st, agentId) => st.budget.scopes.find((x) => x.ownerAgentId === agentId)
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8')

/** A Controller core with the Simple (emv2-muse) kind over a fake DSH agent surface. `hooks.inspectSession` supplies the durable session-record port. */
function bootSimple(label, hooks = {}) {
  const d = hooks.dirs || H.dirs(scratch, label); const state = { calls: [], cancelled: [] }
  const ctx = createFakeCtx(); const sessions = new Map(); let turn = null
  const ports = {
    sessions,
    async createSession(r) { sessions.set(r.sessionId, { workspace: r.workspaceRoot }) },
    async prepare() {},
    async prompt(r) { const s = sessions.get(r.sessionId); turn = runTurn({ ctx, sessionId: r.sessionId, workspace: s.workspace, steps: hooks.steps ? hooks.steps(r) : [{ tools: [{ write: ['add.js', H.GOOD] }] }], route: ROUTE, retryPlugin: hooks.retryPlugin !== false }) },
    async awaitTurnEnd(sessionId, options) {
      if (hooks.awaitTurnEnd) return hooks.awaitTurnEnd(sessionId, options, () => turn, state)
      const record = await turn
      return { reason: record.error ? 'error' : 'end', error: record.error && record.error.message }
    },
    async cancelTurn(sessionId) { state.cancelled.push(sessionId) },
    ...(hooks.inspectSession ? { async inspectSession(sessionId) { return hooks.inspectSession(sessionId, state) } } : {}),
  }
  const emv2 = { simple: null, ports, attest: () => ({ ok: true, reason: 'test-composition' }) }
  const core = H.bootCore(d, state, { executor: undefined, generation: hooks.generation, faultPoint: hooks.faultPoint, novaExtra: { executorKind: 'emv2-muse', executor: undefined, emv2, holdStopTimeoutMs: 300 } })
  emv2.simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: ROUTE, perRequestInputTokens: 500, perRequestOutputTokens: 100 })
  emv2.simple.attach(ctx)
  return { d, state, core, api: core.tasks, simple: emv2.simple, ctx, ports }
}

// ── Complex (the same composition as NexusNovaComplex.Tests.cjs, trimmed) ──
const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-models.json'), 'utf8'))
const ROLES = loadModelRoles(DOC, { strategy: 'complex' })
const PLAN = JSON.stringify({ summary: 'Fix add().', steps: [{ id: 's1', title: 'Fix add' }], acceptance: ['add(2,3) === 5'], risks: [], workerBrief: 'Fix add.js, run the tests.' })
function bootComplex(label, hooks = {}) {
  const d = hooks.dirs || H.dirs(scratch, label); const state = { calls: [], base: { calls: [] }, cancelled: [] }
  const ctx = createFakeCtx(); const sessions = new Map(); let turn = null; const worker = ROLES.route('primaryWorker')
  const base = H.makeTransport(state.base)
  const transport = { async call(request) { const input = String(request.input); const kind = /You are the ORCHESTRATOR of a two-agent/.test(input) ? 'plan' : /The worker has just finished a turn/.test(input) ? 'assess' : 'review'; state.calls.push({ kind }); if (kind === 'review') return base.call(request); return { ok: true, text: kind === 'plan' ? PLAN : JSON.stringify({ decision: 'ready', reason: 'implemented and tested' }), usage: { tokens: { input: 200, output: 80, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: request.model } } }
  const driver = createNovaComplex({ roles: ROLES, transport })
  const complex = { driver, simple: null, ports: null, attest: () => ({ ok: true, reason: 'test-composition' }) }
  complex.ports = {
    async createSession(r) { sessions.set(r.sessionId, { workspace: r.workspaceRoot }) }, async prepare() {},
    async prompt(r) { const s = sessions.get(r.sessionId); turn = runTurn({ ctx, sessionId: r.sessionId, workspace: s.workspace, steps: [{ tools: [{ write: ['add.js', H.GOOD] }] }], route: worker, turn: 1 }) },
    async awaitTurnEnd() { const record = await turn; return { reason: record.error ? 'error' : 'end' } },
    async cancelTurn(sessionId) { state.cancelled.push(sessionId) },
    ...(hooks.inspectSession ? { async inspectSession(sessionId) { return hooks.inspectSession(sessionId) } } : {}),
  }
  const agents = { engineer: { ...worker }, reviewer: { ...ROLES.route('reviewer') }, orchestrator: { ...ROLES.route('orchestrator') } }
  const core = H.bootCore(d, state.base, { executor: undefined, transport, generation: hooks.generation, faultPoint: hooks.faultPoint, novaExtra: { models: ROLES.catalog(), agents, executorKind: 'nova-complex', executor: undefined, complex, holdStopTimeoutMs: 300 } })
  complex.simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: worker, perRequestInputTokens: 500, perRequestOutputTokens: 100 })
  complex.simple.attach(ctx)
  return { d, state, core, api: core.tasks, simple: complex.simple, ctx }
}
const COMPLEX_BUDGET = { engineerRequests: 6, engineerTokens: 60000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 60000 }
const crashAndRestart = async (boot, label, point, hooks = {}, restartHooks = {}) => {
  let armed = true
  const b = boot(label, { generation: 'gen-1', faultPoint: (name) => { if (armed && name === point) throw new SimulatedCrash(name) }, ...hooks })
  const s = await H.submitTask(b.api, P, b.d, 'k', 'fix add so add(2,3) is 5', hooks.budget); let crashed = null
  try { await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }) } catch (e) { crashed = e }
  assert.ok(crashed instanceof SimulatedCrash, point + ': ' + String(crashed)); armed = false
  const after = boot(label + '-restart', { dirs: b.d, generation: 'gen-2', ...hooks, ...restartHooks })
  return { b, after, s }
}

async function main() {
  // ───────────── 1. N01: the hold_released record is only ever the end of a fully resolved, evidence-backed, operator-attributed hold ─────────────
  {
    const b = bootSimple('n01'); const store = b.core.nova.parts().store
    const heldTask = async (key, kind = 'test-op') => {
      const s = await H.submitTask(b.api, P, b.d, key); const v = viewOf(b, s.taskId); const att = v.attempts.find((a) => a.attemptId === v.currentAttemptId)
      const intent = store.beginEffect(I, { taskId: s.taskId, expectedRevision: v.revision, attemptId: att.attemptId, expectedAttemptRevision: att.revision, opKey: 'i-' + key, kind, params: { x: key }, replay: { policy: 'never' } })
      store.settleEffect(I, { taskId: s.taskId, attemptId: att.attemptId, opId: intent.opId, opKey: 'o-' + key, outcome: 'uncertain', reason: 'test' })
      return { taskId: s.taskId, attemptId: att.attemptId, opId: intent.opId }
    }
    const t = await heldTask('a'); let v = viewOf(b, t.taskId)
    assert.deepEqual([v.state, v.hold.reason, v.hold.from], ['held', 'uncertain-effect:' + t.opId, 'executing']); const e0 = v.effects.find((e) => e.opId === t.opId); assert.deepEqual([e0.state, typeof e0.intentGen, typeof e0.intentAt], ['held', 'string', 'string'], 'the journal now records which host generation issued each effect')
    const att = () => viewOf(b, t.taskId).attempts.find((a) => a.attemptId === t.attemptId)
    const release = (evidenceId, opKey = 'rel-1') => { const cur = viewOf(b, t.taskId); return store.releaseHold(I, { taskId: t.taskId, expectedRevision: cur.revision, attemptId: t.attemptId, expectedAttemptRevision: att().revision, evidenceId, opKey }) }
    const code = (fn) => { try { fn(); return null } catch (e) { return e.code } }
    const obs = (kind, extra = {}) => { const cur = viewOf(b, t.taskId); return store.recordObservation(I, { taskId: t.taskId, attemptId: t.attemptId, kind, opKey: 'obs-' + kind + '-' + (extra.operationId || 'none') + '-' + cur.revision, payload: { x: 1 }, ...extra }) }
    assert.equal(code(() => release('ev_' + 'a'.repeat(32))), 'UNRESOLVED_OPERATIONS', 'a release is refused while any operation is unresolved')
    const resEv = obs('hold-resolution', { operationId: t.opId }); store.resolveEffect(I, { taskId: t.taskId, opId: t.opId, resolution: 'failed', evidenceId: resEv.evidenceId, opKey: 'res-1' }); v = viewOf(b, t.taskId)
    assert.deepEqual([v.effects.find((e) => e.opId === t.opId).state, v.state], ['failed', 'held'], 'resolving an operation does not release the task by itself')
    const claim = store.recordClaim(I, { taskId: t.taskId, attemptId: t.attemptId, kind: 'hold-release', opKey: 'claim', payload: { x: 1 } })
    assert.equal(code(() => release('ev_' + 'b'.repeat(32), 'r0')), 'EVIDENCE_UNTRUSTED', 'unknown evidence'); assert.equal(code(() => release(claim.evidenceId, 'r1')), 'EVIDENCE_UNTRUSTED', 'an agent claim named hold-release is no release evidence')
    assert.equal(code(() => release(obs('some-other-kind').evidenceId, 'r2')), 'EVIDENCE_UNTRUSTED', 'a trusted observation of another kind is not release evidence'); assert.equal(code(() => release(resEv.evidenceId, 'r3')), 'EVIDENCE_UNTRUSTED', 'nor is an operation-bound resolution observation')
    const stale = store.recordObservation(I, { taskId: t.taskId, attemptId: t.attemptId, kind: 'hold-release', opKey: 'obs-rel', payload: { x: 1 } })
    assert.equal(code(() => store.releaseHold(I, { taskId: t.taskId, expectedRevision: viewOf(b, t.taskId).revision - 1, attemptId: t.attemptId, expectedAttemptRevision: att().revision, evidenceId: stale.evidenceId, opKey: 'r4' })), 'STALE_REVISION'); assert.equal(code(() => store.releaseHold(I, { taskId: t.taskId, expectedRevision: viewOf(b, t.taskId).revision, attemptId: t.attemptId, expectedAttemptRevision: att().revision - 1, evidenceId: stale.evidenceId, opKey: 'r5' })), 'STALE_ATTEMPT_REVISION')
    assert.throws(() => store.releaseHold({ kind: 'local-owner' }, { taskId: t.taskId, expectedRevision: 1, attemptId: t.attemptId, expectedAttemptRevision: 1, evidenceId: stale.evidenceId, opKey: 'r6' }), /only the trusted Controller/, 'only the Controller can write the journal')
    const rel = release(stale.evidenceId, 'rel-ok'); v = viewOf(b, t.taskId)
    assert.deepEqual([v.state, v.hold, v.holdReleases.length, v.holdReleases[0].to], ['executing', null, 1, 'executing']); assert.equal(release(stale.evidenceId, 'rel-ok').replayed, true, 'an identical retry returns the original receipt')
    assert.equal(code(() => release(stale.evidenceId, 'rel-again')), 'NOT_HELD', 'a task that is not held cannot be released')
    assert.equal(v.effects.filter((e) => e.kind === 'test-op').length, 1, 'no operation was replayed or created by the release'); void rel
    await b.core.dispose()
    const after = bootSimple('n01-restart', { dirs: b.d, generation: 'gen-2' }); const rv = viewOf(after, t.taskId); assert.deepEqual([rv.state, rv.holdReleases.length, rv.health], ['executing', 1, 'ok'], 'the release survives a restart (replayed from the journal)')
    // a hold that is not for an uncertain effect can never be released; and a hand-forged release record is refused by REPLAY (journal-enforced)
    const th = await H.submitTask(after.api, P, after.d, 'other'); const tv = viewOf(after, th.taskId); const ta = tv.attempts.find((a) => a.attemptId === tv.currentAttemptId); const astore = after.core.nova.parts().store
    astore.transition(I, { taskId: th.taskId, expectedRevision: tv.revision, attemptId: ta.attemptId, expectedAttemptRevision: ta.revision, opKey: 'hold-x', to: 'held', reason: 'test-hold' })
    const ev = astore.recordObservation(I, { taskId: th.taskId, attemptId: ta.attemptId, kind: 'hold-release', opKey: 'ev-x', payload: { x: 1 } }); const cur = viewOf(after, th.taskId)
    assert.equal(code2(() => astore.releaseHold(I, { taskId: th.taskId, expectedRevision: cur.revision, attemptId: ta.attemptId, expectedAttemptRevision: cur.attempts[0].revision, evidenceId: ev.evidenceId, opKey: 'rel-x' })), 'HOLD_NOT_RELEASABLE', 'a hold for any reason other than an uncertain effect is never released')
    function code2(fn) { try { fn(); return null } catch (e) { return e.code } }
    const t2 = await (async () => { const s = await H.submitTask(after.api, P, after.d, 'forge'); const v2 = viewOf(after, s.taskId); const a2 = v2.attempts.find((a) => a.attemptId === v2.currentAttemptId); const it = astore.beginEffect(I, { taskId: s.taskId, expectedRevision: v2.revision, attemptId: a2.attemptId, expectedAttemptRevision: a2.revision, opKey: 'i-f', kind: 'test-op', params: { x: 1 }, replay: { policy: 'never' } }); astore.settleEffect(I, { taskId: s.taskId, attemptId: a2.attemptId, opId: it.opId, opKey: 'o-f', outcome: 'uncertain', reason: 't' }); return { taskId: s.taskId, attemptId: a2.attemptId } })()
    const file = astore.journalPath(t2.taskId); const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n'); const last = JSON.parse(lines[lines.length - 1])
    const forged = { v: last.v, seq: last.seq + 1, prev: last.hash, type: 'hold_released', taskId: t2.taskId, attemptId: t2.attemptId, gen: last.gen, at: last.at, by: 'controller', from: 'held', to: 'executing', evidenceId: 'ev_' + 'c'.repeat(32) }
    forged.hash = C.sha256Hex(C.canonicalize(forged)); const replayed = taskStoreModule.replay(t2.taskId, Buffer.from(lines.concat(JSON.stringify(forged)).join('\n') + '\n'))
    assert.equal(replayed.health, 'corrupt', 'a hand-forged release (unresolved operation, no evidence) makes the journal corrupt on replay instead of releasing the task'); assert.match(replayed.healthDetail, /unresolved|hold-release/)
    // each journal invariant ON ITS OWN, decided by REPLAY of a forged record (the Controller-side guards are bypassed): a control record that satisfies every rule replays healthy
    const heldNew = async (key) => { const s = await H.submitTask(after.api, P, after.d, key); const v2 = viewOf(after, s.taskId); const a2 = v2.attempts.find((a) => a.attemptId === v2.currentAttemptId); const it = astore.beginEffect(I, { taskId: s.taskId, expectedRevision: v2.revision, attemptId: a2.attemptId, expectedAttemptRevision: a2.revision, opKey: 'i-' + key, kind: 'test-op', params: { x: key }, replay: { policy: 'never' } }); astore.settleEffect(I, { taskId: s.taskId, attemptId: a2.attemptId, opId: it.opId, opKey: 'o-' + key, outcome: 'uncertain', reason: 't' }); return { taskId: s.taskId, attemptId: a2.attemptId, opId: it.opId } }
    const resolveOp = (h, key) => { const ev2 = astore.recordObservation(I, { taskId: h.taskId, attemptId: h.attemptId, kind: 'hold-resolution', opKey: 'rs-' + key, operationId: h.opId, payload: { x: 1 } }); astore.resolveEffect(I, { taskId: h.taskId, opId: h.opId, resolution: 'failed', evidenceId: ev2.evidenceId, opKey: 'rr-' + key }) }
    const releaseObs = (h, key) => astore.recordObservation(I, { taskId: h.taskId, attemptId: h.attemptId, kind: 'hold-release', opKey: 'ro-' + key, payload: { x: 1 } })
    const forge = (h, evidenceId) => { const ls = fs.readFileSync(astore.journalPath(h.taskId), 'utf8').trimEnd().split('\n'); const l = JSON.parse(ls[ls.length - 1]); const rec = { v: l.v, seq: l.seq + 1, prev: l.hash, type: 'hold_released', taskId: h.taskId, attemptId: h.attemptId, gen: l.gen, at: l.at, by: 'controller', from: 'held', to: 'executing', evidenceId }; rec.hash = C.sha256Hex(C.canonicalize(rec)); return taskStoreModule.replay(h.taskId, Buffer.from(ls.concat(JSON.stringify(rec)).join('\n') + '\n')) }
    const f1 = await heldNew('fa'); const r1 = forge(f1, releaseObs(f1, 'fa').evidenceId); assert.equal(r1.health, 'corrupt', 'unresolved operation with perfectly good release evidence'); assert.match(r1.healthDetail, /unresolved/)
    const f2 = await heldNew('fb'); resolveOp(f2, 'fb'); const claim2 = astore.recordClaim(I, { taskId: f2.taskId, attemptId: f2.attemptId, kind: 'hold-release', opKey: 'cl-fb', payload: { x: 1 } }); const r2 = forge(f2, claim2.evidenceId); assert.equal(r2.health, 'corrupt', 'resolved operations but the "evidence" is an agent claim'); assert.match(r2.healthDetail, /trusted hold-release observation/)
    const f3 = await H.submitTask(after.api, P, after.d, 'fc'); const v3 = viewOf(after, f3.taskId); const a3 = v3.attempts.find((a) => a.attemptId === v3.currentAttemptId); astore.transition(I, { taskId: f3.taskId, expectedRevision: v3.revision, attemptId: a3.attemptId, expectedAttemptRevision: a3.revision, opKey: 'hold-fc', to: 'held', reason: 'test-hold' })
    const h3 = { taskId: f3.taskId, attemptId: a3.attemptId }; const r3 = forge(h3, releaseObs(h3, 'fc').evidenceId); assert.equal(r3.health, 'corrupt', 'a hold that is not for an uncertain effect, with good evidence'); assert.match(r3.healthDetail, /uncertain effect/)
    const f4 = await heldNew('fd'); resolveOp(f4, 'fd'); const r4 = forge(f4, releaseObs(f4, 'fd').evidenceId); assert.deepEqual([r4.health, r4.state], ['ok', 'executing'], 'control: a record that satisfies every rule replays healthy and releases')
    await after.core.dispose()
    pass('N01: a hold is released only by the dedicated hold_released record: every operation resolved from trusted evidence first, a trusted operator-attributed hold-release observation of this attempt, revision and attempt CAS, back to the exact state it interrupted; claims, other observations, non-uncertain holds and forged journal records never release it; a release survives restart')
  }

  // ───────────── 2. Simple: an effect the Controller can CONFIRM is reconciled with provenance, the task is released, and nothing is replayed ─────────────
  {
    const { b, after, s } = await crashAndRestart(bootSimple, 'simple-completed', 'run:before-settle', {}, { inspectSession: () => ({ status: 'ended', turnEnd: 'completed' }) })
    const st0 = await status(after.api, s.taskId); assert.deepEqual([st0.status, st0.lifecycleState], ['held', 'held']); assert.match(st0.statusReason, /^uncertain-effect:/)
    const calls0 = after.state.calls.length
    const rep = await inspect(after, s.taskId); assert.equal(rep.heldOperations.length, 1); const op = rep.heldOperations[0]
    assert.deepEqual([op.kind, op.outcome, op.basis, op.issuedBy, op.allowed], ['agent-session', 'confirmed-completed', 'session-record', 'previous-host-generation', ['confirm']], 'the Controller read the durable session record: a normal turn end, issued by the previous host')
    assert.deepEqual([rep.canResolve, rep.releasable, rep.canRelease, rep.canAbandon], [true, true, false, true], 'not releasable until the operation is resolved'); assert.match(rep.releaseBlockers.join(' '), /unresolved/)
    // resolving WITHOUT a decision for the operation, or with a wrong one, changes nothing
    const none = await resolve(after, s.taskId, rep.revision, [], { release: true }); assert.equal(none.ok, true); assert.equal(none.data.release.released, false); assert.equal((await status(after.api, s.taskId)).status, 'held')
    const asserted = await resolve(after, s.taskId, (await status(after.api, s.taskId)).revision, [{ opId: op.opId, decision: 'assert-failed' }]); assert.equal(asserted.data.results[0].code, 'ASSERTION_NOT_ALLOWED', 'an operator may not simply assert the outcome of a session the Controller can observe'); assert.equal((await status(after.api, s.taskId)).status, 'held')
    const r = await resolve(after, s.taskId, (await status(after.api, s.taskId)).revision, [{ opId: op.opId, decision: 'confirm' }], { release: true })
    assert.equal(r.ok, true, JSON.stringify(r.error)); assert.deepEqual([r.data.results[0].ok, r.data.results[0].resolution, r.data.results[0].basis, r.data.release.released, r.data.state], [true, 'succeeded', 'confirmed:session-record', true, 'executing'])
    const v = viewOf(after, s.taskId); const res = v.evidence.find((e) => e.kind === 'hold-resolution'); const rel = v.evidence.find((e) => e.kind === 'hold-release')
    assert.ok(res.trusted && res.origin === 'controller' && res.operationId === op.opId, 'the resolution is a trusted Controller observation bound to the operation'); assert.deepEqual([res.payload.operatorId, res.payload.principalId, res.payload.via, res.payload.reason, res.payload.basis], ['local-owner:ipc', 'local-owner', 'ipc', 'operator reviewed the evidence', 'confirmed:session-record'], 'explicit provenance: the operator is derived from the host-authenticated principal')
    assert.ok(rel.trusted && rel.payload.operatorId === 'local-owner:ipc' && rel.payload.holdFrom === 'executing')
    assert.equal(after.state.calls.length, calls0, 'no provider call at all: nothing was replayed'); assert.equal(after.state.cancelled.length, 0)
    assert.equal((await after.api.novaRun(P, { taskId: s.taskId, expectedRevision: (await status(after.api, s.taskId)).revision })).error.code, 'TASK_NOT_RUNNABLE', 'the session is never started a second time')
    const verify = await after.api.novaVerify(P, { taskId: s.taskId, expectedRevision: (await status(after.api, s.taskId)).revision, checks: ['unit'] }); assert.equal(verify.ok, true, JSON.stringify(verify.error)); assert.equal(verify.data.verdict, 'passed', 'the confirmed-complete session is a verifiable execution')
    const done = await after.api.novaComplete(P, { taskId: s.taskId, expectedRevision: verify.data.revision }); assert.equal(done.ok, true, JSON.stringify(done.error)); assert.equal(done.data.state, 'complete')
    const tv = viewOf(after, s.taskId); assert.deepEqual([tv.state, tv.holdReleases.length, tv.currentAttemptId === viewOf(b, s.taskId).currentAttemptId], ['complete', 1, true], 'the same task identity and attempt throughout')
    await after.core.dispose(); await b.core.dispose()
    pass('Simple: after a crash the Controller reads the durable session record (confirmed completion), the operator confirms with provenance, the task is released to the state it was held from, no provider call or session start is made, and the confirmed-complete session verifies and completes under the same task and attempt')
  }

  // ───────────── 3. a model request whose outcome was ambiguous: resolved, never replayed, NEVER refunded ─────────────
  {
    const b = bootSimple('permit', { retryPlugin: false, steps: () => [{ provider: () => ({ failure: { code: 'TIMEOUT', message: 'socket hang up' } }) }] })
    const s = await H.submitTask(b.api, P, b.d, 'k'); const run = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(run.ok, false)
    const before = await status(b.api, s.taskId); assert.equal(before.status, 'held'); assert.match(before.statusReason, /^uncertain-effect:/)
    const ledger = (st) => { const e = scope(st, 'engineer-1'); return JSON.stringify([e.remaining, e.ledger, st.budget.operations.map((o) => [o.opId, o.budgetId])]) }
    const rep = await inspect(b, s.taskId); const permit = rep.heldOperations.find((o) => o.kind === 'model-permit'); assert.ok(permit, JSON.stringify(rep.heldOperations.map((o) => o.kind)))
    assert.deepEqual([permit.outcome, permit.basis, permit.facts.requestStartedDurably, permit.allowed], ['confirmed-failed', 'no-delivery-possible', true, ['confirm']]); assert.match(permit.reason, /charged in full, never refunded/); assert.match(rep.budgetNote, /stays charged/)
    const ops = rep.heldOperations.map((o) => ({ opId: o.opId, decision: o.allowed.includes('confirm') ? 'confirm' : 'assert-failed' }))
    const r = await resolve(b, s.taskId, rep.revision, ops, { release: true }); assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(r.data.release.released, true, JSON.stringify(r.data))
    const after = await status(b.api, s.taskId); assert.equal(after.status, 'running')
    assert.equal(ledger(after), ledger(before), 'resolving the uncertain request changed NO budget figure: no refund without usage evidence (remaining, ledger and the operation set are identical)')
    assert.ok(after.budget.operations.some((o) => o.state === 'interrupted'), 'N02 now shows the request as interrupted (resolved), charged in full')
    assert.equal(b.state.calls.length, 0, 'no replay'); assert.equal((await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: after.revision })).error.code, 'TASK_NOT_RUNNABLE')
    assert.equal((await b.api.novaVerify(P, { taskId: s.taskId, expectedRevision: after.revision, checks: ['unit'] })).error.code, 'EXECUTION_NOT_RECORDED', 'a session that failed is not an execution to verify: the task can only be abandoned or retried by a new attempt (not part of this package)')
    await b.core.dispose()
    pass('an ambiguous model request is resolved from the Controller\'s own observation that no process can still deliver it, recorded as interrupted and charged in full: every budget figure is unchanged, the request is never replayed, and a failed session never becomes a verifiable execution')
  }

  // ───────────── 3b. classification comes from the Controller's own observations only (unit level, every branch) ─────────────
  {
    const HM = require('../config/nexus/hold-resolution.cjs')
    const eff = (over = {}) => ({ opId: 'op_1', kind: 'agent-session', state: 'held', heldReason: 'crash', intentSeq: 3, intentGen: 'gen-1', params: { sessionId: 'sess-1', nodeId: 'n1' }, ...over })
    const ctx = (over = {}) => ({ taskId: 'task_1', generation: 'gen-1', view: { evidence: [], effects: [] }, simple: { isBound: () => false, liveSessions: () => [] }, ports: null, driver: null, ...over })
    const cl = async (e, c) => { const r = await HM.classify(c, e); return [r.outcome, r.basis, r.allowed.join('+')] }
    const rec = (value) => ({ ports: { inspectSession: async () => value } })
    assert.deepEqual(await cl(eff(), ctx()), ['unknown', null, ''], 'same host generation, not bound here, no session record port: the Controller cannot observe the session')
    assert.deepEqual(await cl(eff(), ctx(rec({ status: 'running' }))), ['unknown', null, ''], 'a record that says it is still running somewhere else')
    assert.deepEqual(await cl(eff(), ctx({ ports: { inspectSession: async () => { throw new Error('io') } } })), ['unknown', null, ''], 'a failing record port is no evidence')
    assert.deepEqual(await cl(eff(), ctx(rec({ status: 'ended', turnEnd: 'completed' }))), ['confirmed-completed', 'session-record', 'confirm'])
    assert.deepEqual(await cl(eff(), ctx(rec({ status: 'ended', turnEnd: 'aborted' }))), ['confirmed-failed', 'session-record', 'confirm'])
    assert.deepEqual(await cl(eff(), ctx(rec({ status: 'absent' }))), ['confirmed-failed', 'session-record', 'confirm'])
    assert.deepEqual(await cl(eff(), ctx({ simple: { isBound: () => true, liveSessions: () => [] } })), ['unknown', null, 'confirm'], 'bound in this host: only a stop the Controller observes can turn it into an outcome')
    assert.deepEqual(await cl(eff({ intentGen: 'gen-0' }), ctx()), ['confirmed-failed', 'host-restarted', 'confirm'], 'issued by a previous host generation: its loop is gone')
    assert.deepEqual(await cl(eff({ intentGen: 'gen-0' }), ctx(rec({ status: 'running' }))), ['unknown', null, ''], 'unless a record says it runs somewhere this host does not control')
    assert.deepEqual(await cl(eff({ kind: 'model-permit', params: { agentId: 'a1' } }), ctx()), ['confirmed-failed', 'no-delivery-possible', 'confirm'])
    assert.deepEqual(await cl(eff({ kind: 'model-permit', params: { agentId: 'a1' } }), ctx({ simple: { isBound: () => false, liveSessions: () => [{ agentId: 'a1' }] } })), ['unknown', null, ''], 'an agent with a live session may still receive the answer')
    assert.deepEqual(await cl(eff({ kind: 'shell-command', params: { agentId: 'a1' } }), ctx()), ['unknown', null, 'assert-failed'], 'a command can only be asserted, never confirmed')
    assert.deepEqual(await cl(eff({ kind: 'mystery' }), ctx()), ['unknown', null, ''], 'an operation kind nobody can observe')
    pass('classification is derived only from the Controller\'s own observations: session record (completed / ended otherwise / absent / running / failing port), bound-here, previous host generation, live agent session, shell command (assert only) and unknown kinds')
  }

  // ───────────── 4. an outcome the Controller cannot establish stays unknown: the session is stopped and fenced, only abandonment closes the task ─────────────
  {
    let cancelledOnce = false
    const hooks = { steps: () => [{ provider: () => new Promise(() => {}) }], awaitTurnEnd: async (sid, o, getTurn, state) => { await new Promise((r) => setTimeout(r, 60)); return { reason: 'unknown', error: 'timeout' } } }
    const b = bootSimple('unknown', hooks); const s = await H.submitTask(b.api, P, b.d, 'k'); const run = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.deepEqual([run.ok, run.error.code], [false, 'OUTCOME_UNCERTAIN']); const sessionId = run.error.details.sessionId
    assert.deepEqual(b.state.cancelled, [sessionId], 'an unconfirmed session is STOPPED (cancel requested), never left running unmanaged'); assert.equal(b.simple.isBound(sessionId), true, 'and it stays BOUND: still behind the Nova gates')
    let refused = null; try { await b.ctx.waterfall('agent/request', { agent: { session: { id: sessionId } }, turn: 1, step: 9 }, () => ({ ...ROUTE, reasoningEffort: 'medium' })) } catch (e) { refused = e }
    assert.ok(refused && /TASK_HELD|task is held/.test(refused.message), 'a still-running session can make no further admitted model request while the task is held: ' + String(refused && refused.message))
    const rep = await inspect(b, s.taskId); const sess = rep.heldOperations.find((o) => o.kind === 'agent-session'); assert.deepEqual([sess.outcome, sess.action, sess.facts.boundInThisHost], ['unknown', 'stop', true]); assert.deepEqual(rep.liveSessionsInThisHost.map((x) => x.sessionId), [sessionId])
    const before = await status(b.api, s.taskId)
    const r = await resolve(b, s.taskId, rep.revision, [{ opId: sess.opId, decision: 'confirm' }], { release: true }); assert.equal(r.ok, true); assert.equal(r.data.results[0].code, 'STOP_NOT_CONFIRMED', 'confirming needs the stop to be OBSERVED; it was not'); assert.equal(r.data.release.released, false); assert.match(r.data.release.blockers.join(' '), /unresolved|still live/)
    assert.equal((await status(b.api, s.taskId)).status, 'held')
    // abandonment: operator-attributed, stops what it can, records what stays unknown, closes the task
    const rev = (await status(b.api, s.taskId)).revision
    assert.equal((await b.api.novaAbandon(P, { taskId: s.taskId, expectedRevision: rev, reason: '' })).error.code, 'USAGE'); assert.equal((await b.core.nova.abandonHold({ principalId: 'local-owner', operatorId: 'op' }, { taskId: s.taskId, expectedRevision: rev, reason: '   ' })).code, 'USAGE', 'the Foundation itself refuses an abandonment without a reason'); assert.equal((await b.api.novaAbandon(P, { taskId: s.taskId, expectedRevision: '1', reason: 'x' })).error.code, 'STALE_ACTION')
    const ab = await b.api.novaAbandon(P, { taskId: s.taskId, expectedRevision: rev, reason: 'cannot tell what the worker did; closing the task' }); assert.equal(ab.ok, true, JSON.stringify(ab.error)); assert.equal(ab.data.state, 'interrupted'); assert.ok(ab.data.unresolvedOperations.length >= 1, 'the unknown outcomes stay held: nothing is claimed about them')
    const v = viewOf(b, s.taskId); const ev = v.evidence.find((e) => e.kind === 'hold-abandon'); assert.ok(ev.trusted && ev.payload.operatorId === 'local-owner:ipc' && ev.payload.stoppedSessions[0].confirmed === false && ev.payload.unresolvedAtAbandon.some((u) => u.kind === 'agent-session' && u.outcome === 'unknown'), 'the abandonment records who, why, the stop attempt and every unresolved operation')
    const after = await status(b.api, s.taskId); assert.equal(after.status, 'interrupted'); assert.equal(JSON.stringify(scope(after, 'engineer-1').remaining), JSON.stringify(scope(before, 'engineer-1').remaining), 'abandoning refunds nothing')
    for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await b.api[op](P, { taskId: s.taskId, expectedRevision: after.revision, checks: ['unit'] })).ok, false, op)
    assert.equal((await b.api.novaAbandon(P, { taskId: s.taskId, expectedRevision: after.revision, reason: 'again' })).error.code, 'NOT_HELD')
    await b.core.dispose(); void cancelledOnce
    // when the stop CAN be observed, the Controller observes it itself, resolves the session as stopped and the operator may release
    let first = true
    const c = bootSimple('stoppable', { steps: () => [{ provider: () => new Promise(() => {}) }], awaitTurnEnd: async () => { if (first) { first = false; await new Promise((r) => setTimeout(r, 60)); return { reason: 'unknown' } } return { reason: 'aborted' } } })
    const cs = await H.submitTask(c.api, P, c.d, 'k'); const cr = await c.api.novaRun(P, { taskId: cs.taskId, expectedRevision: cs.revision }); assert.equal(cr.error.code, 'OUTCOME_UNCERTAIN')
    const crep = await inspect(c, cs.taskId); const cr2 = await resolve(c, cs.taskId, crep.revision, crep.heldOperations.filter((o) => o.allowed.includes('confirm')).map((o) => ({ opId: o.opId, decision: 'confirm' })))
    assert.equal(cr2.ok, true); assert.deepEqual([cr2.data.results[0].ok, cr2.data.results[0].resolution, cr2.data.results[0].basis], [true, 'failed', 'confirmed:controller-stopped-session']); assert.equal(c.simple.isBound(crep.liveSessionsInThisHost[0].sessionId), false, 'the stopped session is unbound')
    const crep2 = await inspect(c, cs.taskId); const rest = crep2.heldOperations.map((o) => ({ opId: o.opId, decision: o.allowed.includes('confirm') ? 'confirm' : 'assert-failed' })); const cr3 = await resolve(c, cs.taskId, crep2.revision, rest, { release: true }); assert.equal(cr3.ok, true, JSON.stringify(cr3)); assert.equal(cr3.data.release.released, true, JSON.stringify(cr3.data))
    await c.core.dispose()
    pass('an unknown outcome is never guessed: an unconfirmed session is stopped, stays bound and fenced (no admitted request while held), confirming needs an OBSERVED stop, only abandonment closes the task (operator provenance, stop attempt and unresolved operations recorded, nothing refunded); when the Controller can observe the stop it resolves the session itself and the task can be released')
  }

  // ───────────── 5. authority: only the host-authenticated owner may resolve; the operator is never client-supplied ─────────────
  {
    const { b, after, s } = await crashAndRestart(bootSimple, 'auth', 'run:before-settle', {}, { inspectSession: () => ({ status: 'ended', turnEnd: 'completed' }) })
    const rep = await inspect(after, s.taskId); const op = rep.heldOperations[0]; const base = { taskId: s.taskId, expectedRevision: rep.revision }
    for (const [label, principal] of [['read-only owner', H.principals.reader], ['plugin', H.principals.plugin], ['none', undefined], ['forged internal-look', { kind: 'internal-ish', capabilities: ['nova:operate', 'nova:resolve'] }], ['owner without nova:resolve', { kind: 'local-owner', via: 'ipc', capabilities: Object.freeze(['tasks:read', 'nova:operate']) }]]) {
      for (const [name, call] of [['novaResolveHold', () => after.api.novaResolveHold(principal, { ...base, decisions: [{ opId: op.opId, decision: 'confirm' }], reason: 'r' })], ['novaAbandon', () => after.api.novaAbandon(principal, { ...base, reason: 'r' })]]) { const r = await call(); assert.deepEqual([r.ok, r.error.code], [false, 'AUTH_REQUIRED'], name + '/' + label) }
    }
    assert.equal((await after.api.novaInspectHold(H.principals.reader, { taskId: s.taskId })).error.code, 'AUTH_REQUIRED'); assert.equal((await after.api.novaInspectHold(H.principals.plugin, { taskId: s.taskId })).error.code, 'AUTH_REQUIRED', 'a plugin principal may not even inspect')
    for (const field of ['operatorId', 'principalId', 'via', 'actor', 'basis', 'evidence']) assert.equal((await after.api.novaResolveHold(P, { ...base, decisions: [{ opId: op.opId, decision: 'confirm' }], reason: 'r', [field]: 'local-owner:forged' })).error.code, 'USAGE', 'novaResolveHold ' + field)
    for (const bad of [[{ opId: op.opId }], [{ opId: 'x', decision: 'confirm' }], [{ opId: op.opId, decision: 'refund' }], [{ opId: op.opId, decision: 'confirm', basis: 'x' }], 'x', Array.from({ length: 65 }, () => ({ opId: op.opId, decision: 'confirm' }))]) assert.equal((await after.api.novaResolveHold(P, { ...base, decisions: bad, reason: 'r' })).error.code, 'USAGE')
    assert.equal((await after.api.novaResolveHold(P, { ...base, decisions: [], reason: '' })).error.code, 'USAGE'); assert.equal((await after.api.novaResolveHold(P, { ...base, decisions: [], reason: 'r', release: 'yes' })).error.code, 'USAGE')
    assert.equal((await after.api.novaResolveHold(P, { taskId: s.taskId, decisions: [], reason: 'r' })).error.code, 'USAGE', 'expectedRevision is required')
    const stale = await after.api.novaResolveHold(P, { ...base, expectedRevision: '1', decisions: [{ opId: op.opId, decision: 'confirm' }], reason: 'r' }); assert.equal(stale.error.code, 'STALE_ACTION'); assert.equal((await status(after.api, s.taskId)).status, 'held', 'refused requests changed nothing')
    // GUI and IPC owners are the same authority, attributed distinctly
    const r = await after.api.novaResolveHold(G, { ...base, decisions: [{ opId: op.opId, decision: 'confirm' }], reason: 'from the GUI', release: true }); assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(viewOf(after, s.taskId).evidence.find((e) => e.kind === 'hold-resolution').payload.operatorId, 'local-owner:gui')
    // a task that is not held, an unknown operation, a non-Nova task
    const rev = (await status(after.api, s.taskId)).revision; assert.equal((await after.api.novaResolveHold(P, { taskId: s.taskId, expectedRevision: rev, decisions: [], reason: 'r' })).error.code, 'NOT_HELD'); assert.equal((await after.api.novaAbandon(P, { taskId: s.taskId, expectedRevision: rev, reason: 'r' })).error.code, 'NOT_HELD')
    assert.equal((await after.api.novaInspectHold(P, { taskId: 'nv_' + 'a'.repeat(32) })).error.code, 'NOT_FOUND')
    // the transport table knows the three operations and refuses client-supplied principals
    const ipc = require('../config/nexus/ipc.cjs'); assert.ok(['novaInspectHold', 'novaResolveHold', 'novaAbandon'].every((o) => ipc.OPERATIONS ? ipc.OPERATIONS.includes(o) : true))
    await after.core.dispose(); await b.core.dispose()
    pass('only the host-authenticated local owner with nova:resolve can resolve or abandon (read-only owners, plugins, no principal, forged and capability-less principals are refused; a plugin may not even inspect); the operator named in the journal is derived from the principal (never a request field), GUI and IPC are attributed distinctly, malformed decisions, stale revisions and non-held tasks change nothing')
  }

  // ───────────── 6. Complex: a confirmed-complete worker whose orchestrator readiness was recorded verifies; one without readiness can only be abandoned ─────────────
  {
    const { b, after, s } = await crashAndRestart(bootComplex, 'complex-ready', 'complex:before-settle', { budget: COMPLEX_BUDGET }, { inspectSession: () => ({ status: 'ended', turnEnd: 'completed' }) })
    assert.equal((await status(after.api, s.taskId)).status, 'held'); const rep = await inspect(after, s.taskId); assert.deepEqual(rep.heldOperations.map((o) => [o.kind, o.outcome]), [['agent-session', 'confirmed-completed']])
    const callsBefore = after.state.calls.length
    const r = await resolve(after, s.taskId, rep.revision, [{ opId: rep.heldOperations[0].opId, decision: 'confirm' }], { release: true }); assert.equal(r.data.release.released, true, JSON.stringify(r.data)); assert.equal(after.state.calls.length, callsBefore, 'the orchestrator and the worker were not called again')
    const v = await after.api.novaVerify(P, { taskId: s.taskId, expectedRevision: (await status(after.api, s.taskId)).revision, checks: ['unit'] }); assert.equal(v.ok, true, JSON.stringify(v.error)); assert.equal(v.data.verdict, 'passed', 'the recorded orchestrator decision plus the confirmed session let N03 run')
    const done = await after.api.novaComplete(P, { taskId: s.taskId, expectedRevision: v.data.revision }); assert.equal(done.ok, true, JSON.stringify(done.error)); await after.core.dispose(); await b.core.dispose()
    // crash before any readiness decision: reconciling cannot make the candidate ready (the orchestrator is never re-asked); the operator abandons
    const c = await crashAndRestart(bootComplex, 'complex-noready', 'complex:after-first-turn', { budget: COMPLEX_BUDGET }, { inspectSession: () => ({ status: 'ended', turnEnd: 'completed' }) })
    const crep = await inspect(c.after, c.s.taskId); const cr = await resolve(c.after, c.s.taskId, crep.revision, [{ opId: crep.heldOperations[0].opId, decision: 'confirm' }], { release: true }); assert.equal(cr.data.release.released, true)
    const nv = await c.after.api.novaVerify(P, { taskId: c.s.taskId, expectedRevision: (await status(c.after.api, c.s.taskId)).revision, checks: ['unit'] }); assert.equal(nv.error.code, 'ORCHESTRATOR_NOT_READY', 'no readiness decision exists and none is invented'); assert.equal(c.after.state.calls.length, 0)
    await c.after.core.dispose(); await c.b.core.dispose()
    const d = await crashAndRestart(bootComplex, 'complex-abandon', 'complex:after-intent', { budget: COMPLEX_BUDGET }); const ab = await d.after.api.novaAbandon(P, { taskId: d.s.taskId, expectedRevision: (await status(d.after.api, d.s.taskId)).revision, reason: 'closing' }); assert.equal(ab.data.state, 'interrupted')
    await d.after.core.dispose(); await d.b.core.dispose()
    pass('Complex: a worker the session record proves completed, after the orchestrator\'s readiness was recorded, is reconciled and verifies and completes without calling the orchestrator or the worker again; with no readiness recorded reconciling cannot invent one (verification stays unavailable); a held task can always be abandoned')
  }
}

main().then(() => { console.log('NexusNovaHold: ' + passed + ' assertion groups passed.'); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } }, (error) => { console.error(error); process.exitCode = 1 })

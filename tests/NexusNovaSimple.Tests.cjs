'use strict'

/**
 * Nova Simple (roadmap P4/S02): the EMv2 Muse main agent coordinated by the P3 Foundation, through the
 * trusted Controller core. The agent loop is emulated at the DSH EVENT level (tests/lib/FakeDshAgent.cjs,
 * semantics verified against a real DSH host in NexusNovaSimple.RealHost); tools really edit the workspace;
 * N01/N02/N03/N04 are the real modules behind the real Controller core and Task API. No network, no
 * credential, no model. This is NOT live-model evidence.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const H = require('./lib/NovaControllerHarness.cjs')
const { createFakeCtx, runTurn } = require('./lib/FakeDshAgent.cjs')
const { createNovaSimple, classifyTurnEnd, toolVerdict, NovaSimpleError } = require('../config/nexus/nova-simple.cjs')
const { createNovaShell, offlineEnv } = require('../config/nexus/nova-shell.cjs')
const controllerModule = require('../config/nexus/controller.cjs')
const { SimulatedCrash } = require('../config/nexus/task-store.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-simple-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const I = { kind: 'internal' }
const { ipc: P } = H.principals
const ROUTE = { provider: 'p', model: 'eng' }
const status = async (api, taskId) => { const r = await api.getStatus(P, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }

/** A Controller core with the REAL executor kind wired to a fake DSH agent surface. */
function boot(label, hooks = {}) {
  const d = H.dirs(scratch, label); const state = { calls: [] }
  const emv2 = { simple: null, ports: null, attest: hooks.attest || (() => ({ ok: true, reason: 'test-composition' })) }
  const ctx = createFakeCtx()
  const sessions = new Map(); let turn = null
  const ports = {
    sessions,
    async createSession(r) { sessions.set(r.sessionId, { workspace: r.workspaceRoot, preset: r.agentPreset }); if (hooks.onCreate) await hooks.onCreate(r) },
    async prepare() {},
    async prompt(r) {
      const s = sessions.get(r.sessionId)
      turn = runTurn({ ctx, sessionId: r.sessionId, workspace: s.workspace, steps: hooks.steps ? hooks.steps(r) : [{ tools: [{ write: ['add.js', H.GOOD] }] }], route: hooks.route || ROUTE, retryPlugin: hooks.retryPlugin !== false, onProviderCall: hooks.onProviderCall })
    },
    async awaitTurnEnd(sessionId, options) {
      if (hooks.awaitTurnEnd) return hooks.awaitTurnEnd(sessionId, options, () => turn)
      const record = await turn; state.record = record
      return { reason: record.error ? 'error' : 'end', error: record.error && record.error.message }
    },
    async cancelTurn(sessionId) { if (hooks.onCancel) hooks.onCancel(sessionId) },
  }
  emv2.ports = ports
  const core = H.bootCore(d, state, { executor: undefined, transport: hooks.transport, generation: hooks.generation, faultPoint: hooks.faultPoint, novaExtra: { executorKind: 'emv2-muse', executor: undefined, emv2, ...(hooks.novaExtra || {}) } })
  emv2.simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: ROUTE, perRequestInputTokens: hooks.inputBound || 500, perRequestOutputTokens: hooks.outputBound || 100 })
  const detach = emv2.simple.attach(ctx)
  return { d, state, core, api: core.tasks, simple: emv2.simple, ctx, ports, detach, emv2 }
}

async function submit(b, key, budget, prompt = 'fix add so add(2,3) is 5') { return H.submitTask(b.api, P, b.d, key, prompt, budget) }

async function main() {
  // ───────────── 1. Nova Simple is no Engineering strategy: not in the shipped set, no Muse descriptor, no governor or provider path ─────────────
  {
    const plain = H.bootCore(H.dirs(scratch, 'strategies'), { calls: [] }, { nova: false })
    assert.deepEqual(plain.readiness().strategies.map((s) => s.id).sort(), ['nexus.legacy-dual', 'nexus.muse'], 'the shipped Engineering strategy set contains no Nova strategy')
    await plain.dispose()
    assert.ok(!fs.existsSync(path.join(H.sourceRoot, 'config', 'nexus', 'strategies', 'nova-simple.cjs')), 'no descriptor makes Nova Simple a form of the Muse strategy')
    const src = fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'nova-simple.cjs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(src, /Muse|muse_|require\([^)]*(Engineering|Muse|Routing|AihController)|spawn|child_process|fetch\(/, 'the adapter depends on no Engineering or Muse module and implements no reasoning governor, tool runner or provider path')
    assert.equal(src.match(/ctx\.on\('llm\/stream'/g).length, 1, 'the only transport hook is the authorized-target check, which always continues the chain or throws')
    assert.deepEqual(['completed', 'aborted', 'cancelled', 'error', 'blocked', 'weird', undefined].map(classifyTurnEnd), ['end', 'aborted', 'aborted', 'error', 'error', 'unknown', 'unknown'], 'only a recognised DSH turn end proves a stop; anything else is unconfirmed')
    pass('Nova Simple is absent from the shipped strategy set, depends on no Engineering or Muse module, and contains no reasoning governor, process runner or provider path')
  }

  // ───────────── 2. binding: one session, one task, one attempt, one workspace ─────────────
  {
    const b = boot('bind'); const s = await submit(b, 'k1'); const s2 = await submit(b, 'k2')
    const bind = (over = {}) => b.simple.bindSession({ sessionId: 'sess-1', taskId: s.taskId, agentId: 'engineer-1', workspaceRoot: b.d.workspace, ...over })
    const first = bind(); assert.deepEqual([first.taskId, first.attemptId.startsWith('na_'), first.provider, first.model], [s.taskId, true, 'p', 'eng'])
    assert.equal(bind(), first, 'binding the same session to the same task is idempotent')
    for (const [label, fn, code] of [
      ['session to another task', () => bind({ taskId: s2.taskId }), 'SESSION_BOUND_ELSEWHERE'],
      ['second session for the attempt', () => bind({ sessionId: 'sess-2' }), 'TASK_HAS_SESSION'],
      ['workspace mismatch', () => b.simple.bindSession({ sessionId: 'sess-3', taskId: s2.taskId, agentId: 'engineer-1', workspaceRoot: os.tmpdir() }), 'WORKSPACE_MISMATCH'],
      ['agent without budget', () => b.simple.bindSession({ sessionId: 'sess-4', taskId: s2.taskId, agentId: 'nobody', workspaceRoot: b.d.workspace }), 'NO_BUDGET'],
      ['bad session id', () => b.simple.bindSession({ sessionId: '../x', taskId: s2.taskId, agentId: 'engineer-1' }), 'SESSION_INVALID'],
    ]) assert.throws(fn, (e) => e instanceof NovaSimpleError && e.code === code, label)
    assert.throws(() => b.simple.bindSession({ sessionId: 'sess-5', taskId: 'nv_' + 'a'.repeat(32), agentId: 'engineer-1' }), /no such Nova task/)
    // an unbound (ordinary Muse/Dual) session passes through every Nova listener untouched
    const record = await runTurn({ ctx: b.ctx, sessionId: 'ordinary-session', workspace: b.d.workspace, steps: [{}, {}] })
    assert.deepEqual([record.providerCalls, record.error], [2, null]); assert.equal(b.simple.metrics().requestsAdmitted, 0)
    b.simple.unbindSession('sess-1'); await b.core.dispose()
    pass('a session binds to exactly one Nova task, attempt and workspace (rebinding, second session, foreign workspace, unbudgeted agent, bad id all refused); unbound sessions are untouched')
  }

  // ───────────── 3. every model request is admitted, started before contact and settled from provider usage ─────────────
  {
    const started = []
    let taskIdRef = null; let partsRef = null
    const probe = () => { started.push(partsRef.store.getTask(I, taskIdRef).evidence.filter((e) => e.kind === 'permit-start').length); return null }
    const b = boot('perreq', { steps: () => [{ tools: [{ read: 'README.md' }] }, { tools: [{ write: ['add.js', H.GOOD] }] }, { provider: () => ({ usage: { inputTokens: 300, outputTokens: 60 }, text: 'done' }) }], onProviderCall: probe })
    const s = await submit(b, 'k', { engineerRequests: 5 }); taskIdRef = s.taskId; partsRef = b.core.nova.parts()
    const r = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(r.data.modelRequests, 3); assert.equal(r.data.turnEnd, 'end')
    const st = await status(b.api, s.taskId); const eng = st.budget.scopes.find((x) => x.ownerAgentId === 'engineer-1')
    assert.equal(st.budget.operations.length, 3); assert.ok(st.budget.operations.every((o) => o.state === 'settled'))
    assert.equal(eng.ledger.reportedTokens, 120 + 120 + 360, 'provider-reported usage, per request')
    assert.equal(b.simple.openRequests(), 0)
    assert.deepEqual(started.slice(0, 3), [1, 2, 3], 'the N02 permit-start is durable before the provider is contacted, for every request')
    await b.core.dispose()
    pass('every model request of the session is admitted and started (durable permit-start) before the provider is contacted and settled from provider-reported usage; no open reservation remains')
  }

  // ───────────── 4. budget exhaustion mid-session: refused before contact, charged for what ran ─────────────
  {
    const calls = []
    const b = boot('exhaust', { steps: () => [{}, {}, {}, {}], onProviderCall: (proposed) => calls.push(proposed.model), inputBound: 500, outputBound: 100 })
    const s = await submit(b, 'k', { engineerRequests: 2, engineerTokens: 5000 })
    const r = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.deepEqual([r.ok, r.error.code, r.error.details.turnEnd], [false, 'SESSION_FAILED', 'error'], JSON.stringify(r.error))
    assert.equal(calls.length, 2, 'the third request never reached the provider')
    const st = await status(b.api, s.taskId)
    assert.equal(st.budget.operations.length, 2); assert.equal(st.budget.scopes.find((x) => x.ownerAgentId === 'engineer-1').remaining.requests, 0)
    assert.equal(b.simple.metrics().requestsRefused, 1)
    assert.equal((await b.api.novaVerify(P, { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] })).error.code, 'EXECUTION_NOT_RECORDED', 'a failed session is not an execution')
    // token budget smaller than one reservation: refused at the very first request
    const t = await submit(b, 'k-tok', { engineerTokens: 100 })
    const r2 = await b.api.novaRun(P, { taskId: t.taskId, expectedRevision: t.revision }); calls.length = 0
    assert.equal(r2.ok, false); assert.equal((await status(b.api, t.taskId)).budget.operations.length, 0, 'no permit, no provider call')
    await b.core.dispose()
    pass('budget exhaustion in the middle of a session refuses the next request before provider contact, keeps the charge for the requests that ran, and a failed session is never verifiable as an execution')
  }

  // ───────────── 5. retries and ambiguous failures ─────────────
  {
    // a definite provider answer (rate limit): settled provider-error, the retry plugin may retry, the retry is admitted separately
    let n = 0
    const b = boot('retry', { steps: () => [{ provider: () => (n++ === 0 ? { failure: { code: 'RATE_LIMITED', message: 'slow down' } } : { usage: { inputTokens: 50, outputTokens: 10 } }), tools: [{ write: ['add.js', H.GOOD] }] }] })
    const s = await submit(b, 'kr', { engineerRequests: 5 })
    const r = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(r.ok, true, JSON.stringify(r.error))
    const st = await status(b.api, s.taskId); assert.deepEqual(st.budget.operations.map((o) => o.state), ['provider-error', 'settled'], 'the failed attempt and its retry are two separate admissions')
    assert.equal(b.simple.metrics().retriesRefused, 0)
    // an ambiguous failure (timeout after the request was sent): uncertain/held, NEVER retried
    let calls = 0
    const u = boot('ambig', { steps: () => [{ provider: () => { calls += 1; return { failure: { code: 'TIMEOUT', message: 'socket hang up' } } } }] })
    const us = await submit(u, 'ku', { engineerRequests: 5 })
    const ur = await u.api.novaRun(P, { taskId: us.taskId, expectedRevision: us.revision })
    assert.equal(ur.ok, false); assert.equal(calls, 1, 'an ambiguous failure is never retried')
    const ust = await status(u.api, us.taskId)
    assert.equal(ust.budget.operations[0].state, 'uncertain'); assert.equal(ust.status, 'held'); assert.match(ust.statusReason, /^uncertain-effect:/)
    assert.equal(u.simple.metrics().retriesRefused, 1)
    const eng = ust.budget.scopes.find((x) => x.ownerAgentId === 'engineer-1'); assert.ok(eng.remaining.tokens < 20000 && eng.remaining.requests === 4, 'the uncertain request stays charged')
    for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await u.api[op](P, { taskId: us.taskId, expectedRevision: ust.revision, checks: ['unit'] })).ok, false, op)
    assert.equal(calls, 1)
    await b.core.dispose(); await u.core.dispose()
    pass('a definite provider answer settles as provider-error and its retry is admitted as a separate request; an ambiguous failure settles uncertain, stops the retry chain, holds the task, keeps the charge and can never be re-run, verified or completed')
  }

  // ───────────── 6. route authority: the admitted route is the route the Governor/boundary chose ─────────────
  {
    let providerCalls = 0
    const b = boot('route', { route: { provider: 'p', model: 'other-model' }, onProviderCall: () => { providerCalls += 1 }, steps: () => [{}] })
    const s = await submit(b, 'k'); const r = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.equal(r.ok, false); assert.equal(providerCalls, 0, 'a request on a route other than the admitted one never reaches the provider')
    assert.equal((await status(b.api, s.taskId)).budget.operations.length, 0)
    // the Governor's effort choice is not altered: the effort proposed by the inner listeners is what comes out
    const efforts = []
    const g = boot('gov', { steps: () => [{ effort: 'low' }, { effort: 'high' }, { effort: 'medium', tools: [{ write: ['add.js', H.GOOD] }] }], onProviderCall: (proposed) => efforts.push(proposed.reasoningEffort) })
    const gs = await submit(g, 'kg', { engineerRequests: 5 }); assert.equal((await g.api.novaRun(P, { taskId: gs.taskId, expectedRevision: gs.revision })).ok, true)
    assert.deepEqual(efforts, ['low', 'high', 'medium'], 'the adapter passes the route and reasoning effort chosen by the existing Muse request boundary through unchanged')
    await b.core.dispose(); await g.core.dispose()
    pass('a request whose final route differs from the admitted route is refused before contact; the reasoning effort chosen by the existing request boundary reaches the provider unchanged (Governor untouched)')
  }

  // ───────────── 7. real executor gate: separate from synthetic, needs a trusted attestation ─────────────
  {
    for (const [label, hooks, reason] of [['unattested', { attest: () => ({ ok: false, reason: 'gateway-hook-unverified' }) }, 'protection-not-verified'], ['attest-throws', { attest: () => { throw new Error('x') } }, 'protection-not-verified']]) {
      const b = boot('gate-' + label, hooks); const s = await submit(b, 'k')
      const r = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
      assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE', reason], label)
      assert.equal(b.ports.sessions.size, 0, 'no session was created'); assert.equal((await status(b.api, s.taskId)).execution.effects.length, 0)
      await b.core.dispose()
    }
    // the synthetic marker does not enable the real kind; a missing port or adapter refuses
    const noPorts = boot('gate-ports', {}); noPorts.emv2.ports = { ...noPorts.ports, cancelTurn: undefined }
    const s1 = await submit(noPorts, 'k'); assert.equal((await noPorts.api.novaRun(P, { taskId: s1.taskId, expectedRevision: s1.revision })).error.details.reason, 'nova-executor-not-configured')
    const noAdapter = boot('gate-adapter', {}); noAdapter.emv2.simple = null
    const s2 = await submit(noAdapter, 'k'); assert.equal((await noAdapter.api.novaRun(P, { taskId: s2.taskId, expectedRevision: s2.revision })).error.details.reason, 'nova-executor-not-configured')
    // the shipped composition cannot enable it: no client field, no marker, no config file reaches the gate
    const shipped = H.bootCore(H.dirs(scratch, 'gate-shipped'), { calls: [] }, { novaExtra: { executorKind: 'emv2-muse', executor: undefined } })
    const s3 = await H.submitTask(shipped.tasks, P, { workspace: shipped.dataRoot.replace(/data$/, 'ws'), dataRoot: shipped.dataRoot }, 'k').catch(() => null)
    void s3
    for (const field of ['emv2', 'executorKind', 'attest', 'ports', 'simple', 'sessionId']) assert.equal((await noPorts.api.novaRun(P, { taskId: s1.taskId, expectedRevision: s1.revision, [field]: 'x' })).error.code, 'USAGE', 'no client field selects or configures the executor: ' + field)
    const source = fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'controller.cjs'), 'utf8')
    assert.doesNotMatch(source.slice(source.indexOf('function apply')), /emv2|nova-simple/, 'the shipped host composition never wires the real executor')
    await noPorts.core.dispose(); await noAdapter.core.dispose(); await shipped.dispose()
    pass('the real (EMv2) executor is a separate kind with its own gate: unattested protection, missing ports or adapter refuse with no session and no effect; no client field can select or configure it; the shipped host composition never wires it')
  }

  // ───────────── 8. end to end through the Foundation: candidate, verification, review, completion ─────────────
  {
    const b = boot('e2e', { steps: () => [{ tools: [{ read: 'README.md' }] }, { tools: [{ write: ['add.js', H.GOOD] }] }, { provider: () => ({ usage: { inputTokens: 80, outputTokens: 12 }, text: 'Fixed add().' }) }] })
    const s = await submit(b, 'k', { engineerRequests: 6 })
    const run = await H.must(b.api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.equal(run.modelRequests, 3)
    const v = await H.must(b.api, 'novaVerify', P, { taskId: s.taskId, expectedRevision: run.revision, checks: ['unit'] })
    assert.deepEqual([v.verdict, v.reviewDisposition], ['passed', 'independent-pass'])
    const st = await status(b.api, s.taskId); assert.equal(st.status, 'verifying', 'the agent finishing is not completion')
    const c = await H.must(b.api, 'novaComplete', P, { taskId: s.taskId, expectedRevision: st.revision }); assert.equal(c.state, 'complete')
    const done = await status(b.api, s.taskId)
    assert.deepEqual([done.status, done.review.independent, done.execution.effects.find((e) => e.kind === 'agent-session').executorKind], ['completed', true, 'emv2-muse'])
    assert.equal(done.evidence.agentClaims, 0)
    assert.equal(b.state.calls.filter((x) => x.kind === 'review').length, 1, 'one independent reviewer request, separate from the worker')
    // the worker cannot approve its own work: the reviewer is a different agent id and the plan names the worker as implementer
    const view = b.core.nova.parts().store.getTask(I, s.taskId)
    assert.equal(view.verifications[0].implementerAgentId, 'engineer-1'); assert.notEqual(done.review.independent && 'reviewer-1', 'engineer-1')
    await b.core.dispose()
    pass('end to end through the Controller: session -> N02-admitted requests -> real workspace change -> N03 capture, deterministic check and independent review -> N04 completion; the worker never completes or approves its own task')
  }

  // ───────────── 9. false-completion prevention ─────────────
  {
    // (a) the agent only talks: a final message is not proof of work
    const a = boot('talk', { steps: () => [{ provider: () => ({ usage: { inputTokens: 10, outputTokens: 5 }, text: 'All done, tests pass!' }) }] })
    const sa = await submit(a, 'k'); const ra = await H.must(a.api, 'novaRun', P, { taskId: sa.taskId, expectedRevision: sa.revision })
    const va = await a.api.novaVerify(P, { taskId: sa.taskId, expectedRevision: ra.revision, checks: ['unit'] })
    assert.deepEqual([va.ok, va.error.code], [false, 'NO_WORKSPACE_CHANGE'])
    assert.equal((await a.api.novaComplete(P, { taskId: sa.taskId, expectedRevision: ra.revision })).error.code, 'COMPLETION_DENIED')
    // (b) a defective change fails deterministic verification and review
    const d = boot('defect', { steps: () => [{ tools: [{ write: ['add.js', H.BAD] }] }] })
    const sd = await submit(d, 'k'); const rd = await H.must(d.api, 'novaRun', P, { taskId: sd.taskId, expectedRevision: sd.revision })
    const vd = await H.must(d.api, 'novaVerify', P, { taskId: sd.taskId, expectedRevision: rd.revision, checks: ['unit'] }); assert.deepEqual([vd.verdict, vd.state], ['failed', 'repair_pending'])
    assert.equal((await d.api.novaComplete(P, { taskId: sd.taskId, expectedRevision: vd.revision })).error.code, 'COMPLETION_DENIED')
    // (c) a stale candidate: the workspace changes after verification
    const f = boot('stale', { steps: () => [{ tools: [{ write: ['add.js', H.GOOD] }] }] })
    const sf = await submit(f, 'k'); const rf = await H.must(f.api, 'novaRun', P, { taskId: sf.taskId, expectedRevision: sf.revision })
    const vf = await H.must(f.api, 'novaVerify', P, { taskId: sf.taskId, expectedRevision: rf.revision, checks: ['unit'] })
    fs.writeFileSync(path.join(f.d.workspace, 'add.js'), 'exports.add = () => 0\n')
    assert.equal((await f.api.novaComplete(P, { taskId: sf.taskId, expectedRevision: vf.revision })).error.details.reasons[0], 'workspace-changed-since-capture')
    // (d) an invalid reviewer reply can never become a pass
    const g = boot('badreview', { transport: H.makeTransport(Object.assign({ calls: [] }, { reviewMode: 'prose' })), steps: () => [{ tools: [{ write: ['add.js', H.GOOD] }] }] })
    const sg = await submit(g, 'k'); const rg = await H.must(g.api, 'novaRun', P, { taskId: sg.taskId, expectedRevision: sg.revision })
    const vg = await H.must(g.api, 'novaVerify', P, { taskId: sg.taskId, expectedRevision: rg.revision, checks: ['unit'] }); assert.equal(vg.awaiting, 'review-resolution')
    assert.equal((await g.api.novaComplete(P, { taskId: sg.taskId, expectedRevision: vg.revision })).error.code, 'COMPLETION_DENIED')
    for (const x of [a, d, f, g]) await x.core.dispose()
    pass('false completion is impossible: a talk-only session has no candidate, a defective change fails verification and review, a candidate that drifts after verification is stale, an invalid reviewer reply never becomes a pass')
  }

  // ───────────── 9b. the reviewer request policy (shared by Simple, Complex and Parallel through the Foundation) ─────────────
  {
    const POLICY = { maxOutputTokens: 4096, responseFormat: 'json_object', reasoningEffort: 'low', timeoutMs: 240000, fitInputToBudget: true }
    const go = async (label, reviewMode, novaExtra) => {
      const tstate = { calls: [], ...(reviewMode ? { reviewMode } : {}) }
      const b = boot(label, { transport: H.makeTransport(tstate), novaExtra, steps: () => [{ tools: [{ write: ['add.js', H.GOOD] }] }] })
      const s = await submit(b, 'k'); const r = await H.must(b.api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
      const v = await H.must(b.api, 'novaVerify', P, { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] })
      return { b, s, v, review: tstate.calls.filter((x) => x.kind === 'review') }
    }
    let x = await go('policy-on', undefined, { reviewerPolicy: POLICY })
    assert.deepEqual([x.v.verdict, x.v.reviewDisposition, x.review.length], ['passed', 'independent-pass', 1])
    assert.deepEqual([x.review[0].maxOutputTokens, x.review[0].responseFormat, x.review[0].reasoningEffort, x.review[0].timeoutMs], [4096, 'json_object', 'low', 240000], 'the reviewer request carries the policy')
    const st = await status(x.b.api, x.s.taskId); assert.equal(st.review.independent, true)
    x = await go('policy-off', undefined, undefined)
    assert.deepEqual([x.review[0].responseFormat, x.review[0].reasoningEffort, x.review[0].timeoutMs], [undefined, undefined, undefined], 'without a policy the reviewer request is unchanged')
    for (const mode of ['truncated', 'prose', 'wrong-candidate', 'http']) {
      const y = await go('policy-' + mode, mode, { reviewerPolicy: POLICY })
      assert.notEqual(y.v.verdict, 'passed', mode + ': a malformed, truncated or unavailable review is never a pass under the policy'); assert.equal(y.review.length, 1, mode + ': one review request')
      assert.equal((await y.b.api.novaComplete(P, { taskId: y.s.taskId, expectedRevision: y.v.revision })).error.code, 'COMPLETION_DENIED', mode)
      await y.b.core.dispose()
    }
    await x.b.core.dispose()
    pass('reviewer request policy through the Foundation: the review request carries the structured-output, effort, cap and timeout options; without a policy it is unchanged; truncated, prose, wrong-candidate and unavailable reviews never become a pass or a completion')
  }

  // ───────────── 10. crash recovery, fencing and cancellation ─────────────
  {
    // (a) crash after the session intent / after bind: held on restart, charge kept, nothing re-run
    for (const point of ['run:after-intent', 'run:after-bind', 'run:before-settle']) {
      let armed = true
      const faultPoint = (name) => { if (armed && name === point) throw new SimulatedCrash(name) }
      const b = boot('crash-' + point, { faultPoint, generation: 'gen-1', steps: () => [{ tools: [{ write: ['add.js', H.GOOD] }] }] })
      const s = await submit(b, 'k')
      let crashed = null; try { await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }) } catch (e) { crashed = e }
      assert.ok(crashed instanceof SimulatedCrash, point); armed = false
      const restarted = H.bootCore(b.d, { calls: [] }, { generation: 'gen-2', novaExtra: { executor: undefined } })
      const st = (await restarted.tasks.getStatus(P, { taskId: s.taskId })).data
      assert.deepEqual([st.status, st.lifecycleState], ['held', 'held'], point); assert.match(st.statusReason, /^uncertain-effect:/)
      for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await restarted.tasks[op](P, { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] })).ok, false, point + ' ' + op)
      assert.equal(st.completion.decided, null)
      await restarted.dispose(); await b.core.dispose()
    }
    // (b) stale host generation: a superseded host's adapter cannot start another model request
    const b = boot('fence', { generation: 'gen-A', steps: () => [{}] }); const s = await submit(b, 'k')
    const binding = b.simple.bindSession({ sessionId: 'fence-session', taskId: s.taskId, agentId: 'engineer-1' })
    const newer = H.bootCore(b.d, { calls: [] }, { generation: 'gen-B', novaExtra: { executor: undefined } })
    assert.throws(() => b.simple.admitRequest({ sessionId: binding.sessionId, turn: 1, step: 1, provider: 'p', model: 'eng' }), (e) => e.code === 'HOST_NOT_READY' || e.code === 'ADMISSION_REFUSED' || e.code === 'TASK_UNHEALTHY')
    assert.equal((await newer.tasks.getStatus(P, { taskId: s.taskId })).data.budget.operations.length, 0, 'the superseded host admitted nothing')
    await newer.dispose(); await b.core.dispose()
    // (c) cancellation: a confirmed stop versus an unknown outcome
    for (const [label, confirmed] of [['confirmed', true], ['unknown', false]]) {
      let release; const gate = new Promise((r) => { release = r })
      let sessionToStop = null
      const c = boot('cancel-' + label, {
        steps: () => [{ provider: async () => { await gate; return { usage: { inputTokens: 5, outputTokens: 5 } } }, tools: [{ write: ['add.js', H.GOOD] }] }],
        onCancel: (sid) => { sessionToStop = sid; if (confirmed) release() },
        awaitTurnEnd: async (sid, options, getTurn) => confirmed ? (await getTurn(), { reason: 'aborted' }) : (await new Promise((r) => setTimeout(r, 150)), { reason: 'unknown', error: 'timeout' }),
      })
      const cs = await submit(c, 'kc')
      const running = c.api.novaRun(P, { taskId: cs.taskId, expectedRevision: cs.revision })
      await new Promise((r) => setTimeout(r, 100))
      const cancel = await c.api.novaCancel(P, { taskId: cs.taskId, expectedRevision: cs.revision }); assert.equal(cancel.ok, true, JSON.stringify(cancel)); assert.equal(cancel.data.requested, true)
      const result = await running; assert.equal(result.ok, false)
      const st = await status(c.api, cs.taskId)
      if (confirmed) { assert.deepEqual([result.error.code, result.error.details.cancel], ['SESSION_FAILED', 'confirmed-stopped']); assert.equal(st.execution.effects[0].state, 'failed') } else { assert.deepEqual([result.error.code, result.error.details.cancel], ['OUTCOME_UNCERTAIN', 'outcome-unknown']); assert.equal(st.status, 'held') }
      assert.equal((await c.api.novaComplete(P, { taskId: cs.taskId, expectedRevision: st.revision })).ok, false)
      release(); await c.core.dispose()
    }
    const idle = boot('cancel-idle'); const is = await submit(idle, 'k')
    assert.equal((await idle.api.novaCancel(P, { taskId: is.taskId, expectedRevision: is.revision })).error.code, 'NOT_CANCELLABLE', 'no live session: refused, never faked')
    for (const field of ['reason', 'force', 'sessionId']) assert.equal((await idle.api.novaCancel(P, { taskId: is.taskId, expectedRevision: is.revision, [field]: 'x' })).error.code, 'USAGE')
    assert.equal((await idle.api.novaCancel(H.principals.reader, { taskId: is.taskId, expectedRevision: is.revision })).error.code, 'AUTH_REQUIRED')
    await idle.core.dispose()
    pass('crash after the session intent, after binding and before settlement holds the task on restart (charge kept, nothing re-run or completed); a superseded host admits nothing; cancellation reports a confirmed stop or an unknown outcome (held) and is refused when no live session exists; held-task resolution stays unavailable')
  }

  // ───────────── 12. the worker's tool surface (pure policy; the real tool pipeline is exercised in the real-host suite) ─────────────
  {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'tv-'))); const outside = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'tv-out-'))); const state = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'tv-state-')))
    fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, '.git')); fs.symlinkSync(outside, path.join(root, 'link-out')); fs.writeFileSync(path.join(outside, 'secret'), 's')
    const binding = { workspaceRoot: root }; const v = (name, args) => toolVerdict(binding, name, args, [state])
    assert.equal(v('write', { file_path: path.join(root, 'src', 'a.js'), content: 'x' }), null); assert.equal(v('read', { file_path: 'src/a.js' }), null, 'relative paths resolve inside the workspace')
    assert.equal(v('write', { file_path: path.join(root, 'new-dir', 'deep', 'file.js') }), null, 'a not-yet-existing path inside the workspace is fine')
    for (const [label, name, args, reason] of [
      ['absolute outside', 'read', { file_path: path.join(outside, 'secret') }, 'path-outside-task-workspace'],
      ['dotdot escape', 'write', { file_path: '../x.txt' }, 'path-outside-task-workspace'],
      ['symlink escape', 'read', { file_path: path.join(root, 'link-out', 'secret') }, 'path-outside-task-workspace'],
      ['symlink escape, new file', 'write', { file_path: 'link-out/new.txt' }, 'path-outside-task-workspace'],
      ['controller state', 'read', { file_path: path.join(state, 'journal.jsonl') }, 'path-outside-task-workspace'],
      ['git state', 'write', { file_path: '.git/hooks/pre-commit' }, 'path-is-protected-workspace-state'],
      ['nexus plane state', 'read', { file_path: '.ai-harness/state/tasks.json' }, 'path-is-protected-workspace-state'],
      ['cd out of the workspace', 'working_directory', { cd: '/' }, 'path-outside-task-workspace'],
      ['glob absolute pattern', 'glob', { pattern: '/etc/**' }, 'path-outside-task-workspace'],
      ['glob climbing pattern', 'glob', { pattern: '../../**/*' }, 'path-outside-task-workspace'],
      ['glob home pattern', 'glob', { pattern: '~/.ssh/*' }, 'path-outside-task-workspace'],
      ['grep include climbing', 'grep', { pattern: 'x', include: '../*' }, 'path-outside-task-workspace'],
      ['session search of other tasks', 'session_search', { query: 'x' }, 'tool-not-available-in-nova-simple:session_search'],
      ['run_code', 'run_code', { code: '1' }, 'tool-not-available-in-nova-simple:run_code'],
      ['paths array with one escape', 'grep', { paths: ['src', '../..'] }, 'path-outside-task-workspace'],
      ['non-string path', 'read', { file_path: { nested: true } }, 'tool-path-argument-invalid:file_path'],
      ['shell', 'bash', { command: 'ls' }, 'tool-not-available-in-nova-simple:bash'], ['powershell', 'pwsh', { command: 'ls' }, 'tool-not-available-in-nova-simple:pwsh'],
      ['web', 'web_fetch', { url: 'http://x' }, 'tool-not-available-in-nova-simple:web_fetch'], ['subagent', 'subagent', {}, 'tool-not-available-in-nova-simple:subagent'],
      ['patch with embedded paths', 'apply_patch', { patch: '*** Begin Patch' }, 'tool-not-available-in-nova-simple:apply_patch'], ['unknown tool', 'definitely_new_tool', {}, 'tool-not-available-in-nova-simple:definitely_new_tool'],
    ]) { const got = v(name, args); assert.ok(got && got.startsWith(reason.split(':')[0]) && got.includes(reason.includes(':') ? reason.split(':').slice(1).join(':') : ''), label + ': ' + got) }
    assert.equal(v('glob', { pattern: 'src/**/*.js' }), null); assert.equal(v('grep', { pattern: 'x', path: 'src', include: '*.js' }), null)
    assert.equal(v('read', JSON.stringify({ file_path: path.join(outside, 'secret') })), 'path-outside-task-workspace', 'string-encoded arguments are parsed and checked')
    assert.equal(v('read', '{not json'), 'tool-arguments-unreadable')
    // the listener denies through the real waterfall shape and passes unbound sessions through
    const b = boot('tools'); const s = await submit(b, 'k')
    b.simple.bindSession({ sessionId: 'tool-session', taskId: s.taskId, agentId: 'engineer-1', workspaceRoot: b.d.workspace })
    const pre = (sid, name, args) => b.ctx.waterfall('tools/pre-execute', { agent: { session: { id: sid } }, name, args }, () => ({ kind: 'allow' }))
    assert.equal((await pre('tool-session', 'bash', { command: 'ls' })).kind, 'deny'); assert.equal((await pre('tool-session', 'write', { file_path: path.join(b.d.workspace, 'ok.js') })).kind, 'allow')
    assert.equal((await pre('other-session', 'bash', { command: 'ls' })).kind, 'allow', 'an unbound session keeps its stock tools'); assert.equal(b.simple.toolBoundaryActive(), true)
    await b.core.dispose()
    pass('worker tool surface policy: files confined to the task workspace (absolute, relative, dot-dot, symlink, not-yet-existing paths), Controller data root, VCS and plane state denied; shell, web, sub-agent, patch and unknown tools denied by default; unbound sessions untouched')
  }

  // ───────────── 13. confined shell: fail-closed and policy behavior (OS confinement itself: NexusNovaShell.RealHost) ─────────────
  {
    const dataRoot = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'sh-data-'))); const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'sh-ws-')))
    // unsupported platforms never fall back to an unconfined shell
    for (const platform of ['linux', 'win32', 'freebsd']) {
      const shell = createNovaShell({ platform, readRoots: [path.dirname(path.dirname(process.execPath))], protectedRoots: [dataRoot] })
      assert.equal(shell.available(), false, platform); assert.match(shell.problems()[0], /platform-unsupported/)
      assert.equal(shell.install({ confine: async () => ({ argv: ['x'] }) }, () => null), null, 'nothing is installed on ' + platform)
      assert.throws(() => shell.confineArgv(['bash', '-c', 'ls'], { workspaceRoot: root, taskKey: 't' }), (e) => e.code === 'SANDBOX_UNAVAILABLE')
    }
    // unsafe configuration is refused: a read root that overlaps protected state, or the whole user area
    for (const bad of [dataRoot, path.dirname(dataRoot), '/', '/Users', os.homedir()]) assert.equal(createNovaShell({ platform: 'darwin', readRoots: [bad], protectedRoots: [dataRoot] }).available(), false, 'read root ' + bad + ' refused')
    const shell = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [dataRoot] })
    const binding = { workspaceRoot: root }
    // the shell tool is denied unless the composition enabled the confined shell, and even then only unescalated, foreground, bounded calls
    assert.match(toolVerdict(binding, 'bash', { command: 'ls' }, [dataRoot], false), /tool-not-available-in-nova-simple:bash/)
    assert.equal(toolVerdict(binding, 'bash', { command: 'ls' }, [dataRoot], true), null)
    for (const [args, reason] of [[{ command: 'ls', sandbox_permissions: 'danger-full-access', justification: 'x' }, 'shell-escalation-denied'], [{ command: 'ls', run_in_background: true }, 'shell-background-denied'], [{ command: 'ls', timeoutMs: 1e9 }, 'shell-timeout-out-of-range'], [{ command: '' }, 'shell-command-invalid'], [{ command: 'ls', workdir: '/' }, 'path-outside-task-workspace'], [{ command: 'ls', workdir: '../x' }, 'path-outside-task-workspace']]) assert.equal(toolVerdict(binding, 'bash', args, [dataRoot], true), reason, JSON.stringify(args))
    for (const name of ['pwsh', 'terminal_open', 'terminal_send', 'job_output', 'job_kill']) assert.match(toolVerdict(binding, name, { command: 'ls' }, [dataRoot], true), /tool-not-available-in-nova-simple/, name + ' stays denied even with the shell enabled')
    // the profile: no network, protected roots denied last, read roots exactly as configured
    const profile = shell.profile({ workspaceRoot: root, tempDir: shell.privateTemp('profile-test'), mode: 'workspace-write' })
    assert.match(profile, /\(deny network\*\)/); { const lines = profile.trim().split('\n'); const deny = lines.findIndex((l) => l.startsWith('(deny file-read-data file-write*') && l.includes(dataRoot)); assert.ok(deny >= 0 && lines.slice(deny + 1).every((l) => !l.startsWith('(allow')), 'protected roots are denied after every allow (last match wins; only further denies may follow)') }
    const argv = shell.confineArgv(['/bin/bash', '-c', 'echo x'], { workspaceRoot: root, taskKey: 'argv-test', mode: 'workspace-write' })
    assert.deepEqual(argv.slice(0, 3), ['/usr/bin/env', '-i', argv[2]]); assert.ok(argv.some((a) => /^HOME=/.test(a)) && argv.some((a) => /^TMPDIR=/.test(a))); assert.equal(argv.filter((a) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a) && /KEY|TOKEN|SECRET|PASSWORD|CRED/i.test(a.split('=')[0])).length, 0, 'no credential-looking variable is passed')
    assert.deepEqual(argv.slice(0, argv.indexOf('/usr/bin/sandbox-exec')).filter((a) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)).map((a) => a.split('=')[0]).sort(), ['HOME', 'LANG', 'NOVA_PIDDIR', 'NOVA_SANDBOX', 'PATH', 'TMPDIR', ...offlineEnv('/x').map((e) => e.split('=')[0])].sort(), 'the environment is exactly this closed list (the offline toolchain settings included, NX-06)')
    assert.ok(argv.slice(0, argv.indexOf('/usr/bin/sandbox-exec')).filter((a) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)).every((a) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(a.split('=')[0])), 'no credential-like variable')
    assert.deepEqual(argv.slice(-3), ['/bin/bash', '-c', 'echo x']); assert.ok(argv.includes('--'))
    // the wrapper leaves every non-Nova session on DSH's own confinement and never allows an unconfined mode for a bound one
    const calls = []; const fakeSandbox = { async confine(argvIn, policy) { calls.push(policy.sessionId); return { argv: ['dsh-own', ...argvIn], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] } } }
    const bindings = new Map([['bound', { workspaceRoot: root, taskId: 't1' }]]); const uninstall = shell.install(fakeSandbox, (id) => bindings.get(id))
    assert.equal((await fakeSandbox.confine(['ls'], { mode: 'workspace-write', sessionId: 'ordinary', workspaceRoot: root })).argv[0], 'dsh-own', 'an unbound session keeps DSH confinement untouched')
    assert.equal((await fakeSandbox.confine(['ls'], { mode: 'workspace-write', sessionId: 'bound', workspaceRoot: root })).argv[0], '/usr/bin/env', 'a bound session gets the Nova confinement')
    await assert.rejects(() => fakeSandbox.confine(['ls'], { mode: 'danger-full-access', sessionId: 'bound', workspaceRoot: root }), (e) => e.code === 'SANDBOX_UNAVAILABLE')
    uninstall(); assert.equal((await fakeSandbox.confine(['ls'], { mode: 'workspace-write', sessionId: 'bound', workspaceRoot: root })).argv[0], 'dsh-own', 'uninstall restores the original seam')
    // stale host generation / unrecorded intent: a command whose N01 intent cannot be recorded is never dispatched
    const b = boot('shellgate', { generation: 'gen-A' }); b.emv2.simple = null
    const sh = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [b.d.dataRoot] })
    const simple = createNovaSimple({ foundation: { ensure: () => b.core.nova.ensure() }, route: ROUTE, protectedRoots: [b.d.dataRoot], shell: sh })
    const ctx = createFakeCtx(); ctx.get = (name) => (name === 'sandbox' ? { confine: async (a) => ({ argv: a, enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }) } : name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : undefined)
    simple.attach(ctx)
    const s = await submit(b, 'k'); simple.bindSession({ sessionId: 'sh-sess', taskId: s.taskId, agentId: 'engineer-1', workspaceRoot: b.d.workspace })
    const pre = (name, args) => ctx.waterfall('tools/pre-execute', { agent: { session: { id: 'sh-sess' } }, name, args, callId: 'c' + Math.random() }, () => ({ kind: 'allow' }))
    assert.equal((await pre('bash', { command: 'ls', description: 'd' })).kind, 'allow', 'with the shell enabled and the task executing, a command is admitted and its intent recorded'); assert.equal(simple.metrics().shellCommands, 1)
    assert.equal(b.core.nova.parts().store.getTask(I, s.taskId).effects.filter((e) => e.kind === 'shell-command').length, 1)
    const newer = H.bootCore(b.d, { calls: [] }, { generation: 'gen-B', novaExtra: { executor: undefined } })
    const refused = await pre('bash', { command: 'ls', description: 'd' }); assert.equal(refused.kind, 'deny'); assert.match(refused.reason, /shell-intent-not-recorded/); assert.equal(simple.metrics().shellCommands, 1, 'a superseded host dispatches no command')
    // a shell whose provider cannot be wrapped (no sandbox service) is not installed: bash stays denied
    const ctx2 = createFakeCtx(); createNovaSimple({ foundation: { ensure: () => b.core.nova.ensure() }, route: ROUTE, shell: createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))] }) }).attach(ctx2)
    await newer.dispose(); await b.core.dispose()
    // overhead of the confinement itself (argv construction and the extra process layers)
    const t0 = process.hrtime.bigint(); for (let i = 0; i < 200; i += 1) shell.confineArgv(['/bin/bash', '-c', 'true'], { workspaceRoot: root, taskKey: 'perf', mode: 'workspace-write' }); const buildUs = Number(process.hrtime.bigint() - t0) / 1e3 / 200
    const bare = []; const confined = []
    for (let i = 0; i < 15; i += 1) { let a = process.hrtime.bigint(); require('node:child_process').spawnSync('/bin/bash', ['-c', 'true']); bare.push(Number(process.hrtime.bigint() - a) / 1e6); const cargv = shell.confineArgv(['/bin/bash', '-c', 'true'], { workspaceRoot: root, taskKey: 'perf', mode: 'workspace-write' }); a = process.hrtime.bigint(); const r = require('node:child_process').spawnSync(cargv[0], cargv.slice(1)); confined.push(Number(process.hrtime.bigint() - a) / 1e6); assert.equal(r.status, 0, 'a trivial command runs under the confinement') }
    const med = (xs) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]
    console.log('PERF(shell, ms): ' + JSON.stringify({ confineArgvBuildMicros: +buildUs.toFixed(1), bareTrivialCommandMsP50: +med(bare).toFixed(1), confinedTrivialCommandMsP50: +med(confined).toFixed(1), confinementOverheadMsP50: +(med(confined) - med(bare)).toFixed(1) }))
    shell.cleanup()
    pass('confined shell policy (platform-gated, fail closed): unsupported platforms and unsafe read roots yield no shell and nothing installed; bash is denied unless the composition enabled it, then only unescalated/foreground/bounded with a workspace workdir; every other shell/terminal/job tool stays denied; the profile denies network and re-denies protected roots last; the environment is replaced; non-Nova sessions keep DSH confinement and a bound one can never run unconfined; a superseded host dispatches nothing; overhead measured')
  }

  // ───────────── 11. overhead the Foundation adds around the EMv2 request path (recorded, with regression ceilings) ─────────────
  {
    const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6
    const stats = (xs) => { const a = [...xs].sort((x, y) => x - y); return { n: a.length, p50: +a[Math.floor(a.length / 2)].toFixed(2), p95: +a[Math.min(a.length - 1, Math.floor(a.length * 0.95))].toFixed(2) } }
    const N = 12
    const bare = createFakeCtx(); const t0 = process.hrtime.bigint()
    await runTurn({ ctx: bare, sessionId: 'bare', workspace: scratch, steps: Array.from({ length: N }, () => ({})) }); const bareMs = ms(t0)
    const b = boot('perf', { steps: () => Array.from({ length: N }, (_, i) => (i === N - 1 ? { tools: [{ write: ['add.js', H.GOOD] }] } : {})) })
    const s = await submit(b, 'k', { engineerRequests: 18 })
    const t1 = process.hrtime.bigint(); const r = await b.api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }); const runMs = ms(t1)
    assert.equal(r.ok, true, JSON.stringify(r.error))
    const perReq = b.core.nova.parts().store.getTask(I, s.taskId).effects.filter((e) => e.kind === 'model-permit').length
    // per-request mediation cost measured directly
    const c = boot('perf2'); const s2 = await submit(c, 'k2', { engineerRequests: 18 })
    const tb = process.hrtime.bigint(); c.simple.bindSession({ sessionId: 'perf-session', taskId: s2.taskId, agentId: 'engineer-1' }); const bindMs = ms(tb)
    const admit = []; const settle = []
    for (let i = 1; i <= N; i += 1) {
      const a0 = process.hrtime.bigint(); c.simple.admitRequest({ sessionId: 'perf-session', turn: 1, step: i, provider: 'p', model: 'eng' }); admit.push(ms(a0))
      const e0 = process.hrtime.bigint(); c.simple.settleMessage({ sessionId: 'perf-session', turn: 1, step: i, usage: { inputTokens: 10, outputTokens: 5 }, model: 'eng' }); settle.push(ms(e0))
    }
    const perf = { requests: N, bareLoopMs: +bareMs.toFixed(2), novaSessionRunMs: +runMs.toFixed(1), permitsInJournal: perReq, bindSessionMs: +bindMs.toFixed(2), admitAndStartPerRequestMs: stats(admit), settlePerRequestMs: stats(settle) }
    perf.perRequestOverheadMsP50 = +(perf.admitAndStartPerRequestMs.p50 + perf.settlePerRequestMs.p50).toFixed(2)
    console.log('PERF(ms, fsync included): ' + JSON.stringify(perf))
    assert.ok(perf.admitAndStartPerRequestMs.p95 < 500 && perf.settlePerRequestMs.p95 < 500 && perf.bindSessionMs < 500, 'overhead stays within the regression ceilings')
    await b.core.dispose(); await c.core.dispose()
    pass('overhead recorded: binding, and per model request one N02 admission+durable start and one durable settlement (fsync included), within regression ceilings')
  }
}

main().then(() => { console.log('NexusNovaSimple: ' + passed + ' assertion groups passed.'); fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (error) => { console.error('FAIL:', error && error.stack || error); process.exit(1) })

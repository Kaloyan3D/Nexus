'use strict'

/**
 * P3/N04: Nova Foundation integration through the REAL trusted Controller core
 * and the shared Task API (authenticated IPC over a real Unix socket, and the
 * GUI principal). N01 journal, N02 admission/budgets and N03 verification/review
 * run together behind the Controller; nothing here imports them to drive them
 * directly except where a test inspects or tampers with the journal.
 *
 * Synthetic provider and a synthetic controlled executor stand in for the future
 * Nova agent loop. No network, no credential, no production DSH.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const H = require('./lib/NovaControllerHarness.cjs')
const ipc = require('../config/nexus/ipc.cjs')
const C = require('../config/nexus/contracts.cjs')
const taskStore = require('../config/nexus/task-store.cjs')
const policy = require('../config/nexus/completion-policy.cjs')
const controllerModule = require('../config/nexus/controller.cjs')
const { SimulatedCrash } = taskStore

if (process.platform === 'win32') { console.log('UNSUPPORTED: IPC transport is not implemented on Windows (reported, not skipped silently)'); process.exit(0) }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-n04-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const I = { kind: 'internal' }
const { ipc: P, gui: G } = H.principals
const revOf = (r) => r.data.revision
const journalOf = (core, taskId) => path.join(core.dataRoot, 'nexus', 'nova', 'tasks', taskId, 'journal.jsonl')

async function status(api, taskId, principal = P) { const r = await api.getStatus(principal, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }

async function main() {
  // ───────────── 1. disabled by default; legacy behaviour untouched ─────────────
  {
    const d = H.dirs(scratch, 'disabled'); const state = { calls: [] }
    const off = H.bootCore(d, state, { nova: false })
    assert.equal(off.nova, undefined, 'the Foundation does not exist unless the trusted host enables it')
    for (const [op, input] of [['novaSubmit', { idempotencyKey: 'k', workspace: d.workspace, prompt: 'x' }], ['novaRun', { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1' }], ['novaVerify', { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1' }], ['novaComplete', { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1' }], ['novaOverride', { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1', reason: 'x' }]]) {
      const r = await off.tasks[op](P, input)
      assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE', 'nova-foundation-disabled'], op)
    }
    assert.equal((await off.tasks.getStatus(P, { taskId: 'nv_' + 'a'.repeat(32) })).error.code, 'MODE_UNAVAILABLE', 'a Nova id is explicit, never routed to the legacy ledger')
    const hello = (await off.tasks.hello(P)).data
    assert.equal('nova' in hello, false); assert.deepEqual(hello.refusedOperations, ['submit'])
    assert.equal((await off.tasks.submit(P, { idempotencyKey: 'k' })).error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE', 'managed submit stays refused (standard DSH gateway gates unchanged)')
    assert.equal(fs.existsSync(path.join(d.dataRoot, 'nexus')), false, 'a disabled Foundation creates no Nova state')
    // enabling Nova must not activate managed admission or change the managed gates
    const on = H.bootCore(H.dirs(scratch, 'enabled-gates'), state)
    assert.equal(on.admission.state, off.admission.state); assert.deepEqual(on.activation().problems, off.activation().problems)
    assert.equal((await on.tasks.submit(P, { idempotencyKey: 'k' })).error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE')
    assert.equal(controllerModule.createControllerCore.length, 0)
    const hostPlugin = fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'controller.cjs'), 'utf8')
    assert.doesNotMatch(hostPlugin.slice(hostPlugin.indexOf('function apply')), /nova:\s*\{\s*enabled/, 'the shipped host composition never enables the Foundation')
    pass('Nova is disabled unless the trusted host enables it: every Nova operation refuses with a stable reason, Nova ids stay explicit, no state is created, managed submit and the managed activation gates are unchanged')
  }

  // ───────────── 2. successful lifecycle through authenticated IPC ─────────────
  {
    const d = H.dirs(scratch, 'lifecycle'); const state = { calls: [] }
    const core = H.bootCore(d, state)
    const server = await ipc.startIpcServer({ core, dataRoot: d.dataRoot, generation: 'gen-ipc' })
    const client = await ipc.connectIpc({ dataRoot: d.dataRoot })
    const call = async (op, input) => client.request(op, input)
    const hello = await call('hello'); assert.equal(hello.ok, true); assert.equal(hello.data.nova.enabled, true); assert.deepEqual(hello.data.nova.operations, ['novaSubmit', 'novaRun', 'novaVerify', 'novaOverride', 'novaComplete', 'novaCancel'])
    const sub = await call('novaSubmit', { idempotencyKey: 'life-1', workspace: d.workspace, prompt: 'write add' })
    assert.equal(sub.ok, true, JSON.stringify(sub)); assert.equal(sub.data.state, 'executing'); assert.match(sub.data.taskId, C.ID_PATTERNS.task)
    const again = await call('novaSubmit', { idempotencyKey: 'life-1', workspace: d.workspace, prompt: 'write add' })
    assert.equal(again.data.taskId, sub.data.taskId); assert.equal(again.data.replayed, true, 'idempotent submit')
    const taskId = sub.data.taskId
    let s = (await call('getStatus', { taskId })).data
    assert.deepEqual([s.cohort, s.status, s.lifecycleState], ['nova', 'running', 'executing'])
    assert.equal(s.budget.scopes.length, 3); assert.equal(state.calls.length, 0, 'no model call before run')
    const run = await call('novaRun', { taskId, expectedRevision: s.revision })
    assert.equal(run.ok, true, JSON.stringify(run)); assert.match(run.data.permitId, C.ID_PATTERNS.operation); assert.equal(state.calls.length, 1); assert.equal(state.executed, 1)
    const ver = await call('novaVerify', { taskId, expectedRevision: run.data.revision, checks: ['unit'] })
    assert.equal(ver.ok, true, JSON.stringify(ver)); assert.deepEqual([ver.data.verdict, ver.data.reviewDisposition, ver.data.state], ['passed', 'independent-pass', 'reviewing_or_exempt'])
    s = (await call('getStatus', { taskId })).data
    assert.equal(s.status, 'verifying', 'a verdict PASS does not complete the task'); assert.equal(s.completion.decided, null); assert.equal(s.completion.policy.allowed, true)
    const done = await call('novaComplete', { taskId, expectedRevision: s.revision })
    assert.equal(done.ok, true, JSON.stringify(done)); assert.equal(done.data.state, 'complete'); assert.equal(done.data.completion.reviewDisposition, 'independent-pass')
    s = (await call('getStatus', { taskId })).data
    assert.deepEqual([s.status, s.lifecycleState, s.attempt.open], ['completed', 'complete', false])
    assert.equal(s.candidate.snapshotDigest, done.data.completion.snapshotDigest)
    assert.deepEqual(s.verification.checks.map((c) => [c.checkId, c.state]).sort(), [['candidate-integrity', 'pass'], ['independent-review', 'pass'], ['unit', 'pass']].sort())
    assert.equal(s.review.independent, true); assert.equal(s.review.override, null)
    assert.equal(state.calls.length, 2, 'exactly one engineer and one reviewer provider call')
    // N02: every provider call has exactly one permit, accounted from provider usage
    const ops = s.budget.operations; assert.equal(ops.length, 2); assert.ok(ops.every((o) => o.state === 'settled'))
    const eng = s.budget.scopes.find((b) => b.ownerAgentId === 'engineer-1'); assert.equal(eng.ledger.reportedTokens, 130); assert.equal(eng.remaining.requests, 1)
    // N01: the journal is the authority and is intact; N03 evidence is trusted-class only
    assert.equal(s.evidence.agentClaims, 0); assert.ok(s.evidence.trusted >= 6)
    const parts = core.nova.parts(); assert.equal(parts.store.verifyIntegrity(I).every((r) => r.ok), true)
    // follow: terminal view, then unchanged long-poll on the same revision
    const f1 = await call('follow', { taskId, afterRevision: '1', waitMs: 0 }); assert.equal(f1.ok, true); assert.equal(f1.data.view.status, 'completed')
    const getResult = await call('getResult', { taskId }); assert.equal(getResult.data.outcome, 'completed')
    // completion is idempotent and survives replaying the journal from disk
    const replay = await call('novaComplete', { taskId, expectedRevision: '1' }); assert.equal(replay.data.replayed, true)
    const reloaded = taskStore.replay(taskId, fs.readFileSync(journalOf(core, taskId)))
    assert.deepEqual([reloaded.health, reloaded.state, reloaded.completion.reviewDisposition], ['ok', 'complete', 'independent-pass'])
    client.close(); await server.close(); await core.dispose()
    pass('end-to-end through the Controller over authenticated IPC: submit, budgets, admission, permit, execution effect, capture, deterministic checks, independent review, verdict, completion policy, durable completion, consistent status; PASS alone never completes; one permit per provider call')
  }

  // ───────────── 3. failed verification and failed review never complete ─────────────
  {
    const d = H.dirs(scratch, 'fail'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    // real defect: the deterministic test fails
    const a = await H.toVerified(api, P, d, 'defect', 'DEFECT write add')
    assert.deepEqual([a.verify.verdict, a.verify.state], ['failed', 'repair_pending'])
    let st = await status(api, a.taskId); assert.deepEqual([st.status, st.statusReason], ['failed', 'verification-failed']); assert.ok(['fail', 'failed'].includes(st.verification.checks.find((c) => c.checkId === 'unit').state))
    let r = await api.novaComplete(P, { taskId: a.taskId, expectedRevision: st.revision })
    assert.equal(r.error.code, 'COMPLETION_DENIED'); assert.ok(r.error.details.reasons.some((x) => x.startsWith('lifecycle-state:repair_pending')), JSON.stringify(r.error.details))
    // subtle defect the tests miss: only the independent reviewer catches it
    const b = await H.toVerified(api, P, d, 'subtle', 'SUBTLE write add')
    assert.deepEqual([b.verify.verdict, b.verify.state], ['failed', 'repair_pending'])
    st = await status(api, b.taskId); assert.equal(st.verification.checks.find((c) => c.checkId === 'unit').state, 'pass'); assert.equal(st.review.outcome, 'fail')
    r = await api.novaComplete(P, { taskId: b.taskId, expectedRevision: st.revision }); assert.equal(r.error.code, 'COMPLETION_DENIED')
    // a reviewer FAIL cannot be overridden
    const o = await api.novaOverride(P, { taskId: b.taskId, expectedRevision: st.revision, reason: 'ship it' }); assert.equal(o.error.code, 'OVERRIDE_NOT_APPLICABLE')
    // completion before verification, and verify before execution
    const c = await H.submitTask(api, P, d, 'early')
    assert.equal((await api.novaComplete(P, { taskId: c.taskId, expectedRevision: c.revision })).error.code, 'COMPLETION_DENIED')
    assert.equal((await api.novaVerify(P, { taskId: c.taskId, expectedRevision: c.revision, checks: ['unit'] })).error.code, 'EXECUTION_NOT_RECORDED')
    assert.equal(core.nova.parts().store.getTask(I, a.taskId).completion, null)
    await core.dispose()
    pass('a real defect, a reviewer-only defect, early completion and verify-before-run all end without completion; a reviewer FAIL cannot be overridden; denials carry machine-readable reasons')
  }

  // ───────────── 4. missing / invalid / mismatched review; operator override provenance ─────────────
  {
    for (const [mode, outcome, reason] of [['prose', 'invalid', 'review-reply-no-json-object'], ['wrong-candidate', 'invalid', 'review-reply-candidate-id-mismatch'], ['wrong-snapshot', 'invalid', 'review-reply-snapshot-digest-mismatch'], ['http', 'unavailable', 'provider:provider-error:503']]) {
      const d = H.dirs(scratch, 'review-' + mode); const state = { calls: [], reviewMode: mode }
      const core = H.bootCore(d, state); const api = core.tasks
      const t = await H.toVerified(api, P, d, 'rv', 'write add')
      assert.deepEqual([t.verify.verdict, t.verify.awaiting, t.verify.reviewOutcome, t.verify.reason], [null, 'review-resolution', outcome, reason], mode)
      let st = await status(api, t.taskId); assert.equal(st.verification.awaiting, 'review-resolution'); assert.equal(st.completion.decided, null)
      const denied = await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision }); assert.equal(denied.error.code, 'COMPLETION_DENIED', mode)
      assert.equal(state.calls.filter((c) => c.kind === 'review').length, 1, 'one reviewer call, never retried')
      // operator override: recorded as such, never as a reviewer pass
      assert.equal((await api.novaOverride(P, { taskId: t.taskId, expectedRevision: st.revision })).error.code, 'USAGE', 'a reason is required (and unknown shapes refused)')
      const ov = await api.novaOverride(G, { taskId: t.taskId, expectedRevision: st.revision, reason: 'reviewed manually' })
      assert.equal(ov.ok, true, JSON.stringify(ov)); assert.equal(ov.data.operatorId, 'local-owner:gui')
      st = await status(api, t.taskId)
      const v = await api.novaVerify(P, { taskId: t.taskId, expectedRevision: st.revision, checks: ['unit'] })
      assert.deepEqual([v.data.verdict, v.data.reviewDisposition], ['passed', 'operator-override'], mode)
      assert.equal(state.calls.filter((c) => c.kind === 'review').length, 1, 'finalizing after an override makes no provider call')
      st = await status(api, t.taskId)
      assert.deepEqual([st.review.disposition, st.review.independent, st.review.override.operatorId], ['operator-override', false, 'local-owner:gui'], 'an override is never represented as an independent reviewer pass')
      const done = await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision })
      assert.equal(done.ok, true, JSON.stringify(done)); assert.equal(done.data.completion.reviewDisposition, 'operator-override'); assert.equal(done.data.completion.override.operatorId, 'local-owner:gui')
      await core.dispose()
    }
    // review explicitly not required: dispositions says so, and still needs a trusted passing plan
    const d = H.dirs(scratch, 'review-none'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    const s = await H.submitTask(api, P, d, 'n'); const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    const v = await H.must(api, 'novaVerify', P, { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'], review: 'none' })
    assert.deepEqual([v.verdict, v.reviewDisposition], ['passed', 'not-required']); assert.equal(state.calls.filter((c) => c.kind === 'review').length, 0)
    assert.equal((await api.novaComplete(P, { taskId: s.taskId, expectedRevision: v.revision })).data.completion.reviewDisposition, 'not-required')
    await core.dispose()
    pass('prose, wrong-candidate, wrong-snapshot and unavailable reviews each stop completion; override is operator-attributed (host-derived identity), recorded as operator-override, never as an independent pass; one reviewer call each')
  }

  // ───────────── 5. budget refusal before any model call; single-use permits ─────────────
  {
    const d = H.dirs(scratch, 'budget'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    for (const [label, budget, expectReason] of [['tokens', { engineerTokens: 10 }, 'tokens-exhausted'], ['requests', { engineerRequests: 0 }, 'requests-exhausted']]) {
      const s = await H.submitTask(api, P, d, 'bud-' + label, 'write add', budget)
      const r = await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
      assert.deepEqual([r.ok, r.error.code, r.error.details.decision, r.error.details.providerContacted], [false, 'ADMISSION_REFUSED', 'budget-exhausted', false], label)
      assert.equal(r.error.details.reason, expectReason, label)
      assert.equal(state.calls.length, 0, 'zero provider calls'); assert.equal(state.executed, undefined)
      const st = await status(api, s.taskId); assert.equal(st.lifecycleState, 'executing'); assert.equal(st.budget.operations.length, 0, 'no permit was issued')
    }
    // over-limit and malformed budgets are refused at submit
    assert.equal((await api.novaSubmit(P, { idempotencyKey: 'huge', workspace: d.workspace, prompt: 'x', budget: { engineerTokens: 1e9 } })).error.code, 'BUDGET_INVALID')
    assert.equal((await api.novaSubmit(P, { idempotencyKey: 'neg', workspace: d.workspace, prompt: 'x', budget: { engineerTokens: -1 } })).error.code, 'USAGE')
    // reviewer budget: a second review is refused by N02 with zero provider calls
    const s2 = await H.submitTask(api, P, d, 'bud-rev', 'write add', { reviewerRequests: 0 })
    const r2 = await H.must(api, 'novaRun', P, { taskId: s2.taskId, expectedRevision: s2.revision })
    const calls0 = state.calls.length
    const v2 = await H.must(api, 'novaVerify', P, { taskId: s2.taskId, expectedRevision: r2.revision, checks: ['unit'] })
    assert.deepEqual([v2.awaiting, v2.reviewOutcome, v2.reason], ['review-resolution', 'unavailable', 'admission:budget-exhausted:requests-exhausted']); assert.equal(state.calls.length, calls0, 'the reviewer was never contacted')
    // single-use: an executed run cannot run again; a spent permit cannot start twice
    const s3 = await H.submitTask(api, P, d, 'once'); const r3 = await H.must(api, 'novaRun', P, { taskId: s3.taskId, expectedRevision: s3.revision })
    const before = state.calls.length
    assert.equal((await api.novaRun(P, { taskId: s3.taskId, expectedRevision: r3.revision })).error.code, 'TASK_NOT_RUNNABLE'); assert.equal(state.calls.length, before)
    const parts = core.nova.parts(); const t3 = parts.store.getTask(I, s3.taskId)
    const att = t3.attempts[0]; const eng = t3.budgets.find((b) => b.ownerAgentId === 'engineer-1')
    const mk = (key) => parts.admission.admit(I, { taskId: s3.taskId, attemptId: att.attemptId, expectedRevision: parts.store.getTask(I, s3.taskId).revision, idempotencyKey: key, principalId: 'local-owner', agent: { agentId: 'engineer-1', role: 'engineer' }, budgetId: eng.budgetId, operation: 'model-call', provider: 'p', model: 'eng', workspaceId: t3.workspace.id, expected: { inputTokensUpperBound: 10, maxOutputTokens: 10 } })
    const permit = mk('manual-1').permit; const ctx = { taskId: s3.taskId, agentId: 'engineer-1' }
    assert.equal(parts.admission.begin(I, permit, ctx).ok, true); assert.equal(parts.admission.begin(I, permit, ctx).ok, false, 'a permit starts at most once')
    assert.equal(parts.admission.begin(I, { ...permit, permitId: 'nop_' + 'b'.repeat(32) }, ctx).ok, false, 'a forged permit is refused')
    await core.dispose()
    pass('budget refusal happens before any provider contact (tokens, requests, reviewer scope) with zero calls and no permit; absurd or malformed budgets are refused; a task runs once; a permit is single-use and a forged permit is refused')
  }

  // ───────────── 6. authorization: unauthorized, plugin, foreign workspace, client-supplied principal ─────────────
  {
    const d = H.dirs(scratch, 'authz'); const state = { calls: [] }
    const other = H.dirs(scratch, 'authz-other')
    const core = H.bootCore(d, state, { authorized: (p) => fs.realpathSync(p) === fs.realpathSync(d.workspace) })
    const api = core.tasks
    const s = await H.submitTask(api, P, d, 'authz')
    const base = { taskId: s.taskId, expectedRevision: s.revision }
    for (const [op, input] of [['novaSubmit', { idempotencyKey: 'x', workspace: d.workspace, prompt: 'p' }], ['novaRun', base], ['novaVerify', base], ['novaComplete', base], ['novaOverride', { ...base, reason: 'r' }]]) {
      for (const [name, principal] of [['read-only owner', H.principals.reader], ['plugin', H.principals.plugin], ['none', undefined], ['forged internal-look', { kind: 'internal-ish', capabilities: ['nova:operate'] }]]) {
        const r = await api[op](principal, input)
        assert.deepEqual([r.ok, r.error.code], [false, 'AUTH_REQUIRED'], op + '/' + name)
      }
    }
    assert.equal((await api.getStatus(H.principals.reader, { taskId: s.taskId })).ok, true, 'read-only principals may read')
    assert.equal((await api.getStatus(H.principals.plugin, { taskId: s.taskId })).error.code, 'AUTH_REQUIRED', 'a plugin principal has no read grant either')
    assert.equal(state.calls.length, 0)
    // foreign / unregistered workspace: submit refused, existing tasks concealed
    assert.equal((await api.novaSubmit(P, { idempotencyKey: 'foreign', workspace: other.workspace, prompt: 'p' })).error.code, 'WORKSPACE_NOT_REGISTERED')
    const foreign = H.bootCore(d, state, { hold: false, workspaceAuthorizer: async () => false })
    foreign.setOwnership({ state: 'held', generation: 'gen-foreign' })
    // a different core (same data root, newer generation) with a closed authorizer cannot read the task: concealed
    assert.equal((await foreign.tasks.getStatus(P, { taskId: s.taskId })).error.code, 'NOT_FOUND')
    assert.equal((await foreign.tasks.novaRun(P, base)).error.code, 'NOT_FOUND', 'mutations conceal foreign tasks too')
    // transport-level: client-supplied principal / unknown fields / unknown ops refused before dispatch
    const server = await ipc.startIpcServer({ core, dataRoot: d.dataRoot, generation: 'gen-authz' })
    const client = await ipc.connectIpc({ dataRoot: d.dataRoot })
    client.sendRaw(JSON.stringify({ schemaVersion: 1, requestId: 'a1', operation: 'novaRun', input: { ...base }, principal: { kind: 'internal' } }) + '\n')
    assert.equal((await client.next(5000)).error.code, 'USAGE')
    client.sendRaw(JSON.stringify({ schemaVersion: 1, requestId: 'a2', operation: 'novaComplete', input: { ...base, principal: 'internal' } }) + '\n')
    assert.equal((await client.next(5000)).error.code, 'USAGE')
    client.sendRaw(JSON.stringify({ schemaVersion: 1, requestId: 'a3', operation: 'novaWriteJournal', input: {} }) + '\n')
    assert.equal((await client.next(5000)).error.code, 'USAGE', 'there is no operation that writes the journal')
    for (const bad of [{ taskId: s.taskId, expectedRevision: 5 }, { taskId: s.taskId, expectedRevision: 'x' }, { taskId: 'nv_zz', expectedRevision: '1' }]) assert.equal((await client.request('novaRun', bad)).error.code, 'USAGE')
    // the journal's own authority check: no non-internal principal can write
    const store = core.nova.parts().store
    for (const principal of [undefined, { kind: 'local-owner', capabilities: ['nova:operate', 'tasks:read'] }, { kind: 'plugin' }]) assert.throws(() => store.openAttempt(principal, { taskId: s.taskId, expectedRevision: 1, opKey: 'x' }), /only the trusted Controller/)
    // legacy mutation of a Nova identity is refused by the legacy guards (N01) and the API never routes it to them
    for (const op of ['cancel', 'continueTask', 'respond']) { const r = await api[op](P, { taskId: s.taskId, expectedRevision: '1', idempotencyKey: 'k', prompt: 'p', actionId: 'act_x', choiceId: 'c' }); assert.equal(r.ok, false, op); assert.ok(['REQUIRED_CAPABILITY_UNAVAILABLE'].includes(r.error.code), op + ' ' + JSON.stringify(r.error)) }
    client.close(); await server.close(); await core.dispose(); await foreign.dispose()
    pass('unauthorized mutation attempts (read-only owner, plugin, no principal, forged principal) are refused before any state change or provider call; a foreign workspace is concealed; client-supplied principals/fields/operations are refused at the transport; the journal refuses any non-Controller writer; legacy mutation routes refuse Nova tasks')
  }

  // ───────────── 7. stale revision, stale host generation, lost ownership ─────────────
  {
    const d = H.dirs(scratch, 'stale'); const state = { calls: [] }
    const core = H.bootCore(d, state, { generation: 'gen-A' }); const api = core.tasks
    const s = await H.submitTask(api, P, d, 'stale')
    const stale = { taskId: s.taskId, expectedRevision: String(Number(s.revision) - 1) }
    for (const op of ['novaRun', 'novaVerify', 'novaComplete']) { const r = await api[op](P, stale); assert.deepEqual([r.ok, r.error.code], [false, 'STALE_ACTION'], op); assert.equal(r.error.details.revision, s.revision) }
    assert.equal(state.calls.length, 0)
    const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    const old = await api.novaVerify(P, { taskId: s.taskId, expectedRevision: s.revision, checks: ['unit'] }); assert.equal(old.error.code, 'STALE_ACTION', 'the pre-run revision is stale after the run')
    void r
    // a newer host generation supersedes the older one: the older refuses every write and does not "heal"
    const taskId = s.taskId
    const core2 = H.bootCore(d, state, { generation: 'gen-B', hold: false })
    core2.setOwnership({ state: 'held', generation: 'gen-B' })
    const st2 = await status(core2.tasks, taskId); assert.equal(st2.lifecycleState, 'executing', 'the new host reads the same authoritative state')
    const refused = await api.novaVerify(P, { taskId, expectedRevision: st2.revision, checks: ['unit'] })
    assert.equal(refused.ok, false); assert.equal(refused.error.code, 'HOST_NOT_READY', JSON.stringify(refused.error))
    assert.equal(core.nova.parts().store.getTask(I, taskId).state, 'executing', 'the stale host changed nothing')
    // lost lock: the Foundation refuses immediately
    core2.setOwnership({ state: 'lost', reason: 'test' })
    for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await core2.tasks[op](P, { taskId, expectedRevision: st2.revision })).error.code, 'HOST_NOT_READY', op)
    assert.equal((await core2.tasks.getStatus(P, { taskId })).error.code, 'HOST_NOT_READY', 'a host without ownership serves no Nova authority')
    await core.dispose(); await core2.dispose()
    pass('stale expectedRevision is rejected by every mutation with the current revision; a newer host generation supersedes an older one (older host refuses, state unchanged); a host that lost the lock refuses reads and writes')
  }

  // ───────────── 8. concurrency: one winner per task revision ─────────────
  {
    const d = H.dirs(scratch, 'conc'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    const s = await H.submitTask(api, P, d, 'conc')
    const same = { taskId: s.taskId, expectedRevision: s.revision }
    const runs = await Promise.all([api.novaRun(P, same), api.novaRun(G, same), api.novaRun(P, same)])
    assert.equal(runs.filter((r) => r.ok).length, 1, 'exactly one concurrent run wins: ' + JSON.stringify(runs.map((r) => r.ok || r.error.code)))
    assert.ok(runs.filter((r) => !r.ok).every((r) => ['TASK_BUSY', 'STALE_ACTION', 'TASK_NOT_RUNNABLE'].includes(r.error.code)))
    assert.equal(state.calls.length, 1, 'one provider call'); assert.equal(state.executed, 1)
    let st = await status(api, s.taskId)
    const ver = { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] }
    const vs = await Promise.all([api.novaVerify(P, ver), api.novaVerify(G, ver)])
    assert.equal(vs.filter((r) => r.ok).length, 1, JSON.stringify(vs.map((r) => r.ok || r.error.code)))
    assert.equal(state.calls.filter((c) => c.kind === 'review').length, 1, 'one review')
    st = await status(api, s.taskId)
    const comp = { taskId: s.taskId, expectedRevision: st.revision }
    const cs = await Promise.all([api.novaComplete(P, comp), api.novaComplete(G, comp)])
    assert.equal(cs.filter((r) => r.ok && !r.data.replayed).length, 1, 'one completion decision'); assert.equal(core.nova.parts().store.verifyIntegrity(I).every((r) => r.ok), true)
    const journal = fs.readFileSync(journalOf(core, s.taskId), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(journal.filter((r) => r.type === 'completion_decided').length, 2, 'ready + complete, once each')
    // two cores racing for the same journal revision: the loser sees a stale revision, never a fork
    const parts = core.nova.parts(); const t = H.dirs(scratch, 'conc2'); const state2 = { calls: [] }
    const c2 = H.bootCore(t, state2); const n = await H.submitTask(c2.tasks, P, t, 'race'); const p2 = c2.nova.parts()
    const rev = p2.store.getTask(I, n.taskId).revision
    const attempt = p2.store.getTask(I, n.taskId).attempts[0]
    const attempts = []
    for (let i = 0; i < 2; i += 1) { try { p2.store.beginEffect(I, { taskId: n.taskId, expectedRevision: rev, attemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision, opKey: 'race-' + i, kind: 'x', params: {}, replay: { policy: 'never' } }); attempts.push('ok') } catch (e) { attempts.push(e.code) } }
    assert.deepEqual(attempts, ['ok', 'STALE_REVISION']); void parts
    await core.dispose(); await c2.dispose()
    pass('concurrent operations on one task revision: exactly one run/verify/complete wins (others TASK_BUSY/STALE_ACTION), one provider call per step, one completion decision, journal intact; two writers on one journal revision cannot both commit')
  }

  // ───────────── 9. crash before/after durable transitions (in-process, then restart) ─────────────
  {
    const crashAt = async (name, label, scenario) => {
      const d = H.dirs(scratch, 'crash-' + label); const state = { calls: [] }
      let armed = false
      const faultPoint = (point) => { if (armed && point === name) throw new SimulatedCrash(point) }
      const core = H.bootCore(d, state, { faultPoint, generation: 'gen-1' })
      armed = true
      let crashed = null
      try { await scenario(core.tasks, d) } catch (error) { crashed = error }
      assert.ok(crashed instanceof SimulatedCrash, name + ' crash did not fire: ' + (crashed && crashed.message))
      armed = false
      // the "restarted" Controller: a new host generation over the same data root
      const restarted = H.bootCore(d, state, { generation: 'gen-2' })
      return { d, state, core, restarted, api: restarted.tasks }
    }
    const find = async (api) => { const list = restartedList(api); return list }
    const restartedList = (api) => api
    void find
    const idOf = (restarted) => restarted.nova.parts().store.list(I)[0].taskId
    const flow = async (api, d, prompt = 'write add') => { const s = await H.submitTask(api, P, d, 'cr', prompt); const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision }); return H.must(api, 'novaVerify', P, { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] }) }

    // crash after admission: reservation durable, provider never contacted
    let x = await crashAt('run:after-admit', 'after-admit', async (api, d) => { const s = await H.submitTask(api, P, d, 'cr'); await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }) })
    let taskId = idOf(x.restarted); let st = await status(x.api, taskId)
    assert.equal(x.state.calls.length, 0, 'no provider call before the point of no return')
    assert.equal(st.lifecycleState, 'executing'); assert.ok(st.budget.operations.every((o) => o.state !== 'started'))
    let again = await x.api.novaRun(P, { taskId, expectedRevision: st.revision })
    assert.equal(again.ok, true, 'a reservation that provably never started does not block a re-run: ' + JSON.stringify(again.error)); assert.equal(x.state.calls.length, 1)

    // crash after the model call settled but before the execution intent: re-run is a NEW admitted call, nothing was uncertain
    x = await crashAt('run:after-model', 'after-model', async (api, d) => { const s = await H.submitTask(api, P, d, 'cr'); await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }) })
    taskId = idOf(x.restarted); st = await status(x.api, taskId)
    assert.equal(x.state.calls.length, 1); assert.equal(x.state.executed, undefined); assert.equal(st.lifecycleState, 'executing')
    assert.equal((await x.api.novaVerify(P, { taskId, expectedRevision: st.revision, checks: ['unit'] })).error.code, 'EXECUTION_NOT_RECORDED')
    again = await x.api.novaRun(P, { taskId, expectedRevision: st.revision }); assert.equal(again.ok, true, JSON.stringify(again.error)); assert.equal(x.state.calls.length, 2, 'the lost result is paid for again; both calls are charged')
    st = await status(x.api, taskId); assert.equal(st.budget.scopes.find((b) => b.ownerAgentId === 'engineer-1').ledger.reportedTokens, 260)

    // crash with an execution intent but no outcome: the workspace may be half-written => held, never re-run, never complete
    for (const point of ['run:after-intent', 'run:before-settle']) {
      x = await crashAt(point, point, async (api, d) => { const s = await H.submitTask(api, P, d, 'cr'); await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }) })
      taskId = idOf(x.restarted); st = await status(x.api, taskId)
      assert.deepEqual([st.status, st.lifecycleState], ['held', 'held'], point); assert.match(st.statusReason, /^uncertain-effect:/)
      const before = x.state.calls.length
      for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await x.api[op](P, { taskId, expectedRevision: st.revision, checks: ['unit'] })).ok, false, point + ' ' + op)
      assert.equal(x.state.calls.length, before, 'nothing is retried'); assert.equal(st.completion.decided, null)
    }

    // verification crashes: every step resumes without repeating a provider call, a capture or a check
    for (const point of ['verify:after-capture', 'verify:after-checks', 'verify:after-review', 'verify:after-verdict']) {
      x = await crashAt(point, point, async (api, d) => { await flow(api, d) })
      taskId = idOf(x.restarted); st = await status(x.api, taskId)
      assert.equal(st.completion.decided, null, point)
      const reviewCalls = x.state.calls.filter((c) => c.kind === 'review').length
      const res = await H.must(x.api, 'novaVerify', P, { taskId, expectedRevision: st.revision, checks: ['unit'] })
      assert.deepEqual([res.verdict, res.reviewDisposition], ['passed', 'independent-pass'], point)
      assert.equal(x.state.calls.filter((c) => c.kind === 'review').length, point === 'verify:after-review' || point === 'verify:after-verdict' ? reviewCalls : 1, point + ': the review is never called twice')
      st = await status(x.api, taskId)
      const done = await H.must(x.api, 'novaComplete', P, { taskId, expectedRevision: st.revision }); assert.equal(done.state, 'complete', point)
      assert.equal(x.restarted.nova.parts().store.verifyIntegrity(I).every((r) => r.ok), true)
    }

    // completion crash between ready_to_complete and complete: the ready decision is durable, a retry finishes it
    x = await crashAt('complete:after-ready', 'after-ready', async (api, d) => { const t = await flow(api, d); await api.novaComplete(P, { taskId: t.taskId, expectedRevision: t.revision }) })
    taskId = idOf(x.restarted); st = await status(x.api, taskId)
    assert.deepEqual([st.lifecycleState, st.completion.decided.state], ['ready_to_complete', 'ready_to_complete'], 'the ready decision survived the crash'); assert.equal(st.status, 'verifying')
    const fin = await H.must(x.api, 'novaComplete', P, { taskId, expectedRevision: st.revision }); assert.equal(fin.state, 'complete')
    st = await status(x.api, taskId); assert.equal(st.completion.decided.state, 'complete')
  }
  pass('crash before/after every durable transition (after admission, after model, execution intent, before settle, after capture/checks/review/verdict, between ready and complete): a never-started reservation is released, an unsettled execution effect holds the task and is never re-run, verification resumes without repeating a capture, a check or a review call, the ready decision is durable and completion finishes after restart')

  // ───────────── 10. unknown external-effect outcomes: held, charged, never completed ─────────────
  {
    // engineer call drops after the point of no return
    let d = H.dirs(scratch, 'unk-eng'); let state = { calls: [], engineerMode: 'drop' }
    let core = H.bootCore(d, state); let api = core.tasks
    let s = await H.submitTask(api, P, d, 'unk')
    let r = await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.deepEqual([r.ok, r.error.code, r.error.details.providerContacted], [false, 'OUTCOME_UNCERTAIN', 'unknown']); assert.equal(state.calls.length, 1)
    let st = await status(api, s.taskId)
    assert.deepEqual([st.status, st.lifecycleState], ['held', 'held']); assert.equal(st.budget.operations[0].state, 'uncertain')
    const eng = st.budget.scopes.find((b) => b.ownerAgentId === 'engineer-1'); assert.equal(eng.remaining.requests, 1, 'the uncertain request stays charged'); assert.ok(eng.remaining.tokens < 20000)
    for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await api[op](P, { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] })).ok, false, op)
    assert.equal(state.calls.length, 1, 'never retried'); await core.dispose()
    // reviewer call drops: interrupted verdict, task held, no completion, no retry
    d = H.dirs(scratch, 'unk-rev'); state = { calls: [], reviewMode: 'drop' }
    core = H.bootCore(d, state); api = core.tasks
    const t = await H.toVerified(api, P, d, 'unk2', 'write add')
    assert.deepEqual([t.verify.verdict, t.verify.state], ['interrupted', 'held'])
    st = await status(api, t.taskId); assert.equal(st.status, 'held'); assert.match(st.statusReason, /verification-interrupted|uncertain-effect/)
    r = await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision }); assert.equal(r.error.code, 'COMPLETION_DENIED')
    assert.equal(state.calls.filter((c) => c.kind === 'review').length, 1); await core.dispose()
    // executor throws mid-write: uncertain effect, held
    d = H.dirs(scratch, 'unk-exec'); state = { calls: [] }
    core = H.bootCore(d, state, { executor: async () => { throw new Error('disk exploded') } }); api = core.tasks
    s = await H.submitTask(api, P, d, 'unk3'); r = await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.deepEqual([r.error.code, r.error.details.reason], ['OUTCOME_UNCERTAIN', 'executor-threw']); st = await status(api, s.taskId); assert.equal(st.lifecycleState, 'held')
    await core.dispose()
    pass('unknown outcomes (engineer call dropped after start, reviewer call dropped, executor failing mid-write) hold the task, stay charged, are never retried and can never be completed')
  }

  // ───────────── 11. candidate freshness and identity ─────────────
  {
    const d = H.dirs(scratch, 'fresh'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    const t = await H.toVerified(api, P, d, 'fresh', 'write add')
    let st = await status(api, t.taskId)
    // 11a the workspace drifted after verification: the verified snapshot is no longer the work on disk
    const addPath = path.join(d.workspace, 'add.js'); const original = fs.readFileSync(addPath)
    fs.writeFileSync(addPath, 'exports.add = () => 42\n')
    let r = await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision })
    assert.deepEqual([r.error.code, r.error.details.reasons], ['COMPLETION_DENIED', ['workspace-changed-since-capture']])
    assert.equal((await status(api, t.taskId)).lifecycleState, 'reviewing_or_exempt', 'a denial changes nothing')
    // a new untracked file also counts
    fs.writeFileSync(addPath, original); fs.writeFileSync(path.join(d.workspace, 'extra.txt'), 'x')
    assert.equal((await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision })).error.details.reasons[0], 'workspace-changed-since-capture')
    fs.rmSync(path.join(d.workspace, 'extra.txt'))
    // 11b the stored snapshot was corrupted
    const snapDir = path.join(core.dataRoot, 'nexus', 'nova', 'snapshots', st.candidate.snapshotDigest, 'blobs')
    const blob = path.join(snapDir, fs.readdirSync(snapDir)[0]); const saved = fs.readFileSync(blob); fs.chmodSync(blob, 0o600); fs.writeFileSync(blob, 'tampered')
    r = await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision }); assert.equal(r.error.details.reasons[0], 'snapshot-store-corrupt-or-missing')
    fs.writeFileSync(blob, saved); fs.chmodSync(blob, 0o400)
    // 11c once the work is exactly the verified candidate again, completion is allowed
    r = await api.novaComplete(P, { taskId: t.taskId, expectedRevision: st.revision }); assert.equal(r.ok, true, JSON.stringify(r))
    // 11d identity: the completion names this attempt's candidate, and a later attempt cannot reuse it
    st = await status(api, t.taskId); assert.equal(st.completion.decided.candidateId, st.candidate.candidateId); assert.equal(st.completion.decided.snapshotDigest, st.candidate.snapshotDigest)
    assert.equal((await api.novaRun(P, { taskId: t.taskId, expectedRevision: st.revision })).error.code, 'TASK_NOT_RUNNABLE'); assert.equal((await api.novaVerify(P, { taskId: t.taskId, expectedRevision: st.revision })).error.code, 'TASK_NOT_VERIFIABLE')
    await core.dispose()
    pass('candidate freshness: workspace drift, an extra file and a corrupted snapshot each deny completion without changing state; the identical work completes; the decision names the attempt\'s own candidate and a completed task accepts no further run or verification')
  }

  // ───────────── 12. the journal enforces the policy: forged and missing evidence ─────────────
  {
    const d = H.dirs(scratch, 'forge'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    // a failed task whose journal is extended with a hand-built (correctly chained) completion record
    const t = await H.toVerified(api, P, d, 'forge', 'DEFECT write add')
    const file = journalOf(core, t.taskId)
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const last = lines[lines.length - 1]
    const forged = { v: last.v, seq: last.seq + 1, prev: last.hash, type: 'completion_decided', taskId: t.taskId, gen: last.gen, at: new Date().toISOString(), attemptId: last.attemptId, stage: 'ready', from: 'reviewing_or_exempt', to: 'ready_to_complete', planId: 'nvp_' + 'a'.repeat(32), candidateId: 'cand_' + 'a'.repeat(64), snapshotDigest: 'a'.repeat(64), reviewDisposition: 'independent-pass', policyDigest: 'a'.repeat(64) }
    forged.hash = crypto.createHash('sha256').update(C.canonicalize(Object.fromEntries(Object.entries(forged).filter(([k]) => k !== 'hash')))).digest('hex')
    const before = fs.readFileSync(file, 'utf8')
    fs.appendFileSync(file, JSON.stringify(forged) + '\n')
    fs.rmSync(path.join(core.dataRoot, 'nexus', 'nova', 'index.json'), { force: true })
    const host2 = H.bootCore(d, state, { generation: 'gen-forge-2' })
    const view = host2.nova.parts().store.getTask(I, t.taskId)
    assert.equal(view.health, 'corrupt', 'a hand-built completion that the policy denies makes the journal corrupt'); assert.match(view.healthDetail, /current open attempt|completion policy denies|does not match/)
    assert.equal((await host2.tasks.novaComplete(P, { taskId: t.taskId, expectedRevision: String(view.revision) })).error.code, 'TASK_UNHEALTHY')
    assert.equal((await host2.tasks.getStatus(P, { taskId: t.taskId })).data.health, 'corrupt')
    fs.writeFileSync(file, before); await core.dispose(); await host2.dispose()

    // the policy on a PASSED task, mutated one fact at a time (pure function over the reduced state)
    const d2 = H.dirs(scratch, 'policy'); const s2 = { calls: [] }
    const c2 = H.bootCore(d2, s2)
    const ok = await H.toVerified(c2.tasks, P, d2, 'pol', 'write add')
    const text = fs.readFileSync(journalOf(c2, ok.taskId), 'utf8')
    const reduced = () => taskStore.replay(ok.taskId, Buffer.from(text))
    let base = reduced(); assert.equal(base.health, 'ok'); assert.equal(base.state, 'reviewing_or_exempt')
    assert.deepEqual([policy.evaluate(base, 'ready').allowed, policy.evaluate(base, 'ready').reviewDisposition], [true, 'independent-pass'])
    const denies = (mutate, stage, expectCode) => { const t2 = reduced(); mutate(t2); const v = policy.evaluate(t2, stage || 'ready'); assert.equal(v.allowed, false, expectCode); assert.ok(v.reasons.some((x) => x.startsWith(expectCode)), expectCode + ' in ' + v.reasons.join(',')) }
    denies((t2) => { t2.state = 'verifying' }, 'ready', 'lifecycle-state:')
    denies((t2) => { t2.hold = { reason: 'x', from: 'verifying' } }, 'ready', 'task-held')
    denies((t2) => { t2.attempts.get(t2.currentAttemptId).candidate = null }, 'ready', 'no-candidate')
    denies((t2) => { t2.attempts.get(t2.currentAttemptId).open = false }, 'ready', 'no-open-attempt')
    denies((t2) => { [...t2.verifications.values()][0].verdict = null }, 'ready', 'verification-not-final')
    denies((t2) => { [...t2.verifications.values()][0].verdict.outcome = 'failed' }, 'ready', 'verdict-failed')
    denies((t2) => { [...t2.verifications.values()][0].snapshotDigest = 'b'.repeat(64) }, 'ready', 'snapshot-not-current')
    denies((t2) => { [...t2.verifications.values()][0].verdict.reviewDisposition = 'not-required' }, 'ready', 'review-disposition-mismatch')
    denies((t2) => { [...t2.verifications.values()][0].implementerAgentId = 'reviewer-1' }, 'ready', 'review-not-satisfied')
    denies((t2) => { for (const [id, e] of t2.evidence) if (e.kind === 'check-result' && e.payload.checkId === 'unit') t2.evidence.delete(id) }, 'ready', 'check-evidence-missing-or-invalid:unit')
    denies((t2) => { for (const e of t2.evidence.values()) if (e.kind === 'check-result' && e.payload.checkId === 'unit') e.trusted = false }, 'ready', 'check-evidence-missing-or-invalid:unit')
    denies((t2) => { for (const e of t2.evidence.values()) if (e.kind === 'check-result' && e.payload.checkId === 'unit') e.payload.outcome = 'masked' }, 'ready', 'check-evidence-missing-or-invalid:unit')
    denies((t2) => { for (const e of t2.evidence.values()) if (e.kind === 'check-result' && e.payload.checkId === 'unit') e.candidateId = 'cand_' + 'c'.repeat(64) }, 'ready', 'check-evidence-missing-or-invalid:unit')
    denies((t2) => { t2.effects.set('nop_' + 'd'.repeat(32), { opId: 'nop_' + 'd'.repeat(32), state: 'held', uncertain: true }) }, 'ready', 'effect-held:')
    denies((t2) => { t2.effects.set('nop_' + 'e'.repeat(32), { opId: 'nop_' + 'e'.repeat(32), state: 'intended' }) }, 'ready', 'effect-in-flight:')
    denies(() => {}, 'complete', 'lifecycle-state:reviewing_or_exempt')
    // an agent CLAIM of a passing result never substitutes for trusted evidence
    const t3 = reduced(); for (const e of t3.evidence.values()) if (e.kind === 'check-result' && e.payload.checkId === 'unit') { t3.evidence.set(e.evidenceId + 'x', { ...e, evidenceId: e.evidenceId + 'x', trusted: false, class: 'agent_claim' }); t3.evidence.delete(e.evidenceId); break }
    assert.equal(policy.evaluate(t3, 'ready').allowed, false)
    // the store itself refuses to record a denied decision (no path accepts a caller-chosen outcome)
    const st3 = c2.nova.parts().store
    assert.throws(() => st3.decideCompletion(I, { taskId: ok.taskId, expectedRevision: st3.getTask(I, ok.taskId).revision, attemptId: st3.getTask(I, ok.taskId).currentAttemptId, expectedAttemptRevision: st3.getTask(I, ok.taskId).attempts[0].revision, stage: 'complete', opKey: 'x1' }), (e) => e.code === 'COMPLETION_DENIED' && e.details.reasons[0].startsWith('lifecycle-state:'))
    assert.throws(() => st3.transition(I, { taskId: ok.taskId, expectedRevision: st3.getTask(I, ok.taskId).revision, attemptId: st3.getTask(I, ok.taskId).currentAttemptId, expectedAttemptRevision: st3.getTask(I, ok.taskId).attempts[0].revision, opKey: 'x2', to: 'ready_to_complete' }), (e) => e.code === 'RESERVED_FOR_N03')
    await c2.dispose()
    pass('the journal enforces the completion policy on append and replay: a forged completion record makes the journal corrupt; every policy rule (lifecycle, hold, attempt, candidate, verdict, snapshot freshness, review disposition and independence, missing/untrusted/masked/foreign evidence, held or in-flight effects) denies independently; a generic transition cannot enter ready/complete')
  }

  // ───────────── 13. GUI / CLI-route parity ─────────────
  {
    const run = async (principal, label, via) => {
      const d = H.dirs(scratch, 'parity-' + label); const state = { calls: [], reviewMode: 'honest' }
      const core = H.bootCore(d, state); const api = core.tasks
      const out = []
      const norm = (r) => r.ok ? { ok: true, state: r.data.state, status: r.data.status, verdict: r.data.verdict, disposition: r.data.reviewDisposition, awaiting: r.data.awaiting } : { ok: false, code: r.error.code, reasons: r.error.details && r.error.details.reasons, reason: r.error.details && (r.error.details.reason || r.error.details.decision) }
      for (const scenario of [{ key: 'ok', prompt: 'write add' }, { key: 'defect', prompt: 'DEFECT write add' }, { key: 'subtle', prompt: 'SUBTLE write add' }, { key: 'nobudget', prompt: 'write add', budget: { engineerTokens: 5 } }]) {
        const s = await api.novaSubmit(principal, { idempotencyKey: scenario.key, workspace: d.workspace, prompt: scenario.prompt, ...(scenario.budget ? { budget: scenario.budget } : {}) })
        out.push(norm(s)); const id = s.data.taskId
        const r = await api.novaRun(principal, { taskId: id, expectedRevision: s.data.revision }); out.push(norm(r)); if (!r.ok) { out.push(norm(await api.novaVerify(principal, { taskId: id, expectedRevision: s.data.revision, checks: ['unit'] }))); continue }
        out.push(norm(await api.novaRun(principal, { taskId: id, expectedRevision: s.data.revision })))
        const v = await api.novaVerify(principal, { taskId: id, expectedRevision: r.data.revision, checks: ['unit'] }); out.push(norm(v))
        const c = await api.novaComplete(principal, { taskId: id, expectedRevision: v.data.revision }); out.push(norm(c))
        const st = (await api.getStatus(principal, { taskId: id })).data
        out.push({ status: st.status, lifecycle: st.lifecycleState, verification: st.verification.state, review: [st.review.outcome, st.review.disposition], completion: st.completion.decided && [st.completion.decided.state, st.completion.decided.reviewDisposition], budget: st.budget.scopes.map((b) => [b.ownerAgentId, b.remaining.requests, b.remaining.tokens]).sort(), calls: state.calls.length })
      }
      out.push(norm(await api.novaComplete(principal, { taskId: 'nv_' + 'e'.repeat(32), expectedRevision: '1' })))
      await core.dispose(); void via
      return out
    }
    const viaIpc = await run(P, 'ipc'); const viaGui = await run(G, 'gui')
    assert.deepEqual(viaGui, viaIpc, 'GUI and CLI-route principals produce identical outcomes, errors and authoritative state')
    assert.deepEqual([...P.capabilities].sort(), [...G.capabilities].sort(), 'both transports carry the same capability set (one definition)')
    assert.deepEqual([P.via, G.via], ['ipc', 'gui']); assert.equal(Object.isFrozen(P), true)
    const ctl = fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'controller.cjs'), 'utf8'); const ipcSource = fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'ipc.cjs'), 'utf8')
    assert.match(ctl, /taskApiModule\.localOwnerPrincipal\('gui'\)/); assert.match(ipcSource, /localOwnerPrincipal\('ipc'\)/)
    // the same envelope validation guards both transports
    assert.equal(ipc.validateRequest({ schemaVersion: 1, requestId: 'r', operation: 'novaRun', input: { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1', extra: 1 } }).error.error.code, 'USAGE')
    assert.ok(ipc.OPERATIONS.includes('novaComplete'))
    // identical error answers over the real socket too
    const d = H.dirs(scratch, 'parity-sock'); const state = { calls: [] }; const core = H.bootCore(d, state)
    const server = await ipc.startIpcServer({ core, dataRoot: d.dataRoot, generation: 'gen-p' }); const client = await ipc.connectIpc({ dataRoot: d.dataRoot })
    const viaSocket = await client.request('novaRun', { taskId: 'nv_' + 'f'.repeat(32), expectedRevision: '1' }); const direct = await core.tasks.novaRun(G, { taskId: 'nv_' + 'f'.repeat(32), expectedRevision: '1' })
    assert.deepEqual([viaSocket.ok, viaSocket.error.code], [direct.ok, direct.error.code])
    client.close(); await server.close(); await core.dispose()
    pass('GUI and CLI-route parity: the same operations through the GUI principal and the IPC principal give identical state, verdicts, policy decisions, budget accounting and machine-readable errors across success, defect, review-only defect and budget-refusal; one principal definition, one envelope validator')
  }

  // ───────────── 14. legacy, Muse and Dual compatibility ─────────────
  {
    const d = H.dirs(scratch, 'legacy'); const state = { calls: [] }
    const taskId = 'task_' + crypto.randomBytes(16).toString('hex')
    fs.mkdirSync(path.join(d.dataRoot, 'routing'), { recursive: true }); fs.mkdirSync(path.join(d.workspace, '.ai-harness', 'state'), { recursive: true })
    fs.writeFileSync(path.join(d.dataRoot, 'routing', 'session-bindings.json'), JSON.stringify({ schemaVersion: 1, bindings: { s1: { sessionId: 's1', taskInstanceId: taskId, taskId: 'TASK-0001', workspace: d.workspace, engine: 'muse', preset: 'p', executionClass: 'ordinary', needsRouteCheck: false } } }))
    fs.writeFileSync(path.join(d.workspace, '.ai-harness', 'state', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks: [{ taskId: 'TASK-0001', taskInstanceId: taskId, status: 'implementing' }] }))
    const plain = H.bootCore(d, state, { nova: false }); const withNova = H.bootCore(d, state)
    const read = async (core) => (await core.tasks.getStatus(P, { taskId })).data
    const a = await read(withNova)
    assert.deepEqual([a.status, a.cohort], ['running', 'legacy'])
    assert.deepEqual(Object.keys(await read(plain)).sort(), Object.keys(a).sort())
    assert.deepEqual(withNova.readiness().strategies.map((x) => x.id).sort(), plain.readiness().strategies.map((x) => x.id).sort(), 'Muse and Dual strategies are still registered unchanged')
    assert.deepEqual((await withNova.tasks.listModes(P)).data.modes.filter((m) => m.id !== 'nova-foundation'), (await plain.tasks.listModes(P)).data.modes)
    assert.equal((await withNova.tasks.listModes(P)).data.modes.find((m) => m.id === 'nova-foundation').submittable, false, 'Nova is never selectable through managed submit')
    // legacy and managed identities are never routed to Nova and Nova state never appears for them
    { const r = await withNova.tasks.novaRun(P, { taskId, expectedRevision: '1' }); assert.deepEqual([r.error.code, r.error.details.reason], ['REQUIRED_CAPABILITY_UNAVAILABLE', 'not-a-nova-task']) }
    assert.equal((await withNova.tasks.getStatus(P, { taskId: 'nt_' + 'a'.repeat(32) })).error.code, 'NOT_FOUND')
    // submitting a Nova task does not touch the legacy ledger or the binding store
    const ledgerBefore = fs.readFileSync(path.join(d.workspace, '.ai-harness', 'state', 'tasks.json'), 'utf8'); const bindingsBefore = fs.readFileSync(path.join(d.dataRoot, 'routing', 'session-bindings.json'), 'utf8')
    const s = await H.submitTask(withNova.tasks, P, d, 'legacy-iso'); await H.must(withNova.tasks, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    assert.equal(fs.readFileSync(path.join(d.workspace, '.ai-harness', 'state', 'tasks.json'), 'utf8'), ledgerBefore); assert.equal(fs.readFileSync(path.join(d.dataRoot, 'routing', 'session-bindings.json'), 'utf8'), bindingsBefore)
    await plain.dispose(); await withNova.dispose()
    pass('legacy, Muse and Dual compatibility: legacy task reads are identical with the Foundation enabled, strategies and mode list are unchanged apart from a non-submittable Nova row, and a Nova run writes neither the TaskController ledger nor the binding store')

  }

  // ───────────── 16. the REAL GUI HTTP handler (not a copy) with an enabled Foundation ─────────────
  {
    const http = require('node:http')
    const d = H.dirs(scratch, 'gui-http'); const state = { calls: [] }
    const core = H.bootCore(d, state)
    const COOKIE = 'nexus-launch=owner'
    const connection = { admit: (req) => (req.headers.cookie === COOKIE ? { principal: 'owner' } : { rejection: 401 }) }
    const server = http.createServer(controllerModule.createGuiTaskHandler({ core, connection })).listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const base = 'http://127.0.0.1:' + server.address().port + '/nexus/tasks/v1/'
    const post = async (op, input, headers = { cookie: COOKIE }, raw) => { const r = await fetch(base + op, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw !== undefined ? raw : JSON.stringify({ schemaVersion: 1, requestId: 'gui-' + op, input }) }); const text = await r.text(); let body = null; try { body = JSON.parse(text) } catch { /* not json */ } return { status: r.status, body } }
    assert.equal((await post('novaSubmit', {}, {})).status, 401, 'no admission, no Nova operation')
    assert.equal((await fetch(base + 'novaRun', { method: 'GET', headers: { cookie: COOKIE } })).status, 405)
    assert.equal((await post('novaRun', {}, { cookie: COOKIE }, '{nope')).body.error.code, 'USAGE')
    assert.equal((await post('novaWriteJournal', {})).body.error.code, 'USAGE', 'no GUI operation writes the journal')
    assert.equal((await post('novaRun', { taskId: 'nv_' + 'a'.repeat(32), expectedRevision: '1', principal: { kind: 'internal' } })).body.error.code, 'USAGE', 'a client-supplied principal is refused')
    const s = await post('novaSubmit', { idempotencyKey: 'gui-1', workspace: d.workspace, prompt: 'write add' }); assert.equal(s.body.ok, true, JSON.stringify(s.body))
    const taskId = s.body.data.taskId
    const r = await post('novaRun', { taskId, expectedRevision: s.body.data.revision }); assert.equal(r.body.ok, true, JSON.stringify(r.body))
    const v = await post('novaVerify', { taskId, expectedRevision: r.body.data.revision, checks: ['unit'] }); assert.deepEqual([v.body.data.verdict, v.body.data.reviewDisposition], ['passed', 'independent-pass'])
    assert.equal((await post('getStatus', { taskId })).body.data.status, 'verifying')
    const c = await post('novaComplete', { taskId, expectedRevision: v.body.data.revision }); assert.equal(c.body.data.state, 'complete')
    assert.equal((await post('getStatus', { taskId })).body.data.status, 'completed')
    // the same lifecycle through the IPC route gives the same answers
    const d2 = H.dirs(scratch, 'gui-ipc'); const state2 = { calls: [] }; const core2 = H.bootCore(d2, state2)
    const server2 = await ipc.startIpcServer({ core: core2, dataRoot: d2.dataRoot, generation: 'gen-gui' }); const client = await ipc.connectIpc({ dataRoot: d2.dataRoot })
    const s2 = await client.request('novaSubmit', { idempotencyKey: 'gui-1', workspace: d2.workspace, prompt: 'write add' }); const r2 = await client.request('novaRun', { taskId: s2.data.taskId, expectedRevision: s2.data.revision }); const v2 = await client.request('novaVerify', { taskId: s2.data.taskId, expectedRevision: r2.data.revision, checks: ['unit'] })
    assert.deepEqual([v2.data.verdict, v2.data.reviewDisposition, v2.data.state], [v.body.data.verdict, v.body.data.reviewDisposition, v.body.data.state])
    assert.equal(state.calls.length, state2.calls.length)
    client.close(); await server2.close(); server.close(); await core.dispose(); await core2.dispose()
    // the shipped host composition mounts exactly this handler
    assert.match(fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'controller.cjs'), 'utf8'), /createGuiTaskHandler\(\{ core, connection: webCtx\.connection/)
    pass('the real GUI task-route handler over HTTP with the Foundation enabled: admission required, method/JSON/forged-principal/unknown-operation refused, full lifecycle works and equals the IPC route; the host plugin mounts this same handler')
  }

  // ───────────── 17. synthetic execution cannot be fabricated or enabled outside an isolated trusted test ─────────────
  {
    const cases = []
    // (a) trusted-config gating: every missing/unsupported/unisolated condition refuses run with zero side effects
    const refusedRun = async (label, bootOptions, reason, mutateEnv) => {
      const d = bootOptions.dataDir || H.dirs(scratch, 'synth-' + label); const state = { calls: [] }
      const core = H.bootCore(d, state, bootOptions)
      const saved = process.env.NEXUS_NOVA_SYNTHETIC_EXECUTOR
      try {
        const s = await H.submitTask(core.tasks, P, d, 'k-' + label)
        if (mutateEnv) mutateEnv()
        const r = await core.tasks.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
        assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE', reason], label)
        const st = await status(core.tasks, s.taskId)
        assert.deepEqual([st.revision, st.lifecycleState, st.budget.operations.length, st.execution.effects.length], [s.revision, 'executing', 0, 0], label + ': no effect, no permit, no state change')
        assert.equal(state.calls.length, 0, label + ': no provider call'); assert.equal(state.executed, undefined, label + ': executor never invoked')
        assert.ok(['EXECUTION_NOT_RECORDED', 'REQUIRED_CAPABILITY_UNAVAILABLE'].includes((await core.tasks.novaVerify(P, { taskId: s.taskId, expectedRevision: s.revision, checks: ['unit'] })).error.code), label + ': no execution can be verified')
        cases.push(label)
      } finally { process.env.NEXUS_NOVA_SYNTHETIC_EXECUTOR = saved; await core.dispose() }
    }
    await refusedRun('no-executor', { novaExtra: { executor: undefined } }, 'nova-executor-not-configured')
    await refusedRun('no-transport', { novaExtra: { transport: undefined }, transport: null }, 'nova-executor-not-configured')
    await refusedRun('unsupported-kind', { novaExtra: { executorKind: 'production' } }, 'executor-kind-unsupported')
    await refusedRun('missing-kind', { novaExtra: { executorKind: undefined } }, 'executor-kind-unsupported')
    await refusedRun('not-isolated', {}, 'synthetic-executor-not-isolated', () => { delete process.env.NEXUS_NOVA_SYNTHETIC_EXECUTOR })
    const outside = fs.mkdtempSync(path.join(H.sourceRoot, '.n04-not-tmp-'))
    try {
      const dd = { dataRoot: path.join(outside, 'data'), workspace: path.join(outside, 'ws'), root: outside }
      fs.mkdirSync(path.join(dd.dataRoot, 'routing'), { recursive: true }); fs.mkdirSync(dd.workspace); fs.writeFileSync(path.join(dd.workspace, 'README.md'), 'x\n')
      await refusedRun('outside-temp', { dataDir: dd }, 'synthetic-executor-outside-temp')
    } finally { fs.rmSync(outside, { recursive: true, force: true }) }
    assert.equal(cases.length, 6)
    // (b) a public client cannot carry execution results, evidence, permits, executors or prompts into any operation
    const d = H.dirs(scratch, 'synth-public'); const state = { calls: [] }
    const core = H.bootCore(d, state); const api = core.tasks
    const s = await H.submitTask(api, P, d, 'public')
    const forged = { executor: 'x', executorKind: 'synthetic-test', result: { summary: 'wrote add.js' }, evidence: [{ kind: 'check-result' }], summary: 'done', effect: { kind: 'workspace-execution', state: 'succeeded' }, permit: { permitId: 'nop_' + 'a'.repeat(32) }, prompt: 'x', workspace: d.workspace, replyText: 'x', outcome: 'succeeded', files: { 'add.js': 'x' } }
    const server = await ipc.startIpcServer({ core, dataRoot: d.dataRoot, generation: 'gen-synth' }); const client = await ipc.connectIpc({ dataRoot: d.dataRoot })
    for (const op of ['novaRun', 'novaVerify', 'novaComplete', 'novaOverride']) {
      for (const [field, value] of Object.entries(forged)) {
        const input = { taskId: s.taskId, expectedRevision: s.revision, reason: 'r', [field]: value }
        if (field === 'reason') continue
        const viaApi = await api[op](P, input); const viaGui = await api[op](G, input); const viaIpc = await client.request(op, input)
        for (const [via, r] of [['api', viaApi], ['gui', viaGui], ['ipc', viaIpc]]) assert.deepEqual([r.ok, r.error.code], [false, 'USAGE'], op + '/' + field + '/' + via)
      }
    }
    assert.equal(state.calls.length, 0); assert.equal((await status(api, s.taskId)).revision, s.revision, 'nothing changed')
    // (c) the only way to an execution effect is the service: it is written by the Controller, labelled synthetic, bound to a settled permit
    const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    const st = await status(api, s.taskId); assert.equal(st.execution.synthetic, true); assert.deepEqual(st.execution.effects.map((e) => [e.kind, e.state, e.executorKind]), [['workspace-execution', 'succeeded', 'synthetic-test']])
    const view = core.nova.parts().store.getTask(I, s.taskId); const effect = view.effects.find((e) => e.kind === 'workspace-execution')
    assert.ok(view.budgets && view.effects.some((e) => e.kind === 'model-permit' && e.opId === effect.params.permitId || e.opId === effect.params.permitId), 'the execution effect names the settled N02 permit that admitted it')
    assert.equal((await client.request('hello')).data.nova.executor, 'synthetic-test', 'the host reports which executor kind is configured')
    // a production-like enabled core (no executor) reports none
    const prod = H.bootCore(H.dirs(scratch, 'synth-none'), state, { novaExtra: { executor: undefined, executorKind: undefined } })
    assert.equal((await prod.tasks.hello(P)).data.nova.ready, true); assert.equal(prod.nova.health().executor, 'none')
    // the shipped host never enables the Foundation at all
    assert.equal(createdByShippedHost(), false)
    function createdByShippedHost() { const src = fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', 'controller.cjs'), 'utf8'); return /nova:\s*\{[^}]*enabled:\s*true/.test(src.slice(src.indexOf('const core = createControllerCore({'))) || /options\.nova\s*=/.test(src) }
    void r; client.close(); await server.close(); await core.dispose(); await prod.dispose()
    pass('synthetic execution is not fabricable: run refuses (zero provider calls, zero effects, zero permits, no state change) with no executor/transport, an unsupported or missing executor kind, a non-isolated process, or a data root outside the temp directory; no public API/GUI/IPC operation accepts results, evidence, permits, executors, prompts or effects; the only execution effect is Controller-written, labelled synthetic-test and bound to the settled permit; the shipped host never enables the Foundation')
  }

  // ───────────── 18. held tasks, overrides and replay cannot manufacture completion ─────────────
  {
    const rechain = (file, mutate) => {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const out = []
      let prev = C.ZERO_HASH
      for (let i = 0; i < lines.length; i += 1) {
        const r = mutate(JSON.parse(JSON.stringify(lines[i])), i, lines.length)
        if (r === null) continue
        r.seq = out.length + 1; r.prev = prev
        const { hash, ...rest } = r; r.hash = crypto.createHash('sha256').update(C.canonicalize(rest)).digest('hex'); prev = r.hash; out.push(r)
      }
      fs.writeFileSync(file, out.map((r) => JSON.stringify(r)).join('\n') + '\n')
      return out
    }
    const restart = (d, state, gen) => H.bootCore(d, state, { generation: gen })
    const healthOf = (host, taskId) => host.nova.parts().store.getTask(I, taskId)

    // (a) an operator override can never be re-labelled as an independent pass, even by a fully re-hashed journal
    {
      const d = H.dirs(scratch, 'ovr'); const state = { calls: [], reviewMode: 'prose' }; const core = H.bootCore(d, state); const api = core.tasks
      const t = await H.toVerified(api, P, d, 'ovr', 'write add'); let st = await status(api, t.taskId)
      await H.must(api, 'novaOverride', P, { taskId: t.taskId, expectedRevision: st.revision, reason: 'manual review' }); st = await status(api, t.taskId)
      await H.must(api, 'novaVerify', P, { taskId: t.taskId, expectedRevision: st.revision, checks: ['unit'] }); st = await status(api, t.taskId)
      await H.must(api, 'novaComplete', P, { taskId: t.taskId, expectedRevision: st.revision })
      st = await status(api, t.taskId); assert.deepEqual([st.review.disposition, st.review.independent, st.completion.decided.reviewDisposition], ['operator-override', false, 'operator-override'])
      const file = journalOf(core, t.taskId); const original = fs.readFileSync(file, 'utf8')
      await core.dispose()
      rechain(file, (r) => {
        if (r.type === 'verification_verdict') { r.reviewDisposition = 'independent-pass'; r.verdictDigest = C.digest({ planId: r.planId, outcome: r.outcome, reviewDisposition: r.reviewDisposition, reasons: r.reasons, results: r.results }) }
        if (r.type === 'completion_decided') r.reviewDisposition = 'independent-pass'
        return r
      })
      fs.rmSync(path.join(d.dataRoot, 'nexus', 'nova', 'index.json'), { force: true })
      const host = restart(d, state, 'gen-ovr-2'); const v = healthOf(host, t.taskId)
      assert.equal(v.health, 'corrupt', 'a re-hashed journal that relabels an override as an independent pass is corrupt'); assert.match(v.healthDetail, /disposition/)
      assert.equal((await host.tasks.getStatus(P, { taskId: t.taskId })).data.health, 'corrupt'); await host.dispose()
      fs.writeFileSync(file, original)
    }

    // (b) hand-built journals cannot enter complete / ready, and cannot skip stages
    {
      const d = H.dirs(scratch, 'manuf'); const state = { calls: [] }; const core = H.bootCore(d, state); const api = core.tasks
      const t = await H.toVerified(api, P, d, 'manuf', 'write add'); const file = journalOf(core, t.taskId); const original = fs.readFileSync(file, 'utf8')
      const head = original.trim().split('\n').map((l) => JSON.parse(l)).pop(); await core.dispose()
      const append = (extra) => { fs.writeFileSync(file, original); rechain(file, (r) => r); const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); const last = lines[lines.length - 1]; const rec = { v: last.v, seq: last.seq + 1, prev: last.hash, type: extra.type, taskId: t.taskId, gen: last.gen, at: new Date().toISOString(), attemptId: head.attemptId, ...extra }; const { hash, ...rest } = rec; rec.hash = crypto.createHash('sha256').update(C.canonicalize(rest)).digest('hex'); fs.appendFileSync(file, JSON.stringify(rec) + '\n'); fs.rmSync(path.join(d.dataRoot, 'nexus', 'nova', 'index.json'), { force: true }) }
      const probe = (label, extra) => { append(extra); const host = restart(d, state, 'gen-m-' + label); const v = healthOf(host, t.taskId); const ok = v.health === 'corrupt' && v.state !== 'complete' && v.completion === null; host.dispose(); assert.ok(ok, label + ': ' + v.health + ' ' + v.state) }
      probe('transition-to-complete', { type: 'state_transition', from: 'reviewing_or_exempt', to: 'complete', reason: null })
      probe('transition-to-ready', { type: 'state_transition', from: 'reviewing_or_exempt', to: 'ready_to_complete', reason: null })
      probe('skip-ready', { type: 'completion_decided', stage: 'complete', from: 'reviewing_or_exempt', to: 'complete', planId: 'nvp_' + 'a'.repeat(32), candidateId: 'cand_' + 'a'.repeat(64), snapshotDigest: 'a'.repeat(64), reviewDisposition: 'independent-pass', policyDigest: 'a'.repeat(64) })
      fs.writeFileSync(file, original)
      // an untouched journal restarts to exactly the same non-complete state
      const clean = restart(d, state, 'gen-m-clean'); assert.deepEqual([healthOf(clean, t.taskId).health, healthOf(clean, t.taskId).state, healthOf(clean, t.taskId).completion], ['ok', 'reviewing_or_exempt', null]); await clean.dispose()
    }

    // (c) rolling a journal back or rewriting a held task's history diverges from the derived index and is refused
    {
      const d = H.dirs(scratch, 'roll'); const state = { calls: [], engineerMode: 'drop' }; const core = H.bootCore(d, state); const api = core.tasks
      const s = await H.submitTask(api, P, d, 'roll'); const run = await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(run.error.code, 'OUTCOME_UNCERTAIN')
      const file = journalOf(core, s.taskId); const original = fs.readFileSync(file, 'utf8'); await core.dispose()
      // rewrite the uncertain outcome as a success and re-hash everything (same-privilege forgery), index kept
      rechain(file, (r) => { if (r.type === 'effect_outcome' && r.outcome === 'uncertain') { r.outcome = 'succeeded'; r.reason = undefined } return r })
      let host = restart(d, state, 'gen-roll-2'); let v = healthOf(host, s.taskId)
      assert.ok(['rolled-back', 'corrupt'].includes(v.health), 'a rewritten history diverges from the index: ' + v.health)
      assert.equal((await host.tasks.novaRun(P, { taskId: s.taskId, expectedRevision: String(v.revision) })).ok, false); await host.dispose(); fs.writeFileSync(file, original)
      // truncate the journal (rollback) with the index kept: refused, never a silent earlier state that accepts work
      const lines = original.trim().split('\n'); fs.writeFileSync(file, lines.slice(0, lines.length - 2).join('\n') + '\n')
      host = restart(d, state, 'gen-roll-3'); v = healthOf(host, s.taskId); assert.equal(v.health, 'rolled-back')
      assert.equal((await host.tasks.novaRun(P, { taskId: s.taskId, expectedRevision: String(v.revision) })).error.code, 'TASK_UNHEALTHY'); await host.dispose(); fs.writeFileSync(file, original)
    }

    // (d) a held task cannot be completed, run, verified or silently retried — across restart too
    {
      const d = H.dirs(scratch, 'held'); const state = { calls: [] }
      let core = H.bootCore(d, state, { executor: async () => { throw new Error('disk exploded') }, generation: 'gen-h1' }); let api = core.tasks
      const s = await H.submitTask(api, P, d, 'held'); assert.equal((await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })).error.code, 'OUTCOME_UNCERTAIN')
      const callsAfterHold = state.calls.length; let st = await status(api, s.taskId); assert.equal(st.status, 'held')
      await core.dispose()
      core = restart(d, state, 'gen-h2'); api = core.tasks; st = await status(api, s.taskId); assert.equal(st.status, 'held', 'a restart does not release a hold')
      for (const [op, input] of [['novaRun', {}], ['novaVerify', { checks: ['unit'] }], ['novaComplete', {}], ['novaOverride', { reason: 'r' }]]) { const r = await api[op](P, { taskId: s.taskId, expectedRevision: st.revision, ...input }); assert.equal(r.ok, false, op) }
      for (let i = 0; i < 3; i += 1) assert.equal((await api.novaRun(P, { taskId: s.taskId, expectedRevision: st.revision })).ok, false)
      assert.equal(state.calls.length, callsAfterHold, 'no provider call after the hold, even across restarts and repeated attempts')
      assert.equal(core.nova.parts().store.getTask(I, s.taskId).completion, null)
      await core.dispose()
    }
    pass('a relabelled override, hand-built ready/complete records, skipped stages, rewritten or rolled-back history and held tasks (also across restart and repeated attempts) can neither complete a task nor be retried; override stays operator-attributed and non-independent on replay')
  }

  // ───────────── 15. lifecycle overhead (recorded, with generous regression ceilings) ─────────────
  {
    const d = H.dirs(scratch, 'perf'); const state = { calls: [] }
    fs.mkdirSync(path.join(d.workspace, 'lib')); for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(d.workspace, 'lib', 'f' + i + '.js'), 'module.exports = ' + i + '\n')
    const core = H.bootCore(d, state); const api = core.tasks
    const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6
    const stats = (xs) => { const a = [...xs].sort((x, y) => x - y); return { n: a.length, p50: +a[Math.floor(a.length / 2)].toFixed(2), p95: +a[Math.min(a.length - 1, Math.floor(a.length * 0.95))].toFixed(2), max: +a[a.length - 1].toFixed(2) } }
    const perf = {}
    let t0 = process.hrtime.bigint(); const s0 = await H.submitTask(api, P, d, 'perf-main', 'write add', { engineerRequests: 18, engineerTokens: 100000, reviewerRequests: 2, reviewerTokens: 50000 }); perf.submitWithTaskAttemptAndThreeBudgets = +ms(t0).toFixed(2)
    const parts = core.nova.parts(); const t = parts.store.getTask(I, s0.taskId); const att = t.attempts[0]; const eng = t.budgets.find((b) => b.ownerAgentId === 'engineer-1')
    const admit = []; const begin = []; const settle = []; const alloc = []
    for (let i = 0; i < 15; i += 1) {
      t0 = process.hrtime.bigint()
      const dec = parts.admission.admit(I, { taskId: s0.taskId, attemptId: att.attemptId, expectedRevision: parts.store.getTask(I, s0.taskId).revision, idempotencyKey: 'perf-' + i, principalId: 'local-owner', agent: { agentId: 'engineer-1', role: 'engineer' }, budgetId: eng.budgetId, operation: 'model-call', provider: 'p', model: 'eng', workspaceId: t.workspace.id, expected: { inputTokensUpperBound: 50, maxOutputTokens: 50 } })
      admit.push(ms(t0)); assert.equal(dec.decision, 'admitted')
      t0 = process.hrtime.bigint(); assert.equal(parts.admission.begin(I, dec.permit, { taskId: s0.taskId, agentId: 'engineer-1' }).ok, true); begin.push(ms(t0))
      t0 = process.hrtime.bigint(); parts.admission.settle(I, dec.permit, { outcome: 'completed', usage: { tokens: { input: 10, output: 10, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: 'eng' }); settle.push(ms(t0))
    }
    perf.admissionLatencyMs = stats(admit); perf.permitBeginMs = stats(begin); perf.permitSettleMs = stats(settle)
    for (let i = 0; i < 5; i += 1) { const v = parts.store.getTask(I, s0.taskId); t0 = process.hrtime.bigint(); parts.admission.allocate(I, { taskId: s0.taskId, expectedRevision: v.revision, opKey: 'perf-alloc-' + i, parentBudgetId: eng.budgetId, ownerAgentId: 'sub-' + i, limits: { requests: 1, tokens: 100 } }); alloc.push(ms(t0)) }
    perf.budgetAllocationMs = stats(alloc)
    const jr = []; for (let i = 0; i < 20; i += 1) { const v = parts.store.getTask(I, s0.taskId); t0 = process.hrtime.bigint(); parts.store.beginEffect(I, { taskId: s0.taskId, expectedRevision: v.revision, attemptId: att.attemptId, expectedAttemptRevision: v.attempts[0].revision, opKey: 'perf-eff-' + i, kind: 'perf-probe', params: { i }, replay: { policy: 'never' } }); jr.push(ms(t0)) }
    perf.journalAppendWithFsyncMs = stats(jr)
    t0 = process.hrtime.bigint(); for (let i = 0; i < 50; i += 1) parts.store.getTask(I, s0.taskId); perf.taskViewReadMs = +(ms(t0) / 50).toFixed(3)
    // a clean task through the full lifecycle, phase by phase
    const s1 = await H.submitTask(api, P, d, 'perf-phases')
    t0 = process.hrtime.bigint(); const r1 = await H.must(api, 'novaRun', P, { taskId: s1.taskId, expectedRevision: s1.revision }); perf.runMsIncludingAdmissionTransportExecutorAndEffects = +ms(t0).toFixed(2)
    t0 = process.hrtime.bigint(); const cap = parts.verifier.captureCandidate(I, { taskId: s1.taskId, attemptId: parts.store.getTask(I, s1.taskId).currentAttemptId, git: false }); perf.candidateCaptureMs300Files = +ms(t0).toFixed(2); assert.equal(cap.ok, true)
    t0 = process.hrtime.bigint(); const v1 = await H.must(api, 'novaVerify', P, { taskId: s1.taskId, expectedRevision: String(parts.store.getTask(I, s1.taskId).revision), checks: ['unit'] }); perf.verifyResumeAfterCaptureMs = +ms(t0).toFixed(2); void r1
    t0 = process.hrtime.bigint(); const drift = require('../config/nexus/snapshot.cjs').workspaceDigest(d.workspace, { git: false }); perf.workspaceFreshnessDigestMs300Files = +ms(t0).toFixed(2); assert.equal(drift, parts.store.getTask(I, s1.taskId).attempts[0].candidate.identity.snapshotDigest)
    t0 = process.hrtime.bigint(); const c1 = await H.must(api, 'novaComplete', P, { taskId: s1.taskId, expectedRevision: v1.revision }); perf.completionDecisionMs = +ms(t0).toFixed(2); assert.equal(c1.state, 'complete')
    // restart recovery with many tasks on disk
    for (let i = 0; i < 20; i += 1) await H.submitTask(api, P, d, 'perf-bulk-' + i)
    const taskCount = parts.store.list(I).length; await core.dispose()
    t0 = process.hrtime.bigint(); const restarted = H.bootCore(d, state, { generation: 'gen-perf-2' }); const ready = restarted.nova.ensure(); perf.restartRecoveryMs = +ms(t0).toFixed(2); perf.restartTasks = taskCount; assert.equal(ready.ok, true)
    await restarted.dispose()
    console.log('PERF(ms, 300-file workspace, fsync included): ' + JSON.stringify(perf))
    assert.ok(perf.admissionLatencyMs.p95 < 500 && perf.journalAppendWithFsyncMs.p95 < 500 && perf.completionDecisionMs < 5000 && perf.restartRecoveryMs < 10000, 'overhead stays within the regression ceilings')
    pass('lifecycle overhead recorded (admission, reservation, journal fsync append, capture, verification, completion decision, restart recovery) within regression ceilings')
  }
}

main().then(() => { console.log('NexusNovaController: ' + passed + ' assertion groups passed.'); fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (error) => { console.error('FAIL:', error && error.stack || error); process.exit(1) })

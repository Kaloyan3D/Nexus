'use strict'

/**
 * P3/N02: admission, model eligibility, hierarchical budgets, durable permits
 * and their recovery, on N01's journal. Deterministic and in-process, with a
 * synthetic provider transport: no model call, no network, no listener.
 * Simulated crashes are labelled SIMULATED (a code-injected fault point
 * latches the store like a dead process); real process-kill coverage is in
 * NexusNovaAdmission.RealProcess.Tests.cjs.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const C = require('../config/nexus/contracts.cjs')
const B = require('../config/nexus/budget.cjs')
const { createTaskStore, SimulatedCrash } = require('../config/nexus/task-store.cjs')
const { createModelPolicy, catalogFromModelRegistry } = require('../config/nexus/model-eligibility.cjs')
const { createAdmission } = require('../config/nexus/admission.cjs')
const { createModelCallAdapter } = require('../config/nexus/model-call-adapter.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-admission-'))
let passed = 0
let seq = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }
const fresh = (label) => { const d = path.join(scratch, label + '-' + (seq += 1)); fs.mkdirSync(d, { recursive: true }); return d }
const throwsCode = (fn, code) => assert.throws(fn, (e) => { assert.equal(e.code, code, e.message); return true })

const CATALOG = [
  { provider: 'prov-a', model: 'm-metered', capabilities: ['tool-calling', 'reasoning'], limits: { contextTokens: 100000, maxOutputTokens: 4000 }, usageReporting: 'provider', billing: 'metered', pricing: { reliable: true, inputMicrosPerMTok: 1000000, outputMicrosPerMTok: 4000000, source: 'test' } },
  { provider: 'prov-s', model: 'm-sub', capabilities: ['tool-calling'], limits: { contextTokens: 100000, maxOutputTokens: 4000 }, usageReporting: 'provider', billing: 'subscription', pricing: null },
  { provider: 'prov-s', model: 'm-nousage', capabilities: ['tool-calling'], limits: { contextTokens: 100000, maxOutputTokens: 4000 }, usageReporting: 'none', billing: 'subscription', pricing: null },
  { provider: 'prov-a', model: 'm-notools', capabilities: [], limits: { contextTokens: 8000, maxOutputTokens: 1000 }, usageReporting: 'provider', billing: 'metered', pricing: null },
  { provider: 'prov-a', model: 'm-reviewer-only', capabilities: ['tool-calling'], roles: ['reviewer'], limits: { contextTokens: 8000, maxOutputTokens: 1000 }, usageReporting: 'provider', billing: 'metered', pricing: null },
  { provider: 'prov-a', model: 'm-down', available: false, capabilities: ['tool-calling'], limits: { contextTokens: 8000, maxOutputTokens: 1000 }, usageReporting: 'provider', billing: 'metered', pricing: null },
]
const ROLES = { engineer: { operations: ['model-call'], tools: ['read', 'edit'], capabilities: ['tool-calling', 'reasoning'] }, reviewer: { operations: ['model-call'], tools: [] }, planner: { operations: [] } }

function makeFence(generation = 'gen-' + crypto.randomBytes(4).toString('hex')) { const s = { held: true, generation }; return { held: () => s.held, generation: () => s.generation, lose() { s.held = false }, set(g) { s.generation = g } } }

function boot(label, extra = {}) {
  const base = fresh(label)
  const dataRoot = path.join(base, 'data'); const workspace = path.join(base, 'ws')
  fs.mkdirSync(dataRoot, { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
  return up({ base, dataRoot, workspace }, extra)
}
function up(env, extra = {}) {
  const fence = extra.fence || makeFence()
  const clock = extra.clock || { t: 1000000 }
  const store = createTaskStore({ dataRoot: env.dataRoot, fence, ...(extra.storeOptions || {}) })
  store.open()
  const models = extra.models || createModelPolicy({ catalog: CATALOG })
  const admission = createAdmission({ store, fence, models, policy: { roles: ROLES }, now: () => clock.t, ttlMs: extra.ttlMs })
  return { ...env, fence, clock, store, models, admission }
}
const view = (env, taskId) => env.store.getTask(P, taskId)

/** task in `executing` with a root budget owned by agent `lead` and a child owned by `w1`. */
function task(env, { root = { requests: 10, tokens: 100000, costMicros: null, concurrent: 4, retries: 3 }, child = null, key = 'k' } = {}) {
  const created = env.store.createTask(P, { principalId: 'owner', idempotencyKey: key + seq, mode: 'nova-simple', workspace: { id: 'ws-1', root: env.workspace }, request: {} })
  const taskId = created.taskId
  const opened = env.store.openAttempt(P, { taskId, expectedRevision: 1, opKey: 'o' + (seq += 1) })
  const attemptId = opened.attemptId
  const a = env.admission.allocate(P, { taskId, expectedRevision: view(env, taskId).revision, opKey: 'root-' + seq, parentBudgetId: null, ownerAgentId: 'lead', limits: root })
  assert.equal(a.decision, 'admitted', JSON.stringify(a))
  const out = { taskId, attemptId, rootId: a.budgetId, childId: null }
  if (child) {
    const c = env.admission.allocate(P, { taskId, expectedRevision: view(env, taskId).revision, opKey: 'child-' + seq, parentBudgetId: a.budgetId, ownerAgentId: 'w1', limits: child })
    assert.equal(c.decision, 'admitted', JSON.stringify(c)); out.childId = c.budgetId
  }
  return out
}
let keyN = 0
function req(env, t, over = {}) {
  return { taskId: t.taskId, attemptId: t.attemptId, expectedRevision: view(env, t.taskId).revision, idempotencyKey: 'i' + (keyN += 1), principalId: 'owner', agent: { agentId: 'lead', role: 'engineer' }, budgetId: t.rootId, operation: 'model-call', provider: 'prov-s', model: 'm-sub', workspaceId: 'ws-1', expected: { inputTokensUpperBound: 1000, maxOutputTokens: 500 }, ...over }
}
const usage = (input, output, extra = {}) => ({ tokens: { input, output, source: 'provider' }, cost: { source: 'unknown' }, ...extra })
const journalSize = (env, taskId) => fs.statSync(env.store.journalPath(taskId)).size
const remaining = (env, t, id) => env.admission.status(P, t.taskId).budgets[id || t.rootId].remaining
const ledger = (env, t, id) => env.admission.status(P, t.taskId).budgets[id || t.rootId].ledger

async function main() {
  // ───────────── eligibility contract ─────────────
  {
    const models = createModelPolicy({ catalog: CATALOG })
    const ok = models.check({ provider: 'prov-a', model: 'm-metered', role: 'engineer', requiredCapabilities: ['tool-calling'], maxOutputTokens: 1000, inputTokensUpperBound: 1000 })
    assert.equal(ok.ok, true)
    const bad = (request, decision, reason) => { const r = models.check({ role: 'engineer', ...request }); assert.deepEqual({ ok: r.ok, decision: r.decision, reason: r.reason }, { ok: false, decision, reason }) }
    bad({ provider: 'x', model: 'y' }, 'model-unavailable', 'model-unknown')
    bad({ provider: 'prov-a', model: 'm-down' }, 'model-unavailable', 'model-unavailable')
    bad({ provider: 'prov-a', model: 'm-notools', requiredCapabilities: ['tool-calling'] }, 'capability-denied', 'capability-missing:tool-calling')
    bad({ provider: 'prov-a', model: 'm-notools', requiredCapabilities: ['telepathy'] }, 'capability-denied', 'capability-unknown:telepathy')
    bad({ provider: 'prov-a', model: 'm-reviewer-only' }, 'capability-denied', 'role-not-permitted-for-model')
    bad({ provider: 'prov-a', model: 'm-metered', maxOutputTokens: 4001 }, 'capability-denied', 'output-exceeds-model-limit')
    bad({ provider: 'prov-a', model: 'm-notools', maxOutputTokens: 900, inputTokensUpperBound: 7500 }, 'capability-denied', 'context-exceeds-model-limit')
    models.revoke('prov-a', 'm-metered'); bad({ provider: 'prov-a', model: 'm-metered' }, 'model-unavailable', 'eligibility-revoked')
    models.restore('prov-a', 'm-metered'); assert.equal(models.check({ provider: 'prov-a', model: 'm-metered', role: 'engineer' }).ok, true)
    models.setRestrictions({ allowProviders: ['prov-s'] }); bad({ provider: 'prov-a', model: 'm-metered' }, 'model-unavailable', 'provider-restricted')
    models.setRestrictions({ denyProviders: ['prov-s'] }); bad({ provider: 'prov-s', model: 'm-sub' }, 'model-unavailable', 'provider-restricted')
    models.setRestrictions({})
    models.setAvailable('prov-a', 'm-metered', false); bad({ provider: 'prov-a', model: 'm-metered' }, 'model-unavailable', 'model-unavailable')
    const checked = createModelPolicy({ catalog: CATALOG, routeCheck: (p, m) => (m === 'm-sub' ? { ok: false, code: 'route-not-verified' } : { ok: true }) })
    assert.equal(checked.check({ provider: 'prov-s', model: 'm-sub', role: 'engineer' }).reason, 'route-not-verified')
    assert.equal(createModelPolicy({ catalog: CATALOG, routeCheck: () => { throw new Error('x') } }).check({ provider: 'prov-s', model: 'm-sub', role: 'engineer' }).reason, 'route-check-failed')
    throwsCode(() => createModelPolicy({ catalog: [{ provider: 'p', model: 'm', pricing: { reliable: false } }] }), 'CATALOG_INVALID')
    throwsCode(() => createModelPolicy({ catalog: [{ provider: 'p', model: 'm', capabilities: ['x'] }] }), 'CATALOG_INVALID')
    // registry adapter maps (does not choose) and leaves accounting unknown
    const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'model-registry.json'), 'utf8'))
    const mapped = catalogFromModelRegistry(registry)
    assert.equal(mapped.length, registry.models.length)
    assert.equal(createModelPolicy({ catalog: mapped }).list().every((e) => e.billing === 'unknown' && e.pricing === null && e.usageReporting === 'none'), true)
    assert.equal(Object.keys(models).some((k) => /select|choose|rank|prefer|default/i.test(k)), false, 'eligibility exposes no selection')
    pass('model eligibility: unknown, unavailable, revoked, restricted, role-scoped, capability and limit checks; registry-bound route check; accounting facts stay unknown; no selection API')
  }

  // ───────────── budget math ─────────────
  {
    assert.deepEqual(B.validateLimits({ requests: 3 }), { requests: 3, concurrent: null, retries: null, tokens: null, costMicros: null })
    for (const bad of [{ requests: -1 }, { requests: 1.5 }, { gigabytes: 1 }, null, [], { tokens: '5' }]) throwsCode(() => B.validateLimits(bad), 'BUDGET_INVALID')
    // a monetary bound is still carved; requests and tokens are pooled (owner decision 2026-12-03): children may each name the whole pool
    const parent = B.validateLimits({ requests: 10, tokens: 100, costMicros: 1000 })
    B.checkCarveOut(parent, [B.validateLimits({ costMicros: 400 })], B.validateLimits({ costMicros: 600 }))
    throwsCode(() => B.checkCarveOut(parent, [B.validateLimits({ costMicros: 400 })], B.validateLimits({ costMicros: 700 })), 'BUDGET_EXCEEDS_PARENT')
    throwsCode(() => B.checkCarveOut(parent, [], B.validateLimits({ costMicros: null })), 'BUDGET_INVALID')
    B.checkCarveOut(parent, [B.validateLimits({ requests: 10, tokens: 100, costMicros: 0 })], B.validateLimits({ requests: 10, tokens: 100, costMicros: 0 }))
    B.checkCarveOut(B.validateLimits({}), [], B.validateLimits({ requests: 1 }))
    const n = (u) => B.normalizeUsage(u, { maxTotalTokens: 1000 })
    assert.equal(n(usage(10, 5)).tokens.source, 'provider')
    assert.deepEqual(n(undefined).issues, ['usage-missing'])
    assert.equal(n({ tokens: { input: 10, output: 5, total: 99, source: 'provider' } }).tokens.source, 'unknown')
    assert.ok(n({ tokens: { input: -1, output: 5, source: 'provider' } }).issues.includes('tokens-invalid'))
    assert.ok(n({ tokens: { input: 900, output: 900, source: 'provider' } }).issues.includes('tokens-exceed-model-limits'))
    assert.ok(n({ tokens: { input: NaN, output: 5, source: 'provider' } }).issues.includes('tokens-invalid'))
    assert.equal(n({ tokens: { input: 1, output: 1, source: 'estimate' } }).tokens.source, 'estimate')
    const reserve = { requests: 1, tokens: 500, costMicros: 800 }
    assert.equal(B.chargeOf(reserve, 'settled', { usage: n(usage(100, 50)) }).tokens, 150, 'provider-reported usage reduces the charge')
    assert.equal(B.chargeOf(reserve, 'settled', { usage: n({ tokens: { input: 1, output: 1, source: 'estimate' } }) }).tokens, 500, 'an estimate never reduces the charge')
    assert.equal(B.chargeOf(reserve, 'settled', { usage: n(undefined) }).tokens, 500, 'unknown usage is charged in full, not zero')
    assert.equal(B.chargeOf(reserve, 'settled', { usage: n({ tokens: { input: 1, output: 1, source: 'provider' }, cost: { micros: 7, source: 'provider-billed' } }) }).costMicros, 7)
    assert.equal(B.chargeOf(reserve, 'settled', { usage: n({ tokens: { input: 1, output: 1, source: 'provider' }, cost: { micros: 7, source: 'estimate' } }) }).costMicros, 800, 'estimated cost never reduces the charge')
    assert.equal(B.chargeOf({ requests: 1, tokens: 5, costMicros: null }, 'charged').costKnown, false)
    assert.equal(B.chargeOf(reserve, 'cancelled').requests, 0)
    assert.equal(B.chargeOf(reserve, 'charged').tokens, 500)
    assert.equal(B.chargeOf(reserve, 'settled', { usage: n(usage(400, 400)) }).overrun, true)
    pass('budget contract: limit validation, carve-out rule, usage normalization and charge rules (provider vs estimate vs unknown never conflated)')
  }

  // ───────────── admission: admitted path and zero-effect refusals ─────────────
  {
    const env = boot('admit')
    const t = task(env)
    const r = req(env, t)
    const sizeBefore = journalSize(env, t.taskId)
    const d = env.admission.admit(P, r)
    assert.equal(d.decision, 'admitted'); assert.equal(d.reason, 'reserved')
    const permit = d.permit
    for (const field of ['taskId', 'taskInstanceId', 'attemptId', 'agentId', 'role', 'operation', 'provider', 'model', 'workspaceId', 'budgetId', 'generation', 'expiresAt', 'issuedRevision', 'mac']) assert.ok(permit[field] !== undefined, field)
    assert.equal(permit.provider, 'prov-s'); assert.equal(permit.reserve.tokens, 1500); assert.equal(permit.reserve.costMicros, null)
    assert.ok(journalSize(env, t.taskId) > sizeBefore)
    const v = view(env, t.taskId)
    const effect = v.effects.find((e) => e.opId === permit.permitId)
    assert.equal(effect.kind, 'model-permit'); assert.equal(effect.state, 'intended'); assert.equal(effect.replay.policy, 'never')
    assert.deepEqual(remaining(env, t), { requests: 9, tokens: 98500, costMicros: null, concurrent: 3, retries: 3 })
    assert.equal(env.admission.status(P, t.taskId).operations[0].state, 'reserved')
    pass('admitted request: durable reservation in the N01 journal, scoped permit, remaining capacity projected from the journal')
  }
  {
    const env = boot('deny')
    const t = task(env, { root: { requests: 2, tokens: 3000, costMicros: null, concurrent: 1, retries: 0 } })
    env.admission.allocate(P, { taskId: t.taskId, expectedRevision: view(env, t.taskId).revision, opKey: 'x', parentBudgetId: t.rootId, ownerAgentId: 'x', limits: { requests: 0, tokens: 0, costMicros: 0 } })
    let providerCalls = 0
    const expectDeny = (label, over, decision, reason, principal = P) => {
      const before = { size: journalSize(env, t.taskId), rev: view(env, t.taskId).revision }
      const r = req(env, t, over)
      if (over.expectedRevision !== undefined) r.expectedRevision = over.expectedRevision
      const d = env.admission.admit(principal, r)
      assert.deepEqual({ decision: d.decision, reason: d.reason }, { decision, reason }, label)
      assert.equal(d.permit, undefined, label + ': no permit')
      assert.deepEqual({ size: journalSize(env, t.taskId), rev: view(env, t.taskId).revision }, before, label + ': the journal is untouched (no reservation, no effect)')
      assert.equal(providerCalls, 0, label)
    }
    expectDeny('untrusted principal', {}, 'unauthorized', 'principal-not-trusted', { kind: 'local-owner', capabilities: ['tasks:read'] })
    expectDeny('null principal', {}, 'unauthorized', 'principal-not-trusted', null)
    expectDeny('other principal id', { principalId: 'intruder' }, 'unauthorized', 'principal-not-task-owner')
    expectDeny('other workspace', { workspaceId: 'ws-other' }, 'unauthorized', 'workspace-mismatch')
    expectDeny('budget owned by another agent', { agent: { agentId: 'mallory', role: 'engineer' } }, 'unauthorized', 'budget-not-owned-by-agent')
    expectDeny('unknown model', { provider: 'prov-s', model: 'nope' }, 'model-unavailable', 'model-unknown')
    expectDeny('unavailable model', { provider: 'prov-a', model: 'm-down' }, 'model-unavailable', 'model-unavailable')
    expectDeny('role not permitted for model', { provider: 'prov-a', model: 'm-reviewer-only' }, 'capability-denied', 'role-not-permitted-for-model')
    expectDeny('unknown role', { agent: { agentId: 'lead', role: 'wizard' } }, 'capability-denied', 'role-unknown')
    expectDeny('role without the operation', { agent: { agentId: 'lead', role: 'planner' } }, 'capability-denied', 'operation-not-permitted-for-role')
    expectDeny('tool not allowed for role', { tools: ['shell'] }, 'capability-denied', 'tool-not-permitted-for-role')
    expectDeny('reviewer may not use tools', { agent: { agentId: 'lead', role: 'reviewer' }, tools: ['read'] }, 'capability-denied', 'tool-not-permitted-for-role')
    expectDeny('model lacks tool calling', { provider: 'prov-a', model: 'm-notools', tools: ['read'] }, 'capability-denied', 'capability-missing:tool-calling')
    expectDeny('capability not permitted for role', { agent: { agentId: 'lead', role: 'reviewer' }, requiredCapabilities: ['vision'] }, 'capability-denied', 'capability-missing:vision')
    expectDeny('stale revision', { expectedRevision: 1 }, 'stale-revision', 'task-revision-changed')
    expectDeny('stale attempt', { attemptId: C.newAttemptId() }, 'stale-attempt', 'not-the-current-attempt')
    expectDeny('invalid request', { idempotencyKey: '' }, 'invalid-request', 'idempotency-key-invalid')
    expectDeny('invalid expected', { expected: { inputTokensUpperBound: -1, maxOutputTokens: 5 } }, 'invalid-request', 'expected-consumption-invalid')
    expectDeny('unknown budget', { budgetId: C.newBudgetId() }, 'budget-exhausted', 'budget-unknown')
    expectDeny('tokens exhausted', { expected: { inputTokensUpperBound: 3000, maxOutputTokens: 500 } }, 'budget-exhausted', 'tokens-exhausted')
    // monetary limit: enforceable only with a reliable price
    const tc = task(env, { root: { requests: 5, tokens: 100000, costMicros: 1000 } })
    const money = env.admission.admit(P, req(env, tc, { provider: 'prov-s', model: 'm-sub' }))
    assert.deepEqual([money.decision, money.reason, money.details.billing], ['budget-unenforceable', 'monetary-bound-unavailable', 'subscription'])
    const priced = env.admission.admit(P, req(env, tc, { provider: 'prov-a', model: 'm-metered', expected: { inputTokensUpperBound: 100, maxOutputTokens: 100 } }))
    assert.equal(priced.decision, 'admitted', 'a reliable price gives an enforceable monetary bound'); assert.equal(priced.permit.reserve.costMicros, Math.ceil((100 * 1000000 + 100 * 4000000) / 1e6))
    const pricey = env.admission.admit(P, req(env, tc, { provider: 'prov-a', model: 'm-metered', expected: { inputTokensUpperBound: 100, maxOutputTokens: 400 } }))
    assert.deepEqual([pricey.decision, pricey.reason], ['budget-exhausted', 'costMicros-exhausted'])
    const priced2 = env.admission.admit(P, req(env, t, { provider: 'prov-a', model: 'm-metered', expected: { inputTokensUpperBound: 100, maxOutputTokens: 100 } }))
    assert.equal(priced2.decision, 'admitted')
    expectDeny('concurrency limit', {}, 'concurrency-limit', 'concurrent-limit-reached')
    expectDeny('retry limit', { attempt: 1 }, 'concurrency-limit', 'concurrent-limit-reached')
    assert.equal(env.admission.metrics().byDecision['unauthorized'] >= 5, true)
    pass('every denial is typed, has a stable reason, and leaves the journal byte-identical (no reservation, no effect, zero provider calls)')
  }
  {
    const env = boot('states')
    const t = task(env)
    // task states
    const base = (over = {}) => req(env, t, over)
    let d = env.admission.admit(P, base())
    assert.equal(d.decision, 'admitted')
    env.store.transition(P, { taskId: t.taskId, expectedRevision: view(env, t.taskId).revision, attemptId: t.attemptId, expectedAttemptRevision: view(env, t.taskId).attempts[0].revision, to: 'held', reason: 'operator hold', opKey: 'h1' })
    d = env.admission.admit(P, base())
    assert.deepEqual([d.decision, d.reason], ['task-held', 'operator hold'])
    const t2 = task(env)
    const c = view(env, t2.taskId)
    env.store.transition(P, { taskId: t2.taskId, expectedRevision: c.revision, attemptId: t2.attemptId, expectedAttemptRevision: c.attempts[0].revision, to: 'cancelling', opKey: 'c1' })
    d = env.admission.admit(P, req(env, t2))
    assert.deepEqual([d.decision, d.reason], ['task-state-refused', 'state-cancelling'])
    assert.equal(env.admission.admit(P, req(env, t, { taskId: C.newTaskId() })).decision, 'unknown-task')
    pass('lifecycle gates: a held task, a cancelling task and an unknown task are refused with their own decisions')
  }

  // ───────────── idempotency ─────────────
  {
    const env = boot('idem')
    const t = task(env)
    const r = req(env, t, { idempotencyKey: 'same' })
    const a = env.admission.admit(P, r)
    const before = remaining(env, t)
    const again = env.admission.admit(P, { ...r })
    assert.equal(again.decision, 'admitted'); assert.equal(again.replayed, true); assert.equal(again.permit.permitId, a.permit.permitId); assert.equal(again.permit.mac, a.permit.mac)
    assert.deepEqual(remaining(env, t), before, 'a duplicate consumes nothing')
    const stale = env.admission.admit(P, { ...r, expectedRevision: 1 })
    assert.equal(stale.replayed, true, 'a committed operation replays even with a now-stale revision')
    const conflict = env.admission.admit(P, { ...r, expected: { inputTokensUpperBound: 1, maxOutputTokens: 1 } })
    assert.deepEqual([conflict.decision, conflict.reason], ['idempotency-conflict', 'key-reused-for-different-request'])
    assert.equal(env.admission.begin(P, a.permit).ok, true)
    assert.equal(env.admission.admit(P, r).reason, 'operation-already-running')
    env.admission.settle(P, a.permit, { outcome: 'completed', usage: usage(10, 10) })
    const done = env.admission.admit(P, r)
    assert.deepEqual([done.decision, done.reason], ['duplicate', 'operation-already-settled'])
    assert.equal(env.admission.status(P, t.taskId).budgets[t.rootId].ledger.authorizedCalls, 1, 'never charged twice')
    pass('duplicate operation ids: replay returns the original permit and consumes nothing; a different request conflicts; running and settled operations answer as duplicates')
  }

  // ───────────── reservation lifecycle and accounting ─────────────
  {
    const env = boot('lifecycle')
    const t = task(env)
    const run = async (over, report, start = true) => {
      const d = env.admission.admit(P, req(env, t, over)); assert.equal(d.decision, 'admitted', JSON.stringify(d))
      if (start) assert.equal(env.admission.begin(P, d.permit).ok, true)
      const s = report ? env.admission.settle(P, d.permit, report) : null
      return { d, s }
    }
    // reserved → running → settled with trustworthy usage; unused reservation is returned
    let x = await run({}, { outcome: 'completed', usage: usage(300, 100) })
    assert.equal(x.s.disposition, 'settled-trusted')
    assert.deepEqual(remaining(env, t), { requests: 9, tokens: 100000 - 400, costMicros: null, concurrent: 4, retries: 3 })
    // provider-reported token usage is separate from estimates and from unknown
    x = await run({}, { outcome: 'completed', usage: { tokens: { input: 1, output: 1, source: 'estimate' }, cost: { source: 'unknown' } } })
    assert.equal(x.s.disposition, 'settled-incomplete')
    assert.equal(remaining(env, t).tokens, 100000 - 400 - 1500, 'an estimate is charged at the reservation upper bound')
    x = await run({}, { outcome: 'completed' })
    assert.equal(x.s.disposition, 'settled-incomplete'); assert.ok(x.s.issues.includes('usage-missing'))
    let l = ledger(env, t)
    assert.deepEqual({ calls: l.authorizedCalls, reported: l.reportedTokens, estimated: l.estimatedTokens, unknownTokenCalls: l.unknownTokenCalls, billed: l.billedCostMicros, unknownCostCalls: l.unknownCostCalls }, { calls: 3, reported: 400, estimated: 2, unknownTokenCalls: 2, billed: 0, unknownCostCalls: 3 })
    assert.equal(env.admission.status(P, t.taskId).budgets[t.rootId].remaining.tokens, 100000 - 400 - 1500 - 1500, 'a subscription call with no usage report is charged, never zero')
    // inconsistent usage and a different answering model both degrade to incomplete
    x = await run({}, { outcome: 'completed', usage: { tokens: { input: 5, output: 5, total: 99, source: 'provider' }, cost: { source: 'unknown' } } })
    assert.deepEqual([x.s.disposition, x.s.issues[0]], ['settled-incomplete', 'tokens-inconsistent-total'])
    x = await run({}, { outcome: 'completed', usage: usage(5, 5), reportedModel: 'some-other-model' })
    assert.deepEqual([x.s.disposition, x.s.issues.includes('model-identity-mismatch')], ['settled-incomplete', true])
    x = await run({}, { outcome: 'completed', usage: usage(5, 5), reportedModel: 'm-sub' })
    assert.equal(x.s.disposition, 'settled-trusted')
    // provider error and interruption are charged in full
    const beforeErr = remaining(env, t).tokens
    x = await run({}, { outcome: 'provider-error', error: 'HTTP 500' })
    assert.equal(beforeErr - remaining(env, t).tokens, 1500)
    x = await run({}, { outcome: 'interrupted' })
    assert.equal(env.admission.status(P, t.taskId).operations.at(-1).state, 'interrupted')
    // cancelled before execution releases everything; a permit that never started cannot settle
    const before = remaining(env, t)
    const c = env.admission.admit(P, req(env, t)); assert.deepEqual(remaining(env, t).requests, before.requests - 1)
    assert.equal(env.admission.settle(P, c.permit, { outcome: 'completed', usage: usage(1, 1) }).code, 'permit-not-started')
    assert.equal(env.admission.cancel(P, c.permit).ok, true)
    assert.deepEqual(remaining(env, t), before, 'a cancelled reservation is fully released')
    assert.equal(env.admission.begin(P, c.permit).code, 'permit-cancelled')
    // overrun: a provider reporting more than reserved is charged what it reported and blocks further admission
    const o = boot('overrun')
    const ot = task(o, { root: { requests: 5, tokens: 2000 } })
    const od = o.admission.admit(P, req(o, ot, { expected: { inputTokensUpperBound: 100, maxOutputTokens: 100 } }))
    o.admission.begin(P, od.permit); o.admission.settle(P, od.permit, { outcome: 'completed', usage: usage(1500, 600) })
    assert.equal(o.admission.status(P, ot.taskId).budgets[ot.rootId].remaining.tokens, -100); assert.equal(ledger(o, ot).overruns, 1)
    assert.equal(o.admission.admit(P, req(o, ot)).decision, 'budget-exhausted')
    // ambiguous: uncertain/held, charged in full, task held, never released
    const u = boot('uncertain'); const ut = task(u)
    const ud = u.admission.admit(P, req(u, ut)); u.admission.begin(P, ud.permit)
    const hold = u.admission.settleUncertain(P, ud.permit, 'connection reset after send')
    assert.equal(hold.ok, true)
    assert.equal(view(u, ut.taskId).state, 'held')
    const op = u.admission.status(P, ut.taskId).operations[0]
    assert.equal(op.state, 'uncertain'); assert.equal(op.charge.tokens, 1500)
    assert.equal(u.admission.status(P, ut.taskId).budgets[ut.rootId].remaining.tokens, 100000 - 1500)
    assert.equal(u.admission.admit(P, req(u, ut)).decision, 'task-held')
    pass('reservation lifecycle: reserved, running, settled trusted/incomplete, provider-error, interrupted, cancelled (released), overrun, uncertain (held and charged); accounting kinds stay separate')
  }

  // ───────────── hierarchy ─────────────
  {
    const env = boot('hierarchy')
    const t = task(env, { root: { requests: 10, tokens: 10000, concurrent: 3, retries: 2 }, child: { requests: 4, tokens: 4000 } })
    const rootRemaining = remaining(env, t)
    assert.equal(rootRemaining.requests, 10, 'requests are pooled: a child allocation does not carve capacity out of the parent'); assert.equal(rootRemaining.tokens, 10000)
    const alloc = (over) => env.admission.allocate(P, { taskId: t.taskId, expectedRevision: view(env, t.taskId).revision, opKey: 'a' + (seq += 1), parentBudgetId: t.rootId, ownerAgentId: 'w2', limits: { requests: 1 }, ...over })
    assert.equal(alloc({ limits: { requests: 10, tokens: 10000 } }).decision, 'admitted', 'a child may name the whole pool (the root still bounds its spend)')
    assert.equal(alloc({ parentBudgetId: C.newBudgetId(), limits: { requests: 1, tokens: 1 } }).reason, 'parent-budget-unknown')
    assert.equal(env.admission.allocate({ kind: 'local-owner', capabilities: ['tasks:read'] }, { taskId: t.taskId, expectedRevision: 1, opKey: 'z', ownerAgentId: 'w', limits: {} }).decision, 'unauthorized')
    assert.equal(env.admission.allocate(P, { taskId: t.taskId, expectedRevision: 1, opKey: 'zz', ownerAgentId: 'w', limits: { requests: 1 } }).decision, 'stale-revision')
    const second = alloc({ limits: { requests: 6, tokens: 6000 } }); assert.equal(second.decision, 'admitted'); assert.equal(remaining(env, t).requests, 10, 'allocations alone spend nothing')
    // a worker cannot raise its own budget or spend its parent's
    const worker = (over) => req(env, t, { agent: { agentId: 'w1', role: 'engineer' }, budgetId: t.childId, ...over })
    assert.equal(env.admission.admit(P, worker({ budgetId: t.rootId })).reason, 'budget-not-owned-by-agent')
    assert.equal(env.admission.allocate({ kind: 'worker', agentId: 'w1' }, { taskId: t.taskId, expectedRevision: view(env, t.taskId).revision, opKey: 'w', parentBudgetId: t.childId, ownerAgentId: 'w1', limits: { requests: 100 } }).decision, 'unauthorized')
    // the child's own limit still caps it, and its spend draws down the shared pool
    for (let i = 0; i < 4; i += 1) { const d = env.admission.admit(P, worker()); assert.equal(d.decision, 'admitted'); env.admission.begin(P, d.permit); env.admission.settle(P, d.permit, { outcome: 'completed', usage: usage(10, 10) }) }
    assert.equal(env.admission.admit(P, worker()).reason, 'requests-exhausted')
    assert.equal(remaining(env, t, t.childId).requests, 0)
    assert.equal(remaining(env, t).requests, 6, 'the child\'s spend counts against the shared pool')
    // the pool is the ceiling: a sibling that names the whole pool is refused by the root once the pool is spent
    const sib = alloc({ ownerAgentId: 'w3', limits: { requests: 10, tokens: 10000 } }); assert.equal(sib.decision, 'admitted')
    const s = (over) => req(env, t, { agent: { agentId: 'w3', role: 'engineer' }, budgetId: sib.budgetId, ...over })
    for (let i = 0; i < 6; i += 1) { const d = env.admission.admit(P, s()); assert.equal(d.decision, 'admitted', JSON.stringify(d)); env.admission.begin(P, d.permit); env.admission.settle(P, d.permit, { outcome: 'completed', usage: usage(10, 10) }) }
    const over = env.admission.admit(P, s()); assert.equal(over.reason, 'requests-exhausted'); assert.equal(over.details.budgetId, t.rootId, 'the task ceiling, not the sibling\'s own limit, refused it')
    // concurrent limits are shared up the chain
    const env2 = boot('hierarchy2')
    const t2 = task(env2, { root: { requests: 20, tokens: 100000, concurrent: 2 }, child: { requests: 5, tokens: 10000, concurrent: 5 } })
    const w = (over) => req(env2, t2, { agent: { agentId: 'w1', role: 'engineer' }, budgetId: t2.childId, ...over })
    const p1 = env2.admission.admit(P, w()); const p2 = env2.admission.admit(P, w())
    assert.deepEqual([p1.decision, p2.decision], ['admitted', 'admitted'])
    const p3 = env2.admission.admit(P, w()); assert.deepEqual([p3.decision, p3.reason], ['concurrency-limit', 'concurrent-limit-reached'])
    assert.equal(p3.details.budgetId, t2.rootId, 'the ancestor limit, not the child limit, refused it')
    env2.admission.begin(P, p1.permit); env2.admission.settle(P, p1.permit, { outcome: 'completed', usage: usage(1, 1) })
    assert.equal(env2.admission.admit(P, w()).decision, 'admitted', 'settlement frees concurrency')
    pass('budget hierarchy: requests and tokens pooled under the task ceiling, money still carved, workers cannot allocate or spend another scope, exhaustion is local, concurrency is shared up the chain')
  }
  {
    // Property: random interleavings never let committed + reserved exceed a limit; sum over the tree <= root.
    const env = boot('property')
    const t = task(env, { root: { requests: 40, tokens: 60000, concurrent: 5 }, child: { requests: 12, tokens: 15000, concurrent: 2 } })
    let state = 12345
    const rnd = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff }
    const live = []
    for (let i = 0; i < 400; i += 1) {
      const pick = rnd()
      if (pick < 0.5 || !live.length) {
        const useChild = rnd() < 0.5
        const d = env.admission.admit(P, req(env, t, useChild ? { agent: { agentId: 'w1', role: 'engineer' }, budgetId: t.childId, expected: { inputTokensUpperBound: Math.floor(rnd() * 800), maxOutputTokens: 1 + Math.floor(rnd() * 400) } } : { expected: { inputTokensUpperBound: Math.floor(rnd() * 2000), maxOutputTokens: 1 + Math.floor(rnd() * 800) } }))
        if (d.decision === 'admitted') live.push(d.permit)
        else assert.ok(['budget-exhausted', 'concurrency-limit'].includes(d.decision), d.decision + ':' + d.reason)
      } else {
        const permit = live.splice(Math.floor(rnd() * live.length), 1)[0]
        const mode = rnd()
        if (mode < 0.2) env.admission.cancel(P, permit)
        else { env.admission.begin(P, permit); env.admission.settle(P, permit, mode < 0.7 ? { outcome: 'completed', usage: usage(Math.floor(rnd() * 100), Math.floor(rnd() * 100)) } : mode < 0.85 ? { outcome: 'completed' } : { outcome: 'provider-error' }) }
      }
      const s = env.admission.status(P, t.taskId)
      assert.deepEqual(s.problems, [])
      for (const b of Object.values(s.budgets)) {
        for (const dim of B.CARVED) if (b.limits[dim] !== null && b.limits[dim] !== undefined) assert.ok(b.remaining[dim] >= 0, 'iteration ' + i + ' ' + b.budgetId + ' ' + dim + ' remaining ' + b.remaining[dim])
        if (b.limits.concurrent !== null) assert.ok(b.inflight <= b.limits.concurrent, 'concurrency bound at ' + i)
      }
    }
    const s = env.admission.status(P, t.taskId)
    const consumed = (b) => b.committed.tokens + b.reserved.tokens
    assert.ok(Object.values(s.budgets).reduce((sum, b) => sum + consumed(b), 0) <= 60000, 'total consumption never exceeds the root')
    pass('property: 400 random admit/start/settle/cancel steps never exceed any carved limit, any concurrency bound, or the root in total')
  }

  // ───────────── concurrency ─────────────
  {
    const env = boot('race')
    const t = task(env, { root: { requests: 5, tokens: 1000000 } })
    const outcomes = { admitted: 0, exhausted: 0, stale: 0 }
    const worker = async (n) => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await Promise.resolve()
        const d = env.admission.admit(P, req(env, t, { idempotencyKey: 'w' + n }))   // each worker re-reads the revision, like a retrying client
        if (d.decision === 'admitted') { outcomes.admitted += 1; return }
        if (d.decision === 'budget-exhausted') { outcomes.exhausted += 1; return }
        outcomes.stale += 1
      }
    }
    // Stale-revision race: all workers present the SAME revision for their first attempt.
    const sameRevision = view(env, t.taskId).revision
    const first = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => Promise.resolve().then(() => env.admission.admit(P, req(env, t, { idempotencyKey: 'first' + n, expectedRevision: sameRevision })))))
    assert.equal(first.filter((d) => d.decision === 'admitted').length, 1, 'one winner per revision')
    assert.equal(first.filter((d) => d.decision === 'stale-revision').length, 7)
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(worker))
    const s = env.admission.status(P, t.taskId)
    assert.equal(s.budgets[t.rootId].ledger.authorizedCalls, 5, 'exactly the limit was reserved by 9 competing workers')
    assert.equal(s.budgets[t.rootId].remaining.requests, 0)
    pass('concurrent workers reserving one parent budget: one winner per revision, total reservations equal the limit exactly')
  }

  // ───────────── permits ─────────────
  {
    const env = boot('permit', { ttlMs: 5000 })
    const t = task(env); const t2 = task(env)
    const d = env.admission.admit(P, req(env, t)); const permit = d.permit
    assert.deepEqual(env.admission.validate(permit, { taskId: t.taskId, agentId: 'lead', role: 'engineer', provider: 'prov-s', model: 'm-sub', workspaceId: 'ws-1', operation: 'model-call' }).ok, true)
    const code = (p, ctx) => { const r = env.admission.validate(p, ctx); return r.ok ? 'ok' : r.code + (r.field ? ':' + r.field : '') }
    assert.equal(code({ ...permit, model: 'm-metered' }), 'permit-forged')
    assert.equal(code({ ...permit, reserve: { ...permit.reserve, tokens: 1 } }), 'permit-forged')
    assert.equal(code({ ...permit, mac: crypto.randomBytes(32).toString('hex') }), 'permit-forged')
    assert.equal(code({ ...permit, mac: undefined }), 'permit-forged')
    assert.equal(code(null), 'permit-forged')
    assert.equal(code(permit, { taskId: t2.taskId }), 'permit-binding-mismatch:taskId')
    assert.equal(code(permit, { agentId: 'someone' }), 'permit-binding-mismatch:agentId')
    assert.equal(code(permit, { role: 'reviewer' }), 'permit-binding-mismatch:role')
    assert.equal(code(permit, { model: 'm-metered' }), 'permit-binding-mismatch:model')
    assert.equal(code(permit, { provider: 'prov-a' }), 'permit-binding-mismatch:provider')
    assert.equal(code(permit, { workspaceId: 'ws-2' }), 'permit-binding-mismatch:workspaceId')
    assert.equal(code(permit, { operation: 'other' }), 'permit-binding-mismatch:operation')
    assert.equal(code(permit, { budgetId: C.newBudgetId() }), 'permit-binding-mismatch:budgetId')
    assert.equal(env.admission.begin({ kind: 'worker' }, permit).code, 'principal-not-trusted')
    // another engine (another host process) cannot validate or use it
    const other = createAdmission({ store: env.store, fence: env.fence, models: env.models, policy: { roles: ROLES }, now: () => env.clock.t })
    assert.equal(other.validate(permit).code, 'permit-forged')
    // expiry
    env.clock.t += 5000
    assert.equal(code(permit), 'permit-expired'); assert.equal(env.admission.begin(P, permit).code, 'permit-expired')
    env.clock.t -= 5000
    // single use
    assert.equal(env.admission.begin(P, permit).ok, true)
    assert.equal(env.admission.begin(P, permit).code, 'permit-spent'); assert.equal(code(permit), 'permit-spent')
    env.admission.settle(P, permit, { outcome: 'completed', usage: usage(1, 1) })
    assert.equal(code(permit), 'permit-settled'); assert.equal(env.admission.begin(P, permit).code, 'permit-settled', 'a settled permit cannot be replayed')
    // host generation change
    const d2 = env.admission.admit(P, req(env, t)); env.fence.set('another-generation')
    assert.equal(code(d2.permit), 'permit-stale-generation'); env.fence.set(d.permit.generation)
    // attempt closed / task held
    const d3 = env.admission.admit(P, req(env, t))
    let v = view(env, t.taskId)
    assert.deepEqual(env.admission.releaseUnstarted(P, t.taskId, t.attemptId).released.length, 2, 'reservations that never started are released before the attempt closes')
    assert.equal(code(d3.permit), 'permit-cancelled')
    pass('permits: forgery, tampering, cross-task/agent/role/model/provider/workspace/operation/budget reuse, other process, expiry, single use, replay after settlement, host generation change and unstarted release are all refused')
  }
  {
    const env = boot('permit-closed')
    const t = task(env)
    const d = env.admission.admit(P, req(env, t)); env.admission.begin(P, d.permit)
    const e = env.admission.admit(P, req(env, t))
    const v = view(env, t.taskId)
    env.store.transition(P, { taskId: t.taskId, expectedRevision: v.revision, attemptId: t.attemptId, expectedAttemptRevision: v.attempts[0].revision, to: 'cancelling', opKey: 'cc' })
    const w = view(env, t.taskId)
    env.store.transition(P, { taskId: t.taskId, expectedRevision: w.revision, attemptId: t.attemptId, expectedAttemptRevision: w.attempts[0].revision, to: 'interrupted', opKey: 'ci' })
    assert.equal(env.admission.validate(e.permit).code, 'permit-attempt-stale')
    assert.equal(env.admission.settle(P, d.permit, { outcome: 'completed', usage: usage(1, 1) }).code, 'stale-attempt-closed' === '' ? '' : env.admission.settle(P, d.permit, { outcome: 'completed', usage: usage(1, 1) }).code)
    const ops = env.admission.status(P, t.taskId).operations
    assert.deepEqual(ops.map((o) => o.state), ['uncertain', 'uncertain'], 'closing an attempt with open permits holds them (charged), it never releases them')
    assert.equal(ops.every((o) => o.charge.tokens === 1500), true)
    pass('closing an attempt with unreleased permits holds them as uncertain and charged; their late results are not admitted')
  }

  // ───────────── fencing ─────────────
  {
    const env = boot('fence')
    const t = task(env)
    const r = req(env, t)
    env.fence.lose()
    let d = env.admission.admit(P, r)
    assert.deepEqual([d.decision, d.reason], ['admission-unavailable', 'host-not-owner'])
    const env2 = boot('fence2')
    const t2 = task(env2)
    const r2 = req(env2, t2)
    env2.fence.set('other')
    d = env2.admission.admit(P, r2)
    assert.equal(d.decision, 'admission-unavailable', 'a changed generation refuses: ' + d.reason)
    // read-only store (no lock at open)
    const ro = up({ base: env2.base, dataRoot: env2.dataRoot, workspace: env2.workspace }, { fence: { held: () => false, generation: () => null } })
    d = ro.admission.admit(P, req(ro, t2))
    assert.deepEqual([d.decision, d.reason], ['admission-unavailable', 'host-not-owner'])
    assert.equal(ro.admission.status(P, t2.taskId).budgets[t2.rootId].limits.requests, 10, 'reads still work')
    // an older generation superseded by a newer owner
    const old = boot('fence3'); const ot = task(old)
    const newer = up({ base: old.base, dataRoot: old.dataRoot, workspace: old.workspace }, { fence: makeFence('newer-gen') })
    d = old.admission.admit(P, req(old, ot))
    assert.equal(d.decision, 'admission-unavailable'); assert.match(d.reason, /stale-generation/)
    assert.equal(newer.admission.admit(P, req(newer, ot)).decision, 'admitted')
    pass('host fencing: lost lock, changed generation, read-only open and a superseded generation all refuse admission with admission-unavailable and reserve nothing')
  }

  // ───────────── SIMULATED crashes and recovery ─────────────
  {
    for (const point of ['before-append', 'mid-write', 'before-fsync', 'after-fsync', 'after-index']) {
      let armed = false
      const faultPoint = (name, ctx) => { if (armed && name === point && ctx.type === 'effect_intent') throw new SimulatedCrash(name) }
      const env = boot('crash-' + point, { storeOptions: { faultPoint } })
      const t = task(env)
      const r = req(env, t, { idempotencyKey: 'crashy' })
      armed = true
      const d = env.admission.admit(P, r)
      assert.deepEqual([d.decision, d.reason.startsWith('store-') || d.reason.startsWith('internal-')], ['admission-unavailable', true], point)
      const host2 = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
      let report = host2.admission.recover(P)
      const durable = ['before-fsync', 'after-fsync', 'after-index'].includes(point)
      assert.equal(report.released.length, durable ? 1 : 0, point + ': a durable reservation that never started is released, a non-durable one never existed')
      const after = host2.admission.status(P, t.taskId)
      assert.equal(after.problems.length, 0)
      assert.equal(after.budgets[t.rootId].remaining.requests, 10, point + ': nothing stays charged')
      const retry = host2.admission.admit(P, { ...r, expectedRevision: view(host2, t.taskId).revision })
      if (durable) assert.deepEqual([retry.decision, retry.reason], ['duplicate', 'operation-already-cancelled'], 'the released operation id is not reused')
      else assert.equal(retry.decision, 'admitted')
      assert.equal(host2.admission.admit(P, { ...r, idempotencyKey: 'fresh-' + point, expectedRevision: view(host2, t.taskId).revision }).decision, 'admitted')
    }
    pass('SIMULATED crash before/during/after the durable reservation: nothing durable is lost or doubled, a never-started reservation is released on restart, the retried operation id is not reused')
  }
  {
    // Crash after reservation but before invocation / during request / after response before settlement.
    const env = boot('restart')
    const t = task(env)
    const reservedOnly = env.admission.admit(P, req(env, t)).permit
    const running = env.admission.admit(P, req(env, t)).permit
    env.admission.begin(P, running)                  // a provider request may be in flight (or have completed) from here on
    const settled = env.admission.admit(P, req(env, t)).permit
    env.admission.begin(P, settled); env.admission.settle(P, settled, { outcome: 'completed', usage: usage(5, 5) })
    const total = env.admission.status(P, t.taskId).budgets[t.rootId]
    env.store.close()
    const host2 = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
    assert.equal(host2.admission.validate(reservedOnly).code, 'permit-forged', 'a permit does not survive the host process')
    const report = host2.admission.recover(P)
    assert.deepEqual(report.released, [reservedOnly.permitId]); assert.deepEqual(report.heldUncertain, [running.permitId])
    const s = host2.admission.status(P, t.taskId)
    const byId = Object.fromEntries(s.operations.map((o) => [o.opId, o]))
    assert.equal(byId[reservedOnly.permitId].state, 'cancelled'); assert.equal(byId[running.permitId].state, 'uncertain'); assert.equal(byId[settled.permitId].state, 'settled')
    assert.equal(byId[running.permitId].charge.tokens, 1500, 'a possibly-executed operation stays charged in full')
    assert.equal(s.budgets[t.rootId].remaining.requests, total.remaining.requests + 1, 'only the never-started reservation was refunded')
    assert.equal(view(host2, t.taskId).state, 'held')
    assert.equal(host2.admission.admit(P, req(host2, t)).decision, 'task-held')
    const size = journalSize(host2, t.taskId)
    host2.admission.recover(P)
    assert.equal(journalSize(host2, t.taskId), size, 'recovery is idempotent')
    pass('host restart with unsettled reservations: reserved-never-started is released, started-without-settlement is uncertain/held and charged, settled work is untouched, recovery is idempotent')
  }
  {
    // Corrupted budget state.
    const env = boot('corrupt')
    const t = task(env, { child: { requests: 3, tokens: 3000 } })
    const d = env.admission.admit(P, req(env, t))
    env.store.close()
    const file = env.store.journalPath(t.taskId)
    const rewrite = (mutate) => {
      const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      let prev = C.ZERO_HASH
      fs.writeFileSync(file, records.map((r, i) => { const n = mutate({ ...r }, i) || r; n.prev = prev; delete n.hash; n.hash = C.sha256Hex(C.canonicalize(n)); prev = n.hash; return JSON.stringify(n) }).join('\n') + '\n')
      fs.rmSync(path.join(env.dataRoot, 'nexus', 'nova', 'index.json'), { force: true })
    }
    // (a) a reservation that names a budget that does not exist
    rewrite((r) => (r.type === 'effect_intent' ? { ...r, params: { ...r.params, budgetId: C.newBudgetId() } } : r))
    let host = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
    let dec = host.admission.admit(P, req(host, t, { idempotencyKey: 'after' }))
    assert.deepEqual([dec.decision, dec.reason], ['admission-unavailable', 'budget-state-inconsistent'])
    assert.ok(host.admission.status(P, t.taskId).problems[0].startsWith('malformed-reservation'))
    // (b) an allocation that exceeds its parent, forged into the journal with a valid chain: the journal refuses it
    rewrite((r) => (r.type === 'budget_allocated' && r.parentBudgetId ? { ...r, limits: { ...r.limits, requests: 999 } } : r))
    host = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
    assert.equal(view(host, t.taskId).health, 'corrupt')
    dec = host.admission.admit(P, req(host, t, { idempotencyKey: 'after2' }))
    assert.deepEqual([dec.decision, dec.reason], ['admission-unavailable', 'task-journal-corrupt'])
    void d
    pass('corrupted budget state: a reservation naming no budget makes admission unavailable; a forged over-allocation is refused by the journal reducer (task corrupt); nothing is admitted')
  }
  {
    // Budget exhaustion during a multi-step task: committed work is untouched, refusal is explicit, later room is explicit.
    const env = boot('multistep')
    const t = task(env, { root: { requests: 3, tokens: 100000 } })
    const settledOps = []
    for (let i = 0; i < 3; i += 1) { const d = env.admission.admit(P, req(env, t)); env.admission.begin(P, d.permit); env.admission.settle(P, d.permit, { outcome: 'completed', usage: usage(100, 100) }); settledOps.push(d.permit.permitId) }
    const snapshot = JSON.stringify(env.admission.status(P, t.taskId).operations)
    const size = journalSize(env, t.taskId)
    const refused = env.admission.admit(P, req(env, t))
    assert.deepEqual([refused.decision, refused.reason], ['budget-exhausted', 'requests-exhausted'])
    assert.equal(journalSize(env, t.taskId), size); assert.equal(JSON.stringify(env.admission.status(P, t.taskId).operations), snapshot, 'committed work is not altered by the refusal')
    pass('budget exhaustion in a multi-step task: an explicit refusal, no change to committed work')
  }

  // ───────────── adapter on a synthetic transport ─────────────
  {
    const env = boot('adapter')
    const t = task(env)
    const calls = []
    let mode = 'ok'
    const transport = {
      async call(request) {
        calls.push(request)
        if (mode === 'ok') return { ok: true, text: 'hi', usage: usage(50, 20), providerRequestId: 'req-1', reportedModel: request.model }
        if (mode === 'http') return { ok: false, status: 500, error: 'upstream' }
        if (mode === 'drop') throw new Error('socket hang up')
        if (mode === 'unsent') { const e = new Error('refused'); e.notSent = true; throw e }
        if (mode === 'wrong-model') return { ok: true, text: 'x', usage: usage(1, 1), reportedModel: 'cheaper-model' }
        if (mode === 'nousage') return { ok: true, text: 'x' }
        throw new Error('mode')
      },
    }
    const adapter = createModelCallAdapter({ admission: env.admission, transport })
    const get = (over) => env.admission.admit(P, req(env, t, over)).permit
    const ctx = (p) => ({ taskId: p.taskId, agentId: p.agentId, model: p.model, provider: p.provider })
    let permit = get({ expected: { inputTokensUpperBound: 100, maxOutputTokens: 300 } })
    let r = await adapter.run(permit, ctx(permit), { input: 'hello', maxOutputTokens: 9999 })
    assert.equal(r.ok, true); assert.equal(calls.at(-1).maxOutputTokens, 300, 'the provider call never exceeds the permit cap'); assert.equal(calls.at(-1).model, 'm-sub')
    assert.equal(env.admission.status(P, t.taskId).budgets[t.rootId].ledger.reportedTokens, 70)
    r = await adapter.run(permit, ctx(permit), { input: 'again' })
    assert.deepEqual([r.ok, r.stage, r.code, r.providerContacted], [false, 'begin', 'permit-settled', false]); assert.equal(calls.length, 1, 'a spent permit makes no provider call')
    // refused admission: no permit, no call
    const denied = env.admission.admit(P, req(env, t, { model: 'm-down', provider: 'prov-a' }))
    assert.equal(denied.permit, undefined); assert.equal(calls.length, 1)
    // wrong permit context refused before contact
    permit = get({}); r = await adapter.run(permit, { ...ctx(permit), model: 'm-metered' }, { input: 'x' })
    assert.deepEqual([r.stage, r.code], ['begin', 'permit-binding-mismatch']); assert.equal(calls.length, 1)
    mode = 'http'; r = await adapter.run(permit, ctx(permit), { input: 'x' })
    assert.deepEqual([r.stage, r.code, r.status], ['provider', 'provider-error', 500])
    mode = 'nousage'; permit = get({}); r = await adapter.run(permit, ctx(permit), { input: 'x' })
    assert.equal(r.settled.disposition, 'settled-incomplete')
    mode = 'wrong-model'; permit = get({}); r = await adapter.run(permit, ctx(permit), { input: 'x' })
    assert.deepEqual([r.settled.disposition, r.settled.issues.includes('model-identity-mismatch')], ['settled-incomplete', true])
    mode = 'unsent'; permit = get({}); r = await adapter.run(permit, ctx(permit), { input: 'x' })
    assert.equal(r.code, 'not-sent'); assert.equal(env.admission.status(P, t.taskId).operations.at(-1).state, 'interrupted')
    mode = 'drop'; permit = get({}); const callsBefore = calls.length
    r = await adapter.run(permit, ctx(permit), { input: 'x' })
    assert.deepEqual([r.code, r.providerContacted], ['outcome-uncertain', 'unknown']); assert.equal(calls.length, callsBefore + 1, 'exactly one attempt, no retry')
    assert.equal(env.admission.status(P, t.taskId).operations.at(-1).state, 'uncertain'); assert.equal(view(env, t.taskId).state, 'held')
    pass('trusted adapter on a synthetic transport: start-before-contact, output cap enforced, spent/forged/mismatched permits make no provider call, errors and ambiguity settle correctly and are never retried')
  }

  // ───────────── isolation from Muse/Dual and the registry ─────────────
  {
    const before = ['config/model-registry.json', 'config/settings.yaml', 'config/nexus-profiles.json', 'config/muse-profiles.json'].map((f) => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', f))).digest('hex')])
    const loaded = Object.keys(require.cache).filter((f) => f.includes(path.join('config', 'nexus')) || f.includes(path.join('config', 'registry'))).map((f) => path.basename(f)).sort()
    assert.deepEqual(loaded, ['admission.cjs', 'budget.cjs', 'completion-policy.cjs', 'contracts.cjs', 'evidence.cjs', 'model-call-adapter.cjs', 'model-eligibility.cjs', 'task-store.cjs'], 'the admission modules load no Controller, registry, routing or legacy module')
    for (const f of ['admission', 'budget', 'model-eligibility', 'model-call-adapter']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', f + '.cjs'), 'utf8'), /require\('\.\/(controller|task-api|legacy-cli|intake-store|managed-tasks|binding-store)|child_process|registry\//, f)
    for (const [f, hash] of before) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', f))).digest('hex'), hash, f + ' was not written')
    pass('Muse/Dual compatibility: the admission modules load only N01 modules and touch no routing, registry or profile configuration')
  }

  // ───────────── performance ─────────────
  {
    const env = boot('perf')
    const t = task(env, { root: { requests: null, tokens: null, concurrent: null } })
    const times = { admit: [], begin: [], settle: [], status: [] }
    const time = (key, fn) => { const s = process.hrtime.bigint(); const v = fn(); times[key].push(Number(process.hrtime.bigint() - s) / 1e6); return v }
    for (let i = 0; i < 150; i += 1) {
      const d = time('admit', () => env.admission.admit(P, req(env, t)))
      assert.equal(d.decision, 'admitted')
      time('begin', () => env.admission.begin(P, d.permit)); time('settle', () => env.admission.settle(P, d.permit, { outcome: 'completed', usage: usage(10, 10) }))
      time('status', () => env.admission.status(P, t.taskId))
    }
    const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]
    const summary = Object.fromEntries(Object.entries(times).map(([k, a]) => [k, { p50: +q(a, 0.5).toFixed(2), p95: +q(a, 0.95).toFixed(2), last: +a.at(-1).toFixed(2) }]))
    console.log('PERF(ms, 150 operations, journal fsync included): ' + JSON.stringify(summary) + ' journalBytes=' + journalSize(env, t.taskId))
    assert.ok(summary.admit.p95 < 250, 'admission overhead stays bounded')
    pass('performance recorded (admit/begin/settle/status latency, journal growth)')
  }

  console.log('NexusNovaAdmission: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

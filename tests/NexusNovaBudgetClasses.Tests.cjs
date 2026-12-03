'use strict'

/**
 * D5: physical token classes are budgeted on their own (uncached input, cached input, cache writes, output), next to requests and the overall
 * tokens bound. Pure accounting over synthetic journal views, then the real Controller with class limits configured.
 */
const assert = require('node:assert/strict')
const B = require('../config/nexus/budget.cjs')

const permit = (opId, reserve, result, state = 'succeeded') => ({ kind: 'model-permit', opId, state, params: { budgetId: 'b1', reserve, attempt: 0, maxTotalTokens: null, agentId: 'a' }, outcome: state === 'succeeded' ? { result } : undefined })
const RES = { requests: 1, tokens: 40000, costMicros: null, uncachedInputTokens: 30000, cachedInputTokens: 30000, cacheWriteTokens: 30000, outputTokens: 10000 }
const usage = (uncached, cacheRead, cacheWrite, output, reasoning = null) => ({ tokens: { input: uncached + (cacheRead || 0) + (cacheWrite || 0), output, source: 'provider', detail: { uncachedInput: uncached, cacheRead, cacheWrite, reasoning } }, cost: { source: 'unknown' } })
const view = (limits, effects) => ({ budgets: [{ budgetId: 'b1', parentBudgetId: null, ownerAgentId: 'a', limits: B.validateLimits(limits) }], effects, evidence: [] })

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  {
    const limits = { requests: 10, tokens: 1000000, uncachedInputTokens: 50000, cachedInputTokens: 500000, cacheWriteTokens: 20000, outputTokens: 30000 }
    const s = B.project(view(limits, [permit('p1', RES, { disposition: 'settled-trusted', usage: usage(2000, 25000, 500, 3000, 1200) }), permit('p2', RES, { disposition: 'settled-trusted', usage: usage(1000, 26000, 0, 4000) })])).budgets.b1
    assert.deepEqual([s.committed.uncachedInputTokens, s.committed.cachedInputTokens, s.committed.cacheWriteTokens, s.committed.outputTokens, s.committed.tokens], [3000, 51000, 500, 7000, 61500])
    assert.deepEqual([s.remaining.uncachedInputTokens, s.remaining.cachedInputTokens, s.remaining.outputTokens], [47000, 449000, 23000]); assert.equal(s.ledger.reportedReasoningTokens, 1200)
    pass('settlement charges each provider-reported class on its own (uncached, cache read, cache write, output), the overall tokens bound unchanged; reasoning recorded')
  }
  {
    // cached tokens are neither free nor unlimited: a cache-read-heavy task exhausts its cached class while uncached stays available
    const limits = { requests: 100, tokens: null, uncachedInputTokens: 100000, cachedInputTokens: 60000, cacheWriteTokens: 100000, outputTokens: 100000 }
    const s = B.project(view(limits, [permit('p1', RES, { disposition: 'settled-trusted', usage: usage(500, 29000, 0, 100) }), permit('p2', RES, { disposition: 'settled-trusted', usage: usage(500, 29000, 0, 100) })])).budgets.b1
    assert.equal(s.remaining.cachedInputTokens, 2000); assert.ok(s.remaining.cachedInputTokens < RES.cachedInputTokens, 'the next request (reserving 30k cached) cannot be admitted'); assert.ok(s.remaining.uncachedInputTokens > 90000)
    pass('cached input is bounded: a cache-read-heavy task exhausts its cached class (the next reservation does not fit) while uncached input is still available')
  }
  {
    // a report without the class split: all input is charged as UNCACHED; an unknown report: every class at its reservation; a reservation made before D5: no class charge
    const limits = { requests: 10, tokens: null, uncachedInputTokens: 1000000, cachedInputTokens: 1000000, cacheWriteTokens: 1000000, outputTokens: 1000000 }
    const noSplit = { tokens: { input: 28000, output: 900, source: 'provider' }, cost: { source: 'unknown' } }
    const a = B.project(view(limits, [permit('p1', RES, { disposition: 'settled-trusted', usage: noSplit })])).budgets.b1
    assert.deepEqual([a.committed.uncachedInputTokens, a.committed.cachedInputTokens, a.committed.outputTokens], [28000, 0, 900]); assert.equal(a.ledger.splitUnreportedCalls, 1)
    const u = B.project(view(limits, [permit('p1', RES, { disposition: 'settled-incomplete', usage: { tokens: { source: 'unknown' }, cost: { source: 'unknown' } } })])).budgets.b1
    assert.deepEqual([u.committed.uncachedInputTokens, u.committed.cachedInputTokens, u.committed.cacheWriteTokens, u.committed.outputTokens], [30000, 30000, 30000, 10000], 'unknown usage: every class charged at its reservation')
    const h = B.project(view(limits, [permit('p1', RES, null, 'held')])).budgets.b1
    assert.equal(h.committed.cachedInputTokens, 30000, 'an uncertain (held) request is charged in full in every class')
    const old = B.project(view({ requests: 10, tokens: 100000 }, [permit('p1', { requests: 1, tokens: 40000, costMicros: null }, { disposition: 'settled-trusted', usage: usage(100, 200, 0, 50) })])).budgets.b1
    assert.equal(old.committed.tokens, 350); assert.equal(old.remaining.cachedInputTokens, undefined, 'a budget without class limits does not bound them (old journals replay unchanged)')
    pass('without a class split all input counts as uncached (never cached); unknown or uncertain usage is charged in full in every class; old reservations and budgets replay unchanged')
  }
  {
    // pooled (NX-12): class limits bound the whole subtree and are not carved; children draw on the parent's pool
    const lim = (l) => B.validateLimits(l)
    const childPermit = (opId, budgetId, result) => ({ kind: 'model-permit', opId, state: 'succeeded', params: { budgetId, reserve: RES, attempt: 0, maxTotalTokens: null, agentId: budgetId }, outcome: { result } })
    const inflight = (opId, budgetId) => ({ kind: 'model-permit', opId, state: 'intended', params: { budgetId, reserve: RES, attempt: 0, maxTotalTokens: null, agentId: budgetId } })
    const v = { budgets: [
      { budgetId: 'root', parentBudgetId: null, ownerAgentId: 'controller', limits: lim({ requests: 100, tokens: 1000000, uncachedInputTokens: 400000, cachedInputTokens: 900000, outputTokens: 50000 }) },
      { budgetId: 'w', parentBudgetId: 'root', ownerAgentId: 'w', limits: lim({ requests: 80, tokens: 900000 }) },
      { budgetId: 'r', parentBudgetId: 'root', ownerAgentId: 'r', limits: lim({ requests: 1, tokens: 60000 }) },
      { budgetId: 'own', parentBudgetId: 'root', ownerAgentId: 'own', limits: lim({ requests: 5, tokens: 30000, outputTokens: 12000 }) },
    ], effects: [childPermit('p1', 'w', { disposition: 'settled-trusted', usage: usage(2000, 25000, 0, 3000) }), inflight('p2', 'r'), childPermit('p3', 'own', { disposition: 'settled-trusted', usage: usage(100, 0, 0, 4000) })], evidence: [] }
    const st = B.project(v)
    assert.deepEqual(st.problems, [], 'children without class limits are valid under a class-limited parent (nothing is carved)')
    const root = st.budgets.root
    assert.equal(root.remaining.uncachedInputTokens, 400000 - 2000 - 30000 - 100, 'the pool counts every descendant: settled usage and in-flight reservations')
    assert.equal(root.remaining.outputTokens, 50000 - 3000 - 10000 - 4000)
    assert.equal(root.remaining.cachedInputTokens, 900000 - 25000 - 30000 - 0)
    assert.equal(st.budgets.w.remaining.outputTokens, undefined, 'a child without its own class limit reports none (it is bounded by the pool)')
    assert.equal(st.budgets.own.remaining.outputTokens, 12000 - 4000, 'a child with its own class limit is bounded over its own subtree too')
    const spent = (dim) => Object.values(st.budgets).reduce((n, b) => n + b.committed[dim] + b.reserved[dim], 0)
    assert.equal(root.remaining.tokens, 1000000 - spent('tokens'), 'tokens are pooled: the root counts what every descendant spent, not what it was given')
    assert.equal(root.remaining.requests, root.limits.requests - spent('requests'), 'requests are pooled too')
    assert.deepEqual([...B.CARVED], ['costMicros']); assert.deepEqual([...B.POOLED], ['requests', 'tokens', ...B.TOKEN_CLASSES])
    pass('pooled: a class, request or token limit bounds its whole subtree (settled usage and in-flight reservations of every descendant); children need no share; only a monetary bound is carved')
  }
  // ── the real Controller: class limits configured on the task; the role scopes draw on that pool ──
  {
    const A = require('./lib/NovaAdaptiveHarness.cjs'); const H = require('./lib/NovaControllerHarness.cjs'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-d5-'))
    // an output class far below what proportional shares would need: the reviewer's proportional share would be ~1% of 120k, less than one reservation (the NX-12 defect)
    const b = A.boot(scratch, 'd5', { defaultBudget: { requests: 150, tokens: 3000000, uncachedInputTokens: 2000000, cachedInputTokens: 2000000, cacheWriteTokens: 2000000, outputTokens: 120000 } })
    const s = await H.submitTask(b.api, H.principals.ipc, b.d, 'd5', 'Fix add.js so add(2, 3) returns 5.')
    const ran = await b.api.novaRun(H.principals.ipc, { taskId: s.taskId, expectedRevision: s.revision })
    assert.equal(ran.ok, true, JSON.stringify(ran.error))
    const ver = await b.api.novaVerify(H.principals.ipc, { taskId: s.taskId, expectedRevision: ran.data.revision, checks: ['unit'] })
    assert.equal(ver.ok, true, JSON.stringify(ver.error))
    const v = b.core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId)
    const root = v.budgets.find((x) => x.parentBudgetId === null); const kids = v.budgets.filter((x) => x.parentBudgetId === root.budgetId)
    assert.equal(root.limits.outputTokens, 120000); assert.ok(kids.length >= 2 && kids.every((k) => k.limits.outputTokens === undefined), 'role scopes carry no carved class share')
    const permits = v.effects.filter((e) => e.kind === 'model-permit')
    const reviewer = permits.filter((e) => e.params.role === 'reviewer')
    assert.ok(reviewer.length >= 1 && reviewer.every((e) => e.state === 'succeeded'), 'the independent reviewer was admitted from the pool and answered: ' + JSON.stringify(permits.map((e) => [e.params.role, e.state])))
    assert.equal(ver.data.verdict, 'passed', 'verification passed with class limits active: ' + JSON.stringify(ver.data.verdict))
    const pool = b.core.nova.parts().admission.status({ kind: 'internal' }, s.taskId).budgets[root.budgetId].remaining
    const spent = permits.reduce((n, e) => n + (e.outcome && e.outcome.result && e.outcome.result.usage && e.outcome.result.usage.tokens.output || 0), 0)
    assert.ok(pool.outputTokens <= 120000 - spent, 'the task pool is charged by every role: ' + JSON.stringify({ pool: pool.outputTokens, spent }))
    // a class too small for one request's reservation: admission refuses the request before any provider contact
    const small = A.boot(scratch, 'd5small', { defaultBudget: { requests: 150, tokens: 3000000, cachedInputTokens: 1 } })
    const s2 = await H.submitTask(small.api, H.principals.ipc, small.d, 'd5s', 'Fix add.js so add(2, 3) returns 5.')
    await small.api.novaRun(H.principals.ipc, { taskId: s2.taskId, expectedRevision: s2.revision }).catch(() => {})
    const v2 = small.core.nova.parts().store.getTask({ kind: 'internal' }, s2.taskId)
    assert.equal(v2.effects.filter((e) => e.kind === 'model-permit' && /eng/.test(String(e.params && e.params.agentId))).length, 0, 'no worker permit was issued')
    await small.core.dispose()
    await b.core.dispose(); fs.rmSync(scratch, { recursive: true, force: true })
    pass('real Controller: with class limits on the task, the worker and the independent reviewer draw on one pool (the reviewer is admitted even where a proportional share would be below one reservation), verification passes, every role is charged to the pool; a class below one reservation refuses before any provider contact')
  }
  console.log('NexusNovaBudgetClasses: ' + passed + ' assertion groups passed.')
}
main().catch((error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

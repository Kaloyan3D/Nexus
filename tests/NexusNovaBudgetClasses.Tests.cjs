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
    // child shares: proportional to the child's tokens, floored; the children never exceed the parent; a class the parent leaves unlimited stays so
    const parent = { requests: 100, tokens: 1000000, uncachedInputTokens: 400000, cachedInputTokens: 9000000, cacheWriteTokens: null, outputTokens: 120000, costMicros: null, concurrent: null, retries: null }
    const w = B.withClassShares(parent, B.validateLimits({ requests: 80, tokens: 750000 })); const r = B.withClassShares(parent, B.validateLimits({ requests: 20, tokens: 250000 }))
    assert.deepEqual([w.uncachedInputTokens, w.cachedInputTokens, w.cacheWriteTokens, w.outputTokens], [300000, 6750000, undefined, 90000]); assert.deepEqual([r.uncachedInputTokens, r.outputTokens], [100000, 30000])
    assert.doesNotThrow(() => B.checkCarveOut(parent, [w], r)); assert.equal(B.withClassShares(parent, B.validateLimits({ requests: 1, tokens: 10, outputTokens: 5 })).outputTokens, 5, 'an explicit class limit is kept')
    pass('a child scope receives its proportional, floored share of each class limit (the carve-out rule holds); an explicit class limit is kept; an unlimited class stays unlimited')
  }
  // ── the real Controller: class limits configured, the router's role scopes carved, a request refused by the exhausted class ──
  {
    const A = require('./lib/NovaAdaptiveHarness.cjs'); const H = require('./lib/NovaControllerHarness.cjs'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-d5-'))
    const b = A.boot(scratch, 'd5', { defaultBudget: { requests: 150, tokens: 3000000, uncachedInputTokens: 2000000, cachedInputTokens: 2000000, cacheWriteTokens: 2000000, outputTokens: 600000 } })
    const s = await H.submitTask(b.api, H.principals.ipc, b.d, 'd5', 'Fix add.js so add(2, 3) returns 5.')
    await b.api.novaRun(H.principals.ipc, { taskId: s.taskId, expectedRevision: s.revision }).catch(() => {})
    const v = b.core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId)
    const root = v.budgets.find((x) => x.parentBudgetId === null); const kids = v.budgets.filter((x) => x.parentBudgetId === root.budgetId)
    assert.equal(root.limits.cachedInputTokens, 2000000); assert.ok(kids.length >= 2 && kids.every((k) => Number.isSafeInteger(k.limits.cachedInputTokens) && k.limits.cachedInputTokens <= 2000000), 'every role scope has its class shares')
    assert.ok(kids.reduce((n, k) => n + k.limits.outputTokens, 0) <= 600000, 'the role scopes never exceed the task')
    // a class too small for one request's reservation: admission refuses the request before any provider contact
    const small = A.boot(scratch, 'd5small', { defaultBudget: { requests: 150, tokens: 3000000, cachedInputTokens: 1000 } })
    const s2 = await H.submitTask(small.api, H.principals.ipc, small.d, 'd5s', 'Fix add.js so add(2, 3) returns 5.')
    await small.api.novaRun(H.principals.ipc, { taskId: s2.taskId, expectedRevision: s2.revision }).catch(() => {})
    const v2 = small.core.nova.parts().store.getTask({ kind: 'internal' }, s2.taskId)
    assert.equal(v2.effects.filter((e) => e.kind === 'model-permit' && /eng/.test(String(e.params && e.params.agentId))).length, 0, 'no worker permit was issued')
    await small.core.dispose()
    await b.core.dispose(); fs.rmSync(scratch, { recursive: true, force: true })
    pass('real Controller: a task with configured class limits carves every role scope its share (never more than the task); without them, budgets are as before')
  }
  console.log('NexusNovaBudgetClasses: ' + passed + ' assertion groups passed.')
}
main().catch((error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

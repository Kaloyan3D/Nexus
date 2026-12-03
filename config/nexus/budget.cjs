'use strict'

/**
 * nexus/budget — Nova (P3/N02) hierarchical budget contract. PURE: no IO, no
 * clock, no process state. All state is derived from an N01 task view (its
 * `budgets`, `effects` and `evidence`); nothing here is a second authority.
 *
 * Dimensions (null limit = unlimited):
 *   requests   number of authorized model calls            POOLED (owner decision 2026-12-03)
 *   tokens     UPPER-BOUND token units the executor must enforce  POOLED (owner decision 2026-12-03)
 *   costMicros UPPER-BOUND micro-USD, only when pricing is reliable  carved
 *   uncachedInputTokens, cachedInputTokens, cacheWriteTokens, outputTokens   POOLED (D5): the provider's physical token classes,
 *              each bounded on its own (a cached token is neither free nor unlimited). A request reserves its upper bound in EVERY class
 *              (any input token may arrive in any input class); settlement charges the provider-reported counts per class. A report that
 *              does not split its input charges all of it as UNCACHED (never as cached); an unknown report charges every reservation in full.
 *              Reasoning tokens are part of the output and are also recorded on their own. Absent class limits (null) are unlimited, so
 *              existing journals and budgets replay unchanged.
 *              Pooled, not carved (NX-12 finding): a class limit bounds everything spent in the scope's SUBTREE and is checked at the scope and
 *              every ancestor, so the task's class limits are one pool its role scopes draw from. Carving them (proportional shares) starved the
 *              one-request roles: a request reserves its full upper bound in every class, and a reviewer's share of a task's output class was
 *              smaller than one reservation. A child may still carry its own class limit; it is then checked over its own subtree too.
 *   concurrent in-flight (reserved or running) operations in the subtree  shared
 *   retries    admitted re-attempts of a logical operation in the subtree shared
 *
 * Carved dimensions: a child allocation moves capacity out of its parent
 * (parent available = limit - sum(child limits) - committed - reserved), so the
 * sum over any tree can never exceed the root and a child can never create
 * capacity. Shared dimensions are checked at the scope and every ancestor over
 * the whole subtree.
 *
 * Usage kinds are never conflated. A settlement carries tokens with a source
 * (`provider` | `estimate` | `unknown`) and cost with a source
 * (`provider-billed` | `estimate` | `unknown`). Only provider-reported tokens
 * and provider-billed cost reduce a charge below its reservation. Estimates and
 * unknowns are charged at the reservation upper bound. A subscription whose
 * calls report no usage is therefore charged in full and recorded as unknown,
 * never as zero.
 */

const C = require('./contracts.cjs')
const { NovaError } = C

const TOKEN_CLASSES = Object.freeze(['uncachedInputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'])
const DIMENSIONS = Object.freeze(['requests', 'concurrent', 'retries', 'tokens', 'costMicros', ...TOKEN_CLASSES])
// Owner decision 2026-12-03: requests and tokens are POOLED like the D5 classes. Fixed role carve-outs (an orchestrator's 4 requests of a
// task's 200) stopped healthy tasks with almost all of the task budget unused; the task's own limits remain the one hard ceiling, checked at
// every scope and every ancestor. Only a monetary bound is still carved.
const CARVED = Object.freeze(['costMicros'])
const POOLED = Object.freeze(['requests', 'tokens', ...TOKEN_CLASSES])
const ACCOUNTED = Object.freeze(['requests', 'tokens', 'costMicros', ...TOKEN_CLASSES])
const SHARED = Object.freeze(['concurrent', 'retries'])
const MAX = Number.MAX_SAFE_INTEGER

const TOKEN_SOURCES = Object.freeze(['provider', 'estimate', 'unknown'])
const COST_SOURCES = Object.freeze(['provider-billed', 'estimate', 'unknown'])
const DISPOSITIONS = Object.freeze(['settled-trusted', 'settled-incomplete', 'cancelled-before-execution', 'interrupted', 'provider-error'])
const PERMIT_KIND = 'model-permit'
const START_KIND = 'permit-start'

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

function validateLimits(limits) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new NovaError('BUDGET_INVALID', 'limits must be an object')
  const out = {}
  for (const key of Object.keys(limits)) if (!DIMENSIONS.includes(key)) throw new NovaError('BUDGET_INVALID', 'unknown budget dimension: ' + key)
  for (const dim of DIMENSIONS) {
    const value = limits[dim] === undefined ? null : limits[dim]
    if (value !== null && !isCount(value)) throw new NovaError('BUDGET_INVALID', dim + ' must be null or a non-negative integer')
    // D5 classes are stored only when set: a budget without them is byte-identical to one made before D5 (absent = unlimited)
    if (TOKEN_CLASSES.includes(dim) && value === null) continue
    out[dim] = value
  }
  return out
}

/** Structural carve-out rule, shared by the journal reducer and admission. */
function checkCarveOut(parentLimits, siblingLimits, childLimits) {
  for (const dim of CARVED) {
    const parent = parentLimits[dim] === undefined ? null : parentLimits[dim]
    if (parent === null) continue
    if (childLimits[dim] === null || childLimits[dim] === undefined) throw new NovaError('BUDGET_INVALID', 'a child of a finite ' + dim + ' budget needs a finite ' + dim + ' limit')
    const total = siblingLimits.reduce((sum, limits) => sum + (limits[dim] || 0), 0) + childLimits[dim]
    if (total > parent) throw new NovaError('BUDGET_EXCEEDS_PARENT', dim + ': children would total ' + total + ' of the parent\'s ' + parent)
  }
  // pooled dimensions are shared, not carved: a child may name up to its parent's whole limit, never more (the pool is the ceiling)
  for (const dim of POOLED) {
    const parent = parentLimits[dim] === undefined ? null : parentLimits[dim]
    const child = childLimits[dim] === undefined ? null : childLimits[dim]
    if (parent !== null && child !== null && child > parent) throw new NovaError('BUDGET_EXCEEDS_PARENT', dim + ': a child limit of ' + child + ' exceeds the parent\'s ' + parent)
  }
}

/**
 * A usage record of DSH's model service as a Nova usage report. DSH's `inputTokens` is the UNCACHED input; cache reads and writes are
 * separate, and all three were processed (and are billed or counted against an allowance) by the provider. `input` is their sum; `detail`
 * keeps each class, with null where the provider reported none. Undefined when the input or output count is missing.
 */
function usageFromDsh(usage) {
  if (!usage || !isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return undefined
  const optional = (v) => (isCount(v) ? v : null)
  const detail = { uncachedInput: usage.inputTokens, cacheRead: optional(usage.cacheReadTokens), cacheWrite: optional(usage.cacheWriteTokens), reasoning: optional(usage.reasoningTokens) }
  return { tokens: { input: detail.uncachedInput + (detail.cacheRead || 0) + (detail.cacheWrite || 0), output: usage.outputTokens, source: 'provider', detail }, cost: { source: 'unknown' } }
}

/** The classes of a provider token report: each a count or null, and together the reported input; otherwise they are not kept. */
function checkedDetail(detail, input, issues) {
  const keys = ['uncachedInput', 'cacheRead', 'cacheWrite', 'reasoning']
  const ok = detail && typeof detail === 'object' && keys.every((k) => detail[k] === null || isCount(detail[k])) && isCount(detail.uncachedInput) && detail.uncachedInput + (detail.cacheRead || 0) + (detail.cacheWrite || 0) === input
  if (!ok) { issues.push('tokens-detail-inconsistent'); return null }
  return Object.fromEntries(keys.map((k) => [k, detail[k]]))
}

/** Normalize a provider usage report; anything inconsistent degrades to unknown with an issue code. */
function normalizeUsage(usage, bounds = {}) {
  const issues = []
  const result = { tokens: { input: null, output: null, total: null, source: 'unknown' }, cost: { micros: null, source: 'unknown' }, issues }
  if (!usage || typeof usage !== 'object') { issues.push('usage-missing'); return result }
  const t = usage.tokens
  if (t && typeof t === 'object' && TOKEN_SOURCES.includes(t.source)) {
    if (t.source === 'provider') {
      const input = t.input; const output = t.output
      let total = t.total === undefined || t.total === null ? null : t.total
      if (![input, output].every(isCount) || (total !== null && !isCount(total))) issues.push('tokens-invalid')
      else if (total !== null && total !== input + output) issues.push('tokens-inconsistent-total')
      else if (bounds.maxTotalTokens !== undefined && input + output > bounds.maxTotalTokens) issues.push('tokens-exceed-model-limits')
      else {
        Object.assign(result.tokens, { input, output, total: input + output, source: 'provider' })
        const detail = t.detail === undefined ? null : checkedDetail(t.detail, input, issues)
        if (detail) result.tokens.detail = detail
      }
    } else if (t.source === 'estimate') {
      if ([t.input, t.output].every(isCount)) Object.assign(result.tokens, { input: t.input, output: t.output, total: t.input + t.output, source: 'estimate' })
      else issues.push('tokens-invalid')
    }
  } else issues.push('tokens-missing')
  const c = usage.cost
  if (c && typeof c === 'object' && COST_SOURCES.includes(c.source)) {
    if (c.source === 'provider-billed') { if (isCount(c.micros)) Object.assign(result.cost, { micros: c.micros, source: 'provider-billed' }); else issues.push('cost-invalid') }
    else if (c.source === 'estimate') { if (isCount(c.micros)) Object.assign(result.cost, { micros: c.micros, source: 'estimate' }); else issues.push('cost-invalid') }
  }
  return result
}

/** The deterministic charge of one operation, given its reservation and (optional) settlement. */
function chargeOf(reserve, state, settlement) {
  const classesOf = (r) => Object.fromEntries(TOKEN_CLASSES.map((k) => [k, isCount(r[k]) ? r[k] : 0]))   // a reservation made before D5 carries none
  const zero = { requests: 0, tokens: 0, costMicros: 0, ...Object.fromEntries(TOKEN_CLASSES.map((k) => [k, 0])), costKnown: true, tokensKnown: true, overrun: false }
  if (state === 'cancelled') return zero
  const full = { requests: reserve.requests, tokens: reserve.tokens, costMicros: reserve.costMicros === null ? 0 : reserve.costMicros, ...classesOf(reserve), costKnown: reserve.costMicros !== null, tokensKnown: false, overrun: false }
  if (state !== 'settled' || !settlement) return full
  const usage = settlement.usage
  const charge = { ...full }
  if (usage.tokens.source === 'provider') {
    charge.tokens = usage.tokens.total; charge.tokensKnown = true; charge.overrun = usage.tokens.total > reserve.tokens
    if (TOKEN_CLASSES.some((k) => isCount(reserve[k]))) {
      const d = usage.tokens.detail
      // no split reported: all input is charged as UNCACHED (conservative), never as cached
      const actual = { uncachedInputTokens: d ? d.uncachedInput : usage.tokens.input, cachedInputTokens: d ? (d.cacheRead || 0) : 0, cacheWriteTokens: d ? (d.cacheWrite || 0) : 0, outputTokens: usage.tokens.output }
      for (const k of TOKEN_CLASSES) { charge[k] = actual[k]; if (isCount(reserve[k]) && actual[k] > reserve[k]) charge.overrun = true }
    }
  }
  if (usage.cost.source === 'provider-billed') { charge.costMicros = usage.cost.micros; charge.costKnown = true; if (reserve.costMicros !== null && usage.cost.micros > reserve.costMicros) charge.overrun = true }
  return charge
}

/**
 * Derive the complete budget state from an N01 view. `problems` lists
 * structural inconsistencies (an unknown budget, a broken carve-out, a
 * malformed reservation); while any exist admission refuses the task.
 */
function project(view) {
  const problems = []
  const budgets = new Map()
  for (const budget of view.budgets || []) {
    budgets.set(budget.budgetId, {
      budgetId: budget.budgetId, parentBudgetId: budget.parentBudgetId, ownerAgentId: budget.ownerAgentId, limits: budget.limits, children: [],
      committed: Object.fromEntries(ACCOUNTED.map((d) => [d, 0])), reserved: Object.fromEntries(ACCOUNTED.map((d) => [d, 0])),
      direct: { inflight: 0, retries: 0 }, ledger: { authorizedCalls: 0, reportedTokens: 0, reportedReasoningTokens: 0, splitUnreportedCalls: 0, estimatedTokens: 0, unknownTokenCalls: 0, billedCostMicros: 0, estimatedCostMicros: 0, unknownCostCalls: 0, overruns: 0 },
      states: { reserved: 0, running: 0, settledTrusted: 0, settledIncomplete: 0, cancelled: 0, interrupted: 0, uncertain: 0, providerError: 0 },
    })
  }
  for (const entry of budgets.values()) {
    if (entry.parentBudgetId !== null) {
      const parent = budgets.get(entry.parentBudgetId)
      if (!parent) problems.push('orphan-budget:' + entry.budgetId); else parent.children.push(entry)
    }
  }
  for (const entry of budgets.values()) {
    if (!entry.children.length) continue
    for (const dim of CARVED) {
      if (entry.limits[dim] === null || entry.limits[dim] === undefined) continue
      const total = entry.children.reduce((sum, child) => sum + (child.limits[dim] || 0), 0)
      if (total > entry.limits[dim]) problems.push('carve-out-exceeds-parent:' + entry.budgetId + ':' + dim)
    }
  }
  const started = new Set((view.evidence || []).filter((e) => e.kind === START_KIND && e.trusted && e.operationId).map((e) => e.operationId))
  const operations = []
  for (const effect of view.effects || []) {
    if (effect.kind !== PERMIT_KIND) continue
    const p = effect.params
    const valid = p && budgets.has(p.budgetId) && p.reserve && isCount(p.reserve.requests) && isCount(p.reserve.tokens) && (p.reserve.costMicros === null || isCount(p.reserve.costMicros)) && isCount(p.attempt)
    if (!valid) { problems.push('malformed-reservation:' + effect.opId); continue }
    const b = budgets.get(p.budgetId)
    let state
    let settlement = null
    if (effect.state === 'intended') state = started.has(effect.opId) ? 'running' : 'reserved'
    else if (effect.state === 'held') state = effect.resolution ? 'interrupted' : 'uncertain'
    else {
      const result = effect.outcome && effect.outcome.result
      const disposition = result && DISPOSITIONS.includes(result.disposition) ? result.disposition : null
      if (!disposition && effect.resolution) state = 'interrupted'   // held, then resolved from trusted evidence: no usage, charged in full
      else if (!disposition) { problems.push('unknown-disposition:' + effect.opId); state = 'interrupted' }
      else if (disposition === 'cancelled-before-execution') state = 'cancelled'
      else if (disposition === 'settled-trusted' || disposition === 'settled-incomplete') {
        state = 'settled'
        // A model with no known context limit has maxTotalTokens null: that is "no bound", exactly as at settlement time
        // (admission.settle maps null to undefined). Passing null through would make every usage "exceed" a limit of 0.
        settlement = { disposition, usage: normalizeUsage(result.usage, { maxTotalTokens: p.maxTotalTokens === null ? undefined : p.maxTotalTokens }) }
      } else state = disposition === 'provider-error' ? 'provider-error' : 'interrupted'
    }
    const inflight = state === 'reserved' || state === 'running'
    const charge = inflight ? chargeOf(p.reserve, 'reserved') : chargeOf(p.reserve, state === 'settled' ? 'settled' : state === 'cancelled' ? 'cancelled' : 'charged', settlement)
    const bucket = inflight ? b.reserved : b.committed
    for (const d of ACCOUNTED) bucket[d] += charge[d] || 0
    if (inflight) b.direct.inflight += 1
    if (p.attempt > 0 && state !== 'cancelled') b.direct.retries += 1
    if (state !== 'cancelled') {
      b.ledger.authorizedCalls += 1
      if (charge.overrun) b.ledger.overruns += 1
      const usage = settlement && settlement.usage
      if (usage && usage.tokens.source === 'provider') { b.ledger.reportedTokens += usage.tokens.total; if (usage.tokens.detail && isCount(usage.tokens.detail.reasoning)) b.ledger.reportedReasoningTokens += usage.tokens.detail.reasoning; if (!usage.tokens.detail) b.ledger.splitUnreportedCalls += 1 }
      else if (usage && usage.tokens.source === 'estimate') { b.ledger.estimatedTokens += usage.tokens.total; b.ledger.unknownTokenCalls += 1 } else if (!inflight) b.ledger.unknownTokenCalls += 1
      if (usage && usage.cost.source === 'provider-billed') b.ledger.billedCostMicros += usage.cost.micros
      else { if (usage && usage.cost.source === 'estimate') b.ledger.estimatedCostMicros += usage.cost.micros; if (!inflight) b.ledger.unknownCostCalls += 1 }
    }
    const key = { reserved: 'reserved', running: 'running', settled: settlement && settlement.disposition === 'settled-trusted' ? 'settledTrusted' : 'settledIncomplete', cancelled: 'cancelled', interrupted: 'interrupted', uncertain: 'uncertain', 'provider-error': 'providerError' }[state]
    b.states[key] += 1
    operations.push({ opId: effect.opId, budgetId: p.budgetId, agentId: p.agentId, state, charge })
  }
  const subtree = (entry, acc = { inflight: 0, retries: 0, ...Object.fromEntries(POOLED.map((k) => [k, 0])) }) => {
    acc.inflight += entry.direct.inflight; acc.retries += entry.direct.retries
    for (const k of POOLED) acc[k] += entry.committed[k] + entry.reserved[k]
    for (const child of entry.children) subtree(child, acc)
    return acc
  }
  const out = {}
  for (const entry of budgets.values()) {
    const sub = subtree(entry)
    const remaining = {}
    for (const dim of CARVED) {
      const limit = entry.limits[dim] === undefined ? null : entry.limits[dim]
      const carved = entry.children.reduce((sum, child) => sum + (child.limits[dim] || 0), 0)
      remaining[dim] = limit === null ? null : limit - carved - entry.committed[dim] - entry.reserved[dim]
    }
    // pooled classes: what the whole subtree has committed and reserved; a class the budget does not bound is not reported (unlimited)
    for (const dim of POOLED) if (entry.limits[dim] !== undefined && entry.limits[dim] !== null) remaining[dim] = entry.limits[dim] - sub[dim]
    for (const dim of SHARED) remaining[dim] = entry.limits[dim] === null ? null : entry.limits[dim] - (dim === 'concurrent' ? sub.inflight : sub.retries)
    out[entry.budgetId] = {
      budgetId: entry.budgetId, parentBudgetId: entry.parentBudgetId, ownerAgentId: entry.ownerAgentId, limits: entry.limits,
      committed: { ...entry.committed }, reserved: { ...entry.reserved }, inflight: sub.inflight, retries: sub.retries, remaining,
      ledger: { ...entry.ledger }, states: { ...entry.states },
    }
  }
  return { budgets: out, operations, problems }
}

/** Ancestor chain, nearest first, starting with the budget itself. */
function chain(state, budgetId) {
  const out = []
  let current = state.budgets[budgetId]
  while (current) { out.push(current); current = current.parentBudgetId === null ? null : state.budgets[current.parentBudgetId] }
  return out
}

module.exports = {
  DIMENSIONS, CARVED, POOLED, SHARED, TOKEN_CLASSES, MAX, PERMIT_KIND, START_KIND, DISPOSITIONS, TOKEN_SOURCES, COST_SOURCES,
  validateLimits, checkCarveOut, normalizeUsage, usageFromDsh, chargeOf, project, chain, isCount,
}

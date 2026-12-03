'use strict'

/**
 * nexus/sentry-budget — the campaign BUDGET GOVERNOR for controlled real-provider Sentry qualification. Pure: no clock, no I/O, no network, no provider call.
 *
 * What it knows: the OWNER'S limits and the OWNER'S price table, and what Sentry REPORTS (per-agent provider usage: input/output/cached tokens, turns, duration).
 * What it never does: invent a number. A missing usage figure is UNKNOWN, never zero; a missing price makes the cost UNKNOWN, never free; and an unknown figure is
 * accounted at its WORST CASE (the per-run cap) when the remaining budget is computed, so missing data can only make the governor stricter.
 * Sentry itself reports tokens, not money: every dollar figure here is an ESTIMATE from `tokens × the owner's price`, labelled as such.
 *
 * Enforcement points (the caller wires them): `admit()` before a run is started (refuses when even the worst case does not fit), `guard()` while a run is monitored
 * (asks for a cancellation when reported tokens exceed the per-run cap or what is left of the campaign), `observeRun()` after a run (records provider-reported usage),
 * `stopReason()` between runs (campaign-wide stop rules). A hard spend cap on the provider key itself remains the last line and is not replaceable by this module.
 */

const crypto = require('node:crypto')

const SCHEMA = 'nexus.sentry-budget/1'
const USAGE_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'cachedInputTokens', 'turns', 'durationMs'])
const LIMIT_KEYS = Object.freeze(['maxRuns', 'maxRunsPerScenario', 'maxCampaignTokens', 'maxCampaignUsd', 'maxRunTokens', 'maxAgentTokens', 'maxRunUsd', 'maxRunWallMs', 'maxCampaignWallMs', 'maxConsecutiveRejected'])
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))
const isCount = (n) => Number.isInteger(n) && n >= 0
const isPos = (n) => Number.isFinite(n) && n > 0

/** Validate limits and prices. Returns { ok, problems, limits, prices, digest }. */
function normalize({ limits, prices } = {}) {
  const problems = []
  const L = { ...(limits || {}) }
  for (const k of Object.keys(L)) if (!LIMIT_KEYS.includes(k)) problems.push('unknown limit: ' + k)
  for (const k of ['maxRuns', 'maxRunsPerScenario', 'maxCampaignTokens', 'maxRunTokens', 'maxAgentTokens', 'maxRunWallMs', 'maxCampaignWallMs', 'maxConsecutiveRejected']) if (L[k] === undefined || !isPos(L[k])) problems.push('limit ' + k + ' must be a positive number')
  for (const k of ['maxCampaignUsd', 'maxRunUsd']) if (L[k] === undefined || !isPos(L[k])) problems.push('limit ' + k + ' must be a positive number (USD, an estimate)')
  if (isPos(L.maxAgentTokens) && isPos(L.maxRunTokens) && L.maxAgentTokens > L.maxRunTokens) problems.push('maxAgentTokens cannot exceed maxRunTokens')
  if (isPos(L.maxRunTokens) && isPos(L.maxCampaignTokens) && L.maxRunTokens > L.maxCampaignTokens) problems.push('maxRunTokens cannot exceed maxCampaignTokens')
  if (isPos(L.maxRunUsd) && isPos(L.maxCampaignUsd) && L.maxRunUsd > L.maxCampaignUsd) problems.push('maxRunUsd cannot exceed maxCampaignUsd')
  const P = {}
  for (const [model, p] of Object.entries(prices || {})) {
    if (!p || typeof p !== 'object') { problems.push('price of ' + model + ' is not an object'); continue }
    if (p.currency !== 'USD') problems.push('price of ' + model + ' must be in USD')
    for (const k of ['inputPerMTok', 'outputPerMTok']) if (!(Number.isFinite(p[k]) && p[k] >= 0)) problems.push('price of ' + model + ': ' + k + ' must be a non-negative number')
    if (p.cachedInputPerMTok !== undefined && !(Number.isFinite(p.cachedInputPerMTok) && p.cachedInputPerMTok >= 0)) problems.push('price of ' + model + ': cachedInputPerMTok must be a non-negative number')
    if (typeof p.source !== 'string' || p.source.trim() === '') problems.push('price of ' + model + ' must name its source (the owner confirms it from the provider\'s current price page)')
    if (typeof p.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.asOf)) problems.push('price of ' + model + ' must carry an asOf date (YYYY-MM-DD)')
    P[model] = { currency: 'USD', inputPerMTok: p.inputPerMTok, cachedInputPerMTok: p.cachedInputPerMTok === undefined ? p.inputPerMTok : p.cachedInputPerMTok, outputPerMTok: p.outputPerMTok, source: p.source, asOf: p.asOf }
  }
  return { ok: problems.length === 0, problems, limits: Object.freeze(L), prices: Object.freeze(P), digest: sha256(canonical({ L, P })) }
}

/** Provider-reported usage of one agent run → numbers, with every absent field kept UNKNOWN (null). */
function readUsage(u) {
  const out = {}
  for (const k of USAGE_FIELDS) out[k] = u && isCount(u[k]) ? u[k] : null
  return out
}
const totalOf = (u) => (u.inputTokens === null && u.outputTokens === null ? null : (u.inputTokens || 0) + (u.outputTokens || 0))
/** Estimated USD of one agent's usage; null (unknown) when the price or the tokens are unknown. Cached input tokens are charged at the cached price and not twice. */
function costOf(usage, price) {
  if (!price || usage.inputTokens === null || usage.outputTokens === null) return null
  const cached = usage.cachedInputTokens === null ? 0 : Math.min(usage.cachedInputTokens, usage.inputTokens)
  return ((usage.inputTokens - cached) * price.inputPerMTok + cached * price.cachedInputPerMTok + usage.outputTokens * price.outputPerMTok) / 1e6
}
/** The most expensive way `tokens` could be priced under this model (all input at the dearer of input/output): the projection used before a run. */
const worstUsd = (tokens, price) => (price ? (tokens * Math.max(price.inputPerMTok, price.outputPerMTok, price.cachedInputPerMTok)) / 1e6 : null)

/**
 * @param {{limits:object, prices:object, modelOf?:(stackId:string)=>string}} config `modelOf` maps a Sentry agent stack to the key of its price (default: the stack id)
 */
function createBudget(config) {
  const n = normalize(config)
  if (!n.ok) throw new Error('invalid campaign budget: ' + n.problems.join('; '))
  const L = n.limits; const modelOf = (config && config.modelOf) || ((s) => s)
  const runs = []; const open = new Map()
  let consecutiveRejected = 0; let campaignWallMs = 0

  const priceOfStack = (stackId) => n.prices[modelOf(stackId)] || null
  /** Tokens/USD a run COSTS the remaining budget: its reported figure, or the per-run cap when the figure is unknown (never zero). */
  const accounted = (r) => ({ tokens: r.tokens === null ? L.maxRunTokens : r.tokens, usd: r.usd === null ? L.maxRunUsd : r.usd })
  const spent = () => runs.reduce((s, r) => { const a = accounted(r); return { tokens: s.tokens + a.tokens, usd: s.usd + a.usd } }, { tokens: 0, usd: 0 })
  const remaining = () => { const s = spent(); return { tokens: Math.max(0, L.maxCampaignTokens - s.tokens), usd: Math.max(0, L.maxCampaignUsd - s.usd), runs: Math.max(0, L.maxRuns - runs.length), wallMs: Math.max(0, L.maxCampaignWallMs - campaignWallMs) } }

  /** Campaign-wide stop rules, evaluated between runs. Returns null or { code, reason }. */
  function stopReason() {
    const r = remaining()
    if (r.runs <= 0) return { code: 'max-runs', reason: 'the campaign run limit (' + L.maxRuns + ') is reached' }
    if (r.tokens <= 0) return { code: 'campaign-tokens', reason: 'the campaign token budget is spent' }
    if (r.usd <= 0) return { code: 'campaign-usd', reason: 'the campaign cost estimate budget is spent' }
    if (r.wallMs <= 0) return { code: 'campaign-wall-clock', reason: 'the campaign wall-clock limit is reached' }
    if (consecutiveRejected >= L.maxConsecutiveRejected) return { code: 'consecutive-rejected', reason: consecutiveRejected + ' consecutive runs produced unusable evidence: stop and investigate' }
    return null
  }

  /** Before a run starts: does even its WORST CASE fit? Missing prices refuse the run (a cost that cannot be projected cannot be bounded). */
  function admit({ scenarioId, stackIds, kind = 'scan' }) {
    const reasons = []
    if (typeof scenarioId !== 'string' || !scenarioId) reasons.push('a run names its scenario')
    if (!Array.isArray(stackIds) || stackIds.length === 0) reasons.push('a run names at least one agent stack')
    const stop = stopReason(); if (stop) reasons.push(stop.code)
    const perScenario = runs.filter((r) => r.scenarioId === scenarioId).length
    if (perScenario >= L.maxRunsPerScenario) reasons.push('scenario-run-limit')
    let worstTokens = 0; let worstCost = 0; const unpriced = []
    for (const s of stackIds || []) { worstTokens += L.maxAgentTokens; const w = worstUsd(L.maxAgentTokens, priceOfStack(s)); if (w === null) unpriced.push(s); else worstCost += w }
    if (unpriced.length) reasons.push('price-unknown:' + unpriced.join(','))
    worstTokens = Math.min(worstTokens, L.maxRunTokens); worstCost = Math.min(worstCost, L.maxRunUsd)
    const r = remaining()
    if (worstTokens > r.tokens) reasons.push('worst-case-tokens-exceed-the-remaining-budget')
    if (!unpriced.length && worstCost > r.usd) reasons.push('worst-case-cost-exceeds-the-remaining-budget')
    return { allow: reasons.length === 0, reasons, kind, projected: { worstCaseTokens: worstTokens, worstCaseUsd: unpriced.length ? null : Number(worstCost.toFixed(6)) }, remaining: r }
  }
  function begin({ runId, scenarioId, stackIds, startedWallMs }) { open.set(runId, { scenarioId, stackIds: [...stackIds], startedWallMs: startedWallMs || 0 }) }

  /** While a run is monitored: `status` is `run status`'s `tokens` object (any field may be absent) and `elapsedMs` the run's wall time. */
  function guard({ runId, tokens, elapsedMs }) {
    const o = open.get(runId); if (!o) return { cancel: false }
    const total = tokens && isCount(tokens.totalTokens) ? tokens.totalTokens : (tokens && (isCount(tokens.inputTokens) || isCount(tokens.outputTokens)) ? (tokens.inputTokens || 0) + (tokens.outputTokens || 0) : null)
    const r = remaining()
    if (isCount(elapsedMs) && elapsedMs > L.maxRunWallMs) return { cancel: true, code: 'run-wall-clock', reason: 'the run exceeded ' + L.maxRunWallMs + ' ms' }
    if (isCount(elapsedMs) && elapsedMs > r.wallMs) return { cancel: true, code: 'campaign-wall-clock', reason: 'the campaign wall-clock limit would be exceeded' }
    if (total === null) return { cancel: false, usageKnown: false }
    if (total > L.maxRunTokens) return { cancel: true, code: 'run-tokens', reason: 'reported tokens ' + total + ' exceed the per-run cap ' + L.maxRunTokens }
    if (total > r.tokens) return { cancel: true, code: 'campaign-tokens', reason: 'reported tokens ' + total + ' exceed what is left of the campaign' }
    let usd = 0; let priced = true
    for (const s of o.stackIds) { const w = worstUsd(1, priceOfStack(s)); if (w === null) priced = false }
    if (priced) { const per = Math.max(...o.stackIds.map((s) => worstUsd(1, priceOfStack(s)))); usd = per * total; if (usd > L.maxRunUsd) return { cancel: true, code: 'run-usd', reason: 'the estimated cost ' + usd.toFixed(4) + ' USD exceeds the per-run cap ' + L.maxRunUsd } }
    return { cancel: false, usageKnown: true, totalTokens: total }
  }

  /** After a run: record what the provider reported. `outcome` is the Nexus disposition (usable evidence or not). */
  function observeRun({ runId, scenarioId, agents, wallMs, outcome, kind = 'scan' }) {
    const per = []; let tokens = 0; let tokensKnown = true; let usd = 0; let usdKnown = true
    for (const a of agents || []) {
      const usage = readUsage(a.usage); const t = totalOf(usage); const c = costOf(usage, priceOfStack(a.stackId))
      per.push({ stackId: a.stackId, usage, totalTokens: t, estimatedUsd: c === null ? null : Number(c.toFixed(6)), priced: priceOfStack(a.stackId) !== null })
      if (t === null) tokensKnown = false; else tokens += t
      if (c === null) usdKnown = false; else usd += c
    }
    if (!agents || agents.length === 0) { tokensKnown = false; usdKnown = false }
    const rec = { runId, scenarioId: scenarioId || (open.get(runId) || {}).scenarioId, kind, outcome: outcome || 'unknown', agents: per, tokens: tokensKnown ? tokens : null, usd: usdKnown ? Number(usd.toFixed(6)) : null, wallMs: isCount(wallMs) ? wallMs : null }
    runs.push(rec); open.delete(runId)
    campaignWallMs += isCount(wallMs) ? wallMs : L.maxRunWallMs
    consecutiveRejected = ['evidence-accepted', 'accepted', 'usable'].includes(rec.outcome) ? 0 : consecutiveRejected + 1
    return rec
  }

  function summary() {
    const s = spent(); const byScenario = {}; const byStack = {}
    for (const r of runs) {
      const a = accounted(r); const sc = byScenario[r.scenarioId] || (byScenario[r.scenarioId] = { runs: 0, tokens: 0, usd: 0 }); sc.runs += 1; sc.tokens += a.tokens; sc.usd = Number((sc.usd + a.usd).toFixed(6))
      for (const g of r.agents) { const b = byStack[g.stackId] || (byStack[g.stackId] = { runs: 0, tokens: 0, usd: 0, usageUnknownRuns: 0 }); b.runs += 1; if (g.totalTokens === null) b.usageUnknownRuns += 1; else b.tokens += g.totalTokens; if (g.estimatedUsd !== null) b.usd = Number((b.usd + g.estimatedUsd).toFixed(6)) }
    }
    return { schema: SCHEMA, digest: n.digest, limits: L, runs: runs.length, accountedTokens: s.tokens, accountedUsdEstimate: Number(s.usd.toFixed(6)), unknownUsageRuns: runs.filter((r) => r.tokens === null).map((r) => r.runId), unpricedStacks: [...new Set(runs.flatMap((r) => r.agents.filter((g) => !g.priced).map((g) => g.stackId)))], byScenario, byStack, remaining: remaining(), stop: stopReason(), note: 'USD figures are estimates from provider-reported tokens and the owner-supplied price table; Sentry reports no cost.' }
  }
  return Object.freeze({ digest: n.digest, limits: L, admit, begin, guard, observeRun, stopReason, summary, remaining })
}

module.exports = { createBudget, normalize, readUsage, costOf, worstUsd, SCHEMA, LIMIT_KEYS, USAGE_FIELDS }

'use strict'

/**
 * nexus/sentry-qualification-ledger — the SINGLE-MODEL qualification ledger: one shared ledger for every Nexus and Sentry request of the campaign, a
 * hard model policy, and the corrections the OpenCode harness needs before its figures can be priced. Pure: no clock, no I/O, no network, no provider call.
 * It wraps the budget governor (`sentry-budget.cjs`, unchanged) instead of editing it.
 *
 * Why a wrapper (facts verified against the audited Sentry 2.0.1 / OpenCode 1.18.32 runtime with a loopback Responses server, no provider):
 *  1. OpenCode reports `input` EXCLUDING cached tokens and `output` EXCLUDING reasoning tokens (`reasoning` is a separate field that Sentry's wire parser drops).
 *     Sentry therefore reports `inputTokens` = uncached input, `cachedInputTokens` = cache read+write and `outputTokens` = VISIBLE output only.
 *     The provider bills reasoning as output, so Sentry's figure is a LOWER BOUND for a reasoning model. The governor prices `inputTokens` as the whole prompt
 *     with `cachedInputTokens` as its cached part, so this module converts (input + cached) before pricing, and scales output by an explicit, labelled
 *     `outputFactor` (an ASSUMPTION until the owner reconciles one stage against the provider's own usage page; never below 1).
 *  2. Nexus requests report one provider total; with no input/output split they are priced at the dearer rate (conservative).
 *
 * The model policy is not a preference: any agent run or request that names another provider/model is a VIOLATION that stops the campaign (no fallback).
 */

const Budget = require('./sentry-budget.cjs')

const SCHEMA = 'nexus.sentry-qualification-ledger/1'
const isCount = (n) => Number.isInteger(n) && n >= 0
const isName = (s) => typeof s === 'string' && /^[A-Za-z0-9._:/@+-]{1,128}$/.test(s)

function normalizePolicy(raw) {
  const problems = []
  const p = raw || {}
  for (const k of ['provider', 'model', 'sentryModelId', 'sentryStackId', 'nexusStackId']) if (!isName(p[k])) problems.push('policy.' + k + ' is required')
  if (isName(p.provider) && isName(p.model) && isName(p.sentryModelId) && p.sentryModelId !== p.provider + '/' + p.model) problems.push('policy.sentryModelId must be provider/model')
  if (p.fallbackAllowed !== false) problems.push('policy.fallbackAllowed must be false: no model fallback is authorized')
  if (p.qaAgents !== 1) problems.push('policy.qaAgents must be exactly 1')
  return { ok: problems.length === 0, problems, policy: Object.freeze({ provider: p.provider, model: p.model, sentryModelId: p.sentryModelId, sentryStackId: p.sentryStackId, nexusStackId: p.nexusStackId, fallbackAllowed: false, qaAgents: 1 }) }
}

/**
 * @param {{limits:object, prices:object, policy:object, outputFactor?:number, allowFake?:boolean}} config
 *   `allowFake` is for the dry run only: a fake agent's identity is accepted (and recorded as fake), never in real mode.
 */
function createQualificationLedger(config) {
  const np = normalizePolicy(config && config.policy)
  if (!np.ok) throw new Error('invalid qualification model policy: ' + np.problems.join('; '))
  const policy = np.policy
  const budget = Budget.createBudget({ limits: config.limits, prices: config.prices })
  const priceOf = (stackId) => Budget.normalize({ limits: config.limits, prices: config.prices }).prices[stackId] || null
  let outputFactor = Number.isFinite(config.outputFactor) && config.outputFactor >= 1 ? config.outputFactor : 1
  let factorSource = Number.isFinite(config.outputFactor) && config.outputFactor >= 1 ? 'configured-assumption' : 'none'
  const allowFake = config.allowFake === true
  const violations = []
  const raw = []   // per observed run: the visible components BEFORE the factor, for reconciliation
  const violate = (code, detail) => { violations.push({ code, ...detail }); return { ok: false, code } }

  /** Is this the authorized provider/model? Sentry names the effective id (`provider/model`); Nexus names provider and model separately. */
  function checkIdentity({ side, provider, modelId, fake = false }) {
    if (fake) return allowFake ? { ok: true, fake: true } : violate('fake-identity-in-real-mode', { side })
    if (side === 'sentry') {
      if (typeof modelId !== 'string' || modelId === '') return violate('model-identity-missing', { side })
      if (modelId !== policy.sentryModelId) return violate('unauthorized-model', { side, saw: String(modelId).slice(0, 80) })
      if (provider && provider !== policy.provider) return violate('unauthorized-provider', { side, saw: String(provider).slice(0, 40) })
      return { ok: true }
    }
    if (side === 'nexus') {
      const m = String(modelId || '').replace(new RegExp('^' + policy.provider + '/'), '')
      if (provider !== policy.provider) return violate('unauthorized-provider', { side, saw: String(provider).slice(0, 40) })
      if (m !== policy.model) return violate('unauthorized-model', { side, saw: String(modelId).slice(0, 80) })
      return { ok: true }
    }
    return violate('unknown-side', { side })
  }

  /** Sentry usage (OpenCode semantics) → the governor's convention, with the output factor applied to the visible output. */
  function convertSentryUsage(u) {
    const r = Budget.readUsage(u)
    const input = r.inputTokens; const cached = r.cachedInputTokens; const out = r.outputTokens
    const prompt = input === null ? null : input + (cached === null ? 0 : cached)
    return { raw: { input, cached, out }, usage: { inputTokens: prompt, outputTokens: out === null ? null : Math.ceil(out * outputFactor), cachedInputTokens: cached, turns: r.turns, durationMs: r.durationMs } }
  }

  function observeSentryRun({ runId, scenarioId, kind = 'scan', agents, wallMs, outcome }) {
    const checked = []
    const converted = (agents || []).map((a) => {
      const id = checkIdentity({ side: 'sentry', provider: a.provider, modelId: a.modelId, fake: a.fake === true })
      checked.push(id)
      const c = convertSentryUsage(a.usage)
      raw.push({ runId, scenarioId, stackId: a.stackId, ...c.raw })
      return { stackId: a.stackId, usage: c.usage }
    })
    if ((agents || []).length > 1) violate('more-than-one-qa-agent', { runId })
    const rec = budget.observeRun({ runId, scenarioId, kind, agents: converted, wallMs, outcome })
    return { ...rec, identityOk: checked.every((c) => c.ok) }
  }

  /** A Nexus Nova task (all its provider requests): the provider-reported total only; unknown token calls make the figure unknown (worst case). */
  function observeNexusTask({ runId, scenarioId, provider, model, reportedModel, reportedTotalTokens, unknownTokenCalls = 0, wallMs, outcome }) {
    const id = checkIdentity({ side: 'nexus', provider, modelId: model })
    const rep = reportedModel === undefined || reportedModel === null ? { ok: true } : checkIdentity({ side: 'nexus', provider, modelId: reportedModel })
    const known = isCount(reportedTotalTokens) && unknownTokenCalls === 0
    const usage = known ? { inputTokens: 0, outputTokens: reportedTotalTokens } : {}   // all tokens at the output rate: the dearer one
    raw.push({ runId, scenarioId, stackId: policy.nexusStackId, input: 0, cached: 0, out: known ? reportedTotalTokens : null, nexus: true })
    const rec = budget.observeRun({ runId, scenarioId, kind: 'nexus-task', agents: [{ stackId: policy.nexusStackId, usage }], wallMs, outcome })
    return { ...rec, identityOk: id.ok && rep.ok }
  }

  /** The guard reads Sentry's live `tokens`: apply the same conversion so a run is judged on what it probably costs, not on the visible part only. */
  function guard({ runId, tokens, elapsedMs }) {
    let t = tokens
    if (tokens && typeof tokens === 'object') {
      const input = isCount(tokens.inputTokens) ? tokens.inputTokens : null; const cached = isCount(tokens.cachedInputTokens) ? tokens.cachedInputTokens : 0; const out = isCount(tokens.outputTokens) ? tokens.outputTokens : null
      if (input !== null || out !== null) t = { inputTokens: (input || 0) + cached, outputTokens: out === null ? undefined : Math.ceil(out * outputFactor) }
    }
    return budget.guard({ runId, tokens: t, elapsedMs })
  }

  /**
   * Reconciliation against the provider's OWN usage page: the owner reads the stage's USD there. The visible components of the stage's Sentry runs are priced
   * exactly; the remainder is attributed to output (reasoning is billed as output) and becomes the factor for LATER stages (never below 1).
   */
  function reconcile({ providerReportedUsd, rows: given }) {
    if (!(Number.isFinite(providerReportedUsd) && providerReportedUsd >= 0)) return { ok: false, code: 'RECONCILIATION_INVALID' }
    const source = Array.isArray(given) ? given : raw   // a later process reconciles a stage another process ran, from that stage's recorded visible components
    const rows = source.filter((r) => !r.nexus)
    const nexusRows = source.filter((r) => r.nexus)
    const price = priceOf(policy.sentryStackId); const nprice = priceOf(policy.nexusStackId)
    if (!price || !nprice) return { ok: false, code: 'PRICE_UNKNOWN' }
    if (rows.some((r) => r.input === null || r.out === null)) return { ok: false, code: 'USAGE_UNKNOWN_IN_STAGE' }
    let fixedUsd = 0; let outTokens = 0
    for (const r of rows) { fixedUsd += (r.input * price.inputPerMTok + (r.cached || 0) * price.cachedInputPerMTok) / 1e6; outTokens += r.out }
    for (const r of nexusRows) fixedUsd += ((r.out === null ? 0 : r.out) * Math.max(nprice.inputPerMTok, nprice.outputPerMTok)) / 1e6
    const visibleOutUsd = (outTokens * price.outputPerMTok) / 1e6
    const visibleUsd = fixedUsd + visibleOutUsd
    let measured = 1
    if (outTokens > 0 && visibleOutUsd > 0) measured = Math.max(1, (providerReportedUsd - fixedUsd) / visibleOutUsd)
    const before = outputFactor
    if (Number.isFinite(measured)) { outputFactor = measured; factorSource = 'measured-by-reconciliation' }
    return { ok: true, visibleEstimateUsd: Number(visibleUsd.toFixed(8)), providerReportedUsd, ratioProviderToVisible: visibleUsd > 0 ? Number((providerReportedUsd / visibleUsd).toFixed(4)) : null, outputFactorBefore: before, outputFactorAfter: outputFactor }
  }

  function summary() {
    const s = budget.summary()
    return { ...s, schema: SCHEMA, policy, outputFactor, outputFactorSource: factorSource, estimateKind: factorSource === 'measured-by-reconciliation' ? 'estimate-calibrated-to-the-provider-usage-page' : 'LOWER-BOUND-ESTIMATE: Sentry omits reasoning tokens; the factor is an unreconciled assumption', violations: violations.map((v) => ({ ...v })), visibleComponents: raw.length }
  }

  return Object.freeze({
    policy, digest: budget.digest, limits: budget.limits,
    admit: budget.admit, begin: budget.begin, stopReason: budget.stopReason, remaining: budget.remaining,
    guard, observeSentryRun, observeNexusTask, checkIdentity, reconcile, summary,
    violations: () => violations.map((v) => ({ ...v })),
    outputFactor: () => outputFactor, rawRows: () => raw.map((r) => ({ ...r })),
  })
}

module.exports = { createQualificationLedger, normalizePolicy, SCHEMA }

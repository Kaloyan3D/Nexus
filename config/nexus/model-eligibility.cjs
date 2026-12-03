'use strict'

/**
 * nexus/model-eligibility — Nova (P3/N02) provider-agnostic model eligibility.
 *
 * ELIGIBILITY IS NOT SELECTION. `check()` answers one question about one
 * requested route: "may this role use this provider/model, with these
 * capabilities and these limits, right now?". It never chooses, ranks, falls
 * back or substitutes; choosing among eligible routes is the future Nova
 * orchestrator's job. The catalog is data supplied by trusted host code (it can
 * be built from the Nexus model registry with `catalogFromModelRegistry`, and a
 * `routeCheck` hook lets the host bind the registry's resolver/route
 * verification); nothing here names a preferred or default model, and no
 * existing Muse/Dual route is read or changed.
 *
 * Accounting characteristics are part of the entry because budget enforcement
 * depends on them: whether usage is reported by the provider, whether the
 * provider bills per request or against a subscription, and whether pricing is
 * reliable enough to derive a monetary upper bound. Unknown stays unknown.
 */

const C = require('./contracts.cjs')
const { NovaError } = C

const CAPABILITIES = Object.freeze(['tool-calling', 'reasoning', 'vision', 'streaming', 'json-object'])
const BILLING = Object.freeze(['metered', 'subscription', 'unknown'])
const USAGE_REPORTING = Object.freeze(['provider', 'partial', 'none'])
const NAME = /^[A-Za-z0-9._:/@+-]{1,128}$/
const isCount = (v) => Number.isSafeInteger(v) && v >= 0

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') throw new NovaError('CATALOG_INVALID', 'catalog entry must be an object')
  if (!NAME.test(String(raw.provider)) || !NAME.test(String(raw.model))) throw new NovaError('CATALOG_INVALID', 'provider and model identities are required')
  const caps = Array.isArray(raw.capabilities) ? raw.capabilities : []
  if (!caps.every((c) => CAPABILITIES.includes(c))) throw new NovaError('CATALOG_INVALID', 'unknown capability on ' + raw.provider + '/' + raw.model)
  const limits = raw.limits || {}
  for (const key of ['contextTokens', 'maxOutputTokens']) if (limits[key] !== undefined && limits[key] !== null && !isCount(limits[key])) throw new NovaError('CATALOG_INVALID', key + ' must be a non-negative integer')
  const billing = raw.billing === undefined ? 'unknown' : raw.billing
  const reporting = raw.usageReporting === undefined ? 'none' : raw.usageReporting
  if (!BILLING.includes(billing) || !USAGE_REPORTING.includes(reporting)) throw new NovaError('CATALOG_INVALID', 'invalid billing or usageReporting on ' + raw.provider + '/' + raw.model)
  let pricing = null
  if (raw.pricing) {
    const p = raw.pricing
    if (p.reliable !== true || !isCount(p.inputMicrosPerMTok) || !isCount(p.outputMicrosPerMTok)) throw new NovaError('CATALOG_INVALID', 'pricing must be reliable with integer micro-USD per million tokens, or absent')
    pricing = { reliable: true, inputMicrosPerMTok: p.inputMicrosPerMTok, outputMicrosPerMTok: p.outputMicrosPerMTok, source: String(p.source || 'unspecified').slice(0, 80) }
  }
  return Object.freeze({
    provider: raw.provider, model: raw.model, available: raw.available !== false, capabilities: Object.freeze([...new Set(caps)]),
    roles: Array.isArray(raw.roles) ? Object.freeze([...raw.roles]) : null,
    limits: Object.freeze({ contextTokens: limits.contextTokens === undefined ? null : limits.contextTokens, maxOutputTokens: limits.maxOutputTokens === undefined ? null : limits.maxOutputTokens }),
    usageReporting: reporting, billing, pricing,
  })
}

/**
 * @param {object} options
 * @param {object[]} options.catalog entries (see normalizeEntry)
 * @param {{allowProviders?:string[], denyProviders?:string[]}} [options.restrictions] user-approved provider restrictions
 * @param {(provider:string, model:string)=>({ok:boolean, code?:string})} [options.routeCheck] host binding to the registry's route verification
 * @param {'required'|'optional'} [options.verification] `required` is the default and the production rule. `optional` (the DEVELOPMENT
 *   activation only) drops the per-model role allowlist and recorded-capability prerequisites, and admits a route outside the catalog when
 *   `declared` says it exists now. Provider restrictions, revocation, availability, limits, budgets and permits are unchanged.
 * @param {(provider:string, model:string)=>(object|null)} [options.declared] `optional` only: the live facts of a declared route
 *   ({contextTokens, maxOutputTokens, usageReporting, billing}), or null when it does not exist
 */
function createModelPolicy(options) {
  const entries = new Map()
  for (const raw of options.catalog || []) { const e = normalizeEntry(raw); entries.set(e.provider + '\n' + e.model, e) }
  const revoked = new Set()
  let restrictions = { allowProviders: null, denyProviders: [] }
  const setRestrictions = (r = {}) => {
    for (const key of ['allowProviders', 'denyProviders']) if (r[key] !== undefined && r[key] !== null && !(Array.isArray(r[key]) && r[key].every((x) => typeof x === 'string'))) throw new NovaError('CATALOG_INVALID', key + ' must be a list of provider ids')
    restrictions = { allowProviders: r.allowProviders ? [...r.allowProviders] : null, denyProviders: r.denyProviders ? [...r.denyProviders] : [] }
  }
  setRestrictions(options.restrictions)
  const routeCheck = typeof options.routeCheck === 'function' ? options.routeCheck : null
  const optional = options.verification === 'optional'
  const declared = optional && typeof options.declared === 'function' ? options.declared : null
  /** An unrecorded route that exists now. Nothing about it is claimed: no capability, no price. */
  function declaredEntry(provider, model) {
    let facts = null
    try { facts = declared ? declared(provider, model) : null } catch { facts = null }
    if (!facts) return null
    try { return normalizeEntry({ provider, model, capabilities: [], roles: null, limits: { contextTokens: facts.contextTokens, maxOutputTokens: facts.maxOutputTokens }, usageReporting: facts.usageReporting || 'partial', billing: facts.billing || 'unknown' }) } catch { return null }
  }

  /**
   * @returns {{ok:true, entry:object} | {ok:false, decision:'model-unavailable'|'capability-denied', reason:string}}
   */
  function check(request) {
    const deny = (decision, reason, details) => ({ ok: false, decision, reason, ...(details ? { details } : {}) })
    const entry = entries.get(request.provider + '\n' + request.model) || declaredEntry(request.provider, request.model)
    if (!entry) return deny('model-unavailable', 'model-unknown')
    if (restrictions.denyProviders.includes(entry.provider) || (restrictions.allowProviders && !restrictions.allowProviders.includes(entry.provider))) return deny('model-unavailable', 'provider-restricted')
    if (revoked.has(entry.provider + '\n' + entry.model)) return deny('model-unavailable', 'eligibility-revoked')
    if (!entry.available) return deny('model-unavailable', 'model-unavailable')
    if (routeCheck) {
      let verdict
      try { verdict = routeCheck(entry.provider, entry.model) } catch { verdict = { ok: false, code: 'route-check-failed' } }
      if (!verdict || verdict.ok !== true) return deny('model-unavailable', (verdict && verdict.code) || 'route-not-verified')
    }
    if (!optional && entry.roles && !entry.roles.includes(request.role)) return deny('capability-denied', 'role-not-permitted-for-model')
    for (const capability of request.requiredCapabilities || []) {
      if (!CAPABILITIES.includes(capability)) return deny('capability-denied', 'capability-unknown:' + capability)
      if (!optional && !entry.capabilities.includes(capability)) return deny('capability-denied', 'capability-missing:' + capability)
    }
    const maxOutput = request.maxOutputTokens
    if (entry.limits.maxOutputTokens !== null && isCount(maxOutput) && maxOutput > entry.limits.maxOutputTokens) return deny('capability-denied', 'output-exceeds-model-limit')
    if (entry.limits.contextTokens !== null && isCount(maxOutput) && isCount(request.inputTokensUpperBound) && request.inputTokensUpperBound + maxOutput > entry.limits.contextTokens) return deny('capability-denied', 'context-exceeds-model-limit')
    return { ok: true, entry }
  }

  return Object.freeze({
    check,
    setRestrictions,
    /** Host-side revocation/restoration; takes effect on the next admission and invalidates nothing already settled. */
    revoke(provider, model) { revoked.add(provider + '\n' + model) },
    restore(provider, model) { revoked.delete(provider + '\n' + model) },
    setAvailable(provider, model, available) {
      const key = provider + '\n' + model
      const e = entries.get(key)
      if (e) entries.set(key, Object.freeze({ ...e, available: available !== false }))
    },
    describe: (provider, model) => entries.get(provider + '\n' + model) || null,
    list: () => [...entries.values()],
  })
}

/**
 * Adapter from the Nexus model registry document (config/model-registry.json)
 * to catalog entries. Pure mapping: it does not read or change the registry,
 * and the registry's `enabled` flag becomes `available`. Usage reporting and
 * billing are NOT inferred (unknown) — the host sets them from provider facts.
 */
function catalogFromModelRegistry(document, defaults = {}) {
  if (!document || !Array.isArray(document.models)) throw new NovaError('CATALOG_INVALID', 'not a model registry document')
  return document.models.map((model) => ({
    provider: String(model.provider), model: String(model.model || model.id),
    available: model.enabled !== false,
    capabilities: [model.supportsTools && 'tool-calling', model.supportsReasoning && 'reasoning', model.supportsVision && 'vision', model.supportsStreaming && 'streaming'].filter(Boolean),
    limits: { contextTokens: model.contextWindow, maxOutputTokens: model.maxOutputTokens },
    usageReporting: defaults.usageReporting || 'none', billing: defaults.billing || 'unknown', pricing: null,
  }))
}

module.exports = { createModelPolicy, catalogFromModelRegistry, normalizeEntry, CAPABILITIES, BILLING, USAGE_REPORTING }

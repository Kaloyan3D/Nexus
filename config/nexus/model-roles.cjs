'use strict'

/**
 * nexus/model-roles — provider-neutral model registry and role routing for Nova strategies (Complex first).
 *
 * Two questions are kept apart on purpose:
 *   ELIGIBILITY  which provider/model routes MAY serve a role (data: `models[].roles`, `providers[].authorizedRoles`,
 *                `activeProviders[strategy]`). It is turned into an N02 catalog (`catalog()`), and N02 admission is what
 *                enforces it on every call. This module never admits anything itself.
 *   SELECTION    which eligible route a role actually uses (`roleRouting`). Changing it is configuration, not code.
 *
 * Roles: classifier, orchestrator, primaryWorker, secondaryWorker, reviewer. Nothing assumes one model for all of them.
 * A role may only be routed to a model that is (a) registered, (b) `verified` available (never invented), (c) listing the
 * role, (d) on a provider authorized for that role and strategy, and (e) — when the provider's live model list is
 * supplied — actually listed by the provider connection. Adding a provider later is registering it and its models and
 * authorizing roles/strategies; strategy code does not change. Pricing is only carried when reliable (unknown stays null).
 */

const C = require('./contracts.cjs')
const { NovaError } = C

const ROLES = Object.freeze(['classifier', 'orchestrator', 'primaryWorker', 'secondaryWorker', 'reviewer'])
/** Registry role -> the role N02 admission records for the call (the Foundation's agent roles). */
const ADMISSION_ROLE = Object.freeze({ classifier: 'classifier', orchestrator: 'orchestrator', primaryWorker: 'engineer', secondaryWorker: 'engineer', reviewer: 'reviewer' })
const STRATEGIES = Object.freeze(['simple', 'complex', 'parallel'])
const REQUIRED_ROLES = Object.freeze({ simple: ['primaryWorker', 'reviewer'], complex: ['orchestrator', 'primaryWorker', 'reviewer'], parallel: ['orchestrator', 'primaryWorker', 'secondaryWorker', 'reviewer'] })
const STATUS = Object.freeze(['verified', 'unverified', 'unavailable'])
const SCHEMA = 'nexus.nova-models/1'
/** Bounded defaults of the reviewer policy (set from the live reviewer probe, docs/architecture/evidence/hardening/review-probe*.json). */
const REVIEWER_DEFAULTS = Object.freeze({ maxOutputTokens: 8192, timeoutMs: 240000 })
/** Bounded defaults of the strategy CLASSIFIER policy (a short structured answer; set from the classifier probe, docs/architecture/evidence/router/classifier-probe.json). */
const CLASSIFIER_DEFAULTS = Object.freeze({ maxOutputTokens: 4096, timeoutMs: 90000 })

/**
 * Bounded defaults of the WORKER request policy. The Nova Controller is the only source of a worker's reasoning effort and output cap: no
 * Engineering profile, Muse governor or provider-route default decides them. `medium` was the level most requests of the qualified real runs
 * used; the output cap is the one those runs sent.
 */
const WORKER_DEFAULTS = Object.freeze({ reasoningEffort: 'medium', maxOutputTokens: 32768 })
const isWorkerRole = (role) => role === 'primaryWorker' || role === 'secondaryWorker'

/**
 * @param {object} document the registry document (config/nexus/nova-models.json)
 * @param {object} [options]
 * @param {string} [options.strategy] validate the routing required by this strategy
 * @param {Iterable<string>} [options.providerModels] model ids the provider connection itself lists (provider: opencode-go only)
 * @param {Record<string, Iterable<string>>} [options.providerModelLists] per-provider live lists, for several providers
 * @param {'required'|'optional'} [options.verification] `required` (the default, and the production rule) as described above. `optional` is the
 *   DEVELOPMENT activation's policy: selection needs no registry record, `verified` status, role allowlist or recorded tool calling. What stays:
 *   a provider this registry RECORDS keeps its role, strategy and pool authorization (an unrecorded provider is authorized by being configured
 *   in DSH), recorded output limits, and live lists. Existence, reasoning levels and DSH limits are then checked against DSH by the caller
 *   (nova-settings.cjs), and only an effort the route NAMES is requested from a model with no verified level.
 */
function loadModelRoles(document, options = {}) {
  const optional = options.verification === 'optional'
  if (options.verification !== undefined && !['required', 'optional'].includes(options.verification)) throw new NovaError('MODEL_ROUTE_INVALID', 'unknown verification policy')
  const problems = []
  const bad = (message) => { problems.push(message) }
  if (!document || document.schema !== SCHEMA) bad('registry schema is not ' + SCHEMA)
  const providers = (document && document.providers) || {}
  const models = Array.isArray(document && document.models) ? document.models : []
  const routing = (document && document.roleRouting) || {}
  const active = (document && document.activeProviders) || {}
  const live = {}
  for (const [provider, list] of Object.entries(options.providerModelLists || {})) live[provider] = new Set(list)
  if (options.providerModels) live['opencode-go'] = new Set(options.providerModels)

  for (const [id, p] of Object.entries(providers)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) bad('invalid provider id ' + id)
    for (const role of p.authorizedRoles || []) if (!ROLES.includes(role)) bad('provider ' + id + ' authorizes unknown role ' + role)
    for (const s of p.authorizedStrategies || []) if (!STRATEGIES.includes(s)) bad('provider ' + id + ' authorizes unknown strategy ' + s)
  }
  const byKey = new Map()
  for (const m of models) {
    const key = m && m.provider + '\n' + m.model
    if (!m || typeof m.model !== 'string' || !providers[m.provider]) { bad('model ' + (m && m.model) + ' names an unregistered provider'); continue }
    if (byKey.has(key)) { bad('duplicate model ' + m.provider + '/' + m.model); continue }
    const status = m.availability && m.availability.status
    if (!STATUS.includes(status)) bad(m.provider + '/' + m.model + ' has no valid availability status')
    for (const role of m.roles || []) {
      if (!ROLES.includes(role)) bad(m.provider + '/' + m.model + ' lists unknown role ' + role)
      else if (!(providers[m.provider].authorizedRoles || []).includes(role)) bad(m.provider + '/' + m.model + ' lists role ' + role + ' that its provider does not authorize')
    }
    if (m.pricing && m.pricing.reliable !== true) bad(m.provider + '/' + m.model + ' pricing must be reliable or absent')
    byKey.set(key, m)
  }

  /** Why a route may not serve `role` under `strategy`, or null. */
  function routeProblem(role, route, strategy) {
    if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string') return role + ': no route configured'
    if (optional) return unverifiedProblem(role, route, strategy)
    const m = byKey.get(route.provider + '\n' + route.model)
    if (!m) return role + ': ' + route.provider + '/' + route.model + ' is not registered'
    if (m.availability.status !== 'verified') return role + ': ' + route.model + ' is ' + m.availability.status + ', not verified available'
    if (!(m.roles || []).includes(role)) return role + ': ' + route.model + ' is not eligible for this role'
    const p = providers[route.provider]
    if (!(p.authorizedRoles || []).includes(role)) return role + ': provider ' + route.provider + ' is not authorized for this role'
    if (strategy) {
      if (!(p.authorizedStrategies || []).includes(strategy)) return role + ': provider ' + route.provider + ' is not authorized for strategy ' + strategy
      if (!(active[strategy] || []).includes(route.provider)) return role + ': provider ' + route.provider + ' is not in the active provider pool of strategy ' + strategy
    }
    if (live[route.provider] && !live[route.provider].has(route.model)) return role + ': ' + route.model + ' is not listed by the ' + route.provider + ' connection'
    if (role.endsWith('Worker') && !(m.capabilities || []).includes('tool-calling')) return role + ': ' + route.model + ' has no verified tool-calling capability'
    return optionProblem(role, m, route)
  }
  /** The `optional` policy (development activation only): no verification prerequisite; recorded authorization and limits still hold. */
  function unverifiedProblem(role, route, strategy) {
    if (!route.provider || !route.model) return role + ': no route configured'
    const p = Object.prototype.hasOwnProperty.call(providers, route.provider) ? providers[route.provider] : null
    if (p) {
      if (!(p.authorizedRoles || []).includes(role)) return role + ': provider ' + route.provider + ' is not authorized for this role'
      if (strategy) {
        if (!(p.authorizedStrategies || []).includes(strategy)) return role + ': provider ' + route.provider + ' is not authorized for strategy ' + strategy
        if (!(active[strategy] || []).includes(route.provider)) return role + ': provider ' + route.provider + ' is not in the active provider pool of strategy ' + strategy
      }
    }
    if (live[route.provider] && !live[route.provider].has(route.model)) return role + ': ' + route.model + ' is not listed by the ' + route.provider + ' connection'
    const asked = route.reasoningEffort
    if (asked !== undefined && asked !== null && !(typeof asked === 'string' && asked)) return role + ': invalid reasoning effort'
    const m = byKey.get(route.provider + '\n' + route.model)
    const cap = route.maxOutputTokens
    if (cap !== undefined && cap !== null && !(Number.isInteger(cap) && cap > 0 && !(m && m.limits && Number.isInteger(m.limits.maxOutputTokens) && cap > m.limits.maxOutputTokens))) return role + ': maxOutputTokens must be a positive integer within the model limit'
    return null
  }
  /** May this level be asked of this route: verified for the model, or (optional policy only) the level the route itself names. */
  const levelAllowed = (m, level, route) => Boolean((m && m.availability && m.availability.status === 'verified' && m.reasoning && m.reasoning.configurable === true && Array.isArray(m.reasoning.levels) && m.reasoning.levels.includes(level)) || (optional && route && route.reasoningEffort === level))

  /** A role's reasoning effort and output cap must be ones the registry VERIFIED the model accepts: an unverified value is never sent. */
  function optionProblem(role, m, route) {
    const levels = m.reasoning && m.reasoning.configurable === true && Array.isArray(m.reasoning.levels) ? m.reasoning.levels : []
    const asked = route.reasoningEffort
    if (asked !== undefined && asked !== null && !levels.includes(asked)) return role + ': ' + route.model + ' has no verified reasoning effort `' + asked + '`'
    if (isWorkerRole(role) && (asked === undefined || asked === null) && levels.length && !levels.includes(WORKER_DEFAULTS.reasoningEffort)) return role + ': ' + route.model + ' needs an explicit reasoningEffort (one of ' + levels.join(', ') + ')'
    const cap = route.maxOutputTokens
    if (cap !== undefined && cap !== null && !(Number.isInteger(cap) && cap > 0 && !(m.limits && Number.isInteger(m.limits.maxOutputTokens) && cap > m.limits.maxOutputTokens))) return role + ': maxOutputTokens must be a positive integer within the verified model limit'
    return null
  }
  /** The complete, resolved request target of a worker route that passed `routeProblem`: what the Controller authorizes and the worker sends. */
  function workerTarget(m, route) {
    const configurable = Boolean(m && m.reasoning && m.reasoning.configurable === true && Array.isArray(m.reasoning.levels) && m.reasoning.levels.length)
    const limit = m && m.limits && Number.isInteger(m.limits.maxOutputTokens) ? m.limits.maxOutputTokens : null
    const cap = route.maxOutputTokens || (limit === null ? WORKER_DEFAULTS.maxOutputTokens : Math.min(WORKER_DEFAULTS.maxOutputTokens, limit))
    // a named level reaches here only after `routeProblem` allowed it
    return { reasoningEffort: route.reasoningEffort || (configurable ? WORKER_DEFAULTS.reasoningEffort : null), maxOutputTokens: cap }
  }
  if (options.strategy) {
    if (!STRATEGIES.includes(options.strategy)) bad('unknown strategy ' + options.strategy)
    else for (const role of REQUIRED_ROLES[options.strategy]) { const problem = routeProblem(role, routing[role], options.strategy); if (problem) bad(problem) }
  }
  for (const [role, route] of Object.entries(routing)) if (!ROLES.includes(role)) bad('roleRouting names unknown role ' + role); else if (route && !options.strategy) { const problem = routeProblem(role, route, null); if (problem) bad(problem) }

  /**
   * N02 catalog: ONLY verified models, with accounting facts; `roles` makes N02 enforce eligibility per call. N02 admits calls
   * under the Foundation's ADMISSION roles (engineer / reviewer / orchestrator / classifier), so registry roles are mapped:
   * primaryWorker and secondaryWorker are both `engineer` calls (the primary/secondary distinction is a registry routing fact).
   */
  function catalog() {
    return models.filter((m) => byKey.has(m.provider + '\n' + m.model) && m.availability && m.availability.status === 'verified').map((m) => ({
      provider: m.provider, model: m.model, available: true, roles: [...new Set((m.roles || []).map((r) => ADMISSION_ROLE[r] || r))], capabilities: [...(m.capabilities || [])],
      limits: { contextTokens: m.limits && m.limits.contextTokens !== undefined ? m.limits.contextTokens : null, maxOutputTokens: m.limits && m.limits.maxOutputTokens !== undefined ? m.limits.maxOutputTokens : null },
      usageReporting: providers[m.provider].usageReporting || 'none', billing: providers[m.provider].billing || 'unknown', pricing: m.pricing || null,
    }))
  }

  function route(role) {
    if (!ROLES.includes(role)) throw new NovaError('MODEL_ROLE_UNKNOWN', 'unknown role ' + role)
    const r = routing[role]
    const problem = routeProblem(role, r, options.strategy || null)
    if (problem) throw new NovaError('MODEL_ROUTE_INVALID', problem)
    const explicit = { ...(r.reasoningEffort ? { reasoningEffort: r.reasoningEffort } : {}), ...(r.maxOutputTokens ? { maxOutputTokens: r.maxOutputTokens } : {}) }
    return Object.freeze({ role, provider: r.provider, model: r.model, ...(isWorkerRole(role) ? workerTarget(byKey.get(r.provider + '\n' + r.model), r) : explicit) })
  }

  const verifiedModel = (r) => { const m = r && byKey.get(r.provider + '\n' + r.model); return m && m.availability && m.availability.status === 'verified' ? m : null }
  const routedModel = (role) => verifiedModel(routing[role])
  /**
   * The reusable N03 REVIEWER REQUEST POLICY for the model routed to the reviewer role: only options the registry VERIFIED for that model are asked
   * for (structured output, a reasoning-effort level), a bounded output cap and call timeout, and review input sized to the reviewer's own budget.
   * Simple, Complex and Parallel compositions all hand the same object to the Foundation (`config.reviewerPolicy`); a model without the verified
   * options gets the unchanged request. The strict review schema and its fail-closed handling are not part of it and cannot be changed by it.
   */
  /** The level asked for: a recognised level name (the route's own, or the caller's), else the standard `low`. It is sent only if the registry verified it. */
  const askedLevel = (value) => (['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value) ? value : 'low')
  const reviewerPolicy = (o = {}) => {
    // `o.route`: the policy of a PINNED reviewer route (an execution keeps the reviewer it was routed with); default: the configured one
    const target = o.route || routing.reviewer || {}
    const m = o.route ? verifiedModel(o.route) : routedModel('reviewer'); const named = o.reasoningEffort || target.reasoningEffort; const level = optional && named ? named : askedLevel(named)
    const cap = o.maxOutputTokens || target.maxOutputTokens
    return Object.freeze({
      maxOutputTokens: Number.isInteger(cap) && cap > 0 ? cap : REVIEWER_DEFAULTS.maxOutputTokens,
      timeoutMs: Number.isInteger(o.timeoutMs) && o.timeoutMs >= 1000 && o.timeoutMs <= 600000 ? o.timeoutMs : REVIEWER_DEFAULTS.timeoutMs,
      responseFormat: m && (m.capabilities || []).includes('json-object') ? 'json_object' : null,
      reasoningEffort: o.reasoningEffort === null ? null : (levelAllowed(m, level, target) ? level : null),
      fitInputToBudget: true,
    })
  }

  /**
   * The request policy for the model routed to the CLASSIFIER role (Stage B of the strategy router): a bounded output cap and call timeout, structured
   * output and a reasoning-effort level only where the registry VERIFIED the routed model accepts them. Same shape as `reviewerPolicy`.
   */
  const classifierPolicy = (o = {}) => {
    const target = o.route || routing.classifier || {}
    const m = o.route ? verifiedModel(o.route) : routedModel('classifier'); const named = o.reasoningEffort || target.reasoningEffort; const level = optional && named ? named : askedLevel(named)
    const cap = o.maxOutputTokens || target.maxOutputTokens
    return Object.freeze({
      maxOutputTokens: Number.isInteger(cap) && cap > 0 ? cap : CLASSIFIER_DEFAULTS.maxOutputTokens,
      timeoutMs: Number.isInteger(o.timeoutMs) && o.timeoutMs >= 1000 && o.timeoutMs <= 600000 ? o.timeoutMs : CLASSIFIER_DEFAULTS.timeoutMs,
      responseFormat: m && (m.capabilities || []).includes('json-object') ? 'json_object' : null,
      reasoningEffort: o.reasoningEffort === null ? null : (levelAllowed(m, level, target) ? level : null),
    })
  }

  const frozenProblems = Object.freeze([...problems])
  return Object.freeze({
    ok: frozenProblems.length === 0, problems: frozenProblems, route, catalog,
    routeProblem: (role, r, strategy) => routeProblem(role, r, strategy),
    /** Does the model currently routed for `role` have a verified capability (e.g. `json-object` structured output)? Never throws. */
    supports: (role, capability, route) => { const r = route || routing[role]; const m = r && byKey.get(r.provider + '\n' + r.model); return Boolean(m && m.availability && m.availability.status === 'verified' && (m.capabilities || []).includes(capability)) },
    /** May a reasoning-effort level be requested from the model currently routed for `role`? Only where the registry VERIFIED the model accepts it (reasoning.configurable + the level). Never throws. */
    reasoningEffort: (role, level, route) => { const r = route || routing[role]; return Boolean(r) && levelAllowed(byKey.get(r.provider + '\n' + r.model), level, r) },
    reviewerPolicy,
    classifierPolicy,
    /** The restriction handed to N02 so a strategy's calls can only reach its active provider pool. */
    restrictionsFor: (strategy) => ({ allowProviders: [...(active[strategy] || [])] }),
    /** Independence facts for review provenance: model-family independence is NOT implied by a separate session. */
    reviewerIndependence: () => { const w = routing.primaryWorker; const r = routing.reviewer; return { sameProviderAsWorker: Boolean(w && r && w.provider === r.provider), sameModelAsWorker: Boolean(w && r && w.model === r.model) } },
    describe: () => ({ providers: Object.keys(providers), models: [...byKey.values()].map((m) => ({ provider: m.provider, model: m.model, status: m.availability.status, roles: m.roles || [] })), roleRouting: { ...routing } }),
  })
}

module.exports = { loadModelRoles, CLASSIFIER_DEFAULTS, REVIEWER_DEFAULTS, WORKER_DEFAULTS, ROLES, STRATEGIES, REQUIRED_ROLES, ADMISSION_ROLE }

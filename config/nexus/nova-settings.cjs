'use strict'

/**
 * nexus/nova-settings — THE one authoritative Nova assignment configuration: which model serves each role of each strategy, the shared
 * classifier and reviewer, their reasoning effort and output cap where chosen, and the Sentry verification agents. Nothing else is stored.
 *
 * DSH stays authoritative for providers, credentials and declared models (model-catalog.cjs reads them live). Eligibility stays what it
 * was: nova-models.json says which routes are VERIFIED for which role, and model-roles.cjs enforces it. This module adds no eligibility:
 * it builds one routing document per strategy from the assignments and hands it to the unchanged resolver.
 *
 * A lifecycle takes `snapshot()` once, before it is routed. Later saves change the file, never a snapshot.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./contracts.cjs')
const { loadModelRoles, WORKER_DEFAULTS } = require('./model-roles.cjs')
const { findModel } = require('./model-catalog.cjs')

const SCHEMA = 'nexus.nova-model-settings/1'
const SNAPSHOT_SCHEMA = 'nexus.nova-settings-snapshot/1'
const STRATEGIES = Object.freeze(['simple', 'complex', 'parallel'])
/** The settings slots: exactly the roles each strategy's implementation calls, plus the two shared roles. */
const SLOTS = Object.freeze({ simple: ['primaryWorker'], complex: ['orchestrator', 'primaryWorker'], parallel: ['orchestrator', 'primaryWorker', 'secondaryWorker'], shared: ['classifier', 'reviewer'] })
/** The Sentry agent the existing qualification used. */
const DEFAULT_SENTRY_AGENTS = Object.freeze(['opencode'])
const MAX_BYTES = 32 * 1024
/** The journal record that pins a task to the settings of its lifecycle. Trusted Controller observation only. */
const SNAPSHOT_KIND = 'nova-model-settings'
const isWorker = (role) => role === 'primaryWorker' || role === 'secondaryWorker'
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const copy = (v) => JSON.parse(JSON.stringify(v))
const keyOf = (provider, model) => provider + '\n' + model

/** A snapshot is only usable if it is exactly what its digest names. */
function checkedSnapshot(snap) {
  if (!snap || snap.schema !== SNAPSHOT_SCHEMA || shapeProblems(snap.assignments).length || !Array.isArray(snap.sentryAgents)) throw new C.NovaError('MODEL_SETTINGS_INVALID', 'the recorded settings snapshot is malformed')
  const body = { schema: snap.schema, revision: snap.revision, assignments: snap.assignments, sentryAgents: snap.sentryAgents }
  if (sha256(C.canonicalize(body)) !== snap.digest) throw new C.NovaError('MODEL_SETTINGS_INVALID', 'the recorded settings snapshot does not match its digest')
  return { ...copy(body), digest: snap.digest }
}

/** The snapshot a task was pinned to (the FIRST one recorded: a later attempt of the same task never re-reads the settings), or null. */
function snapshotOfTask(view) {
  const found = (view.evidence || []).find((e) => e.trusted && e.kind === SNAPSHOT_KIND)
  return found ? checkedSnapshot(found.payload.snapshot) : null
}

/** Pin `snap` to the task's current attempt. Idempotent; a task already pinned keeps what it has. */
function recordTaskSnapshot(store, view, snap) {
  const existing = snapshotOfTask(view)
  if (existing) return existing
  const checked = checkedSnapshot(snap)
  const attempt = view.attempts.find((a) => a.attemptId === view.currentAttemptId)
  const payload = { taskId: view.taskId, snapshot: checked }
  store.recordObservation({ kind: 'internal' }, { taskId: view.taskId, attemptId: attempt.attemptId, kind: SNAPSHOT_KIND, opKey: 'ns-settings-' + attempt.attemptId, subjectDigest: checked.digest, payload })
  return checked
}

/** The qualified configuration of nova-models.json, per strategy. */
function defaultAssignments(document) {
  const routing = document.roleRouting
  return Object.fromEntries(Object.entries(SLOTS).map(([group, roles]) => [group, Object.fromEntries(roles.map((role) => [role, copy(routing[role])]))]))
}

/** Exactly the known slots with the known fields; anything else is refused, never carried along. */
function shapeProblems(assignments) {
  const problems = []
  const plain = (v) => v && typeof v === 'object' && !Array.isArray(v)
  if (!plain(assignments)) return ['assignments must be an object']
  for (const key of Object.keys(assignments)) if (!SLOTS[key]) problems.push('unknown group ' + String(key).slice(0, 40))
  for (const [group, roles] of Object.entries(SLOTS)) {
    const g = assignments[group]
    if (!plain(g)) { problems.push(group + ': missing'); continue }
    for (const key of Object.keys(g)) if (!roles.includes(key)) problems.push(group + ': unknown role ' + String(key).slice(0, 40))
    for (const role of roles) {
      const r = g[role]; const at = group + '.' + role
      if (!plain(r)) { problems.push(at + ': no model selected'); continue }
      for (const key of Object.keys(r)) if (!['provider', 'model', 'reasoningEffort', 'maxOutputTokens'].includes(key)) problems.push(at + ': unknown field ' + String(key).slice(0, 40))
      if (typeof r.provider !== 'string' || !r.provider || r.provider.length > 80 || typeof r.model !== 'string' || !r.model || r.model.length > 200) problems.push(at + ': no model selected')
      if (r.reasoningEffort !== undefined && !(typeof r.reasoningEffort === 'string' && /^[a-z0-9_-]{1,24}$/.test(r.reasoningEffort))) problems.push(at + ': invalid reasoning effort')
      if (r.maxOutputTokens !== undefined && !(Number.isSafeInteger(r.maxOutputTokens) && r.maxOutputTokens >= 256 && r.maxOutputTokens <= 1000000)) problems.push(at + ': the output limit must be a whole number from 256')
    }
  }
  return problems
}

/** The routing document of one strategy: the shared roles plus that strategy's own. `fallback` names every role once, for pins of roles a strategy does not use. */
function routingDocument(document, a, which) {
  const own = which === 'fallback' ? { orchestrator: a.complex.orchestrator, primaryWorker: a.simple.primaryWorker, secondaryWorker: a.parallel.secondaryWorker } : a[which]
  return { ...document, roleRouting: { ...a.shared, ...own } }
}

function registriesOf(document, assignments) {
  const out = Object.fromEntries(STRATEGIES.map((s) => [s, loadModelRoles(routingDocument(document, assignments, s), { strategy: s })]))
  out.roles = loadModelRoles(routingDocument(document, assignments, 'fallback'))
  return Object.freeze(out)
}

const strategiesOfSlot = (group) => (group === 'shared' ? STRATEGIES : [group])

/** The reasoning level a call of this role would actually send, or null when the model has no verified level. */
function effectiveEffort(document, role, route) {
  const m = document.models.find((x) => x.provider === route.provider && x.model === route.model)
  const levels = m && m.reasoning && m.reasoning.configurable === true && Array.isArray(m.reasoning.levels) ? m.reasoning.levels : []
  if (!levels.length) return null
  if (route.reasoningEffort) return route.reasoningEffort
  const standard = isWorker(role) ? WORKER_DEFAULTS.reasoningEffort : 'low'
  return levels.includes(standard) ? standard : null
}

/** Why DSH cannot serve this route right now, or null. */
function dshProblem(document, role, route, catalog) {
  if (!catalog || catalog.ok !== true) return 'the DSH model catalog is not available' + (catalog && catalog.reason ? ': ' + catalog.reason : '')
  const { provider, model } = findModel(catalog, route.provider, route.model)
  if (!provider) return 'DSH has no configured provider `' + route.provider + '`'
  if (!provider.connected) return provider.name + ' is not connected: ' + provider.reason
  if (!model) return provider.name + ' does not declare the model `' + route.model + '` in DSH'
  if (model.callProblem) return 'DSH cannot call ' + model.name + ': ' + model.callProblem
  const effort = effectiveEffort(document, role, route)
  if (effort && !model.reasoningLevels.includes(effort)) return 'DSH offers no `' + effort + '` reasoning level for ' + model.name
  if (route.maxOutputTokens && model.outputLimit && route.maxOutputTokens > model.outputLimit) return 'the output limit is above the ' + model.outputLimit + ' DSH declares for ' + model.name
  return null
}

/** Every reason the assignments cannot run now: eligibility (the unchanged resolver) first, then DSH. Never repairs, never substitutes. */
function validateAssignments(document, assignments, catalog) {
  const shape = shapeProblems(assignments)
  if (shape.length) return shape.map((message) => ({ slot: null, message }))
  const registries = registriesOf(document, assignments)
  const problems = []
  for (const [group, roles] of Object.entries(SLOTS)) {
    for (const role of roles) {
      const route = assignments[group][role]
      let message = null
      for (const strategy of strategiesOfSlot(group)) {
        const found = registries[strategy].routeProblem(role, route, strategy)
        if (found) { message = found.startsWith(role + ': ') ? found.slice(role.length + 2) : found; break }
      }
      message = message || dshProblem(document, role, route, catalog)
      if (message) problems.push({ slot: group + '.' + role, provider: route.provider, model: route.model, message })
    }
  }
  return problems
}

/** For one slot: whether each DSH model may be selected, why not, and which reasoning levels are both verified for Nova and offered by DSH. */
function choicesOf(document, registries, group, role, catalog) {
  const out = {}
  for (const provider of (catalog && catalog.providers) || []) {
    for (const model of provider.models) {
      const entry = document.models.find((x) => x.provider === provider.id && x.model === model.model)
      const verified = entry && entry.reasoning && entry.reasoning.configurable === true && Array.isArray(entry.reasoning.levels) ? entry.reasoning.levels : []
      const levels = verified.filter((l) => model.reasoningLevels.includes(l))
      const route = { provider: provider.id, model: model.model }
      if (isWorker(role) && levels.length && !levels.includes(WORKER_DEFAULTS.reasoningEffort)) route.reasoningEffort = levels[0]
      let reason = null
      if (!entry) reason = 'configured in DSH, not verified for Nova'
      else for (const strategy of strategiesOfSlot(group)) {
        const found = registries[strategy].routeProblem(role, route, strategy)
        if (found) { reason = found.startsWith(role + ': ') ? found.slice(role.length + 2) : found; break }
      }
      reason = reason || dshProblem(document, role, route, catalog)
      out[keyOf(provider.id, model.model)] = { eligible: reason === null, reason, reasoningLevels: levels }
    }
  }
  return out
}

/**
 * @param {object} options
 * @param {string} options.file where the user's assignments are stored (host data root)
 * @param {object} options.document nova-models.json: the eligibility and verification facts, and the qualified defaults
 * @param {readonly string[]} options.knownAgents the QA agent identities the integration contract allows (the composition passes it: the
 *   Foundation loads this module for the snapshot helpers and must not depend on the QA integration)
 */
function createNovaSettings({ file, document, knownAgents }) {
  if (!Array.isArray(knownAgents) || !knownAgents.length) throw new Error('the Nova settings need the allowed QA agent identities')
  const defaults = () => ({ schema: SCHEMA, revision: 0, updatedAt: null, assignments: defaultAssignments(document), sentry: { agents: [...DEFAULT_SENTRY_AGENTS] } })

  /** The stored configuration, or the qualified defaults when nothing was saved. A damaged file is an error, never silently replaced by defaults. */
  function current() {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch (error) { if (error && error.code === 'ENOENT') return defaults(); throw new C.NovaError('MODEL_SETTINGS_UNREADABLE', 'the Nova model settings cannot be read') }
    let doc = null
    try { doc = raw.length <= MAX_BYTES ? JSON.parse(raw) : null } catch { doc = null }
    if (!doc || doc.schema !== SCHEMA || !Number.isSafeInteger(doc.revision) || shapeProblems(doc.assignments).length || !doc.sentry || !Array.isArray(doc.sentry.agents)) throw new C.NovaError('MODEL_SETTINGS_UNREADABLE', 'the Nova model settings file is damaged; reset it to the defaults in Settings')
    return doc
  }

  function write(doc) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, file)
  }

  /** What one lifecycle is pinned to. */
  function snapshot() {
    const doc = current()
    const body = { schema: SNAPSHOT_SCHEMA, revision: doc.revision, assignments: copy(doc.assignments), sentryAgents: [...doc.sentry.agents] }
    return { ...body, digest: sha256(C.canonicalize(body)) }
  }

  /** `agents` is the connected Sentry runtime's own list ({ connected, agents:[{id,ready}] }). */
  function agentProblems(selected, agents) {
    if (!Array.isArray(selected) || selected.length === 0) return ['select at least one Sentry verification agent']
    if (new Set(selected).size !== selected.length || selected.some((id) => !knownAgents.includes(id))) return ['the Sentry selection names an unknown or repeated agent']
    if (!agents || agents.connected !== true) return ['the Sentry runtime is not connected, so agent readiness cannot be checked']
    return selected.map((id) => { const a = agents.agents.find((x) => x.id === id); return !a ? 'the Sentry runtime does not offer the agent `' + id + '`' : (a.ready !== true ? a.name + ' is not ready in Sentry' : null) }).filter(Boolean)
  }

  /** Why a lifecycle may not start with this snapshot, or []. Routes and agents are checked as DSH and Sentry report them now. */
  function snapshotProblems(snap, catalog, agents) {
    return [...validateAssignments(document, snap.assignments, catalog).map((p) => (p.slot ? p.slot + ' (' + p.provider + '/' + p.model + '): ' : '') + p.message), ...agentProblems(snap.sentryAgents, agents)]
  }

  function save(input, { catalog, agents }) {
    let doc
    try { doc = current() } catch { doc = null }
    if (doc && input.expectedRevision !== doc.revision) return { ok: false, code: 'STALE_SETTINGS', problems: [{ slot: null, message: 'the settings changed since this page loaded them; reload and save again' }] }
    const problems = validateAssignments(document, input.assignments, catalog)
    const selected = input.sentryAgents
    // an unchanged selection stays saveable while Sentry is not connected; every start still checks readiness
    const unchanged = doc && Array.isArray(selected) && C.canonicalize([...selected].sort()) === C.canonicalize([...doc.sentry.agents].sort())
    if (!(unchanged && (!agents || agents.connected !== true))) for (const message of agentProblems(selected, agents)) problems.push({ slot: 'sentry', message })
    if (problems.length) return { ok: false, code: 'INVALID_SETTINGS', problems }
    const next = { schema: SCHEMA, revision: (doc ? doc.revision : 0) + 1, updatedAt: new Date().toISOString(), assignments: copy(input.assignments), sentry: { agents: [...selected] } }
    write(next)
    return { ok: true, revision: next.revision }
  }

  function reset() {
    let revision = 0
    try { revision = current().revision } catch { revision = 0 }
    const next = { ...defaults(), revision: revision + 1, updatedAt: new Date().toISOString() }
    write(next)
    return { ok: true, revision: next.revision }
  }

  /** The Settings page's read model. It names models, never endpoints or credentials. */
  function view(catalog, agents) {
    let doc = null; let unreadable = null
    try { doc = current() } catch (error) { unreadable = error.message; doc = defaults() }
    const registries = registriesOf(document, doc.assignments)
    const problems = validateAssignments(document, doc.assignments, catalog)
    const slots = {}
    for (const [group, roles] of Object.entries(SLOTS)) {
      for (const role of roles) {
        const value = doc.assignments[group][role]
        const slot = group + '.' + role
        const problem = problems.find((p) => p.slot === slot)
        let cap = value.maxOutputTokens || null
        if (!cap && isWorker(role)) { try { cap = registries[group].route(role).maxOutputTokens } catch { cap = null } }
        slots[slot] = { value, effectiveEffort: effectiveEffort(document, role, value), effectiveOutputLimit: cap, problem: problem ? problem.message : null, choices: choicesOf(document, registries, group, role, catalog) }
      }
    }
    const models = ((catalog && catalog.providers) || []).flatMap((p) => p.models.map((m) => ({
      key: keyOf(p.id, m.model), provider: p.id, providerName: p.name, model: m.model, name: m.name, reasoningLevels: m.reasoningLevels, contextWindow: m.contextWindow, outputLimit: m.outputLimit,
      novaVerified: document.models.some((x) => x.provider === p.id && x.model === m.model && x.availability && x.availability.status === 'verified'),
      toolCalling: document.models.some((x) => x.provider === p.id && x.model === m.model && (x.capabilities || []).includes('tool-calling')) ? 'verified' : 'not verified',
    })))
    const sentryProblems = agentProblems(doc.sentry.agents, agents)
    return {
      revision: doc.revision, updatedAt: doc.updatedAt, unreadable, isDefault: C.canonicalize({ a: doc.assignments, s: doc.sentry.agents }) === C.canonicalize({ a: defaultAssignments(document), s: [...DEFAULT_SENTRY_AGENTS] }),
      defaults: { assignments: defaultAssignments(document), sentryAgents: [...DEFAULT_SENTRY_AGENTS] },
      catalog: { ok: Boolean(catalog && catalog.ok), reason: catalog ? catalog.reason : null, providers: ((catalog && catalog.providers) || []).map((p) => ({ id: p.id, name: p.name, connected: p.connected, reason: p.reason, models: p.models.length })) },
      models, slots,
      sentry: { selected: doc.sentry.agents, connected: Boolean(agents && agents.connected), reason: agents ? agents.reason || null : 'not queried', agents: agents ? agents.agents : [], problems: sentryProblems },
    }
  }

  /**
   * The routing a task runs with, for the strategy router: the registries of the snapshot the task is pinned to. A task submitted without a
   * lifecycle (no snapshot yet) is pinned here, to the settings as they are now, before it is classified.
   */
  function configForTask(host, view) {
    const snap = snapshotOfTask(view) || recordTaskSnapshot(host.parts().store, view, snapshot())
    const registries = registriesOf(document, snap.assignments)
    return { registries, roles: registries.roles, snapshot: snap }
  }

  return Object.freeze({ current, snapshot, save, reset, view, snapshotProblems, agentProblems, configForTask, registries: (assignments) => registriesOf(document, assignments), defaults: () => defaultAssignments(document) })
}

module.exports = { createNovaSettings, snapshotOfTask, recordTaskSnapshot, checkedSnapshot, SNAPSHOT_KIND, defaultAssignments, validateAssignments, registriesOf, shapeProblems, effectiveEffort, SLOTS, SCHEMA, SNAPSHOT_SCHEMA, DEFAULT_SENTRY_AGENTS }

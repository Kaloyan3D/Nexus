'use strict'

/**
 * Nova-CompactionAlign.cjs — preset plugin of `aih-nova-worker`, composed only when an installation configures
 * `nova-compaction.alignEffort` (config/nexus/continuum-settings.cjs).
 * Config `providers`: the provider ids it applies to (JSON list); absent: every provider.
 *
 * Measured on OpenCode Go (docs/architecture/NEXUS-CONTINUUM-DTF-RESULTS.md, evidence track1/live): with it, compaction requests read a
 * median 99.1% of their input from the provider cache (native 0.3%); every summary was accepted; hidden checks unchanged.
 *
 * Finding (experiments/discovery/wire/compaction-cache-probe.cjs): DSH's compaction summary call replays the conversation so its input is a
 * byte-exact extension of the last step's input, but it carries NO reasoning effort. The pi-ai adapter then falls back to the provider's
 * default (`reasoning: xhigh` on the OpenCode Go route) while every worker step runs at the Controller-authorized effort (medium). On the
 * real route those summary calls read only about one system prompt from the provider cache.
 *
 * This plugin gives a compaction request that has no effort the effort the Nova Controller authorized for that session (the one its steps
 * use). Nothing else changes: same provider and model (the Nova transport check still applies), same messages, same output cap, and the
 * request still carries `purpose: 'compaction'`, so the Nova adapter still admits, budgets and settles it and still refuses a reply that
 * attempts a tool call. Whether the provider then actually serves the prefix from its cache is NOT assumed: it is measured per request
 * (`nova-request-usage` cache reads) in the benchmark.
 */

const sessionReader = require('./Dsh-SessionEvents.cjs')

const NOVA_PRESET = 'aih-nova-worker'
const TARGET_EVENT = 'nova/worker-target'
const ALIGNED_EVENT = 'nova/experiment-compaction-effort'

function sessionPreset(session) {
  const events = sessionReader.sessionEvents(session)
  if (Array.isArray(events)) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event && event.type === 'agent-preset/selected' && event.data && event.data.agentPreset) return event.data.agentPreset
    }
  }
  return session && session.header ? session.header.agentPreset : undefined
}

/** Decide (pure): the effort to set on this request, or null to leave it alone, with the reason. */
function alignment(request, target, providers = null) {
  if (!request || request.purpose !== 'compaction') return { effort: null, reason: 'not-compaction' }
  if (Array.isArray(providers) && !providers.includes(request.provider)) return { effort: null, reason: 'provider-not-configured' }
  if (request.reasoningEffort) return { effort: null, reason: 'already-set' }
  if (!target || typeof target.reasoningEffort !== 'string' || !target.reasoningEffort) return { effort: null, reason: 'no-authorized-effort' }
  if (target.provider !== request.provider || target.model !== request.model) return { effort: null, reason: 'route-differs' }
  return { effort: target.reasoningEffort, reason: 'aligned' }
}

function providersOf(config) {
  const raw = config && config.providers
  if (raw === undefined || raw === null) return null
  const list = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!Array.isArray(list) || !list.every((p) => typeof p === 'string')) throw new Error('Nova compaction alignment: providers must be a list of provider ids')
  return list
}

function apply(ctx, config = {}) {
  const providers = providersOf(config)
  ctx.on('llm/stream', (request, next) => {
    const id = request && typeof request.sessionId === 'string' ? request.sessionId : ''
    if (!id || !request || request.purpose !== 'compaction') return next()
    const sessions = ctx.get('sessions')
    const session = sessions ? sessions.get(id) : null
    if (!session || sessionPreset(session) !== NOVA_PRESET) return next()
    const target = ctx.waterfall(TARGET_EVENT, id, () => null)
    const decision = alignment(request, target, providers)
    if (decision.effort) {
      if (Object.isFrozen(request)) decision.reason = 'request-frozen'
      else request.reasoningEffort = decision.effort
    }
    try { ctx.emit(ALIGNED_EVENT, { sessionId: id, reason: decision.reason, effort: decision.reason === 'aligned' ? decision.effort : null }) } catch { /* diagnostics only */ }
    if (!['aligned', 'already-set', 'provider-not-configured'].includes(decision.reason)) ctx.logger && ctx.logger.warn && ctx.logger.warn('nova compaction effort not aligned: ' + decision.reason)
    return next()
  }, { global: true })
}

module.exports = { name: 'aih-nova-compaction-align', apply, alignment, ALIGNED_EVENT }

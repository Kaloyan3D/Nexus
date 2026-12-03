'use strict'

/**
 * Nova-WorkerPlane.cjs — the ONLY Nexus plugin of the `aih-nova-worker` agent preset (Nexus Nova conversations and Nova worker sessions).
 *
 * It selects nothing. The Nova Controller binds a worker session to one task, attempt and ROLE TARGET (provider, model, reasoning effort,
 * output cap) before it sends the first prompt; this plane asks the attached Nova adapter for that target (`nova/worker-target`, a
 * synchronous waterfall answered by nova-simple.cjs) and applies it through the SAME supported DSH boundary every Nexus plane uses
 * (Controller-RequestBoundary: `agent.model.select()` at claim/pre-step, then the `agent/request` guard). Admission by N02 stays a separate,
 * independent check in the adapter.
 *
 * It depends on no Engineering profile, no Route.ps1/Routing.ps1 decision, no session binding of the Engineering controller, no
 * `.ai-harness` task ledger and no Muse reasoning governor.
 *
 * Fail closed: nothing leaves for a provider from a session on this preset that Nova did not bind, auxiliary calls (titles) included. The
 * refusal is raised at the transport (`llm/stream`): DSH logs a submitted message only after `agent/pre-step` and `agent/request` succeed,
 * so refusing earlier would silently drop the user's input.
 */

const requestBoundary = require('./Controller-RequestBoundary.cjs')
const sessionReader = require('./Dsh-SessionEvents.cjs')

const NOVA_PRESET = 'aih-nova-worker'
const TARGET_EVENT = 'nova/worker-target'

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

function refusal(code, message) {
  const error = new Error('Nexus Nova request refused (' + code + '): ' + message + ' No model was contacted.')
  error.code = code
  return error
}

/** The Controller-authorized target of a bound Nova worker session, or null. A malformed answer is a refusal, never a guess. */
function targetOf(ctx, sessionId) {
  const target = ctx.waterfall(TARGET_EVENT, sessionId, () => null)
  if (target === null || target === undefined) return null
  if (typeof target.provider !== 'string' || !target.provider || typeof target.model !== 'string' || !target.model) throw refusal('nova-target-invalid', 'the Nova Controller returned an incomplete target.')
  return target
}

function apply(ctx) {
  const ours = (agent) => Boolean(agent && agent.session && sessionPreset(agent.session) === NOVA_PRESET)

  requestBoundary.installControllerRequestBoundary(ctx, {
    targetFor(payload) {
      const agent = payload && payload.agent
      if (!ours(agent)) return null
      const target = targetOf(ctx, agent.session.id)
      // unbound: nothing to arm here; the guard below refuses the request itself
      return target === null ? null : { provider: target.provider, model: target.model, reasoning: target.reasoningEffort || null, maxOutputTokens: target.maxOutputTokens || null }
    },
    finalize(proposed, target) {
      if (!target.maxOutputTokens) return proposed
      const asked = Number.isFinite(proposed.maxTokens) && proposed.maxTokens > 0 ? proposed.maxTokens : target.maxOutputTokens
      return { ...proposed, maxTokens: Math.min(asked, target.maxOutputTokens) }
    },
    fail(reason) { return refusal('nova-route-mismatch', reason + '.') },
  })

  ctx.on('llm/stream', (request, next) => {
    const id = request && typeof request.sessionId === 'string' ? request.sessionId : ''
    const sessions = id ? ctx.get('sessions') : null
    const session = sessions ? sessions.get(id) : null
    if (session && sessionPreset(session) === NOVA_PRESET && targetOf(ctx, id) === null) {
      throw refusal('nova-session-not-bound', 'this session uses the Nexus Nova preset but the Nova Controller has not bound it to a task. Choose Nexus Nova on a new session, or choose another mode.')
    }
    return next()
  }, { global: true, prepend: true })
}

module.exports = { name: 'aih-nova-worker', apply, NOVA_PRESET, TARGET_EVENT, sessionPreset, targetOf }

'use strict'

/** Final controller-to-transport provider/model assertion for conversation requests. */
const fs = require('node:fs')
const path = require('node:path')
const profiles = require('../config/Engineering-Profiles.cjs')
const muse = require('../config/Muse-Isolation.cjs')
const engineering = require('../config/Engineering-Isolation.cjs')
const nova = require('../config/Nova-WorkerPlane.cjs')

function bindingFor(installRoot, sessionId) {
  let document
  try {
    document = JSON.parse(fs.readFileSync(path.join(installRoot, 'data', 'routing', 'session-bindings.json'), 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
  if (!document || document.schemaVersion !== 1 || !document.bindings || typeof document.bindings !== 'object') {
    throw new Error('Nexus routing integrity violation: session bindings are invalid; inference aborted before transport.')
  }
  return document.bindings[sessionId] || null
}

function routingTarget(value) {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  return { provider: value.provider, model: value.model }
}

function assertRoutingIntegrity(binding, expected, request) {
  const controller = routingTarget(expected)
  const final = routingTarget(request)
  if (controller && final && controller.provider === final.provider && controller.model === final.model) return
  const task = binding && binding.taskId ? binding.taskId : 'unknown'
  const engine = binding && binding.engine ? binding.engine : 'unknown'
  const error = new Error(
    `Nexus routing integrity violation. Task: ${task}; Engine: ${engine}. ` +
    `Controller target: ${controller ? controller.provider + ' / ' + controller.model : 'unavailable'}. ` +
    `Final request: ${final ? final.provider + ' / ' + final.model : 'unavailable'}. ` +
    'Inference aborted before transport.',
  )
  error.code = 'nexus-routing-integrity-violation'
  throw error
}

function expectedTargetFor(installRoot, binding) {
  if (binding.engine === 'muse') return muse.controllerTargetFor(installRoot, binding)
  if (binding.engine === 'dual') return engineering.controllerTargetFor(installRoot, binding)
  assertRoutingIntegrity(binding, null, null)
}

/**
 * The live DSH sessions service, or null. Read with `ctx.get` (Cordis: a read without the `inject` requirement), never as `ctx.sessions`: this
 * plugin does not declare `inject` on purpose, because a required dependency would UNLOAD the transport guard while the service is missing,
 * and an unloaded guard lets requests through. `ctx.sessions` without `inject` throws on a real Cordis context.
 */
function sessionsOf(ctx) {
  try {
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
    return sessions && typeof sessions.get === 'function' ? sessions : null
  } catch { return null }
}

/**
 * A Nexus Nova Controller call (classifier, orchestrator, reviewer): its id carries the Controller's prefix AND no DSH session of that id
 * exists, so it executes no Engineering session. A real session that carries the prefix is checked like any other.
 */
function isNovaControllerCall(ctx, sessionId) {
  if (!/^nova_ctl_[0-9a-f]{24}$/.test(sessionId)) return false
  const sessions = sessionsOf(ctx)
  try { return Boolean(sessions) && !sessions.get(sessionId) } catch { return false }
}

/** Whether a live session is on the Nova preset. An unreadable session is not Nova: the Engineering assertions then apply as before. */
function isNovaSession(ctx, sessionId) {
  const sessions = sessionsOf(ctx)
  try {
    const live = sessions ? sessions.get(sessionId) : null
    return Boolean(live) && nova.sessionPreset(live) === nova.NOVA_PRESET
  } catch { return false }
}

function apply(ctx) {
  ctx.on('llm/stream', (request, next) => {
    // These auxiliary calls do not execute a controller-bound task step.
    if (request.purpose === 'compaction' || request.purpose === 'session-title') return next()
    if (typeof request.sessionId !== 'string' || request.sessionId === '') return next()
    // A Nexus Nova session is not an Engineering execution: its final route is asserted by the Nova adapter against the Nova Controller's
    // own target (nova-simple.cjs). Decided BEFORE the Engineering binding store is read, so Engineering state (even a damaged one) cannot
    // affect Nova.
    if (isNovaSession(ctx, request.sessionId) || isNovaControllerCall(ctx, request.sessionId)) return next()
    const installRoot = profiles.installRootOf()
    const binding = bindingFor(installRoot, request.sessionId)
    if (!binding) {
      // An unbound request of a session that is not Nova is refused before transport. This is what production did on the pinned DSH 0.2.2 host: the
      // earlier read here (`ctx.sessions`, no `inject`) threw for EVERY unbound request. The narrower rule this code once stated (refuse only the Nexus
      // presets, let other presets through) would let unbound sessions reach a provider; adopting it is an owner decision, not a fix.
      const sessions = sessionsOf(ctx)
      let preset = null
      try { const session = sessions ? sessions.get(request.sessionId) : null; preset = (session && session.header && session.header.agentPreset) || null } catch { preset = null }
      assertRoutingIntegrity({ engine: preset || 'unknown', taskId: 'unbound' }, null, request)
    }
    assertRoutingIntegrity(binding, expectedTargetFor(installRoot, binding), request)
    // The LLM adapter starts only when the returned stream is iterated. Inspect
    // again after downstream middleware has prepared that stream, before any
    // chunk can be requested from the adapter.
    const stream = next()
    assertRoutingIntegrity(binding, expectedTargetFor(installRoot, binding), request)
    return stream
  }, { global: true, prepend: true })
}

module.exports = { name: 'nexus-routing-integrity', apply, sessionsOf, bindingFor, routingTarget, assertRoutingIntegrity, expectedTargetFor }

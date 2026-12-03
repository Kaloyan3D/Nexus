'use strict'

/**
 * nexus/nova-dsh-sessions — the Nova worker-session ports over REAL DSH sessions (shared by the production composition and the development one).
 *
 * The strategies (Simple, Complex, Parallel) drive a worker through five ports: createSession, prompt, awaitTurnEnd, cancelTurn, inspectSession
 * (+ progressDigest). Here each port is one call into DSH's own services: the workspace registry/controller, the session controller and the
 * session persistence. Nothing in this module answers a model turn; a composition that scripts the model (development only) adds its own
 * `llm/stream` listener for the sessions listed in `owned`.
 *
 * The durable execution-origin classification of a session is written BEFORE its first turn by the caller-supplied `origin(request)` (it is never
 * relabelled: session-origin.cjs).
 */

const sessionOrigin = require('./session-origin.cjs')
const { scrub } = require('./dsh-model-transport.cjs')

/** Why DSH says a turn failed (the provider's or adapter's own words), bounded and with anything key-shaped removed; null when it says nothing. */
function turnFailure(reason) {
  const f = reason && (reason.failure || reason.error)
  const said = typeof f === 'string' ? f : f && (f.message || f.code)
  return said ? scrub((f && f.status ? 'HTTP ' + f.status + ': ' : '') + said) : null
}

/**
 * @param {{ service: (name: string) => any, dataRoot: string, origin: (request: object) => { origin: string, basis: string, activationId?: string|null, scenario?: string|null },
 *           core: () => object|null, classifyTurnEnd: (kind: string) => string }} options
 */
function createDshWorkerSessions({ service, dataRoot, origin, core, classifyTurnEnd }) {
  if (typeof service !== 'function' || typeof origin !== 'function' || typeof classifyTurnEnd !== 'function') throw new TypeError('createDshWorkerSessions: service, origin and classifyTurnEnd are required')
  const owned = new Map()   // sessionId -> { workspaceRoot }
  const turnEnds = new Map()
  const armTurn = (sessionId) => { const entry = { done: false, promise: null, resolve: null }; entry.promise = new Promise((resolve) => { entry.resolve = (v) => { entry.done = true; resolve(v) } }); turnEnds.set(sessionId, entry) }
  const eventsOf = async (sessionId) => {
    const live = (() => { try { const s = service('sessions'); return s && s.get(sessionId) } catch { return undefined } })()
    if (live) { try { return require('../Dsh-SessionEvents.cjs').sessionEvents(live) } catch { /* fall through to the durable record */ } }
    const persistence = service('sessionPersistence'); if (!persistence) return null
    const handle = await persistence.open(sessionId, 'read')
    try { const result = await handle.read(0); return Array.isArray(result) ? result : (result && Array.isArray(result.events) ? result.events : null) } finally { await handle.close() }
  }
  const ports = {
    async createSession(r) {
      sessionOrigin.writeOrigin(dataRoot, { sessionId: r.sessionId, ...origin(r) })
      armTurn(r.sessionId); owned.set(r.sessionId, { workspaceRoot: r.workspaceRoot })
      const registry = service('workspaceRegistry'); const controller = service('sessionController')
      if (!registry || !controller) throw new Error('DSH services unavailable')
      let workspace
      if (r.nodeId) {
        // a Parallel worker's isolated directory is its OWN DSH workspace: the real tool executor and sandbox resolve paths against it (the directory was allocated by the Controller)
        const wc = service('workspaceController'); if (!wc) throw new Error('the DSH workspace controller is unavailable')
        const registered = await wc.create({ path: r.workspaceRoot }); workspace = registered && registered.workspace
      } else workspace = await registry.resolveByPath(r.workspaceRoot)
      if (!workspace) throw new Error('the task workspace is not registered with DSH')
      const created = await controller.create({ sessionId: r.sessionId, workspaceId: workspace.id ?? workspace.workspaceId, agentPreset: r.agentPreset })
      return created && created.sessionId
    },
    async prepare() {},
    async prompt(r) {
      // declared BEFORE it is sent: the native chat guard drops every other input a worker session receives
      const c = core(); if (c && typeof c.authorizeWorkerPrompt === 'function') c.authorizeWorkerPrompt(r.sessionId, r.requestId)
      const prior = turnEnds.get(r.sessionId); if (prior && prior.done) armTurn(r.sessionId)
      await service('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal)
    },
    async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); const reason = await Promise.race([t ? t.promise : timeout, timeout]); return reason === 'error' && t && t.detail ? { reason, error: t.detail } : { reason } },
    async cancelTurn(sessionId) { service('sessionController').cancel({ sessionId }) },
    async inspectSession(sessionId) {
      const events = await eventsOf(sessionId).catch(() => null)
      if (!Array.isArray(events) || !events.length) return Array.isArray(events) ? { status: 'absent' } : null
      const ends = events.filter((e) => e.type === 'turn/end'); if (ends.length) { const kind = String(ends[ends.length - 1].data && ends[ends.length - 1].data.reason && ends[ends.length - 1].data.reason.kind || '').toLowerCase(); return { status: 'ended', turnEnd: ['completed', 'end', 'done'].includes(kind) ? 'completed' : kind || 'unknown' } }
      return null
    },
    async progressDigest(sessionId) {
      const events = (await eventsOf(sessionId).catch(() => null)) || []
      const calls = events.filter((e) => e.type === 'assistant/message').flatMap((e) => ((e.data.message && e.data.message.content) || []).filter((b) => b.type === 'tool-call'))
      return { toolCalls: calls.map((b) => b.name).slice(-30), bashCommands: [], lastMessage: '', turnsEnded: events.filter((e) => e.type === 'turn/end').length }
    },
  }
  /** Register the turn-end listener on the host context: only sessions these ports created resolve a pending turn. */
  function listen(ctx) {
    ctx.on('session/event', (session, event) => {
      if (!event || event.type !== 'turn/end' || !owned.has(session.id) || !turnEnds.has(session.id)) return
      const turn = turnEnds.get(session.id); const reason = (event.data && event.data.reason) || {}
      turn.detail = turnFailure(reason)
      turn.resolve(classifyTurnEnd(reason.kind))
    })
  }
  return { ports, owned, listen }
}

module.exports = { createDshWorkerSessions, turnFailure }

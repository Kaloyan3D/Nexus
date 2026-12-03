'use strict'

/**
 * nexus/nova-conversation — the native DSH chat adapter of the Controller-owned Nova lifecycle. It adds NO orchestration and holds NO lifecycle authority:
 *
 *  1. binding   one durable record per DSH conversation the user switched to Nexus Nova: which submission started which feature (`<data>/nexus/nova/conversations/<session>.json`);
 *  2. claim     at `agent/pre-step` a Nova conversation NEVER enters a step: the submitted message is written to the conversation's own log (so DSH renders it natively),
 *               the step is rejected (no default agent, no model call) and the existing `novaLifecycleStart` is called with an idempotency key derived from that submission;
 *  3. worker    a Nova worker session accepts only the prompts the Controller's own drivers issued; anything else typed or sent into it is dropped before a model call;
 *  4. mirror    the Controller's read models (novaTimeline, novaLifecycleStatus, novaGate) are projected (nova-chat-projection.cjs) into ignorable plugin records in the
 *               conversation log. The ledger and journals stay the only truth; the records are a view of them and are re-derived (never duplicated) after a restart.
 *               One thing comes from a worker session: when a task ends because its only worker changed nothing, the result carries that worker's closing text (a
 *               greeting, a question, "nothing to change"), which would otherwise be invisible behind a bare failure. It changes no outcome.
 *
 * DSH format v4 requires the first surface record of a log to be the system head. A conversation whose steps are all rejected would never get one, and a log with a user
 * message before the head is held by Nexus (session-health) and refused by DSH. The claim therefore writes a minimal Nova system head first, when the log has none.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { projectChatNodes, NODE_SCHEMA, NODE_TYPE, TRANSIENT } = require('./nova-chat-projection.cjs')
const { sessionEvents } = require('../Dsh-SessionEvents.cjs')
const Brief = require('./nova-conversation-brief.cjs')

const SCHEMA = 'nexus.nova.conversation-binding/1'
const START_WAIT_MS = 1500   // how long one sync pass waits for a start before showing the conversation as it is
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const WORKER_SESSION = /^nova_[0-9a-f]{32}$/
const SYSTEM_HEAD = 'This conversation runs in Nexus Nova mode. Requests sent here are executed by the Nexus Nova Controller in separate worker sessions; no agent answers in this conversation.'
/** Phases after which a new submission may start another lifecycle in the same conversation. Everything else still owns the workspace. */
// `task-accepted`: this submission's task is accepted and its feature stays open for later requests (R2): the submission itself is finished
const FINISHED = Object.freeze(['accepted', 'task-accepted', 'rejected', 'failed', 'refused-start', 'finished-open'])
const NO_CHANGE = 'NO_WORKSPACE_CHANGE'
const MAX_REPLY = 4000
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex')
const canonical = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  return JSON.stringify(value === undefined ? null : value)
}
const clip = (value, max = 300) => String(value === undefined || value === null ? '' : value).slice(0, max)
const textOf = (message) => (Array.isArray(message && message.content) ? message.content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n') : '')
const isUserInput = (message) => Boolean(message && message.source && message.source.kind === 'user')
const requestKeyOf = (message) => String((message.source && message.source.rpcId) || message.id || '')

/** The text of the LAST assistant message of a session, bounded: no reasoning, no tool call, nothing from an earlier message. */
function closingTextOf(session) {
  const events = session ? sessionEvents(session) : null
  if (!Array.isArray(events)) return null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (!events[i] || events[i].type !== 'assistant/message') continue
    const text = textOf(events[i].data && events[i].data.message).trim()
    return !text ? null : text.length > MAX_REPLY ? text.slice(0, MAX_REPLY - 1) + '…' : text
  }
  return null
}

/**
 * @param {object} options
 * @param {object} options.core the Controller core (`tasks` Task API, `nova`, `lifecycle`, `dataRoot`)
 * @param {object} options.principal the local-owner principal the Task API reads and starts with
 * @param {object} options.dsh { appendPluginRecord, createSystemMessage, pluginRecordOf } from the pinned DSH packages
 * @param {(id: string) => object|undefined} options.getSession the live DSH session, if loaded
 * @param {(sessionId: string, requestId: string) => boolean} options.isWorkerPromptAuthorized
 */
function createNovaConversations({ core, principal, dsh, getSession, isWorkerPromptAuthorized, log = () => {}, now = () => new Date().toISOString(), continuity = {} }) {
  const briefLimits = { maxChars: continuity.maxChars || Brief.DEFAULT_MAX_CHARS, maxEntries: continuity.maxEntries || Brief.DEFAULT_MAX_ENTRIES }
  const continuityOn = continuity.enabled !== false   // on by default within a conversation and its workspace
  if (!core || !core.dataRoot) throw new Error('nova-conversation needs the Controller core')
  for (const port of ['appendPluginRecord', 'createSystemMessage', 'pluginRecordOf']) if (!dsh || typeof dsh[port] !== 'function') throw new Error('nova-conversation needs dsh.' + port)
  const root = path.join(core.dataRoot, 'nexus', 'nova', 'conversations')
  const records = new Map()          // sessionId -> binding record (write-through cache)
  const mirrors = new Map()          // sessionId -> { size, nodes: Map(runKey + '/' + key -> {rev, digest, type, body, featureId}) }
  const openTurns = new Set()        // conversations whose turn is open: appending now would fold the node into that turn's collapsed process section
  const flights = new Map()          // sessionId -> serialized sync promise
  const starting = new Map()         // requestKey -> start promise
  const metrics = { claimed: 0, started: 0, startRefused: 0, nodesAppended: 0, workerRefused: 0, syncErrors: 0 }

  // ── the durable binding ────────────────────────────────────────────────
  const fileOf = (sessionId) => path.join(root, sessionId + '.json')
  function read(sessionId) {
    if (!SESSION_ID.test(String(sessionId))) return null
    if (records.has(sessionId)) return records.get(sessionId)
    let record = null
    try { record = JSON.parse(fs.readFileSync(fileOf(sessionId), 'utf8')) } catch (error) {
      // an unreadable binding must never turn a Nova conversation into an ordinary one (the default agent would run it)
      if (error.code !== 'ENOENT') record = { schema: SCHEMA, sessionId, nova: true, damaged: true, runs: [] }
    }
    if (record && (record.schema !== SCHEMA || record.sessionId !== sessionId || !Array.isArray(record.runs))) record = { schema: SCHEMA, sessionId, nova: true, damaged: true, runs: [] }
    // absence is cached too: every event of every ordinary session asks this, and only this adapter (in this host) ever creates a binding
    records.set(sessionId, record)
    return record
  }
  function write(record) {
    if (record.damaged) throw new Error('the conversation binding is damaged and is never overwritten')
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const temp = fileOf(record.sessionId) + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(record, null, 1) + '\n', { mode: 0o600 })
    fs.renameSync(temp, fileOf(record.sessionId))
    records.set(record.sessionId, record)
  }
  const listBindings = () => { try { return fs.readdirSync(root).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) } catch { return [] } }

  const available = () => Boolean(core.nova && core.lifecycle)
  const eventsOf = (session) => { const events = sessionEvents(session); return Array.isArray(events) ? events : null }
  const hasUserHistory = (session) => (eventsOf(session) || [{ type: 'user/message', data: { source: { kind: 'user' } } }]).some((e) => e.type === 'user/message' && isUserInput(e.data))

  function view(sessionId) {
    const record = read(sessionId)
    return {
      sessionId, nova: Boolean(record && record.nova), locked: Boolean(record && (record.runs.length || record.damaged)), available: available(), damaged: Boolean(record && record.damaged),
      runs: record ? record.runs.map((r) => ({ requestKey: r.requestKey, index: r.index || null, featureId: r.featureId || null, state: r.state, phase: r.phase || null, refusal: r.refusal || null, createdAt: r.createdAt, context: r.context === undefined || r.context === null ? r.context : Brief.contextView(r.context) })) : [],
      continuity: { enabled: continuityOn, contextFrom: record && record.contextFrom ? record.contextFrom : null },
    }
  }

  /** The mode switch of a BLANK conversation. A conversation that holds ordinary history, or that Nova already ran in, can never change sides. */
  function setMode(sessionId, enabled) {
    const refuse = (code, message) => ({ ok: false, code, message })
    if (!SESSION_ID.test(String(sessionId)) || WORKER_SESSION.test(String(sessionId))) return refuse('USAGE', 'not a conversation that can run Nexus Nova.')
    if (typeof enabled !== 'boolean') return refuse('USAGE', 'enabled must be true or false.')
    const session = getSession(sessionId)
    if (!session) return refuse('NOT_FOUND', 'the conversation is not open on this host.')
    const record = read(sessionId)
    if (record && (record.runs.length || record.damaged)) return enabled && record.nova ? { ok: true, data: view(sessionId) } : refuse('CONVERSATION_LOCKED', 'Nexus Nova already ran in this conversation; start a new session to use another mode.')
    if (enabled && hasUserHistory(session)) return refuse('CONVERSATION_NOT_BLANK', 'choose Nexus Nova on a new session: this conversation already has messages.')
    if (enabled && !available()) return refuse('NOVA_DISABLED', 'Nexus Nova is not enabled on this host.')
    try { write({ schema: SCHEMA, sessionId, nova: enabled, createdAt: (record && record.createdAt) || now(), runs: [] }) } catch (error) { return refuse('BINDING_STORE_FAILED', clip(error && error.message, 160)) }
    return { ok: true, data: view(sessionId) }
  }

  // ── the way back from a worker session ──────────────────────────────────
  const parents = new Map()          // worker session id -> the conversation whose lifecycle opened it (it never changes, so only found answers are cached)

  /** The Nova conversation a worker session belongs to, read from the Controller's own journals (every `worker-started` record names its session), or null. */
  async function parentOf(workerId) {
    if (!WORKER_SESSION.test(String(workerId))) return null
    if (parents.has(workerId)) return parents.get(workerId)
    for (const sessionId of listBindings()) {
      const record = read(sessionId)
      if (!record || !record.nova || record.damaged) continue
      for (const run of record.runs.filter((r) => r.featureId)) {
        let timeline
        try { timeline = await core.tasks.novaTimeline(principal, { featureId: run.featureId }) } catch (error) { log({ event: 'nova-conversation-parent-lookup-failed', sessionId, featureId: run.featureId, error: clip(error && error.message, 200) }); continue }
        if (!timeline.ok) continue
        for (const event of timeline.data.events || []) if (event.kind === 'worker-started' && event.detail && event.detail.sessionId) parents.set(event.detail.sessionId, sessionId)
        if (parents.has(workerId)) return parents.get(workerId)
      }
    }
    return null
  }

  // ── claim ──────────────────────────────────────────────────────────────
  const hasSystemHead = (session) => (eventsOf(session) || []).some((e) => e.type === 'system/message')
  const logged = (session, message) => (eventsOf(session) || []).some((e) => e.type === 'user/message' && e.data && e.data.id === message.id)

  function admitIntoLog(session, payload, messages) {
    const missing = messages.filter((m) => !logged(session, m))
    if (!missing.length) return
    session.append('step/start', { turn: payload.turn, step: payload.step })
    try {
      if (!hasSystemHead(session)) session.append('system/message', { turn: payload.turn, step: payload.step, message: dsh.createSystemMessage(SYSTEM_HEAD) }, { surfaceOp: 'append' })
      for (const message of missing) session.append('user/message', message, { surfaceOp: 'append' })
    } finally { session.append('step/end', { turn: payload.turn, step: payload.step }) }
  }

  function planRun(record, message, session) {
    const requestKey = requestKeyOf(message)
    if (record.runs.some((r) => r.requestKey === requestKey)) return null
    let text = textOf(message).trim()
    // `/fresh <request>`: Start Fresh for this submission (and every later one): nothing earlier is carried. The command itself is not part of the request.
    const fresh = /^\/fresh(\s|$)/i.test(text)
    if (fresh) { text = text.replace(/^\/fresh\s*/i, ''); record.contextFrom = record.runs.length + 1; record.freshAt = now() }
    // `text` is the user's verbatim submission, kept for the conversation brief of later submissions (`prompt` is the start input, dropped once started)
    const run = { requestKey, messageId: message.id || null, index: record.runs.length + 1, idempotencyKey: 'chat-' + sha256(record.sessionId + '\n' + requestKey).slice(0, 40), workspace: (session.header && session.header.cwd) || null, prompt: text, text, state: 'claimed', createdAt: now() }
    const busy = record.runs.find((r) => !FINISHED.includes(r.phase || r.state))
    const nonText = (message.content || []).some((b) => b && b.type !== 'text')
    if (!available()) refuseRun(run, 'NOVA_DISABLED', 'Nexus Nova is not enabled on this host, so nothing was started. No other agent runs this conversation.')
    else if (busy) refuseRun(run, 'NOVA_BUSY', 'A Nexus Nova execution is still open in this conversation. Resolve it or wait for it to finish, then send the request again.')
    else if (nonText || !text) refuseRun(run, 'UNSUPPORTED_INPUT', 'Nexus Nova accepts a text request without attachments.')
    else if (!run.workspace) refuseRun(run, 'NO_WORKSPACE', 'This conversation has no workspace.')
    return run
  }
  function refuseRun(run, code, message) { run.state = 'refused-start'; run.refusal = { code, message }; delete run.prompt; metrics.startRefused += 1 }

  async function claim(payload, session, record) {
    const users = payload.messages.filter(isUserInput)
    if (!users.length) { log({ event: 'nova-conversation-step-refused', sessionId: session.id, reason: 'no-user-input' }); return { kind: 'reject' } }
    if (record.damaged) { log({ event: 'nova-conversation-step-refused', sessionId: session.id, reason: 'binding-damaged' }); return { kind: 'reject' } }
    try {
      // durable BEFORE the message enters the log: after a crash the binding either owns this submission (and starts it once) or the submission was never accepted
      const next = { ...record, runs: [...record.runs] }
      for (const message of users) {
        const run = planRun(next, message, session)
        if (!run) continue
        // the conversation brief is decided HERE, once, and frozen into the claimed run before anything starts: a restart starts it with the same brief
        if (run.state === 'claimed' && continuityOn) { try { run.context = await briefFor(next, run, session) } catch (error) { log({ event: 'nova-conversation-brief-failed', sessionId: session.id, error: clip(error && error.message, 200) }); refuseRun(run, 'CONTEXT_UNAVAILABLE', 'The context of the earlier requests in this conversation could not be read, so nothing was started. Send the request again, or start fresh.') } }
        if (run.state === 'claimed' && !continuityOn) run.context = null
        next.runs.push(run); metrics.claimed += 1
      }
      write(next)
      admitIntoLog(session, payload, users)
    } catch (error) {
      log({ event: 'nova-conversation-claim-failed', sessionId: session.id, error: clip(error && error.message, 200) })
    }
    return { kind: 'reject' }
  }

  /** The authoritative outcome of an earlier run: the Controller's lifecycle status, never the binding's cached phase when the Controller can answer. */
  async function outcomeFor(run) {
    if (run.state === 'refused-start') return Brief.outcomeOf({ state: run.state, refusal: run.refusal })
    if (!run.featureId) return Brief.outcomeOf({ phase: run.phase || run.state })
    let status = null
    try { status = core.lifecycle ? await core.tasks.novaLifecycleStatus(principal, { featureId: run.featureId }) : null } catch { status = null }
    if (status && status.ok) return Brief.outcomeOf({ phase: status.data.phase, decision: status.data.decision, reason: status.data.reason })
    return Brief.outcomeOf({ phase: run.phase || 'unknown' })
  }
  /** The verbatim text of an earlier submission: kept in the binding; for a binding written before continuity, read back from the conversation's own log. */
  function textFor(run, session) {
    if (typeof run.text === 'string') return run.text
    const event = (eventsOf(session) || []).find((e) => e.type === 'user/message' && e.data && e.data.id && e.data.id === run.messageId && isUserInput(e.data))
    return event ? textOf(event.data).trim() : null
  }
  async function briefFor(record, run, session) {
    const earlier = []
    for (const r of record.runs) earlier.push({ index: r.index || earlier.length + 1, requestKey: r.requestKey, workspace: r.workspace, text: textFor(r, session), at: r.createdAt || null, featureId: r.featureId || null, outcome: await outcomeFor(r) })
    return Brief.buildBrief({ conversationId: record.sessionId, workspace: run.workspace, earlier, fromIndex: record.contextFrom || 0, ...briefLimits })
  }
  /** Start Fresh: the NEXT submission (and every later one) carries nothing from before this point. Earlier tasks are untouched. */
  function startFresh(sessionId) {
    const record = read(sessionId)
    if (!record || !record.nova) return { ok: false, code: 'NOT_NOVA', message: 'this conversation does not run Nexus Nova.' }
    if (record.damaged) return { ok: false, code: 'BINDING_DAMAGED', message: 'the conversation binding is damaged.' }
    try { write({ ...record, contextFrom: record.runs.length + 1, freshAt: now() }) } catch (error) { return { ok: false, code: 'BINDING_STORE_FAILED', message: clip(error && error.message, 160) } }
    return { ok: true, data: view(sessionId) }
  }

  /** A worker session runs only what the Controller's own driver sent it. */
  async function guardWorker(payload, session, next) {
    const foreign = payload.messages.filter((m) => isUserInput(m) && !isWorkerPromptAuthorized(session.id, requestKeyOf(m)))
    if (!foreign.length) return next()
    metrics.workerRefused += foreign.length
    log({ event: 'nova-worker-input-refused', sessionId: session.id, count: foreign.length })
    if (payload.step === 1 && foreign.length === payload.messages.filter(isUserInput).length) return { kind: 'reject' }
    // a foreign message steered into a RUNNING driver turn is dropped; the driver's turn continues
    const decision = await next()
    return decision && decision.kind === 'enter' ? { ...decision, messages: decision.messages.filter((m) => !foreign.includes(m)) } : decision
  }

  async function preStep(payload, next) {
    const session = payload && payload.agent && payload.agent.session
    if (!session || typeof session.id !== 'string' || !Array.isArray(payload.messages)) return next()
    if (WORKER_SESSION.test(session.id)) return guardWorker(payload, session, next)
    const record = read(session.id)
    if (!record || !record.nova) return next()
    return claim(payload, session, record)
  }

  function onSessionEvent(session, event) {
    if (!session || !event) return
    const record = read(session.id)
    if (!record || !record.nova) return
    if (event.type === 'turn/start') openTurns.add(session.id)
    else if (event.type === 'turn/end') { openTurns.delete(session.id); setImmediate(() => { void sync(session.id) }) }
  }

  // ── start (idempotent; also the restart recovery of a claimed submission) ──
  function startRun(sessionId, run) {
    if (starting.has(run.requestKey)) return starting.get(run.requestKey)
    const promise = (async () => {
      let response
      // the authorized conversation (this DSH session) goes with the request: the Controller may continue its open feature (R1/R2)
      try { response = await core.tasks.novaLifecycleStart(principal, { idempotencyKey: run.idempotencyKey, workspace: run.workspace, prompt: run.prompt, conversationId: sessionId, ...(run.context ? { context: run.context } : {}) }) } catch (error) { log({ event: 'nova-conversation-start-error', sessionId, error: clip(error && error.message, 200) }); return }
      const record = read(sessionId); const current = record && record.runs.find((r) => r.requestKey === run.requestKey)
      if (!current || current.state !== 'claimed') return
      const featureId = response.ok ? response.data.featureId : (response.error && response.error.details && response.error.details.featureId) || null
      if (response.ok) { current.state = 'started'; current.featureId = featureId; current.taskId = response.data.taskId || null; current.submissionId = response.data.submissionId || null; metrics.started += 1 }
      else if (response.error.retryable) return
      else if (featureId) { current.state = 'started'; current.featureId = featureId; metrics.started += 1 }   // the lifecycle exists and recorded its own refusal: show that
      else refuseRun(current, response.error.code, clip(response.error.message, 400))
      delete current.prompt
      write(record)
      log({ event: 'nova-conversation-run', sessionId, featureId: current.featureId || null, state: current.state, code: current.refusal ? current.refusal.code : null })
    })().finally(() => starting.delete(run.requestKey))
    starting.set(run.requestKey, promise)
    return promise
  }

  // ── mirror ─────────────────────────────────────────────────────────────
  function mirrorOf(session) {
    let mirror = mirrors.get(session.id)
    if (mirror && mirror.session === session) return mirror
    mirror = { session, nodes: new Map() }
    for (const event of eventsOf(session) || []) {
      if (event.type !== NODE_TYPE) continue
      const found = dsh.pluginRecordOf(event); const data = found && found.data
      if (!data || data.schema !== NODE_SCHEMA) continue
      const id = data.runKey + '/' + data.key; const prior = mirror.nodes.get(id)
      if (!prior || data.rev > prior.rev) mirror.nodes.set(id, { rev: data.rev, digest: data.digest, type: data.type, body: data.body, featureId: data.featureId })
    }
    mirrors.set(session.id, mirror)
    return mirror
  }

  function put(session, mirror, run, node) {
    const id = run.requestKey + '/' + node.key
    const body = JSON.parse(JSON.stringify(node.body))
    const digest = sha256(canonical(body))
    const prior = mirror.nodes.get(id)
    if (prior && prior.digest === digest) return false
    const record = { schema: NODE_SCHEMA, runKey: run.requestKey, featureId: run.featureId || null, key: node.key, type: node.type, rev: prior ? prior.rev + 1 : 1, digest, body }
    dsh.appendPluginRecord(session, NODE_TYPE, record)
    mirror.nodes.set(id, { rev: record.rev, digest, type: node.type, body, featureId: record.featureId })
    metrics.nodesAppended += 1
    return true
  }

  /** The run's nodes, preceded by the context node: exactly what was carried into this task from earlier requests, and what was not. */
  async function nodesFor(run) {
    const out = await lifecycleNodesFor(run)
    if (run.context) out.nodes = [{ key: 'context', type: 'context', body: Brief.contextView(run.context) }, ...out.nodes]
    return out
  }
  async function lifecycleNodesFor(run) {
    if (run.state === 'claimed') return { nodes: [{ key: 'strategy', type: 'strategy', body: { state: 'routing', featureId: null } }], phase: null }
    if (run.state === 'refused-start') return { nodes: [{ key: 'strategy', type: 'strategy', body: { state: 'refused', featureId: run.featureId || null, code: run.refusal.code, message: run.refusal.message } }], phase: 'refused-start' }
    // the Controller's journals, ledger and lifecycle log only: no worker session record is read (their content is DSH's to render, in the worker session)
    const timeline = await core.tasks.novaTimeline(principal, { featureId: run.featureId })
    if (!timeline.ok) throw new Error('timeline ' + timeline.error.code)
    // a host without an active lifecycle still shows the recorded history; it cannot know a live phase or a pending gate
    const status = core.lifecycle ? await core.tasks.novaLifecycleStatus(principal, { featureId: run.featureId }) : null
    let gate = null
    if (status && status.ok && status.data.gate) { const answer = await core.tasks.novaGate(principal, { featureId: run.featureId }); if (answer.ok) gate = answer.data }
    // THIS submission's phase (a feature may span several submissions of the conversation: each run shows its own task, R2)
    const mine = status && status.ok && Array.isArray(status.data.submissions) ? status.data.submissions.find((s) => (run.submissionId && s.submissionId === run.submissionId) || (run.taskId && s.taskId === run.taskId)) : null
    return { nodes: projectChatNodes({ featureId: run.featureId, timeline: timeline.data, status: status && status.ok ? status.data : null, gate }), phase: status && status.ok ? (mine ? mine.phase : status.data.phase) : null, live: Boolean(status && status.ok) }
  }

  /**
   * Adds `workerReply` to a no-change result of an execution with exactly one worker session (with several, no single message is the answer). After a restart the
   * worker session may not be loaded: what the conversation already shows is then kept, never replaced by a result without it.
   */
  function addWorkerReply(nodes, shown) {
    const result = nodes.find((n) => n.type === 'result' && n.body.code === NO_CHANGE)
    if (!result) return
    const execution = nodes.filter((n) => n.type === 'execution' && n.body.sessions.length).pop()
    if (!execution || execution.body.sessions.length !== 1) return
    const workerId = String(execution.body.sessions[0].sessionId)
    const reply = (WORKER_SESSION.test(workerId) ? closingTextOf(getSession(workerId)) : null) || (shown && shown.body.code === NO_CHANGE ? shown.body.workerReply : null)
    if (reply) result.body.workerReply = reply
  }

  async function syncOnce(sessionId) {
    const record = read(sessionId)
    if (!record || !record.nova || record.damaged) return
    // a start may wait minutes (Sentry readiness): the conversation shows its claimed run meanwhile, and the outcome as soon as it is known
    for (const run of record.runs.filter((r) => r.state === 'claimed')) {
      if (!available()) continue
      const pending = startRun(sessionId, run)
      const settledNow = await Promise.race([pending.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), START_WAIT_MS))])
      if (!settledNow) pending.then(() => { void sync(sessionId) })
    }
    const session = getSession(sessionId)
    if (!session) return          // the log is appended only while DSH has the conversation loaded; opening it loads it and the next pass catches up
    for (const run of read(sessionId).runs) {
      if (run.settled) continue
      let projected
      try { projected = await nodesFor(run) } catch (error) { metrics.syncErrors += 1; log({ event: 'nova-conversation-sync-failed', sessionId, featureId: run.featureId || null, error: clip(error && error.message, 200) }); continue }
      if (openTurns.has(sessionId) || getSession(sessionId) !== session) return
      const mirror = mirrorOf(session)
      addWorkerReply(projected.nodes, mirror.nodes.get(run.requestKey + '/result'))
      let blank = true
      for (const node of projected.nodes) if (put(session, mirror, run, node)) blank = false
      if (projected.live) {
        const present = new Set(projected.nodes.map((n) => run.requestKey + '/' + n.key))
        for (const [id, prior] of [...mirror.nodes]) {
          if (!id.startsWith(run.requestKey + '/') || present.has(id) || !TRANSIENT.includes(prior.type) || prior.body.state === 'superseded' || prior.body.state === 'decided') continue
          if (put(session, mirror, run, { key: id.slice(run.requestKey.length + 1), type: prior.type, body: { ...prior.body, state: 'superseded' } })) blank = false
        }
      }
      const current = read(sessionId); const stored = current.runs.find((r) => r.requestKey === run.requestKey)
      if (!stored) continue
      const phase = run.state === 'refused-start' ? 'refused-start' : projected.phase
      // settled: a Controller decision (or a refusal to start) is final and everything about it is already in the log
      const settled = blank && ['accepted', 'task-accepted', 'rejected', 'refused-start', 'finished-open'].includes(phase)
      if ((phase && stored.phase !== phase) || settled !== Boolean(stored.settled)) { if (phase) stored.phase = phase; if (settled) stored.settled = true; write(current) }
    }
  }

  /** One pass for one conversation; passes of a conversation never overlap (a second one would append the same node twice). */
  function sync(sessionId) {
    const prior = flights.get(sessionId) || Promise.resolve()
    const run = prior.then(() => syncOnce(sessionId)).catch((error) => { metrics.syncErrors += 1; log({ event: 'nova-conversation-sync-failed', sessionId, error: clip(error && error.message, 200) }) })
    flights.set(sessionId, run)
    return run
  }
  async function syncAll() {
    for (const sessionId of listBindings()) {
      const record = read(sessionId)
      if (record && record.nova && record.runs.some((r) => !r.settled)) await sync(sessionId)
    }
  }

  let timer = null; let ticking = false
  function start(intervalMs = 1000) {
    if (timer) return
    timer = setInterval(() => { if (ticking) return; ticking = true; syncAll().finally(() => { ticking = false }) }, intervalMs)
    if (timer.unref) timer.unref()
  }
  function stop() { if (timer) clearInterval(timer); timer = null }

  return Object.freeze({ view, setMode, startFresh, parentOf, preStep, onSessionEvent, sync, syncAll, start, stop, metrics: () => ({ ...metrics }) })
}

module.exports = { createNovaConversations, SCHEMA, SYSTEM_HEAD, WORKER_SESSION }

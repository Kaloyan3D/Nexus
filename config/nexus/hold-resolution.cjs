'use strict'

/**
 * nexus/hold-resolution — the minimum authenticated, Controller-owned operator resolution of a HELD Nova task (Simple, Complex, Parallel).
 *
 * WHY. N01 holds a task when an effect's outcome is unknown (a worker session whose end was unconfirmed, a model request whose outcome is
 * ambiguous, a command, a publish interrupted by a crash). Until now nothing could inspect that, settle it or close the task. This module
 * adds exactly three Controller-side acts and nothing else:
 *
 *   inspect   read the exact uncertain operations with their durable history and the CONTROLLER'S OWN observation of each:
 *               confirmed-completed   the Controller observed the effect did happen (e.g. the session log shows a normal turn end; the
 *                                      destination equals the integrated tree)
 *               confirmed-failed      the Controller observed it did not happen, or that no process exists that could still complete it
 *                                      (the previous host is gone, the session is absent, the destination equals the baseline)
 *               unknown               the Controller cannot tell. Only abandonment is possible; the effect stays held for good.
 *   resolve   record a decision per operation as a trusted, operator-attributed Controller observation bound to that operation, then
 *             resolve the effect in the journal (N01 `resolveEffect`). `confirm` applies the Controller's classification (and, for a
 *             session still bound in this host, first STOPS it and observes the result). `assert-failed` is accepted only for the two kinds
 *             the Controller cannot observe (a model request, a command) and is recorded as an operator assertion, never as a confirmation.
 *             Optionally releases the task (below).
 *   release   return the task to the state it was held from, only when EVERY operation is resolved, no session of the task is live in this
 *             host and the strategy's guard (Parallel: every worker node accounted for) agrees. N01 re-checks all of it in the journal.
 *   abandon   close the task (held -> cancelling -> interrupted) with provenance, after stopping any live session. Unknown outcomes are
 *             recorded as unresolved at abandonment; nothing is claimed about them.
 *
 * NEVER: replay an ambiguous effect (nothing here dispatches a model call, a command, a session or a publish); refund uncertain budget
 * consumption (a resolved permit is charged in full by N02: there is no usage evidence); change the task identity, the attempt or the journal
 * rules (N01 enforces them); let a client name the operator (the Task API derives it from the host-authenticated principal).
 */

const crypto = require('node:crypto')
const C = require('./contracts.cjs')

const INTERNAL = { kind: 'internal' }
const KINDS = Object.freeze({ resolution: 'hold-resolution', release: C.HOLD_RELEASE_EVIDENCE_KIND, abandon: 'hold-abandon' })
const DECISIONS = Object.freeze(['confirm', 'assert-failed'])
const RANK = Object.freeze({ 'agent-session': 0, 'model-permit': 1, 'shell-command': 2, 'workspace-publish': 3 })
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const text = (v, max) => String(v === undefined || v === null ? '' : v).slice(0, max)
const fail = (code, message, details) => ({ ok: false, code, message, ...(details ? { details } : {}) })
const ok = (data) => ({ ok: true, data })

const heldEffects = (view) => view.effects.filter((e) => e.state === 'held')
const rankOf = (e) => (RANK[e.kind] === undefined ? 9 : RANK[e.kind])

/**
 * What the Controller can establish about ONE held operation, from its own observations only (never from an agent claim).
 * `ctx`: { view, generation, simple, ports, driver, host, taskId }.
 */
async function classify(ctx, effect) {
  const p = effect.params || {}
  const base = { opId: effect.opId, kind: effect.kind, heldReason: effect.heldReason, intentSeq: effect.intentSeq, issuedBy: effect.intentGen && effect.intentGen !== ctx.generation ? 'previous-host-generation' : 'this-host-generation' }
  const restarted = base.issuedBy === 'previous-host-generation'
  const liveForAgent = (agentId) => Boolean(ctx.simple && typeof ctx.simple.liveSessions === 'function' && ctx.simple.liveSessions(ctx.taskId).some((b) => b.agentId === agentId))
  if (effect.kind === 'agent-session') {
    const sessionId = String(p.sessionId || '')
    const bound = Boolean(ctx.simple && ctx.simple.isBound(sessionId))
    const facts = { sessionId, nodeId: p.nodeId || null, nodeAttempt: p.nodeAttempt || null, boundInThisHost: bound, restarted }
    if (bound) return { ...base, facts, outcome: 'unknown', basis: null, action: 'stop', reason: 'the session is still bound in this host: confirming stops it and observes how it ends', allowed: ['confirm'] }
    let inspected = null
    if (ctx.ports && typeof ctx.ports.inspectSession === 'function') { try { inspected = await ctx.ports.inspectSession(sessionId) } catch { inspected = null } }
    if (inspected && typeof inspected === 'object') {
      facts.observed = text(inspected.status, 40); facts.turnEnd = inspected.turnEnd ? text(inspected.turnEnd, 40) : null
      if (inspected.status === 'ended') return { ...base, facts, outcome: inspected.turnEnd === 'completed' ? 'confirmed-completed' : 'confirmed-failed', basis: 'session-record', reason: 'the durable session record shows the turn ended (' + facts.turnEnd + ')', allowed: ['confirm'] }
      if (inspected.status === 'absent') return { ...base, facts, outcome: 'confirmed-failed', basis: 'session-record', reason: 'there is no session record: nothing ran', allowed: ['confirm'] }
      if (inspected.status === 'running') return { ...base, facts, outcome: 'unknown', basis: null, reason: 'the session record says it is still running somewhere this host does not control', allowed: [] }
    }
    if (restarted) return { ...base, facts, outcome: 'confirmed-failed', basis: 'host-restarted', reason: 'issued by a previous host generation: its agent loop is gone and cannot continue (partial work may exist and is never treated as a result)', allowed: ['confirm'] }
    return { ...base, facts, outcome: 'unknown', basis: null, reason: 'the Controller cannot observe this session (no session record port, not bound here, same host generation)', allowed: [] }
  }
  if (effect.kind === 'model-permit') {
    const started = ctx.view.evidence.some((e) => e.kind === 'permit-start' && e.trusted && e.operationId === effect.opId)
    const facts = { agentId: p.agentId || null, provider: p.provider || null, model: p.model || null, reservedTokens: p.reserve && p.reserve.tokens, requestStartedDurably: started }
    if (liveForAgent(p.agentId)) return { ...base, facts, outcome: 'unknown', basis: null, reason: 'the agent still has a live session in this host: resolve that session first', allowed: [] }
    return { ...base, facts, outcome: 'confirmed-failed', basis: 'no-delivery-possible', reason: 'no process of this task can still receive this request\'s answer; the answer was never recorded. Budget: charged in full, never refunded without usage evidence', allowed: ['confirm'] }
  }
  if (effect.kind === 'shell-command') {
    const facts = { agentId: p.agentId || null, commandChars: p.commandChars, confinement: p.confinement || null }
    if (liveForAgent(p.agentId)) return { ...base, facts, outcome: 'unknown', basis: null, reason: 'the agent still has a live session in this host: resolve that session first', allowed: [] }
    return { ...base, facts, outcome: 'unknown', basis: null, reason: 'a command\'s effects on the workspace cannot be observed by the Controller; the operator may ASSERT it produced no usable result (recorded as an assertion, not a confirmation)', allowed: ['assert-failed'] }
  }
  if (ctx.driver && typeof ctx.driver.classifyHeldEffect === 'function') {
    let c = null
    try { c = await ctx.driver.classifyHeldEffect(ctx.host, ctx.view, effect) } catch { c = null }
    if (c && typeof c === 'object') return { ...base, facts: c.facts || {}, outcome: c.outcome, basis: c.basis || null, reason: text(c.reason, 300), allowed: c.outcome === 'unknown' ? [] : ['confirm'] }
  }
  return { ...base, facts: {}, outcome: 'unknown', basis: null, reason: 'the Controller has no way to observe this kind of operation', allowed: [] }
}

/** The read-only report: what is held, what the Controller knows, what may be done. */
async function inspect(ctx) {
  const { view } = ctx
  const releasable = view.state === 'held' && Boolean(view.hold) && String(view.hold.reason).startsWith('uncertain-effect:') && C.HOLD_RELEASABLE_TO.includes(view.hold.from)
  const effects = []
  for (const e of heldEffects(view).sort((a, b) => rankOf(a) - rankOf(b) || a.intentSeq - b.intentSeq)) effects.push(await classify(ctx, e))
  const live = ctx.simple && typeof ctx.simple.liveSessions === 'function' ? ctx.simple.liveSessions(ctx.taskId).map((b) => ({ sessionId: b.sessionId, agentId: b.agentId })) : []
  const children = ctx.driver && typeof ctx.driver.orchestrationView === 'function' ? (ctx.driver.orchestrationView(view).nodes || []).map((n) => ({ id: n.id, state: n.state, attempts: n.attempts, agentId: n.agentId })) : null
  const history = view.effects.filter((e) => !['model-permit', 'shell-command'].includes(e.kind) || e.state === 'held').map((e) => ({ opId: e.opId, kind: e.kind, state: e.state, intentSeq: e.intentSeq, heldReason: e.heldReason || null, resolution: e.resolution ? { resolution: e.resolution.resolution, evidenceId: e.resolution.evidenceId } : null, nodeId: e.params && e.params.nodeId ? e.params.nodeId : undefined })).slice(-60)
  const holdEvidence = view.evidence.filter((e) => e.trusted && Object.values(KINDS).includes(e.kind)).map((e) => ({ kind: e.kind, evidenceId: e.evidenceId, operationId: e.operationId, operatorId: e.payload && e.payload.operatorId })).slice(-40)
  const blockers = releaseBlockers(ctx, view, effects)
  return { taskId: view.taskId, state: view.state, revision: String(view.revision), hold: view.hold, holdReleases: (view.holdReleases || []).length, canResolve: view.state === 'held', releasable, canRelease: releasable && blockers.length === 0, releaseBlockers: blockers, canAbandon: view.state === 'held' || view.state === 'cancelling', heldOperations: effects, liveSessionsInThisHost: live, children, history, holdEvidence, budgetNote: 'uncertain consumption stays charged in full; resolving an operation never refunds it' }
}

function releaseBlockers(ctx, view, classified) {
  const blockers = []
  if (view.state !== 'held') blockers.push('the task is not held')
  else if (!view.hold || !String(view.hold.reason).startsWith('uncertain-effect:')) blockers.push('the hold is for ' + String(view.hold && view.hold.reason).split(':')[0] + ': it can only be abandoned')
  else if (!C.HOLD_RELEASABLE_TO.includes(view.hold.from)) blockers.push('the task cannot return to ' + view.hold.from)
  const open = view.effects.filter((e) => e.state === 'held' || (e.state === 'intended' && e.attemptId === view.currentAttemptId))
  if (open.length) blockers.push(open.length + ' operation(s) unresolved: ' + open.slice(0, 8).map((e) => e.kind + ' ' + e.opId).join(', '))
  const live = ctx.simple && typeof ctx.simple.liveSessions === 'function' ? ctx.simple.liveSessions(ctx.taskId) : []
  if (live.length) blockers.push(live.length + ' session(s) of this task are still live in this host')
  if (ctx.driver && typeof ctx.driver.releaseGuard === 'function') { try { for (const b of ctx.driver.releaseGuard(view) || []) blockers.push(b) } catch { blockers.push('the strategy could not account for its workers') } }
  void classified
  return blockers
}

/** Stop a session this host still has bound and observe how it ends. Never claims a stop it did not observe. */
async function stopSession(ctx, sessionId) {
  const ports = ctx.ports
  if (!ports || typeof ports.cancelTurn !== 'function' || typeof ports.awaitTurnEnd !== 'function') return { confirmed: false, reason: 'no-session-ports' }
  try { await ports.cancelTurn(sessionId) } catch { /* the observation below decides */ }
  let end
  try { end = await ports.awaitTurnEnd(sessionId, { timeoutMs: ctx.stopTimeoutMs || 8000 }) } catch { end = { reason: 'unknown' } }
  const confirmed = Boolean(end) && ['end', 'error', 'aborted'].includes(end.reason)
  if (confirmed && ctx.simple) { try { await ctx.simple.turnEnded(sessionId) } catch { /* settled by the resolution */ } ctx.simple.unbindSession(sessionId) }
  return { confirmed, reason: end && end.reason }
}

function provenance(ctx, input) {
  return { operatorId: ctx.actor.operatorId, principalId: ctx.actor.principalId, via: ctx.actor.via || null, reason: text(input.reason, 300).trim() }
}

const recordObservation = (ctx, view, kind, opKey, payload, operationId) => ctx.parts.store.recordObservation(INTERNAL, { taskId: view.taskId, attemptId: view.currentAttemptId, kind, opKey, ...(operationId ? { operationId } : {}), subjectDigest: sha256(C.canonicalize(payload)), payload })

/**
 * Apply the operator's decisions (dependency order: sessions, requests, commands, publishes), then optionally release.
 * `input`: { decisions:[{opId, decision}], release?:boolean, reason }. Returns per-operation outcomes and the release verdict.
 */
async function resolve(ctx, input) {
  let view = ctx.viewOf()
  if (view.state !== 'held') return fail('NOT_HELD', 'The task is not held.', { state: view.state })
  if (!Array.isArray(input.decisions) || input.decisions.length > 64) return fail('USAGE', 'decisions must be a list of at most 64.')
  const seen = new Set()
  for (const d of input.decisions) {
    if (!d || typeof d.opId !== 'string' || !DECISIONS.includes(d.decision) || seen.has(d.opId)) return fail('USAGE', 'each decision names one held operation once, with decision confirm or assert-failed.')
    seen.add(d.opId)
  }
  const prov = provenance(ctx, input)
  if (prov.reason === '') return fail('USAGE', 'a resolution needs a reason.')
  const ordered = [...input.decisions].sort((a, b) => { const ea = view.effects.find((e) => e.opId === a.opId); const eb = view.effects.find((e) => e.opId === b.opId); return (ea ? rankOf(ea) : 9) - (eb ? rankOf(eb) : 9) })
  const results = []
  for (const d of ordered) {
    view = ctx.viewOf()
    const effect = view.effects.find((e) => e.opId === d.opId)
    if (!effect) { results.push({ opId: d.opId, ok: false, code: 'UNKNOWN_OPERATION' }); continue }
    if (effect.state !== 'held') { results.push({ opId: d.opId, ok: false, code: 'NOT_HELD', state: effect.state }); continue }
    let cls = await classify({ ...ctx, view }, effect)
    let stopped = null
    if (d.decision === 'confirm' && cls.action === 'stop') {
      stopped = await stopSession(ctx, String(effect.params.sessionId))
      if (!stopped.confirmed) { results.push({ opId: d.opId, ok: false, code: 'STOP_NOT_CONFIRMED', reason: stopped.reason }); continue }
      // the Controller itself observed how the session ended after the stop
      cls = { ...cls, outcome: stopped.reason === 'end' ? 'confirmed-completed' : 'confirmed-failed', basis: 'controller-stopped-session', action: undefined, reason: 'the Controller stopped the session and observed its turn end (' + stopped.reason + ')', allowed: ['confirm'] }
    }
    let resolution; let basis
    if (d.decision === 'confirm') {
      if (cls.outcome === 'unknown' || !cls.allowed.includes('confirm')) { results.push({ opId: d.opId, ok: false, code: 'NOT_CONFIRMABLE', reason: cls.reason }); continue }
      resolution = cls.outcome === 'confirmed-completed' ? 'succeeded' : 'failed'; basis = 'confirmed:' + cls.basis
    } else {
      if (!cls.allowed.includes('assert-failed')) { results.push({ opId: d.opId, ok: false, code: 'ASSERTION_NOT_ALLOWED', reason: cls.reason }); continue }
      resolution = 'failed'; basis = 'operator-asserted'
    }
    ctx.faultPoint('hold:before-resolution-evidence')
    const payload = { decision: d.decision, resolution, basis, classification: { outcome: cls.outcome, basis: cls.basis, reason: text(cls.reason, 300), issuedBy: cls.issuedBy, facts: cls.facts }, stoppedSession: stopped ? { confirmed: true, turnEnd: stopped.reason } : null, kind: effect.kind, ...prov }
    const evidence = recordObservation(ctx, view, KINDS.resolution, 'hold-evidence-' + effect.opId, payload, effect.opId)
    ctx.faultPoint('hold:after-resolution-evidence')
    view = ctx.viewOf()
    ctx.parts.store.resolveEffect(INTERNAL, { taskId: view.taskId, opId: effect.opId, resolution, evidenceId: evidence.evidenceId, opKey: 'hold-resolve-' + effect.opId })
    ctx.faultPoint('hold:after-resolution')
    results.push({ opId: d.opId, ok: true, kind: effect.kind, resolution, basis })
  }
  view = ctx.viewOf()
  let released = null
  if (input.release === true) released = await release(ctx, input)
  view = ctx.viewOf()
  return ok({ taskId: view.taskId, revision: String(view.revision), state: view.state, results, release: released, unresolved: heldEffects(view).map((e) => ({ opId: e.opId, kind: e.kind })) })
}

/** Release the hold if (and only if) every guard agrees; N01 re-checks the invariants in the journal. */
async function release(ctx, input) {
  let view = ctx.viewOf()
  const blockers = releaseBlockers(ctx, view, null)
  if (blockers.length) return { released: false, blockers }
  const prov = provenance(ctx, input)
  const children = ctx.driver && typeof ctx.driver.orchestrationView === 'function' ? (ctx.driver.orchestrationView(view).nodes || []).map((n) => ({ id: n.id, state: n.state, attempts: n.attempts })) : null
  const resolved = view.effects.filter((e) => e.resolution).map((e) => ({ opId: e.opId, kind: e.kind, resolution: e.resolution.resolution }))
  ctx.faultPoint('hold:before-release-evidence')
  const evidence = recordObservation(ctx, view, KINDS.release, 'hold-release-evidence-' + (view.holdReleases || []).length, { holdFrom: view.hold.from, holdReason: view.hold.reason, resolvedOperations: resolved.slice(-40), children, ...prov })
  view = ctx.viewOf()
  const attempt = ctx.attemptOf(view)
  ctx.faultPoint('hold:before-release')
  const receipt = ctx.parts.store.releaseHold(INTERNAL, { taskId: view.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision, evidenceId: evidence.evidenceId, opKey: 'hold-release-' + (view.holdReleases || []).length })
  ctx.faultPoint('hold:after-release')
  return { released: true, to: ctx.viewOf().state, receiptId: receipt.receiptId }
}

/**
 * Close the task with provenance: stop any live session of it, record what was unresolved, held -> cancelling -> interrupted.
 * Idempotent and resumable (a task already `cancelling` is completed). Unknown outcomes stay held and charged; nothing is claimed about them.
 */
async function abandon(ctx, input) {
  let view = ctx.viewOf()
  if (!['held', 'cancelling'].includes(view.state)) return fail('NOT_HELD', 'Only a held (or already cancelling) task can be abandoned.', { state: view.state })
  const prov = provenance(ctx, input)
  if (prov.reason === '') return fail('USAGE', 'abandoning a task needs a reason.')
  const stopped = []
  if (view.state === 'held' && ctx.simple && typeof ctx.simple.liveSessions === 'function') {
    for (const b of ctx.simple.liveSessions(ctx.taskId)) { const r = await stopSession(ctx, b.sessionId); stopped.push({ sessionId: b.sessionId, agentId: b.agentId, confirmed: r.confirmed, turnEnd: r.reason }) }
  }
  if (view.state === 'held') {
    const unresolved = []
    for (const e of heldEffects(view)) { const c = await classify({ ...ctx, view }, e); unresolved.push({ opId: e.opId, kind: e.kind, outcome: c.outcome, basis: c.basis }) }
    ctx.faultPoint('hold:before-abandon-evidence')
    recordObservation(ctx, view, KINDS.abandon, 'hold-abandon-evidence', { holdReason: view.hold && view.hold.reason, holdFrom: view.hold && view.hold.from, unresolvedAtAbandon: unresolved.slice(0, 60), stoppedSessions: stopped, budget: 'uncertain consumption stays charged in full', ...prov })
    view = ctx.viewOf()
    const attempt = ctx.attemptOf(view)
    ctx.parts.store.transition(INTERNAL, { taskId: view.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision, opKey: 'hold-abandon-cancelling', to: 'cancelling', reason: 'operator-abandoned:' + text(prov.operatorId, 60) })
    ctx.faultPoint('hold:after-abandon-cancelling')
    view = ctx.viewOf()
  }
  if (view.state === 'cancelling') {
    const attempt = ctx.attemptOf(view)
    ctx.parts.store.transition(INTERNAL, { taskId: view.taskId, expectedRevision: view.revision, attemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision, opKey: 'hold-abandon-interrupted', to: 'interrupted', reason: 'operator-abandoned' })
  }
  view = ctx.viewOf()
  return ok({ taskId: view.taskId, revision: String(view.revision), state: view.state, stoppedSessions: stopped, unresolvedOperations: heldEffects(view).map((e) => ({ opId: e.opId, kind: e.kind })) })
}

module.exports = { inspect, resolve, release, abandon, classify, releaseBlockers, stopSession, KINDS, DECISIONS }

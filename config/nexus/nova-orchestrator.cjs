'use strict'

/**
 * nexus/nova-orchestrator — the Controller-side orchestrator CLIENT shared by Nova Complex and Nova Parallel.
 *
 * The orchestrator is not an agent and not a process: it is a few bounded, N02-admitted model calls the Controller makes at
 * decision points, whose replies are untrusted text that a strict parser turns into a plan or a decision (or refuses). This
 * module is only the call path, extracted unchanged from Nova Complex so both strategies make orchestrator calls the same way:
 *   - one N02 admission per call, on the orchestrator's OWN budget scope, with the orchestrator's identity and routed model;
 *   - an explicit output cap (a reasoning model can spend a small cap on reasoning alone and return no text);
 *   - structured output (`json_object`) only for a routed model the registry has VERIFIED for it;
 *   - never retried; a refusal makes no provider contact; an ambiguous outcome is uncertain (N02) and holds the task;
 *   - a truncated reply without a closing brace is refused before any parse.
 * It has no tools, no workspace access and no write path to the journal other than the Controller observations the strategy
 * driver records itself.
 */

const crypto = require('node:crypto')
const C = require('./contracts.cjs')
const { createModelCallAdapter } = require('./model-call-adapter.cjs')

const INTERNAL = { kind: 'internal' }
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')

/** The first JSON object inside a reply (prose or a code fence around it is tolerated; two objects or a non-object are not). */
function extractJson(source) {
  const s = String(source || '')
  const a = s.indexOf('{'); const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return { error: 'no-json-object' }
  try { const doc = JSON.parse(s.slice(a, b + 1)); return doc && typeof doc === 'object' && !Array.isArray(doc) ? { doc } : { error: 'not-an-object' } } catch { return { error: 'unparseable-json' } }
}

/**
 * @param {object} options
 * @param {{route:(role:string)=>{provider:string,model:string}, supports?:Function}} options.roles
 * @param {{call:Function}} options.transport
 * @param {number} [options.callOutputTokens]
 */
function createOrchestratorClient(options) {
  const { roles, transport } = options
  const callOutputTokens = options.callOutputTokens || 8192
  const effort = ['low', 'medium', 'high'].includes(options.reasoningEffort) ? options.reasoningEffort : null   // asked for only where the registry verified the routed model accepts it
  const stats = { orchestratorCalls: 0 }
  let adapter = null

  /** One N02-admitted orchestrator model call. Never throws; never retries; refusals make no provider contact. */
  async function call(host, view, attempt, kind, input, callOptions = {}) {
    const cap = Number.isInteger(callOptions.maxOutputTokens) && callOptions.maxOutputTokens > 0 ? callOptions.maxOutputTokens : callOutputTokens   // a strategy may size the cap per decision point (a plan needs far more room than a verdict)
    const parts = host.parts()
    const budget = view.budgets.find((b) => b.ownerAgentId === host.agents.orchestrator.agentId)
    if (!budget) return { ok: false, code: 'BUDGET_INVALID', message: 'The task has no orchestrator budget scope.' }
    let configured = null; try { configured = roles.route('orchestrator') } catch (error) { if (typeof host.taskTarget !== 'function' || !host.taskTarget(view, 'orchestrator', null)) throw error }
    const route = typeof host.taskTarget === 'function' ? host.taskTarget(view, 'orchestrator', configured) : configured
    // a pinned output limit (a settings choice) bounds every orchestrator decision of this task
    const bounded = Number.isInteger(route.maxOutputTokens) ? Math.min(cap, route.maxOutputTokens) : cap
    if (!adapter) adapter = createModelCallAdapter({ admission: parts.admission, transport })
    const ordinal = parts.admission.status(INTERNAL, view.taskId).operations.filter((o) => o.agentId === host.agents.orchestrator.agentId).length
    const decision = parts.admission.admit(INTERNAL, {
      taskId: view.taskId, attemptId: attempt.attemptId, expectedRevision: view.revision,
      idempotencyKey: 'oc-' + sha256(view.taskId + ':' + attempt.attemptId + ':' + kind + ':' + ordinal).slice(0, 40),
      principalId: view.principalId, agent: { agentId: host.agents.orchestrator.agentId, role: 'orchestrator' }, budgetId: budget.budgetId, operation: 'model-call',
      provider: route.provider, model: route.model, workspaceId: view.workspace.id, expected: { inputTokensUpperBound: Math.ceil(Buffer.byteLength(input) / 2) + 64, maxOutputTokens: bounded },
    })
    if (decision.decision !== 'admitted') return { ok: false, code: 'ORCHESTRATOR_REFUSED', message: 'Admission refused the orchestrator call (' + route.provider + '/' + route.model + ': ' + decision.decision + ', ' + decision.reason + ') before any provider contact.', details: { decision: decision.decision, reason: decision.reason, providerContacted: false } }
    stats.orchestratorCalls += 1
    // Structured output (json_object) only for a model the registry has VERIFIED for it: it removes the stray-bracket / extra-brace failures
    // seen from plain-text replies. The strict schema parse still decides; a model without the capability gets plain text + the same parse.
    const structured = typeof roles.supports === 'function' && roles.supports('orchestrator', 'json-object', route)
    const level = route.reasoningEffort || effort   // the pinned level (a settings choice), else the strategy's default
    const withEffort = level !== null && typeof roles.reasoningEffort === 'function' && roles.reasoningEffort('orchestrator', level, route)
    const run = await adapter.run(decision.permit, { taskId: view.taskId, agentId: host.agents.orchestrator.agentId }, { input, sessionId: view.taskId + ':orchestrator', maxOutputTokens: bounded, ...(structured ? { responseFormat: 'json_object' } : {}), ...(withEffort ? { reasoningEffort: level } : {}) })
    if (!run.ok) return run.code === 'outcome-uncertain'
      ? { ok: false, code: 'OUTCOME_UNCERTAIN', message: 'The orchestrator call outcome is uncertain; the task is held and nothing is retried.', details: { stage: run.stage, providerContacted: run.providerContacted } }
      : { ok: false, code: 'ORCHESTRATOR_UNAVAILABLE', message: 'The orchestrator call did not complete.', details: { stage: run.stage, code: run.code, providerContacted: run.providerContacted } }
    if (run.finish && run.finish.truncated && !String(run.text || '').includes('}')) return { ok: false, code: 'ORCHESTRATOR_INVALID', message: 'The orchestrator reply was truncated.', details: { reason: 'reply-truncated', permitId: decision.permit.permitId } }
    return { ok: true, text: String(run.text || ''), permitId: decision.permit.permitId, route }
  }
  /**
   * A call whose reply must parse (a plan, a decision). Owner decision 2026-12-03: one unreadable reply no longer ends the run. The raw reply is kept
   * (bounded, as trusted Controller evidence `orchestrator-reply-invalid`) and the call is asked ONCE more, N02-admitted like any call, with the parse
   * error named. A second unreadable reply fails as before (ORCHESTRATOR_INVALID). `parse(text)` returns `{ok, reason}`.
   */
  async function callParsed(host, view, attempt, kind, input, callOptions, parse) {
    const first = await call(host, view, attempt, kind, input, callOptions)
    if (!first.ok) return first
    const p1 = parse(first.text)
    if (p1.ok) return { ...first, parsed: p1, retried: false }
    keepInvalid(host, view, attempt, kind, 1, first, p1.reason)
    stats.invalidReplies = (stats.invalidReplies || 0) + 1
    const v2 = typeof host.viewOf === 'function' ? host.viewOf(view.taskId) : view
    const a2 = typeof host.attemptOf === 'function' ? host.attemptOf(v2) : attempt
    const note = '\n\nYOUR PREVIOUS REPLY COULD NOT BE USED (' + p1.reason + '). Reply again with ONE valid JSON object only, exactly in the format asked above: no prose, no code fence, no trailing commas, every string closed and escaped.'
    const second = await call(host, v2, a2, kind + '-retry', input + note, callOptions)
    if (!second.ok) return second
    const p2 = parse(second.text)
    if (p2.ok) return { ...second, parsed: p2, retried: true }
    keepInvalid(host, typeof host.viewOf === 'function' ? host.viewOf(view.taskId) : v2, a2, kind, 2, second, p2.reason)
    return { ok: false, code: 'ORCHESTRATOR_INVALID', reason: p2.reason, permitId: second.permitId, message: 'The orchestrator reply is not valid twice in a row (' + p2.reason + ').' }
  }
  function keepInvalid(host, view, attempt, kind, n, reply, reason) {
    const text = String(reply.text || '')
    try { recordObservation(host, view, attempt, 'orchestrator-reply-invalid', 'oc-invalid-' + kind + '-' + attempt.attemptId + '-' + n, { kind, try: n, reason, permitId: reply.permitId || null, model: reply.route ? { provider: reply.route.provider, model: reply.route.model } : null, length: text.length, excerpt: text.slice(0, 4000), tail: text.length > 4000 ? text.slice(-1000) : '' }) } catch { /* evidence is best effort: the retry does not depend on it */ }
  }
  return Object.freeze({ call, callParsed, stats, callOutputTokens })
}

/** A fact the trusted Controller observed (plan, decision, node result, integration). Never an agent claim. */
function recordObservation(host, view, attempt, kind, opKey, payload) {
  return host.parts().store.recordObservation(INTERNAL, { taskId: view.taskId, attemptId: attempt.attemptId, kind, opKey, subjectDigest: sha256(C.canonicalize(payload)), payload })
}
const evidenceOf = (view, kind, attemptId) => view.evidence.filter((e) => e.trusted && e.kind === kind && e.attemptId === attemptId)

/**
 * Call through `callParsed` when the client has it (one retry on an unreadable reply), keeping each caller's own messages: a reply that is still
 * unreadable comes back as `ok:true` with `parsed.ok === false`, exactly like a single unreadable reply did before. Clients without it: one call.
 */
async function parsedCall(client, host, view, attempt, kind, input, callOptions, parse) {
  if (typeof client.callParsed !== 'function') { const c = await client.call(host, view, attempt, kind, input, callOptions); return c.ok ? { ...c, parsed: parse(c.text) } : c }
  const c = await client.callParsed(host, view, attempt, kind, input, callOptions || {}, parse)
  if (!c.ok && c.code === 'ORCHESTRATOR_INVALID' && c.reason) return { ok: true, permitId: c.permitId, parsed: { ok: false, reason: c.reason }, route: null }
  return c
}

module.exports = { parsedCall, createOrchestratorClient, extractJson, recordObservation, evidenceOf, INTERNAL, sha256 }

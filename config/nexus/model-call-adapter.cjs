'use strict'

/**
 * nexus/model-call-adapter — the minimal trusted execution adapter for N02.
 *
 * It is the only caller of the admission engine's execution surface and it
 * enforces the protocol that makes budgets real:
 *   1. `begin` (durable `permit-start`) BEFORE any provider contact; a permit
 *      starts at most once;
 *   2. the provider call is made with the permit's output cap, never more;
 *   3. the result is settled exactly once: a definite response settles with its
 *      usage, anything ambiguous (the connection died after the request may
 *      have been sent) settles `uncertain/held` and is never retried here.
 * A transport throws for an ambiguous failure; it marks an error `notSent`
 * only when it can PROVE nothing left the process. Even then the operation is
 * charged in full (it passed the point of no return) — conservatism, not a
 * refund.
 *
 * The transport is injected: a synthetic one for exhaustive fault injection, a
 * Responses-API one for the live campaign. This module names no provider.
 */

const INTERNAL = { kind: 'internal' }

/**
 * @param {object} options
 * @param {object} options.admission the admission engine
 * @param {{call:(request:{provider:string,model:string,input:any,maxOutputTokens:number,sessionId?:string,responseFormat?:'json_object',reasoningEffort?:'low'|'medium'|'high'}, signal?:AbortSignal)=>Promise<{ok:boolean,status?:number,text?:string,usage?:object,providerRequestId?:string,reportedModel?:string,error?:string}>}} options.transport
 */
function createModelCallAdapter(options) {
  const { admission, transport } = options
  if (!admission || !transport || typeof transport.call !== 'function') throw new Error('model-call adapter needs an admission engine and a transport')
  const stats = { calls: 0, refusedAtBegin: 0, ambiguous: 0 }

  async function run(permit, context, request, signal) {
    const started = admission.begin(INTERNAL, permit, context)
    if (!started.ok) { stats.refusedAtBegin += 1; return { ok: false, stage: 'begin', code: started.code, providerContacted: false } }
    stats.calls += 1
    let response
    try {
      response = await transport.call({ provider: permit.provider, model: permit.model, input: request.input, maxOutputTokens: Math.min(request.maxOutputTokens === undefined ? permit.maxOutputTokens : request.maxOutputTokens, permit.maxOutputTokens), sessionId: request.sessionId, ...(request.responseFormat === 'json_object' ? { responseFormat: 'json_object' } : {}), ...(['low', 'medium', 'high'].includes(request.reasoningEffort) ? { reasoningEffort: request.reasoningEffort } : {}), ...(Number.isInteger(request.timeoutMs) && request.timeoutMs >= 1000 && request.timeoutMs <= 600000 ? { timeoutMs: request.timeoutMs } : {}) }, signal)
    } catch (error) {
      if (error && error.notSent === true) {
        const settled = admission.settle(INTERNAL, permit, { outcome: 'interrupted', error: 'not-sent' })
        return { ok: false, stage: 'transport', code: 'not-sent', settled, providerContacted: false }
      }
      stats.ambiguous += 1
      const settled = admission.settleUncertain(INTERNAL, permit, 'transport-failure-after-start')
      return { ok: false, stage: 'transport', code: 'outcome-uncertain', detail: String(error && error.message || 'transport error').slice(0, 200), settled, providerContacted: 'unknown' }
    }
    if (!response || response.ok !== true) {
      const settled = admission.settle(INTERNAL, permit, { outcome: 'provider-error', error: response && response.error, providerRequestId: response && response.providerRequestId })
      return { ok: false, stage: 'provider', code: 'provider-error', status: response && response.status, settled, providerContacted: true }
    }
    const settled = admission.settle(INTERNAL, permit, { outcome: 'completed', usage: response.usage, providerRequestId: response.providerRequestId, reportedModel: response.reportedModel })
    return { ok: settled.ok, stage: 'settled', text: response.text, finish: response.finish, diagnostics: response.diagnostics, settled, providerContacted: true }
  }

  return Object.freeze({ run, stats: () => ({ ...stats }) })
}

module.exports = { createModelCallAdapter }

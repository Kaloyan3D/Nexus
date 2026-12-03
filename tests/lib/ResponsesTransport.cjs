'use strict'

/**
 * Test-side transport for an OpenAI-Responses-compatible endpoint (the shape
 * OpenCode Go serves at <baseURL>/responses). It is injected into the N02
 * trusted adapter. The credential is read through `getApiKey()` at call time,
 * only ever placed in the Authorization header, and never logged, returned or
 * included in an error. A request that provably did not leave the process
 * throws `notSent`; any later failure is ambiguous and throws a plain error.
 */

const crypto = require('node:crypto')

function scrub(message, key) {
  let text = String(message === undefined ? '' : message)
  if (key) text = text.split(key).join('<redacted>')
  return text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>').replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '<redacted>').slice(0, 300)
}

/**
 * Sanitized description of a Responses-API body: status, incomplete reason,
 * output item/content types, text length and reasoning-token count. Never the
 * raw body, never headers or credentials. Only the text of `message` items'
 * `output_text` parts is the reply; `reasoning` items are not reply text.
 */
/** The gateway states per response which allowance paid for it (`usage.opencode.billing_source`, e.g. `go` = the Go subscription): the only billing-route evidence an API key can read. A bounded plain word or null. */
const billingSourceOf = (json) => { const b = json && json.usage && json.usage.opencode && json.usage.opencode.billing_source; return typeof b === 'string' && /^[a-z0-9_-]{1,24}$/i.test(b) ? b : null }

function describe(json) {
  const items = Array.isArray(json.output) ? json.output : []
  const itemTypes = items.map((o) => String((o && o.type) || 'unknown').slice(0, 40))
  const contentTypes = items.flatMap((o) => (Array.isArray(o && o.content) ? o.content.map((c) => String((c && c.type) || 'unknown').slice(0, 40)) : []))
  const text = items.filter((o) => o && (o.type === undefined || o.type === 'message')).flatMap((o) => (Array.isArray(o.content) ? o.content : [])).filter((c) => c && (c.type === undefined || c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string').map((c) => c.text).join('')
  const u = json.usage || {}
  const details = u.output_tokens_details || {}
  return {
    text,
    status: typeof json.status === 'string' ? json.status : null,
    incompleteReason: json.incomplete_details && typeof json.incomplete_details.reason === 'string' ? json.incomplete_details.reason : null,
    diagnostics: { status: typeof json.status === 'string' ? json.status : null, incompleteReason: json.incomplete_details && typeof json.incomplete_details.reason === 'string' ? json.incomplete_details.reason : null, itemTypes, contentTypes, textChars: text.length, reasoningTokens: Number.isSafeInteger(details.reasoning_tokens) ? details.reasoning_tokens : null, hasOutputTextField: typeof json.output_text === 'string', billingSource: billingSourceOf(json), reportedCost: Number.isFinite(u.cost) ? u.cost : null },
  }
}

function createResponsesTransport(options) {
  const baseURL = String(options.baseURL).replace(/\/$/, '')
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const timeoutMs = options.timeoutMs || 60000
  const stats = { requests: 0, httpErrors: 0 }
  return {
    stats: () => ({ ...stats }),
    async call(request, signal) {
      const key = options.getApiKey()
      if (!key) throw Object.assign(new Error('no credential available to the trusted transport'), { notSent: true })
      if (request.maxOutputTokens < 16) throw Object.assign(new Error('the Responses transport has a 16-token output floor above the permit cap'), { notSent: true })
      const body = { model: request.model, input: request.input, max_output_tokens: request.maxOutputTokens, store: false }
      // Opt-in, provider-support-dependent request options (never sent unless configured):
      if (options.reasoningEffort) body.reasoning = { effort: options.reasoningEffort }
      else if (['low', 'medium', 'high'].includes(request.reasoningEffort)) body.reasoning = { effort: request.reasoningEffort }   // per request: only for a model the registry marks reasoning-configurable
      if (options.jsonObject || request.responseFormat === 'json_object') body.text = { format: { type: 'json_object' } }   // per request: only for a model the registry marks json-object capable
      const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'x-opencode-session': request.sessionId || crypto.randomUUID(), ...(options.headers || {}) }
      // a per-request timeout (bounded) lets a strategy give a slow reasoning reviewer more time than a short orchestrator call, without raising the global default
      const timeout = AbortSignal.timeout(Number.isInteger(request.timeoutMs) && request.timeoutMs >= 1000 && request.timeoutMs <= 600000 ? request.timeoutMs : timeoutMs)
      let response
      stats.requests += 1
      try {
        response = await fetchImpl(baseURL + '/responses', { method: 'POST', headers, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      } catch (error) { throw new Error(scrub(error && error.message, key)) }
      let text
      try { text = await response.text() } catch (error) { throw new Error(scrub(error && error.message, key)) }
      let json = null
      try { json = JSON.parse(text) } catch { /* non-JSON body */ }
      if (!response.ok) {
        stats.httpErrors += 1
        const code = json && json.error && (json.error.code || json.error.type || json.error.message)
        return { ok: false, status: response.status, error: scrub(code || 'HTTP ' + response.status, key), providerRequestId: response.headers.get('x-request-id') || undefined }
      }
      if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('unreadable provider response after a 2xx status')
      const u = json.usage
      const usage = u && Number.isSafeInteger(u.input_tokens) && Number.isSafeInteger(u.output_tokens)
        ? { tokens: { input: u.input_tokens, output: u.output_tokens, total: u.total_tokens === undefined ? undefined : u.total_tokens, source: 'provider' }, cost: { source: 'unknown' } }
        : undefined
      const shape = describe(json)
      const out = typeof json.output_text === 'string' ? json.output_text : shape.text
      const finish = { status: shape.status, reason: shape.incompleteReason, truncated: shape.incompleteReason === 'max_output_tokens' || (usage !== undefined && usage.tokens.output >= request.maxOutputTokens) }
      return { ok: true, text: out, usage, finish, diagnostics: shape.diagnostics, providerRequestId: typeof json.id === 'string' ? json.id : undefined, reportedModel: typeof json.model === 'string' ? json.model : undefined }
    },
  }
}

module.exports = { createResponsesTransport, scrub, describe }

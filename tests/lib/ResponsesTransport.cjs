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
      const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'x-opencode-session': request.sessionId || crypto.randomUUID(), ...(options.headers || {}) }
      const timeout = AbortSignal.timeout(timeoutMs)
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
      if (!json || typeof json !== 'object') throw new Error('unreadable provider response after a 2xx status')
      const u = json.usage
      const usage = u && Number.isSafeInteger(u.input_tokens) && Number.isSafeInteger(u.output_tokens)
        ? { tokens: { input: u.input_tokens, output: u.output_tokens, total: u.total_tokens === undefined ? undefined : u.total_tokens, source: 'provider' }, cost: { source: 'unknown' } }
        : undefined
      const out = typeof json.output_text === 'string' ? json.output_text : (Array.isArray(json.output) ? json.output.flatMap((o) => (o.content || []).map((c) => c.text || '')).join('') : '')
      return { ok: true, text: out, usage, providerRequestId: typeof json.id === 'string' ? json.id : undefined, reportedModel: typeof json.model === 'string' ? json.model : undefined }
    },
  }
}

module.exports = { createResponsesTransport, scrub }

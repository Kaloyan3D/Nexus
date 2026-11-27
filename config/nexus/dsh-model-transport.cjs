'use strict'

/**
 * nexus/dsh-model-transport — the classifier, orchestrator and reviewer calls sent through DSH's own model service (`llm.stream`), so a
 * call reaches whichever provider its route names, with DSH's endpoint and credential. It holds no provider code and reads no key.
 *
 * One admitted permit is one request: DSH's retry plugin acts on agent-loop errors only, so a direct stream is never repeated.
 * DSH's request options carry no structured-output mode; a `json_object` request is sent as plain text and the callers' strict
 * parsers decide, as they already do for a model without that capability.
 */

const crypto = require('node:crypto')

/** DSH failure codes raised before anything leaves the process. */
const NOT_SENT = new Set(['NO_ADAPTER', 'MISSING_CREDENTIAL', 'UNSUPPORTED_OPTION', 'UNSUPPORTED_REASONING_EFFORT', 'INVALID_MODEL_INFO', 'UNKNOWN_MODEL', 'INVALID_CONFIG', 'INVALID_REQUEST'])
const scrub = (value) => String(value === undefined || value === null ? '' : value).replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>').replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '<redacted>').slice(0, 300)

/**
 * @param {object} options
 * @param {() => object} options.llm DSH's `llm` service
 * @param {number} [options.timeoutMs]
 */
function createDshModelTransport(options) {
  const defaultTimeout = options.timeoutMs || 120000
  const stats = { requests: 0, failures: 0 }
  return {
    stats: () => ({ ...stats }),
    async call(request, signal) {
      const llm = options.llm()
      if (!llm || typeof llm.stream !== 'function') throw Object.assign(new Error('the DSH model service is not available'), { notSent: true })
      const timeout = AbortSignal.timeout(Number.isInteger(request.timeoutMs) && request.timeoutMs >= 1000 && request.timeoutMs <= 600000 ? request.timeoutMs : defaultTimeout)
      const aborted = signal ? AbortSignal.any([signal, timeout]) : timeout
      stats.requests += 1
      let text = ''; let usage = null; let finish = null
      try {
        const stream = llm.stream({
          provider: request.provider, model: request.model,
          ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
          maxTokens: request.maxOutputTokens,
          messages: [{ id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: String(request.input) }], source: { kind: 'user' } }],
          // a stable per-conversation id (some gateways require one); it names no DSH session
          sessionId: 'nova_ctl_' + crypto.createHash('sha256').update(String(request.sessionId || crypto.randomUUID())).digest('hex').slice(0, 24),
          signal: aborted,
        })
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') text += chunk.text
          else if (chunk.type === 'usage') usage = chunk.usage
          else if (chunk.type === 'finish') finish = chunk.reason
        }
      } catch (error) {
        stats.failures += 1
        if (error && NOT_SENT.has(error.code)) throw Object.assign(new Error(scrub(error.message)), { notSent: true, code: error.code })
        throw new Error(scrub(error && error.message))
      }
      if (!finish) { stats.failures += 1; throw new Error('the DSH stream ended without a result') }
      if (finish.kind === 'error' || finish.kind === 'aborted') {
        stats.failures += 1
        const failure = finish.failure || {}
        if (NOT_SENT.has(failure.code)) throw Object.assign(new Error(scrub(failure.message || failure.code)), { notSent: true, code: failure.code })
        // a provider's HTTP error status is a definite answer; anything else may or may not have been processed, so it stays uncertain
        const status = Number(failure.status)
        if (finish.kind === 'error' && Number.isInteger(status) && status >= 400) return { ok: false, status, error: scrub(failure.code || failure.message || 'HTTP ' + status) }
        throw new Error(scrub(failure.message || finish.kind))
      }
      const counted = usage && Number.isSafeInteger(usage.inputTokens) && Number.isSafeInteger(usage.outputTokens)
      const input = counted ? usage.inputTokens + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0) : 0
      return {
        ok: true, text,
        ...(counted ? { usage: { tokens: { input, output: usage.outputTokens, source: 'provider' }, cost: { source: 'unknown' } } } : {}),
        finish: { status: finish.kind, reason: finish.kind === 'max-tokens' ? 'max_output_tokens' : null, truncated: finish.kind === 'max-tokens' },
        diagnostics: { status: finish.kind, textChars: text.length, reasoningTokens: usage && Number.isSafeInteger(usage.reasoningTokens) ? usage.reasoningTokens : null },
      }
    },
  }
}

module.exports = { createDshModelTransport, scrub, NOT_SENT }

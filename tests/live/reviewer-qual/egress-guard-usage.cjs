'use strict'

/**
 * The long-horizon benchmark's egress guard (a copy of the notes pilot's, unchanged in behaviour): the V3.1 benchmark guard (tests/live/continuum-bench/egress-guard.cjs, unchanged there) with the same
 * allow-list and stop rules, plus per-request METADATA for the Track I measurements, because DSH's usage records carry no reasoning tokens:
 *
 *   from the request body:   model, reasoning effort, max_output_tokens, prompt_cache_key present (boolean), number of input items, and
 *                            whether the last input item is DSH's compaction instruction (a boolean from a fixed phrase)
 *   from the response stream: the provider's own usage of `response.completed` (input, cached, output, reasoning tokens), and the time
 *                            to the first byte and to the end of the stream
 *
 * It never records message text, tool output, file content or a credential. The body is parsed only to read those fields.
 *   NEXUS_BENCH_GUARD_LOG  JSON lines   NEXUS_BENCH_STOP  the stop file (its text is the reason)
 */

const fs = require('node:fs')

const USAGE_HEADER = /rate-?limit|usage|quota|remaining|reset|retry-after|credit|balance|cost/i
const EXHAUSTED = /usage limit|quota|limit (has been )?(reached|exceeded)|insufficient[^"]{0,40}(balance|credit|fund)|out of credit|payment required|billing|add (a )?(balance|credits)|upgrade your|subscription (has )?(ended|expired|inactive)/i
const COMPACTION_PHRASE = 'You are now acting as a compaction engine'

/** Request metadata only. */
function requestMeta(body) {
  if (typeof body !== 'string') return null
  let j
  try { j = JSON.parse(body) } catch { return null }
  const input = Array.isArray(j.input) ? j.input : []
  const last = input.length ? input[input.length - 1] : null
  const lastText = last && Array.isArray(last.content) ? last.content.map((c) => (c && typeof c.text === 'string' ? c.text.slice(0, 60) : '')).join('') : ''
  return { model: j.model || null, effort: (j.reasoning && j.reasoning.effort) || null, maxOutput: j.max_output_tokens || null, cacheKey: Boolean(j.prompt_cache_key), inputItems: input.length, tools: Array.isArray(j.tools) ? j.tools.length : 0, compaction: lastText.startsWith(COMPACTION_PHRASE) }
}

/** The provider's usage from the `response.completed` event of an SSE stream (numbers only). */
function usageFromSse(text) {
  let usage = null
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:') || !line.includes('"usage"')) continue
    try {
      const e = JSON.parse(line.slice(5).trim())
      const u = (e.response && e.response.usage) || e.usage
      if (u && (e.type === 'response.completed' || e.type === 'response.incomplete' || !e.type)) {
        usage = { input: u.input_tokens ?? null, cached: (u.input_tokens_details && u.input_tokens_details.cached_tokens) ?? null, cacheWrite: (u.input_tokens_details && u.input_tokens_details.cache_write_tokens) ?? null, output: u.output_tokens ?? null, reasoning: (u.output_tokens_details && u.output_tokens_details.reasoning_tokens) ?? null, status: (e.response && e.response.status) || null }
      }
    } catch { /* not JSON */ }
  }
  return usage
}

function install(real, { log, stopFile, now = () => Date.now() }) {
  const record = (entry) => { if (log) fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 }) }
  const stop = (reason) => { if (stopFile && !fs.existsSync(stopFile)) fs.writeFileSync(stopFile, reason + '\n'); record({ stop: reason }) }
  return async function guarded(input, init) {
    let url
    try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return real.apply(this, arguments) }
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real.apply(this, arguments)
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
    const allowed = url.protocol === 'https:' && url.hostname === 'opencode.ai' && url.pathname.startsWith('/zen/go/')
    const refuse = (why) => new Response(JSON.stringify({ error: { message: 'refused by the benchmark egress guard: ' + why, type: 'invalid_request_error' } }), { status: 403, headers: { 'content-type': 'application/json' } })
    if (!allowed) {
      record({ blocked: true, method, host: url.hostname, path: url.pathname })
      if (method !== 'GET') stop('egress-violation: ' + method + ' ' + url.hostname + url.pathname)
      return refuse('only the OpenCode Go subscription API is allowed')
    }
    if (stopFile && fs.existsSync(stopFile)) { record({ refusedAfterStop: true, method, path: url.pathname }); return refuse('the campaign is stopped') }
    let raw = init && init.body
    if (raw && typeof raw !== 'string' && (raw instanceof Uint8Array || ArrayBuffer.isView(raw))) raw = new TextDecoder().decode(raw)
    if (raw === undefined && input && typeof input === 'object' && typeof input.clone === 'function') { try { raw = await input.clone().text() } catch { raw = undefined } }
    const meta = requestMeta(raw)
    const started = now()
    let response
    try { response = await real.apply(this, arguments) } catch (error) { record({ method, path: url.pathname, networkError: String(error && error.message || error).slice(0, 160) }); throw error }
    const firstByteMs = now() - started
    const headers = {}
    response.headers.forEach((value, key) => { if (USAGE_HEADER.test(key)) headers[key] = String(value).slice(0, 120) })
    const entry = { method, path: url.pathname, status: response.status, firstByteMs, ...(meta ? { request: meta } : {}), ...(Object.keys(headers).length ? { usageHeaders: headers } : {}) }
    if (!response.ok) {
      let text = ''
      try { text = (await response.clone().text()).slice(0, 600) } catch { text = '' }
      entry.error = text.replace(/(sk-|Bearer\s+)[A-Za-z0-9_-]{8,}/g, '$1<redacted>')
      if (response.status === 402 || EXHAUSTED.test(text) || (response.status === 429 && Number(response.headers.get('retry-after')) > 600)) { record(entry); stop('allowance: HTTP ' + response.status + ' ' + entry.error.slice(0, 200)); return response }
      record(entry)
      return response
    }
    // read a copy of the stream for the final usage; the original goes to DSH untouched
    let copy = null
    try { copy = response.clone() } catch { copy = null }
    if (!copy || !copy.body) { record(entry); return response }
    ;(async () => {
      let text = ''
      try { text = await copy.text() } catch { text = '' }
      // keep only what usage parsing needs: the lines that carry "usage" (no content is recorded)
      entry.usage = usageFromSse(text.split('\n').filter((l) => l.includes('"usage"')).join('\n'))
      entry.totalMs = now() - started
      record(entry)
    })()
    return response
  }
}

module.exports = { install, requestMeta, usageFromSse, COMPACTION_PHRASE }

// NODE_OPTIONS reaches every Node process the host starts, the worker's own test commands included: the guard acts in the DSH host only
const IS_HOST = /[\\/]dsh[\\/]lib[\\/]bin\.js$/.test(String(process.argv[1] || ''))
if (IS_HOST) {
  const LOG = process.env.NEXUS_BENCH_GUARD_LOG; const STOP = process.env.NEXUS_BENCH_STOP
  if (!LOG || !STOP) throw new Error('egress guard: NEXUS_BENCH_GUARD_LOG and NEXUS_BENCH_STOP are required')
  fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), loaded: true, pid: process.pid }) + '\n', { mode: 0o600 })
  globalThis.fetch = install(globalThis.fetch, { log: LOG, stopFile: STOP })
}

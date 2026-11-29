'use strict'

/**
 * Preloaded (NODE_OPTIONS=--require) into BOTH benchmark hosts. It forwards a request only to the OpenCode Go SUBSCRIPTION API
 * (https://opencode.ai/zen/go/...): the pay-as-you-go Zen API lives on the same host and is refused. It never reads or records a request
 * body or a credential. For each forwarded request it records the path, status and any usage or rate-limit headers. When a response says the
 * allowance is exhausted or asks for payment, or something tries to send inference anywhere else, it writes the STOP file and from then on
 * forwards nothing.
 *
 *   NEXUS_BENCH_GUARD_LOG  JSON lines   NEXUS_BENCH_STOP  the stop file (its text is the reason)
 */

const fs = require('node:fs')

const LOG = process.env.NEXUS_BENCH_GUARD_LOG
const STOP = process.env.NEXUS_BENCH_STOP
const real = globalThis.fetch
const record = (entry) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 }) }
const stop = (reason) => { if (STOP && !fs.existsSync(STOP)) fs.writeFileSync(STOP, reason + '\n'); record({ stop: reason }) }
const USAGE_HEADER = /rate-?limit|usage|quota|remaining|reset|retry-after|credit|balance|cost/i
// wording of an exhausted allowance or a payment demand; a short per-minute rate limit does not match
const EXHAUSTED = /usage limit|quota|limit (has been )?(reached|exceeded)|insufficient[^"]{0,40}(balance|credit|fund)|out of credit|payment required|billing|add (a )?(balance|credits)|upgrade your|subscription (has )?(ended|expired|inactive)/i

// NODE_OPTIONS reaches every Node process the host starts, the worker's own test commands included: the guard acts in the DSH host only
const IS_HOST = /[\\/]dsh[\\/]lib[\\/]bin\.js$/.test(String(process.argv[1] || ''))
if (IS_HOST) {
  if (!LOG || !STOP) throw new Error('egress guard: NEXUS_BENCH_GUARD_LOG and NEXUS_BENCH_STOP are required')
  record({ loaded: true, pid: process.pid })
}

if (IS_HOST) globalThis.fetch = async function guarded(input, init) {
  let url
  try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return real.apply(this, arguments) }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real.apply(this, arguments)
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
  const allowed = url.protocol === 'https:' && url.hostname === 'opencode.ai' && url.pathname.startsWith('/zen/go/')
  const refuse = (why) => new Response(JSON.stringify({ error: { message: 'refused by the benchmark egress guard: ' + why, type: 'invalid_request_error' } }), { status: 403, headers: { 'content-type': 'application/json' } })
  if (!allowed) {
    record({ blocked: true, method, host: url.hostname, path: url.pathname })
    // a model listing elsewhere is just refused; SENDING something anywhere else is a violation that ends the campaign
    if (method !== 'GET') stop('egress-violation: ' + method + ' ' + url.hostname + url.pathname)
    return refuse('only the OpenCode Go subscription API is allowed')
  }
  if (fs.existsSync(STOP)) { record({ refusedAfterStop: true, method, path: url.pathname }); return refuse('the campaign is stopped') }
  let response
  try { response = await real.apply(this, arguments) } catch (error) { record({ method, path: url.pathname, networkError: String(error && error.message || error).slice(0, 160) }); throw error }
  const headers = {}
  response.headers.forEach((value, key) => { if (USAGE_HEADER.test(key)) headers[key] = String(value).slice(0, 120) })
  const entry = { method, path: url.pathname, status: response.status, ...(Object.keys(headers).length ? { usageHeaders: headers } : {}) }
  if (!response.ok) {
    let text = ''
    try { text = (await response.clone().text()).slice(0, 600) } catch { text = '' }
    entry.error = text.replace(/(sk-|Bearer\s+)[A-Za-z0-9_-]{8,}/g, '$1<redacted>')
    if (response.status === 402 || EXHAUSTED.test(text) || (response.status === 429 && Number(response.headers.get('retry-after')) > 600)) { record(entry); stop('allowance: HTTP ' + response.status + ' ' + entry.error.slice(0, 200)); return response }
  }
  record(entry)
  return response
}

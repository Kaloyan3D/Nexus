'use strict'
// ChatGPT login host. The ONLY requests that may leave this machine: the sign-in token endpoint and the account's model list.
// Every model request (and everything else) is refused here, so no plan allowance or paid API can be used. Only method, host and path are logged.
const fs = require('node:fs')
const LOG = process.env.NOVA_INTERCEPT_LOG
const real = globalThis.fetch
const ALLOWED = [['POST', 'auth.openai.com', '/api/accounts/oauth/token'], ['GET', 'api.openai.com', '/v1/models']]
globalThis.fetch = async function (input, init) {
  let url
  try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return Response.error() }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real.apply(this, arguments)
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
  const allowed = url.protocol === 'https:' && !url.port && ALLOWED.some(([m, h, p]) => m === method && h === url.hostname && p === url.pathname)
  if (LOG) { try { fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), method, host: url.hostname, path: url.pathname, allowed }) + '\n', { mode: 0o600 }) } catch { /* log only */ } }
  if (allowed) return real.call(this, input, { ...(init || {}), redirect: 'error' })
  return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'login host: model requests are blocked until you approve the smoke test' } }), { status: 400, headers: { 'content-type': 'application/json' } })
}

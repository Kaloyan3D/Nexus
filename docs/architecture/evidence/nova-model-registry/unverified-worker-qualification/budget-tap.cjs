'use strict'
// Qualification recorder AND hard token stop for ONE isolated host (NODE_OPTIONS=--require). It records each outbound model request's own control
// fields and, from the reply, usage numbers only. It never records a header value (except rate/usage-limit headers' numbers), a credential, prompt
// text, reply text or reasoning text. The stop: a request is NOT sent when the tokens the provider has reported so far plus that request's
// estimated input would exceed the limit; DSH receives an HTTP 400 that says so. A request count backstop applies too.
const fs = require('node:fs')
const OUT = process.env.NOVA_WIRETAP_FILE
const LIMIT = Number(process.env.NOVA_TOKEN_LIMIT || 30000)
const MAX_REQUESTS = Number(process.env.NOVA_REQUEST_LIMIT || 10)
const CHARS_PER_TOKEN = 3.5

if (OUT && typeof globalThis.fetch === 'function') {
  const real = globalThis.fetch
  let used = 0; let sent = 0; let n = 0
  let pending = Promise.resolve()
  const last = new Map()
  const write = (r) => { try { fs.appendFileSync(OUT, JSON.stringify(r) + '\n', { mode: 0o600 }) } catch { /* diagnostics only */ } }
  function summarize(text) {
    const out = { usage: null, rawUsage: null, replyModel: null, toolCalls: [], status: null }
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue
      let e; try { e = JSON.parse(line.slice(5).trim()) } catch { continue }
      if (e.type === 'response.output_item.done' && e.item && e.item.type === 'function_call') out.toolCalls.push(String(e.item.name).slice(0, 40))
      const resp = e.response
      if (resp && resp.model) out.replyModel = resp.model
      if (resp && resp.status) out.status = resp.status
      if (resp && resp.usage) out.rawUsage = resp.usage
    }
    if (!out.rawUsage) { try { const j = JSON.parse(text); out.rawUsage = j.usage || null; out.replyModel = j.model || out.replyModel; for (const i of j.output || []) if (i.type === 'function_call') out.toolCalls.push(String(i.name).slice(0, 40)) } catch { /* not JSON */ } }
    const u = out.rawUsage
    if (u) out.usage = { input: u.input_tokens ?? u.prompt_tokens ?? null, cachedInput: (u.input_tokens_details && u.input_tokens_details.cached_tokens) ?? null, output: u.output_tokens ?? u.completion_tokens ?? null, reasoning: (u.output_tokens_details && u.output_tokens_details.reasoning_tokens) ?? null, total: u.total_tokens ?? null }
    return out
  }
  globalThis.fetch = async function tapped(input, init) {
    let url = null
    try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return real.apply(this, arguments) }
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real.apply(this, arguments)
    const rec = { id: ++n, at: new Date().toISOString(), host: url.hostname, path: url.pathname }
    let raw = init && init.body
    if (!raw && input && typeof input !== 'string' && typeof input.clone === 'function') raw = await input.clone().text().catch(() => null)
    let body = null; let chars = 0
    if (typeof raw === 'string' || raw instanceof Uint8Array) { const s = Buffer.from(raw).toString('utf8'); chars = s.length; try { body = JSON.parse(s) } catch { body = null } }
    if (!body || !body.model) {
      try { const r = await real.apply(this, arguments); write({ ...rec, status: r.status }); return r } catch (error) { write({ ...rec, failed: String((error && error.cause && error.cause.code) || error.message).slice(0, 80) }); throw error }
    }
    const session = String(body.prompt_cache_key || 'no-session')
    rec.request = { model: body.model, reasoning: body.reasoning || null, max_output_tokens: body.max_output_tokens ?? body.max_tokens ?? null, tools: Array.isArray(body.tools) ? body.tools.length : 0, inputItems: Array.isArray(body.input) ? body.input.length : null, chars, session: session.slice(-12) }
    await pending   // the previous replies' usage is counted before this request is judged
    const before = last.get(session)
    const estimate = Math.ceil(before ? before.input + Math.max(0, chars - before.chars) / CHARS_PER_TOKEN : chars / CHARS_PER_TOKEN)
    rec.budget = { limit: LIMIT, usedBefore: used, estimatedInput: estimate }
    if (used + estimate > LIMIT || sent >= MAX_REQUESTS) {
      const why = sent >= MAX_REQUESTS ? 'request limit ' + MAX_REQUESTS + ' reached' : used + ' tokens used, about ' + estimate + ' more input needed, limit ' + LIMIT
      write({ ...rec, notSent: true, why })
      return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'qualification token budget exhausted (' + why + '); the request was not sent' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    sent += 1
    let response
    try { response = await real.apply(this, arguments) } catch (error) { write({ ...rec, failed: String((error && error.cause && error.cause.code) || error.message).slice(0, 80) }); throw error }
    const limits = {}
    try { for (const [k, v] of response.headers) if (/ratelimit|rate-limit|usage|quota|remaining/i.test(k) && String(v).length <= 80) limits[k] = v } catch { /* none */ }
    const counted = response.clone().text().then((text) => {
      const s = summarize(text)
      const spent = s.usage ? (s.usage.total ?? ((s.usage.input || 0) + (s.usage.output || 0))) : estimate
      used += spent
      if (s.usage && s.usage.input) last.set(session, { input: s.usage.input, chars })
      write({ ...rec, status: response.status, reply: s, ...(Object.keys(limits).length ? { limitHeaders: limits } : {}), counted: spent, usedAfter: used, ...(response.ok ? {} : { errorBody: text.slice(0, 300) }) })
    }, () => { used += estimate; write({ ...rec, status: response.status, reply: { unread: true }, counted: estimate, usedAfter: used }) })
    pending = pending.then(() => counted)
    return response
  }
}

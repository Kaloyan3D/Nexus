'use strict'
// PASSIVE request-boundary recorder for the ISOLATED qualification host only (loaded with NODE_OPTIONS=--require). It records each outbound model request as the
// network sees it (host, path, the request's own control fields) and, from the reply, only event counts and reasoning-text LENGTHS.
// It never records a header, a credential, prompt text, reply text or reasoning text. It changes nothing: the original request and response pass through.
const fs = require('node:fs')
const OUT = process.env.NOVA_WIRETAP_FILE

function summarizeReply(text) {
  const out = { events: {}, reasoningItems: 0, reasoningItemsWithSummaryText: 0, summaryTextChars: 0, reasoningContentChars: 0, summaryDeltaChars: 0, reasoningDeltaChars: 0, encryptedReasoning: 0 }
  const item = (i) => {
    if (!i || i.type !== 'reasoning') return
    out.reasoningItems += 1
    const chars = (list) => (Array.isArray(list) ? list.reduce((n, p) => n + String((p && p.text) || '').length, 0) : 0)
    const s = chars(i.summary); out.summaryTextChars += s; if (s) out.reasoningItemsWithSummaryText += 1
    out.reasoningContentChars += chars(i.content)
    if (i.encrypted_content) out.encryptedReasoning += 1
  }
  const usage = (u) => { if (u) out.usage = { input: u.input_tokens ?? u.prompt_tokens, output: u.output_tokens ?? u.completion_tokens, reasoning: (u.output_tokens_details && u.output_tokens_details.reasoning_tokens) ?? undefined } }
  if (/^(event:|data:)/m.test(text)) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue
      let e; try { e = JSON.parse(line.slice(5).trim()) } catch { continue }
      const type = String(e.type || e.object || 'unknown')
      out.events[type] = (out.events[type] || 0) + 1
      if (/reasoning_summary_text\.delta$/.test(type)) out.summaryDeltaChars += String(e.delta || '').length
      else if (/reasoning(_text)?\.delta$/.test(type)) out.reasoningDeltaChars += String(e.delta || '').length
      if (type === 'response.output_item.done') item(e.item)
      if (e.response && e.response.usage) { usage(e.response.usage); out.replyModel = e.response.model }
    }
  } else {
    try { const j = JSON.parse(text); out.events = { json: 1 }; (j.output || []).forEach(item); usage(j.usage); out.replyModel = j.model } catch { out.unparsedBytes = text.length }
  }
  return out
}

if (OUT && typeof globalThis.fetch === 'function') {
  const real = globalThis.fetch
  let n = 0
  const write = (r) => { try { fs.appendFileSync(OUT, JSON.stringify(r) + '\n', { mode: 0o600 }) } catch { /* diagnostics only */ } }
  globalThis.fetch = async function tapped(input, init) {
    let url = null
    try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return real.apply(this, arguments) }
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') return real.apply(this, arguments)
    const rec = { id: ++n, pid: process.pid, at: new Date().toISOString(), host: url.hostname, path: url.pathname, method: (init && init.method) || (input && input.method) || 'GET' }
    let body = init && init.body
    if (!body && input && typeof input !== 'string' && typeof input.clone === 'function') body = await input.clone().text().catch(() => null)
    if (typeof body === 'string' || body instanceof Uint8Array) {
      try {
        const b = JSON.parse(Buffer.from(body).toString('utf8'))
        const items = Array.isArray(b.input) ? b.input : (Array.isArray(b.messages) ? b.messages : null)
        rec.request = { model: b.model, reasoning: b.reasoning, max_output_tokens: b.max_output_tokens, max_tokens: b.max_tokens, store: b.store, include: b.include, stream: b.stream, format: b.text && b.text.format ? b.text.format.type : undefined, tools: Array.isArray(b.tools) ? b.tools.length : 0, inputItems: items ? items.length : undefined, reasoningItemsSentBack: items ? items.filter((i) => i && i.type === 'reasoning').length : undefined, session: b.prompt_cache_key }
      } catch { /* not JSON */ }
    }
    let response
    try { response = await real.apply(this, arguments) } catch (error) { write({ ...rec, failed: String((error && error.cause && error.cause.code) || (error && error.message)).slice(0, 80) }); throw error }
    if (!rec.request) { write({ ...rec, status: response.status }); return response }
    response.clone().text().then((text) => write({ ...rec, status: response.status, reply: summarizeReply(text) }), () => write({ ...rec, status: response.status, reply: { unread: true } }))
    return response
  }
}

'use strict'

/**
 * Provider connection probe for the Nova model registry (NOT part of the production lane).
 *
 * "Validated against the actual provider connection": for each candidate model id this
 *   1. checks that the id is listed by the provider's own `GET <baseURL>/models` (read-only, no inference), and
 *   2. makes ONE minimal Responses call (<= 256 output tokens, no tools) to prove the model answers on the route
 *      Nova uses, recording HTTP status, the model the provider reports, provider-reported usage and finish status.
 * Nothing is invented: a model that is not listed, or does not answer on the Responses route, is reported as such
 * and must not be added to the registry as available. Credential: OPENCODE_API_KEY from the process environment
 * only, never printed or written.
 *
 *   OPENCODE_API_KEY=… node tests/live/NexusNovaModelProbe.cjs [--evidence <file>] [--models id1,id2,…]
 * Subscription endpoint only (https://opencode.ai/zen/go/v1); override with NEXUS_NOVA_BASE_URL.
 */

const fs = require('node:fs')
const path = require('node:path')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')

const baseURL = (process.env.NEXUS_NOVA_BASE_URL || 'https://opencode.ai/zen/go/v1').replace(/\/$/, '')
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null)
const key = process.env.OPENCODE_API_KEY
if (!key) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const candidates = (arg('--models') || 'muse-spark-1.3-contributor').split(',').map((s) => s.trim()).filter(Boolean)

async function main() {
  const list = await fetch(baseURL + '/models', { headers: { authorization: 'Bearer ' + key } })
  const body = list.ok ? await list.json() : null
  const listed = new Set(((body && body.data) || []).map((m) => m.id))
  const out = { baseURL, listedCount: listed.size, httpStatus: list.status, at: new Date().toISOString(), models: [] }
  const transport = createResponsesTransport({ baseURL, getApiKey: () => key, timeoutMs: 60000 })
  for (const model of candidates) {
    const row = { model, listedByProvider: listed.has(model) }
    if (row.listedByProvider) {
      const started = Date.now()
      try {
        const r = await transport.call({ provider: 'opencode-go', model, input: 'Reply with exactly: OK', maxOutputTokens: 256, sessionId: 'nova-model-probe-' + model })
        row.responses = { ok: r.ok, status: r.status || 200, reportedModel: r.reportedModel || null, textSample: r.text ? String(r.text).slice(0, 40) : '', usage: r.usage ? r.usage.tokens : null, finish: r.finish || null, error: r.error || null, latencyMs: Date.now() - started }
      } catch (error) { row.responses = { ok: false, error: String(error && error.message || error).split(key).join('<redacted>').slice(0, 160), latencyMs: Date.now() - started } }
    }
    if (row.listedByProvider && process.argv.includes('--json')) {
      // ONE structured-output call: json_object mode must return a parseable object. Only a model that does is marked `json-object` in the registry.
      const started = Date.now()
      try {
        const r = await transport.call({ provider: 'opencode-go', model, input: 'Reply with a JSON object {"ok":true,"n":3} and nothing else.', maxOutputTokens: 2048, sessionId: 'nova-model-probe-json-' + model, responseFormat: 'json_object' })
        let parses = false; try { const v = JSON.parse(String(r.text || '')); parses = Boolean(v && typeof v === 'object' && !Array.isArray(v)) } catch { /* not JSON */ }
        row.jsonObject = { ok: r.ok, status: r.status || 200, parses, usage: r.usage ? r.usage.tokens : null, finish: r.finish || null, error: r.error || null, latencyMs: Date.now() - started }
      } catch (error) { row.jsonObject = { ok: false, parses: false, error: String(error && error.message || error).split(key).join('<redacted>').slice(0, 160), latencyMs: Date.now() - started } }
    }
    out.models.push(row)
    console.log(JSON.stringify(row))
  }
  const file = arg('--evidence')
  if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(out, null, 1)) }
}

main().catch((error) => { console.error('PROBE FAIL:', String(error && error.message || error).split(key).join('<redacted>')); process.exit(1) })

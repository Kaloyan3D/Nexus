'use strict'

/**
 * Nova Parallel plan probe (NOT part of the production lane). Sends the real Parallel PLAN prompt (the one the driver builds) for a small
 * fixture task to the orchestrator-eligible OpenCode Go models through the same trusted transport, and records ONLY: model, output cap,
 * reasoning effort option, latency, provider-reported usage, finish reason and whether the strict plan schema accepted the reply (and what
 * graph it described). Raw replies are never recorded. Real inference only with NOVA_PARALLEL_LIVE=1 and OPENCODE_API_KEY in the environment
 * (the existing subscription); the key is never printed.
 *   NOVA_PARALLEL_LIVE=1 OPENCODE_API_KEY=... node tests/live/NexusNovaParallelPlanProbe.cjs [--models a,b] [--caps 12288,24576] [--effort low] [--evidence <file>]
 */

const fs = require('node:fs')
const path = require('node:path')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')
const { planPrompt } = require('../../config/nexus/nova-parallel.cjs')
const { parseParallelPlan } = require('../../config/nexus/parallel-dag.cjs')

if (process.env.NOVA_PARALLEL_LIVE !== '1') { console.log('NOT RUN: set NOVA_PARALLEL_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : dflt }
const models = arg('models', 'glm-5.3').split(',')
const caps = arg('caps', '12288,24576').split(',').map(Number)
const effort = arg('effort', '')
const runs = Number(arg('runs', '1'))
const KEY = process.env.OPENCODE_API_KEY
const objective = 'Read README.md and implement what it asks: the three modules slugify.js, chunk.js and dedupe.js and the entry point index.js. Basic tests exist for each module (node <module>.test.js); make them pass and handle every rule in the README, including the edge cases the basic tests do not cover.'
const files = ['README.md (1200 bytes)', 'index.js (21 bytes)', 'slugify.test.js (180 bytes)', 'chunk.test.js (210 bytes)', 'dedupe.test.js (200 bytes)']
const prompt = planPrompt({ objective, summary: { fileCount: files.length, files, readme: 'Implement three independent utility modules and an entry point.\n1. slugify.js ... 2. chunk.js ... 3. dedupe.js ... 4. index.js re-exports all three.' }, maxNodes: 5, maxConcurrent: 3 })

async function main() {
  const rows = []
  for (const model of models) for (const cap of caps) for (let k = 0; k < runs; k += 1) {
    const transport = createResponsesTransport({ baseURL: 'https://opencode.ai/zen/go/v1', getApiKey: () => KEY, timeoutMs: 240000, ...(effort ? { reasoningEffort: effort } : {}) })
    const t0 = Date.now(); let row
    try {
      const r = await transport.call({ model, input: prompt, maxOutputTokens: cap, responseFormat: 'json_object', sessionId: 'plan-probe-' + k })
      const parsed = r.ok ? parseParallelPlan(r.text, { maxNodes: 5 }) : { ok: false, reason: 'http-' + r.status }
      row = { model, cap, effort: effort || null, ms: Date.now() - t0, http: r.ok ? 200 : r.status, usage: r.usage && r.usage.tokens, finish: r.finish, parsed: parsed.ok ? { ok: true, nodes: parsed.plan.nodes.map((n) => ({ id: n.id, dependsOn: n.dependsOn, paths: n.paths, weight: n.weight })), width: parsed.topology.width, criticalPath: parsed.topology.criticalPath } : { ok: false, reason: parsed.reason } }
    } catch (error) { row = { model, cap, effort: effort || null, ms: Date.now() - t0, error: String(error && error.message || error).split(KEY).join('<redacted>').slice(0, 160) } }
    rows.push(row); console.log(JSON.stringify(row))
  }
  const evidence = arg('evidence', '')
  if (evidence) { const text = JSON.stringify({ note: 'Plan probe: real OpenCode Go inference; raw replies not recorded.', rows }, null, 1); if (text.includes(KEY)) { console.error('evidence contains the credential; not written'); process.exit(1) } fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(evidence, text) }
}
main().catch((e) => { console.error(String(e && e.message || e).split(KEY).join('<redacted>')); process.exit(1) })

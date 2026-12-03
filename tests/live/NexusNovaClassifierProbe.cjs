'use strict'

/**
 * Strategy-classifier probe (NOT part of the production lane). Sends the REAL classifier input (`classifierPrompt` over the REAL signals of the campaign tasks) and
 * parses the reply with the REAL strict `parseClassification`, through the same trusted Responses transport, for classifier-eligible OpenCode Go models under different request
 * configurations. Recorded per call: model, mode, output cap, input size, latency, provider-reported tokens, finish reason, whether the strict parser accepted the reply, the
 * classifier's recommendation, the structure it described, and what the POLICY then decides from that structure. Raw replies are never recorded. Real inference only with
 * NOVA_ROUTER_LIVE=1 (or NOVA_PARALLEL_LIVE=1) and OPENCODE_API_KEY in the environment (the existing subscription); the key is never printed.
 *
 *   NOVA_ROUTER_LIVE=1 OPENCODE_API_KEY=... node tests/live/NexusNovaClassifierProbe.cjs --configs glm-5.3-flash:json:4096,glm-5.3:low:4096 --tasks A,B,C1,C2 [--runs 1] [--evidence f]
 * config = model:mode:cap with mode default | json (json_object) | low (json_object + reasoning.effort low); an optional :timeoutMs may follow.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { TASKS } = require('./router-tasks.cjs')
const S = require('../../config/nexus/strategy-signals.cjs')
const P = require('../../config/nexus/strategy-policy.cjs')
const K = require('../../config/nexus/strategy-classifier.cjs')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')

if (process.env.NOVA_ROUTER_LIVE !== '1' && process.env.NOVA_PARALLEL_LIVE !== '1') { console.log('NOT RUN: set NOVA_ROUTER_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const KEY = process.env.OPENCODE_API_KEY
const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : dflt }
const configs = arg('configs', 'glm-5.3-flash:json:4096').split(',').map((c) => { const [model, mode, cap, timeoutMs] = c.split(':'); return { model, mode, cap: Number(cap), timeoutMs: timeoutMs ? Number(timeoutMs) : 90000 } })
const ids = arg('tasks', 'A,B,C1,C2').split(','); const runs = Number(arg('runs', '1'))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-classifier-probe-'))
const cfg = P.normalizeConfig({}).config
const open = Object.fromEntries(P.STRATEGIES.map((s) => [s, { available: true, reasons: [] }]))

const prepared = {}
for (const id of ids) {
  const dir = path.join(scratch, id); fs.mkdirSync(dir, { recursive: true })
  for (const [f, t] of Object.entries(TASKS[id].files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t) }
  const signals = S.collectSignals({ root: dir, prompt: TASKS[id].prompt }); const readme = S.readmeExcerpt(dir, K.LIMITS.readmeChars)
  prepared[id] = { signals, input: K.classifierPrompt({ prompt: TASKS[id].prompt, signals, readme }), base: P.profileFromSignals(signals) }
}

async function main() {
  const rows = []
  for (const c of configs) for (const id of ids) for (let k = 0; k < runs; k += 1) {
    const p = prepared[id]
    const transport = createResponsesTransport({ baseURL: 'https://opencode.ai/zen/go/v1', getApiKey: () => KEY, timeoutMs: c.timeoutMs })
    const t0 = Date.now(); let row
    try {
      const r = await transport.call({ model: c.model, input: p.input, maxOutputTokens: c.cap, sessionId: 'classifier-probe-' + id + '-' + k, ...(c.mode !== 'default' ? { responseFormat: 'json_object' } : {}), ...(c.mode === 'low' ? { reasoningEffort: 'low' } : {}) })
      const parsed = r.ok ? K.parseClassification(r.text) : { ok: false, reason: 'http-' + r.status }
      const truncated = r.finish && r.finish.truncated
      row = { model: c.model, mode: c.mode, cap: c.cap, task: id, inputChars: p.input.length, ms: Date.now() - t0, http: r.ok ? 200 : r.status, usage: r.usage && r.usage.tokens, finish: r.finish && { status: r.finish.status, reason: r.finish.reason, truncated }, valid: parsed.ok, invalidReason: parsed.ok ? null : (truncated && parsed.reason === 'no-json-object' ? 'reply-truncated' : parsed.reason) }
      if (parsed.ok) {
        const cl = parsed.classification; const profile = P.profileFromClassification(cl, p.base)
        const decision = P.evaluate({ profile, availability: open, remaining: { requests: 150, tokens: 3000000 }, confirmed: true, config: cfg, parallelLimits: { slots: 3, nodes: 5 } })
        row.classification = { recommended: cl.recommendedStrategy, difficulty: cl.difficulty, planningNeed: cl.planningNeed, couplingRisk: cl.couplingRisk, components: cl.components.map((x) => x.id + ':' + x.size + (x.dependsOn.length ? '<-' + x.dependsOn.join('+') : '')), parallelGroups: cl.parallelOpportunities.length, confidence: cl.selfReportedConfidence, uncertainties: cl.uncertainties.length }
        row.policyDecision = { choice: decision.choice, ranking: decision.ranking, agrees: decision.choice === cl.recommendedStrategy, width: profile.width, coupling: profile.coupling, size: profile.size, costs: Object.fromEntries(P.STRATEGIES.map((s) => [s, decision.evaluated[s].estimate.cost])) }
      }
    } catch (error) { row = { model: c.model, mode: c.mode, cap: c.cap, task: id, inputChars: p.input.length, ms: Date.now() - t0, error: String(error && error.message || error).split(KEY).join('<redacted>').slice(0, 140) } }
    rows.push(row); console.log(JSON.stringify(row))
  }
  const evidence = arg('evidence', '')
  if (evidence) { const text = JSON.stringify({ note: 'Strategy-classifier probe: real classifier input over the real signals of the campaign tasks, strict parser, then the real policy; OpenCode Go (existing subscription); raw replies are not recorded; samples are tiny.', rows }, null, 1); if (text.includes(KEY)) { console.error('evidence contains the credential; not written'); process.exit(1) } fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(evidence, text) }
  fs.rmSync(scratch, { recursive: true, force: true })
}
main().catch((e) => { console.error(String(e && e.message || e).split(KEY).join('<redacted>')); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } process.exit(1) })

'use strict'
// Dry routing probe (no worker is ever paid): the REAL strategy router and policy decide for a synthetic task, with the REAL classifier model (one ~1k-token call) behind the
// adaptive test harness; the workers and orchestrators are the harness's scripted doubles, so nothing but the classification is billed. It prints the recorded strategy decision.
//   OPENCODE_API_KEY from NEXUS_QUAL_ENV_FILE (by name)  node tests/live/NovaRouteProbe.cjs <A|B|C1|C2> [--no-real-classifier]
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
const A = require('../lib/NovaAdaptiveHarness.cjs'); const { H } = A
const { TASKS } = require('./router-tasks.cjs')
const { readApproved } = require('../lib/ApprovedEnv.cjs'); const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')
const extra = process.argv.includes('--tasks') ? require(process.argv[process.argv.indexOf('--tasks') + 1]) : null
if (extra) Object.assign(TASKS, extra)
const id = process.argv[2]; if (!TASKS[id]) { console.error('usage: NovaRouteProbe.cjs <A|B|C1|C2>'); process.exit(2) }
const key = readApproved(process.env.NEXUS_QUAL_ENV_FILE || path.join(os.homedir(), 'Projects/Nexus/.env'), ['OPENCODE_API_KEY']).values.OPENCODE_API_KEY
const real = createResponsesTransport({ baseURL: 'https://opencode.ai/zen/go/v1', getApiKey: () => key, timeoutMs: 90000 })
;(async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-route-probe-'))
  const seen = []
  const b = A.boot(scratch, 'probe-' + id, { files: TASKS[id].files, maxConcurrent: 3, maxNodes: 6, classify: async (n, input) => { const r = await real.call({ provider: 'opencode-go', model: 'glm-5.3', input, maxOutputTokens: 4096, responseFormat: 'json_object', reasoningEffort: 'low' }); let shape = null; try { const j = JSON.parse(String(r.text).replace(/^[^{]*/, '').replace(/[^}]*$/, '')); shape = { recommended: j.recommendedStrategy, difficulty: j.difficulty, planningNeed: j.planningNeed, couplingRisk: j.couplingRisk, components: (j.components || []).map((c) => c.id + ':' + c.size + ':' + (c.dependsOn || []).join('+')), parallelOpportunities: j.parallelOpportunities } } catch { /* unparsable: the router records it */ } seen.push({ ok: r.ok, billing: r.diagnostics && r.diagnostics.billingSource, usage: r.usage && r.usage.tokens, shape }); return { text: r.text || '' } } })
  const s = await H.submitTask(b.api, H.principals.ipc, b.d, 'probe-' + id, TASKS[id].prompt, { totalRequests: 150, totalTokens: 3000000 })
  await b.api.novaRun(H.principals.ipc, { taskId: s.taskId, expectedRevision: s.revision }).catch(() => {})
  const view = b.core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId)
  const ev = (k) => view.evidence.filter((e) => e.trusted && e.kind === k).map((e) => e.payload)
  const dec = ev('strategy-decision')[0]; const cls = ev('strategy-classification')[0]
  console.log(JSON.stringify({ task: id, expect: TASKS[id].expect, strategy: dec && dec.strategy, stage: dec && dec.stage, forced: dec && dec.forced, classification: cls ? { outcome: cls.outcome, reason: cls.reason || null, model: cls.model } : null, classifierCalls: seen, rationale: dec && dec.rationale.slice(0, 4) }, null, 1))
  await b.core.dispose(); process.exit(0)
})().catch((e) => { console.error(e); process.exit(1) })

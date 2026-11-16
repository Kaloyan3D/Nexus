'use strict'
/**
 * Decision-only dry run of the router (NOT part of the production lane): for each corpus task, Stage A on the real workspace snapshot, then (when Stage A cannot settle it) the SINGLE real
 * classification through the same trusted transport and the registry's classifier policy, the strict parser and the policy under test. Nothing is executed: no worker, no planner, no
 * verification. Repeats show the decision's stability. Recorded: Stage A profile and clarity, the classifier's structure (component sizes, difficulty, planning need), latency and
 * provider-reported tokens, the policy decision, estimates and margins. Raw replies are never recorded. Real inference only with NOVA_CALIBRATION_LIVE=1 and OPENCODE_API_KEY.
 *   NOVA_CALIBRATION_LIVE=1 OPENCODE_API_KEY=... node tests/live/NexusNovaCalibrationDecisions.cjs --tasks T01,T03 --repeats 3 [--policy '{"riskyMultiplier":1.5}'] [--evidence file]
 */
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
const corpus = require('../calibration/corpus/index.cjs')
const S = require('../../config/nexus/strategy-signals.cjs'); const P = require('../../config/nexus/strategy-policy.cjs'); const K = require('../../config/nexus/strategy-classifier.cjs')
const { loadModelRoles } = require('../../config/nexus/model-roles.cjs')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')
if (process.env.NOVA_CALIBRATION_LIVE !== '1') { console.log('NOT RUN: set NOVA_CALIBRATION_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const KEY = process.env.OPENCODE_API_KEY
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d }
const ids = arg('tasks', corpus.dev.map((t) => t.id).join(',')).split(','); const repeats = Number(arg('repeats', '3')); const evidence = arg('evidence', '')
const policyOverrides = arg('policy') ? JSON.parse(arg('policy')) : undefined
const norm = P.normalizeConfig(policyOverrides); if (!norm.ok) { console.error(norm.problems.join('; ')); process.exit(2) }
const cfg = norm.config
const expNorm = P.normalizeConfig(P.previousConfig('1.1.1')); const expCfg = expNorm.config   // the PREVIOUS baseline (1.1.1), evaluated on the SAME classification, for the A/B comparison of decisions (recorded evidence uses the keys 'baseline' = 1.1.1 and 'experimental-1.2.0-exp.1' = the current default)
const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'nexus', 'nova-models.json'), 'utf8'))
const roles = loadModelRoles(doc, { strategy: 'parallel' }); const route = roles.route('classifier'); const policy = roles.classifierPolicy()
const open = Object.fromEntries(P.STRATEGIES.map((s) => [s, { available: true, reasons: [] }]))
const limits = { slots: 3, nodes: 6 }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cal-decisions-'))
async function main() {
  const rows = []
  for (const id of ids) {
    const t = corpus.byId[id]; const dir = path.join(scratch, id); corpus.materialize(dir, t.files)
    const signals = S.collectSignals({ root: dir, prompt: t.prompt }); const base = P.profileFromSignals(signals); const clar = P.clarity(base, cfg)
    const remaining = { requests: t.budget.totalRequests, tokens: t.budget.totalTokens }
    const stageA = P.evaluate({ profile: base, availability: open, remaining, confirmed: false, config: cfg, parallelLimits: limits })
    const input = K.classifierPrompt({ prompt: t.prompt, signals, readme: S.readmeExcerpt(dir, K.LIMITS.readmeChars) })
    for (let k = 1; k <= repeats; k += 1) {
      const row = { task: id, set: t.set, family: t.family, repeat: k, policyVersion: cfg.version, policyConfigDigest: norm.digest, stageA: { clear: clar.clear, clearChoice: clar.choice || null, deterministicChoice: stageA.choice, components: base.components.length, width: base.width, coupling: base.coupling, difficulty: base.difficulty, planningNeed: base.planningNeed, size: base.size, unknowns: base.unknowns }, signalsDigest: signals.digest }
      if (clar.clear && stageA.choice === clar.choice) { row.stage = 'A'; row.choice = clar.choice; row.choices = { 'current-default': clar.choice, 'previous-1.1.1': clar.choice }; row.estimates = Object.fromEntries(P.STRATEGIES.map((s) => [s, stageA.evaluated[s].estimate])); row.classifier = { used: false }; rows.push(row); console.log(JSON.stringify(row)); continue }
      const transport = createResponsesTransport({ baseURL: 'https://opencode.ai/zen/go/v1', getApiKey: () => KEY, timeoutMs: policy.timeoutMs })
      const t0 = Date.now()
      try {
        const r = await transport.call({ model: route.model, input, maxOutputTokens: policy.maxOutputTokens, sessionId: 'cal-' + id + '-' + k, ...(policy.responseFormat ? { responseFormat: policy.responseFormat } : {}), ...(policy.reasoningEffort ? { reasoningEffort: policy.reasoningEffort } : {}) })
        const parsed = r.ok ? K.parseClassification(r.text) : { ok: false, reason: 'http-' + r.status }
        row.classifier = { used: true, ms: Date.now() - t0, tokens: r.usage && r.usage.tokens && r.usage.tokens.total, valid: parsed.ok, invalidReason: parsed.ok ? null : parsed.reason }
        if (parsed.ok) {
          const c = parsed.classification; const prof = P.profileFromClassification(c, base, cfg); const d = P.evaluate({ profile: prof, availability: open, remaining, confirmed: true, config: cfg, parallelLimits: limits })
          const profX = P.profileFromClassification(c, base, expCfg); const dX = P.evaluate({ profile: profX, availability: open, remaining, confirmed: true, config: expCfg, parallelLimits: limits }); row.choices = { 'current-default': d.choice, 'previous-1.1.1': dX.choice }
          row.stage = 'B'; row.choice = d.choice; row.classification = { recommended: c.recommendedStrategy, difficulty: c.difficulty, planningNeed: c.planningNeed, couplingRisk: c.couplingRisk, components: c.components.map((x) => x.id + ':' + x.size + (x.dependsOn.length ? '<-' + x.dependsOn.join('+') : '')), confidence: c.selfReportedConfidence }
          row.profile = { components: prof.components.length, width: prof.width, coupling: prof.coupling, difficulty: prof.difficulty, planningNeed: prof.planningNeed, size: prof.size, groundedOverrides: prof.groundedOverrides }
          row.estimates = Object.fromEntries(P.STRATEGIES.map((s) => [s, d.evaluated[s].estimate])); row.admissible = Object.fromEntries(P.STRATEGIES.map((s) => [s, d.evaluated[s].admissible]))
          const costs = d.ranking.map((s) => d.evaluated[s].estimate.cost); row.relativeMargin = costs.length > 1 ? Math.round((costs[1] - costs[0]) / costs[0] * 1000) / 10 + '%' : null
        } else { const d = P.evaluate({ profile: base, availability: open, remaining, confirmed: false, config: cfg, parallelLimits: limits }); row.stage = 'A-fallback'; row.choice = d.choice; row.choices = { 'current-default': d.choice, 'previous-1.1.1': d.choice } }
      } catch (error) { row.classifier = { used: true, ms: Date.now() - t0, error: String(error && error.message || error).split(KEY).join('<redacted>').slice(0, 120) }; row.stage = 'infrastructure-failure' }
      rows.push(row); console.log(JSON.stringify(row))
    }
  }
  if (evidence) { const text = JSON.stringify({ note: 'Decision-only dry run: Stage A + the single real classification + the policy under test; nothing executed; raw replies not recorded.', repeats, rows }, null, 1); if (text.includes(KEY)) { console.error('evidence contains the credential; not written'); process.exit(1) } fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(evidence, text) }
  fs.rmSync(scratch, { recursive: true, force: true })
}
main().catch((e) => { console.error(String(e && e.message || e).split(KEY).join('<redacted>')); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* tmp */ } process.exit(1) })

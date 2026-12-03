'use strict'
// Deterministic replay and boundary-sensitivity analysis of the recorded router decisions (C1, C2). No model call, no spend.
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto')
const P = require('../../config/nexus/strategy-policy.cjs'); const S = require('../../config/nexus/strategy-signals.cjs'); const K = require('../../config/nexus/strategy-classifier.cjs')
const { TASKS } = require('../live/router-tasks.cjs')
const cfg = P.normalizeConfig({}).config
const open = Object.fromEntries(P.STRATEGIES.map((s) => [s, { available: true, reasons: [] }]))
const comp = (id, size, deps = []) => ({ id, size, deps })
// The component structures the live classifier described (docs/architecture/evidence/router/classifier-probe.json: glm-5.3-flash json, C1 and C2).
const STRUCT = {
  C1: [comp('c1', 'm'), comp('c2', 'm'), comp('c3', 'm'), comp('c4', 'xs', ['c1', 'c2', 'c3'])],
  C2: [comp('c1', 'm'), comp('c2', 's'), comp('c3', 's'), comp('c4', 'm'), comp('c5', 'm'), comp('c6', 'xs', ['c1', 'c2', 'c3', 'c4', 'c5'])],
}
const profile = (components, over) => { const { width, depth } = P.levelsOf(components); return { source: 'replay', components, width, depth, coupling: 'low', difficulty: 'medium', planningNeed: 'helpful', size: P.totalSize(components), depsKnown: true, unknowns: [], declaredDeliverables: 0, items: 0, ...over } }
const ev = (p, c = cfg) => P.evaluate({ profile: p, availability: open, remaining: { requests: 150, tokens: 3000000 }, confirmed: true, config: c, parallelLimits: { slots: 3, nodes: 6 } })
const cost = (r, s) => r.evaluated[s].estimate.cost
const out = { replays: [], difficultySweep: [], planningSweep: [], multiplierSweep: [], inputDeterminism: {} }
// 1. replays against the recorded rationale (policy 1.1.x): recorded simple/complex costs per decision
const recorded = { 'C1 (difficulty medium)': { simple: 156, complex: 179, chose: 'simple' }, 'C2 (difficulty medium)': { simple: 207, complex: 230, chose: 'simple' }, 'C2 (difficulty high)': { simple: 310.5, complex: 230, chose: 'complex' } }
for (const [label, rec] of Object.entries(recorded)) {
  const t = label.startsWith('C1') ? 'C1' : 'C2'; const d = /high/.test(label) ? 'high' : 'medium'
  const r = ev(profile(STRUCT[t], { difficulty: d }))
  out.replays.push({ label, recorded: rec, replayed: { simple: cost(r, 'simple'), complex: cost(r, 'complex'), parallel: cost(r, 'parallel'), chose: r.choice }, reproduces: cost(r, 'simple') === rec.simple && cost(r, 'complex') === rec.complex && r.choice === rec.chose, relativeMargin: Math.round(Math.abs(cost(r, 'simple') - cost(r, 'complex')) / Math.min(cost(r, 'simple'), cost(r, 'complex')) * 1000) / 10 + '%' })
}
// 2. which single categorical input flips the C2 decision?
for (const d of ['low', 'medium', 'high']) for (const pl of ['none', 'helpful', 'required']) { const r = ev(profile(STRUCT.C2, { difficulty: d, planningNeed: pl })); out.difficultySweep.push({ difficulty: d, planningNeed: pl, choice: r.choice, simple: cost(r, 'simple'), complex: cost(r, 'complex'), simpleQuality: r.evaluated.simple.quality.level }) }
for (const m of [1, 1.05, 1.1, 1.11, 1.12, 1.25, 1.5, 2]) { const c = P.normalizeConfig({ riskyMultiplier: m }).config; const r = ev(profile(STRUCT.C2, { difficulty: 'high' }), c); out.multiplierSweep.push({ riskyMultiplier: m, choiceForDifficultyHigh: r.choice }) }
// 3. determinism of Stage A and of the classifier input for the C2 fixture
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cal-c2-')); for (const [f, t] of Object.entries(TASKS.C2.files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t) }
const digests = new Set(); const inputs = new Set(); const choices = new Set()
for (let i = 0; i < 50; i += 1) { const sig = S.collectSignals({ root: dir, prompt: TASKS.C2.prompt }); digests.add(sig.digest); inputs.add(crypto.createHash('sha256').update(K.classifierPrompt({ prompt: TASKS.C2.prompt, signals: sig, readme: S.readmeExcerpt(dir, K.LIMITS.readmeChars) })).digest('hex')); choices.add(P.evaluate({ profile: P.profileFromSignals(sig), availability: open, remaining: { requests: 150, tokens: 3000000 }, confirmed: false, config: cfg }).choice) }
out.inputDeterminism = { constructions: 50, distinctStageASignalDigests: digests.size, distinctClassifierInputs: inputs.size, distinctStageAChoices: [...choices], stageADigest: [...digests][0], classifierInputDigest: [...inputs][0] }
fs.rmSync(dir, { recursive: true, force: true })
if (require.main === module) { const dest = process.argv[2] || path.join(__dirname, '..', '..', 'docs', 'architecture', 'evidence', 'router-calibration'); fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'c2-decision-sensitivity.json'), JSON.stringify(out, null, 1)); console.log(JSON.stringify(out.replays), JSON.stringify(out.multiplierSweep), JSON.stringify(out.inputDeterminism)); console.log(out.difficultySweep.map((x) => x.difficulty + '/' + x.planningNeed + '=' + x.choice).join(' ')) }
module.exports = { out, STRUCT, profile, ev }

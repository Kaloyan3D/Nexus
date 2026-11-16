'use strict'
// Offline analysis of the recorded router evidence (no model call, no spend): per-component cost breakdown, exact permutation tests, decision margins.
//   node tests/calibration/analyze-baseline-evidence.cjs [outDir]
const fs = require('fs'); const path = require('path')
const EV = path.join(__dirname, '..', '..', 'docs', 'architecture', 'evidence', 'router')
const OUT = process.argv[2] || path.join(__dirname, '..', '..', 'docs', 'architecture', 'evidence', 'router-calibration')
const load = (f) => JSON.parse(fs.readFileSync(path.join(EV, f), 'utf8'))
const rows = []
const add = (f, source, keep) => { for (const r of load(f).runs) if (keep(r)) rows.push({ ...r, source }) }
for (const a of ['router', 'simple', 'complex', 'parallel']) {
  add('run2/live-' + a + '.json', 'run2', (r) => r.task !== 'B' && !(a === 'parallel' && r.task !== 'A'))   // B void (fixture); early Parallel rows used 12 requests/node
  add('run3-B-corrected/live-' + a + '.json', 'run3-B', () => a !== 'parallel')
}
add('run3-extra-pass/live-router-simple-extra-pass.json', 'extra-pass', () => true)
add('run5-parallel-corrected-allocation/live-parallel.json', 'run5', () => true)
const ok = rows.filter((r) => r.completed && r.independentAcceptance.ok)
const med = (a) => { a = a.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null }
const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10)
const kinds = (r, k) => (r.providerCalls || []).filter((c) => c.kind === k)
const ms = (r, k) => kinds(r, k).reduce((n, c) => n + (c.ms || 0), 0)
const tok = (r, k) => kinds(r, k).reduce((n, c) => n + ((c.usage && c.usage.total) || 0), 0)
const feat = (r) => ({
  runS: r.runMs / 1000, verifyS: r.verifyMs / 1000, classifyS: ms(r, 'classify') / 1000, plannerS: (ms(r, 'plan')) / 1000, assessS: ms(r, 'assess') / 1000, reviewS: ms(r, 'review') / 1000,
  workerS: (r.runMs - ms(r, 'classify') - ms(r, 'plan') - ms(r, 'assess')) / 1000,   // run time not spent in router/planner calls: worker turns incl. tool execution and start-up (tool time is not separately instrumented)
  tokClassify: r.tokens.classifier, tokPlanner: tok(r, 'plan'), tokAssess: tok(r, 'assess'), tokWorkers: r.tokens.workers, tokReviewer: r.tokens.reviewer, tokTotal: r.tokens.classifier + r.tokens.orchestrator + r.tokens.workers + r.tokens.reviewer,
  workerRequests: r.modelCalls.workers, toolCalls: r.toolCalls, workerSessions: r.workerSessions, ranTests: r.workersRanTests, reviewCalls: kinds(r, 'review').length,
  tokPerWorkerRequest: r.modelCalls.workers ? r.tokens.workers / r.modelCalls.workers : null, toolsPerWorkerRequest: r.modelCalls.workers ? r.toolCalls / r.modelCalls.workers : null,
})
const cells = {}
for (const r of ok) { const k = r.task + '|' + r.arm; (cells[k] = cells[k] || []).push({ r, f: feat(r) }) }
const breakdown = []
for (const t of ['A', 'B', 'C1', 'C2']) for (const a of ['simple', 'complex', 'router', 'parallel']) {
  const cs = cells[t + '|' + a]; if (!cs) continue
  const m = {}; for (const key of Object.keys(cs[0].f)) m[key] = r1(med(cs.map((c) => c.f[key])))
  breakdown.push({ task: t, arm: a, n: cs.length, strategies: [...new Set(cs.map((c) => c.r.strategy))], median: m, perRunRunS: cs.map((c) => Math.round(c.f.runS)), perRunTokens: cs.map((c) => c.f.tokTotal) })
}
// exact two-sided permutation test on the difference of medians' proxy (difference of means), complete enumeration
function permutation(a, b) {
  const all = a.concat(b); const n = a.length; const obs = Math.abs(a.reduce((x, y) => x + y, 0) / a.length - b.reduce((x, y) => x + y, 0) / b.length)
  let count = 0; let total = 0
  const idx = (k, start, chosen) => { if (chosen.length === k) { const sa = chosen.map((i) => all[i]); const sb = all.filter((_, i) => !chosen.includes(i)); const d = Math.abs(sa.reduce((x, y) => x + y, 0) / sa.length - sb.reduce((x, y) => x + y, 0) / sb.length); total += 1; if (d >= obs - 1e-9) count += 1; return } for (let i = start; i < all.length; i += 1) idx(k, i + 1, chosen.concat(i)) }
  idx(n, 0, []); return { p: count / total, minPossibleP: 1 / total, combinations: total }
}
const tests = []
for (const t of ['A', 'B', 'C1', 'C2']) {
  // forced arms only (the router arm contains the same strategies plus classification)
  const s = (cells[t + '|simple'] || []); const c = (cells[t + '|complex'] || [])
  if (s.length < 2 || c.length < 2) continue
  for (const [metric, key] of [['run time (s)', 'runS'], ['total tokens', 'tokTotal'], ['worker requests', 'workerRequests']]) {
    const a = s.map((x) => x.f[key]); const b = c.map((x) => x.f[key]); const p = permutation(a, b)
    tests.push({ task: t, comparison: 'forced simple vs forced complex', metric, nSimple: a.length, nComplex: b.length, simpleMedian: r1(med(a)), complexMedian: r1(med(b)), relativeDifference: r1((med(b) - med(a)) / med(a) * 100) + '%', exactPermutationP: Math.round(p.p * 1000) / 1000, smallestAchievableP: Math.round(p.minPossibleP * 1000) / 1000 })
  }
}
// router decision margins from the stored rationale
const decisions = []
for (const r of rows.filter((r) => r.arm === 'router' && r.routing && r.routing.rationale)) {
  const ra = r.routing.rationale; const m = /(\d+) components, width (\d+), coupling (\w+), difficulty (\w+), planning (\w+)/.exec(ra[0] || '')
  const chosen = Number((/cost ([\d.]+)/.exec(ra[1] || '') || [])[1]); const other = ra.map((x) => /was admissible but costlier \(([\d.]+)\)/.exec(x)).filter(Boolean).map((x) => Number(x[1]))[0]
  decisions.push({ label: r.label, source: r.source, policyVersion: r.policyVersion, strategy: r.strategy, stage: r.routing.stage, profile: m ? { components: +m[1], width: +m[2], coupling: m[3], difficulty: m[4], planning: m[5] } : null, chosenCost: chosen || null, runnerUpCost: other || null, relativeMargin: chosen && other ? r1((other - chosen) / chosen * 100) + '%' : null, classifierRecommended: r.classification && r.classification.recommendedStrategy, classifierTokens: r.classification && r.classification.usage && r.classification.usage.chargedTokens })
}
fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(path.join(OUT, 'baseline-component-breakdown.json'), JSON.stringify({ note: 'Medians over valid, completed, hidden-acceptance-passing runs of the recorded router evidence. workerS is run time minus router/planner/assessment calls (worker turns including tool execution and start-up; tool time is not separately instrumented). n per cell is 2-4.', breakdown }, null, 1))
fs.writeFileSync(path.join(OUT, 'baseline-permutation-tests.json'), JSON.stringify({ note: 'Exact two-sided permutation tests (complete enumeration) of forced Simple vs forced Complex. With n=4 vs n=2 the smallest achievable p is 0.067: no such comparison can reach p<0.05.', tests }, null, 1))
fs.writeFileSync(path.join(OUT, 'baseline-decision-margins.json'), JSON.stringify({ decisions }, null, 1))
if (require.main === module) {
  for (const b of breakdown) console.log(b.task.padEnd(3), b.arm.padEnd(8), 'n', b.n, 'run', b.median.runS, 'worker', b.median.workerS, 'plan', b.median.plannerS, 'assess', b.median.assessS, 'cls', b.median.classifyS, 'verify', b.median.verifyS, 'review', b.median.reviewS, '| tok W', b.median.tokWorkers, 'P', b.median.tokPlanner, 'A', b.median.tokAssess, 'R', b.median.tokReviewer, 'tot', b.median.tokTotal, '| wreq', b.median.workerRequests, 'tools', b.median.toolCalls, 'tok/req', b.median.tokPerWorkerRequest, 'tool/req', b.median.toolsPerWorkerRequest, 'tests', b.median.ranTests)
  for (const t of tests) console.log(JSON.stringify(t))
}
module.exports = { permutation }

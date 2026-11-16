'use strict'
// Derived router outcomes and regret. A router run dispatches to exactly the forced strategy's driver, so the router's outcome on a task is derived from the MEASURED outcome of the strategy
// it chose (forced arms) plus the MEASURED classification overhead; the decision distribution comes from the decision-only dry runs. Derived, and labelled derived.
//   node tests/calibration/analyze-router-regret.cjs <out> <summary.json> <decisions.json> <rate>
const fs = require('fs')
const [out, summaryFile, decFile, rateArg] = process.argv.slice(2); const rate = Number(rateArg || 0.5)
const sum = JSON.parse(fs.readFileSync(summaryFile, 'utf8')); const dec = JSON.parse(fs.readFileSync(decFile, 'utf8'))
const cell = (t, s) => sum.table.find((c) => c.task === t && c.strategy === s)
const cost = (c) => c.medianTotalS + rate * c.medianTokens / 1000
const med = (a) => { a = a.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : 0 }
const tasks = [...new Set(sum.table.map((c) => c.task))].sort()
// the recorded calibration evidence labels the preserved baseline (policy 1.1.1) 'baseline' and the frozen candidate (now the 1.2.0 default) 'experimental-1.2.0-exp.1'; later dry runs use 'previous-1.1.1' / 'current-default'
const policies = process.env.POLICY_KEYS ? process.env.POLICY_KEYS.split(',') : ['baseline', 'experimental-1.2.0-exp.1']
const rows = []
for (const t of tasks) {
  const simple = cell(t, 'simple'); const complex = cell(t, 'complex'); const drows = dec.rows.filter((r) => r.task === t)
  const clsMs = med(drows.filter((r) => r.classifier && r.classifier.used && r.classifier.ms).map((r) => r.classifier.ms)) / 1000; const clsTok = med(drows.filter((r) => r.classifier && r.classifier.tokens).map((r) => r.classifier.tokens))
  const succ = (c) => c.success / c.valid
  const row = { task: t, family: simple.family, set: simple.set, simple: { successRate: succ(simple), time: simple.medianTotalS, tokens: simple.medianTokens, cost: simple.success ? cost(simple) : null }, complex: { successRate: succ(complex), time: complex.medianTotalS, tokens: complex.medianTokens, cost: complex.success ? cost(complex) : null }, classificationOverhead: { seconds: clsMs, tokens: clsTok } }
  const ok = [['simple', simple], ['complex', complex]].filter(([, c]) => c.success === c.valid && c.success > 0)
  row.oracle = ok.length ? ok.sort((a, b) => cost(a[1]) - cost(b[1]))[0][0] : null; row.oracleCost = ok.length ? Math.min(...ok.map(([, c]) => cost(c))) : null
  for (const p of policies) {
    const ds = drows.filter((r) => r.choices); const dist = {}; for (const r of ds) dist[r.choices[p]] = (dist[r.choices[p]] || 0) + 1
    let pSucc = 0; let time = 0; let tok = 0; let stageB = 0
    for (const r of ds) { const c = r.choices[p] === 'complex' ? complex : simple; pSucc += succ(c) / ds.length; time += (c.medianTotalS || 0) / ds.length; tok += (c.medianTokens || 0) / ds.length; if (r.stage === 'B') stageB += 1 / ds.length }
    time += stageB * clsMs; tok += stageB * clsTok
    row[p] = { decisions: dist, expectedSuccessRate: Math.round(pSucc * 100) / 100, expectedSeconds: Math.round(time * 10) / 10, expectedTokens: Math.round(tok), expectedCost: Math.round((time + rate * tok / 1000) * 10) / 10, regretVsOracle: row.oracleCost === null ? null : Math.round((time + rate * tok / 1000 - row.oracleCost) * 10) / 10, regretPercent: row.oracleCost ? Math.round(((time + rate * tok / 1000) / row.oracleCost - 1) * 1000) / 10 + '%' : null }
  }
  rows.push(row)
}
// totals over ONE common task set: the tasks on which BOTH strategies succeeded on every valid run (so every column is comparable)
const comparable = rows.filter((r) => r.oracle && r.simple.successRate === 1 && r.complex.successRate === 1)
const sumOf = (f) => Math.round(comparable.reduce((a, r) => a + f(r), 0))
const choose = (a, b) => comparable.filter((r) => r.simple.time !== r.complex.time).reduce((n, r) => n + (a(r) < b(r) ? 1 : 0), 0)
const decided = comparable.filter((r) => r.simple.time !== r.complex.time).length
// exact two-sided sign test, p = 2 * P(X >= k) for X ~ Binomial(n, 1/2), capped at 1
const signP = (k, n) => { const kk = Math.max(k, n - k); let p = 0; let c = 1; for (let i = 0; i <= n; i += 1) { if (i > 0) c = c * (n - i + 1) / i; if (i >= kk) p += c / 2 ** n } return Math.min(1, Math.round(2 * p * 1000) / 1000) }
const simpleFaster = choose((r) => r.simple.time, (r) => r.complex.time); const simpleFewerTokens = choose((r) => r.simple.tokens, (r) => r.complex.tokens)
const totals = { rate, tasksCompared: comparable.map((r) => r.task), alwaysSimple: sumOf((r) => r.simple.cost), alwaysComplex: sumOf((r) => r.complex.cost), oracleRetrospective: sumOf((r) => r.oracleCost), baseline: sumOf((r) => r[policies[0]].expectedCost), candidate: sumOf((r) => r[policies[1]].expectedCost),
  simpleVsComplex: { tasks: decided, simpleFasterOn: simpleFaster, simpleFewerTokensOn: simpleFewerTokens, signTestPTime: signP(simpleFaster, decided), signTestPTokens: signP(simpleFewerTokens, decided) } }
fs.writeFileSync(out, JSON.stringify({ note: 'DERIVED router outcomes (decision distribution from the decision-only dry runs, outcome and cost of the chosen strategy from the measured forced runs, plus measured classification overhead). cost = median seconds + rate * median tokens / 1000 (rate in seconds per 1,000 provider-reported tokens; no monetary cost). Oracle = the cheapest strategy with the best observed success on that task, retrospective, never a deployable policy. Tasks where no strategy succeeded on every valid run (T02, T07) are listed but excluded from cost totals.', rate, rows, totals }, null, 1))
if (require.main === module) { for (const r of rows) console.log(r.task.padEnd(4), r.set.padEnd(8), 'oracle', String(r.oracle).padEnd(8), 'simple', r.simple.successRate, r.simple.time && r.simple.time.toFixed(0) + 's/' + (r.simple.tokens / 1000).toFixed(1) + 'K', 'complex', r.complex.successRate, r.complex.time && r.complex.time.toFixed(0) + 's/' + (r.complex.tokens / 1000).toFixed(1) + 'K', '| base', JSON.stringify(r[policies[0]].decisions), r[policies[0]].regretPercent, '| cand', JSON.stringify(r[policies[1]].decisions), r[policies[1]].regretPercent); console.log(JSON.stringify(totals)) }

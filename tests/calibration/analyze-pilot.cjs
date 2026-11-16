'use strict'
// Aggregates calibration live runs: validity labels, per task x strategy medians, Pareto sets, the exchange-rate ranges where each strategy is cheapest, exact permutation tests.
//   node tests/calibration/analyze-pilot.cjs <outFile> <live.json>...
const fs = require('fs'); const { permutation } = require('./stats.cjs')
const [out, ...files] = process.argv.slice(2)
const rows = []; for (const f of files) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); for (const r of j.runs || []) rows.push({ ...r, validity: 'valid' }); for (const r of j.excludedAttempts || []) rows.push({ ...r, validity: 'infrastructure' }) }
const med = (a) => { a = a.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null }
const tokens = (r) => r.tokens.classifier + r.tokens.orchestrator + r.tokens.workers + r.tokens.reviewer
const success = (r) => r.completed && r.independentAcceptance.ok
const failureKind = (r) => (success(r) ? null : r.validity === 'infrastructure' ? 'infrastructure' : (r.runResult && r.runResult.code) || (r.n03 && r.n03.verdict ? 'verification-' + r.n03.verdict : 'acceptance-failed'))
const cells = {}
for (const r of rows) { const k = r.task + '|' + (r.strategy || r.arm); (cells[k] = cells[k] || []).push(r) }
const table = []
for (const [k, rs] of Object.entries(cells)) {
  const valid = rs.filter((r) => r.validity === 'valid'); const ok = valid.filter(success); const [task, strategy] = k.split('|')
  table.push({ task, family: rs[0].family, set: rs[0].set, strategy, runs: rs.length, valid: valid.length, infrastructure: rs.length - valid.length, success: ok.length, failures: valid.filter((r) => !success(r)).map(failureKind),
    medianRunS: med(ok.map((r) => r.runMs / 1000)), medianTotalS: med(ok.map((r) => r.totalMs / 1000)), medianTokens: med(ok.map(tokens)), tokensByStage: { classifier: med(ok.map((r) => r.tokens.classifier)), planner: med(ok.map((r) => r.tokens.orchestrator)), workers: med(ok.map((r) => r.tokens.workers)), reviewer: med(ok.map((r) => r.tokens.reviewer)) },
    medianWorkerRequests: med(ok.map((r) => r.modelCalls.workers)), medianToolCalls: med(ok.map((r) => r.toolCalls)), perRunTotalS: ok.map((r) => Math.round(r.totalMs / 1000)), perRunTokens: ok.map(tokens), budgetDeclared: rs[0].budgetDeclared,
    usage: { tokens: 'provider-reported', equivalentApiCostUsd: null, billedCostUsd: null } })
}
const dominates = (a, b) => a.success / a.valid >= b.success / b.valid && a.medianTotalS <= b.medianTotalS && a.medianTokens <= b.medianTokens && (a.success / a.valid > b.success / b.valid || a.medianTotalS < b.medianTotalS || a.medianTokens < b.medianTokens)
const perTask = {}
for (const t of [...new Set(table.map((c) => c.task))]) {
  const cs = table.filter((c) => c.task === t && c.valid > 0)
  const pareto = cs.filter((c) => !cs.some((o) => o !== c && o.medianTotalS !== null && c.medianTotalS !== null && dominates(o, c))).map((c) => c.strategy)
  const cheapestByRate = {}; for (const rate of [0, 0.05, 0.1, 0.25, 0.5, 1, 2, 5]) { const ok = cs.filter((c) => c.success === c.valid && c.medianTotalS !== null); cheapestByRate[rate] = ok.length ? ok.sort((a, b) => (a.medianTotalS + rate * a.medianTokens / 1000) - (b.medianTotalS + rate * b.medianTokens / 1000))[0].strategy : null }
  const tests = []
  const a = rows.filter((r) => r.task === t && r.strategy === 'simple' && r.validity === 'valid' && success(r)); const b = rows.filter((r) => r.task === t && r.strategy === 'complex' && r.validity === 'valid' && success(r))
  if (a.length >= 2 && b.length >= 2) for (const [m, f] of [['total time (s)', (r) => r.totalMs / 1000], ['total tokens', tokens], ['worker requests', (r) => r.modelCalls.workers]]) { const p = permutation(a.map(f), b.map(f)); tests.push({ metric: m, nSimple: a.length, nComplex: b.length, simpleMedian: med(a.map(f)), complexMedian: med(b.map(f)), exactPermutationP: Math.round(p.p * 1000) / 1000, smallestAchievableP: Math.round(p.minPossibleP * 1000) / 1000 }) }
  perTask[t] = { family: cs[0] && cs[0].family, paretoStrategies: pareto, cheapestStrategyByExchangeRate_secondsPerKiloToken: cheapestByRate, simpleVsComplexTests: tests }
}
fs.writeFileSync(out, JSON.stringify({ note: 'Medians over valid runs that completed and passed the hidden acceptance; failures and infrastructure runs are listed, never dropped. Pareto over (success rate, median total time, median tokens). Equivalent API cost and billed cost are unknown by design.', runs: rows.length, validity: { valid: rows.filter((r) => r.validity === 'valid').length, infrastructure: rows.filter((r) => r.validity === 'infrastructure').length }, table, perTask }, null, 1))
if (require.main === module) { for (const c of table.sort((a, b) => a.task.localeCompare(b.task) || a.strategy.localeCompare(b.strategy))) console.log(c.task.padEnd(4), c.strategy.padEnd(9), 'valid', c.valid + '/' + c.runs, 'success', c.success, 'time', c.medianTotalS, 'tok', c.medianTokens, 'wreq', c.medianWorkerRequests, c.failures.length ? 'FAIL ' + c.failures.join(',') : ''); for (const [t, v] of Object.entries(perTask)) console.log(t, 'pareto', v.paretoStrategies.join('+'), 'cheapest@rate', JSON.stringify(v.cheapestStrategyByExchangeRate_secondsPerKiloToken)) }

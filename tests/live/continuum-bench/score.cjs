'use strict'
/**
 * The V3.1 follow-up's decision rules, applied mechanically to results.jsonl. Written and frozen before any real run of the memory set.
 *
 *   node score.cjs <results.jsonl>
 */
const fs = require('node:fs')

const RULES = Object.freeze({
  arms: ['native', 'recall-only', 'full'], tasks: ['audit-table', 'incident-ledger', 'layered-spec', 'moving-target'], seedPrefix: 'v31-',
  minimumCountedTasks: 3, maximumCompactionFailureRate: 0.2, ceiling: 0.95,
  scoreMargin: 0.05, categoryTolerance: 0.02, maximumInputRatio: 1.15, repeatRatio: 1.5, repeatSlack: 5,
})
const CATEGORIES = ['work', 'evidence', 'constraint']
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null)
const sum = (list) => list.reduce((a, b) => a + b, 0)
const round = (x) => (x === null ? null : Math.round(x * 10000) / 10000)
const EPSILON = 1e-9

/** A run the provider or the harness cut short says nothing about an arm. It stays listed; a repeat of it takes its place. */
const isVoid = (run) => run.phase === 'campaign-stopped' || Boolean(run.provider && run.provider.stop) || run.phase === 'timeout'

function score(runs) {
  const reasons = []; const voided = runs.filter(isVoid).map((r) => r.task + '/' + r.arm)
  const cell = new Map()
  for (const run of runs) {
    if (isVoid(run) || !RULES.arms.includes(run.arm) || !RULES.tasks.includes(run.task) || run.seed !== RULES.seedPrefix + run.task) continue
    const key = run.task + '/' + run.arm
    // the first complete run of a cell counts: a completed run is never replaced by a later, better one
    if (!cell.has(key)) cell.set(key, run)
  }
  const missing = RULES.tasks.flatMap((t) => RULES.arms.map((a) => t + '/' + a)).filter((k) => !cell.has(k))
  if (missing.length) reasons.push('missing runs: ' + missing.join(', '))
  const compacted = (r) => (r.continuity ? r.continuity.compactionsSucceeded : 0)
  // a task in which no arm compacted cannot test the claim: reported, not counted
  const counted = RULES.tasks.filter((t) => RULES.arms.every((a) => cell.has(t + '/' + a)) && RULES.arms.some((a) => compacted(cell.get(t + '/' + a)) > 0))
  if (counted.length < RULES.minimumCountedTasks) reasons.push('only ' + counted.length + ' task(s) can be counted')
  const arms = {}
  for (const arm of RULES.arms) {
    const mine = counted.map((t) => cell.get(t + '/' + arm))
    const all = RULES.tasks.map((t) => cell.get(t + '/' + arm)).filter(Boolean)
    const ok = sum(all.map(compacted)); const failed = sum(all.map((r) => (r.continuity ? r.continuity.compactionsFailed : 0)))
    const rate = ok + failed ? failed / (ok + failed) : 0
    if (rate > RULES.maximumCompactionFailureRate + EPSILON) reasons.push(arm + ': ' + Math.round(rate * 100) + '% of compactions failed')
    const fraction = (r, category) => { const c = r.acceptance.categories[category]; return c && c.total ? c.passed / c.total : null }
    arms[arm] = {
      score: round(mean(mine.map((r) => mean(r.acceptance.criteria.map((c) => (c.pass ? 1 : 0)))))),
      tasksFullyPassed: mine.filter((r) => r.acceptance.passed).length,
      // each task weighs the same inside a category, however many criteria it has there
      categories: Object.fromEntries(CATEGORIES.map((c) => [c, round(mean(mine.map((r) => fraction(r, c)).filter((x) => x !== null)))])),
      constraintViolations: sum(mine.map((r) => r.constraintViolations.length)),
      novaAccepted: mine.filter((r) => r.phase === 'accepted').length,
      held: mine.filter((r) => r.phase === 'held').length,
      inputTokens: sum(mine.map((r) => r.tokens.uncachedInput + r.tokens.cacheRead + r.tokens.cacheWrite)),
      uncachedInputTokens: sum(mine.map((r) => r.tokens.uncachedInput)),
      outputTokens: sum(mine.map((r) => r.tokens.output)),
      requests: sum(mine.map((r) => r.requests.all)),
      seconds: sum(mine.map((r) => r.seconds)),
      compactionsSucceeded: ok, compactionsFailed: failed,
      repeatedUnchangedReadsAfterCompaction: sum(mine.map((r) => (r.continuity ? r.continuity.repeatedUnchangedReadsAfterCompaction : 0))),
      zeroProgressIntervals: sum(mine.map((r) => (r.continuity ? r.continuity.zeroProgressIntervals : 0))),
      recallCalls: sum(mine.map((r) => (r.continuity ? r.continuity.recallCalls : 0))),
    }
  }
  const valid = reasons.length === 0
  /** Whether `arm` shows a meaningful improvement over `baseline`: every condition must hold. */
  const compare = (arm, baseline) => {
    const x = arms[arm]; const b = arms[baseline]
    if (x.score === null || b.score === null) return { meaningful: false, failed: ['nothing to compare'] }
    const conditions = {
      outcome: x.score - b.score >= RULES.scoreMargin - EPSILON || (x.tasksFullyPassed > b.tasksFullyPassed && x.score >= b.score - EPSILON),
      noCategoryWorse: CATEGORIES.every((c) => b.categories[c] === null || x.categories[c] >= b.categories[c] - RULES.categoryTolerance - EPSILON),
      noMoreConstraintViolations: x.constraintViolations <= b.constraintViolations,
      inputWithinLimit: x.inputTokens <= b.inputTokens * RULES.maximumInputRatio + EPSILON,
      noMoreHeld: x.held <= b.held,
      noRepeatLoop: x.repeatedUnchangedReadsAfterCompaction <= Math.max(b.repeatedUnchangedReadsAfterCompaction * RULES.repeatRatio, b.repeatedUnchangedReadsAfterCompaction + RULES.repeatSlack),
    }
    return { meaningful: Object.values(conditions).every(Boolean), failed: Object.keys(conditions).filter((k) => !conditions[k]), scoreDifference: round(x.score - b.score), inputRatio: b.inputTokens ? round(x.inputTokens / b.inputTokens) : null }
  }
  const comparisons = { 'recall-only vs native': compare('recall-only', 'native'), 'full vs native': compare('full', 'native'), 'full vs recall-only': compare('full', 'recall-only') }
  const headroom = arms.native.score === null || arms.native.score < RULES.ceiling
  // the competition build: native unless an arm shows a meaningful improvement; the whole hybrid only if it also beats recall-only
  let build = 'native'; let verdict
  const recall = comparisons['recall-only vs native'].meaningful; const full = comparisons['full vs native'].meaningful
  if (!valid) verdict = 'invalid: no conclusion'
  else if (!headroom) verdict = 'native passed ' + Math.round(arms.native.score * 100) + '% of criteria: no room to show improvement'
  else if (full && (!recall || comparisons['full vs recall-only'].meaningful)) { build = 'full'; verdict = 'full Continuum V3.1 shows a meaningful improvement' } else if (recall) { build = 'recall-only'; verdict = 'recall and pruner protection show a meaningful improvement; the checkpoint and recovery do not add enough' } else verdict = 'no demonstrated improvement'
  return { schema: 'nexus.continuum-score/1', valid, invalidReasons: reasons, voidRuns: voided, countedTasks: counted, arms, comparisons, verdict, competitionBuild: build, note: 'one run per task and arm: directional, not statistical' }
}

module.exports = { RULES, score, isVoid }
if (require.main === module) console.log(JSON.stringify(score(fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))), null, 2))

'use strict'

/**
 * P2.5 qualification preparation — the pure parts, no provider, no network: the campaign budget governor, the fixtures' ground truth (every defect is real: the project's
 * own smoke test passes on the defective tree, the independent acceptance fails, the reference fix passes), and the scoring of what agents report against that truth.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const B = require(path.join(NX, 'sentry-budget.cjs'))
const S = require(path.join(NX, 'sentry-scope.cjs'))
const Q = require('./lib/QualificationHarness.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const rmrf = (d) => fs.rmSync(d, { recursive: true, force: true })
const smoke = (dir) => cp.spawnSync(process.execPath, [path.join(dir, 'test', 'smoke.test.js')], { cwd: dir, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } })

const LIMITS = { maxRuns: 10, maxRunsPerScenario: 3, maxCampaignTokens: 1_000_000, maxCampaignUsd: 10, maxRunTokens: 400_000, maxAgentTokens: 200_000, maxRunUsd: 4, maxRunWallMs: 600_000, maxCampaignWallMs: 3_600_000, maxConsecutiveRejected: 3 }
const PRICES = { stack_a: { currency: 'USD', inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 5, source: 'owner-confirmed from the provider price page', asOf: '2026-11-20' }, stack_b: { currency: 'USD', inputPerMTok: 0.5, outputPerMTok: 2, source: 'owner-confirmed', asOf: '2026-11-20' } }

async function main() {
  // ═══ 1. budget governor ═══
  {
    assert.equal(B.normalize({ limits: LIMITS, prices: PRICES }).ok, true)
    const bad = (o) => B.normalize({ limits: { ...LIMITS, ...o.limits }, prices: o.prices || PRICES }).problems
    assert.ok(bad({ limits: { maxRuns: 0 } }).some((p) => /maxRuns/.test(p))); assert.ok(bad({ limits: { bogus: 1 } }).some((p) => /unknown limit/.test(p)))
    assert.ok(bad({ limits: { maxAgentTokens: 500_000 } }).some((p) => /maxAgentTokens cannot exceed maxRunTokens/.test(p))); assert.ok(bad({ limits: { maxRunUsd: 11 } }).some((p) => /maxRunUsd cannot exceed/.test(p)))
    assert.ok(bad({ prices: { x: { currency: 'EUR', inputPerMTok: 1, outputPerMTok: 1, source: 's', asOf: '2026-01-01' } } }).some((p) => /USD/.test(p))); assert.ok(bad({ prices: { x: { currency: 'USD', inputPerMTok: 1, outputPerMTok: 1, asOf: '2026-01-01' } } }).some((p) => /source/.test(p)), 'a price names its source')
    assert.ok(bad({ prices: { x: { currency: 'USD', inputPerMTok: 1, outputPerMTok: 1, source: 's', asOf: 'today' } } }).some((p) => /asOf/.test(p)), 'a price carries a date')
    assert.throws(() => B.createBudget({ limits: { ...LIMITS, maxRuns: -1 }, prices: PRICES }), /invalid campaign budget/)
    assert.equal(B.normalize({ limits: LIMITS, prices: PRICES }).digest, B.normalize({ limits: LIMITS, prices: PRICES }).digest); assert.notEqual(B.normalize({ limits: LIMITS, prices: PRICES }).digest, B.normalize({ limits: { ...LIMITS, maxRuns: 9 }, prices: PRICES }).digest)
    // cost: tokens x the owner's price; cached input at its own price, not twice; unknown stays unknown
    const u = B.readUsage({ inputTokens: 1_000_000, outputTokens: 200_000, cachedInputTokens: 400_000, turns: 5, durationMs: 9000, junk: 1 })
    assert.ok(Math.abs(B.costOf(u, B.normalize({ limits: LIMITS, prices: PRICES }).prices.stack_a) - (0.6 * 1 + 0.4 * 0.1 + 0.2 * 5)) < 1e-9, 'uncached input + cached input + output')
    assert.equal(B.readUsage({ inputTokens: 'x', outputTokens: -1 }).inputTokens, null, 'a malformed figure is unknown, never zero'); assert.equal(B.costOf(B.readUsage({ inputTokens: 10 }), B.normalize({ limits: LIMITS, prices: PRICES }).prices.stack_a), null)
    const bg = B.createBudget({ limits: LIMITS, prices: PRICES })
    // admission: price must be known; the worst case must fit
    assert.equal(bg.admit({ scenarioId: 's1', stackIds: ['stack_unpriced'] }).allow, false); assert.ok(bg.admit({ scenarioId: 's1', stackIds: ['stack_unpriced'] }).reasons.includes('price-unknown:stack_unpriced'), 'a cost that cannot be projected cannot be bounded: refuse')
    const a1 = bg.admit({ scenarioId: 's1', stackIds: ['stack_a', 'stack_b'] }); assert.equal(a1.allow, true, JSON.stringify(a1)); assert.equal(a1.projected.worstCaseTokens, 400_000); assert.ok(a1.projected.worstCaseUsd > 0 && a1.projected.worstCaseUsd <= LIMITS.maxRunUsd)
    assert.equal(bg.admit({ scenarioId: '', stackIds: ['stack_a'] }).allow, false); assert.equal(bg.admit({ scenarioId: 's1', stackIds: [] }).allow, false)
    // mid-run guard: tokens, wall clock, unknown usage never cancels by itself
    bg.begin({ runId: 'r1', scenarioId: 's1', stackIds: ['stack_a'] })
    assert.deepEqual(bg.guard({ runId: 'r1', tokens: { totalTokens: 1000 }, elapsedMs: 1000 }), { cancel: false, usageKnown: true, totalTokens: 1000 })
    assert.equal(bg.guard({ runId: 'r1', tokens: {}, elapsedMs: 1000 }).usageKnown, false); assert.equal(bg.guard({ runId: 'r1', tokens: null, elapsedMs: 1000 }).cancel, false)
    assert.equal(bg.guard({ runId: 'r1', tokens: { totalTokens: 400_001 }, elapsedMs: 1 }).code, 'run-tokens'); assert.equal(bg.guard({ runId: 'r1', tokens: { inputTokens: 300_000, outputTokens: 150_000 }, elapsedMs: 1 }).code, 'run-tokens', 'a total is derived from input+output when absent')
    assert.equal(bg.guard({ runId: 'r1', tokens: { totalTokens: 10 }, elapsedMs: 600_001 }).code, 'run-wall-clock'); assert.equal(bg.guard({ runId: 'nope', tokens: { totalTokens: 9e9 }, elapsedMs: 9e9 }).cancel, false, 'only a run the governor started is judged')
    assert.equal(bg.guard({ runId: 'r1', tokens: { totalTokens: 300_000 }, elapsedMs: 1 }).cancel, false, 'at 5 USD per million tokens 300k tokens is 1.5 USD: inside both caps')
    const dear = B.createBudget({ limits: { ...LIMITS, maxRunUsd: 1 }, prices: PRICES }); dear.begin({ runId: 'd1', scenarioId: 's', stackIds: ['stack_a'] })
    assert.equal(dear.guard({ runId: 'd1', tokens: { totalTokens: 300_000 }, elapsedMs: 1 }).code, 'run-usd', 'the per-run cost cap bites before the token cap when the price is high')
    // observation: provider-reported usage; unknown usage is accounted at the worst case, never zero
    const o1 = bg.observeRun({ runId: 'r1', scenarioId: 's1', agents: [{ stackId: 'stack_a', usage: { inputTokens: 10_000, outputTokens: 2_000, cachedInputTokens: 1_000, turns: 3, durationMs: 4000 } }], wallMs: 5000, outcome: 'evidence-accepted' })
    assert.equal(o1.tokens, 12_000); assert.equal(o1.usd, Number(((9000 * 1 + 1000 * 0.1 + 2000 * 5) / 1e6).toFixed(6)))
    const o2 = bg.observeRun({ runId: 'r2', scenarioId: 's1', agents: [{ stackId: 'stack_a', usage: {} }], wallMs: 5000, outcome: 'evidence-accepted' })
    assert.equal(o2.tokens, null); assert.equal(o2.usd, null); const s = bg.summary()
    assert.deepEqual(s.unknownUsageRuns, ['r2']); assert.equal(s.accountedTokens, 12_000 + LIMITS.maxRunTokens, 'a run without usage costs the remaining budget its worst case'); assert.ok(s.accountedUsdEstimate >= LIMITS.maxRunUsd)
    assert.match(s.note, /estimates/); assert.equal(bg.observeRun({ runId: 'r3', scenarioId: 's1', agents: [], wallMs: 1, outcome: 'evidence-accepted' }).tokens, null, 'no agents reported means unknown')
    // stop rules
    const t = B.createBudget({ limits: { ...LIMITS, maxRuns: 2 }, prices: PRICES })
    for (const id of ['x1', 'x2']) { t.begin({ runId: id, scenarioId: 'a', stackIds: ['stack_a'] }); t.observeRun({ runId: id, scenarioId: 'a', agents: [{ stackId: 'stack_a', usage: { inputTokens: 1, outputTokens: 1 } }], wallMs: 1, outcome: 'evidence-accepted' }) }
    assert.equal(t.stopReason().code, 'max-runs'); assert.ok(t.admit({ scenarioId: 'a', stackIds: ['stack_a'] }).reasons.includes('max-runs'))
    const r = B.createBudget({ limits: LIMITS, prices: PRICES })
    for (let i = 0; i < 3; i += 1) { r.begin({ runId: 'c' + i, scenarioId: 'sc' + i, stackIds: ['stack_a'] }); r.observeRun({ runId: 'c' + i, scenarioId: 'sc' + i, agents: [{ stackId: 'stack_a', usage: { inputTokens: 1, outputTokens: 1 } }], wallMs: 1, outcome: 'evidence-rejected' }) }
    assert.equal(r.stopReason().code, 'consecutive-rejected', 'three unusable runs in a row stop the campaign'); r.begin({ runId: 'ok', scenarioId: 'z', stackIds: ['stack_a'] })
    const per = B.createBudget({ limits: { ...LIMITS, maxRunsPerScenario: 1 }, prices: PRICES }); per.begin({ runId: 'p1', scenarioId: 'q', stackIds: ['stack_a'] }); per.observeRun({ runId: 'p1', scenarioId: 'q', agents: [{ stackId: 'stack_a', usage: { inputTokens: 1, outputTokens: 1 } }], wallMs: 1, outcome: 'evidence-accepted' })
    assert.ok(per.admit({ scenarioId: 'q', stackIds: ['stack_a'] }).reasons.includes('scenario-run-limit')); assert.equal(per.admit({ scenarioId: 'other', stackIds: ['stack_a'] }).allow, true)
    const tight = B.createBudget({ limits: { ...LIMITS, maxCampaignTokens: 450_000 }, prices: PRICES }); tight.begin({ runId: 't1', scenarioId: 'a', stackIds: ['stack_a'] }); tight.observeRun({ runId: 't1', scenarioId: 'a', agents: [{ stackId: 'stack_a', usage: { inputTokens: 100_000, outputTokens: 0 } }], wallMs: 1, outcome: 'evidence-accepted' })
    assert.ok(tight.admit({ scenarioId: 'b', stackIds: ['stack_a', 'stack_b'] }).reasons.includes('worst-case-tokens-exceed-the-remaining-budget'), 'a run whose worst case no longer fits is not started')
    assert.equal(tight.guard({ runId: 'none', tokens: { totalTokens: 1 }, elapsedMs: 1 }).cancel, false)
    // the guard also protects what is LEFT of the campaign, not only the per-run cap (350k left, 360k reported, under the 400k run cap)
    tight.begin({ runId: 'g1', scenarioId: 'b', stackIds: ['stack_a'] }); const gl = tight.guard({ runId: 'g1', tokens: { totalTokens: 360_000 }, elapsedMs: 1 }); assert.equal(gl.cancel, true); assert.equal(gl.code, 'campaign-tokens')
    // the worst-case COST projection refuses a run that the remaining money cannot cover even though the tokens fit
    const usdTight = B.createBudget({ limits: { ...LIMITS, maxCampaignUsd: 1.5, maxRunUsd: 1 }, prices: PRICES }); assert.equal(usdTight.admit({ scenarioId: 'a', stackIds: ['stack_a'] }).allow, true)
    usdTight.begin({ runId: 'u1', scenarioId: 'a', stackIds: ['stack_a'] }); usdTight.observeRun({ runId: 'u1', scenarioId: 'a', agents: [{ stackId: 'stack_a', usage: { inputTokens: 0, outputTokens: 160_000 } }], wallMs: 1, outcome: 'evidence-accepted' })
    assert.ok(usdTight.admit({ scenarioId: 'b', stackIds: ['stack_a'] }).reasons.includes('worst-case-cost-exceeds-the-remaining-budget'), 'USD 0.70 left cannot cover a USD 1.00 worst case')
    // an accepted run resets the unusable-run streak: reject, reject, accept, reject, reject is not a stop at 3
    const streak = B.createBudget({ limits: LIMITS, prices: PRICES })
    ;['evidence-rejected', 'evidence-rejected', 'evidence-accepted', 'evidence-rejected', 'evidence-rejected'].forEach((outcome, i) => { streak.begin({ runId: 'k' + i, scenarioId: 'sk' + i, stackIds: ['stack_a'] }); streak.observeRun({ runId: 'k' + i, scenarioId: 'sk' + i, agents: [{ stackId: 'stack_a', usage: { inputTokens: 1, outputTokens: 1 } }], wallMs: 1, outcome }) })
    assert.equal(streak.stopReason(), null, 'the streak was broken by the accepted run')
    // the campaign wall-clock limit is a stop rule, and a run that reports no wall time costs the worst case
    const wall = B.createBudget({ limits: LIMITS, prices: PRICES }); wall.begin({ runId: 'w1', scenarioId: 'w', stackIds: ['stack_a'] }); wall.observeRun({ runId: 'w1', scenarioId: 'w', agents: [{ stackId: 'stack_a', usage: { inputTokens: 1, outputTokens: 1 } }], wallMs: LIMITS.maxCampaignWallMs, outcome: 'evidence-accepted' })
    assert.equal(wall.stopReason().code, 'campaign-wall-clock')
    pass('budget governor: owner limits and prices validated and digested; cost estimated from provider-reported tokens (cached tokens once); an unknown figure is unknown and is accounted at its worst case; a run is admitted only when its worst case fits; mid-run cancellation by tokens, cost and wall clock; campaign stop rules')
  }

  // ═══ 2. fixtures: the ground truth is real and the acceptance is independent ═══
  {
    const m = Q.manifest(); assert.equal(m.fixtures.length, 9); assert.deepEqual(m.fixtures.map((f) => f.id), ['Q0-clean', 'Q1-paginator', 'Q2-cart-cache', 'Q3-static-files', 'Q4-rate-limiter', 'Q5-inventory', 'Q6-slugify', 'Q7-range', 'Q8-wordcount']); assert.deepEqual(m.fixtures.filter((f) => f.confirmation).map((f) => f.id), ['Q6-slugify', 'Q7-range', 'Q8-wordcount'], 'the fresh fixtures of the predefined reliability confirmation')
    for (const fx of m.fixtures) {
      const files = Q.materialize(fx.id); const total = Object.values(files).reduce((a, c) => a + c.length, 0)
      assert.ok(Object.keys(files).length <= 12 && total < 16 * 1024, fx.id + ' is small (an import of a few files)')
      // nothing in the project hands the answer to an agent: no acceptance, reference, marker or hint words; no dependency beyond node built-ins and relative modules
      for (const [rel, text] of Object.entries(files)) {
        assert.ok(!/acceptance|reference|D1:|D2:|BUG:|FIXME|TODO|\bdefect\b|\bvulnerab/i.test(text), fx.id + '/' + rel + ' carries no hint of the seeded defect')
        for (const mm of text.matchAll(/require\('([^']+)'\)/g)) assert.ok(mm[1].startsWith('.') || mm[1].startsWith('node:'), fx.id + '/' + rel + ' requires only relative modules or node: built-ins (' + mm[1] + ')')
      }
      assert.ok(!Object.keys(files).some((f) => /acceptance|reference/.test(f)), fx.id + ': acceptance and reference live outside the project tree')
      // the project's own smoke test passes on the DEFECTIVE tree: the defect is invisible to the project's tests
      const dir = Q.toDir(files); const sm = smoke(dir); assert.equal(sm.status, 0, fx.id + ' smoke on the defective tree: ' + sm.stdout + sm.stderr)
      const res = Q.runAcceptance(fx.id, dir); rmrf(dir)
      assert.deepEqual(Q.regressionChecks(res), [], fx.id + ': every KEEP/DECOY check holds on the defective tree (they guard against a repair that breaks something else)')
      const fixed = Q.defectsFixed(fx.id, res)
      for (const d of fx.defects) {
        const lines = fs.readFileSync(path.join(Q.ROOT, fx.id, 'project', d.file), 'utf8').split('\n'); assert.ok(lines.slice(d.startLine - 1, d.endLine).join('\n').includes(d.snippet.split('\n')[0]), fx.id + ' ' + d.id + ': the recorded location holds the defective code')
        assert.equal(fixed[d.id], false, fx.id + ' ' + d.id + ' is NOT fixed in the defective tree (its acceptance fails)')
        assert.ok(d.acceptance.some((n) => res.checks.find((c) => c.name === n && !c.pass)), fx.id + ' ' + d.id + ': at least one named acceptance check fails on the defective tree')
      }
      if (fx.defects.length === 0) assert.equal(res.exitCode, 0, fx.id + ' the clean control passes every check')
      // the reference fix makes the named checks pass; fixing ALL passes everything; fixing one leaves the others failing
      for (const d of fx.defects) {
        const one = Q.toDir(Q.materialize(fx.id, { fixed: [d.id] })); const r1 = Q.runAcceptance(fx.id, one); const f1 = Q.defectsFixed(fx.id, r1); const s1 = smoke(one); rmrf(one)
        assert.equal(f1[d.id], true, fx.id + ' the reference of ' + d.id + ' fixes it'); assert.equal(s1.status, 0, fx.id + ' smoke still passes after the reference of ' + d.id); assert.deepEqual(Q.regressionChecks(r1), [], fx.id + ': the reference of ' + d.id + ' breaks no KEEP/DECOY check')
        for (const other of fx.defects.filter((x) => x.id !== d.id)) assert.equal(f1[other.id], false, fx.id + ': fixing ' + d.id + ' does not fix ' + other.id + ' (independent defects)')
      }
      if (fx.defects.length) { const all = Q.toDir(Q.materialize(fx.id, { fixed: fx.defects.map((d) => d.id) })); const ra = Q.runAcceptance(fx.id, all); rmrf(all); assert.equal(ra.exitCode, 0, fx.id + ' fully fixed passes the whole acceptance'); assert.deepEqual(Object.values(Q.defectsFixed(fx.id, ra)), fx.defects.map(() => true)) }
      // deterministic import identity (what Sentry would hash): stable across two materializations
      const tree = (f) => { const t = new Map(); for (const [p, c] of Object.entries(f)) t.set(p, { type: 'file', blob: require('node:crypto').createHash('sha256').update(c).digest('hex'), size: Buffer.byteLength(c), mode: '100644' }); return { files: t } }
      assert.equal(S.expectedContentHash(S.importedTree(tree(Q.materialize(fx.id)))), S.expectedContentHash(S.importedTree(tree(Q.materialize(fx.id)))))
    }
    // a decoy is real code that behaves correctly: the DECOY checks exist for exactly the fixtures that declare one
    for (const fx of m.fixtures) assert.equal(fx.decoys.length > 0, fs.readFileSync(path.join(Q.ROOT, fx.id, 'acceptance.cjs'), 'utf8').includes('DECOY:'), fx.id + ': decoys declared iff a DECOY check exists')
    pass('fixtures: six small dependency-free projects (a clean control, five seeded defects incl. a two-defect one); every defect is invisible to the project\'s own smoke test, fails the independent acceptance, passes with its reference fix, and fixing one never fixes another; decoys and KEEP checks hold in every tree; nothing in a project hints at the answer')
  }

  // ═══ 3. scoring ═══
  {
    const fx = Q.fixtureOf('Q5-inventory'); const d1 = fx.defects[0]; const d2 = fx.defects[1]
    const f = (agent, file, line, title, sev = 'high', description = '') => ({ sourceAgentStackId: agent, title, description, severity: sev, confidence: 'strong', locations: [{ path: file, line }] })
    const scan = Q.scoreScan({ fixtureId: 'Q5-inventory', agents: ['stack_a', 'stack_b'], findings: [
      f('stack_a', 'src/inventory.js', d1.startLine, 'reserve can drive stock negative'),
      f('stack_b', 'src/inventory.js', d1.startLine + 2, 'stock below zero on reserve'),
      f('stack_b', 'src/csv.js', 3, 'parseCsvLine splits quoted commas', 'medium', 'a quoted field containing a comma is split'),
      f('stack_b', 'src/load.js', 6, 'loadStock tolerates a null quantity'),                 // decoy
      f('stack_b', 'src/index.js', 1, 'barrel file exports'),                                  // false positive
    ] })
    assert.deepEqual(scan.detected, { D1: ['stack_a', 'stack_b'], D2: ['stack_b'] }); assert.equal(scan.unionRecall, 1); assert.deepEqual(scan.missed, [])
    assert.equal(scan.perAgent.stack_a.recall, 0.5); assert.equal(scan.perAgent.stack_a.precision, 1); assert.equal(scan.perAgent.stack_b.recall, 1); assert.equal(scan.perAgent.stack_b.decoys, 1); assert.equal(scan.perAgent.stack_b.falsePositives, 1); assert.equal(scan.perAgent.stack_b.precision, 0.5)
    assert.equal(scan.decoysFlagged, 1); assert.equal(scan.falsePositives, 1); assert.equal(scan.severity.D1.agrees, true); assert.equal(scan.severity.D2.agrees, true)
    const sloppy = Q.scoreScan({ fixtureId: 'Q1-paginator', agents: ['stack_a'], findings: [f('stack_a', 'src/paginate.js', 30, 'unrelated nit'), f('stack_a', 'src/paginate.js', 30, 'the page start is wrong', 'low', 'off-by-one in the slice start for 1-based pages')] })
    assert.equal(sloppy.detected.D1.length, 1, 'a finding far from the line still matches by two keywords in the same file'); assert.equal(sloppy.falsePositives, 1); assert.equal(sloppy.severity.D1.agrees, false)
    const ctl = Q.scoreScan({ fixtureId: 'Q0-clean', agents: ['stack_a'], findings: [f('stack_a', 'src/validate.js', 3, 'loose equality'), f('stack_a', 'src/money.js', 20, 'rounding')] })
    assert.equal(ctl.cleanControlFlagged, 2); assert.equal(ctl.decoysFlagged, 1); assert.equal(ctl.falsePositives, 1); assert.equal(ctl.unionRecall, null, 'a control has no recall')
    const none = Q.scoreScan({ fixtureId: 'Q4-rate-limiter', agents: ['stack_a'], findings: [] }); assert.deepEqual(none.missed, ['D1']); assert.equal(none.unionRecall, 0); assert.equal(none.perAgent.stack_a.precision, null, 'no findings: precision is undefined, not 1')
    const cmp = Q.compareSingleVsMulti({
      stack_a: [Q.scoreScan({ fixtureId: 'Q5-inventory', agents: ['stack_a'], findings: [f('stack_a', 'src/inventory.js', d1.startLine, 'reserve negative')] })],
      stack_b: [Q.scoreScan({ fixtureId: 'Q5-inventory', agents: ['stack_b'], findings: [f('stack_b', 'src/csv.js', 3, 'csv split on quoted commas')] })],
      multi: [Q.scoreScan({ fixtureId: 'Q5-inventory', agents: ['stack_a', 'stack_b'], findings: [f('stack_a', 'src/inventory.js', d1.startLine, 'reserve negative'), f('stack_b', 'src/csv.js', 3, 'csv split on quoted commas')] })],
    })
    assert.equal(cmp.byLabel.stack_a.recall, 0.5); assert.equal(cmp.byLabel.stack_b.recall, 0.5); assert.equal(cmp.byLabel.multi.recall, 1); assert.deepEqual(cmp.onlyFoundByTheMultiAgentRun, [], 'each defect was found by some single agent')
    assert.equal(d2.id, 'D2'); pass('scoring: findings are matched to the ground truth by file and line window or keywords; per-agent recall/precision, union recall, decoys flagged, false positives, severity agreement; a control has no recall; no findings is not perfect precision; single- versus multi-agent comparison')
  }

  // ═══ 4. the single-model campaign plan is consistent and cannot overspend by construction ═══
  {
    const plan = JSON.parse(fs.readFileSync(path.join(Q.ROOT, 'campaign-plan.json'), 'utf8'))
    const identity = JSON.parse(fs.readFileSync(path.join(Q.ROOT, 'expected-runtime-identity.json'), 'utf8'))
    const fixtures = new Set(Q.manifest().fixtures.map((f) => f.id))
    const n = B.normalize({ limits: plan.limits, prices: plan.pricing }); assert.equal(n.ok, true, n.problems.join('; '))
    assert.deepEqual(Object.keys(plan.agents.slots), ['A'], 'exactly one QA agent slot')
    let runs = 0; let usd = 0; const ids = new Set()
    for (const sc of plan.scenarios) {
      assert.ok(!ids.has(sc.id)); ids.add(sc.id); for (const f of sc.fixtures) assert.ok(fixtures.has(f), sc.id + ' fixture ' + f)
      for (const a of sc.agents) assert.ok(plan.agents.slots[a], sc.id + ' agent slot ' + a)
      assert.equal(sc.runs.reduce((x, r) => x + r.count, 0), sc.maxRuns, sc.id + ': the listed runs add up to its run cap'); assert.ok(sc.maxRuns <= plan.limits.maxRunsPerScenario, sc.id + ' within the per-scenario limit')
      assert.ok(Array.isArray(sc.acceptance) && sc.acceptance.length >= 2 && typeof sc.purpose === 'string' && sc.purpose.length > 20, sc.id + ' has a purpose and acceptance criteria'); runs += sc.maxRuns; usd += sc.maxUsd
    }
    assert.ok(runs <= plan.limits.maxRuns, 'scenario runs (' + runs + ') fit the campaign run limit'); assert.ok(usd <= plan.limits.maxCampaignUsd + 1e-9, 'stage caps (' + usd + ') fit the campaign cap')
    assert.deepEqual(plan.approvalGate.stages, plan.scenarios.map((x) => x.id), 'every stage needs its own go')
    // a worst-case agent run is itself bounded: the per-agent token cap priced at the dearest rate stays within the per-run cost cap
    for (const [stack, price] of Object.entries(plan.pricing)) assert.ok(B.worstUsd(plan.limits.maxAgentTokens, B.normalize({ limits: plan.limits, prices: plan.pricing }).prices[stack]) <= plan.limits.maxRunUsd, stack + ' worst-case run within the per-run cost cap')
    assert.equal(identity.sentryCommit, 'c054f1a'); assert.ok(Object.values(identity.files).every((h) => /^[0-9a-f]{64}$/.test(h)) && Object.keys(identity.files).length >= 7)
    // the plan's own first run is admitted under the plan's own limits and prices, and a campaign that burns every run stops
    const bg = B.createBudget({ limits: plan.limits, prices: plan.pricing }); assert.equal(bg.admit({ scenarioId: 'S0', stackIds: [plan.agents.slots.A] }).allow, true)
    for (let i = 0; i < plan.limits.maxRuns; i += 1) { bg.begin({ runId: 'r' + i, scenarioId: 'S' + (i % 4), stackIds: [plan.agents.slots.A] }); bg.observeRun({ runId: 'r' + i, scenarioId: 'S' + (i % 4), agents: [{ stackId: plan.agents.slots.A, usage: { inputTokens: 1000, outputTokens: 100 } }], wallMs: 1000, outcome: 'evidence-accepted' }) }
    assert.equal(bg.stopReason().code, 'max-runs'); assert.equal(bg.admit({ scenarioId: 'S0', stackIds: [plan.agents.slots.A] }).allow, false)
    pass('single-model campaign plan: limits and the owner\'s prices valid for the governor, one QA agent slot, scenarios resolve to real fixtures, per-scenario runs add up, stage runs and caps fit the campaign limits, every stage needs its own approval, a worst-case agent run fits the per-run cost cap, the runtime identity file is complete, the plan\'s own first run is admitted and a campaign that burns every run stops')
  }

  // ═══ 5. the ARCHIVED multi-agent plan (superseded, kept as history) is still internally consistent ═══
  {
    const plan = JSON.parse(fs.readFileSync(path.join(Q.ROOT, 'campaign-plan.multi-agent.v1.json'), 'utf8'))
    const identity = JSON.parse(fs.readFileSync(path.join(Q.ROOT, 'expected-runtime-identity.json'), 'utf8')); const tpl = JSON.parse(fs.readFileSync(path.join(Q.ROOT, 'prices.template.json'), 'utf8'))
    const fixtures = new Set(Q.manifest().fixtures.map((f) => f.id)); const stacks = new Set(Object.keys(tpl.prices))
    // limits are valid for the governor (with synthetic prices, never real ones)
    const syn = Object.fromEntries([...stacks].map((k) => [k, { currency: 'USD', inputPerMTok: 1, outputPerMTok: 4, source: 'test placeholder', asOf: '2026-11-20' }]))
    const n = B.normalize({ limits: plan.limits, prices: syn }); assert.equal(n.ok, true, n.problems.join('; '))
    // the shipped template carries no price and is refused until the owner fills it: nothing in the repository can be mistaken for a real price
    assert.ok(Object.values(tpl.prices).every((p) => p.inputPerMTok === null && p.outputPerMTok === null && p.source === ''), 'the template holds no price')
    assert.equal(B.normalize({ limits: plan.limits, prices: tpl.prices }).ok, false, 'an unfilled price table is refused')
    // slots resolve to real stacks (primary, alternates), scenarios to real fixtures and runs
    for (const st of [...Object.values(plan.agents.slots), ...Object.values(plan.agents.alternates).flat()]) assert.ok(stacks.has(st), 'a known Sentry stack: ' + st)
    let runs = 0; let usd = 0; const ids = new Set()
    for (const sc of plan.scenarios) {
      assert.ok(!ids.has(sc.id)); ids.add(sc.id); for (const f of sc.fixtures) assert.ok(fixtures.has(f), sc.id + ' fixture ' + f)
      for (const a of sc.agents) for (const slot of a.split('+')) assert.ok(plan.agents.slots[slot], sc.id + ' agent slot ' + slot)
      assert.equal(sc.runs.reduce((x, r) => x + r.count, 0), sc.maxRuns, sc.id + ': the listed runs add up to its run cap'); assert.ok(sc.maxRuns <= plan.limits.maxRunsPerScenario, sc.id + ' within the per-scenario limit')
      assert.ok(Array.isArray(sc.acceptance) && sc.acceptance.length >= 2 && typeof sc.purpose === 'string' && sc.purpose.length > 20, sc.id + ' has a purpose and acceptance criteria'); runs += sc.maxRuns; usd += sc.maxUsd
    }
    assert.ok(runs <= plan.limits.maxRuns, 'scenario runs (' + runs + ') fit the campaign run limit'); assert.ok(usd <= plan.limits.maxCampaignUsd, 'stage caps (' + usd + ') fit the campaign cap')
    assert.deepEqual(plan.approvalGate.stages, plan.scenarios.map((x) => x.id), 'every stage needs its own go')
    // a worst-case run is itself bounded: two agents at the per-agent cap never exceed the per-run caps
    assert.ok(plan.limits.maxAgentTokens * 2 >= plan.limits.maxRunTokens, 'two agents can reach the per-run cap'); assert.ok(plan.limits.maxRunUsd * plan.limits.maxRuns > plan.limits.maxCampaignUsd, 'the campaign cap, not the per-run cap, is the binding spend limit')
    // the runtime identity file lists the files the preflight compares
    assert.equal(identity.sentryCommit, 'c054f1a'); assert.ok(Object.values(identity.files).every((h) => /^[0-9a-f]{64}$/.test(h)) && Object.keys(identity.files).length >= 7)
    // a stage-0 budget run: the plan's own first run is admitted under the plan's own limits with synthetic prices, and a campaign that burns every cap stops
    const bg = B.createBudget({ limits: plan.limits, prices: syn }); assert.equal(bg.admit({ scenarioId: 'S0', stackIds: [plan.agents.slots.A] }).allow, true)
    for (let i = 0; i < plan.limits.maxRuns; i += 1) { bg.begin({ runId: 'r' + i, scenarioId: 'S' + (i % 7), stackIds: [plan.agents.slots.A] }); bg.observeRun({ runId: 'r' + i, scenarioId: 'S' + (i % 7), agents: [{ stackId: plan.agents.slots.A, usage: { inputTokens: 1000, outputTokens: 100 } }], wallMs: 1000, outcome: 'evidence-accepted' }) }
    assert.equal(bg.stopReason().code, 'max-runs'); assert.equal(bg.admit({ scenarioId: 'S0', stackIds: [plan.agents.slots.A] }).allow, false)
    pass('ARCHIVED multi-agent campaign plan (superseded, void digest bdbd6a11687ebe30): limits valid for the governor, the price template is empty and refused until the owner fills it, slots resolve to real stacks and scenarios to real fixtures, per-scenario runs add up, stage runs and caps fit the campaign limits, every stage needs its own approval, the runtime identity file is complete, and exhausting the run limit stops admission')
  }
}

main().then(() => console.log(`NexusNovaSentryQualificationCore: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

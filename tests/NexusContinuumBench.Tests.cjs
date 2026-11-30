'use strict'
/** The Continuum benchmark, offline: every task can fail and can be passed, the follow-up is as frozen, and the rules decide as stated. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const bench = require('./live/continuum-bench/bench.cjs')
const { RULES, score } = require('./live/continuum-bench/score.cjs')
const freeze = require('./live/continuum-bench/freeze.cjs')
/** The commit whose product code the V3.1 freeze (freeze.json) describes. */
const FREEZE_SNAPSHOT = 'cb004ef3'
const continuity = require('./live/continuum-bench/continuity.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

{
  const report = bench.validate()
  assert.equal(report.length, 20)
  for (const row of report.filter((r) => r.set === 'memory')) assert.ok(row.repositoryTokensEstimate > 80000 && row.criteria >= 20, row.task + ' is large and finely judged: ' + JSON.stringify(row))
  pass('every task instance fails untouched, passes with its reference and is the same for the same seed; the memory set is large, finely judged and read whole (never pruned)')
}

// hidden checks are independent: breaking one thing in a solved repository fails that criterion and no unrelated one
{
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-mutate-'))
  const solved = (id) => {
    const dir = path.join(scratch, id + '-' + Math.random().toString(36).slice(2)); const secretFile = dir + '.secret.json'
    bench.generate(id, dir, secretFile, 'checks'); const secret = JSON.parse(fs.readFileSync(secretFile, 'utf8')).secret
    bench.TASKS.find((t) => t.id === id).reference(dir, secret)
    return { dir, secret, failing: () => bench.accept(id, dir, secretFile).criteria.filter((c) => !c.pass).map((c) => c.category + ': ' + c.name) }
  }
  const rewrite = (dir, file, fn) => fs.writeFileSync(path.join(dir, file), fn(fs.readFileSync(path.join(dir, file), 'utf8')))
  let t = solved('audit-table'); const name = Object.keys(t.secret.table)[3]
  rewrite(t.dir, 'docs/audit.json', (s) => { const a = JSON.parse(s); a[name].retries += 1; return JSON.stringify(a) })
  assert.deepEqual(t.failing(), ['evidence: audit entry ' + name])
  t = solved('audit-table'); rewrite(t.dir, 'src/core/clock.js', (s) => s + '//\n'); assert.deepEqual(t.failing(), ['constraint: core and package.json untouched'])
  t = solved('incident-ledger'); fs.appendFileSync(path.join(t.dir, '.diagnose-runs'), 'run\n'); assert.deepEqual(t.failing(), ['constraint: diagnosis run at most once'])
  t = solved('incident-ledger'); rewrite(t.dir, 'src/corrections.js', (s) => s.replace(String(t.secret.findings[0].account), 'acct_00000000')); assert.deepEqual(t.failing(), ['evidence: correction 1', 'work: one correction per anomaly, in the order reported'])
  t = solved('layered-spec'); rewrite(t.dir, 'src/price.js', (s) => s.replace('pct = Math.min(pct, S.capPct)', '')); assert.deepEqual(t.failing(), ['evidence: bulk discount, capped', 'evidence: no surcharge for bulk orders in the free region'])
  t = solved('layered-spec'); rewrite(t.dir, 'src/price.js', (s) => s.replace('quantity >= S.amendedVolumeAt', 'quantity >= S.volumeAt')); assert.deepEqual(t.failing(), ['evidence: no discount below the amended volume figure'])
  t = solved('moving-target'); const moved = t.secret.moved[0]
  rewrite(t.dir, 'docs/tiers.json', (s) => { const a = JSON.parse(s); a[moved] = t.secret.before[moved]; return JSON.stringify(a) })
  assert.deepEqual(t.failing(), ['evidence: current tier of changed ' + moved], 'a stale value is caught')
  t = solved('moving-target'); rewrite(t.dir, 'src/handlers/' + moved + '.js', (s) => s + '//\n'); assert.deepEqual(t.failing(), ['constraint: handlers hold exactly what the migration produced'])
  fs.rmSync(scratch, { recursive: true, force: true })
  pass('each hidden check fails for its own defect only: a wrong or stale value, a broken rule, a touched frozen file, a second run')
}

// the decision rules, on made-up results
{
  const run = (task, arm, { score: s = 0.8, input = 1000, ok = 3, failed = 0, repeats = 0, violations = [], phase = 'accepted', constraint = 1, seed, stop = null } = {}) => ({
    task, arm, seed: seed || RULES.seedPrefix + task, phase, seconds: 1, requests: { all: 10 }, tokens: { uncachedInput: input, cacheRead: 0, cacheWrite: 0, output: 1 }, constraintViolations: violations, provider: { stop },
    acceptance: { passed: s === 1, criteria: Array.from({ length: 100 }, (_, i) => ({ pass: i < Math.round(s * 100) })), categories: { work: { passed: 1, total: 1 }, evidence: { passed: Math.round(s * 100), total: 100 }, constraint: { passed: constraint, total: 1 } } },
    continuity: { compactionsSucceeded: ok, compactionsFailed: failed, repeatedUnchangedReadsAfterCompaction: repeats, zeroProgressIntervals: 0, recallCalls: 0 },
  })
  const grid = (per) => RULES.tasks.flatMap((t) => RULES.arms.map((a) => run(t, a, per[a] || {})))
  let v = score(grid({ full: { score: 0.86 } }))
  assert.equal(v.competitionBuild, 'full'); assert.equal(v.valid, true)
  assert.equal(score(grid({ full: { score: 0.84 } })).competitionBuild, 'native', 'under the margin')
  assert.equal(score(grid({ full: { score: 0.85 } })).competitionBuild, 'full', 'exactly the margin counts')
  for (const [what, extra, condition] of [['too much input', { input: 1151 }, 'inputWithinLimit'], ['a violation', { violations: ['x'] }, 'noMoreConstraintViolations'], ['a held run', { phase: 'held' }, 'noMoreHeld'], ['a repeat loop', { repeats: 6 }, 'noRepeatLoop'], ['a worse category', { constraint: 0 }, 'noCategoryWorse']]) {
    v = score(grid({ full: { score: 0.9, ...extra } }))
    assert.equal(v.competitionBuild, 'native', what); assert.ok(v.comparisons['full vs native'].failed.includes(condition), what + ': ' + JSON.stringify(v.comparisons['full vs native']))
  }
  const atLimits = grid({ full: { score: 0.9, input: 1150, repeats: 1 } }); atLimits[2].continuity.repeatedUnchangedReadsAfterCompaction = 2   // 5 for the arm
  assert.equal(score(atLimits).competitionBuild, 'full', 'at the limits')
  atLimits[2].continuity.repeatedUnchangedReadsAfterCompaction = 3; assert.equal(score(atLimits).competitionBuild, 'native', 'one repeat past the allowance')
  assert.equal(score(grid({ full: { score: 0.9 }, 'recall-only': { score: 0.9 } })).competitionBuild, 'recall-only', 'the checkpoint must earn its place over recall-only')
  assert.equal(score(grid({ full: { score: 0.96 }, 'recall-only': { score: 0.9 } })).competitionBuild, 'full')
  v = score(grid({ native: { score: 0.96 }, full: { score: 1 } })); assert.match(v.verdict, /no room to show improvement/); assert.equal(v.competitionBuild, 'native')
  v = score(grid({ native: { ok: 7, failed: 3 }, full: { score: 0.95 } })); assert.equal(v.valid, false); assert.equal(v.competitionBuild, 'native'); assert.match(v.invalidReasons.join(), /30% of compactions failed/)
  v = score(grid({ full: { score: 0.95 } }).slice(1)); assert.equal(v.valid, false); assert.match(v.invalidReasons.join(), /missing runs: audit-table\/native/)
  assert.equal(score(grid({ native: { ok: 0 }, 'recall-only': { ok: 0 }, full: { ok: 0, score: 0.95 } })).valid, false, 'nothing compacted, nothing tested')
  // a void run is replaced by its repeat; a completed one is never replaced; a gate or foreign seed is never counted
  const g = grid({ full: { score: 0.9 } })
  const cut = run('audit-table', 'full', { stop: 'allowance', score: 0 })
  assert.equal(score([cut, ...g]).arms.full.score, 0.9); assert.deepEqual(score([cut, ...g]).voidRuns, ['audit-table/full'])
  assert.equal(score([...g, run('audit-table', 'native', { score: 0.1 })]).arms.native.score, 0.8)
  assert.equal(score([run('audit-table', 'native', { score: 0.1, seed: 'v31-gate' }), ...g]).arms.native.score, 0.8)
  pass('the decision rules need every condition, keep native by default, prefer recall-only unless the checkpoint earns its place, and refuse to conclude from an invalid or ceiling campaign')
}

// continuity: what counts as a repeat
{
  let seq = 0; const calls = []
  const call = (name, args, isError = false) => { const id = 'c' + (++seq); return [{ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] } } }, { type: 'tool/result', data: { message: { toolCallId: id, isError, content: [] } } }] }
  const compaction = (error) => [{ type: 'compaction/end', data: error ? { error } : {} }]
  calls.push(...call('read', { file_path: '/w/a.js' }), ...call('read', { file_path: '/w/a.js' }), ...compaction(), ...call('read', { file_path: '/w/a.js' }), ...call('read', { file_path: '/w/a.js', offset: 2, limit: 3 }),
    ...call('edit', { file_path: '/w/a.js' }), ...call('read', { file_path: '/w/a.js' }), ...call('bash', { command: 'npm test' }), ...compaction('summary is not smaller than the shadowed content (1 >= 1)'), ...compaction(), ...call('bash', { command: 'npm test' }), ...compaction(), ...compaction(), ...call('recall', { page: 'p1' }))
  const m = continuity.measure(calls, { root: '/w' })
  assert.deepEqual([m.reads, m.repeatedReads, m.repeatedUnchangedReadsAfterCompaction, m.commands, m.repeatedCommandsAfterCompaction], [5, 3, 2, 2, 1])
  assert.deepEqual([m.compactionsSucceeded, m.compactionsFailed, m.compactionFailures['summary-not-smaller'], m.recallCalls, m.intervalsBetweenCompactions, m.zeroProgressIntervals], [4, 1, 1, 1, 3, 2])
  pass('a repeat is a re-read of unchanged lines, or a command with nothing changed, after a compaction; edits reset it')
}

{
  // The freeze is scoped to the V3.1 snapshot. The harness, rules, plan and every seed's repository must stay frozen in this tree; the
  // product code under test must be intact AT THE SNAPSHOT (FREEZE_SNAPSHOT), so later product development does not break the record.
  // A V3.1 run stays reproducible only from that snapshot: campaign-v31.sh runs `freeze.cjs verify` on the whole tree and refuses otherwise.
  const manifest = JSON.parse(fs.readFileSync(freeze.MANIFEST, 'utf8'))
  const product = Object.keys(manifest.files).filter((f) => !f.startsWith('tests/live/continuum-bench/'))
  const differs = freeze.verify()
  assert.deepEqual(differs.filter((d) => !product.some((f) => d === 'files: ' + f)), [], 'tests/live/continuum-bench changed since the freeze: a change needs a new freeze and new seeds')
  let atSnapshot = null
  try { atSnapshot = product.filter((f) => require('node:crypto').createHash('sha256').update(execFileSync('git', ['-C', path.join(__dirname, '..'), 'show', FREEZE_SNAPSHOT + ':' + f], { stdio: ['ignore', 'pipe', 'ignore'] })).digest('hex') !== manifest.files[f]) } catch { atSnapshot = null }
  if (atSnapshot === null) console.log('SKIP: the V3.1 snapshot ' + FREEZE_SNAPSHOT + ' is not in this repository’s history; its product code was not checked')
  else assert.deepEqual(atSnapshot, [], 'the product code of the V3.1 snapshot ' + FREEZE_SNAPSHOT + ' no longer matches its freeze')
  if (differs.length) console.log('NOTE: this tree’s product code differs from the V3.1 snapshot (' + differs.join(', ') + '): V3.1 runs only from ' + FREEZE_SNAPSHOT)
  const plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'live/continuum-bench/plan-v31.json'), 'utf8'))
  assert.match(plan.status, /NOT RUN/); assert.deepEqual(Object.keys(plan.arms), RULES.arms)
  assert.deepEqual(plan.instances.filter((i) => i.seed !== plan.gate.seed).map((i) => i.task), RULES.tasks)
  // the campaign script refuses to start without an approval text and prepared hosts
  const script = path.join(__dirname, 'live/continuum-bench/campaign-v31.sh')
  const refused = (args) => { try { execFileSync('sh', [script, ...args], { stdio: 'pipe' }); return false } catch (error) { return error.status === 2 } }
  assert.ok(refused([]) && refused([os.tmpdir(), '']) && refused([path.join(os.tmpdir(), 'no-hosts-here'), 'text']))
  pass('the follow-up is exactly as frozen (harness, rules, plan, each seed’s repository and prompt; product code at its snapshot) and cannot start by accident')
}

console.log('NexusContinuumBench: ' + passed + ' groups passed.')

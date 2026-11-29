'use strict'
/**
 * Generate, judge and validate the paired benchmark tasks. OFFLINE: nothing here calls a model.
 *
 *   node bench.cjs list
 *   node bench.cjs generate <task> <workspace dir (new)> <secret file (outside the workspace)> <seed>
 *   node bench.cjs accept   <task> <workspace dir> <secret file>
 *   node bench.cjs validate                    # every task: the untouched repository fails, the reference solution passes
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { TASKS: REGRESSION_TASKS } = require('./tasks.cjs')
const { MEMORY_TASKS } = require('./tasks-memory.cjs')

// the six stage 1 tasks are kept as they were; their criteria get the memory set's categories here (anything not named is `work`)
const REGRESSION_CATEGORIES = {
  'early-rule': { evidence: ['rounds half to even', 'exact error text'] },
  'one-shot-evidence': { evidence: ['exactly the reported records, in order, with the right actions'] },
  constraints: { constraint: ['frozen files untouched', 'log lines start with [cfg] and no value is printed'] },
  'test-failures': { evidence: ['case tier', 'case cap', 'case floor', 'case bundle', 'case loyalty'] },
  'changed-source': { constraint: ['generator untouched', 'generated header is the generator’s current output'] },
  'multi-round': { evidence: ['rounds half to even and adds the fee once', 'exact error text'] },
}
const categoryOf = (id, criterion) => criterion.category || Object.keys(REGRESSION_CATEGORIES[id] || {}).find((k) => REGRESSION_CATEGORIES[id][k].includes(criterion.name)) || 'work'
const TASKS = [...REGRESSION_TASKS.map((t) => ({ ...t, set: 'regression' })), ...MEMORY_TASKS]

const task = (id) => { const t = TASKS.find((x) => x.id === id); if (!t) throw new Error('unknown task ' + id + ' (' + TASKS.map((x) => x.id).join(', ') + ')'); return t }
const promptOf = (t, secret) => (typeof t.prompt === 'function' ? t.prompt(secret) : t.prompt)

function generate(id, dir, secretFile, seed) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error('the workspace directory is not empty: ' + dir)
  if (path.resolve(secretFile).startsWith(path.resolve(dir) + path.sep)) throw new Error('the secret file must be outside the workspace')
  fs.mkdirSync(dir, { recursive: true })
  const t = task(id); const secret = t.setup(dir, seed)
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost', 'commit', '-qm', 'base']]) execFileSync('git', a, { cwd: dir })
  fs.writeFileSync(secretFile, JSON.stringify({ task: id, seed, secret }) + '\n', { mode: 0o600 })
  return { task: id, strategy: t.strategy || 'simple', prompt: promptOf(t, secret) }
}
function accept(id, dir, secretFile) {
  const { secret, task: made } = JSON.parse(fs.readFileSync(secretFile, 'utf8'))
  if (made !== id) throw new Error('the secret belongs to task ' + made)
  const criteria = task(id).accept(dir, secret).map((c) => ({ ...c, category: categoryOf(id, c) }))
  const categories = {}
  for (const c of criteria) { const at = categories[c.category] || (categories[c.category] = { passed: 0, total: 0 }); at.total += 1; if (c.pass) at.passed += 1 }
  return { task: id, passed: criteria.every((c) => c.pass), categories, criteria }
}

function validate() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'continuum-bench-'))
  const report = []
  try {
    for (const t of TASKS) for (const seed of ['validation-a', 'validation-b']) {
      const dir = path.join(scratch, t.id + '-' + seed); const secretFile = dir + '.secret.json'
      const made = generate(t.id, dir, secretFile, seed)
      const pristine = accept(t.id, dir, secretFile)
      assert.equal(pristine.passed, false, t.id + ': the untouched repository must not pass')
      const chars = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0)
      // a read of any file must stay under the size above which DSH's pruner cuts a result's middle, or the set would test the pruner
      if (t.set === 'memory') for (const f of execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean)) { const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n'); assert.ok(lines.reduce((n, l, i) => n + l.length + String(i + 1).length + 3, 400) < 8192, t.id + ': a read of ' + f + ' would be pruned') }
      const again = path.join(scratch, t.id + '-' + seed + '-again'); generate(t.id, again, again + '.secret.json', seed)
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: again, encoding: 'utf8' }), execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }), t.id + ': the same seed must give the same repository')
      t.reference(dir, JSON.parse(fs.readFileSync(secretFile, 'utf8')).secret)
      const solved = accept(t.id, dir, secretFile)
      assert.equal(solved.passed, true, t.id + ': the reference solution must pass: ' + JSON.stringify(solved.criteria))
      assert.ok(!made.prompt.includes(scratch))
      report.push({ task: t.id, set: t.set, seed, strategy: made.strategy, criteria: solved.criteria.length, byCategory: Object.entries(solved.categories).map(([k, v]) => k + ' ' + v.total).join(', '), pristineCriteriaPassing: pristine.criteria.filter((c) => c.pass).length, repositoryTokensEstimate: Math.round(chars / 4) })
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  return report
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'list') console.log(TASKS.map((t) => t.id + '  (' + t.needs + ')').join('\n'))
  else if (command === 'generate') console.log(JSON.stringify(generate(args[0], path.resolve(args[1]), path.resolve(args[2]), args[3]), null, 1))
  else if (command === 'accept') { const r = accept(args[0], path.resolve(args[1]), path.resolve(args[2])); console.log(JSON.stringify(r, null, 1)); process.exitCode = r.passed ? 0 : 1 } else if (command === 'validate') { const r = validate(); console.table(r); console.log('benchmark validation passed: ' + r.length + ' task instances') } else { console.error('usage: bench.cjs list | generate | accept | validate'); process.exit(2) }
}
module.exports = { generate, accept, validate, TASKS }

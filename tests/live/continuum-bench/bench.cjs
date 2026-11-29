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
const { TASKS } = require('./tasks.cjs')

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
  const criteria = task(id).accept(dir, secret)
  return { task: id, passed: criteria.every((c) => c.pass), criteria }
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
      t.reference(dir, JSON.parse(fs.readFileSync(secretFile, 'utf8')).secret)
      const solved = accept(t.id, dir, secretFile)
      assert.equal(solved.passed, true, t.id + ': the reference solution must pass: ' + JSON.stringify(solved.criteria))
      assert.ok(!made.prompt.includes(scratch))
      report.push({ task: t.id, seed, strategy: made.strategy, criteria: solved.criteria.length, pristineCriteriaPassing: pristine.criteria.filter((c) => c.pass).length, repositoryTokensEstimate: Math.round(chars / 4) })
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
module.exports = { generate, accept, validate }

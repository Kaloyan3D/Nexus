'use strict'
/**
 * The frozen state of the V3.1 follow-up: the harness, the decision rules, the plan, the product code under test, and for every task and
 * seed the exact repository the worker will see. A run is only comparable if `verify` passes.
 *
 *   node freeze.cjs verify | write
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const HERE = __dirname
const ROOT = path.join(HERE, '..', '..', '..')
const MANIFEST = path.join(HERE, 'freeze.json')
const BENCH = ['tasks.cjs', 'tasks-memory.cjs', 'bench.cjs', 'run-task.mjs', 'continuity.cjs', 'egress-guard.cjs', 'score.cjs', 'freeze.cjs', 'campaign-v31.sh', 'plan-v31.json'].map((f) => 'tests/live/continuum-bench/' + f)
const PRODUCT = ['config/nexus/continuum-pages.cjs', 'config/nexus/continuum-records.cjs', 'config/nexus/continuum-settings.cjs', 'config/nexus/nova-continuum.cjs', 'config/nexus/nova-simple.cjs', 'config/nexus/dev/nova-dev-composition.cjs', 'config/Nova-ContinuumPlane.cjs', 'config/Nova-ContinuumPrunerGuard.cjs', 'scripts/Build-NexusHomePatch.cjs']

const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex')
/** The git tree and the prompt of the repository a seed produces: what the worker sees, and nothing machine-specific. */
function repositories(plan) {
  const bench = require('./bench.cjs')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'continuum-freeze-'))
  try {
    return Object.fromEntries(plan.instances.map(({ task, seed }) => {
      const dir = path.join(scratch, seed); const made = bench.generate(task, dir, dir + '.secret.json', seed)
      return [seed, { task, strategy: made.strategy, tree: execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).trim(), promptSha256: crypto.createHash('sha256').update(made.prompt).digest('hex') }]
    }))
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
}
function current() {
  const plan = JSON.parse(fs.readFileSync(path.join(HERE, 'plan-v31.json'), 'utf8'))
  return { schema: 'nexus.continuum-freeze/1', files: Object.fromEntries([...BENCH, ...PRODUCT].map((f) => [f, digest(f)])), repositories: repositories(plan) }
}
/** The names of what differs from the manifest; empty when frozen. */
function verify() {
  const then = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); const now = current()
  const differs = []
  for (const part of ['files', 'repositories']) for (const key of new Set([...Object.keys(then[part]), ...Object.keys(now[part])])) if (JSON.stringify(then[part][key]) !== JSON.stringify(now[part][key])) differs.push(part + ': ' + key)
  return differs
}

module.exports = { current, verify, MANIFEST }
if (require.main === module) {
  if (process.argv[2] === 'write') { fs.writeFileSync(MANIFEST, JSON.stringify(current(), null, 2) + '\n'); console.log('frozen') } else if (process.argv[2] === 'verify') { const d = verify(); console.log(d.length ? 'CHANGED since the freeze:\n' + d.join('\n') : 'frozen state verified'); process.exitCode = d.length ? 1 : 0 } else { console.error('usage: freeze.cjs verify | write'); process.exitCode = 2 }
}

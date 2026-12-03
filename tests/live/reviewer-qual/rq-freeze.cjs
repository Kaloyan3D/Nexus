'use strict'
/**
 * The frozen state of the reviewer qualification: the harness, the plan, the product code on the review path, and the inputs (each candidate's
 * and baseline's digest). rq-run.cjs refuses unless it verifies.   node rq-freeze.cjs verify|write <inputs dir>
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const HERE = __dirname
const ROOT = path.join(HERE, '..', '..', '..')
const MANIFEST = path.join(HERE, 'rq-freeze.json')
const HARNESS = ['rq-plan.json', 'rq-run.cjs', 'rq-inputs.cjs', 'rq-controls.cjs', 'rq-freeze.cjs', 'rq-judge.cjs', 'egress-guard-usage.cjs', 'campaign-rq.sh'].map((f) => 'tests/live/reviewer-qual/' + f)
const PRODUCT = ['config/nexus/review.cjs', 'config/nexus/review-context.cjs', 'config/nexus/nova-foundation.cjs', 'config/nexus/dsh-model-transport.cjs', 'config/nexus/model-call-adapter.cjs', 'config/nexus/snapshot.cjs', 'config/nexus/verification.cjs', 'config/nexus/admission.cjs', 'config/nexus/task-store.cjs', 'config/nexus/model-eligibility.cjs', 'config/nexus/model-roles.cjs', 'config/nexus/nova-models.json', 'config/nexus/dev/security-regression-pack.cjs', 'config/nexus/dev/nova-dev-composition.cjs', 'config/OpenCode-SessionHeader.cjs']
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const digest = (f) => (fs.existsSync(path.join(ROOT, f)) ? sha(fs.readFileSync(path.join(ROOT, f))) : 'missing')

function current(inputsDir) {
  const inputs = JSON.parse(fs.readFileSync(path.join(inputsDir, 'inputs.json'), 'utf8')).inputs
  return {
    schema: 'nexus.reviewer-qual-freeze/1',
    files: Object.fromEntries([...HARNESS, ...PRODUCT].map((f) => [f, digest(f)])),
    inputs: Object.fromEntries(inputs.map((i) => [i.id, { candidate: i.candidateDigest, baseline: i.baselineDigest, request: sha(i.request) }])),
  }
}
function verify(inputsDir) {
  const problems = []
  const comp = fs.readFileSync(path.join(ROOT, 'config/nexus/dev/nova-dev-composition.cjs'), 'utf8')
  if (!comp.includes("const SMOKE_CHECK = { kind: 'test', version: '1', argv: [process.execPath, 'test/smoke.test.js'], expect: { completionMarker: '^smoke ok$' } }")) problems.push('the composition\'s SMOKE_CHECK differs from the harness\'s')
  if (!fs.existsSync(MANIFEST)) return [...problems, 'no freeze manifest (rq-freeze.json)']
  const then = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); const now = current(inputsDir)
  for (const k of new Set([...Object.keys(then.files), ...Object.keys(now.files)])) if (then.files[k] !== now.files[k]) problems.push('files: ' + k)
  if (JSON.stringify(then.inputs) !== JSON.stringify(now.inputs)) problems.push('inputs (candidate, baseline or request)')
  // every materialized directory still has its digest
  const snapshots = require(path.join(ROOT, 'config/nexus/snapshot.cjs'))
  for (const [id, d] of Object.entries(then.inputs)) for (const k of ['candidate', 'baseline']) { let got; try { got = snapshots.workspaceDigest(path.join(inputsDir, id, k), { git: false }) } catch { got = 'unreadable' } if (got !== d[k]) problems.push('input ' + id + '/' + k + ' changed on disk') }
  return problems
}
module.exports = { current, verify, MANIFEST, HARNESS, PRODUCT }
if (require.main === module) {
  const [cmd, dir] = process.argv.slice(2)
  if (cmd === 'write') { fs.writeFileSync(MANIFEST, JSON.stringify(current(dir), null, 1) + '\n'); console.log('frozen') }
  else if (cmd === 'verify') { const p = verify(dir); console.log(p.length ? 'CHANGED since the freeze:\n' + p.join('\n') : 'frozen state verified'); process.exitCode = p.length ? 1 : 0 }
  else { console.error('usage: rq-freeze.cjs verify|write <inputs dir>'); process.exitCode = 2 }
}

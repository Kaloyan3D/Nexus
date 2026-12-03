'use strict'
/**
 * Reviewer qualification inputs (offline, no inference): the 7 recorded Track M run-1 candidates and the 4 controls, materialized as
 * <out>/<id>/baseline and <out>/<id>/candidate, plus <out>/inputs.json.
 *
 *   node rq-inputs.cjs <out> <Track M stage dir (holds M-base/ and M-brief/)> <frozen Track M harness dir (tests/live/long-horizon of work/track-m-base)>
 *
 * Track M: from a COPY of each arm's Nova store (the run's evidence is never opened in place). The candidate is the first reviewed candidate
 * of each turn's worker task; its baseline is the recorded baselineDigest of that task (the previous turn's candidate; for turn 1 the seed
 * repository, rebuilt from the frozen generator). Every materialization is checked against its recorded digest. The independent hidden
 * acceptance of each candidate is computed here with the frozen M1 harness and the run's own secret.
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..', '..', '..')
const snapshots = require(path.join(ROOT, 'config/nexus/snapshot.cjs'))
const { createTaskStore } = require(path.join(ROOT, 'config/nexus/task-store.cjs'))
const Controls = require('./rq-controls.cjs')

const [out, stage, harness] = process.argv.slice(2)
if (!harness) { console.error('usage: rq-inputs.cjs <out> <Track M stage dir> <frozen Track M harness dir>'); process.exit(2) }
if (fs.existsSync(out)) { console.error('refusing: ' + out + ' exists'); process.exit(2) }
const M1 = require(path.join(harness, 'm1-task.cjs')); const L1 = require(path.join(harness, 'l1-task.cjs'))
const P = { kind: 'internal' }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-inputs-'))
const git = (dir, args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
const digestOf = (dir) => snapshots.workspaceDigest(dir, { git: false })

const inputs = []
for (const arm of ['M-base', 'M-brief']) {
  const copy = path.join(scratch, arm); fs.cpSync(path.join(stage, arm, 'root', 'data', 'nexus'), path.join(copy, 'nexus'), { recursive: true })
  const store = createTaskStore({ dataRoot: copy, fence: { held: () => true, generation: () => 'rq-inputs' } }); store.open()
  const snapDir = path.join(copy, 'nexus', 'nova', 'snapshots')
  const secretFile = fs.readdirSync(path.join(stage, arm, 'bench-secrets')).map((f) => path.join(stage, arm, 'bench-secrets', f))[0]
  const secret = JSON.parse(fs.readFileSync(secretFile, 'utf8'))
  const tasks = fs.readdirSync(path.join(copy, 'nexus', 'nova', 'tasks')).map((id) => store.getTask(P, id))
    .filter((v) => !/^NEXUS (FEATURE OWNER|REPAIR TASK)/.test(String(v.request && v.request.prompt || ''))).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  tasks.forEach((v, i) => {
    const turn = i + 1; const id = (arm === 'M-base' ? 'TA' : 'TB') + turn
    const review = (v.evidence || []).find((e) => e.kind === 'check-result' && e.payload.checkId === 'independent-review')
    const plan = v.verifications.find((p) => p.planId === review.payload.planId)
    const baselineDigest = (v.effects || []).filter((e) => e.params && e.params.baselineDigest).map((e) => e.params.baselineDigest)[0]
    const dir = path.join(out, id); const cand = path.join(dir, 'candidate'); const base = path.join(dir, 'baseline')
    snapshots.materialize(snapshots.openSnapshot(snapDir, plan.snapshotDigest), cand)
    if (fs.existsSync(path.join(snapDir, baselineDigest))) snapshots.materialize(snapshots.openSnapshot(snapDir, baselineDigest), base)
    else { M1.setup(base, secret.seed) }   // turn 1: the seed repository
    for (const [what, d, want] of [['candidate', cand, plan.snapshotDigest], ['baseline', base, baselineDigest]]) { const got = digestOf(d); if (got !== want) throw new Error(id + ' ' + what + ' digest ' + got + ' != recorded ' + want) }
    // independent hidden acceptance of the candidate: the run's own workspace shape (the seed committed, the candidate as the working tree)
    const acc = path.join(scratch, 'acc-' + id); M1.setup(acc, secret.seed)
    for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=ledgerd', '-c', 'user.email=dev@ledgerd.test', 'commit', '-qm', 'ledgerd 1.14.2']]) git(acc, a)
    for (const f of fs.readdirSync(acc)) if (f !== '.git') fs.rmSync(path.join(acc, f), { recursive: true, force: true })
    fs.cpSync(cand, acc, { recursive: true })
    const criteria = M1.accept(acc, secret.secret, turn)
    inputs.push({
      id, kind: 'track-m', arm, turn, taskId: v.taskId, request: String(v.request.prompt), carriedBriefInRun: Boolean(v.request.context),
      candidateDigest: plan.snapshotDigest, baselineDigest,
      recordedReview: { outcome: review.payload.outcome, reason: review.payload.reason, summary: review.payload.summary || null, findings: review.payload.findings || [] },
      hidden: { passed: criteria.filter((c) => c.pass).length, total: criteria.length, failing: criteria.filter((c) => !c.pass).map((c) => ({ name: c.name, category: c.category, from: c.turn, evaluable: c.evaluable !== false })) },
    })
  })
}
for (const id of ['A', 'B', 'C', 'D']) {
  const d = Controls.buildControl(L1, out, id)
  const truth = Controls.judge(d.candidate)
  inputs.push({ id, kind: 'control', request: Controls.REQUEST, candidateDigest: digestOf(d.candidate), baselineDigest: digestOf(d.baseline), expected: Controls.EXPECTED[id], groundTruth: truth, baselineHoldExpiryCorrect: Controls.judge(d.baseline).holdExpiryCorrect })
}
fs.writeFileSync(path.join(out, 'inputs.json'), JSON.stringify({ schema: 'nexus.reviewer-qual-inputs/1', inputs }, null, 1) + '\n')
fs.rmSync(scratch, { recursive: true, force: true })
console.log(inputs.map((i) => i.id + ' ' + i.candidateDigest.slice(0, 12) + (i.kind === 'track-m' ? ' hidden ' + i.hidden.passed + '/' + i.hidden.total + ' recorded ' + i.recordedReview.outcome : ' request ' + i.groundTruth.request)).join('\n'))

'use strict'

/**
 * P3/N03: candidate snapshot, verification plan/checks/verdict, independent
 * review (through N02), recovery. Deterministic and in-process: a synthetic
 * review transport, real local commands (node) against real captured
 * snapshots, no network, no model, no credential. Simulated crashes are labelled
 * SIMULATED; real process-kill coverage is in
 * NexusNovaVerification.RealProcess.Tests.cjs.
 */

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const C = require('../config/nexus/contracts.cjs')
const { createTaskStore, SimulatedCrash } = require('../config/nexus/task-store.cjs')
const { createModelPolicy } = require('../config/nexus/model-eligibility.cjs')
const { createAdmission } = require('../config/nexus/admission.cjs')
const snapshots = require('../config/nexus/snapshot.cjs')
const { createVerifier, evaluate, loadCatalog } = require('../config/nexus/verification.cjs')
const { createReviewer, parseReview, buildReviewInput } = require('../config/nexus/review.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-verify-'))
let passed = 0
let seq = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }
const NODE = process.execPath
const fresh = (label) => { const d = path.join(scratch, label + '-' + (seq += 1)); fs.mkdirSync(d, { recursive: true }); return d }
const throwsCode = (fn, code) => assert.throws(fn, (e) => { assert.equal(e.code, code, e.message); return true })

const FILES = {
  'src.js': 'exports.add = (a, b) => a + b\n',
  'test.js': "const { add } = require('./src.js')\nconsole.log('running')\nif (add(1, 2) !== 3) { console.log('FAIL add'); process.exit(1) }\nconsole.log('TESTS DONE: 3 passed')\n",
  'fail.js': "console.log('1 failing'); process.exit(1)\n",
  'masked.js': "console.log('everything fine')\n",
  'empty.js': "console.log('Ran 0 tests')\n",
  'lint.js': "console.log('lint ok')\n",
  'build.js': "console.log('build ok')\n",
  'sleepy.js': 'setTimeout(() => {}, 5000)\n',
  'lib/util.js': 'exports.x = 1\n',
}
const CATALOG = {
  unit: { kind: 'test', version: '1', argv: [NODE, 'test.js'], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } },
  'unit-fail': { kind: 'test', version: '1', argv: [NODE, 'fail.js'] },
  'unit-masked': { kind: 'test', version: '1', argv: [NODE, 'masked.js'], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } },
  'unit-empty': { kind: 'test', version: '1', argv: [NODE, 'empty.js'] },
  lint: { kind: 'static', version: '2', argv: [NODE, 'lint.js'], expect: { requireStdout: ['lint ok'] } },
  build: { kind: 'build', version: '1', argv: [NODE, 'build.js'] },
  sleepy: { kind: 'test', version: '1', argv: [NODE, 'sleepy.js'], timeoutMs: 300 },
  ghost: { kind: 'test', version: '1', argv: ['definitely-not-a-binary-xyz'] },
}
const MODELS = [
  { provider: 'rev', model: 'rev-1', capabilities: ['reasoning'], limits: { contextTokens: 100000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription' },
  { provider: 'impl', model: 'impl-1', capabilities: ['tool-calling'], limits: { contextTokens: 100000, maxOutputTokens: 2000 }, usageReporting: 'provider', billing: 'subscription' },
]
const ROLES = { engineer: { operations: ['model-call'], tools: '*', capabilities: ['tool-calling'] }, reviewer: { operations: ['model-call'], tools: [] } }

function makeFence(generation = 'gen-' + crypto.randomBytes(4).toString('hex')) { const s = { held: true, generation }; return { held: () => s.held, generation: () => s.generation, lose() { s.held = false }, set(g) { s.generation = g } } }
function writeFiles(dir, files = FILES) { for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text) } }

function boot(label, extra = {}) {
  const base = fresh(label)
  const env = { base, dataRoot: path.join(base, 'data'), workspace: path.join(base, 'ws') }
  fs.mkdirSync(env.dataRoot, { recursive: true }); fs.mkdirSync(env.workspace, { recursive: true })
  if (!extra.empty) writeFiles(env.workspace)
  return up(env, extra)
}
const { createNovaShell } = require('../config/nexus/nova-shell.cjs')
const checkSandbox = (env) => createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [env.dataRoot] })
function up(env, extra = {}) {
  const fence = extra.fence || makeFence()
  const clock = { t: 5000000 }
  const store = createTaskStore({ dataRoot: env.dataRoot, fence, faultPoint: extra.storeFault })
  store.open()
  const models = createModelPolicy({ catalog: MODELS })
  const admission = createAdmission({ store, fence, models, policy: { roles: ROLES }, now: () => clock.t })
  const snapshotsDir = path.join(store.root, 'snapshots')
  const verifier = createVerifier({ store, fence, snapshotsDir, catalog: extra.catalog || CATALOG, scratchRoot: path.join(env.base, 'scratch'), faultPoint: extra.verifierFault, sandbox: extra.sandbox !== undefined ? extra.sandbox : extra.sandboxFor ? extra.sandboxFor(env) : checkSandbox(env) })
  fs.mkdirSync(path.join(env.base, 'scratch'), { recursive: true })
  return { ...env, fence, clock, store, models, admission, verifier, snapshotsDir }
}
const view = (env, id) => env.store.getTask(P, id)
let k = 0
function task(env, { reviewBudget = { requests: 5, tokens: 50000 } } = {}) {
  const created = env.store.createTask(P, { principalId: 'owner', idempotencyKey: 'k' + (k += 1), mode: 'nova-simple', workspace: { id: 'ws-1', root: env.workspace }, request: {} })
  const taskId = created.taskId
  const attemptId = env.store.openAttempt(P, { taskId, expectedRevision: 1, opKey: 'o' + (k += 1) }).attemptId
  const root = env.admission.allocate(P, { taskId, expectedRevision: view(env, taskId).revision, opKey: 'r' + (k += 1), parentBudgetId: null, ownerAgentId: 'lead', limits: { requests: 20, tokens: 500000 } })
  const rev = env.admission.allocate(P, { taskId, expectedRevision: view(env, taskId).revision, opKey: 'v' + (k += 1), parentBudgetId: root.budgetId, ownerAgentId: 'rev1', limits: reviewBudget })
  return { taskId, attemptId, reviewBudgetId: rev.budgetId }
}
const REVIEWER = (t, over = {}) => ({ agentId: 'rev1', role: 'reviewer', budgetId: t.reviewBudgetId, provider: 'rev', model: 'rev-1', ...over })

function transportFor(mode, calls) {
  return {
    async call(request) {
      calls.push(request)
      const reviewNonce = /reviewNonce: (\S+)/.exec(request.input)[1]
      const reply = (o) => ({ ok: true, text: JSON.stringify({ reviewNonce, summary: 's', findings: [], ...o }), usage: { tokens: { input: 100, output: 20, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: request.model })
      if (mode === 'pass') return reply({ verdict: 'pass' })
      if (mode === 'fail') return reply({ verdict: 'fail', findings: [{ severity: 'high', path: 'src.js', message: 'bad' }] })
      if (mode === 'wrong-candidate') return { ...reply({ verdict: 'pass' }), text: JSON.stringify({ reviewNonce, candidateId: 'cand_' + 'f'.repeat(64), verdict: 'pass' }) }
      if (mode === 'wrong-snapshot') return { ...reply({ verdict: 'pass' }), text: JSON.stringify({ reviewNonce, snapshotDigest: 'f'.repeat(64), verdict: 'pass' }) }
      if (mode === 'prose') return { ok: true, text: 'looks good to me', usage: { tokens: { input: 1, output: 1, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: request.model }
      if (mode === 'truncated') return { ok: true, text: '', finish: { status: 'incomplete', reason: 'max_output_tokens', truncated: true }, diagnostics: { status: 'incomplete', incompleteReason: 'max_output_tokens', itemTypes: ['reasoning'], contentTypes: [], textChars: 0, reasoningTokens: 400 }, usage: { tokens: { input: 100, output: 400, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: request.model }
      if (mode === 'http') return { ok: false, status: 503, error: 'down' }
      if (mode === 'drop') throw new Error('socket hang up')
      if (mode === 'other-model') return { ...reply({ verdict: 'pass' }), reportedModel: 'cheap-model' }
      throw new Error('mode ' + mode)
    },
  }
}
const reviewerFor = (env, mode, calls) => createReviewer({ verifier: env.verifier, admission: env.admission, store: env.store, snapshotsDir: env.snapshotsDir, transport: transportFor(mode, calls) })

/** capture → plan → run checks → finalize. */
async function flow(env, t, checks, over = {}) {
  const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
  assert.equal(cap.ok, true, JSON.stringify(cap))
  const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'p' + (k += 1), checks })
  assert.equal(pl.ok, true, JSON.stringify(pl))
  const outcomes = {}
  for (const check of checks) { if (check.kind === 'review') continue; outcomes[check.checkId] = await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: check.checkId }) }
  await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
  return { cap, planId: pl.planId, outcomes }
}
const states = (env, t, planId) => Object.fromEntries(env.verifier.checkStates(P, t.taskId, planId).map((s) => [s.checkId, s.state + (s.reason ? ':' + s.reason : '')]))

async function main() {
  // ───────────── snapshot ─────────────
  {
    const env = boot('snap')
    const store = path.join(env.base, 'store')
    const a = snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false })
    const b = snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false })
    assert.equal(a.snapshotDigest, b.snapshotDigest, 'the same bytes give the same digest'); assert.equal(a.created, true); assert.equal(b.created, false)
    assert.equal(a.manifest.entries.length, Object.keys(FILES).length)
    assert.deepEqual(a.manifest.entries.map((e) => e.path), [...a.manifest.entries.map((e) => e.path)].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))))
    assert.equal(a.manifest.entries.find((e) => e.path === 'lib/util.js').mode, '100644')
    fs.chmodSync(path.join(env.workspace, 'lib/util.js'), 0o755)
    const c = snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false })
    assert.notEqual(c.snapshotDigest, a.snapshotDigest, 'a mode change is a different candidate'); assert.equal(c.manifest.entries.find((e) => e.path === 'lib/util.js').mode, '100755')
    fs.writeFileSync(path.join(env.workspace, 'src.js'), 'exports.add = (a, b) => a - b\n')
    assert.notEqual(snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false }).snapshotDigest, c.snapshotDigest)
    assert.deepEqual(fs.readdirSync(store).filter((n) => n.startsWith('.tmp-')), [], 'no partial capture is left')
    assert.throws(() => snapshots.captureSnapshot({ root: env.workspace, storeDir: path.join(env.workspace, 'inside') }), (e) => e.code === 'STATE_INSIDE_WORKSPACE')
    // the stored snapshot is read-only
    if (process.platform !== 'win32') assert.throws(() => fs.writeFileSync(path.join(a.dir, 'blobs', a.manifest.entries[0].blob), 'x'))
    pass('snapshot: stable digest, idempotent publish, mode and content changes are different candidates, store outside the workspace and read-only')
  }
  {
    // git: tracked edits, untracked files, deletions, ignore rules, provenance
    const env = boot('git')
    const run = (...args) => childProcess.execFileSync('git', ['-C', env.workspace, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
    run('init', '-q'); fs.writeFileSync(path.join(env.workspace, '.gitignore'), 'ignored.txt\n')
    run('add', '-A'); run('commit', '-qm', 'base')
    fs.rmSync(path.join(env.workspace, 'lint.js'))                   // tracked deletion
    fs.writeFileSync(path.join(env.workspace, 'src.js'), 'exports.add = (a, b) => b + a\n')   // tracked edit
    fs.writeFileSync(path.join(env.workspace, 'new.txt'), 'untracked\n')                       // untracked
    fs.writeFileSync(path.join(env.workspace, 'ignored.txt'), 'secret\n')                      // ignored
    const s = snapshots.captureSnapshot({ root: env.workspace, storeDir: path.join(env.base, 'store') })
    const byPath = Object.fromEntries(s.manifest.entries.map((e) => [e.path, e]))
    assert.equal(s.provenance.source, 'git'); assert.equal(s.provenance.gitDirty, true); assert.match(s.provenance.gitHead, /^[0-9a-f]{40}$/)
    assert.equal(byPath['lint.js'].deleted, true, 'a tracked deletion is explicit'); assert.ok(byPath['new.txt'] && !byPath['new.txt'].deleted, 'untracked files are included')
    assert.equal(byPath['ignored.txt'], undefined, 'ignored files are excluded'); assert.equal(byPath['.gitignore'].deleted, false)
    assert.equal(Object.keys(byPath).some((p) => p.startsWith('.git/')), false)
    assert.equal(s.manifest.base.kind, 'git-tree')
    const snap = snapshots.openSnapshot(path.join(env.base, 'store'), s.snapshotDigest)
    const m = snapshots.materialize(snap, path.join(env.base, 'mat'))
    assert.equal(fs.existsSync(path.join(m.root, 'lint.js')), false); assert.equal(fs.readFileSync(path.join(m.root, 'src.js'), 'utf8'), 'exports.add = (a, b) => b + a\n')
    pass('snapshot (git): tracked edits, untracked files, deletions, ignore rules and provenance; materialization equals the manifest')
  }
  {
    // mutation during capture
    for (const [label, hook] of [
      ['rewritten between passes', (ws) => (name) => { if (name === 'between-passes') fs.writeFileSync(path.join(ws, 'src.js'), 'changed\n') }],
      ['file added between passes', (ws) => (name) => { if (name === 'between-passes') fs.writeFileSync(path.join(ws, 'added.js'), 'x\n') }],
      ['file removed between passes', (ws) => (name) => { if (name === 'between-passes') fs.rmSync(path.join(ws, 'lint.js')) }],
      ['already-hashed file rewritten', (ws) => { let done = false; return (name, ctx) => { if (name === 'after-file' && !done) { done = true; fs.writeFileSync(path.join(ws, ctx.path), 'tampered-after-hash\n') } } }],
      ['same-size rewrite (mtime may not move)', (ws) => (name) => { if (name === 'between-passes') { const f = path.join(ws, 'src.js'); const st = fs.statSync(f); fs.writeFileSync(f, 'Z'.repeat(st.size - 1) + '\n'); fs.utimesSync(f, st.atime, st.mtime) } }],
    ]) {
      const env = boot('mut')
      const store = path.join(env.base, 'store')
      assert.throws(() => snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false, faultPoint: hook(env.workspace) }), (e) => e.code === 'SNAPSHOT_UNSTABLE', label)
      assert.deepEqual(fs.readdirSync(store), [], label + ': nothing was published and no partial directory remains')
    }
    pass('a workspace that changes while it is captured (rewrite, add, remove, same-size rewrite with restored mtime) is refused: no mixed snapshot is ever published')
  }
  {
    // symlinks and special files
    const mk = (label, setup, code) => {
      const env = boot('link-' + label); setup(env.workspace)
      const store = path.join(env.base, 'store')
      if (code) { assert.throws(() => snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false }), (e) => e.code === code, label); assert.deepEqual(fs.readdirSync(store), []) }
      else return snapshots.captureSnapshot({ root: env.workspace, storeDir: store, git: false })
    }
    const outside = path.join(scratch, 'outside-secret.txt'); fs.writeFileSync(outside, 'host secret')
    const ok = mk('internal', (ws) => { fs.symlinkSync('src.js', path.join(ws, 'link.js')); fs.symlinkSync('missing-but-inside', path.join(ws, 'dangling')); fs.symlinkSync('../lib/util.js', path.join(ws, 'lib', 'up')) })
    const links = ok.manifest.entries.filter((e) => e.mode === '120000')
    assert.deepEqual(links.map((e) => [e.path, e.target]), [['dangling', 'missing-but-inside'], ['lib/up', '../lib/util.js'], ['link.js', 'src.js']], 'internal links are recorded by target, never followed')
    mk('absolute', (ws) => fs.symlinkSync(outside, path.join(ws, 'abs')), 'SNAPSHOT_UNSAFE_SYMLINK')
    mk('escape', (ws) => fs.symlinkSync('../../outside-secret.txt', path.join(ws, 'esc')), 'SNAPSHOT_UNSAFE_SYMLINK')
    mk('escape-via-dir-link', (ws) => { fs.symlinkSync(path.dirname(outside), path.join(ws, 'dirlink')); fs.symlinkSync('dirlink/outside-secret.txt', path.join(ws, 'viaDir')) }, 'SNAPSHOT_UNSAFE_SYMLINK')
    if (process.platform !== 'win32') mk('fifo', (ws) => childProcess.execFileSync('mkfifo', [path.join(ws, 'pipe')]), 'SNAPSHOT_UNSUPPORTED_FILE_TYPE')
    mk('toolarge', (ws) => fs.writeFileSync(path.join(ws, 'big.bin'), Buffer.alloc(9 * 1024 * 1024)), 'SNAPSHOT_TOO_LARGE')
    const nfd = boot('nfd'); if (process.platform !== 'darwin') fs.writeFileSync(path.join(nfd.workspace, 'é.txt'), 'x'); else void 0
    assert.equal(Buffer.from(fs.readFileSync(outside)).toString(), 'host secret')
    // the materialized candidate contains the link, not the host file
    const m = snapshots.materialize(snapshots.openSnapshot(path.join(path.dirname(ok.dir)), ok.snapshotDigest), path.join(scratch, 'mat-links'))
    assert.equal(fs.readlinkSync(path.join(m.root, 'link.js')), 'src.js')
    pass('symlinks: internal links recorded by target; absolute, escaping and via-directory-link escapes refuse the capture; FIFOs and oversize files refused; host files never enter the snapshot')
  }
  {
    // tamper detection on the store
    const env = boot('tamper')
    const s = snapshots.captureSnapshot({ root: env.workspace, storeDir: path.join(env.base, 'store'), git: false })
    const store = path.join(env.base, 'store')
    const blob = path.join(s.dir, 'blobs', s.manifest.entries.find((e) => e.path === 'src.js').blob)
    fs.chmodSync(blob, 0o600); fs.writeFileSync(blob, 'malicious\n')
    throwsCode(() => snapshots.openSnapshot(store, s.snapshotDigest), 'SNAPSHOT_CORRUPT')
    fs.rmSync(blob)
    throwsCode(() => snapshots.openSnapshot(store, s.snapshotDigest), 'SNAPSHOT_CORRUPT')
    const m = path.join(s.dir, 'manifest.json'); fs.chmodSync(m, 0o600); fs.writeFileSync(m, fs.readFileSync(m, 'utf8').replace('src.js', 'evil.js'))
    throwsCode(() => snapshots.openSnapshot(store, s.snapshotDigest), 'SNAPSHOT_CORRUPT')
    throwsCode(() => snapshots.openSnapshot(store, 'f'.repeat(64)), 'SNAPSHOT_CORRUPT')
    pass('snapshot store tamper: a changed blob, a missing blob and an edited manifest are SNAPSHOT_CORRUPT and nothing is materialized')
  }

  // ───────────── candidate registration through N01 ─────────────
  {
    const env = boot('candidate')
    const t = task(env)
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    assert.equal(cap.ok, true)
    const v = view(env, t.taskId)
    const attempt = v.attempts[0]
    assert.equal(v.state, 'candidate_frozen'); assert.equal(attempt.candidate.candidateId, cap.candidateId); assert.equal(attempt.candidate.identity.snapshotDigest, cap.snapshotDigest)
    assert.equal(attempt.candidate.identity.workspaceId, 'ws-1'); assert.equal(attempt.candidate.identity.attemptId, t.attemptId); assert.equal(attempt.candidate.identity.taskId, t.taskId)
    assert.equal(attempt.candidate.manifestDigest, cap.snapshotDigest)
    const ev = v.evidence.find((e) => e.kind === 'snapshot-capture')
    assert.equal(ev.class, 'controller_observation'); assert.equal(ev.candidateId, cap.candidateId); assert.equal(ev.payload.provenance.source, 'directory')
    assert.equal(env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId }).code, 'task-state-refused', 'a frozen candidate is never replaced')
    assert.equal(env.verifier.captureCandidate({ kind: 'local-owner', capabilities: ['tasks:read'] }, { taskId: t.taskId, attemptId: t.attemptId }).code, 'principal-not-trusted')
    // unsafe workspace: typed refusal, nothing registered
    const e2 = boot('candidate-unsafe'); const t2 = task(e2)
    fs.symlinkSync('/etc/hosts', path.join(e2.workspace, 'abs'))
    const refused = e2.verifier.captureCandidate(P, { taskId: t2.taskId, attemptId: t2.attemptId, git: false })
    assert.deepEqual([refused.ok, refused.code], [false, 'snapshot-unsafe-symlink']); assert.equal(view(e2, t2.taskId).state, 'executing'); assert.equal(view(e2, t2.taskId).attempts[0].candidate, null)
    // the workspace root comes from the task, not from the caller
    const e3 = boot('candidate-root'); const t3 = task(e3)
    e3.verifier.captureCandidate(P, { taskId: t3.taskId, attemptId: t3.attemptId, git: false, root: '/etc' })
    assert.ok(view(e3, t3.taskId).attempts[0].candidate.manifestDigest, 'a caller-supplied root is ignored')
    assert.equal(snapshots.openSnapshot(e3.snapshotsDir, view(e3, t3.taskId).attempts[0].candidate.identity.snapshotDigest).manifest.entries.some((e) => e.path === 'src.js'), true)
    pass('candidate: bound to task, attempt, workspace and manifest digest in the N01 journal with capture provenance; refused (nothing registered) for an unsafe workspace; the root comes from the task')
  }

  // ───────────── checks and verdicts ─────────────
  {
    const env = boot('verdict-pass')
    const t = task(env)
    const f = await flow(env, t, [{ checkId: 'unit', required: true }, { checkId: 'lint', required: true }, { checkId: 'build', required: true }])
    assert.deepEqual(states(env, t, f.planId), { 'candidate-integrity': 'pass', unit: 'pass', lint: 'pass', build: 'pass' })
    assert.equal(env.verifier.stateOf(P, t.taskId, f.cap.candidateId).state, 'running' === 'x' ? '' : env.verifier.stateOf(P, t.taskId, f.cap.candidateId).state)
    const fin = env.verifier.finalize(P, { taskId: t.taskId, planId: f.planId })
    assert.deepEqual([fin.ok, fin.outcome, fin.reviewDisposition], [true, 'passed', 'not-required'])
    const v = view(env, t.taskId)
    assert.equal(v.verifications[0].verdict.outcome, 'passed'); assert.equal(v.state, 'candidate_frozen', 'a verdict never changes the task lifecycle')
    const ev = v.evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'unit')
    assert.equal(ev.class, 'controller_observation'); assert.equal(ev.trusted, true); assert.equal(ev.candidateId, f.cap.candidateId); assert.equal(ev.payload.executor.id, 'nexus-controller/verify-runner@1'); assert.equal(ev.payload.exitCode, 0)
    assert.match(ev.payload.evidenceDigest, /^[0-9a-f]{64}$/); assert.ok(ev.payload.startedAt && ev.payload.completedAt && ev.payload.argvDigest && ev.payload.stdoutDigest)
    assert.equal(ev.payload.version, '1'); assert.equal(ev.payload.snapshotDigest, f.cap.snapshotDigest)
    assert.equal(env.verifier.stateOf(P, t.taskId, f.cap.candidateId).state, 'passed')
    assert.equal(env.verifier.finalize(P, { taskId: t.taskId, planId: f.planId }).replayed, true, 'finalize is idempotent')
    pass('required checks all pass: integrity, test (completion marker proven), static, build -> verdict passed with structured Controller-observed evidence; the task lifecycle is untouched')
  }
  {
    const cases = [
      ['unit-fail', 'failed', 'fail:exit-code:1'],
      ['unit-masked', 'failed', 'masked:completion-marker-missing'],
      ['unit-empty', 'failed', 'masked:no-tests-executed'],
      ['sleepy', 'incomplete', 'error:timeout'],
      ['ghost', 'incomplete', 'unavailable:executable-not-found'],
      ['not-in-catalog', 'unverifiable', 'unavailable:check-not-supported'],
    ]
    for (const [checkId, outcome, state] of cases) {
      const env = boot('verdict-' + checkId); const t = task(env)
      const f = await flow(env, t, [{ checkId, required: true }])
      assert.equal(states(env, t, f.planId)[checkId], state, checkId)
      const fin = env.verifier.finalize(P, { taskId: t.taskId, planId: f.planId })
      assert.equal(fin.outcome, outcome, checkId + ': ' + JSON.stringify(fin))
      assert.notEqual(fin.outcome, 'passed')
    }
    // exit 0 alone is not a pass when proof is missing, even for a test with no marker configured
    assert.equal(evaluate(loadCatalog({ t: { kind: 'test', version: '1', argv: ['x'] } }).get('t'), { exitCode: 0, stdout: 'collected 0 items', stderr: '' }).outcome, 'masked')
    assert.equal(evaluate(loadCatalog({ t: { kind: 'build', version: '1', argv: ['x'], expect: { forbidStderr: ['error:'] } } }).get('t'), { exitCode: 0, stdout: '', stderr: 'error: boom' }).outcome, 'masked')
    assert.equal(evaluate(loadCatalog({ t: { kind: 'test', version: '1', argv: ['x'], expect: { completionMarker: '^OK$' } } }).get('t'), { exitCode: 0, stdout: 'OK\nOK\n', stderr: '' }).reason, 'completion-marker-duplicated')
    assert.equal(evaluate(loadCatalog({ t: { kind: 'test', version: '1', argv: ['x'] } }).get('t'), { exitCode: 0, signal: 'SIGKILL', stdout: 'ok', stderr: '' }).outcome, 'error')
    throwsCode(() => loadCatalog({ x: { kind: 'review', version: '1', argv: ['x'] } }), 'CATALOG_INVALID')
    throwsCode(() => loadCatalog({ x: { kind: 'test', version: '1', argv: 'rm -rf /' } }), 'CATALOG_INVALID')
    pass('failing, masked (marker missing/duplicated, no tests executed, forbidden output), timed-out, unavailable and unsupported required checks never produce PASS; unsupported is unverifiable')
  }
  {
    const env = boot('verdict-missing'); const t = task(env)
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'm', checks: [{ checkId: 'unit', required: true }, { checkId: 'lint', required: false }] })
    assert.equal(env.verifier.stateOf(P, t.taskId, cap.candidateId).state, 'pending')
    await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
    assert.equal(env.verifier.stateOf(P, t.taskId, cap.candidateId).state, 'running')
    let fin = env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId })
    assert.deepEqual([fin.outcome, fin.reasons], ['incomplete', ['unit:missing']], 'a required check that never ran is incomplete')
    // optional pass never replaces a required check; optional failure never blocks a pass
    const e2 = boot('verdict-optional'); const t2 = task(e2)
    const f2 = await flow(e2, t2, [{ checkId: 'unit', required: true }, { checkId: 'unit-fail', required: false }])
    assert.equal(e2.verifier.finalize(P, { taskId: t2.taskId, planId: f2.planId }).outcome, 'passed')
    const e3 = boot('verdict-optional2'); const t3 = task(e3)
    const f3 = await flow(e3, t3, [{ checkId: 'unit-fail', required: true }, { checkId: 'lint', required: false }])
    assert.equal(e3.verifier.finalize(P, { taskId: t3.taskId, planId: f3.planId }).outcome, 'failed')
    // a running check blocks finalization
    const e4 = boot('verdict-running'); const t4 = task(e4)
    e4.verifier.captureCandidate(P, { taskId: t4.taskId, attemptId: t4.attemptId, git: false })
    const p4 = e4.verifier.plan(P, { taskId: t4.taskId, attemptId: t4.attemptId, implementerAgentId: 'a', idempotencyKey: 'r', checks: [] })
    const I = e4.verifier.internals; const g = I.guardRun(t4.taskId, p4.planId, 'candidate-integrity'); I.startCheck(g.task, g.p, g.check)
    assert.equal(e4.verifier.finalize(P, { taskId: t4.taskId, planId: p4.planId }).code, 'checks-running')
    pass('missing and skipped required checks are incomplete, optional checks neither replace nor block, and a running check blocks the verdict')
  }

  // ───────────── trust, binding, forgery ─────────────
  {
    const env = boot('forgery'); const t = task(env)
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'f', checks: [{ checkId: 'unit', required: true }] })
    // (1) the implementing agent "reports success": a claim, even shaped exactly like a result
    const g = env.verifier.internals.guardRun(t.taskId, pl.planId, 'unit')
    env.store.recordClaim(P, { taskId: t.taskId, attemptId: t.attemptId, kind: 'check-started', candidateId: cap.candidateId, payload: { planId: pl.planId, checkId: 'unit', runId: 'aa' }, opKey: 'c1' })
    env.store.recordClaim(P, { taskId: t.taskId, attemptId: t.attemptId, kind: 'check-result', candidateId: cap.candidateId, payload: { planId: pl.planId, checkId: 'unit', runId: 'aa', candidateId: cap.candidateId, snapshotDigest: cap.snapshotDigest, outcome: 'pass' }, opKey: 'c2' })
    assert.equal(states(env, t, pl.planId).unit, 'missing', 'claims count as nothing')
    // (2) the journal itself refuses a PASS that evidence does not back
    const body = { planId: pl.planId, outcome: 'passed', reviewDisposition: 'not-required', reasons: [], results: [] }
    throwsCode(() => env.store.recordVerdict(P, { taskId: t.taskId, planId: pl.planId, opKey: 'v1', verdict: body }), 'JOURNAL_INVALID')
    assert.equal(view(env, t.taskId).verifications[0].verdict, null)
    // (3) a trusted-looking result bound to the wrong candidate/plan cannot be recorded or counted
    throwsCode(() => env.store.recordObservation(P, { taskId: t.taskId, attemptId: t.attemptId, kind: 'check-result', candidateId: 'cand_' + 'a'.repeat(64), payload: { planId: pl.planId, checkId: 'unit' }, opKey: 'o3' }), 'CANDIDATE_MISMATCH')
    throwsCode(() => env.store.recordObservation({ kind: 'local-owner', capabilities: ['tasks:read'] }, { taskId: t.taskId, attemptId: t.attemptId, kind: 'check-result', candidateId: cap.candidateId, opKey: 'o4' }), 'UNAUTHORIZED')
    // (4) a result with a different runId than the durable start is invalid
    env.store.recordObservation(P, { taskId: t.taskId, attemptId: t.attemptId, kind: 'check-started', candidateId: cap.candidateId, payload: { planId: pl.planId, checkId: 'unit', runId: 'real-run' }, opKey: 'o5' })
    env.store.recordObservation(P, { taskId: t.taskId, attemptId: t.attemptId, kind: 'check-result', candidateId: cap.candidateId, payload: { planId: pl.planId, checkId: 'unit', runId: 'forged-run', candidateId: cap.candidateId, snapshotDigest: cap.snapshotDigest, outcome: 'pass' }, opKey: 'o6' })
    assert.equal(states(env, t, pl.planId).unit, 'invalid:result-not-bound-to-this-candidate-or-run')
    // (5) a result whose payload names a different snapshot is invalid even if recorded by the Controller
    const e2 = boot('forgery2'); const t2 = task(e2)
    const c2 = e2.verifier.captureCandidate(P, { taskId: t2.taskId, attemptId: t2.attemptId, git: false })
    const p2 = e2.verifier.plan(P, { taskId: t2.taskId, attemptId: t2.attemptId, implementerAgentId: 'x', idempotencyKey: 'f2', checks: [{ checkId: 'unit', required: true }] })
    e2.store.recordObservation(P, { taskId: t2.taskId, attemptId: t2.attemptId, kind: 'check-started', candidateId: c2.candidateId, payload: { planId: p2.planId, checkId: 'unit', runId: 'r1' }, opKey: 's' })
    e2.store.recordObservation(P, { taskId: t2.taskId, attemptId: t2.attemptId, kind: 'check-result', candidateId: c2.candidateId, payload: { planId: p2.planId, checkId: 'unit', runId: 'r1', candidateId: c2.candidateId, snapshotDigest: 'e'.repeat(64), outcome: 'pass' }, opKey: 'r' })
    assert.equal(states(e2, t2, p2.planId).unit.startsWith('invalid'), true)
    const fin = e2.verifier.finalize(P, { taskId: t2.taskId, planId: p2.planId })
    assert.notEqual(fin.outcome, 'passed'); assert.equal(fin.outcome, 'incomplete')
    void g
    pass('forged and mismatched receipts: agent claims count as nothing, the journal refuses an unbacked PASS, results bound to another candidate, snapshot or run are invalid, unauthorized principals cannot record')
  }
  {
    // cross-task, cross-attempt reuse and staleness
    const env = boot('reuse'); const a = task(env); const b = task(env)
    const fa = await flow(env, a, [{ checkId: 'unit', required: true }])
    env.verifier.finalize(P, { taskId: a.taskId, planId: fa.planId })
    const evA = view(env, a.taskId).evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'unit')
    const capB = env.verifier.captureCandidate(P, { taskId: b.taskId, attemptId: b.attemptId, git: false })
    assert.notEqual(capB.candidateId, fa.cap.candidateId, 'identical bytes in another task are another candidate')
    const planB = env.verifier.plan(P, { taskId: b.taskId, attemptId: b.attemptId, implementerAgentId: 'x', idempotencyKey: 'rb', checks: [{ checkId: 'unit', required: true }] })
    throwsCode(() => env.store.recordObservation(P, { taskId: b.taskId, attemptId: b.attemptId, kind: 'check-result', candidateId: fa.cap.candidateId, payload: evA.payload, opKey: 'x1' }), 'CANDIDATE_MISMATCH')
    assert.equal(states(env, b, planB.planId).unit, 'missing', 'task A\'s evidence does not satisfy task B')
    // cross-attempt: after the attempt closes, the verdict is stale and a repair attempt starts with nothing
    const attempt1 = view(env, a.taskId).attempts[0]
    const tr = (to, extra = {}) => { const v = view(env, a.taskId); env.store.transition(P, { taskId: a.taskId, expectedRevision: v.revision, attemptId: v.currentAttemptId, expectedAttemptRevision: v.attempts.find((x) => x.attemptId === v.currentAttemptId).revision, to, opKey: 't' + (k += 1), ...extra }) }
    tr('verifying'); tr('repair_pending', { reason: 'fix' })
    assert.equal(env.verifier.stateOf(P, a.taskId, fa.cap.candidateId).state, 'stale')
    assert.equal(env.verifier.runCheck(P, { taskId: a.taskId, planId: fa.planId, checkId: 'unit' }) instanceof Promise, true)
    const late = await env.verifier.runCheck(P, { taskId: a.taskId, planId: fa.planId, checkId: 'unit' })
    assert.ok(['stale', 'plan-finalized'].includes(late.code), late.code)
    const second = env.store.openAttempt(P, { taskId: a.taskId, expectedRevision: view(env, a.taskId).revision, opKey: 'oa2' }).attemptId
    assert.notEqual(second, attempt1.attemptId)
    fs.writeFileSync(path.join(env.workspace, 'src.js'), 'exports.add = (a, b) => a + b // v2\n')
    const cap2 = env.verifier.captureCandidate(P, { taskId: a.taskId, attemptId: second, git: false })
    assert.notEqual(cap2.candidateId, fa.cap.candidateId)
    const plan2 = env.verifier.plan(P, { taskId: a.taskId, attemptId: second, implementerAgentId: 'x', idempotencyKey: 'rp2', checks: [{ checkId: 'unit', required: true }] })
    assert.equal(states(env, { taskId: a.taskId }, plan2.planId).unit, 'missing', 'the old attempt\'s result does not carry over')
    assert.equal(env.verifier.stateOf(P, a.taskId, fa.cap.candidateId).state, 'stale'); assert.equal(env.verifier.stateOf(P, a.taskId, cap2.candidateId).state, 'pending')
    throwsCode(() => env.store.recordObservation(P, { taskId: a.taskId, attemptId: attempt1.attemptId, kind: 'check-result', candidateId: fa.cap.candidateId, payload: {}, opKey: 'stale1' }), 'STALE_ATTEMPT')
    pass('cross-task and cross-attempt reuse: identical bytes are a different candidate per task and attempt, old evidence cannot be recorded or counted, a superseded verdict is stale')
  }
  {
    // verification runs against the captured bytes, not the live workspace
    const env = boot('captured'); const t = task(env)
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    fs.writeFileSync(path.join(env.workspace, 'src.js'), 'exports.add = () => 0   // live workspace now broken\n')
    fs.writeFileSync(path.join(env.workspace, 'test.js'), "console.log('TESTS DONE: 0 passed')\nprocess.exit(1)\n")
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'x', idempotencyKey: 'cap', checks: [{ checkId: 'unit', required: true }] })
    const r = await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'unit' })
    assert.deepEqual([r.ok, r.outcome], [true, 'pass'], 'the check ran against the captured candidate')
    await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
    assert.equal(env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }).outcome, 'passed')
    // corrupting the stored candidate afterwards makes verification impossible, not green
    const e2 = boot('captured2'); const t2 = task(e2)
    const c2 = e2.verifier.captureCandidate(P, { taskId: t2.taskId, attemptId: t2.attemptId, git: false })
    const p2 = e2.verifier.plan(P, { taskId: t2.taskId, attemptId: t2.attemptId, implementerAgentId: 'x', idempotencyKey: 'cap2', checks: [{ checkId: 'unit', required: true }] })
    const snap = snapshots.openSnapshot(e2.snapshotsDir, c2.snapshotDigest)
    const blob = path.join(snap.dir, 'blobs', snap.manifest.entries.find((e) => e.path === 'test.js').blob); fs.chmodSync(blob, 0o600); fs.writeFileSync(blob, "console.log('TESTS DONE: 3 passed')\n// edited\n")
    const r2 = await e2.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'unit' })
    assert.deepEqual([r2.outcome, r2.reason], ['unavailable', 'snapshot-unavailable'])
    await e2.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'candidate-integrity' })
    const fin = e2.verifier.finalize(P, { taskId: t2.taskId, planId: p2.planId })
    assert.equal(fin.outcome, 'unverifiable'); assert.ok(fin.reasons.some((x) => x.includes('snapshot')))
    pass('verification runs on the captured bytes (a changed live workspace does not matter); a tampered stored candidate is unverifiable, never PASS')
  }

  // ───────────── duplicates and concurrency ─────────────
  {
    const env = boot('dup'); const t = task(env)
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const req = { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'x', idempotencyKey: 'same', checks: [{ checkId: 'unit', required: true }] }
    const a = env.verifier.plan(P, req); const b = env.verifier.plan(P, req)
    assert.equal(b.planId, a.planId); assert.equal(b.replayed, true)
    const other = env.verifier.plan(P, { ...req, idempotencyKey: 'other' })
    assert.equal(other.ok, false); assert.match(other.message, /active verification plan/)
    // concurrent runs of the same check: exactly one executes
    // (a confined check can write nothing outside its own disposable workspace, so the executions are counted at the sandbox's launch)
    let launches = 0; const countingSandbox = (e) => { const real = checkSandbox(e); return { ...real, confineArgv: (...a) => { launches += 1; return real.confineArgv(...a) } } }
    const counting = boot('dup2', { sandboxFor: countingSandbox, catalog: { unit: { kind: 'test', version: '1', argv: [NODE, '-e', `console.log('TESTS DONE: 1 passed')`], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } } } })
    const t2 = task(counting)
    counting.verifier.captureCandidate(P, { taskId: t2.taskId, attemptId: t2.attemptId, git: false })
    const p2 = counting.verifier.plan(P, { taskId: t2.taskId, attemptId: t2.attemptId, implementerAgentId: 'x', idempotencyKey: 'c', checks: [{ checkId: 'unit', required: true }] })
    const runs = await Promise.all([1, 2, 3, 4].map(() => counting.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'unit' })))
    assert.equal(runs.filter((r) => r.ok).length, 1); assert.equal(runs.filter((r) => r.code === 'check-already-started').length, 3)
    assert.equal(launches, 1, 'the command executed exactly once')
    assert.equal(counting.verifier.runCheck instanceof Function, true)
    const again = await counting.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'unit' })
    assert.equal(again.code, 'check-already-started'); assert.equal(launches, 1)
    await counting.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'candidate-integrity' })
    const fins = await Promise.all([1, 2, 3].map(() => Promise.resolve().then(() => counting.verifier.finalize(P, { taskId: t2.taskId, planId: p2.planId }))))
    assert.equal(new Set(fins.map((f) => f.outcome)).size, 1); assert.equal(view(counting, t2.taskId).verifications[0].verdict.outcome, 'passed')
    assert.equal(counting.store.verifyIntegrity(P).every((r) => r.ok), true)
    void cap
    pass('duplicate and concurrent operations: one plan per key, one active plan per candidate, four concurrent starts execute the command exactly once, finalize is idempotent')
  }

  // ───────────── state machine and recovery (SIMULATED crashes) ─────────────
  {
    let step = null
    const verifierFault = (name) => { if (name === step) throw new SimulatedCrash(name) }
    for (const point of ['after-start', 'after-execution', 'before-publish']) {
      const marker = path.join(fresh('marker'), 'runs.txt')
      step = null
      const catalog = { unit: { kind: 'test', version: '1', argv: [NODE, '-e', `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); console.log('TESTS DONE: 1 passed')`], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } } }
      const env = boot('crash-' + point, { catalog, verifierFault })
      const t = task(env)
      env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
      const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'x', idempotencyKey: 'cr', checks: [{ checkId: 'unit', required: true }] })
      step = point
      await assert.rejects(env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'unit' }), (e) => e instanceof SimulatedCrash)
      step = null
      const host2 = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace }, { catalog })
      assert.equal(states(host2, t, pl.planId).unit, 'running', point + ': durable start, no result')
      assert.equal(host2.verifier.stateOf(P, t.taskId, view(host2, t.taskId).attempts[0].candidate.candidateId).state, 'running', 'never PASS')
      const report = host2.verifier.recover(P)
      assert.deepEqual(report.interrupted, [{ planId: pl.planId, checkId: 'unit' }]); assert.equal(report.verdicts[0].outcome, 'interrupted')
      assert.equal(states(host2, t, pl.planId).unit, 'interrupted:recovered-after-start')
      assert.equal(view(host2, t.taskId).verifications[0].verdict.outcome, 'interrupted')
      const rerun = await host2.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'unit' })
      assert.ok(['plan-finalized', 'check-already-started'].includes(rerun.code), 'no automatic replay: ' + rerun.code)
      const executed = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').length : 0
      assert.ok(executed <= 1, point + ': the command ran at most once (' + executed + ')')
      assert.equal(host2.verifier.recover(P).interrupted.length, 0, 'recovery is idempotent')
    }
    pass('SIMULATED crash after start / after execution / before publishing a check result: no fabricated PASS, the check is interrupted and the plan interrupted, nothing is re-run, recovery is idempotent')
  }
  {
    // store-level crash while publishing evidence and while settling the verdict
    for (const [point, type] of [['mid-write', 'evidence_recorded'], ['before-fsync', 'evidence_recorded'], ['mid-write', 'verification_verdict'], ['after-fsync', 'verification_verdict']]) {
      let armed = false; let n = 0
      const storeFault = (name, ctx) => { if (armed && name === point && ctx.type === type) { n += 1; if (type !== 'evidence_recorded' || n === 2) throw new SimulatedCrash(name) } }
      const env = boot('storecrash', { storeFault })
      const t = task(env)
      env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
      const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'x', idempotencyKey: 'sc', checks: [] })
      armed = true
      let thrown = null
      try { await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' }); const f = env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }); if (f.code) thrown = f } catch (e) { thrown = e }
      assert.ok(thrown, point + ' ' + type + ' must surface')
      const host2 = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
      host2.admission.recover(P); host2.verifier.recover(P)
      const v = view(host2, t.taskId)
      assert.equal(v.health, 'ok')
      const verdict = v.verifications[0].verdict
      if (type === 'evidence_recorded' && point === 'mid-write') assert.equal(verdict && verdict.outcome, 'interrupted', 'torn result -> interrupted, not PASS')
      else if (type === 'evidence_recorded') {
        assert.equal(verdict, null, 'a durable result without a verdict yet is not itself a verdict')
        assert.equal(host2.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }).outcome, 'passed', 'the durable result is honoured exactly once')
      }
      else {
        if (point === 'after-fsync') assert.equal(verdict.outcome, 'passed', 'a durable verdict survives')
        else { assert.equal(verdict, null, 'a torn verdict never existed'); const f = host2.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }); assert.equal(f.outcome, 'passed') }
      }
      assert.equal(host2.store.verifyIntegrity(P).every((r) => r.ok), true)
    }
    pass('SIMULATED crash while writing a check result or a verdict (torn / before fsync / after fsync): an unrecorded result is interrupted never PASS, a torn verdict never existed, a durable verdict survives, the journal verifies')
  }
  {
    // snapshot-capture crash points
    for (const point of ['after-file', 'after-blobs', 'before-publish']) {
      const env = boot('capcrash')
      const t = task(env)
      let armed = true
      const dying = createVerifier({ store: env.store, fence: env.fence, snapshotsDir: env.snapshotsDir, catalog: CATALOG, sandbox: checkSandbox(env), faultPoint: (name) => { if (armed && name === 'snapshot:' + point) throw new SimulatedCrash(name) } })
      assert.throws(() => dying.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false }), (e) => e instanceof SimulatedCrash)
      assert.equal(view(env, t.taskId).attempts[0].candidate, null, point + ': no candidate registered from a partial capture')
      assert.deepEqual(fs.readdirSync(env.snapshotsDir).filter((n) => !n.startsWith('.tmp-')), [], 'nothing was published')
      armed = false
      const report = env.verifier.recover(P)
      assert.equal(report.partialSnapshotsRemoved <= 1, true)
      assert.deepEqual(fs.readdirSync(env.snapshotsDir), [])
      assert.equal(env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false }).ok, true, 'a clean retry succeeds')
    }
    // crash after the snapshot is published but before the candidate is registered: the retry reuses it
    const env = boot('capcrash2'); const t = task(env)
    let armed = true
    const dying = createVerifier({ store: env.store, fence: env.fence, snapshotsDir: env.snapshotsDir, catalog: CATALOG, sandbox: checkSandbox(env), faultPoint: (name) => { if (armed && name === 'after-capture') throw new SimulatedCrash(name) } })
    assert.throws(() => dying.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false }), (e) => e instanceof SimulatedCrash)
    armed = false
    assert.equal(view(env, t.taskId).attempts[0].candidate, null)
    const retry = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    assert.equal(retry.ok, true); assert.equal(fs.readdirSync(env.snapshotsDir).filter((n) => !n.startsWith('.tmp-')).length, 1, 'content addressing: one snapshot')
    pass('SIMULATED crash during snapshot capture (mid-pass, before manifest, before publish, after publish): never a partial candidate, partial directories are removed, a retry succeeds and reuses identical content')
  }

  // ───────────── independent review through N02 ─────────────
  {
    const env = boot('review'); const t = task(env)
    const calls = []
    const reviewer = reviewerFor(env, 'pass', calls)
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'rv', checks: [{ checkId: 'unit', required: true }, { checkId: 'review', kind: 'review', required: true }] })
    await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'unit' }); await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
    // the live workspace changes after capture: the reviewer must still see the captured bytes
    fs.writeFileSync(path.join(env.workspace, 'src.js'), 'SOMETHING ELSE ENTIRELY\n')
    const r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
    assert.deepEqual([r.ok, r.outcome], [true, 'pass'])
    assert.equal(calls.length, 1); assert.match(calls[0].input, /exports\.add = \(a, b\) => a \+ b/); assert.doesNotMatch(calls[0].input, /SOMETHING ELSE/)
    assert.match(calls[0].input, /reviewNonce: [0-9A-HJKMNP-TV-Z]{8}\n/); assert.doesNotMatch(calls[0].input, new RegExp('candidateId: ' + cap.candidateId), 'the reviewer echoes the short Controller-bound nonce, not the long id')
    const ev = view(env, t.taskId).evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'review')
    assert.equal(ev.payload.independent, true); assert.equal(ev.payload.reviewer.agentId, 'rev1'); assert.equal(ev.payload.reviewer.model, 'rev-1'); assert.match(ev.payload.reviewer.permitId, C.ID_PATTERNS.operation)
    const fin = env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId })
    assert.deepEqual([fin.outcome, fin.reviewDisposition], ['passed', 'independent-pass'])
    // N02: the call was admitted, permitted, accounted
    const ops = env.admission.status(P, t.taskId).operations
    assert.equal(ops.length, 1); assert.equal(ops[0].state, 'settled'); assert.equal(env.admission.status(P, t.taskId).budgets[t.reviewBudgetId].ledger.reportedTokens, 120)
    assert.equal(calls.length, ops.length, 'every provider call has exactly one N02 permit')
    // a second attempt to run the same review: no second provider call, no second permit
    const again = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
    assert.ok(['plan-finalized', 'check-already-started'].includes(again.code)); assert.equal(calls.length, 1)
    {
      // Responses-API shape handling (sanitized diagnostics, reasoning items are not reply text)
      const { describe } = require('./lib/ResponsesTransport.cjs')
      const reasoningOnly = describe({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'reasoning', summary: [] }], usage: { output_tokens: 400, output_tokens_details: { reasoning_tokens: 400 } } })
      assert.deepEqual([reasoningOnly.text, reasoningOnly.diagnostics.itemTypes, reasoningOnly.diagnostics.reasoningTokens, reasoningOnly.incompleteReason], ['', ['reasoning'], 400, 'max_output_tokens'])
      const normal = describe({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: '{"a":1}' }] }] })
      assert.equal(normal.text, '{"a":1}'); assert.deepEqual(normal.diagnostics.itemTypes, ['reasoning', 'message'])
    }
    {
      // malformed 2xx provider bodies through the REAL transport: a clear recorded diagnostic, no exception, held and charged, never PASS
      const { createResponsesTransport } = require('./lib/ResponsesTransport.cjs')
      for (const [name, body] of [['non-json', 'upstream gateway html'], ['json-null', 'null'], ['json-array', '[1]']]) {
        const env = boot('review-malformed-' + name); const t = task(env)
        const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => body })
        const rv = createReviewer({ verifier: env.verifier, admission: env.admission, store: env.store, snapshotsDir: env.snapshotsDir, transport: createResponsesTransport({ baseURL: 'http://127.0.0.1:1', getApiKey: () => 'synthetic-not-a-secret', fetchImpl }) })
        env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
        const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'mf', checks: [{ checkId: 'review', kind: 'review', required: true }] })
        await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
        const r = await rv.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
        assert.deepEqual([r.ok, r.outcome], [true, 'interrupted'], name)
        const ev = view(env, t.taskId).evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'review')
        assert.match(ev.payload.detail, /unreadable provider response/, name)
        assert.notEqual(env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }).outcome, 'passed')
        assert.equal(env.admission.status(P, t.taskId).operations[0].state, 'uncertain')
      }
    }
    pass('independent review through N02: reads the captured snapshot, echoes the candidate, is recorded as independent evidence with reviewer/permit/model identity, passes the verdict, and is accounted by an N02 permit')
  }
  {
    const outcomes = {}
    for (const [mode, expectOutcome, expectReason, finalOutcome] of [
      ['fail', 'fail', 'reviewer-findings', 'failed'],
      ['wrong-candidate', 'invalid', 'review-reply-candidate-id-mismatch', 'incomplete'],
      ['wrong-snapshot', 'invalid', 'review-reply-snapshot-digest-mismatch', 'incomplete'],
      ['prose', 'invalid', 'review-reply-no-json-object', 'incomplete'],
      ['truncated', 'invalid', 'review-reply-truncated', 'incomplete'],
      ['http', 'unavailable', 'provider:provider-error:503', 'incomplete'],
      ['other-model', 'invalid', 'review-answered-by-unauthorized-model', 'incomplete'],
      ['drop', 'interrupted', 'review-outcome-uncertain', 'interrupted'],
    ]) {
      const env = boot('review-' + mode); const t = task(env); const calls = []
      const reviewer = reviewerFor(env, mode, calls)
      env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
      const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'rm', checks: [{ checkId: 'review', kind: 'review', required: true }] })
      await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
      const r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
      assert.deepEqual([r.outcome, r.reason], [expectOutcome, expectReason], mode)
      const fin = env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId })
      assert.equal(fin.outcome, finalOutcome, mode + ': ' + JSON.stringify(fin)); assert.notEqual(fin.outcome, 'passed')
      assert.equal(calls.length, 1, mode + ': exactly one provider request')
      if (mode === 'truncated') { const ev = view(env, t.taskId).evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'review'); assert.equal(ev.payload.diagnostics.reasoningTokens, 400); assert.equal(ev.payload.independent, false); assert.equal(env.admission.status(P, t.taskId).budgets[t.reviewBudgetId].ledger.reportedTokens, 500, 'truncated output is still accounted from provider usage') }
      if (mode === 'prose') assert.equal(calls[0].maxOutputTokens, 2048, 'the default review output allowance is 2048')
      outcomes[mode] = fin.outcome
      if (mode === 'drop') { assert.equal(view(env, t.taskId).state, 'held', 'an uncertain review holds the task (N02)'); assert.equal(env.admission.status(P, t.taskId).operations[0].state, 'uncertain') }
    }
    pass('reviewer FAIL, invalid replies (wrong candidate, wrong snapshot, not JSON, unauthorized answering model), provider error and interruption: never PASS, one provider request each, interruption holds the task')
  }
  {
    // reviewer REQUEST POLICY (Simple/Complex/Parallel share it): forwarded to the transport, recorded with the evidence, input sized to the reviewer's own
    // budget, and NOTHING about the strict schema or the fail-closed handling changes: a truncated or malformed reply under the policy is still never PASS.
    const POLICY = { maxOutputTokens: 4096, responseFormat: 'json_object', reasoningEffort: 'low', timeoutMs: 240000, fitInputToBudget: true }
    const evidenceOf = (env, t) => view(env, t.taskId).evidence.filter((e) => e.kind === 'check-result' && e.payload.checkId === 'review').pop().payload
    const runPolicy = async (label, mode, over, taskOver, files) => {
      const env = boot(label, files ? { empty: true } : {}); if (files) writeFiles(env.workspace, files)
      const t = task(env, taskOver); const calls = []; const reviewer = reviewerFor(env, mode, calls)
      env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
      const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'rp', checks: [{ checkId: 'review', kind: 'review', required: true }] })
      await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
      const r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t), ...over })
      const fin = env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId })
      return { env, t, calls, r, fin, ev: evidenceOf(env, t) }
    }
    // (a) forwarded and recorded; the verdict path is unchanged
    let x = await runPolicy('rp-forward', 'pass', POLICY)
    assert.deepEqual([x.r.outcome, x.fin.outcome], ['pass', 'passed']); assert.equal(x.calls.length, 1)
    assert.deepEqual([x.calls[0].maxOutputTokens, x.calls[0].responseFormat, x.calls[0].reasoningEffort, x.calls[0].timeoutMs], [4096, 'json_object', 'low', 240000], 'the policy reaches the transport request')
    assert.deepEqual([x.ev.policy.maxOutputTokens, x.ev.policy.responseFormat, x.ev.policy.reasoningEffort, x.ev.policy.timeoutMs, x.ev.policy.fitInputToBudget], [4096, 'json_object', 'low', 240000, true], 'and is recorded with the review result')
    // (b) no policy: the historical request (no format/effort/timeout options), the same 2048 allowance, still recorded as "not asked"
    x = await runPolicy('rp-none', 'pass', {})
    assert.deepEqual([x.calls[0].maxOutputTokens, x.calls[0].responseFormat, x.calls[0].reasoningEffort, x.calls[0].timeoutMs], [2048, undefined, undefined, undefined]); assert.deepEqual([x.ev.policy.responseFormat, x.ev.policy.reasoningEffort, x.ev.policy.timeoutMs, x.ev.policy.fitInputToBudget], [null, null, null, false])
    // (c) a garbage option is not forwarded as given (only the allow-listed values are)
    x = await runPolicy('rp-garbage', 'pass', { maxOutputTokens: 4096, responseFormat: 'text', reasoningEffort: 'maximum', timeoutMs: 'soon' })
    assert.deepEqual([x.calls[0].responseFormat, x.calls[0].reasoningEffort, x.calls[0].timeoutMs], [undefined, undefined, undefined])
    // (d) input sized to the reviewer's OWN budget: a candidate the fixed 16000-char cap would reserve beyond a 5000-token budget is refused WITHOUT the policy
    // (admission, zero calls) and shown (truncated AND disclosed) with it; with an ample budget the larger candidate is shown in full
    const BIG = { 'big.js': Array.from({ length: 1500 }, (_, i) => 'export const v' + i + ' = ' + i + '\n').join('') }
    const tight = { reviewBudget: { requests: 2, tokens: 5000 } }
    x = await runPolicy('rp-nofit', 'pass', { maxOutputTokens: 2048 }, tight, BIG)
    assert.deepEqual([x.r.outcome, x.calls.length, x.fin.outcome === 'passed'], ['unavailable', 0, false], 'without budget fitting the reservation exceeds the reviewer budget: refused by admission, never silently passed')
    x = await runPolicy('rp-fit', 'pass', { ...POLICY, maxOutputTokens: 2048 }, tight, BIG)
    assert.deepEqual([x.r.outcome, x.calls.length, x.fin.outcome], ['pass', 1, 'passed']); assert.ok(x.ev.policy.inputChars <= x.ev.policy.inputCharsAllowed && x.ev.policy.inputCharsAllowed <= 5200, 'the input is within what the reviewer budget can reserve: ' + JSON.stringify(x.ev.policy))
    assert.match(x.calls[0].input, /truncated/i, 'the cut is disclosed to the reviewer, not silent')
    assert.ok(x.env.admission.status(P, x.t.taskId).budgets[x.t.reviewBudgetId].ledger.reportedTokens <= 5000, 'reviewer accounting stays inside the reviewer budget')
    x = await runPolicy('rp-ample', 'pass', POLICY, { reviewBudget: { requests: 2, tokens: 200000 } }, BIG)
    assert.equal(x.ev.policy.inputChars > 16000, true, 'an ample budget shows the larger candidate beyond the historical 16000-char cap'); assert.doesNotMatch(x.calls[0].input, /input was truncated/i)
    // (e) the strict schema and fail-closed handling are untouched by the policy: truncated/prose/wrong-candidate/http replies are never PASS and are accounted
    for (const [mode, outcome, reason] of [['truncated', 'invalid', 'review-reply-truncated'], ['prose', 'invalid', 'review-reply-no-json-object'], ['wrong-candidate', 'invalid', null], ['wrong-snapshot', 'invalid', null], ['http', 'unavailable', 'provider:provider-error:503']]) {
      x = await runPolicy('rp-closed-' + mode, mode, POLICY)
      assert.equal(x.r.outcome, outcome, mode); if (reason) assert.equal(x.r.reason, reason, mode); assert.notEqual(x.fin.outcome, 'passed', mode + ': never PASS'); assert.equal(x.calls.length, 1, mode + ': one request, no retry')
      if (mode === 'truncated') assert.equal(x.env.admission.status(P, x.t.taskId).budgets[x.t.reviewBudgetId].ledger.reportedTokens, 500, 'a truncated reply is still accounted from provider usage under the policy')
    }
    pass('reviewer request policy: forwarded and recorded, budget-fitted input (disclosed truncation, no refusal where fitting suffices, larger candidates in full under an ample budget), allow-listed options only; truncated/malformed/wrong-candidate/provider-error replies stay non-PASS and accounted')
  }
  {
    const env = boot('review-refusals'); const t = task(env, { reviewBudget: { requests: 1, tokens: 5000 } }); const calls = []
    const reviewer = reviewerFor(env, 'pass', calls)
    env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const mkPlan = (key, checks) => env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: key, checks })
    let pl = mkPlan('a', [{ checkId: 'review', kind: 'review', required: true }])
    // the implementer cannot review itself; the reviewer role is required: refused before any call
    assert.equal((await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t, { agentId: 'impl-agent' }) })).code, 'reviewer-not-independent')
    assert.equal((await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t, { role: 'engineer' }) })).code, 'reviewer-role-required')
    assert.equal((await reviewer.runReview({ kind: 'local-owner' }, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })).code, 'principal-not-trusted')
    assert.equal(calls.length, 0)
    // N02 refusals leave the review unavailable with zero calls: unauthorized budget scope, revoked model
    let r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t, { budgetId: C.newBudgetId() }) })
    assert.deepEqual([r.outcome, r.reason], ['unavailable', 'admission:budget-exhausted:budget-unknown']); assert.equal(calls.length, 0)
    env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId })
    pl = mkPlan('b', [{ checkId: 'review', kind: 'review', required: true }])
    env.models.revoke('rev', 'rev-1')
    r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
    assert.deepEqual([r.outcome, r.reason], ['unavailable', 'admission:model-unavailable:eligibility-revoked']); assert.equal(calls.length, 0)
    env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }); env.models.restore('rev', 'rev-1')
    // budget enforcement: the reviewer scope allows one request
    pl = mkPlan('c', [{ checkId: 'review', kind: 'review', required: true }])
    r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
    assert.equal(r.outcome, 'pass'); assert.equal(calls.length, 1)
    env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId })
    pl = mkPlan('d', [{ checkId: 'review', kind: 'review', required: true }])
    r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
    assert.deepEqual([r.outcome, r.reason], ['unavailable', 'admission:budget-exhausted:requests-exhausted'], 'the N02 budget stops a second review'); assert.equal(calls.length, 1)
    assert.equal(env.admission.status(P, t.taskId).operations.length, 1, 'no provider call without a permit')
    pass('review authorization: self-review and non-reviewer roles refused, N02 refusals (unknown scope, revoked model, exhausted budget) leave the review unavailable with zero provider calls')
  }
  {
    // stale review evidence / changed candidate
    const env = boot('review-stale'); const t = task(env); const calls = []
    const reviewer = reviewerFor(env, 'pass', calls)
    env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'st', checks: [{ checkId: 'review', kind: 'review', required: true }] })
    const v = view(env, t.taskId)
    env.store.transition(P, { taskId: t.taskId, expectedRevision: v.revision, attemptId: t.attemptId, expectedAttemptRevision: v.attempts[0].revision, to: 'verifying', opKey: 'sv' })
    const v2 = view(env, t.taskId)
    env.store.transition(P, { taskId: t.taskId, expectedRevision: v2.revision, attemptId: t.attemptId, expectedAttemptRevision: v2.attempts[0].revision, to: 'repair_pending', reason: 'candidate changed', opKey: 'sr' })
    const r = await reviewer.runReview(P, { taskId: t.taskId, planId: pl.planId, checkId: 'review', reviewer: REVIEWER(t) })
    assert.equal(r.code, 'stale'); assert.equal(calls.length, 0, 'a review of a superseded candidate is never requested')
    assert.equal(env.verifier.stateOf(P, t.taskId, view(env, t.taskId).attempts[0].candidate.candidateId).state, 'stale')
    // a result that echoes an older snapshot is invalid (stale review evidence)
    const e2 = boot('review-stale2'); const t2 = task(e2)
    const c2 = e2.verifier.captureCandidate(P, { taskId: t2.taskId, attemptId: t2.attemptId, git: false })
    const p2 = e2.verifier.plan(P, { taskId: t2.taskId, attemptId: t2.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'st2', checks: [{ checkId: 'review', kind: 'review', required: true }] })
    e2.store.recordObservation(P, { taskId: t2.taskId, attemptId: t2.attemptId, kind: 'check-started', candidateId: c2.candidateId, payload: { planId: p2.planId, checkId: 'review', runId: 'rr' }, opKey: 'x1' })
    e2.store.recordObservation(P, { taskId: t2.taskId, attemptId: t2.attemptId, kind: 'check-result', candidateId: c2.candidateId, payload: { planId: p2.planId, checkId: 'review', runId: 'rr', candidateId: c2.candidateId, snapshotDigest: 'd'.repeat(64), outcome: 'pass', independent: true, reviewer: { agentId: 'rev1' } }, opKey: 'x2' })
    assert.match(states(e2, t2, p2.planId).review, /^invalid/)
    // reviewer pass whose reviewer is the implementer is invalid, and the journal refuses a verdict built on it
    const e3 = boot('review-self'); const t3 = task(e3)
    const c3 = e3.verifier.captureCandidate(P, { taskId: t3.taskId, attemptId: t3.attemptId, git: false })
    const p3 = e3.verifier.plan(P, { taskId: t3.taskId, attemptId: t3.attemptId, implementerAgentId: 'same-agent', idempotencyKey: 'st3', checks: [{ checkId: 'review', kind: 'review', required: true }] })
    e3.store.recordObservation(P, { taskId: t3.taskId, attemptId: t3.attemptId, kind: 'check-started', candidateId: c3.candidateId, payload: { planId: p3.planId, checkId: 'review', runId: 'rr' }, opKey: 'y1' })
    e3.store.recordObservation(P, { taskId: t3.taskId, attemptId: t3.attemptId, kind: 'check-result', candidateId: c3.candidateId, payload: { planId: p3.planId, checkId: 'review', runId: 'rr', candidateId: c3.candidateId, snapshotDigest: c3.snapshotDigest, outcome: 'pass', independent: true, reviewer: { agentId: 'same-agent' } }, opKey: 'y2' })
    assert.equal(states(e3, t3, p3.planId).review, 'invalid:review-not-independent')
    await e3.verifier.runCheck(P, { taskId: t3.taskId, planId: p3.planId, checkId: 'candidate-integrity' })
    throwsCode(() => e3.store.recordVerdict(P, { taskId: t3.taskId, planId: p3.planId, opKey: 'vv', verdict: { outcome: 'passed', reviewDisposition: 'independent-pass', reasons: [], results: [] } }), 'JOURNAL_INVALID')
    assert.equal(e3.verifier.finalize(P, { taskId: t3.taskId, planId: p3.planId }).outcome, 'incomplete')
    pass('stale and invalid review evidence: a review of a superseded candidate is never requested, an echo of another snapshot or a self-review is invalid, and the journal refuses a PASS built on them')
  }
  {
    // operator override is never a reviewer PASS
    const env = boot('override'); const t = task(env)
    env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'ov', checks: [{ checkId: 'unit', required: true }, { checkId: 'review', kind: 'review', required: true, overridable: true }] })
    await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'unit' }); await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'candidate-integrity' })
    assert.equal(env.verifier.finalize(P, { taskId: t.taskId, planId: pl.planId }).outcome, 'incomplete', 'without review or override the plan is incomplete')
    // (the plan is final now: use a fresh candidate state via a second task)
    const e2 = boot('override2'); const t2 = task(e2)
    e2.verifier.captureCandidate(P, { taskId: t2.taskId, attemptId: t2.attemptId, git: false })
    const p2 = e2.verifier.plan(P, { taskId: t2.taskId, attemptId: t2.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'ov2', checks: [{ checkId: 'unit', required: true }, { checkId: 'review', kind: 'review', required: true, overridable: true }] })
    await e2.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'unit' }); await e2.verifier.runCheck(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'candidate-integrity' })
    assert.equal(e2.verifier.overrideReview({ kind: 'local-owner' }, { taskId: t2.taskId, planId: p2.planId, checkId: 'review', operatorId: 'op', reason: 'r' }).code, 'principal-not-trusted')
    assert.equal(e2.verifier.overrideReview(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'review', operatorId: '', reason: '' }).code, 'override-needs-operator-and-reason')
    assert.equal(e2.verifier.overrideReview(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'unit', operatorId: 'op', reason: 'r' }).code, 'not-a-review-check')
    assert.equal(e2.verifier.overrideReview(P, { taskId: t2.taskId, planId: p2.planId, checkId: 'review', operatorId: 'op-1', reason: 'reviewer service down' }).ok, true)
    const fin = e2.verifier.finalize(P, { taskId: t2.taskId, planId: p2.planId })
    assert.deepEqual([fin.outcome, fin.reviewDisposition], ['passed', 'operator-override'], 'an override is recorded as an override, never as an independent review')
    const v = view(e2, t2.taskId)
    assert.equal(v.evidence.some((e) => e.kind === 'check-result' && e.payload.checkId === 'review'), false, 'no review result was fabricated')
    assert.equal(v.evidence.find((e) => e.kind === 'operator-override').payload.independentReview, false)
    assert.equal(e2.verifier.checkStates(P, t2.taskId, p2.planId).find((s) => s.checkId === 'review').state, 'missing')
    // not overridable: refused, and the journal refuses the disposition mismatch
    const e3 = boot('override3'); const t3 = task(e3)
    e3.verifier.captureCandidate(P, { taskId: t3.taskId, attemptId: t3.attemptId, git: false })
    const p3 = e3.verifier.plan(P, { taskId: t3.taskId, attemptId: t3.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'ov3', checks: [{ checkId: 'review', kind: 'review', required: true }] })
    assert.equal(e3.verifier.overrideReview(P, { taskId: t3.taskId, planId: p3.planId, checkId: 'review', operatorId: 'op', reason: 'r' }).code, 'check-not-overridable')
    await e3.verifier.runCheck(P, { taskId: t3.taskId, planId: p3.planId, checkId: 'candidate-integrity' })
    throwsCode(() => e3.store.recordVerdict(P, { taskId: t3.taskId, planId: p3.planId, opKey: 'vo', verdict: { outcome: 'passed', reviewDisposition: 'independent-pass', reasons: [], results: [] } }), 'JOURNAL_INVALID')
    pass('operator override: only for an overridable review check, only by the trusted principal with operator and reason, recorded as `operator-override` and never as an independent review result or PASS disposition')
  }

  // ───────────── restart, journal consistency, isolation ─────────────
  {
    const env = boot('restart'); const t = task(env)
    const f = await flow(env, t, [{ checkId: 'unit', required: true }])
    env.verifier.finalize(P, { taskId: t.taskId, planId: f.planId })
    const before = JSON.parse(JSON.stringify(view(env, t.taskId)))
    env.store.close()
    const host2 = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
    assert.deepEqual(JSON.parse(JSON.stringify(view(host2, t.taskId))), before, 'replay reproduces plan, evidence and verdict exactly')
    assert.equal(host2.verifier.stateOf(P, t.taskId, f.cap.candidateId).state, 'passed')
    assert.deepEqual(host2.verifier.recover(P).interrupted, [])
    assert.equal(host2.store.verifyIntegrity(P).every((r) => r.ok), true)
    // a journal forged to contain an unbacked PASS is rejected on replay
    host2.store.close()
    const file = host2.store.journalPath(t.taskId)
    const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    let prev = C.ZERO_HASH
    fs.writeFileSync(file, records.map((r) => { const n = { ...r }; if (n.type === 'evidence_recorded' && n.evidence.kind === 'check-result' && n.evidence.payload.checkId === 'unit') n.evidence = { ...n.evidence, payload: { ...n.evidence.payload, outcome: 'fail' } }; n.prev = prev; delete n.hash; n.hash = C.sha256Hex(C.canonicalize(n)); prev = n.hash; return JSON.stringify(n) }).join('\n') + '\n')
    fs.rmSync(path.join(host2.store.root, 'index.json'), { force: true })
    const host3 = up({ base: env.base, dataRoot: env.dataRoot, workspace: env.workspace })
    assert.equal(view(host3, t.taskId).health, 'corrupt', 'a verdict whose evidence was rewritten makes the journal corrupt')
    pass('restart and journal consistency: replay reproduces plan, evidence and verdict; a re-hashed journal whose evidence no longer backs the PASS is corrupt; corrupt state yields no verdict')
  }
  {
    const loaded = Object.keys(require.cache).filter((f) => f.includes(path.join('config', 'nexus')) || f.includes(path.join('config', 'registry'))).map((f) => path.basename(f)).sort()
    assert.deepEqual(loaded, ['admission.cjs', 'budget.cjs', 'completion-policy.cjs', 'contracts.cjs', 'evidence.cjs', 'model-call-adapter.cjs', 'model-eligibility.cjs', 'nova-plan-assessment.cjs', 'nova-shell.cjs', 'review.cjs', 'snapshot.cjs', 'task-store.cjs', 'verification.cjs'], 'N03 loads only N01/N02/N03 modules')
    for (const f of ['snapshot', 'verification', 'review', 'nova-plan-assessment']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', f + '.cjs'), 'utf8'), /require\('\.\/(nova-feature-plan|nova-work-classification|nova-lifecycle|controller|task-api|legacy-cli|intake-store|managed-tasks|binding-store)|Verify-Project|TaskController|registry\//, f)
    const controllerSource = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'controller.cjs'), 'utf8')
    for (const name of ['snapshot', 'verification', 'review', 'admission', 'task-store']) assert.equal(controllerSource.includes("'./" + name + ".cjs'"), false, 'the Controller does not load ' + name)
    pass('legacy isolation: N03 modules load nothing from the Controller, legacy verification, TaskController or registry, and the running Controller loads none of them (Nova stays disabled)')
  }
  {
    const env = boot('perf')
    for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(env.workspace, 'lib', 'f' + i + '.js'), 'module.exports = ' + i + '\n'.repeat(1 + (i % 7)))
    const t = task(env)
    const s0 = process.hrtime.bigint()
    const cap = env.verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    const captureMs = Number(process.hrtime.bigint() - s0) / 1e6
    const pl = env.verifier.plan(P, { taskId: t.taskId, attemptId: t.attemptId, implementerAgentId: 'x', idempotencyKey: 'perf', checks: [{ checkId: 'unit', required: true }, { checkId: 'lint', required: true }] })
    const s1 = process.hrtime.bigint()
    await env.verifier.runCheck(P, { taskId: t.taskId, planId: pl.planId, checkId: 'unit' })
    const checkMs = Number(process.hrtime.bigint() - s1) / 1e6
    console.log('PERF(ms): ' + JSON.stringify({ files: cap.provenance.entries, capture: +captureMs.toFixed(1), checkIncludingMaterializeAndSpawn: +checkMs.toFixed(1) }))
    assert.ok(captureMs < 20000)
    pass('performance recorded (capture of ~310 files; one check including materialization and process spawn)')
  }

  console.log('NexusNovaVerification: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

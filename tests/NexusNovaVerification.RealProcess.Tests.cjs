'use strict'

/**
 * P3/N03: REAL process evidence for candidate capture, check execution,
 * verdicts and review. Real child processes, the real pinned kernel lock
 * (host-ownership), real SIGKILL, real command execution, and a real local HTTP
 * "provider" for the reviewer. No external network, no paid model, no
 * credential. Never skips: the pinned DSH app with the flock addon is required.
 */

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const sourceRoot = path.join(__dirname, '..')
const ownership = require('../config/nexus/host-ownership.cjs')
const { createTaskStore } = require('../config/nexus/task-store.cjs')
const { createModelPolicy } = require('../config/nexus/model-eligibility.cjs')
const { createAdmission } = require('../config/nexus/admission.cjs')
const { createVerifier } = require('../config/nexus/verification.cjs')
const { createNovaShell } = require('../config/nexus/nova-shell.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-ver-rp-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }
const NODE = process.execPath
const appRoot = [process.env.AIH_HOST_APP, path.join(sourceRoot, 'app'), process.env.AIH_TOOLCHAIN_ROOT && path.join(process.env.AIH_TOOLCHAIN_ROOT, 'app')].filter(Boolean)
  .find((c) => fs.existsSync(path.join(c, 'node_modules', '@deepseek-ai', 'node-addon-system', 'package.json')))
if (!appRoot) { console.error('FAIL: pinned DSH app with node-addon-system not found (set AIH_HOST_APP); this suite never skips'); process.exit(1) }

const MODELS = [{ provider: 'local', model: 'rev-local', capabilities: ['reasoning'], limits: { contextTokens: 100000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription' }]
const ROLES = { engineer: { operations: ['model-call'], tools: '*' }, reviewer: { operations: ['model-call'], tools: [] } }

function catalogFor(marker) {
  return {
    // a confined check can write only inside its own private temp directory (D7): the marker lives there and the test finds it under the sandbox's temp base
    long: { kind: 'test', version: '1', timeoutMs: 60000, argv: [NODE, '-e', `const fs=require('fs');fs.appendFileSync(process.env.TMPDIR + '/check-marker.txt', 'start:'+process.pid+'\\n');setInterval(()=>{},1000);`], expect: { completionMarker: '^never$' } },
    quick: { kind: 'test', version: '1', argv: [NODE, '-e', "console.log('TESTS DONE: 1 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } },
  }
}

const CHILD = `
const own = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/host-ownership.cjs'))})
const { createTaskStore } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/task-store.cjs'))})
const { createModelPolicy } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/model-eligibility.cjs'))})
const { createAdmission } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/admission.cjs'))})
const { createVerifier } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/verification.cjs'))})
const { createNovaShell } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/nova-shell.cjs'))})
const { createReviewer } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/review.cjs'))})
const { createResponsesTransport } = require(${JSON.stringify(path.join(sourceRoot, 'tests/lib/ResponsesTransport.cjs'))})
const path = require('path')
const cfg = JSON.parse(process.argv[1])
const P = { kind: 'internal' }
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
;(async () => {
  const lock = await own.acquireHostOwnership({ dataRoot: cfg.dataRoot, appRoot: cfg.appRoot, build: 'child' })
  emit({ event: 'ownership', state: lock.state })
  const fence = { held: () => lock.state === 'held', generation: () => lock.generation || null }
  const kill = () => process.kill(process.pid, 'SIGKILL')
  const storeFault = (name, ctx) => { if (cfg.storeKill && name === cfg.storeKill.point && ctx.type === cfg.storeKill.type) kill() }
  const store = createTaskStore({ dataRoot: cfg.dataRoot, fence, faultPoint: storeFault }); store.open()
  const models = createModelPolicy({ catalog: cfg.models })
  const admission = createAdmission({ store, fence, models, policy: { roles: cfg.roles } })
  const snapshotsDir = path.join(store.root, 'snapshots')
  const verifier = createVerifier({ store, fence, snapshotsDir, catalog: cfg.catalog, sandbox: createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [cfg.dataRoot], tempBase: cfg.sbx }), faultPoint: (name) => { if (cfg.snapshotKill && name === 'snapshot:' + cfg.snapshotKill) kill() } })
  emit({ event: 'opened', writable: store.health().writable })
  if (cfg.scenario === 'contender') {
    const r = verifier.captureCandidate(P, { taskId: cfg.taskId, attemptId: cfg.attemptId, git: false })
    emit({ event: 'capture-result', ok: r.ok, code: r.code }); return
  }
  const created = store.createTask(P, { principalId: 'owner', idempotencyKey: 'rp-' + cfg.tag, mode: 'nova-simple', workspace: { id: 'ws-1', root: cfg.workspace }, request: {} })
  const taskId = created.taskId
  const attemptId = store.openAttempt(P, { taskId, expectedRevision: 1, opKey: 'open' }).attemptId
  const root = admission.allocate(P, { taskId, expectedRevision: 2, opKey: 'root', parentBudgetId: null, ownerAgentId: 'lead', limits: { requests: 10, tokens: 100000 } })
  const rev = admission.allocate(P, { taskId, expectedRevision: store.getTask(P, taskId).revision, opKey: 'rev', parentBudgetId: root.budgetId, ownerAgentId: 'rev1', limits: { requests: 5, tokens: 50000 } })
  const ids = { taskId, attemptId, reviewBudgetId: rev.budgetId }
  emit({ event: 'task', ...ids })
  const cap = verifier.captureCandidate(P, { taskId, attemptId, git: false })
  emit({ event: 'captured', ok: cap.ok, code: cap.code })
  if (!cap.ok) return
  const checks = cfg.checks
  const plan = verifier.plan(P, { taskId, attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'plan', checks })
  emit({ event: 'planned', planId: plan.planId, candidateId: cap.candidateId })
  if (cfg.scenario === 'capture') setInterval(() => {}, 1000)   // stay alive holding the lock
  if (cfg.scenario === 'run-long') { await verifier.runCheck(P, { taskId, planId: plan.planId, checkId: 'long' }); emit({ event: 'unexpected-survival' }) }
  if (cfg.scenario === 'verdict-kill') { await verifier.runCheck(P, { taskId, planId: plan.planId, checkId: 'candidate-integrity' }); verifier.finalize(P, { taskId, planId: plan.planId }); emit({ event: 'unexpected-survival' }) }
  if (cfg.scenario === 'review-kill') {
    const base = createResponsesTransport({ baseURL: cfg.baseURL, getApiKey: () => 'synthetic-test-credential-not-a-secret' })
    const transport = { call: async (request, signal) => { const r = await base.call(request, signal); emit({ event: 'provider-responded' }); kill(); return r } }
    const reviewer = createReviewer({ verifier, admission, store, snapshotsDir, transport })
    await verifier.runCheck(P, { taskId, planId: plan.planId, checkId: 'candidate-integrity' })
    await reviewer.runReview(P, { taskId, planId: plan.planId, checkId: 'review', reviewer: { agentId: 'rev1', role: 'reviewer', budgetId: rev.budgetId, provider: 'local', model: 'rev-local' } })
    emit({ event: 'unexpected-survival' })
  }
})().catch((error) => { emit({ event: 'child-error', error: String(error && error.stack || error) }); process.exit(2) })
`

function spawnChild(config) {
  const child = childProcess.spawn(NODE, ['-e', CHILD, JSON.stringify({ appRoot, models: MODELS, roles: ROLES, ...config })], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, AIH_HOST_APP: appRoot } })
  const events = []; const waiters = []; let exited = null; let buffer = ''
  const flush = () => { for (const w of waiters.splice(0)) w() }
  child.stdout.on('data', (chunk) => { buffer += String(chunk); let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line) { events.push(JSON.parse(line)); flush() } } })
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => { exited = { code, signal }; flush(); resolve(exited) }))
  const next = (name, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for ' + name + '; saw ' + JSON.stringify(events))), timeoutMs)
    const check = () => { const f = events.findIndex((e) => e.event === name); if (f >= 0) { clearTimeout(timer); resolve(events.splice(f, 1)[0]); return } if (exited) { clearTimeout(timer); reject(new Error('child exited ' + JSON.stringify(exited) + ' before ' + name + '; saw ' + JSON.stringify(events))); return } waiters.push(check) }
    check()
  })
  return { events, next, exit, kill: () => child.kill('SIGKILL') }
}
function dirs(label) {
  const base = fs.mkdtempSync(path.join(scratch, label + '-'))
  const dataRoot = path.join(base, 'data'); const workspace = path.join(base, 'ws')
  fs.mkdirSync(dataRoot, { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'candidate\n'); fs.writeFileSync(path.join(workspace, 'b.txt'), 'more\n')
  return { dataRoot, workspace, marker: path.join(base, 'marker.txt'), sbx: path.join(base, 'sbx') }
}
/** The check's marker(s), wherever its sandbox's private temp directory is under this case's temp base. */
function markers(d) { const out = []; const walk = (p) => { let e = []; try { e = fs.readdirSync(p, { withFileTypes: true }) } catch { return } for (const x of e) { const f = path.join(p, x.name); if (x.isDirectory()) walk(f); else if (x.name === 'check-marker.txt') out.push(fs.readFileSync(f, 'utf8')) } }; walk(d.sbx); return out.join('') }
async function takeOver(dataRoot, catalog) {
  const lock = await ownership.acquireHostOwnership({ dataRoot, appRoot, build: 'parent' })
  assert.equal(lock.state, 'held', 'the dead host\'s lock must be free')
  const fence = { held: () => true, generation: () => lock.generation }
  const store = createTaskStore({ dataRoot, fence }); store.open()
  const admission = createAdmission({ store, fence, models: createModelPolicy({ catalog: MODELS }), policy: { roles: ROLES } })
  const verifier = createVerifier({ store, fence, snapshotsDir: path.join(store.root, 'snapshots'), catalog, sandbox: createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [dataRoot], tempBase: path.join(path.dirname(dataRoot), 'sbx') }) })
  return { lock, store, admission, verifier }
}
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

async function main() {
  // 1. SIGKILL while a real check process is running.
  {
    const d = dirs('running')
    const catalog = catalogFor(d.marker)
    const child = spawnChild({ ...d, catalog, scenario: 'run-long', tag: 'a', checks: [{ checkId: 'long', required: true }] })
    assert.equal((await child.next('ownership')).state, 'held')
    const planned = await child.next('planned'); const ids = await child.next('task').catch(() => null); void ids
    const deadline = Date.now() + 20000
    while (!markers(d) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    assert.ok(markers(d), 'the real check process started')
    const pid = Number(/start:(\d+)/.exec(markers(d))[1])
    child.kill(); assert.equal((await child.exit).signal, 'SIGKILL')
    try { process.kill(-pid, 'SIGKILL') } catch { /* group already gone */ }
    const { lock, store, verifier } = await takeOver(d.dataRoot, catalog)
    const task = store.list(P)[0]
    const states = verifier.checkStates(P, task.taskId, planned.planId)
    assert.equal(states.find((s) => s.checkId === 'long').state, 'running', 'a durable start without a result is running, never pass')
    assert.equal(verifier.stateOf(P, task.taskId, planned.candidateId).state, 'running')
    const report = verifier.recover(P)
    assert.deepEqual(report.interrupted, [{ planId: planned.planId, checkId: 'long' }]); assert.equal(report.verdicts[0].outcome, 'interrupted')
    assert.equal(verifier.stateOf(P, task.taskId, planned.candidateId).state, 'interrupted')
    const rerun = await verifier.runCheck(P, { taskId: task.taskId, planId: planned.planId, checkId: 'long' })
    assert.ok(['plan-finalized', 'check-already-started'].includes(rerun.code))
    assert.equal((markers(d).match(/start:/g) || []).length, 1, 'the check was executed exactly once, never replayed')
    await lock.release()
    pass('REAL: SIGKILL while a real check process runs: durable start without result is running (never pass), recovery interrupts the check and plan, the command is never re-run')
  }

  // 2. SIGKILL in the middle of capturing a snapshot.
  {
    const d = dirs('capture')
    const catalog = catalogFor(d.marker)
    const child = spawnChild({ ...d, catalog, scenario: 'capture', tag: 'b', snapshotKill: 'after-blobs', checks: [] })
    assert.equal((await child.next('ownership')).state, 'held'); const t = await child.next('task')
    assert.equal((await child.exit).signal, 'SIGKILL'); assert.equal(child.events.some((e) => e.event === 'captured'), false)
    const { lock, store, verifier } = await takeOver(d.dataRoot, catalog)
    const dirSnap = path.join(store.root, 'snapshots')
    assert.ok(fs.readdirSync(dirSnap).some((n) => n.startsWith('.tmp-')), 'the dead capture left only a temporary directory')
    assert.equal(fs.readdirSync(dirSnap).filter((n) => !n.startsWith('.tmp-')).length, 0, 'nothing was published')
    assert.equal(store.getTask(P, t.taskId).attempts[0].candidate, null, 'no candidate from a partial capture')
    const report = verifier.recover(P); assert.equal(report.partialSnapshotsRemoved, 1)
    const cap = verifier.captureCandidate(P, { taskId: t.taskId, attemptId: t.attemptId, git: false })
    assert.equal(cap.ok, true); assert.equal(fs.readdirSync(dirSnap).length, 1)
    await lock.release()
    pass('REAL: SIGKILL during snapshot capture: only a temporary directory remains, no candidate is registered, recovery removes it and a retry succeeds')
  }

  // 3. SIGKILL in the middle of writing the verdict.
  {
    const d = dirs('verdict')
    const catalog = catalogFor(d.marker)
    const child = spawnChild({ ...d, catalog, scenario: 'verdict-kill', tag: 'c', storeKill: { point: 'mid-write', type: 'verification_verdict' }, checks: [] })
    assert.equal((await child.next('ownership')).state, 'held'); const t = await child.next('task'); const planned = await child.next('planned')
    assert.equal((await child.exit).signal, 'SIGKILL')
    const { lock, store, verifier, admission } = await takeOver(d.dataRoot, catalog)
    assert.equal(store.getTask(P, t.taskId).health, 'torn-tail')
    admission.recover(P); verifier.recover(P)
    const v = store.getTask(P, t.taskId)
    assert.equal(v.health, 'ok'); assert.equal(v.verifications[0].verdict, null, 'a torn verdict never existed')
    const fin = verifier.finalize(P, { taskId: t.taskId, planId: planned.planId })
    assert.equal(fin.outcome, 'passed'); assert.equal(store.verifyIntegrity(P).every((r) => r.ok), true)
    await lock.release()
    pass('REAL: SIGKILL mid-write of the verdict: torn tail repaired, no verdict existed, finalizing again records exactly one verdict from the durable evidence')
  }

  // 4. A real reviewer provider answered, then the process died before settlement.
  {
    const requests = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body); requests.push(parsed)
        const text = parsed.input
        const reviewNonce = /reviewNonce: (\S+)/.exec(text)[1]
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ id: 'r1', model: 'rev-local', output_text: JSON.stringify({ reviewNonce, verdict: 'pass', summary: 'fine', findings: [] }), usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } }))
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const baseURL = 'http://127.0.0.1:' + server.address().port
    const d = dirs('review')
    const catalog = catalogFor(d.marker)
    const child = spawnChild({ ...d, catalog, baseURL, scenario: 'review-kill', tag: 'd', checks: [{ checkId: 'review', kind: 'review', required: true }] })
    assert.equal((await child.next('ownership')).state, 'held'); const t = await child.next('task'); const planned = await child.next('planned')
    await child.next('provider-responded'); assert.equal((await child.exit).signal, 'SIGKILL')
    assert.equal(requests.length, 1); assert.match(requests[0].input, /a\.txt/); assert.match(requests[0].input, /\nreviewNonce: [0-9A-HJKMNP-TV-Z]{8}\n/); assert.ok(!requests[0].input.includes(planned.candidateId), 'the short Controller-bound nonce replaces the long candidate id')
    const { lock, store, admission, verifier } = await takeOver(d.dataRoot, catalog)
    assert.equal(verifier.checkStates(P, t.taskId, planned.planId).find((s) => s.checkId === 'review').state, 'running')
    const a = admission.recover(P)
    assert.equal(a.heldUncertain.length, 1, 'N02 holds the possibly-executed review call as uncertain')
    const v = verifier.recover(P)
    assert.deepEqual(v.interrupted, [{ planId: planned.planId, checkId: 'review' }]); assert.equal(v.verdicts[0].outcome, 'interrupted')
    assert.equal(store.getTask(P, t.taskId).state, 'held')
    const op = admission.status(P, t.taskId).operations[0]
    assert.equal(op.state, 'uncertain'); assert.ok(op.charge.tokens > 0, 'the review stays charged')
    assert.equal(requests.length, 1, 'recovery made no second reviewer request')
    await lock.release(); server.close()
    pass('REAL: a real HTTP reviewer answered and the process died before settlement: the review is interrupted, the N02 permit is uncertain/held and charged, the plan is interrupted, no second reviewer request')
  }

  // 5. A second host process cannot capture, plan or run.
  {
    const d = dirs('contender')
    const catalog = catalogFor(d.marker)
    const holder = spawnChild({ ...d, catalog, scenario: 'capture', tag: 'e', checks: [] })
    await holder.next('ownership'); const t = await holder.next('task'); await holder.next('captured')
    const rival = spawnChild({ ...d, catalog, scenario: 'contender', tag: 'f', taskId: t.taskId, attemptId: t.attemptId })
    assert.equal((await rival.next('ownership')).state, 'contended')
    const r = await rival.next('capture-result'); assert.deepEqual([r.ok, r.code], [false, 'host-not-owner'])
    await rival.exit; holder.kill(); await holder.exit
    pass('REAL: a second host process (lock contended) cannot capture a candidate and writes nothing')
  }

  console.log('NexusNovaVerification.RealProcess: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

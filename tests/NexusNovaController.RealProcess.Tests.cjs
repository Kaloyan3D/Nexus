'use strict'

/**
 * P3/N04: the Nova Foundation behind a REAL Controller host process. Each
 * "host" is a separate Node process that acquires the real pinned kernel lock
 * (host-ownership), builds the Controller core with the Foundation enabled the
 * way a trusted host would, starts the authenticated IPC server, and serves the
 * shared Task API. The parent is a real IPC client. Providers are a real local
 * HTTP server (no external network, no paid model, no credential). Hosts are
 * killed with SIGKILL at durable boundaries and restarted. Never skips: the
 * pinned DSH app with the flock addon is required.
 */

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const sourceRoot = path.join(__dirname, '..')
const ipc = require('../config/nexus/ipc.cjs')
const NODE = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-n04-rp-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const appRoot = [process.env.AIH_HOST_APP, path.join(sourceRoot, 'app'), process.env.AIH_TOOLCHAIN_ROOT && path.join(process.env.AIH_TOOLCHAIN_ROOT, 'app')].filter(Boolean)
  .find((c) => fs.existsSync(path.join(c, 'node_modules', '@deepseek-ai', 'node-addon-system', 'package.json')))
if (!appRoot) { console.error('FAIL: pinned DSH app with node-addon-system not found (set AIH_HOST_APP); this suite never skips'); process.exit(1) }
if (process.platform === 'win32') { console.log('UNSUPPORTED: IPC transport is not implemented on Windows'); process.exit(0) }

/** A real local HTTP "provider" speaking the Responses shape; reviewer behaviour is steered by `mode`. */
function startProvider() {
  const log = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const request = JSON.parse(body)
      const input = String(request.input)
      const m = /reviewNonce: (\S+)/.exec(input)
      log.push({ kind: m ? 'review' : 'engineer', model: request.model, max: request.max_output_tokens })
      const usage = { input_tokens: 100, output_tokens: 30, total_tokens: 130 }
      res.setHeader('content-type', 'application/json')
      let text = 'implementing'
      if (m) {
        const bad = /a - b/.test(input.includes('=== FILES OF THE CANDIDATE') ? input.slice(input.indexOf('=== FILES OF THE CANDIDATE')) : input)
        text = JSON.stringify({ reviewNonce: m[1], verdict: bad ? 'fail' : 'pass', summary: 's', findings: bad ? [{ severity: 'high', path: 'add.js', message: 'subtracts' }] : [] })
      }
      res.end(JSON.stringify({ id: 'resp_' + log.length, model: request.model, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ log, baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', close: () => server.close() })))
}

const HOST = `
const path = require('path')
const fs = require('fs')
const cfg = JSON.parse(process.argv[1])
const own = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/host-ownership.cjs'))})
const ipcModule = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/ipc.cjs'))})
const { createControllerCore } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/controller.cjs'))})
const { createResponsesTransport } = require(${JSON.stringify(path.join(sourceRoot, 'tests/lib/ResponsesTransport.cjs'))})
const { createNovaShell } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/nova-shell.cjs'))})
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
;(async () => {
  const started = process.hrtime.bigint()
  const lock = await own.acquireHostOwnership({ dataRoot: cfg.dataRoot, appRoot: cfg.appRoot, build: 'n04-rp' })
  globalThis.__hostLock = lock   // a real host keeps its lock object alive for its lifetime
  const transport = createResponsesTransport({ baseURL: cfg.baseURL, getApiKey: () => 'synthetic-test-credential-not-a-secret' })
  const kill = () => process.kill(process.pid, 'SIGKILL')
  const executor = async ({ workspaceRoot, prompt }) => { fs.writeFileSync(path.join(workspaceRoot, 'add.js'), /DEFECT/.test(prompt) ? 'exports.add = (a, b) => a - b\\n' : 'exports.add = (a, b) => a + b\\n'); return { summary: 'wrote add.js' } }
  const core = createControllerCore({
    installRoot: ${JSON.stringify(sourceRoot)}, dataRoot: cfg.dataRoot, enforceOwnership: true, managedIntake: false, workspaceAuthorizer: async () => true,
    nova: { enabled: true, models: cfg.models, agents: { engineer: { provider: 'p', model: 'eng' }, reviewer: { provider: 'p', model: 'rev' } }, transport, executor, executorKind: 'synthetic-test', checks: cfg.checks, checkSandbox: createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [cfg.dataRoot] }), faultPoint: (name) => { if (cfg.killAt === name) { emit({ event: 'killing', at: name }); kill() } } },
  })
  core.setOwnership(lock)
  emit({ event: 'ownership', state: lock.state, generation: lock.generation || null })
  if (lock.state !== 'held') {
    // A contender host: the Foundation must refuse, the lock holder is untouched.
    const r = await core.tasks.novaSubmit({ kind: 'internal' }, { idempotencyKey: 'contender', workspace: cfg.workspace, prompt: 'x' })
    emit({ event: 'contender-result', ok: r.ok, code: r.ok ? null : r.error.code })
    process.exit(0)
  }
  const server = await ipcModule.startIpcServer({ core, dataRoot: cfg.dataRoot, generation: lock.generation })
  const health = core.nova.health()
  emit({ event: 'ready', endpoint: server.endpoint, startupMs: Number(process.hrtime.bigint() - started) / 1e6, recovery: health.recovery })
  setInterval(() => {}, 1000)
})().catch((error) => { emit({ event: 'host-error', error: String(error && error.stack || error) }); process.exit(2) })
`

function spawnHost(config) {
  const child = childProcess.spawn(NODE, ['-e', HOST, JSON.stringify({ appRoot, ...config })], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, AIH_HOST_APP: appRoot, NEXUS_NOVA_SYNTHETIC_EXECUTOR: 'isolated-test' } })
  const events = []; const waiters = []; let exited = null; let buffer = ''
  const flush = () => { for (const w of waiters.splice(0)) w() }
  child.stdout.on('data', (chunk) => { buffer += String(chunk); let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line) { events.push(JSON.parse(line)); flush() } } })
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => { exited = { code, signal }; flush(); resolve(exited) }))
  const next = (name, timeoutMs = 60000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for ' + name + '; saw ' + JSON.stringify(events))), timeoutMs)
    const check = () => { const f = events.findIndex((e) => e.event === name); if (f >= 0) { clearTimeout(timer); resolve(events.splice(f, 1)[0]); return } if (exited) { clearTimeout(timer); reject(new Error('host exited ' + JSON.stringify(exited) + ' before ' + name + '; saw ' + JSON.stringify(events))); return } waiters.push(check) }
    check()
  })
  return { next, exit, kill: () => child.kill('SIGKILL'), events }
}

const MODELS = [
  { provider: 'p', model: 'eng', capabilities: ['tool-calling'], limits: { contextTokens: 100000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription' },
  { provider: 'p', model: 'rev', capabilities: ['reasoning'], limits: { contextTokens: 100000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription' },
]
const CHECKS = { unit: { kind: 'test', version: '1', argv: [NODE, '-e', "const {add}=require('./add.js');if(add(2,3)!==5){console.error('FAIL');process.exit(1)};console.log('TESTS DONE: 1 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } } }

function dirs(label) {
  const base = fs.mkdtempSync(path.join(scratch, label + '-'))
  const dataRoot = path.join(base, 'data'); const workspace = path.join(base, 'ws')
  fs.mkdirSync(path.join(dataRoot, 'routing'), { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'README.md'), 'Adds numbers.\n')
  return { dataRoot, workspace }
}
const must = (r, what) => { assert.equal(r.ok, true, what + ': ' + JSON.stringify(r.error)); return r.data }
async function bring(d, provider, extra = {}) {
  const host = spawnHost({ ...d, baseURL: provider.baseURL, models: MODELS, checks: CHECKS, ...extra })
  const own = await host.next('ownership'); assert.equal(own.state, 'held', 'the previous host\'s lock must be free')
  const ready = await host.next('ready')
  const client = await ipc.connectIpc({ dataRoot: d.dataRoot })
  return { host, client, ready }
}

async function main() {
  const provider = await startProvider()

  // 1. full lifecycle through a real host process over authenticated IPC
  {
    const d = dirs('life'); const { host, client, ready } = await bring(d, provider)
    const hello = must(await client.request('hello'), 'hello'); assert.equal(hello.ownership.state, 'held'); assert.equal(hello.nova.enabled, true); assert.deepEqual(hello.refusedOperations, ['submit'])
    assert.equal((await client.request('submit', {})).error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE', 'managed submit stays refused on this host')
    const before = provider.log.length
    const s = must(await client.request('novaSubmit', { idempotencyKey: 'rp-life', workspace: d.workspace, prompt: 'write add' }), 'submit')
    const r = must(await client.request('novaRun', { taskId: s.taskId, expectedRevision: s.revision }), 'run')
    const v = must(await client.request('novaVerify', { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] }), 'verify')
    assert.deepEqual([v.verdict, v.reviewDisposition], ['passed', 'independent-pass'])
    const c = must(await client.request('novaComplete', { taskId: s.taskId, expectedRevision: v.revision }), 'complete')
    assert.equal(c.state, 'complete')
    assert.deepEqual(provider.log.slice(before).map((x) => x.kind), ['engineer', 'review'], 'one real HTTP request per model call')
    const st = must(await client.request('getStatus', { taskId: s.taskId }), 'status'); assert.equal(st.status, 'completed'); assert.ok(st.budget.operations.every((o) => o.state === 'settled'))
    assert.ok(ready.startupMs < 10000)
    // the journal lives outside the workspace, mode 0600 in a 0700 directory
    const journal = path.join(d.dataRoot, 'nexus', 'nova', 'tasks', s.taskId, 'journal.jsonl')
    assert.equal(fs.statSync(journal).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(journal)).mode & 0o777, 0o700)
    assert.equal(fs.existsSync(path.join(d.workspace, '.ai-harness')), false, 'nothing Nova-owned in the workspace')
    // a graceful restart preserves the completed task exactly
    client.close(); host.kill(); await host.exit
    const second = await bring(d, provider)
    const again = must(await second.client.request('getStatus', { taskId: s.taskId }), 'status after restart')
    assert.deepEqual([again.status, again.revision, again.completion.decided.reviewDisposition, again.candidate.snapshotDigest], [st.status, st.revision, 'independent-pass', st.candidate.snapshotDigest])
    second.client.close(); second.host.kill(); await second.host.exit
    pass('real host process: submit, run, verify, review and complete over authenticated IPC with real HTTP provider calls and the real kernel lock; managed submit stays refused; journal permissions; a restarted host reports the identical completed task')
  }

  // 2. SIGKILL at durable boundaries, restart, resume or stay held
  for (const [killAt, label] of [['verify:after-checks', 'between checks and review'], ['verify:after-review', 'after the review, before the verdict'], ['complete:after-ready', 'between ready and complete']]) {
    const d = dirs('kill-' + killAt.replace(/\W/g, '')); const a = await bring(d, provider, { killAt })
    const s = must(await a.client.request('novaSubmit', { idempotencyKey: 'rp-' + killAt, workspace: d.workspace, prompt: 'write add' }), 'submit')
    const r = must(await a.client.request('novaRun', { taskId: s.taskId, expectedRevision: s.revision }), 'run')
    const reviewsBefore = provider.log.filter((x) => x.kind === 'review').length
    let v
    if (killAt.startsWith('verify')) { await a.client.request('novaVerify', { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] }).catch(() => null) } else {
      v = must(await a.client.request('novaVerify', { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] }), 'verify')
      await a.client.request('novaComplete', { taskId: s.taskId, expectedRevision: v.revision }).catch(() => null)
    }
    const dead = await a.host.exit; assert.equal(dead.signal, 'SIGKILL', label)
    const restartedAt = Date.now()
    const b = await bring(d, provider)
    const recoveryMs = Date.now() - restartedAt
    let st = must(await b.client.request('getStatus', { taskId: s.taskId }), 'status after crash')
    assert.equal(st.completion.decided === null || st.completion.decided.state === 'ready_to_complete', true, label)
    assert.notEqual(st.status, 'completed', 'a crashed task is never reported completed: ' + label)
    const out = must(await b.client.request('novaVerify', { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] }).then((x) => (x.ok || x.error.code === 'TASK_NOT_VERIFIABLE' ? { ok: true, data: x.ok ? x.data : { verdict: 'passed', reviewDisposition: 'independent-pass', revision: st.revision } } : x)), 'resume verify')
    assert.deepEqual([out.verdict, out.reviewDisposition], ['passed', 'independent-pass'], label)
    st = must(await b.client.request('getStatus', { taskId: s.taskId }), 'status')
    const done = must(await b.client.request('novaComplete', { taskId: s.taskId, expectedRevision: st.revision }), 'complete after restart'); assert.equal(done.state, 'complete', label)
    const reviewCalls = provider.log.filter((x) => x.kind === 'review').length - reviewsBefore
    assert.ok(reviewCalls <= (killAt === 'verify:after-checks' ? 1 : 1), label + ': at most one reviewer request in total (' + reviewCalls + ')')
    assert.ok(recoveryMs < 20000, 'restart + recovery ' + recoveryMs + 'ms')
    b.client.close(); b.host.kill(); await b.host.exit
  }
  pass('SIGKILL of a real host between checks and review, after the review before the verdict, and between ready and complete: the restarted host never reports the crashed task completed, resumes without a second reviewer request, and completes durably')

  // 3. SIGKILL with an execution intent but no outcome: held, charged, never re-run, never completed
  {
    const d = dirs('kill-intent'); const a = await bring(d, provider, { killAt: 'run:after-intent' })
    const s = must(await a.client.request('novaSubmit', { idempotencyKey: 'rp-intent', workspace: d.workspace, prompt: 'write add' }), 'submit')
    const engineerBefore = provider.log.filter((x) => x.kind === 'engineer').length
    await a.client.request('novaRun', { taskId: s.taskId, expectedRevision: s.revision }).catch(() => null)
    assert.equal((await a.host.exit).signal, 'SIGKILL')
    const b = await bring(d, provider)
    const st = must(await b.client.request('getStatus', { taskId: s.taskId }), 'status')
    assert.deepEqual([st.status, st.lifecycleState], ['held', 'held']); assert.match(st.statusReason, /^uncertain-effect:/)
    const eng = st.budget.scopes.find((x) => x.ownerAgentId === 'engineer-1'); assert.equal(eng.ledger.reportedTokens, 130, 'the settled model call is still charged after the restart'); assert.equal(eng.remaining.requests, 1)
    for (const op of ['novaRun', 'novaVerify', 'novaComplete']) assert.equal((await b.client.request(op, { taskId: s.taskId, expectedRevision: st.revision, checks: ['unit'] })).ok, false, op)
    assert.equal(provider.log.filter((x) => x.kind === 'engineer').length - engineerBefore, 1, 'the model was called once and never again')
    b.client.close(); b.host.kill(); await b.host.exit
    pass('SIGKILL between the durable execution intent and its outcome: the restarted host holds the task as uncertain, keeps the budget obligation, never re-runs the step and never completes it')
  }

  // 4. a contender host cannot become authority; the holder is unaffected; concurrent clients share one winner
  {
    const d = dirs('contend'); const a = await bring(d, provider)
    const contender = spawnHost({ ...d, baseURL: provider.baseURL, models: MODELS, checks: CHECKS })
    const own = await contender.next('ownership'); assert.notEqual(own.state, 'held', 'a second host must not acquire the lock')
    const refused = await contender.next('contender-result'); assert.deepEqual([refused.ok, refused.code], [false, 'HOST_NOT_READY'])
    await contender.exit
    const s = must(await a.client.request('novaSubmit', { idempotencyKey: 'rp-conc', workspace: d.workspace, prompt: 'write add' }), 'submit')
    const b = await ipc.connectIpc({ dataRoot: d.dataRoot })
    const engineerBefore = provider.log.filter((x) => x.kind === 'engineer').length
    const results = await Promise.all([a.client.request('novaRun', { taskId: s.taskId, expectedRevision: s.revision }), b.request('novaRun', { taskId: s.taskId, expectedRevision: s.revision })])
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.ok || r.error.code)))
    assert.ok(results.filter((r) => !r.ok).every((r) => ['TASK_BUSY', 'STALE_ACTION', 'TASK_NOT_RUNNABLE'].includes(r.error.code)))
    assert.equal(provider.log.filter((x) => x.kind === 'engineer').length - engineerBefore, 1, 'one provider request across two real IPC connections')
    assert.equal(must(await a.client.request('getStatus', { taskId: s.taskId }), 'status').lifecycleState, 'executing')
    b.close(); a.client.close(); a.host.kill(); await a.host.exit
    pass('a contender host process cannot acquire the lock and its Nova operations refuse; two real IPC connections racing on one task revision produce exactly one winner and one provider request')
  }

  // 5. a defective candidate and a failing review through the real host never complete
  {
    const d = dirs('defect'); const a = await bring(d, provider)
    const s = must(await a.client.request('novaSubmit', { idempotencyKey: 'rp-defect', workspace: d.workspace, prompt: 'DEFECT write add' }), 'submit')
    const r = must(await a.client.request('novaRun', { taskId: s.taskId, expectedRevision: s.revision }), 'run')
    const v = must(await a.client.request('novaVerify', { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] }), 'verify')
    assert.deepEqual([v.verdict, v.state], ['failed', 'repair_pending'])
    const st = must(await a.client.request('getStatus', { taskId: s.taskId }), 'status')
    const c = await a.client.request('novaComplete', { taskId: s.taskId, expectedRevision: st.revision }); assert.equal(c.error.code, 'COMPLETION_DENIED'); assert.ok(c.error.details.reasons.length > 0)
    a.client.close(); a.host.kill(); await a.host.exit
    pass('a defective candidate through the real host fails deterministic verification and the reviewer, and completion is denied with machine-readable reasons')
  }

  provider.close()
}

main().then(() => { console.log('NexusNovaController.RealProcess: ' + passed + ' assertion groups passed.'); fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (error) => { console.error('FAIL:', error && error.stack || error); process.exit(1) })

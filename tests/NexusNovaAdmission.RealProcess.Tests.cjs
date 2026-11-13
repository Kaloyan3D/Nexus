'use strict'

/**
 * P3/N02: REAL process evidence for admission and budget recovery. Real child
 * processes, the real pinned kernel lock (host-ownership), real SIGKILL, and a
 * real local HTTP provider reached through the trusted adapter (so "crash after
 * the provider responded but before settlement" is an actual dead process
 * after an actual response, not a latched flag). No external network, no paid
 * model, no credential. Never skips: the pinned DSH app with the flock addon is
 * required.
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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-adm-rp-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }
const appRoot = [process.env.AIH_HOST_APP, path.join(sourceRoot, 'app'), process.env.AIH_TOOLCHAIN_ROOT && path.join(process.env.AIH_TOOLCHAIN_ROOT, 'app')].filter(Boolean)
  .find((c) => fs.existsSync(path.join(c, 'node_modules', '@deepseek-ai', 'node-addon-system', 'package.json')))
if (!appRoot) { console.error('FAIL: pinned DSH app with node-addon-system not found (set AIH_HOST_APP); this suite never skips'); process.exit(1) }

const CATALOG = [{ provider: 'local', model: 'm-local', capabilities: ['tool-calling'], limits: { contextTokens: 100000, maxOutputTokens: 4000 }, usageReporting: 'provider', billing: 'subscription', pricing: null }]
const ROLES = { engineer: { operations: ['model-call'], tools: '*', capabilities: ['tool-calling'] } }

const CHILD = `
const own = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/host-ownership.cjs'))})
const { createTaskStore } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/task-store.cjs'))})
const { createModelPolicy } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/model-eligibility.cjs'))})
const { createAdmission } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/admission.cjs'))})
const { createModelCallAdapter } = require(${JSON.stringify(path.join(sourceRoot, 'config/nexus/model-call-adapter.cjs'))})
const { createResponsesTransport } = require(${JSON.stringify(path.join(sourceRoot, 'tests/lib/ResponsesTransport.cjs'))})
const cfg = JSON.parse(process.argv[1])
const P = { kind: 'internal' }
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
;(async () => {
  const lock = await own.acquireHostOwnership({ dataRoot: cfg.dataRoot, appRoot: cfg.appRoot, build: 'child' })
  emit({ event: 'ownership', state: lock.state })
  const fence = { held: () => lock.state === 'held', generation: () => lock.generation || null }
  const faultPoint = (name, ctx) => { if (cfg.killAt && name === cfg.killAt.point && ctx.type === cfg.killAt.type) process.kill(process.pid, 'SIGKILL') }
  const store = createTaskStore({ dataRoot: cfg.dataRoot, fence, faultPoint }); store.open()
  const models = createModelPolicy({ catalog: cfg.catalog })
  const admission = createAdmission({ store, fence, models, policy: { roles: cfg.roles } })
  emit({ event: 'opened', writable: store.health().writable })
  if (cfg.scenario === 'contender') {
    const d = admission.admit(P, { taskId: cfg.taskId, attemptId: cfg.attemptId, expectedRevision: 1, idempotencyKey: 'c1', principalId: 'owner', agent: { agentId: 'lead', role: 'engineer' }, budgetId: cfg.budgetId, operation: 'model-call', provider: 'local', model: 'm-local', workspaceId: 'ws-1', expected: { inputTokensUpperBound: 10, maxOutputTokens: 10 } })
    emit({ event: 'decision', decision: d.decision, reason: d.reason }); return
  }
  const created = store.createTask(P, { principalId: 'owner', idempotencyKey: 'rp-' + cfg.tag, mode: 'nova-simple', workspace: { id: 'ws-1', root: cfg.workspace }, request: {} })
  const taskId = created.taskId
  const opened = store.openAttempt(P, { taskId, expectedRevision: 1, opKey: 'open' })
  const root = admission.allocate(P, { taskId, expectedRevision: 2, opKey: 'root', parentBudgetId: null, ownerAgentId: 'lead', limits: { requests: 20, tokens: 100000, concurrent: 8 } })
  const rev = () => store.getTask(P, taskId).revision
  const admit = (key, over = {}) => admission.admit(P, { taskId, attemptId: opened.attemptId, expectedRevision: rev(), idempotencyKey: key, principalId: 'owner', agent: { agentId: 'lead', role: 'engineer' }, budgetId: root.budgetId, operation: 'model-call', provider: 'local', model: 'm-local', workspaceId: 'ws-1', expected: { inputTokensUpperBound: 100, maxOutputTokens: 100 }, ...over })
  const ids = { taskId, attemptId: opened.attemptId, budgetId: root.budgetId }
  if (cfg.scenario === 'reserve-then-start') {
    const reservedOnly = admit('a'); const running = admit('b')
    admission.begin(P, running.permit)
    emit({ event: 'ready', ...ids, reservedOnly: reservedOnly.permit.permitId, running: running.permit.permitId })
    setInterval(() => {}, 1000)
  } else if (cfg.scenario === 'kill-mid-reservation') {
    emit({ event: 'ready', ...ids })
    admit('torn')            // killAt mid-write of the reservation record
    emit({ event: 'unexpected-survival' })
  } else if (cfg.scenario === 'kill-after-response') {
    const base = createResponsesTransport({ baseURL: cfg.baseURL, getApiKey: () => 'synthetic-test-credential-not-a-secret' })
    const transport = { call: async (request, signal) => { const r = await base.call(request, signal); emit({ event: 'provider-responded', text: r.text }); process.kill(process.pid, 'SIGKILL'); return r } }
    const adapter = createModelCallAdapter({ admission, transport })
    const d = admit('live-ish')
    emit({ event: 'ready', ...ids, permit: d.permit.permitId })
    await adapter.run(d.permit, { taskId }, { input: 'hello' })
    emit({ event: 'unexpected-survival' })
  }
})().catch((error) => { emit({ event: 'child-error', error: String(error && error.stack || error) }); process.exit(2) })
`

function spawnChild(config) {
  const child = childProcess.spawn(process.execPath, ['-e', CHILD, JSON.stringify({ appRoot, catalog: CATALOG, roles: ROLES, ...config })], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, AIH_HOST_APP: appRoot } })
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
const dirs = (label) => { const base = fs.mkdtempSync(path.join(scratch, label + '-')); const dataRoot = path.join(base, 'data'); const workspace = path.join(base, 'ws'); fs.mkdirSync(dataRoot, { recursive: true }); fs.mkdirSync(workspace, { recursive: true }); return { dataRoot, workspace } }

async function takeOver(dataRoot) {
  const lock = await ownership.acquireHostOwnership({ dataRoot, appRoot, build: 'parent' })
  assert.equal(lock.state, 'held', 'the dead host\'s lock must be free')
  const fence = { held: () => true, generation: () => lock.generation }
  const store = createTaskStore({ dataRoot, fence }); store.open()
  const admission = createAdmission({ store, fence, models: createModelPolicy({ catalog: CATALOG }), policy: { roles: ROLES } })
  return { lock, store, admission }
}

async function main() {
  // Real local provider (the parent plays "the provider").
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, session: req.headers['x-opencode-session'], body: JSON.parse(body || '{}') })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ id: 'resp_1', model: 'm-local', output_text: 'pong', usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseURL = 'http://127.0.0.1:' + server.address().port

  // 1. SIGKILL with one reservation never started and one started.
  {
    const d = dirs('reserve-start')
    const child = spawnChild({ ...d, scenario: 'reserve-then-start', tag: 'a' })
    assert.equal((await child.next('ownership')).state, 'held')
    const ready = await child.next('ready')
    child.kill(); assert.equal((await child.exit).signal, 'SIGKILL')
    const { lock, admission } = await takeOver(d.dataRoot)
    const before = admission.status(P, ready.taskId)
    assert.deepEqual(before.operations.map((o) => o.state).sort(), ['reserved', 'running'], 'both reservations survived the kill')
    const report = admission.recover(P)
    assert.deepEqual(report.released, [ready.reservedOnly]); assert.deepEqual(report.heldUncertain, [ready.running])
    const after = admission.status(P, ready.taskId)
    assert.equal(after.budgets[ready.budgetId].remaining.requests, 19, 'one request stays charged (possibly executed), one was refunded')
    assert.equal(after.operations.find((o) => o.opId === ready.running).state, 'uncertain')
    const denied = admission.admit(P, { taskId: ready.taskId, attemptId: ready.attemptId, expectedRevision: 1, idempotencyKey: 'x', principalId: 'owner', agent: { agentId: 'lead', role: 'engineer' }, budgetId: ready.budgetId, operation: 'model-call', provider: 'local', model: 'm-local', workspaceId: 'ws-1', expected: { inputTokensUpperBound: 1, maxOutputTokens: 1 } })
    assert.notEqual(denied.decision, 'admitted', 'the held task admits nothing')
    await lock.release()
    pass('REAL: SIGKILL with an unstarted and a started reservation: both durable, the unstarted one is released on restart, the started one stays charged and uncertain/held')
  }

  // 2. SIGKILL in the middle of writing the reservation record.
  {
    const d = dirs('torn-reservation')
    const child = spawnChild({ ...d, scenario: 'kill-mid-reservation', tag: 'b', killAt: { point: 'mid-write', type: 'effect_intent' } })
    await child.next('ownership'); const ready = await child.next('ready')
    assert.equal((await child.exit).signal, 'SIGKILL'); assert.equal(child.events.some((e) => e.event === 'unexpected-survival'), false)
    const { lock, admission, store } = await takeOver(d.dataRoot)
    assert.equal(store.getTask(P, ready.taskId).health, 'torn-tail')
    const report = admission.recover(P)
    assert.equal(report.store.first.tailsRepaired.length, 1)
    const s = admission.status(P, ready.taskId)
    assert.deepEqual(s.operations, []); assert.equal(s.budgets[ready.budgetId].remaining.requests, 20, 'a torn reservation never existed and charges nothing')
    await lock.release()
    pass('REAL: SIGKILL mid-write of a reservation: torn record detected and repaired, nothing charged, nothing admitted')
  }

  // 3. Real provider response, then SIGKILL before settlement.
  {
    const d = dirs('after-response')
    const child = spawnChild({ ...d, scenario: 'kill-after-response', tag: 'c', baseURL })
    await child.next('ownership'); const ready = await child.next('ready')
    const responded = await child.next('provider-responded')
    assert.equal(responded.text, 'pong')
    assert.equal((await child.exit).signal, 'SIGKILL')
    assert.equal(requests.length, 1); assert.equal(requests[0].url, '/responses'); assert.equal(requests[0].body.max_output_tokens, 100, 'the provider saw the permit cap'); assert.equal(requests[0].body.model, 'm-local')
    assert.match(requests[0].session, /^[0-9a-f-]{36}$/)
    const { lock, admission } = await takeOver(d.dataRoot)
    const before = admission.status(P, ready.taskId).operations[0]
    assert.equal(before.state, 'running', 'the start record is durable, there is no settlement')
    const report = admission.recover(P)
    assert.deepEqual(report.heldUncertain, [ready.permit])
    const after = admission.status(P, ready.taskId)
    assert.equal(after.operations[0].state, 'uncertain'); assert.equal(after.operations[0].charge.tokens, 200, 'charged at the reservation bound; the provider response is not assumed to have been unrecorded')
    assert.equal(requests.length, 1, 'recovery made no provider call')
    await lock.release()
    pass('REAL: provider answered, process killed before settlement: the operation is uncertain/held and charged in full, and recovery never contacts the provider again')
  }

  // 4. A contending host cannot admit while the owner lives.
  {
    const d = dirs('contender')
    const holder = spawnChild({ ...d, scenario: 'reserve-then-start', tag: 'd' })
    await holder.next('ownership'); const ready = await holder.next('ready')
    const rival = spawnChild({ ...d, scenario: 'contender', tag: 'e', taskId: ready.taskId, attemptId: ready.attemptId, budgetId: ready.budgetId })
    assert.equal((await rival.next('ownership')).state, 'contended')
    const decision = await rival.next('decision')
    assert.deepEqual([decision.decision, decision.reason], ['admission-unavailable', 'host-not-owner'])
    const size = fs.statSync(path.join(d.dataRoot, 'nexus', 'nova', 'tasks', ready.taskId, 'journal.jsonl')).size
    await rival.exit
    assert.equal(fs.statSync(path.join(d.dataRoot, 'nexus', 'nova', 'tasks', ready.taskId, 'journal.jsonl')).size, size, 'the contender reserved nothing')
    holder.kill(); await holder.exit
    pass('REAL: a second host process (lock contended) is refused admission with host-not-owner and writes nothing')
  }

  server.close()
  console.log('NexusNovaAdmission.RealProcess: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

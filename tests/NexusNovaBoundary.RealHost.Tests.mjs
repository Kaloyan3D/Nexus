// P3/N04 boundary proof on a REAL production-composition DSH host (child
// process, pinned DSH 0.2.2, real Nexus Controller composition, real IPC, the
// real `nexus` CLI entry point and the real GUI task route over HTTP). The
// shipped host never enables the Nova Foundation, so every public entry point
// must refuse Nova operations, accept no way to fabricate execution, write no
// Nova state and leave managed submission and legacy behavior exactly as P2
// left them. No model traffic, no credential, egress blocked.
import { IPC_SUPPORTED, taskOp, assertWindowsCliRefused, declareWindowsIpcGap } from './lib/NexusRealHostPlatform.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.env.NEXUS_TEST_GATEWAY || 'production'
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-managed-realhost-'))
const installRoot = path.join(scratch, 'install')
fs.mkdirSync(installRoot)
for (const entry of fs.readdirSync(root)) if (entry !== 'data') fs.symlinkSync(path.join(root, entry), path.join(installRoot, entry))
const dataRoot = path.join(installRoot, 'data')
fs.mkdirSync(dataRoot)
for (const name of fs.readdirSync(path.join(root, 'data'))) {
  const from = path.join(root, 'data', name)
  if (['sessions', 'logs', 'aih-state.json', 'routing', 'nexus'].includes(name)) continue
  fs.cpSync(from, path.join(dataRoot, name), { recursive: true })
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
function makeRepo(name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, name + '-')))
  git(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n'); git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
const workspace = makeRepo('ws')
const env = { ...process.env, DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }
delete env.NEXUS_IPC
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const evidence = { mode, platform: process.platform, arch: process.arch, dsh: require(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version, gatewayDigest: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js'))).digest('hex'), scenarios: {} }
const digestOf = (text) => 'sha256:' + crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

/** One child host. */
function startHost(extraEnv = {}) {
  const child = spawn(node, [path.join(root, 'tests', 'lib', 'NexusManagedHost.mjs')], { env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const waiters = []
  let stderr = ''
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
    let index
    while ((index = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, index); out = out.slice(index + 1)
      let message; try { message = JSON.parse(line) } catch { continue }
      lines.push(message)
      for (const waiter of waiters.splice(0)) waiter()
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  async function next(predicate, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = lines.findIndex(predicate)
      if (index >= 0) return lines.splice(index, 1)[0]
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + stderr.slice(-2000))
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const index2 = lines.findIndex(predicate); if (index2 >= 0) return lines.splice(index2, 1)[0]; throw Object.assign(new Error('host exited; stderr: ' + stderr.slice(-2000)), { exited: true }) }
    }
  }
  return {
    child, exited, next,
    send: (line) => child.stdin.write(line + '\n'),
    async report() { child.stdin.write('report\n'); return next((m) => m.type === 'report') },
    async stop() { if (child.exitCode === null && child.signalCode === null) { child.stdin.write('exit\n'); await exited } },
    get stderr() { return stderr },
  }
}

// The CLI resolves the installation from its own location; point it at this
// isolated install through the same layout (scripts/ -> install root).
const cliEntry = path.join(installRoot, 'scripts', 'nexus-cli.cjs')
function nexus(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(node, ['-e', `const cli=require(${JSON.stringify(cliEntry)});const fs=require('fs');const path=require('path');cli.run(process.argv.slice(1),{installRoot:${JSON.stringify(installRoot)},dataRoot:${JSON.stringify(dataRoot)},cwd:${JSON.stringify(workspace)},stdout:(t)=>process.stdout.write(t),stderr:(t)=>process.stderr.write(t),readStdin:()=>Buffer.alloc(0)}).then((c)=>{process.exitCode=c})`, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (c) => { stdout += c }); child.stderr.on('data', (c) => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs || 120000)
    child.on('exit', (code) => { clearTimeout(timer); let json = null; try { json = JSON.parse(stdout) } catch { /* human */ } resolve({ code, json, stdout, stderr }) })
  })
}

/** Owner HTTP client (launch-token cookie) for /api and the GUI task route. */
async function ownerClient(ready) {
  const base = `http://127.0.0.1:${ready.port}/`
  // The host's own launch URL (owner) mints the browser cookie, as the app does.
  const minted = await fetch(ready.authUrl, { redirect: 'manual' })
  const cookie = (minted.headers.get('set-cookie') || '').split(';')[0]
  const headers = { 'content-type': 'application/json', cookie, origin: base.slice(0, -1) }
  return {
    cookie,
    async api(endpoint, args, raw = false) {
      const response = await fetch(base + 'api/' + endpoint, { method: 'POST', headers, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload: { args: raw ? args : { request: args } } }) })
      const text = await response.text(); let body; try { body = JSON.parse(text) } catch { body = { raw: text } }
      const result = body && body.result
      return { status: response.status, ok: Boolean(result && result.ok), code: result && result.error ? result.error.code : null, reason: result && result.error && result.error.details ? result.error.details.reason : null, value: result && result.value }
    },
    async task(operation, input) {
      const response = await fetch(base + 'nexus/tasks/v1/' + operation, { method: 'POST', headers, body: JSON.stringify({ schemaVersion: 1, requestId: crypto.randomUUID(), input }) })
      const text = await response.text()
      let body; try { body = JSON.parse(text) } catch { body = { ok: false, unparsed: text.slice(0, 300), httpStatus: response.status } }
      return { status: response.status, body }
    },
    async raw(pathname, init = {}) { return fetch(base + pathname.replace(/^\//, ''), { ...init, headers: { ...headers, ...(init.headers || {}) } }) },
  }
}

const waitFor = async (fn, label, timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) { const value = await fn(); if (value) return value; if (Date.now() > deadline) throw new Error('timeout: ' + label); await new Promise((r) => setTimeout(r, 250)) }
}
const prompt = (text) => ({ kind: 'text', text, digest: digestOf(text) })

let host = startHost()
let exitCode = 0
const NOVA_OPS = ['novaSubmit', 'novaRun', 'novaVerify', 'novaOverride', 'novaComplete', 'novaCancel']
const NOVA_ID = 'nv_' + 'a'.repeat(32)
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  assert.equal(ready.ownership, 'held')
  const owner = await ownerClient(ready)
  const registered = await owner.api('workspace/create', { path: workspace })
  assert.ok(registered.value && registered.value.workspace && registered.value.workspace.workspaceId, 'workspace registered')
  const inputs = {
    novaSubmit: { idempotencyKey: 'n04-boundary', workspace, prompt: 'write add' },
    novaRun: { taskId: NOVA_ID, expectedRevision: '1' }, novaVerify: { taskId: NOVA_ID, expectedRevision: '1', checks: ['unit'] },
    novaOverride: { taskId: NOVA_ID, expectedRevision: '1', reason: 'r' }, novaComplete: { taskId: NOVA_ID, expectedRevision: '1' }, novaCancel: { taskId: NOVA_ID, expectedRevision: '1' },
  }

  // 1. real GUI HTTP route (launch-token cookie admission, real handler, real Controller)
  for (const op of NOVA_OPS) {
    const r = await owner.task(op, inputs[op])
    assert.equal(r.body.ok, false, op); assert.equal(r.body.error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE', op + ' ' + JSON.stringify(r.body))
    assert.equal(r.body.error.details.reason, 'nova-foundation-disabled', op)
  }
  const gate = await owner.task('getStatus', { taskId: NOVA_ID }); assert.equal(gate.body.error.code, 'MODE_UNAVAILABLE', 'a Nova id stays an explicit refusal, never routed to the legacy ledger')
  assert.equal((await owner.task('novaWriteJournal', {})).body.error.code, 'USAGE', 'no GUI operation writes the journal')
  const forged = await owner.raw('/nexus/tasks/v1/novaRun', { method: 'POST', body: JSON.stringify({ schemaVersion: 1, requestId: 'forged', input: inputs.novaRun, principal: { kind: 'internal' } }) })
  assert.equal((await forged.json()).error.code, 'USAGE', 'a client-supplied principal is refused')
  for (const field of ['executor', 'result', 'evidence', 'permit', 'effect', 'summary']) {
    const r = await owner.task('novaRun', { ...inputs.novaRun, [field]: { forged: true } }); assert.equal(r.body.error.code, 'USAGE', 'novaRun carries no ' + field)
  }
  for (const op of NOVA_OPS) assert.equal((await fetch(`http://127.0.0.1:${ready.port}/nexus/tasks/v1/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401, op + ' needs connection admission')
  pass('real GUI HTTP route: every Nova operation refuses (nova-foundation-disabled), a Nova id is MODE_UNAVAILABLE, unknown/forged/result-carrying requests are USAGE, unadmitted requests are 401')

  // 2. real CLI entry point and real authenticated IPC
  if (IPC_SUPPORTED) {
    for (const args of [['nova', 'run', NOVA_ID, '--json'], ['nova', '--json'], ['novaRun', NOVA_ID, '--json']]) {
      const r = await nexus(args); assert.notEqual(r.code, 0, args.join(' ')); assert.ok(r.json && r.json.ok === false, args.join(' ') + ' ' + r.stdout + r.stderr)
    }
    const status = await nexus(['status', NOVA_ID, '--json']); assert.equal(status.json.error.code, 'USAGE', 'the CLI only accepts task_/nt_ ids and cannot even address a Nova task: ' + status.stdout); assert.equal(status.code, 2)
    const ipc = require(path.join(root, 'config', 'nexus', 'ipc.cjs')); const client = await ipc.connectIpc({ dataRoot })
    try {
      const hello = await client.request('hello'); assert.equal(hello.ok, true); assert.equal('nova' in hello.data, false, 'hello does not advertise Nova'); assert.deepEqual(hello.data.refusedOperations, ['submit'])
      for (const op of NOVA_OPS) { const r = await client.request(op, inputs[op]); assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, 'REQUIRED_CAPABILITY_UNAVAILABLE', 'nova-foundation-disabled'], op) }
      const modes = await client.request('listModes'); assert.ok(modes.data.modes.every((m) => m.id !== 'nova-foundation' && m.submittable === false), 'no Nova mode is listed or submittable')
    } finally { client.close() }
    pass('real CLI entry point: no `nexus nova` command exists (usage error, non-zero exit), `nexus status` cannot address a Nova id (USAGE, exit 2); real IPC: hello does not advertise Nova, every Nova operation refuses, no Nova mode is listed')
  } else {
    await assertWindowsCliRefused(nexus, assert); declareWindowsIpcGap('NexusNovaBoundary.RealHost', 'CLI and IPC Nova refusals')
  }

  // 3. managed submission and legacy surfaces are exactly as P2 left them; nothing Nova-owned exists
  assert.equal(ready.activation.active, false); assert.ok(ready.activation.problems.some((p) => p.startsWith('gateway-hook-unverified')))
  const refused = await owner.task('submit', { idempotencyKey: 'n04-prod', workspace, mode: 'engineering-v2', prompt: prompt('x') })
  assert.equal(refused.body.error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE'); assert.ok(refused.body.error.details.problems.some((p) => p.startsWith('gateway-hook-unverified')), 'standard DSH still refuses managed submission')
  assert.equal(fs.existsSync(path.join(dataRoot, 'nexus', 'nova')), false, 'the production host never creates Nova state')
  const rep = await host.report(); assert.deepEqual(rep.intake, [], 'nothing reserved, created or delivered'); assert.deepEqual(rep.llm.conversation, {})
  pass('standard unpatched DSH still refuses managed submission through the same host; no Nova directory, intake record or model traffic exists after every Nova attempt')
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
  else console.error('scratch kept: ' + scratch)
}
console.log(`NexusNovaBoundary.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

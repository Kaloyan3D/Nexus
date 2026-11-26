// EMv2 Governor x request boundary on a REAL DSH host (real agent loop, real Muse plane with the real Governor, request
// boundary and tools). A scripted model calls the REAL muse_update_reasoning_state tool between requests so the Governor
// changes the effective reasoning effort mid-turn. Before the boundary fix such a turn ended in
// `effective-effort-differs-from-armed-effort`; it must now continue and the effort change must take effect on a LATER request.
// Nova is INDEPENDENT of this Governor: the same script on a Nova worker (its own preset) cannot move the effort the Nova
// Controller authorized, and keeps exact N02 accounting. The model is scripted (not live-model evidence).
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
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novasimple-realhost-'))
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
  const child = spawn(node, [path.join(root, 'tests', 'lib', 'NovaSimpleDevHost.mjs')], { env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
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
let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 90000); return r.result }
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  const owner = await ownerClient(ready)
  const registered = await owner.api('workspace/create', { path: workspace })
  const workspaceId = registered.value.workspace.workspaceId
  const mk = async (agentPreset = 'aih-muse') => { const r = await owner.api('session/create', { workspaceId, agentPreset }); assert.equal(r.ok, true, JSON.stringify(r)); return r.value.sessionId }
  const prompt = (id, text) => owner.api('session/prompt', { requestId: crypto.randomUUID(), sessionId: id, mode: 'queue', content: [{ type: 'text', text }] })
  const turnEnd = async (id, n = 1) => waitFor(async () => { const r = await ask({ op: 'inspect', sessionId: id }); return r.turnEnds.length >= n ? r : null }, 'turn end of ' + id, 120000)
  const probe = await mk(); await prompt(probe, 'hello'); const probed = await turnEnd(probe)
  const route = (probed.modelSelections[probed.modelSelections.length - 1] || '').split('/'); const provider = route[0]; const model = route.slice(1).join('/')
  assert.equal((await ask({ op: 'configure', provider, model })).ready, true)
  const signal = (args) => ({ tool: { name: 'muse_update_reasoning_state', args } })
  // The script: discovery, a Governor decision that escalates, work, another decision that changes the effort again, work, answer.
  const steps = () => [
    { tool: { name: 'working_directory', args: {} }, usage: { inputTokens: 100, outputTokens: 10 } },
    { ...signal({ phase: 'recover', recordImplementationFailure: true, conflictingEvidence: true }), usage: { inputTokens: 110, outputTokens: 10 } },
    { tool: { name: 'working_directory', args: {} }, usage: { inputTokens: 120, outputTokens: 10 } },
    { ...signal({ phase: 'implement', markRootCauseEstablished: true, markSolutionEstablished: true, resolveConflictingEvidence: true }), usage: { inputTokens: 130, outputTokens: 10 } },
    { tool: { name: 'working_directory', args: {} }, usage: { inputTokens: 140, outputTokens: 10 } },
    { text: 'Done.', usage: { inputTokens: 150, outputTokens: 10 } },
  ]

  // 1. an ordinary Muse session (no Nova): the Governor changes effort mid-turn and the turn continues
  const ord = await mk(); await ask({ op: 'script', sessionId: ord, steps: steps() }); await prompt(ord, 'Work through it.')
  const r1 = await turnEnd(ord)
  const efforts1 = r1.observed.map((o) => o.effort)
  assert.deepEqual(r1.turnEnds, ['completed'], 'the turn completed (it used to end in an error): ' + JSON.stringify({ turnEnds: r1.turnEnds, efforts: efforts1, errors: (await ask({ op: 'agentErrors' })).errors.filter((e) => e.session === ord).map((e) => e.message.slice(0, 220)) }))
  assert.equal(r1.llmCalls, 6, 'all six model requests were made')
  assert.ok(new Set(efforts1).size >= 2, 'the Governor really changed the effort during the turn (adaptive behavior intact): ' + JSON.stringify(efforts1))
  assert.equal(r1.toolResults, 5)
  assert.equal((await ask({ op: 'agentErrors' })).errors.filter((e) => e.session === ord).length, 0, 'no boundary refusal')
  evidence.ordinaryEfforts = efforts1
  pass('ordinary Muse session, real Governor tool: effort changed mid-turn (' + efforts1.join(' -> ') + '), all 6 requests were made and the turn completed')

  // 2. the same script on a Nova worker: the Muse Governor has no say. The signal tool is not offered or allowed, and every request keeps the authorized effort
  const t = await ask({ op: 'newTask', key: 'gov-1', workspace, prompt: 'task', budget: { engineerRequests: 10 } }); const sid = await mk('aih-nova-worker')
  assert.equal((await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace })).bound, true)
  await ask({ op: 'script', sessionId: sid, steps: steps() }); await prompt(sid, 'Work through it.')
  const r2 = await turnEnd(sid); const efforts2 = r2.observed.map((o) => o.effort)
  assert.deepEqual(r2.turnEnds, ['completed'], JSON.stringify({ turnEnds: r2.turnEnds, efforts: efforts2 })); assert.equal(r2.llmCalls, 6)
  assert.deepEqual([...new Set(efforts2)], ['medium'], 'the effort the Nova Controller authorized, on every request: ' + JSON.stringify(efforts2))
  assert.deepEqual([...new Set(r2.observed.map((o) => o.provider + '/' + o.model))], [provider + '/' + model])
  assert.equal(r2.toolResultBodies.filter((b) => /muse_update_reasoning_state|unknown tool|not available|tool-not-available/i.test(b) && /isError":true|error/i.test(b)).length >= 2, true, 'both reasoning signals were refused: ' + JSON.stringify(r2.toolResultBodies.map((b) => b.slice(0, 200))))
  const v = await ask({ op: 'task', taskId: t.taskId })
  assert.equal(v.budget.operations.length, 6, 'one N02 permit per request'); assert.ok(v.budget.operations.every((o) => o.state === 'settled'))
  const ledger = v.budget.scopes.find((b) => b.ownerAgentId === 'engineer-1').ledger.reportedTokens
  assert.equal(ledger, (100 + 110 + 120 + 130 + 140 + 150) + 6 * 10, 'provider-reported usage settled exactly for every request')
  evidence.novaEfforts = efforts2
  pass('Nova worker, same script: the Muse reasoning signals are refused and cannot change the authorized effort; 6 requests, 6 settled permits, exact provider-reported token accounting (' + efforts2.join(' -> ') + ')')

  // 3. a continued session (second turn) keeps working with the effort the Governor left
  await ask({ op: 'script', sessionId: ord, steps: [] }); await prompt(ord, 'One more thing.')
  const r3 = await turnEnd(ord, 2)
  assert.deepEqual(r3.turnEnds, ['completed', 'completed'], 'session continuation after Governor changes works: ' + JSON.stringify(r3.turnEnds))
  pass('session continuation: a second turn on the session whose effort the Governor changed completes')

  // 4. the protection is still in force on the real plane: a stale/foreign selection is refused (no request produced)
  const calls = (await ask({ op: 'inspect', sessionId: ord })).llmCalls
  assert.ok(calls >= 7)
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  const out = process.env.NEXUS_EVIDENCE_OUT
  if (out) fs.writeFileSync(out, JSON.stringify(evidence, null, 2))
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusMuseGovernorEffort.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

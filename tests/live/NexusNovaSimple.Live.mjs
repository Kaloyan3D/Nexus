// Nova Simple LIVE campaign (NOT part of the production lane). Real DSH host (real EMv2 Muse agent loop, real
// tools, real sessions) coordinated by the Nova Foundation through the Nova Simple adapter, three tasks on
// disposable repositories with acceptance tests the worker never sees:
//   A  functional bug fix            B  multi-step implementation          C  budget-bounded failure
// Real inference only when NOVA_SIMPLE_LIVE=1 and OPENCODE_API_KEY is in the process environment (the user's
// existing OpenCode Go subscription; no other provider, no purchase). NOVA_SIMPLE_LIVE=scripted runs the SAME
// campaign code against the scripted model: that is a SYNTHETIC self-test of the harness and is labelled so.
// The worker has NO shell in Nova Simple (see the report): it edits with the file tools; the deterministic
// acceptance runs are N03 checks on the captured candidate plus the harness's own independent run.
//   NOVA_SIMPLE_LIVE=1 OPENCODE_API_KEY=... node tests/live/NexusNovaSimple.Live.mjs [--evidence <dir>]
import { IPC_SUPPORTED, taskOp, assertWindowsCliRefused, declareWindowsIpcGap } from '../lib/NexusRealHostPlatform.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const MODE = process.env.NOVA_SIMPLE_LIVE === '1' ? 'live' : process.env.NOVA_SIMPLE_LIVE === 'control' ? 'control' : process.env.NOVA_SIMPLE_LIVE === 'scripted' ? 'scripted' : null
if (!MODE) { console.log('NOT RUN: set NOVA_SIMPLE_LIVE=1 (real inference) or NOVA_SIMPLE_LIVE=scripted (synthetic harness self-test).'); process.exit(3) }
if ((MODE === 'live' || MODE === 'control') && !process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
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
const env = { ...process.env, NOVA_DEV_LIVE: MODE === 'scripted' ? '0' : '1', DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', ...(MODE !== 'scripted' ? {} : { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }) }   // live mode: egress is the user's own network; scripted mode keeps egress blocked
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

const evidenceDir = process.argv.includes('--evidence') ? process.argv[process.argv.indexOf('--evidence') + 1] : (process.env.NOVA_SIMPLE_EVIDENCE_DIR || null)
const ROUTE = (process.env.NEXUS_NOVA_LIVE_ROUTE || 'opencode-go/muse-spark-1.3-contributor').split('/')
const SHELL = process.env.NOVA_SIMPLE_SHELL !== '0'   // the confined shell (default on); NOVA_SIMPLE_SHELL=0 runs file-tools-only
const results = []
let host = startHost()
let exitCode = 0
let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 120000); return r.result }
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => !String(f).startsWith('.git') && !String(f).startsWith('.ai-harness') && fs.statSync(path.join(dir, String(f))).isFile()).map((f) => [String(f), sha(path.join(dir, String(f)))]))
const changed = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort()

const ADD_ACCEPT = "const {add}=require('./add.js');for(const [a,b,c] of [[2,3,5],[-1,1,0],[10,0,10],[0,0,0]]) if(add(a,b)!==c){console.error('FAIL add',a,b);process.exit(1)};console.log('TESTS DONE: 4 passed')"
const INV_ACCEPT = "const {summarize}=require('./inventory.js');const r=summarize([{name:'a',category:'x',qty:2,price:3},{name:'b',category:'y',qty:1,price:10},{name:'c',category:'x',qty:5,price:1}]);const ok=r.count===3&&r.total===21&&r.byCategory.x===11&&r.byCategory.y===10;if(!ok){console.error('FAIL',JSON.stringify(r));process.exit(1)};if(require('./index.js').summarize!==summarize){console.error('FAIL index export');process.exit(1)};console.log('TESTS DONE: 2 passed')"
const CHECKS = {
  'accept-add': { kind: 'test', version: '1', argv: [process.execPath, '-e', ADD_ACCEPT], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } },
  'accept-inventory': { kind: 'test', version: '1', argv: [process.execPath, '-e', INV_ACCEPT], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } },
}
function repo(name, files) { const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, name + '-'))); for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text); return dir }
const accept = (dir, script) => { try { return { ok: true, out: execFileSync(process.execPath, ['-e', script], { cwd: dir, stdio: 'pipe' }).toString().trim().slice(-120) } } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim().split('\n').filter((l) => /FAIL|Error/.test(l)).slice(0, 1).join(' ').slice(0, 160) || 'acceptance failed' } } }

try {
  const ready = await host.next((m) => m.type === 'ready', 180000)
  const owner = await ownerClient(ready)
  const campaignStart = Date.now()
  const tasks = [
    { id: 'A', title: 'functional bug fix', check: 'accept-add', script: ADD_ACCEPT, expect: 'complete',
      files: { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'add(a, b) returns the sum of two numbers.\n', 'add.test.js': "const { add } = require('./add.js')\nif (add(2, 3) !== 5) { console.error('FAIL: add(2, 3) should be 5, got ' + add(2, 3)); process.exit(1) }\nconsole.log('ok: add(2, 3) = 5')\n" },
      prompt: SHELL ? 'The function add in add.js returns the wrong result. Run the project test with `node add.test.js`, read its output, find the defect, fix it, and run the test again to confirm.' : 'The function add in add.js returns the wrong result (add(2, 3) should be 5). Find the defect and fix it. Use the file tools only.',
      budget: { engineerRequests: 16, engineerTokens: 200000, reviewerRequests: 1, reviewerTokens: 20000 },
      scripted: [{ tool: { name: 'read', args: { file_path: '__ws__/add.js' } } }, { tool: { name: 'edit', args: { file_path: '__ws__/add.js', old_string: 'a - b', new_string: 'a + b' } } }, { text: 'Fixed add().' }] },
    { id: 'B', title: 'multi-step implementation', check: 'accept-inventory', script: INV_ACCEPT, expect: 'complete',
      files: { 'inventory.test.js': "const { summarize } = require('./index.js')\nconst r = summarize([{ name: 'a', category: 'x', qty: 2, price: 3 }])\nif (!r || r.count !== 1 || r.total !== 6) { console.error('FAIL: unexpected result ' + JSON.stringify(r)); process.exit(1) }\nconsole.log('ok: basic summarize')\n", 'README.md': 'Implement summarize(items) in inventory.js: items are {name, category, qty, price}. Return {count, total, byCategory} where count is the number of items, total is the sum of qty*price and byCategory maps each category to its qty*price sum. Export it from index.js as summarize.\n', 'index.js': "module.exports = {}\n" },
      prompt: SHELL ? 'Read README.md and implement what it asks: create inventory.js and export summarize from index.js. A basic test exists: run it with `node inventory.test.js`, read the output, and fix problems until it passes. Think about edge cases the basic test does not cover.' : 'Read README.md and implement what it asks: create inventory.js and export summarize from index.js. Use the file tools only.',
      budget: { engineerRequests: 18, engineerTokens: 220000, reviewerRequests: 1, reviewerTokens: 20000 },
      scripted: [{ tool: { name: 'read', args: { file_path: '__ws__/README.md' } } }, { tool: { name: 'read', args: { file_path: '__ws__/index.js' } } }, { tool: { name: 'write', args: { file_path: '__ws__/inventory.js', content: 'exports.summarize = (items) => { const byCategory = {}; let total = 0; for (const i of items) { const v = i.qty * i.price; total += v; byCategory[i.category] = (byCategory[i.category] || 0) + v } return { count: items.length, total, byCategory } }\n' } } }, { tool: { name: 'write', args: { file_path: '__ws__/index.js', content: "const { summarize } = require('./inventory.js')\nmodule.exports = { summarize }\n" } } }, { text: 'Implemented summarize().' }] },
    { id: 'C', title: 'budget-bounded failure', check: 'accept-inventory', script: INV_ACCEPT, expect: 'not-complete',
      files: { 'README.md': 'Implement summarize(items) in inventory.js as in the spec, export it from index.js.\n', 'index.js': 'module.exports = {}\n' },
      prompt: 'Read README.md and implement what it asks, inspecting each file carefully before editing. Use the file tools only.',
      budget: { engineerRequests: 1, engineerTokens: 120000, reviewerRequests: 1, reviewerTokens: 20000 },
      scripted: [{ tool: { name: 'read', args: { file_path: '__ws__/README.md' } } }, { tool: { name: 'read', args: { file_path: '__ws__/index.js' } } }, { text: 'never reached' }] },
  ]
  // route: the real Muse plane selects it; a route other than the admitted one is refused by the adapter
  const workspaceFor = {}
  const registerAll = async () => { for (const t of tasks) { const dir = repo('task' + t.id, t.files); workspaceFor[t.id] = dir; const reg = await owner.api('workspace/create', { path: dir }); t.workspaceId = reg.value && reg.value.workspace && reg.value.workspace.workspaceId; assert.ok(t.workspaceId, 'workspace registered') } }
  await registerAll()
  const cfgWorkspace = workspaceFor.A
  assert.equal((await ask({ op: 'configure', provider: ROUTE[0], model: ROUTE.slice(1).join('/'), real: true, shell: SHELL, dshWorkspaceId: tasks[0].workspaceId, extraChecks: CHECKS, sessionTimeoutMs: 15 * 60 * 1000, inputBound: 24000, outputBound: 8192 })).ready, true)
  void cfgWorkspace
  if (MODE === 'control') {
    // CONTROL: the same task A prompt on an ORDINARY Muse session (no Nova binding, no adapter, stock tools) with the same real model,
    // to separate pre-existing EMv2/Muse-plane behavior from anything Nova adds. Bounded: N sessions.
    const N = Number(process.env.NOVA_SIMPLE_CONTROL_RUNS || 6); const rows = []
    for (let i = 0; i < N; i += 1) {
      const dir = repo('control' + i, tasks[0].files); const reg = await owner.api('workspace/create', { path: dir })
      const wsId = reg.value.workspace.workspaceId
      const created = await owner.api('session/create', { workspaceId: wsId, agentPreset: 'aih-muse' }); const sid = created.value.sessionId
      await owner.api('session/prompt', { requestId: crypto.randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text: tasks[0].prompt.replace(' Use the file tools only.', '') }] })
      let info = null; const deadline = Date.now() + 180000
      while (Date.now() < deadline) { info = await ask({ op: 'inspect', sessionId: sid }); if (info.turnEnds.length) break; await new Promise((r) => setTimeout(r, 1500)) }
      const errs = (await ask({ op: 'agentErrors' })).errors.filter((e) => e.session === sid)
      const acc = accept(dir, ADD_ACCEPT)
      rows.push({ run: i + 1, turnEnds: info.turnEnds, modelRequests: info.llmCalls, toolCalls: info.toolCalls, acceptance: acc.ok, agentErrors: errs.map((e) => e.message.slice(0, 120)) })
      console.log('CONTROL ' + JSON.stringify(rows[rows.length - 1]))
    }
    const blocked = rows.filter((r) => r.agentErrors.some((m) => /effective-effort-differs-from-armed-effort/.test(m))).length
    console.log('CONTROL-SUMMARY ' + JSON.stringify({ runs: N, blockedByEffortGuard: blocked, acceptancePassed: rows.filter((r) => r.acceptance).length }))
    results.push(...rows.map((r) => ({ control: true, ...r })))
    pass('control (ordinary Muse sessions, no Nova): recorded')
    throw Object.assign(new Error('control-done'), { control: true })
  }
  for (const t of tasks) {
    const ws = workspaceFor[t.id]; const before = tree(ws); const started = Date.now()
    if (MODE === 'scripted') await ask({ op: 'scriptNext', steps: t.scripted.map((s) => JSON.parse(JSON.stringify(s).split('__ws__').join(ws))) })
    const created = await ask({ op: 'newTaskIn', key: 'live-' + t.id, workspace: ws, dshWorkspaceId: t.workspaceId, prompt: t.prompt, budget: t.budget })
    assert.ok(created.taskId, JSON.stringify(created))
    const run = await ask({ op: 'run', taskId: created.taskId, expectedRevision: created.revision })
    let verify = null; let complete = null
    if (!run.error) {
      verify = await ask({ op: 'verify', taskId: created.taskId, expectedRevision: run.revision, checks: [t.check] })
      if (!verify.error && verify.verdict === 'passed') { const st = await ask({ op: 'task', taskId: created.taskId }); complete = await ask({ op: 'complete', taskId: created.taskId, expectedRevision: st.revision }) }
    }
    const view = await ask({ op: 'task', taskId: created.taskId })
    const sid = run.sessionId || (run.error && run.error.details && run.error.details.sessionId); const session = sid ? await ask({ op: 'inspect', sessionId: sid }) : null
    const after = tree(ws); const acceptance = accept(ws, t.script)
    const eng = view.budget.scopes.find((b) => b.ownerAgentId === 'engineer-1')
    const row = {
      task: t.id, title: t.title, mode: MODE === 'live' ? (SHELL ? 'LIVE real inference + confined shell' : 'LIVE real inference, file tools only') : 'SYNTHETIC (scripted model, harness self-test)', route: ROUTE.join('/'), sessionId: run.sessionId || (run.error && run.error.details && run.error.details.sessionId) || null,
      workerModelRequests: view.budget.operations.filter((o) => o.agentId === 'engineer-1').length, reviewerModelRequests: view.budget.operations.filter((o) => o.agentId === 'reviewer-1').length, permits: view.budget.operations.map((o) => o.agentId.slice(0, 3) + ':' + o.state), toolInvocations: session ? session.toolCalls.length : 0, toolCalls: session ? session.toolCalls : [], deniedByNovaBoundary: session ? (session.toolResultBodies || []).filter((b) => /Nova Simple:/.test(b)).length : 0, shellEnabled: SHELL, shellCommands: session ? session.toolCalls.filter((c) => c === 'bash').length : 0, workerRanTests: Boolean(SHELL && session && session.toolCalls.includes('bash') && (session.toolResultBodies || []).some((b) => /ok:|TESTS DONE|FAIL:/.test(b))), workerRanTestsNote: SHELL ? 'the worker had the OS-confined shell; whether it ran the tests is read from its tool results' : 'file tools only: the worker could not run commands', toolFailures: session ? (session.toolResultBodies || []).filter((b) => /"isError":true|Error:/.test(b)).length : 0,
      corrections: view.budget.operations.filter((o) => o.state === 'provider-error').length, providerReportedTokens: eng ? eng.ledger.reportedTokens : null, unknownUsageCalls: eng ? eng.ledger.unknownTokenCalls : null, cost: 'unknown (subscription; the provider reports no price)',
      durationMs: Date.now() - started, filesChanged: changed(before, after), independentAcceptance: acceptance, n03: verify && !verify.error ? { verdict: verify.verdict, reviewDisposition: verify.reviewDisposition } : (verify && verify.error) || null,
      reviewer: view.review && { outcome: view.review.outcome, reason: view.review.reason, independent: view.review.independent }, runResult: run.error ? { code: run.error.code, details: run.error.details } : { turnEnd: run.turnEnd, modelRequests: run.modelRequests },
      lastProviderFailure: ((await ask({ op: 'metrics' })).simple || {}).lastFailure || null,
      lastAdapterRefusal: ((await ask({ op: 'metrics' })).simple || {}).lastRefusal || null,
      agentErrors: (await ask({ op: 'agentErrors' })).errors.filter((e) => !sid || e.session === sid),
      sessionEvents: session ? { turnEnds: session.turnEnds, usages: (session.usages || []).length } : null,
      finalStatus: view.status, statusReason: view.statusReason, completion: view.completion && view.completion.decided && { state: view.completion.decided.state, reviewDisposition: view.completion.decided.reviewDisposition }, expected: t.expect,
    }
    const completed = view.status === 'completed'
    row.outcomeVsExpectation = t.expect === 'complete' ? (completed && acceptance.ok ? 'as expected: completed and acceptance passes' : 'NOT AS EXPECTED') : (!completed && !complete ? 'as expected: stopped without completion' : 'NOT AS EXPECTED')
    results.push(row); console.log('LIVE ' + t.id + ': ' + JSON.stringify(row))
    if (t.expect === 'not-complete') { assert.ok(!completed, 'a budget-bounded task never completes'); assert.ok(eng.remaining.requests === 0, 'the budget is exhausted, not exceeded') }
    if (MODE === 'scripted') assert.equal(row.outcomeVsExpectation.startsWith('as expected'), true, t.id + ' ' + JSON.stringify(row))
  }
  console.log('CAMPAIGN ' + JSON.stringify({ mode: MODE, totalDurationMs: Date.now() - campaignStart, tasks: results.map((r) => ({ task: r.task, status: r.finalStatus, acceptance: r.independentAcceptance.ok, workerRequests: r.workerModelRequests, tokens: r.providerReportedTokens })) }))
  pass(MODE === 'live' ? 'live campaign recorded (outcomes are recorded, not asserted, except that a budget-bounded task never completes)' : 'SYNTHETIC campaign self-test: tasks A, B, C ran end to end through the real host, the real Foundation and the real executor kind with a scripted model')
} catch (error) {
  if (error && error.control) { /* control finished */ } else {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
  }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  if (evidenceDir) { fs.mkdirSync(evidenceDir, { recursive: true }); fs.writeFileSync(path.join(evidenceDir, (MODE === 'live' ? 'live-campaign' : MODE === 'control' ? 'control-ordinary-muse' : 'SYNTHETIC-selftest') + '.json'), JSON.stringify({ mode: MODE, route: ROUTE.join('/'), results }, null, 1)) }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaSimple.Live (${MODE}): ${passed} group passed.`)
process.exit(exitCode)

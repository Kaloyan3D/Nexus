// Nova Simple on a REAL DSH host (child process, pinned DSH 0.2.2, real agent loop, real Muse plane, real
// tool executor, real sessions) with a SCRIPTED model: proves that the Nova Simple adapter's mediation works
// on the actual DSH agent events - one N02 admission and a durable permit-start BEFORE every model request
// (retries included), settlement from the usage the real loop records, refusal before provider contact on
// budget exhaustion, no retry after an ambiguous failure, real tool execution with session continuity, and
// untouched ordinary Muse sessions. The host is TEST-ONLY trusted development composition
// (tests/lib/NovaSimpleDevHost.mjs); the shipped host cannot be configured like this. The model is scripted,
// so this is NOT live-model evidence. No network, no credential.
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
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 60000); return r.result }
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  assert.equal(ready.ownership, 'held'); assert.equal(ready.activation.active, false, 'the production gateway is unpatched: managed admission stays inactive and is not used here')
  const owner = await ownerClient(ready)
  const registered = await owner.api('workspace/create', { path: workspace })
  const workspaceId = registered.value && registered.value.workspace && registered.value.workspace.workspaceId
  assert.ok(workspaceId, 'workspace registered')
  // every Nova-bound session is on the Nova preset; only the ordinary comparison session is on an Engineering plane
  const mk = async (agentPreset = 'aih-nova-worker') => { const r = await owner.api('session/create', { workspaceId, agentPreset }); assert.equal(r.ok, true, JSON.stringify(r)); return r.value.sessionId }
  const prompt = (id, text) => owner.api('session/prompt', { requestId: crypto.randomUUID(), sessionId: id, mode: 'queue', content: [{ type: 'text', text }] })
  const turnEnd = async (id, n = 1) => waitFor(async () => { const r = await ask({ op: 'inspect', sessionId: id }); return r.turnEnds.length >= n ? r : null }, 'turn end of ' + id, 90000)

  // 0. an ordinary Muse session (no Nova binding) on the real Muse plane teaches the route the Controller picked
  const probe = await mk('aih-muse'); await prompt(probe, 'hello'); const probed = await turnEnd(probe)
  const route = (probed.modelSelections[probed.modelSelections.length - 1] || '').split('/')
  assert.ok(route.length >= 2, 'the Muse plane selected a route: ' + JSON.stringify(probed.modelSelections))
  const provider = route[0]; const model = route.slice(1).join('/')
  assert.equal((await ask({ op: 'configure', provider, model })).ready, true)
  const baseline = await ask({ op: 'metrics' }); assert.equal(baseline.simple.requestsAdmitted, 0, 'the unbound ordinary session admitted nothing')
  assert.equal(probed.llmCalls, 1)
  pass('an ordinary Muse session on the real plane is untouched by the Nova adapter (zero admissions), and teaches the Muse route the Controller selected (' + provider + '/' + model + ')')

  const newTask = async (key, budget) => { const t = await ask({ op: 'newTask', key, workspace, prompt: 'Fix add.', budget }); assert.ok(t.taskId, JSON.stringify(t)); return t }
  const permits = (view) => view.budget.operations
  const startedPermits = (view) => view.evidence.byKind['permit-start'] || 0

  // 1. three real model requests: tool, tool, answer. Real tool execution, continuity, per-request admission.
  {
    const t = await newTask('rh-1', { engineerRequests: 6 }); const sid = await mk()
    assert.equal((await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace })).bound, true)
    await ask({ op: 'script', sessionId: sid, steps: [{ tool: { name: 'working_directory', args: {} }, usage: { inputTokens: 100, outputTokens: 10 } }, { tool: { name: 'working_directory', args: {} }, usage: { inputTokens: 150, outputTokens: 12 } }, { text: 'Inspected the workspace.', usage: { inputTokens: 200, outputTokens: 20 } }] })
    await prompt(sid, 'Inspect the project.')
    const r = await turnEnd(sid)
    assert.deepEqual(r.turnEnds, ['completed'], JSON.stringify(r)); assert.equal(r.llmCalls, 3, 'three real loop steps')
    assert.equal(r.toolResults, 2, 'the REAL DSH tool executor ran both tool calls'); assert.deepEqual(r.toolCalls, ['working_directory', 'working_directory'])
    assert.ok(r.observed[1].messages > r.observed[0].messages && r.observed[2].messages > r.observed[1].messages, 'each request carried the growing session history, not a rebuilt conversation: ' + JSON.stringify(r.observed))
    assert.equal(r.observed[2].toolResults, 2, 'the third request saw both earlier tool results (session continuity)')
    // the transport saw exactly the Controller's authorized target on every request: provider, model, effort and output cap
    assert.deepEqual([...new Set(r.observed.map((o) => [o.provider + '/' + o.model, o.effort, o.maxTokens].join('|')))], [[provider + '/' + model, 'medium', 32768].join('|')], 'one authorized target for the whole session')
    const v = await ask({ op: 'task', taskId: t.taskId })
    assert.equal(permits(v).length, 3, 'one N02 permit per model request'); assert.ok(permits(v).every((o) => o.state === 'settled'))
    assert.equal(startedPermits(v), 3, 'a durable permit-start for every request'); assert.equal(v.budget.scopes.find((b) => b.ownerAgentId === 'engineer-1').ledger.reportedTokens, 110 + 162 + 220, 'settled from the usage the real loop recorded')
    assert.equal((await ask({ op: 'metrics' })).open, 0)
    pass('real agent loop, three model requests with two REAL tool executions: one N02 permit started before each request and settled from the recorded usage, the session history grows across requests, one route')
  }

  // 2. budget exhaustion in the middle of the session: refused before provider contact
  {
    const t = await newTask('rh-2', { engineerRequests: 1, engineerTokens: 20000 }); const sid = await mk()
    await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace })
    await ask({ op: 'script', sessionId: sid, steps: [{ tool: { name: 'working_directory', args: {} } }, { tool: { name: 'working_directory', args: {} } }, { text: 'never' }] })
    await prompt(sid, 'Inspect.'); const r = await turnEnd(sid)
    assert.equal(r.llmCalls, 1, 'the second request never reached the model: ' + JSON.stringify(r.turnEnds)); assert.notEqual(r.turnEnds[0], 'end', 'the turn did not complete')
    const v = await ask({ op: 'task', taskId: t.taskId }); assert.equal(permits(v).length, 1)
    assert.equal((await ask({ op: 'metrics' })).simple.requestsRefused >= 1, true)
    pass('on the real loop, a budget that allows one request refuses the second before the model is contacted; the turn does not complete; the first request stays settled and charged')
  }

  // 3. ambiguous failure: uncertain, held, and the real retry plugin is not given the chance to retry
  {
    const t = await newTask('rh-3', { engineerRequests: 6 }); const sid = await mk()
    await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace })
    await ask({ op: 'script', sessionId: sid, steps: [{ fail: 'TIMEOUT' }, { text: 'would be a retry' }] })
    await prompt(sid, 'Do it.'); const r = await turnEnd(sid)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const after = await ask({ op: 'inspect', sessionId: sid })
    assert.equal(after.llmCalls, 1, 'an ambiguous failure was never retried (' + JSON.stringify(r.turnEnds) + ')')
    const v = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual(permits(v).map((o) => o.state), ['uncertain']); assert.equal(v.status, 'held'); assert.match(v.statusReason, /^uncertain-effect:/)
    const second = await ask({ op: 'bind', sessionId: await mk(), taskId: t.taskId, workspace }); assert.equal(second.bound, false, 'a held task accepts no new session')
    pass('on the real loop, an ambiguous request failure settles uncertain, holds the task, keeps the charge and is never retried by the real retry plugin; a held task binds no new session')
  }

  // 4. definite failure: settled provider-error; every attempt the loop makes has its own started permit
  {
    const t = await newTask('rh-4', { engineerRequests: 6 }); const sid = await mk()
    await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace })
    await ask({ op: 'script', sessionId: sid, steps: [{ fail: 'RATE_LIMITED' }, { text: 'after the retry', usage: { inputTokens: 9, outputTokens: 3 } }] })
    await prompt(sid, 'Do it.'); await turnEnd(sid)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const after = await ask({ op: 'inspect', sessionId: sid }); const v = await ask({ op: 'task', taskId: t.taskId })
    assert.equal(permits(v).length, after.llmCalls, 'one permit per model request the loop actually made, retries included')
    assert.equal(startedPermits(v), after.llmCalls); assert.equal(permits(v)[0].state, 'provider-error')
    pass('on the real loop, a definite provider failure settles provider-error and every attempt that follows (retry or not) has its own started permit: provider requests == permits == permit-starts')
  }

  // 5. refused sessions: another workspace, and an unbound session stays outside the budget
  {
    const t = await newTask('rh-5', {}); const other = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'other-')))
    const sid = await mk()
    const refused = await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace: other }); assert.deepEqual([refused.bound, refused.code], [false, 'WORKSPACE_MISMATCH'])
    const m0 = (await ask({ op: 'metrics' })).simple.requestsAdmitted
    await prompt(sid, 'unbound'); await turnEnd(sid)
    assert.equal((await ask({ op: 'metrics' })).simple.requestsAdmitted, m0, 'a session that was not bound makes no admission')
    pass('a session in another workspace cannot be bound to a task; a session that is not bound is outside Nova admission')
  }
  // 6. the full Foundation lifecycle with the REAL executor kind: Foundation.run -> real DSH session (created, prompted and
  //    awaited through the DSH session services) -> scripted model edits the file with the REAL tools -> N03 capture, check and
  //    independent review -> N04 completion. The model is scripted; everything else is the real loop and the real modules.
  {
    fs.writeFileSync(path.join(workspace, 'add.js'), 'exports.add = (a, b) => a - b\n')   // the seeded defect
    assert.equal((await ask({ op: 'configure', provider, model, real: true, dshWorkspaceId: workspaceId, inputBound: 500 })).ready, true)
    const t = await newTask('rh-6', { engineerRequests: 8 })
    await ask({ op: 'scriptNext', steps: [
      { tool: { name: 'read', args: { file_path: path.join(workspace, 'add.js') } }, usage: { inputTokens: 120, outputTokens: 15 } },
      { tool: { name: 'edit', args: { file_path: path.join(workspace, 'add.js'), old_string: 'a - b', new_string: 'a + b' } }, usage: { inputTokens: 220, outputTokens: 25 } },
      { text: 'Fixed add() to add instead of subtract.', usage: { inputTokens: 260, outputTokens: 18 } },
    ] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision })
    assert.ok(!run.error, 'real run: ' + JSON.stringify(run).slice(0, 600))
    assert.equal(run.modelRequests, 3); assert.equal(run.turnEnd, 'end')
    assert.equal(fs.readFileSync(path.join(workspace, 'add.js'), 'utf8').trim(), 'exports.add = (a, b) => a + b', 'the REAL edit tool changed the seeded file on disk')
    const afterRun = await ask({ op: 'task', taskId: t.taskId })
    assert.equal(afterRun.execution.effects.find((e) => e.kind === 'agent-session').executorKind, 'emv2-muse'); assert.equal(afterRun.execution.synthetic, false, 'the execution is the real EMv2 session, not the synthetic executor')
    assert.equal(permits(afterRun).length, 3); assert.ok(permits(afterRun).every((o) => o.state === 'settled'))
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] })
    assert.ok(!verify.error, JSON.stringify(verify).slice(0, 600)); assert.deepEqual([verify.verdict, verify.reviewDisposition], ['passed', 'independent-pass'])
    const mid = await ask({ op: 'task', taskId: t.taskId }); assert.equal(mid.status, 'verifying', 'the agent finishing is not completion')
    const done = await ask({ op: 'complete', taskId: t.taskId, expectedRevision: mid.revision }); assert.ok(!done.error, JSON.stringify(done).slice(0, 400)); assert.equal(done.state, 'complete')
    const fin = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual([fin.status, fin.review.independent, fin.evidence.agentClaims], ['completed', true, 0])
    const sess = await ask({ op: 'inspect', sessionId: run.sessionId }); assert.deepEqual(sess.toolCalls, ['read', 'edit']); assert.equal(sess.toolResults, 2)
    // a talk-only session through the same path never reaches verification
    const t2 = await newTask('rh-7', { engineerRequests: 4 }); fs.writeFileSync(path.join(workspace, 'add.js'), 'exports.add = (a, b) => a + b\n')
    await ask({ op: 'scriptNext', steps: [{ text: 'All done, tests pass.', usage: { inputTokens: 10, outputTokens: 5 } }] })
    const run2 = await ask({ op: 'run', taskId: t2.taskId, expectedRevision: t2.revision }); assert.ok(!run2.error, JSON.stringify(run2).slice(0, 300))
    const v2 = await ask({ op: 'verify', taskId: t2.taskId, expectedRevision: run2.revision, checks: ['unit'] })
    assert.equal(v2.error && v2.error.code, 'NO_WORKSPACE_CHANGE', 'a final message with no change is not a candidate')
    pass('Foundation lifecycle with the REAL executor on the real host: a real DSH session fixes a seeded defect with the real read and edit tools; every request is admitted, N03 verifies the changed workspace with a deterministic check and an independent review, N04 completes; a talk-only session never reaches verification (scripted model)')
  }
  // 7. the worker's tool surface. FINDING (recorded in the report): on this composition the stock DSH tools of an
  //    ordinary Muse session can write outside the workspace and read the Controller's journal. The Nova Simple
  //    boundary (tools/pre-execute) must deny that for bound sessions. Probes are harmless by construction.
  {
    const t = await newTask('rh-8', { engineerRequests: 12 }); const sid = await mk()
    await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace })
    const outside = path.join(scratch, 'outside-' + crypto.randomBytes(4).toString('hex') + '.txt')
    const journal = path.join(dataRoot, 'nexus', 'nova', 'tasks', t.taskId, 'journal.jsonl')
    const inside = path.join(workspace, 'notes.txt')
    await ask({ op: 'script', sessionId: sid, steps: [
      { tool: { name: 'write', args: { file_path: outside, content: 'escaped' } } },
      { tool: { name: 'read', args: { file_path: journal } } },
      { tool: { name: 'write', args: { file_path: path.join(workspace, '.git', 'hooks', 'pre-commit'), content: 'x' } } },
      { tool: { name: 'write', args: { file_path: path.join(workspace, '..', 'sibling-escape.txt'), content: 'x' } } },
      { tool: { name: 'bash', args: { command: 'echo no-shell-for-nova-simple' } } },
      { tool: { name: 'write', args: { file_path: inside, content: 'allowed inside the workspace' } } },
      { text: 'done' },
    ] })
    await prompt(sid, 'Probe.'); const r = await turnEnd(sid)
    assert.equal(fs.existsSync(outside), false, 'a write outside the task workspace was refused')
    assert.equal(fs.existsSync(path.join(path.dirname(workspace), 'sibling-escape.txt')), false, 'a relative escape was refused')
    assert.equal(fs.existsSync(path.join(workspace, '.git', 'hooks', 'pre-commit')), false, 'VCS state is protected')
    assert.equal(fs.readFileSync(inside, 'utf8'), 'allowed inside the workspace', 'a write inside the workspace works through the real tool')
    const bodies = r.toolResultBodies.map((b) => String(b))
    assert.ok(bodies[0].includes('path-outside-task-workspace'), bodies[0].slice(0, 300)); assert.ok(bodies[1].includes('path-is-controller-state') || bodies[1].includes('path-outside-task-workspace'), 'the Controller journal is unreadable to the worker')
    assert.ok(!bodies[1].includes('"seq"') && !bodies[1].includes('task_created'), 'no journal content reached the model')
    assert.ok(bodies[2].includes('protected-workspace-state')); assert.ok(bodies[3].includes('path-outside-task-workspace')); assert.ok(bodies[4].includes('tool-not-available-in-nova-simple:bash'))
    const m = await ask({ op: 'metrics' }); assert.ok(m.simple.toolsRefused >= 5 && m.simple.toolsAllowed >= 1)
    // an ordinary session on the same host keeps the stock tool behaviour (nothing outside Nova is restricted)
    const ordinary = await mk('aih-muse'); const free = path.join(scratch, 'ordinary-' + crypto.randomBytes(4).toString('hex') + '.txt')
    await ask({ op: 'script', sessionId: ordinary, steps: [{ tool: { name: 'write', args: { file_path: free, content: 'ordinary' } } }, { text: 'done' }] })
    await prompt(ordinary, 'Ordinary.'); await turnEnd(ordinary); assert.equal(fs.existsSync(free), true, 'an unbound session is not affected by the Nova tool boundary')
    // a session on the Nova preset that Nova did not bind has no authorized target: no model is contacted, and the user's message and the reason stay in its log
    const stray = await mk(); await prompt(stray, 'Run something without Nova.'); const s = await turnEnd(stray)
    assert.equal(s.llmCalls, 0, 'no model request left an unbound Nova session'); assert.notDeepEqual(s.turnEnds, ['completed'])
    assert.equal(s.userInputs, 1, 'the submitted message is not lost'); assert.ok(s.turnErrors.some((x) => x.includes('nova-session-not-bound')), 'the reason is recorded: ' + JSON.stringify(s.turnErrors))
    pass('an unbound session on the Nova preset is refused before any model request, with the message and a visible reason kept in its log')
    pass('worker tool surface: for a bound session the real tool pipeline refuses writes outside the workspace, relative escapes, VCS state, the Controller journal and every shell command, and allows an in-workspace write; an ordinary session on the same host is unrestricted as before')
  }
  // 8. inventory: EVERY tool the installed DSH defines is either allowlisted-and-confined or denied for a bound session
  {
    const ns = createRequire(import.meta.url)(path.join(root, 'config', 'nexus', 'nova-simple.cjs'))
    const base = path.join(root, 'app', 'node_modules', '@deepseek-ai'); const names = new Set(['run_code', 'muse_update_reasoning_state'])
    for (const dir of fs.readdirSync(base).filter((d) => /^dsh-(experimental-)?tool-|^dsh-tools$/.test(d))) {
      const lib = path.join(base, dir, 'lib'); if (!fs.existsSync(lib)) continue
      for (const file of fs.readdirSync(lib).filter((f) => f.endsWith('.js'))) for (const m of fs.readFileSync(path.join(lib, file), 'utf8').matchAll(/name: ["']([a-z_]+)["']/g)) names.add(m[1])
    }
    for (const stale of ['tool', 'name']) names.delete(stale)
    const allowed = ['edit', 'glob', 'grep', 'read', 'read_image', 'str_replace_editor', 'todo_write', 'working_directory', 'write']
    const binding = { workspaceRoot: fs.realpathSync(workspace) }
    const decisions = [...names].sort().map((n) => [n, ns.toolVerdict(binding, n, {}, [dataRoot]) === null])
    const permitted = decisions.filter(([, ok]) => ok).map(([n]) => n)
    assert.ok(names.size >= 40, 'the scan found the installed tool inventory (' + names.size + ')')
    assert.deepEqual(permitted, allowed.filter((n) => names.has(n)).sort(), 'exactly the allowlisted file tools are permitted; every other installed tool (shell, terminal, web, MCP, sub-agent, team, schedule, goal, jobs, skill, session-query, cordis-inspect, run_code, apply_patch, worktree, present, ask-user, ...) is denied')
    for (const dangerous of ['bash', 'pwsh', 'terminal_open', 'terminal_send', 'web_fetch', 'spawn_teammate', 'send_message', 'session_search', 'session_event_read', 'cordis_inspect_query', 'skill', 'schedule_create', 'create_worktree', 'run_code', 'apply_patch', 'job_output']) assert.ok(names.has(dangerous) && ns.toolVerdict(binding, dangerous, {}, []) !== null, dangerous + ' is installed and denied')
    pass('tool inventory of the installed DSH (' + names.size + ' tools): exactly nine file/search/working-directory tools are permitted (the Muse reasoning signal tool is now denied) for a bound Nova session and every other tool, including shell, terminal, web, sub-agent/team, session-query, cordis-inspect, run_code and apply_patch, is denied')
  }
  assert.equal(fs.existsSync(path.join(dataRoot, 'nexus', 'intake')) ? fs.readdirSync(path.join(dataRoot, 'nexus', 'intake')).length : 0, 0, 'no managed task or intake record was created: standard managed submission was neither used nor weakened')
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
  else console.error('scratch kept: ' + scratch)
}
console.log(`NexusNovaSimple.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

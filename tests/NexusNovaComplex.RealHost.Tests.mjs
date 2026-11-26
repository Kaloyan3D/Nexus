// Nova Complex on a REAL DSH host (child process, pinned DSH 0.2.2, real agent loop, real Muse plane, real tool executor,
// real sessions) with a SCRIPTED model and a SCRIPTED orchestrator provider: proves the parts the deterministic suite can only
// emulate - the worker is a real EMv2/Muse session driven over several turns (a new prompt on the SAME session when the
// orchestrator says "continue"), every worker request is admitted per request by N02 through the real DSH event order, the
// orchestrator is called only AFTER a worker turn ended (never while it runs), the worker's tool surface stays default-deny
// under Complex, and a failed orchestrator plan starts no session. The host is TEST-ONLY trusted development composition
// (tests/lib/NovaSimpleDevHost.mjs); the shipped host cannot be configured like this. The models are scripted, so this is NOT
// live-model evidence. No network, no credential.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novacomplex-realhost-'))
const installRoot = path.join(scratch, 'install')
fs.mkdirSync(installRoot)
for (const entry of fs.readdirSync(root)) if (entry !== 'data') fs.symlinkSync(path.join(root, entry), path.join(installRoot, entry))
const dataRoot = path.join(installRoot, 'data')
fs.mkdirSync(dataRoot)
for (const name of fs.readdirSync(path.join(root, 'data'))) {
  if (['sessions', 'logs', 'aih-state.json', 'routing', 'nexus'].includes(name)) continue
  fs.cpSync(path.join(root, 'data', name), path.join(dataRoot, name), { recursive: true })
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
function makeRepo(name, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, name + '-')))
  git(dir, 'init', '-q', '-b', 'main'); for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text); git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
const env = { ...process.env, DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }
delete env.NEXUS_IPC
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

function startHost() {
  const child = spawn(node, [path.join(root, 'tests', 'lib', 'NovaSimpleDevHost.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []; const waiters = []; let stderr = ''; let out = ''
  child.stdout.on('data', (chunk) => { out += chunk; let index; while ((index = out.indexOf('\n')) >= 0) { const line = out.slice(0, index); out = out.slice(index + 1); let message; try { message = JSON.parse(line) } catch { continue } lines.push(message); for (const waiter of waiters.splice(0)) waiter() } })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  async function next(predicate, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = lines.findIndex(predicate); if (index >= 0) return lines.splice(index, 1)[0]
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + stderr.slice(-2000))
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const i2 = lines.findIndex(predicate); if (i2 >= 0) return lines.splice(i2, 1)[0]; throw new Error('host exited; stderr: ' + stderr.slice(-2000)) }
    }
  }
  return { child, exited, next, send: (line) => child.stdin.write(line + '\n'), async stop() { if (child.exitCode === null && child.signalCode === null) { child.stdin.write('exit\n'); await exited } }, get stderr() { return stderr } }
}

async function ownerClient(ready) {
  const base = `http://127.0.0.1:${ready.port}/`
  const minted = await fetch(ready.authUrl, { redirect: 'manual' })
  const cookie = (minted.headers.get('set-cookie') || '').split(';')[0]
  const headers = { 'content-type': 'application/json', cookie, origin: base.slice(0, -1) }
  return { async api(endpoint, args) {
    const response = await fetch(base + 'api/' + endpoint, { method: 'POST', headers, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload: { args: { request: args } } }) })
    const text = await response.text(); let body; try { body = JSON.parse(text) } catch { body = { raw: text } }
    const result = body && body.result
    return { status: response.status, ok: Boolean(result && result.ok), value: result && result.value }
  } }
}

const PLAN = JSON.stringify({ summary: 'Fix the sign bug in add().', steps: [{ id: 's1', title: 'Fix add' }], acceptance: ['add(2,3) === 5'], risks: [], workerBrief: 'Open add.js, fix the sign bug with the file tools, then say you are done.' })
const FILES = { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'add(a, b) returns the sum.\n' }
const BUDGET = { engineerRequests: 10, engineerTokens: 100000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 60000 }
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

let host = startHost(); let exitCode = 0; let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 90000); return r.result }
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  assert.equal(ready.ownership, 'held')
  const owner = await ownerClient(ready)
  const first = makeRepo('first', FILES); const reg0 = await owner.api('workspace/create', { path: first })
  const cfg = await ask({ op: 'configureComplex', dshWorkspaceId: reg0.value.workspace.workspaceId, inputBound: 500, outputBound: 100, maxRounds: 2 })
  assert.equal(cfg.ready, true, JSON.stringify(cfg))
  assert.deepEqual(cfg.routes, { orchestrator: 'opencode-go/glm-5.3', worker: 'opencode-go/muse-spark-1.3-contributor', reviewer: 'opencode-go/kimi-k3' }, 'routes come from the provider-neutral registry')

  async function newTask(label, files, budget = BUDGET) {
    const ws = makeRepo(label, files); const reg = await owner.api('workspace/create', { path: ws })
    const t = await ask({ op: 'newTaskIn', key: 'cx-' + label, workspace: ws, dshWorkspaceId: reg.value.workspace.workspaceId, prompt: 'fix add so add(2,3) is 5', budget })
    assert.ok(t.taskId, JSON.stringify(t)); return { ws, ...t }
  }
  const steps = (ws, list) => list.map((s) => JSON.parse(JSON.stringify(s).split('__ws__').join(ws)))
  const READ = { tool: { name: 'read', args: { file_path: '__ws__/add.js' } } }
  const EDIT = { tool: { name: 'edit', args: { file_path: '__ws__/add.js', old_string: 'a - b', new_string: 'a + b' } } }

  // ───────────── A. plan -> real worker session -> assessment after the turn ended -> verify -> complete ─────────────
  {
    const t = await newTask('a', FILES)
    await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, EDIT, { text: 'Fixed add().' }]) })
    await ask({ op: 'scriptOrchestrator', plan: PLAN, assess: ['{"decision":"ready","reason":"add() now sums"}'] })
    const before = (await ask({ op: 'orchestratorCalls' })).calls.length
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.deepEqual([run.strategy, run.rounds, run.decision, run.workerRequests, run.orchestratorRequests, run.turnEnd], ['complex', 1, 'ready', 3, 2, 'end'])
    const calls = (await ask({ op: 'orchestratorCalls' })).calls.slice(before)
    assert.deepEqual(calls.map((c) => c.kind), ['plan', 'assess']); assert.equal(calls[0].workerTurnsEnded >= 0, true)
    assert.ok(calls[1].workerTurnsEnded > calls[0].workerTurnsEnded, 'the assessment came AFTER the worker turn ended; the plan before the worker existed')
    assert.deepEqual(calls.map((c) => c.model), ['glm-5.3', 'glm-5.3']); assert.ok(calls.every((c) => c.maxOutputTokens === 8192))
    const session = await ask({ op: 'inspect', sessionId: run.sessionId })
    assert.deepEqual(session.toolCalls, ['read', 'edit']); assert.deepEqual(session.turnEnds, ['completed']); assert.equal(session.llmCalls, 3)
    // what reached the provider position: the Controller's whole worker target, not a provider-route default for effort or output cap
    assert.deepEqual([...new Set(session.observed.map((o) => [o.provider + '/' + o.model, o.effort, o.maxTokens].join('|')))], ['opencode-go/muse-spark-1.3-contributor|medium|32768'])
    assert.equal(fs.readFileSync(path.join(t.ws, 'add.js'), 'utf8').includes('a + b'), true, 'the real tool executor edited the workspace')
    const mid = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual(mid.budget.operations.map((o) => o.agentId.slice(0, 3) + ':' + o.state), ['orc:settled', 'eng:settled', 'eng:settled', 'eng:settled', 'orc:settled'], 'every request of every agent is one settled N02 operation, in the order the agents ran')
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] }); assert.equal(verify.verdict, 'passed', JSON.stringify(verify))
    const st = await ask({ op: 'task', taskId: t.taskId }); const done = await ask({ op: 'complete', taskId: t.taskId, expectedRevision: st.revision }); assert.equal(done.state, 'complete', JSON.stringify(done))
    const fin = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual(fin.agents.map((a) => a.route), ['opencode-go/glm-5.3', 'opencode-go/muse-spark-1.3-contributor', 'opencode-go/kimi-k3'])
    assert.deepEqual(fin.agents.map((a) => a.usage.reportedTokens), [260, 30, 130], 'each agent is charged only its own provider-reported usage (orchestrator 2x130, worker 3x10, reviewer 130)')
    assert.equal((await ask({ op: 'metrics' })).open, 0)
    pass('A: a real EMv2 worker session runs under the plan, the orchestrator is called only before the worker exists and after its turn ended, every request of all three agents is one settled N02 operation, N03 verifies and N04 completes')
  }

  // ───────────── B. continue: the orchestrator's guidance becomes a second turn of the SAME real session ─────────────
  {
    const t = await newTask('b', FILES)
    await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, { text: 'I looked at add.js.' }, EDIT, { text: 'Fixed add().' }]) })
    await ask({ op: 'scriptOrchestrator', plan: PLAN, assess: ['{"decision":"continue","reason":"add.js is unchanged","guidance":"You did not change add.js. Change the minus to a plus."}', '{"decision":"ready","reason":"fixed"}'] })
    const before = (await ask({ op: 'orchestratorCalls' })).calls.length
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.deepEqual([run.rounds, run.decision, run.workerRequests, run.orchestratorRequests], [2, 'ready', 4, 3])
    const session = await ask({ op: 'inspect', sessionId: run.sessionId })
    assert.deepEqual(session.turnEnds, ['completed', 'completed'], 'two real turns on one session'); assert.deepEqual(session.toolCalls, ['read', 'edit']); assert.equal(session.llmCalls, 4)
    const calls = (await ask({ op: 'orchestratorCalls' })).calls.slice(before); assert.deepEqual(calls.map((c) => c.kind), ['plan', 'assess', 'assess'])
    assert.ok(calls[1].workerTurnsEnded >= 1 && calls[2].workerTurnsEnded >= 2, 'each assessment waits for its own worker turn to end')
    const mid = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual(mid.budget.operations.map((o) => o.agentId.slice(0, 3) + ':' + o.state), ['orc:settled', 'eng:settled', 'eng:settled', 'orc:settled', 'eng:settled', 'eng:settled', 'orc:settled'], 'distinct turns of one session are admitted as distinct requests (no collision, no replay)')
    assert.deepEqual(mid.orchestration.decisions.map((d) => d.decision), ['continue', 'ready'])
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] }); assert.equal(verify.verdict, 'passed', JSON.stringify(verify))
    pass('B: a continue decision sends the guidance to the same real session as a second turn; admission is per request across turns; the second assessment follows the second turn')
  }

  // ───────────── C. the worker's tool surface stays default-deny under Complex ─────────────
  {
    const t = await newTask('c', FILES); const escape = path.join(path.dirname(t.ws), 'escape-' + path.basename(t.ws) + '.txt')
    await ask({ op: 'scriptNext', steps: steps(t.ws, [{ tool: { name: 'write', args: { file_path: escape, content: 'escaped' } } }, { tool: { name: 'bash', args: { command: 'echo hi' } } }, { tool: { name: 'web_fetch', args: { url: 'http://127.0.0.1:1/' } } }, EDIT, { text: 'Fixed add().' }]) })
    await ask({ op: 'scriptOrchestrator', plan: PLAN, assess: ['{"decision":"ready","reason":"ok"}'] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    const session = await ask({ op: 'inspect', sessionId: run.sessionId })
    assert.equal(fs.existsSync(escape), false, 'a write outside the task workspace never happened')
    assert.ok(session.toolResultBodies.filter((b) => /Nova Simple:/.test(b)).length >= 3, 'the write outside the workspace, the shell and the web fetch were each denied by the Nova boundary: ' + JSON.stringify(session.toolResultBodies.map((b) => b.slice(0, 120))))
    assert.equal(fs.readFileSync(path.join(t.ws, 'add.js'), 'utf8').includes('a + b'), true)
    pass('C: under Complex the worker is still default-deny: a write outside the workspace, the shell (not enabled here) and a web fetch are refused by the Nova boundary while the allowed edit goes through')
  }

  // ───────────── D. an invalid plan starts no worker session ─────────────
  {
    const t = await newTask('d', FILES); const m0 = await ask({ op: 'metrics' })
    await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, EDIT, { text: 'must never run' }]) }); await ask({ op: 'scriptOrchestrator', plan: 'I think we should start by reading the code.' })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision })
    assert.deepEqual([run.error.code, run.error.details.reason], ['ORCHESTRATOR_INVALID', 'no-json-object'])
    const st = await ask({ op: 'task', taskId: t.taskId }); const m1 = await ask({ op: 'metrics' })
    assert.equal(st.execution.effects.filter((e) => e.kind === 'agent-session').length, 0); assert.deepEqual([m1.simple.requestsAdmitted, m1.simple.turnEnds], [m0.simple.requestsAdmitted, m0.simple.turnEnds], 'no worker request, no worker turn')
    assert.equal(fs.readFileSync(path.join(t.ws, 'add.js'), 'utf8'), FILES['add.js'], 'the workspace is untouched'); assert.equal(st.status, 'running')
    assert.equal((await ask({ op: 'verify', taskId: t.taskId, expectedRevision: st.revision, checks: ['unit'] })).error.code, 'ORCHESTRATOR_NOT_READY')
    // the unused scripted worker steps are consumed by the next session, so clear them with a harmless re-script
    await ask({ op: 'scriptNext', steps: null })
    pass('D: prose instead of a plan fails closed with a typed error: no worker session, no worker request, workspace untouched, verification unavailable')
  }

  // ───────────── E. a worker that edits nothing is not a candidate, whatever the orchestrator says ─────────────
  {
    const t = await newTask('e', FILES)
    await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, { text: 'It looks fine to me.' }]) }); await ask({ op: 'scriptOrchestrator', plan: PLAN, assess: ['{"decision":"ready","reason":"the worker says it is fine","verdict":"passed"}'] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    const v = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] })
    assert.equal(v.error.code, 'NO_WORKSPACE_CHANGE', JSON.stringify(v))
    pass('E: an orchestrator "ready" (even claiming a verdict) cannot turn an unchanged workspace into a candidate')
  }
}
catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaComplex.RealHost: ${passed} groups passed.`)
process.exit(exitCode)

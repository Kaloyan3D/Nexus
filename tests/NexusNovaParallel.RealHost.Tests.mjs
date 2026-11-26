// Nova Parallel on a REAL DSH host (child process, pinned DSH 0.2.2, real agent loop, real Muse plane, real tool executor, real
// sessions) with a SCRIPTED model and a SCRIPTED orchestrator provider: proves what the deterministic suite can only emulate -
//   - several REAL worker sessions run at the same time on one host (a rendezvous inside the real model stream can only be passed
//     if both sessions are in flight together; the DSH event timeline shows the overlap),
//   - each worker is a real EMv2/Muse session in its OWN isolated directory (its own DSH workspace), every one of its requests is
//     admitted per request by N02 on its OWN budget scope through the real DSH event order,
//   - the orchestrator is called only before any worker exists and after every worker finished,
//   - each worker's tool surface stays default-deny and confined to its own directory (sibling workers, the task workspace),
//   - the OS-confined shell works for concurrent workers without one worker's turn end touching another's command,
//   - a rebase after a real conflict, and a SIGKILL of the whole host while two real workers are live.
// The host is TEST-ONLY trusted development composition (tests/lib/NovaSimpleDevHost.mjs); the shipped host cannot be configured
// like this. The models are scripted, so this is NOT live-model evidence. No network, no credential.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novaparallel-realhost-'))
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
  git(dir, 'init', '-q', '-b', 'main'); for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) } git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
const env = { ...process.env, DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }
delete env.NEXUS_IPC
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const wsRoot = path.join(scratch, 'worker-workspaces')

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

let host = null; let msgId = 0; let exitCode = 0
const ask = async (message, timeoutMs = 120000) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, timeoutMs); return r.result }
async function boot(config) {
  host = startHost(); const ready = await host.next((m) => m.type === 'ready', 120000); assert.equal(ready.ownership, 'held')
  const cfg = await ask({ op: 'configureParallel', workspacesRoot: wsRoot, inputBound: 500, outputBound: 100, maxConcurrent: 2, ...config }); assert.equal(cfg.ready, true, JSON.stringify(cfg)); return cfg
}
const FILES = { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'add(a, b) returns the sum.\n', 'shared.js': 'exports.config = {\n  alpha: 1,\n  beta: 2,\n  gamma: 3,\n  delta: 4,\n  epsilon: 5,\n  zeta: 6,\n  eta: 7,\n  theta: 8,\n}\n' }
const BUDGET = { engineerRequests: 12, engineerTokens: 120000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 120000 }
const nodeOf = (id, over = {}) => ({ id, title: 'Part ' + id, brief: 'BRIEF-' + id, dependsOn: [], paths: [], weight: 1, ...over })
const planOf = (nodes) => JSON.stringify({ summary: 'Fix add, document it, then update the README.', nodes, acceptance: ['add(2,3)===5'], risks: [] })
const sessionIdOf = (taskId, attemptId, nodeId, n) => 'nova_' + sha(taskId + ':' + attemptId + ':' + nodeId + ':' + n).slice(0, 32)
const tool = (name, args, extra = {}) => ({ tool: { name, args }, ...extra })
async function newTask(label, files = FILES, budget = BUDGET) { const ws = makeRepo(label, files); const t = await ask({ op: 'newTask', key: 'np-' + label, workspace: ws, prompt: 'fix add so add(2,3) is 5, document it, update the README', budget }); assert.ok(t.taskId, JSON.stringify(t)); return { ws, ...t } }
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8')

const only = process.env.NEXUS_RH_ONLY || ''   // diagnostics only: run one group (A, E or F)
try {
  if (only && only !== 'A') throw Object.assign(new Error('skip'), { skipAll: true })
  await boot({})

  // ───────────── A. two REAL worker sessions at the same time, a dependent third, then verify and complete ─────────────
  {
    const t = await newTask('a'); await ask({ op: 'barrier', name: 'a-both', count: 2, timeoutMs: 45000 })
    await ask({ op: 'scriptNodes', scripts: {
      fix: [[tool('read', { file_path: 'add.js' }, { barrier: 'a-both' }), tool('edit', { file_path: 'add.js', old_string: 'a - b', new_string: 'a + b' }), { text: 'Fixed add().' }]],
      docs: [[tool('write', { file_path: 'docs/NOTES.md', content: 'add() returns the sum of its two arguments.\n' }, { barrier: 'a-both' }), { text: 'Wrote the notes.' }]],
      readme: [[tool('edit', { file_path: 'README.md', old_string: 'returns the sum.', new_string: 'returns the sum. See docs/NOTES.md.' }), { text: 'Updated the README.' }]],
    } })
    await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('fix', { paths: ['add.js'] }), nodeOf('docs', { paths: ['docs/'] }), nodeOf('readme', { dependsOn: ['fix', 'docs'], paths: ['README.md'] })]), assess: ['{"decision":"ready","reason":"add is fixed, documented and the README points at the notes"}'] })
    const before = (await ask({ op: 'orchestratorCalls' })).calls.length
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.deepEqual([run.strategy, run.decision, run.nodes.map((n) => n.state), run.orchestratorRequests, run.workerRequests], ['parallel', 'ready', ['integrated', 'integrated', 'integrated'], 2, 3 + 2 + 2 === 7 ? 7 : run.workerRequests], JSON.stringify(run))
    assert.equal(run.concurrency.peak, 2, 'two real sessions were live at once'); const b = await ask({ op: 'barrierState', name: 'a-both' }); assert.equal(b.arrived, 2, 'the rendezvous inside the REAL model stream was passed: both sessions were in flight together')
    const mid = await ask({ op: 'task', taskId: t.taskId }); const attemptId = mid.attempt.attemptId
    const sid = (n) => sessionIdOf(t.taskId, attemptId, n, 1)
    const [fix, docs, readme] = [await ask({ op: 'inspect', sessionId: sid('fix') }), await ask({ op: 'inspect', sessionId: sid('docs') }), await ask({ op: 'inspect', sessionId: sid('readme') })]
    assert.deepEqual([...new Set([fix, docs, readme].flatMap((x) => x.observed.map((o) => [o.provider + '/' + o.model, o.effort, o.maxTokens].join('|'))))], ['opencode-go/muse-spark-1.3-contributor|medium|32768'], 'every parallel worker sends the whole Controller target')
    assert.deepEqual([fix.toolCalls, fix.turnEnds, fix.llmCalls], [['read', 'edit'], ['completed'], 3]); assert.deepEqual([docs.toolCalls, docs.turnEnds, docs.llmCalls], [['write'], ['completed'], 2]); assert.deepEqual([readme.toolCalls, readme.turnEnds], [['edit'], ['completed']])
    const life = (await ask({ op: 'lifecycle' })).events; const at = (id, type, first = true) => { const es = life.filter((e) => e.sessionId === sid(id) && e.type === type); return es[first ? 0 : es.length - 1].at }
    assert.ok(at('fix', 'assistant/message') < at('docs', 'turn/end') && at('docs', 'assistant/message') < at('fix', 'turn/end'), 'the DSH event timeline overlaps: each worker produced output before the other finished')
    assert.ok(at('readme', 'assistant/message') > Math.max(at('fix', 'turn/end'), at('docs', 'turn/end')), 'the dependent node ran strictly after both of its dependencies finished')
    const calls = (await ask({ op: 'orchestratorCalls' })).calls.slice(before); assert.deepEqual(calls.map((c) => [c.kind, c.liveSessions]), [['plan', 0], ['assess', 0]], 'the orchestrator was called only when no worker session was live')
    assert.deepEqual(['add.js', 'README.md'].map((f) => read(t.ws, f).includes('a + b') || read(t.ws, f).includes('docs/NOTES.md')), [true, true]); assert.equal(read(t.ws, 'docs/NOTES.md'), 'add() returns the sum of its two arguments.\n')
    assert.deepEqual(fs.existsSync(path.join(wsRoot, t.taskId)) ? fs.readdirSync(path.join(wsRoot, t.taskId)) : [], [], 'the integrated workers\' directories are gone')
    assert.deepEqual(mid.agents.filter((a) => a.role === 'worker').map((a) => [a.agentId, a.usage.authorizedCalls]), [['worker-fix', 3], ['worker-docs', 2], ['worker-readme', 2]], 'every request of every worker was one N02 operation on its OWN scope')
    assert.equal((await ask({ op: 'metrics' })).open, 0, 'no admitted request is left open')
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] }); assert.equal(verify.verdict, 'passed', JSON.stringify(verify))
    const st = await ask({ op: 'task', taskId: t.taskId }); const done = await ask({ op: 'complete', taskId: t.taskId, expectedRevision: st.revision }); assert.equal(done.state, 'complete', JSON.stringify(done))
    const fin = await ask({ op: 'task', taskId: t.taskId }); assert.deepEqual(fin.agents.map((a) => a.agentId), ['orchestrator-1', 'worker-fix', 'worker-docs', 'worker-readme', 'reviewer-1']); assert.equal(fin.review.independent, true)
    pass('A: two REAL EMv2 worker sessions run at the same time (rendezvous inside the real model stream + overlapping DSH event timeline), a dependent third runs after both, the orchestrator is called only with no live worker, every worker request is one N02 operation on its own scope, N03 verifies the integrated candidate and N04 completes')
  }

  // ───────────── B. each real worker is confined to ITS OWN directory (sibling workers, the task workspace) and default-deny ─────────────
  {
    const t = await newTask('b'); const escape = path.join(t.ws, 'pwned.txt')
    await ask({ op: 'barrier', name: 'b-both', count: 2, timeoutMs: 45000 })
    await ask({ op: 'scriptNodes', scripts: {
      x: [[tool('write', { file_path: escape, content: 'escaped to the task workspace' }, { barrier: 'b-both' }), tool('write', { file_path: '../y-a1/planted.txt', content: 'planted in a sibling' }), tool('bash', { command: 'echo hi' }), tool('web_fetch', { url: 'http://127.0.0.1:1/' }), tool('write', { file_path: 'x.txt', content: 'x part\n' }), { text: 'Done with x.' }]],
      y: [[tool('write', { file_path: 'y.txt', content: 'y part\n' }, { barrier: 'b-both', delayMs: 300 }), { text: 'Done with y.' }]],
    } })
    await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('x', { paths: ['x.txt'] }), nodeOf('y', { paths: ['y.txt'] })]), assess: ['{"decision":"ready","reason":"both parts exist"}'] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    const attemptId = (await ask({ op: 'task', taskId: t.taskId })).attempt.attemptId
    const x = await ask({ op: 'inspect', sessionId: sessionIdOf(t.taskId, attemptId, 'x', 1) })
    assert.ok(x.toolResultBodies.filter((r) => /Nova Simple:/.test(r)).length >= 4, 'the write to the task workspace, the write into a sibling worker\'s directory, the shell and the web fetch were each denied by the Nova boundary: ' + JSON.stringify(x.toolResultBodies.map((r) => r.slice(0, 110))))
    assert.deepEqual(fs.readdirSync(t.ws).filter((f) => !['.git', 'add.js', 'README.md', 'shared.js'].includes(f)).sort(), ['x.txt', 'y.txt'], 'nothing but the two legitimate results reached the task workspace (no pwned.txt, no planted.txt)'); assert.equal(read(t.ws, 'x.txt'), 'x part\n')
    pass('B: concurrent real workers are default-deny and confined to their OWN directory: a write into the task workspace, a write into a sibling worker\'s directory, the shell and a web fetch are refused by the Nova boundary while each worker\'s legitimate edits are integrated')
  }

  // ───────────── C. a real conflict: the second worker is re-run on top of the first's result (a real second session) ─────────────
  {
    const t = await newTask('c'); await ask({ op: 'barrier', name: 'c-both', count: 2, timeoutMs: 45000 })
    await ask({ op: 'scriptNodes', scripts: {
      first: [[tool('edit', { file_path: 'shared.js', old_string: 'alpha: 1', new_string: 'alpha: 100' }, { barrier: 'c-both' }), { text: 'Changed alpha.' }]],
      second: [[tool('edit', { file_path: 'shared.js', old_string: 'alpha: 1', new_string: 'alpha: 200' }, { barrier: 'c-both', delayMs: 1500 }), { text: 'Changed alpha too.' }],
        [tool('edit', { file_path: 'shared.js', old_string: 'beta: 2', new_string: 'beta: 200' }), { text: 'Changed beta on top of the integrated result.' }]],
    } })
    await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('first'), nodeOf('second')]), assess: ['{"decision":"ready","reason":"both edits are in"}'] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.deepEqual(run.nodes.map((n) => [n.id, n.state, n.attempts]), [['first', 'integrated', 1], ['second', 'integrated', 2]], 'the second worker conflicted once and was re-run once')
    const shared = read(t.ws, 'shared.js'); assert.ok(/alpha: 100/.test(shared) && /beta: 200/.test(shared) && !/alpha: 200/.test(shared), 'the first worker\'s edit was not overwritten; the rebased edit was applied on top')
    const attemptId = (await ask({ op: 'task', taskId: t.taskId })).attempt.attemptId; const s2 = await ask({ op: 'inspect', sessionId: sessionIdOf(t.taskId, attemptId, 'second', 2) }); assert.deepEqual([s2.toolCalls, s2.turnEnds], [['edit'], ['completed']], 'the rebase was a real second session')
    const st = await ask({ op: 'task', taskId: t.taskId }); assert.deepEqual(st.orchestration.nodes.map((n) => [n.id, n.attempts, n.conflicts]), [['first', 1, 0], ['second', 2, 1]])
    pass('C: a real conflict (two real workers editing the same line) is detected at integration, never overwritten, and resolved by re-running the loser as a second real session on top of the winner\'s result')
  }

  // ───────────── D. an invalid plan starts no worker session; a malformed assessment never restarts the finished workers ─────────────
  {
    const t = await newTask('d'); const m0 = await ask({ op: 'metrics' })
    await ask({ op: 'scriptOrchestrator', plan: 'I think we should split this into two parts.' })
    const bad = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.deepEqual([bad.error.code, bad.error.details.reason], ['ORCHESTRATOR_INVALID', 'no-json-object'])
    const m1 = await ask({ op: 'metrics' }); assert.deepEqual([m1.simple.requestsAdmitted, m1.simple.turnEnds], [m0.simple.requestsAdmitted, m0.simple.turnEnds], 'no worker request, no worker turn'); assert.equal(read(t.ws, 'add.js'), FILES['add.js'])
    await ask({ op: 'scriptNodes', scripts: { only: [[tool('edit', { file_path: 'add.js', old_string: 'a - b', new_string: 'a + b' }), { text: 'Fixed.' }]] } })
    await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('only', { paths: ['add.js'] })]), assess: ['the candidate looks great', '{"decision":"ready","reason":"fixed"}'] })
    const st0 = await ask({ op: 'task', taskId: t.taskId }); const r1 = await ask({ op: 'run', taskId: t.taskId, expectedRevision: st0.revision }); assert.equal(r1.error.code, 'ORCHESTRATOR_INVALID'); assert.equal(r1.error.details.workerFinished, true); assert.equal(read(t.ws, 'add.js'), FILES['add.js'], 'nothing is published before the assessment is accepted')
    const turns = (await ask({ op: 'metrics' })).simple.turnEnds; const st1 = await ask({ op: 'task', taskId: t.taskId }); const r2 = await ask({ op: 'run', taskId: t.taskId, expectedRevision: st1.revision }); assert.ok(!r2.error, JSON.stringify(r2.error))
    assert.equal((await ask({ op: 'metrics' })).simple.turnEnds, turns, 'the finished worker was NOT restarted: the assessment was asked again'); assert.ok(read(t.ws, 'add.js').includes('a + b'))
    assert.equal((await ask({ op: 'verify', taskId: t.taskId, expectedRevision: r2.revision, checks: ['unit'] })).verdict, 'passed')
    pass('D: prose instead of a plan starts no worker; a malformed assessment publishes nothing and is asked again WITHOUT restarting the finished real worker')
  }
} catch (error) {
  if (!(error && error.skipAll)) { exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ } }
} finally {
  try { if (host) await host.stop() } catch { /* already gone */ }
}

// ───────────── E. the OS-confined shell under concurrent workers (macOS only: the only implemented confinement) ─────────────
if (exitCode === 0 && process.platform === 'darwin' && (!only || only === 'E')) {
  try {
    await boot({ shell: true })
    const t = await newTask('e'); await ask({ op: 'shellStatus' })
    assert.equal((await ask({ op: 'shellStatus' })).available, true, 'the OS confinement is available on this host')
    await ask({ op: 'barrier', name: 'e-both', count: 2, timeoutMs: 45000 })
    await ask({ op: 'scriptNodes', scripts: {
      p: [[tool('bash', { command: 'echo P-WORK > p.txt && sleep 2 && echo p-finished', description: 'p works' }, { barrier: 'e-both' }), tool('bash', { command: 'cat ../q-a1/q.txt 2>&1; echo EXIT:$?', description: 'p probes a sibling' }), { text: 'p done' }]],
      q: [[tool('bash', { command: 'echo Q-SECRET-CONTENT > q.txt && echo q-finished', description: 'q works' }, { barrier: 'e-both' }), { text: 'q done: my turn ends while p\'s command is still running' }]],
    } })
    await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('p', { paths: ['p.txt'] }), nodeOf('q', { paths: ['q.txt'] })]), assess: ['{"decision":"ready","reason":"both wrote their files"}'] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.equal(run.concurrency.peak, 2); const attemptId = (await ask({ op: 'task', taskId: t.taskId })).attempt.attemptId
    const effects = (await ask({ op: 'journalEffects', taskId: t.taskId, kind: 'shell-command' })).effects
    const byAgent = {}; for (const e of effects) (byAgent[e.params.agentId] = byAgent[e.params.agentId] || []).push(e.state)
    assert.deepEqual(byAgent, { 'worker-p': ['succeeded', 'succeeded'], 'worker-q': ['succeeded'] }, 'q\'s turn ended while p\'s command was running, and p\'s command still settled SUCCEEDED (never uncertain): one worker\'s turn end does not touch another worker\'s commands')
    const p = await ask({ op: 'inspect', sessionId: sessionIdOf(t.taskId, attemptId, 'p', 1) }); const out = p.toolResultBodies.join('\n')
    assert.ok(/p-finished/.test(out), 'p\'s own command ran: ' + out.slice(0, 1800) + ' | effects ' + JSON.stringify(byAgent)); assert.doesNotMatch(out, /Q-SECRET-CONTENT/, 'p could not read q\'s directory through the shell: the OS confinement denies every path outside the worker\'s own directory'); assert.doesNotMatch(out, /EXIT:0/, 'the attempt to read a sibling worker\'s file did not succeed')
    assert.equal(read(t.ws, 'q.txt').trim(), 'Q-SECRET-CONTENT', 'q\'s own result is intact and integrated'); assert.equal(read(t.ws, 'p.txt').trim(), 'P-WORK')
    pass('E: the OS-confined shell works for concurrent real workers: each command is one durable effect attributed to its worker, a worker\'s turn end never settles another worker\'s command, and a worker cannot read a sibling worker\'s directory through the shell')
  } catch (error) {
    exitCode = 1
    console.error('FAIL: ' + (error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
  } finally { try { if (host) await host.stop() } catch { /* already gone */ } }
} else if (process.platform !== 'darwin') console.log('SKIP: E (OS-confined shell) runs on macOS only; Linux/Windows fail closed')

// ───────────── F. SIGKILL of the whole host while two REAL worker sessions are live ─────────────
if (exitCode === 0 && (!only || only === 'F')) {
  let t = null; let started = null
  try {
    await boot({})
    t = await newTask('f'); await ask({ op: 'scriptNodes', scripts: { k1: [[tool('write', { file_path: 'k1.txt', content: 'k1' }, { delayMs: 60000 }), { text: 'never' }]], k2: [[tool('write', { file_path: 'k2.txt', content: 'k2' }, { delayMs: 60000 }), { text: 'never' }]] } })
    await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('k1', { paths: ['k1.txt'] }), nodeOf('k2', { paths: ['k2.txt'] })]), assess: ['{"decision":"ready","reason":"x"}'] })
    const id = ++msgId; host.send(JSON.stringify({ op: 'run', taskId: t.taskId, expectedRevision: t.revision, id }))   // never awaited: the host is killed under it
    await new Promise((r) => setTimeout(r, 750))   // the host serializes messages that arrive in ONE stdin chunk: let the run be dispatched first
    const trace = []; const t0 = Date.now()
    for (let i = 0; i < 300; i += 1) { const s = await ask({ op: 'task', taskId: t.taskId }); started = s.execution.effects.filter((e) => e.kind === 'agent-session' && e.state === 'intended').length; trace.push([Date.now() - t0, started, s.execution.effects.map((e) => e.kind.slice(0, 5) + ':' + e.state).join(',')]); if (started === 2) break; await new Promise((r) => setTimeout(r, 100)) }
    assert.equal(started, 2, 'two real worker sessions are live (both intents are durable, neither has an outcome): trace ' + JSON.stringify(trace.filter((_, i) => i % 15 === 0 || i < 5).slice(0, 40)) + ' | ' + JSON.stringify((await ask({ op: 'task', taskId: t.taskId })).execution) + ' k1 ' + JSON.stringify(await (async () => { const tt = await ask({ op: 'task', taskId: t.taskId }); const i = await ask({ op: 'inspect', sessionId: sessionIdOf(t.taskId, tt.attempt.attemptId, 'k1', 1) }); return { toolCalls: i.toolCalls, turnEnds: i.turnEnds, llmCalls: i.llmCalls, bodies: i.toolResultBodies.map((b) => b.slice(0, 200)), observed: i.observed } })()))
    host.child.kill('SIGKILL'); await host.exited
    await boot({})
    const st = await ask({ op: 'task', taskId: t.taskId }); const effects = st.execution.effects.filter((e) => e.kind === 'agent-session')
    assert.deepEqual([st.status, effects.map((e) => e.state)], ['held', ['held', 'held']], 'after the crash both unconfirmed worker sessions are held: ' + JSON.stringify(st.statusReason))
    const m = await ask({ op: 'metrics' }); assert.equal(m.simple.requestsAdmitted, 0, 'the new host admitted nothing: no worker was re-started')
    const rerun = await ask({ op: 'run', taskId: t.taskId, expectedRevision: st.revision }); assert.ok(rerun.error, 'a held task cannot be run again'); assert.equal((await ask({ op: 'metrics' })).simple.requestsAdmitted, 0)
    assert.deepEqual(fs.readdirSync(t.ws).sort(), ['.git', 'README.md', 'add.js', 'shared.js'], 'the task workspace is untouched'); assert.ok(fs.readdirSync(path.join(wsRoot, t.taskId)).length === 2, 'both workers\' directories are retained (quarantined) for inspection')
    assert.equal((await ask({ op: 'verify', taskId: t.taskId, expectedRevision: st.revision, checks: ['unit'] })).error !== undefined, true); assert.equal((await ask({ op: 'complete', taskId: t.taskId, expectedRevision: st.revision })).error !== undefined, true)
    pass('F: SIGKILL of the host while two REAL worker sessions are live: the restarted host holds both unconfirmed sessions, admits nothing, re-runs nothing, leaves the task workspace untouched, keeps both worker directories, and refuses run, verify and complete')

    // ───────────── G. the SAME held task, resolved by the authenticated operator: inspect -> confirm -> release -> resume on fresh sessions -> verify -> complete ─────────────
    const insp = await ask({ op: 'inspectHold', taskId: t.taskId })
    assert.deepEqual([insp.state, insp.releasable, insp.canRelease, insp.canAbandon], ['held', true, false, true], JSON.stringify([insp.hold, insp.releaseBlockers]))
    const sessionOps = insp.heldOperations.filter((o) => o.kind === 'agent-session'); assert.equal(sessionOps.length, 2)
    assert.ok(sessionOps.every((o) => o.issuedBy === 'previous-host-generation' && o.outcome === 'confirmed-failed' && o.allowed.includes('confirm')), 'both sessions belong to the dead host generation: the Controller can establish that nothing of them can still run: ' + JSON.stringify(sessionOps.map((o) => [o.outcome, o.basis])))
    assert.ok(insp.heldOperations.every((o) => o.outcome !== 'unknown'), 'nothing is left unknown: ' + JSON.stringify(insp.heldOperations.map((o) => [o.kind, o.outcome])))
    const remaining = (view) => view.budget.scopes.reduce((n, s) => n + s.remaining.tokens, 0)
    const budgetBefore = remaining(await ask({ op: 'task', taskId: t.taskId }))
    // the operator cannot release without resolving: nothing was replayed by merely asking
    assert.equal((await ask({ op: 'metrics' })).simple.requestsAdmitted, 0, 'inspection admitted and started nothing')
    const res = await ask({ op: 'resolveHold', taskId: t.taskId, expectedRevision: insp.revision, decisions: insp.heldOperations.map((o) => ({ opId: o.opId, decision: 'confirm' })), release: true, reason: 'the host was SIGKILLed under both workers; confirmed by the Controller' })
    assert.ok(!res.error, JSON.stringify(res.error)); assert.ok(res.results.every((r) => r.ok), JSON.stringify(res.results)); assert.equal(res.release && res.release.released, true, JSON.stringify(res.release)); assert.equal(res.state, 'executing', 'released to where the hold came from')
    const afterRelease = await ask({ op: 'task', taskId: t.taskId })
    assert.ok(remaining(afterRelease) <= budgetBefore, 'resolution never refunds uncertain consumption without usage evidence'); assert.equal((await ask({ op: 'metrics' })).simple.requestsAdmitted, 0, 'releasing admitted nothing: no worker was replayed by the release')
    const after = await ask({ op: 'inspectHold', taskId: t.taskId }); assert.equal(after.holdReleases, 1); assert.ok(after.holdEvidence.some((e) => e.kind === 'hold-release' && e.operatorId === 'dev-host') && after.holdEvidence.some((e) => e.kind === 'hold-resolution' && e.operatorId === 'dev-host'), 'the resolution and the release carry the operator provenance: ' + JSON.stringify(after.holdEvidence))
    // the run resumes on FRESH worker sessions (attempt 2 of each node), never the dead ones; the plan is durable so the orchestrator is only asked to assess
    await ask({ op: 'scriptNodes', scripts: { k1: [[tool('edit', { file_path: 'add.js', old_string: 'a - b', new_string: 'a + b' }), tool('write', { file_path: 'k1.txt', content: 'k1' }), { text: 'k1 done.' }]], k2: [[tool('write', { file_path: 'k2.txt', content: 'k2' }), { text: 'k2 done.' }]] } })
    await ask({ op: 'scriptOrchestrator', assess: ['{"decision":"ready","reason":"both parts were redone after the operator resolved the hold"}'] })
    const resumed = await ask({ op: 'run', taskId: t.taskId, expectedRevision: afterRelease.revision }); assert.ok(!resumed.error, JSON.stringify(resumed.error))
    assert.deepEqual([resumed.decision, resumed.nodes.map((n) => n.state)], ['ready', ['integrated', 'integrated']], JSON.stringify(resumed))
    assert.deepEqual(['add.js', 'k1.txt', 'k2.txt'].map((f) => fs.existsSync(path.join(t.ws, f))), [true, true, true], 'the integrated result was published')
    assert.ok(read(t.ws, 'add.js').includes('a + b'))
    const v2 = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: resumed.revision, checks: ['unit'] }); assert.equal(v2.verdict, 'passed', JSON.stringify(v2))
    const fin = await ask({ op: 'task', taskId: t.taskId }); const done = await ask({ op: 'complete', taskId: t.taskId, expectedRevision: fin.revision }); assert.equal(done.state, 'complete', JSON.stringify(done))
    assert.equal((await ask({ op: 'metrics' })).open, 0, 'no admitted request is left open')
    pass('G: the same SIGKILL-held task is inspected, resolved by the operator (both dead sessions confirmed by the Controller, budget not refunded, provenance recorded), released to running, resumed on fresh sessions without replaying the dead ones, integrated, published, verified and completed')
  } catch (error) {
    exitCode = 1
    console.error('FAIL: ' + (error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
  } finally { try { if (host) await host.stop() } catch { /* already gone */ } }
}

// ───────────── H. DIAGNOSTIC STRESS for the unexplained `blocked` worker turns: repeated concurrent three-worker starts on the real host ─────────────
// A `blocked` turn end means a gate on agent/pre-step refused the step before any model request. The original live episode (two of three concurrent workers,
// 114-128 s after start, no admitted request) was not reproduced anywhere. This group is the deterministic reproduction attempt on the REAL gate chain
// (Controller host gate + legacy bridge + EMv2/Muse plane): several rounds of three simultaneous worker starts; the outermost pre-step recorder shows what
// every gate chain decided and how long it took. A defect would show as a refusal, a thrown gate, a turn that is not `completed`, or a stalled chain.
if (exitCode === 0 && (!only || only === 'H')) {
  try {
    await boot({ maxConcurrent: 3 })
    const ROUNDS = Number(process.env.NEXUS_RH_ROUNDS || 4); const all = []
    for (let round = 1; round <= ROUNDS; round += 1) {
      const t = await newTask('h' + round)
      const one = (id, file) => [[tool('write', { file_path: file, content: id + ' round ' + round + '\n' }), { text: id + ' done.' }]]
      await ask({ op: 'scriptNodes', scripts: { w1: one('w1', 'w1.txt'), w2: one('w2', 'w2.txt'), w3: one('w3', 'w3.txt') } })
      await ask({ op: 'scriptOrchestrator', plan: planOf([nodeOf('w1', { paths: ['w1.txt'] }), nodeOf('w2', { paths: ['w2.txt'] }), nodeOf('w3', { paths: ['w3.txt'] })]), assess: ['{"decision":"ready","reason":"three files written"}'] })
      const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, 'round ' + round + ': ' + JSON.stringify(run.error))
      assert.deepEqual([run.decision, run.nodes.map((n) => n.state), run.concurrency.peak], ['ready', ['integrated', 'integrated', 'integrated'], 3], 'round ' + round + ': three real sessions in flight together and all integrated')
      const attemptId = (await ask({ op: 'task', taskId: t.taskId })).attempt.attemptId
      for (const id of ['w1', 'w2', 'w3']) { const s = await ask({ op: 'inspect', sessionId: sessionIdOf(t.taskId, attemptId, id, 1) }); assert.deepEqual(s.turnEnds, ['completed'], 'round ' + round + ' ' + id + ': the turn completed, it was not blocked'); all.push(sessionIdOf(t.taskId, attemptId, id, 1)) }
    }
    const trace = (await ask({ op: 'preStepTrace', limit: 600 })).entries.filter((e) => all.includes(e.sessionId))
    assert.ok(trace.length >= all.length, 'the pre-step recorder saw every worker session: ' + trace.length)
    const decisions = trace.reduce((o, e) => { o[e.decision] = (o[e.decision] || 0) + 1; return o }, {}); assert.deepEqual(Object.keys(decisions), ['enter'], 'every worker step was let through (decision enter); no gate refused or threw: ' + JSON.stringify(decisions))
    const first = trace.filter((e) => e.step === 1); const maxFirst = Math.max(...first.map((e) => e.ms)); assert.ok(maxFirst < 30000, 'no first-step gate chain stalled: ' + maxFirst + ' ms')
    const refusals = (await ask({ op: 'controllerLog', sessionIds: all, limit: 200 })).lines.filter((l) => /refused|inconclusive|held|blocked/i.test(String(l.event))); assert.deepEqual(refusals, [], 'the Controller logged no refusal for any worker session')
    console.log('DIAG(H): ' + JSON.stringify({ rounds: ROUNDS, workerSessions: all.length, firstStepGateMs: { min: Math.min(...first.map((e) => e.ms)), max: maxFirst }, legacyBridge: await ask({ op: 'legacyStats' }) }))
    pass('H: ' + ROUNDS + ' rounds of three simultaneous REAL worker starts: every first step passed the real gate chain (no refusal, no throw, no stall), every turn completed, nothing was blocked; the pre-step gate timings and legacy-bridge counters are recorded')
  } catch (error) {
    exitCode = 1
    console.error('FAIL: ' + (error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
  } finally { try { if (host) await host.stop() } catch { /* already gone */ } }
}

if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
console.log(`NexusNovaParallel.RealHost: ${passed} groups passed.`)
process.exit(exitCode)

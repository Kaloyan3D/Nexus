// The Nova STRATEGY ROUTER on a REAL DSH host (child process, pinned DSH 0.2.2, real agent loop, real Muse plane, real tool executor, real sessions) with
// SCRIPTED models (worker, classifier, orchestrators, reviewer): proves what the deterministic suite can only emulate -
//   - the adaptive composition holds the router and all THREE existing strategies on one host and one Foundation; a task runs under exactly the strategy
//     the router recorded for it, over real EMv2/Muse sessions admitted per request by N02 through the real DSH event order,
//   - Simple is chosen with NO classifier or orchestrator call; an ambiguous task buys ONE classification before any worker exists, and the existing
//     Complex / Parallel drivers then run unchanged (Parallel with several real sessions in flight at the same time),
//   - a budget too small for the preferred strategy falls back to a cheaper admissible one, or is refused with no DSH session and no provider contact,
//   - a SIGKILL of the whole host in the middle of a routed execution holds the task under the SAME decision, buys no second classification, and the
//     operator can inspect and close it.
// The host is TEST-ONLY trusted development composition (tests/lib/NovaSimpleDevHost.mjs); the shipped host cannot be configured like this. The models are
// scripted, so this is NOT live-model evidence. No network, no credential.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novarouter-realhost-'))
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

let host = null; let owner = null; let msgId = 0; let exitCode = 0
const ask = async (message, timeoutMs = 120000) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, timeoutMs); return r.result }
async function boot(config = {}) {
  host = startHost(); const ready = await host.next((m) => m.type === 'ready', 120000); assert.equal(ready.ownership, 'held'); owner = await ownerClient(ready)
  const cfg = await ask({ op: 'configureAdaptive', workspacesRoot: wsRoot, inputBound: 500, outputBound: 100, maxConcurrent: 3, maxNodes: 4, maxRounds: 2, ...config }); assert.equal(cfg.ready, true, JSON.stringify(cfg)); return cfg
}
const FIX = { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'add(a, b) returns the sum.\n' }
const MULTI = { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'Implement:\n1. add.js exports add(a, b)\n2. docs/NOTES.md explains it\n3. a second module util.js exports twice(x)\n', 'shared.js': 'exports.config = {\n  alpha: 1,\n  beta: 2,\n}\n' }
const comp = (id, size, dependsOn = []) => ({ id, title: 'Component ' + id, paths: [id + '.js'], size, dependsOn })
const classification = (over) => JSON.stringify({ recommendedStrategy: 'simple', rationale: 'scripted', difficulty: 'low', planningNeed: 'none', couplingRisk: 'low', components: [comp('c1', 's')], uncertainties: ['code not inspected'], resourceImplications: { verificationWorkload: 'light', notes: 'unit' }, selfReportedConfidence: 'medium', ...over })
const COMPLEX_CLS = classification({ recommendedStrategy: 'complex', rationale: 'coupled, needs planning', difficulty: 'high', planningNeed: 'required', couplingRisk: 'high', components: [comp('core', 'l'), comp('api', 'l', ['core'])] })
const PARALLEL_CLS = classification({ recommendedStrategy: 'parallel', rationale: 'three big independent parts and an integrator', difficulty: 'medium', planningNeed: 'helpful', components: [comp('fix', 'xl'), comp('docs', 'xl'), comp('util', 'xl'), comp('readme', 's', ['fix', 'docs', 'util'])], parallelOpportunities: [['fix', 'docs', 'util']] })
const COMPLEX_PLAN = JSON.stringify({ summary: 'Fix the sign bug in add().', steps: [{ id: 's1', title: 'Fix add' }], acceptance: ['add(2,3) === 5'], risks: [], workerBrief: 'Open add.js, fix the sign bug with the file tools, then say you are done.' })
const nodeOf = (id, over = {}) => ({ id, title: 'Part ' + id, brief: 'BRIEF-' + id, dependsOn: [], paths: [], weight: 1, ...over })
const PARALLEL_PLAN = JSON.stringify({ summary: 'Fix add, write notes and a util, then update the README.', nodes: [nodeOf('fix', { paths: ['add.js'] }), nodeOf('docs', { paths: ['docs/'] }), nodeOf('readme', { dependsOn: ['fix', 'docs'], paths: ['README.md'] })], acceptance: ['add(2,3)===5'], risks: [] })
const tool = (name, args, extra = {}) => ({ tool: { name, args }, ...extra })
const READ = { tool: { name: 'read', args: { file_path: '__ws__/add.js' } } }
const EDIT = { tool: { name: 'edit', args: { file_path: '__ws__/add.js', old_string: 'a - b', new_string: 'a + b' } } }
const steps = (ws, list) => list.map((s) => JSON.parse(JSON.stringify(s).split('__ws__').join(ws)))
async function newTask(label, files, prompt, budget) {
  const ws = makeRepo(label, files); const reg = await owner.api('workspace/create', { path: ws })
  const t = await ask({ op: 'newTaskIn', key: 'rt-' + label, workspace: ws, dshWorkspaceId: reg.value.workspace.workspaceId, prompt, budget }); assert.ok(t.taskId, JSON.stringify(t)); return { ws, ...t }
}
const callKinds = async (since = 0) => (await ask({ op: 'orchestratorCalls' })).calls.slice(since)

try {
  await boot({})
  assert.equal((await ask({ op: 'routerStats' })).stats.routes, 0)

  // ───────────── A. a bounded defect: Simple, deterministic routing, NO classifier or orchestrator call, one real session ─────────────
  {
    const t = await newTask('a', FIX, 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.')
    await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, EDIT, { text: 'Fixed add().' }]) })
    const before = (await callKinds()).length
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.deepEqual([run.strategy, run.routing.stage, run.routing.classifierUsed, run.modelRequests, run.turnEnd], ['simple', 'A', false, 3, 'end'])
    assert.deepEqual((await callKinds(before)).map((c) => c.kind), [], 'no classifier, planner or assessor was called')
    const session = await ask({ op: 'inspect', sessionId: run.sessionId }); assert.deepEqual(session.toolCalls, ['read', 'edit']); assert.deepEqual(session.turnEnds, ['completed'])
    assert.ok(fs.readFileSync(path.join(t.ws, 'add.js'), 'utf8').includes('a + b'), 'the real tool executor edited the workspace')
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] }); assert.equal(verify.verdict, 'passed', JSON.stringify(verify))
    const st = await ask({ op: 'task', taskId: t.taskId }); const done = await ask({ op: 'complete', taskId: t.taskId, expectedRevision: st.revision }); assert.equal(done.state, 'complete', JSON.stringify(done))
    const fin = await ask({ op: 'task', taskId: t.taskId }); assert.equal(fin.strategy, 'simple'); assert.equal(fin.routing.state, 'routed'); assert.equal(fin.routing.consistent, true)
    assert.deepEqual(fin.agents.map((a) => a.role), ['worker', 'reviewer']); assert.equal((await ask({ op: 'metrics' })).open, 0)
    assert.equal(fin.budget.scopes.find((s) => s.parentBudgetId === null).limits.requests, 150, 'the parent budget is the authorized total')
    pass('A: a bounded defect is routed to Simple without a model call; the real EMv2 session runs under its carved scope; N03 verifies and N04 completes')
  }

  // ───────────── B. an ambiguous task: ONE classification before any worker exists, then the existing Complex path on the real host ─────────────
  {
    const t = await newTask('b', MULTI, 'Read README.md and implement what it asks: add.js, docs/NOTES.md and util.js.')
    await ask({ op: 'scriptClassifier', text: COMPLEX_CLS, fail: null }); await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, EDIT, { text: 'Fixed add().' }]) })
    await ask({ op: 'scriptPlans', complex: COMPLEX_PLAN }); await ask({ op: 'scriptOrchestrator', assess: ['{"decision":"ready","reason":"add() now sums"}'] })
    const before = (await callKinds()).length
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.deepEqual([run.strategy, run.routing.stage, run.routing.classifierUsed, run.rounds, run.decision], ['complex', 'B', true, 1, 'ready'], JSON.stringify(run.routing))
    const calls = await callKinds(before); assert.deepEqual(calls.map((c) => c.kind), ['classify', 'plan', 'assess'])
    assert.equal(calls[0].workerTurnsEnded, calls[1].workerTurnsEnded, 'the classification and the plan both came before any worker turn'); assert.ok(calls[2].workerTurnsEnded > calls[1].workerTurnsEnded, 'the assessment came AFTER the worker turn ended')
    assert.deepEqual([calls[0].model, calls[0].responseFormat, calls[0].reasoningEffort, calls[0].maxOutputTokens], ['glm-5.3', 'json_object', 'low', 4096])
    const mid = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual(mid.budget.operations.map((o) => o.agentId.slice(0, 3) + ':' + o.state), ['cla:settled', 'orc:settled', 'eng:settled', 'eng:settled', 'eng:settled', 'orc:settled'], 'every request of every agent is one settled N02 operation, in the order the agents ran, the classification first')
    assert.equal(mid.routing.classification.outcome, 'valid'); assert.equal(mid.routing.decision.classifierUsed, true)
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] }); assert.equal(verify.verdict, 'passed', JSON.stringify(verify))
    const st = await ask({ op: 'task', taskId: t.taskId }); const done = await ask({ op: 'complete', taskId: t.taskId, expectedRevision: st.revision }); assert.equal(done.state, 'complete', JSON.stringify(done))
    const fin = await ask({ op: 'task', taskId: t.taskId }); assert.deepEqual(fin.agents.map((a) => a.role), ['classifier', 'orchestrator', 'worker', 'reviewer']); assert.deepEqual(fin.agents.map((a) => a.route), ['opencode-go/glm-5.3', 'opencode-go/glm-5.3', 'opencode-go/muse-spark-1.3-contributor', 'opencode-go/kimi-k3'], 'one route per agent from the registry (the classifier and the orchestrator share a model by configuration, not by assumption)')
    assert.ok(fin.agents.every((a) => a.usage.unknownTokenCalls === 0)); assert.equal((await ask({ op: 'metrics' })).open, 0)
    pass('B: one admitted classification on its own scope before any worker, then the existing Complex path (plan, real worker session, assessment after the turn), four distinct roles on four routes')
  }

  // ───────────── C. a model-confirmed decoupled structure: Parallel, real worker sessions in flight at the same time ─────────────
  {
    const t = await newTask('c', MULTI, 'Read README.md and implement what it asks: add.js, docs/NOTES.md and util.js.')
    await ask({ op: 'barrier', name: 'c-both', count: 2, timeoutMs: 45000 })
    await ask({ op: 'scriptClassifier', text: PARALLEL_CLS })
    await ask({ op: 'scriptNodes', scripts: {
      fix: [[tool('read', { file_path: 'add.js' }, { barrier: 'c-both' }), tool('edit', { file_path: 'add.js', old_string: 'a - b', new_string: 'a + b' }), { text: 'Fixed add().' }]],
      docs: [[tool('write', { file_path: 'docs/NOTES.md', content: 'add() returns the sum of its two arguments.\n' }, { barrier: 'c-both' }), { text: 'Wrote the notes.' }]],
      readme: [[tool('edit', { file_path: 'README.md', old_string: 'explains it', new_string: 'explains it (see docs/NOTES.md)' }), { text: 'Updated the README.' }]],
    } })
    await ask({ op: 'scriptPlans', parallel: PARALLEL_PLAN }); await ask({ op: 'scriptOrchestrator', assess: ['{"decision":"ready","reason":"integrated"}'] })
    const before = (await callKinds()).length
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.ok(run.nodes, JSON.stringify(run).slice(0, 1500))
    assert.deepEqual([run.strategy, run.routing.stage, run.decision, run.nodes.map((n) => n.state)], ['parallel', 'B', 'ready', ['integrated', 'integrated', 'integrated']], JSON.stringify(run.routing))
    assert.deepEqual((await callKinds(before)).map((c) => c.kind), ['classify', 'plan', 'assess'])
    const bs = await ask({ op: 'barrierState', name: 'c-both' }); assert.equal(bs.arrived, 2, 'two REAL sessions reached the rendezvous inside the model stream: they were in flight together')
    assert.ok(run.concurrency.peak >= 2)
    const decision = (await ask({ op: 'task', taskId: t.taskId })).routing.decision; assert.equal(decision.strategy, 'parallel'); assert.ok(decision.classifierUsed)
    const verify = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: run.revision, checks: ['unit'] }); assert.equal(verify.verdict, 'passed', JSON.stringify(verify))
    const st = await ask({ op: 'task', taskId: t.taskId }); assert.equal((await ask({ op: 'complete', taskId: t.taskId, expectedRevision: st.revision })).state, 'complete')
    const fin = await ask({ op: 'task', taskId: t.taskId }); assert.ok(fin.agents.filter((a) => a.role === 'worker').length === 3); const total = fin.budget.scopes.find((s) => s.parentBudgetId === null)
    assert.ok(fin.budget.scopes.filter((s) => s.parentBudgetId === total.budgetId).reduce((a, s) => a + s.limits.tokens, 0) <= total.limits.tokens, 'Parallel stayed inside the parent allocation')
    pass('C: a confirmed decoupled structure runs on Parallel with real concurrent worker sessions, inside the parent budget, and completes only through N03/N04')
  }

  // ───────────── D. insufficient budget: a cheaper admissible strategy, or a refusal with no session and no provider contact ─────────────
  {
    const t = await newTask('d1', MULTI, 'Read README.md and implement what it asks: add.js, docs/NOTES.md and util.js.', { totalRequests: 30, totalTokens: 400000 })
    await ask({ op: 'scriptClassifier', text: PARALLEL_CLS }); await ask({ op: 'scriptNext', steps: steps(t.ws, [READ, EDIT, { text: 'Fixed add().' }]) })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); assert.ok(!run.error, JSON.stringify(run.error))
    assert.equal(run.strategy, 'simple'); assert.ok(run.routing.fallback.some((f) => f.kind === 'strategy' && f.from === 'parallel' && f.to === 'simple'), JSON.stringify(run.routing.fallback))
    const st = await ask({ op: 'task', taskId: t.taskId }); const total = st.budget.scopes.find((s) => s.parentBudgetId === null); assert.deepEqual([total.limits.requests, total.limits.tokens], [30, 400000], 'the router never enlarged the parent budget')
    // nothing fits
    const poor = await newTask('d2', MULTI, 'Read README.md and implement what it asks: add.js, docs/NOTES.md and util.js.', { totalRequests: 5, totalTokens: 60000 })
    const callsBefore = (await callKinds()).length; const sessionsBefore = (await ask({ op: 'lifecycle' })).events.length
    const refused = await ask({ op: 'run', taskId: poor.taskId, expectedRevision: poor.revision }); assert.equal(refused.error.code, 'STRATEGY_REFUSED', JSON.stringify(refused))
    assert.equal((await callKinds(callsBefore)).length, 0, 'no provider contact'); assert.equal((await ask({ op: 'lifecycle' })).events.length, sessionsBefore, 'no DSH session was created')
    const ps = await ask({ op: 'task', taskId: poor.taskId }); assert.deepEqual([ps.routing.state, ps.status, ps.budget.scopes.length], ['refused', 'running', 1])
    pass('D: Parallel falls back to Simple (recorded) when only that fits; when nothing fits the task is refused with no session and no provider contact')
  }

  // ───────────── E. SIGKILL of the whole host in the middle of a routed Complex execution ─────────────
  {
    const t = await newTask('e', MULTI, 'Read README.md and implement what it asks: add.js, docs/NOTES.md and util.js.')
    await ask({ op: 'scriptClassifier', text: COMPLEX_CLS }); await ask({ op: 'scriptPlans', complex: COMPLEX_PLAN }); await ask({ op: 'scriptNext', steps: steps(t.ws, [{ delayMs: 120000, text: 'still thinking' }]) })
    const inflight = ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }, 120000).catch(() => null)
    let live = false; for (let i = 0; i < 100 && !live; i += 1) { await new Promise((r) => setTimeout(r, 300)); const v = await ask({ op: 'task', taskId: t.taskId }); live = (v.execution.effects || []).some((e) => e.kind === 'agent-session' && e.state === 'intended') }
    assert.ok(live, 'the routed Complex worker session is live')
    const decided = (await ask({ op: 'task', taskId: t.taskId })).routing.decision; assert.equal(decided.strategy, 'complex')
    host.child.kill('SIGKILL'); await host.exited; void inflight
    await boot({}); await ask({ op: 'scriptClassifier', text: PARALLEL_CLS })   // the restarted host would answer DIFFERENTLY if it were asked again
    const after = await ask({ op: 'task', taskId: t.taskId })
    assert.deepEqual([after.status, after.lifecycleState], ['held', 'held']); assert.match(after.statusReason, /^uncertain-effect:/); assert.equal(after.routing.decision.strategy, 'complex', 'the decision survived the host crash unchanged'); assert.equal(after.routing.decision.requestDigest, decided.requestDigest)
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: after.revision }); assert.equal(run.error.code, 'TASK_NOT_RUNNABLE'); assert.equal(run.error.details.strategy, 'complex')
    assert.equal((await callKinds()).filter((c) => c.kind === 'classify').length, 0, 'the restarted host bought no classification')
    const info = await ask({ op: 'inspectHold', taskId: t.taskId }); assert.ok(info.heldOperations.some((o) => o.kind === 'agent-session'), 'the held worker session is listed for the operator')
    const closed = await ask({ op: 'abandonHold', taskId: t.taskId, expectedRevision: after.revision, reason: 'host was killed during the worker turn' }); assert.ok(!closed.error, JSON.stringify(closed))
    assert.equal((await ask({ op: 'task', taskId: t.taskId })).status, 'interrupted')
    pass('E: a SIGKILL during a routed execution holds the task under the same decision, buys no second classification, and the operator can inspect and close it')
  }
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + host.stderr.slice(-2500)) } catch { /* none */ }
} finally {
  try { if (host) await host.stop() } catch { /* already gone */ }
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaRouter.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

// Nova STRATEGY ROUTER LIVE campaign (NOT part of the production lane). A real DSH host (real EMv2 Muse worker sessions, real tools, OS-confined shell), the real adaptive
// composition (router + Simple + Complex + Parallel behind one Foundation), real classifier / orchestrator / reviewer calls on their registry routes through N02, disposable
// repositories, and hidden acceptance scripts no agent ever sees (tests/live/router-tasks.cjs, validated against reference solutions).
//
//   ARMS      router     the router decides (default policy, live classifier when Stage A cannot settle it)
//             simple | complex | parallel   the SAME harness with the strategy forced by the trusted composition (hard constraints still enforced): the head-to-head baselines
//   TASKS     A bounded defect | B coupled refactor | C1 three independent modules | C2 five independent modules
//   SCENARIOS D budget (fallback / refusal) and E unavailable execution (attestation lost, strategy not composed) on live hosts
//
// Real inference only when NOVA_ROUTER_LIVE=1 and OPENCODE_API_KEY is in the process environment (the user's existing OpenCode Go subscription; no other provider, no purchase). The key is
// never printed, logged or written; the evidence is scanned for it.
//   NOVA_ROUTER_LIVE=1 OPENCODE_API_KEY=... [NOVA_ROUTER_ARMS=router,simple,complex,parallel] [NOVA_ROUTER_TASKS=A,B,C1,C2] [NOVA_ROUTER_REPS=2] [NOVA_ROUTER_SCENARIOS=D,E] [NOVA_ROUTER_EVIDENCE=<file>] node tests/live/NexusNovaRouter.Live.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

if (process.env.NOVA_CALIBRATION_LIVE !== '1' && process.env.NOVA_ROUTER_LIVE !== '1') { console.log('NOT RUN: set NOVA_ROUTER_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const node = process.execPath
const req = createRequire(import.meta.url)
const corpus = req('../calibration/corpus/index.cjs')
const TASKS = Object.fromEntries(corpus.tasks.map((t) => [t.id, t]))
const CHECKS = Object.fromEntries(corpus.tasks.map((t) => ['accept-' + t.id.toLowerCase(), { kind: 'test', version: '1', argv: [process.execPath, '-e', t.accept], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }]))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novarouter-live-'))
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
function repo(name, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, name + '-')))
  git(dir, 'init', '-q', '-b', 'main'); for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) } git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
const env = { ...process.env, NOVA_DEV_LIVE: '1', DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential' }
delete env.NEXUS_IPC
const KEY = process.env.OPENCODE_API_KEY
const scrub = (text) => String(text).split(KEY).join('<redacted>').replace(/sk-[A-Za-z0-9_-]{12,}/g, '<redacted>')
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const fileSha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => !String(f).startsWith('.git') && !String(f).startsWith('.ai-harness') && fs.statSync(path.join(dir, String(f))).isFile()).map((f) => [String(f), fileSha(path.join(dir, String(f)))]))
const changed = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort()
const accept = (dir, script) => { try { return { ok: true, out: execFileSync(process.execPath, ['-e', script], { cwd: dir, stdio: 'pipe' }).toString().trim().slice(-60) } } catch (e) { return { ok: false, out: scrub(String(e.stderr || e.message).trim().split('\n').filter((l) => /FAIL|Error/.test(l)).slice(0, 1).join(' ').slice(0, 160) || 'acceptance failed') } } }
const sessionIdOf = (taskId, attemptId, nodeId, n) => 'nova_' + sha(taskId + ':' + attemptId + ':' + nodeId + ':' + n).slice(0, 32)
const median = (xs) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null }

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
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + scrub(stderr.slice(-1500)))
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const i2 = lines.findIndex(predicate); if (i2 >= 0) return lines.splice(i2, 1)[0]; throw new Error('host exited; stderr: ' + scrub(stderr.slice(-1500))) }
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
    return { ok: Boolean(result && result.ok), value: result && result.value }
  } }
}

const armsWanted = (process.env.NOVA_CAL_ARMS !== undefined ? process.env.NOVA_CAL_ARMS : process.env.NOVA_ROUTER_ARMS !== undefined ? process.env.NOVA_ROUTER_ARMS : 'router,simple,complex,parallel').split(',').map((s) => s.trim()).filter(Boolean)   // an explicitly empty value means NO arm
const tasksWanted = (process.env.NOVA_CAL_TASKS !== undefined ? process.env.NOVA_CAL_TASKS : process.env.NOVA_ROUTER_TASKS !== undefined ? process.env.NOVA_ROUTER_TASKS : 'A,B,C1,C2').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
const REPS = Number(process.env.NOVA_CAL_REPS || process.env.NOVA_ROUTER_REPS || 2)
const scenarios = (process.env.NOVA_ROUTER_SCENARIOS || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
const evidenceFile = process.env.NOVA_CAL_EVIDENCE || process.env.NOVA_ROUTER_EVIDENCE || null
const POLICY = process.env.NOVA_CAL_POLICY ? JSON.parse(process.env.NOVA_CAL_POLICY) : undefined
const BUDGET = { totalRequests: 150, totalTokens: 3000000 }
const runs = []; const scenarioRows = []
let host = null; let owner = null; let msgId = 0; let exitCode = 0; let currentArm = null; let hostInfo = {}
const excluded = []   // attempts discarded because the PROVIDER/transport failed (not the strategy); kept in the evidence
const ask = async (message, timeoutMs = 25 * 60 * 1000) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, timeoutMs); return r.result }
async function useHost(key, config = {}) {
  if (currentArm === key) return
  if (host) await host.stop()
  host = startHost(); currentArm = key
  const ready = await host.next((m) => m.type === 'ready', 180000); owner = await ownerClient(ready)
  const cfg = await ask({ op: 'configureAdaptive', workspacesRoot: path.join(scratch, 'worker-workspaces-' + key), shell: true, extraChecks: CHECKS, sessionTimeoutMs: 15 * 60 * 1000, reviewerMaxOutputTokens: 12288, inputBound: 24000, outputBound: 8192, maxConcurrent: 3, maxNodes: 6, maxRounds: 2, callOutputTokens: 24576, orchestratorReasoningEffort: 'low', limits: { maxRequests: 200, maxTokens: 4000000 }, defaultBudget: { requests: 150, tokens: 3000000 }, ...config })
  hostInfo = { policyVersion: cfg.policyVersion, policyConfigDigest: cfg.policyConfigDigest, forced: cfg.forced }
  assert.equal(cfg.ready, true, JSON.stringify(cfg)); console.log('HOST ' + key + ' ' + JSON.stringify({ routes: cfg.routes, policy: cfg.policyVersion, forced: cfg.forced }))
}
const scopeSummary = (view) => view.budget.scopes.map((s) => ({ agentId: s.ownerAgentId, limits: { requests: s.limits.requests, tokens: s.limits.tokens }, authorizedCalls: s.ledger.authorizedCalls, reportedTokens: s.ledger.reportedTokens, unknownTokenCalls: s.ledger.unknownTokenCalls }))
const sessionFacts = (s) => s && ({ toolCalls: s.toolCalls.reduce((o, n) => { o[n] = (o[n] || 0) + 1; return o }, {}), toolCallCount: s.toolCalls.length, llmCalls: s.llmCalls, turnEnds: s.turnEnds, ranTests: s.toolCalls.includes('bash') && (s.toolResultBodies || []).some((b) => /ok:|TESTS DONE|FAIL:|passed/.test(b)) })

/** One complete task execution through submit -> run -> verify -> complete, with the evidence the head-to-head needs. */
async function executeTask(task, label, taskOptions = {}) {
  const dir = repo('task' + task.id, task.files); const before = tree(dir)
  const reg = await owner.api('workspace/create', { path: dir }); assert.ok(reg.value && reg.value.workspace)
  const callsBefore = (await ask({ op: 'orchestratorCalls' })).calls.length; const lifeBefore = (await ask({ op: 'lifecycle' })).events.length
  const created = await ask({ op: 'newTaskIn', key: 'rt-' + label + '-' + crypto.randomBytes(3).toString('hex'), workspace: dir, dshWorkspaceId: reg.value.workspace.workspaceId, prompt: task.prompt, budget: taskOptions.budget || task.budget })
  assert.ok(created.taskId, JSON.stringify(created))
  const started = Date.now()
  const run = await ask({ op: 'run', taskId: created.taskId, expectedRevision: created.revision }); const runMs = Date.now() - started
  let verify = null; let complete = null; let verifyMs = null
  if (!run.error) {
    const vs = Date.now(); verify = await ask({ op: 'verify', taskId: created.taskId, expectedRevision: run.revision, checks: ['accept-' + task.id.toLowerCase()] }); verifyMs = Date.now() - vs
    if (!verify.error && verify.verdict === 'passed') { const st = await ask({ op: 'task', taskId: created.taskId }); complete = await ask({ op: 'complete', taskId: created.taskId, expectedRevision: st.revision }) }
  }
  const totalMs = Date.now() - started
  const view = await ask({ op: 'task', taskId: created.taskId }); const calls = (await ask({ op: 'orchestratorCalls' })).calls.slice(callsBefore)
  const acceptance = accept(dir, task.accept); const completed = view.status === 'completed'
  const scopes = scopeSummary(view); const by = (id) => scopes.find((s) => s.agentId === id) || { authorizedCalls: 0, reportedTokens: 0 }
  const workers = scopes.filter((s) => s.agentId === 'engineer-1' || s.agentId.startsWith('worker-'))
  const classifyCalls = calls.filter((c) => c.kind === 'classify')
  // sessions: Simple/Complex have one; Parallel one (or more) per node
  const sessions = []
  const sid = run.sessionId || (run.error && run.error.details && run.error.details.sessionId); if (sid) sessions.push(await ask({ op: 'inspect', sessionId: sid }))
  if (view.orchestration && view.orchestration.nodes) for (const n of view.orchestration.nodes) for (let k = 1; k <= n.attempts; k += 1) sessions.push(await ask({ op: 'inspect', sessionId: sessionIdOf(created.taskId, view.attempt.attemptId, n.id, k) }))
  const facts = sessions.map(sessionFacts)
  const row = {
    task: task.id, family: task.family, set: task.set, budgetDeclared: task.budget, usage: { tokenSource: 'provider-reported', billing: 'subscription: no per-request price is reported; no monetary cost is claimed' }, label, mode: 'LIVE real inference', arm: currentArm, policyVersion: hostInfo.policyVersion, policyConfigDigest: hostInfo.policyConfigDigest, strategy: view.strategy, routing: view.routing && view.routing.decision && { stage: view.routing.decision.stage, forced: view.routing.decision.forced, classifierUsed: view.routing.decision.classifierUsed, classifierOutcome: view.routing.decision.classifierOutcome, fallback: view.routing.decision.fallback, rationale: view.routing.decision.rationale, rejected: view.routing.decision.rejected, allocation: view.routing.decision.budget.allocation, classifierReserve: view.routing.decision.budget.classifierReserve }, routingState: view.routing && view.routing.state, classification: view.routing && view.routing.classification,
    runMs, verifyMs, totalMs, finalStatus: view.status, statusReason: view.statusReason, independentAcceptance: acceptance, completed, filesChanged: changed(before, tree(dir)),
    n03: verify && !verify.error ? { verdict: verify.verdict, reviewDisposition: verify.reviewDisposition, reasons: verify.reasons } : (verify && verify.error) || null,
    runResult: run.error ? { code: run.error.code, message: scrub(String(run.error.message).slice(0, 200)), details: run.error.details && { reasons: run.error.details.reasons, nodes: run.error.details.nodes, strategy: run.error.details.strategy } } : { strategy: run.strategy, rounds: run.rounds, decision: run.decision, nodes: run.nodes && run.nodes.map((n) => n.state), concurrency: run.concurrency, workerRequests: run.workerRequests, orchestratorRequests: run.orchestratorRequests, modelRequests: run.modelRequests },
    modelCalls: { classifier: by('classifier-1').authorizedCalls, orchestrator: by('orchestrator-1').authorizedCalls, workers: workers.reduce((n, s) => n + s.authorizedCalls, 0), reviewer: by('reviewer-1').authorizedCalls },
    tokens: { classifier: by('classifier-1').reportedTokens, orchestrator: by('orchestrator-1').reportedTokens, workers: workers.reduce((n, s) => n + s.reportedTokens, 0), reviewer: by('reviewer-1').reportedTokens, unknownTokenCalls: scopes.reduce((n, s) => n + s.unknownTokenCalls, 0) },
    toolCalls: facts.reduce((n, f) => n + f.toolCallCount, 0), workerSessions: facts.length, workerLlmCalls: facts.reduce((n, f) => n + f.llmCalls, 0), workersRanTests: facts.filter((f) => f.ranTests).length,
    overhead: { classificationMs: classifyCalls.reduce((n, c) => n + ((c.outcome && c.outcome.ms) || 0), 0), orchestratorCallMs: calls.filter((c) => ['plan', 'assess'].includes(c.kind)).reduce((n, c) => n + ((c.outcome && c.outcome.ms) || 0), 0), reviewMs: calls.filter((c) => c.kind === 'review').reduce((n, c) => n + ((c.outcome && c.outcome.ms) || 0), 0) },
    providerCalls: calls.map((c) => ({ kind: c.kind, planStrategy: c.planStrategy, model: c.model, ms: c.outcome && c.outcome.ms, usage: c.outcome && c.outcome.usage, finish: c.outcome && c.outcome.finish && { status: c.outcome.finish.status, truncated: c.outcome.finish.truncated } })),
    abnormalTurnEnds: (await ask({ op: 'lifecycle' })).events.slice(lifeBefore).filter((e) => e.type === 'turn/end' && e.reason !== 'completed').map((e) => ({ reason: e.reason, detail: e.reasonDetail && scrub(e.reasonDetail).slice(0, 160) })).slice(-4),
    concurrentPeak: run.concurrency && run.concurrency.peak,
  }
  if (completed) row.completion = view.completion && view.completion.decided && { state: view.completion.decided.state, reviewDisposition: view.completion.decided.reviewDisposition }
  return { row, view, created }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// A run that ends because the provider or the connection failed says nothing about the strategy: such an attempt is excluded (and kept), and the task is run again from a FRESH repository.
// A run that ends in a verification failure, a failed acceptance or an admission/budget refusal is a result and is never retried.
const INFRA = /TIMEOUT|TRANSPORT|terminated|timed out|Connection error|ECONN|socket|fetch failed|overloaded|HTTP 5\d\d/i
const infraFailure = (row) => !row.completed && Boolean(row.runResult && (row.runResult.code === 'OUTCOME_UNCERTAIN' || row.runResult.code === 'ORCHESTRATOR_UNAVAILABLE' || row.runResult.code === 'CLASSIFIER_UNAVAILABLE' || row.abnormalTurnEnds.some((e) => INFRA.test(e.detail || ''))))
async function attemptTask(task, label, options) {
  for (let attempt = 1; ; attempt += 1) {
    const { row } = await executeTask(task, attempt > 1 ? label + '-retry' + attempt : label, options); row.attempt = attempt
    if (infraFailure(row) && attempt < 3) { row.excludedAsProviderFailure = true; excluded.push(row); LOG(row); console.log('EXCLUDED ' + row.label + ': provider/transport failure; waiting 45 s and running the task again from a fresh repository'); await sleep(45000); continue }
    row.excludedEarlierAttempts = attempt - 1
    return row
  }
}
const LOG = (r) => console.log('LIVE ' + r.arm + ' ' + r.label + ': ' + scrub(JSON.stringify({ strategy: r.strategy, stage: r.routing && r.routing.stage, classifier: r.routing && r.routing.classifierOutcome, status: r.finalStatus, acceptance: r.independentAcceptance.ok, runMs: r.runMs, totalMs: r.totalMs, tokens: r.tokens, calls: r.modelCalls, tools: r.toolCalls, sessions: r.workerSessions, peak: r.concurrentPeak, err: r.runResult && r.runResult.code })))

try {
  const campaignStart = Date.now()
  // ── the head-to-head: for each arm (one host each), every task, REPS repetitions ──
  for (const arm of armsWanted) {
    await useHost(arm, { ...(arm === 'router' ? {} : { force: arm }), ...(POLICY ? { policy: POLICY } : {}) })
    for (const id of tasksWanted) for (let rep = 1; rep <= REPS; rep += 1) {
      const task = TASKS[id]; const label = id + '.' + arm + '.' + rep
      const row = await attemptTask(task, label); row.rep = rep; runs.push(row); LOG(row)
      assert.equal((await ask({ op: 'metrics' })).open, 0, 'no admission is left open')
    }
  }
  // ── Scenario D: insufficient budget; E: unavailable execution ──
  if (scenarios.includes('D')) {
    await useHost('router')
    const small = await attemptTask(TASKS.C1, 'D1.router', { budget: { totalRequests: 30, totalTokens: 400000 } }); small.scenario = 'D1 budget fits only a cheaper strategy'; scenarioRows.push(small); LOG(small)
    const dir = repo('d2', TASKS.C1.files); const reg = await owner.api('workspace/create', { path: dir }); const before = (await ask({ op: 'orchestratorCalls' })).calls.length; const lifeBefore = (await ask({ op: 'lifecycle' })).events.length
    const t = await ask({ op: 'newTaskIn', key: 'rt-d2-' + crypto.randomBytes(3).toString('hex'), workspace: dir, dshWorkspaceId: reg.value.workspace.workspaceId, prompt: TASKS.C1.prompt, budget: { totalRequests: 5, totalTokens: 60000 } })
    const refused = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); const st = await ask({ op: 'task', taskId: t.taskId })
    const row = { scenario: 'D2 nothing fits', task: 'C1', arm: 'router', refusal: refused.error && { code: refused.error.code, reasons: refused.error.details && refused.error.details.reasons, classifierCalled: refused.error.details && refused.error.details.classifierCalled }, providerCallsMade: (await ask({ op: 'orchestratorCalls' })).calls.length - before, dshEventsDuringRun: (await ask({ op: 'lifecycle' })).events.length - lifeBefore, routingState: st.routing.state, scopes: st.budget.scopes.length, status: st.status, completed: st.status === 'completed' }
    scenarioRows.push(row); console.log('LIVE ' + scrub(JSON.stringify(row)))
    assert.equal(row.refusal.code, 'STRATEGY_REFUSED'); assert.equal(row.providerCallsMade, 0, 'no unauthorized model call'); assert.equal(row.completed, false)
  }
  if (scenarios.includes('E')) {
    for (const [name, cfg, forced] of [['E1 protection not attested (every strategy unavailable)', { attestFail: true }, null], ['E2 forced Parallel on a host that did not compose it', { disable: { parallel: true }, force: 'parallel' }, 'parallel']]) {
      currentArm = null; await useHost('E-' + name.slice(0, 2), cfg)
      const dir = repo('e', TASKS.C1.files); const reg = await owner.api('workspace/create', { path: dir }); const before = (await ask({ op: 'orchestratorCalls' })).calls.length; const lifeBefore = (await ask({ op: 'lifecycle' })).events.length
      const t = await ask({ op: 'newTaskIn', key: 'rt-e-' + crypto.randomBytes(3).toString('hex'), workspace: dir, dshWorkspaceId: reg.value.workspace.workspaceId, prompt: TASKS.C1.prompt, budget: BUDGET })
      const refused = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision }); const st = await ask({ op: 'task', taskId: t.taskId }); const ver = await ask({ op: 'verify', taskId: t.taskId, expectedRevision: st.revision, checks: ['accept-c1'] })
      const row = { scenario: name, forced, refusal: refused.error && { code: refused.error.code, reasons: refused.error.details && refused.error.details.reasons }, providerCallsMade: (await ask({ op: 'orchestratorCalls' })).calls.length - before, dshEventsDuringRun: (await ask({ op: 'lifecycle' })).events.length - lifeBefore, routingState: st.routing.state, status: st.status, verifyRefused: Boolean(ver.error), completed: st.status === 'completed' }
      scenarioRows.push(row); console.log('LIVE ' + scrub(JSON.stringify(row)))
      assert.equal(row.refusal.code, 'STRATEGY_REFUSED'); assert.equal(row.providerCallsMade, 0); assert.equal(row.completed, false)
    }
  }
  console.log('CAMPAIGN ' + JSON.stringify({ totalDurationMs: Date.now() - campaignStart, runs: runs.length, scenarios: scenarioRows.length }))
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + scrub(error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + scrub(host.stderr.slice(-2500))) } catch { /* none */ }
} finally {
  try { if (host) await host.stop() } catch { /* already gone */ }
  if (evidenceFile) {
    // the summary the report is built from: per task and arm, with every raw run kept beside it
    const groups = {}
    for (const r of runs) { const k = r.task + '|' + r.arm; (groups[k] = groups[k] || []).push(r) }
    const summary = Object.entries(groups).map(([k, rs]) => ({ task: rs[0].task, arm: rs[0].arm, n: rs.length, strategies: rs.map((r) => r.strategy || (r.runResult && r.runResult.code)), completed: rs.filter((r) => r.completed).length, acceptancePassed: rs.filter((r) => r.independentAcceptance.ok).length, totalMs: rs.map((r) => r.totalMs), medianTotalMs: median(rs.map((r) => r.totalMs)), runMs: rs.map((r) => r.runMs), tokens: rs.map((r) => r.tokens.classifier + r.tokens.orchestrator + r.tokens.workers + r.tokens.reviewer), medianTokens: median(rs.map((r) => r.tokens.classifier + r.tokens.orchestrator + r.tokens.workers + r.tokens.reviewer)), modelCalls: rs.map((r) => r.modelCalls.classifier + r.modelCalls.orchestrator + r.modelCalls.workers + r.modelCalls.reviewer), toolCalls: rs.map((r) => r.toolCalls), classificationMs: rs.map((r) => r.overhead.classificationMs), orchestratorCallMs: rs.map((r) => r.overhead.orchestratorCallMs) }))
    fs.mkdirSync(path.dirname(evidenceFile), { recursive: true })
    const text = JSON.stringify({ mode: 'live', note: 'Real OpenCode Go inference (existing subscription). Raw model replies are not recorded; calls are described by outcome, size, finish reason and provider-reported usage. Timings are wall-clock on one machine, sequential arms; they are measurements of a handful of runs, not statistics.', reps: REPS, arms: armsWanted, tasks: tasksWanted, summary, runs, excludedAttempts: excluded, scenarios: scenarioRows }, null, 1)
    if (text.includes(KEY)) { console.error('FAIL: the evidence contains the credential; it was NOT written.'); exitCode = 1 } else fs.writeFileSync(evidenceFile, text)
  }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log('NexusNovaRouter.Live: ' + runs.length + ' runs, ' + scenarioRows.length + ' scenario rows, ' + excluded.length + ' attempts excluded as provider failures.')
process.exit(exitCode)

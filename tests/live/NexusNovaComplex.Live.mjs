// Nova Complex LIVE campaign (NOT part of the production lane). A real DSH host (real EMv2 Muse worker session, real tools,
// OS-confined shell) coordinated by the Nova Foundation, with a REAL orchestrator (role registry route) planning and assessing
// through the N02-admitted model-call path, and the independent N03 reviewer on its own registry route. Disposable repositories;
// acceptance tests the worker and orchestrator never see:
//   A  functional bug fix   B  multi-step implementation   C  edge-case-heavy implementation   D  worker-budget-bounded failure
// Real inference only when NOVA_COMPLEX_LIVE=1 and OPENCODE_API_KEY is in the process environment (the user's existing
// OpenCode Go subscription; no other provider, no purchase). The key is never printed, logged or written; the evidence file is
// scanned for it before the harness reports success.
//   NOVA_COMPLEX_LIVE=1 OPENCODE_API_KEY=... [NOVA_COMPLEX_TASKS=A,B] [NOVA_COMPLEX_EVIDENCE_DIR=<dir>] node tests/live/NexusNovaComplex.Live.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

if (process.env.NOVA_COMPLEX_LIVE !== '1') { console.log('NOT RUN: set NOVA_COMPLEX_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novacomplex-live-'))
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
  git(dir, 'init', '-q', '-b', 'main'); for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text); git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
// live mode: egress is the user's own network (the provider is the only contact); nothing is proxied
const env = { ...process.env, NOVA_DEV_LIVE: '1', DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential' }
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
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + scrub(stderr.slice(-1500)))
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const i2 = lines.findIndex(predicate); if (i2 >= 0) return lines.splice(i2, 1)[0]; throw new Error('host exited; stderr: ' + scrub(stderr.slice(-1500))) }
    }
  }
  return { child, exited, next, send: (line) => child.stdin.write(line + '\n'), async stop() { if (child.exitCode === null && child.signalCode === null) { child.stdin.write('exit\n'); await exited } }, get stderr() { return stderr } }
}
const KEY = process.env.OPENCODE_API_KEY
const scrub = (text) => String(text).split(KEY).join('<redacted>').replace(/sk-[A-Za-z0-9_-]{12,}/g, '<redacted>')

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

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => !String(f).startsWith('.git') && !String(f).startsWith('.ai-harness') && fs.statSync(path.join(dir, String(f))).isFile()).map((f) => [String(f), sha(path.join(dir, String(f)))]))
const changed = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort()
const accept = (dir, script) => { try { return { ok: true, out: execFileSync(process.execPath, ['-e', script], { cwd: dir, stdio: 'pipe' }).toString().trim().slice(-120) } } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim().split('\n').filter((l) => /FAIL|Error/.test(l)).slice(0, 1).join(' ').slice(0, 160) || 'acceptance failed' } } }

const ADD_ACCEPT = "const {add}=require('./add.js');for(const [a,b,c] of [[2,3,5],[-1,1,0],[10,0,10],[0,0,0]]) if(add(a,b)!==c){console.error('FAIL add',a,b);process.exit(1)};console.log('TESTS DONE: 4 passed')"
const INV_ACCEPT = "const {summarize}=require('./inventory.js');const r=summarize([{name:'a',category:'x',qty:2,price:3},{name:'b',category:'y',qty:1,price:10},{name:'c',category:'x',qty:5,price:1}]);const ok=r.count===3&&r.total===21&&r.byCategory.x===11&&r.byCategory.y===10;if(!ok){console.error('FAIL',JSON.stringify(r));process.exit(1)};if(require('./index.js').summarize!==summarize){console.error('FAIL index export');process.exit(1)};console.log('TESTS DONE: 2 passed')"
const SLUG_ACCEPT = "const {slugify}=require('./slugify.js');const cases=[['Hello World','hello-world'],['  Many   spaces  ','many-spaces'],['Rock & Roll!','rock-roll'],['--already--slugged--','already-slugged'],['a_b.c/d','a-b-c-d'],['Ünï 2024','n-2024'],['',''],['!!!','']];for(const [i,o] of cases) if(slugify(i)!==o){console.error('FAIL slugify',JSON.stringify(i),JSON.stringify(slugify(i)));process.exit(1)};console.log('TESTS DONE: '+cases.length+' passed')"
const CHECKS = Object.fromEntries([['accept-add', ADD_ACCEPT], ['accept-inventory', INV_ACCEPT], ['accept-slug', SLUG_ACCEPT]].map(([id, script]) => [id, { kind: 'test', version: '1', argv: [process.execPath, '-e', script], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }]))
// worker + reviewer + orchestrator must fit the Controller limit (20 requests / 400000 tokens)
const BUDGET = { engineerRequests: 15, engineerTokens: 250000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 40000 }
const TASKS = [
  { id: 'A', title: 'functional bug fix', check: 'accept-add', script: ADD_ACCEPT, expect: 'complete', budget: BUDGET,
    files: { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'add(a, b) returns the sum of two numbers.\n', 'add.test.js': "const { add } = require('./add.js')\nif (add(2, 3) !== 5) { console.error('FAIL: add(2, 3) should be 5, got ' + add(2, 3)); process.exit(1) }\nconsole.log('ok: add(2, 3) = 5')\n" },
    prompt: 'The function add in add.js returns the wrong result. Fix it and make sure the project test (node add.test.js) passes.' },
  { id: 'B', title: 'multi-step implementation', check: 'accept-inventory', script: INV_ACCEPT, expect: 'complete', budget: BUDGET,
    files: { 'inventory.test.js': "const { summarize } = require('./index.js')\nconst r = summarize([{ name: 'a', category: 'x', qty: 2, price: 3 }])\nif (!r || r.count !== 1 || r.total !== 6) { console.error('FAIL: unexpected result ' + JSON.stringify(r)); process.exit(1) }\nconsole.log('ok: basic summarize')\n", 'README.md': 'Implement summarize(items) in inventory.js: items are {name, category, qty, price}. Return {count, total, byCategory} where count is the number of items, total is the sum of qty*price and byCategory maps each category to its qty*price sum. Export it from index.js as summarize.\n', 'index.js': 'module.exports = {}\n' },
    prompt: 'Read README.md and implement what it asks: create inventory.js and export summarize from index.js. A basic test exists (node inventory.test.js); make it pass and think about edge cases it does not cover.' },
  { id: 'C', title: 'edge-case-heavy implementation', check: 'accept-slug', script: SLUG_ACCEPT, expect: 'complete', budget: BUDGET,
    files: { 'README.md': 'Implement slugify(text) in slugify.js (export it as slugify).\nRules: lowercase; every run of characters other than a-z and 0-9 becomes ONE "-"; no leading or trailing "-"; an input with no a-z/0-9 characters returns "". Non-ASCII letters are NOT transliterated: they are separators like any other non-[a-z0-9] character.\n', 'slugify.test.js': "const { slugify } = require('./slugify.js')\nif (slugify('Hello World') !== 'hello-world') { console.error('FAIL: ' + slugify('Hello World')); process.exit(1) }\nconsole.log('ok: basic slugify')\n" },
    prompt: 'Read README.md and implement what it asks in slugify.js. A basic test exists (node slugify.test.js); make it pass and handle every rule in the README.' },
  { id: 'D', title: 'worker-budget-bounded failure', check: 'accept-add', script: ADD_ACCEPT, expect: 'not-complete', budget: { ...BUDGET, engineerRequests: 2, engineerTokens: 200000 },
    files: { 'add.js': 'exports.add = (a, b) => a - b\n', 'README.md': 'add(a, b) returns the sum of two numbers.\n', 'add.test.js': "const { add } = require('./add.js')\nif (add(2, 3) !== 5) { console.error('FAIL'); process.exit(1) }\nconsole.log('ok')\n" },
    prompt: 'The function add in add.js returns the wrong result. Investigate carefully (read every file and run the project test before editing), fix it and confirm with the test.' },
]
const selected = (process.env.NOVA_COMPLEX_TASKS || 'A,B').split(',').map((s) => s.trim().toUpperCase())
const evidenceDir = process.env.NOVA_COMPLEX_EVIDENCE_DIR || null
const results = []
let host = startHost(); let exitCode = 0; let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 20 * 60 * 1000); return r.result }

try {
  const ready = await host.next((m) => m.type === 'ready', 180000)
  const owner = await ownerClient(ready)
  const campaignStart = Date.now()
  const prepared = []
  for (const t of TASKS.filter((x) => selected.includes(x.id))) { const dir = repo('task' + t.id, t.files); const reg = await owner.api('workspace/create', { path: dir }); assert.ok(reg.value && reg.value.workspace, 'workspace registered'); prepared.push({ ...t, dir, workspaceId: reg.value.workspace.workspaceId }) }
  const cfg = await ask({ op: 'configureComplex', dshWorkspaceId: prepared[0].workspaceId, shell: true, extraChecks: CHECKS, sessionTimeoutMs: 15 * 60 * 1000, inputBound: 24000, outputBound: 8192, maxRounds: 2 })
  assert.equal(cfg.ready, true, JSON.stringify(cfg)); console.log('ROUTES ' + JSON.stringify(cfg.routes))
  for (const t of prepared) {
    const before = tree(t.dir); const started = Date.now(); const callsBefore = (await ask({ op: 'orchestratorCalls' })).calls.length
    const created = await ask({ op: 'newTaskIn', key: 'cx-live-' + t.id, workspace: t.dir, dshWorkspaceId: t.workspaceId, prompt: t.prompt, budget: t.budget }); assert.ok(created.taskId, JSON.stringify(created))
    const run = await ask({ op: 'run', taskId: created.taskId, expectedRevision: created.revision })
    let verify = null; let complete = null
    if (!run.error) {
      verify = await ask({ op: 'verify', taskId: created.taskId, expectedRevision: run.revision, checks: [t.check] })
      if (!verify.error && verify.verdict === 'passed') { const st = await ask({ op: 'task', taskId: created.taskId }); complete = await ask({ op: 'complete', taskId: created.taskId, expectedRevision: st.revision }) }
    }
    const view = await ask({ op: 'task', taskId: created.taskId })
    const sid = run.sessionId || (run.error && run.error.details && run.error.details.sessionId); const session = sid ? await ask({ op: 'inspect', sessionId: sid }) : null
    const calls = (await ask({ op: 'orchestratorCalls' })).calls.slice(callsBefore)
    const acceptance = accept(t.dir, t.script); const scopeOf = (id) => view.budget.scopes.find((b) => b.ownerAgentId === id)
    const ledger = (id) => { const s = scopeOf(id); return s ? { reportedTokens: s.ledger.reportedTokens, unknownTokenCalls: s.ledger.unknownTokenCalls, authorizedCalls: s.ledger.authorizedCalls, remainingRequests: s.remaining.requests, remainingTokens: s.remaining.tokens } : null }
    const completed = view.status === 'completed'
    const row = {
      task: t.id, title: t.title, mode: 'LIVE real inference (orchestrator, worker with confined shell, independent reviewer)', routes: cfg.routes,
      orchestration: view.orchestration && { plan: view.orchestration.plan && { summary: view.orchestration.plan.summary, steps: view.orchestration.plan.steps.map((s) => s.title), acceptance: view.orchestration.plan.acceptance, model: view.orchestration.plan.model.model }, rounds: view.orchestration.rounds, decisions: view.orchestration.decisions },
      orchestratorCalls: calls.map((c) => ({ kind: c.kind, model: c.model, maxOutputTokens: c.maxOutputTokens, responseFormat: c.responseFormat, inputChars: c.inputChars, sawChange: c.sawChange, workerTurnsEndedBefore: c.workerTurnsEnded, outcome: c.outcome })),
      orchestratorOnlyAfterTurnEnd: calls.filter((c) => c.kind === 'assess').every((c) => c.workerTurnsEnded > calls.find((p) => p.kind === 'plan').workerTurnsEnded),
      permits: view.budget.operations.map((o) => o.agentId.slice(0, 3) + ':' + o.state),
      ledgers: { orchestrator: ledger('orchestrator-1'), worker: ledger('engineer-1'), reviewer: ledger('reviewer-1') },
      worker: session ? { toolCalls: session.toolCalls, turnEnds: session.turnEnds, llmCalls: session.llmCalls, deniedByNovaBoundary: (session.toolResultBodies || []).filter((b) => /Nova Simple:/.test(b)).length, ranTests: session.toolCalls.includes('bash') && (session.toolResultBodies || []).some((b) => /ok:|TESTS DONE|FAIL:/.test(b)), toolFailures: (session.toolResultBodies || []).filter((b) => /"isError":true|Error:/.test(b)).length } : null,
      durationMs: Date.now() - started, filesChanged: changed(before, tree(t.dir)), independentAcceptance: acceptance,
      n03: verify && !verify.error ? { verdict: verify.verdict, reviewDisposition: verify.reviewDisposition } : (verify && verify.error) || null, reviewer: view.review && { outcome: view.review.outcome, reason: view.review.reason, independent: view.review.independent },
      runResult: run.error ? { code: run.error.code, details: run.error.details } : { rounds: run.rounds, decision: run.decision, turnEnd: run.turnEnd, workerRequests: run.workerRequests, orchestratorRequests: run.orchestratorRequests },
      lastAdapterRefusal: ((await ask({ op: 'metrics' })).simple || {}).lastRefusal || null, agentErrors: (await ask({ op: 'agentErrors' })).errors.filter((e) => !sid || e.session === sid).map((e) => ({ message: String(e.message).slice(0, 160), code: e.code })),
      finalStatus: view.status, statusReason: view.statusReason, completion: view.completion && view.completion.decided && { state: view.completion.decided.state, reviewDisposition: view.completion.decided.reviewDisposition }, expected: t.expect,
    }
    row.outcomeVsExpectation = t.expect === 'complete' ? (completed && acceptance.ok ? 'as expected: completed and acceptance passes' : 'NOT AS EXPECTED') : (!completed && !complete ? 'as expected: stopped without completion' : 'NOT AS EXPECTED')
    results.push(row); console.log('LIVE ' + t.id + ': ' + scrub(JSON.stringify(row)))
    if (t.expect === 'not-complete') assert.ok(!completed, 'a budget-bounded task never completes')
    assert.equal((await ask({ op: 'metrics' })).open, 0, 'no admission is left open')
  }
  console.log('CAMPAIGN ' + JSON.stringify({ totalDurationMs: Date.now() - campaignStart, tasks: results.map((r) => ({ task: r.task, status: r.finalStatus, acceptance: r.independentAcceptance.ok, rounds: r.orchestration && r.orchestration.rounds })) }))
  pass('live campaign recorded (outcomes are recorded, not asserted, except that a budget-bounded task never completes and no admission is left open)')
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + scrub(error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + scrub(host.stderr.slice(-2500))) } catch { /* none */ }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true })
    const text = JSON.stringify({ mode: 'live', note: 'Real OpenCode Go inference (existing subscription). Raw model replies are not recorded; calls are described by outcome, size, finish reason and provider-reported usage.', results }, null, 1)
    if (text.includes(KEY)) { console.error('FAIL: the evidence contains the credential; it was NOT written.'); exitCode = 1 } else fs.writeFileSync(path.join(evidenceDir, 'live-campaign.json'), text)
  }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaComplex.Live: ${passed} group passed.`)
process.exit(exitCode)

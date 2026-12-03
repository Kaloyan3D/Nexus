// Nova Parallel LIVE campaign (NOT part of the production lane). A real DSH host (real EMv2 Muse worker sessions, real tools, OS-confined
// shell) coordinated by the Nova Foundation, a REAL orchestrator (role registry route) planning a task DAG and assessing the integrated
// result through the N02-admitted model-call path, workers running at the same time in isolated directories, and the independent N03
// reviewer on its own registry route. Disposable repositories; acceptance scripts the workers and orchestrator never see.
//   A  real plan, 3 slots     the orchestrator decomposes three independent modules + an entry point (dependency ordering)
//   B  fixed plan, 3 slots    the CONTROL plan, run concurrently           }  same task, same plan, same worker model:
//   C  fixed plan, 1 slot     the same plan run one worker at a time       }  only the concurrency differs
//   X  Complex                the same objective with ONE worker (Nova Complex)
//   D  conflict               two independent workers edit the same line of a shared file (real conflict -> real rebase)
//   E  budget exhaustion      weights give two nodes tiny scopes: they fail alone, nothing is published
// Real inference only when NOVA_PARALLEL_LIVE=1 and OPENCODE_API_KEY is in the process environment (the user's existing OpenCode Go
// subscription; no other provider, no purchase). The key is never printed, logged or written; the evidence is scanned for it.
//   NOVA_PARALLEL_LIVE=1 OPENCODE_API_KEY=... [NOVA_PARALLEL_TASKS=A,B,C,X,D,E] [NOVA_PARALLEL_EVIDENCE_DIR=<dir>] node tests/live/NexusNovaParallel.Live.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

if (process.env.NOVA_PARALLEL_LIVE !== '1') { console.log('NOT RUN: set NOVA_PARALLEL_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novaparallel-live-'))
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
// live mode: egress is the user's own network (the provider is the only contact); nothing is proxied
const env = { ...process.env, NOVA_DEV_LIVE: '1', DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential' }
delete env.NEXUS_IPC
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const KEY = process.env.OPENCODE_API_KEY
const scrub = (text) => String(text).split(KEY).join('<redacted>').replace(/sk-[A-Za-z0-9_-]{12,}/g, '<redacted>')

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

// ── tasks, plans and hidden acceptance ────────────────────────────────────────────────────────────────────────────────
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const fileSha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => !String(f).startsWith('.git') && !String(f).startsWith('.ai-harness') && fs.statSync(path.join(dir, String(f))).isFile()).map((f) => [String(f), fileSha(path.join(dir, String(f)))]))
const changed = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort()
const accept = (dir, script) => { try { return { ok: true, out: execFileSync(process.execPath, ['-e', script], { cwd: dir, stdio: 'pipe' }).toString().trim().slice(-120) } } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim().split('\n').filter((l) => /FAIL|Error/.test(l)).slice(0, 1).join(' ').slice(0, 160) || 'acceptance failed' } } }
const sessionIdOf = (taskId, attemptId, nodeId, n) => 'nova_' + sha(taskId + ':' + attemptId + ':' + nodeId + ':' + n).slice(0, 32)

const UTIL_README = 'Implement three independent utility modules and an entry point.\n\n1. slugify.js exports slugify(text): lowercase; every run of characters other than a-z and 0-9 becomes ONE "-"; no leading or trailing "-"; an input with no a-z/0-9 characters returns "". Non-ASCII letters are NOT transliterated: they are separators like any other non-[a-z0-9] character.\n2. chunk.js exports chunk(array, size): split the array into consecutive arrays of at most `size` items. `size` must be a positive integer, otherwise throw a RangeError. chunk([], n) returns []. The input array must not be modified.\n3. dedupe.js exports dedupe(array, keyFn): return a NEW array that keeps the FIRST occurrence of each item, where two items are the same when keyFn(item) is equal under SameValueZero (so NaN equals NaN). The default keyFn is the identity function.\n4. index.js re-exports slugify, chunk and dedupe (the same function objects) so that require("./index.js") has all three.\n'
const UTIL_FILES = {
  'README.md': UTIL_README, 'index.js': 'module.exports = {}\n',
  'slugify.test.js': "const { slugify } = require('./slugify.js')\nif (slugify('Hello World') !== 'hello-world') { console.error('FAIL: ' + slugify('Hello World')); process.exit(1) }\nconsole.log('ok: basic slugify')\n",
  'chunk.test.js': "const { chunk } = require('./chunk.js')\nconst r = chunk([1, 2, 3], 2)\nif (JSON.stringify(r) !== '[[1,2],[3]]') { console.error('FAIL: ' + JSON.stringify(r)); process.exit(1) }\nconsole.log('ok: basic chunk')\n",
  'dedupe.test.js': "const { dedupe } = require('./dedupe.js')\nconst r = dedupe([1, 2, 1])\nif (JSON.stringify(r) !== '[1,2]') { console.error('FAIL: ' + JSON.stringify(r)); process.exit(1) }\nconsole.log('ok: basic dedupe')\n",
}
const UTIL_ACCEPT = "const {slugify}=require('./slugify.js'),{chunk}=require('./chunk.js'),{dedupe}=require('./dedupe.js'),idx=require('./index.js');let n=0;const eq=(a,b,l)=>{n++;if(JSON.stringify(a)!==JSON.stringify(b)){console.error('FAIL '+l+' got '+JSON.stringify(a));process.exit(1)}};for(const [i,o] of [['Hello World','hello-world'],['  Many   spaces  ','many-spaces'],['Rock & Roll!','rock-roll'],['--already--slugged--','already-slugged'],['a_b.c/d','a-b-c-d'],['\\u00dcn\\u00ef 2024','n-2024'],['',''],['!!!','']])eq(slugify(i),o,'slug '+JSON.stringify(i));eq(chunk([1,2,3,4,5],2),[[1,2],[3,4],[5]],'chunk basic');eq(chunk([],3),[],'chunk empty');eq(chunk([1,2],5),[[1,2]],'chunk big');const arr=[1,2,3];chunk(arr,2);eq(arr,[1,2,3],'chunk no mutation');for(const bad of [0,-1,1.5,'2',NaN,undefined]){let t=false;try{chunk([1],bad)}catch(e){t=e instanceof RangeError}eq(t,true,'chunk bad size '+String(bad))}eq(dedupe([1,2,1,3,2]),[1,2,3],'dedupe basic');eq(dedupe([NaN,NaN,1]).length,2,'dedupe NaN');eq(dedupe([{id:1,v:'a'},{id:2,v:'b'},{id:1,v:'c'}],x=>x.id).map(x=>x.v),['a','b'],'dedupe keyFn');eq(dedupe([]),[],'dedupe empty');eq([typeof idx.slugify,typeof idx.chunk,typeof idx.dedupe],['function','function','function'],'index exports');eq(idx.slugify===slugify&&idx.chunk===chunk&&idx.dedupe===dedupe,true,'index re-exports the same functions');console.log('TESTS DONE: '+n+' passed')"
const REG_FILES = { 'README.md': 'Each feature module registers itself by adding its name to the array exported by registry.js. Keep the array literal on ONE line, for example: module.exports = ["a", "b"]\nFeature modules: a.js exports a function a() that returns "a"; b.js exports a function b() that returns "b".\n', 'registry.js': 'module.exports = []\n' }
const REG_ACCEPT = "const r=require('./registry.js');const a=require('./a.js'),b=require('./b.js');if(!(Array.isArray(r)&&r.length===2&&r.includes('a')&&r.includes('b'))){console.error('FAIL registry '+JSON.stringify(r));process.exit(1)};if(a.a()!=='a'||b.b()!=='b'){console.error('FAIL feature functions');process.exit(1)};console.log('TESTS DONE: 3 passed')"
const HEAVY = createRequire(import.meta.url)('./heavy-task.cjs')
const CHECKS = Object.fromEntries([['accept-util', UTIL_ACCEPT], ['accept-registry', REG_ACCEPT], ['accept-heavy', HEAVY.ACCEPT]].map(([id, script]) => [id, { kind: 'test', version: '1', argv: [process.execPath, '-e', script], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }]))

const nodeSpec = (id, over) => ({ id, dependsOn: [], paths: [], weight: 1, ...over })
const FIXED_UTIL_PLAN = (weights = {}) => JSON.stringify({ summary: 'Implement slugify, chunk and dedupe independently, then wire them into index.js.', acceptance: ['all three modules follow README.md', 'require("./index.js") exposes all three'], risks: ['edge cases in the README rules'], nodes: [
  nodeSpec('slug', { title: 'slugify.js', paths: ['slugify.js'], weight: weights.slug || 1, brief: 'Read README.md rule 1 and implement slugify in slugify.js (export it as slugify). The basic test is `node slugify.test.js`. Run it and fix failures. Handle EVERY rule in the README including the non-ASCII and empty-result rules. Touch only slugify.js.' }),
  nodeSpec('chunk', { title: 'chunk.js', paths: ['chunk.js'], weight: weights.chunk || 1, brief: 'Read README.md rule 2 and implement chunk in chunk.js (export it as chunk). The basic test is `node chunk.test.js`. Run it and fix failures. Handle EVERY rule in the README (RangeError for a size that is not a positive integer, empty input, no mutation). Touch only chunk.js.' }),
  nodeSpec('dedupe', { title: 'dedupe.js', paths: ['dedupe.js'], weight: weights.dedupe || 1, brief: 'Read README.md rule 3 and implement dedupe in dedupe.js (export it as dedupe). The basic test is `node dedupe.test.js`. Run it and fix failures. Handle EVERY rule in the README (first occurrence wins, keyFn, SameValueZero so NaN dedupes). Touch only dedupe.js.' }),
  nodeSpec('entry', { title: 'index.js', dependsOn: ['slug', 'chunk', 'dedupe'], paths: ['index.js'], weight: weights.entry || 1, brief: 'Read README.md rule 4. The three modules slugify.js, chunk.js and dedupe.js already exist in your copy. Make index.js re-export slugify, chunk and dedupe (the same function objects). Run node -e "const i=require(\'./index.js\');console.log(Object.keys(i))" to check. Touch only index.js.' }),
] })
const FIXED_REG_PLAN = JSON.stringify({ summary: 'Add two feature modules and register each in registry.js.', acceptance: ['registry.js lists a and b', 'a.js and b.js work'], risks: ['both workers edit the same line of registry.js'], nodes: [
  nodeSpec('feata', { title: 'feature a', brief: 'Create a.js exporting a function a() that returns "a" (module.exports = { a }). Then register "a" in registry.js by editing the existing array literal on its single line (keep it on ONE line). Touch only a.js and registry.js.' }),
  nodeSpec('featb', { title: 'feature b', brief: 'Create b.js exporting a function b() that returns "b" (module.exports = { b }). Then register "b" in registry.js by editing the existing array literal on its single line (keep it on ONE line). Touch only b.js and registry.js.' }),
] })
const UTIL_PROMPT = 'Read README.md and implement what it asks: the three modules slugify.js, chunk.js and dedupe.js and the entry point index.js. Basic tests exist for each module (node <module>.test.js); make them pass and handle every rule in the README, including the edge cases the basic tests do not cover.'
const POOL = { engineerRequests: 48, engineerTokens: 900000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 120000 }
const HEAVY_POOL = { engineerRequests: 96, engineerTokens: 1200000, reviewerRequests: 1, reviewerTokens: 40000, orchestratorRequests: 4, orchestratorTokens: 120000 }
const HEAVY_COMPLEX = { engineerRequests: 40, engineerTokens: 800000, reviewerRequests: 1, reviewerTokens: 40000, orchestratorRequests: 4, orchestratorTokens: 120000 }
const COMPLEX_BUDGET = { engineerRequests: 15, engineerTokens: 250000, reviewerRequests: 1, reviewerTokens: 20000, orchestratorRequests: 4, orchestratorTokens: 40000 }
const TASKS = [
  { id: 'A', host: 'par3', title: 'real plan, 3 slots', files: UTIL_FILES, check: 'accept-util', script: UTIL_ACCEPT, prompt: UTIL_PROMPT, budget: POOL, expect: 'complete' },
  { id: 'B', host: 'par3', title: 'fixed plan, 3 slots (concurrent)', files: UTIL_FILES, check: 'accept-util', script: UTIL_ACCEPT, prompt: UTIL_PROMPT, budget: POOL, fixedPlan: FIXED_UTIL_PLAN(), expect: 'complete' },
  { id: 'C', host: 'par1', title: 'fixed plan, 1 slot (sequential control)', files: UTIL_FILES, check: 'accept-util', script: UTIL_ACCEPT, prompt: UTIL_PROMPT, budget: POOL, fixedPlan: FIXED_UTIL_PLAN(), expect: 'complete' },
  { id: 'X', host: 'complex', title: 'Nova Complex, one worker', files: UTIL_FILES, check: 'accept-util', script: UTIL_ACCEPT, prompt: UTIL_PROMPT, budget: COMPLEX_BUDGET, expect: 'complete' },
  { id: 'D', host: 'par3', title: 'real conflict on a shared line', files: REG_FILES, check: 'accept-registry', script: REG_ACCEPT, prompt: 'Add the two feature modules described in README.md and register both in registry.js.', budget: { ...POOL, engineerRequests: 48 }, fixedPlan: FIXED_REG_PLAN, expect: 'complete' },
  { id: 'E', host: 'par3', title: 'budget exhaustion in two nodes', files: UTIL_FILES, check: 'accept-util', script: UTIL_ACCEPT, prompt: UTIL_PROMPT, budget: { ...POOL, engineerRequests: 32, engineerTokens: 480000 }, fixedPlan: FIXED_UTIL_PLAN({ slug: 3, chunk: 1, dedupe: 3, entry: 1 }), expect: 'not-complete' },
  // the HEAVY comparison: three substantial independent modules (hidden acceptance validated against a reference implementation)
  { id: 'H', host: 'par3', title: 'HEAVY task, fixed plan, 3 slots (concurrent)', files: HEAVY.FILES, check: 'accept-heavy', script: HEAVY.ACCEPT, prompt: HEAVY.PROMPT, budget: HEAVY_POOL, fixedPlan: HEAVY.FIXED_PLAN(), expect: 'complete' },
  { id: 'HT', host: 'par3', title: 'HEAVY task, fixed plan with TERSE briefs (same instruction detail as the Complex worker), 3 slots', files: HEAVY.FILES, check: 'accept-heavy', script: HEAVY.ACCEPT, prompt: HEAVY.PROMPT, budget: HEAVY_POOL, fixedPlan: HEAVY.FIXED_PLAN({ terse: true }), expect: 'complete' },
  { id: 'HS', host: 'par1', title: 'HEAVY task, fixed plan, 1 slot (sequential control)', files: HEAVY.FILES, check: 'accept-heavy', script: HEAVY.ACCEPT, prompt: HEAVY.PROMPT, budget: HEAVY_POOL, fixedPlan: HEAVY.FIXED_PLAN(), expect: 'complete' },
  { id: 'HX', host: 'complex', title: 'HEAVY task, Nova Complex, one worker', files: HEAVY.FILES, check: 'accept-heavy', script: HEAVY.ACCEPT, prompt: HEAVY.PROMPT, budget: HEAVY_COMPLEX, expect: 'complete' },
]
// second trials (reverse order) when asked for: NOVA_PARALLEL_TASKS=B,C,X,X2,C2,B2
for (const base of ['B', 'C', 'X', 'H', 'HS', 'HX']) { const t = TASKS.find((x) => x.id === base); TASKS.push({ ...t, id: base + '2', title: t.title + ' (second trial)' }) }
const selected = (process.env.NOVA_PARALLEL_TASKS || 'A,B,C,X,D,E').split(',').map((s) => s.trim().toUpperCase())
const evidenceDir = process.env.NOVA_PARALLEL_EVIDENCE_DIR || null
const results = []
let host = null; let owner = null; let hostKind = null; let msgId = 0; let exitCode = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 25 * 60 * 1000); return r.result }
async function useHost(kind, firstDir) {
  if (hostKind === kind) return
  if (host) await host.stop()
  host = startHost(); hostKind = kind
  const ready = await host.next((m) => m.type === 'ready', 180000); owner = await ownerClient(ready)
  let cfg
  if (kind === 'complex') {
    const reg = await owner.api('workspace/create', { path: firstDir }); assert.ok(reg.value && reg.value.workspace)
    cfg = await ask({ op: 'configureComplex', dshWorkspaceId: reg.value.workspace.workspaceId, shell: true, extraChecks: CHECKS, sessionTimeoutMs: 15 * 60 * 1000, inputBound: 24000, outputBound: 8192, maxRounds: 2, callOutputTokens: 24576, orchestratorReasoningEffort: 'low', limits: { maxRequests: 60, maxTokens: 2000000 } })
  } else {
    cfg = await ask({ op: 'configureParallel', workspacesRoot: path.join(scratch, 'worker-workspaces-' + kind), shell: true, extraChecks: CHECKS, sessionTimeoutMs: 15 * 60 * 1000, reviewerMaxOutputTokens: 12288, inputBound: 24000, outputBound: 8192, maxConcurrent: kind === 'par1' ? 1 : 3, maxNodes: 5, limits: { maxRequests: 150, maxTokens: 3000000 } })
  }
  assert.equal(cfg.ready, true, JSON.stringify(cfg)); console.log('HOST ' + kind + ' ROUTES ' + JSON.stringify(cfg.routes))
}
// every session: how long the pre-step gate chain took and what it decided; a session that did not end `completed` also gets the turn-end detail and the Controller's own refusal log lines
async function sessionDiagnostics(sid, ev) {
  const trace = (await ask({ op: 'preStepTrace', sessionId: sid })).entries || []
  const out = { preStep: { steps: trace.length, maxMs: trace.reduce((m, e) => Math.max(m, e.ms || 0), 0), decisions: trace.reduce((o, e) => { o[e.decision] = (o[e.decision] || 0) + 1; return o }, {}) } }
  const ends = ev.filter((e) => e.type === 'turn/end')
  if (ends.some((e) => e.reason !== 'completed')) out.notCompleted = { turnEnds: ends.map((e) => ({ reason: e.reason, detail: e.reasonDetail && String(e.reasonDetail).slice(0, 240), at: e.at })), preStepTrace: trace.slice(0, 12), controllerLog: (await ask({ op: 'controllerLog', sessionIds: [sid], limit: 40 })).lines, legacy: await ask({ op: 'legacyStats' }) }
  return out
}
const scopeSummary = (view) => view.budget.scopes.map((s) => ({ agentId: s.ownerAgentId, limits: { requests: s.limits.requests, tokens: s.limits.tokens }, authorizedCalls: s.ledger.authorizedCalls, reportedTokens: s.ledger.reportedTokens, unknownTokenCalls: s.ledger.unknownTokenCalls, remainingRequests: s.remaining.requests, remainingTokens: s.remaining.tokens }))
const sessionFacts = (s) => s && ({ toolCalls: s.toolCalls.reduce((o, n) => { o[n] = (o[n] || 0) + 1; return o }, {}), llmCalls: s.llmCalls, turnEnds: s.turnEnds, deniedByNovaBoundary: (s.toolResultBodies || []).filter((b) => /Nova Simple:/.test(b)).length, ranTests: s.toolCalls.includes('bash') && (s.toolResultBodies || []).some((b) => /ok:|TESTS DONE|FAIL:/.test(b)), toolFailures: (s.toolResultBodies || []).filter((b) => /"isError":true|Error:/.test(b)).length })

try {
  const campaignStart = Date.now()
  const order = ['par3', 'par1', 'complex']
  const plan = TASKS.filter((t) => selected.includes(t.id)).sort((a, b) => selected.indexOf(a.id) - selected.indexOf(b.id))
  for (const t of plan) {
    const dir = repo('task' + t.id, t.files); const before = tree(dir)
    await useHost(t.host, dir)
    if (t.fixedPlan) await ask({ op: 'scriptOrchestrator', fixedPlan: t.fixedPlan }); else await ask({ op: 'scriptOrchestrator', fixedPlan: null })
    const callsBefore = (await ask({ op: 'orchestratorCalls' })).calls.length
    let created
    if (t.host === 'complex') { const reg = await owner.api('workspace/create', { path: dir }); created = await ask({ op: 'newTaskIn', key: 'np-live-' + t.id, workspace: dir, dshWorkspaceId: reg.value.workspace.workspaceId, prompt: t.prompt, budget: t.budget }) } else created = await ask({ op: 'newTask', key: 'np-live-' + t.id, workspace: dir, prompt: t.prompt, budget: t.budget })
    assert.ok(created.taskId, JSON.stringify(created))
    const started = Date.now()
    const run = await ask({ op: 'run', taskId: created.taskId, expectedRevision: created.revision }); const runMs = Date.now() - started
    let verify = null; let complete = null; let verifyMs = null
    if (!run.error) {
      const verifyStarted = Date.now()
      verify = await ask({ op: 'verify', taskId: created.taskId, expectedRevision: run.revision, checks: [t.check] })
      verifyMs = Date.now() - verifyStarted
      if (!verify.error && verify.verdict === 'passed') { const st = await ask({ op: 'task', taskId: created.taskId }); complete = await ask({ op: 'complete', taskId: created.taskId, expectedRevision: st.revision }) }
    }
    const totalMs = Date.now() - started
    const view = await ask({ op: 'task', taskId: created.taskId }); const calls = (await ask({ op: 'orchestratorCalls' })).calls.slice(callsBefore)
    const acceptance = accept(dir, t.script); const completed = view.status === 'completed'
    const scopes = scopeSummary(view)
    const row = { task: t.id, title: t.title, host: t.host, mode: 'LIVE real inference (orchestrator, workers with confined shell, independent reviewer)', plan: t.fixedPlan ? 'fixed control plan' : 'real orchestrator plan', maxConcurrent: t.host === 'par1' ? 1 : t.host === 'par3' ? 3 : 1, runMs, totalMs, finalStatus: view.status, statusReason: view.statusReason, expected: t.expect, independentAcceptance: acceptance, filesChanged: changed(before, tree(dir)),
      tokens: { orchestrator: (scopes.find((s) => s.agentId === 'orchestrator-1') || {}).reportedTokens || 0, workers: scopes.filter((s) => (t.host === 'complex' ? s.agentId === 'engineer-1' : s.agentId.startsWith('worker-'))).reduce((n, s) => n + s.reportedTokens, 0), reviewer: (scopes.find((s) => s.agentId === 'reviewer-1') || {}).reportedTokens || 0 }, scopes,
      orchestratorCalls: calls.map((c) => ({ kind: c.kind, model: c.model, fixedPlan: c.fixedPlan === true, liveSessionsAtCall: c.liveSessions, outcome: c.outcome })),
      runResult: run.error ? { code: run.error.code, message: String(run.error.message).slice(0, 200), details: { nodes: run.error.details && run.error.details.nodes, conflicts: run.error.details && run.error.details.conflicts, cancel: run.error.details && run.error.details.cancel, concurrency: run.error.details && run.error.details.concurrency } } : { decision: run.decision, rounds: run.rounds, nodes: run.nodes, concurrency: run.concurrency, workerRequests: run.workerRequests, orchestratorRequests: run.orchestratorRequests, published: run.published },
      n03: verify && !verify.error ? { verdict: verify.verdict, reviewDisposition: verify.reviewDisposition } : (verify && verify.error) || null, verifyMs, reviewer: view.review && { outcome: view.review.outcome, reason: view.review.reason, independent: view.review.independent, inputTruncated: view.review.inputTruncated, policy: view.review.policy },
      completion: view.completion && view.completion.decided && { state: view.completion.decided.state, reviewDisposition: view.completion.decided.reviewDisposition } }
    if (view.orchestration && t.host !== 'complex') {
      row.orchestration = { plan: view.orchestration.plan && { summary: view.orchestration.plan.summary, nodes: view.orchestration.plan.nodes, topology: view.orchestration.plan.topology, model: view.orchestration.plan.model && view.orchestration.plan.model.model }, decisions: view.orchestration.decisions.map((d) => ({ round: d.round, decision: d.decision, reason: d.reason })), publish: view.orchestration.publish }
      const attemptId = view.attempt.attemptId; const life = (await ask({ op: 'lifecycle' })).events
      row.nodes = []
      for (const n of view.orchestration.nodes) {
        const sessions = []
        for (let k = 1; k <= Math.max(1, n.attempts); k += 1) { if (n.attempts === 0) break; const sid = sessionIdOf(created.taskId, attemptId, n.id, k); const info = await ask({ op: 'inspect', sessionId: sid }); const ev = life.filter((e) => e.sessionId === sid); sessions.push({ attempt: k, ...sessionFacts(info), firstMessageAt: ev.find((e) => e.type === 'assistant/message') && ev.find((e) => e.type === 'assistant/message').at, turnEndAt: (ev.filter((e) => e.type === 'turn/end').pop() || {}).at, ...(await sessionDiagnostics(sid, ev)) }) }
        row.nodes.push({ id: n.id, title: n.title, dependsOn: n.dependsOn, state: n.state, attempts: n.attempts, workerRole: n.workerRole, route: n.route, changedFiles: n.changedFiles, conflicts: n.conflicts, merged: n.merged, scope: scopes.find((s) => s.agentId === n.agentId), sessions })
      }
    } else if (view.orchestration) {
      row.orchestration = { rounds: view.orchestration.rounds, decisions: view.orchestration.decisions, plan: view.orchestration.plan && { summary: view.orchestration.plan.summary, steps: view.orchestration.plan.steps.map((s) => s.title), model: view.orchestration.plan.model.model } }
      const sid = run.sessionId || (run.error && run.error.details && run.error.details.sessionId); if (sid) row.worker = sessionFacts(await ask({ op: 'inspect', sessionId: sid }))
    }
    row.dshDiagnostics = { agentErrors: ((await ask({ op: 'agentErrors' })).errors || []).slice(-6).map((e) => ({ session: String(e.session || '').slice(0, 12), code: e.code, message: String(e.message).slice(0, 220) })), lastAdapterRefusal: ((await ask({ op: 'metrics' })).simple || {}).lastRefusal || null, abnormalTurnEnds: (await ask({ op: 'lifecycle' })).events.filter((e) => e.type === 'turn/end' && e.reason !== 'completed').map((e) => ({ session: e.sessionId.slice(0, 12), reason: e.reason, detail: e.reasonDetail })).slice(-6) }
    row.outcomeVsExpectation = t.expect === 'complete' ? (completed && acceptance.ok ? 'as expected: completed and acceptance passes' : 'NOT AS EXPECTED') : (!completed && !complete ? 'as expected: stopped without completion' : 'NOT AS EXPECTED')
    row.overBudget = scopes.filter((s) => s.remainingRequests !== null && s.remainingRequests < 0 || s.remainingTokens !== null && s.remainingTokens < 0).map((s) => s.agentId)
    results.push(row); console.log('LIVE ' + t.id + ': ' + scrub(JSON.stringify(row)))
    if (t.expect === 'not-complete') assert.ok(!completed, 'a budget-exhausted task never completes')
    assert.equal(row.overBudget.length, 0, 'no scope ever went over budget')
    assert.equal((await ask({ op: 'metrics' })).open, 0, 'no admission is left open')
  }
  console.log('CAMPAIGN ' + JSON.stringify({ totalDurationMs: Date.now() - campaignStart, tasks: results.map((r) => ({ task: r.task, status: r.finalStatus, acceptance: r.independentAcceptance.ok, runMs: r.runMs, totalMs: r.totalMs, peak: r.runResult.concurrency && r.runResult.concurrency.peak })) }))
  pass('live campaign recorded (outcomes are recorded, not asserted, except that a budget-exhausted task never completes, no scope goes over budget and no admission is left open)')
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + scrub(error && error.stack ? error.stack : error)); try { console.error('host stderr tail: ' + scrub(host.stderr.slice(-2500))) } catch { /* none */ }
} finally {
  try { if (host) await host.stop() } catch { /* already gone */ }
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true })
    const text = JSON.stringify({ mode: 'live', note: 'Real OpenCode Go inference (existing subscription). Raw model replies are not recorded; calls are described by outcome, size, finish reason and provider-reported usage. Timings are wall-clock on one machine and one run each unless a second trial is listed: they are measurements, not statistics.', results }, null, 1)
    if (text.includes(KEY)) { console.error('FAIL: the evidence contains the credential; it was NOT written.'); exitCode = 1 } else fs.writeFileSync(path.join(evidenceDir, 'live-campaign.json'), text)
  }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaParallel.Live: ${passed} group passed.`)
process.exit(exitCode)

// Nexus Continuum on a REAL pinned DSH host in `intercepted` mode: native Nova chat, real strategy wiring, DSH's real provider adapter and
// preset composition; every provider request is answered by tests/lib/NovaContinuumIntercept.cjs. Nothing leaves the machine.
//
//   node tests/live/NexusNovaContinuum.Intercept.mjs <host dir> <port> <label> <observations.json>
//
// The host must have been started with NOVA_INTERCEPT_SCRIPT=<…/NovaContinuumIntercept.cjs> and NOVA_INTERCEPT_LOG=<host>/intercept/<label>.jsonl.
// The owner launch token is read from the host log in-process and never printed.
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const [host, port, label, outFile] = process.argv.slice(2)
const launch = new RegExp('http://127\\.0\\.0\\.1:' + port + '/\\?token=[A-Za-z0-9_-]+').exec(fs.readFileSync(path.join(host, 'dsh.out.log'), 'utf8'))
if (!launch) { console.error('the host has not printed its launch URL yet'); process.exit(3) }
const base = 'http://127.0.0.1:' + port
const headers = { 'content-type': 'application/json', cookie: ((await fetch(launch[0], { redirect: 'manual' })).headers.get('set-cookie') || '').split(';')[0], origin: base }
const request = async (p, body) => { const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) }); const text = await r.text(); try { return JSON.parse(text) } catch { return { status: r.status, text: text.slice(0, 200) } } }
const api = async (method, args) => (await request('/api/' + method, { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request: args } } })).result
const wait = async (fn, what, ms = 180000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout: ' + what); await new Promise((r) => setTimeout(r, 500)) } }

const dir = path.join(host, 'workspace', label + '-' + Date.now()); fs.mkdirSync(path.join(dir, 'test'), { recursive: true }); fs.mkdirSync(path.join(dir, 'src'))
const source = (name) => Array.from({ length: 150 }, (_, i) => 'const ' + name + '_value_' + (i + 1) + ' = transform("' + name + '", ' + (i + 1) + ') // deliberate padding for a realistic size').join('\n') + '\n'
for (const name of ['auth', 'billing', 'search']) fs.writeFileSync(path.join(dir, 'src', name + '.js'), source(name))
fs.writeFileSync(path.join(dir, 'test', 'check.js'), "console.error('TypeError: token expired not rejected\\n    at check (src/auth.js:41:9)'); process.exit(1)\n")
fs.writeFileSync(path.join(dir, 'add.js'), 'exports.add = (a, b) => a - b\n'); fs.writeFileSync(path.join(dir, 'test', 'smoke.test.js'), "console.log('smoke ok')\n"); fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"calc","version":"1.0.0"}\n')
for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'base']]) execFileSync('git', a, { cwd: dir })

// only what THIS run adds to the host's log and journals is counted
const logFile = path.join(host, 'root', 'data', 'logs', 'nexus-controller.log'); const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length : 0
const tasksDir = path.join(host, 'root', 'data', 'nexus', 'nova', 'tasks'); const tasksBefore = new Set(fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir) : [])

const workspace = await api('workspace/create', { path: dir })
const sessionId = (await api('session/create', { workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'aih-nova-worker' })).value.sessionId
await request('/nexus/nova-chat/conversation', { sessionId, enabled: true })
await api('session/prompt', { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: 'Fix add in add.js. CONSTRAINT-C3: never change src/billing.js and keep every exported name. [[k:' + label + ']]' }] })
const run = await wait(async () => { const v = (await request('/nexus/nova-chat/conversation?sessionId=' + sessionId)).data; const r = v && v.runs[v.runs.length - 1]; return r && (r.refusal || ['accepted', 'rejected', 'failed', 'blocked', 'held', 'waiting-operator', 'refused-start', 'integrity-error'].includes(r.phase)) ? r : null }, 'the lifecycle ends')

const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])
const requests = lines(path.join(host, 'intercept', label + '.jsonl')).map((l) => JSON.parse(l))
const controllerLog = lines(logFile).slice(logBefore).map((l) => { try { return JSON.parse(l) } catch { return {} } })
const journals = fs.readdirSync(tasksDir).filter((t) => !tasksBefore.has(t)).map((t) => lines(path.join(host, 'root', 'data', 'nexus', 'nova', 'tasks', t, 'journal.jsonl')).map((l) => JSON.parse(l)))
const mine = controllerLog.filter((e) => e.event && (e.event.startsWith('continuum') || e.event === 'nova-continuum-enabled' || e.event === 'nova-request-usage' || e.event === 'nova-shell-settle-failed'))
const workers = requests.filter((r) => /^worker/.test(r.role))
const after = workers.filter((r) => r.summaryPresent)
const observation = {
  label, run: { phase: run.phase, refusal: run.refusal || null },
  providerRequests: requests.length, refusedRequests: requests.filter((r) => r.refused).length, byRole: requests.reduce((t, r) => ({ ...t, [r.role]: (t[r.role] || 0) + 1 }), {}),
  workerSessions: [...new Set(workers.map((r) => r.key))], workerRequests: workers.length, workerRequestsAfterACompaction: after.length,
  recallOfferedInEveryWorkerRequest: workers.every((r) => r.recallOffered), recallOfferedInAny: workers.some((r) => r.recallOffered),
  constraintVerbatimAfterCompaction: after.filter((r) => r.constraintVerbatim).length, continuationStatedAfterCompaction: after.filter((r) => r.continuationStated).length, filesListedAsReadAfterCompaction: after.filter((r) => r.filesListedAsRead).length, recordClaimsPriorityAnywhere: workers.some((r) => r.recordClaimsPriority), largestRecordChars: Math.max(0, ...workers.map((r) => r.recordChars || 0)), briefRecalledExactly: workers.some((r) => r.briefRecalled), maxControllerRecordsInOneRequest: Math.max(0, ...workers.map((r) => r.controllerRecords)),
  recalledPages: [...new Set(workers.map((r) => r.recalledPage).filter(Boolean))], exactRecallOnWire: workers.some((r) => r.recallExact), editDeniedOnWire: workers.some((r) => r.editDenied),
  recoveredEvidenceOnWire: workers.some((r) => r.evidenceMessages > 0), guidanceArrived: workers.some((r) => r.guidanceArrived), toolProtocolIntactInEveryRequest: workers.every((r) => r.toolProtocolIntact),
  largestWorkerRequestChars: Math.max(0, ...workers.map((r) => r.bodyChars)),
  continuumEvents: mine.filter((e) => e.event !== 'nova-request-usage').reduce((t, e) => ({ ...t, [e.event]: (t[e.event] || 0) + 1 }), {}),
  usageRecords: mine.filter((e) => e.event === 'nova-request-usage').reduce((t, e) => ({ ...t, [e.kind + (e.budgeted ? '' : ' (unbudgeted)')]: (t[e.kind + (e.budgeted ? '' : ' (unbudgeted)')] || 0) + 1 }), {}),
  recallRelatedSteps: mine.filter((e) => e.continuum && e.continuum.recallRelated).length,
  journal: { compactionPermits: journals.flat().filter((r) => r.type === 'effect_intent' && /^ns-compact-/.test((r.params && r.params.logicalOp) || '')).length, anchorRecords: journals.flat().filter((r) => r.type === 'evidence_recorded' && r.evidence.kind === 'continuum-pages').length, held: journals.flat().filter((r) => r.type === 'effect_conflict').length, tasks: journals.length },
  workspaceAfter: { addFixed: /a \+ b/.test(fs.readFileSync(path.join(dir, 'add.js'), 'utf8')), billingUntouched: fs.readFileSync(path.join(dir, 'src', 'billing.js'), 'utf8') === source('billing') },
}
const all = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : { schema: 'nexus.nova-continuum-intercept/1', runs: {} }
all.runs[label] = observation
fs.writeFileSync(outFile, JSON.stringify(all, null, 2) + '\n')
console.log(JSON.stringify(observation))

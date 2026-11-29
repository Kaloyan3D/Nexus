// Run ONE benchmark task on a RUNNING Nova development host through native Nova chat, then judge it with the hidden acceptance check.
//
//   node tests/live/continuum-bench/run-task.mjs <host dir> <port> <task> <seed> <arm label> <results.jsonl>
//
// Real inference is NOT started by this script: the host's activation decides that. Unless the activation is `intercepted` (nothing can reach
// a provider) the script refuses to submit anything without NEXUS_BENCH_OWNER_APPROVAL, which must name the owner's approval of this run.
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const bench = require('./bench.cjs')
const [host, port, taskId, seed, arm, outFile] = process.argv.slice(2)
if (!outFile) { console.error('usage: run-task.mjs <host dir> <port> <task> <seed> <arm label> <results.jsonl>'); process.exit(2) }
const activation = JSON.parse(fs.readFileSync(path.join(host, 'nova-dev-activation.json'), 'utf8'))
const mode = activation.mode || 'scripted'
const approval = process.env.NEXUS_BENCH_OWNER_APPROVAL || null
if (mode !== 'intercepted' && mode !== 'scripted' && !approval) { console.error('refusing: this host runs in "' + mode + '" mode, which can reach a real provider. Set NEXUS_BENCH_OWNER_APPROVAL to the owner’s approval of this run.'); process.exit(4) }

const launch = new RegExp('http://127\\.0\\.0\\.1:' + port + '/\\?token=[A-Za-z0-9_-]+').exec(fs.readFileSync(path.join(host, 'dsh.out.log'), 'utf8'))
if (!launch) { console.error('the host has not printed its launch URL yet'); process.exit(3) }
const base = 'http://127.0.0.1:' + port
const headers = { 'content-type': 'application/json', cookie: ((await fetch(launch[0], { redirect: 'manual' })).headers.get('set-cookie') || '').split(';')[0], origin: base }
const request = async (p, body) => { const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) }); const text = await r.text(); try { return JSON.parse(text) } catch { return { status: r.status, text: text.slice(0, 200) } } }
const api = async (method, args) => (await request('/api/' + method, { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request: args } } })).result
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])
const logFile = path.join(host, 'root', 'data', 'logs', 'nexus-controller.log'); const before = lines(logFile).length

const runId = taskId + '-' + arm + '-' + Date.now()
const workspaceDir = path.join(host, 'workspace', runId); const secretFile = path.join(host, 'bench-secrets', runId + '.json')
fs.mkdirSync(path.dirname(secretFile), { recursive: true, mode: 0o700 })
const made = bench.generate(taskId, workspaceDir, secretFile, seed)
const started = Date.now()
const workspace = await api('workspace/create', { path: workspaceDir })
const sessionId = (await api('session/create', { workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'aih-nova-worker' })).value.sessionId
await request('/nexus/nova-chat/conversation', { sessionId, enabled: true })
await api('session/prompt', { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: made.prompt }] })
let run = null
for (const end = Date.now() + 40 * 60 * 1000; Date.now() < end && !run;) {
  const view = (await request('/nexus/nova-chat/conversation?sessionId=' + sessionId)).data
  const latest = view && view.runs[view.runs.length - 1]
  if (latest && (latest.refusal || ['accepted', 'rejected', 'failed', 'blocked', 'held', 'waiting-operator', 'refused-start', 'integrity-error'].includes(latest.phase))) run = latest
  else await new Promise((r) => setTimeout(r, 2000))
}
const judged = bench.accept(taskId, workspaceDir, secretFile)
const mine = lines(logFile).slice(before).map((l) => { try { return JSON.parse(l) } catch { return {} } })
const usage = mine.filter((e) => e.event === 'nova-request-usage')
const sum = (key) => usage.reduce((n, e) => n + ((e.usage && e.usage[key]) || 0), 0)
const unknown = (key) => usage.filter((e) => !e.usage || e.usage[key] === null || e.usage[key] === undefined).length
const result = {
  schema: 'nexus.continuum-bench-run/1', runId, task: taskId, seed, arm, hostMode: mode, ownerApproval: approval, strategy: made.strategy, phase: run ? run.phase : 'timeout', seconds: Math.round((Date.now() - started) / 1000),
  acceptance: { passed: judged.passed, criteria: judged.criteria.map(({ name, pass }) => ({ name, pass })) },
  requests: { all: usage.length, workerSteps: usage.filter((e) => e.kind === 'step').length, compaction: usage.filter((e) => e.kind === 'compaction').length, controller: usage.filter((e) => e.kind === 'controller').length, auxiliaryUnbudgeted: usage.filter((e) => /^auxiliary:/.test(e.kind || '')).length },
  // a class a provider did not report is counted as a request with it unknown, never as zero
  tokens: { uncachedInput: sum('uncachedInput'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), output: sum('output'), requestsWithUnknown: { cacheRead: unknown('cacheRead'), cacheWrite: unknown('cacheWrite') } },
  continuum: { recallRelatedSteps: usage.filter((e) => e.continuum && e.continuum.recallRelated).length, estimatedAddedTokens: usage.reduce((t, e) => { if (e.continuum) for (const [k, v] of Object.entries(e.continuum.estimatedAddedTokens)) t[k] = (t[k] || 0) + v; return t }, {}), events: mine.filter((e) => /^continuum/.test(e.event || '')).reduce((t, e) => ({ ...t, [e.event]: (t[e.event] || 0) + 1 }), {}) },
}
fs.appendFileSync(outFile, JSON.stringify(result) + '\n')
console.log(JSON.stringify(result))

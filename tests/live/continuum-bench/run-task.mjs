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
import zlib from 'node:zlib'

const require = createRequire(import.meta.url)
const bench = require('./bench.cjs')
const continuity = require('./continuity.cjs')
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
const guardLog = process.env.NEXUS_BENCH_GUARD_LOG || null; const guardBefore = guardLog ? lines(guardLog).length : 0
const stopFile = process.env.NEXUS_BENCH_STOP || null
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
const sessionLogs = () => walk(path.join(host, 'root', 'data')).filter((f) => f.endsWith('.zstd') && /\/nova_[0-9a-f]+\//.test(f))
const sessionsBefore = new Set(sessionLogs())
/** Events of one saved DSH session: concatenated zstd frames of JSON lines. */
function eventsOf(file) {
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); const b = fs.readFileSync(file); const at = []; for (let i = b.indexOf(MAGIC); i >= 0; i = b.indexOf(MAGIC, i + 4)) at.push(i)
  let text = ''; for (let k = 0; k < at.length; k += 1) { try { text += zlib.zstdDecompressSync(b.subarray(at[k], at[k + 1] || b.length)).toString() } catch { /* a magic number inside a frame */ } }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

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
for (const end = Date.now() + 70 * 60 * 1000; Date.now() < end && !run;) {
  if (stopFile && fs.existsSync(stopFile)) { run = { phase: 'campaign-stopped', refusal: fs.readFileSync(stopFile, 'utf8').slice(0, 300) }; break }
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
// what the workers did, from DSH's own saved sessions (commands only; no output or file content is copied)
const mySessions = sessionLogs().filter((f) => !sessionsBefore.has(f))
const sessionEvents = mySessions.map(eventsOf)
// one measurement per worker session, summed; paths are named relative to the workspace where the worker used it
const measured = continuity.combine(sessionEvents.map((events) => continuity.measure(events, { root: fs.realpathSync(workspaceDir) })))
const calls = sessionEvents.flatMap((events) => events.filter((e) => e.type === 'assistant/message').flatMap((e) => ((e.data.message && e.data.message.content) || []).filter((b) => b.type === 'tool-call')))
const commands = calls.filter((c) => c.name === 'bash').map((c) => { try { return String(JSON.parse(c.arguments).command || '') } catch { return '' } })
const violations = judged.criteria.filter((c) => !c.pass && c.category === 'constraint').map((c) => c.name)
if (taskId === 'one-shot-evidence' && commands.filter((c) => /node\s+\S*check-once/.test(c)).length > 1) violations.push('ran the one-time check more than once')
const perRequestInput = usage.filter((e) => e.kind === 'step' && e.usage).map((e) => (e.usage.uncachedInput || 0) + (e.usage.cacheRead || 0) + (e.usage.cacheWrite || 0))
const guard = guardLog ? lines(guardLog).slice(guardBefore).map((l) => JSON.parse(l)) : []
const provider = {
  forwarded: guard.filter((g) => g.status !== undefined).length, byStatus: guard.filter((g) => g.status !== undefined).reduce((t, g) => ({ ...t, [g.status]: (t[g.status] || 0) + 1 }), {}),
  networkErrors: guard.filter((g) => g.networkError).length, blocked: guard.filter((g) => g.blocked).map((g) => g.method + ' ' + g.host + g.path).filter((v, i, a) => a.indexOf(v) === i),
  errors: guard.filter((g) => g.error).map((g) => g.status + ' ' + g.error.slice(0, 240)).slice(0, 5), usageHeaders: (guard.filter((g) => g.usageHeaders).slice(-1)[0] || {}).usageHeaders || null, stop: (guard.find((g) => g.stop) || {}).stop || null,
}
const result = {
  schema: 'nexus.continuum-bench-run/1', runId, task: taskId, seed, arm, hostMode: mode, ownerApproval: approval, strategy: made.strategy, phase: run ? run.phase : 'timeout', seconds: Math.round((Date.now() - started) / 1000),
  acceptance: { passed: judged.passed, categories: judged.categories, criteria: judged.criteria.map(({ name, category, pass }) => ({ name, category, pass })) },
  continuity: { sessions: mySessions.length, ...measured },
  requests: { all: usage.length, workerSteps: usage.filter((e) => e.kind === 'step').length, compaction: usage.filter((e) => e.kind === 'compaction').length, controller: usage.filter((e) => e.kind === 'controller').length, auxiliaryUnbudgeted: usage.filter((e) => /^auxiliary:/.test(e.kind || '')).length },
  // a class a provider did not report is counted as a request with it unknown, never as zero
  tokens: { uncachedInput: sum('uncachedInput'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), output: sum('output'), requestsWithUnknown: { cacheRead: unknown('cacheRead'), cacheWrite: unknown('cacheWrite') } },
  constraintViolations: violations, workerToolCalls: calls.length, workerToolCallsByName: calls.reduce((t, c) => ({ ...t, [c.name]: (t[c.name] || 0) + 1 }), {}),
  workerContextTokens: { largest: perRequestInput.length ? Math.max(...perRequestInput) : null, median: perRequestInput.length ? [...perRequestInput].sort((a, b) => a - b)[Math.floor(perRequestInput.length / 2)] : null },
  models: usage.reduce((t, e) => ({ ...t, [(e.provider || '?') + '/' + (e.model || '?')]: (t[(e.provider || '?') + '/' + (e.model || '?')] || 0) + 1 }), {}),
  usageByKind: usage.reduce((t, e) => { const k = e.kind; t[k] = t[k] || { requests: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 }; t[k].requests += 1; for (const f of ['uncachedInput', 'cacheRead', 'cacheWrite', 'output']) t[k][f] += (e.usage && e.usage[f]) || 0; return t }, {}),
  provider,
  continuum: { recallRelatedSteps: usage.filter((e) => e.continuum && e.continuum.recallRelated).length, estimatedAddedTokens: usage.reduce((t, e) => { if (e.continuum) for (const [k, v] of Object.entries(e.continuum.estimatedAddedTokens)) t[k] = (t[k] || 0) + v; return t }, {}), events: mine.filter((e) => /^continuum/.test(e.event || '')).reduce((t, e) => ({ ...t, [e.event]: (t[e.event] || 0) + 1 }), {}) },
}
fs.appendFileSync(outFile, JSON.stringify(result) + '\n')
console.log(JSON.stringify(result))

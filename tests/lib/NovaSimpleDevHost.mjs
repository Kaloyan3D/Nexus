// NovaSimpleDevHost.mjs — TEST-ONLY trusted development composition. One REAL DSH `web` host (real agent
// loop, real Muse plane, real tools and sessions) with a scripted model, on which the Nova Simple adapter
// is attached to the live agent events and coordinated by a Nova Foundation sitting on the host's OWN
// Controller core (no second Controller). Never shipped; the shipped host cannot be configured like this.
// Original header of the managed host this derives from:
// NexusManagedHost.mjs — one REAL DSH `web` host (port 0) for the P2-B2B
// managed-task real-host tests. The parent supplies DSH_HOME, AIH_INSTALL_ROOT,
// AIH_HOST_APP, blocked egress and a placeholder key.
//
// Test-only instrumentation (never product code):
//   - a synthetic `llm/stream` transport: every model request is answered
//     locally with a short text reply and counted per session; no network;
//   - optional hold: `hold\n` makes conversation replies wait until `release\n`;
//   - NEXUS_TEST_CRASH_AT=delivering|accepted|turn-delivering|turn-accepted SIGKILLs this process at an intake
//     crash boundary by observing the atomic rename of the intake record:
//       delivering -> right AFTER the durable delivery intent (before DSH write)
//       accepted   -> right BEFORE the acceptance record replaces the intent
//                     (DSH message already flushed, client never acked).
// stdin commands: `report\n` prints one JSON line; `approve <sessionId>\n`
// raises a real DSH approval request for that agent; `exit\n` shuts down.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const appDir = process.env.AIH_HOST_APP
const appRequire = createRequire(path.join(appDir, 'package.json'))
const load = (name) => import(pathToFileURL(appRequire.resolve(name)).href)
const { runProfile } = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/dsh/profile-boot')).href)
const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
const booted = await runProfile({ environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]), profile: 'web', patchFiles: [], args: ['--no-open', '--port', '0'] })
const ctx = booted.ctx

const nodeRequire = createRequire(import.meta.url)
const llm = { conversation: {}, auxiliary: 0, scripts: {}, observed: {} }
// Rendezvous points for scripted model steps ({ barrier: 'name' }): a step waits until `count` sessions reached it, or fails after `timeoutMs`.
// Satisfiable only if that many sessions are really in flight at the same time (a sequential run can never pass one).
const barriers = new Map()
function barrierFor(name) { const b = barriers.get(name); if (!b) throw new Error('unknown barrier ' + name); return b }
function arriveAt(name) {
  const b = barrierFor(name); b.arrived += 1; b.sessions.push(Date.now())
  return new Promise((resolve, reject) => { b.waiters.push({ resolve, reject }); if (b.arrived >= b.count) { clearTimeout(b.timer); for (const w of b.waiters.splice(0)) w.resolve() } })
}
// Scripted model: per session, one step per conversational request. Step kinds:
//   { text, usage }                      a final text answer
//   { tool: { name, args }, usage }      one tool call (the REAL DSH tool executor runs it)
//   { fail: 'TIMEOUT'|'RATE_LIMITED' }   a failed request (finish kind "error")
const LIVE = process.env.NOVA_DEV_LIVE === '1'   // real provider: the scripted listener is NOT installed
if (!LIVE) ctx.on('llm/stream', function scripted(options) {
  const sessionId = String(options.sessionId || 'none')
  if (options.purpose) { llm.auxiliary += 1; (llm.auxiliaryRoutes = llm.auxiliaryRoutes || []).push({ sessionId, purpose: options.purpose, provider: options.provider, model: options.model, effort: options.reasoningEffort, maxTokens: options.maxTokens }); return (async function* title() { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text: 'Title' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Title' } }; yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }; yield { type: 'finish', reason: { kind: 'stop' } } })() }
  llm.conversation[sessionId] = (llm.conversation[sessionId] || 0) + 1
  const n = llm.conversation[sessionId]
  const messages = Array.isArray(options.messages) ? options.messages : []
  ;(llm.observed[sessionId] = llm.observed[sessionId] || []).push({ n, provider: options.provider, model: options.model, effort: options.reasoningEffort, maxTokens: options.maxTokens, tools: (options.tools || []).map((t) => t.name).sort(), system: JSON.stringify([options.system || null, messages.filter((m) => m && m.role === 'system').map((m) => m.content)]).slice(0, 4000), messages: messages.length, toolResults: messages.filter((m) => m && m.role === 'tool').length })
  const step = (llm.scripts[sessionId] || [])[n - 1] || { text: 'Scripted reply.', usage: { inputTokens: 5, outputTokens: 5 } }
  return (async function* reply() {
    if (step.barrier) await arriveAt(step.barrier)
    // hold this reply until the test creates the file (used to change host state while a turn is in flight)
    if (step.waitForFile) for (let i = 0; i < 4800 && !fs.existsSync(step.waitForFile); i += 1) await sleep(50)
    if (step.delayMs) await sleep(step.delayMs)
    if (step.fail) { yield { type: 'finish', reason: { kind: 'error', failure: { code: step.fail, message: step.fail + ' (scripted)' } } }; return }
    if (step.tool) {
      // `$LAST_JOB` in a scripted argument is the id of the most recent background job the conversation was told about (DSH: "started background job <id>" / "moved to background job <id>")
      const jobs = [...JSON.stringify(messages).matchAll(/background job ([A-Za-z0-9_.:-]+)/g)].map((m) => m[1])
      const id = 'call_' + crypto.randomBytes(6).toString('hex'); const args = JSON.stringify(step.tool.args || {}).split('$LAST_JOB').join(jobs.length ? jobs[jobs.length - 1] : 'no-job-seen')
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: step.tool.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: step.tool.name, arguments: args } }
      yield { type: 'usage', usage: step.usage || { inputTokens: 5, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = step.text || 'Scripted reply.'
    yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text }; yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    if (step.usage !== null) yield { type: 'usage', usage: step.usage || { inputTokens: 5, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
})   // NOT prepended: this stands where the PROVIDER stands, inside every transport guard of the host (Routing-Integrity, the Nova checks)

const core = ctx.get('nexusController')
// The native chat guard (nova-conversation.cjs) runs only the prompts the trusted Nova composition declared for a worker session; this test host's
// drivers declare each prompt before sending it, exactly like the shipped composition (nova-dev-composition.cjs).
const authorizeWorkerPrompt = (r) => { if (core && typeof core.authorizeWorkerPrompt === 'function') core.authorizeWorkerPrompt(r.sessionId, r.requestId) }
for (let i = 0; i < 600 && core && core.ownership.state === 'not-acquired'; i += 1) await sleep(10)
for (let i = 0; i < 300 && core && core.managedGates && core.managedGates.routeGuards === 0; i += 1) await sleep(10)

// ── trusted development composition (this file) ──
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
const { createNovaFoundation } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-foundation.cjs'))
const { createNovaSimple, classifyTurnEnd } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-simple.cjs'))
const { createNovaShell } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-shell.cjs'))
// D7: N03 checks run confined (the real Seatbelt shell over this host's data root); unavailable off macOS => checks refuse
let checkShell = null
let workerShell = null   // NX-08: the worker's confined shell of the last `configure` (its process records survive a host restart)
const checkSandbox = () => (checkShell || (checkShell = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [core.dataRoot] })))
let foundation = null
let adaptiveRouter = null
let currentDshWorkspace = null
let simple = null
let detach = null
const lifecycle = []
const agentErrors = []
ctx.on('agent/error', (payload) => { try { const e = payload && (payload.error || payload); agentErrors.push({ session: payload && payload.agent && payload.agent.session && payload.agent.session.id, message: String(e && e.message || e).replace(/sk-[A-Za-z0-9]{12,}|[A-Za-z0-9]{40,}/g, '<redacted>').slice(0, 400), code: e && e.code }) } catch { /* diagnostics only */ } })
// DIAGNOSTICS for a turn that ends `blocked` (a gate on agent/pre-step refused the step before any model request): the OUTERMOST pre-step wrapper records,
// per session step, how long the whole gate chain took and what it decided (no content, no credential); with the Controller's own refusal log lines and the
// legacy-CLI bridge statistics this tells which gate refused and whether the gate chain was slow or contended.
const preStepTrace = []
ctx.on('agent/pre-step', async (payload, next) => {
  const session = payload && payload.agent && payload.agent.session
  const entry = { sessionId: session && session.id, step: payload && payload.step, at: Date.now() }
  try { entry.legacyInFlightAtStart = core && core.legacy && core.legacy.stats().inFlight } catch { /* diagnostics only */ }
  try { const r = await next(); entry.ms = Date.now() - entry.at; entry.decision = (r && r.kind) || 'continue'; return r } catch (error) { entry.ms = Date.now() - entry.at; entry.decision = 'threw'; entry.thrown = String(error && (error.code || error.message) || error).slice(0, 160); throw error } finally { if (preStepTrace.length < 600) preStepTrace.push(entry) }
}, { prepend: true })
// Qualification (single-model policy): in a LIVE run no AUXILIARY model request (session titles and any other `purpose` request) may reach a provider, because the
// host's own routing for them is not the authorized model. They are answered locally with a stub and counted; every conversational request passes through untouched.
if (LIVE) ctx.on('llm/stream', function auxiliaryGuard(options, next) {
  if (options && options.purpose) { llm.auxiliary += 1; llm.auxiliaryBlocked = (llm.auxiliaryBlocked || 0) + 1; return (async function* title() { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text: 'Task' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Task' } }; yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }; yield { type: 'finish', reason: { kind: 'stop' } } })() }
  return next()
}, { prepend: true })
const turnEnds = new Map()   // sessionId -> { promise, resolve }
const nodeScripts = {}       // Nova Parallel: nodeId -> [scripted steps of attempt 1, attempt 2, ...]
ctx.on('session/event', (session, event) => {
  if (event && ['turn/end', 'assistant/message'].includes(event.type)) lifecycle.push({ sessionId: session.id, type: event.type, reason: event.data && event.data.reason && event.data.reason.kind, ...(event.type === 'turn/end' && event.data && event.data.reason && event.data.reason.kind !== 'completed' ? { reasonDetail: JSON.stringify(event.data.reason).replace(/sk-[A-Za-z0-9]{12,}|[A-Za-z0-9]{40,}/g, '<redacted>').slice(0, 400) } : {}), at: Date.now() })
  if (event && event.type === 'turn/end' && turnEnds.has(session.id)) turnEnds.get(session.id).resolve(classifyTurnEnd(event.data && event.data.reason && event.data.reason.kind))
})
const LIVE_TRANSPORT = LIVE ? nodeRequire(path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..'), 'tests', 'lib', 'ResponsesTransport.cjs')).createResponsesTransport({ baseURL: process.env.NEXUS_NOVA_LIVE_BASE_URL || 'https://opencode.ai/zen/go/v1', getApiKey: () => process.env.OPENCODE_API_KEY, timeoutMs: 120000 }) : null
const REVIEW_TRANSPORT = LIVE ? LIVE_TRANSPORT : { async call(request) {
  const m = /reviewNonce: (\S+)/.exec(request.input); const usage = { tokens: { input: 100, output: 30, source: 'provider' }, cost: { source: 'unknown' } }
  const bad = /a - b/.test(String(request.input).includes('=== FILES OF THE CANDIDATE') ? String(request.input).slice(String(request.input).indexOf('=== FILES OF THE CANDIDATE')) : String(request.input))
  return { ok: true, text: JSON.stringify({ reviewNonce: m[1], verdict: bad ? 'fail' : 'pass', summary: 's', findings: [] }), usage, reportedModel: request.model }
} }
// Nova Complex: the ORCHESTRATOR's provider (scripted unless NOVA_DEV_LIVE). It answers plan and assessment prompts from scripts
// the test sets with `scriptOrchestrator`; review prompts go to the reviewer transport. It records every call (no credential).
const orch = { plan: null, planByStrategy: {}, assess: [], calls: [], classify: null, classifyFail: null }
const ORCH_TRANSPORT = { async call(request, signal) {
  const input = String(request.input); const usage = { tokens: { input: 100, output: 30, source: 'provider' }, cost: { source: 'unknown' } }
  const kind = /STRATEGY CLASSIFIER/.test(input) ? 'classify' : /You are the ORCHESTRATOR of a two-agent|ORCHESTRATOR of a parallel coding team\. Several WORKER/.test(input) ? 'plan' : /The worker has just finished a turn|All worker nodes have finished and their results were integrated/.test(input) ? 'assess' : 'review'
  const planStrategy = kind === 'plan' ? (/ORCHESTRATOR of a parallel coding team/.test(input) ? 'parallel' : 'complex') : undefined
  const entry = { kind, planStrategy, liveSessions: [...turnEnds.values()].filter((t) => !t.done).length, model: request.model, maxOutputTokens: request.maxOutputTokens, responseFormat: request.responseFormat, reasoningEffort: request.reasoningEffort, inputChars: input.length, sawChange: /(added|modified) /.test(input), at: Date.now(), workerTurnsEnded: lifecycle.filter((e) => e.type === 'turn/end').length }
  orch.calls.push(entry)
  let result
  try {
  if (LIVE && kind === 'plan' && orch.fixedPlan) { entry.fixedPlan = true; result = { ok: true, text: orch.fixedPlan, usage, reportedModel: request.model } }   // comparison control: the SAME plan for every condition
  else if (LIVE) result = await LIVE_TRANSPORT.call(request, signal)
  else if (kind === 'review') result = await REVIEW_TRANSPORT.call(request)
  else if (kind === 'classify') { if (orch.classifyFail === 'drop') throw new Error('socket hang up'); result = orch.classifyFail === 'http' ? { ok: false, status: 503, error: 'down' } : { ok: true, text: orch.classify === null ? 'no classification scripted' : orch.classify, usage, reportedModel: request.model } }
  else result = { ok: true, text: kind === 'plan' ? ((orch.planByStrategy && orch.planByStrategy[planStrategy]) || orch.plan) : (orch.assess.length ? orch.assess.shift() : '{"decision":"ready","reason":"scripted ready"}'), usage, reportedModel: request.model }
  } catch (error) { entry.outcome = { thrown: String(error && error.message || error).slice(0, 160), notSent: Boolean(error && error.notSent), ms: Date.now() - entry.at }; throw error }
  // evidence about the call, never its content: outcome, size, finish reason, usage, bounded provider diagnostics
  entry.outcome = { ok: Boolean(result && result.ok), status: result && result.status, replyChars: String(result && result.text || '').length, finish: result && result.finish, usage: result && result.usage && result.usage.tokens, diagnostics: result && result.diagnostics ? JSON.stringify(result.diagnostics).slice(0, 400) : undefined, ms: Date.now() - entry.at }
  return result
} }
const UNIT_CHECK = { kind: 'test', version: '1', argv: [process.execPath, '-e', "const {add}=require('./add.js');if(add(2,3)!==5){console.error('FAIL');process.exit(1)};console.log('TESTS DONE: 1 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }
const ACTOR = { principalId: 'local-owner', operatorId: 'dev-host' }

const view = (taskId) => { const r = foundation.status(taskId); return r.ok ? r.data : { error: r } }
async function inspectSession(sessionId) {
  try { const live = ctx.get('sessions').get(sessionId); if (live) await ctx.get('sessions').flush(live) } catch { /* not live */ }
  const walk = (dir, out = []) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f, out); else if (e.name.startsWith('session.v4.jsonl') && path.basename(path.dirname(f)) === sessionId) out.push(f) } return out }
  const files = walk(path.join(process.env.DSH_HOME, 'sessions'))
  let events = []
  try { const zlib = nodeRequire('node:zlib'); let bytes = fs.readFileSync(files[0]); let text; if (files[0].endsWith('.zstd')) { const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); const starts = []; for (let at = bytes.indexOf(magic); at >= 0; at = bytes.indexOf(magic, at + 4)) starts.push(at); text = starts.map((s, i) => { try { return zlib.zstdDecompressSync(bytes.subarray(s, starts[i + 1] ?? bytes.length)).toString('utf8') } catch { return '' } }).join('') } else text = bytes.toString('utf8'); events = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter((e) => e && e.type !== 'session') } catch { /* unreadable */ }
  return {
    sessionId, rawEvents: events.length,
    turnEnds: events.filter((e) => e.type === 'turn/end').map((e) => e.data && e.data.reason && e.data.reason.kind),
    toolCalls: events.filter((e) => e.type === 'assistant/message').flatMap((e) => ((e.data.message && e.data.message.content) || []).filter((b) => b.type === 'tool-call').map((b) => b.name)),
    toolResults: events.filter((e) => e.type === 'tool/result').length,
    userInputs: events.filter((e) => e.type === 'user/message' && e.data && e.data.source && e.data.source.kind === 'user').length,
    turnErrors: events.filter((e) => e.type === 'turn/end' && e.data && e.data.reason && e.data.reason.error).map((e) => String(e.data.reason.error.message || '').slice(0, 300)),
    toolResultBodies: events.filter((e) => e.type === 'tool/result').map((e) => JSON.stringify(e.data).slice(0, 1600)),
    usages: events.filter((e) => e.type === 'assistant/message').map((e) => e.data.usage || null),
    modelSelections: events.filter((e) => e.type === 'model/selection').map((e) => e.data && (e.data.provider + '/' + e.data.model)),
    // worker-reported detail for the Complex orchestrator (the worker's own claims, bounded): bash command previews and its last message
    commands: events.filter((e) => e.type === 'assistant/message').flatMap((e) => ((e.data.message && e.data.message.content) || []).filter((b) => b.type === 'tool-call' && b.name === 'bash').map((b) => { try { const a = typeof b.arguments === 'string' ? JSON.parse(b.arguments) : (b.arguments || {}); return String(a.command || '').slice(0, 160) } catch { return '' } })),
    lastText: (() => { const m = events.filter((e) => e.type === 'assistant/message').pop(); return m ? ((m.data.message && m.data.message.content) || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 500) : '' })(),
    llmCalls: llm.conversation[sessionId] || 0, observed: llm.observed[sessionId] || [],
  }
}

/** The hold-resolution port: what the DURABLE DSH session record shows about a session. In this development host the agent loop lives in the host process, so a record without a turn end belongs to a dead loop: it is not reported (the restart rule applies). */
async function recordOfSession(sessionId) {
  const info = await inspectSession(sessionId)
  if (info.turnEnds && info.turnEnds.length) { const last = info.turnEnds[info.turnEnds.length - 1]; return { status: 'ended', turnEnd: classifyKind(last) } }
  if (!info.rawEvents) return { status: 'absent' }
  return null
}
const classifyKind = (kind) => { const k = String(kind || '').toLowerCase(); return ['completed', 'end', 'done'].includes(k) ? 'completed' : k || 'unknown' }

async function handle(msg) {
  switch (msg.op) {
    case 'configure': {
      const catalog = [{ provider: msg.provider, model: msg.model, capabilities: ['tool-calling', 'reasoning'], limits: { contextTokens: 200000, maxOutputTokens: 8192 }, usageReporting: 'provider', billing: 'subscription', pricing: null }]
      const base = { models: catalog, agents: { engineer: { provider: msg.provider, model: msg.model }, reviewer: { provider: msg.provider, model: msg.model } } }
      let config = base
      const emv2 = { simple: null, attest: () => ({ ok: true, reason: 'test-development-host' }), ports: null }
      if (msg.real) {
        emv2.ports = {
          async createSession(r) {
            let resolve; const promise = new Promise((res) => { resolve = res }); turnEnds.set(r.sessionId, { promise, resolve })
            if (llm.nextScript) { llm.scripts[r.sessionId] = llm.nextScript; llm.nextScript = null }
            const created = await ctx.get('sessionController').create({ sessionId: r.sessionId, workspaceId: currentDshWorkspace || msg.dshWorkspaceId, agentPreset: r.agentPreset })
            return created && created.sessionId
          },
          async prepare() {},
          async prompt(r) { authorizeWorkerPrompt(r); await ctx.get('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal) },
          async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); return { reason: await Promise.race([t.promise, timeout]) } },
          async cancelTurn(sessionId) { ctx.get('sessionController').cancel({ sessionId }) },
          async inspectSession(sessionId) { return recordOfSession(sessionId) },
        }
        config = { ...base, transport: REVIEW_TRANSPORT, checks: { unit: UNIT_CHECK, ...(msg.extraChecks || {}) }, checkSandbox: checkSandbox(), executorKind: 'emv2-muse', emv2, sessionTimeoutMs: msg.sessionTimeoutMs || 60000, reviewerMaxOutputTokens: msg.reviewerMaxOutputTokens || (LIVE ? 4096 : undefined), ...(msg.reviewerPolicy && typeof msg.reviewerPolicy === 'object' ? { reviewerPolicy: msg.reviewerPolicy } : {}) }
      }
      foundation = createNovaFoundation({ core, dataRoot: core.dataRoot, config })
      simple = createNovaSimple({ foundation, route: { provider: msg.provider, model: msg.model, reasoningEffort: msg.reasoningEffort || 'medium', maxOutputTokens: msg.workerMaxOutputTokens || 32768 }, perRequestInputTokens: msg.inputBound || 500, perRequestOutputTokens: msg.outputBound || 100, protectedRoots: [core.dataRoot], shell: msg.shell ? (workerShell = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [core.dataRoot] })) : undefined, ...(msg.jobs ? { jobs: msg.jobs } : {}) })
      emv2.simple = simple
      emv2.attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'test-development-host: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
      detach = simple.attach(ctx)
      return { ready: foundation.ensure().ok }
    }
    case 'configureComplex': {
      // Trusted development composition of Nova Complex: provider-neutral role registry -> routes; the worker is the real EMv2/Muse
      // session (multi-turn: a new prompt on the same session re-arms the turn-end waiter); the orchestrator is a Controller-side planner.
      const { loadModelRoles } = nodeRequire(path.join(root, 'config', 'nexus', 'model-roles.cjs'))
      const { createNovaComplex } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-complex.cjs'))
      const doc = JSON.parse(fs.readFileSync(path.join(root, 'config', 'nexus', 'nova-models.json'), 'utf8'))
      Object.assign(doc.roleRouting, msg.routing || {})
      const roles = loadModelRoles(doc, { strategy: 'complex' })
      if (!roles.ok) return { error: roles.problems }
      const worker = roles.route('primaryWorker'); const reviewer = roles.route('reviewer'); const orchestrator = roles.route('orchestrator')
      const driver = createNovaComplex({ roles, transport: ORCH_TRANSPORT, maxRounds: msg.maxRounds, callOutputTokens: msg.callOutputTokens, orchestratorReasoningEffort: msg.orchestratorReasoningEffort })
      const complex = { driver, simple: null, attest: () => ({ ok: false, reason: 'not-composed' }), ports: null }
      complex.ports = {
        async createSession(r) {
          const entry = { done: false, promise: null, resolve: null }
          entry.promise = new Promise((res) => { entry.resolve = (v) => { entry.done = true; res(v) } }); turnEnds.set(r.sessionId, entry)
          if (llm.nextScript) { llm.scripts[r.sessionId] = llm.nextScript; llm.nextScript = null }
          const created = await ctx.get('sessionController').create({ sessionId: r.sessionId, workspaceId: currentDshWorkspace || msg.dshWorkspaceId, agentPreset: r.agentPreset })
          return created && created.sessionId
        },
        async prepare() {},
        async prompt(r) {
          const prior = turnEnds.get(r.sessionId)
          if (prior && prior.done) { const entry = { done: false, promise: null, resolve: null }; entry.promise = new Promise((res) => { entry.resolve = (v) => { entry.done = true; res(v) } }); turnEnds.set(r.sessionId, entry) }
          authorizeWorkerPrompt(r); await ctx.get('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal)
        },
        async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); return { reason: await Promise.race([t.promise, timeout]) } },
        async cancelTurn(sessionId) { ctx.get('sessionController').cancel({ sessionId }) },
          async inspectSession(sessionId) { return recordOfSession(sessionId) },
        async progressDigest(sessionId) { const info = await inspectSession(sessionId); return { toolCalls: info.toolCalls.slice(-30), bashCommands: info.commands.slice(-8), lastMessage: info.lastText, turnsEnded: info.turnEnds.length } },
      }
      const config = {
        models: roles.catalog(), agents: { engineer: { provider: worker.provider, model: worker.model }, reviewer: { provider: reviewer.provider, model: reviewer.model }, orchestrator: { provider: orchestrator.provider, model: orchestrator.model } },
        transport: ORCH_TRANSPORT, checks: { unit: UNIT_CHECK, ...(msg.extraChecks || {}) }, checkSandbox: checkSandbox(), executorKind: 'nova-complex', complex, ...(msg.limits ? { limits: msg.limits } : {}), sessionTimeoutMs: msg.sessionTimeoutMs || 60000, reviewerMaxOutputTokens: msg.reviewerMaxOutputTokens || (LIVE ? 4096 : undefined), ...(msg.reviewerPolicy === false ? {} : { reviewerPolicy: roles.reviewerPolicy(msg.reviewerPolicyOptions) }),
      }
      foundation = createNovaFoundation({ core, dataRoot: core.dataRoot, config })
      simple = createNovaSimple({ foundation, route: worker, perRequestInputTokens: msg.inputBound || 500, perRequestOutputTokens: msg.outputBound || 100, protectedRoots: [core.dataRoot], shell: msg.shell ? createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [core.dataRoot] }) : undefined })
      complex.simple = simple
      complex.attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'test-development-host: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
      detach = simple.attach(ctx)
      return { ready: foundation.ensure().ok, routes: { orchestrator: orchestrator.provider + '/' + orchestrator.model, worker: worker.provider + '/' + worker.model, reviewer: reviewer.provider + '/' + reviewer.model } }
    }
    case 'configureParallel': {
      // Trusted development composition of Nova Parallel: the registry routes, ONE real EMv2/Muse session per DAG node, each in its own
      // isolated directory registered as its own DSH workspace; the orchestrator is a Controller-side planner.
      const { loadModelRoles } = nodeRequire(path.join(root, 'config', 'nexus', 'model-roles.cjs'))
      const { createNovaParallel } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-parallel.cjs'))
      const doc = JSON.parse(fs.readFileSync(path.join(root, 'config', 'nexus', 'nova-models.json'), 'utf8'))
      Object.assign(doc.roleRouting, msg.routing || {})
      const roles = loadModelRoles(doc, { strategy: 'parallel' })
      if (!roles.ok) return { error: roles.problems }
      const worker = roles.route('primaryWorker'); const reviewer = roles.route('reviewer'); const orchestrator = roles.route('orchestrator')
      const driver = createNovaParallel({ roles, transport: ORCH_TRANSPORT, maxConcurrent: msg.maxConcurrent, maxNodes: msg.maxNodes, maxNodeAttempts: msg.maxNodeAttempts, callOutputTokens: msg.callOutputTokens, planOutputTokens: msg.planOutputTokens, assessOutputTokens: msg.assessOutputTokens, orchestratorReasoningEffort: msg.orchestratorReasoningEffort })
      const wsRoot = msg.workspacesRoot
      const parallel = { driver, simple: null, attest: () => ({ ok: false, reason: 'not-composed' }), ports: null, workspacesRoot: wsRoot }
      const nodeAttempts = {}
      parallel.ports = {
        async createSession(r) {
          const entry = { done: false, promise: null, resolve: null }
          entry.promise = new Promise((res) => { entry.resolve = (v) => { entry.done = true; res(v) } }); turnEnds.set(r.sessionId, entry)
          nodeAttempts[r.nodeId] = (nodeAttempts[r.nodeId] || 0) + 1
          const script = nodeScripts[r.nodeId]; if (script) llm.scripts[r.sessionId] = script[Math.min(nodeAttempts[r.nodeId], script.length) - 1]
          // the worker's isolated directory is its own DSH workspace: the real tool executor and sandbox resolve paths against it
          const registered = await ctx.get('workspaceController').create({ path: r.workspaceRoot })
          const created = await ctx.get('sessionController').create({ sessionId: r.sessionId, workspaceId: registered.workspace.workspaceId, agentPreset: r.agentPreset })
          return created && created.sessionId
        },
        async prepare() {},
        async prompt(r) { authorizeWorkerPrompt(r); await ctx.get('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal) },
        async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); return { reason: await Promise.race([t.promise, timeout]) } },
        async cancelTurn(sessionId) { ctx.get('sessionController').cancel({ sessionId }) },
          async inspectSession(sessionId) { return recordOfSession(sessionId) },
      }
      const config = {
        models: roles.catalog(), agents: { engineer: { provider: worker.provider, model: worker.model }, reviewer: { provider: reviewer.provider, model: reviewer.model }, orchestrator: { provider: orchestrator.provider, model: orchestrator.model } },
        transport: ORCH_TRANSPORT, checks: { unit: UNIT_CHECK, ...(msg.extraChecks || {}) }, checkSandbox: checkSandbox(), executorKind: 'nova-parallel', parallel, sessionTimeoutMs: msg.sessionTimeoutMs || 120000, reviewerMaxOutputTokens: msg.reviewerMaxOutputTokens || (LIVE ? 4096 : undefined), ...(msg.reviewerPolicy === false ? {} : { reviewerPolicy: roles.reviewerPolicy(msg.reviewerPolicyOptions) }), limits: msg.limits || { maxRequests: 60, maxTokens: 2000000 },
      }
      foundation = createNovaFoundation({ core, dataRoot: core.dataRoot, config })
      simple = createNovaSimple({ foundation, route: worker, perRequestInputTokens: msg.inputBound || 500, perRequestOutputTokens: msg.outputBound || 100, protectedRoots: [core.dataRoot], isolatedRoots: [wsRoot], shell: msg.shell ? createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [core.dataRoot] }) : undefined })
      parallel.simple = simple
      parallel.attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'test-development-host: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
      detach = simple.attach(ctx)
      return { ready: foundation.ensure().ok, routes: { orchestrator: orchestrator.provider + '/' + orchestrator.model, worker: worker.provider + '/' + worker.model, reviewer: reviewer.provider + '/' + reviewer.model } }
    }
    case 'configureAdaptive': {
      // Trusted development composition of the ADAPTIVE Nexus Nova: ONE host, ONE Foundation, the strategy router and all three existing strategies
      // (the real EMv2/Muse worker sessions, the Complex orchestrator, the Parallel orchestrator with isolated worker directories). A task runs under the
      // strategy the router recorded for it. `msg.force` is the TRUSTED-composition evaluation seam (baselines through the identical harness); the router
      // still enforces every hard constraint. Nothing here is reachable from a request.
      const { loadModelRoles } = nodeRequire(path.join(root, 'config', 'nexus', 'model-roles.cjs'))
      const { createNovaComplex } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-complex.cjs'))
      const { createNovaParallel } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-parallel.cjs'))
      const { createStrategyRouter } = nodeRequire(path.join(root, 'config', 'nexus', 'strategy-router.cjs'))
      const doc = JSON.parse(fs.readFileSync(path.join(root, 'config', 'nexus', 'nova-models.json'), 'utf8'))
      Object.assign(doc.roleRouting, msg.routing || {})
      const regs = { simple: loadModelRoles(doc, { strategy: 'simple' }), complex: loadModelRoles(doc, { strategy: 'complex' }), parallel: loadModelRoles(doc, { strategy: 'parallel' }) }
      for (const [k, r] of Object.entries(regs)) if (!r.ok) return { error: k + ': ' + r.problems.join('; ') }
      const roles = regs.parallel
      const worker = roles.route('primaryWorker'); const reviewer = roles.route('reviewer'); const orchestrator = roles.route('orchestrator'); const classifier = roles.route('classifier')
      const wsRoot = msg.workspacesRoot
      const complexDriver = createNovaComplex({ roles: regs.complex, transport: ORCH_TRANSPORT, maxRounds: msg.maxRounds, callOutputTokens: msg.callOutputTokens, orchestratorReasoningEffort: msg.orchestratorReasoningEffort })
      const parallelDriver = createNovaParallel({ roles: regs.parallel, transport: ORCH_TRANSPORT, maxConcurrent: msg.maxConcurrent, maxNodes: msg.maxNodes, maxNodeAttempts: msg.maxNodeAttempts, callOutputTokens: msg.callOutputTokens, planOutputTokens: msg.planOutputTokens, assessOutputTokens: msg.assessOutputTokens, orchestratorReasoningEffort: msg.orchestratorReasoningEffort })
      const router = createStrategyRouter({ registries: regs, roles, transport: ORCH_TRANSPORT, policy: msg.policy, force: msg.force || null })
      const nodeAttempts = {}
      const ports = {
        async createSession(r) {
          const entry = { done: false, promise: null, resolve: null }
          entry.promise = new Promise((res) => { entry.resolve = (v) => { entry.done = true; res(v) } }); turnEnds.set(r.sessionId, entry)
          if (r.nodeId) {
            nodeAttempts[r.nodeId] = (nodeAttempts[r.nodeId] || 0) + 1
            const script = nodeScripts[r.nodeId]; if (script) llm.scripts[r.sessionId] = script[Math.min(nodeAttempts[r.nodeId], script.length) - 1]
            const registered = await ctx.get('workspaceController').create({ path: r.workspaceRoot })
            const created = await ctx.get('sessionController').create({ sessionId: r.sessionId, workspaceId: registered.workspace.workspaceId, agentPreset: r.agentPreset })
            return created && created.sessionId
          }
          if (llm.nextScript) { llm.scripts[r.sessionId] = llm.nextScript; llm.nextScript = null }
          const created = await ctx.get('sessionController').create({ sessionId: r.sessionId, workspaceId: currentDshWorkspace || msg.dshWorkspaceId, agentPreset: r.agentPreset })
          return created && created.sessionId
        },
        async prepare() {},
        async prompt(r) {
          const prior = turnEnds.get(r.sessionId)
          if (prior && prior.done) { const entry = { done: false, promise: null, resolve: null }; entry.promise = new Promise((res) => { entry.resolve = (v) => { entry.done = true; res(v) } }); turnEnds.set(r.sessionId, entry) }
          authorizeWorkerPrompt(r); await ctx.get('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal)
        },
        async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); return { reason: await Promise.race([t.promise, timeout]) } },
        async cancelTurn(sessionId) { ctx.get('sessionController').cancel({ sessionId }) },
        async inspectSession(sessionId) { return recordOfSession(sessionId) },
        async progressDigest(sessionId) { const info = await inspectSession(sessionId); return { toolCalls: info.toolCalls.slice(-30), bashCommands: info.commands.slice(-8), lastMessage: info.lastText, turnsEnded: info.turnEnds.length } },
      }
      simple = createNovaSimple({ foundation: { ensure: () => foundation.ensure() }, route: worker, perRequestInputTokens: msg.inputBound || 500, perRequestOutputTokens: msg.outputBound || 100, protectedRoots: [core.dataRoot], isolatedRoots: [wsRoot], shell: msg.shell ? createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [core.dataRoot] }) : undefined })
      const attest = () => (msg.attestFail ? { ok: false, reason: 'test-protection-not-verified' } : simple.toolBoundaryActive() ? { ok: true, reason: 'test-development-host: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
      const strategies = { simple: { simple, attest, ports }, complex: { driver: complexDriver, simple, attest, ports }, parallel: { driver: parallelDriver, simple, attest, ports, workspacesRoot: wsRoot } }
      for (const [name, off] of Object.entries(msg.disable || {})) if (off) delete strategies[name]
      const config = {
        models: roles.catalog(), agents: { engineer: { provider: worker.provider, model: worker.model }, reviewer: { provider: reviewer.provider, model: reviewer.model }, orchestrator: { provider: orchestrator.provider, model: orchestrator.model }, classifier: { provider: classifier.provider, model: classifier.model } },
        transport: ORCH_TRANSPORT, checks: { unit: UNIT_CHECK, ...(msg.extraChecks || {}) }, checkSandbox: checkSandbox(), executorKind: 'nova-adaptive', adaptive: { router, strategies, defaultBudget: msg.defaultBudget || { requests: 150, tokens: 3000000 } }, sessionTimeoutMs: msg.sessionTimeoutMs || 120000, reviewerMaxOutputTokens: msg.reviewerMaxOutputTokens || (LIVE ? 4096 : undefined), ...(msg.reviewerPolicy === false ? {} : { reviewerPolicy: roles.reviewerPolicy(msg.reviewerPolicyOptions) }), limits: msg.limits || { maxRequests: 200, maxTokens: 4000000 },
      }
      foundation = createNovaFoundation({ core, dataRoot: core.dataRoot, config })
      detach = simple.attach(ctx)
      adaptiveRouter = router
      return { ready: foundation.ensure().ok, routes: { classifier: classifier.provider + '/' + classifier.model, orchestrator: orchestrator.provider + '/' + orchestrator.model, worker: worker.provider + '/' + worker.model, reviewer: reviewer.provider + '/' + reviewer.model }, policyVersion: router.policyVersion, policyConfigDigest: router.policyConfigDigest, forced: router.forced }
    }
    case 'routerStats': return { stats: adaptiveRouter ? adaptiveRouter.stats() : null }
    case 'scriptClassifier': { if (msg.text !== undefined) orch.classify = msg.text; if (msg.fail !== undefined) orch.classifyFail = msg.fail; return { ok: true } }
    case 'scriptPlans': { if (msg.complex !== undefined) orch.planByStrategy.complex = msg.complex; if (msg.parallel !== undefined) orch.planByStrategy.parallel = msg.parallel; return { ok: true } }
    // Qualification evidence: the provider/model every model permit NAMED and the model the provider REPORTED when it settled (no prompt, no reply text, no credential).
    case 'modelCalls': { const v = foundation.parts().store.getTask({ kind: 'internal' }, msg.taskId); return { calls: v.effects.filter((e) => e.kind === 'model-permit').map((e) => ({ state: e.state, provider: e.params && e.params.provider, model: e.params && e.params.model, agentId: e.params && e.params.agentId, reportedModel: e.result ? e.result.reportedModel : undefined, disposition: e.result ? e.result.disposition : undefined, issues: e.result ? e.result.issues : undefined })) } }
    case 'journalEffects': { const v = foundation.parts().store.getTask({ kind: 'internal' }, msg.taskId); return { effects: v.effects.filter((e) => e.kind === msg.kind).map((e) => ({ state: e.state, params: e.params })) } }
    case 'scriptNodes': { for (const [id, attempts] of Object.entries(msg.scripts || {})) nodeScripts[id] = attempts; return { ok: true } }
    case 'barrier': { barriers.set(msg.name, { count: msg.count, arrived: 0, sessions: [], waiters: [], timer: setTimeout(() => { const b = barriers.get(msg.name); for (const w of b.waiters.splice(0)) w.reject(new Error('barrier ' + msg.name + ' timed out')) }, msg.timeoutMs || 30000) }); return { ok: true } }
    case 'barrierState': { const b = barriers.get(msg.name); return b ? { arrived: b.arrived, count: b.count, at: b.sessions } : null }
    case 'lifecycle': return { events: lifecycle.filter((e) => !msg.sessionId || e.sessionId === msg.sessionId) }
    case 'scriptOrchestrator': { if (msg.fixedPlan !== undefined) orch.fixedPlan = msg.fixedPlan; if (msg.plan !== undefined) orch.plan = msg.plan; if (msg.assess) orch.assess = [...msg.assess]; return { ok: true } }
    case 'orchestratorCalls': return { calls: orch.calls.map((c) => ({ ...c })) }
    case 'newTaskIn': { currentDshWorkspace = msg.dshWorkspaceId; const r = await foundation.submit({ principalId: 'local-owner' }, { idempotencyKey: msg.key, workspaceRoot: msg.workspace, prompt: msg.prompt || 'task', budget: msg.budget }); return r.ok ? r.data : { error: r } }
    case 'inspectTask': return { sessionId: null, toolCalls: [], toolResultBodies: [] }
    case 'newTask': { const r = await foundation.submit({ principalId: 'local-owner' }, { idempotencyKey: msg.key, workspaceRoot: msg.workspace, prompt: msg.prompt || 'task', budget: msg.budget }); return r.ok ? r.data : { error: r } }
    case 'bind': { try { const b = simple.bindSession({ sessionId: msg.sessionId, taskId: msg.taskId, agentId: 'engineer-1', workspaceRoot: msg.workspace }); return { bound: true, attemptId: b.attemptId } } catch (error) { return { bound: false, code: error.code, message: String(error.message).slice(0, 200) } } }
    case 'script': llm.scripts[msg.sessionId] = msg.steps; return { ok: true }
    case 'scriptNext': llm.nextScript = msg.steps; return { ok: true }
    case 'run': { const r = await foundation.run(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision }); return r.ok ? r.data : { error: r } }
    case 'verify': { const r = await foundation.verify(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision, checks: msg.checks }); return r.ok ? r.data : { error: r } }
    case 'complete': { const r = await foundation.complete(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision }); return r.ok ? r.data : { error: r } }
    case 'preStepTrace': return { entries: preStepTrace.filter((e) => !msg.sessionId || e.sessionId === msg.sessionId).slice(-(msg.limit || 200)) }
    case 'legacyStats': { try { return core && core.legacy ? core.legacy.stats() : { unavailable: true } } catch (error) { return { error: String(error && error.message || error).slice(0, 160) } } }
    case 'controllerLog': {
      // the Controller's own refusal/health log lines for the given sessions (bounded, credential-shaped text removed); never message content
      const want = new Set(Array.isArray(msg.sessionIds) ? msg.sessionIds : []); const lines = []
      try { for (const line of fs.readFileSync(path.join(process.env.DSH_HOME, 'logs', 'aih-controller.log'), 'utf8').split('\n')) { if (!line) continue; let e; try { e = JSON.parse(line) } catch { continue } if ((e.sessionId && want.has(e.sessionId)) || /refused|inconclusive|held|failed|blocked|error/i.test(String(e.event))) lines.push({ ts: e.ts, event: e.event, sessionId: e.sessionId, code: e.code, reason: e.reason, gate: e.gate, error: e.error ? String(e.error).replace(/sk-[A-Za-z0-9_-]{12,}|[A-Za-z0-9]{40,}/g, '<redacted>').slice(0, 200) : undefined }) } } catch { /* no log yet */ }
      return { lines: lines.slice(-(msg.limit || 80)) }
    }
    case 'inspectHold': { const r = await foundation.inspectHold(ACTOR, { taskId: msg.taskId }); return r.ok ? r.data : { error: r } }
    case 'resolveHold': { const r = await foundation.resolveHold(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision, decisions: msg.decisions, release: msg.release === true, reason: msg.reason }); return r.ok ? r.data : { error: r } }
    case 'abandonHold': { const r = await foundation.abandonHold(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision, reason: msg.reason }); return r.ok ? r.data : { error: r } }
    case 'cancel': { const r = await foundation.cancel(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision }); return r.ok ? r.data : { error: r } }
    case 'task': return view(msg.taskId)
    case 'inspect': return await inspectSession(msg.sessionId)
    case 'metrics': return { auxiliaryRequestsAnsweredLocally: llm.auxiliaryBlocked || 0, simple: simple ? simple.metrics() : null, open: simple ? simple.openRequests() : null, lifecycle: lifecycle.slice(-20) }
    case 'composition': {
      const out = {}
      for (const n of ['sandbox', 'sandboxPolicy', 'shell', 'fs', 'approval', 'permissionPresets']) { try { const v = ctx.get(n); out[n] = v ? { type: v.constructor && v.constructor.name, defaultMode: n === 'sandboxPolicy' ? v.defaultMode : undefined, presets: n === 'permissionPresets' ? (() => { try { return JSON.parse(JSON.stringify(v.config && v.config.presets || v.presets || null)) } catch { return 'unreadable' } })() : undefined, config: v.config ? JSON.parse(JSON.stringify(v.config)) : undefined } : null } catch (error) { out[n] = 'unavailable:' + String(error && error.message).slice(0, 60) } }
      return out
    }
    case 'sandboxProbe': {
      // Characterization of the REAL DSH sandbox provider on this host: confine an argv, run it, report effects only.
      const sandbox = ctx.get('sandbox'); if (!sandbox) return { available: false }
      const { spawnSync } = nodeRequire('node:child_process')
      const out = { available: true, runs: [] }
      for (const probe of msg.probes) {
        let confined
        try { confined = await sandbox.confine(['bash', '-c', probe.command], { mode: probe.mode, workspaceRoot: msg.workspace }) } catch (error) { out.runs.push({ label: probe.label, mode: probe.mode, confineError: String(error && error.code || error.message).slice(0, 80) }); continue }
        const r = spawnSync(confined.argv[0], confined.argv.slice(1), { encoding: 'utf8', timeout: 20000, cwd: msg.workspace })
        out.runs.push({ label: probe.label, mode: probe.mode, runner: confined.argv[0], profileHead: probe.label === 'write-outside-workspace' ? confined.argv.slice(1, 4).map((a) => String(a).slice(0, 700)) : undefined, enforcement: confined.enforcement, exit: r.status, signal: r.signal, marker: (r.stdout || '').includes('OK_MARKER'), denied: /operation not permitted|permission denied|read-only file system/i.test(r.stderr || '') })
      }
      return out
    }
    case 'sessionPolicy': { const live = ctx.get('sessions').get(msg.sessionId); const pol = ctx.get('sandboxPolicy'); return { resolved: pol.resolve({ session: live }), approval: ctx.get('approval').effectivePolicy(live) } }
    case 'agentErrors': return { errors: agentErrors.slice(-10) }
    case 'holdTask': { const v = foundation.parts().store.getTask({ kind: 'internal' }, msg.taskId); const a = v.attempts.find((x) => x.attemptId === v.currentAttemptId); foundation.parts().store.transition({ kind: 'internal' }, { taskId: msg.taskId, expectedRevision: v.revision, attemptId: a.attemptId, expectedAttemptRevision: a.revision, opKey: 'test-hold', to: 'held', reason: 'test-revocation' }); return { held: true } }
    case 'cancelSession': { ctx.get('sessionController').cancel({ sessionId: msg.sessionId }); return { cancelled: true } }
    case 'shellStatus': return { available: simple.shellAvailable(), jobsEnabled: typeof simple.jobsEnabled === 'function' ? simple.jobsEnabled() : false }
    case 'liveJobs': return { live: simple.liveJobs(msg.sessionId) }
    case 'processesOf': return { processes: workerShell ? workerShell.processesOf(msg.taskKey) : [] }
    case 'sweep': { if (!workerShell) return { error: 'no shell' }; const r = await workerShell.sweep(); return { killed: r.killed, confirmed: r.confirmed, survivors: r.survivors || [] } }
    case 'unbind': simple.unbindSession(msg.sessionId); return { ok: true }
    case 'auxiliary': return { requests: (llm.auxiliaryRoutes || []).filter((r) => !msg.sessionId || r.sessionId === msg.sessionId) }
    case 'conversationCalls': return { count: llm.conversation[msg.sessionId] || 0, observed: llm.observed[msg.sessionId] || [] }
    // an auxiliary call issued for a session the way DSH's own plugins issue one (ctx.llm.stream with a purpose)
    case 'auxCall': {
      try {
        const chunks = []
        for await (const chunk of ctx.get('llm').stream({ provider: msg.provider, model: msg.model, sessionId: msg.sessionId, purpose: msg.purpose, messages: [], maxTokens: 64 })) chunks.push(chunk.type)
        const failed = chunks.includes('finish') ? null : 'no-finish'
        return { sent: !failed, chunks: chunks.length }
      } catch (error) { return { sent: false, error: String(error && error.message || error).slice(0, 300) } }
    }
    // DSH's OWN compaction of one idle session through its built-in `/compact` command (the preset's compaction service, same summarizer and routing)
    case 'compact': {
      try {
        const agent = ctx.get('agents').get(msg.sessionId)
        const result = await ctx.get('commands').execute(agent, '/compact', [], new AbortController().signal)
        return { ran: Boolean(result), result: result && result.result }
      } catch (error) { return { ran: false, error: String(error && error.message || error).slice(0, 300) } }
    }
    // another party writes the session's model selection behind the Controller's back
    case 'tamper': { ctx.get('agents').get(msg.sessionId).model.select(msg.selection); return { ok: true } }
    default: return { error: 'unknown op' }
  }
}

process.stdout.write(JSON.stringify({ type: 'ready', pid: process.pid, port: ctx.get('webServer').port, authUrl: ctx.get('connection').authenticatedUrl(`http://127.0.0.1:${ctx.get('webServer').port}/`), ownership: core ? core.ownership.state : 'no-controller', activation: core ? core.activation() : null }) + '\n')
let buffer = ''
process.stdin.on('data', async (chunk) => {
  buffer += String(chunk)
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1)
    if (line === 'exit') { try { await booted.shutdown.shutdown(0) } catch { /* bounded */ } process.exit(0) }
    let msg; try { msg = JSON.parse(line) } catch { continue }
    let result; try { result = await handle(msg) } catch (error) { result = { error: String(error && error.stack || error).slice(0, 400) } }
    process.stdout.write(JSON.stringify({ type: 'result', id: msg.id, result }) + '\n')
  }
})

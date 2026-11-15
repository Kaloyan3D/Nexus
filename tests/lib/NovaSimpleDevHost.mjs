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
// Scripted model: per session, one step per conversational request. Step kinds:
//   { text, usage }                      a final text answer
//   { tool: { name, args }, usage }      one tool call (the REAL DSH tool executor runs it)
//   { fail: 'TIMEOUT'|'RATE_LIMITED' }   a failed request (finish kind "error")
const LIVE = process.env.NOVA_DEV_LIVE === '1'   // real provider: the scripted listener is NOT installed
if (!LIVE) ctx.on('llm/stream', function scripted(options) {
  const sessionId = String(options.sessionId || 'none')
  if (options.purpose) { llm.auxiliary += 1; return (async function* title() { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text: 'Title' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Title' } }; yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }; yield { type: 'finish', reason: { kind: 'stop' } } })() }
  llm.conversation[sessionId] = (llm.conversation[sessionId] || 0) + 1
  const n = llm.conversation[sessionId]
  const messages = Array.isArray(options.messages) ? options.messages : []
  ;(llm.observed[sessionId] = llm.observed[sessionId] || []).push({ n, provider: options.provider, model: options.model, effort: options.reasoningEffort, messages: messages.length, toolResults: messages.filter((m) => m && m.role === 'tool').length })
  const step = (llm.scripts[sessionId] || [])[n - 1] || { text: 'Scripted reply.', usage: { inputTokens: 5, outputTokens: 5 } }
  return (async function* reply() {
    if (step.fail) { yield { type: 'finish', reason: { kind: 'error', failure: { code: step.fail, message: step.fail + ' (scripted)' } } }; return }
    if (step.tool) {
      const id = 'call_' + crypto.randomBytes(6).toString('hex'); const args = JSON.stringify(step.tool.args || {})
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
}, { prepend: true })

const core = ctx.get('nexusController')
for (let i = 0; i < 600 && core && core.ownership.state === 'not-acquired'; i += 1) await sleep(10)
for (let i = 0; i < 300 && core && core.managedGates && core.managedGates.routeGuards === 0; i += 1) await sleep(10)

// ── trusted development composition (this file) ──
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
const { createNovaFoundation } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-foundation.cjs'))
const { createNovaSimple, classifyTurnEnd } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-simple.cjs'))
const { createNovaShell } = nodeRequire(path.join(root, 'config', 'nexus', 'nova-shell.cjs'))
let foundation = null
let currentDshWorkspace = null
let simple = null
let detach = null
const lifecycle = []
const agentErrors = []
ctx.on('agent/error', (payload) => { try { const e = payload && (payload.error || payload); agentErrors.push({ session: payload && payload.agent && payload.agent.session && payload.agent.session.id, message: String(e && e.message || e).replace(/sk-[A-Za-z0-9]{12,}|[A-Za-z0-9]{40,}/g, '<redacted>').slice(0, 400), code: e && e.code }) } catch { /* diagnostics only */ } })
const turnEnds = new Map()   // sessionId -> { promise, resolve }
ctx.on('session/event', (session, event) => {
  if (event && ['turn/end', 'assistant/message'].includes(event.type)) lifecycle.push({ sessionId: session.id, type: event.type, reason: event.data && event.data.reason && event.data.reason.kind })
  if (event && event.type === 'turn/end' && turnEnds.has(session.id)) turnEnds.get(session.id).resolve(classifyTurnEnd(event.data && event.data.reason && event.data.reason.kind))
})
const LIVE_TRANSPORT = LIVE ? nodeRequire(path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..'), 'tests', 'lib', 'ResponsesTransport.cjs')).createResponsesTransport({ baseURL: process.env.NEXUS_NOVA_LIVE_BASE_URL || 'https://opencode.ai/zen/go/v1', getApiKey: () => process.env.OPENCODE_API_KEY, timeoutMs: 120000 }) : null
const REVIEW_TRANSPORT = LIVE ? LIVE_TRANSPORT : { async call(request) {
  const m = /candidateId: (\S+)/.exec(request.input); const usage = { tokens: { input: 100, output: 30, source: 'provider' }, cost: { source: 'unknown' } }
  const digest = /snapshotDigest: (\S+)/.exec(request.input)[1]; const bad = /a - b/.test(request.input)
  return { ok: true, text: JSON.stringify({ candidateId: m[1], snapshotDigest: digest, verdict: bad ? 'fail' : 'pass', summary: 's', findings: [] }), usage, reportedModel: request.model }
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
    toolResultBodies: events.filter((e) => e.type === 'tool/result').map((e) => JSON.stringify(e.data).slice(0, 1600)),
    usages: events.filter((e) => e.type === 'assistant/message').map((e) => e.data.usage || null),
    modelSelections: events.filter((e) => e.type === 'model/selection').map((e) => e.data && (e.data.provider + '/' + e.data.model)),
    llmCalls: llm.conversation[sessionId] || 0, observed: llm.observed[sessionId] || [],
  }
}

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
          async prompt(r) { await ctx.get('sessionController').prompt({ requestId: r.requestId, sessionId: r.sessionId, mode: 'queue', content: [{ type: 'text', text: r.text }] }, new AbortController().signal) },
          async awaitTurnEnd(sessionId, o) { const t = turnEnds.get(sessionId); const timeout = new Promise((res) => setTimeout(() => res('unknown'), o.timeoutMs)); return { reason: await Promise.race([t.promise, timeout]) } },
          async cancelTurn(sessionId) { ctx.get('sessionController').cancel({ sessionId }) },
        }
        config = { ...base, transport: REVIEW_TRANSPORT, checks: { unit: UNIT_CHECK, ...(msg.extraChecks || {}) }, executorKind: 'emv2-muse', emv2, sessionTimeoutMs: msg.sessionTimeoutMs || 60000, reviewerMaxOutputTokens: msg.reviewerMaxOutputTokens || (LIVE ? 4096 : undefined) }
      }
      foundation = createNovaFoundation({ core, dataRoot: core.dataRoot, config })
      simple = createNovaSimple({ foundation, route: { provider: msg.provider, model: msg.model }, perRequestInputTokens: msg.inputBound || 500, perRequestOutputTokens: msg.outputBound || 100, protectedRoots: [core.dataRoot], shell: msg.shell ? createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [core.dataRoot] }) : undefined })
      emv2.simple = simple
      emv2.attest = () => (simple.toolBoundaryActive() ? { ok: true, reason: 'test-development-host: tool boundary attached' } : { ok: false, reason: 'tool-boundary-not-attached' })
      detach = simple.attach(ctx)
      return { ready: foundation.ensure().ok }
    }
    case 'newTaskIn': { currentDshWorkspace = msg.dshWorkspaceId; const r = await foundation.submit({ principalId: 'local-owner' }, { idempotencyKey: msg.key, workspaceRoot: msg.workspace, prompt: msg.prompt || 'task', budget: msg.budget }); return r.ok ? r.data : { error: r } }
    case 'inspectTask': return { sessionId: null, toolCalls: [], toolResultBodies: [] }
    case 'newTask': { const r = await foundation.submit({ principalId: 'local-owner' }, { idempotencyKey: msg.key, workspaceRoot: msg.workspace, prompt: msg.prompt || 'task', budget: msg.budget }); return r.ok ? r.data : { error: r } }
    case 'bind': { try { const b = simple.bindSession({ sessionId: msg.sessionId, taskId: msg.taskId, agentId: 'engineer-1', workspaceRoot: msg.workspace }); return { bound: true, attemptId: b.attemptId } } catch (error) { return { bound: false, code: error.code, message: String(error.message).slice(0, 200) } } }
    case 'script': llm.scripts[msg.sessionId] = msg.steps; return { ok: true }
    case 'scriptNext': llm.nextScript = msg.steps; return { ok: true }
    case 'run': { const r = await foundation.run(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision }); return r.ok ? r.data : { error: r } }
    case 'verify': { const r = await foundation.verify(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision, checks: msg.checks }); return r.ok ? r.data : { error: r } }
    case 'complete': { const r = await foundation.complete(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision }); return r.ok ? r.data : { error: r } }
    case 'cancel': { const r = await foundation.cancel(ACTOR, { taskId: msg.taskId, expectedRevision: msg.expectedRevision }); return r.ok ? r.data : { error: r } }
    case 'task': return view(msg.taskId)
    case 'inspect': return await inspectSession(msg.sessionId)
    case 'metrics': return { simple: simple ? simple.metrics() : null, open: simple ? simple.openRequests() : null, lifecycle: lifecycle.slice(-20) }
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
    case 'shellStatus': return { available: simple.shellAvailable() }
    case 'unbind': simple.unbindSession(msg.sessionId); return { ok: true }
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

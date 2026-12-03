'use strict'
/**
 * FEASIBILITY PROBE, not product code: which of the mechanisms a recoverable memory design needs does the pinned DSH 0.2.2 support?
 * Real pinned agent loop, session store, tool runtime, system-prompt service and compaction engine. The model is a script that records every
 * request. No network, no provider, no credential.
 *
 * Run:  NEXUS_RUNTIME_ROOT=<install with app/> node docs/architecture/evidence/continuum/dsh-seams.cjs
 */
const assert = require('node:assert/strict')
const path = require('node:path')
const crypto = require('node:crypto')
const { createRequire } = require('node:module')
const appRequire = createRequire(path.join(process.env.NEXUS_RUNTIME_ROOT, 'app/package.json'))
const { Context } = appRequire('@deepseek-ai/cordis')
const llm = appRequire('@deepseek-ai/dsh-llm')
const tools = appRequire('@deepseek-ai/dsh-tools')
const sessionPkg = appRequire('@deepseek-ai/dsh-session')

const checks = []
const check = (name, ok, detail) => { checks.push({ name, ok: Boolean(ok), detail: detail || null }); console.log((ok ? 'YES  ' : 'NO   ') + name + (detail ? '  — ' + detail : '')) }
// the marked fact sits in the MIDDLE, so a head-and-tail stub cannot keep it
const BIG = (label) => { const lines = (from) => { let s = ''; for (let i = from; i < from + 350; i += 1) s += label + ' line ' + i + ': value_' + i + '\n'; return s }; return label + '-HEAD\n' + lines(0) + 'FACT-' + label + '-MIDDLE-END\n' + lines(350) + label + '-TAIL' }
const FILES = { A: BIG('A'), B: BIG('B'), C: BIG('C') }
const textOf = (m) => (Array.isArray(m.content) ? m.content : []).map((b) => b.text || b.arguments || '').join('')
const wire = (r) => r.messages.map((m) => JSON.stringify([m.role, m.content, m.toolCallId || null]))
/** index of the first message that differs from the previous request, or null when the previous request is an exact prefix */
const firstChange = (prev, next) => { const a = wire(prev); const b = wire(next); for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return i; return null }

async function harness(plan, { window = 1048576 } = {}) {
  const ctx = new Context()
  await ctx.plugin(llm.default); await ctx.plugin(sessionPkg.default); await ctx.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-system-prompt').default, { persona: 'probe agent' }); await ctx.plugin(tools.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-tool-executor-native')); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-token-meter').default); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  ctx.tools.register(tools.defineTool({ name: 'read', description: 'read a file', parameters: { target: { type: 'string', required: true, description: 'file' } }, output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] }, execute: async (a) => FILES[a.target] }))
  const seen = { execAgentSession: null }
  // the recovery tool: reads the ORIGINAL event from the session's own durable log
  ctx.tools.register(tools.defineTool({
    name: 'recall', description: 'return an earlier tool result that was moved out of context', parameters: { ref: { type: 'string', required: true, description: 'reference such as r12' } },
    output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] },
    execute: async (args, exec) => {
      const session = (exec && exec.agent && exec.agent.session) || (exec && exec.session) || null
      seen.execAgentSession = Boolean(session)
      const event = session ? session.eventAt(Number(args.ref.slice(1))) : null
      if (!event || event.type !== 'tool/result') return 'no such reference'
      return textOf(session.deriveEventMessage(event))
    },
  }))
  const requests = []; let steps = plan.slice()
  class Scripted extends llm.LlmAdapter {
    resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: window } }) }
    async *stream(options) {
      if (options.purpose) { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'T' } }; yield { type: 'finish', reason: { kind: 'stop' } }; return }
      requests.push({ system: options.system, messages: options.messages.slice() })
      const step = steps.shift() || { say: 'done' }
      if (step.call) {
        const [name, args] = step.call; const a = JSON.stringify(typeof args === 'function' ? args() : args)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }; yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c' + requests.length, name, arguments: a } }; yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: step.say } }; yield { type: 'finish', reason: { kind: 'stop' } } }
    }
  }
  ctx.llm.registerAdapter(['mock'], new Scripted())
  const agent = await ctx.agentLoop.create(sessionPkg.SessionId('probe-' + crypto.randomBytes(4).toString('hex')), { provider: 'mock', model: 'mock' })
  const errors = []; ctx.on('agent/error', ({ error }) => errors.push(String(error.message)))
  const turn = (text, more) => new Promise((resolve, reject) => {
    if (more) steps = more.slice()
    const timer = setTimeout(() => reject(new Error('turn timed out: ' + errors.join(' | '))), 20000)
    const off = ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); resolve() } })
    agent.followup(llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  })
  return { ctx, agent, session: agent.session, requests, errors, seen, turn }
}

const resultNodes = (session) => session.surface.nodes.filter((seq) => session.eventAt(seq).type === 'tool/result')
/** Replace one tool result on the surface with a stub that names the ORIGINAL event; the original stays in the log. */
function demote(session, seq) {
  const event = session.eventAt(seq); const original = session.deriveEventMessage(event); const full = textOf(original)
  const stub = full.slice(0, 120) + '\n[' + (full.length - 240) + ' characters moved out of context; call recall({"ref":"r' + seq + '"}) for the exact original]\n' + full.slice(-120)
  session.append('tool/result', { ...event.data, message: { ...original, content: [{ type: 'text', text: stub }] } }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
}

;(async () => {
  // ── 1. demotion BEFORE the first send ──
  let originalSeq = null; const sent = new Set()
  const A = await harness([{ call: ['read', { target: 'A' }] }, { call: ['read', { target: 'B' }] }, { say: 'noted' }])
  A.ctx.on('agent/pre-step', async (payload, next) => {
    // demote results that no request has carried yet: nothing a provider could have cached changes
    for (const seq of resultNodes(A.session)) if (!sent.has(seq)) { sent.add(seq); if (originalSeq === null && textOf(A.session.deriveEventMessage(A.session.eventAt(seq))).includes('A-HEAD')) { originalSeq = seq; demote(A.session, seq) } }
    return next()
  })
  await A.turn('read both files')
  const carriedFull = A.requests.some((r) => r.messages.some((m) => textOf(m).includes('FACT-A-MIDDLE-END')))
  check('a tool result can be shrunk before any request carries it', originalSeq !== null && !carriedFull, 'errors: ' + (A.errors.join('|') || 'none'))
  check('every earlier request stays a byte-identical prefix of the next one', A.requests.slice(1).every((r, i) => firstChange(A.requests[i], r) === null))
  check('the full original is still in the session log under its own sequence number', textOf(A.session.deriveEventMessage(A.session.eventAt(originalSeq))).includes('FACT-A-MIDDLE-END'))
  const last = A.requests.at(-1).messages
  check('roles and tool-call pairing are unchanged', last.filter((m) => m.role === 'tool').length === 2 && last.filter((m) => m.role === 'assistant').length === 2 && last.filter((m) => m.role === 'tool').every((m) => typeof m.toolCallId === 'string'))

  // ── 2. recovery through a tool: appended, never rewritten ──
  const before = A.requests.length
  await A.turn('I need the original of A', [{ call: ['recall', { ref: 'r' + originalSeq }] }, { say: 'got it' }])
  const afterRecall = A.requests.at(-1)
  check('a tool can read the original from the running session (tool execution sees the session)', A.seen.execAgentSession && afterRecall.messages.some((m) => m.role === 'tool' && textOf(m).includes('FACT-A-MIDDLE-END')))
  check('recovery only appends: the cached prefix is untouched', A.requests.slice(before).every((r, i) => firstChange(A.requests[before + i - 1], r) === null))

  // ── 3. batched demotion of results already sent ──
  const B = await harness([{ call: ['read', { target: 'A' }] }, { call: ['read', { target: 'B' }] }, { call: ['read', { target: 'C' }] }, { say: 'read' }])
  await B.turn('read three files')
  const previous = B.requests.at(-1); const nodes = resultNodes(B.session); demote(B.session, nodes[0]); demote(B.session, nodes[2])
  await B.turn('continue', [{ say: 'ok' }])
  const changed = firstChange(previous, B.requests.at(-1)); const total = previous.messages.length
  check('two non-adjacent results can be demoted at one boundary', B.errors.length === 0 && B.requests.at(-1).messages.some((m) => textOf(m).includes('FACT-B-MIDDLE-END')) && !B.requests.at(-1).messages.some((m) => textOf(m).includes('FACT-A-MIDDLE-END') || textOf(m).includes('FACT-C-MIDDLE-END')))
  check('rewriting sent history changes the request from the earliest rewritten message on', changed !== null, 'first changed message index ' + changed + ' of ' + total)

  // ── 4. restart ──
  const events = JSON.parse(JSON.stringify(A.session.snapshotEvents()))
  const ctx2 = new Context(); await ctx2.plugin(sessionPkg.default); await ctx2.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  const restored = ctx2.sessions.create(sessionPkg.SessionId('probe-restored'), { seed: events, meta: { cwd: A.session.header.cwd } })
  check('after a restart the surface is identical and the original is still recoverable', JSON.stringify(restored.deriveMessages()) === JSON.stringify(A.session.deriveMessages()) && textOf(restored.deriveEventMessage(restored.eventAt(originalSeq))).includes('FACT-A-MIDDLE-END'))

  // ── 5. recovery after native compaction ──
  const { BasicCompactionEngine } = appRequire('@deepseek-ai/dsh-compaction-basic')
  class Fixed extends BasicCompactionEngine { async summarize() { return { summary: [{ type: 'text', text: 'SUMMARY' }], provider: 'none', model: 'none' } } }
  const engine = new Fixed(A.ctx, { auto: false })
  for (let i = 0; i < 3; i += 1) await A.turn('padding turn ' + 'x'.repeat(2000), [{ say: 'y'.repeat(2000) }])
  const compacted = await engine.compactNow(A.agent, new AbortController().signal)
  const gone = !A.session.surface.nodes.includes(originalSeq)
  check('after DSH native compaction the original is still readable from the log', compacted !== null && gone && textOf(A.session.deriveEventMessage(A.session.eventAt(originalSeq))).includes('FACT-A-MIDDLE-END'))

  // ── 6. an updating task checkpoint, appended rather than rewritten ──
  let checkpoint = 'CHECKPOINT v1: step=read'
  const C = await harness([{ call: ['read', { target: 'A' }] }, { say: 'one' }])
  C.ctx.systemPrompt.context({ name: 'task-checkpoint', order: 900, text: () => checkpoint })
  await C.turn('start'); checkpoint = 'CHECKPOINT v2: step=verify'; const beforeUpdate = C.requests.length
  await C.turn('continue', [{ say: 'two' }])
  const update = C.requests.at(-1)
  const both = update.messages.filter((m) => /CHECKPOINT v[12]/.test(textOf(m)))
  check('a changing task checkpoint can be appended as runtime context without touching earlier messages', firstChange(C.requests[beforeUpdate - 1], update) === null && both.length === 2, both.map((m) => m.role + ':' + ((m.source && m.source.kind) || '?')).join(', '))
  check('the superseded checkpoint stays in context (it is not removed)', textOf(both[0] || { content: [] }).includes('v1'))

  // ── 7. the after-tool hook (what spill uses) ──
  const D = await harness([{ call: ['read', { target: 'C' }] }, { say: 'ok' }])
  D.ctx.on('tools/post-execute', async (exec, result, next) => { const decision = await next(); return exec.name === 'read' && decision.kind === 'accept' ? { kind: 'accept', content: [{ type: 'text', text: 'SHRUNK-AT-ARRIVAL' }] } : decision }, { prepend: true })
  await D.turn('read C')
  const logHasFull = JSON.stringify(D.session.snapshotEvents()).includes('FACT-C-MIDDLE-END')
  check('the after-tool hook can shrink a result before it is recorded', D.requests.at(-1).messages.some((m) => textOf(m).includes('SHRUNK-AT-ARRIVAL')))
  check('... but then the session log does NOT keep the original, so recovery needs a separate store', !logHasFull, logHasFull ? 'the log kept it' : 'original absent from the log')

  // ── 8. what DSH refuses ──
  const refuses = (fn) => { try { fn(); return null } catch (error) { return String(error.message).slice(0, 150) } }
  const target = resultNodes(B.session)[1]; const event = B.session.eventAt(target); const message = B.session.deriveEventMessage(event)
  const r1 = refuses(() => B.session.append('tool/result', { ...event.data, message: { ...message, toolCallId: 'forged', source: { kind: 'tool', callId: 'forged' } } }, { surfaceOp: { op: 'replace', startSeq: target, endSeq: target }, sourceEventSeqs: [target] }))
  check('a replaced tool result cannot be re-bound to another call', r1 !== null, r1 || 'accepted')
  const head = B.session.surface.nodes[0]
  const r2 = refuses(() => B.session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }), { surfaceOp: { op: 'replace', startSeq: head, endSeq: head }, sourceEventSeqs: [head] }))
  check('the system prompt cannot be overwritten by history compaction', r2 !== null, r2 || 'accepted')

  console.log('\n' + checks.filter((c) => c.ok).length + ' of ' + checks.length + ' answered yes')
  require('node:fs').writeFileSync(path.join(__dirname, 'dsh-seams.json'), JSON.stringify(checks, null, 2) + '\n')
  for (const h of [A, B, C, D]) await h.ctx.fiber.dispose().catch(() => {})
  await ctx2.fiber.dispose().catch(() => {})
})().catch((error) => { console.error(error.stack); process.exit(1) })

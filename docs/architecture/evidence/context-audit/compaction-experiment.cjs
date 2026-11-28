'use strict'
/**
 * Offline experiment: what the model is sent after (a) no compaction, (b) the pinned DSH's own compaction and tool-result pruner, and
 * (c) the Nexus task-boundary compaction that AihController runs today. Real pinned DSH session store, agent loop, tool runtime, token meter
 * and compaction engine; the model is a scripted adapter that records every request. No network, no provider, no credential.
 *
 * For (c) the shipped functions are used: balancedRetainCut, runtimeContextSeqsOf and splitRangeAroundOwned (ContextCompaction.cjs), the
 * checkpoint renderer Get-AihContextCheckpointText (scripts/ContextLifecycle.ps1) and the append loop copied from AihController.cjs
 * (one `replace` per segment, each carrying the same checkpoint message).
 *
 * The native summary is written by a model in production. Here it is a fixed marker, so nothing is claimed about summary quality; what is
 * measured is what the summariser is GIVEN and what survives outside the summary.
 *
 * Run from the repository root:  NEXUS_RUNTIME_ROOT=<install with app/ and runtime/> node docs/architecture/evidence/context-audit/compaction-experiment.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')

const REPO = path.resolve(__dirname, '../../../..')
const ROOT = process.env.NEXUS_RUNTIME_ROOT
const appRequire = createRequire(path.join(ROOT, 'app/package.json'))
const compaction = require(path.join(REPO, 'config/ContextCompaction.cjs'))
const tokenizer = require(path.join(REPO, 'config/ContextTokenizerRegistryV2.cjs')).createDeepseekV4CounterV2()
const PWSH = path.join(ROOT, 'runtime/pwsh/pwsh')

// ── the fixture: a long coding task with facts planted where compaction decides their fate ──
const filler = (label, chars) => { let s = ''; for (let i = 0; s.length < chars; i += 1) s += label + ' line ' + i + ': const value_' + i + ' = compute(' + i + ')\n'; return s.slice(0, chars) }
const middle = (label, fact, chars) => filler(label, chars / 2) + '\n// ' + fact + '\n' + filler(label + '-b', chars / 2)
const FILES = {
  'limiter.ts': middle('limiter', 'FACT-SIGNATURE limit(rate: number, burst: number): Lease', 40000),
  'queue.ts': middle('queue', 'FACT-QUEUE the queue is shared with billing', 15000),
  'server.ts': middle('server', 'FACT-ROUTE /login is registered in server.ts', 15000),
  test: middle('test-output', 'FACT-FAILURE TypeError: lease.release is not a function at limiter.ts:88', 20000),
}
const background = 'Background: the service rate-limits requests per tenant. '.repeat(60)
const TURNS = [
  { user: 'Fix the flaky limiter. ' + background + 'CONSTRAINT-A never change the public API of api.ts. ' + background + 'CONSTRAINT-B use pnpm, never npm.',
    steps: [['read', 'limiter.ts'], ['bash', 'test'], ['read', 'limiter.ts']], answer: 'DECISION-MUTEX use a mutex, not a queue, because the queue is shared. ATTEMPT-FAILED a retry loop made the test flakier.' },
  { user: 'Continue. CONSTRAINT-NODE18 the code must keep running on Node 18.', steps: [['read', 'queue.ts']], answer: 'Queue reviewed.' },
  { user: 'Correction: CONSTRAINT-NODE20 Node 20 is the minimum now; drop the Node 18 requirement.', steps: [['read', 'server.ts']], answer: 'FINAL-REPORT the limiter is fixed and tests pass.' },
  { user: 'NEXT-REQUEST add rate limiting to /login.', steps: [], answer: 'ok' },
]
const FACTS = ['CONSTRAINT-A', 'CONSTRAINT-B', 'CONSTRAINT-NODE18', 'CONSTRAINT-NODE20', 'DECISION-MUTEX', 'ATTEMPT-FAILED', 'FACT-SIGNATURE', 'FACT-FAILURE', 'FACT-QUEUE', 'FACT-ROUTE', 'FINAL-REPORT', 'NEXT-REQUEST']

const textOf = (messages) => messages.map((m) => (Array.isArray(m.content) ? m.content : []).map((b) => b.text || b.arguments || '').join('\n')).join('\n')
function measure(request) {
  const wire = JSON.stringify({ system: request.system || null, messages: request.messages.map((m) => ({ role: m.role, content: m.content, toolCallId: m.toolCallId })), tools: request.tools || [] })
  const text = textOf(request.messages)
  return { messages: request.messages.length, serializedBytes: Buffer.byteLength(wire), textChars: text.length, deepseekTokens: tokenizer.countText(text), charsDiv4: Math.ceil(text.length / 4), facts: Object.fromEntries(FACTS.map((f) => [f, text.includes(f)])) }
}
/** Leading messages two consecutive requests share byte for byte: what a prefix cache could reuse. */
function sharedPrefix(a, b) {
  let chars = 0
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) { const x = JSON.stringify([a[i].role, a[i].content]); if (x !== JSON.stringify([b[i].role, b[i].content])) break; chars += x.length }
  return chars
}

async function build({ window, auto, pruner, dedupIdenticalResults = false }) {
  // SKETCH of an improvement, not product code: a result identical to an earlier one is replaced BEFORE it enters the history
  const seenResults = new Map()
  const ingest = (target) => {
    const value = FILES[target]
    if (!dedupIdenticalResults) return value
    if (seenResults.has(value)) return '[identical to the earlier result for ' + seenResults.get(value) + ' above; unchanged since then]'
    seenResults.set(value, target); return value
  }
  const { Context } = appRequire('@deepseek-ai/cordis')
  const llm = appRequire('@deepseek-ai/dsh-llm')
  const tools = appRequire('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  await ctx.plugin(llm.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-session').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-system-prompt').default, { persona: 'audit fixture agent' })
  await ctx.plugin(tools.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-tool-executor-native'))
  await ctx.plugin(appRequire('@deepseek-ai/dsh-agent').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-token-meter').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  if (pruner) await ctx.plugin(appRequire('@deepseek-ai/dsh-compaction-tool-result-pruner').default, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
  for (const name of ['read', 'bash']) ctx.tools.register(tools.defineTool({ name, description: name + ' tool', parameters: { target: { type: 'string', required: true, description: 'target' } }, output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: value }] }, execute: async (args) => ingest(args.target) }))
  const requests = []; const summaries = []; let turn = 0; let step = 0
  class Scripted extends llm.LlmAdapter {
    resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: window } }) }
    async *stream(options) {
      if (options.purpose) { yield* text('summary'); return }
      requests.push({ turn, step, system: options.system, messages: options.messages.slice(), tools: options.tools })
      const plan = TURNS[turn]
      if (step < plan.steps.length) {
        const [name, target] = plan.steps[step]; step += 1
        const id = 'call_' + turn + '_' + step; const args = JSON.stringify({ target })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else yield* text(plan.answer)
    }
  }
  async function* text(value) { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }; yield { type: 'finish', reason: { kind: 'stop' } } }
  ctx.llm.registerAdapter(['mock'], new Scripted())
  const { BasicCompactionEngine } = appRequire('@deepseek-ai/dsh-compaction-basic')
  class Recording extends BasicCompactionEngine {
    async summarize(input) {
      const given = textOf(input.messages)
      summaries.push({ chars: given.length, facts: Object.fromEntries(FACTS.map((f) => [f, given.includes(f)])) })
      return { summary: [{ type: 'text', text: 'NATIVE-SUMMARY (written by a model in production)' }], provider: 'synthetic', model: 'none' }
    }
  }
  if (auto) new Recording(ctx, { auto: true })
  const agent = await ctx.agentLoop.create(appRequire('@deepseek-ai/dsh-session').SessionId('audit-' + crypto.randomBytes(4).toString('hex')), { provider: 'mock', model: 'mock' })
  const errors = []; ctx.on('agent/error', ({ error }) => errors.push(String(error.message)))
  const warnings = []
  const runTurn = async (index) => {
    turn = index; step = 0
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('turn timed out')), 20000)
      const off = ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); resolve() } })
      agent.followup(llm.createUserMessage({ content: [{ type: 'text', text: TURNS[index].user }], source: { kind: 'user' } }))
    })
  }
  return { ctx, agent, requests, summaries, errors, warnings, runTurn, llm }
}

/** The checkpoint text exactly as scripts/ContextLifecycle.ps1 renders it. */
function renderCheckpoint(document) {
  const file = path.join(os.tmpdir(), 'ccv-checkpoint-' + process.pid + '.json')
  fs.writeFileSync(file, JSON.stringify(document))
  const started = process.hrtime.bigint()
  const text = execFileSync(PWSH, ['-NoLogo', '-NoProfile', '-Command', "$ErrorActionPreference='Stop'; . '" + path.join(REPO, 'scripts/ContextLifecycle.ps1') + "'; $d = Get-Content -Raw -LiteralPath '" + file + "' | ConvertFrom-Json; [Console]::Out.Write((Get-AihContextCheckpointText -Checkpoint $d))"], { encoding: 'utf8' })
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  fs.rmSync(file, { force: true })
  return { text, ms }
}

/** AihController's task-boundary compaction, applied between task A (turns 1-3) and task B (turn 4). */
function nexusCompaction(session, llm, { description, skipSystemHead = false }) {
  const started = process.hrtime.bigint()
  const cut = compaction.balancedRetainCut(session, { maxTailNodes: 6, maxTailChars: 6000, minShadowed: 1 })
  if (!cut) return { applied: false, reason: 'no safe cut (KEEP)' }
  // COUNTERFACTUAL ONLY (not in the shipped code): leave the system-prompt node out of the replaced range, to see what the algorithm would keep
  if (skipSystemHead) cut.shadowedSeqs = cut.shadowedSeqs.filter((seq) => session.eventAt(seq).type !== 'system/message')
  const owned = compaction.runtimeContextSeqsOf(session)
  const segments = compaction.splitRangeAroundOwned(session, cut.shadowedSeqs, owned)
  if (!segments) return { applied: false, reason: 'no segment plan (KEEP)' }
  const selectionMs = Number(process.hrtime.bigint() - started) / 1e6
  const checkpoint = renderCheckpoint({
    taskId: 'TASK-AUDIT', taskInstanceId: 'task_audit', schemaVersion: 1, engine: 'muse', executionClass: 'engineering',
    task: { description, status: 'complete', acceptanceCriteria: ['Tests pass.'] },
    verification: { outcomes: [{ name: 'tests', status: 'passed' }], acceptanceEvidence: [] },
    repositoryState: { headCommit: 'abc1234', worktreeClean: false, changedFiles: [{ path: 'limiter.ts', status: 'M' }] },
    continuity: { finalUserRequest: TURNS[2].user, finalAssistantReport: compaction.lastTextOfRole(session, 'assistant', 4000) },   // AihController passes the task's last user prompt
  })
  const message = { id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: checkpoint.text }], source: { kind: 'user' } }
  const failures = []; let appended = 0
  for (const segment of segments) {
    try { session.append('user/message', message, { surfaceOp: { op: 'replace', startSeq: segment.start, endSeq: segment.end }, sourceEventSeqs: segment.sourceEventSeqs }); appended += 1 } catch (error) { failures.push(String(error.message).slice(0, 200)) }
  }
  return { applied: appended > 0, segments: segments.length, appended, failures, shadowedNodes: cut.shadowedSeqs.length, retainedNodes: cut.retainedSeqs.length, ownedExcluded: owned.length, checkpointChars: checkpoint.text.length, checkpointTruncated: checkpoint.text.endsWith('...<truncated>'), checkpointFacts: Object.fromEntries(FACTS.map((f) => [f, checkpoint.text.includes(f)])), selectionMs: Math.round(selectionMs * 10) / 10, renderProcessMs: Math.round(checkpoint.ms) }
}

async function run(label, options, between) {
  const w = await build(options)
  try {
    for (let i = 0; i < 3; i += 1) await w.runTurn(i)
    const nexus = between ? between(w) : null
    const lastBefore = w.requests.at(-1)
    await w.runTurn(3)
    const final = w.requests.at(-1)
    return {
      label, window: options.window, inferenceRequests: w.requests.length, extraSummaryRequests: w.summaries.length, summariserGiven: w.summaries,
      requestSizes: w.requests.map((r) => measure(r).deepseekTokens),
      // for each request after the first: the share of the previous request that is still its byte-identical prefix
      prefixReuse: w.requests.slice(1).map((r, i) => { const prev = w.requests[i].messages; const total = prev.reduce((n, m) => n + JSON.stringify([m.role, m.content]).length, 0); return Math.round(100 * sharedPrefix(prev, r.messages) / total) }),
      finalRequest: measure(final), reusablePrefixCharsIntoFinal: sharedPrefix(lastBefore.messages, final.messages),
      previousRequestChars: lastBefore.messages.reduce((n, m) => n + JSON.stringify([m.role, m.content]).length, 0),
      checkpointCopiesInFinalRequest: (textOf(final.messages).match(/<nexus-context-checkpoint /g) || []).length, nexus, errors: w.errors,
    }
  } finally { await w.ctx.fiber.dispose().catch(() => {}) }
}

module.exports = { build, measure, textOf, TURNS, FACTS, FILES }
if (require.main === module) (async () => {
  const results = {
    fixture: { turns: TURNS.length, toolCalls: TURNS.reduce((n, t) => n + t.steps.length, 0), fileChars: Object.fromEntries(Object.entries(FILES).map(([k, v]) => [k, v.length])), facts: FACTS, tokenCounter: 'DeepSeek V4 local tokenizer over message text (exact only for DeepSeek models); charsDiv4 is the DSH heuristic' },
    none: await run('no compaction (1M window)', { window: 1048576, auto: false, pruner: false }),
    // DSH's trigger: min(0.8 x window, window - output cap - 65536 headroom); 100000 gives 34464 here
    dshNative: await run('pinned DSH compaction + tool-result pruner', { window: 100000, auto: true, pruner: true }),
    dshNativeNoPruner: await run('pinned DSH compaction, pruner not loaded', { window: 100000, auto: true, pruner: false }),
    sketchDedupAtIngestion: await run('SKETCH: identical tool results replaced when they arrive (no history rewrite)', { window: 1048576, auto: false, pruner: false, dedupIdenticalResults: true }),
    nexusBoundary: await run('Nexus task-boundary compaction (AihController path)', { window: 1048576, auto: false, pruner: false }, (w) => nexusCompaction(w.agent.session, w.llm, { description: TURNS[0].user })),
    nexusBoundaryIfHeadSkipped: await run('COUNTERFACTUAL Nexus compaction with the system node excluded, long task description', { window: 1048576, auto: false, pruner: false }, (w) => nexusCompaction(w.agent.session, w.llm, { description: TURNS[0].user, skipSystemHead: true })),
    nexusBoundaryShortTask: await run('Nexus task-boundary compaction, short task description', { window: 1048576, auto: false, pruner: false }, (w) => nexusCompaction(w.agent.session, w.llm, { description: 'Fix the flaky limiter.' })),
  }
  const out = path.join(__dirname, 'compaction-experiment.json')
  fs.writeFileSync(out, JSON.stringify(results, null, 2) + '\n')
  for (const [key, r] of Object.entries(results)) {
    if (key === 'fixture') continue
    const f = r.finalRequest
    console.log('\n== ' + r.label + ' (window ' + r.window + ')')
    console.log('requests ' + r.inferenceRequests + ' | summary requests ' + r.extraSummaryRequests + ' | tokens per request ' + r.requestSizes.join(' '))
    console.log('final request: ' + f.messages + ' messages, ' + f.serializedBytes + ' bytes, ' + f.deepseekTokens + ' DeepSeek tokens (chars/4: ' + f.charsDiv4 + ')')
    console.log('facts in final request: ' + FACTS.filter((x) => f.facts[x]).join(' ') + '\n  missing: ' + (FACTS.filter((x) => !f.facts[x]).join(' ') || 'none'))
    console.log('input tokens summed over all requests: ' + r.requestSizes.reduce((a, b) => a + b, 0))
    console.log('prefix of the previous request still reusable, per step (%): ' + r.prefixReuse.join(' '))
    if (r.summariserGiven.length) console.log('summariser was given: ' + r.summariserGiven.map((s) => s.chars + ' chars, missing ' + (FACTS.filter((x) => !s.facts[x]).join(' ') || 'none')).join(' | '))
    if (r.nexus) console.log('nexus: ' + JSON.stringify({ ...r.nexus, checkpointFacts: FACTS.filter((x) => r.nexus.checkpointFacts && r.nexus.checkpointFacts[x]) }) + ' | checkpoint copies in final request: ' + r.checkpointCopiesInFinalRequest)
    if (r.errors.length) console.log('errors: ' + r.errors.join(' | ').slice(0, 300))
  }
})().catch((error) => { console.error(error.stack); process.exit(1) })

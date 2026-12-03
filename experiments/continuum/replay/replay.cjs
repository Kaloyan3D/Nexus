'use strict'
/**
 * Replay recorded long coding sessions through the REAL pinned DSH loop, once per memory arm. The model is the recording: it makes the same
 * calls and the tools return the same results. Everything is measured on what reaches the provider adapter.
 *
 *   NEXUS_RUNTIME_ROOT=<install> node replay.cjs --segments <dir> --arm <arm> --activation <tokens> --recovery silent|oracle --out <file>
 *
 * What a replay CANNOT show: how a model would have behaved with less context. A "miss" is a request whose recorded output repeats a
 * distinctive earlier line that is no longer in the request: a lower bound on need. With --recovery oracle the model is assumed to notice
 * every miss and fetch the source first (recall, or reading it again under native compaction); that prices recovery at its best case.
 */
const fs = require('node:fs')
const path = require('node:path')
const H = require('../harness.cjs')
const C = require('../core.cjs')
const { createContinuum } = require('../continuum.cjs')

const ARGS = ['file_path', 'path', 'command', 'pattern', 'offset', 'limit', 'old_string', 'new_string', 'content', 'payload']
const ARMS = {
  native: {},
  compact: { compaction: true },
  recency: { continuum: { policy: 'recency' } },
  'recency+B': { continuum: { policy: 'recency', toolRecovery: true } },
  'recency+C': { continuum: { policy: 'recency', controllerRecovery: true } },
  'recency+BC': { continuum: { policy: 'recency', toolRecovery: true, controllerRecovery: true } },
  tiered: { continuum: { policy: 'tiered' } },
  'tiered+BC': { continuum: { policy: 'tiered', toolRecovery: true, controllerRecovery: true } },
  full: { continuum: { policy: 'tiered', toolRecovery: true, controllerRecovery: true, checkpoint: true } },
  // DSH compaction does the shrinking; Continuum never demotes and only gives exact recovery of what compaction removed
  // the simplified design: HOT and pinned stay, everything else oldest first, with B, C and the checkpoint
  simplified: { continuum: { policy: 'hot-only', toolRecovery: true, controllerRecovery: true, checkpoint: true } },
  // which tier distinctions change anything
  'tiered-merged': { continuum: { policy: 'tiered-merged' } },
  'hot-only': { continuum: { policy: 'hot-only' } },
  'archive-first': { continuum: { policy: 'archive-first' } },
  // partial batches: only part of what could leave does, so the ORDER between tiers is exercised
  'p-recency': { continuum: { policy: 'recency' }, gate: { partial: true } },
  'p-tiered': { continuum: { policy: 'tiered' }, gate: { partial: true } },
  'p-tiered-merged': { continuum: { policy: 'tiered-merged' }, gate: { partial: true } },
  'p-hot-only': { continuum: { policy: 'hot-only' }, gate: { partial: true } },
  'p-archive-first': { continuum: { policy: 'archive-first' }, gate: { partial: true } },
  // the cost gate with an ASSUMED cache price (20 requests horizon)
  'tiered+gate0.02': { continuum: { policy: 'tiered' }, gate: { cacheRatio: 0.02, horizonRequests: 20 } },
  'tiered+gate0.1': { continuum: { policy: 'tiered' }, gate: { cacheRatio: 0.1, horizonRequests: 20 } },
  'compact+recall': { compaction: true, continuum: { policy: 'tiered', checkpoint: true }, neverDemote: true },
  'compact+recall+BC': { compaction: true, continuum: { policy: 'tiered', toolRecovery: true, controllerRecovery: true, checkpoint: true }, neverDemote: true },
}
const CACHE_RATIOS = [0.02, 0.1, 0.25, 0.5]   // HYPOTHETICAL cached-input price relative to uncached; the real ratio of the route is unknown
const USEFUL_WITHIN = 20
const SUMMARY_TOKENS = 2000                   // ASSUMED size of a native compaction summary; its content is assumed to keep nothing verbatim

const option = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback }
const serialized = new WeakMap()
const wireOf = (m) => { let s = serialized.get(m); if (s === undefined) { s = JSON.stringify([m.role, m.content, m.toolCallId || null]); serialized.set(m, s) } return s }
const bodyOf = new WeakMap()
const contentOf = (m) => { let s = bodyOf.get(m); if (s === undefined) { s = H.textOf(m); bodyOf.set(m, s) } return s }
/** Characters two requests share from the start: whole equal messages, then the equal start of the first that differs. */
function sharedPrefix(previous, next) {
  let n = 0
  for (let i = 0; i < Math.min(previous.length, next.length); i += 1) {
    const a = wireOf(previous[i]); const b = wireOf(next[i])
    if (a === b) { n += b.length; continue }
    let k = 0; const end = Math.min(a.length, b.length); while (k < end && a.charCodeAt(k) === b.charCodeAt(k)) k += 1
    return n + k
  }
  return n
}

async function replaySegment(segment, armName, activation, recovery, totals) {
  const arm = ARMS[armName]
  const steps = segment.steps
  let next = 0; let previous = null; let attempted = new Set(); let recallId = 0; let injected = -1
  const log = []
  const continuum = arm.continuum ? createContinuum({ experimental: true, env: { NEXUS_EXPERIMENTAL_CONTINUUM: '1' }, ...arm.continuum, gate: { activationTokens: arm.neverDemote ? Number.MAX_SAFE_INTEGER : activation, targetTokens: Math.round(activation * 0.5), minBatchTokens: Math.round(activation * 0.2), maxRecoveryTokensPerStep: 6000, ...(arm.gate || {}) }, log: (e) => { if (e.event === 'continuum-recovered') log.push({ page: e.page, at: next }) } }) : null
  let session = null
  const account = (messages, output) => {
    const chars = messages.reduce((n, m) => n + wireOf(m).length, 0)
    const cached = previous ? sharedPrefix(previous, messages) : 0
    totals.requests += 1; totals.logical += C.tokensOf(chars); totals.cached += C.tokensOf(cached); totals.output += output
    totals.largestRequest = Math.max(totals.largestRequest, C.tokensOf(chars))
    previous = messages
  }
  const missingSources = (messages, needed) => Object.entries(needed).filter(([, lines]) => lines.some((line) => !messages.some((m) => contentOf(m).includes(line)))).map(([source]) => source)

  const world = await H.createWorld({
    window: arm.compaction ? Math.ceil(activation / 0.8) : 1048576,
    model: (options) => {
      const messages = options.messages
      if (next >= steps.length) { account(messages, 1); return { say: 'end' } }
      const needed = segment.deps[next]
      const missing = missingSources(messages, needed)
      if (!attempted.has('counted:' + next)) {
        attempted.add('counted:' + next)
        const total = Object.keys(needed).length
        if (total) { totals.dependencySteps += 1; totals.dependencies += total; totals.missedDependencies += missing.length; if (missing.length) totals.stepsWithAMiss += 1 }
      }
      if (recovery === 'oracle') {
        const wanted = missing.filter((s) => !attempted.has(next + ':' + s))
        if (wanted.length) {
          const calls = []
          const pages = continuum ? continuum.pages(session) : null
          for (const source of wanted) {
            attempted.add(next + ':' + source)
            recallId += 1
            if (continuum) { const page = pages.find((p) => p.callId === source); if (page) calls.push({ id: 'recall-' + recallId, name: 'recall', args: { page: page.id } }) } else calls.push({ id: 'recall-' + recallId, name: 'reread', args: { payload: source } })
          }
          if (calls.length) { const output = calls.reduce((n, c) => n + C.tokensOf(JSON.stringify(c).length), 0); account(messages, output); totals.recoveryRequests += 1; totals.recoveryCalls += calls.length; return { calls } }
        }
        totals.unrecoverable += missing.length ? 1 : 0
      }
      const step = steps[next]; next += 1
      const output = C.tokensOf(step.text.length + step.calls.reduce((n, c) => n + JSON.stringify(c.args).length, 0))
      account(messages, output)
      return { say: step.text || (step.calls.length ? '' : '(no text)'), calls: step.calls }
    },
  })
  const answer = (callId) => segment.results[callId] || { text: '(no result recorded)', isError: true }
  const names = new Set(steps.flatMap((s) => s.calls.map((c) => c.name)))
  names.delete('recall')
  for (const name of names) H.scriptedTool(world.ctx, name, ARGS, (callId) => answer(callId))
  H.scriptedTool(world.ctx, 'reread', ['payload'], (callId, args) => { const r = answer(args.payload); totals.recoveredByRecallTokens += C.tokensOf(r.text.length); return { text: r.text } })

  let engine = null
  if (arm.compaction) {
    await world.ctx.plugin(H.appRequire('@deepseek-ai/dsh-compaction-tool-result-pruner').default, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
    const { BasicCompactionEngine } = H.appRequire('@deepseek-ai/dsh-compaction-basic')
    class Measured extends BasicCompactionEngine {
      async summarize(input) {
        // the summary request itself: what DSH would send, priced like any other request
        const chars = input.messages.reduce((n, m) => n + wireOf(m).length, 0)
        totals.compactions += 1; totals.requests += 1; totals.logical += C.tokensOf(chars); totals.cached += C.tokensOf(previous ? sharedPrefix(previous, input.messages) : 0); totals.output += SUMMARY_TOKENS
        return { summary: [{ type: 'text', text: 'summary '.repeat(SUMMARY_TOKENS / 2) }], provider: 'none', model: 'none' }
      }
    }
    engine = new Measured(world.ctx, { auto: true, headroomTokens: 1000, maxTokens: SUMMARY_TOKENS })
  }
  if (continuum) continuum.attach(world.ctx, { defineTool: H.tools.defineTool, createUserMessage: H.llm.createUserMessage })
  // user text that arrived while the original agent was working goes in before its request, as it did then
  let openedWith = -1
  world.ctx.on('agent/pre-step', async (payload, nextHook) => {
    const decision = await nextHook()
    if (decision.kind !== 'enter' || next >= steps.length || injected === next || openedWith === next || !steps[next].users.length) return decision
    injected = next
    return { ...decision, messages: [...decision.messages, H.llm.createUserMessage({ content: [{ type: 'text', text: steps[next].users.join('\n') }], source: { kind: 'user' } })] }
  })
  const a = await world.createAgent()
  session = a.session
  try {
    while (next < steps.length) {
      const before = next; openedWith = next
      await a.turn(steps[next].users.join('\n') || '(continue)', 900000)
      if (next === before) throw new Error('the replay stopped advancing at step ' + next)
    }
    // what the final request is made of: only tool results can leave under Continuum, so the rest is its floor
    if (previous) for (const m of previous) {
      const text = contentOf(m); const size = C.tokensOf(wireOf(m).length)
      const kind = m.role === 'tool' ? (text.startsWith(C.STUB_MARK) ? 'placeholders' : size < 400 ? 'smallResults' : 'largeResults') : m.role === 'assistant' ? 'assistantTextAndCalls' : m.source && m.source.kind === 'plugin' ? (text.startsWith(C.CHECKPOINT_MARK) ? 'checkpoints' : 'recoveredCopies') : m.role
      totals['final_' + kind] = (totals['final_' + kind] || 0) + size
    }
    // preservation: every original tool result is still in the log, byte for byte
    const originals = new Map()
    for (const event of session.snapshotEvents()) if (event.type === 'tool/result') { const m = event.data.message; if (!originals.has(m.toolCallId)) originals.set(m.toolCallId, H.textOf(m)) }
    for (const step of steps) for (const call of step.calls) { totals.results += 1; const recorded = answer(call.id); const logged = originals.get(call.id); if (logged !== undefined && logged.includes(recorded.text)) totals.resultsPreserved += 1 }
    if (continuum) {
      const stats = continuum.stats()
      for (const key of ['declinedByCost', 'boundaries', 'pagesDemoted', 'tokensDemoted', 'recalls', 'recovered', 'recoveredTokens', 'checkpoints', 'checkpointTokens', 'errors']) totals[key] = (totals[key] || 0) + stats[key]
      const pages = new Map(continuum.pages(session).map((p) => [p.id, p.callId]))
      for (const r of log) { totals.recoveriesJudged += 1; const source = pages.get(r.page); if (segment.deps.slice(r.at, r.at + USEFUL_WITHIN).some((d) => d[source])) totals.recoveriesUsed += 1 }
    }
  } finally { await world.dispose() }
}

async function main() {
  const dir = option('segments'); const armName = option('arm'); const activation = Number(option('activation', 50000)); const recovery = option('recovery', 'silent'); const out = option('out')
  if (!dir || !ARMS[armName] || !out) throw new Error('usage: --segments <dir> --arm ' + Object.keys(ARMS).join('|') + ' --activation N --recovery silent|oracle --out <file>')
  const limit = Number(option('limit', Infinity))
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().slice(0, limit)
  const fresh = () => ({ segments: 0, requests: 0, logical: 0, cached: 0, output: 0, largestRequest: 0, dependencySteps: 0, dependencies: 0, missedDependencies: 0, stepsWithAMiss: 0, recoveryRequests: 0, recoveryCalls: 0, recoveredByRecallTokens: 0, unrecoverable: 0, compactions: 0, results: 0, resultsPreserved: 0, recoveriesJudged: 0, recoveriesUsed: 0 })
  const perSegment = []; const failures = []
  const started = Date.now()
  for (const file of files) {
    const segment = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    const totals = fresh()
    try { await replaySegment(segment, armName, activation, recovery, totals); totals.segments = 1; perSegment.push({ file, steps: segment.steps.length, ...totals }) } catch (error) { failures.push({ file, error: String(error && error.message).slice(0, 300) }) }
    process.stderr.write('.')
  }
  const sum = fresh()
  for (const s of perSegment) for (const [k, v] of Object.entries(s)) if (typeof v === 'number' && k !== 'steps') sum[k] = k === 'largestRequest' ? Math.max(sum[k] || 0, v) : (sum[k] || 0) + v
  const cost = Object.fromEntries(CACHE_RATIOS.map((c) => ['cachedAt' + c, Math.round(sum.logical - sum.cached + c * sum.cached)]))
  fs.writeFileSync(out, JSON.stringify({ schema: 'nexus.continuum-replay/1', arm: armName, activation: armName === 'native' ? null : activation, recovery, seconds: Math.round((Date.now() - started) / 1000), totals: sum, hypotheticalInputCost: cost, failures, perSegment: perSegment.map(({ file, ...s }) => s) }, null, 1) + '\n')
  process.stderr.write('\n')
  console.log(armName, activation, recovery, 'segments', sum.segments, 'failed', failures.length, 'requests', sum.requests, 'logical', sum.logical, 'cached', sum.cached, 'missed', sum.missedDependencies + '/' + sum.dependencies, 'seconds', Math.round((Date.now() - started) / 1000))
  if (failures.length) console.log(JSON.stringify(failures.slice(0, 3)))
}
main().then(() => process.exit(0), (e) => { console.error(e && e.stack || e); process.exit(1) })

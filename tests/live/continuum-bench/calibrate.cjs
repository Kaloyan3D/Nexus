'use strict'
/**
 * Offline calibration of the compaction threshold: does DSH's compaction SUCCEED for the way the worker model actually batches its tools?
 * Tool batches are replayed through the real pinned DSH loop, token meter, pruner and compaction engine; the failure "summary is not smaller
 * than the shadowed content" is DSH's own check. The summary is simulated at the size real ones had in Stage 1. No provider, no network.
 *
 *   NEXUS_RUNTIME_ROOT=<install> node calibrate.cjs --sessions <dir> [--sessions <dir>…] --thresholds 20000,50000,60000 [--retain 4200]
 *
 *   NEXUS_RUNTIME_ROOT=<install> node calibrate.cjs --synthetic audit-table,incident-ledger --thresholds 52428 --retain 10485
 *
 * <dir> is searched for saved DSH sessions of Nova workers. What cannot be replayed is behaviour: the recorded calls are made whatever a
 * compaction removed. The result is therefore about mechanics only (can a batch be compacted?), not about what a model would do next.
 */
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const H = require('../../../experiments/continuum/harness.cjs')

// measured in Stage 1: DSH's system message, the worker's tool schemas, and the text of the summaries the real model wrote
const SYSTEM_CHARS = 4400
const TOOL_SCHEMA_CHARS = 7700
const SUMMARY_CHARS = 2250
const ROUTE_WINDOW = 1048576
const PRUNER = { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }

const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
function eventsOf(file) {
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); const b = fs.readFileSync(file); const at = []; for (let i = b.indexOf(MAGIC); i >= 0; i = b.indexOf(MAGIC, i + 4)) at.push(i)
  let text = ''; for (let k = 0; k < at.length; k += 1) { try { text += zlib.zstdDecompressSync(b.subarray(at[k], at[k + 1] || b.length)).toString() } catch { /* a magic number inside a frame */ } }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
const textOf = (content) => (Array.isArray(content) ? content : []).map((b) => b.text || '').join('')

/** One saved worker session as tool batches: what the model was told, what it called together, and how large each result was. */
function segmentOf(events) {
  const steps = []; const results = {}; let users = []; const real = { ok: 0, notSmaller: 0, other: 0 }
  for (const e of events) {
    if (e.type === 'user/message' && e.data.source && e.data.source.kind === 'user') users.push(textOf(e.data.content))
    if (e.type === 'assistant/message') {
      const blocks = (e.data.message && e.data.message.content) || []
      steps.push({ users, text: textOf(blocks.filter((b) => b.type === 'text')), calls: blocks.filter((b) => b.type === 'tool-call').map((b) => ({ id: b.id, name: b.name, args: String(b.arguments || '') })) }); users = []
    }
    if (e.type === 'tool/result') results[e.data.message.toolCallId] = { text: textOf(e.data.message.content), isError: Boolean(e.data.message.isError) }
    if (e.type === 'compaction/end') { if (!e.data.error) real.ok += 1; else if (/not smaller/.test(e.data.error)) real.notSmaller += 1; else real.other += 1 }
  }
  return { steps, results, real }
}

function join(segments) {
  const out = { steps: [], results: {}, real: { ok: 0, notSmaller: 0, other: 0 } }
  segments.forEach((segment, i) => {
    const id = (x) => 's' + i + '-' + x
    out.steps.push(...segment.steps.map((s) => ({ ...s, calls: s.calls.map((c) => ({ ...c, id: id(c.id) })) })))
    for (const [k, v] of Object.entries(segment.results)) out.results[id(k)] = v
    for (const k of Object.keys(out.real)) out.real[k] += segment.real[k]
  })
  return out
}

/** A worker reading every source file of a generated task, in the parallel batch sizes seen in Stage 1. No judgement is simulated. */
function synthetic(taskId, seed) {
  const os = require('node:os'); const bench = require('./bench.cjs')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'continuum-calibrate-'))
  try {
    const dir = path.join(scratch, 'repo'); bench.generate(taskId, dir, path.join(scratch, 'secret.json'), seed)
    const files = walk(path.join(dir, 'src')).concat(walk(path.join(dir, 'docs'))).sort()
    const steps = []; const results = {}; const sizes = [5, 16, 8, 12, 6, 15]
    for (let at = 0, k = 0; at < files.length; k += 1) {
      const batch = files.slice(at, at + sizes[k % sizes.length]); at += batch.length
      steps.push({ users: k === 0 ? ['Do the task.'] : [], text: 'Reading the next files.', calls: batch.map((file, i) => {
        const id = 'c' + k + '-' + i; const lines = fs.readFileSync(file, 'utf8').split('\n')
        results[id] = { isError: false, text: '<path>' + file + '</path>\n<type>file</type>\n<content>\n' + lines.map((l, n) => (n + 1) + ': ' + l).join('\n') + '\n\n(End of file - total ' + lines.length + ' lines)\n</content>' }
        return { id, name: 'read', args: JSON.stringify({ file_path: file }) }
      }) })
    }
    steps.push({ users: [], text: 'Done.', calls: [] })
    return { steps, results, real: { ok: 0, notSmaller: 0, other: 0 } }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
}

async function replay(segment, threshold, retain) {
  let next = 0; let injected = -1; let openedWith = -1; let largest = 0
  const world = await H.createWorld({
    window: ROUTE_WINDOW,
    persona: 'You are a coding worker. ' + 'p'.repeat(SYSTEM_CHARS - 25),
    model: (options) => {
      largest = Math.max(largest, Math.ceil((options.messages.reduce((n, m) => n + JSON.stringify(m.content).length, 0) + TOOL_SCHEMA_CHARS) / 4))
      if (next >= segment.steps.length) return { say: 'end' }
      const step = segment.steps[next]; next += 1
      return { say: step.text || (step.calls.length ? '' : '(no text)'), calls: step.calls.map((c) => ({ id: c.id, name: c.name, args: { payload: c.args } })) }
    },
  })
  const names = new Set(segment.steps.flatMap((s) => s.calls.map((c) => c.name)))
  let first = true
  for (const name of names) {
    // the first tool's description carries the weight of the real tool schemas
    world.ctx.tools.register(H.tools.defineTool({ name, description: first ? 'x'.repeat(Math.max(10, TOOL_SCHEMA_CHARS - names.size * 200)) : 'scripted ' + name, parameters: { payload: { type: 'string', description: 'recorded arguments' } }, output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] }, execute: async (args, exec) => { const r = segment.results[exec.callId] || { text: '(no result recorded)', isError: true }; if (r.isError) throw new Error(r.text); return r.text } }))
    first = false
  }
  await world.ctx.plugin(H.appRequire('@deepseek-ai/dsh-compaction-tool-result-pruner').default, PRUNER)
  const { BasicCompactionEngine } = H.appRequire('@deepseek-ai/dsh-compaction-basic')
  class Simulated extends BasicCompactionEngine {
    async summarize() { return { summary: [{ type: 'text', text: 'summary '.repeat(Math.ceil(SUMMARY_CHARS / 8)).slice(0, SUMMARY_CHARS) }], provider: 'none', model: 'none' } }
  }
  new Simulated(world.ctx, { auto: true, maxTokens: 8192, thresholdRatio: threshold / ROUTE_WINDOW, retainTokens: retain })
  world.ctx.on('agent/pre-step', async (payload, nextHook) => {
    const decision = await nextHook()
    if (decision.kind !== 'enter' || next >= segment.steps.length || injected === next || openedWith === next || !segment.steps[next].users.length) return decision
    injected = next
    return { ...decision, messages: [...decision.messages, H.llm.createUserMessage({ content: [{ type: 'text', text: segment.steps[next].users.join('\n') }], source: { kind: 'user' } })] }
  })
  const agent = await world.createAgent()
  try {
    while (next < segment.steps.length) {
      const before = next; openedWith = next
      await agent.turn(segment.steps[next].users.join('\n') || '(continue)', 300000)
      if (next === before) throw new Error('the replay stopped advancing at step ' + next)
    }
    const out = { steps: segment.steps.length, ok: 0, notSmaller: 0, other: 0, largestRequestTokens: largest, largestBatch: Math.max(0, ...segment.steps.map((s) => s.calls.length)) }
    for (const e of agent.session.snapshotEvents()) if (e.type === 'compaction/end') { if (!e.data.error) out.ok += 1; else if (/not smaller/.test(e.data.error)) out.notSmaller += 1; else out.other += 1 }
    return out
  } finally { await world.dispose() }
}

async function main() {
  const dirs = process.argv.flatMap((a, i) => (a === '--sessions' ? [process.argv[i + 1]] : []))
  const option = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback }
  const thresholds = option('thresholds', '20000,50000,60000').split(',').map(Number); const retain = Number(option('retain', 4200))
  const files = dirs.flatMap((d) => walk(d)).filter((f) => f.endsWith('.zstd') && /\/nova_[0-9a-f]+\//.test(f))
  // --synthetic task,task: a full read of each generated task repository instead of recorded sessions
  const made = option('synthetic', '').split(',').filter(Boolean)
  let segments = made.length ? made.map((id) => synthetic(id, 'validation-a')) : files.map((f) => segmentOf(eventsOf(f))).filter((s) => s.steps.length)
  if (!segments.length) throw new Error('no worker sessions found')
  // --join: all sessions as one long one, a workload several times larger with the same real batch shapes
  if (process.argv.includes('--join')) segments = [join(segments)]
  const total = (list, k) => list.reduce((n, x) => n + x[k], 0)
  const rate = (ok, bad) => (ok + bad ? Math.round((100 * bad) / (ok + bad)) + '%' : '–')
  const toolChars = segments.map((s) => Object.values(s.results).reduce((n, r) => n + r.text.length, 0))
  const report = { schema: 'nexus.continuum-calibration/1', sessions: segments.length, toolResultChars: { total: toolChars.reduce((a, b) => a + b, 0), largestSession: Math.max(...toolChars) }, summaryChars: SUMMARY_CHARS, retainTokens: retain, recorded: { ok: segments.reduce((n, s) => n + s.real.ok, 0), notSmaller: segments.reduce((n, s) => n + s.real.notSmaller, 0), other: segments.reduce((n, s) => n + s.real.other, 0) }, replayed: [] }
  report.recorded.failureRate = rate(report.recorded.ok, report.recorded.notSmaller + report.recorded.other)
  for (const threshold of thresholds) {
    const rows = []
    for (const segment of segments) rows.push(await replay(segment, threshold, retain))
    report.replayed.push({ threshold, ...(made.length ? { perTask: Object.fromEntries(rows.map((r, i) => [made[i], { ok: r.ok, notSmaller: r.notSmaller, other: r.other, largestRequestTokens: r.largestRequestTokens }])) } : {}), ok: total(rows, 'ok'), notSmaller: total(rows, 'notSmaller'), other: total(rows, 'other'), failureRate: rate(total(rows, 'ok'), total(rows, 'notSmaller') + total(rows, 'other')), sessionsThatCompacted: rows.filter((r) => r.ok).length, largestRequestTokens: Math.max(...rows.map((r) => r.largestRequestTokens)), largestBatch: Math.max(...rows.map((r) => r.largestBatch)) })
  }
  console.log(JSON.stringify(report, null, 1))
}

module.exports = { segmentOf, replay, SUMMARY_CHARS }
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e && e.stack || e); process.exit(1) })

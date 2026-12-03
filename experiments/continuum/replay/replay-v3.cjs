'use strict'
/**
 * Offline qualification of Nexus Continuum V3: the same recorded long sessions through the REAL pinned DSH loop, compaction engine and
 * pruner, with the PRODUCT modules (config/nexus/nova-continuum.cjs and the two preset plugins). Measured at the provider-adapter boundary.
 *
 *   NEXUS_RUNTIME_ROOT=<install> node replay-v3.cjs --segments <dir> --arm A|B|C|D|D-records|E --threshold <tokens> --recovery silent|oracle --out <file>
 *
 *   A  native DSH after Phase 0 (DSH defaults: the route's 1,048,576-token window, so no compaction on these sessions)
 *   B  native DSH with tuned compaction
 *   C  B + Continuum explicit recall and pruner protection only (the recall-only mode)
 *   D  B + the full hybrid (continuation record after compaction, B and C recovery, edit guard in observe mode)
 *   D-records  D without automatic B/C recovery
 *   E  B + DSH's own recovery tools (session_event_search, session_event_read), single session
 *
 * What cannot be replayed: behaviour. The model is the recording. With --recovery oracle it is assumed to notice every missing line and to
 * fetch it first with whatever its arm offers, knowing what it needs (the best case for EVERY arm). The workspace does not exist, so file
 * freshness is what the recorded operations imply. The compaction summary is simulated: 2,000 tokens keeping no needed line.
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const H = require('../harness.cjs')
const P = require('../../../config/nexus/continuum-pages.cjs')
const R = require('../../../config/nexus/continuum-records.cjs')
const { createNovaContinuum } = require('../../../config/nexus/nova-continuum.cjs')
const plane = require('../../../config/Nova-ContinuumPlane.cjs')
const prunerGuard = require('../../../config/Nova-ContinuumPrunerGuard.cjs')

const ARGS = ['file_path', 'path', 'command', 'pattern', 'offset', 'limit', 'old_string', 'new_string', 'content', 'payload']
const ARMS = {
  A: {},
  B: { compaction: true },
  C: { compaction: true, continuum: { protect: false, checkpoint: false, toolRecovery: false, controllerRecovery: false, editGuard: false } },
  D: { compaction: true, continuum: { editGuard: 'observe' } },
  'D-records': { compaction: true, continuum: { editGuard: 'observe', toolRecovery: false, controllerRecovery: false } },
  E: { compaction: true, dshQuery: true },
  // ablation: C without the pruner guard, to see how much of the difference to E is the guard
  'C-noguard': { compaction: true, noGuard: true, continuum: { protect: false, checkpoint: false, toolRecovery: false, controllerRecovery: false, editGuard: false } },
}
const CACHE_RATIOS = [0.02, 0.1, 0.25, 0.5]
const USEFUL_WITHIN = 20
const SUMMARY_TOKENS = 2000
const option = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback }
const serialized = new WeakMap(); const wireOf = (m) => { let s = serialized.get(m); if (s === undefined) { s = JSON.stringify([m.role, m.content, m.toolCallId || null]); serialized.set(m, s) } return s }
const bodies = new WeakMap(); const contentOf = (m) => { let s = bodies.get(m); if (s === undefined) { s = H.textOf(m); bodies.set(m, s) } return s }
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

/** The workspace as the recording implies it: a file's version moves when a recorded edit, write or file-changing command names it. */
function recordedWorkspace() {
  const versions = new Map()
  const bump = (file) => versions.set(file, (versions.get(file) || 0) + 1)
  return {
    resolve: (root, file) => (typeof file === 'string' && file ? file : null),
    token: (file) => 'v' + (versions.get(file) || 0),
    lines: () => null,
    ran(name, args, failed) {
      if (failed) return
      if (name === 'edit' || name === 'write') bump(args.file_path || args.path)
      if (name === 'bash' && /(^|[;&|]\s*)(sed\s+-i|perl\s+-[a-z]*i|mv|cp|rm|tee|truncate|patch|git\s+(checkout|restore|reset|apply|stash|merge|rebase|pull|revert))\b|(^|[^2&>])>{1,2}(?!&)|open\([^)]*,\s*['"][wax]|writeFile/.test(String(args.command || ''))) for (const f of P.filesNamed(args.command || '', 12)) bump(f)
    },
  }
}

async function replaySegment(segment, armName, threshold, recovery, totals) {
  const arm = ARMS[armName]; const steps = segment.steps
  let next = 0; let previous = null; let serial = 0; let injected = -1; let openedWith = -1; let session = null
  const stage = new Map(); const counted = new Set(); const recovered = []
  const index = P.createIndex(); let folded = 0
  const workspace = recordedWorkspace()
  const journal = []
  const continuum = arm.continuum ? createNovaContinuum({
    config: arm.continuum, workspace,
    records: { view: () => ({ state: 'executing', request: {}, attempts: [{ attemptId: 'a' }], currentAttemptId: 'a', evidence: journal, effects: [], verifications: [] }), anchor: ({ payload }) => journal.push({ trusted: true, kind: 'continuum-pages', payload }) },
    log: (e) => { if (e.event === 'continuum-recovered') recovered.push({ page: e.page, at: next }) },
  }) : null
  const account = (messages, output, extra = false) => {
    const chars = messages.reduce((n, m) => n + wireOf(m).length, 0)
    totals.requests += 1; totals.logical += P.tokensOf(chars); totals.cached += P.tokensOf(previous ? sharedPrefix(previous, messages) : 0); totals.output += output
    if (extra) totals.recoveryInputTokens += P.tokensOf(chars)
    totals.largestRequest = Math.max(totals.largestRequest, P.tokensOf(chars)); previous = messages
  }
  // EVIDENCE only: never the model's own messages (a recovery call can carry its query) nor a search reply (it echoes the query)
  const isEvidence = (m) => m.role !== 'assistant' && !contentOf(m).startsWith('[continuum search]') && !(m.role === 'tool' && contentOf(m).includes('Event search results ('))
  const asText = new WeakMap()
  // a tool of DSH's returns the original inside JSON: its escaped lines are read back before looking
  const evidenceText = (m) => { let t = asText.get(m); if (t === undefined) { t = contentOf(m); if (t.includes('"toolCallId"') && t.includes('```json')) t = t + '\n' + t.split('\\n').join('\n').split('\\"').join('"').split('\\\\').join('\\'); asText.set(m, t) } return t }
  const absentLines = (messages, lines) => lines.filter((line) => !messages.some((m) => isEvidence(m) && evidenceText(m).includes(line)))
  const missingSources = (messages, needed) => Object.keys(needed).filter((source) => absentLines(messages, needed[source]).length)
  const reproducible = (page) => Boolean(page && page.views && P.sessionFreshness(index, page) === 'current')

  /** One recovery action for a missing source, by what the arm offers; null when it has nothing (left) to try. */
  function recoveryCall(source, lines, messages) {
    const page = index.byCall.get(source); const key = next + ':' + source; const tried = stage.get(key) || 0
    serial += 1
    const id = 'rec-' + serial
    // what a model would search for: one distinctive word of what it needs, not the whole line
    const query = (lines[0].match(/[A-Za-z_][A-Za-z0-9_.\/-]{5,}/g) || []).sort((a, b) => b.length - a.length)[0] || lines[0].slice(0, 40)
    if (!page || tried >= 2) return null
    // a source is read only once the arm has actually shown where it is: listed in a record, or returned by that arm's own search
    const shown = (test) => messages.some((m) => test(contentOf(m), m))
    if (continuum) {
      const listed = shown((t) => t.startsWith(P.RECORD_MARK) && new RegExp('\\b' + page.id + ' ').test(t))
      if (tried === 1) { if (!shown((t) => t.startsWith('[continuum search]') && t.includes('\n' + page.id + ' '))) return null; totals.searchHits += 1 }
      if (listed || tried === 1) { stage.set(key, 2); return { id, name: 'recall', args: { page: page.id } } }
      stage.set(key, 1); totals.searches += 1; return { id, name: 'recall', args: { pattern: query } }
    }
    if (arm.dshQuery) {
      if (tried === 1) { if (!shown((t, m) => m.role === 'tool' && t.includes('Event search results') && new RegExp('\\bseq ' + page.seq + ' \\|').test(t))) return null; totals.searchHits += 1; stage.set(key, 2); return { id, name: 'session_event_read', args: { sessionId: session.id, seq: page.seq } } }
      stage.set(key, 1); totals.searches += 1; return { id, name: 'session_event_search', args: { sessionId: session.id, query } }
    }
    // plain compaction: only what can be produced again by reading it again
    if (tried || !reproducible(page)) return null
    stage.set(key, 2); return { id, name: 'reread', args: { payload: source } }
  }

  const world = await H.createWorld({
    window: arm.compaction ? Math.ceil(threshold / 0.8) : 1048576,
    model: (options) => {
      const messages = options.messages
      const events = session.snapshotEvents(); P.ingest(index, events.slice(folded)); folded = events.length
      if (next >= steps.length) { account(messages, 1); return { say: 'end' } }
      const needed = segment.deps[next]
      const missing = missingSources(messages, needed)
      if (index.compactions > 0) {
        totals.requestsAfterCompaction += 1
        const users = messages.filter((m) => m.role === 'user').map(contentOf)
        const holds = (i) => i && users.some((t) => t.includes(i.text))
        if (holds(index.instructions[0])) totals.briefRetained += 1
        // the sentences of the first instruction that the V3.1 wording rule calls constraints: how many are still before the model. The
        // rule is Continuum's own, so for arm D this shows that restoring works, not that the rule picks the right sentences.
        for (const unit of index.instructions[0] ? R.constraintsIn(index.instructions[0].text).units : []) { totals.constraintChecks += 1; if (users.some((t) => t.includes(unit))) totals.constraintsHeld += 1 }
        if (holds(index.instructions[index.instructions.length - 1])) totals.currentGuidanceRetained += 1
      }
      if (!counted.has(next)) {
        counted.add(next)
        const sources = Object.keys(needed)
        if (sources.length) { totals.dependencySteps += 1; totals.dependencies += sources.length; totals.missed += missing.length }
        for (const s of missing) { if (reproducible(index.byCall.get(s))) totals.missedReproducible += 1; else totals.missedNotReproducible += 1; stage.set('needed:' + next + ':' + s, true) }
      }
      if (recovery === 'oracle') {
        const calls = missing.map((s) => recoveryCall(s, absentLines(messages, needed[s]), messages)).filter(Boolean)
        if (calls.length) { account(messages, calls.reduce((n, c) => n + P.tokensOf(JSON.stringify(c).length), 0), true); totals.recoveryRequests += 1; totals.recoveryCalls += calls.length; return { calls } }
        // what the arm could not bring back exactly, of what was missing when the step first came up
        for (const s of Object.keys(needed)) if (stage.has('needed:' + next + ':' + s)) { if (missing.includes(s)) totals.notRecovered += 1; else totals.recoveredExact += 1 }
      }
      const step = steps[next]; next += 1
      account(messages, P.tokensOf(step.text.length + step.calls.reduce((n, c) => n + JSON.stringify(c.args).length, 0)))
      return { say: step.text || (step.calls.length ? '' : '(no text)'), calls: step.calls }
    },
  })
  const answer = (callId) => segment.results[callId] || { text: '(no result recorded)', isError: true }
  const names = new Set(steps.flatMap((s) => s.calls.map((c) => c.name)))
  names.delete('recall')
  for (const name of names) H.scriptedTool(world.ctx, name, ARGS, (callId, args) => { const r = answer(callId); workspace.ran(name, args, r.isError); return r })
  H.scriptedTool(world.ctx, 'reread', ['payload'], (callId, args) => ({ text: answer(args.payload).text }))
  if (arm.compaction) {
    await world.ctx.plugin(H.appRequire('@deepseek-ai/dsh-compaction-tool-result-pruner').default, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
    const { BasicCompactionEngine } = H.appRequire('@deepseek-ai/dsh-compaction-basic')
    class Measured extends BasicCompactionEngine {
      async summarize(input) {
        const chars = input.messages.reduce((n, m) => n + wireOf(m).length, 0)
        totals.compactions += 1; totals.requests += 1; totals.logical += P.tokensOf(chars); totals.cached += P.tokensOf(previous ? sharedPrefix(previous, input.messages) : 0); totals.output += SUMMARY_TOKENS
        return { summary: [{ type: 'text', text: 'summary '.repeat(SUMMARY_TOKENS / 2) }], provider: 'none', model: 'none' }
      }
    }
    new Measured(world.ctx, { auto: true, headroomTokens: 1000, maxTokens: SUMMARY_TOKENS })
  }
  const scratch = []
  if (arm.dshQuery) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-sq-')); scratch.push(dir)
    const engine = H.appRequire('@deepseek-ai/dsh-session-query-sqlite'); const tool = H.appRequire('@deepseek-ai/dsh-tool-session-query')
    await world.ctx.plugin(engine.default || engine, { path: path.join(dir, 'index.sqlite') }); await world.ctx.plugin(tool.default || tool, {})
  }
  if (continuum) {
    await world.ctx.plugin({ name: plane.name, inject: plane.inject, apply: plane.apply }, { defineTool: H.tools.defineTool })
    if (!arm.noGuard) await world.ctx.plugin({ name: prunerGuard.name, inject: prunerGuard.inject, apply: prunerGuard.apply })
    continuum.attach(world.ctx, { createUserMessage: H.llm.createUserMessage })
    // in Nova the adapter's tool gate asks the edit guard; here it is asked the same way, observing only
    if (arm.continuum.editGuard === 'observe') world.ctx.on('tools/pre-execute', (exec, nextHook) => { continuum.editVerdict(exec.agent.session, exec.name, exec.args !== undefined ? exec.args : exec.arguments); return nextHook() }, { prepend: true })
  }
  world.ctx.on('agent/pre-step', async (payload, nextHook) => {
    const decision = await nextHook()
    if (decision.kind !== 'enter' || next >= steps.length || injected === next || openedWith === next || !steps[next].users.length) return decision
    injected = next
    return { ...decision, messages: [...decision.messages, H.llm.createUserMessage({ content: [{ type: 'text', text: steps[next].users.join('\n') }], source: { kind: 'user' } })] }
  })
  const a = await world.createAgent()
  session = a.session
  if (continuum) continuum.bind({ sessionId: session.id, taskId: 'replay', attemptId: 'a', workspaceRoot: '/replay' })
  try {
    while (next < steps.length) {
      const before = next; openedWith = next
      await a.turn(steps[next].users.join('\n') || '(continue)', 900000)
      if (next === before) throw new Error('the replay stopped advancing at step ' + next)
    }
    // every original tool result is still in DSH's log, and (for Continuum) recall returns it byte for byte
    const originals = new Map()
    for (const event of session.snapshotEvents()) if (event.type === 'tool/result') { const m = event.data.message; if (!originals.has(m.toolCallId)) originals.set(m.toolCallId, { text: H.textOf(m), seq: event.seq }) }
    let sampled = 0
    for (const step of steps) for (const call of step.calls) {
      totals.results += 1
      const logged = originals.get(call.id)
      if (logged && logged.text.includes(answer(call.id).text)) totals.resultsPreserved += 1
      if (continuum && logged && totals.results % 25 === 0 && sampled < 40 && logged.text.length < 20000) {
        sampled += 1; totals.recallSampled += 1
        const reply = continuum.recall(session, { page: 'p' + logged.seq })
        if (reply.slice(reply.indexOf('\n') + 1) === logged.text) totals.recallSampledExact += 1
        else if (process.env.WHY) console.error('WHY ' + JSON.stringify({ head: reply.slice(0, 200).replace(/[a-z]/g, 'x'), replyChars: reply.length, originalChars: logged.text.length, startsOk: reply.slice(reply.indexOf('\n') + 1, reply.indexOf('\n') + 40) === logged.text.slice(0, 39), headerLines: reply.slice(0, reply.indexOf('\n')).length }))
      }
    }
    if (continuum) {
      const m = continuum.metrics()
      for (const key of ['records', 'recordTokens', 'constraintsRestored', 'checkpoints', 'anchored', 'recovered', 'recoveredTokens', 'recoveryWithheld', 'recalls', 'recallTokens', 'integrityFailures', 'editsWouldDeny', 'errors']) totals['continuum_' + key] = (totals['continuum_' + key] || 0) + m[key]
      for (const r of recovered) { totals.recoveriesJudged += 1; const page = P.pageById(index, r.page); if (page && segment.deps.slice(r.at, r.at + USEFUL_WITHIN).some((d) => d[page.callId])) totals.recoveriesUsed += 1 }
    }
    totals.briefChars = index.instructions[0] ? index.instructions[0].text.length : 0
    totals.edits += steps.reduce((n, s) => n + s.calls.filter((c) => c.name === 'edit' || c.name === 'write').length, 0)
  } finally { await world.dispose(); for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true }) }
}

async function main() {
  const dir = option('segments'); const armName = option('arm'); const threshold = Number(option('threshold', 50000)); const recovery = option('recovery', 'silent'); const out = option('out')
  if (!dir || !ARMS[armName] || !out) throw new Error('usage: --segments <dir> --arm ' + Object.keys(ARMS).join('|') + ' --threshold N --recovery silent|oracle --out <file>')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().slice(0, Number(option('limit', Infinity)))
  const fresh = () => Object.fromEntries(['segments', 'requests', 'logical', 'cached', 'output', 'largestRequest', 'compactions', 'dependencySteps', 'dependencies', 'missed', 'missedReproducible', 'missedNotReproducible', 'recoveryRequests', 'recoveryCalls', 'recoveryInputTokens', 'searches', 'searchHits', 'briefChars', 'recoveredExact', 'notRecovered', 'requestsAfterCompaction', 'briefRetained', 'constraintChecks', 'constraintsHeld', 'currentGuidanceRetained', 'results', 'resultsPreserved', 'recallSampled', 'recallSampledExact', 'recoveriesJudged', 'recoveriesUsed', 'edits'].map((k) => [k, 0]))
  const per = []; const failures = []; const started = Date.now()
  for (const file of files) {
    const segment = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    const totals = fresh(); const t0 = Date.now()
    try { await replaySegment(segment, armName, threshold, recovery, totals); totals.segments = 1; totals.milliseconds = Date.now() - t0; per.push(totals) } catch (error) { failures.push({ file, error: String(error && error.message).slice(0, 300) }) }
  }
  const sum = fresh()
  for (const s of per) for (const [k, v] of Object.entries(s)) sum[k] = k === 'largestRequest' ? Math.max(sum[k] || 0, v) : (sum[k] || 0) + v
  const cost = Object.fromEntries(CACHE_RATIOS.map((c) => ['cachedAt' + c, Math.round(sum.logical - sum.cached + c * sum.cached)]))
  fs.writeFileSync(out, JSON.stringify({ schema: 'nexus.continuum-v3-replay/1', arm: armName, threshold: armName === 'A' ? null : threshold, recovery, seconds: Math.round((Date.now() - started) / 1000), totals: sum, hypotheticalInputCost: cost, failures, perSegment: per }, null, 1) + '\n')
  console.log(armName, threshold, recovery, 'segments', sum.segments, 'failed', failures.length, 'req', sum.requests, 'logical', sum.logical, 'missed', sum.missed + '/' + sum.dependencies, 'exact', sum.recoveredExact, 'not', sum.notRecovered, 'brief', sum.briefRetained + '/' + sum.requestsAfterCompaction, 's', Math.round((Date.now() - started) / 1000))
  if (failures.length) console.log(JSON.stringify(failures.slice(0, 3)))
}
main().then(() => process.exit(0), (e) => { console.error(e && e.stack || e); process.exit(1) })

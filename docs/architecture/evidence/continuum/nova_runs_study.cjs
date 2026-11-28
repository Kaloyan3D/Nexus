'use strict'
/**
 * AGGREGATE statistics over DSH session logs recorded earlier by real-provider Nexus runs. Scripted and intercepted sessions are excluded by
 * their fixed token counts. No text from a session is printed or stored.
 *
 *   node docs/architecture/evidence/continuum/nova_runs_study.cjs <directory holding session logs> [...]
 */
const fs = require('node:fs'); const path = require('node:path'); const zlib = require('node:zlib')
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function events(file) {
  const b = fs.readFileSync(file); const at = []; for (let i = b.indexOf(MAGIC); i >= 0; i = b.indexOf(MAGIC, i + 4)) at.push(i)
  let t = ''; for (let k = 0; k < at.length; k += 1) { try { t += zlib.zstdDecompressSync(b.subarray(at[k], at[k + 1] || b.length)).toString() } catch { /* a magic number inside a frame */ } }
  return t.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
const textOf = (c) => (Array.isArray(c) ? c.map((x) => x.text || x.arguments || '').join('\n') : '')
const sessions = []
const seen = new Set()
for (const dir of process.argv.slice(2)) {
  for (const file of walk(dir).filter((f) => f.endsWith('.zstd'))) {
    const ev = events(file); const id = path.basename(path.dirname(file)); if (seen.has(id)) continue; seen.add(id)
    const replies = ev.filter((e) => e.type === 'assistant/message' && e.data && e.data.usage)
    const usage = replies.map((e) => e.data.usage)
    // scripted doubles report 5 input tokens and the interceptors a constant 120; a real request carries a system prompt and tools
    if (!usage.length || !usage.some((u) => (u.inputTokens || 0) + (u.cacheReadTokens || 0) > 1000)) continue
    const preset = ev.find((e) => e.type === 'agent-preset/selected')
    const model = (replies[0].data.message && replies[0].data.message.source && replies[0].data.message.source.model) || '?'
    const results = ev.filter((e) => e.type === 'tool/result').map((e) => textOf(e.data.message && e.data.message.content))
    const calls = ev.filter((e) => e.type === 'tool/call')
    const callChars = replies.reduce((n, e) => n + ((e.data.message.content || []).filter((b) => b.type === 'tool-call').reduce((m, b) => m + String(b.arguments || '').length, 0)), 0)
    const dup = results.filter((t, i) => t.length > 240 && results.indexOf(t) !== i).reduce((n, t) => n + t.length, 0)
    const sum = (k) => usage.reduce((n, u) => n + (u[k] || 0), 0)
    sessions.push({
      worker: /^nova_/.test(id), preset: preset ? preset.data.agentPreset : null, model, requests: usage.length,
      uncached: sum('inputTokens'), cacheRead: sum('cacheReadTokens'), cacheWrite: sum('cacheWriteTokens'), output: sum('outputTokens'),
      perRequestInput: usage.map((u) => (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0)),
      cacheReadByStep: usage.map((u) => u.cacheReadTokens || 0),
      toolResults: results.length, resultChars: results.reduce((n, t) => n + t.length, 0), largestResultChars: Math.max(0, ...results.map((t) => t.length)),
      resultsOver8k: results.filter((t) => t.length > 8192).length, duplicateResultChars: dup, callArgumentChars: callChars, toolCalls: calls.length,
      compactions: ev.filter((e) => /^compaction\//.test(e.type)).length,
    })
  }
}
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0 }
const total = (f) => sessions.reduce((n, s) => n + f(s), 0)
const group = (label, list) => {
  if (!list.length) return { label, sessions: 0 }
  const t = (f) => list.reduce((n, s) => n + f(s), 0)
  const input = t((s) => s.uncached + s.cacheRead + s.cacheWrite)
  const later = list.flatMap((s) => s.cacheReadByStep.slice(1).map((c, i) => ({ c, input: s.perRequestInput[i + 1] })))
  return {
    label, sessions: list.length, requests: t((s) => s.requests), medianRequestsPerSession: med(list.map((s) => s.requests)), maxRequestsPerSession: Math.max(...list.map((s) => s.requests)),
    inputTokens: input, cacheReadShareOfInputPercent: Math.round((1000 * t((s) => s.cacheRead)) / input) / 10,
    requestsAfterTheFirstWithAnyCacheHitPercent: later.length ? Math.round((1000 * later.filter((x) => x.c > 0).length) / later.length) / 10 : null,
    medianFirstRequestInputTokens: med(list.map((s) => s.perRequestInput[0])), medianLargestRequestInputTokens: med(list.map((s) => Math.max(...s.perRequestInput))), largestRequestInputTokens: Math.max(...list.flatMap((s) => s.perRequestInput)),
    toolResultTokensTotalEstimate: Math.round(t((s) => s.resultChars) / 4), toolCallArgumentTokensEstimate: Math.round(t((s) => s.callArgumentChars) / 4),
    sessionsWithAResultOver8kChars: list.filter((s) => s.resultsOver8k > 0).length, largestResultChars: Math.max(...list.map((s) => s.largestResultChars)),
    identicalRepeatShareOfResultCharsPercent: Math.round((1000 * t((s) => s.duplicateResultChars)) / Math.max(1, t((s) => s.resultChars))) / 10,
    sessionsWithCompaction: list.filter((s) => s.compactions > 0).length,
  }
}
const models = {}; for (const s of sessions) models[s.model] = (models[s.model] || 0) + 1
const out = { realSessions: sessions.length, models, all: group('all real-provider sessions', sessions), novaWorkers: group('Nova worker sessions', sessions.filter((s) => s.worker)), longer: group('sessions with 10 or more requests', sessions.filter((s) => s.requests >= 10)) }
for (const m of Object.keys(models)) out['model ' + m] = group(m, sessions.filter((s) => s.model === m))
fs.writeFileSync(path.join(__dirname, 'nova-runs-study.json'), JSON.stringify(out, null, 2) + '\n')
console.log(JSON.stringify(out, null, 1))

// ── the fixed prefix every request carries: system prompt and tool schemas, and which offered tools Nova's own gate can ever allow ──
const allowed = (() => { const src = fs.readFileSync(path.join(__dirname, '../../../../config/nexus/nova-simple.cjs'), 'utf8'); const m = /const FILE_TOOLS = new Set\(\[([^\]]+)\]\)/.exec(src); return new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).concat(['bash'])) })()
const prefixes = []; const called = {}
const done = new Set()
for (const dir of process.argv.slice(2)) {
  for (const file of walk(dir).filter((f) => f.endsWith('.zstd'))) {
    const id = path.basename(path.dirname(file)); if (done.has(id) || !/^nova_/.test(id)) continue; done.add(id)
    const ev = events(file)
    if (!ev.some((e) => e.type === 'assistant/message' && e.data.usage && (e.data.usage.inputTokens || 0) + (e.data.usage.cacheReadTokens || 0) > 1000)) continue
    for (const e of ev.filter((x) => x.type === 'tool/call')) { const name = e.data.name || (e.data.call && e.data.call.name); if (name) called[name] = (called[name] || 0) + 1 }
    const header = ev.map((e) => e.data && (e.data.header || e.data)).find((h) => h && Array.isArray(h.tools) && h.tools.length && h.tools[0].parameters)
    const system = ev.find((e) => e.type === 'system/message'); const first = ev.find((e) => e.type === 'assistant/message' && e.data.usage)
    if (!header || !system || !first) continue
    const size = (t) => JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length
    const preset = header.tools.some((t) => t.name === 'muse_update_reasoning_state') ? 'earlier setup (offered the Muse reasoning tool)' : 'without the Muse reasoning tool'
    prefixes.push({ preset, names: header.tools.map((t) => t.name), calls: ev.filter((x) => x.type === 'tool/call').map((x) => x.data.name || (x.data.call && x.data.call.name)), requests: ev.filter((x) => x.type === 'assistant/message' && x.data.usage).length, inputTotal: ev.filter((x) => x.type === 'assistant/message' && x.data.usage).reduce((n, x) => n + (x.data.usage.inputTokens || 0) + (x.data.usage.cacheReadTokens || 0) + (x.data.usage.cacheWriteTokens || 0), 0), tools: header.tools.length, toolChars: header.tools.reduce((n, t) => n + size(t), 0), refusedTools: header.tools.filter((t) => !allowed.has(t.name)).length, refusedToolChars: header.tools.filter((t) => !allowed.has(t.name)).reduce((n, t) => n + size(t), 0), systemChars: textOf(system.data.message.content).length, firstInput: (first.data.usage.inputTokens || 0) + (first.data.usage.cacheReadTokens || 0) + (first.data.usage.cacheWriteTokens || 0) })
  }
}
const prefix = {
  sessionsMeasured: prefixes.length, medianToolsOffered: med(prefixes.map((p) => p.tools)), medianToolsNovaWouldAlwaysRefuse: med(prefixes.map((p) => p.refusedTools)),
  medianToolSchemaTokensEstimate: Math.round(med(prefixes.map((p) => p.toolChars)) / 4), medianRefusedToolSchemaTokensEstimate: Math.round(med(prefixes.map((p) => p.refusedToolChars)) / 4),
  medianSystemPromptTokensEstimate: Math.round(med(prefixes.map((p) => p.systemChars)) / 4), medianFirstRequestInputTokensMeasured: med(prefixes.map((p) => p.firstInput)),
  toolCallsByName: Object.fromEntries(Object.entries(called).sort((a, b) => b[1] - a[1])),
  firstRequestSizeTimesRequestsAsShareOfAllInputPercent: Math.round((1000 * sessions.filter((s) => s.worker).reduce((n, s) => n + s.perRequestInput[0] * s.requests, 0)) / sessions.filter((s) => s.worker).reduce((n, s) => n + s.perRequestInput.reduce((a, b) => a + b, 0), 0)) / 10,
}
out.fixedPrefix = prefix
out.fixedPrefixByPreset = Object.fromEntries([...new Set(prefixes.map((p) => p.preset))].map((name) => {
  const list = prefixes.filter((p) => p.preset === name); const input = list.reduce((n, p) => n + p.inputTotal, 0)
  const refusedTimesRequests = list.reduce((n, p) => n + Math.round(p.refusedToolChars / 4) * p.requests, 0)
  return [name, { sessions: list.length, toolsOfferedMedian: med(list.map((p) => p.tools)), offered: [...new Set(list.flatMap((p) => p.names))].sort(), calledNames: [...new Set(list.flatMap((p) => p.calls))].sort(),
    refusedSchemaTokensMedian: Math.round(med(list.map((p) => p.refusedToolChars)) / 4), firstRequestInputMedian: med(list.map((p) => p.firstInput)), inputTokens: input, refusedSchemasAsShareOfAllInputPercentEstimate: Math.round((1000 * refusedTimesRequests) / input) / 10 }]
}))
console.log('BY PRESET ' + JSON.stringify(out.fixedPrefixByPreset, null, 1))
fs.writeFileSync(path.join(__dirname, 'nova-runs-study.json'), JSON.stringify(out, null, 2) + '\n')
console.log('FIXED PREFIX ' + JSON.stringify(prefix, null, 1))

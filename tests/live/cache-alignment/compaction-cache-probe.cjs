'use strict'
/**
 * Why do DSH compaction requests miss the provider cache on the OpenCode Go route?
 *
 * The real pinned DSH agent loop, session, compaction engine and the real `llm-pi-ai` adapter configured like the OpenCode Go route
 * (api openai-responses, reasoning model, developer role), pointed at a fake local Responses server that records every HTTP body and
 * returns reasoning items with encrypted content, as Muse does. No provider, no credential, no network beyond 127.0.0.1.
 *
 * It reports, for the compaction request and the step request before it, the first position where their `input` arrays differ and every
 * top-level field that differs (reasoning, include, prompt_cache_key, tools, instructions ...).
 *
 *   NEXUS_RUNTIME_ROOT=<install with app/> node compaction-cache-probe.cjs [--out file.json] [--summarizer default|aligned]
 */
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')
const { createRequire } = require('node:module')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
if (!ROOT) throw new Error('set NEXUS_RUNTIME_ROOT to an install that has app/')
const appRequire = createRequire(path.join(ROOT, 'app/package.json'))
const llm = appRequire('@deepseek-ai/dsh-llm')
const tools = appRequire('@deepseek-ai/dsh-tools')
const { Context } = appRequire('@deepseek-ai/cordis')
const sessionPkg = appRequire('@deepseek-ai/dsh-session')

const args = process.argv.slice(2)
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : null
const summarizerMode = args.includes('--summarizer') ? args[args.indexOf('--summarizer') + 1] : 'default'

const fileBody = (label) => Array.from({ length: 160 }, (_, i) => `${label} line ${i}: const value_${label}_${i} = compute(${i}) // owner team-${i % 7}`).join('\n')

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  let seq = 0
  for (const e of events) res.write('event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number: seq++ }) + '\n\n')
  res.end()
}

/** A fake OpenAI Responses endpoint. Steps follow `plan`; a request whose last input says "compaction engine" gets a summary. */
async function fakeResponses(plan) {
  const bodies = []
  let n = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      if (!/\/responses$/.test(req.url)) { res.writeHead(404); return res.end() }
      const body = JSON.parse(raw)
      const headers = { ...req.headers }
      delete headers.authorization
      bodies.push({ raw, body, headers })
      const lastText = JSON.stringify(body.input.at(-1) || {})
      const isCompaction = /compaction engine/.test(lastText)
      const isTitle = !body.tools
      const id = 'resp_' + (++n)
      const rid = 'rs_' + crypto.randomBytes(6).toString('hex')
      const reasoning = { id: rid, type: 'reasoning', summary: [], encrypted_content: crypto.randomBytes(900).toString('base64') }
      const inputTokens = Math.ceil(raw.length / 4)
      const events = [{ type: 'response.created', response: { id, status: 'in_progress' } }]
      let out = 0
      const add = (item) => { events.push({ type: 'response.output_item.added', output_index: out, item: { ...item, ...(item.type === 'function_call' ? { arguments: '' } : {}) } }); events.push({ type: 'response.output_item.done', output_index: out, item }); out += 1 }
      if (!isTitle) add(reasoning)
      let step = null
      if (isCompaction) add({ id: 'msg_' + n, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '## Primary Request and Intent\n- probe task\n## Next Step\n- continue', annotations: [] }] })
      else if (isTitle) add({ id: 'msg_' + n, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Probe', annotations: [] }] })
      else {
        step = plan.shift() || { say: 'done' }
        if (step.say) add({ id: 'msg_' + n, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.say, annotations: [] }] })
        for (const c of step.calls || []) add({ id: 'fc_' + c.id, type: 'function_call', status: 'completed', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) })
      }
      const hasCalls = step && (step.calls || []).length > 0
      events.push({ type: 'response.completed', response: { id, status: 'completed', usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: inputTokens + 50 } } })
      void hasCalls
      sse(res, events)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { bodies, url: 'http://127.0.0.1:' + server.address().port + '/v1', close: () => new Promise((r) => { server.closeAllConnections(); server.close(r) }) }
}

async function main() {
  process.env.PROBE_FAKE_KEY = 'placeholder-not-a-key'
  const plan = []
  for (let i = 1; i <= 8; i += 1) plan.push({ say: i === 1 ? 'Mapping the files first.' : 'NOTE: f' + (i - 1) + ' owner is team-' + (i - 1), calls: [{ id: 'call_r' + i, name: 'read', args: { file_path: 'src/f' + i + '.js' } }] })
  plan.push({ say: 'done' })
  const server = await fakeResponses(plan)
  const ctx = new Context()
  await ctx.plugin(llm.default)
  await ctx.plugin(sessionPkg.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-system-prompt').default, { persona: 'You are a probe worker agent.' })
  await ctx.plugin(tools.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-tool-executor-native'))
  await ctx.plugin(appRequire('@deepseek-ai/dsh-agent').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-token-meter').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  await ctx.plugin(appRequire('@deepseek-ai/dsh-llm-pi-ai'), {
    providers: {
      'opencode-go': {
        displayName: 'probe', apiKeyEnv: 'PROBE_FAKE_KEY', api: 'openai-responses', baseURL: server.url, reasoning: 'xhigh', compat: { supportsDeveloperRole: true },
        models: [{ id: 'muse-spark-1.3-contributor', name: 'Muse (probe)', input: ['text'], contextWindow: 200000, maxTokens: 32768, reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } }],
      },
    },
  })
  const compactionPkg = appRequire('@deepseek-ai/dsh-compaction-basic')
  let Engine = compactionPkg.BasicCompactionEngine
  const engineConfig = { thresholdRatio: 0.06, retainRatio: 0.01, maxTokens: 4096 }
  // a low threshold so the probe compacts after a few reads (200k window * 0.06 = 12k tokens), keeping a small tail
  await ctx.plugin(Engine, engineConfig)
  if (summarizerMode === 'aligned') {
    // the decision of config/Nova-CompactionAlign.cjs, with the Controller target this probe's session would have
    const { alignment } = require('../../../config/Nova-CompactionAlign.cjs')
    ctx.on('llm/stream', (request, next) => { const d = alignment(request, { provider: 'opencode-go', model: 'muse-spark-1.3-contributor', reasoningEffort: 'medium' }); if (d.effort) request.reasoningEffort = d.effort; if (process.env.PROBE_DEBUG && request.purpose) console.error('ALIGN', d.reason, request.provider, request.model, Object.isFrozen(request), request.reasoningEffort); return next() }, { global: true })
  }
  ctx.tools.register(tools.defineTool({
    name: 'read', description: 'read a file', parameters: { file_path: { type: 'string', description: 'path' } },
    output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] },
    execute: async (a) => fileBody(path.basename(a.file_path, '.js')),
  }))
  const errors = []
  if (process.env.PROBE_DEBUG) { const orig = ctx.logger; for (const lvl of ['warn','info','error']) { const f = ctx.logger[lvl] && ctx.logger[lvl].bind(ctx.logger); if (f) ctx.logger[lvl] = (...a) => { console.error('LOG', lvl, ...a.map((x) => String(x).slice(0, 300))); } } }
  ctx.on('agent/error', ({ error }) => errors.push(String(error && error.message || error)))
  const compactionLog = []
  ctx.on('llm/stream', (request, next) => { compactionLog.push({ purpose: request.purpose || null, messages: (request.messages || []).length, reasoningEffort: request.reasoningEffort || null, tools: (request.tools || []).length }); return next() }, { global: true, prepend: true })
  const agent = await ctx.agentLoop.create(sessionPkg.SessionId('probe-' + crypto.randomBytes(4).toString('hex')), { provider: 'opencode-go', model: 'muse-spark-1.3-contributor', reasoningEffort: 'medium' })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('turn timed out: ' + errors.join(' | '))), 60000)
    const off = ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); resolve() } })
    agent.followup(llm.createUserMessage({ content: [{ type: 'text', text: 'TASK: read src/f1.js .. src/f8.js and report the owners.' }], source: { kind: 'user' } }))
  })
  await server.close()
  await ctx.fiber.dispose().catch(() => {})

  if (process.env.PROBE_DEBUG) for (const b of server.bodies) console.error('BODY', JSON.stringify(b.body.reasoning), b.body.input.length, JSON.stringify(b.body.input.at(-1)).slice(0, 160))
  const all = server.bodies.filter((b) => b.body.tools || /compaction engine/.test(JSON.stringify(b.body.input.at(-1) || {})))
  const idx = all.findIndex((b) => /compaction engine/.test(JSON.stringify(b.body.input.at(-1) || {})))
  const result = { summarizer: summarizerMode, requests: all.length, compactionAt: idx, errors, streamLog: compactionLog }
  if (idx > 0) {
    const step = all[idx - 1].body
    const comp = all[idx].body
    const keys = [...new Set([...Object.keys(step), ...Object.keys(comp)])].filter((k) => k !== 'input')
    result.topLevelDifferences = keys.filter((k) => JSON.stringify(step[k]) !== JSON.stringify(comp[k])).map((k) => ({ field: k, step: JSON.stringify(step[k] === undefined ? null : step[k]).slice(0, 160), compaction: JSON.stringify(comp[k] === undefined ? null : comp[k]).slice(0, 160) }))
    const headerKeys = [...new Set([...Object.keys(all[idx - 1].headers), ...Object.keys(all[idx].headers)])].filter((h) => !['content-length', 'host', 'connection'].includes(h))
    result.headerDifferences = headerKeys.filter((h) => all[idx - 1].headers[h] !== all[idx].headers[h]).map((h) => ({ header: h, step: String(all[idx - 1].headers[h]).slice(0, 80), compaction: String(all[idx].headers[h]).slice(0, 80) }))
    let first = -1
    const n = Math.min(step.input.length, comp.input.length - 1)
    for (let i = 0; i < n; i += 1) if (JSON.stringify(step.input[i]) !== JSON.stringify(comp.input[i])) { first = i; break }
    result.input = {
      stepItems: step.input.length, compactionItems: comp.input.length,
      firstDifferentItem: first,
      describe: (it) => null,
    }
    if (first >= 0) {
      const a = step.input[first]; const b = comp.input[first]
      result.input.atDifference = { step: { type: a.type || a.role, keys: Object.keys(a) }, compaction: { type: b.type || b.role, keys: Object.keys(b) } }
      result.input.stepItemTypes = step.input.slice(0, first + 3).map((x) => x.type || x.role)
      result.input.compactionItemTypes = comp.input.slice(0, first + 3).map((x) => x.type || x.role)
    }
    delete result.input.describe
    // is the compaction body's prompt (everything but the final instruction) a byte prefix of the step body's prompt?
    const prefixOk = first < 0
    result.compactionInputIsPrefixOfStep = prefixOk
    const after = all[idx + 1] && all[idx + 1].body.input.map((x) => JSON.stringify(x)).find((t) => t.includes('compacted-summary'))
    result.checkpointCarriesNotes = Boolean(after && after.includes('Worker notes (verbatim'))
    result.checkpointCarriesTask = Boolean(after && after.includes('Original task (verbatim') && after.includes('TASK: read src/f1.js'))
    result.notesCarried = after ? (after.match(/owner is team-/g) || []).length : 0
    result.verdict = prefixOk && result.topLevelDifferences.length === 0 && result.headerDifferences.length === 0
      ? 'aligned: same fields, same headers, compaction input extends the step prefix'
      : 'NOT aligned: see topLevelDifferences / headerDifferences / input.firstDifferentItem'
  }
  console.log(JSON.stringify(result, null, 2))
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n')
}
main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

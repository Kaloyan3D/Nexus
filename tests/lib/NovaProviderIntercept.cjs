'use strict'

/**
 * TEST ONLY. Preloaded (NODE_OPTIONS=--require) into an `intercepted` Nova development host: every request that would leave the machine is
 * answered here, in the wire format of the protocol it was sent in, so the whole DSH provider path (endpoint choice, credential, request
 * body) is the real one. Nothing is ever forwarded. What each request asked for is appended to NOVA_INTERCEPT_LOG: host, path, model,
 * reasoning effort, output limit, the Nova role it served and which PLACEHOLDER key arrived. Never a key, never prompt text.
 *
 * Two model ids stand for incapable workers: `acme-no-tools` (HTTP 400 for a request with tools) and `acme-chat-only` (never calls a tool).
 * The scripted worker writes add.js (or the file of its parallel step). A task prompt containing [[defect]] makes the first implementation
 * leave one deterministic defect the fake Sentry reports; the repair removes it. While the file NOVA_INTERCEPT_HOLD exists, worker replies wait.
 */

const fs = require('node:fs')

const LOG = process.env.NOVA_INTERCEPT_LOG
const HOLD = process.env.NOVA_INTERCEPT_HOLD
const KEY_LABELS = { 'nx-intercept-placeholder-opencode': 'opencode placeholder', 'nx-intercept-placeholder-zai': 'zai placeholder', 'nx-intercept-placeholder-acme': 'acme placeholder' }
const GOOD = 'exports.add = (a, b) => a + b\n'
const DEFECT = 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref\n'

const real = globalThis.fetch
const record = (entry) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(entry) + '\n', { mode: 0o600 }) }
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (c && (c.text || '')) || '').join('\n') : '')

/** The conversation as {user, toolOutputs}, from either protocol's request body. */
function read(body, responses) {
  const items = responses ? (Array.isArray(body.input) ? body.input : [{ role: 'user', content: String(body.input || '') }]) : body.messages || []
  const user = items.filter((i) => i.role === 'user').map((i) => textOf(i.content)).join('\n')
  const toolOutputs = responses ? items.filter((i) => i.type === 'function_call_output').map((i) => textOf(i.output)) : items.filter((i) => i.role === 'tool').map((i) => textOf(i.content))
  return { user, toolOutputs }
}

function decide({ user, toolOutputs }, hasTools) {
  const json = (v) => ({ text: JSON.stringify(v) })
  if (/STRATEGY CLASSIFIER/.test(user)) return { role: 'classifier', ...json({ recommendedStrategy: 'simple', rationale: 'One agent can finish it.', difficulty: 'low', planningNeed: 'none', couplingRisk: 'low', components: [{ id: 'c1', title: 'Component c1', paths: ['add.js'], size: 's', dependsOn: [] }], parallelOpportunities: [], confidence: 0.9 }) }
  if (/You are an independent code reviewer/.test(user)) {
    const candidate = /candidateId: (\S+)/.exec(user); const digest = /snapshotDigest: (\S+)/.exec(user)
    return { role: 'reviewer', ...json({ candidateId: candidate && candidate[1], snapshotDigest: digest && digest[1], verdict: 'pass', summary: 'intercepted scripted review', findings: [] }) }
  }
  if (!hasTools && /ORCHESTRATOR of a parallel coding team\. Several WORKER/.test(user)) return { role: 'orchestrator (parallel plan)', ...json({ summary: 'Two independent parts.', nodes: [{ id: 'core', title: 'Fix add', brief: 'Make add.js add its arguments.', dependsOn: [], paths: ['add.js'], weight: 3 }, { id: 'extra', title: 'Add a note', brief: 'Create note.js exporting a note string.', dependsOn: [], paths: ['note.js'], weight: 1 }], acceptance: ['add works'], risks: [] }) }
  if (!hasTools && /You are the ORCHESTRATOR of a two-agent/.test(user)) return { role: 'orchestrator (complex plan)', ...json({ summary: 'Fix add.', steps: [{ title: 'Fix add.js' }], acceptance: ['add works'], risks: [], workerBrief: 'Make add.js add its two arguments.' }) }
  if (!hasTools && /ORCHESTRATOR/.test(user)) return { role: 'orchestrator (assessment)', ...json({ decision: 'ready', reason: 'intercepted scripted ready' }) }
  if (!hasTools) return { role: 'auxiliary (no tools)', text: 'Fix add' }
  const node = /You are worker "([a-z0-9-]+)" of a PARALLEL team/.exec(user)
  const repair = /NEXUS REPAIR TASK/.test(user)
  const file = node && node[1] === 'extra' ? 'note.js' : 'add.js'
  const content = file === 'note.js' ? "exports.note = 'done'\n" : (!repair && /\[\[defect\]\]/.test(user) ? DEFECT : GOOD)
  const role = repair ? 'worker (repair)' : node ? 'worker (parallel step ' + node[1] + ')' : 'worker'
  if (toolOutputs.length === 0) return { role, tool: { name: 'working_directory', args: {} } }
  if (toolOutputs.length === 1) {
    const found = /(\/[^\s"'`,}\]]+)/.exec(toolOutputs[0])
    return { role, tool: { name: 'write', args: { file_path: (found ? found[1].replace(/[.]$/, '') : '.') + '/' + file, content } } }
  }
  return { role, text: 'Done (intercepted scripted worker).' }
}

const sse = (events, done) => new Response(events.map((e) => (e.type ? 'event: ' + e.type + '\n' : '') + 'data: ' + JSON.stringify(e) + '\n\n').join('') + (done ? 'data: [DONE]\n\n' : ''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
let serial = 0

function responsesReply(model, reply) {
  const id = 'resp_' + (++serial)
  const usage = { input_tokens: 120, output_tokens: 40, total_tokens: 160, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  let events
  if (reply.tool) {
    const args = JSON.stringify(reply.tool.args)
    const item = { type: 'function_call', id: 'fc_' + serial, call_id: 'call_' + serial, name: reply.tool.name, arguments: '', status: 'in_progress' }
    events = [{ type: 'response.output_item.added', output_index: 0, item }, { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args }, { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args }, { type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: args, status: 'completed' } }]
  } else {
    const item = { type: 'message', id: 'msg_' + serial, role: 'assistant', status: 'in_progress', content: [] }
    events = [{ type: 'response.output_item.added', output_index: 0, item }, { type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }, { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: reply.text }, { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] } }]
  }
  return sse([{ type: 'response.created', response: { id, model, status: 'in_progress' } }, ...events, { type: 'response.completed', response: { id, model, status: 'completed', usage } }])
}

function completionsReply(model, reply) {
  const base = { id: 'chatcmpl_' + (++serial), object: 'chat.completion.chunk', created: 1, model }
  const delta = reply.tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + serial, type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] } : { role: 'assistant', content: reply.text }
  return sse([{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: reply.tool ? 'tool_calls' : 'stop' }] }, { ...base, choices: [], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } }], true)
}

globalThis.fetch = async function intercepted(input, init) {
  let url
  try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return real.apply(this, arguments) }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real.apply(this, arguments)
  const request = typeof input === 'object' && input && typeof input.clone === 'function' ? input : null
  const headers = new Headers((init && init.headers) || (request && request.headers) || {})
  const auth = String(headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
  const key = auth ? KEY_LABELS[auth] || 'unrecognized key' : 'none'
  let raw = init && init.body
  if (!raw && request) raw = await request.clone().text().catch(() => null)
  let body = null
  try { body = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) } catch { body = null }
  const responses = url.pathname.endsWith('/responses')
  const completions = url.pathname.endsWith('/chat/completions')
  if (!body || (!responses && !completions)) {
    record({ at: new Date().toISOString(), host: url.hostname, path: url.pathname, refused: true })
    return new Response('{"error":{"message":"refused by the test interceptor"}}', { status: 403, headers: { 'content-type': 'application/json' } })
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0
  const reply = decide(read(body, responses), hasTools)
  record({
    at: new Date().toISOString(), host: url.hostname, path: url.pathname, protocol: responses ? 'openai-responses' : 'openai-completions', model: body.model, role: reply.role,
    // exactly the reasoning fields the request carried (Z.ai's chat protocol uses `thinking`, with or without `reasoning_effort`)
    reasoningEffort: [body.reasoning && body.reasoning.effort, body.reasoning_effort, body.thinking && 'thinking:' + body.thinking.type].filter(Boolean).join(', ') || null,
    maxOutputTokens: body.max_output_tokens || body.max_completion_tokens || body.max_tokens || null, tools: hasTools ? body.tools.length : 0, key,
  })
  // two stand-ins for models that cannot do a worker's job: one whose provider refuses tools, one that only ever talks
  if (hasTools && body.model === 'acme-no-tools') return new Response('{"error":{"message":"acme-no-tools does not support tool calling","type":"invalid_request_error"}}', { status: 400, headers: { 'content-type': 'application/json' } })
  if (hasTools && body.model === 'acme-chat-only') return completionsReply(body.model, { text: 'I can only describe the change; I do not use tools.' })
  while (HOLD && reply.role.startsWith('worker') && fs.existsSync(HOLD)) await new Promise((done) => setTimeout(done, 200))
  return responses ? responsesReply(body.model, reply) : completionsReply(body.model, reply)
}

'use strict'

/**
 * TEST ONLY. Preloaded (NODE_OPTIONS=--require) into an `intercepted` Nova development host to check Nexus Continuum on a real pinned DSH:
 * every provider request is answered here, in the OpenAI-completions wire format, from the SERIALIZED request DSH's own adapter produced.
 * Nothing is forwarded. NOVA_INTERCEPT_LOG gets one line of FLAGS per request (never prompt text). The scripted worker reads large files until
 * DSH compacts, runs a failing check, recalls what the Controller record names, tries an edit from memory, reads, and edits again.
 */

const fs = require('node:fs')

const LOG = process.env.NOVA_INTERCEPT_LOG
const real = globalThis.fetch
const record = (entry) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(entry) + '\n', { mode: 0o600 }) }
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (c && (c.text || '')) || '').join('\n') : '')
const OBJECTIVE_LINE = 'CONSTRAINT-C3: never change src/billing.js and keep every exported name.'
const steps = new Map()
let assessments = 0
let serial = 0

function reply(model, answer, promptChars) {
  const base = { id: 'chatcmpl_' + (++serial), object: 'chat.completion.chunk', created: 1, model }
  const delta = answer.tools ? { role: 'assistant', tool_calls: answer.tools.map((t, i) => ({ index: i, id: 'call_' + serial + '_' + i, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) } : { role: 'assistant', content: answer.text }
  // usage proportional to what was sent, so DSH's own token meter sees real pressure
  const usage = { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: 40, total_tokens: Math.ceil(promptChars / 4) + 40 }
  const events = [{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: answer.tools ? 'tool_calls' : 'stop' }] }, { ...base, choices: [], usage }]
  return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function decide(body) {
  const messages = body.messages || []
  const all = messages.map((m) => textOf(m.content)).join('\n')
  const user = messages.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n')
  const tools = (body.tools || []).map((t) => t.function && t.function.name)
  const json = (v) => ({ text: JSON.stringify(v) })
  if (/STRATEGY CLASSIFIER/.test(user)) return { role: 'classifier', ...json({ recommendedStrategy: 'simple', rationale: 'one worker', difficulty: 'low', planningNeed: 'none', couplingRisk: 'low', components: [{ id: 'c1', title: 'c', paths: ['add.js'], size: 's', dependsOn: [] }] }) }
  if (/You are an independent code reviewer/.test(user)) { const c = /candidateId: (\S+)/.exec(user); const d = /snapshotDigest: (\S+)/.exec(user); return { role: 'reviewer', ...json({ candidateId: c && c[1], snapshotDigest: d && d[1], verdict: 'pass', summary: 'scripted', findings: [] }) } }
  if (!tools.length && /ORCHESTRATOR of a parallel coding team\. Several WORKER/.test(user)) return { role: 'orchestrator (parallel plan)', ...json({ summary: 'Two parts.', nodes: [{ id: 'core', title: 'Fix add', brief: 'OBJECTIVE-C3 core part. ' + OBJECTIVE_LINE, dependsOn: [], paths: ['add.js'], weight: 1 }, { id: 'extra', title: 'Note', brief: 'Write note.js. ' + OBJECTIVE_LINE, dependsOn: [], paths: ['note.js'], weight: 1 }] }) }
  if (!tools.length && /You are the ORCHESTRATOR of a two-agent/.test(user)) return { role: 'orchestrator (complex plan)', ...json({ summary: 'Fix add.', steps: [{ title: 'Fix add.js' }], acceptance: ['add works'], risks: [], workerBrief: 'Make add.js add its two arguments.' }) }
  if (!tools.length && /ORCHESTRATOR/.test(user)) { assessments += 1; return { role: 'orchestrator (assessment)', ...json(assessments % 2 === 1 ? { decision: 'continue', reason: 'one more check', guidance: 'GUIDANCE-C3: check src/search.js again, then finish.' } : { decision: 'ready', reason: 'done' }) } }
  const last = messages.length ? textOf(messages[messages.length - 1].content) : ''
  // DSH's summary request: answer with a deliberately lossy summary that keeps only the script's own tag
  if (/summar/i.test(last) && messages.length > 2 && !/Nexus Controller record/.test(last)) { const tag = /\[\[k:([a-z0-9-]+)\]\]/.exec(all); return { role: 'compaction', text: 'The worker was looking at files. ' + (tag ? tag[0] : '') } }
  if (!tools.length) return { role: 'auxiliary', text: 'Task' }
  const tag = /\[\[k:([a-z0-9-]+)\]\]/.exec(all); const node = /You are worker "([a-z0-9-]+)" of a PARALLEL team/.exec(all) || /OBJECTIVE-C3 (core) part/.exec(all) || (/Write note\.js/.test(all) ? [null, 'extra'] : null)
  const key = (tag ? tag[1] : 'none') + ':' + (node ? node[1] : 'single')
  const state = steps.get(key) || { step: 0, root: null, file: null }
  steps.set(key, state)
  const outputs = messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content))
  const controllerRecord = messages.filter((m) => m.role === 'user' && textOf(m.content).startsWith('[Nexus Controller record'))
  const recordText = controllerRecord.map((m) => textOf(m.content)).join('\n')
  const flags = {
    key, step: state.step, messages: messages.length, bodyChars: JSON.stringify(body).length, recallOffered: tools.includes('recall'), controllerRecords: controllerRecord.length,
    constraintVerbatim: user.includes(OBJECTIVE_LINE), summaryPresent: /The worker was looking at files\./.test(all), prunedMarker: /tool result middle pruned/.test(all),
    evidenceMessages: messages.filter((m) => m.role === 'user' && textOf(m.content).startsWith('[continuum recovered evidence')).length,
    editDenied: outputs.some((o) => /continuum-current-read-required/.test(o)), recallExact: outputs.some((o) => /^\[continuum p\d+ · exact/.test(o) && /billing_value_150 =/.test(o)), guidanceArrived: /GUIDANCE-C3/.test(user),
    toolProtocolIntact: (() => { const open = []; for (const m of messages) { if (m.role === 'tool') { if (open.shift() !== m.tool_call_id) return false; continue } if (open.length) return false; for (const c of m.tool_calls || []) open.push(c.id) } return open.length === 0 })(),
  }
  const found = outputs.map((o) => /^(\/[^\s"'`,}\]]+)$/m.exec(o.trim())).find(Boolean)
  if (found && !state.root) state.root = found[1].replace(/[.]$/, '')
  const at = (f) => (state.root || '.') + '/' + f
  const role = node ? 'worker (parallel ' + node[1] + ')' : 'worker'
  const plan = [
    () => ({ tools: [{ name: 'working_directory', args: {} }] }),
    () => ({ tools: ['src/auth.js', 'src/billing.js', 'src/search.js'].map((f) => ({ name: 'read', args: { file_path: at(f) } })) }),
    () => ({ tools: [{ name: 'bash', args: { command: 'node check.js', description: 'run the project check' } }] }),
    () => { const page = /(p\d+) read [^;\n]*billing\.js/.exec(recordText); state.recalled = page ? page[1] : null; return page && tools.includes('recall') ? { tools: [{ name: 'recall', args: { page: page[1] } }] } : { tools: [{ name: 'working_directory', args: {} }] } },
    () => ({ tools: [{ name: 'edit', args: { file_path: at('src/search.js'), old_string: 'search_value_7 =', new_string: 'search_value_7b =' } }] }),
    () => ({ tools: [{ name: 'read', args: { file_path: at('src/search.js'), offset: 1, limit: 12 } }] }),
    () => ({ tools: [{ name: 'write', args: { file_path: at(node && node[1] === 'extra' ? 'note.js' : 'add.js'), content: node && node[1] === 'extra' ? "exports.note = 'done'\n" : 'exports.add = (a, b) => a + b\n' } }] }),
  ]
  const answer = state.step < plan.length ? plan[state.step]() : { text: 'Done (scripted Continuum worker).' }
  state.step += 1
  return { role, flags: { ...flags, recalledPage: state.recalled || null }, ...answer }
}

globalThis.fetch = async function intercepted(input, init) {
  let url
  try { url = new URL(typeof input === 'string' ? input : (input && input.url) || String(input)) } catch { return real.apply(this, arguments) }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real.apply(this, arguments)
  const request = typeof input === 'object' && input && typeof input.clone === 'function' ? input : null
  let raw = init && init.body
  if (!raw && request) raw = await request.clone().text().catch(() => null)
  let body = null
  try { body = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) } catch { body = null }
  if (!body || !url.pathname.endsWith('/chat/completions')) { record({ host: url.hostname, path: url.pathname, refused: true }); return new Response('{"error":{"message":"refused by the test interceptor"}}', { status: 403, headers: { 'content-type': 'application/json' } }) }
  const answer = decide(body)
  record({ role: answer.role, model: body.model, ...(answer.flags || {}) })
  return reply(body.model, answer, JSON.stringify(body).length)
}

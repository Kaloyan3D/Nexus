'use strict'
/**
 * What actually leaves DSH. The same prototype, but the model is behind DSH's real OpenAI-compatible provider adapter (llm-pi-ai), pointed at a
 * fake server on this machine that records every HTTP body. No provider, no real credential.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const H = require('../harness.cjs')
const C = require('../core.cjs')
const { createContinuum } = require('../continuum.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const body = (label) => Array.from({ length: 120 }, (_, i) => label + ' line ' + i + ': const value_' + label + '_' + i + ' = compute(' + i + ')').join('\n')

async function fakeProvider(queue) {
  const bodies = []
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d }); req.on('end', () => {
      if (!/chat\/completions$/.test(req.url)) { res.writeHead(404); return res.end() }
      const parsed = JSON.parse(raw); const isTitle = !parsed.tools
      bodies.push({ raw, parsed })
      const step = isTitle ? { say: 'title' } : queue.shift() || { say: 'done' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (choice, usage) => res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: parsed.model, choices: choice ? [{ index: 0, ...choice }] : [], ...(usage ? { usage } : {}) }) + '\n\n')
      if (step.call) { send({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: step.call.id, type: 'function', function: { name: step.call.name, arguments: JSON.stringify(step.call.args) } }] } }); send({ delta: {}, finish_reason: 'tool_calls' }) } else { send({ delta: { role: 'assistant', content: step.say } }); send({ delta: {}, finish_reason: 'stop' }) }
      send(null, { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 })
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { bodies, url: 'http://127.0.0.1:' + server.address().port + '/v1', close: () => new Promise((r) => { server.closeAllConnections(); server.close(r) }) }
}

async function run({ continuum, plan, drive }) {
  const queue = plan.slice(); const server = await fakeProvider(queue)
  const ctx = await H.coreContext()
  await ctx.plugin(H.appRequire('@deepseek-ai/dsh-llm-pi-ai'), { providers: { fake: { api: 'openai-completions', baseURL: server.url, apiKeyEnv: 'CT_FAKE_KEY', models: [{ id: 'fake-model', name: 'Fake', contextWindow: 200000, maxTokens: 4096 }] } } })
  H.scriptedTool(ctx, 'read', ['file_path'], (id) => ({ text: body(id) }))
  H.scriptedTool(ctx, 'bash', ['command'], () => ({ text: 'TypeError at src/one.js:3\n[exit code: 1]' }))
  if (continuum) continuum.attach(ctx, { defineTool: H.tools.defineTool, createUserMessage: H.llm.createUserMessage })
  const errors = []; ctx.on('agent/error', ({ error }) => errors.push(String(error.message)))
  const agent = await ctx.agentLoop.create(H.sessionPkg.SessionId('wire-' + Math.random().toString(16).slice(2)), { provider: 'fake', model: 'fake-model' })
  const turn = (text) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('turn timed out: ' + errors.join(' | '))), 20000)
    const off = ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); errors.length ? reject(new Error(errors.join(' | '))) : resolve() } })
    agent.followup(H.llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  })
  try { await drive({ turn, session: agent.session, queue }) } finally { await server.close(); await ctx.fiber.dispose().catch(() => {}) }
  return server.bodies.filter((b) => b.parsed.tools)
}

const step = (id, file) => ({ call: { id, name: 'read', args: { file_path: file } } })
const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join(''))
const json = (m) => JSON.stringify(m)
/** Does `b` start with every message of `a`, byte for byte as serialized in the HTTP body? Compared on the raw text of the array. */
const rawPrefix = (a, b) => b.raw.includes(JSON.stringify(a.parsed.messages).slice(0, -1))
const pairing = (messages) => {
  const open = []
  for (const m of messages) {
    if (m.role === 'tool') { assert.equal(m.tool_call_id, open.shift(), 'result out of order'); continue }
    assert.equal(open.length, 0, 'a ' + m.role + ' message between a call and its result')
    for (const c of m.tool_calls || []) open.push(c.id)
  }
}

async function main() {
  process.env.CT_FAKE_KEY = 'placeholder-not-a-key'
  const PLAN = () => [step('r1', 'src/one.js'), step('r2', 'src/two.js'), step('r3', 'src/three.js'), step('r4', 'src/four.js'), step('r5', 'src/five.js'), step('r6', 'src/six.js'), { call: { id: 'b1', name: 'bash', args: { command: 'npm test' } } }, { say: 'done' }]
  const drive = async ({ turn }) => { await turn('TASK-INSTRUCTION: fix the failing test without deleting it') }
  const plain = await run({ plan: PLAN(), drive })
  const continuum = createContinuum({ experimental: true, env: { NEXUS_EXPERIMENTAL_CONTINUUM: '1' }, policy: 'tiered', toolRecovery: true, controllerRecovery: true, checkpoint: true, gate: { activationTokens: 8000, targetTokens: 3500, minBatchTokens: 1000, maxRecoveryTokensPerStep: 4000 }, config: { hotSteps: 2, warmSteps: 4, minAgeSteps: 2 } })
  const withIt = await run({ continuum, plan: PLAN(), drive })
  assert.ok(continuum.stats().boundaries >= 1 && continuum.stats().recovered >= 1, JSON.stringify(continuum.stats()))
  assert.equal(withIt.length, plain.length)

  const names = (b) => b.parsed.tools.map((t) => t.function.name)
  assert.deepEqual(names(withIt[0]).filter((n) => n !== 'recall'), names(plain[0])); assert.ok(names(withIt[0]).includes('recall'))
  for (const b of withIt) assert.equal(json(b.parsed.tools), json(withIt[0].parsed.tools), 'the tool list changed between requests')
  const schemaBytes = json(withIt[0].parsed.tools).length - json(plain[0].parsed.tools).length
  pass('on the wire the only fixed addition is the recall tool (' + schemaBytes + ' bytes of schema), and the tool list is identical in every request')

  const boundaryAt = withIt.findIndex((b) => b.parsed.messages.some((m) => textOf(m).startsWith(C.STUB_MARK)))
  assert.ok(boundaryAt > 1)
  for (let i = 0; i < boundaryAt; i += 1) assert.equal(json(withIt[i].parsed.messages), json(plain[i].parsed.messages), 'request ' + i + ' differs before any boundary')
  pass('until the first boundary every HTTP request carries exactly the messages plain DSH sends')

  for (const b of withIt) pairing(b.parsed.messages)
  const head = withIt[0].parsed.messages
  for (const b of withIt) for (let i = 0; i < head.length; i += 1) assert.equal(json(b.parsed.messages[i]), json(head[i]), 'system or task instruction changed on the wire')
  assert.ok(textOf(head.find((m) => m.role === 'user')).includes('TASK-INSTRUCTION'))
  pass('every request keeps each tool call followed by its own result, and the system prompt and task instruction byte for byte')

  const after = withIt[boundaryAt]
  const stubbed = after.parsed.messages.filter((m) => m.role === 'tool' && textOf(m).startsWith(C.STUB_MARK))
  assert.ok(stubbed.length >= 1)
  for (const m of stubbed) assert.ok(!after.parsed.messages.some((x) => x.role === 'tool' && textOf(x) === body(m.tool_call_id)), 'the original still went out')
  const goneId = stubbed[0].tool_call_id
  assert.ok(!after.raw.includes(goneId + ' line 60:'), 'the middle of a demoted result left the machine anyway')
  assert.ok(plain[boundaryAt].raw.includes(goneId + ' line 60:'))
  assert.ok(after.raw.length < plain[boundaryAt].raw.length)
  pass('what leaves context is really absent from the HTTP body: placeholders go out in the same tool messages')

  const rewrites = withIt.slice(1).map((b, i) => (rawPrefix(withIt[i], b) ? null : i + 1)).filter((x) => x !== null)
  assert.ok(rewrites.length <= continuum.stats().boundaries, 'requests rewrote history ' + rewrites.length + ' times for ' + continuum.stats().boundaries + ' boundaries')
  assert.ok(plain.slice(1).every((b, i) => rawPrefix(plain[i], b)))
  pass('history on the wire changes only at a boundary (' + rewrites.length + ' of ' + (withIt.length - 1) + ' requests); every other request extends the previous one byte for byte')

  const last = withIt.at(-1).parsed.messages
  const evidenceAt = last.findIndex((m) => m.role === 'user' && textOf(m).startsWith(C.EVIDENCE_MARK))
  assert.ok(evidenceAt > 0); assert.ok(textOf(last[evidenceAt]).endsWith('\n' + body('r1')), 'recovered evidence is not the exact original')
  pass('recovered evidence goes out as an appended user-role message with the exact original')

  // explicit recall, over the wire
  const again = createContinuum({ experimental: true, env: { NEXUS_EXPERIMENTAL_CONTINUUM: '1' }, gate: { activationTokens: 10 ** 9, targetTokens: 0 }, config: { hotSteps: 2, warmSteps: 4, minAgeSteps: 2 } })
  const recalled = await run({ continuum: again, plan: [step('r1', 'src/one.js'), step('r2', 'src/two.js'), step('r3', 'src/three.js'), { say: 'ok' }], drive: async ({ turn, session, queue }) => {
    await turn('read'); again.demote(session, { force: true }); const page = again.pages(session).find((p) => p.file === 'src/one.js')
    queue.push({ call: { id: 'q1', name: 'recall', args: { page: page.id } } }, { say: 'got it' }); await turn('show one.js')
  } })
  const reply = recalled.at(-1).parsed.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'q1')
  assert.ok(textOf(reply).endsWith('\n' + body('r1')))
  assert.ok(rawPrefix(recalled.at(-2), recalled.at(-1)))
  pass('an explicit recall returns the exact original over the wire and only appends')

  const evidence = { schema: 'nexus.continuum-wire/1', adapter: '@deepseek-ai/dsh-llm-pi-ai, openai-completions, to a local fake server', requests: withIt.length, boundaries: continuum.stats().boundaries, historyRewritesOnWire: rewrites.length, recallSchemaBytes: schemaBytes, bodyBytesPlain: plain.map((b) => b.raw.length), bodyBytesContinuum: withIt.map((b) => b.raw.length), groupsPassed: passed }
  fs.writeFileSync(path.join(__dirname, '..', 'evidence', 'wire.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log('Continuum wire check: ' + passed + ' groups passed.')
}
main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

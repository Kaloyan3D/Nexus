'use strict'

/**
 * The ChatGPT plan route, offline. The sign-in, token refresh and request code are the REAL pinned pi-ai library; only OpenAI is simulated:
 * `fetch` answers the token endpoint, the model list and the Responses endpoint, and the browser's return is a real request to the library's
 * own loopback callback (127.0.0.1:1455). Nothing leaves the machine and no real account, token or key exists anywhere here.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const APP = process.env.AIH_HOST_APP || path.join(os.homedir(), '.local', 'share', 'nexus', 'app')
const piImport = (file) => import(pathToFileURL(path.join(APP, 'node_modules', '@earendil-works', 'pi-ai', 'dist', file)).href)
const Sub = require('../config/nexus/chatgpt-subscription.cjs')
const { discoverCatalog } = require('../config/nexus/model-catalog.cjs')
const S = require('../config/nexus/nova-settings.cjs')
const KNOWN_AGENTS = require('../config/nexus/sentry-contract.cjs').AGENTS

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-subs-'))

// ── the simulated OpenAI ──
const SECRETS = { access: 'SIMACCESSaaaaaaaaaaaaaaaaaaaaaaaa', refresh: 'SIMREFRESHbbbbbbbbbbbbbbbbbbbbbbb', access2: 'SIMACCESS2ccccccccccccccccccccccc', refresh2: 'SIMREFRESH2ddddddddddddddddddddd', code: 'SIMCODEeeeeeeeeeeeeeeeee' }
const openai = { tokenCalls: [], modelCalls: [], responseCalls: [], scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', modelsStatus: 200, models: [{ slug: 'gpt-6-sol', visibility: 'list' }, { slug: 'gpt-5.5', visibility: 'list' }, { slug: 'gpt-6-hidden', visibility: 'hide' }], tokenStatus: 200 }
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url || String(input))
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) return realFetch(input, init)
  const headers = new Headers(init.headers || {})
  if (url.href === 'https://auth.openai.com/api/accounts/oauth/token') {
    const form = Object.fromEntries(new URLSearchParams(String(init.body))); openai.tokenCalls.push(form)
    if (openai.tokenStatus !== 200) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: openai.tokenStatus })
    const second = form.grant_type === 'refresh_token'
    return new Response(JSON.stringify({ access_token: second ? SECRETS.access2 : SECRETS.access, refresh_token: second ? SECRETS.refresh2 : SECRETS.refresh, id_token: 'sim.id.token', expires_in: 3600, scope: openai.scope }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.href === 'https://api.openai.com/v1/models') {
    openai.modelCalls.push({ authorization: headers.get('authorization') })
    return new Response(JSON.stringify({ models: openai.models }), { status: openai.modelsStatus, headers: { 'content-type': 'application/json' } })
  }
  if (url.href === 'https://api.openai.com/v1/responses') {
    openai.responseCalls.push({ authorization: headers.get('authorization'), body: JSON.parse(init.body) })
    const done = { type: 'response.completed', response: { id: 'resp_sim', status: 'completed', usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 107 } } }
    return new Response('event: response.completed\ndata: ' + JSON.stringify(done) + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  throw new Error('the simulation refuses ' + url.origin)
}

/** DSH's credential record, in memory: the same read / modify-under-lock / delete shape. */
function memoryRecords() {
  const box = { record: undefined }
  return {
    box,
    read: async () => (box.record === undefined ? undefined : JSON.parse(JSON.stringify(box.record))),
    modify: async (mutate) => { const next = await mutate(box.record === undefined ? undefined : JSON.parse(JSON.stringify(box.record))); if (next !== undefined) box.record = JSON.parse(JSON.stringify(next)); return box.record },
    remove: async () => { box.record = undefined },
  }
}

/** The real @nexus/nova-chat host plugin. A copy beside a link to the pinned app's modules, so its package imports resolve as they do in DSH. */
async function loadHostPlugin() {
  const dir = path.join(scratch, 'plugin-copy'); fs.mkdirSync(dir, { recursive: true })
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.copyFileSync(path.join(ROOT, 'ui', 'nexus-nova-chat', 'lib', 'index.js'), path.join(dir, 'index.mjs'))
  return import(pathToFileURL(path.join(dir, 'index.mjs')).href)
}

const logs = []
async function main() {
  const { createModels } = await piImport('models.js')
  const { openaiProvider } = await piImport('providers/openai.js')
  const make = (records, extra = {}) => Sub.createChatGptSubscription({ stateDir: path.join(scratch, 'state'), records, loadProvider: async () => openaiProvider(), createModels: async (o) => createModels(o), log: (e) => logs.push(e), ...extra })
  /** The user's browser: it ends on the library's own loopback callback. */
  const browser = async (signInUrl, params = {}) => {
    const u = new URL(signInUrl)
    const back = new URL(u.searchParams.get('redirect_uri'))
    back.search = new URLSearchParams({ code: SECRETS.code, state: u.searchParams.get('state'), client_id: 'oaiapp_simulated', ...params }).toString()
    return back.href
  }
  const visit = (href) => new Promise((resolve, reject) => { http.get(href, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) }).on('error', reject) })
  const waitFor = async (what, check) => { for (let i = 0; i < 200; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 15)) } assert.fail('timed out waiting for ' + what) }
  const noSecrets = (value, label) => { const text = JSON.stringify(value); for (const secret of Object.values(SECRETS)) assert.ok(!text.includes(secret), label + ' carries no token') }

  // ── 1. what counts as a ChatGPT plan sign-in ──
  {
    const good = { kind: 'grant', payload: { type: 'oauth', access: 'a-token', refresh: 'r', scopes: [Sub.PLAN_SCOPE] } }
    assert.equal(Sub.grantProblem(good), null)
    for (const bad of [undefined, { kind: 'api-key', key: 'sk-x' }, { kind: 'grant', payload: { ...good.payload, access: 'sk-proj-abc' } }, { kind: 'grant', payload: { ...good.payload, scopes: ['openid'] } }, { kind: 'grant', payload: { ...good.payload, refresh: '' } }, { kind: 'grant', payload: { type: 'api_key', key: 'sk-x' } }]) assert.ok(Sub.grantProblem(bad), JSON.stringify(bad))
    assert.deepEqual(Sub.accountSlugs({ models: openai.models }), ['gpt-6-sol', 'gpt-5.5'])
    for (const unknown of [null, {}, { data: [{ id: 'gpt-x' }] }, { models: [] }]) assert.equal(Sub.accountSlugs(unknown), null, 'an unrecognised list is unknown, not empty')
    pass('a sign-in is only a ChatGPT grant that allows plan usage; an API key in the same slot never counts')
  }

  // ── 2. connect: the library's own flow, as Nexus ──
  const records = memoryRecords()
  const service = make(records)
  let hostId
  {
    assert.equal((await service.status()).state, 'disconnected'); assert.equal((await service.providerState('openai')).connected, false); assert.equal(await service.providerState('opencode-go'), null)
    assert.equal((await service.connect()).ok, true)
    const waiting = await service.status(); assert.equal(waiting.state, 'connecting')
    const url = new URL(waiting.signIn.url)
    assert.equal(url.origin + url.pathname, 'https://auth.openai.com/api/accounts/authorize')
    hostId = service.hostId()
    assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client'); assert.equal(url.searchParams.get('agent_name_hint'), 'Nexus', 'registers under its own name')
    assert.equal(url.searchParams.get('ext_agent_host_id'), 'urn:uuid:' + hostId); assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:1455/auth/callback')
    assert.ok(url.searchParams.get('scope').split(' ').includes(Sub.PLAN_SCOPE)); assert.equal(url.searchParams.get('resource'), 'https://api.openai.com/v1')
    assert.equal(openai.tokenCalls.length, 0, 'nothing is exchanged before the user approves')
    assert.equal(await visit(await browser(waiting.signIn.url)), 200)
    await waitFor('the grant', async () => (await service.status()).state === 'connected' && (await service.status()).accountModels)
    const exchange = openai.tokenCalls[0]
    assert.equal(exchange.grant_type, 'authorization_code'); assert.equal(exchange.client_id, 'oaiapp_simulated'); assert.equal(exchange.code, SECRETS.code)
    assert.equal(crypto.createHash('sha256').update(exchange.code_verifier).digest('base64url'), url.searchParams.get('code_challenge'), 'PKCE')
    assert.equal(records.box.record.kind, 'grant'); assert.equal(records.box.record.payload.access, SECRETS.access)
    assert.equal(openai.modelCalls[0].authorization, 'Bearer ' + SECRETS.access)
    const connected = await service.status(); assert.equal(connected.accountModels.count, 2); noSecrets(connected, 'the status'); noSecrets(logs, 'the log')
    const stateFile = fs.readFileSync(path.join(scratch, 'state', 'chatgpt.json'), 'utf8'); noSecrets(stateFile, 'the state file')
    assert.equal(fs.statSync(path.join(scratch, 'state', 'chatgpt.json')).mode & 0o077, 0)
    pass('connect: OpenAI\'s documented flow under the name Nexus with a persisted installation id and PKCE; the grant goes only to the credential record; no status, log or state file carries a token')
  }

  // ── 3. restart ──
  {
    const again = make(records)
    assert.equal((await again.status()).state, 'connected'); assert.equal(again.hostId(), hostId)
    assert.deepEqual((await again.providerState('openai')).onlyModels, ['gpt-6-sol', 'gpt-5.5'])
    pass('restart: the sign-in, the installation id and the account model list persist')
  }

  // ── 4. cancel, pasted address, refused grants ──
  {
    const other = memoryRecords(); const s = make(other, { stateDir: path.join(scratch, 'paste') })
    await s.connect(); await s.cancel(); await s.settled()
    assert.equal((await s.status()).state, 'disconnected'); assert.equal((await s.status()).error, null); assert.equal(other.box.record, undefined)
    assert.equal(s.submitRedirect('http://127.0.0.1:1455/auth/callback?x=1').code, 'NO_SIGN_IN_WAITING')
    await s.connect()
    assert.equal(s.submitRedirect('https://evil.example/auth/callback?code=x&state=y&client_id=z').ok, true)
    await s.settled(); await waitFor('the refusal', async () => (await s.status()).error)
    assert.equal(other.box.record, undefined, 'a pasted address from elsewhere stores nothing')
    await s.connect()
    const pasted = await browser((await s.status()).signIn.url)
    assert.equal(s.submitRedirect(pasted).ok, true)
    await waitFor('the pasted sign-in', async () => (await s.status()).state === 'connected')
    await s.disconnect()
    openai.scope = 'openid profile email'
    await s.connect(); await visit(await browser((await s.status()).signIn.url))
    await waitFor('the scope refusal', async () => (await s.status()).error)
    assert.equal(other.box.record, undefined, 'without plan permission nothing is stored'); assert.equal((await s.status()).state, 'disconnected')
    openai.scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
    pass('cancel stores nothing; a pasted return address works and one from elsewhere is refused; a sign-in without plan permission is refused')
  }

  // ── 5. the billing guard ──
  {
    const empty = memoryRecords(); const s = make(empty, { stateDir: path.join(scratch, 'guard') })
    const saved = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'sk-sim-paid-key-0000000000000000'
    try {
      await assert.rejects(s.assertSendable({ provider: 'openai', model: 'gpt-6-sol' }), (e) => e.code === 'MISSING_CREDENTIAL' && /never uses an OpenAI API key/.test(e.message))
      await empty.modify(async () => ({ kind: 'api-key', key: process.env.OPENAI_API_KEY }))
      await assert.rejects(s.assertSendable({ provider: 'openai' }), /API key, not a ChatGPT sign-in/)
      await s.assertSendable({ provider: 'opencode-go' })
      await service.assertSendable({ provider: 'openai' })
      const own = make(empty, { stateDir: path.join(scratch, 'own'), ownApiKeyRoute: () => true })
      await own.assertSendable({ provider: 'openai' }); assert.equal(await own.providerState('openai'), null); assert.equal((await own.status()).state, 'own-api-key-route')
      assert.equal((await own.disconnect()).code, 'OWN_API_KEY_ROUTE'); assert.ok(empty.box.record, 'the user\'s own key is never removed')
      // why the guard exists: with no stored credential the library itself falls back to the ambient key, which is paid API billing
      const models = createModels({ credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} }, authContext: { env: async (n) => process.env[n], fileExists: async () => false } })
      models.setProvider(openaiProvider())
      assert.equal((await models.getAuth('openai')).auth.apiKey, process.env.OPENAI_API_KEY)
    } finally { if (saved === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved }
    // the sign-in disappearing between the check and the library's own read must not bring the ambient key in
    {
      const vanishing = memoryRecords(); await vanishing.modify(async () => ({ kind: 'grant', payload: { type: 'oauth', access: 'SIMVANISHaccess', refresh: 'SIMVANISHrefresh', expires: Date.now() + 3600e3, clientId: 'oaiapp_simulated', scopes: [Sub.PLAN_SCOPE] } }))
      let reads = 0
      const flaky = { ...vanishing, read: async () => (reads++ === 0 ? vanishing.read() : undefined) }
      const before = openai.modelCalls.length
      process.env.OPENAI_API_KEY = 'sk-sim-paid-key-0000000000000000'
      try { assert.equal((await make(flaky, { stateDir: path.join(scratch, 'vanish') }).refreshAccountModels()).ok, false) } finally { delete process.env.OPENAI_API_KEY }
      assert.equal(openai.modelCalls.length, before, 'no request went out with an ambient key')
    }

    // the real host plugin, loaded against the pinned DSH packages, with a stand-in context
    const plugin = await loadHostPlugin()
    const hooks = {}; const injections = []
    const dataRoot = path.join(scratch, 'plugin-data'); fs.mkdirSync(dataRoot, { recursive: true })
    const savedHome = process.env.DSH_HOME; process.env.DSH_HOME = dataRoot
    try { plugin.apply({ on: (name, handler, options) => { hooks[name] = { handler, options } }, inject: (names, callback) => injections.push({ names, callback }), get: () => undefined }) } finally { if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome }
    const stream = hooks['llm/stream']; assert.deepEqual([stream.options.global, stream.options.prepend], [true, true])
    let iterated = 0
    const downstream = () => (async function* () { iterated += 1; yield { type: 'finish', reason: { kind: 'stop' } } })()
    const consume = async (request) => { const out = []; for await (const chunk of stream.handler(request, downstream)) out.push(chunk); return out }
    await assert.rejects(consume({ provider: 'openai', model: 'gpt-6-sol' }), (e) => e.code === 'MISSING_CREDENTIAL' && /not ready/.test(e.message))
    assert.equal(iterated, 0, 'before the service exists nothing reaches the adapter')
    await consume({ provider: 'opencode-go' }); assert.equal(iterated, 1, 'other providers pass through')
    const hostRecords = memoryRecords()
    const credentials = { readRecord: (k) => (assert.equal(k, 'llm-pi-ai/openai'), hostRecords.read()), modifyRecord: (_k, f) => hostRecords.modify(f), deleteRecord: () => hostRecords.remove() }
    let real = null; let refused = 0
    injections.find((i) => i.names.includes('credentials')).callback({ credentials, effect: () => {}, inject: () => {}, nexusController: { createSubscriptions: (ports) => { real = make(hostRecords, { stateDir: path.join(scratch, 'plugin-state'), records: ports.records }); const assertSendable = real.assertSendable; return { ...real, assertSendable: async (r) => { try { await assertSendable(r) } catch (e) { refused += 1; throw e } } } } } })
    await assert.rejects(consume({ provider: 'openai' }), (e) => e.code === 'MISSING_CREDENTIAL' && /not connected/.test(e.message))
    assert.deepEqual([iterated, refused], [1, 1], 'without a grant the adapter stream is never started')
    await hostRecords.modify(async () => ({ kind: 'grant', payload: { type: 'oauth', access: 'SIMHOSTaccess', refresh: 'SIMHOSTrefresh', expires: Date.now() + 3600e3, clientId: 'oaiapp_simulated', scopes: [Sub.PLAN_SCOPE] } }))
    assert.equal((await consume({ provider: 'openai' })).length, 1); assert.equal(iterated, 2)
    pass('billing guard: without a ChatGPT grant the route is refused even with OPENAI_API_KEY set (which the library alone would bill); the user\'s own API-key route is left alone')
  }

  // ── 6. refresh and re-authentication ──
  {
    const before = records.box.record.payload.expires
    records.box.record.payload.expires = Date.now() - 1000
    const n = openai.tokenCalls.length
    assert.equal((await service.refreshAccountModels()).ok, true)
    assert.equal(openai.tokenCalls[n].grant_type, 'refresh_token'); assert.equal(openai.tokenCalls[n].client_id, 'oaiapp_simulated')
    assert.equal(records.box.record.payload.access, SECRETS.access2); assert.equal(records.box.record.payload.refresh, SECRETS.refresh2, 'the rotated refresh token is saved'); assert.ok(records.box.record.payload.expires > before - 60000)
    assert.equal(openai.modelCalls.at(-1).authorization, 'Bearer ' + SECRETS.access2)
    records.box.record.payload.expires = Date.now() - 1000; openai.tokenStatus = 400
    assert.equal((await service.refreshAccountModels()).ok, false)
    openai.tokenStatus = 200
    const stale = await service.status(); assert.equal(stale.state, 'reauth-required'); noSecrets(stale, 'the status')
    assert.equal((await service.providerState('openai')).connected, false)
    await assert.rejects(service.assertSendable({ provider: 'openai' }), /sign in again/)
    await service.connect(); await visit(await browser((await service.status()).signIn.url))
    await waitFor('the new sign-in', async () => (await service.status()).state === 'connected' && (await service.status()).accountModels)
    assert.equal(service.observeFailure('subscription_sharing_usage_limit_exceeded'), false, 'a plan limit is not a sign-in problem')
    assert.equal(service.observeFailure('401 subscription_sharing_invalid_user'), true); assert.equal((await service.status()).state, 'reauth-required')
    await service.connect(); await visit(await browser((await service.status()).signIn.url))
    await waitFor('the second new sign-in', async () => (await service.status()).state === 'connected' && (await service.status()).accountModels)
    pass('tokens refresh through the library and rotate in the record; a dead refresh or revoked user asks to sign in again and blocks the route until then')
  }

  // ── 7. the request that would be sent ──
  {
    const store = { read: async () => (await records.read())?.payload, list: async () => [], modify: async (_i, f) => (await records.modify(async (c) => { const n = await f(c && c.payload); return n === undefined ? undefined : { kind: 'grant', payload: n } }))?.payload, delete: async () => {} }
    const models = createModels({ credentials: store, authContext: { env: async () => undefined, fileExists: async () => false } })
    models.setProvider(openaiProvider())
    const tools = ['read', 'write', 'bash'].map((name) => ({ name, description: name, parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } }))
    const send = async (id) => {
      let usage = null
      for await (const e of models.streamSimple(models.getModel('openai', id), { systemPrompt: 'You are a worker.', messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }], tools }, { reasoning: 'low', maxTokens: 4096 })) if (e.type === 'done') usage = e.message.usage
      return { ...openai.responseCalls.at(-1), usage }
    }
    const sent = await send('gpt-6-sol')
    assert.equal(sent.authorization, 'Bearer ' + records.box.record.payload.access)
    assert.equal(sent.body.store, false); assert.equal(sent.body.stream, true)
    for (const refused of ['max_output_tokens', 'temperature', 'prompt_cache_retention', 'previous_response_id', 'max_tool_calls', 'top_p']) assert.ok(!(refused in sent.body), 'OpenAI refuses ' + refused)
    assert.ok(!('tools' in sent.body), 'no top-level tools')
    assert.deepEqual(sent.body.input.filter((i) => i.type === 'additional_tools').flatMap((i) => i.tools.map((t) => t.name)), ['read', 'write', 'bash'])
    assert.ok(!sent.body.input.some((i) => i.role === 'system'), 'no system-role item')
    assert.deepEqual(sent.body.reasoning.effort, 'low')
    assert.deepEqual([sent.usage.input, sent.usage.cacheRead, sent.usage.output, sent.usage.reasoning], [60, 40, 7, 3])
    const older = await send('gpt-5.5')
    assert.ok(Array.isArray(older.body.tools) && older.body.tools.length === 3, 'an older model sends top-level tools, which OpenAI\'s plan route does not accept')
    const state = await service.providerState('openai')
    assert.ok(state.toolless.includes('gpt-5.5') && !state.toolless.includes('gpt-6-sol'))
    pass('request shape with the grant: store off, streaming, none of the refused fields (so no output limit), tools only as additional_tools; usage separates cached and reasoning tokens; older models are marked as unable to send tools')
  }

  // ── 8. Model Registry ──
  {
    const pi = openaiProvider().getModels()
    const llm = {
      listProviders: () => [{ id: 'openai', name: 'ChatGPT subscription' }, { id: 'opencode-go', name: 'OpenCode Go' }],
      listModels: async (p) => (p === 'openai' ? pi.map((m) => ({ provider: p, id: m.id, name: m.name })) : [{ provider: p, id: 'glm-5.3', name: 'GLM-5.3' }, { provider: p, id: 'muse-spark-1.3-contributor', name: 'Muse' }, { provider: p, id: 'kimi-k3', name: 'Kimi K3' }]),
      resolveModelInfo: async (p, m) => ({ name: m, context: { contextWindow: 200000 }, defaultMaxTokens: 32768, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }] } }),
    }
    const look = async (records_, s) => discoverCatalog(llm, { providerState: (id) => s.providerState(id) })
    const empty = memoryRecords(); const off = make(empty, { stateDir: path.join(scratch, 'registry-off') })
    const without = await look(empty, off); const gone = without.providers.find((p) => p.id === 'openai')
    assert.deepEqual([gone.connected, gone.models.length], [false, 0]); assert.match(gone.reason, /not connected/); assert.ok(without.providers.find((p) => p.id === 'opencode-go').connected)
    const on = (await look(records, service)).providers.find((p) => p.id === 'openai')
    assert.deepEqual(on.models.map((m) => m.model).sort(), ['gpt-5.5', 'gpt-6-sol'], 'DSH models, narrowed to what the account lists; no id is written into Nova')
    assert.match(on.models.find((m) => m.model === 'gpt-5.5').toolProblem, /cannot send tools/); assert.equal(on.models.find((m) => m.model === 'gpt-6-sol').toolProblem, undefined)
    for (const file of ['model-catalog.cjs', 'nova-settings.cjs']) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'config', 'nexus', file), 'utf8'), /gpt-\d|codex|claude/i, file + ' names no subscription model')

    const document = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'nexus', 'nova-models.json'), 'utf8'))
    const settings = S.createNovaSettings({ file: path.join(scratch, 'model-settings.json'), document, knownAgents: KNOWN_AGENTS, verification: 'optional' })
    const catalog = await look(records, service)
    const agents = { connected: true, agents: [{ id: 'opencode', name: 'opencode', ready: true }] }
    const slots = settings.view(catalog, agents).slots
    const assignments = {}; for (const [slot, s] of Object.entries(slots)) { const [g, r] = slot.split('.'); (assignments[g] ||= {})[r] = { ...s.value } }
    const plan = { provider: 'openai', model: 'gpt-6-sol', reasoningEffort: 'low' }
    for (const [g, r] of [['simple', 'primaryWorker'], ['complex', 'orchestrator'], ['complex', 'primaryWorker'], ['parallel', 'orchestrator'], ['parallel', 'primaryWorker'], ['parallel', 'secondaryWorker'], ['shared', 'classifier'], ['shared', 'reviewer']]) assignments[g][r] = { ...plan }
    const every = settings.save({ expectedRevision: 0, assignments, sentryAgents: ['opencode'] }, { catalog, agents })
    assert.equal(every.ok, true, JSON.stringify(every.problems))
    const mixed = JSON.parse(JSON.stringify(assignments)); mixed.complex.orchestrator = { provider: 'opencode-go', model: 'glm-5.3' }; mixed.shared.reviewer = { provider: 'openai', model: 'gpt-5.5' }
    const saved = settings.save({ expectedRevision: 1, assignments: mixed, sentryAgents: ['opencode'] }, { catalog, agents })
    assert.equal(saved.ok, true, 'mixed providers, and a model without tools may still review: ' + JSON.stringify(saved.problems))
    const toolless = JSON.parse(JSON.stringify(mixed)); toolless.simple.primaryWorker = { provider: 'openai', model: 'gpt-5.5' }
    const refused = settings.save({ expectedRevision: 2, assignments: toolless, sentryAgents: ['opencode'] }, { catalog, agents })
    assert.equal(refused.ok, false); assert.match(refused.problems.map((p) => p.slot + ' ' + p.message).join('; '), /simple\.primaryWorker .*cannot send tools/)

    const pinned = settings.snapshot(catalog)
    await service.disconnect()
    const after = await look(records, service)
    const invalid = settings.view(after, agents)
    assert.ok(invalid.slots['simple.primaryWorker'] && /not connected/.test(JSON.stringify(invalid)), 'the page names the disconnected routes')
    const blocked = settings.snapshotProblems(settings.snapshot(after), after, agents)
    assert.ok(blocked.length >= 6 && blocked.every((p) => !/openai/.test(p) || /not connected/.test(p)), blocked.join(' | '))
    assert.equal(pinned.assignments.simple.primaryWorker.provider, 'openai'); assert.equal(settings.snapshot(after).assignments.simple.primaryWorker.model, 'gpt-6-sol', 'a disconnect substitutes nothing')
    await assert.rejects(service.assertSendable({ provider: pinned.assignments.simple.primaryWorker.provider }), /not connected/)
    noSecrets(invalid, 'the settings view')
    pass('Model Registry: plan models appear only while signed in, for every role and mixed with other providers; tool-less models are refused as workers only; after Disconnect the routes are named invalid, a pinned task keeps its route and its next request is refused')
  }

  // ── 9. the managed route and upgrades ──
  {
    const settingsText = fs.readFileSync(path.join(ROOT, 'config', 'settings.yaml'), 'utf8').replace(/\r\n/g, '\n')
    const block = /^ {4}openai:\n {6}displayName: ChatGPT subscription\n/m
    assert.match(settingsText, block); assert.doesNotMatch(/^ {4}openai:\n((?: {6}.*\n)*)/m.exec(settingsText)[1], /apiKeyEnv|baseURL/)
    const pwsh = process.env.AIH_PWSH_HOST || path.join(process.env.NEXUS_RUNTIME_ROOT || '', 'runtime', 'pwsh', 'pwsh')
    if (!fs.existsSync(pwsh)) { console.log('SKIP: no PowerShell runtime for the upgrade check') } else {
      const quoted = (f) => "'" + f.replace(/'/g, "''") + "'"
      const sync = (file) => spawnSync(pwsh, ['-NoLogo', '-NoProfile', '-Command', "$ErrorActionPreference='Stop'; . " + quoted(path.join(ROOT, 'scripts', 'SettingsMigration.ps1')) + '; $null = Sync-AihManagedSettings -TemplatePath ' + quoted(path.join(ROOT, 'config', 'settings.yaml')) + ' -SettingsPath ' + quoted(file) + ' -ModelRegistryPath ' + quoted(path.join(ROOT, 'config', 'model-registry.json'))], { encoding: 'utf8' })
      const old = path.join(scratch, 'old-settings.yaml'); fs.writeFileSync(old, settingsText.replace(/ {4}# A ChatGPT plan[\s\S]*?displayName: ChatGPT subscription\n/, ''))
      assert.doesNotMatch(fs.readFileSync(old, 'utf8'), block)
      let run = sync(old); assert.equal(run.status, 0, run.stderr); assert.match(fs.readFileSync(old, 'utf8').replace(/\r\n/g, '\n'), block, 'an existing install gets the route')
      for (const mine of ['    openai:\n      displayName: My OpenAI\n      apiKeyEnv: OPENAI_API_KEY\n      baseURL: https://api.openai.com/v1\n', '    openai:\n      displayName: Mine\n']) {
        const file = path.join(scratch, 'own-settings.yaml'); const text = settingsText.replace(/ {4}# A ChatGPT plan[\s\S]*?displayName: ChatGPT subscription\n/, mine); fs.writeFileSync(file, text)
        run = sync(file); assert.equal(run.status, 0, run.stderr); const result = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); assert.ok(result.includes(mine)); assert.doesNotMatch(result, /ChatGPT subscription\n/)
      }
    }
    const page = fs.readFileSync(path.join(ROOT, 'ui', 'nexus-nova-chat', 'lib', 'client.js'), 'utf8')
    assert.match(page, /id: "nexus-subscriptions"/); assert.match(page, /Continue with ChatGPT/); assert.match(page, /signIn\.url\.startsWith\(SIGN_IN_PAGE\)/, 'only OpenAI\'s own page is linked')
    const claude = fs.readFileSync(path.join(ROOT, 'ui', 'nexus-nova-chat', 'lib', 'index.js'), 'utf8')
    assert.match(claude, /provider: 'anthropic', supported: false/)
    pass('the managed route has no key and no endpoint, reaches existing installs, and never overwrites a user\'s own openai route; Claude is shown as not available, with no button')
  }

  console.log('NexusSubscriptions: ' + passed + ' groups passed.')
}

main().then(() => { fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

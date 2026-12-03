'use strict'
// NexusModeNovaDefault.Tests.cjs — owner decision 2026-12-03: Nexus Nova is the default mode of a NEW (blank) conversation when the host reports
// production Nova available. Proves: a blank conversation is bound to Nova (host binding + Nova preset) without saving Nova as the DSH default;
// no binding when Nova is unavailable, the conversation is not blank, or the owner turned the default off by choosing an Engineering mode;
// choosing Nova turns it back on; a refused binding is tried once only.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const SOURCE = fs.readFileSync(path.join(__dirname, '../ui/nexus-mode-selector/lib/client.js'), 'utf8')
const settled = () => new Promise((resolve) => setTimeout(resolve, 30))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

function memoryStorage(initial = {}) {
  const m = new Map(Object.entries(initial))
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m }
}

async function harness({ available = true, blank = true, storage = memoryStorage(), refuseBinding = false } = {}) {
  const novaBound = new Set(); const posts = []; const conversationPosts = []
  const fetchStub = async (url, init) => {
    const body = JSON.parse((init && init.body) || '{}')
    if (String(url).startsWith('/nexus/nova-chat/conversation')) {
      if (init && init.method === 'POST') {
        conversationPosts.push(body)
        if (refuseBinding && body.enabled) return { ok: false, status: 409, json: async () => ({ ok: false, error: 'NOVA_DISABLED', message: 'refused' }) }
        if (body.enabled) novaBound.add(body.sessionId); else novaBound.delete(body.sessionId)
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { nova: novaBound.has(body.sessionId) } }) }
      }
      const sessionId = new URL(String(url), 'http://x').searchParams.get('sessionId')
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { sessionId, nova: novaBound.has(sessionId), available } }) }
    }
    posts.push({ url, body }); return { ok: true, status: 200, json: async () => ({}) }
  }
  let plugin
  vm.runInNewContext(SOURCE, { fetch: fetchStub, localStorage: storage, URL, window: { __ModuleLoader__: { load(def) { plugin = def.factory(() => ({})) } } } })
  let current = { current: 's', byId: { s: { id: 's', blank, projectionValues: { agentPreset: 'aih-engineering' } } } }
  const subscribers = new Set(); const selections = []; const registered = []
  const project = (id, preset) => { current = { ...current, byId: { ...current.byId, [id]: { ...current.byId[id], projectionValues: { agentPreset: preset } } } }; for (const fn of [...subscribers]) fn() }
  const agentPresets = {
    async list() { return { ok: true, value: { presets: [{ id: 'aih-engineering', name: 'Normal Engineering', isDefault: true }, { id: 'aih-nova-worker', name: 'Nexus Nova' }] } } },
    async select(sessionId, preset) { selections.push({ sessionId, preset }); project(sessionId, preset); return { ok: true, value: preset } },
  }
  const settings = { async update() { return { ok: true, value: {} } } }
  const scope = {
    slots: { inject(_n, fn) { return fn() }, register(spec, component) { registered.push({ spec, component }); return () => {} } },
    remote: { $on() { return () => {} }, agentPresets, settings },
    'remote.agentPresets': agentPresets, 'remote.settings': settings,
    sessions: { list: { getSnapshot: () => current, subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) } } },
    modelDirectories: { directoryFor() { return { load: async () => {}, select: async () => {}, store: { getSnapshot: () => ({ current: null }) } } } },
    inject(names, fn) { if (names.every((n) => Object.hasOwn(this, n))) fn(this) },
    get(n) { return this[n] }, provide(n, v) { this[n] = v }, effect() {},
  }
  plugin.apply(scope)
  const controls = registered.find((e) => e.spec.name === 'conversation.hero.agentPreset').spec.inject()
  await controls.load(); await settled(); await settled()
  const newBlankSession = async (id) => { current = { current: id, byId: { ...current.byId, [id]: { id, blank: true, projectionValues: { agentPreset: 'aih-engineering' } } } }; for (const fn of [...subscribers]) fn(); await settled(); await settled() }
  return { controls, scope, novaBound, posts, conversationPosts, selections, storage, newBlankSession, state: () => scope.nexusModeState.getSnapshot(), session: (id) => current.byId[id] }
}

async function main() {
  {
    const h = await harness()
    assert.equal(h.novaBound.has('s'), true, 'the blank conversation is bound to Nova on the host')
    assert.equal(h.session('s').projectionValues.agentPreset, 'aih-nova-worker', 'and carries the Nova preset')
    assert.equal(h.state().current, '__nexus-nova', 'the picker shows Nexus Nova')
    assert.equal(h.posts.filter((p) => p.url === '/nexus/mode-default.json').length, 0, 'Nova is never saved as the DSH default preset')
    pass('1. Nova available: a new blank conversation starts in Nexus Nova')
  }
  {
    const h = await harness({ available: false })
    assert.equal(h.novaBound.size, 0); assert.equal(h.selections.length, 0); assert.equal(h.state().current, 'aih-engineering')
    pass('2. Nova not available on the host: the Engineering default is kept, nothing is bound')
  }
  {
    const h = await harness({ blank: false })
    assert.equal(h.novaBound.size, 0); assert.equal(h.selections.length, 0)
    pass('3. a conversation with history is never switched to Nova')
  }
  {
    const h = await harness()
    await h.controls.select('aih-engineering')
    assert.equal(h.storage.getItem('nexus.mode.novaDefault'), 'off', 'choosing an Engineering mode turns the default off')
    assert.equal(h.novaBound.has('s'), false, 'and unbinds the still-blank conversation')
    await h.newBlankSession('t')
    assert.equal(h.novaBound.has('t'), false, 'the next new conversation stays in the chosen Engineering mode')
    await h.controls.select('__nexus-nova')
    assert.equal(h.storage.getItem('nexus.mode.novaDefault'), 'on', 'choosing Nova turns it back on')
    await h.newBlankSession('u')
    assert.equal(h.novaBound.has('u'), true, 'new conversations start in Nova again')
    pass('4. the owner\'s explicit choice wins and is remembered; choosing Nova restores the default')
  }
  {
    const h = await harness({ storage: memoryStorage({ 'nexus.mode.novaDefault': 'off' }) })
    assert.equal(h.novaBound.size, 0)
    pass('5. a remembered "off" keeps new conversations in Engineering')
  }
  {
    const h = await harness({ refuseBinding: true })
    const attempts = h.conversationPosts.filter((b) => b.enabled).length
    assert.equal(attempts, 1, 'one attempt')
    assert.ok(h.state().error, 'the refusal is visible')
    assert.equal(h.state().current, 'aih-engineering', 'the picker shows the real mode')
    await h.newBlankSession('s'); await settled()
    assert.equal(h.conversationPosts.filter((b) => b.enabled).length, 1, 'a refused default is not retried on session updates')
    pass('6. a refused Nova binding is tried once, shown, and not retried')
  }
  console.log(`NexusModeNovaDefault: ${passed}/6 passed`)
}
module.exports = main
if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1 })

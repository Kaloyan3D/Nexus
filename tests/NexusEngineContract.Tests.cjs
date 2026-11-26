'use strict'

/**
 * NexusEngineContract.Tests.cjs — Phase M3 (TASK-0040) client contract for
 * the shared engine mapping:
 *   - @nexus/controller publishes nexusEngineState (preferred profile engine
 *     plus the catalog's internal engine -> agent-preset map).
 *   - @nexus/mode-selector maps the Normal Engineering mode onto the engine's
 *     internal agent plane for NEW (blank) sessions only, and falls back to
 *     the unmodified mode id whenever the mapping is not provably available.
 * Fully OFFLINE: everything runs against in-memory stubs.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
let passed = 0
function pass(name) { passed++; console.log('PASS: ' + name) }

// The default for NEW sessions is saved through the Nexus-owned route (DSH 0.2 pins the preset registry
// from the home patch, so its settings namespace refuses writes). The sink is per makeModeScope().
let defaultPostSink = []
const routeFetch = async (url, init) => {
  assert.equal(url, '/nexus/mode-default.json')
  assert.equal(init && init.method, 'POST')
  defaultPostSink.push(JSON.parse(init.body).preset)
  return { ok: true, status: 200 }
}
function loadModule(relPath, requireMap) {
  let plugin = null
  const sandbox = {
    fetch: routeFetch,
    window: {
      __ModuleLoader__: {
        load(def) { plugin = def.factory((name) => (requireMap && requireMap[name] !== undefined) ? requireMap[name] : (() => ({}))) },
      },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(path.join(ROOT, relPath), 'utf8'), sandbox)
  return plugin
}

function makeModeScope(options) {
  const opts = options || {}
  const state = { current: opts.noSession ? undefined : 's', byId: {} }
  if (opts.noSession) {
    /* the pre-session hero posture: no current session at all */
  } else if (opts.session) {
    state.byId.s = { ...opts.session, id: 's' }
  } else {
    state.byId.s = { id: 's', blank: true, agentPreset: 'aih-engineering' }
  }
  const subscribers = new Set()
  const selectCalls = []
  const modelSelectCalls = []
  const defaultPatches = []
  defaultPostSink = defaultPatches
  let failSelection = opts.failSelection === true
  const scope = {
    slots: { inject(_name, fn) { return fn() }, register(spec, component) { scope._registered.push({ spec, component }); return () => {} } },
    // DSH 0.2.x: the selector talks to the injectable Remote namespaces.
    remote: {
      $on() { return () => {} },
      agentPresets: {
        async list() { return { ok: true, value: { presets: opts.installedPresets || [{ id: 'aih-engineering', name: 'Normal Engineering', isDefault: true }, { id: 'aih-deepseek', name: 'DeepSeek Only' }, { id: 'aih-muse', name: 'Muse Agent Plane' }] } } },
        async select(sessionId, preset) {
          if (failSelection) return { ok: false, error: { message: 'refused', details: {} } }
          selectCalls.push({ sessionId, agentPreset: preset })
          // The host confirms through the session projection; reproduce that push.
          state.byId = { ...state.byId, [sessionId]: { ...state.byId[sessionId], agentPreset: preset } }
          for (const fn of subscribers) fn()
          return { ok: true, value: preset }
        },
      },
      settings: { async update(_ns, patch) { defaultPatches.push(patch.selectedDefault); return { ok: true, value: {} } } },
    },
    sessions: {
      list: {
        getSnapshot: () => state,
        subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
      },
      noteAgentPreset(id, preset) {
        state.byId = { ...state.byId, [id]: { ...state.byId[id], agentPreset: preset } }
        for (const fn of subscribers) fn()
      },
    },
    modelDirectories: { directoryFor() { return { load: async () => {}, select: async (value) => { modelSelectCalls.push(value) }, store: { getSnapshot: () => ({ current: null }) } } } },
    'remote.agentPresets': null,
    'remote.settings': null,
    inject(names, fn) { if (names.every((name) => Object.hasOwn(this, name))) fn(this) },
    get(name) { return this[name] },
    provide(name, value) { this[name] = value },
    effect() {},
    _registered: [],
    _registeredSeat: null,
    _state: state,
    _selectCalls: selectCalls,
    _modelSelectCalls: modelSelectCalls,
    _defaultPatches: defaultPatches,
    _newSession(session) { state.byId[session.id] = session; state.current = session.id; for (const fn of subscribers) fn() },
  }
  scope['remote.agentPresets'] = scope.remote.agentPresets
  scope['remote.settings'] = scope.remote.settings
  return scope
}

function engineFacade(snapshot) {
  return { getSnapshot: () => snapshot, subscribe: () => () => {} }
}

function mutableEngineFacade(initial) {
  let snapshot = initial
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setSnapshot(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

async function settleAsyncWork() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function seatControls(scope) {
  const seatEntry = scope._registered.find((entry) => entry.spec.name === 'conversation.hero.agentPreset')
  if (!seatEntry) throw new Error('mode picker seat not registered')
  return seatEntry.spec.inject()
}

async function main() {
  // ── Part A: the mode selector ──────────────────────────────────────────
  const modePlugin = loadModule('ui/nexus-mode-selector/lib/client.js')
  const resolveEnginePreset = modePlugin.resolveEnginePreset
  assert.equal(typeof resolveEnginePreset, 'function')

  const museSnapshot = { engine: 'muse', engineAgentPreset: 'aih-muse', preferredProfileId: 'muse-spark-1.3-contributor', preferredRoute: { provider: 'meta-model-api', model: 'muse-spark-1.3-contributor' } }
  const known = new Set(['aih-engineering', 'aih-deepseek', 'aih-muse'])
  const facade = engineFacade(museSnapshot)

  assert.equal(resolveEnginePreset(facade, known, 'aih-engineering'), 'aih-muse')
  pass('A1: muse preferred maps the Normal Engineering mode onto aih-muse')
  assert.equal(resolveEnginePreset(facade, known, 'aih-deepseek'), 'aih-deepseek')
  pass('A2: the DeepSeek Only mode never maps (it is its own agent plane)')
  assert.equal(resolveEnginePreset(null, known, 'aih-engineering'), 'aih-engineering')
  pass('A3: an absent engine service maps to the unmodified mode id (pre-M3 behavior)')
  assert.equal(resolveEnginePreset(engineFacade(null), known, 'aih-engineering'), 'aih-engineering')
  pass('A4: a null engine snapshot maps to the unmodified mode id')
  assert.equal(resolveEnginePreset(engineFacade({ engine: 'dual', engineAgentPreset: null }), known, 'aih-engineering'), 'aih-engineering')
  pass('A5: a dual preference maps to the unmodified mode id')
  assert.equal(resolveEnginePreset(engineFacade({ engine: 'muse', engineAgentPreset: 'aih-muse', preferredRoute: null }), known, 'aih-engineering'), 'aih-engineering')
  pass('A5a: a Muse preference without a resolved route cannot select the Muse preset')
  assert.equal(resolveEnginePreset(engineFacade({ engine: 'muse', engineAgentPreset: 'Muse Plane!' }), known, 'aih-engineering'), 'aih-engineering')
  pass('A6: a malformed agent preset id maps to the unmodified mode id (fail closed)')
  assert.equal(resolveEnginePreset(engineFacade(museSnapshot), new Set(['aih-engineering', 'aih-deepseek']), 'aih-engineering'), 'aih-engineering')
  pass('A7: a host without the aih-muse preset maps to the unmodified mode id')

  {
    const scope = makeModeScope({})
    scope.nexusEngineState = facade
    modePlugin.apply(scope)
    const controls = seatControls(scope)
    await controls.load()
    await controls.select('aih-engineering')
    assert.equal(JSON.stringify(scope._selectCalls), JSON.stringify([{ sessionId: 's', agentPreset: 'aih-muse' }]))
    pass('A8: a muse preference applies the aih-muse agent plane to the blank session')
    assert.deepEqual(scope._defaultPatches, ['aih-engineering'])
    pass('A9: the persisted default stays the user-facing mode id')
    assert.equal(scope._state.byId.s.agentPreset, 'aih-muse')
    pass('A10: the host-confirmed session summary carries the applied agent plane')
    assert.deepEqual(scope._modelSelectCalls, [{ provider: 'meta-model-api', model: 'muse-spark-1.3-contributor' }])
    pass('A10a: Muse mode synchronizes the configured Muse route instead of the legacy DeepSeek route')
    assert.equal(scope.nexusModeState.getSnapshot().current, 'aih-engineering')
    pass('A11: the visible mode remains Normal Engineering (display unchanged)')
  }

  {
    const scope = makeModeScope({ noSession: true })
    scope.nexusEngineState = facade
    modePlugin.apply(scope)
    const controls = seatControls(scope)
    await controls.load()
    scope._newSession({ id: 's2', blank: true, agentPreset: 'aih-engineering' })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(JSON.stringify(scope._selectCalls), JSON.stringify([{ sessionId: 's2', agentPreset: 'aih-muse' }]))
    pass('A12: a muse preference auto-applies the engine plane to a NEW blank session without an explicit re-selection')
    scope._newSession({ id: 's3', blank: false, agentPreset: 'aih-engineering' })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(scope._selectCalls.length, 1)
    pass('A13: a non-blank session keeps its existing plane (the engine applies from the next session)')
  }

  {
    const openCode = engineFacade({ ...museSnapshot, preferredProfileId: 'muse-spark-1.3-contributor-opencode', preferredRoute: { provider: 'opencode-go', model: 'muse-spark-1.3-contributor' } })
    const scope = makeModeScope({})
    scope.nexusEngineState = openCode
    modePlugin.apply(scope)
    const controls = seatControls(scope)
    await controls.load()
    await controls.select('aih-engineering')
    assert.deepEqual(scope._modelSelectCalls, [{ provider: 'opencode-go', model: 'muse-spark-1.3-contributor' }])
    pass('A13a: OpenCode Go Muse selection synchronizes the OpenCode Go session route')
  }

  {
    const scope = makeModeScope({ installedPresets: [{ id: 'aih-engineering', name: 'Normal Engineering', isDefault: true }, { id: 'aih-deepseek', name: 'DeepSeek Only' }] })
    scope.nexusEngineState = facade
    modePlugin.apply(scope)
    const controls = seatControls(scope)
    await controls.load()
    await controls.select('aih-engineering')
    assert.deepEqual(scope._selectCalls, [])
    pass('A14: on a host without the muse preset the mode applies exactly as before (no engine plane, no error)')
  }

  {
    const dualSnapshot = { engine: 'dual', engineAgentPreset: null, preferredProfileId: 'glm-codex' }
    const reactiveEngine = mutableEngineFacade(dualSnapshot)
    const scope = makeModeScope({})
    const controller = modePlugin.createModeController(scope)
    controller.attachEngineState(reactiveEngine)
    await controller.load()
    await settleAsyncWork()
    assert.deepEqual(scope._selectCalls, [])

    reactiveEngine.setSnapshot(museSnapshot)
    await settleAsyncWork()
    assert.equal(JSON.stringify(scope._selectCalls), JSON.stringify([{ sessionId: 's', agentPreset: 'aih-muse' }]))
    assert.equal(scope._state.byId.s.agentPreset, 'aih-muse')
    pass('A15: a live Dual -> Muse profile transition re-composes the existing blank session onto aih-muse')

    reactiveEngine.setSnapshot(dualSnapshot)
    await settleAsyncWork()
    assert.equal(JSON.stringify(scope._selectCalls), JSON.stringify([
      { sessionId: 's', agentPreset: 'aih-muse' },
      { sessionId: 's', agentPreset: 'aih-engineering' },
    ]))
    assert.equal(scope._state.byId.s.agentPreset, 'aih-engineering')
    pass('A16: a live Muse -> Dual profile transition re-composes the blank session back onto aih-engineering')

    controller.dispose()
    assert.equal(reactiveEngine.listenerCount(), 0)
    reactiveEngine.setSnapshot(museSnapshot)
    await settleAsyncWork()
    assert.equal(scope._selectCalls.length, 2)
    pass('A17: disposing the mode controller unsubscribes the engine-state listener')
  }

  {
    const dualSnapshot = { engine: 'dual', engineAgentPreset: null, preferredProfileId: 'glm-codex' }
    const reactiveEngine = mutableEngineFacade(dualSnapshot)
    const scope = makeModeScope({ session: { blank: false, agentPreset: 'aih-engineering' } })
    const controller = modePlugin.createModeController(scope)
    controller.attachEngineState(reactiveEngine)
    await controller.load()

    reactiveEngine.setSnapshot(museSnapshot)
    await settleAsyncWork()
    assert.deepEqual(scope._selectCalls, [])

    scope._newSession({ id: 's2', blank: true, agentPreset: 'aih-engineering' })
    await settleAsyncWork()
    assert.equal(JSON.stringify(scope._selectCalls), JSON.stringify([{ sessionId: 's2', agentPreset: 'aih-muse' }]))
    pass('A18: an engine change never rewrites non-blank history and applies Muse to the next blank session')
    controller.dispose()
  }

  // ── Part A-Nova: the Nexus Nova mode has its own preset and is independent of the Engineering engine mapping ──
  {
    const withNova = [{ id: 'aih-engineering', name: 'Normal Engineering', isDefault: true }, { id: 'aih-deepseek', name: 'DeepSeek Only' }, { id: 'aih-muse', name: 'Muse Agent Plane' }, { id: 'aih-nova-worker', name: 'Nexus Nova' }]
    const novaHost = (calls, bound = new Set()) => async (sessionId, enabled) => {
      if (enabled === undefined) return { nova: bound.has(sessionId) }
      calls.push({ sessionId, enabled }); if (enabled) bound.add(sessionId); else bound.delete(sessionId)
      return { nova: enabled }
    }
    const presetsOf = (scope) => scope._selectCalls.map((c) => c.agentPreset)
    {
      // a Muse engine preference is active: choosing Nova must still end on the Nova preset, and nothing may move it back
      const calls = []; const scope = makeModeScope({ installedPresets: withNova })
      const controller = modePlugin.createModeController(scope, novaHost(calls))
      await controller.load(); await settleAsyncWork()
      await controller.select(modePlugin.NEXUS_NOVA_OPTION); await settleAsyncWork()
      assert.deepEqual(calls, [{ sessionId: 's', enabled: true }]); assert.deepEqual(presetsOf(scope), ['aih-nova-worker'])
      assert.deepEqual(scope._defaultPatches, [], 'Nova is never saved as the default mode'); assert.deepEqual(scope._modelSelectCalls, [], 'no model is selected for a Nova conversation')
      const reactive = mutableEngineFacade(museSnapshot); controller.attachEngineState(reactive); await settleAsyncWork(); reactive.setSnapshot({ engine: 'dual', engineAgentPreset: null }); await settleAsyncWork()
      assert.deepEqual(presetsOf(scope), ['aih-nova-worker'], 'an Engineering profile change never moves a Nova conversation')
      await controller.select('aih-deepseek'); await settleAsyncWork()
      assert.deepEqual(calls[1], { sessionId: 's', enabled: false }); assert.equal(scope._state.byId.s.agentPreset, 'aih-deepseek', 'leaving Nova on a blank session restores an Engineering plane')
      controller.dispose()
      pass('A19: choosing Nexus Nova binds the blank conversation and puts it on the Nova preset; Engineering engine changes never move it; leaving it unbinds first')
    }
    {
      // a conversation already on the Nova preset, before the host has answered whether it is bound
      const scope = makeModeScope({ installedPresets: withNova, session: { blank: true, agentPreset: 'aih-nova-worker' } })
      // only the "is it Nova?" lookup stays unanswered; a mode change would be answered at once, so a wrong auto-apply would be observable
      const changes = []
      const controller = modePlugin.createModeController(scope, (id, enabled) => (enabled === undefined ? new Promise(() => {}) : (changes.push({ id, enabled }), Promise.resolve({ nova: enabled }))))
      controller.attachEngineState(mutableEngineFacade(museSnapshot))
      await controller.load(); await settleAsyncWork(); scope._newSession({ id: 's2', blank: true, agentPreset: 'aih-nova-worker' }); await settleAsyncWork()
      assert.deepEqual(scope._selectCalls, [], 'the engine auto-apply never rewrites a Nova session'); assert.deepEqual(changes, [], 'and never unbinds one')
      controller.dispose()
      pass('A20: a session on the Nova preset is never auto-switched to an Engineering plane, even before the host answers')
    }
    {
      const calls = []; const bound = new Set(); const scope = makeModeScope({ installedPresets: withNova, failSelection: true })
      const controller = modePlugin.createModeController(scope, novaHost(calls, bound))
      await controller.load(); await settleAsyncWork()
      await controller.select(modePlugin.NEXUS_NOVA_OPTION); await settleAsyncWork()
      assert.deepEqual(calls, [{ sessionId: 's', enabled: true }, { sessionId: 's', enabled: false }]); assert.equal(bound.size, 0)
      controller.dispose()
      pass('A21: if the host refuses the Nova preset the binding is removed again: a conversation is never half Nova, half Engineering')
    }
  }

  // ── Part B: the controller's engine bridge ─────────────────────────────
  const runtimeRoot = fs.existsSync(path.join(ROOT, 'app', 'node_modules', 'react'))
    ? ROOT
    : (process.env.NEXUS_RUNTIME_ROOT || path.join(require('node:os').homedir(), '.local', 'share', 'nexus'))
  const requireFromApp = require('node:module').createRequire(path.join(runtimeRoot, 'app', 'package.json'))
  const controller = loadModule('ui/nexus-controller/lib/client.js', {
    react: requireFromApp('react'),
    'react/jsx-runtime': requireFromApp('react/jsx-runtime'),
  })
  assert.equal(typeof controller.publishNexusEngineState, 'function')
  assert.equal(typeof controller.nexusEngineStateSnapshot, 'function')
  assert.equal(typeof controller.subscribeNexusEngine, 'function')

  controller.publishNexusEngineState(null)
  assert.equal(controller.nexusEngineStateSnapshot(), null)
  pass('B1: with no editor state the shared snapshot is null (no mapping)')
  const editorState = {
    preferredProfile: { id: 'muse-spark-1.3-contributor', displayName: 'Muse Spark 1.3 Contributor' },
    nexusProfiles: [
      { id: 'glm-codex', engine: 'dual' },
      { id: 'deepseek-codex', engine: 'dual' },
      { id: 'muse-spark-1.3-contributor', engine: 'muse' },
    ],
    engineAgentPresets: { muse: 'aih-muse' },
    preferredRoute: { provider: 'meta-model-api', model: 'muse-spark-1.3-contributor' },
  }
  let announced = 0
  const detach = controller.subscribeNexusEngine(() => { announced += 1 })
  controller.publishNexusEngineState(editorState)
  assert.equal(JSON.stringify(controller.nexusEngineStateSnapshot()), JSON.stringify({ engine: 'muse', engineAgentPreset: 'aih-muse', preferredProfileId: 'muse-spark-1.3-contributor', preferredRoute: { provider: 'meta-model-api', model: 'muse-spark-1.3-contributor' } }))
  assert.ok(announced >= 1)
  pass('B2: the muse preference publishes engine=muse with the catalog agent-preset binding')
  controller.publishNexusEngineState({ ...editorState, preferredProfile: { id: 'glm-codex', displayName: 'GLM Codex' } })
  assert.equal(JSON.stringify(controller.nexusEngineStateSnapshot()), JSON.stringify({ engine: 'dual', engineAgentPreset: null, preferredProfileId: 'glm-codex', preferredRoute: null }))
  pass('B3: a dual preference publishes engine=dual with NO agent-preset mapping')
  detach()
  controller.publishNexusEngineState({ ...editorState, engineAgentPresets: { muse: 'Bad Id!' } })
  assert.equal(controller.nexusEngineStateSnapshot().engineAgentPreset, null)
  pass('B4: a malformed catalog binding publishes no mapping (fail closed downstream)')

  {
    const provided = {}
    const fakeCtx = {
      provide(name, value) { provided[name] = value },
      effect(fn) { return () => {} },
      inject(deps, callback) { for (const name of deps) void name },
      slots: { inject() {}, register() { return () => {} } },
    }
    controller.apply(fakeCtx)
    assert.ok(provided.nexusEngineState, 'controller publishes the shared nexusEngineState service')
    assert.equal(typeof provided.nexusEngineState.getSnapshot, 'function')
    assert.equal(typeof provided.nexusEngineState.subscribe, 'function')
    pass('B5: the controller apply() publishes the nexusEngineState service')
  }

  console.log('SUITE RESULT: PASS ' + passed + ' | FAIL 0 | total ' + passed)
}

main().catch((error) => {
  console.error('SUITE RESULT: PASS ' + passed + ' | FAIL 1 | total ' + (passed + 1))
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})

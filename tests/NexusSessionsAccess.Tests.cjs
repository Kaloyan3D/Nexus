'use strict'
/**
 * The three transport guards that read DSH's `sessions` service (Routing-Integrity, Nova-WorkerPlane, Nova-CompactionAlign) on the REAL pinned
 * Cordis. None declares `inject`, on purpose: a required dependency unloads the plugin while the service is missing, and an unloaded guard lets
 * requests through. They must therefore read the service with `ctx.get('sessions')`, never as `ctx.sessions`, which throws "cannot get
 * property "sessions" without inject" on a real Cordis context (it did, in Routing-Integrity's unbound-session branch).
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
const CORDIS = ROOT && path.join(ROOT, 'app', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
if (!CORDIS || !fs.existsSync(CORDIS)) { console.log('SKIP: NexusSessionsAccess needs NEXUS_RUNTIME_ROOT with the pinned DSH app'); process.exit(0) }
const { Context } = require(CORDIS)
const repo = path.join(__dirname, '..')
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

// an install root with an EMPTY binding registry: every Engineering/Muse session is unbound
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sessions-access-'))
fs.mkdirSync(path.join(scratch, 'data', 'routing'), { recursive: true })
fs.writeFileSync(path.join(scratch, 'data', 'routing', 'session-bindings.json'), JSON.stringify({ schemaVersion: 1, bindings: {} }))
const previousRoot = process.env.AIH_INSTALL_ROOT
process.env.AIH_INSTALL_ROOT = scratch

const SESSIONS = {
  'nova-bound': { id: 'nova-bound', header: { agentPreset: 'aih-nova-worker' } },
  'nova-unbound': { id: 'nova-unbound', header: { agentPreset: 'aih-nova-worker' } },
  'muse-1': { id: 'muse-1', header: { agentPreset: 'aih-muse' } },
  'other-1': { id: 'other-1', header: { agentPreset: 'code' } },
}
const TARGET = { provider: 'opencode-go', model: 'muse', reasoningEffort: 'medium' }

async function host({ withSessions = true, plugins }) {
  const app = new Context()
  if (withSessions) app.plugin({ name: 'fake-dsh-sessions', apply(ctx) { ctx.provide('sessions', { get: (id) => SESSIONS[id] }) } })
  app.plugin({ name: 'fake-nova-target', apply(ctx) { ctx.on('nova/worker-target', (id, next) => (id === 'nova-bound' ? TARGET : next())) } })
  for (const plugin of plugins) app.plugin(plugin.module, plugin.config || {})
  await new Promise((resolve) => setTimeout(resolve, 20))
  const send = (request) => { try { return { result: app.waterfall('llm/stream', request, () => 'sent') } } catch (error) { return { error } } }
  return { app, send }
}
const integrity = { module: require('../config/Routing-Integrity.cjs') }
const worker = { module: require('../config/Nova-WorkerPlane.cjs') }
const align = { module: require('../config/Nova-CompactionAlign.cjs'), config: { providers: '["opencode-go"]' } }
const noInjectError = (outcome) => assert.ok(!(outcome.error && /without inject/.test(String(outcome.error.message))), outcome.error && outcome.error.stack)

;(async () => {
  try {
    // ── the pinned Cordis really refuses the property read ──
    {
      const app = new Context(); let read = null
      app.plugin({ name: 'fake-dsh-sessions', apply(ctx) { ctx.provide('sessions', { get: () => null }) } })
      app.plugin({ name: 'probe', apply(ctx) { ctx.on('probe', () => { const got = typeof ctx.get('sessions'); let prop; try { prop = typeof ctx.sessions } catch (error) { prop = error.message } read = { got, prop } }) } })
      await new Promise((resolve) => setTimeout(resolve, 20)); app.emit('probe')
      assert.deepEqual(read, { got: 'object', prop: 'cannot get property "sessions" without inject' })
      pass('pinned Cordis: ctx.get(\'sessions\') reads the service without inject; ctx.sessions throws')
    }

    // ── Routing-Integrity ──
    {
      const { send } = await host({ plugins: [integrity] })
      for (const id of ['muse-1', 'other-1']) {
        const outcome = send({ sessionId: id, provider: 'opencode-go', model: 'muse' })
        noInjectError(outcome)
        assert.equal(outcome.error && outcome.error.code, 'nexus-routing-integrity-violation', id)
        assert.match(outcome.error.message, /Task: unbound; Engine: (aih-muse|code)\./)
      }
      assert.deepEqual(send({ sessionId: 'nova-bound', provider: 'opencode-go', model: 'muse' }), { result: 'sent' }, 'Nova is asserted by the Nova adapter')
      assert.deepEqual(send({ sessionId: 'nova_ctl_' + 'a'.repeat(24), provider: 'opencode-go', model: 'muse' }), { result: 'sent' }, 'a Nova Controller call has no DSH session')
      assert.deepEqual(send({ sessionId: 'muse-1', purpose: 'session-title', provider: 'x', model: 'y' }), { result: 'sent' })
      const bare = await host({ withSessions: false, plugins: [integrity] })
      const outcome = bare.send({ sessionId: 'muse-1', provider: 'opencode-go', model: 'muse' })
      noInjectError(outcome); assert.equal(outcome.error && outcome.error.code, 'nexus-routing-integrity-violation', 'no sessions service: refused, never let through')
      pass('Routing-Integrity on real Cordis: an unbound non-Nova request is refused with a routing error (not an inject error), also without the sessions service; Nova, Controller calls and titles pass')
    }

    // ── Nova-WorkerPlane ──
    {
      const { send } = await host({ plugins: [worker] })
      const refused = send({ sessionId: 'nova-unbound', provider: 'opencode-go', model: 'muse' })
      noInjectError(refused); assert.equal(refused.error && refused.error.code, 'nova-session-not-bound')
      assert.deepEqual(send({ sessionId: 'nova-bound', provider: 'opencode-go', model: 'muse' }), { result: 'sent' })
      assert.deepEqual(send({ sessionId: 'other-1', provider: 'x', model: 'y' }), { result: 'sent' }, 'another preset is not this plane\'s')
      pass('Nova-WorkerPlane on real Cordis: reads sessions without inject; an unbound Nova session is refused, a bound one passes')
    }

    // ── Nova-CompactionAlign ──
    {
      const { app, send } = await host({ plugins: [align] })
      const seen = []; app.on('nova/experiment-compaction-effort', (event) => seen.push(event))
      const request = { sessionId: 'nova-bound', purpose: 'compaction', provider: 'opencode-go', model: 'muse' }
      const outcome = send(request); noInjectError(outcome)
      assert.deepEqual(outcome, { result: 'sent' }); assert.equal(request.reasoningEffort, 'medium'); assert.equal(seen.at(-1).reason, 'aligned')
      const muse = { sessionId: 'muse-1', purpose: 'compaction', provider: 'opencode-go', model: 'muse' }; send(muse); assert.equal(muse.reasoningEffort, undefined)
      pass('Nova-CompactionAlign on real Cordis: reads sessions without inject; aligns only the Nova compaction request')
    }

    // ── no guard reads the property ──
    for (const file of ['config/Routing-Integrity.cjs', 'config/Nova-WorkerPlane.cjs', 'config/Nova-CompactionAlign.cjs']) {
      const code = fs.readFileSync(path.join(repo, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      const reads = code.match(/ctx\.sessions\b/g) || []
      assert.ok(reads.length <= 1 && (!reads.length || /typeof ctx\.get === 'function' \? ctx\.get\('sessions'\) : ctx\.sessions/.test(code)), file + ': ctx.sessions is read outside the plain-object fallback')
      assert.ok(!/inject\s*:/.test(code), file + ': a required inject would unload the guard while the service is missing')
    }
    pass('no guard reads ctx.sessions on a Cordis context (only the plain-object fallback when ctx.get is absent), and none declares inject')
    console.log('NexusSessionsAccess: ' + passed + ' groups passed.')
  } finally {
    if (previousRoot === undefined) delete process.env.AIH_INSTALL_ROOT; else process.env.AIH_INSTALL_ROOT = previousRoot
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})().catch((error) => { console.error('FAIL: ' + (error && error.stack || error)); process.exitCode = 1 })

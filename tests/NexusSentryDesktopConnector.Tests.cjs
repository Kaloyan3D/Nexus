'use strict'

/**
 * R4/R5 — the production desktop connector, offline: socket discovery by Sentry's own rule from the OPERATOR's home/temp directory, the read-only
 * broker handshake, reuse of a running app, background start with verified readiness (welcome + approved product version + runtime connected),
 * every failure path, single-flight starts, gated CLI calls (an unready Sentry answers a definite refusal and nothing is sent), and laziness end to end:
 * a deterministic-only task never asks for Sentry, a risk-escalated one does. A fake broker speaks the real NDJSON protocol on a temporary socket.
 */
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const D = require('../config/nexus/sentry-desktop-connector.cjs')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const tmpRoot = fs.mkdtempSync(path.join('/tmp', 'nsd-'))   // short: Unix socket paths are limited to ~104 bytes on macOS
const DUMMY = path.join(fs.mkdtempSync(path.join(tmpRoot, 'x-')), 'sentry'); fs.writeFileSync(DUMMY, '#!/bin/sh\nexit 1\n', { mode: 0o755 })   // an allowlisted launcher name (never run: these groups use no CLI call)

/** A fake desktop broker: welcome { protocolVersion 1, product }, then `runtime:status` with the configured connection state. */
function fakeBroker(sock, state) {
  const server = net.createServer((s) => {
    let buf = ''; let greeted = false
    s.on('data', (d) => {
      buf += d; let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const f = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
        if (!greeted) { greeted = true; state.hellos.push(f); s.write(JSON.stringify(state.refuse ? { type: 'error', code: 'CLIENT_REFUSED' } : { type: 'welcome', protocolVersion: state.protocol || 1, product: { name: 'Sentry', version: state.version } }) + '\n'); continue }
        if (f.command === 'runtime:status') s.write(JSON.stringify({ type: 'response', id: f.id, ok: true, result: { hostPlatform: 'macos', executionMode: 'lima', instance: 'sentry-linux', connected: state.connected(), hello: { runtimeVersion: state.version } } }) + '\n')
        else s.write(JSON.stringify({ type: 'response', id: f.id, ok: false, error: { code: 'UNKNOWN' } }) + '\n')
      }
    })
  })
  return new Promise((r) => server.listen(sock, () => r(server)))
}
const close = (srv) => new Promise((r) => (srv ? srv.close(() => r()) : r()))

async function main() {
  // ── discovery: Sentry's own rule (cli-ipc.ts), from the operator's HOME/TMPDIR ──
  {
    const sentryRule = (home, tmp) => path.join(tmp, 'sentry-cli-v1-' + crypto.createHash('sha1').update(path.join(home, '.local', 'share').toLowerCase() + '/sentry/launcher', 'utf8').digest('hex').slice(0, 12) + '.sock')
    assert.equal(D.socketPathFor({ home: '/Users/Alice', tmpdir: '/var/folders/xy/T/' }), sentryRule('/Users/Alice', '/var/folders/xy/T/'))
    assert.notEqual(D.socketPathFor({ home: '/Users/alice', tmpdir: '/t/' }), D.socketPathFor({ home: '/Users/alice', tmpdir: '/other/' }), 'TMPDIR is part of the path')
    assert.equal(D.socketPathFor({ home: '/Users/Alice', tmpdir: '/t/' }), D.socketPathFor({ home: '/users/alice', tmpdir: '/t/' }), 'the scope is case-insensitive like Sentry\'s')
    assert.throws(() => D.socketPathFor({ home: 'relative', tmpdir: '/t' }))
    pass('discovery: the socket path is Sentry\'s own rule over the operator\'s HOME and TMPDIR (a host\'s isolated ones would miss it)')
  }

  // ── readiness ──
  const sock = path.join(tmpRoot, 'b.sock')
  const mk = (extra) => D.createDesktopConnector({ home: '/Users/op', tmpdir: tmpRoot + '/', socketPath: sock, launcher: DUMMY, timing: { handshakeMs: 800, readyTimeoutMs: 1500, pollMs: 50, readyCacheMs: 10000 }, ...extra })
  {
    const state = { version: '2.0.4', connected: () => true, hellos: [] }
    const srv = await fakeBroker(sock, state); let opened = 0
    const c = mk({ opener: async () => { opened += 1 } })
    const r = await c.ensureReady()
    assert.equal(r.ok, true); assert.equal(r.reused, true); assert.equal(r.version, '2.0.4'); assert.equal(r.instance, 'sentry-linux'); assert.equal(opened, 0, 'a running app is reused, never started again')
    assert.equal(state.hellos[0].client.type, 'cli'); assert.equal(state.hellos[0].protocolVersion, 1)
    assert.equal((await c.ensureReady()).cached, true, 'readiness is cached for a short period (no handshake per call)')
    await close(srv)
    pass('a running, approved, connected app is reused (no start); readiness is cached')
  }
  {
    const state = { version: '2.0.4', connected: () => true, hellos: [] }; let srv = null; let opened = 0
    const c = mk({ opener: async () => { opened += 1; setTimeout(async () => { srv = await fakeBroker(sock, state) }, 150) } })
    const [a, b] = await Promise.all([c.ensureReady(), c.ensureReady()])
    assert.equal(a.ok, true); assert.equal(a.started, true); assert.equal(b.ok, true); assert.equal(opened, 1, 'single flight: one start for concurrent callers')
    await close(srv)
    pass('not running → the installed app is started in the background ONCE and the connector waits for verified readiness')
  }
  {
    const c = mk({ autoStart: false, opener: async () => { throw new Error('must not start') } })
    const r = await c.ensureReady(); assert.deepEqual([r.ok, r.code, r.reason], [false, 'SENTRY_UNAVAILABLE', 'NOT_RUNNING'])
    const n = D.createDesktopConnector({ home: '/Users/op', tmpdir: tmpRoot + '/', socketPath: sock, launcher: DUMMY, appPath: path.join(tmpRoot, 'NoSuch.app'), timing: { handshakeMs: 300, readyTimeoutMs: 300, pollMs: 50 } })
    const r2 = await n.ensureReady(); assert.deepEqual([r2.ok, r2.reason], [false, 'APP_NOT_INSTALLED'])
    const f = mk({ opener: async () => { throw new Error('LaunchServices refused') } })
    const r3 = await f.ensureReady(); assert.deepEqual([r3.ok, r3.reason], [false, 'START_FAILED']); assert.match(r3.message, /LaunchServices refused/)
    const t = mk({ opener: async () => {} })
    const r4 = await t.ensureReady(); assert.deepEqual([r4.ok, r4.reason], [false, 'READINESS_TIMEOUT'])
    pass('failures stop with SENTRY_UNAVAILABLE and the reason: start disabled, app not installed, start failed, readiness timeout')
  }
  {
    const state = { version: '2.0.3', connected: () => true, hellos: [] }; const srv = await fakeBroker(sock, state); let opened = 0
    const r = await mk({ opener: async () => { opened += 1 } }).ensureReady()
    assert.deepEqual([r.ok, r.reason], [false, 'VERSION_NOT_APPROVED']); assert.match(r.message, /2\.0\.3 is not an approved product version/); assert.equal(opened, 0)
    await close(srv)
    let connected = false; const state2 = { version: '2.0.4', connected: () => connected, hellos: [] }; const srv2 = await fakeBroker(sock, state2)
    setTimeout(() => { connected = true }, 200)
    let opened2 = 0; const r2 = await mk({ opener: async () => { opened2 += 1 } }).ensureReady(); assert.equal(r2.ok, true, JSON.stringify(r2))
    assert.equal(connected, true, 'ready only once the runtime is connected'); assert.equal(opened2, 0, 'a running app is never started again while its runtime connects')
    connected = false; const r2b = await mk({ opener: async () => { opened2 += 1 }, timing: { handshakeMs: 400, readyTimeoutMs: 400, pollMs: 50 } }).ensureReady()
    assert.deepEqual([r2b.ok, r2b.reason, opened2], [false, 'READINESS_TIMEOUT', 0], 'a runtime that never connects is never ready')
    await close(srv2)
    const state3 = { version: '2.0.4', connected: () => true, hellos: [], refuse: true }; const srv3 = await fakeBroker(sock, state3)
    const r3 = await mk({ opener: async () => {} }).ensureReady(); assert.deepEqual([r3.ok, r3.reason], [false, 'HANDSHAKE_REFUSED'])
    await close(srv3)
    pass('an unapproved version is refused (never started over); a runtime that is not connected yet is waited for; a refused handshake stops')
  }

  // ── the gated adapter: nothing is sent while Sentry is not ready; the CLI child gets the operator's HOME/TMPDIR, argv `cli … --json` ──
  {
    const calls = []
    const runner = async ({ executable, argv, env }) => { calls.push({ executable, argv, env }); return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: 1, command: 'capabilities', ok: true, data: {} }), stderr: '' } }
    const launcherDir = fs.mkdtempSync(path.join(tmpRoot, 'l-')); const launcher = path.join(launcherDir, 'sentry'); fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 })
    const off = D.createDesktopConnector({ home: '/Users/op', tmpdir: tmpRoot + '/', socketPath: sock, launcher, autoStart: false, runner, timing: { handshakeMs: 300 } })
    const refused = await off.cli.capabilities()
    assert.deepEqual([refused.kind, refused.code, refused.notRunning], ['refused', 'SENTRY_DESKTOP_NOT_RUNNING', true]); assert.equal(calls.length, 0, 'nothing reached the CLI')
    const state = { version: '2.0.4', connected: () => true, hellos: [] }; const srv = await fakeBroker(sock, state)
    const on = D.createDesktopConnector({ home: '/Users/op', tmpdir: tmpRoot + '/', socketPath: sock, launcher, runner, timing: { handshakeMs: 800 } })
    await on.cli.capabilities()
    assert.equal(calls.length, 1); assert.deepEqual(calls[0].argv, ['cli', 'capabilities', '--json']); assert.equal(calls[0].env.HOME, '/Users/op'); assert.equal(calls[0].env.TMPDIR, tmpRoot + '/')
    assert.ok(!Object.keys(calls[0].env).some((k) => /^SENTRY_CLI_(TRANSPORT|PIPE_PATH)$/.test(k)), 'no transport override ever reaches the CLI')
    assert.equal(typeof on.cli._runStartArgs, 'function', 'local helpers are not gated')
    assert.equal(on.lima.limaHome, '/Users/op/Library/Application Support/Sentry/lima'); assert.match(on.lima.limactl, /Sentry\.app\/Contents\/Resources\/lima\/bin\/limactl$/)
    await close(srv)
    pass('gated adapter: an unready Sentry is a definite refusal with nothing sent; the CLI child gets the operator HOME/TMPDIR and `cli … --json`; the guest probe targets the app\'s own Lima')
  }

  // ── R5 laziness, end to end on the real Controller: deterministic-only never asks for Sentry; a risk-escalated task does ──
  {
    let ensures = 0; let opened = 0
    const OWNER = localOwnerPrincipal('gui')
    const state = { version: '2.0.4', connected: () => true, hellos: [] }; let srv = null
    const c = await F.boot(F.scratchDir(), {
      noFeature: true,
      shadowCli: (fake) => {
        const conn = D.createDesktopConnector({ home: '/Users/op', tmpdir: tmpRoot + '/', socketPath: sock, launcher: fake.executable, opener: async () => { opened += 1; srv = await fakeBroker(sock, state) }, timing: { handshakeMs: 800, readyTimeoutMs: 3000, pollMs: 50 } })
        const counted = {}; for (const [k, fn] of Object.entries(conn.cli)) counted[k] = typeof fn === 'function' && !k.startsWith('_') && k !== 'stats' ? async (...a) => { ensures += 1; return fn(...a) } : fn
        return counted
      },
    })
    c.mode.simple = (r) => [{ tools: [/auth\.js/.test(r.text) ? { write: ['auth.js', 'exports.check = (t) => Boolean(t)\n'] } : { write: ['add.js', H.GOOD] }] }]
    const s1 = (await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'lazy-1', workspace: c.workspace, prompt: 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' })).data; await c.lifecycle.idle()
    const st1 = (await c.api.novaLifecycleStatus(OWNER, { featureId: s1.featureId })).data
    assert.equal(st1.phase, 'accepted', JSON.stringify(st1.reason)); assert.deepEqual([ensures, opened], [0, 0], 'a deterministic-only task never touched Sentry (not even a readiness check or a start)')
    const s2 = (await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'lazy-2', workspace: c.workspace, prompt: 'Make the token check in auth.js reject an empty token.' })).data; await c.lifecycle.idle()
    const st2 = (await c.api.novaLifecycleStatus(OWNER, { featureId: s2.featureId })).data
    assert.equal(st2.phase, 'accepted', JSON.stringify(st2.reason)); assert.ok(ensures > 0, 'the risk-escalated task used Sentry'); assert.equal(opened, 1, 'and Sentry was started once, in the background, when it was first needed')
    await c.core.dispose(); await close(srv)
    pass('laziness end to end: a deterministic-only task never starts or checks Sentry; the first risk-escalated task starts it once and is verified')
  }
  // ── stuck app (owner decision 2026-12-03): restarted once, only when it has really lost its background service ──
  {
    const state = { version: '2.0.4', connected: () => true, hellos: [] }; let srv = null; const calls = []
    let procs = [{ pid: 4242, elapsedMs: 5 * 60000 }]   // the window process runs, its broker socket is gone
    const c = mk({ appProcesses: async () => procs, quitter: async (pids) => { calls.push('quit:' + pids.join(',')); procs = [] }, opener: async () => { calls.push('open'); procs = [{ pid: 4343, elapsedMs: 0 }]; setTimeout(async () => { srv = await fakeBroker(sock, state) }, 100) } })
    const r = await c.ensureReady()
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.restarted, true); assert.deepEqual(calls, ['quit:4242', 'open'], 'quit the stuck app, then reopen it')
    await close(srv)
    // a window that only just started is given time: never quit
    const young = []; const s2 = { version: '2.0.4', connected: () => true, hellos: [] }; let srv2 = null
    const c2 = mk({ appProcesses: async () => [{ pid: 5, elapsedMs: 3000 }], quitter: async () => { young.push('quit') }, opener: async () => { young.push('open'); setTimeout(async () => { srv2 = await fakeBroker(sock, s2) }, 100) } })
    assert.equal((await c2.ensureReady()).ok, true); assert.deepEqual(young, ['open'], 'an app that is still starting is not restarted')
    await close(srv2)
    // running but never connected for the whole deadline: one restart, then ready
    let connected = false; const s3 = { version: '2.0.4', connected: () => connected, hellos: [] }; const srv3 = await fakeBroker(sock, s3); const seen = []
    const c3 = mk({ appProcesses: async () => [{ pid: 7, elapsedMs: 10 * 60000 }], quitter: async (p) => { seen.push('quit:' + p) }, opener: async () => { seen.push('open'); connected = true } })
    const r3 = await c3.ensureReady(); assert.equal(r3.ok, true); assert.equal(r3.restarted, true); assert.deepEqual(seen, ['quit:7', 'open'])
    // with auto-restart off, an unready app is reported, never quit
    connected = false; const off = []
    const c4 = mk({ autoRestart: false, appProcesses: async () => [{ pid: 7, elapsedMs: 10 * 60000 }], quitter: async () => { off.push('quit') }, opener: async () => { off.push('open') } })
    const r4 = await c4.ensureReady(); assert.equal(r4.ok, false); assert.equal(r4.reason, 'READINESS_TIMEOUT'); assert.deepEqual(off, [])
    await close(srv3)
    pass('a stuck app (window without its service, or unready for the whole deadline) is quit and reopened once; a starting app and auto-restart off are left alone')
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log('NexusSentryDesktopConnector: ' + passed + ' groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })   // exit: an open fake broker must not turn a failure into a hang

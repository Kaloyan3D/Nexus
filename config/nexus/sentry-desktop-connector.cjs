'use strict'

/**
 * nexus/sentry-desktop-connector — Nexus ↔ the INSTALLED Sentry desktop application (macOS, Sentry 2.0.4), the production QA runtime (R4/R5).
 *
 * It introduces NO runtime and NO VM of its own: the desktop app owns its Lima VM and its runtime; Nexus reaches it only through
 *   - the app's CLI broker socket ($TMPDIR/sentry-cli-v1-<scope>.sock, NDJSON, protocol 1), discovered from the OPERATOR's HOME/TMPDIR with
 *     Sentry's own rule (packages/shared/src/cli-ipc.ts: sha1(lowercase(HOME/.local/share/sentry/launcher))[0:12]) — never the isolated HOME/TMPDIR
 *     of a Nexus host process;
 *   - the packaged 2.0.4 `sentry` CLI launcher (scripts/Build-SentryCli.mjs), through the existing, unchanged adapter (sentry-cli.cjs: allowlisted,
 *     digest-pinned, argv array, allowlisted environment, deadlines, never a retried mutation) and the existing contract and evidence validation;
 *   - the app's own bundled `limactl` and Lima home for the read-only guest probe (SENTRY_IMPORT_INCLUDE_ALL).
 *
 * Readiness (R5): before the FIRST Sentry call of a period, `ensureReady` reuses the running app when its broker answers (welcome: protocol 1, an
 * approved product version) AND its runtime reports `connected`; otherwise, when allowed, it starts the installed app in the background
 * (`open -g -b io.sentry.qa.desktop`, LaunchServices, no shell) and waits for that verified readiness with a deadline. It is LAZY: the verifier
 * never calls the CLI for a deterministic-only plan, so a genuinely deterministic task never starts Sentry. It never starts a second instance
 * (LaunchServices re-activates a running app), and a failure stops the work with SENTRY_UNAVAILABLE and the reason.
 * Stuck app (owner decision 2026-12-03, `autoRestart`, on by default): an app whose window process has run for more than `stuckAfterMs` without its
 * broker socket, or that stays unready for the whole readiness deadline, has lost its background service (re-opening it only re-activates the
 * window). It is quit (Apple Event, then SIGTERM to the app's own verified executable, this user only), reopened, and waited for once more. At most
 * one restart per readiness attempt.
 */

const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const C = require('./sentry-contract.cjs')
const Cli = require('./sentry-cli.cjs')

const BUNDLE_ID = 'io.sentry.qa.desktop'
const APP_PATH = '/Applications/Sentry.app'
const PIPE_TAG = 'sentry-cli-v1'
const PROTOCOL = 1
const DEFAULTS = Object.freeze({ handshakeMs: 3000, readyTimeoutMs: 120000, pollMs: 1500, readyCacheMs: 30000, stuckAfterMs: 60000, quitTimeoutMs: 30000 })

/** Sentry's own broker socket path for an operator home and temp directory (cli-ipc.ts cliPipeScope/cliPipePath, macOS). */
function socketPathFor({ home, tmpdir }) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || typeof tmpdir !== 'string' || !path.isAbsolute(tmpdir)) throw new Error('the operator HOME and TMPDIR must be absolute paths')
  const scope = crypto.createHash('sha1').update(path.join(home, '.local', 'share').replace(/\\+$/, '').toLowerCase() + '/sentry/launcher', 'utf8').digest('hex').slice(0, 12)
  return path.join(tmpdir, PIPE_TAG + '-' + scope + '.sock')
}

/** The operator's real per-user temp directory on macOS (what the desktop app's tmpdir() is), independent of a host process's TMPDIR. */
function operatorTmpdir() {
  try { const out = childProcess.execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 5000 }).trim(); if (out && path.isAbsolute(out)) return out.replace(/\/+$/, '') + '/' } catch { /* not macOS */ }
  return null
}

/**
 * One read-only broker session: hello → welcome, then the given read-only requests (`runtime:status`, …), then close.
 * Returns { ok, product, protocolVersion, results } or { ok:false, code: 'NOT_RUNNING'|'PROTOCOL'|'TIMEOUT'|'HANDSHAKE_REFUSED', message }.
 */
function brokerSession(socketPath, requests = [], { timeoutMs = DEFAULTS.handshakeMs, clientName = 'nexus-nova' } = {}) {
  return new Promise((resolve) => {
    let done = false; let buf = ''; let welcome = null; const results = {}; let pending = 0
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { socket.destroy() } catch { /* closed */ } resolve(r) }
    const timer = setTimeout(() => finish({ ok: false, code: 'TIMEOUT', message: 'the Sentry broker did not answer within ' + timeoutMs + ' ms' }), timeoutMs)
    let socket
    try { socket = net.createConnection(socketPath) } catch (error) { return finish({ ok: false, code: 'NOT_RUNNING', message: String(error && error.code || error) }) }
    socket.on('error', (error) => finish({ ok: false, code: welcome ? 'PROTOCOL' : 'NOT_RUNNING', message: String(error && error.code || error) }))
    socket.on('connect', () => socket.write(JSON.stringify({ type: 'hello', protocolVersion: PROTOCOL, client: { type: 'cli', name: clientName } }) + '\n'))
    socket.on('data', (chunk) => {
      buf += chunk; if (buf.length > 1_000_000) return finish({ ok: false, code: 'PROTOCOL', message: 'oversized broker frame' })
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        let f; try { f = JSON.parse(line) } catch { return finish({ ok: false, code: 'PROTOCOL', message: 'unparsable broker frame' }) }
        if (!welcome) {
          if (f.type === 'error') return finish({ ok: false, code: 'HANDSHAKE_REFUSED', message: String(f.code || f.message || 'refused').slice(0, 120) })
          if (f.type !== 'welcome' || f.protocolVersion !== PROTOCOL) return finish({ ok: false, code: 'PROTOCOL', message: 'unexpected welcome (protocol ' + f.protocolVersion + ')' })
          welcome = f
          if (!requests.length) return finish({ ok: true, product: f.product || null, protocolVersion: f.protocolVersion, results })
          for (const command of requests) { pending += 1; socket.write(JSON.stringify({ type: 'request', id: 'nexus-' + command, command, payload: {} }) + '\n') }
          continue
        }
        const command = String(f.id || '').replace(/^nexus-/, '')
        if (requests.includes(command)) { results[command] = f.ok === false || f.type === 'error' || f.error ? { ok: false, code: String((f.error && f.error.code) || f.code || 'ERROR') } : { ok: true, value: f.result !== undefined ? f.result : f.data !== undefined ? f.data : f.value }; pending -= 1 }
        if (pending === 0) return finish({ ok: true, product: welcome.product || null, protocolVersion: welcome.protocolVersion, results })
      }
    })
  })
}

/**
 * @param {object} options
 * @param {string} options.home the operator's home (NOT a Nexus host's isolated HOME)
 * @param {string} options.tmpdir the operator's per-user temp directory (macOS: getconf DARWIN_USER_TEMP_DIR)
 * @param {string} options.launcher absolute path of the packaged `sentry` launcher (Build-SentryCli.mjs)
 * @param {string[]} [options.allowedSha256] the pinned launcher digests
 * @param {boolean} [options.autoStart=true] start the installed app when it is not running (R5)
 * @param {Function} [options.opener] async () => void : starts the app (default: `open -g -b io.sentry.qa.desktop`)
 * @param {string} [options.appPath] the installed app (to tell "not installed" from "not running")
 * @param {string[]} [options.productVersions] approved product versions (default: the contract's)
 * @param {boolean} [options.autoRestart=true] quit and reopen an app that runs without a working background service
 * @param {Function} [options.appProcesses] async () => [{ pid, elapsedMs }] : this user's processes of the app's own main executable
 * @param {Function} [options.quitter] async (pids) => void : quits the app (default: Apple Event quit, then SIGTERM, bounded)
 */
function createDesktopConnector(options) {
  const home = options.home; const tmpdir = options.tmpdir
  const socketPath = options.socketPath || socketPathFor({ home, tmpdir })
  const appPath = options.appPath || APP_PATH
  const versions = options.productVersions || C.REQUIRED.productVersions
  const timing = { ...DEFAULTS, ...(options.timing || {}) }
  const now = options.now || (() => Date.now())
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const autoStart = options.autoStart !== false
  const log = typeof options.log === 'function' ? options.log : () => {}
  const opener = options.opener || (() => new Promise((resolve, reject) => {
    const child = childProcess.spawn('/usr/bin/open', ['-g', '-b', BUNDLE_ID], { shell: false, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', HOME: home } })
    child.on('error', reject); child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('open exited ' + code))))
  }))
  const autoRestart = options.autoRestart !== false && autoStart   // never restarted when starting it is not allowed
  const mainExecutable = path.join(appPath, 'Contents', 'MacOS', 'Sentry')
  // an injected opener or broker socket (a test, a fake app) never lets the default process scan or quit reach the operator's real Sentry app
  const appProcesses = options.appProcesses || (options.opener || options.socketPath ? (async () => []) : async () => {
    // only this user's processes whose executable is exactly the installed app's main binary (never a helper, never another app)
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1
    const r = childProcess.spawnSync('/bin/ps', ['-axo', 'pid=,uid=,etime=,comm='], { encoding: 'utf8', env: { LANG: 'C', LC_ALL: 'C' } })
    const out = []
    for (const line of String(r.stdout || '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line); if (!m || Number(m[2]) !== uid || m[4] !== mainExecutable) continue
      const t = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(m[3]); if (!t) continue
      out.push({ pid: Number(m[1]), elapsedMs: ((Number(t[1] || 0) * 24 + Number(t[2] || 0)) * 3600 + Number(t[3]) * 60 + Number(t[4])) * 1000 })
    }
    return out
  })
  const quitter = options.quitter || (async (pids) => {
    childProcess.spawnSync('/usr/bin/osascript', ['-e', 'tell application id "' + BUNDLE_ID + '" to quit'], { stdio: 'ignore', timeout: 15000, env: { PATH: '/usr/bin:/bin', HOME: home } })
    const gone = async (ms) => { const end = now() + ms; for (;;) { const left = (await appProcesses()).filter((p) => pids.includes(p.pid)); if (!left.length) return true; if (now() >= end) return false; await sleep(500) } }
    if (await gone(timing.quitTimeoutMs)) return
    for (const p of (await appProcesses()).filter((x) => pids.includes(x.pid))) { try { process.kill(p.pid, 'SIGTERM') } catch { /* gone */ } }
    if (!(await gone(10000))) throw new Error('the Sentry app did not quit')
  })
  const stats = { checks: 0, starts: 0, reused: 0, failures: 0, restarts: 0 }
  let readyUntil = 0; let starting = null

  /** One readiness observation (read-only). */
  async function observe() {
    stats.checks += 1
    const s = await brokerSession(socketPath, ['runtime:status'], { timeoutMs: timing.handshakeMs })
    if (!s.ok) return { ready: false, running: s.code !== 'NOT_RUNNING', code: s.code, message: s.message }
    const version = s.product && s.product.version
    if (!versions.includes(version)) return { ready: false, running: true, code: 'VERSION_NOT_APPROVED', message: 'Sentry ' + String(version) + ' is not an approved product version (' + versions.join(', ') + ')', version }
    const rs = s.results['runtime:status']; const st = rs && rs.ok ? rs.value || {} : {}
    if (!st.connected) return { ready: false, running: true, code: 'RUNTIME_NOT_CONNECTED', message: 'the Sentry app is running but its runtime is not connected yet', version }
    return { ready: true, running: true, version, instance: typeof st.instance === 'string' ? st.instance : null, executionMode: st.executionMode || null, runtimeVersion: st.hello && st.hello.runtimeVersion || null }
  }

  /** Reuse the running app, or start the installed one and wait for verified readiness (deadline). Idempotent and single-flight. */
  async function ensureReady() {
    if (readyUntil > now()) return { ok: true, cached: true }
    if (starting) return starting
    starting = (async () => {
      const first = await observe()
      if (first.ready) { stats.reused += 1; readyUntil = now() + timing.readyCacheMs; return { ok: true, reused: true, ...first } }
      if (first.code === 'VERSION_NOT_APPROVED' || first.code === 'HANDSHAKE_REFUSED' || first.code === 'PROTOCOL') { stats.failures += 1; return { ok: false, code: 'SENTRY_UNAVAILABLE', reason: first.code, message: first.message } }
      let restarted = false
      const restart = async (reason) => {
        const procs = await appProcesses(); if (!procs.length) return false
        log({ event: 'sentry-desktop-restart-requested', reason })
        try { await quitter(procs.map((p) => p.pid)); await opener() } catch (error) { log({ event: 'sentry-desktop-restart-failed', reason, error: String(error && error.message || error).slice(0, 120) }); return false }
        stats.restarts += 1; restarted = true; return true
      }
      // the window process has run for a while without its broker socket: its background service is gone (re-opening only re-activates the window)
      if (!first.running && autoRestart && (await appProcesses()).some((p) => p.elapsedMs >= timing.stuckAfterMs)) await restart('broker-missing')
      else if (!first.running) {
        if (!autoStart) { stats.failures += 1; return { ok: false, code: 'SENTRY_UNAVAILABLE', reason: 'NOT_RUNNING', message: 'Sentry is not running and automatic start is disabled' } }
        if (!options.opener && !fs.existsSync(appPath)) { stats.failures += 1; return { ok: false, code: 'SENTRY_UNAVAILABLE', reason: 'APP_NOT_INSTALLED', message: 'the Sentry app is not installed at ' + appPath } }
        try { await opener(); stats.starts += 1; log({ event: 'sentry-desktop-start-requested' }) } catch (error) { stats.failures += 1; return { ok: false, code: 'SENTRY_UNAVAILABLE', reason: 'START_FAILED', message: 'the Sentry app could not be started: ' + String(error && error.message || error).slice(0, 120) } }
      }
      let deadline = now() + timing.readyTimeoutMs; let last = first
      for (;;) {
        while (now() < deadline) {
          await sleep(timing.pollMs)
          last = await observe()
          if (last.ready) { readyUntil = now() + timing.readyCacheMs; log({ event: 'sentry-desktop-ready', version: last.version, ...(restarted ? { restarted: true } : {}) }); return { ok: true, started: !first.running, ...(restarted ? { restarted: true } : {}), ...last } }
          if (last.code === 'VERSION_NOT_APPROVED') break
        }
        // still unready after the whole deadline: one restart, then one more deadline
        if (last.code === 'VERSION_NOT_APPROVED' || restarted || !autoRestart || !(await restart('not-ready:' + (last.code || 'unknown')))) break
        deadline = now() + timing.readyTimeoutMs
      }
      stats.failures += 1
      return { ok: false, code: 'SENTRY_UNAVAILABLE', reason: last.code === 'VERSION_NOT_APPROVED' ? last.code : 'READINESS_TIMEOUT', message: last.code === 'VERSION_NOT_APPROVED' ? last.message : 'Sentry did not become ready within ' + Math.round(timing.readyTimeoutMs / 1000) + ' s (' + (last.code || 'not ready') + ')' }
    })().finally(() => { starting = null })
    return starting
  }

  // the EXISTING adapter, pointed at the packaged launcher and the operator's HOME/TMPDIR (so the CLI finds the app's socket); nothing else is let through
  const raw = Cli.createSentryCli({ executable: options.launcher, allowedSha256: options.allowedSha256, baseEnv: { PATH: '/usr/bin:/bin' }, env: { HOME: home, TMPDIR: tmpdir }, ...(options.runner ? { runner: options.runner } : {}) })
  /** Every CLI call is preceded by readiness (lazy, cached): an unready Sentry answers the definite refusal SENTRY_DESKTOP_NOT_RUNNING (nothing was sent). */
  const gated = {}
  for (const [name, fn] of Object.entries(raw)) {
    if (typeof fn !== 'function') { gated[name] = fn; continue }
    if (name === 'stats' || name.startsWith('_')) { gated[name] = fn; continue }   // local helpers, not Sentry calls
    gated[name] = async (...args) => {
      const r = await ensureReady()
      if (!r.ok) return { command: name, kind: 'refused', code: 'SENTRY_DESKTOP_NOT_RUNNING', notRunning: true, message: r.message, readiness: r.reason }
      return fn(...args)
    }
  }
  /** The read-only guest probe on the app's OWN Lima installation (its bundled limactl and Lima home), for the instance the runtime reports. */
  const lima = Object.freeze({ limactl: path.join(appPath, 'Contents', 'Resources', 'lima', 'bin', 'limactl'), limaHome: path.join(home, 'Library', 'Application Support', 'Sentry', 'lima'), home })
  return Object.freeze({ socketPath, ensureReady, observe, cli: Object.freeze(gated), lima, stats: () => ({ ...stats }) })
}

module.exports = { createDesktopConnector, socketPathFor, operatorTmpdir, brokerSession, BUNDLE_ID, APP_PATH, DEFAULTS }

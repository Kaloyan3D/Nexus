'use strict'

/**
 * nexus/sentry-cli — the trusted, Controller-owned adapter to the local `sentry cli … --json` (macOS, Desktop broker transport).
 *
 * It is the ONLY place a Sentry process is started. Guarantees:
 *   - the executable is a single, absolute, allowlisted path (basename `sentry`, regular executable file, optionally pinned by sha256);
 *   - arguments are built from validated parts and passed as an argv ARRAY (never a shell string); only allowlisted subcommands exist;
 *     web access, run-time tool downloads (`--tools`), profiles and `--wait` are not expressible here; the Project Setup toolchain
 *     commands are (needs, selection, assess, status, and `toolchain install` of a validated pack id and version from Sentry's own library);
 *   - the child environment is built from an ALLOWLIST (PATH, HOME, TMPDIR, locale + an informational client name): the development-only
 *     transport and pipe overrides, the data root, the Lima instance and every other SENTRY_* variable can never reach the child;
 *   - output is bounded, every call has a deadline, and a mutating call that ends in anything other than a definite refusal is reported
 *     UNCERTAIN (see sentry-contract.interpret). The adapter never retries a mutating command.
 * The client name it sends is informational (the broker authenticates nobody). It never opens Sentry's database, never reads Sentry's
 * data root, and never assumes that scrubbing the host environment changes the Lima guest's environment.
 */

const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const C = require('./sentry-contract.cjs')

const ENV_ALLOW = Object.freeze(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SHELL'])
// Backend-specific variables (a VM host's home, a socket directory, …) are never assumed here: the composition root names them explicitly (`passThrough`).
const PASS_THROUGH_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const ENV_SCRUB_NOTE = Object.freeze(['SENTRY_CLI_TRANSPORT', 'SENTRY_CLI_PIPE_PATH', 'SENTRY_DATA_ROOT', 'SENTRY_LIMA_INSTANCE', 'SENTRY_RUNTIME_ENTRY', 'SENTRY_IMPORT_INCLUDE_ALL', 'SENTRY_REPO_ROOT'])
const TIMEOUTS = Object.freeze({ read: 30000, mutate: 630000, grace: 3000 })
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')

class SentryCliError extends Error { constructor(code, message) { super(message); this.name = 'SentryCliError'; this.code = code } }

/** Resolve and pin the executable. Throws SentryCliError on anything that is not exactly the allowlisted launcher. */
function resolveExecutable(executable, { allowedSha256, allowedBasenames } = {}) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new SentryCliError('EXECUTABLE_NOT_ABSOLUTE', 'the Sentry executable must be an absolute path')
  let real
  try { real = fs.realpathSync(executable) } catch { throw new SentryCliError('EXECUTABLE_MISSING', 'the Sentry executable does not exist') }
  const base = path.basename(real)
  const names = allowedBasenames || ['sentry']
  if (!names.includes(base)) throw new SentryCliError('EXECUTABLE_NOT_ALLOWLISTED', 'the Sentry executable name is not allowlisted: ' + base)
  const st = fs.statSync(real)
  if (!st.isFile()) throw new SentryCliError('EXECUTABLE_NOT_A_FILE', 'the Sentry executable is not a regular file')
  try { fs.accessSync(real, fs.constants.X_OK) } catch { throw new SentryCliError('EXECUTABLE_NOT_EXECUTABLE', 'the Sentry executable is not executable') }
  const digest = sha256(fs.readFileSync(real))
  if (Array.isArray(allowedSha256) && allowedSha256.length && !allowedSha256.includes(digest)) throw new SentryCliError('EXECUTABLE_DIGEST_NOT_ALLOWED', 'the Sentry executable digest is not in the pinned set')
  return { path: real, sha256: digest, mode: (st.mode & 0o777).toString(8) }
}

/** The child environment: allowlist only, plus the informational client identity. Never inherits anything else. */
function buildEnv(base, options = {}) {
  const env = {}
  const extra = options.passThrough || []
  for (const k of extra) if (typeof k !== 'string' || !PASS_THROUGH_NAME.test(k) || /^SENTRY_/.test(k)) throw new SentryCliError('ENV_NOT_ALLOWED', 'a pass-through variable must be an upper-case name outside the SENTRY_ namespace')
  const allowed = [...ENV_ALLOW, ...extra]
  for (const k of allowed) if (typeof base[k] === 'string') env[k] = base[k]
  for (const [k, v] of Object.entries(options.set || {})) { if (!allowed.includes(k)) throw new SentryCliError('ENV_NOT_ALLOWED', 'environment variable not allowed: ' + k); env[k] = String(v) }
  env.SENTRY_CLI_CLIENT_NAME = options.clientName || 'nexus-nova'
  env.SENTRY_CLI_CLIENT_VERSION = options.clientVersion || CLIENT_VERSION
  const scrubbed = ENV_SCRUB_NOTE.concat(Object.keys(base).filter((k) => /^SENTRY_/.test(k) && !ENV_SCRUB_NOTE.includes(k))).filter((k) => typeof base[k] === 'string')
  return { env, scrubbed: [...new Set(scrubbed)].sort() }
}
const CLIENT_VERSION = 'p1'

/**
 * Default runner: asynchronous spawn (an in-process broker keeps serving), shell:false, bounded output, deadline then SIGTERM then SIGKILL
 * of the child's whole process group (the macOS launcher is a shell script that starts node: a grandchild must not outlive the call or
 * keep the pipes open), and a hard resolution bound so a stuck child can never hold the Controller.
 */
function spawnRunner() {
  return function run({ executable, argv, env, cwd, timeoutMs, maxOutputBytes }) {
    return new Promise((resolve) => {
      let child
      try { child = childProcess.spawn(executable, argv, { env, cwd, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) } catch (error) { resolve({ spawnError: String(error && error.code || 'spawn-failed'), stdout: '', stderr: '' }); return }
      let out = ''; let err = ''; let bytes = 0; let truncated = false; let timedOut = false; let settled = false; let exited = null
      const signalGroup = (sig) => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig); else child.kill(sig) } catch { try { child.kill(sig) } catch { /* gone */ } } }
      const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(killTimer); clearTimeout(hardTimer); try { child.stdout.destroy(); child.stderr.destroy() } catch { /* closed */ } resolve(r) }
      let killTimer = null; let hardTimer = null
      const timer = setTimeout(() => {
        timedOut = true; signalGroup('SIGTERM')
        killTimer = setTimeout(() => signalGroup('SIGKILL'), TIMEOUTS.grace)
        hardTimer = setTimeout(() => finish({ exitCode: exited ? exited.code : null, signal: exited ? exited.signal : 'SIGKILL', stdout: out, stderr: err.slice(0, 400), timedOut: true, truncated }), TIMEOUTS.grace + 500)
      }, timeoutMs)
      child.stdout.on('data', (d) => { bytes += d.length; if (bytes > maxOutputBytes) { truncated = true; signalGroup('SIGKILL'); return } out += d })
      child.stderr.on('data', (d) => { if (err.length < 4096) err += d })
      child.on('error', (error) => finish({ spawnError: String(error && error.code || 'spawn-failed'), stdout: out, stderr: err.slice(0, 400) }))
      child.on('exit', (code, signal) => { exited = { code, signal: signal || null } })
      child.on('close', (code, signal) => finish({ exitCode: code, signal: signal || null, stdout: out, stderr: err.slice(0, 400), timedOut, truncated }))
    })
  }
}

/**
 * @param {object} options
 * @param {string} options.executable absolute path of the macOS `sentry` launcher
 * @param {string[]} [options.allowedSha256] pinned launcher digests (optional)
 * @param {object} [options.baseEnv] environment to filter (default process.env)
 * @param {string[]} [options.passThrough] extra, backend-specific variable names the composition root lets through (never SENTRY_*)
 * @param {object} [options.env] extra ALLOWLISTED variables (the disposable harness sets HOME/TMPDIR here)
 * @param {Function} [options.runner] injectable process runner (deterministic tests)
 * @param {Function} [options.now] clock
 */
function createSentryCli(options) {
  const exe = resolveExecutable(options.executable, { allowedSha256: options.allowedSha256, allowedBasenames: options.allowedBasenames })
  const { env, scrubbed } = buildEnv(options.baseEnv || process.env, { set: options.env, clientName: options.clientName, passThrough: options.passThrough })
  const runner = options.runner || spawnRunner()
  const now = options.now || (() => Date.now())
  const cwd = options.cwd || os.tmpdir()
  const timeouts = { ...TIMEOUTS, ...(options.timeouts || {}) }
  const maxOutput = Number.isInteger(options.maxOutputBytes) && options.maxOutputBytes >= 256 ? options.maxOutputBytes : C.LIMITS.maxCliOutputBytes
  const stats = { calls: 0, mutating: 0, byCommand: {} }

  async function call(command, args, { mutating = false, timeoutMs } = {}) {
    stats.calls += 1; if (mutating) stats.mutating += 1; stats.byCommand[command] = (stats.byCommand[command] || 0) + 1
    const argv = ['cli', ...args, '--json']
    const startedAt = now()
    const run = await runner({ executable: exe.path, argv, env, cwd, timeoutMs: timeoutMs || (mutating ? timeouts.mutate : timeouts.read), maxOutputBytes: maxOutput })
    const interpreted = C.interpret(command, run)
    return { command, argvDigest: sha256(JSON.stringify(argv)), durationMs: now() - startedAt, ...interpreted, exitCode: run && run.exitCode, rawBytes: run && typeof run.stdout === 'string' ? Buffer.byteLength(run.stdout, 'utf8') : 0, ...(interpreted.kind === 'ok' ? { data: interpreted.envelope.data } : {}) }
  }
  const need = (cond, code, message) => { if (!cond) throw new SentryCliError(code, message) }
  const projectId = (v) => { need(typeof v === 'string' && C.ID.project.test(v), 'ARG_PROJECT', 'invalid project id'); return v }
  const runId = (v) => { need(typeof v === 'string' && C.ID.run.test(v), 'ARG_RUN', 'invalid run id'); return v }
  const revisionId = (v) => { need(typeof v === 'string' && C.ID.revision.test(v), 'ARG_REVISION', 'invalid revision id'); return v }
  const agentList = (v) => { need(Array.isArray(v) && v.length >= 1 && v.every((a) => C.AGENTS.includes(a)) && new Set(v).size === v.length, 'ARG_AGENTS', 'agents must be a non-empty allowlisted set'); return v.join(',') }
  const packPart = (v, what) => { need(typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(v), 'ARG_TOOLCHAIN', 'invalid toolchain ' + what); return v }
  const absDir = (v) => { need(typeof v === 'string' && path.isAbsolute(v) && !/[\0\n\r]/.test(v), 'ARG_PATH', 'the source path must be absolute'); return v }

  function runStartArgs(o) {
    need(o && typeof o === 'object', 'ARG_OPTIONS', 'options are required')
    const allowed = new Set(['projectId', 'mode', 'depth', 'revisionId', 'paths', 'agents', 'nonce', 'timeoutMs', 'note'])
    for (const k of Object.keys(o)) need(allowed.has(k), 'ARG_FORBIDDEN_OPTION', 'run start option not allowed: ' + k)
    need(C.MODES.includes(o.mode), 'ARG_MODE', 'mode must be full or targeted')
    need(C.DEPTHS.includes(o.depth), 'ARG_DEPTH', 'depth must be fast or full')
    need(Array.isArray(o.agents) && o.agents.length >= 1 && o.agents.length <= C.AGENTS.length && o.agents.every((a) => C.AGENTS.includes(a)) && new Set(o.agents).size === o.agents.length, 'ARG_AGENTS', 'agents must be a non-empty allowlisted set')
    need(typeof o.nonce === 'string' && /^nx-[0-9a-f]{24}$/.test(o.nonce), 'ARG_NONCE', 'a correlation nonce is required')
    need(Number.isInteger(o.timeoutMs) && o.timeoutMs >= 1000 && o.timeoutMs <= 604800000, 'ARG_TIMEOUT', 'timeoutMs must be 1000..604800000')
    const args = ['run', 'start', projectId(o.projectId), '--mode', o.mode, '--depth', o.depth, '--revision', revisionId(o.revisionId), '--agents', o.agents.join(','), '--timeout-ms', String(o.timeoutMs), '--instructions', C.instructionsWithNonce(o.nonce, o.note)]
    if (o.mode === 'targeted') {
      need(Array.isArray(o.paths) && o.paths.length >= 1 && o.paths.length <= C.LIMITS.maxPaths, 'ARG_PATHS', 'targeted runs need 1..' + C.LIMITS.maxPaths + ' paths')
      for (const p of o.paths) need(typeof p === 'string' && p.length >= 1 && p.length <= C.LIMITS.maxPathChars && !/[,\0\\\n\r]/.test(p) && !p.startsWith('/') && !p.split('/').some((s) => s === '..' || s === '.' || s === ''), 'ARG_PATH_ITEM', 'a target path is not a clean project-relative path (commas are not representable)')
      need(new Set(o.paths).size === o.paths.length, 'ARG_PATHS_DUPLICATE', 'duplicate target paths')
      args.push('--paths', o.paths.join(','))
    } else need(o.paths === undefined || o.paths.length === 0, 'ARG_PATHS_FULL', 'a full run takes no paths')
    return args
  }

  function retestArgs(o) {
    need(o && typeof o === 'object', 'ARG_OPTIONS', 'options are required')
    const allowed = new Set(['projectId', 'findings', 'who', 'agents', 'timeoutMs'])
    for (const k of Object.keys(o)) need(allowed.has(k), 'ARG_FORBIDDEN_OPTION', 'retest option not allowed: ' + k + ' (a retest takes no mode, revision, depth, paths or instructions)')
    need(Array.isArray(o.findings) && o.findings.length >= 1 && o.findings.length <= C.RETEST_MAX, 'ARG_FINDINGS', 'a retest takes 1..' + C.RETEST_MAX + ' findings')
    const items = o.findings.map((f) => { need(f && typeof f.runId === 'string' && C.ID.run.test(f.runId) && typeof f.findingId === 'string' && /^find_[0-9A-HJKMNP-TV-Z]{26}$/.test(f.findingId), 'ARG_FINDING', 'a retest finding is <run-id>:<finding-id>'); return f.runId + ':' + f.findingId })
    need(new Set(items.map((x) => x.split(':')[1])).size === items.length, 'ARG_FINDINGS_DUPLICATE', 'a finding is listed once')
    need(o.who === 'reporter' || o.who === 'all', 'ARG_WHO', 'who must be reporter or all')
    need(Number.isInteger(o.timeoutMs) && o.timeoutMs >= 1000 && o.timeoutMs <= 604800000, 'ARG_TIMEOUT', 'timeoutMs must be 1000..604800000')
    const args = ['run', 'start', projectId(o.projectId), '--retest', items.join(','), '--retest-with', o.who, '--timeout-ms', String(o.timeoutMs)]
    if (o.who === 'all') { need(Array.isArray(o.agents) && o.agents.length >= 1 && o.agents.every((a) => C.AGENTS.includes(a)) && new Set(o.agents).size === o.agents.length, 'ARG_AGENTS', 'a retest with every agent names an allowlisted set (never the default of all four)'); args.push('--agents', o.agents.join(',')) } else need(o.agents === undefined, 'ARG_AGENTS', 'a retest by the reporting agents takes no agent list')
    return args
  }

  return Object.freeze({
    executable: Object.freeze({ ...exe }), scrubbedEnvironment: scrubbed, envNames: Object.keys(env).sort(), stats: () => ({ ...stats, byCommand: { ...stats.byCommand } }),
    capabilities: () => call('capabilities', ['capabilities']),
    agentList: () => call('agent.list', ['agent', 'list']),
    projectList: () => call('project.list', ['project', 'list']),
    projectShow: (id) => call('project.show', ['project', 'show', projectId(id)]),
    projectRevisions: (id) => call('project.revisions', ['project', 'revisions', projectId(id)]),
    projectAdd: (dir) => call('project.add', ['project', 'add', absDir(dir)], { mutating: true }),
    projectUpdate: (id, dir) => call('project.update', ['project', 'update', projectId(id), absDir(dir)], { mutating: true }),
    runStart: (o) => call('run.start', runStartArgs(o), { mutating: true }),
    // Sentry CLI 2.0.1 retest: `--retest <run>:<finding>,…` (≤ 12) on the CURRENT revision, `--retest-with reporter|all`; the CLI parser rejects it together with
    // --mode/--revision/--depth/--paths/--instructions, so none of those is expressible here, and the broker is never addressed directly.
    runRetest: (o) => call('run.retest', retestArgs(o), { mutating: true }),
    projectFindings: (id) => call('project.findings', ['project', 'findings', projectId(id)]),
    runList: (id) => call('run.list', ['run', 'list', projectId(id)]),
    runShow: (id) => call('run.show', ['run', 'show', runId(id)]),
    runStatus: (id) => call('run.status', ['run', 'status', runId(id)]),
    runResult: (id) => call('run.result', ['run', 'result', runId(id)], { timeoutMs: timeouts.mutate }),
    // Project Setup (what Sentry's Setup tab does): assess and install return at once; progress is read back with needs and status
    toolchainNeeds: (id) => call('project.toolchain-needs', ['project', 'toolchain-needs', projectId(id)]),
    toolchainSelection: (id) => call('project.toolchain-selection', ['project', 'toolchain-selection', projectId(id)]),
    toolchainAssess: (id, agents) => call('project.toolchain-assess', ['project', 'toolchain-assess', projectId(id), '--agents', agentList(agents)]),
    toolchainStatus: () => call('toolchain.status', ['toolchain', 'status']),
    toolchainInstall: (packId, version) => call('toolchain.install', ['toolchain', 'install', packPart(packId, 'pack id'), packPart(version, 'version')]),
    runCancel: (id) => call('run.cancel', ['run', 'cancel', runId(id)], { mutating: true }),
    // exposed for tests: the exact argv a start would use
    _runStartArgs: runStartArgs, _retestArgs: retestArgs,
  })
}

module.exports = { createSentryCli, resolveExecutable, buildEnv, spawnRunner, SentryCliError, ENV_ALLOW, ENV_SCRUB_NOTE, TIMEOUTS }

'use strict'

/**
 * nexus/nova-shell — OS-confined shell for Nova-bound EMv2 sessions (post-S02).
 *
 * It does NOT add a sandbox, a shell executor or a tool: DSH's own `bash` tool, `SandboxBashExecutor`,
 * timeouts, output handling and cancellation run unchanged. The only seam used is the one DSH already has:
 * `ctx.sandbox.confine(argv, policy)`, which returns the argv the executor spawns in place of the model's.
 * For a session that the Nova Simple adapter has BOUND (identified by `policy.sessionId`, supplied by DSH, not
 * by the model) this module returns a stricter argv; every other session gets DSH's own confinement untouched.
 *
 * What the OS enforces for a bound session (macOS Seatbelt, inherited by every child and interpreter):
 *   reads    allowed only under the task workspace, the task's private temp directory and the configured
 *            toolchain roots; the user-data trees (/Users, /private/tmp, /private/var/folders, /Volumes,
 *            Keychains) are denied, so the Controller data root, credential files and other workspaces are
 *            unreadable by path, by symlink, by interpreter and by child process
 *   writes   only the task workspace and the task's private temp directory
 *   network  denied (all of it, including loopback and unix sockets)
 *   env      the executor's environment is replaced (`env -i`): no host credential, token or variable reaches
 *            the command; HOME and TMPDIR point at the private temp directory
 * TOOLCHAINS (NX-06). Three things, none of which opens a credential or another workspace:
 *   discovery  system toolchain directories that this profile ALREADY lets a command read (outside the denied user-data trees, e.g.
 *              /opt/homebrew/bin, /usr/local/go/bin) are put on PATH, so `go`, `python3` or `tsc` are found by name. Nothing new is readable.
 *   explicit   `toolchains.roots` (read-only, e.g. an SDK installed under the user's home) and `toolchains.caches` (read-only, e.g. a Go
 *              module cache) widen the read set. They must be named in configuration, absolute, not the home directory or an ancestor of
 *              it, not inside or around a protected root, and never a credential location (.ssh, .aws, .gnupg, .config, Library, Keychains).
 *   offline    the environment tells every common toolchain that there is no network, so it fails at once instead of hanging on a lookup
 *              the sandbox blocks (GOPROXY=off, npm offline, pip no-index, cargo offline), and puts writable build caches in the task's
 *              private temp directory (GOCACHE, GOPATH, npm cache, pip cache).
 * Not enforced by this profile (stated, not hidden): CPU/memory limits, process counts, existence/metadata of
 * paths outside the roots (a path's existence can be probed; its content cannot be read), reads of system
 * locations that are not user data (/usr, /System, /Library other than Keychains, /etc).
 *
 * FAIL CLOSED. Unsupported platform, missing `sandbox-exec`, a provider that cannot be wrapped, or readRoots
 * that overlap a protected root ⇒ `available()` is false and the Nova tool boundary keeps `bash` denied.
 * `danger-full-access` makes DSH skip `confine` entirely, so the adapter denies a bash call whose effective
 * session mode is `danger-full-access` or that asks for an escalation (`sandbox_permissions`).
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const DENY_READ_TREES = ['/Users', '/private/tmp', '/private/var/tmp', '/private/var/folders', '/Volumes', '/Library/Keychains', '/private/var/root']
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']

const DISCOVERABLE = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/go/bin', '/opt/local/bin']
const CREDENTIAL_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.config', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', 'Library', 'Keychains'])
const CACHE_ENV = Object.freeze({ go: 'GOMODCACHE', npm: 'npm_config_cache', pip: 'PIP_FIND_LINKS' })
/** Offline defaults: a blocked lookup must fail at once, not hang until the command's timeout (B1: `npx tsc` hung 60 s). */
const offlineEnv = (tempDir) => ['GOPROXY=off', 'GOSUMDB=off', 'GOTOOLCHAIN=local', 'GOCACHE=' + path.join(tempDir, 'go-build'), 'GOPATH=' + path.join(tempDir, 'go'),
  'npm_config_offline=true', 'npm_config_update_notifier=false', 'npm_config_cache=' + path.join(tempDir, 'npm-cache'), 'NO_UPDATE_NOTIFIER=1', 'NEXT_TELEMETRY_DISABLED=1',
  'PIP_NO_INDEX=1', 'PIP_DISABLE_PIP_VERSION_CHECK=1', 'PIP_CACHE_DIR=' + path.join(tempDir, 'pip-cache'), 'CARGO_NET_OFFLINE=true', 'PYTHONUSERBASE=' + path.join(tempDir, 'py-user')]
const real = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
const sb = (p) => '"' + String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

/**
 * @param {object} options
 * @param {string[]} options.readRoots toolchain roots a command may read (e.g. the Node runtime directory)
 * @param {string[]} options.protectedRoots roots that must never be readable (the Controller data root)
 * @param {string} [options.tempBase] where per-task private temp directories are created (mode 0700)
 */
function createNovaShell(options = {}) {
  const protectedRoots = (options.protectedRoots || []).map(real)
  const tc = options.toolchains || {}
  const explicitRoots = (tc.roots || []).map(real)
  const caches = Object.entries(tc.caches || {}).map(([kind, dir]) => ({ kind, dir: real(dir) }))
  const readRoots = [...(options.readRoots || []).map(real), ...explicitRoots, ...caches.map((c) => c.dir)]
  const discovered = tc.discover === false ? [] : (tc.discoverable || DISCOVERABLE).filter((d) => { try { return fs.statSync(d).isDirectory() } catch { return false } }).map(real)
    .filter((d) => !DENY_READ_TREES.some((t) => inside(d, real(t)) || inside(d, t)) && !protectedRoots.some((p) => inside(d, p) || inside(p, d)))
  const tempBase = real(options.tempBase || os.tmpdir())
  const problems = []
  const platform = options.platform || process.platform   // injectable ONLY so the fail-closed path is testable
  if (platform !== 'darwin') problems.push('platform-unsupported:' + platform + ' (only macOS Seatbelt is implemented and tested; Linux bwrap is not)')
  else if (!fs.existsSync(SANDBOX_EXEC)) problems.push('sandbox-exec-missing')
  for (const root of readRoots) {
    if (protectedRoots.some((p) => inside(p, root) || inside(root, p))) problems.push('read-root-overlaps-protected-root:' + root)
    if (!path.isAbsolute(root) || root === '/' || root === '/Users' || root === os.homedir()) problems.push('read-root-too-broad:' + root)
    else if (inside(real(os.homedir()), root)) problems.push('read-root-too-broad:' + root)
    if (root.split(path.sep).some((s) => CREDENTIAL_SEGMENTS.has(s))) problems.push('read-root-credential-location:' + root)
  }
  for (const c of caches) if (!Object.prototype.hasOwnProperty.call(CACHE_ENV, c.kind)) problems.push('cache-kind-unknown:' + c.kind)
  const tempDirs = new Map()   // taskKey -> private temp dir

  function privateTemp(key) {
    let dir = tempDirs.get(key)
    if (!dir) { dir = fs.mkdtempSync(path.join(tempBase, 'nova-task-')); fs.chmodSync(dir, 0o700); dir = real(dir); tempDirs.set(key, dir) }
    return dir
  }

  function profile({ workspaceRoot, tempDir, mode }) {
    const w = real(workspaceRoot)
    const rules = ['(version 1)', '(allow default)',
      '(deny file-read-data ' + DENY_READ_TREES.map((t) => '(subpath ' + sb(t) + ')').join(' ') + ')',
      '(allow file-read-data (subpath ' + sb(w) + ') (subpath ' + sb(tempDir) + ')' + readRoots.map((r) => ' (subpath ' + sb(r) + ')').join('') + ')',
      '(deny file-write*)',
      '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty")' + (mode === 'read-only' ? '' : ' (subpath ' + sb(w) + ') (subpath ' + sb(tempDir) + ')') + ')',
      '(deny network*)']
    // protected roots are denied again AFTER the allows: last match wins, so nothing above can re-open them
    if (protectedRoots.length) rules.push('(deny file-read-data file-write* ' + protectedRoots.map((p) => '(subpath ' + sb(p) + ')').join(' ') + ')')
    return rules.join('\n')
  }

  /** The confined argv for one command of a bound session (never reads the model's command, only wraps it). */
  function confineArgv(argv, { workspaceRoot, taskKey, mode }) {
    if (problems.length) throw Object.assign(new Error('nova shell unavailable: ' + problems[0]), { code: 'SANDBOX_UNAVAILABLE' })
    const tempDir = privateTemp(taskKey)
    const toolPath = [...new Set([...readRoots.map((r) => path.join(r, 'bin')).filter((p) => fs.existsSync(p)), ...discovered, ...SYSTEM_PATH])].join(':')
    const cacheEnv = caches.filter((c) => c.kind !== 'npm').map((c) => CACHE_ENV[c.kind] + '=' + c.dir)
    // an explicitly configured read-only npm cache replaces the private one (npm reads it offline)
    const env = offlineEnv(tempDir).map((e) => (e.startsWith('npm_config_cache=') && caches.some((c) => c.kind === 'npm') ? 'npm_config_cache=' + caches.find((c) => c.kind === 'npm').dir : e))
    return ['/usr/bin/env', '-i', 'PATH=' + toolPath, 'HOME=' + tempDir, 'TMPDIR=' + tempDir, 'LANG=C.UTF-8', 'NOVA_SANDBOX=1', ...env, ...cacheEnv, SANDBOX_EXEC, '-p', profile({ workspaceRoot, tempDir, mode: mode || 'workspace-write' }), '--', ...argv]
  }

  /**
   * Wrap `sandbox.confine` (the existing DSH seam) for bound sessions. `bindingOf(sessionId)` is the adapter's
   * binding registry. Returns a disposer that restores the original method.
   */
  function install(sandbox, bindingOf) {
    if (problems.length) return null
    if (!sandbox || typeof sandbox.confine !== 'function') { problems.push('sandbox-provider-missing'); return null }
    const original = sandbox.confine
    const wrapped = async function confineForNova(argv, policy, signal) {
      const binding = policy && policy.sessionId ? bindingOf(policy.sessionId) : null
      if (!binding) return original.call(this, argv, policy, signal)             // not a Nova session: DSH's own confinement, untouched
      if (!policy || policy.mode === 'danger-full-access') throw Object.assign(new Error('Nova sessions never run unconfined'), { code: 'SANDBOX_UNAVAILABLE' })
      const base = await original.call(this, ['/usr/bin/true'], policy, signal)  // keeps DSH's enforcement/denial vocabulary for the result
      return { ...base, argv: confineArgv(argv, { workspaceRoot: binding.workspaceRoot, taskKey: binding.tempKey || binding.taskId, mode: policy.mode }), enforcement: 'full' }
    }
    sandbox.confine = wrapped
    return () => { if (sandbox.confine === wrapped) sandbox.confine = original }
  }

  function cleanup() { for (const dir of tempDirs.values()) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } } tempDirs.clear() }

  return Object.freeze({ available: () => problems.length === 0, problems: () => [...problems], toolchains: () => ({ discovered: [...discovered], roots: [...explicitRoots], caches: caches.map((c) => ({ ...c })) }), profile, confineArgv, install, privateTemp, cleanup })
}

module.exports = { createNovaShell, DENY_READ_TREES, DISCOVERABLE, offlineEnv }

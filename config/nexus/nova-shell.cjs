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
 * PROCESS OWNERSHIP (NX-08). Every confined command starts through a one-line wrapper that records its process-group id in the task's
 * private temp directory (`pids/`), which is deterministic per task and per installation, so the record survives a host restart. The
 * Controller can then list, kill and CONFIRM the end of every process group of a task (`processesOf`, `killTask`), and sweep groups a
 * crashed host left behind (`sweep`). A PID is trusted only while it is still the leader of its own group and started no later than its
 * record (PID reuse is refused). The profile denies setsid(2) and setpgid(2). Membership does not depend on groups either: the kernel is
 * asked (sandbox_check, through the runtime's bundled FFI) which processes run under THIS task's profile: sandboxed, allowed to read this
 * task's own record directory, denied the user's home. That finds a process that left its group or session in any way (posix_spawn
 * SETSID/SETPGROUP included); it is ended with the task, and the end is confirmed only when no such process remains. Without that probe the
 * shell is unavailable (fail closed).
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
const crypto = require('node:crypto')
const childProcess = require('node:child_process')
/** The wrapper: record "<pgid> <epoch seconds>" under the task's pids/ directory, then become the command (same PID, same group). */
const PID_WRAPPER = 'd="$NOVA_PIDDIR"; [ -d "$d" ] && printf "%s %s\\n" "$$" "$(/bin/date +%s)" > "$d/p$$"; exec "$@"'
/** sandbox_check(2) through koffi (bundled with the DSH runtime): null when it cannot be loaded (the shell is then unavailable). */
function loadSandboxProbe(appRoots) {
  for (const root of appRoots) {
    try {
      const koffi = require('node:module').createRequire(path.join(root, 'package.json'))('koffi')
      const fn = koffi.load('/usr/lib/libSystem.B.dylib').func('int sandbox_check(int pid, const char *op, int type, ...)')
      const NO_REPORT = 0x40000000
      // RAW answers: 1 = sandboxed / denied, 0 = not sandboxed / allowed, anything else = no answer (the caller decides what that means)
      return {
        sandboxedRaw: (pid) => fn(pid, null, 0),
        readRaw: (pid, p) => fn(pid, 'file-read-data', 1 | NO_REPORT, 'str', p),
      }
    } catch { /* next root */ }
  }
  return null
}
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
  // one namespace per installation (the protected data root), so two installations never sweep each other's tasks
  const instance = crypto.createHash('sha256').update(String(options.instance || (options.protectedRoots || [])[0] || 'default')).digest('hex').slice(0, 12)
  const tempBase = path.join(real(options.tempBase || os.tmpdir()), 'nova-' + instance)
  // The canary token is per installation and KEPT across host restarts (an owner-only file), so a new host recognises the processes a previous
  // host started. A token re-derived per host named a path that existed under no profile; sandbox_check answers "denied" for a missing path
  // under ANY profile, so the startup sweep took unrelated sandboxed processes (macOS services, other apps) for Nova processes (incident 2026-12-03).
  let secret = null
  function instanceSecret() {
    if (secret) return secret
    fs.mkdirSync(tempBase, { recursive: true, mode: 0o700 }); checkOwned(tempBase)
    const f = path.join(tempBase, '.member-secret')
    try { fs.writeFileSync(f, crypto.randomBytes(16).toString('hex'), { flag: 'wx', mode: 0o600 }) } catch (error) { if (!error || error.code !== 'EEXIST') throw error }
    const st = fs.lstatSync(f); const text = fs.readFileSync(f, 'utf8').trim()
    if (!st.isFile() || (typeof process.getuid === 'function' && st.uid !== process.getuid()) || !/^[0-9a-f]{32}$/.test(text)) throw Object.assign(new Error('nova shell: ' + f + ' is not an owner-only member secret'), { code: 'SANDBOX_UNAVAILABLE' })
    secret = text; return secret
  }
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
  // every signal goes through here: a test qualifies containment with a recorder and never signals a host process (incident 2026-12-02)
  const signal = typeof options.signal === 'function' ? options.signal : (pid, sig) => process.kill(pid, sig)
  const exists = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return Boolean(error && error.code === 'EPERM') } }
  // probe roots, in order: explicit, the host app, the runtime root, and last the runtime this Node belongs to (<root>/runtime/node/bin/node -> <root>/app)
  const probe = platform === 'darwin' ? (options.sandboxProbe !== undefined ? options.sandboxProbe : loadSandboxProbe([options.appRoot, process.env.AIH_HOST_APP, process.env.NEXUS_RUNTIME_ROOT && path.join(process.env.NEXUS_RUNTIME_ROOT, 'app'), path.resolve(real(process.execPath), '..', '..', '..', '..', 'app')].filter(Boolean))) : null
  if (platform === 'darwin' && !problems.length && !probe) problems.push('process-membership-probe-unavailable (koffi not found in the runtime)')
  const canary = real(os.homedir())

  /** The task's private temp directory: deterministic per task (a restart finds its process records), owner-only, never a link. */
  function privateTemp(key) {
    let dir = tempDirs.get(key)
    if (dir) return dir
    fs.mkdirSync(tempBase, { recursive: true, mode: 0o700 }); checkOwned(tempBase)
    dir = path.join(tempBase, 'task-' + crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 24))
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (!error || error.code !== 'EEXIST') throw error }
    checkOwned(dir); fs.mkdirSync(path.join(dir, 'pids'), { recursive: true, mode: 0o700 })
    dir = real(dir); tempDirs.set(key, dir)
    ensureCanary(dir)
    return dir
  }
  /** The canary must EXIST: sandbox_check answers "denied" for a missing path under any profile, which would make every sandboxed process look alike. */
  function ensureCanary(dir) { const c = membershipCanary(dir); if (!fs.existsSync(c)) { fs.writeFileSync(c, ''); fs.chmodSync(c, 0o400) } }
  function checkOwned(dir) {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw Object.assign(new Error('nova shell: ' + dir + ' is not an owner-only directory'), { code: 'SANDBOX_UNAVAILABLE' })
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700)
  }

  // ── process ownership ──
  /** Live (non-zombie) members of each process group: one `ps` for all groups (a zombie has ended: it only awaits its parent's wait). */
  const etimeSeconds = (s) => { const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s).trim()); return m ? Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null }
  /** Live (non-zombie) members of the given process groups, with their start times (epoch seconds), from one `ps`. */
  function groupMembers(pgids) {
    const out = new Map(pgids.map((g) => [g, []])); if (!pgids.length) return out
    const r = childProcess.spawnSync('/bin/ps', ['-axo', 'pid=,pgid=,stat=,etime='], { encoding: 'utf8', env: { LANG: 'C', LC_ALL: 'C' } })
    const now = Date.now() / 1000
    for (const line of String(r.stdout || '').split('\n')) { const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)/.exec(line); if (m && out.has(Number(m[2])) && !m[3].startsWith('Z')) { const e = etimeSeconds(m[4]); out.get(Number(m[2])).push({ pid: Number(m[1]), startedAt: e === null ? null : now - e }) } }
    return out
  }
  function liveMembers(pgids) { const g = groupMembers(pgids); return new Map([...g].map(([k, v]) => [k, v.length])) }
  /**
   * Is the recorded group still the task's? Its leader is alive and started no later than the record, or (the leader exited, e.g. a check that
   * started a background child and returned) its members are alive and ALL started after the record: a group id is never reused while the
   * group has members, and a reused id would have a leader that started after the record.
   * In BOTH cases the kernel must also confirm that every process checked runs under THIS task's profile: a group id can be reused after the
   * task's group ended, and a leaderless group of another app (an Electron helper group) whose members started after an old record passed the
   * time test alone and was killed (incident 2026-12-03).
   */
  function ownedGroup(r, members, dir) {
    if (!members.length) return false
    const isMember = (pid) => ownership(pid, dir) === 'member'
    const leader = members.find((m) => m.pid === r.pid)
    if (leader) return sameProcess(r.pid, r.recordedAt) && isMember(r.pid)
    return members.every((m) => m.startedAt !== null && m.startedAt >= r.recordedAt - 2 && isMember(m.pid))
  }
  const alive = (pgid) => liveMembers([pgid]).get(pgid) > 0
  /** Is `pid` still the leader of its own group, started no later than its record? (otherwise the PID was reused: never signalled) */
  function sameProcess(pid, recordedAt) {
    // elapsed time, not a wall-clock start (no time zone or locale to get wrong): started = now - elapsed
    const r = childProcess.spawnSync('/bin/ps', ['-o', 'pgid=', '-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', env: { LANG: 'C', LC_ALL: 'C' } })
    if (r.status !== 0 || !r.stdout.trim()) return false
    const m = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(r.stdout.trim()); if (!m || Number(m[1]) !== pid) return false
    const elapsed = Number(m[2] || 0) * 86400 + Number(m[3] || 0) * 3600 + Number(m[4]) * 60 + Number(m[5])
    return Date.now() / 1000 - elapsed <= recordedAt + 2
  }
  function recordsOf(dir) {
    let names = []; try { names = fs.readdirSync(path.join(dir, 'pids')) } catch { return [] }
    return names.filter((n) => /^p\d+$/.test(n)).map((n) => { let text = ''; try { text = fs.readFileSync(path.join(dir, 'pids', n), 'utf8') } catch { /* gone */ } const m = /^(\d+) (\d+)/.exec(text); return m ? { file: path.join(dir, 'pids', n), pid: Number(m[1]), recordedAt: Number(m[2]) } : null }).filter(Boolean)
  }
  /** The task's live process groups (records of groups that ended, or whose PID was reused, are dropped). */
  function processesOf(key) {
    const out = []
    const dir = privateTemp(key); const recs = recordsOf(dir); const g = groupMembers(recs.map((r) => r.pid))
    for (const r of recs) { if (ownedGroup(r, g.get(r.pid) || [], dir)) out.push({ pid: r.pid, recordedAt: r.recordedAt }); else if (!(g.get(r.pid) || []).length) { try { fs.rmSync(r.file, { force: true }) } catch { /* next time */ } } }
    const grouped = new Set(out.flatMap((r) => (g.get(r.pid) || []).map((m) => m.pid)))
    const scan = profileScan(privateTemp(key))
    for (const pid of scan.members) if (!grouped.has(pid)) out.push({ pid, recordedAt: null, escaped: true })
    for (const pid of scan.ambiguous) out.push({ pid, recordedAt: null, ambiguous: true })   // blocks capture like a live process: ownership unknown
    return out
  }
  /**
   * Ownership of `pid` by the profile of task directory `dir`: 'member' (sandboxed, allowed to read the task's record directory, DENIED its
   * canary, a rule only this profile has, and DENIED the user's home), 'not' (any clear answer that differs), or 'ambiguous' (the process
   * exists but the kernel gave no clear answer). An ambiguous process is NEVER signalled, and it makes the task's cleanup unconfirmed.
   */
  function ownership(pid, dir) {
    let s; let a; let c; let h
    if (!fs.existsSync(membershipCanary(dir))) return 'not'   // without the canary file the kernel's answers identify nothing: never a member
    try { s = probe.sandboxedRaw(pid) } catch { return exists(pid) ? 'ambiguous' : 'not' }
    if (s === 0) return 'not'
    if (s !== 1) return exists(pid) ? 'ambiguous' : 'not'
    try { a = probe.readRaw(pid, path.join(dir, 'pids')); c = probe.readRaw(pid, membershipCanary(dir)); h = probe.readRaw(pid, canary) } catch { return exists(pid) ? 'ambiguous' : 'not' }
    if (![a, c, h].every((x) => x === 0 || x === 1)) return exists(pid) ? 'ambiguous' : 'not'
    return a === 0 && c === 1 && h === 1 ? 'member' : 'not'
  }
  /** This user's live processes under the profile of task directory `dir` (wherever their group or session is), and the ambiguous ones. */
  function profileScan(dir) {
    const out = { members: [], ambiguous: [] }
    if (!probe) return out
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1
    const r = childProcess.spawnSync('/bin/ps', ['-axo', 'pid=,uid=,stat='], { encoding: 'utf8', env: { LANG: 'C', LC_ALL: 'C' } })
    for (const line of String(r.stdout || '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line); if (!m || m[3].startsWith('Z') || Number(m[2]) !== uid) continue   // only this user's processes are ever considered
      const pid = Number(m[1]); if (pid === process.pid || pid <= 1) continue
      const o = ownership(pid, dir); if (o === 'member') out.members.push(pid); else if (o === 'ambiguous') out.ambiguous.push(pid)
    }
    return out
  }
  const profileMembers = (dir) => profileScan(dir).members
  // asynchronous waits: the host's own event loop must run to reap the children it spawned (a blocked loop leaves zombies behind)
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  async function waitGone(groups, ms) { const end = Date.now() + ms; for (;;) { const m = liveMembers(groups.map((r) => r.pid)); const left = groups.filter((r) => m.get(r.pid) > 0); if (!left.length || Date.now() >= end) return left; await pause(50) } }
  /** Kill every process group of the task (TERM, then KILL) and CONFIRM the end: { confirmed, killed, survivors }. Never signals a reused PID. */
  async function killGroups(dir, graceMs = 1500) {
    const recs = recordsOf(dir); const g = groupMembers(recs.map((r) => r.pid))
    const live = recs.filter((r) => ownedGroup(r, g.get(r.pid) || [], dir))
    // a group is signalled only if it is STILL the task's at that instant (re-read just before: a group that ended and whose id was reused is not)
    const signalGroup = (r, sig) => { const now = groupMembers([r.pid]).get(r.pid) || []; if (ownedGroup(r, now, dir)) { try { signal(-r.pid, sig) } catch { /* already gone */ } } }
    for (const r of live) signalGroup(r, 'SIGTERM')
    let left = await waitGone(live, graceMs)
    for (const r of left) signalGroup(r, 'SIGKILL')
    left = await waitGone(left, 3000)
    // anything still running under this task's profile left its group or session: end it individually, re-checking ownership right before each signal
    let scan = profileScan(dir); let escaped = scan.members; const escapedSeen = escaped.length
    for (let round = 0; escaped.length && round < 4; round += 1) {
      for (const pid of escaped) { if (ownership(pid, dir) === 'member') { try { signal(pid, round ? 'SIGKILL' : 'SIGTERM') } catch { /* gone */ } } }
      await pause(round ? 300 : 800); scan = profileScan(dir); escaped = scan.members
    }
    const ended = new Set(live.filter((r) => !left.includes(r)).map((r) => r.file))
    for (const r of recordsOf(dir)) if (ended.has(r.file) || !(liveMembers([r.pid]).get(r.pid) > 0)) { try { fs.rmSync(r.file, { force: true }) } catch { /* next time */ } }
    // ownership that cannot be established (an ambiguous process) means cleanup is NOT confirmed: the caller holds the task and accepts nothing
    return { confirmed: left.length === 0 && escaped.length === 0 && scan.ambiguous.length === 0, killed: live.length + escapedSeen, escaped: escapedSeen, survivors: [...left.map((r) => r.pid), ...escaped], ambiguous: scan.ambiguous }
  }
  const killTask = (key, graceMs) => killGroups(privateTemp(key), graceMs)
  /** Live (non-zombie) processes of all of a task's recorded groups: the process-count bound of a running check reads it. */
  function membersOf(key) { const dir = privateTemp(key); const recs = recordsOf(dir); const m = liveMembers(recs.map((r) => r.pid)); return Math.max(recs.reduce((n, r) => n + (m.get(r.pid) || 0), 0), profileMembers(dir).length) }
  /** Delete a task's temp directory, only once its processes are confirmed ended. */
  async function removeTask(key) {
    const dir = privateTemp(key); const r = await killGroups(dir)
    if (r.confirmed) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } tempDirs.delete(key) }
    return r
  }
  /** At host start, before any session is bound: end every process group a previous host of THIS installation left behind. */
  async function sweep(graceMs) {
    let dirs = []; try { dirs = fs.readdirSync(tempBase).filter((n) => /^task-[0-9a-f]{24}$/.test(n)).map((n) => path.join(tempBase, n)) } catch { return { confirmed: true, killed: 0, survivors: [] } }
    const all = []
    for (const d of dirs) { try { checkOwned(d); fs.mkdirSync(path.join(d, 'pids'), { recursive: true, mode: 0o700 }); ensureCanary(real(d)) } catch { continue } all.push(await killGroups(real(d), graceMs)) }
    return { confirmed: all.every((x) => x.confirmed), killed: all.reduce((n, x) => n + x.killed, 0), survivors: all.flatMap((x) => x.survivors) }
  }

  /** A path only THIS task's profile denies (its name carries a per-installation, per-task secret token): the membership canary. */
  const membershipCanary = (tempDir) => path.join(tempDir, 'pids', '.nova-member-' + crypto.createHash('sha256').update(instanceSecret() + ':' + tempDir).digest('hex').slice(0, 24))
  function profile({ workspaceRoot, tempDir, mode }) {
    const w = real(workspaceRoot)
    const rules = ['(version 1)', '(allow default)',
      '(deny file-read-data ' + DENY_READ_TREES.map((t) => '(subpath ' + sb(t) + ')').join(' ') + ')',
      '(allow file-read-data (subpath ' + sb(w) + ') (subpath ' + sb(tempDir) + ')' + readRoots.map((r) => ' (subpath ' + sb(r) + ')').join('') + ')',
      '(deny file-write*)',
      // the process record (pids/) is writable in every mode, so even a read-only command can be found and ended
      '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty") (subpath ' + sb(path.join(tempDir, 'pids')) + ')' + (mode === 'read-only' ? '' : ' (subpath ' + sb(w) + ') (subpath ' + sb(tempDir) + ')') + ')',
      '(deny network*)',
      // NX-08: a command cannot leave its task's process group or session (setsid(2), daemon(3), setpgid(2)); DSH detaches the job BEFORE the
      // profile applies. Residual gap (measured, stated): posix_spawn with POSIX_SPAWN_SETSID / SETPGROUP is not a syscall Seatbelt filters.
      '(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))']
    // protected roots are denied again AFTER the allows: last match wins, so nothing above can re-open them
    if (protectedRoots.length) rules.push('(deny file-read-data file-write* ' + protectedRoots.map((p) => '(subpath ' + sb(p) + ')').join(' ') + ')')
    // the membership canary: a rule no other sandbox profile can contain (last, so nothing re-allows it)
    if (tempDir !== '/T') rules.push('(deny file-read-data file-write* (literal ' + sb(membershipCanary(tempDir)) + '))')   // nor can a command delete it
    return rules.join('\n')
  }

  /** The confined argv for one command of a bound session (never reads the model's command, only wraps it). */
  const RESERVED_ENV = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'NOVA_SANDBOX', 'NOVA_PIDDIR', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'LD_PRELOAD', 'NODE_OPTIONS'])
  function confineArgv(argv, { workspaceRoot, taskKey, mode, extraEnv }) {
    // extra variables (N03 checks: CI, the candidate's identity): plain names and single-line values only; never one the sandbox sets or a loader hook
    const extra = Object.entries(extraEnv || {}).map(([k, v]) => {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k) || RESERVED_ENV.has(k) || typeof v !== 'string' || v.length > 512 || /[\u0000-\u001f]/.test(v)) throw Object.assign(new Error('nova shell: refused environment variable ' + JSON.stringify(k)), { code: 'SANDBOX_ENV_REFUSED' })
      return k + '=' + v
    })
    if (problems.length) throw Object.assign(new Error('nova shell unavailable: ' + problems[0]), { code: 'SANDBOX_UNAVAILABLE' })
    const tempDir = privateTemp(taskKey)
    const toolPath = [...new Set([...readRoots.map((r) => path.join(r, 'bin')).filter((p) => fs.existsSync(p)), ...discovered, ...SYSTEM_PATH])].join(':')
    const cacheEnv = caches.filter((c) => c.kind !== 'npm').map((c) => CACHE_ENV[c.kind] + '=' + c.dir)
    // an explicitly configured read-only npm cache replaces the private one (npm reads it offline)
    const env = offlineEnv(tempDir).map((e) => (e.startsWith('npm_config_cache=') && caches.some((c) => c.kind === 'npm') ? 'npm_config_cache=' + caches.find((c) => c.kind === 'npm').dir : e))
    return ['/usr/bin/env', '-i', 'PATH=' + toolPath, 'HOME=' + tempDir, 'TMPDIR=' + tempDir, 'LANG=C.UTF-8', 'NOVA_SANDBOX=1', 'NOVA_PIDDIR=' + path.join(tempDir, 'pids'), ...env, ...cacheEnv, ...extra, SANDBOX_EXEC, '-p', profile({ workspaceRoot, tempDir, mode: mode || 'workspace-write' }), '--', '/bin/sh', '-c', PID_WRAPPER, 'nova-command', ...argv]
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

  /** Remove the task temp directories, only after their processes are confirmed ended (a directory with a live process is kept). */
  async function cleanup() { for (const [key, dir] of [...tempDirs]) { if ((await killGroups(dir)).confirmed) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } tempDirs.delete(key) } } }

  return Object.freeze({ available: () => problems.length === 0, problems: () => [...problems], toolchains: () => ({ discovered: [...discovered], roots: [...explicitRoots], caches: caches.map((c) => ({ ...c })) }), processesOf, killTask, membersOf, removeTask, sweep, kind: () => 'macos-seatbelt', profileDigest: () => crypto.createHash('sha256').update(profile({ workspaceRoot: '/W', tempDir: '/T', mode: 'workspace-write' })).digest('hex'), profile, confineArgv, install, privateTemp, cleanup })
}

module.exports = { createNovaShell, DENY_READ_TREES, DISCOVERABLE, offlineEnv }

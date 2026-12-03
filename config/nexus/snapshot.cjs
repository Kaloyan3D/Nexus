'use strict'

/**
 * nexus/snapshot — Nova (P3/N03) immutable candidate capture.
 *
 * Captures the CONTENT of a workspace into a content-addressed store that lives
 * outside every workspace (<data>/nexus/nova/snapshots/<snapshotDigest>/), so
 * verification and review run against captured bytes, never against a live
 * directory an agent may still be writing.
 *
 * POLICY (explicit, and the only one):
 *   included     regular files and symlinks, as `100644`/`100755`/`120000`.
 *                With git: tracked files plus untracked files that git does
 *                not ignore (`ls-files --cached --others --exclude-standard`),
 *                so tracked edits, new files and ignore rules all agree with
 *                the user's repository. Without git: every file except the
 *                excluded names.
 *   deletions    with git, a tracked path missing from the working tree is a
 *                `deleted` manifest entry (base = the HEAD tree). Without git
 *                there is no base and no deletion information.
 *   excluded     any `.git` path segment and the top-level `.ai-harness`
 *                directory (legacy ledger, not candidate content).
 *   symlinks     never followed. A link is recorded by its target string and
 *                must be relative and stay inside the workspace, lexically AND
 *                after resolving the real parent chain. An absolute, escaping
 *                or otherwise unsafe link REFUSES the capture
 *                (SNAPSHOT_UNSAFE_SYMLINK): a trusted candidate that points at
 *                the host must not exist.
 *   refused      sockets, FIFOs, devices, non-NFC paths, files over the size
 *                limit, more than the entry/total limits.
 *   not captured empty directories (no manifest representation), extended
 *                attributes, ownership, timestamps.
 *
 * BASELINE BINDING (NX-05). A capture taken with `baseline` (the attempt's pre-execution snapshot) uses the BASELINE's mode, and in git mode:
 *   - every path the baseline captured stays in the candidate while it exists, whatever git says now, so untracking a file, editing a
 *     `.gitignore`, `.git/info/exclude` or `core.excludesFile`, or changing the index can never hide a change;
 *   - the repository must still be the same kind of thing: the workspace is its top level and `.git` a real directory
 *     (SNAPSHOT_REPOSITORY_CHANGED otherwise);
 *   - every IGNORED file is compared with the baseline's ignored index (size, mode, mtime, ctime, inode; links by target). Unchanged ignored
 *     files (a prebuilt binary, dependencies) are outside the candidate, as git says. A created, changed or removed ignored path is recorded
 *     in the provenance (path, change, category, size; never its content). A recognizable build or cache artifact (node_modules, dist,
 *     __pycache__, *.pyc, binaries, …) is allowed; a credential-like name, or anything that may be source or configuration, refuses the
 *     capture (SNAPSHOT_IGNORED_CHANGE_UNASSESSABLE): it cannot be assessed safely, so it is never silently left out.
 * A capture WITHOUT a baseline (the baseline itself) chooses the mode (git at a repository's top level, directory elsewhere) and writes the
 * ignored index next to the store (`ignored/<digest>.json`), returned as `ignoredIndexDigest`.
 *
 * CONSISTENCY. The tree is read twice. Pass 1 stats and hashes every file
 * (stat before and after the read must agree) while writing its blob; pass 2
 * re-enumerates and re-hashes everything and must reproduce pass 1 exactly
 * (same path set, types, sizes, link targets, digests). Any difference
 * (a file written, added or removed while capturing) refuses the capture
 * (SNAPSHOT_UNSTABLE): a mixed snapshot is never published. A capture that
 * dies midway leaves only a `.tmp-*` directory; the snapshot appears
 * atomically (rename of a fully written, fsynced directory) or not at all.
 *
 * EXECUTION. `materialize` rebuilds the tree in a caller-owned directory from
 * the blobs, re-hashing each blob against the manifest first, then re-walks the
 * result. A tampered or missing blob is SNAPSHOT_CORRUPT and nothing is run.
 * This is NOT a sandbox: the verification process runs with the host's
 * privileges in a copy; the guarantee is *which bytes* it sees.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const childProcess = require('node:child_process')
const C = require('./contracts.cjs')

const { NovaError } = C
const DEFAULT_LIMITS = Object.freeze({ maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024, maxEntries: C.LIMITS.manifestEntries })
const EXCLUDED_TOP = new Set(['.ai-harness'])
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

function fsyncPath(p) {
  if (process.platform === 'win32') return
  const fd = fs.openSync(p, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
function writeFileDurable(file, data, mode = 0o600) {
  const fd = fs.openSync(file, 'wx', mode)
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
const isExcluded = (rel) => rel.split('/').some((segment) => segment === '.git') || EXCLUDED_TOP.has(rel.split('/')[0])

/**
 * git plumbing over a repository the WORKER can write (its .git/config included). Only commands that execute nothing from that configuration
 * are used: no `status`/`diff` (they may run a configured clean filter while re-hashing a file), and every hook into the host is switched off
 * on the command line (`core.fsmonitor` would run a command, `core.hooksPath`, system and global configuration are not read). NX-14/D7.
 */
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.sshCommand=false', '-c', 'protocol.allow=never']
function git(root, args) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.tmpdir(), GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', LANG: 'C' }
  const result = childProcess.spawnSync('git', [...GIT_SAFE, '-C', root, ...args], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env })
  return result.error || result.status !== 0 ? null : result.stdout
}
/** git's own blob id of some bytes, WITHOUT any filter (what `git hash-object --no-filters` prints). */
const gitBlobId = (data) => crypto.createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex')

const IGNORED_LIMIT = 500000
const ARTIFACT_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'coverage', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.venv', 'venv', '.gradle', '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '.nyc_output', 'bin', 'obj', '.svelte-kit', '.angular', '.dart_tool', '.eggs'])
const ARTIFACT_EXT = /\.(?:pyc|pyo|o|obj|a|so|dylib|dll|exe|class|jar|war|log|tmp|tsbuildinfo|lcov|test|prof|out|wasm)$/i
const SENSITIVE_NAME = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|keystore|jks|kdbx|crt|cer)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\..*)?|secrets?(?:\..*)?|.*token.*|.*secret.*)$/i
const lexists = (p) => { try { fs.lstatSync(p); return true } catch { return false } }

/** Fingerprint of one ignored entry: enough to see any content change (ctime moves on every write and cannot be set back). */
function fingerprint(realRoot, rel) {
  const st = fs.lstatSync(path.join(realRoot, rel))
  if (st.isSymbolicLink()) return ['l', fs.readlinkSync(path.join(realRoot, rel))]
  return [st.isFile() ? 'f' : 's', st.size, st.mode & 0o7777, st.mtimeMs, st.ctimeMs, st.ino]
}
/** What a created/changed ignored path is: an artifact git is right to leave out, or something that cannot be assessed safely. */
function classifyIgnored(realRoot, rel, fp) {
  const parts = rel.split('/'); const base = parts[parts.length - 1]
  if (SENSITIVE_NAME.test(base)) return 'sensitive'
  if (parts.slice(0, -1).some((s) => ARTIFACT_DIRS.has(s) || s.endsWith('.egg-info'))) return 'artifact'
  if (!fp || fp[0] === 'l') return 'unassessable'
  if (ARTIFACT_EXT.test(base)) return 'artifact'
  if (fp[0] === 'f') {
    if (fp[2] & 0o111) return 'artifact'                                   // an executable build output (the navidrome binary)
    try {                                                                  // binary content is an artifact; text in an ignored path may be source or configuration
      const fd = fs.openSync(path.join(realRoot, rel), fs.constants.O_RDONLY | O_NOFOLLOW)
      try { const buf = Buffer.alloc(Math.min(8192, fp[1])); fs.readSync(fd, buf, 0, buf.length, 0); if (buf.includes(0)) return 'artifact' } finally { fs.closeSync(fd) }
    } catch { return 'unassessable' }
  }
  return 'unassessable'
}

function listGit(realRoot) {
  const top = git(realRoot, ['rev-parse', '--show-toplevel'])
  if (!top || fs.realpathSync(top.toString('utf8').trim()) !== realRoot) return null
  const tracked = git(realRoot, ['ls-files', '-z', '--cached'])
  const others = git(realRoot, ['ls-files', '-z', '--others', '--exclude-standard'])
  if (!tracked || !others) return null
  const gone = git(realRoot, ['ls-files', '-z', '--deleted'])
  const head = git(realRoot, ['rev-parse', '--verify', 'HEAD^{tree}'])
  const headCommit = git(realRoot, ['rev-parse', '--verify', 'HEAD'])
  const split = (b) => b.toString('utf8').split('\0').filter(Boolean)
  // HEAD's entries (plumbing, no filter): the read pass compares the worktree with them, so "dirty" never needs `git status`
  const lsTree = head ? git(realRoot, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']) : null
  const headEntries = new Map()
  if (lsTree) for (const rec of split(lsTree)) { const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(rec); if (m && m[2] === 'blob') headEntries.set(m[4], { mode: m[1], id: m[3] }) }
  return { tracked: new Set(split(tracked)), others: new Set(split(others)), deleted: gone ? split(gone) : [], headEntries: lsTree ? headEntries : null,
    provenance: { source: 'git', gitTree: head ? head.toString('utf8').trim() : null, gitHead: headCommit ? headCommit.toString('utf8').trim() : null, gitDirty: null } }
}
function walkAll(realRoot, limit) {
  const files = new Set()
  const walk = (dirRel) => {
    for (const entry of fs.readdirSync(path.join(realRoot, dirRel), { withFileTypes: true })) {
      const rel = dirRel ? dirRel + '/' + entry.name : entry.name
      if (isExcluded(rel)) continue
      if (entry.isDirectory()) walk(rel); else { files.add(rel); if (limit && files.size > limit) throw new NovaError('SNAPSHOT_TOO_LARGE', 'more than ' + limit + ' files in the workspace (ignored files included) to assess') }
    }
  }
  walk('')
  return files
}

/**
 * Enumerate candidate paths + provenance. `baseline` (optional): { mode: 'git'|'directory', visible: Set<string>, ignored: Map<string, fingerprint>|null }.
 * Returns also `ignoredIndex` (a Map) for a git-mode capture without a baseline, so the caller can store it.
 */
function enumerate(realRoot, useGit, baseline) {
  const provenance = { source: 'directory', gitHead: null, gitTree: null, gitDirty: null }
  if (baseline && baseline.mode === 'directory') useGit = false
  if (useGit !== false) {
    const g = listGit(realRoot)
    if (!g && baseline && baseline.mode === 'git') throw new NovaError('SNAPSHOT_REPOSITORY_CHANGED', 'the workspace was captured as a git repository at its top level and no longer is one')
    if (g) {
      if (baseline && baseline.mode === 'git') { let st = null; try { st = fs.lstatSync(path.join(realRoot, '.git')) } catch { st = null } if (!st || !st.isDirectory()) throw new NovaError('SNAPSHOT_REPOSITORY_CHANGED', 'the repository metadata (.git) is no longer a real directory') }
      const deleted = new Set(g.deleted)
      const files = new Set()
      for (const rel of g.tracked) { if (deleted.has(rel)) continue; if (lexists(path.join(realRoot, rel))) files.add(rel); else deleted.add(rel) }
      for (const rel of g.others) if (lexists(path.join(realRoot, rel))) files.add(rel)
      // baseline binding: what the baseline captured stays captured while it exists (no .gitignore, exclude or index change can hide it)
      let retained = 0
      if (baseline && baseline.visible) for (const rel of baseline.visible) if (!files.has(rel) && !isExcluded(rel) && lexists(path.join(realRoot, rel))) { files.add(rel); retained += 1 }
      const all = walkAll(realRoot, IGNORED_LIMIT)
      const ignoredNow = [...all].filter((rel) => !files.has(rel))
      const index = new Map(ignoredNow.map((rel) => [rel, fingerprint(realRoot, rel)]))
      const out = { files: [...files].filter((rel) => !isExcluded(rel)), deleted: [...deleted].filter((rel) => !isExcluded(rel)), provenance: { ...provenance, ...g.provenance }, headEntries: g.headEntries }
      if (!baseline) { out.ignoredIndex = index; out.provenance.ignored = { count: index.size }; return out }
      // compare the ignored files with the baseline's
      const changes = []
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
      for (const [rel, fp] of index) { const before = baseline.ignored ? baseline.ignored.get(rel) : undefined; if (before === undefined || !same(before, fp)) changes.push({ path: rel, change: before === undefined ? 'created' : 'modified', category: classifyIgnored(realRoot, rel, fp), size: fp[0] === 'f' ? fp[1] : null }) }
      if (baseline.ignored) for (const rel of baseline.ignored.keys()) if (!index.has(rel) && !files.has(rel)) changes.push({ path: rel, change: 'removed', category: 'removed', size: null })
      changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
      const bad = changes.filter((c) => c.category === 'sensitive' || c.category === 'unassessable')
      if (bad.length) throw Object.assign(new NovaError('SNAPSHOT_IGNORED_CHANGE_UNASSESSABLE', bad.length + ' ignored path(s) created or changed during the attempt cannot be assessed safely (credential-like name, or possibly source or configuration): ' + bad.slice(0, 5).map((c) => JSON.stringify(c.path) + ' (' + c.category + ')').join(', ')), { paths: bad.slice(0, 20).map((c) => ({ path: c.path, category: c.category, change: c.change })) })
      out.provenance.ignored = { count: index.size, retained, changeCount: changes.length, changes: changes.slice(0, 200), changesDigest: sha256(Buffer.from(JSON.stringify(changes))) }
      return out
    }
  }
  const files = walkAll(realRoot, 0)
  return { files: [...files].filter((rel) => !isExcluded(rel)), deleted: [], provenance }
}

/** The baseline a capture is bound to: its mode, the paths it captured and its ignored index (fail closed when any of it is unreadable). */
function loadBaseline(baseline) {
  if (!baseline) return null
  if (!baseline.digest || !baseline.storeDir) throw new NovaError('SNAPSHOT_BASELINE_UNAVAILABLE', 'the attempt baseline is incomplete')
  let snap
  try { snap = openSnapshot(baseline.storeDir, baseline.digest) } catch (error) { throw new NovaError('SNAPSHOT_BASELINE_UNAVAILABLE', 'the attempt baseline cannot be opened: ' + error.message) }
  const visible = new Set(snap.manifest.entries.filter((e) => !e.deleted).map((e) => e.path))
  if (!baseline.ignoredIndexDigest) return { mode: 'directory', visible, ignored: null }
  return { mode: 'git', visible, ignored: readIgnoredIndex(baseline.storeDir, baseline.ignoredIndexDigest) }
}
const indexDigest = (index) => sha256(Buffer.from(JSON.stringify([...index.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))))
function writeIgnoredIndex(storeDir, index) {
  const digest = indexDigest(index)
  const dir = path.join(fs.realpathSync(storeDir), 'ignored'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, digest + '.json')
  if (!fs.existsSync(file)) { const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex'); writeFileDurable(tmp, JSON.stringify({ schema: 'nexus.snapshot-ignored-index/1', entries: [...index.entries()] })); fs.renameSync(tmp, file); fs.chmodSync(file, 0o400) }
  return digest
}
function writePolicy(storeDir, snapshotDigest, policy) {
  const dir = path.join(storeDir, 'policy'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, snapshotDigest + '.json')
  if (fs.existsSync(file)) return   // first writer wins: any policy that produced this exact manifest recomputes it
  const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex'); writeFileDurable(tmp, JSON.stringify({ schema: 'nexus.snapshot-policy-record/1', snapshotDigest, ...policy })); fs.renameSync(tmp, file); fs.chmodSync(file, 0o400)
}
/**
 * The capture policy of a stored snapshot (a baseline or a candidate), as the `baseline` option of captureSnapshot/workspaceDigest, or null
 * when the snapshot was captured in directory mode (also every snapshot taken before NX-05): then `{ git: false }` reproduces it.
 */
function policyFor(storeDir, snapshotDigest) {
  if (!storeDir || !C.SHA256_HEX.test(String(snapshotDigest))) return null
  let rec = null
  try { rec = JSON.parse(fs.readFileSync(path.join(path.resolve(storeDir), 'policy', snapshotDigest + '.json'), 'utf8')) } catch { return null }
  if (!rec || rec.schema !== 'nexus.snapshot-policy-record/1' || rec.snapshotDigest !== snapshotDigest || rec.mode !== 'git' || !C.SHA256_HEX.test(String(rec.baselineDigest)) || !C.SHA256_HEX.test(String(rec.ignoredIndexDigest))) throw new NovaError('SNAPSHOT_BASELINE_UNAVAILABLE', 'the capture policy of the snapshot is unreadable')
  return { digest: rec.baselineDigest, ignoredIndexDigest: rec.ignoredIndexDigest, storeDir: path.resolve(storeDir) }
}
/** Options that recompute a stored snapshot's digest from the live workspace with the policy that produced it. */
const optionsFor = (storeDir, snapshotDigest) => { const b = policyFor(storeDir, snapshotDigest); return b ? { baseline: b } : { git: false } }

function readIgnoredIndex(storeDir, digest) {
  if (!C.SHA256_HEX.test(String(digest))) throw new NovaError('SNAPSHOT_BASELINE_UNAVAILABLE', 'invalid ignored index digest')
  let doc
  try { doc = JSON.parse(fs.readFileSync(path.join(path.resolve(storeDir), 'ignored', digest + '.json'), 'utf8')) } catch { throw new NovaError('SNAPSHOT_BASELINE_UNAVAILABLE', 'the baseline ignored index is missing or unreadable') }
  const index = new Map(Array.isArray(doc && doc.entries) ? doc.entries : [])
  if (doc.schema !== 'nexus.snapshot-ignored-index/1' || indexDigest(index) !== digest) throw new NovaError('SNAPSHOT_BASELINE_UNAVAILABLE', 'the baseline ignored index does not match its digest')
  return index
}

function checkParents(realRoot, rel) {
  let current = realRoot
  const parts = rel.split('/')
  for (const segment of parts.slice(0, -1)) {
    current = path.join(current, segment)
    const st = fs.lstatSync(current)
    if (!st.isDirectory()) throw new NovaError('SNAPSHOT_UNSAFE_SYMLINK', 'a parent of ' + JSON.stringify(rel) + ' is not a real directory (links are never followed)')
  }
}

function linkTarget(realRoot, rel) {
  const target = fs.readlinkSync(path.join(realRoot, rel))
  if (path.isAbsolute(target) || /^[A-Za-z]:/.test(target) || target.includes('\\') || target.includes('\0')) throw new NovaError('SNAPSHOT_UNSAFE_SYMLINK', 'link ' + JSON.stringify(rel) + ' has an absolute or non-POSIX target')
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target))
  if (resolved.startsWith('../') || resolved === '..' || resolved === '.') throw new NovaError('SNAPSHOT_UNSAFE_SYMLINK', 'link ' + JSON.stringify(rel) + ' escapes the workspace')
  // After resolving real parents, the real destination (if it exists) must remain inside the root.
  let real = null
  try { real = fs.realpathSync(path.join(realRoot, rel)) } catch { /* dangling inside the root is allowed */ }
  if (real !== null && real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new NovaError('SNAPSHOT_UNSAFE_SYMLINK', 'link ' + JSON.stringify(rel) + ' resolves outside the workspace')
  return target
}

function readFileStable(realRoot, rel, limits) {
  const full = path.join(realRoot, rel)
  const fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW)
  try {
    const before = fs.fstatSync(fd)
    if (!before.isFile()) throw new NovaError('SNAPSHOT_UNSUPPORTED_FILE_TYPE', 'not a regular file: ' + JSON.stringify(rel))
    if (before.size > limits.maxFileBytes) throw new NovaError('SNAPSHOT_TOO_LARGE', JSON.stringify(rel) + ' exceeds ' + limits.maxFileBytes + ' bytes')
    const data = Buffer.alloc(before.size)
    let offset = 0
    while (offset < data.length) { const n = fs.readSync(fd, data, offset, data.length - offset, offset); if (n === 0) break; offset += n }
    const after = fs.fstatSync(fd)
    if (offset !== data.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) throw new NovaError('SNAPSHOT_UNSTABLE', JSON.stringify(rel) + ' changed while it was being read')
    return { data, mode: (before.mode & 0o111) ? '100755' : '100644', size: before.size }
  } finally { fs.closeSync(fd) }
}

/** One full read pass: returns the sorted entry list; optionally writes blobs. */
function pass(realRoot, listing, limits, blobDir, fault) {
  const entries = []
  let total = 0
  const names = [...listing.files].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  if (names.length + listing.deleted.length > limits.maxEntries) throw new NovaError('SNAPSHOT_TOO_LARGE', 'more than ' + limits.maxEntries + ' entries')
  for (const rel of names) {
    if (rel !== rel.normalize('NFC')) throw new NovaError('SNAPSHOT_PATH_NOT_NFC', 'path is not NFC-normalized: ' + JSON.stringify(rel))
    checkParents(realRoot, rel)
    const st = fs.lstatSync(path.join(realRoot, rel))
    if (st.isSymbolicLink()) {
      const target = linkTarget(realRoot, rel)
      const blob = sha256(Buffer.from(target, 'utf8'))
      if (blobDir && !fs.existsSync(path.join(blobDir, blob))) writeFileDurable(path.join(blobDir, blob), target)
      entries.push({ path: rel, mode: '120000', blob, target, deleted: false, ...(listing.headEntries ? { gitId: gitBlobId(Buffer.from(target, 'utf8')) } : {}) })
    } else if (st.isFile()) {
      const file = readFileStable(realRoot, rel, limits)
      total += file.size
      if (total > limits.maxTotalBytes) throw new NovaError('SNAPSHOT_TOO_LARGE', 'total content exceeds ' + limits.maxTotalBytes + ' bytes')
      const blob = sha256(file.data)
      if (blobDir && !fs.existsSync(path.join(blobDir, blob))) writeFileDurable(path.join(blobDir, blob), file.data)
      entries.push({ path: rel, mode: file.mode, blob, deleted: false, ...(listing.headEntries ? { gitId: gitBlobId(file.data) } : {}) })
      if (fault) fault('after-file', { path: rel })
    } else throw new NovaError('SNAPSHOT_UNSUPPORTED_FILE_TYPE', 'special file refused: ' + JSON.stringify(rel))
  }
  for (const rel of listing.deleted) entries.push({ path: rel, mode: null, blob: null, deleted: true })
  if (listing.headEntries) {
    // dirty = anything that differs from HEAD: an untracked or deleted path, other bytes, another mode (git blob ids, no filter, nothing executed)
    let dirty = listing.deleted.length > 0 || entries.some((e) => !e.deleted && !listing.headEntries.has(e.path))
    if (!dirty) for (const e of entries) { if (e.deleted) continue; const h = listing.headEntries.get(e.path); if (!h || h.mode !== e.mode || h.id !== e.gitId) { dirty = true; break } }
    listing.provenance.gitDirty = dirty
  }
  for (const e of entries) delete e.gitId
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
  return entries
}

/**
 * @param {object} options
 * @param {string} options.root workspace root (taken from the N01 task, never from an agent)
 * @param {string} options.storeDir <data>/nexus/nova/snapshots
 * @param {boolean} [options.git] false forces directory mode
 * @param {(name:string, ctx:object)=>void} [options.faultPoint] in-process crash injection (code only)
 * @returns {{snapshotDigest:string, manifest:object, provenance:object, dir:string, created:boolean}}
 */
function captureSnapshot(options) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) }
  const fault = typeof options.faultPoint === 'function' ? options.faultPoint : () => {}
  let realRoot
  try { realRoot = fs.realpathSync(options.root); if (!fs.statSync(realRoot).isDirectory()) throw new Error('x') } catch { throw new NovaError('SNAPSHOT_ROOT_INVALID', 'the workspace root does not exist') }
  const store = path.resolve(options.storeDir)
  const realStore = (() => { fs.mkdirSync(store, { recursive: true, mode: 0o700 }); return fs.realpathSync(store) })()
  if (realStore === realRoot || realStore.startsWith(realRoot + path.sep) || realRoot.startsWith(realStore + path.sep)) throw new NovaError('STATE_INSIDE_WORKSPACE', 'the snapshot store must live outside the workspace')
  const tmp = path.join(realStore, '.tmp-' + crypto.randomBytes(8).toString('hex'))
  fs.mkdirSync(path.join(tmp, 'blobs'), { recursive: true, mode: 0o700 })
  try {
    const bound = loadBaseline(options.baseline)
    const listing = enumerate(realRoot, options.git, bound)
    const first = pass(realRoot, listing, limits, path.join(tmp, 'blobs'), fault)
    fault('between-passes', {})
    const listing2 = enumerate(realRoot, options.git, bound)
    if (JSON.stringify([...listing2.files].sort()) !== JSON.stringify([...listing.files].sort()) || JSON.stringify([...listing2.deleted].sort()) !== JSON.stringify([...listing.deleted].sort())) throw new NovaError('SNAPSHOT_UNSTABLE', 'the set of files changed while capturing')
    const second = pass(realRoot, listing2, limits, null, null)
    if (JSON.stringify(first) !== JSON.stringify(second)) throw new NovaError('SNAPSHOT_UNSTABLE', 'the workspace changed while capturing (the two read passes disagree)')
    if (JSON.stringify(listing.provenance.ignored || null) !== JSON.stringify(listing2.provenance.ignored || null) || (listing.ignoredIndex && indexDigest(listing.ignoredIndex) !== indexDigest(listing2.ignoredIndex))) throw new NovaError('SNAPSHOT_UNSTABLE', 'ignored files changed while capturing')
    const ignoredIndexDigest = listing.ignoredIndex ? writeIgnoredIndex(realStore, listing.ignoredIndex) : (bound && bound.mode === 'git' ? options.baseline.ignoredIndexDigest : null)
    const base = listing.provenance.gitTree ? { kind: 'git-tree', digest: sha256(Buffer.from('git-tree:' + listing.provenance.gitTree)) } : { kind: 'empty', digest: null }
    const manifest = { schema: 'nexus.snapshot-manifest/1', base, entries: first }
    const snapshotDigest = C.snapshotDigest(manifest)   // N01's strict manifest validation
    const meta = { schema: 'nexus.snapshot-meta/1', snapshotDigest, provenance: { ...listing.provenance, rootDigest: sha256(Buffer.from(realRoot)), capturedAt: new Date().toISOString(), policy: 'nexus.snapshot-policy/1', entries: first.length, bytes: first.reduce((n, e) => n + (e.deleted || e.mode === '120000' ? 0 : fs.statSync(path.join(tmp, 'blobs', e.blob)).size), 0) } }
    fault('after-blobs', {})
    writeFileDurable(path.join(tmp, 'manifest.json'), JSON.stringify(manifest))
    writeFileDurable(path.join(tmp, 'meta.json'), JSON.stringify(meta))
    fsyncPath(path.join(tmp, 'blobs')); fsyncPath(tmp)
    fault('before-publish', {})
    const dir = path.join(realStore, snapshotDigest)
    let created = true
    if (fs.existsSync(dir)) {
      // Content-addressed: an existing snapshot of the same digest is the same candidate bytes.
      verifyStoreDir(dir, snapshotDigest)
      fs.rmSync(tmp, { recursive: true, force: true }); created = false
    } else {
      fs.renameSync(tmp, dir)
      fsyncPath(realStore)
      for (const name of fs.readdirSync(path.join(dir, 'blobs'))) fs.chmodSync(path.join(dir, 'blobs', name), 0o400)
      fs.chmodSync(path.join(dir, 'manifest.json'), 0o400); fs.chmodSync(path.join(dir, 'meta.json'), 0o400)
    }
    // the policy that produced this candidate, so any later freshness check recomputes it the same way (git mode only; none = directory mode)
    if (listing.provenance.source === 'git') writePolicy(realStore, snapshotDigest, { mode: 'git', baselineDigest: bound ? options.baseline.digest : snapshotDigest, ignoredIndexDigest })
    return { snapshotDigest, manifest, provenance: meta.provenance, dir, created, ignoredIndexDigest, mode: listing.provenance.source }
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw error
  }
}

/**
 * Digest the workspace as it is NOW, with the same enumeration, read passes and
 * manifest rules as `captureSnapshot`, but without writing anything (no blobs,
 * no fsync, no store entry). N04 uses it for the completion freshness check:
 * the work on disk must still be exactly the verified candidate.
 */
function workspaceDigest(root, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) }
  let realRoot
  try { realRoot = fs.realpathSync(root); if (!fs.statSync(realRoot).isDirectory()) throw new Error('x') } catch { throw new NovaError('SNAPSHOT_ROOT_INVALID', 'the workspace root does not exist') }
  const listing = enumerate(realRoot, options.git, loadBaseline(options.baseline))
  const entries = pass(realRoot, listing, limits, null, null)
  const base = listing.provenance.gitTree ? { kind: 'git-tree', digest: sha256(Buffer.from('git-tree:' + listing.provenance.gitTree)) } : { kind: 'empty', digest: null }
  return C.snapshotDigest({ schema: 'nexus.snapshot-manifest/1', base, entries })
}

function verifyStoreDir(dir, expectedDigest) {
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) } catch { throw new NovaError('SNAPSHOT_CORRUPT', 'the snapshot manifest is missing or unreadable') }
  let digest
  try { digest = C.snapshotDigest(manifest) } catch (error) { throw new NovaError('SNAPSHOT_CORRUPT', 'the snapshot manifest is invalid: ' + error.message) }
  if (digest !== expectedDigest) throw new NovaError('SNAPSHOT_CORRUPT', 'the manifest does not match the snapshot digest')
  for (const entry of manifest.entries) {
    if (entry.deleted) continue
    let data
    try { data = fs.readFileSync(path.join(dir, 'blobs', entry.blob)) } catch { throw new NovaError('SNAPSHOT_CORRUPT', 'missing blob for ' + JSON.stringify(entry.path)) }
    if (sha256(data) !== entry.blob) throw new NovaError('SNAPSHOT_CORRUPT', 'blob does not match its digest for ' + JSON.stringify(entry.path))
  }
  return manifest
}

/** Open a stored snapshot, verifying the whole store entry (manifest digest and every blob). */
function openSnapshot(storeDir, snapshotDigest) {
  if (!C.SHA256_HEX.test(String(snapshotDigest))) throw new NovaError('SNAPSHOT_CORRUPT', 'invalid snapshot digest')
  const dir = path.join(path.resolve(storeDir), snapshotDigest)
  const manifest = verifyStoreDir(dir, snapshotDigest)
  let meta = null
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) } catch { /* provenance is advisory, the digest is not */ }
  return { snapshotDigest, manifest, meta, dir }
}

/** Fingerprint of a directory tree in manifest terms (for verifying a materialization). */
function treeEntries(root) {
  const out = []
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? rel + '/' + entry.name : entry.name
      const st = fs.lstatSync(path.join(root, r))
      if (st.isDirectory()) walk(r)
      else if (st.isSymbolicLink()) out.push({ path: r, mode: '120000', blob: sha256(Buffer.from(fs.readlinkSync(path.join(root, r)), 'utf8')) })
      else if (st.isFile()) out.push({ path: r, mode: (st.mode & 0o111) ? '100755' : '100644', blob: sha256(fs.readFileSync(path.join(root, r))) })
      else out.push({ path: r, mode: 'special', blob: null })
    }
  }
  walk('')
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
}

/**
 * Rebuild the candidate in `dest` (must not exist) from verified blobs and
 * confirm the result equals the manifest. Throws SNAPSHOT_CORRUPT otherwise.
 */
function materialize(snapshot, dest) {
  const verified = verifyStoreDir(snapshot.dir, snapshot.snapshotDigest)
  if (fs.existsSync(dest)) throw new NovaError('USAGE', 'the materialization target must not exist')
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 })
  const root = fs.realpathSync(dest)
  for (const entry of verified.entries) {
    if (entry.deleted) continue
    const target = path.join(root, entry.path)
    if (!path.resolve(target).startsWith(root + path.sep)) throw new NovaError('SNAPSHOT_CORRUPT', 'path escapes the materialization root')
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    if (entry.mode === '120000') fs.symlinkSync(entry.target, target)
    else { fs.writeFileSync(target, fs.readFileSync(path.join(snapshot.dir, 'blobs', entry.blob))); fs.chmodSync(target, entry.mode === '100755' ? 0o755 : 0o644) }
  }
  const expected = verified.entries.filter((e) => !e.deleted).map((e) => ({ path: e.path, mode: e.mode, blob: e.blob }))
  if (JSON.stringify(treeEntries(root)) !== JSON.stringify(expected)) throw new NovaError('SNAPSHOT_CORRUPT', 'the materialized tree does not match the manifest')
  return { root, entries: expected.length }
}

/**
 * Why a workspace could not be captured, for the caller's refusal (NX-05): the snapshot code (SNAPSHOT_TOO_LARGE, SNAPSHOT_UNSAFE_SYMLINK, …) and
 * its message, clipped. The message names workspace-relative paths and limits only; anything else is reported as SNAPSHOT_FAILED.
 */
function captureFailure(error) {
  const known = error && typeof error.code === 'string' && /^(SNAPSHOT_|STATE_INSIDE_WORKSPACE)/.test(error.code)
  const cause = known ? error.code : 'SNAPSHOT_FAILED'
  const detail = known ? String(error.message || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240) : 'the workspace could not be read'
  return { message: 'The workspace cannot be captured (' + cause + '): ' + detail, details: { cause, detail } }
}

module.exports = { policyFor, optionsFor, classifyIgnored, captureFailure, captureSnapshot, workspaceDigest, openSnapshot, materialize, treeEntries, verifyStoreDir, DEFAULT_LIMITS }

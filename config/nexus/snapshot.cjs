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

function git(root, args) {
  const result = childProcess.spawnSync('git', ['-C', root, ...args], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  return result.error || result.status !== 0 ? null : result.stdout
}

/** Enumerate candidate paths + provenance. */
function enumerate(realRoot, useGit) {
  const provenance = { source: 'directory', gitHead: null, gitTree: null, gitDirty: null }
  let files = null
  let deleted = []
  if (useGit !== false) {
    const top = git(realRoot, ['rev-parse', '--show-toplevel'])
    if (top && fs.realpathSync(top.toString('utf8').trim()) === realRoot) {
      const listed = git(realRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
      const gone = git(realRoot, ['ls-files', '-z', '--deleted'])
      if (listed) {
        files = new Set(listed.toString('utf8').split('\0').filter(Boolean))
        deleted = gone ? gone.toString('utf8').split('\0').filter(Boolean) : []
        const head = git(realRoot, ['rev-parse', '--verify', 'HEAD^{tree}'])
        const headCommit = git(realRoot, ['rev-parse', '--verify', 'HEAD'])
        const status = git(realRoot, ['status', '--porcelain', '-z', '--untracked-files=all'])
        provenance.source = 'git'
        provenance.gitTree = head ? head.toString('utf8').trim() : null
        provenance.gitHead = headCommit ? headCommit.toString('utf8').trim() : null
        provenance.gitDirty = status ? status.length > 0 : null
        for (const rel of [...files]) { if (deleted.includes(rel)) files.delete(rel) }
      }
    }
  }
  if (files === null) {
    files = new Set()
    const walk = (dirRel) => {
      for (const entry of fs.readdirSync(path.join(realRoot, dirRel), { withFileTypes: true })) {
        const rel = dirRel ? dirRel + '/' + entry.name : entry.name
        if (isExcluded(rel)) continue
        if (entry.isDirectory()) walk(rel); else files.add(rel)
      }
    }
    walk('')
  }
  return { files: [...files].filter((rel) => !isExcluded(rel)), deleted: deleted.filter((rel) => !isExcluded(rel)), provenance }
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
      entries.push({ path: rel, mode: '120000', blob, target, deleted: false })
    } else if (st.isFile()) {
      const file = readFileStable(realRoot, rel, limits)
      total += file.size
      if (total > limits.maxTotalBytes) throw new NovaError('SNAPSHOT_TOO_LARGE', 'total content exceeds ' + limits.maxTotalBytes + ' bytes')
      const blob = sha256(file.data)
      if (blobDir && !fs.existsSync(path.join(blobDir, blob))) writeFileDurable(path.join(blobDir, blob), file.data)
      entries.push({ path: rel, mode: file.mode, blob, deleted: false })
      if (fault) fault('after-file', { path: rel })
    } else throw new NovaError('SNAPSHOT_UNSUPPORTED_FILE_TYPE', 'special file refused: ' + JSON.stringify(rel))
  }
  for (const rel of listing.deleted) entries.push({ path: rel, mode: null, blob: null, deleted: true })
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
    const listing = enumerate(realRoot, options.git)
    const first = pass(realRoot, listing, limits, path.join(tmp, 'blobs'), fault)
    fault('between-passes', {})
    const listing2 = enumerate(realRoot, options.git)
    if (JSON.stringify([...listing2.files].sort()) !== JSON.stringify([...listing.files].sort()) || JSON.stringify([...listing2.deleted].sort()) !== JSON.stringify([...listing.deleted].sort())) throw new NovaError('SNAPSHOT_UNSTABLE', 'the set of files changed while capturing')
    const second = pass(realRoot, listing2, limits, null, null)
    if (JSON.stringify(first) !== JSON.stringify(second)) throw new NovaError('SNAPSHOT_UNSTABLE', 'the workspace changed while capturing (the two read passes disagree)')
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
    return { snapshotDigest, manifest, provenance: meta.provenance, dir, created }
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
  const listing = enumerate(realRoot, options.git)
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

module.exports = { captureFailure, captureSnapshot, workspaceDigest, openSnapshot, materialize, treeEntries, verifyStoreDir, DEFAULT_LIMITS }

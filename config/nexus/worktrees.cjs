'use strict'

/**
 * nexus/worktrees — Nova Parallel (roadmap P6/P02): isolated worker workspaces, exact bases and change-set artifacts.
 *
 * DECISION (P02: DSH experimental worktree support vs approved Git plumbing vs plain isolated copies): each worker gets a
 * PLAIN DIRECTORY COPY of an exact base tree, materialized from content-addressed blobs. A `git worktree` shares the object
 * database, refs, config and hooks with the destination repository (the roadmap's explicit denies: sibling worktrees, shared
 * refs/config/hooks, external links), needs a repository at all, and cannot represent "the integrated state so far". A copy has
 * no shared mutable state with anything: no `.git`, no links, no hooks. DSH's experimental worktree support was not evaluated or
 * used (no DSH child activation is involved in this strategy, see the roadmap's approved dependency changes).
 *
 * TREE POLICY (the same exclusions the N03 snapshot applies, plus dependency trees):
 *   included     regular files, with their executable bit
 *   excluded     any `.git` path segment, a top-level `.ai-harness`, a top-level `node_modules` (never copied, never captured,
 *                never published: a worker has no network and installs nothing)
 *   REFUSED      symlinks and any non-regular entry, non-NFC or control-character paths, case-insensitive path collisions,
 *                too many entries, oversized files or trees. Refusal is a typed error, never a silent skip: a candidate that
 *                silently dropped a link would not be the workspace the user has.
 *
 * ARTIFACTS (Controller-owned, outside every workspace, content-addressed, write-once):
 *   blobs/<sha256>             file contents
 *   manifests/<digest>.json    the exact base tree of one worker (path -> hash/size/exec)
 *   changesets/<digest>.json   one worker's result: changes against that base, each with the hashes needed to verify origin
 * Reads re-hash everything; a tampered or missing artifact is ARTIFACT_CORRUPT and nothing is applied from it.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./contracts.cjs')

const LIMITS = Object.freeze({ maxEntries: 2000, maxFileBytes: 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024, maxChanges: 300 })
const EXCLUDED_TOP = new Set(['.ai-harness', 'node_modules'])
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0
const SHA256_HEX = /^[0-9a-f]{64}$/
const CHANGESET_SCHEMA = 'nexus.parallel-changeset/1'

class ParallelError extends Error {
  constructor(code, message, details) { super(code + ': ' + message); this.name = 'ParallelError'; this.code = code; this.details = details }
}
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')
const isExcluded = (rel) => { const parts = rel.split('/'); return parts.includes('.git') || EXCLUDED_TOP.has(parts[0]) }
const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
/** Case-insensitive, NFC-normalized key: two paths with the same key cannot coexist on a case-insensitive filesystem. */
const pathKey = (p) => p.normalize('NFC').toLowerCase()

function checkPath(rel) {
  if (rel.normalize('NFC') !== rel) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'a path is not NFC-normalized', { path: rel, reason: 'non-nfc-path' })
  if (/[\0-\x1f\x7f\\]/.test(rel) || Buffer.byteLength(rel, 'utf8') > C.LIMITS.pathBytes) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'a path has a control character, a backslash or is too long', { path: rel.slice(0, 80), reason: 'unsafe-path' })
}

/** Read one regular file without following links, requiring size and mtime to be stable across the read. */
function readStable(full, maxBytes) {
  const fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW)
  try {
    const before = fs.fstatSync(fd)
    if (!before.isFile()) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'not a regular file', { reason: 'special-file' })
    if (before.size > maxBytes) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'file over the size limit', { reason: 'file-too-large', size: before.size })
    const buffer = Buffer.alloc(before.size)
    let off = 0
    while (off < before.size) { const n = fs.readSync(fd, buffer, off, before.size - off, off); if (n === 0) break; off += n }
    const after = fs.fstatSync(fd)
    if (off !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new ParallelError('WORKSPACE_UNSTABLE', 'a file changed while it was read', { reason: 'unstable-file' })
    return { buffer, exec: (before.mode & 0o111) !== 0 }
  } finally { fs.closeSync(fd) }
}

/** The tree of a directory: Map<relPath, { hash, size, exec }>. Refuses (typed) anything the policy above does not carry. */
function scanTree(root, limits = {}) {
  const lim = { ...LIMITS, ...limits }
  const out = new Map(); const keys = new Map(); let total = 0
  const real = fs.realpathSync(root)
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(real, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? rel + '/' + entry.name : entry.name
      if (isExcluded(r)) continue
      const full = path.join(real, r)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'a symbolic link is not supported by Nova Parallel', { path: r, reason: 'symlink' })
      if (st.isDirectory()) { walk(r); continue }
      if (!st.isFile()) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'a non-regular entry is not supported', { path: r, reason: 'special-file' })
      checkPath(r)
      if (out.size >= lim.maxEntries) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'too many files', { reason: 'too-many-entries', limit: lim.maxEntries })
      const key = pathKey(r)
      if (keys.has(key)) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'two paths differ only by case', { path: r, reason: 'case-collision' })
      keys.set(key, r)
      const { buffer, exec } = readStable(full, lim.maxFileBytes)
      total += buffer.length
      if (total > lim.maxTotalBytes) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'the tree is over the size limit', { reason: 'tree-too-large', limit: lim.maxTotalBytes })
      out.set(r, { hash: sha256(buffer), size: buffer.length, exec })
    }
  }
  walk('')
  return out
}

/** A stable digest of a tree (independent of the N03 snapshot digest, which also covers excluded names and links). */
function treeDigest(tree) {
  const rows = [...tree.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, v]) => [p, v.hash, v.exec ? 1 : 0])
  return sha256(JSON.stringify(rows))
}
const manifestOf = (tree) => Object.fromEntries([...tree.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, v]) => [p, [v.hash, v.size, v.exec ? 1 : 0]]))
const treeOfManifest = (manifest) => new Map(Object.entries(manifest).map(([p, [hash, size, exec]]) => [p, { hash, size, exec: exec === 1 }]))

/** Content-addressed, write-once artifact store owned by the Controller (never inside a workspace). */
function createArtifactStore(root) {
  const base = path.resolve(root)
  for (const dir of ['blobs', 'manifests', 'changesets']) fs.mkdirSync(path.join(base, dir), { recursive: true, mode: 0o700 })
  const KINDS = new Set(['manifests', 'changesets'])
  const fsyncFile = (file) => { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
  function writeOnce(file, data) {
    if (fs.existsSync(file)) return false
    const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex')
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(tmp, file)
    return true
  }
  const blobPath = (hash) => { if (!SHA256_HEX.test(String(hash))) throw new ParallelError('ARTIFACT_CORRUPT', 'invalid blob digest'); return path.join(base, 'blobs', hash) }
  function putBlob(buffer) { const hash = sha256(buffer); writeOnce(blobPath(hash), buffer); return hash }
  const hasBlob = (hash) => SHA256_HEX.test(String(hash)) && fs.existsSync(blobPath(hash))
  function getBlob(hash) {
    let buffer
    try { buffer = fs.readFileSync(blobPath(hash)) } catch (error) { if (error instanceof ParallelError) throw error; throw new ParallelError('ARTIFACT_MISSING', 'a file artifact is missing', { digest: hash }) }
    if (sha256(buffer) !== hash) throw new ParallelError('ARTIFACT_CORRUPT', 'a file artifact does not match its digest', { digest: hash })
    return buffer
  }
  function putJson(kind, value) {
    if (!KINDS.has(kind)) throw new ParallelError('ARTIFACT_CORRUPT', 'unknown artifact kind')
    const text = C.canonicalize(value); const digest = sha256(Buffer.from(text))
    writeOnce(path.join(base, kind, digest + '.json'), text)
    return digest
  }
  function getJson(kind, digest) {
    if (!KINDS.has(kind) || !SHA256_HEX.test(String(digest))) throw new ParallelError('ARTIFACT_CORRUPT', 'invalid artifact reference')
    let text
    try { text = fs.readFileSync(path.join(base, kind, digest + '.json'), 'utf8') } catch { throw new ParallelError('ARTIFACT_MISSING', 'an artifact is missing', { kind, digest }) }
    if (sha256(Buffer.from(text)) !== digest) throw new ParallelError('ARTIFACT_CORRUPT', 'an artifact does not match its digest', { kind, digest })
    return JSON.parse(text)
  }
  /** Copy every file of `tree` (read from `from`) into the blob store, re-verifying each hash. */
  function ingestTree(from, tree) {
    const real = fs.realpathSync(from)
    for (const [rel, v] of tree) {
      if (hasBlob(v.hash)) continue
      const { buffer } = readStable(path.join(real, rel), LIMITS.maxFileBytes)
      if (sha256(buffer) !== v.hash) throw new ParallelError('WORKSPACE_UNSTABLE', 'a file changed between scan and capture', { path: rel })
      putBlob(buffer)
    }
  }
  return Object.freeze({ root: base, putBlob, hasBlob, getBlob, putJson, getJson, ingestTree })
}

/** Create `destRoot` (which must NOT exist) holding exactly `tree`, from blobs. Returns the realpath. */
function materialize(tree, store, destRoot) {
  const parent = fs.realpathSync(path.dirname(destRoot))
  const dest = path.join(parent, path.basename(destRoot))
  fs.mkdirSync(dest, { mode: 0o700 })   // throws EEXIST: a worker workspace is never reused
  const real = fs.realpathSync(dest)
  for (const [rel, v] of tree) {
    const full = path.join(real, ...rel.split('/'))
    if (!inside(full, real)) throw new ParallelError('WORKSPACE_UNSUPPORTED', 'a path escapes its workspace', { path: rel })
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
    fs.writeFileSync(full, store.getBlob(v.hash), { flag: 'wx', mode: v.exec ? 0o755 : 0o644 })
    fs.chmodSync(full, v.exec ? 0o755 : 0o644)
  }
  return real
}

/**
 * Capture what a worker changed, against the exact base it was given, as a verifiable change set. The worker's own claims are
 * not an input: the change set is computed by the Controller from the worker's directory and the base tree.
 */
function captureChangeSet({ baseTree, root, store, taskId, nodeId, nodeAttempt }) {
  const after = scanTree(root)
  const changes = []
  for (const [p, v] of after) { const b = baseTree.get(p); if (!b) changes.push({ path: p, status: 'added', hash: v.hash, size: v.size, exec: v.exec, baseHash: null, baseExec: null }); else if (b.hash !== v.hash || b.exec !== v.exec) changes.push({ path: p, status: 'modified', hash: v.hash, size: v.size, exec: v.exec, baseHash: b.hash, baseExec: b.exec }) }
  for (const [p, b] of baseTree) if (!after.has(p)) changes.push({ path: p, status: 'deleted', hash: null, size: 0, exec: null, baseHash: b.hash, baseExec: b.exec })
  changes.sort((a, b) => (a.path < b.path ? -1 : 1))
  if (changes.length > LIMITS.maxChanges) throw new ParallelError('CHANGESET_TOO_LARGE', 'the worker changed too many files', { changes: changes.length, limit: LIMITS.maxChanges })
  store.ingestTree(root, new Map(changes.filter((c) => c.status !== 'deleted').map((c) => [c.path, { hash: c.hash }])))
  const changeSet = { schema: CHANGESET_SCHEMA, taskId, nodeId, nodeAttempt, baseTreeDigest: treeDigest(baseTree), resultTreeDigest: treeDigest(after), changes }
  return { changeSet, digest: store.putJson('changesets', changeSet) }
}

/** Load a change set artifact and verify it names the expected origin before anything is applied from it. */
function loadChangeSet(store, digest, expect = {}) {
  const cs = store.getJson('changesets', digest)
  if (cs.schema !== CHANGESET_SCHEMA) throw new ParallelError('ARTIFACT_CORRUPT', 'unsupported change set schema')
  for (const field of ['taskId', 'nodeId', 'nodeAttempt', 'baseTreeDigest']) if (expect[field] !== undefined && cs[field] !== expect[field]) throw new ParallelError('ARTIFACT_ORIGIN_MISMATCH', 'the change set does not come from the expected ' + field, { field })
  for (const c of cs.changes) if (c.status !== 'deleted' && !store.hasBlob(c.hash)) throw new ParallelError('ARTIFACT_MISSING', 'a file of the change set is missing', { path: c.path })
  return cs
}

module.exports = { scanTree, treeDigest, manifestOf, treeOfManifest, createArtifactStore, materialize, captureChangeSet, loadChangeSet, readStable, ParallelError, LIMITS, EXCLUDED_TOP, CHANGESET_SCHEMA, sha256, inside, pathKey }

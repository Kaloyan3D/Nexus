'use strict'

/**
 * nexus/integration — Nova Parallel (roadmap P6/P03): the ONE integration owner. Deterministic import of worker change sets
 * into the integrated tree, conflict detection, and the guarded publish into the task workspace.
 *
 * AUTHORITY. Workers never write to the integrated tree, to each other's workspaces or to the task workspace. They produce
 * change sets (worktrees.captureChangeSet) that this module imports. Every import is judged against the CURRENT integrated tree
 * and is ALL-OR-NOTHING: if one path conflicts, nothing of that change set is applied. A conflict is reported with its path and
 * kind; no worker's change is ever silently overwritten.
 *
 * IMPORT RULES (per path, `cur` = the integrated tree, `base` = what the worker started from):
 *   added      absent in cur ............................ apply;  identical in cur ........ converged (no-op);  different .... CONFLICT add-add
 *              (also CONFLICT file-directory when the path would collide with a file/dir, case-collision on case-insensitive twins)
 *   modified   cur == base .............................. apply (fast-forward)
 *              cur == worker result ..................... converged
 *              cur changed too, TEXT in all three ....... three-way merge by `git merge-file` (clean only) -> merged, recorded as such
 *              otherwise ................................ CONFLICT content / base-unavailable / modify-delete
 *   deleted    cur == base .............................. apply;  already absent ... converged;  cur changed ... CONFLICT delete-modify
 *   mode       the executable bit follows whichever side changed it; both changing it differently is a CONFLICT mode
 * A three-way merge is a TEXT merge, not a semantic one. Whatever it produces is part of the integrated candidate that N03 then
 * verifies and reviews like any other candidate; it is never trusted because it merged cleanly.
 *
 * PUBLISH. The task workspace is untouched until the integrated tree is accepted. `publishTree` first requires the destination to
 * still be EXACTLY the baseline the run started from (stale base / dirty destination: refused, nothing written), re-verifies each
 * path immediately before touching it, writes through temp-file + rename, rolls back what it applied if it fails in-process, and
 * verifies the destination equals the integrated tree afterwards. A process crash mid-publish cannot be rolled back by this module:
 * the caller's durable effect intent turns that into an uncertain (held) outcome.
 */

const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const W = require('./worktrees.cjs')

const { ParallelError, scanTree, treeDigest, pathKey, inside } = W
const MERGE_MAX_BYTES = 256 * 1024

/** Three-way TEXT merge through `git merge-file` (clean merges only). Never throws; anything unusual is "not merged". */
function mergeText(base, ours, theirs, options = {}) {
  const maxBytes = options.maxBytes || MERGE_MAX_BYTES
  for (const buffer of [base, ours, theirs]) {
    if (buffer.length > maxBytes) return { ok: false, reason: 'file-too-large-to-merge' }
    if (buffer.includes(0)) return { ok: false, reason: 'binary-file' }
    try { new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { return { ok: false, reason: 'not-utf8' } }
  }
  let dir = null
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-merge-'))
    fs.chmodSync(dir, 0o700)
    fs.writeFileSync(path.join(dir, 'ours'), ours); fs.writeFileSync(path.join(dir, 'base'), base); fs.writeFileSync(path.join(dir, 'theirs'), theirs)
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: dir, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
    const r = childProcess.spawnSync('git', ['merge-file', '-p', 'ours', 'base', 'theirs'], { cwd: dir, env, timeout: options.timeoutMs || 10000, maxBuffer: 4 * maxBytes, encoding: 'buffer' })
    if (r.error) return { ok: false, reason: 'merge-tool-unavailable' }
    if (r.status === 0) return { ok: true, buffer: r.stdout }
    if (r.status > 0 && r.status < 128) return { ok: false, reason: 'overlapping-changes', conflicts: r.status }
    return { ok: false, reason: 'merge-failed' }
  } catch { return { ok: false, reason: 'merge-failed' } } finally { if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* temp */ } } }
}

/** Does adding file `p` to `map` collide with an existing file (as a directory) or directory (as a file)? */
function structuralConflict(map, p) {
  const segments = p.split('/')
  for (let i = 1; i < segments.length; i += 1) if (map.has(segments.slice(0, i).join('/'))) return true
  const prefix = p + '/'
  for (const key of map.keys()) if (key.startsWith(prefix)) return true
  return false
}

/**
 * Import one change set into `tree`. Pure over (tree, changeSet, blobs): returns the new tree (a copy; `tree` is never mutated),
 * what was done per path, and the conflicts. When there is any conflict the returned tree IS the input tree (nothing applied).
 */
function integrate({ tree, changeSet, store, merge = mergeText }) {
  const next = new Map(tree)
  const keys = new Map([...tree.keys()].map((p) => [pathKey(p), p]))
  const results = []; const conflicts = []
  const conflict = (c, kind, detail) => { conflicts.push({ path: c.path, kind, ...(detail ? { detail } : {}) }) }
  const ordered = [...changeSet.changes.filter((c) => c.status === 'deleted'), ...changeSet.changes.filter((c) => c.status !== 'deleted')]
  for (const c of ordered) {
    const cur = next.get(c.path)
    if (c.status === 'deleted') {
      if (!cur) { results.push({ path: c.path, how: 'converged' }); continue }
      if (cur.hash === c.baseHash && cur.exec === c.baseExec) { next.delete(c.path); keys.delete(pathKey(c.path)); results.push({ path: c.path, how: 'deleted' }); continue }
      conflict(c, 'delete-modify'); continue
    }
    if (c.status === 'added') {
      const twin = keys.get(pathKey(c.path))
      if (twin !== undefined && twin !== c.path) { conflict(c, 'case-collision', twin); continue }
      if (cur) { if (cur.hash === c.hash && cur.exec === c.exec) results.push({ path: c.path, how: 'converged' }); else conflict(c, 'add-add'); continue }
      if (structuralConflict(next, c.path)) { conflict(c, 'file-directory'); continue }
      next.set(c.path, { hash: c.hash, size: c.size, exec: c.exec }); keys.set(pathKey(c.path), c.path); results.push({ path: c.path, how: 'added' }); continue
    }
    // modified
    if (!cur) { conflict(c, 'modify-delete'); continue }
    if (cur.hash === c.hash && cur.exec === c.exec) { results.push({ path: c.path, how: 'converged' }); continue }
    const workerChangedMode = c.exec !== c.baseExec; const curChangedMode = cur.exec !== c.baseExec
    if (workerChangedMode && curChangedMode && c.exec !== cur.exec) { conflict(c, 'mode'); continue }
    const exec = workerChangedMode ? c.exec : cur.exec
    let hash; let size; let how = 'modified'
    if (cur.hash === c.baseHash) { hash = c.hash; size = c.size } else if (cur.hash === c.hash) { hash = cur.hash; size = cur.size } else {
      if (!store.hasBlob(c.baseHash)) { conflict(c, 'base-unavailable'); continue }
      const merged = merge(store.getBlob(c.baseHash), store.getBlob(cur.hash), store.getBlob(c.hash))
      if (!merged.ok) { conflict(c, 'content', merged.reason); continue }
      hash = store.putBlob(merged.buffer); size = merged.buffer.length; how = 'merged'
    }
    next.set(c.path, { hash, size, exec }); results.push({ path: c.path, how })
  }
  return { ok: conflicts.length === 0, tree: conflicts.length ? tree : next, results, conflicts }
}

const diffTrees = (a, b) => {
  const out = []
  for (const [p, v] of a) { const o = b.get(p); if (!o || o.hash !== v.hash || o.exec !== v.exec) out.push(p) }
  for (const p of b.keys()) if (!a.has(p)) out.push(p)
  return out.sort()
}

function ensureParents(real, rel) {
  let current = real
  for (const segment of rel.split('/').slice(0, -1)) {
    current = path.join(current, segment)
    let st = null
    try { st = fs.lstatSync(current) } catch { st = null }
    if (st === null) fs.mkdirSync(current, { mode: 0o755 })
    else if (!st.isDirectory() || st.isSymbolicLink()) throw new ParallelError('DESTINATION_CHANGED', 'a parent of a published path is not a real directory', { path: rel })
  }
}
function writeFileAtomic(full, buffer, exec) {
  const tmp = path.join(path.dirname(full), '.nova-publish-' + crypto.randomBytes(6).toString('hex'))
  const fd = fs.openSync(tmp, 'wx', exec ? 0o755 : 0o644)
  try { fs.writeFileSync(fd, buffer); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.chmodSync(tmp, exec ? 0o755 : 0o644)
  fs.renameSync(tmp, full)
}
function pruneEmptyParents(real, rel) {
  let dir = path.dirname(path.join(real, ...rel.split('/')))
  while (dir !== real && inside(dir, real)) { try { if (fs.readdirSync(dir).length !== 0) return; fs.rmdirSync(dir) } catch { return } dir = path.dirname(dir) }
}
/** Hash of a destination file as it is right now, or null when absent. */
function currentOf(real, rel) {
  const full = path.join(real, ...rel.split('/'))
  let st = null
  try { st = fs.lstatSync(full) } catch { return null }
  if (!st.isFile() || st.isSymbolicLink()) return { hash: '(not-a-regular-file)', exec: false }
  const { buffer, exec } = W.readStable(full, W.LIMITS.maxFileBytes)
  return { hash: W.sha256(buffer), exec }
}

/** What state is the destination in relative to the baseline and the integrated tree? Used by publish and by recovery classification. */
function classifyDestination(destRoot, baselineTree, finalTree) {
  let digest
  try { digest = treeDigest(scanTree(destRoot)) } catch { return 'unreadable' }
  if (digest === treeDigest(baselineTree)) return 'baseline'
  if (digest === treeDigest(finalTree)) return 'integrated'
  return 'partial'
}

/**
 * Apply `finalTree` to the destination, which must still equal `baselineTree`. See the header for the guarantees.
 * @param {object} [hooks] `beforeOp(index, total)` for fault injection; a SimulatedCrash from it is NOT rolled back (a real crash cannot be)
 */
function publishTree({ destRoot, baselineTree, finalTree, store, hooks = {} }) {
  const real = fs.realpathSync(destRoot)
  let current
  try { current = scanTree(real) } catch (error) { throw new ParallelError('DESTINATION_UNSUPPORTED', 'the destination cannot be read as a Nova Parallel tree', { reason: error && error.details && error.details.reason, applied: 0, rollback: 'not-started' }) }
  if (treeDigest(current) !== treeDigest(baselineTree)) throw new ParallelError('DESTINATION_CHANGED', 'the task workspace changed since the run started; nothing was published', { paths: diffTrees(current, baselineTree).slice(0, 20), applied: 0, rollback: 'not-started' })
  const ops = []
  for (const [p, v] of finalTree) { const b = baselineTree.get(p); if (!b || b.hash !== v.hash || b.exec !== v.exec) ops.push({ path: p, kind: 'write', to: v }) }
  for (const p of baselineTree.keys()) if (!finalTree.has(p)) ops.push({ path: p, kind: 'delete' })
  ops.sort((a, b) => (a.kind === b.kind ? (a.path < b.path ? -1 : 1) : a.kind === 'delete' ? -1 : 1))
  const applied = []
  const rollback = () => {
    for (const op of applied.reverse()) {
      try {
        const base = baselineTree.get(op.path); const full = path.join(real, ...op.path.split('/'))
        if (base) { ensureParents(real, op.path); writeFileAtomic(full, store.getBlob(base.hash), base.exec) } else if (fs.existsSync(full)) { fs.unlinkSync(full); pruneEmptyParents(real, op.path) }
      } catch { /* verified below */ }
    }
    return classifyDestination(real, baselineTree, finalTree) === 'baseline' ? 'complete' : 'incomplete'
  }
  try {
    for (const [i, op] of ops.entries()) {
      if (hooks.beforeOp) hooks.beforeOp(i, ops.length)
      const base = baselineTree.get(op.path); const seen = currentOf(real, op.path)
      if ((base ? !seen || seen.hash !== base.hash || seen.exec !== base.exec : seen !== null)) throw new ParallelError('DESTINATION_CHANGED', 'a path changed while publishing', { path: op.path })
      const full = path.join(real, ...op.path.split('/'))
      if (op.kind === 'write') { ensureParents(real, op.path); writeFileAtomic(full, store.getBlob(op.to.hash), op.to.exec) } else { fs.unlinkSync(full); pruneEmptyParents(real, op.path) }
      applied.push(op)
    }
    const after = treeDigest(scanTree(real))
    if (after !== treeDigest(finalTree)) throw new ParallelError('PUBLISH_MISMATCH', 'the destination does not equal the integrated tree after publishing', { paths: diffTrees(scanTree(real), finalTree).slice(0, 20) })
    return { writes: ops.filter((o) => o.kind === 'write').length, deletes: ops.filter((o) => o.kind === 'delete').length, digest: after }
  } catch (error) {
    if (error && error.name === 'SimulatedCrash') throw error
    const state = applied.length ? rollback() : 'not-started'
    const wrapped = error instanceof ParallelError ? error : new ParallelError('PUBLISH_FAILED', String(error && error.message || error).slice(0, 200))
    wrapped.details = { ...(wrapped.details || {}), applied: applied.length, rollback: state }
    throw wrapped
  }
}

module.exports = { integrate, mergeText, publishTree, classifyDestination, diffTrees, structuralConflict, MERGE_MAX_BYTES }

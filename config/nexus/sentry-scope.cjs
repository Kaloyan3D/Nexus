'use strict'

/**
 * nexus/sentry-scope — candidate trees, Sentry's import view of them, revision diffs and Targeted QA scopes. PURE.
 *
 * Sentry computes no revision diff and Targeted QA is not a dependency-complete scan, so Nexus derives both from its OWN trusted
 * candidate manifests (the N03 snapshot manifest: regular files and internal symlinks, git deletions) and never from Sentry state.
 * This module knows exactly what Sentry imports (the two import filters of Sentry 2.0.1, ported verbatim) so that:
 *   - a path handed to `--paths` is one that exists in the selected Sentry snapshot (Sentry accepts an asynchronous start and can fail
 *     later without a diagnostic for an invalid path, so Nexus validates BEFORE starting);
 *   - Nexus can compute the `contentHash` Sentry will record for a candidate and compare it with the value read back (C-07). Nova
 *     candidates contain only internal symlinks, so Sentry's link-scope classification is reproducible here.
 * Dependencies come from a bounded static import graph (JS/TS relative specifiers, Python relative imports). Languages Nexus cannot
 * analyze are reported, and the policy treats a change in them as an unknown impact (it escalates to Full QA).
 */

const crypto = require('node:crypto')
const path = require('node:path')
const C = require('./sentry-contract.cjs')

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const byteCompare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

// ── Sentry 2.0.1 import filters (verbatim semantics) ────────────────────────────────────────────────────────────────────────────
const IMPORT_EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.turbo', '.pnpm-store', '.sentry-live', '.tmp-sentry-test-fixtures', '.ai-harness', '.superharness'])
const IMPORT_EXCLUDED_FILES = new Set(['.DS_Store'])
const GENERATED_DIRS = new Set(['.pytest_cache', '.pytest-tmp', '.mypy_cache', '.ruff_cache', '__pycache__', '.venv', 'venv', '.cache', '.tmp', '.next', '.nuxt'])

function matchImportExclusion(relativePath, entryType) {
  const segments = relativePath.replaceAll('\\', '/').split('/').filter((p) => p.length > 0)
  if (segments.length === 0) return false
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]
    const isLast = i === segments.length - 1
    const folderRuleApplies = !(isLast && entryType === 'file')
    if (folderRuleApplies && IMPORT_EXCLUDED_DIRS.has(segment.toLowerCase())) return true
    if (isLast) {
      if (IMPORT_EXCLUDED_FILES.has(segment)) return true
      if (segment.toLowerCase().endsWith('.log')) return true
    }
  }
  return false
}

/** What Sentry's copy step drops (generated-source selection includes the hash-exclusion set). */
function excludedFromImport(relativePath, entryType) {
  if (matchImportExclusion(relativePath, entryType) || relativePath.toLowerCase().endsWith('.tsbuildinfo')) return true
  const segments = relativePath.replaceAll('\\', '/').split('/')
  return segments.some((segment, index) => {
    if (index === segments.length - 1 && entryType === 'file') return false
    const name = segment.toLowerCase()
    return GENERATED_DIRS.has(name) || name.startsWith('.pytest-tmp-')
  })
}

// ── candidate trees ───────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * The full tree of a candidate from its trusted manifest. `sizeOf(blob)` supplies file sizes (the manifest records digests only).
 * Returns { files: Map(path -> {type:'file'|'symlink', blob, size, mode, target}) }; deletions are not part of the tree.
 */
function treeOf(manifest, sizeOf) {
  const files = new Map()
  for (const e of manifest.entries) {
    if (e.deleted === true) continue
    if (e.mode === '120000') files.set(e.path, { type: 'symlink', blob: e.blob, size: 0, mode: e.mode, target: e.target })
    else files.set(e.path, { type: 'file', blob: e.blob, size: sizeOf ? sizeOf(e.blob) : 0, mode: e.mode })
  }
  return { files }
}

/** The part of a tree Sentry will actually import: files/links outside excluded folders, plus every non-excluded ancestor directory. */
function importedTree(tree) {
  const files = new Map()
  const dirs = new Set()
  const excluded = []
  for (const [p, e] of tree.files) {
    const parts = p.split('/')
    let dropped = false
    for (let i = 1; i < parts.length; i += 1) { if (excludedFromImport(parts.slice(0, i).join('/'), 'directory')) { dropped = true; break } }
    if (!dropped && excludedFromImport(p, e.type)) dropped = true
    if (dropped) { excluded.push(p); continue }
    files.set(p, e)
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
  }
  // a directory whose only content was excluded is still copied (the source tree has it): include ancestors of excluded files that are themselves importable
  for (const p of excluded) {
    const parts = p.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      const d = parts.slice(0, i).join('/')
      let blocked = false
      for (let j = 1; j <= i; j += 1) if (excludedFromImport(parts.slice(0, j).join('/'), 'directory')) { blocked = true; break }
      if (blocked) break
      dirs.add(d)
    }
  }
  return { files, dirs, excluded: excluded.sort(byteCompare) }
}

function resolveLink(linkPath, target, imported, depth = 0) {
  if (depth > 8) return null
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(linkPath), target))
  if (joined.startsWith('..') || path.posix.isAbsolute(joined)) return null
  const key = joined === '.' ? '' : joined
  if (key === '' || imported.dirs.has(key)) return { kind: 'dir', path: key }
  const hit = imported.files.get(key)
  if (!hit) return null
  if (hit.type === 'symlink') return resolveLink(key, hit.target, imported, depth + 1)
  return { kind: 'file', path: key }
}

/**
 * The `contentHash` Sentry 2.0.1 records for an import of this tree: sha256 over the canonical JSON line of every entry (directories,
 * files, links) in Sentry's traversal order (per-directory names sorted bytewise, a directory's own entry before its children).
 * File mode is not part of the hash. Link scope is `internal` when the link resolves to an imported entry, else `broken`.
 */
function expectedContentHash(imported) {
  const children = new Map([['', []]])
  for (const d of imported.dirs) { if (!children.has(d)) children.set(d, []) }
  const addChild = (parent, name) => { if (!children.has(parent)) children.set(parent, []); children.get(parent).push(name) }
  for (const d of imported.dirs) { const i = d.lastIndexOf('/'); addChild(i < 0 ? '' : d.slice(0, i), i < 0 ? d : d.slice(i + 1)) }
  for (const p of imported.files.keys()) { const i = p.lastIndexOf('/'); addChild(i < 0 ? '' : p.slice(0, i), i < 0 ? p : p.slice(i + 1)) }
  const aggregate = crypto.createHash('sha256')
  const emit = (entry) => aggregate.update(JSON.stringify(entry) + '\n', 'utf8')
  const visit = (dir) => {
    const names = (children.get(dir) || []).slice().sort(byteCompare)
    for (const name of names) {
      const rel = dir === '' ? name : dir + '/' + name
      if (imported.dirs.has(rel)) { emit({ relativePath: rel, sha256: sha256('directory\0' + rel), sizeBytes: 0, type: 'directory' }); visit(rel); continue }
      const e = imported.files.get(rel)
      if (e.type === 'symlink') {
        const scope = resolveLink(rel, e.target, imported) ? 'internal' : 'broken'
        emit({ relativePath: rel, sha256: sha256(scope + '\0' + e.target), sizeBytes: 0, type: 'symlink', linkTarget: e.target, linkScope: scope })
      } else emit({ relativePath: rel, sha256: e.blob, sizeBytes: e.size, type: 'file' })
    }
  }
  visit('')
  return aggregate.digest('hex')
}

/**
 * Sentry's contentHash does NOT cover file modes, so two candidates can have the same hash and different executable behavior. The import identity of
 * a candidate is therefore the pair (contentHash, modeDigest): a revision may be reused only when BOTH are equal.
 */
function modeDigestOf(imported) {
  const lines = [...imported.files.entries()].sort((a, b) => byteCompare(a[0], b[0])).map(([p, e]) => p + '\0' + e.mode + '\n')
  return sha256(lines.join(''))
}
/** The identity of a candidate's CONTENT (paths, modes, blobs, link targets), independent of the snapshot base (git-tree or empty). */
function treeDigestOf(manifest) {
  return sha256(JSON.stringify(manifest.entries.map((e) => [e.path, e.deleted === true, e.mode || null, e.blob || null, e.target === undefined ? null : e.target])))
}
const isExec = (mode) => mode === '100755'

// ── diff ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Differences between two candidate trees (previous accepted candidate vs current). Renames = a unique deleted/added pair with the same content digest. */
function diffTrees(prev, cur) {
  const added = []; const modified = []; const deleted = []; const modeOnly = []
  const modeChanged = []
  for (const [p, e] of cur.files) {
    const old = prev.files.get(p)
    if (old && old.mode !== e.mode && (isExec(old.mode) !== isExec(e.mode) || old.type !== e.type)) modeChanged.push(p)
    if (!old) added.push(p)
    else if (old.type !== e.type || old.blob !== e.blob || (e.type === 'symlink' && old.target !== e.target)) modified.push(p)
    else if (old.mode !== e.mode) modeOnly.push(p)
  }
  for (const p of prev.files.keys()) if (!cur.files.has(p)) deleted.push(p)
  const byBlob = (paths, tree) => { const m = new Map(); for (const p of paths) { const b = tree.files.get(p).blob; if (!m.has(b)) m.set(b, []); m.get(b).push(p) } return m }
  const addedByBlob = byBlob(added, cur); const deletedByBlob = byBlob(deleted, prev)
  const renamed = []; const renamedFrom = new Set(); const renamedTo = new Set()
  for (const [blob, to] of addedByBlob) { const from = deletedByBlob.get(blob); if (from && from.length === 1 && to.length === 1) { renamed.push({ from: from[0], to: to[0] }); renamedFrom.add(from[0]); renamedTo.add(to[0]) } }
  return {
    added: added.filter((p) => !renamedTo.has(p)).sort(byteCompare), modified: modified.sort(byteCompare), deleted: deleted.filter((p) => !renamedFrom.has(p)).sort(byteCompare),
    renamed: renamed.sort((a, b) => byteCompare(a.to, b.to)), modeOnly: modeOnly.sort(byteCompare), modeChanged: modeChanged.sort(byteCompare),
  }
}

// ── static dependency graph ──────────────────────────────────────────────────────────────────────────────────────────────────
const JS_EXT = ['', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json']
const JS_INDEX = ['/index.js', '/index.mjs', '/index.cjs', '/index.ts', '/index.tsx']
const ANALYZED = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py'])
const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.rb', '.c', '.h', '.cc', '.cpp', '.cs', '.php', '.kt', '.swift', '.sh', '.sql'])
const GRAPH_LIMITS = Object.freeze({ files: 4000, bytes: 512 * 1024 })

/** Static relative-import graph of the given tree. `readFile(blob)` returns the file's Buffer. Returns edges (file -> file it imports) both ways. */
function buildGraph(tree, readFile) {
  const imports = new Map(); const importers = new Map(); const unanalyzed = new Set(); let scanned = 0; let truncated = false
  const paths = [...tree.files.keys()]
  const exists = (p) => tree.files.has(p) && tree.files.get(p).type !== 'symlink'
  const resolveJs = (from, spec) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec))
    if (base.startsWith('..')) return null
    for (const x of JS_EXT) if (exists(base + x)) return base + x
    for (const x of JS_INDEX) if (exists(base + x)) return base + x
    return null
  }
  for (const p of paths) {
    const e = tree.files.get(p)
    const ext = path.posix.extname(p).toLowerCase()
    if (e.type !== 'file') continue
    if (SOURCE_EXT.has(ext) && !ANALYZED.has(ext)) { unanalyzed.add(p); continue }
    if (!ANALYZED.has(ext)) continue
    if (scanned >= GRAPH_LIMITS.files) { truncated = true; break }
    let text
    try { const buf = readFile(e.blob); text = buf.length > GRAPH_LIMITS.bytes ? buf.subarray(0, GRAPH_LIMITS.bytes).toString('utf8') : buf.toString('utf8') } catch { unanalyzed.add(p); continue }
    scanned += 1
    const targets = new Set()
    if (ext === '.py') {
      for (const m of text.matchAll(/^\s*from\s+(\.+)([\w.]*)\s+import\s+([\w*,\s()]+)/gm)) {
        const up = m[1].length - 1; let dir = path.posix.dirname(p); for (let i = 0; i < up; i += 1) dir = path.posix.dirname(dir)
        const mod = m[2] ? m[2].split('.').join('/') : ''
        for (const cand of mod ? [path.posix.join(dir, mod) + '.py', path.posix.join(dir, mod, '__init__.py')] : m[3].split(/[\s,()]+/).filter(Boolean).map((n) => path.posix.join(dir, n) + '.py')) if (exists(cand)) targets.add(cand)
      }
    } else {
      for (const re of [/(?:require|import)\s*\(\s*['"](\.{1,2}\/[^'"]*|\.{1,2})['"]\s*\)/g, /\bfrom\s+['"](\.{1,2}\/[^'"]*|\.{1,2})['"]/g, /\bimport\s+['"](\.{1,2}\/[^'"]*)['"]/g, /\bexport\s+\*\s+from\s+['"](\.{1,2}\/[^'"]*)['"]/g]) {
        for (const m of text.matchAll(re)) { const r = resolveJs(p, m[1]); if (r && r !== p) targets.add(r) }
      }
    }
    imports.set(p, [...targets].sort(byteCompare))
    for (const t of targets) { if (!importers.has(t)) importers.set(t, new Set()); importers.get(t).add(p) }
  }
  return { imports, importers, unanalyzed, scanned, truncated }
}

const importersOf = (graph, p) => [...(graph.importers.get(p) || [])].sort(byteCompare)
function transitiveImporters(graph, seeds, maxDepth) {
  const seen = new Map(); let frontier = [...seeds]
  for (let depth = 1; depth <= maxDepth && frontier.length; depth += 1) {
    const next = []
    for (const p of frontier) for (const i of importersOf(graph, p)) if (!seen.has(i) && !seeds.includes(i)) { seen.set(i, depth); next.push(i) }
    frontier = next
  }
  return seen
}

// ── scope derivation ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const SHARED_NAME = /(^|\/)(index|types?|schemas?|contracts?|interfaces?|api|public|constants|config|models?)\.[^/]+$/i
const BUILD_CONFIG = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|Dockerfile[^/]*|docker-compose[^/]*|Makefile|pyproject\.toml|requirements[^/]*\.txt|Cargo\.toml|go\.mod|\.github\/workflows\/[^/]+|[^/]*\.config\.[cm]?[jt]s)$/i
const DEFAULTS = Object.freeze({ sharedInterfaceFanIn: 3, impactDepth: 2, maxPaths: C.LIMITS.maxPaths, maxPathChars: C.LIMITS.maxPathChars })

/** A path Sentry will accept for `--paths` and that exists in the snapshot of an import of `imported`. Returns null when valid, else the reason. */
function pathProblem(p, imported) {
  if (typeof p !== 'string' || p === '') return 'empty'
  if (p.length > DEFAULTS.maxPathChars) return 'too-long'
  if (/[\0\\]/.test(p)) return 'illegal-character'
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'absolute'
  if (p.endsWith('/')) return 'trailing-slash'
  if (p.normalize('NFC') !== p) return 'not-nfc'
  const parts = p.split('/')
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return 'non-canonical-segment'
  if (excludedFromImport(p, imported.files.has(p) ? imported.files.get(p).type : 'directory')) return 'excluded-from-import'
  if (!imported.files.has(p) && !imported.dirs.has(p)) return 'not-in-snapshot'
  return null
}
const validateScopePaths = (paths, imported) => { const problems = []; const seen = new Set(); for (const p of paths) { const r = pathProblem(p, imported); if (r) problems.push({ path: C.sanitizeText(p, 120), reason: r }); if (seen.has(p)) problems.push({ path: C.sanitizeText(p, 120), reason: 'duplicate' }); seen.add(p) } return problems }

/**
 * Derive what changed between the previous ACCEPTED candidate and the current one, what it impacts, and the safest Targeted scope.
 * `prev` may be null (no accepted baseline: the scope is unsafe by definition). The result carries `unsafe` reasons; the verification
 * policy decides what to do with them (any unsafe reason means Targeted QA is not an adequate profile).
 */
function deriveScope({ prev, cur, prevGraph, curGraph, config }) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const curImported = importedTree(cur)
  const unsafe = []
  if (!prev) {
    return { baselineKnown: false, changed: { added: [], modified: [], deleted: [], renamed: [], modeOnly: [] }, impacted: [], paths: [], broadened: false, unsafe: ['no-accepted-baseline'], noRelevantChange: false, importedChanges: 0, excludedOnly: false, permissionChanged: [], unanalyzedChanged: [], sharedInterface: [], buildConfig: [], digest: null }
  }
  const diff = diffTrees(prev, cur)
  const prevImported = importedTree(prev)
  const inImport = (p, tree) => tree.files.has(p) || tree.dirs.has(p)
  const changedNow = [...diff.added, ...diff.modified, ...diff.renamed.map((r) => r.to)].filter((p) => curImported.files.has(p))
  const modeChangedImported = diff.modeOnly.filter((p) => curImported.files.has(p))
  const deletedImported = [...diff.deleted, ...diff.renamed.map((r) => r.from)].filter((p) => prevImported.files.has(p))
  const excludedOnly = changedNow.length === 0 && deletedImported.length === 0 && [...diff.added, ...diff.modified, ...diff.deleted].length > 0
  const importedChanges = changedNow.length + deletedImported.length + modeChangedImported.length
  // dependents: importers of what changed (current graph) and importers of what disappeared (previous graph, still present now)
  const impactedMap = new Map()
  for (const [p, depth] of transitiveImporters(curGraph, changedNow, cfg.impactDepth)) impactedMap.set(p, depth)
  for (const gone of deletedImported) for (const i of importersOf(prevGraph, gone)) if (cur.files.has(i) && !impactedMap.has(i)) impactedMap.set(i, 1)
  const impacted = [...impactedMap.keys()].filter((p) => curImported.files.has(p) && !changedNow.includes(p)).sort(byteCompare)
  const unanalyzedChanged = [...changedNow, ...deletedImported].filter((p) => (curGraph.unanalyzed.has(p) || prevGraph.unanalyzed.has(p)) )
  const sharedInterface = [...new Set([...changedNow, ...deletedImported].filter((p) => importersOf(deriveFan(curGraph, prevGraph, p), p).length >= cfg.sharedInterfaceFanIn || (SHARED_NAME.test(p) && (importersOf(curGraph, p).length + importersOf(prevGraph, p).length) > 0)))].sort(byteCompare)
  const buildConfig = [...changedNow, ...deletedImported, ...modeChangedImported].filter((p) => BUILD_CONFIG.test(p)).sort(byteCompare)
  // an executable bit that flipped changes behavior (a script that did or did not run) while Sentry's hash does not see it
  const permissionChanged = diff.modeChanged.filter((p) => curImported.files.has(p))
  if (permissionChanged.length) unsafe.push('executable-permission-changed')
  if (curGraph.truncated || prevGraph.truncated) unsafe.push('dependency-graph-truncated')
  if (unanalyzedChanged.length) unsafe.push('change-in-unanalyzed-language')
  if (sharedInterface.length) unsafe.push('shared-interface-changed')
  if (buildConfig.length) unsafe.push('build-or-dependency-config-changed')
  if (diff.renamed.some((r) => importersOf(prevGraph, r.from).length > 0)) unsafe.push('renamed-file-with-importers')
  if (deletedImported.some((p) => importersOf(prevGraph, p).length > 0)) unsafe.push('deleted-file-with-importers')
  // the scope: existing imported paths only (a deleted path can never be targeted); symlinks and files are valid targets
  let paths = [...new Set([...changedNow, ...modeChangedImported, ...impacted])].sort(byteCompare)
  let broadened = false
  if (paths.length > cfg.maxPaths) {
    const dirs = [...new Set(paths.map((p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null)))]
    if (dirs.includes(null)) unsafe.push('scope-over-path-limit')
    else if (dirs.length <= cfg.maxPaths && dirs.every((d) => curImported.dirs.has(d))) { paths = dirs.sort(byteCompare); broadened = true } else unsafe.push('scope-over-path-limit')
  }
  if (paths.length === 0 && importedChanges > 0) unsafe.push('no-existing-path-to-target')
  const problems = validateScopePaths(paths, curImported)
  if (problems.length) unsafe.push('invalid-scope-path')
  void inImport
  const body = { changed: { added: diff.added, modified: diff.modified, deleted: diff.deleted, renamed: diff.renamed, modeOnly: diff.modeOnly }, impacted, paths }
  return { baselineKnown: true, changed: body.changed, impacted, paths: unsafe.includes('scope-over-path-limit') || unsafe.includes('invalid-scope-path') ? [] : paths, broadened, unsafe: [...new Set(unsafe)], noRelevantChange: importedChanges === 0, importedChanges, excludedOnly, permissionChanged: permissionChanged.slice(0, 50), unanalyzedChanged: unanalyzedChanged.slice(0, 20), sharedInterface: sharedInterface.slice(0, 20), buildConfig, pathProblems: problems.slice(0, 10), digest: sha256(JSON.stringify(body)) }
}
// fan-in across both graphs (a file's importers before and after)
function deriveFan(curGraph, prevGraph) {
  return { importers: { get: (p) => new Set([...(curGraph.importers.get(p) || []), ...(prevGraph.importers.get(p) || [])]) } }
}

module.exports = {
  matchImportExclusion, excludedFromImport, treeOf, importedTree, expectedContentHash, modeDigestOf, treeDigestOf, diffTrees, buildGraph, importersOf, transitiveImporters,
  deriveScope, validateScopePaths, isBuildConfig: (p) => BUILD_CONFIG.test(p), pathProblem, resolveLink, DEFAULTS, GRAPH_LIMITS, IMPORT_EXCLUDED_DIRS, GENERATED_DIRS,
}

'use strict'

/**
 * nexus/strategy-signals — GROUNDED, DETERMINISTIC pre-execution signals for the Nova strategy router (Stage A input).
 *
 * Everything here is read from facts that exist BEFORE any agent has run: the task text, the workspace's own listing and
 * its static import graph, and the workspace README. Nothing is invented about changes or dependencies that have not been
 * inspected: where the structure is unknown (a project that does not exist yet) the signals say so (`depsKnown: false`,
 * `source: 'declared-deliverables'`) and the policy treats that as uncertainty instead of guessing.
 *
 * What it reports (all bounded, none of it content from files other than derived numbers and path names):
 *   workspace   file/source/test counts, languages, size, `units` (the router's notion of a component: a top-level directory,
 *               a container's child directory, or a root source file), static import `edges` between units, and the
 *               coupling components those edges form;
 *   task        enumerated items, referenced units (full paths / file names, never bare common words), declared deliverables
 *               that do not exist yet, and weak textual cues (architecture / single-fix / independence / sequential);
 *   structure   the components the task appears to touch, their sizes and (known or unknown) dependencies.
 *
 * It does no model call, writes nothing, follows no link and reads at most `LIMITS.files` files of at most
 * `LIMITS.scanBytes` bytes. A workspace beyond those bounds is reported `truncated: true` (the policy then treats it as unknown).
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const SCHEMA = 'nexus.strategy-signals/1'
const LIMITS = Object.freeze({ files: 2000, depth: 8, scanBytes: 256 * 1024, readmeChars: 12000, promptChars: 4000, units: 64, deliverables: 24, edges: 400, items: 50 })
const EXCLUDED = new Set(['.git', '.ai-harness', 'node_modules', 'dist', 'build', 'coverage', '.venv', 'venv', '__pycache__', 'target', 'vendor', '.next', '.cache', '.idea', '.vscode'])
const CONTAINERS = new Set(['src', 'lib', 'app', 'packages', 'apps', 'modules', 'pkg', 'internal', 'cmd', 'services', 'crates'])
const LANGUAGE = Object.freeze({ '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js', '.ts': 'ts', '.tsx': 'ts', '.py': 'py', '.go': 'go', '.rs': 'rs', '.java': 'java', '.rb': 'rb', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cs': 'cs', '.php': 'php', '.swift': 'swift', '.kt': 'kt', '.sh': 'sh' })
const IMPORT_SCANNED = new Set(['js', 'ts', 'py'])
const SOURCE_EXT_RE = Object.keys(LANGUAGE).map((e) => e.slice(1)).join('|')
const DELIVERABLE_RE = new RegExp('(?<![\\w./@-])((?:[\\w-]+/)*[\\w-]+\\.(?:' + SOURCE_EXT_RE + '))(?![\\w-])', 'g')
const ITEM_RE = /^\s*(?:\d{1,2}[.)]|[-*•])\s+\S/
const DEPENDENCY_VERB = /\b(re-?exports?|exports?|imports?|requires?|uses?|calls?|depends?|wires?|builds? on|extends?|aggregates?|combines?|integrates?|composes?|delegates?)\b/i
const CUES = Object.freeze({
  architecture: /\b(refactor\w*|migrat\w+|redesign\w*|re-?architect\w*|rewrite|restructur\w+|port(?:ing)? (?:the|to)|across (?:the )?(?:whole |entire )?(?:code ?base|repo\w*|project|modules?))\b/i,
  singleFix: /\b(fix|bug|typo|off-by-one|regression|failing test|crash(?:es)?|broken|wrong (?:result|output)|error when)\b/i,
  independence: /\b(independent(?:ly)?|separately|in parallel|standalone|unrelated|each of the|each module)\b/i,
  sequential: /\b(then|after that|afterwards|depends? on|must first|builds? on|once [^.]{1,60} (?:is|are) (?:done|ready))\b/i,
  design: /\b(design|architecture|investigate|root cause|analy[sz]e|trade-?offs?|strategy)\b/i,
})

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const ext = (f) => path.extname(f).toLowerCase()

const isTestFile = (rel) => /(^|\/)(test|tests|__tests__|spec|specs)\//.test(rel) || /\.(test|spec)\.[a-z]+$/.test(rel) || /(^|\/)test_[^/]+\.py$/.test(rel) || /_test\.(go|py)$/.test(rel)
const stemOf = (name) => name.replace(/\.(test|spec)(?=\.[a-z]+$)/, '').replace(/\.[^.]+$/, '')

/** Which component ("unit") a workspace-relative source file belongs to. Tests belong to no unit. */
function unitOf(rel) {
  const parts = rel.split('/')
  if (parts.length === 1) return stemOf(parts[0])
  if (CONTAINERS.has(parts[0])) return parts.length === 2 ? parts[0] + '/' + stemOf(parts[1]) : parts[0] + '/' + parts[1]
  return parts[0]
}

/** Bounded, non-following walk. Returns files (workspace-relative POSIX) with size and whether the walk was cut short. */
function walk(root) {
  const files = []; let truncated = false; let links = 0
  const visit = (rel, depth) => {
    if (truncated) return
    let entries
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (!rel && EXCLUDED.has(entry.name)) continue
      if (EXCLUDED.has(entry.name) && rel) continue
      const r = rel ? rel + '/' + entry.name : entry.name
      let st
      try { st = fs.lstatSync(path.join(root, r)) } catch { continue }
      if (st.isSymbolicLink()) { links += 1; continue }
      if (st.isDirectory()) { if (depth + 1 <= LIMITS.depth) visit(r, depth + 1); else truncated = true; continue }
      if (!st.isFile()) continue
      if (files.length >= LIMITS.files) { truncated = true; return }
      files.push({ rel: r, size: st.size })
    }
  }
  visit('', 0)
  return { files, truncated, links }
}

const candidatesFor = (target, language) => (language === 'py'
  ? [target + '.py', target + '/__init__.py']
  : [target, target + '.js', target + '.mjs', target + '.cjs', target + '.ts', target + '.tsx', target + '.jsx', target + '/index.js', target + '/index.ts'])

/** Static, relative-import edges between units (JS/TS relative specifiers, Python relative and top-level absolute imports). */
function importEdges(root, files, fileSet, unitIds) {
  const edges = new Map(); let scanned = 0; let unscannedSource = 0
  for (const f of files) {
    const language = LANGUAGE[ext(f.rel)]
    if (!language || isTestFile(f.rel)) continue
    if (!IMPORT_SCANNED.has(language)) { unscannedSource += 1; continue }
    if (f.size > LIMITS.scanBytes) { unscannedSource += 1; continue }
    let text; try { text = fs.readFileSync(path.join(root, f.rel), 'utf8') } catch { continue }
    scanned += 1
    const from = unitOf(f.rel); const dir = path.posix.dirname(f.rel)
    const add = (target) => { const to = unitOf(target); if (to !== from && unitIds.has(to)) edges.set(from + '\n' + to, [from, to]) }
    if (language === 'py') {
      for (const m of text.matchAll(/^\s*from\s+(\.+)([\w.]*)\s+import\b/gm)) {
        const base = path.posix.normalize(path.posix.join(dir, '../'.repeat(Math.max(0, m[1].length - 1)), m[2].replace(/\./g, '/') || '.'))
        for (const c of candidatesFor(base === '.' ? '' : base, 'py')) if (fileSet.has(c)) { add(c); break }
      }
      for (const m of text.matchAll(/^\s*(?:from|import)\s+([A-Za-z_]\w*)(?:\.([\w.]+))?/gm)) {
        const first = m[1]; const target = m[2] ? first + '/' + m[2].replace(/\./g, '/') : first
        for (const c of [...candidatesFor(target, 'py'), ...candidatesFor(first, 'py')]) if (fileSet.has(c)) { add(c); break }
      }
    } else {
      for (const m of text.matchAll(/(?:require\(\s*|\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"\n]+|\.{1,2})['"]/g)) {
        const base = path.posix.normalize(path.posix.join(dir, m[1]))
        for (const c of candidatesFor(base, language)) if (fileSet.has(c)) { add(c); break }
      }
    }
    if (edges.size >= LIMITS.edges) break
  }
  return { edges: [...edges.values()].sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1)), scanned, unscannedSource }
}

/** Whole-token containment: `needle` must not be glued to a word character on either side. */
function mentions(text, needle) {
  if (!needle) return false
  let at = text.indexOf(needle)
  while (at >= 0) {
    const before = at === 0 ? '' : text[at - 1]; const after = text[at + needle.length] || ''
    if (!/[\w./-]/.test(before) && !/[\w-]/.test(after)) return true
    at = text.indexOf(needle, at + 1)
  }
  return false
}

function promptFeatures(prompt, readme) {
  const lines = String(prompt).split('\n')
  const items = lines.filter((l) => ITEM_RE.test(l)).length
  const text = clip(prompt, LIMITS.promptChars) + '\n' + clip(readme, LIMITS.readmeChars)
  const cues = {}
  for (const [name, re] of Object.entries(CUES)) cues[name] = (text.match(new RegExp(re.source, 'gi')) || []).length
  return { chars: String(prompt).length, lines: lines.length, items: Math.min(items, LIMITS.items), readmeItems: Math.min(String(readme).split('\n').filter((l) => ITEM_RE.test(l)).length, LIMITS.items), cues, text }
}

/** Partition into groups of units connected by any edge (undirected). */
function couplingComponents(unitIds, edges) {
  const parent = new Map([...unitIds].map((u) => [u, u]))
  const find = (u) => { while (parent.get(u) !== u) { parent.set(u, parent.get(parent.get(u))); u = parent.get(u) } return u }
  for (const [a, b] of edges) if (parent.has(a) && parent.has(b)) parent.set(find(a), find(b))
  const groups = new Map()
  for (const u of [...unitIds].sort()) { const r = find(u); groups.set(r, [...(groups.get(r) || []), u]) }
  return [...groups.values()]
}

/**
 * @param {{root:string, prompt:string}} input
 * @returns the signals document (bounded, JSON-safe, deterministic for the same workspace and prompt)
 */
function collectSignals(input) {
  const prompt = clip(input.prompt, LIMITS.promptChars)
  const { files, truncated, links } = walk(input.root)
  const fileSet = new Set(files.map((f) => f.rel))
  const languages = {}; const unitInfo = new Map(); let sourceFiles = 0; let testFiles = 0; let bytes = 0; let docs = 0
  let readme = ''
  for (const name of ['README.md', 'readme.md', 'README']) { if (fileSet.has(name)) { try { readme = fs.readFileSync(path.join(input.root, name), 'utf8').slice(0, LIMITS.readmeChars) } catch { /* none */ } break } }
  for (const f of files) {
    bytes += f.size
    const language = LANGUAGE[ext(f.rel)]
    if (!language) { if (/\.(md|txt|rst)$/i.test(f.rel)) docs += 1; continue }
    if (isTestFile(f.rel)) { testFiles += 1; continue }
    sourceFiles += 1; languages[language] = (languages[language] || 0) + 1
    const unit = unitOf(f.rel)
    const u = unitInfo.get(unit) || { id: unit, files: [], bytes: 0, loc: 0 }
    u.files.push(f.rel); u.bytes += f.size
    if (f.size <= LIMITS.scanBytes) { try { u.loc += fs.readFileSync(path.join(input.root, f.rel), 'utf8').split('\n').length } catch { /* unreadable */ } }
    unitInfo.set(unit, u)
  }
  // a root-level test that names a unit with no source yet (`slugify.test.js` before `slugify.js`) is still a signal for that unit, not code
  const units = [...unitInfo.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, LIMITS.units)
  const unitIds = new Set(units.map((u) => u.id))
  const imports = importEdges(input.root, files, fileSet, unitIds)
  const groups = couplingComponents(unitIds, imports.edges)
  const feature = promptFeatures(prompt, readme)

  // referenced units: a full path, or a file name WITH extension, of one of the unit's files appears as a whole token
  const referenced = []
  for (const u of units) {
    const names = new Set([u.id, ...u.files, ...u.files.map((f) => path.posix.basename(f))])
    if ([...names].some((n) => mentions(feature.text, n))) referenced.push(u.id)
  }
  // declared deliverables: file names the task/README asks for that do not exist yet
  const declared = []
  for (const m of feature.text.matchAll(DELIVERABLE_RE)) {
    const rel = m[1].replace(/^\.\//, '')
    if (isTestFile(rel) || fileSet.has(rel) || declared.includes(rel)) continue
    if (declared.length < LIMITS.deliverables) declared.push(rel)
  }
  const declaredUnits = [...new Set(declared.map(unitOf))].filter((u) => !unitIds.has(u))

  // textual dependency cues among named deliverables/units ("index.js re-exports slugify, chunk and dedupe"): weak, labelled as such
  const named = new Map()
  for (const u of [...referenced, ...declaredUnits]) named.set(u, [u, ...(declared.filter((d) => unitOf(d) === u)), ...(units.find((x) => x.id === u) || { files: [] }).files.map((f) => path.posix.basename(f))])
  const cueEdges = new Map()
  for (const sentence of feature.text.split(/\.(?=\s|$)|[\n;]+/)) {
    if (!DEPENDENCY_VERB.test(sentence)) continue
    const hits = [...named.entries()].filter(([, names]) => names.some((n) => mentions(sentence, n)))
    const bare = (u) => u.split('/').pop()
    const stems = [...named.keys()].filter((u) => new RegExp('\\b' + bare(u).replace(/[^\w]/g, '') + '\\b', 'i').test(sentence))
    const ids = [...new Set([...hits.map(([u]) => u), ...stems])]
    if (ids.length >= 2) for (const other of ids.slice(1)) cueEdges.set(ids[0] + '\n' + other, [ids[0], other])
  }

  const components = []   // what the task appears to touch
  for (const id of referenced) { const u = units.find((x) => x.id === id); components.push({ id, existing: true, loc: u.loc, files: u.files.length }) }
  for (const id of declaredUnits) components.push({ id, existing: false, loc: 0, files: declared.filter((d) => unitOf(d) === id).length })
  const edgeSet = new Map()
  const ids = new Set(components.map((c) => c.id))
  for (const [a, b] of imports.edges) if (ids.has(a) && ids.has(b)) edgeSet.set(a + '\n' + b, { from: a, to: b, source: 'import' })
  for (const [a, b] of cueEdges.values()) if (ids.has(a) && ids.has(b) && !edgeSet.has(a + '\n' + b)) edgeSet.set(a + '\n' + b, { from: a, to: b, source: 'text-cue' })
  const importScanComplete = imports.unscannedSource === 0 && !truncated
  const depsKnown = declaredUnits.length === 0 ? importScanComplete : [...edgeSet.values()].some((e) => e.source === 'text-cue') && importScanComplete

  const doc = {
    schema: SCHEMA,
    workspace: { files: files.length, sourceFiles, testFiles, docs, bytes, languages, empty: sourceFiles === 0, truncated, symlinksSkipped: links, hasReadme: readme !== '', units: units.map((u) => ({ id: u.id, files: u.files.length, loc: u.loc })).slice(0, LIMITS.units), edges: imports.edges.map(([from, to]) => ({ from, to })), couplingComponents: groups.length, importScan: { scannedFiles: imports.scanned, unscannedSource: imports.unscannedSource, complete: importScanComplete } },
    task: { chars: feature.chars, specChars: feature.text.length, lines: feature.lines, items: feature.items, readmeItems: feature.readmeItems, cues: feature.cues, referencedUnits: referenced, declaredDeliverables: declared, declaredUnits },
    structure: { components, edges: [...edgeSet.values()], depsKnown, source: declaredUnits.length ? (referenced.length ? 'mixed' : 'declared-deliverables') : referenced.length ? 'workspace-graph' : 'none' },
  }
  doc.digest = sha256(JSON.stringify(doc))
  return doc
}

/** The workspace README, bounded (the classifier may be shown it; it is never stored in evidence). */
function readmeExcerpt(root, max) {
  for (const name of ['README.md', 'readme.md', 'README']) {
    try { const st = fs.lstatSync(path.join(root, name)); if (st.isFile() && !st.isSymbolicLink()) return fs.readFileSync(path.join(root, name), 'utf8').slice(0, max) } catch { /* next */ }
  }
  return ''
}

module.exports = { collectSignals, readmeExcerpt, unitOf, isTestFile, mentions, couplingComponents, SCHEMA, LIMITS }

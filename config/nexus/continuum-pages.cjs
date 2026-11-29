'use strict'
/**
 * Nexus Continuum: Context Pages. An INDEX DERIVED from one DSH session's event log, which stays the only history. A page names a tool
 * transaction (call and result), its content digest, tool and target, the version of that target as the session saw it, how it ended and
 * whether its exact content is still in context. Nothing here stores content: the original is read back from the event. Pure; no host.
 */
const crypto = require('node:crypto')

const EVIDENCE_MARK = '[continuum recovered evidence '
const RECORD_MARK = '[Nexus Controller record'
// DSH session format v4 refuses the retired catch-all `plugin` kind on every durable read: each producer owns its source kind
const SOURCE_KIND = 'nexus-continuum'
const FILE_TOKEN = /(?:[A-Za-z0-9_~.-]*\/)*[A-Za-z0-9_.-]+\.(?:c?js|mjs|jsx|tsx?|py|ps1|md|json|ya?ml|toml|sh|rs|go|java|kt|swift|c|h|cc|cpp|rb|php|css|html|sql|txt)\b/g
const WRITES_FROM_A_SCRIPT = /open\([^)]*,\s*['"][wax]|write(File|_text|_bytes)(Sync)?\(|appendFile(Sync)?\(/
// a command that only shows file content: its output is evidence OF the files it names
const VIEWER = /^\s*(cd\s+[^;&|]+(&&|;)\s*)?(cat|sed\s+-n|head|tail|nl|grep|rg|awk)\b/
// commands that may change files; the session cannot know which, beyond the ones they name
const MAY_MUTATE = /(^|[;&|]\s*)(sed\s+-i|perl\s+-[a-z]*i|mv|cp|rm|tee|truncate|patch|git\s+(checkout|restore|reset|apply|stash|merge|rebase|pull|revert)|npm\s+(run|install)|node\s+\S*(build|migrate|generate))\b|(^|[^2&>])>{1,2}(?!&)/
const FAILED_OUTPUT = /\[exit code: [1-9]\d*\]|\[timed out after |\[killed by signal|^Exit code [1-9]/m

/** May this shell command have changed files? (It cannot be known which beyond those it names.) */
const mayMutate = (command) => MAY_MUTATE.test(String(command || '')) || WRITES_FROM_A_SCRIPT.test(String(command || ''))
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
const textOf = (content) => (typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map((b) => (b && (b.text || b.arguments)) || '').join(''))
const tokensOf = (chars) => Math.ceil(chars / 4)
const kindOfTool = (name) => (/^read/.test(name) ? 'read' : /^(grep|glob|search)/.test(name) ? 'search' : /^(bash|pwsh|shell)$/.test(name) ? 'command' : /^(edit|write|str_replace_editor|apply_patch)$/.test(name) ? 'mutate' : name === 'recall' ? 'recall' : 'other')
const filesNamed = (text, limit = 40) => { const out = []; for (const m of String(text).matchAll(FILE_TOKEN)) { const f = m[0].replace(/^\.\//, ''); if (!out.includes(f)) out.push(f); if (out.length >= limit) break } return out }
const parseArgs = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(raw) || {} } catch { return {} } }

function targetsOf(name, args) {
  const direct = ['file_path', 'path', 'notebook_path'].map((k) => args[k]).find((v) => typeof v === 'string' && v !== '')
  if (kindOfTool(name) === 'command') return filesNamed(args.command || '', 12)
  return direct ? [direct] : []
}

function createIndex() {
  return {
    lastSeq: -1, step: 0, calls: new Map(), pages: new Map(), byCall: new Map(), replacements: new Map(), copies: new Map(),
    versions: new Map(), dirty: new Map(), changed: new Map(), knownFiles: new Set(), openFailures: new Map(), latestByOperation: new Map(),
    instructions: [], records: [], compactions: 0, todo: null,
    fresh: { pages: [], calls: [], instructions: [], compacted: null, pruned: 0 },
  }
}

/** One file may be named absolutely in one call and relatively in another: matched by trailing path segments; an ambiguous bare name matches nothing. */
function matchFile(index, token) {
  if (index.knownFiles.has(token)) return [token]
  const hits = [...index.knownFiles].filter((f) => f.endsWith('/' + token) || token.endsWith('/' + f))
  return token.includes('/') || hits.length === 1 ? hits : []
}

/** Fold new session events into the index, in order. */
function ingest(index, events) {
  for (const event of events) {
    if (!event || event.seq <= index.lastSeq) continue
    index.lastSeq = event.seq
    const data = event.data || {}
    if (event.type === 'compaction/summary') { index.compactions += 1; index.fresh.compacted = event.seq } else if (event.type === 'compaction/prune') index.fresh.pruned += 1
    if (event.type === 'assistant/message') {
      index.step += 1
      for (const block of (data.message && data.message.content) || []) {
        if (block.type !== 'tool-call') continue
        const args = parseArgs(block.arguments)
        const files = targetsOf(block.name, args).flatMap((f) => { const known = matchFile(index, f); return known.length ? known : [f] })
        if (kindOfTool(block.name) !== 'command') for (const f of files) index.knownFiles.add(f)
        // the worker's own todo list: its statement about its progress, kept as such
        if (block.name === 'todo_write' && Array.isArray(args.todos)) index.todo = args.todos
        const call = { id: block.id, name: block.name, args, files, step: index.step, seq: event.seq }
        index.calls.set(block.id, call); index.fresh.calls.push(call)
      }
    } else if (event.type === 'tool/result') {
      const message = data.message || {}
      // DSH also records ordinary provenance in sourceEventSeqs: only a source that is a known page (or its replacement) is a replacement
      const source = (event.sourceEventSeqs || [])[0]
      const replaced = index.replacements.has(source) ? index.replacements.get(source) : source
      if (index.pages.has(replaced)) { index.replacements.set(event.seq, replaced); index.pages.get(replaced).node = event.seq; continue }
      const call = index.calls.get(message.toolCallId) || { name: 'unknown', args: {}, files: [], step: index.step, seq: null }
      const kind = kindOfTool(call.name); const text = textOf(message.content)
      const failed = Boolean(message.isError) || (kind === 'command' && FAILED_OUTPUT.test(text))
      const command = String(call.args.command || '')
      const operation = call.name + ' ' + JSON.stringify(call.args)
      const file = kind === 'read' || kind === 'mutate' ? call.files[0] || null : null
      const page = {
        id: 'p' + event.seq, seq: event.seq, node: event.seq, callId: message.toolCallId, callSeq: call.seq, turn: data.turn === undefined ? null : data.turn, step: call.step,
        tool: call.name, kind, file, files: call.files, command: kind === 'command' ? command : null, operation,
        outputFiles: kind === 'command' || kind === 'search' ? filesNamed(text) : [], chars: text.length, tokens: tokensOf(text.length), digest: sha(text),
        status: failed ? 'failed' : 'ok', version: file ? index.versions.get(file) || 0 : null, views: null,
        refersTo: kind === 'recall' ? String(call.args.page || '') : null, failureLines: null,
      }
      // only the line NUMBERS a failure names are kept, never its text
      if (kind === 'command' && failed) page.failureLines = Object.fromEntries(page.outputFiles.map((f) => [f, linesNamed(text, f).slice(0, 8)]).filter(([, lines]) => lines.length))
      if (kind === 'mutate' && file && !failed) { index.versions.set(file, (index.versions.get(file) || 0) + 1); page.version = index.versions.get(file); index.changed.set(file, call.step) }
      const mutates = kind === 'command' && mayMutate(command)
      if (mutates) for (const f of call.files) index.dirty.set(f, call.step)
      if (kind === 'command' && !mutates && !failed && VIEWER.test(command) && call.files.length) page.views = call.files.slice(0, 4)
      if (kind === 'read' && file) page.views = [file]
      for (const f of page.views || []) index.knownFiles.add(f)
      if (file) index.knownFiles.add(file)
      for (const f of page.outputFiles) if (kind === 'search' && f.includes('/')) index.knownFiles.add(f)
      if (kind === 'command') { if (failed) index.openFailures.set(operation, event.seq); else index.openFailures.delete(operation) }
      if (kind !== 'mutate' && kind !== 'recall') index.latestByOperation.set(operation, event.seq)
      index.pages.set(event.seq, page); index.byCall.set(page.callId, page); index.fresh.pages.push(page)
    } else if (event.type === 'user/message') {
      const text = textOf(data.content); const origin = data.source && data.source.kind
      // in a Nova worker session only the Controller sends user messages: they are its instructions, in order
      if (origin === 'user') { const entry = { seq: event.seq, text }; index.instructions.push(entry); index.fresh.instructions.push(entry) } else if (origin === SOURCE_KIND && text.startsWith(EVIDENCE_MARK)) {
        const m = /^\[continuum recovered evidence (p\d+)(?: lines (\d+)-(\d+))?\]/.exec(text); const page = m && pageById(index, m[1])
        if (page) index.copies.set(event.seq, { node: event.seq, of: page.seq, from: m[2] ? Number(m[2]) : null, to: m[3] ? Number(m[3]) : null })
      } else if (origin === SOURCE_KIND && text.startsWith(RECORD_MARK)) index.records.push({ seq: event.seq, text })
    }
  }
  return index
}

const pageById = (index, id) => { const m = /^p(\d+)$/.exec(String(id)); return m ? index.pages.get(Number(m[1])) || null : null }

/** Where a page's exact content is, given the surface: 'in-context', 'pruned' (DSH kept only part of it) or 'compacted'. */
const availability = (page, surface) => (surface.has(page.seq) ? 'in-context' : surface.has(page.node) ? 'pruned' : 'compacted')

/** A predicate: is NONE of this page's exact content in context (not itself, not a full recovered copy, not an intact recall of it, not an identical result)? */
function absentFrom(index, surface) {
  const back = new Set(); const digests = new Set()
  for (const c of index.copies.values()) if (c.from === null && surface.has(c.node)) back.add(c.of)
  for (const p of index.pages.values()) {
    if (!surface.has(p.seq)) continue
    digests.add(p.digest)
    if (p.refersTo) { const target = pageById(index, p.refersTo); if (target) back.add(target.seq) }
  }
  return (page) => !surface.has(page.seq) && !back.has(page.seq) && !digests.has(page.digest)
}

/**
 * What the SESSION's own record says about a page: 'current' (nothing it saw has changed the target since), 'superseded' (it changed, or the
 * same operation ran again) or 'unverified' (a command that may have changed it ran). It is not proof about the workspace: see validate().
 */
function sessionFreshness(index, page) {
  if (page.kind === 'mutate') return page.file && (index.versions.get(page.file) || 0) > page.version ? 'superseded' : 'current'
  if (page.views) {
    if (page.kind === 'command') { const latest = index.latestByOperation.get(page.operation); if (latest !== undefined && latest !== page.seq) return 'superseded' }
    if (page.views.some((f) => (index.changed.get(f) || -1) > page.step || (page.kind === 'read' && (index.versions.get(f) || 0) > page.version))) return 'superseded'
    return page.views.some((f) => (index.dirty.get(f) || -1) >= page.step) ? 'unverified' : 'current'
  }
  const latest = index.latestByOperation.get(page.operation)
  if (latest !== undefined && latest !== page.seq) return 'superseded'
  if (page.kind === 'search' || page.kind === 'command') return page.files.concat(page.outputFiles).some((f) => (index.changed.get(f) || -1) > page.step) ? 'unverified' : 'current'
  return 'current'
}

/** Line numbers a text names for a file: `path:12`, `path(12,3)` or `path", line 12`. */
function linesNamed(text, file) {
  const base = file.split('/').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const out = []
  for (const m of String(text).matchAll(new RegExp(base + '(?::|\\(|", line |\' line | line )(\\d{1,6})', 'g'))) out.push(Number(m[1]))
  return out
}

/**
 * Deterministic recovery candidates from what happened since the last request.
 *   B (tool operations): a call names a file whose evidence left context; a command failed and its output names such files (with the
 *     lines it names, so that only that part need come back).
 *   C (Controller): a new Controller instruction (guidance, a repair assignment, a finding) names such files.
 * One page per file, the newest that shows it. Whether the workspace still agrees is checked by the host before anything comes back.
 */
function recoveryCandidates(index, absent, { toolOperations, controller }) {
  const wanted = new Map()
  const newest = (file) => { let best = null; for (const page of index.pages.values()) if (page.views && page.views.includes(file) && absent(page) && sessionFreshness(index, page) !== 'superseded' && (!best || page.seq > best.seq)) best = page; return best }
  const offer = (token, reason, priority, lines = []) => { for (const file of matchFile(index, token)) { const page = newest(file); if (page && !wanted.has(page.seq)) wanted.set(page.seq, { page, file, reason, priority, lines }) } }
  if (controller) for (const instruction of index.fresh.instructions) if (instruction !== index.instructions[0]) for (const f of filesNamed(instruction.text)) offer(f, 'named by new Controller guidance', 0, linesNamed(instruction.text, f))
  if (toolOperations) {
    for (const page of index.fresh.pages) if (page.status === 'failed' && page.kind === 'command') for (const f of page.outputFiles) offer(f, 'named by a failed command', 1, page.failureLines[f] || [])
    for (const call of index.fresh.calls) {
      const kind = kindOfTool(call.name)
      // a whole-file read brings its own copy; a mutation is gated by the edit guard, not fed with old content
      if (kind === 'mutate' || kind === 'recall' || (kind === 'read' && call.args.offset === undefined && call.args.limit === undefined)) continue
      for (const f of call.files) offer(f, 'the same file as a ' + call.name + ' call', 2)
    }
  }
  return [...wanted.values()].sort((a, b) => a.priority - b.priority || b.page.seq - a.page.seq)
}

/** The numbered lines of a DSH `read` result, or null when the text is not one. */
function readLines(text) {
  const m = /^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/.exec(text)
  if (!m) return null
  const out = []
  for (const line of m[1].split('\n')) { const at = /^(\d+): ?(.*)$/.exec(line); if (!at) break; out.push({ number: Number(at[1]), text: at[2] }) }
  return out.length ? out : null
}

module.exports = { EVIDENCE_MARK, RECORD_MARK, SOURCE_KIND, sha, textOf, tokensOf, kindOfTool, filesNamed, linesNamed, mayMutate, createIndex, ingest, matchFile, pageById, availability, absentFrom, sessionFreshness, recoveryCandidates, readLines }

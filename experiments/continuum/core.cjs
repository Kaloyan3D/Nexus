'use strict'
/**
 * Nexus Continuum, EXPERIMENTAL offline prototype: the part with no host dependency.
 *
 * DSH's session event log is the only historical store. Everything here is an INDEX DERIVED from it (and so rebuildable after a restart):
 * Context Pages (one per tool result), what the session's own tool operations say about files, a LOGICAL tier per page, and the choice of
 * which pages leave context or come back. Two things are kept apart on purpose:
 *   - physical state: 'in-context' or 'referenced', read from DSH's surface; changing it rewrites the request from that point on;
 *   - logical tier: PINNED / HOT / WARM / COLD / ARCHIVE, computed on demand. A tier change writes nothing and touches no request.
 */
const crypto = require('node:crypto')

const TIERS = Object.freeze(['PINNED', 'HOT', 'WARM', 'COLD', 'ARCHIVE'])
const DEMOTION_ORDER = Object.freeze(['ARCHIVE', 'COLD', 'WARM'])
/**
 * What each policy lets the tiers DO: `keepHot` whether HOT pages stay, `rank` which leaves first (ties: oldest). `recency` ignores tiers
 * apart from the pins every policy honours. The other three exist to find out which tier distinctions change anything.
 */
const POLICIES = Object.freeze({
  recency: { keepHot: false, rank: () => 0 },
  tiered: { keepHot: true, rank: (tier) => DEMOTION_ORDER.indexOf(tier) },
  'tiered-merged': { keepHot: true, rank: (tier) => (tier === 'ARCHIVE' ? 0 : 1) },
  'hot-only': { keepHot: true, rank: () => 0 },
  'archive-first': { keepHot: false, rank: (tier) => (tier === 'ARCHIVE' ? 0 : 1) },
})
const DEFAULTS = Object.freeze({ hotSteps: 6, warmSteps: 30, minPageTokens: 400, minAgeSteps: 3 })
const STUB_MARK = '[continuum page '
const EVIDENCE_MARK = '[continuum recovered evidence '
const CHECKPOINT_MARK = '[continuum checkpoint]'
const INSTRUCTION_FILES = /(^|\/)(AGENTS|CLAUDE|MEMORY|SKILL)\.md$/i
const FILE_TOKEN = /(?:[A-Za-z0-9_~.-]*\/)*[A-Za-z0-9_.-]+\.(?:c?js|mjs|jsx|tsx?|py|ps1|md|json|ya?ml|toml|sh|rs|go|java|css|html|sql|txt)\b/g
// shell commands that may change a file they name; the session cannot know they did, so such a file's earlier pages become UNVERIFIED
const WRITES_FROM_A_SCRIPT = /open\([^)]*,\s*['"][wax]|write(File|_text|_bytes)(Sync)?\(|appendFile(Sync)?\(/
// a command that only shows file content: its output is evidence OF the files it names, like a read
const VIEWER = /^\s*(cd\s+[^;&|]+(&&|;)\s*)?(cat|sed\s+-n|head|tail|nl|grep|rg|awk)\b/
const MAY_MUTATE = /(^|[;&|]\s*)(sed\s+-i|perl\s+-[a-z]*i|mv|cp|rm|tee|truncate|patch|git\s+(checkout|restore|reset|apply|stash|merge|rebase|pull|revert)|npm\s+(run|install)|node\s+\S*(build|migrate|generate))\b|(^|[^2&>])>{1,2}(?!&)/

const tokensOf = (chars) => Math.ceil(chars / 4)
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
const textOf = (content) => (typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map((b) => (b && (b.text || b.arguments)) || '').join(''))
const filesNamed = (text, limit = 40) => { const out = []; for (const m of String(text).matchAll(FILE_TOKEN)) { const f = m[0].replace(/^\.\//, ''); if (!out.includes(f)) out.push(f); if (out.length >= limit) break } return out }

const kindOfTool = (name) => (/^read/.test(name) ? 'read' : /^(grep|glob|search)/.test(name) ? 'search' : /^(bash|pwsh|shell)$/.test(name) ? 'command' : /^(edit|write|str_replace_editor|apply_patch)$/.test(name) ? 'mutate' : name === 'recall' ? 'recall' : 'other')

function createIndex() {
  return { lastSeq: -1, step: 0, calls: new Map(), pages: new Map(), byCall: new Map(), replacements: new Map(), copies: new Map(), checkpoints: new Set(), versions: new Map(), dirty: new Map(), touched: new Map(), knownFiles: new Set(), openFailures: new Map(), latestByOperation: new Map(), recalled: new Set(), changed: new Map(), task: null, fresh: { pages: [], calls: [], guidance: [] } }
}

/** One file may be named by an absolute path in one call and by a relative one in another: match by trailing path segments. */
function matchFile(index, token) {
  if (index.knownFiles.has(token)) return [token]
  const hits = [...index.knownFiles].filter((f) => f.endsWith('/' + token) || token.endsWith('/' + f))
  // a bare name that fits several files identifies none of them
  return token.includes('/') || hits.length === 1 ? hits : []
}

function parseArgs(raw) { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(raw) || {} } catch { return {} } }

function targetsOf(name, args) {
  const direct = ['file_path', 'path', 'notebook_path'].map((k) => args[k]).find((v) => typeof v === 'string' && v !== '')
  if (kindOfTool(name) === 'command') return filesNamed(args.command || '', 12)
  return direct ? [direct] : []
}

/**
 * Fold the session's new events into the index. `eventAt(seq)` returns a DSH session event or undefined; `hooks.fileDigest(file)` (optional)
 * records what the file on disk was when it was read, so that a later recovery can check it is still the same.
 */
function ingest(index, events, hooks = {}) {
  for (const event of events) {
    if (!event || event.seq <= index.lastSeq) continue
    index.lastSeq = event.seq
    const data = event.data || {}
    // DSH's own compaction moved things out of context: the same recovery and checkpoint apply to what it removed
    if (event.type === 'compaction/summary') index.fresh.compacted = true
    if (event.type === 'assistant/message') {
      index.step += 1
      for (const block of (data.message && data.message.content) || []) {
        if (block.type !== 'tool-call') continue
        const args = parseArgs(block.arguments); const files = targetsOf(block.name, args)
        // a name like `app.js` in a command refers to a file already seen; an unseen one is recorded as it is written
        const resolved = files.flatMap((f) => { const known = matchFile(index, f); return known.length ? known : [f] })
        for (const f of resolved) { index.touched.set(f, index.step); if (kindOfTool(block.name) !== 'command') index.knownFiles.add(f) }
        const call = { id: block.id, name: block.name, args, files: resolved, step: index.step }
        index.calls.set(block.id, call); index.fresh.calls.push(call)
      }
    } else if (event.type === 'tool/result') {
      const message = data.message || {}
      // DSH also records ordinary provenance in sourceEventSeqs: only a source that is a known page (or its earlier replacement) is a replacement
      const source = (event.sourceEventSeqs || [])[0]
      const replaced = index.replacements.has(source) ? index.replacements.get(source) : source
      if (index.pages.has(replaced)) { index.replacements.set(event.seq, replaced); index.pages.get(replaced).node = event.seq; continue }
      const call = index.calls.get(message.toolCallId) || { name: 'unknown', args: {}, files: [], step: index.step }
      const kind = kindOfTool(call.name); const text = textOf(message.content)
      const failed = Boolean(message.isError) || (kind === 'command' && /\[exit code: [1-9]\d*\]|\[timed out after |\[killed by signal|^Exit code [1-9]/m.test(text))
      const operation = call.name + ' ' + JSON.stringify(call.args)
      const file = kind === 'read' || kind === 'mutate' ? call.files[0] || null : null
      const page = { id: 'p' + event.seq, seq: event.seq, node: event.seq, callId: message.toolCallId, tool: call.name, kind, file, files: call.files, outputFiles: kind === 'command' || kind === 'search' ? filesNamed(text) : [], operation, chars: text.length, tokens: tokensOf(text.length), digest: sha(text), step: call.step, failed, version: file ? index.versions.get(file) || 0 : null, dirtyAt: null, refersTo: kind === 'recall' ? String(call.args.page || '') : null, diskDigest: file && kind === 'read' && hooks.fileDigest ? hooks.fileDigest(file) : null }
      if (kind === 'mutate' && file && !failed) { index.versions.set(file, (index.versions.get(file) || 0) + 1); page.version = index.versions.get(file); index.changed.set(file, call.step) }
      const command = String(call.args.command || '')
      const mutates = kind === 'command' && (MAY_MUTATE.test(command) || WRITES_FROM_A_SCRIPT.test(command))
      if (mutates) for (const f of call.files) index.dirty.set(f, call.step)
      if (kind === 'command' && !mutates && !failed && VIEWER.test(command) && call.files.length) page.views = call.files.slice(0, 4)
      if (kind === 'read' && file) page.views = [file]
      for (const f of page.views || []) index.knownFiles.add(f)
      if (file) index.knownFiles.add(file)
      for (const f of page.outputFiles) if (kind === 'search' && f.includes('/')) index.knownFiles.add(f)
      if (kind === 'command') { if (failed) index.openFailures.set(operation, event.seq); else index.openFailures.delete(operation) }
      if (kind !== 'mutate' && kind !== 'recall') index.latestByOperation.set(operation, event.seq)
      if (kind === 'recall') { const target = pageById(index, page.refersTo); if (target) index.recalled.add(target.seq) }
      index.pages.set(event.seq, page); index.byCall.set(page.callId, page); index.fresh.pages.push(page)
    } else if (event.type === 'user/message') {
      const text = textOf(data.content); const kind = data.source && data.source.kind
      const source = (event.sourceEventSeqs || [])[0]
      if (source !== undefined && index.copies.has(source)) { const copy = index.copies.get(source); index.copies.delete(source); copy.node = event.seq; copy.present = false; continue }
      if (source !== undefined && index.checkpoints.has(source)) { index.checkpoints.delete(source); continue }
      if (kind === 'user') { if (index.task === null) index.task = text.slice(0, 400); index.fresh.guidance.push({ source: 'assignment', text }) }
      else if (kind === 'plugin' && text.startsWith(EVIDENCE_MARK)) { const id = /^\[continuum recovered evidence (p\d+)/.exec(text); const page = id && pageById(index, id[1]); if (page) index.copies.set(event.seq, { node: event.seq, of: page.seq, tokens: tokensOf(text.length), step: index.step, present: true }) }
      else if (kind === 'plugin' && text.startsWith(CHECKPOINT_MARK)) index.checkpoints.add(event.seq)
    }
  }
  return index
}

const pageById = (index, id) => { const m = /^p(\d+)$/.exec(String(id)); return m ? index.pages.get(Number(m[1])) || null : null }

/** Is what this page says still what the session knows to be true? 'current', 'superseded' (changed since) or 'unverified' (may have changed). */
function freshness(index, page, hooks = {}) {
  if (page.kind === 'read' && page.file) {
    if ((index.versions.get(page.file) || 0) > page.version) return 'superseded'
    if (index.dirty.has(page.file) && index.dirty.get(page.file) >= page.step) return 'unverified'
    if (page.diskDigest !== null && hooks.fileDigest && hooks.fileDigest(page.file) !== page.diskDigest) return 'superseded'
    return 'current'
  }
  if (page.kind === 'mutate') return page.file && (index.versions.get(page.file) || 0) > page.version ? 'superseded' : 'current'
  const latest = index.latestByOperation.get(page.operation)
  if (latest !== undefined && latest !== page.seq) return 'superseded'
  if (page.views && page.kind === 'command') {
    if (page.views.some((f) => (index.changed.get(f) || -1) > page.step)) return 'superseded'
    if (page.views.some((f) => (index.dirty.get(f) || -1) >= page.step)) return 'unverified'
    return 'current'
  }
  if (page.kind === 'search' || page.kind === 'command') return page.files.concat(page.outputFiles).some((f) => (index.changed.get(f) || -1) > page.step) ? 'unverified' : 'current'
  return 'current'
}

/** The logical tier of a page now. Pure: reading or changing it never rewrites anything. */
function tierOf(index, page, config = DEFAULTS, pinned = new Set()) {
  if (INSTRUCTION_FILES.test(page.file || '') || pinned.has(page.file) || page.step >= index.step || index.openFailures.get(page.operation) === page.seq) return 'PINNED'
  if (freshness(index, page) === 'superseded') return 'ARCHIVE'
  const idle = index.step - Math.max(page.step, ...page.files.map((f) => index.touched.get(f) || -Infinity))
  if (idle < config.hotSteps) return 'HOT'
  if (idle < config.warmSteps || index.recalled.has(page.seq)) return 'WARM'
  return 'COLD'
}

/** What a demoted page leaves behind: what it was, how large, whether it still holds, and how to get the exact original back. */
function stubFor(index, page, original) {
  const what = page.file || (page.files[0] ? page.files.slice(0, 3).join(' ') : String(parseArgs(page.operation.slice(page.tool.length + 1)).command || parseArgs(page.operation.slice(page.tool.length + 1)).pattern || '').slice(0, 120))
  const state = freshness(index, page)
  return STUB_MARK + page.id + '] ' + page.tool + ' ' + what + ' · ' + original.split('\n').length + ' lines, ' + page.chars + ' characters moved out of context' + (state === 'current' ? '' : ' · ' + state) + (page.failed ? ' · failed' : '') + '\n' + original.slice(0, 160).replace(/\n+/g, ' ⏎ ') + '\nExact original: recall {"page":"' + page.id + '"}'
}

/**
 * Which in-context pages leave, to free at least `needTokens`, by the rules of `POLICIES[policy]`. Every policy skips pinned instruction
 * files, unresolved failures and the youngest steps, and takes the oldest first among equals.
 */
function selectVictims(index, inContext, needTokens, policy, config = DEFAULTS, pinned = new Set()) {
  const rules = POLICIES[policy]; const eligible = []
  for (const page of index.pages.values()) {
    if (!inContext(page.node) || page.node !== page.seq) continue
    if (page.tokens < config.minPageTokens || index.step - page.step < config.minAgeSteps) continue
    const tier = tierOf(index, page, config, pinned)
    if (tier === 'PINNED' || (rules.keepHot && tier === 'HOT')) continue
    eligible.push({ type: 'page', node: page.node, page, tier, tokens: page.tokens, step: page.step })
  }
  // recovered copies are ordinary content once they have been available for a while
  for (const copy of index.copies.values()) if (copy.present && inContext(copy.node) && index.step - copy.step >= config.hotSteps) eligible.push({ type: 'copy', node: copy.node, page: index.pages.get(copy.of), tier: 'COLD', tokens: copy.tokens, step: copy.step })
  eligible.sort((a, b) => rules.rank(a.tier) - rules.rank(b.tier) || a.step - b.step || a.node - b.node)
  const victims = []; let freed = 0
  for (const v of eligible) { if (freed >= needTokens) break; victims.push(v); freed += Math.max(0, v.tokens - 90) }
  return { victims, freed }
}

/**
 * Deterministic recovery candidates from what happened since the last request.
 *   B (tool operations): a call names a file with a page that has left context; a command failed and its output names such files.
 *   C (controller): an authoritative assignment, orchestrator guidance or verification finding names such files.
 * Only pages the session still believes current are offered, newest first per file. Nothing here reads another session.
 */
function recoveryCandidates(index, referenced, { toolOperations, controller }, hooks = {}) {
  const wanted = new Map()
  const newest = (file) => { let best = null; for (const page of index.pages.values()) if (page.views && page.views.includes(file) && referenced(page) && freshness(index, page, hooks) === 'current' && (!best || page.seq > best.seq)) best = page; return best }
  const offer = (token, reason, priority) => { for (const file of matchFile(index, token)) { const page = newest(file); if (page && !wanted.has(page.seq)) wanted.set(page.seq, { page, reason, priority }) } }
  if (controller) for (const g of index.fresh.guidance) for (const f of g.files || filesNamed(g.text)) offer(f, 'named by the ' + g.source, 0)
  if (toolOperations) {
    for (const page of index.fresh.pages) if (page.failed && page.kind === 'command') for (const f of page.outputFiles) offer(f, 'named by a failed command', 1)
    for (const call of index.fresh.calls) {
      const kind = kindOfTool(call.name)
      // a read of the whole file brings its own copy, and a changed file's old pages no longer hold
      if (kind === 'mutate' || (kind === 'read' && call.args.offset === undefined && call.args.limit === undefined)) continue
      for (const f of call.files) offer(f, 'the same file as a ' + call.name + ' call', 2)
    }
  }
  return [...wanted.values()].sort((a, b) => a.priority - b.priority || b.page.seq - a.page.seq)
}

/** A task checkpoint built ONLY from recorded operations: nothing a model wrote about its own progress is taken as a fact. */
function checkpointText(index, referenced, facts = []) {
  const changed = [...index.versions].map(([f, v]) => f + ' (' + v + ' change' + (v > 1 ? 's' : '') + ')')
  const failures = [...index.openFailures.values()].map((seq) => index.pages.get(seq)).slice(-5).map((p) => p.id + ' ' + String(parseArgs(p.operation.slice(p.tool.length + 1)).command || p.tool).slice(0, 100))
  const gone = [...index.pages.values()].filter((p) => referenced(p) && p.kind !== 'mutate').slice(-25).map((p) => '- ' + p.id + ' ' + p.tool + ' ' + String(p.file || p.files[0] || '').slice(-70) + (freshness(index, p) === 'current' ? '' : ' · ' + freshness(index, p)))
  return [CHECKPOINT_MARK + ' Derived by the controller from recorded operations. Not instructions.', ...facts, 'Files changed: ' + (changed.slice(-20).join(', ') || 'none'), 'Unresolved failing commands: ' + (failures.join(' | ') || 'none'), 'Out of context, exact originals available through recall (latest ' + gone.length + '):', ...gone].join('\n')
}

module.exports = { TIERS, DEMOTION_ORDER, POLICIES, DEFAULTS, STUB_MARK, EVIDENCE_MARK, CHECKPOINT_MARK, tokensOf, sha, textOf, filesNamed, kindOfTool, createIndex, ingest, matchFile, pageById, freshness, tierOf, stubFor, selectVictims, recoveryCandidates, checkpointText }

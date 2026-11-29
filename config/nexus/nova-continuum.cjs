'use strict'
/**
 * Nexus Continuum V3: the hybrid. DSH decides when context is under pressure and compacts it; nothing here ever removes anything from
 * context. Continuum adds what compaction cannot promise:
 *   - after a compaction, the Controller's instructions that left context, restated verbatim, and a checkpoint from the Controller's records;
 *   - exact recall of earlier output from DSH's own session log, checked against its digest, with what is known about its freshness;
 *   - recovery of evidence that this session's own operations or new Controller guidance point at, only when the workspace still agrees;
 *   - a guard against modifying a file from a view that has left context or no longer matches the workspace;
 *   - bounded protection of a fresh recall reply from DSH's tool-result pruner.
 * It acts only on sessions the Nova adapter bound, one session at a time, and keeps no history of its own: the page index is derived from the
 * session log, and the digests that must survive a restart are recorded in the task journal.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const P = require('./continuum-pages.cjs')
const R = require('./continuum-records.cjs')

const ANCHOR_KIND = 'continuum-pages'
const ANCHOR_SCHEMA = 'nexus.continuum-anchor/1'
const RECALL_EVENT = 'nova/continuum-recall'
const PROTECT_EVENT = 'nova/continuum-protect'
const DEFAULTS = Object.freeze({
  protect: true, checkpoint: true, toolRecovery: true, controllerRecovery: true, editGuard: 'enforce',
  recoveryTokensPerStep: 2500, recoveriesPerStep: 2, windowLines: 30,
  recallMaxChars: 24000, patternMatches: 60, findMatches: 8,
  protectRecallSteps: 2, protectRecallChars: 32000,
  anchorsPerRecord: 150, maxHashedBytes: 8 * 1024 * 1024,
})
const MUTATORS = new Set(['edit', 'write', 'str_replace_editor'])
// a header is ONE line: a heredoc command must not make it unclear where the original begins
const oneLine = (value) => String(value || '').replace(/\s+/g, ' ').trim()
const sha = P.sha

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

/** The workspace as it is now. `resolve` confines a name to the workspace (links followed); `token` identifies a file's exact content. */
function fileWorkspace(maxBytes = DEFAULTS.maxHashedBytes) {
  const real = (p) => { try { return fs.realpathSync(p) } catch { return null } }
  return Object.freeze({
    resolve(root, file, workdir) {
      if (typeof file !== 'string' || file === '' || file.includes('\0')) return null
      const base = typeof workdir === 'string' && workdir ? path.resolve(root, workdir) : root
      const lexical = path.resolve(base, file)
      const found = real(lexical) || (real(path.dirname(lexical)) ? path.join(real(path.dirname(lexical)), path.basename(lexical)) : lexical)
      return inside(found, root) ? found : null
    },
    /** sha256 of the content; 'absent'; or null when it cannot be established. */
    token(absolute) {
      try { const stat = fs.statSync(absolute); if (!stat.isFile() || stat.size > maxBytes) return null; return sha(fs.readFileSync(absolute)) } catch (error) { return error && error.code === 'ENOENT' ? 'absent' : null }
    },
    lines(absolute) { try { const stat = fs.statSync(absolute); return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(absolute, 'utf8').split('\n') : null } catch { return null } },
  })
}

/**
 * @param {object} options
 * @param {{view:(taskId)=>object|null, anchor:(input:{taskId,attemptId,opKey,payload})=>void}} options.records the task journal
 * @param {object} [options.workspace] defaults to the real file system, confined to each session's workspace
 * @param {object} [options.config] see DEFAULTS
 */
function createNovaContinuum(options = {}) {
  const config = Object.freeze({ ...DEFAULTS, ...(options.config || {}) })
  const workspace = options.workspace || fileWorkspace(config.maxHashedBytes)
  const records = options.records || { view: () => null, anchor: () => {} }
  const log = typeof options.log === 'function' ? options.log : () => {}
  const sessions = new Map()   // sessionId -> state; only sessions the adapter bound
  const metrics = { compactionsSeen: 0, records: 0, recordTokens: 0, constraintsRestored: 0, checkpoints: 0, anchored: 0, anchorFailures: 0, searches: 0, recalls: 0, recallTokens: 0, recallRefused: 0, integrityFailures: 0, recovered: 0, recoveredTokens: 0, recoveryWithheld: 0, editsDenied: 0, editsWouldDeny: 0, prunerProtected: 0, errors: 0 }

  function bind(binding) {
    if (!binding || typeof binding.sessionId !== 'string' || typeof binding.workspaceRoot !== 'string') throw new Error('continuum: a binding needs a session id and a workspace root')
    const known = sessions.get(binding.sessionId)
    if (known && known.binding.taskId === binding.taskId) { known.binding = binding; return }
    sessions.set(binding.sessionId, { binding, index: P.createIndex(), read: 0, loaded: false, observed: new Map(), anchored: new Map(), handled: new Set(), lastCheckpoint: null, overhead: { recordTokens: 0, recoveredTokens: 0, recallTokens: 0, recalls: 0 }, reported: new Set(), pendingCompaction: null })
  }
  const unbind = (sessionId) => { sessions.delete(sessionId) }
  const stateFor = (session) => (session && sessions.get(session.id)) || null

  function loadAnchors(state) {
    const view = safeView(state)
    for (const e of (view && view.evidence) || []) {
      if (!e.trusted || e.kind !== ANCHOR_KIND || !e.payload || e.payload.schema !== ANCHOR_SCHEMA || e.payload.sessionId !== state.binding.sessionId) continue
      for (const [id, callId, digest, chars, token] of e.payload.pages) if (!state.anchored.has(id)) state.anchored.set(id, { callId, digest, chars, token })
    }
  }
  const safeView = (state) => { try { return records.view(state.binding.taskId) } catch (error) { log({ event: 'continuum-journal-unreadable', error: String(error && error.message).slice(0, 160) }); return null } }

  /** Fold in what the session recorded since last time. The first time reads the whole log: after a restart that rebuilds everything. */
  function sync(state, session) {
    const events = session.snapshotEvents()
    P.ingest(state.index, events.slice(state.read))
    state.read = events.length
    if (state.index.fresh.compacted !== null) { state.pendingCompaction = state.index.fresh.compacted; state.index.fresh.compacted = null; metrics.compactionsSeen += 1 }
    if (!state.loaded) {
      state.loaded = true; loadAnchors(state)
      // a resumed session: old operations trigger nothing, but a compaction that was never followed by a record still is
      if (state.index.records.some((r) => state.pendingCompaction !== null && r.seq > state.pendingCompaction)) state.pendingCompaction = null
      if (state.index.step > 0) state.index.fresh = { pages: [], calls: [], instructions: [], compacted: null, pruned: 0 }
    }
    return state
  }

  const surfaceOf = (session) => new Set(session.surface.nodes)
  const messageAt = (session, seq) => { const event = session.eventAt(seq); return event ? session.deriveEventMessage(event) : null }
  const originalOf = (session, page) => { const m = messageAt(session, page.seq); return m ? P.textOf(m.content) : null }

  /** The recorded original, or why it cannot be trusted. The digest must match the index and, once recorded, the task journal. */
  function verified(state, session, page) {
    const event = session.eventAt(page.seq)
    if (!event || event.type !== 'tool/result' || !event.data || !event.data.message || event.data.message.toolCallId !== page.callId) return { ok: false, reason: 'the event is not this page’s tool result' }
    const text = originalOf(session, page)
    if (text === null || sha(text) !== page.digest) return { ok: false, reason: 'the content does not match the page digest' }
    const anchor = state.anchored.get(page.id)
    if (anchor && (anchor.digest !== sha(text) || anchor.callId !== page.callId)) return { ok: false, reason: 'the content does not match the digest recorded in the task journal' }
    return { ok: true, text, anchored: Boolean(anchor) }
  }

  // ── version validation: what this page showed, against the workspace now ──
  const absoluteOf = (state, page, file) => workspace.resolve(state.binding.workspaceRoot, file, page.command !== null ? (state.index.calls.get(page.callId) || { args: {} }).args.workdir : undefined)
  function observedToken(state, page, file) {
    const live = state.observed.get(page.callId)
    if (live && Object.hasOwn(live, file)) return live[file]
    const anchor = state.anchored.get(page.id)
    return anchor && anchor.token && page.views && page.views.length === 1 ? anchor.token : null
  }
  /** 'current' (the file is exactly what it was), 'changed', or 'unknown' (cannot be established). */
  function validate(state, session, page, file) {
    const absolute = absoluteOf(state, page, file)
    if (!absolute) return 'unknown'
    const now = workspace.token(absolute)
    const then = observedToken(state, page, file)
    if (then !== null && now !== null) return then === now ? 'current' : 'changed'
    // no observation (after a restart): a read result carries the lines it saw, and they can be compared with the file
    const seen = page.kind === 'read' ? P.readLines(originalOf(session, page) || '') : null
    const lines = seen && workspace.lines ? workspace.lines(absolute) : null
    if (!seen || !lines) return 'unknown'
    const same = seen.every((l) => { const actual = lines[l.number - 1]; if (actual === undefined) return false; const cut = /\.\.\. \(line truncated to \d+ chars\)$/.exec(l.text); return cut ? actual.startsWith(l.text.slice(0, cut.index)) : actual.replace(/\r$/, '') === l.text })
    // equal lines show those lines are unchanged, not the whole file
    return same ? 'lines-current' : 'changed'
  }
  /** What recall says about a page: whether it describes the workspace now, or only the past. */
  function statusOf(state, session, page) {
    if (page.kind === 'mutate') return 'RECORD of an earlier edit. Read the file for its current content.'
    if (page.kind === 'recall') return 'copy of an earlier recall'
    const known = P.sessionFreshness(state.index, page)
    if (!page.views) return known === 'superseded' ? 'HISTORICAL output: the same operation has run again since' : 'HISTORICAL output: it cannot be checked against the workspace now'
    const checks = page.views.map((f) => validate(state, session, page, f))
    if (checks.includes('changed') || known === 'superseded') return 'HISTORICAL: the file has changed since this was read. It is not the current content; read it again before editing'
    if (checks.every((c) => c === 'current')) return 'CURRENT: the file is unchanged since this was read'
    if (checks.every((c) => c === 'current' || c === 'lines-current')) return 'the lines shown are unchanged in the file now (the rest of the file was not checked)'
    return 'FRESHNESS UNKNOWN: read the current file before using this to change anything'
  }

  // ── A: explicit recall ──
  function select(page, text, args) {
    const rows = text.split('\n')
    if (args.pattern !== undefined && args.pattern !== null && args.pattern !== '') {
      const pattern = String(args.pattern).slice(0, 200)
      const hits = rows.map((r, i) => (r.includes(pattern) ? i : -1)).filter((i) => i >= 0)
      if (!hits.length) return { text: '(no line contains ' + JSON.stringify(pattern) + ')', selection: 'pattern' }
      const keep = new Set(); for (const i of hits.slice(0, config.patternMatches)) for (let k = Math.max(0, i - 2); k <= Math.min(rows.length - 1, i + 2); k += 1) keep.add(k)
      const out = []; let last = -2
      for (const k of [...keep].sort((a, b) => a - b)) { if (k > last + 1) out.push('…'); out.push((k + 1) + '| ' + rows[k]); last = k }
      return { text: out.join('\n') + (hits.length > config.patternMatches ? '\n(' + (hits.length - config.patternMatches) + ' further matching lines not shown)' : ''), selection: 'lines matching ' + JSON.stringify(pattern) + ' (output line numbers)' }
    }
    if (args.lines !== undefined && args.lines !== null && args.lines !== '') {
      const m = /^\s*(\d{1,7})\s*(?:-\s*(\d{1,7}))?\s*$/.exec(String(args.lines))
      if (!m) return { error: 'lines must be "N" or "N-M"' }
      const from = Number(m[1]); const to = m[2] ? Number(m[2]) : from
      if (from < 1 || to < from) return { error: 'lines must be "N" or "N-M" with 1 ≤ N ≤ M' }
      // for a read, the numbers are the file's own line numbers; otherwise lines of the output
      const numbered = page.kind === 'read' ? P.readLines(text) : null
      const picked = numbered ? numbered.filter((l) => l.number >= from && l.number <= to).map((l) => l.number + ': ' + l.text) : rows.slice(from - 1, to)
      return { text: picked.join('\n') || '(no such lines in this output)', selection: (numbered ? 'file lines ' : 'output lines ') + from + '-' + to }
    }
    return { text, selection: null }
  }

  /** Finding: which of this session's out-of-context pages contain an exact text. Ids and one line each; the content is a second call. */
  function find(state, session, pattern) {
    const absent = P.absentFrom(state.index, surfaceOf(session))
    const hits = []; let total = 0
    for (const page of [...state.index.pages.values()].sort((a, b) => b.seq - a.seq)) {
      if (page.kind === 'recall' || !absent(page)) continue
      const checked = verified(state, session, page)
      if (!checked.ok) continue
      const line = checked.text.split('\n').find((l) => l.includes(pattern))
      if (line === undefined) continue
      total += 1
      if (hits.length < config.findMatches) hits.push(page.id + ' ' + page.tool + ' ' + oneLine(page.file || page.command || page.files[0]).slice(-80) + (page.status === 'failed' ? ' [failed]' : '') + '\n    ' + line.trim().slice(0, 160))
    }
    const out = total ? '[continuum search] ' + total + ' earlier output(s) no longer in context contain ' + JSON.stringify(pattern) + ', newest first. Recall one by its page id.\n' + hits.join('\n') : '[continuum search] no earlier output that left context contains ' + JSON.stringify(pattern) + '.'
    metrics.searches += 1; metrics.recallTokens += P.tokensOf(out.length); state.overhead.recalls += 1; state.overhead.recallTokens += P.tokensOf(out.length)
    return out
  }

  /** The session's instructions in force, whole: what the record after a compaction only excerpts. */
  function instructions(state) {
    const view = safeView(state)
    const out = '[continuum brief · your instructions, verbatim. They are the work already under way, not a new assignment]\n' + R.instructionsInForce(state.index, view).map((i) => '## ' + i.label + '\n' + i.text).join('\n\n')
    metrics.recalls += 1; metrics.recallTokens += P.tokensOf(out.length); state.overhead.recalls += 1; state.overhead.recallTokens += P.tokensOf(out.length)
    return out.length > config.recallMaxChars ? out.slice(0, config.recallMaxChars) + '\n(cut)' : out
  }

  function recall(session, args = {}) {
    const state = stateFor(session)
    if (!state) { metrics.recallRefused += 1; return 'recall is not available in this session' }
    sync(state, session)
    if (args.page === 'brief') return instructions(state)
    if (args.page === undefined || args.page === null || args.page === '') {
      const pattern = String(args.pattern || '').slice(0, 200)
      if (pattern.length < 4) { metrics.recallRefused += 1; return 'recall needs a page id, or a "pattern" of at least 4 characters to search for' }
      return find(state, session, pattern)
    }
    const page = P.pageById(state.index, args.page)
    if (!page) { metrics.recallRefused += 1; return 'No page ' + String(args.page).slice(0, 20) + ' in this session. Only this session’s own earlier output can be recalled.' }
    const checked = verified(state, session, page)
    if (!checked.ok) { metrics.integrityFailures += 1; metrics.recallRefused += 1; log({ event: 'continuum-integrity-failure', taskId: state.binding.taskId, page: page.id, reason: checked.reason }); return 'Page ' + page.id + ' is not returned: ' + checked.reason + '.' }
    const chosen = select(page, checked.text, args)
    if (chosen.error) { metrics.recallRefused += 1; return chosen.error }
    let body = chosen.text; let rest = ''
    if (body.length > config.recallMaxChars) {
      const cut = body.lastIndexOf('\n', config.recallMaxChars)
      const kept = body.slice(0, cut > config.recallMaxChars / 2 ? cut : config.recallMaxChars)
      rest = '\n(' + (body.length - kept.length) + ' more characters not shown: call recall again with "lines" or "pattern")'
      body = kept
    }
    const out = '[continuum ' + page.id + ' · exact ' + (chosen.selection ? chosen.selection + ' of the ' : '') + 'earlier output of ' + page.tool + ' ' + oneLine(page.file || page.command || page.files[0]).slice(0, 160) + ' · ' + statusOf(state, session, page) + ']\n' + body + rest
    metrics.recalls += 1; metrics.recallTokens += P.tokensOf(out.length); state.overhead.recalls += 1; state.overhead.recallTokens += P.tokensOf(out.length)
    log({ event: 'continuum-recall', taskId: state.binding.taskId, page: page.id, selection: chosen.selection ? chosen.selection.split(' ')[0] : null, chars: out.length })
    return out
  }

  /** The fresh recall replies DSH's pruner must leave whole for now: the newest ones, for a few steps and up to a size. */
  function protectedResults(session) {
    const state = stateFor(session)
    if (!state) return null
    sync(state, session)
    const keep = new Set(); let room = config.protectRecallChars
    for (const page of [...state.index.pages.values()].filter((p) => p.kind === 'recall' && p.node === p.seq && state.index.step - p.step < config.protectRecallSteps).sort((a, b) => b.seq - a.seq)) {
      if (page.chars > room) continue
      const text = originalOf(session, page); if (text !== null) { keep.add(text); room -= page.chars }
    }
    return keep.size ? keep : null
  }

  // ── the journal keeps the digests of what left context ──
  function anchor(state, session, absent, compaction) {
    const view = safeView(state)
    if (!view) return
    const fresh = [...state.index.pages.values()].filter((p) => absent(p) && !state.anchored.has(p.id)).map((p) => [p.id, p.callId, p.digest, p.chars, p.views && p.views.length === 1 ? observedToken(state, p, p.views[0]) : null])
    for (let i = 0; i < fresh.length; i += config.anchorsPerRecord) {
      const pages = fresh.slice(i, i + config.anchorsPerRecord)
      try {
        records.anchor({ taskId: state.binding.taskId, attemptId: state.binding.attemptId, opKey: 'cn-anchor-' + sha(state.binding.sessionId + ':' + compaction + ':' + i).slice(0, 40), payload: { schema: ANCHOR_SCHEMA, sessionId: state.binding.sessionId, compaction, pages } })
        for (const [id, callId, digest, chars, token] of pages) state.anchored.set(id, { callId, digest, chars, token })
        metrics.anchored += pages.length
      } catch (error) { metrics.anchorFailures += 1; log({ event: 'continuum-anchor-failed', taskId: state.binding.taskId, error: String(error && (error.code || error.message)).slice(0, 160) }) }
    }
  }

  // ── B and C: recover what is pointed at, only as far as the workspace still agrees ──
  function evidenceFor(state, session, candidate, room) {
    const { page, file } = candidate
    const check = validate(state, session, page, file)
    if (check !== 'current' && check !== 'lines-current') { metrics.recoveryWithheld += 1; return null }
    const checked = verified(state, session, page)
    if (!checked.ok) { metrics.integrityFailures += 1; return null }
    let body = checked.text; let range = null
    const numbered = page.kind === 'read' && candidate.lines.length ? P.readLines(checked.text) : null
    if (numbered) {
      const from = Math.max(numbered[0].number, Math.min(...candidate.lines) - config.windowLines)
      const to = Math.min(numbered[numbered.length - 1].number, Math.max(...candidate.lines) + config.windowLines)
      if (from <= to && to - from + 1 < numbered.length) { body = numbered.filter((l) => l.number >= from && l.number <= to).map((l) => l.number + ': ' + l.text).join('\n'); range = [from, to] }
    }
    if (P.tokensOf(body.length) > room) return null
    const surface = surfaceOf(session)
    if ([...state.index.copies.values()].some((c) => c.of === page.seq && surface.has(c.node) && (c.from === null || (range && c.from <= range[0] && c.to >= range[1])))) return null
    const text = P.EVIDENCE_MARK + page.id + (range ? ' lines ' + range[0] + '-' + range[1] : '') + '] ' + candidate.reason + '. Exact earlier output of ' + page.tool + ' ' + file + '; ' + (check === 'current' ? 'the file is unchanged since.' : 'these lines are unchanged in the file now.') + '\n' + body
    return { text, page, tokens: P.tokensOf(text.length) }
  }

  /**
   * What to add before the next request. Appended only; computed after DSH's own compaction of this step. `incoming` are the messages DSH is
   * about to record for this step: Controller guidance among them is already in force (what it replaces is superseded, not restated).
   */
  function prepare(session, createUserMessage, incoming = []) {
    const state = stateFor(session)
    if (!state) return []
    sync(state, session)
    const surface = surfaceOf(session)
    const absent = P.absentFrom(state.index, surface)
    const arriving = incoming.filter((m) => m && m.source && m.source.kind === 'user').map((m) => ({ seq: null, text: P.textOf(m.content) }))
    const instructions = state.index.instructions.concat(arriving)
    // guidance is acted on once: as it arrives, not again when it appears in the log
    const news = state.index.fresh.instructions.filter((i) => !state.handled.has(sha(i.text))).concat(arriving)
    for (const i of news) state.handled.add(sha(i.text))
    const candidates = P.recoveryCandidates({ ...state.index, instructions, fresh: { ...state.index.fresh, instructions: news } }, absent, { toolOperations: config.toolRecovery, controller: config.controllerRecovery })
    const compaction = state.pendingCompaction
    state.pendingCompaction = null
    state.index.fresh = { pages: [], calls: [], instructions: [], compacted: null, pruned: 0 }
    const message = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: P.SOURCE_KIND, plugin: P.SOURCE_KIND } })
    const out = []
    if (compaction !== null) {
      anchor(state, session, absent, compaction)
      if (config.protect || config.checkpoint) {
        const userTexts = session.surface.nodes.map((seq) => session.eventAt(seq)).filter((e) => e.type === 'user/message').map((e) => P.textOf(e.data.content)).concat(arriving.map((i) => i.text))
        const view = safeView(state)
        const root = state.binding.workspaceRoot
        const built = R.afterCompaction({ index: { ...state.index, instructions }, view, absent, surfaceUserTexts: userTexts, outputOf: (page) => (messageAt(session, page.seq) || { content: [] }).content, compaction: state.index.compactions, previousCheckpoint: state.lastCheckpoint, protect: config.protect, withCheckpoint: config.checkpoint,
          // whether the workspace still holds what a view saw; and paths as the worker would name them
          fileState: (page, file) => { const check = validate(state, session, page, file); return check === 'changed' || P.sessionFreshness(state.index, page) === 'superseded' ? 'changed' : check === 'current' || check === 'lines-current' ? 'unchanged' : 'unknown' },
          short: (file) => { const f = String(file); return f.startsWith(root + path.sep) ? f.slice(root.length + 1) : f } })
        if (built) {
          const text = built.text
          out.push(message(text))
          if (built.checkpoint !== null) state.lastCheckpoint = built.checkpoint
          const tokens = P.tokensOf(text.length); metrics.records += 1; metrics.recordTokens += tokens; state.overhead.recordTokens += tokens
          metrics.constraintsRestored += built.parts.constraints; if (built.parts.checkpoint) metrics.checkpoints += 1
          log({ event: 'continuum-record', taskId: state.binding.taskId, compaction: state.index.compactions, constraints: built.parts.constraints, objective: built.parts.objective, guidance: built.parts.guidance, activeEvidence: built.parts.activeEvidence, checkpoint: built.parts.checkpoint, chars: text.length, tokens })
        }
      }
    }
    let room = config.recoveryTokensPerStep; let count = 0
    for (const candidate of candidates) {
      if (count >= config.recoveriesPerStep) break
      const found = evidenceFor(state, session, candidate, room)
      if (!found) continue
      out.push(message(found.text)); room -= found.tokens; count += 1
      metrics.recovered += 1; metrics.recoveredTokens += found.tokens; state.overhead.recoveredTokens += found.tokens
      log({ event: 'continuum-recovered', taskId: state.binding.taskId, page: found.page.id, reason: candidate.reason, tokens: found.tokens })
    }
    return out
  }

  /** After a tool ran: remember what the files it showed or wrote were at that moment. */
  function observe(session, exec, args) {
    const state = stateFor(session)
    if (!state || !exec) return
    const kind = P.kindOfTool(exec.name)
    if (!['read', 'mutate', 'command'].includes(kind)) return
    const parsed = typeof args === 'string' ? (() => { try { return JSON.parse(args) } catch { return {} } })() : args || {}
    const names = kind === 'command' ? P.filesNamed(parsed.command || '', 4) : [parsed.file_path || parsed.path].filter(Boolean)
    if (!names.length) return
    const tokens = {}
    for (const name of names) { const absolute = workspace.resolve(state.binding.workspaceRoot, name, kind === 'command' ? parsed.workdir : undefined); const t = absolute ? workspace.token(absolute) : null; tokens[name] = t; if (absolute) tokens[absolute] = t }
    state.observed.set(exec.callId, tokens)
  }

  /**
   * Null, or why a modification must wait for a current read. It applies once the session's view of the file cannot be relied on: some of it
   * left context, or the file differs from everything the session saw of it. A file the session never saw is left to DSH's own checks.
   */
  function editVerdict(session, name, rawArgs) {
    const state = stateFor(session)
    if (!state || !config.editGuard || !MUTATORS.has(String(name))) return null
    const args = typeof rawArgs === 'string' ? (() => { try { return JSON.parse(rawArgs) } catch { return {} } })() : rawArgs || {}
    if (name === 'str_replace_editor' && args.command === 'view') return null
    const target = workspace.resolve(state.binding.workspaceRoot, args.file_path || args.path)
    if (!target) return null
    const now = workspace.token(target)
    if (now === null || now === 'absent') return null
    sync(state, session)
    const mine = []
    for (const page of state.index.pages.values()) {
      if (page.status !== 'ok') continue
      for (const file of page.views || (page.kind === 'mutate' && page.file ? [page.file] : [])) if (absoluteOf(state, page, file) === target) mine.push({ page, file })
    }
    if (!mine.length) return null
    const surface = surfaceOf(session); const absent = P.absentFrom(state.index, surface)
    const checked = mine.map((m) => ({ ...m, check: validate(state, session, m.page, m.file) }))
    const lost = checked.some((m) => m.page.views && absent(m.page))
    const known = checked.some((m) => m.check === 'current' || m.check === 'lines-current')
    if (!lost && known) return null
    // what the model can still see of the file AS IT IS NOW: intact results and its own latest write
    const seen = checked.filter((m) => (m.check === 'current' || m.check === 'lines-current') && surface.has(m.page.seq))
    const visible = seen.map((m) => { const call = state.index.calls.get(m.page.callId) || { args: {} }; return (m.page.kind === 'mutate' ? [call.args.content, call.args.new_string].filter(Boolean).join('\n') : (originalOf(session, m.page) || '')) })
    for (const copy of state.index.copies.values()) if (surface.has(copy.node) && checked.some((m) => m.page.seq === copy.of && (m.check === 'current' || m.check === 'lines-current'))) visible.push(P.textOf((messageAt(session, copy.node) || { content: [] }).content))
    const old = args.old_string !== undefined ? args.old_string : args.old_str
    let satisfied
    if (typeof old === 'string' && old !== '') {
      const plain = visible.map((t) => t.split('\n').map((l) => l.replace(/^\d+: /, '')).join('\n'))
      satisfied = plain.some((t) => t.includes(old))
    } else {
      // an overwrite needs the whole file as it is now: a whole-file read, or the session's own latest write
      satisfied = seen.some((m) => m.check === 'current' && ((m.page.kind === 'read' && /\(End of file - total \d+ lines\)\n<\/content>$/.test(originalOf(session, m.page) || '') && (state.index.calls.get(m.page.callId) || { args: {} }).args.offset === undefined) || (m.page.kind === 'mutate' && m.page.tool === 'write')))
    }
    if (satisfied) return null
    const reason = 'continuum-current-read-required: ' + (lost ? 'your earlier view of this file is no longer in context' : 'this file has changed since you last saw it') + '. Read the current content of ' + String(args.file_path || args.path) + ' (the lines you will change), then make the change.'
    if (config.editGuard !== 'enforce') { metrics.editsWouldDeny += 1; return null }
    metrics.editsDenied += 1
    log({ event: 'continuum-edit-denied', taskId: state.binding.taskId, tool: String(name), lost })
    return reason
  }

  /** What Continuum added for this session since the last request was accounted (estimated tokens). */
  function takeOverhead(sessionId) {
    const state = sessions.get(sessionId)
    if (!state) return null
    const out = { ...state.overhead }
    state.overhead = { recordTokens: 0, recoveredTokens: 0, recallTokens: 0, recalls: 0 }
    return out
  }

  /** Wire into the DSH host. Only sessions the adapter bound are touched; every failure leaves the run as plain DSH. */
  function attach(ctx, { createUserMessage }) {
    if (typeof createUserMessage !== 'function') throw new Error('continuum: createUserMessage is required')
    const disposers = []
    const guard = (label, fallback, fn) => { try { return fn() } catch (error) { metrics.errors += 1; log({ event: 'continuum-failed', at: label, error: String(error && error.message).slice(0, 200) }); return fallback } }
    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      // after the rest of the chain, so DSH's compaction of this step has happened; a rejected step gets nothing
      const decision = await next()
      const session = payload && payload.agent && payload.agent.session
      if (!decision || decision.kind !== 'enter' || !stateFor(session)) return decision
      const added = guard('prepare', [], () => prepare(session, createUserMessage, decision.messages))
      return added.length ? { ...decision, messages: [...decision.messages, ...added] } : decision
    }, { prepend: true }))
    disposers.push(ctx.on('tools/post-execute', async (exec, result, next) => {
      const session = exec && exec.agent && exec.agent.session
      if (stateFor(session)) guard('observe', null, () => observe(session, exec, exec.args !== undefined ? exec.args : exec.arguments))
      return next()
    }, { prepend: true }))
    disposers.push(ctx.on(RECALL_EVENT, (request, next) => (request && stateFor(request.session) ? guard('recall', 'recall failed; nothing was returned', () => recall(request.session, request.args)) : next()), { global: true }))
    disposers.push(ctx.on(PROTECT_EVENT, (session, next) => { const keep = stateFor(session) ? guard('protect', null, () => protectedResults(session)) : null; if (keep) metrics.prunerProtected += keep.size; return keep || next() }, { global: true }))
    return () => { for (const d of disposers) { try { d() } catch { /* already disposed */ } } }
  }

  return Object.freeze({ bind, unbind, attach, prepare, recall, observe, editVerdict, protectedResults, takeOverhead, isBound: (id) => sessions.has(id), config, metrics: () => ({ ...metrics }) })
}

module.exports = { createNovaContinuum, fileWorkspace, DEFAULTS, ANCHOR_KIND, ANCHOR_SCHEMA, RECALL_EVENT, PROTECT_EVENT }

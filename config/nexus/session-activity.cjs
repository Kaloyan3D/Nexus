'use strict'

/**
 * nexus/session-activity — READ-ONLY projection of DSH session records into Nexus execution activity.
 *
 * What it is: a supplementary, OBSERVATIONAL view of what a worker's DSH session recorded (tool invocations and results, file operations, shell outcomes,
 * model responses, turn/step boundaries, a workspace-changes marker). The Controller's hash-chained journal and feature ledger stay the ONLY authority for
 * lifecycle and acceptance; nothing here decides, changes or repairs anything, and reading it never starts, resumes or settles a task.
 *
 * Provenance. Every activity event carries `trust: 'dsh-session-record'`: DSH writes its session log, which is NOT hash-chained and NOT tamper-evident. The
 * dashboard must never give it the assurance of a Controller record. Each session also carries its durable execution origin (session-origin.cjs):
 * scripted test double vs provider vs unclassified, with usage marked synthetic / measured / unknown.
 *
 * Ownership (nothing is read unless it is provably the task's own):
 *   1. session ids come ONLY from the task's hash-chained journal (`agent-session` effect intents), never from a request;
 *   2. the id must equal the deterministic derivation the Controller used (`nova_` + sha256(task:attempt[:node:n])[0:32]) — a journal entry that does not
 *      re-derive is `unverified` and not read; one session id claimed by two tasks is `ambiguous-ownership` and not read;
 *   3. the DSH session header's working directory must resolve (symlinks resolved) to the task workspace or to the isolated worker root the journal recorded;
 *   4. the task workspace must still be authorized by the host's workspace registry.
 * Sessions are opened ONLY through DSH's supported persistence READ handle (`open(id,'read')`, `read(offset,length)`, `stat(id)`): no session file is ever
 * opened by path, and a caller cannot name a session.
 *
 * What is NEVER exposed: raw tool arguments, command text, file contents or diffs, tool output text, stdout/stderr, environment variables, model reasoning or
 * assistant text, user prompts. Only structure: tool name/class, call id, turn/step, workspace-relative path, operation, byte/line counts, exit status/flags.
 * A file operation appears ONLY when a recorded `tool/call` or `tool/result` says so; nothing is inferred from natural-language assistant text.
 * Unreadable, partial or missing records become explicit `status`/gap entries, never invented activity.
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const origins = require('./session-origin.cjs')

const SCHEMA = 'nexus.session-activity/1'
const TRUST = 'dsh-session-record'
const INTEGRITY = 'DSH session record: written by DSH, not hash-chained, not tamper-evident'
const SESSION_ID = origins.SESSION_ID
// DSH call ids can be provider-composed (`call_<hex>|fc_<hex>`): the pipe is part of the recorded identity
const CALL_ID = /^[A-Za-z0-9_.:|-]{1,160}$/
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/
const WORD = /^[A-Za-z0-9_.:-]{1,48}$/
const DEFAULT_PAGE = 200
const MAX_LIMIT = 1000
const DEFAULT_LIMIT = 300
const MAX_ARGUMENT_BYTES = 2 * 1024 * 1024
const MAX_RESULT_FILES = 20
const PATH_KEYS = Object.freeze(['file_path', 'path', 'filePath', 'file', 'target_file', 'notebook_path'])
const TOOL_CLASS = Object.freeze({
  read: 'file-read', view: 'file-read', cat: 'file-read',
  write: 'file-write', edit: 'file-write', apply_patch: 'file-write', str_replace: 'file-write', str_replace_editor: 'file-write', multiedit: 'file-write',
  bash: 'shell', pwsh: 'shell', shell: 'shell', powershell: 'shell',
  grep: 'search', glob: 'search', find: 'search', ls: 'search', list: 'search',
})
const SEEN_TYPES = new Set(['tool/call', 'tool/result', 'assistant/message', 'model/selection', 'turn/start', 'turn/end', 'step/start', 'step/end', 'workspace/changes', 'job/registered', 'job/settled'])

const clean = (value, max = 160) => String(value === undefined || value === null ? '' : value).replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, '').slice(0, max)
const word = (value) => (typeof value === 'string' && WORD.test(value) ? value : null)
const isoOf = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null)
const intOrNull = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e12 ? v : null)
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const lineCount = (s) => (typeof s === 'string' && s.length ? s.split('\n').length : 0)

const inside = (candidate, root) => { const rel = path.relative(root, candidate); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)) }

/**
 * A path as the record names it -> { path: workspace-relative | null, status }. Lexical containment first; when the entry exists, its real path (symlinks
 * resolved) must be inside the SAME roots, so a link pointing out of the workspace is reported as outside, never displayed as a workspace file.
 * `roots` are already real paths; `realpath` is injectable (tests) and may throw (the file does not exist (any more): the lexical verdict stands).
 */
function safePath(raw, roots, realpath) {
  if (typeof raw !== 'string' || !raw.length) return { path: null, status: 'absent' }
  if (raw.length > 1024 || /\u0000/.test(raw)) return { path: null, status: 'invalid' }
  if (!roots.length) return { path: null, status: 'invalid' }
  const primary = roots[0]
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(primary, raw)
  const root = roots.find((r) => inside(absolute, r))
  if (!root) return { path: null, status: 'outside-workspace' }
  let real = null
  try { real = realpath(absolute) } catch { real = null }
  if (real !== null && !roots.some((r) => inside(real, r))) return { path: null, status: 'outside-workspace' }
  const rel = path.relative(root, absolute) || '.'
  return { path: clean(rel.split(path.sep).join('/'), 300), status: 'workspace-relative', root: root === primary ? 'task' : 'worker' }
}

const parseArguments = (raw) => {
  if (isPlain(raw)) return raw
  if (typeof raw !== 'string' || raw.length > MAX_ARGUMENT_BYTES) return null
  try { const v = JSON.parse(raw); return isPlain(v) ? v : null } catch { return null }
}
const textOf = (message) => (message && Array.isArray(message.content) ? message.content : []).filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text)

/** One DSH session event -> at most one activity event (or null). Pure. */
function projectEvent(ev, ctx) {
  const { sessionId, roots, realpath, calls } = ctx
  const data = isPlain(ev.data) ? ev.data : {}
  const base = { id: 'session:' + sessionId + '#' + ev.seq, source: 'session:' + sessionId, seq: ev.seq, at: isoOf(ev.time), trust: TRUST, lane: 'nexus', technical: false, severity: 'info', sessionId, turn: intOrNull(data.turn), step: intOrNull(data.step) }
  switch (ev.type) {
    case 'tool/call': {
      const tool = typeof data.name === 'string' && TOOL_NAME.test(data.name) ? data.name : null
      const callId = typeof data.callId === 'string' && CALL_ID.test(data.callId) ? data.callId : null
      const klass = tool ? (TOOL_CLASS[tool.toLowerCase()] || 'other') : 'other'
      const internal = Boolean(tool && /^muse_/.test(tool))   // Muse's own bookkeeping tools (e.g. reasoning-state updates): recorded, never shown by default, arguments never shown
      const args = parseArguments(data.arguments)
      const argKeys = args ? Object.keys(args).filter((k) => WORD.test(k)).slice(0, 16) : []
      let target = null; let shell = null
      if (args) {
        const key = PATH_KEYS.find((k) => typeof args[k] === 'string')
        if (key) target = safePath(args[key], roots, realpath)
        if (klass === 'shell' && typeof args.command === 'string') shell = { commandChars: args.command.length, commandDigest: sha256(args.command).slice(0, 16), workdir: typeof args.workdir === 'string' ? safePath(args.workdir, roots, realpath) : null, note: 'The command is recorded by digest and length only; its text is never shown.' }
      }
      if (callId && tool) calls.set(callId, { tool, klass, internal })
      return { ...base, kind: 'tool-call', tool, toolClass: klass, callId, technical: internal, internalTool: internal, title: (tool || 'unrecognized tool') + (target && target.path ? ' ' + target.path : target && target.status === 'outside-workspace' ? ' (outside the workspace)' : ''), detail: { argumentKeys: argKeys, argumentBytes: typeof data.arguments === 'string' ? data.arguments.length : null, target, shell } }
    }
    case 'tool/result': {
      const message = isPlain(data.message) ? data.message : {}
      const meta = isPlain(data.meta) ? data.meta : null
      const callId = typeof message.toolCallId === 'string' && CALL_ID.test(message.toolCallId) ? message.toolCallId : (message.source && typeof message.source.callId === 'string' && CALL_ID.test(message.source.callId) ? message.source.callId : null)
      const known = callId ? calls.get(callId) : null
      const isError = message.isError === true
      const outputChars = textOf(message).reduce((n, t) => n + t.length, 0)
      const detail = { operation: meta && word(meta.operation), outputChars, target: null, files: null, read: null, shell: null, failure: isPlain(data.error) ? { name: word(data.error.name), code: word(data.error.code) } : null }
      let klass = known ? known.klass : null
      if (meta && Array.isArray(meta.diffs)) {
        klass = klass || 'file-write'
        const files = meta.diffs.filter(isPlain).slice(0, MAX_RESULT_FILES).map((d) => ({ ...safePath(d.path, roots, realpath), oldChars: typeof d.oldText === 'string' ? d.oldText.length : null, newChars: typeof d.newText === 'string' ? d.newText.length : null, oldLines: lineCount(d.oldText), newLines: lineCount(d.newText) }))
        detail.files = { entries: files, total: meta.diffs.length, truncated: meta.diffs.length > MAX_RESULT_FILES }
      }
      if (meta && typeof meta.path === 'string') detail.target = safePath(meta.path, roots, realpath)
      if (meta && Array.isArray(meta.lines) && Number.isInteger(meta.totalLines) && Number.isInteger(meta.offset)) { klass = klass || 'file-read'; detail.read = { offset: meta.offset, lineCount: meta.lines.length, totalLines: meta.totalLines } }
      if (klass === 'shell' || (!klass && meta && typeof meta.cwd === 'string' && Object.keys(meta).length === 1)) {
        // A shell result carries no structured exit status (only `meta.cwd`): the tool's output TEXT is never parsed for one, because a command can print any text, including a
        // line that looks like DSH's own marker (a real worker printed `[exit code: 1]` itself while the shell's exit status was 0). The exit status comes ONLY from DSH's job
        // record (`job/settled`), joined by the recorded call id.
        klass = 'shell'
        detail.shell = { cwd: meta && typeof meta.cwd === 'string' ? safePath(meta.cwd, roots, realpath) : null, exitCode: null, timedOut: null, signal: null, basis: 'the exit status is taken from DSH\u2019s job record only; the result carries the error flag alone' }
      }
      const what = detail.operation || (klass === 'shell' ? 'command' : klass === 'file-read' ? 'read' : klass === 'file-write' ? 'file change' : 'result')
      const failed = isError
      const sev = failed ? 'error' : 'ok'
      const path0 = (detail.files && detail.files.entries[0] && detail.files.entries[0].path) || (detail.target && detail.target.path) || null
      return { ...base, kind: 'tool-result', tool: known ? known.tool : null, toolClass: klass || 'other', callId, technical: Boolean(known && known.internal), severity: sev, isError, failed, title: (known ? known.tool + ' ' : '') + (failed ? 'failed' : 'completed') + (what && !known ? ' (' + what + ')' : '') + (path0 ? ' — ' + path0 : ''), detail }
    }
    case 'assistant/message': {
      const message = isPlain(data.message) ? data.message : {}
      const content = Array.isArray(message.content) ? message.content : []
      const source = isPlain(message.source) ? message.source : {}
      const usage = isPlain(data.usage) ? data.usage : null
      return { ...base, kind: 'model-response', technical: true, title: 'Model response' + (content.filter((b) => b && b.type === 'tool-call').length ? ' requesting ' + content.filter((b) => b && b.type === 'tool-call').length + ' tool call(s)' : ''), detail: { provider: word(source.provider), model: word(source.model), sourceKind: word(source.kind), toolCallCount: content.filter((b) => b && b.type === 'tool-call').length, hasText: content.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0), usage: usage ? { inputTokens: intOrNull(usage.inputTokens), outputTokens: intOrNull(usage.outputTokens), reasoningTokens: intOrNull(usage.reasoningTokens), cacheReadTokens: intOrNull(usage.cacheReadTokens) } : null } }
    }
    case 'model/selection': return { ...base, kind: 'model-selection', technical: true, title: 'Model route selected: ' + (word(data.provider) || '?') + '/' + (word(data.model) || '?'), detail: { provider: word(data.provider), model: word(data.model), reasoningEffort: word(data.reasoningEffort) } }
    case 'turn/start': return { ...base, kind: 'turn-start', technical: true, title: 'Turn ' + (intOrNull(data.turn) === null ? '?' : data.turn) + ' started', detail: {} }
    case 'turn/end': { const reason = isPlain(data.reason) ? word(data.reason.kind) : null; const failed = reason !== null && !/^(completed|end|done|stop)$/i.test(reason); return { ...base, kind: 'turn-end', technical: false, severity: failed ? 'error' : 'ok', title: 'Turn ' + (intOrNull(data.turn) === null ? '?' : data.turn) + ' ended: ' + (reason || 'unknown'), detail: { reason } } }
    case 'step/start': return { ...base, kind: 'step-start', technical: true, title: 'Step ' + (intOrNull(data.step) === null ? '?' : data.step) + ' started', detail: {} }
    case 'step/end': return { ...base, kind: 'step-end', technical: true, title: 'Step ' + (intOrNull(data.step) === null ? '?' : data.step) + ' ended', detail: {} }
    case 'job/registered': case 'job/settled': {
      // The structured record DSH keeps of a shell command's process: the exit status DSH itself observed. The job `label` IS the command text and `detail` is free text: neither is
      // shown; only the two fixed forms of `detail` are parsed (`exit code: N`, `signal: NAME`).
      const settled = ev.type === 'job/settled'
      const callId = isPlain(data.toolCall) && typeof data.toolCall.callId === 'string' && CALL_ID.test(data.toolCall.callId) ? data.toolCall.callId : null
      const det = typeof data.detail === 'string' ? data.detail : ''
      const em = /^exit code: (-?\d{1,4})(?:\b|$)/.exec(det); const sm = /signal: ([A-Z0-9]{1,16})/.exec(det)
      const status = word(data.status); const exitCode = em ? Number(em[1]) : null; const signal = sm ? sm[1] : null
      const failed = settled && ((status !== null && status !== 'completed') || (exitCode !== null && exitCode !== 0) || signal !== null)
      const durationMs = settled && Number.isFinite(data.finishedAt) && Number.isFinite(data.startedAt) ? Math.max(0, data.finishedAt - data.startedAt) : null
      return { ...base, kind: settled ? 'shell-job-settled' : 'shell-job-registered', technical: true, severity: settled ? (failed ? 'error' : 'ok') : 'info', failed, callId, toolClass: 'shell', title: settled ? 'Shell job ' + (status || 'ended') + (exitCode !== null ? ' (exit ' + exitCode + ')' : signal ? ' (' + signal + ')' : '') : 'Shell job started', detail: { jobId: word(data.jobId), jobKind: word(data.kind), status, cause: word(data.cause), producerReported: data.producerReported === true, exitCode, signal, durationMs, endedByHost: /nova-simple: command exceeded its timeout/.test(det), basis: 'DSH job record (written by DSH; not authenticated)' } }
    }
    case 'workspace/changes': return { ...base, kind: 'workspace-changes-marker', technical: true, title: 'DSH marked workspace changes for turn ' + (intOrNull(data.turn) === null ? '?' : data.turn), detail: { note: 'A marker only: DSH keeps the changed-file summary outside the durable record.' } }
    default: return null
  }
}

/**
 * Project a contiguous slice of a DSH session log. `startSeq` is the seq the slice must begin at (the read offset): a jump forward is a recorded GAP, a
 * seq at or below one already seen is a duplicate / out-of-order record and is dropped (counted), never re-ordered into the story.
 */
function projectSlice(events, { sessionId, roots, realpath, calls, startSeq = 0 }) {
  const out = []; const gaps = []; const skipped = {}
  let expected = startSeq; let last = startSeq - 1; let duplicates = 0; let malformed = 0
  const seen = new Set()
  for (const ev of Array.isArray(events) ? events : []) {
    if (!isPlain(ev) || !Number.isInteger(ev.seq) || ev.seq < 0 || typeof ev.type !== 'string') { malformed += 1; continue }
    if (ev.seq < expected || seen.has(ev.seq)) { duplicates += 1; continue }
    seen.add(ev.seq)
    if (ev.seq > expected) {
      gaps.push({ fromSeq: expected, toSeq: ev.seq - 1 })
      out.push({ id: 'session:' + sessionId + '#gap:' + expected + '-' + (ev.seq - 1), source: 'session:' + sessionId, seq: expected, at: null, trust: TRUST, lane: 'nexus', technical: false, severity: 'warn', sessionId, turn: null, step: null, kind: 'gap', title: 'Records ' + expected + '–' + (ev.seq - 1) + ' are missing from the session record', detail: { fromSeq: expected, toSeq: ev.seq - 1, note: 'These events are absent from the record; nothing is shown in their place.' } })
    }
    expected = ev.seq + 1; last = ev.seq
    const projected = projectEvent(ev, { sessionId, roots, realpath, calls })
    if (projected) out.push(projected); else if (!SEEN_TYPES.has(ev.type)) skipped[clean(ev.type, 48)] = (skipped[clean(ev.type, 48)] || 0) + 1
  }
  return { events: out, gaps, skipped, lastSeq: last, duplicates, malformed }
}

// ── ownership links (from the hash-chained journals only) ──

const deriveSessionId = (taskId, attemptId, nodeId, n) => 'nova_' + sha256(nodeId === undefined ? taskId + ':' + attemptId : taskId + ':' + attemptId + ':' + nodeId + ':' + n).slice(0, 32)

/**
 * The sessions a feature/task owns, from validated journals { taskId: { ok, records } }. A link is `verified` only when its id re-derives from the
 * journal's own task and attempt (and node) identities. `conflict` marks an id claimed by two tasks. Pure.
 */
function linksFromJournals(journals) {
  const links = new Map()
  const claims = new Map()   // sessionId -> Set<taskId>
  for (const [taskId, j] of Object.entries(journals || {})) {
    if (!j || !j.ok) continue
    const created = j.records.find((r) => r.type === 'task_created') || {}
    const workspaceRoot = created.workspace && typeof created.workspace.root === 'string' ? created.workspace.root : null
    const outcomes = new Map(j.records.filter((r) => r.type === 'effect_outcome').map((r) => [r.opId, r]))
    for (const r of j.records) {
      if (r.type !== 'effect_intent' || r.kind !== 'agent-session') continue
      const p = r.params || {}
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : null
      if (!sessionId || !SESSION_ID.test(sessionId)) continue
      const parallel = p.executorKind === 'nova-parallel'
      const derived = parallel ? deriveSessionId(taskId, r.attemptId, p.nodeId, p.nodeAttempt) : deriveSessionId(taskId, r.attemptId)
      const outcome = outcomes.get(r.opId)
      const worker = parallel ? { id: clean(p.nodeId, 48) || 'worker', label: 'Worker ' + (clean(p.nodeId, 48) || '?') + (p.workerRole ? ' (' + clean(p.workerRole, 32) + ')' : ''), role: clean(p.workerRole, 32) || null, nodeId: clean(p.nodeId, 48) || null, nodeAttempt: intOrNull(p.nodeAttempt), isolated: true }
        : { id: p.executorKind === 'nova-complex' ? 'complex-worker' : 'engineer', label: p.executorKind === 'nova-complex' ? 'Complex worker' : 'Engineer', role: 'engineer', nodeId: null, nodeAttempt: null, isolated: false }
      // An isolated Parallel worker runs ONLY in its own directory (the journal's `workspaceRoot`): that is where its session must be, and the root its paths are shown relative to.
      // The task workspace stays a display root (the integrated result is published there). Everyone else runs in the task workspace.
      const workerRoot = parallel && typeof p.workspaceRoot === 'string' ? p.workspaceRoot : null
      const roots = (workerRoot ? [workerRoot, workspaceRoot] : [workspaceRoot]).filter(Boolean)
      const cwdRoots = (workerRoot ? [workerRoot] : [workspaceRoot]).filter(Boolean)
      if (!claims.has(sessionId)) claims.set(sessionId, new Set())
      claims.get(sessionId).add(taskId)
      if (links.has(sessionId)) continue
      links.set(sessionId, { sessionId, taskId, attemptId: r.attemptId, opId: r.opId, stage: 'task:' + taskId, worker, executorKind: clean(p.executorKind, 32) || null, route: typeof p.route === 'string' ? clean(p.route, 120) : null, principalId: created.principalId || null, workspaceId: created.workspace && created.workspace.id || null, workspaceRoot, roots, cwdRoots, startedAt: r.at || null, outcome: outcome ? outcome.outcome : null, finishedAt: outcome ? outcome.at : null, verified: derived === sessionId, conflict: false })
    }
  }
  for (const link of links.values()) link.conflict = claims.get(link.sessionId).size > 1
  return [...links.values()].sort((a, b) => (a.startedAt || '') < (b.startedAt || '') ? -1 : (a.startedAt || '') > (b.startedAt || '') ? 1 : a.sessionId < b.sessionId ? -1 : 1)
}

/**
 * The Controller's OWN hash-chained record of the shell commands a worker ran (nova-simple `shell-command` effects): outcome, timeout and whether the Controller ended
 * the command, joined to a DSH `tool-call` by the recorded call id. The exit CODE is not in it (Nova settles success/failed/uncertain); only a recorded timeout or an
 * error flag is. A call id seen twice is ambiguous and not joined. Pure.
 */
function shellEffectsFromJournals(journals) {
  const byCall = new Map(); const dup = new Set()
  for (const [taskId, j] of Object.entries(journals || {})) {
    if (!j || !j.ok) continue
    const outcomes = new Map(j.records.filter((r) => r.type === 'effect_outcome').map((r) => [r.opId, r]))
    for (const r of j.records) {
      if (r.type !== 'effect_intent' || r.kind !== 'shell-command' || !r.params || typeof r.params.callId !== 'string') continue
      if (byCall.has(r.params.callId)) { dup.add(r.params.callId); continue }
      const o = outcomes.get(r.opId); const res = o && o.result || {}
      byCall.set(r.params.callId, { callId: r.params.callId, taskId, outcome: o ? o.outcome : 'unsettled', isError: res.isError === true, timedOut: res.timedOut === true ? true : null, terminatedByController: res.terminatedByController === true ? true : null, source: 'journal:' + taskId + '#' + (o ? o.seq : r.seq), trust: 'controller-journal-hash-chained' })
    }
  }
  for (const id of dup) byCall.delete(id)
  return byCall
}

// ── the reader ──

const ERROR_STATUS = (error) => {
  const name = clean(error && error.name, 64); const message = String(error && error.message || '')
  if (/not found|ENOENT|no such session|does not exist/i.test(message) || /NotFound/.test(name)) return { status: 'not-recorded', reason: 'the session has no stored record (yet)' }
  if (/Corruption|FormatUnsupported|migration|refus|protected first surface|producer-owned/i.test(name + ' ' + message)) return { status: 'unreadable', reason: 'DSH refused the stored record (' + (name || 'format') + ')' }
  return { status: 'unreadable', reason: 'the session record could not be read (' + (name || 'error') + ')' }
}

/**
 * @param {object} ports
 * @param {() => object|undefined} ports.persistence   the DSH sessionPersistence service
 * @param {(workspaceRoot: string) => Promise<boolean>} [ports.authorizeWorkspace]
 * @param {string} ports.dataRoot                      for the origin records (read only)
 * @param {(p: string) => string} [ports.realpath]
 */
function createSessionActivityReader(ports) {
  const realpath = typeof ports.realpath === 'function' ? ports.realpath : (p) => fs.realpathSync(p)
  const pageSize = Number.isInteger(ports.pageSize) && ports.pageSize > 0 ? ports.pageSize : DEFAULT_PAGE
  const metrics = { requests: 0, stats: 0, handlesOpened: 0, eventsRead: 0, sessionsSkippedUnchanged: 0 }
  const callCache = new Map()   // sessionId -> Map<callId, {tool, klass}> (bounded; only names, never content)

  const callsOf = (sessionId) => {
    if (!callCache.has(sessionId)) { callCache.set(sessionId, new Map()); if (callCache.size > 64) callCache.delete(callCache.keys().next().value) }
    const m = callCache.get(sessionId); if (m.size > 4000) m.clear(); return m
  }
  // A root that no longer exists (an integrated Parallel worker's directory is removed after the publish) is compared by its lexical absolute path: nothing on disk can then be
  // confused with it, and if something reappears at that path its real location must still match.
  const realOf = (r) => { try { return realpath(r) } catch { return path.resolve(r) } }
  const realRoots = (list) => { const out = []; for (const r of list) { if (typeof r !== 'string' || !path.isAbsolute(r)) continue; const rp = realOf(r); if (!out.includes(rp)) out.push(rp) } return out }

  async function readSession(link, after, budget) {
    const origin = origins.describe(origins.readOrigin(ports.dataRoot, link.sessionId))
    const summary = { sessionId: link.sessionId, taskId: link.taskId, attemptId: link.attemptId, stage: link.stage, worker: link.worker, executorKind: link.executorKind, route: link.route, principalId: undefined, startedAt: link.startedAt, finishedAt: link.finishedAt, controllerOutcome: link.outcome, origin, status: 'ok', reason: null, eventCount: null, nextSeq: after, integrity: INTEGRITY }
    const out = { summary, events: [], truncated: false }
    if (link.conflict) { summary.status = 'ambiguous-ownership'; summary.reason = 'more than one task claims this session id; nothing is read'; return out }
    if (!link.verified) { summary.status = 'unverified-link'; summary.reason = 'the session id does not re-derive from the task and attempt identities in the journal; nothing is read'; return out }
    const persistence = typeof ports.persistence === 'function' ? ports.persistence() : undefined
    if (!persistence || typeof persistence.stat !== 'function' || typeof persistence.open !== 'function') { summary.status = 'unavailable'; summary.reason = 'DSH session persistence is not available on this host'; return out }
    const roots = realRoots(link.roots); const cwdRoots = realRoots(link.cwdRoots || link.roots)
    if (!roots.length || !cwdRoots.length) { summary.status = 'workspace-mismatch'; summary.reason = 'the task workspace is not available; nothing is read'; return out }
    if (typeof ports.authorizeWorkspace === 'function') { let allowed = false; try { allowed = Boolean(await ports.authorizeWorkspace(link.workspaceRoot || link.roots[0])) } catch { allowed = false }; if (!allowed) { summary.status = 'workspace-not-authorized'; summary.reason = 'the host no longer authorizes the task workspace; nothing is read'; return out } }
    metrics.stats += 1
    let snap
    try { snap = await persistence.stat(link.sessionId) } catch (error) { const s = ERROR_STATUS(error); summary.status = s.status; summary.reason = s.reason; return out }
    if (!snap) { summary.status = 'not-recorded'; summary.reason = 'DSH has no stored record for this session yet'; return out }
    const header = snap.header && isPlain(snap.header) ? snap.header : null
    const cwdReal = header && typeof header.cwd === 'string' && path.isAbsolute(header.cwd) ? realOf(header.cwd) : null
    if (!cwdReal || !cwdRoots.some((r) => inside(cwdReal, r))) { summary.status = 'workspace-mismatch'; summary.reason = 'the session runs outside the workspace the journal recorded for it; nothing is read'; return out }
    const count = Number.isInteger(snap.eventCount) && snap.eventCount >= 0 ? snap.eventCount : null
    summary.eventCount = count
    const start = after + 1
    if (count !== null && count <= start) { metrics.sessionsSkippedUnchanged += 1; return out }   // nothing newer than the client's cursor: the log is not even opened
    if (budget.left <= 0) { out.truncated = true; return out }
    let handle
    try { handle = await persistence.open(link.sessionId, 'read'); metrics.handlesOpened += 1 } catch (error) { const s = ERROR_STATUS(error); summary.status = s.status; summary.reason = s.reason; return out }
    try {
      let offset = start; const calls = callsOf(link.sessionId)
      for (;;) {
        const want = Math.min(pageSize, budget.left); if (want <= 0) { out.truncated = true; break }
        let result
        try { result = await handle.read(offset, want) } catch (error) { const s = ERROR_STATUS(error); summary.status = s.status; summary.reason = s.reason; break }
        const slice = Array.isArray(result) ? result : (result && Array.isArray(result.events) ? result.events : null)
        if (!slice) { summary.status = 'unreadable'; summary.reason = 'DSH returned no event list'; break }
        if (!slice.length) break
        metrics.eventsRead += slice.length
        const p = projectSlice(slice, { sessionId: link.sessionId, roots, realpath, calls, startSeq: offset })
        out.events.push(...p.events)
        if (p.malformed) { summary.status = 'degraded'; summary.reason = p.malformed + ' record(s) in the session were malformed and are not shown' }
        if (p.duplicates) summary.anomalies = { ...(summary.anomalies || {}), duplicateOrOutOfOrder: (summary.anomalies && summary.anomalies.duplicateOrOutOfOrder || 0) + p.duplicates }
        if (Object.keys(p.skipped).length) summary.otherEventTypes = { ...(summary.otherEventTypes || {}), ...p.skipped }
        if (p.lastSeq >= offset) { summary.nextSeq = p.lastSeq; budget.left -= (p.lastSeq - offset + 1); offset = p.lastSeq + 1 } else break
        if (slice.length < want) break
        if (count !== null && offset >= count) break
      }
      if (summary.status === 'ok' && out.truncated === false && budget.left <= 0 && (count === null || offset < count)) out.truncated = true
      if (count !== null && summary.nextSeq + 1 < count && !out.truncated && summary.status === 'ok') summary.reason = 'The record lags the stored count by ' + (count - summary.nextSeq - 1) + ' event(s)'
    } finally { try { await handle.close() } catch { /* a read handle holds nothing */ } }
    return out
  }

  /** @param links the verified-ownership links of one subject; @param opts { after: { 'session:<id>': seq }, limit } */
  async function read(links, opts = {}) {
    metrics.requests += 1
    const limit = Math.max(1, Math.min(MAX_LIMIT, Number.isInteger(opts.limit) ? opts.limit : DEFAULT_LIMIT))
    const after = isPlain(opts.after) ? opts.after : {}
    const budget = { left: limit }
    const sessions = []; const events = []; let truncated = false
    for (const link of links) {
      const cursor = after['session:' + link.sessionId]
      const r = await readSession(link, Number.isInteger(cursor) && cursor >= -1 ? cursor : -1, budget)
      sessions.push(r.summary); events.push(...r.events); truncated = truncated || r.truncated
    }
    const cursor = {}; for (const s of sessions) cursor['session:' + s.sessionId] = s.nextSeq
    return { schema: SCHEMA, trust: TRUST, integrity: INTEGRITY, sessions, events, cursor, truncated, limit }
  }

  return Object.freeze({ read, metrics: () => ({ ...metrics }) })
}

module.exports = { SCHEMA, TRUST, INTEGRITY, DEFAULT_LIMIT, MAX_LIMIT, projectEvent, projectSlice, safePath, linksFromJournals, shellEffectsFromJournals, deriveSessionId, createSessionActivityReader, }

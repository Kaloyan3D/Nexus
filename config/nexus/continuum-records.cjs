'use strict'
/**
 * Nexus Continuum V3.1: what a Nova worker is told after DSH compacted its context, so that it CONTINUES instead of starting again.
 * Three kinds of memory, from authoritative records only (the Controller's own instructions to this session, the task journal and the
 * session's recorded tool operations); nothing is summarised by a model:
 *   task memory       the constraints that apply, restored only where DSH's compaction removed them, and the current Controller guidance;
 *   evidence memory   what earlier output exists and can be recalled exactly;
 *   execution memory  what has already been done: files read and whether they changed since, files changed, commands run and how they
 *                     ended, recorded stages and verdicts. An operation that happened is never stated as work that is finished.
 * DSH's own summary stays the account of progress: the record adds to it and never outranks it. Pure.
 */
const { sessionFreshness, textOf } = require('./continuum-pages.cjs')

const LIMITS = Object.freeze({ constraintChars: 2200, guidanceChars: 6000, objectiveChars: 300, progressChars: 3600, failureTail: 700, filesPerLine: 120, commands: 8, todos: 10, evidenceRefs: 5, decisions: 3 })
const clip = (value, n) => { const s = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const latestEvidence = (view, kind) => (view && view.evidence ? view.evidence.filter((e) => e.trusted === true && e.kind === kind && e.attemptId === view.currentAttemptId) : [])

/**
 * The instructions currently in force for this session, with their authority. The first is the brief the Controller started the session
 * with; of later ones only the newest is current, earlier guidance is superseded and never restated.
 */
function instructionsInForce(index, view) {
  const out = []
  const brief = index.instructions[0]
  const objective = view && view.request && typeof view.request.prompt === 'string' ? view.request.prompt : ''
  if (objective && (!brief || !brief.text.includes(objective))) out.push({ key: 'objective', label: 'Task objective and constraints, as submitted (task journal)', text: objective })
  if (brief) out.push({ key: 'brief', label: 'Your instructions from the Nova Controller for this session', text: brief.text })
  if (index.instructions.length > 1) out.push({ key: 'guidance', label: 'Current Controller guidance (newest; it replaces ' + (index.instructions.length - 2) + ' earlier guidance message(s))', text: index.instructions[index.instructions.length - 1].text })
  return out
}

// ── task memory: which sentences of the instructions are constraints ──
// A fixed wording rule, not a model. It errs towards keeping a sentence; the whole text stays one recall away. "only", "exactly",
// "without" and the like also occur in plain task steps ("First run X, exactly once"), and restating a step reads as an order to do it again: in a sentence
// that opens as a step they do not make it a constraint. Words that forbid or require always do.
const CONSTRAINT_WORDS = /\b(must|never|do not|don['’]t|cannot|can not|may not|keep|unchanged|forbidden|prohibited|required?|requires|ensure|preserve|no new|add no|not allowed|constraints?|acceptance)\b/i
const LIMITING_WORDS = /\b(only|exactly|without|at most|at least)\b/i
const STEP_OPENING = /^[\s\d.)*-]*(first|then|next|finally|after|before|start|begin|run|read|review|audit|phase|step)\b/i
const isConstraint = (sentence) => CONSTRAINT_WORDS.test(sentence) || (LIMITING_WORDS.test(sentence) && !STEP_OPENING.test(sentence))
const BLOCK_HEAD = /^\s*(#{1,6}\s*)?(constraints?|acceptance( criteria)?|requirements?|rules)\b[^\n]{0,160}:\s*$/i
// text the Controller marked as UNTRUSTED evidence is never turned into a constraint: that would give it an instruction's authority
const FENCE_OPEN = /^\s*<<</
const FENCE_CLOSE = /^\s*>>>/

/** The constraint sentences of an instruction text, each a verbatim substring of it; those under a constraints heading come first. */
function constraintsIn(text) {
  const heading = []; const elsewhere = []; const seen = new Set()
  let fenced = false; let block = false
  const add = (list, unit) => { const u = unit.trim().replace(/^[-*]\s+/, ''); if (u.length >= 8 && !seen.has(u)) { seen.add(u); list.push(u) } }
  for (const line of String(text || '').split('\n')) {
    if (fenced) { if (FENCE_CLOSE.test(line)) fenced = false; continue }
    if (FENCE_OPEN.test(line)) { fenced = true; block = false; continue }
    if (!line.trim()) { block = false; continue }
    if (BLOCK_HEAD.test(line)) { block = true; continue }
    if (block || /^\s*constraints?\b/i.test(line)) { add(heading, line); continue }
    for (const sentence of line.split(/(?<=[.!?])\s+(?=[A-Z0-9"'`([-])/)) if (isConstraint(sentence)) add(elsewhere, sentence)
  }
  const units = []; let room = LIMITS.constraintChars; let dropped = 0
  for (const unit of heading.concat(elsewhere)) { if (unit.length <= room) { units.push(unit); room -= unit.length } else dropped += 1 }
  return { units, dropped }
}

/** What of the task memory is no longer anywhere the model will see: constraints, the opening line of the task, the current guidance. */
function missingTaskMemory(index, view, contextTexts) {
  const present = (s) => contextTexts.some((t) => t.includes(s))
  const forces = instructionsInForce(index, view)
  const standing = forces.filter((i) => i.key !== 'guidance')
  const constraints = []; let dropped = 0
  for (const instruction of standing) {
    const found = constraintsIn(instruction.text); dropped += found.dropped
    for (const unit of found.units) if (!present(unit) && !constraints.includes(unit)) constraints.push(unit)
  }
  // DSH's summary normally repeats the request; only if not even its beginning survived is it named again, briefly
  const first = standing[0]
  const opening = first ? first.text.split('\n').map((l) => l.trim()).find(Boolean) || '' : ''
  const objective = opening && !present(opening.slice(0, 60)) ? clip(opening, LIMITS.objectiveChars) : null
  const latest = forces.find((i) => i.key === 'guidance')
  const guidance = latest && !present(latest.text) ? latest.text : null
  return { constraints, dropped, objective, guidance }
}

/** Verdicts recorded against this task that did not pass: findings still standing for whoever works on it now. */
function standingFindings(view) {
  const verdicts = (view && view.verifications ? view.verifications : []).filter((v) => v.verdict)
  const latest = verdicts[verdicts.length - 1]
  if (!latest || latest.verdict.outcome === 'passed' || latest.verdict.outcome === 'accepted') return []
  return (latest.verdict.reasons || []).slice(0, 8).map((r) => clip(typeof r === 'string' ? r : r.message || r.code || JSON.stringify(r), 240))
}

/** `src/a.js, src/b.js` as `src/{a.js, b.js}`, so a long list stays short. */
function grouped(names) {
  const byDir = new Map()
  for (const name of names) { const at = name.lastIndexOf('/'); const dir = at < 0 ? '' : name.slice(0, at + 1); if (!byDir.has(dir)) byDir.set(dir, []); byDir.get(dir).push(name.slice(at + 1)) }
  return [...byDir].map(([dir, files]) => (files.length === 1 ? dir + files[0] : dir + '{' + files.join(', ') + '}')).join('; ')
}
const listed = (names) => grouped(names.slice(0, LIMITS.filesPerLine)) + (names.length > LIMITS.filesPerLine ? ' (+' + (names.length - LIMITS.filesPerLine) + ' more)' : '')

/**
 * Execution memory. `fileState(page, file)` says whether the workspace still matches what a view saw: 'unchanged', 'changed' or 'unknown'.
 * `short(file)` makes a path relative to the workspace.
 */
function progress({ index, view, fileState = () => 'unknown', short = (f) => f }) {
  const lines = []
  // files seen: the newest successful view of each
  const seen = new Map()
  for (const page of index.pages.values()) {
    if (page.status !== 'ok') continue
    for (const file of page.views || []) {
      const call = index.calls.get(page.callId); const partial = page.kind !== 'read' || Boolean(call && (call.args.offset !== undefined || call.args.limit !== undefined))
      const entry = seen.get(short(file)) || { whole: false }
      entry.whole = entry.whole || !partial; entry.page = page; entry.file = file
      seen.set(short(file), entry)
    }
  }
  const changedByYou = new Map()
  for (const page of index.pages.values()) if (page.kind === 'mutate' && page.status === 'ok' && page.file) changedByYou.set(short(page.file), (changedByYou.get(short(page.file)) || 0) + 1)
  const states = { unchanged: [], changed: [], unknown: [] }
  for (const [name, entry] of seen) states[fileState(entry.page, entry.file)].push(name + (entry.whole ? '' : ' (part)'))
  if (states.unchanged.length) lines.push('Already read, file unchanged since (' + states.unchanged.length + '): ' + listed(states.unchanged))
  if (states.changed.length) lines.push('Read earlier, file CHANGED since (' + states.changed.length + '): ' + listed(states.changed))
  if (states.unknown.length) lines.push('Already read, freshness not checked (' + states.unknown.length + '): ' + listed(states.unknown))
  if (changedByYou.size) lines.push('Changed by your edit and write calls: ' + [...changedByYou].map(([f, n]) => f + (n > 1 ? ' ×' + n : '')).slice(-20).join(', ') + '. Shell commands may have changed others.')
  // commands: each distinct one, how often, and how its LAST run ended
  const commands = new Map()
  for (const page of index.pages.values()) {
    if (page.command === null || page.views) continue
    const key = clip(page.command, 90); const entry = commands.get(key) || { count: 0 }
    entry.count += 1; entry.failed = page.status === 'failed'; entry.page = page.id
    commands.delete(key); commands.set(key, entry)
  }
  if (commands.size) lines.push('Commands already run, with how the last run ended (no error is not proof that anything passed): ' + [...commands].slice(-LIMITS.commands).map(([c, e]) => '`' + c + '` ×' + e.count + (e.failed ? ' FAILED' : ' ended without an error') + ' [' + e.page + ']').join('; '))
  if (view) {
    const attempts = view.attempts || []
    lines.push('Controller phase: task ' + view.state + ', attempt ' + (attempts.findIndex((a) => a.attemptId === view.currentAttemptId) + 1) + ' of ' + attempts.length + '.')
    const decisions = latestEvidence(view, 'orchestration-decision').slice(-LIMITS.decisions)
    if (decisions.length) lines.push('Completed orchestrator rounds: ' + decisions.map((d) => 'round ' + d.payload.round + ' → ' + d.payload.decision + ' (' + clip(d.payload.reason, 100) + ')').join(' | '))
    const findings = standingFindings(view)
    lines.push(findings.length ? 'Verification: the latest recorded verdict did not pass: ' + findings.join(' | ') : (view.verifications || []).some((v) => v.verdict) ? 'Verification: the latest recorded verdict passed.' : 'Verification: no verdict has been recorded yet.')
  }
  if (Array.isArray(index.todo) && index.todo.length) lines.push('Your own todo list when you last wrote it (your statement, not verified): ' + index.todo.slice(0, LIMITS.todos).map((t) => ({ completed: '[done] ', in_progress: '[doing] ' }[t && t.status] || '[todo] ') + clip(t && t.content, 80)).join('; '))
  const text = lines.join('\n')
  return text.length > LIMITS.progressChars ? text.slice(0, LIMITS.progressChars - 1) + '…' : text
}

/** Evidence memory: output that cannot be produced again by reading, which `recall` returns exactly. */
function evidenceRefs({ index, absent }) {
  const gone = [...index.pages.values()].filter((p) => absent(p) && p.kind !== 'mutate' && p.kind !== 'recall' && p.chars > 120 && (p.status === 'failed' || (p.command !== null && !p.views) || sessionFreshness(index, p) !== 'current'))
  if (!gone.length) return null
  return 'Earlier output that reading again cannot reproduce, exact through recall: ' + gone.slice(-LIMITS.evidenceRefs).map((p) => p.id + ' ' + p.tool + ' `' + clip(p.command || p.file || p.files[0] || '', 60) + '`' + (p.status === 'failed' ? ' [failed]' : '')).join('; ')
}

const HEADER = (compaction) => '[Nexus Controller record · context was compacted (' + compaction + ')]\nYou are CONTINUING work that is already under way. This is not a new assignment and nothing here asks you to start again. The summary above is the account of your progress: keep relying on it. This record only adds constraints that left your context and what the logs show has already happened; a recorded read or command shows that it happened, not that the work depending on it is finished. Read a file again only if you need content you no longer have, or it has changed.'

/**
 * The one message appended after a compaction, or null. It is a user-role message: it restates with the authority the Controller's own
 * instructions had, never as a system prompt.
 */
function afterCompaction({ index, view, absent, surfaceUserTexts, outputOf, compaction, previousCheckpoint, protect = true, withCheckpoint = true, fileState, short }) {
  const sections = []; const parts = { constraints: 0, objective: false, guidance: false, activeEvidence: null, checkpoint: false }
  if (protect) {
    const missing = missingTaskMemory(index, view, surfaceUserTexts)
    if (missing.objective) { sections.push('## The task you are working on (already under way)\n' + missing.objective); parts.objective = true }
    if (missing.constraints.length) { sections.push('## Constraints that still apply (verbatim from your instructions; they left your context)\n' + missing.constraints.map((c) => '- ' + c).join('\n')); parts.constraints = missing.constraints.length }
    if (missing.guidance) { sections.push('## Current Controller guidance: what to do now (it replaces earlier guidance)\n' + (missing.guidance.length > LIMITS.guidanceChars ? missing.guidance.slice(0, LIMITS.guidanceChars) + '\n(cut here; recall {"page":"brief"} returns it whole)' : missing.guidance)); parts.guidance = true }
    const failing = [...index.openFailures.values()].map((seq) => index.pages.get(seq)).filter((p) => p && absent(p)).slice(-1)[0]
    if (failing) {
      const output = textOf(outputOf(failing))
      sections.push('## Unresolved failure (recorded earlier output; recall {"page":"' + failing.id + '"} for all of it)\n$ ' + clip(failing.command, 160) + '\n' + (output.length > LIMITS.failureTail ? '…' + output.slice(-LIMITS.failureTail) : output))
      parts.activeEvidence = failing.id
    }
  }
  const state = withCheckpoint ? [progress({ index, view, fileState, short }), evidenceRefs({ index, absent })].filter(Boolean).join('\n') : null
  if (state && state !== previousCheckpoint) { sections.push('## Already done (from the logs and the Controller’s journal)\n' + state); parts.checkpoint = true }
  if (!sections.length) return null
  if (protect) sections.push('Your original instructions, whole and verbatim: recall {"page":"brief"}.')
  return { text: HEADER(compaction) + '\n\n' + sections.join('\n\n'), checkpoint: state, parts }
}

module.exports = { LIMITS, instructionsInForce, constraintsIn, missingTaskMemory, standingFindings, progress, evidenceRefs, afterCompaction }

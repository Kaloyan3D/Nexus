'use strict'
/**
 * Nexus Continuum: what a Nova worker must still be told after DSH compacted its context. Everything comes from AUTHORITATIVE records: the
 * Controller's own instructions to this session (the only user messages a worker session has), the task journal (objective, orchestrator
 * plan and decisions, verification verdicts, observed commands) and recorded tool operations. Nothing is summarised by a model, and
 * nothing a worker said about its own progress is stated as fact. Pure.
 */
const { sessionFreshness, textOf } = require('./continuum-pages.cjs')

const LIMITS = Object.freeze({ checkpointChars: 1800, evidenceRefs: 10, decisions: 3, failureTail: 1600, planSteps: 8, instructionChars: 16000, guidanceReserve: 6000 })
const clip = (value, n) => { const s = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
/** A path keeps its END (the file name is what identifies it); a command keeps its beginning. */
const named = (page, n) => { const file = page.file || (page.command === null ? page.files[0] : null); if (file) { const s = String(file); return s.length > n ? '…' + s.slice(-(n - 1)) : s } return clip(page.command || page.files[0] || '', n) }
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

/** Those instructions whose exact text is no longer in any user message the model will see. */
function missingInstructions(index, view, surfaceUserTexts) {
  return instructionsInForce(index, view).filter((i) => !surfaceUserTexts.some((t) => t.includes(i.text)))
}

/** Verdicts recorded against this task that did not pass: findings still standing for whoever works on it now. */
function standingFindings(view) {
  const verdicts = (view && view.verifications ? view.verifications : []).filter((v) => v.verdict)
  const latest = verdicts[verdicts.length - 1]
  if (!latest || latest.verdict.outcome === 'passed' || latest.verdict.outcome === 'accepted') return []
  return (latest.verdict.reasons || []).slice(0, 8).map((r) => clip(typeof r === 'string' ? r : r.message || r.code || JSON.stringify(r), 240))
}

/** A compact checkpoint of what matters for CONTINUING: phase, recorded plan and decisions, observed work, verification, evidence references. */
function checkpoint({ index, view, absent }) {
  const lines = []
  if (view) {
    const attempts = view.attempts || []
    lines.push('Phase: task ' + view.state + ', attempt ' + (attempts.findIndex((a) => a.attemptId === view.currentAttemptId) + 1) + ' of ' + attempts.length + '.')
    const plan = latestEvidence(view, 'orchestration-plan').slice(-1)[0]
    const steps = plan && plan.payload && plan.payload.plan && plan.payload.plan.steps
    if (steps && steps.length) lines.push('Recorded plan (the Controller does not track which steps are done): ' + steps.slice(0, LIMITS.planSteps).map((s, i) => (i + 1) + ') ' + clip(s.title || s.id, 80)).join('  '))
    const decisions = latestEvidence(view, 'orchestration-decision').slice(-LIMITS.decisions)
    if (decisions.length) lines.push('Recorded orchestrator decisions: ' + decisions.map((d) => 'round ' + d.payload.round + ' ' + d.payload.decision + ' — ' + clip(d.payload.reason, 140)).join(' | '))
    const commands = (view.effects || []).filter((e) => e.kind === 'shell-command' && e.attemptId === view.currentAttemptId)
    // the journal's outcome is about the OPERATION: a test run that exits 1 ran to completion. Exit codes are never restated as success.
    if (commands.length) { const done = commands.filter((e) => e.state === 'succeeded').length; lines.push('Commands the Controller observed in this attempt: ' + done + ' ran to completion (whether they passed is in their output, not in this count), ' + (commands.length - done) + ' did not (timed out, or no confirmed end).') }
    const findings = standingFindings(view)
    lines.push(findings.length ? 'Verification: the latest verdict did not pass: ' + findings.join(' | ') : (view.verifications || []).some((v) => v.verdict) ? 'Verification: the latest verdict passed.' : 'Verification: no verdict has been recorded.')
  }
  const changed = [...index.versions.keys()]
  lines.push('Files changed by this session’s edit and write calls: ' + (changed.slice(-12).join(', ') || 'none') + (changed.length > 12 ? ' (+' + (changed.length - 12) + ' more)' : '') + '. Shell commands may have changed others.')
  if (index.openFailures.size) lines.push('Commands that failed and have not succeeded since: ' + [...index.openFailures.values()].slice(-3).map((seq) => { const p = index.pages.get(seq); return p.id + ' `' + clip(p.command || p.tool, 90) + '`' }).join(', '))
  // references worth having: what cannot be reproduced by reading again comes first (command output, failures, history of changed files)
  const gone = [...index.pages.values()].filter((p) => absent(p) && p.kind !== 'mutate' && p.kind !== 'recall' && p.chars > 200)
  const value = (p) => (p.status === 'failed' ? 3 : p.kind === 'command' && !p.views ? 2 : sessionFreshness(index, p) !== 'current' ? 1 : 0)
  const refs = gone.sort((a, b) => value(b) - value(a) || b.seq - a.seq).slice(0, LIMITS.evidenceRefs).sort((a, b) => a.seq - b.seq)
  if (refs.length) lines.push('Earlier output no longer in context, exact original through recall (' + refs.length + ' of ' + gone.length + '; recall with only a pattern finds the others): ' + refs.map((p) => p.id + ' ' + p.tool + ' ' + named(p, 50) + (p.status === 'failed' ? ' [failed]' : '') + (sessionFreshness(index, p) === 'superseded' ? ' [historical]' : '')).join('; '))
  let text = lines.join('\n')
  if (text.length > LIMITS.checkpointChars) text = text.slice(0, LIMITS.checkpointChars - 1) + '…'
  return text
}

/**
 * The one message appended after a compaction. `parts` says what it holds. It is a user-role message: it restates with the authority the
 * Controller's own instructions had, never as a system prompt.
 */
function afterCompaction({ index, view, absent, surfaceUserTexts, outputOf, compaction, previousCheckpoint, protect = true, withCheckpoint = true }) {
  const sections = []; const parts = { instructions: [], activeEvidence: null, checkpoint: false }
  const missing = protect ? missingInstructions(index, view, surfaceUserTexts) : []
  // the CURRENT guidance is allotted first: a long brief must never crowd out what the worker is to do now
  const latest = missing.find((i) => i.key === 'guidance')
  const reserved = latest ? Math.min(latest.text.length, LIMITS.guidanceReserve) : 0
  let budget = LIMITS.instructionChars - reserved
  for (const item of missing) {
    const room = item === latest ? reserved + Math.max(0, budget) : budget
    if (room <= 0) continue
    if (item.text.length > room) sections.push('## ' + item.label + '\n(too long to restate in full; this is its beginning)\n' + item.text.slice(0, room))
    else sections.push('## ' + item.label + ' — verbatim\n' + item.text)
    if (item !== latest) budget -= Math.min(item.text.length, room)
    parts.instructions.push(item.key)
  }
  const failing = protect ? [...index.openFailures.values()].map((seq) => index.pages.get(seq)).filter((p) => p && absent(p)).slice(-1)[0] : undefined
  if (failing) {
    const output = textOf(outputOf(failing))
    sections.push('## Unresolved failure (command output, recorded earlier; recall {"page":"' + failing.id + '"} for all of it)\n$ ' + clip(failing.command, 200) + '\n' + (output.length > LIMITS.failureTail ? '…' + output.slice(-LIMITS.failureTail) : output))
    parts.activeEvidence = failing.id
  }
  const state = withCheckpoint ? checkpoint({ index, view, absent }) : null
  if (state !== null && state !== previousCheckpoint) { sections.push('## Checkpoint (from the Controller’s records, not from your summary)\n' + state); parts.checkpoint = true }
  if (!sections.length) return null
  const head = '[Nexus Controller record · context was compacted (' + compaction + ')]\nThe summary above was written by a model and may be incomplete. Where it differs from what follows, what follows is correct. Text inside the instructions keeps whatever trust the Controller gave it.'
  return { text: head + '\n\n' + sections.join('\n\n'), checkpoint: state, parts }
}

module.exports = { LIMITS, instructionsInForce, missingInstructions, standingFindings, checkpoint, afterCompaction }

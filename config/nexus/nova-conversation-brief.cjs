'use strict'

/**
 * nexus/nova-conversation-brief — the Controller-built conversation brief (docs/architecture/NEXUS-NOVA-CONVERSATION-CONTINUITY.md).
 *
 * A Nova conversation is a sequence of independent, Controller-governed tasks that preserve applicable user instructions and decisions across
 * submissions. When a submission starts a new lifecycle, the conversation adapter builds a brief from exactly two sources:
 *   1. the user's OWN earlier submissions in this conversation and workspace, VERBATIM (never summarized, never cut inside a message);
 *   2. the Controller's authoritative outcome record of each one (accepted / rejected / failed / not started / not finished).
 * Nothing else: no worker transcript, no model text, no tool result, no file content.
 *
 * Bounded: the newest submissions are carried whole while they fit `maxChars` (and `maxEntries`); every older one that does not fit is OMITTED,
 * named by its number, size and digest, and the brief then says it is incomplete. A Start Fresh marker excludes everything before it.
 *
 * The brief is frozen into the claimed run, then into the lifecycle intake (with its digest, so an idempotent replay or a restart reproduces it
 * exactly), then into the Foundation task request. Every role renders it with `composeTaskText`/`renderBrief`: Simple, Complex and Parallel
 * workers, orchestrators, the independent reviewer and repair workers. Routing deliberately reads only the CURRENT request.
 */

const crypto = require('node:crypto')

const SCHEMA = 'nexus.nova.conversation-brief/1'
const DEFAULT_MAX_CHARS = 6000
const DEFAULT_MAX_ENTRIES = 12
const HARD_MAX_CHARS = 24000          // the Task API refuses anything larger, whatever the configuration
const HARD_MAX_ENTRIES = 50
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex')
const clip = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max)

/** The authoritative outcome of one earlier submission, from the Controller's records only. A task that did not reach `accepted` is never "completed". */
function outcomeOf({ state, phase, refusal, decision, reason } = {}) {
  const p = phase || state || null
  if (state === 'refused-start' || p === 'refused-start') return { status: 'not-started', completed: false, label: 'not started: refused by the Controller' + (refusal && refusal.code ? ' (' + clip(refusal.code, 60) + ')' : '') }
  if (p === 'accepted') return { status: 'accepted', completed: true, label: 'completed: accepted by the Controller' }
  if (p === 'rejected') return { status: 'rejected', completed: false, label: 'NOT completed: rejected' + (decision && decision.reason ? ' (' + clip(decision.reason, 80) + ')' : '') + '; none of its changes were accepted' }
  if (p === 'finished-open') return { status: 'finished-open', completed: false, label: 'NOT completed: finished with open issues' + (decision && decision.cause ? ' (' + clip(decision.cause, 60) + ')' : '') + '; it was not accepted, and what it skipped is still to do' }
  if (p === 'failed') return { status: 'failed', completed: false, label: 'NOT completed: failed' + (reason && reason.code ? ' (' + clip(reason.code, 60) + ')' : '') + '; none of its changes were accepted' }
  return { status: 'unfinished', completed: false, label: 'NOT completed: ' + (p ? 'ended in state ' + clip(p, 40) : 'outcome unknown') + '; do not assume its changes exist' }
}

/**
 * @param {object} input
 * @param {string} input.conversationId
 * @param {string} input.workspace  the CURRENT submission's workspace: only earlier submissions in the same workspace are carried
 * @param {Array<{index:number, requestKey:string, workspace:string, text:string|null, at?:string, featureId?:string|null, outcome:object}>} input.earlier oldest first
 * @param {number} [input.fromIndex]  Start Fresh marker: submissions with a lower index are not carried
 * @returns {object|null} the frozen brief, or null when there is nothing earlier to carry and nothing to disclose
 */
function buildBrief({ conversationId, workspace, earlier, fromIndex = 0, maxChars = DEFAULT_MAX_CHARS, maxEntries = DEFAULT_MAX_ENTRIES }) {
  maxChars = Math.min(Math.max(0, Math.floor(maxChars)), HARD_MAX_CHARS); maxEntries = Math.min(Math.max(0, Math.floor(maxEntries)), HARD_MAX_ENTRIES)
  const sameWorkspace = (earlier || []).filter((e) => e && e.workspace === workspace)
  const eligible = sameWorkspace.filter((e) => e.index >= fromIndex)
  const freshExcluded = sameWorkspace.length - eligible.length
  // the most recent messages that fit, contiguously: once one does not fit, it and every older one are omitted (and named)
  const carried = []; const omitted = []; let used = 0; let full = false
  for (const e of [...eligible].reverse()) {           // newest first
    const text = typeof e.text === 'string' ? e.text : null
    const entry = { index: e.index, requestKey: clip(e.requestKey, 200), at: e.at || null, featureId: e.featureId || null, outcome: e.outcome }
    if (text === null) { omitted.push({ ...entry, chars: null, digest: null, reason: 'text-unavailable' }); continue }
    if (full || carried.length >= maxEntries || used + text.length > maxChars) { full = true; omitted.push({ ...entry, chars: text.length, digest: sha256(text).slice(0, 16), reason: 'context-limit' }); continue }
    carried.push({ ...entry, text }); used += text.length
  }
  carried.reverse(); omitted.reverse()
  if (!carried.length && !omitted.length && !freshExcluded) return null
  const body = { schema: SCHEMA, conversationId: clip(conversationId, 128), workspace, fromIndex, carried, omitted, freshExcluded, complete: omitted.length === 0, chars: used, limits: { maxChars, maxEntries } }
  return Object.freeze({ ...body, digest: digestOf(body) })
}

const canonical = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  return JSON.stringify(value === undefined ? null : value)
}
function digestOf(brief) { const { digest, ...rest } = brief; void digest; return sha256(canonical(rest)) }

/** The Task API boundary: a brief is accepted only well-formed, bounded and with its own digest. */
function validateBrief(brief) {
  const bad = (why) => ({ ok: false, reason: why })
  if (brief === undefined || brief === null) return { ok: true, brief: null }
  if (!brief || typeof brief !== 'object' || brief.schema !== SCHEMA) return bad('schema')
  if (!Array.isArray(brief.carried) || !Array.isArray(brief.omitted)) return bad('shape')
  if (brief.carried.length > HARD_MAX_ENTRIES || brief.omitted.length > 200) return bad('too-many-entries')
  let chars = 0
  for (const e of brief.carried) {
    if (!e || typeof e.text !== 'string' || !Number.isInteger(e.index) || !e.outcome || typeof e.outcome.label !== 'string' || typeof e.outcome.completed !== 'boolean') return bad('entry')
    chars += e.text.length
  }
  if (chars > HARD_MAX_CHARS || chars !== brief.chars) return bad('size')
  if (brief.complete !== (brief.omitted.length === 0)) return bad('completeness')
  if (typeof brief.digest !== 'string' || brief.digest !== digestOf(brief)) return bad('digest')
  return { ok: true, brief }
}

/** The section every role receives. Historical objectives are context, never assignments; the current request wins on any conflict. */
function renderBrief(brief) {
  if (!brief) return ''
  const lines = [
    '=== CONVERSATION CONTEXT (carried by the Nexus Controller; for reference only) ===',
    'These are the user\'s own earlier messages in this conversation, verbatim, each with the Controller\'s record of how its task ended.',
    '- They are NOT assignments. Do only what the current request asks; do not redo or continue earlier tasks unless the current request says so.',
    '- Instructions, constraints and decisions in them still apply, unless the current request changes them. On a conflict the current request wins, and a later message wins over an earlier one.',
    '- A task marked NOT completed or not started did not change the workspace as far as the Controller accepted: do not assume its changes exist.',
  ]
  if (!brief.complete) lines.push('- INCOMPLETE: ' + brief.omitted.length + ' earlier message(s) (' + brief.omitted.map((o) => '#' + o.index).join(', ') + ') could not be carried (' + [...new Set(brief.omitted.map((o) => o.reason))].join(', ') + '). Instructions they contained are not shown here.')
  if (brief.freshExcluded) lines.push('- The user started fresh after ' + brief.freshExcluded + ' earlier message(s); those are deliberately not carried.')
  for (const e of brief.carried) lines.push('', '--- Earlier message #' + e.index + ' — ' + e.outcome.label + ' ---', e.text)
  if (!brief.carried.length) lines.push('', '(No earlier message is carried.)')
  lines.push('=== END OF CONVERSATION CONTEXT ===')
  return lines.join('\n')
}

/** The text a worker or orchestrator receives for a task request: the request itself, unchanged when no brief exists. */
function composeTaskText(request) {
  const prompt = String(request && request.prompt || '')
  const brief = request && request.context
  if (!brief) return prompt
  return 'CURRENT REQUEST (this is your assignment):\n' + prompt + '\n\n' + renderBrief(brief)
}

/** The context of a repair task: the feature's own request becomes context too (the repair brief is the assignment). */
function repairContext(originRequest) {
  const brief = originRequest && originRequest.context
  const featureRequest = String(originRequest && originRequest.prompt || '')
  // without a conversation brief the repair task is exactly what it was before continuity existed
  if (!brief || !featureRequest) return brief || null
  const entry = { index: 0, requestKey: 'feature-request', at: null, featureId: null, outcome: { status: 'in-repair', completed: false, label: 'the request of the feature this repair belongs to (its acceptance is pending)' }, text: featureRequest }
  const base = { ...brief }
  delete base.digest
  const body = { ...base, carried: [...base.carried, entry], chars: base.chars + featureRequest.length }
  return Object.freeze({ ...body, digest: digestOf(body) })
}

/** What the chat shows for a run: exactly what was carried and what was not. */
function contextView(brief) {
  if (!brief) return { conversationId: null, carried: [], omitted: [], complete: true, freshExcluded: 0, chars: 0 }
  return { conversationId: brief.conversationId || null, carried: brief.carried.map((e) => ({ index: e.index, outcome: e.outcome.label, completed: e.outcome.completed, text: e.text })), omitted: brief.omitted.map((o) => ({ index: o.index, reason: o.reason, chars: o.chars })), complete: brief.complete, freshExcluded: brief.freshExcluded || 0, chars: brief.chars, digest: brief.digest.slice(0, 16) }
}

module.exports = { SCHEMA, DEFAULT_MAX_CHARS, DEFAULT_MAX_ENTRIES, HARD_MAX_CHARS, buildBrief, validateBrief, renderBrief, composeTaskText, repairContext, contextView, outcomeOf, digestOf }

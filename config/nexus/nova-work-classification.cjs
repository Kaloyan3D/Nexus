'use strict'

/**
 * nexus/nova-work-classification — the Controller's classification of ONE submission as a STANDALONE task, a new FEATURE, or a SUBSEQUENT task of an
 * existing open feature (R1). Deterministic, versioned and pure: the caller passes the submission and the Controller's own record of the open features.
 *
 * It is a separate dimension from the execution strategy (Simple / Complex / Parallel are chosen by the strategy router from the same text, independently)
 * and it never selects a verification profile: the adaptive Sentry policy (sentry-policy.cjs) stays the sole authority over deterministic-only /
 * full-fast / targeted-fast / full-full, and a standalone classification never bypasses its risk escalation (the policy reads the real diff and the text).
 *
 * Rules (conservative):
 *   - an explicit directive (`/standalone`, `/feature`, `/continue`, `/finalize` at the start) is honoured within the rules below;
 *   - a SUBSEQUENT task needs an OPEN feature of the SAME conversation and workspace AND positive evidence of the relation: an explicit continuation or
 *     reference to the feature. Sharing a conversation, or some vocabulary, is never enough: that is `uncertain` and the request becomes its own feature;
 *     an explicit "unrelated / separate / new feature" marker always prevents joining;
 *   - a FEATURE: a plan (two or more listed items, or three or more imperative objectives), an open-ended multi-request intent, or a long request;
 *   - a STANDALONE task: a short, single-objective request with none of the above;
 *   - anything else is `uncertain` and takes the CONSERVATIVE path: a feature (Full Fast for its first task and Full Full at its completion), never
 *     standalone (which would make it eligible for deterministic-only) and never a join (which would make it eligible for Targeted Fast).
 */

const crypto = require('node:crypto')

const VERSION = 'nexus.nova-work-classification/1.0.0'
const LIMITS = Object.freeze({ standaloneMaxChars: 400, standaloneMaxSentences: 2, featureMinItems: 2, featureMinObjectives: 3, featureMinChars: 1500, finalizeOnlyMaxChars: 160, maxPlanItems: 12, maxItemChars: 200 })
const DIRECTIVE = /^\s*\/(standalone|feature|continue|finalize)\b[:\s]*/i
const CONTINUE = /^\s*(next|then|also|additionally|continue|continuing|follow[- ]?up|further(more)?|now[,:]|finally|last request|one more (thing|change)|correction|update to|building on|on top of)\b/i
const FEATURE_REFERENCE = /\b(the|this|that|our|same) (feature|implementation|work in progress)\b/i
const UNRELATED = /\b(unrelated|separate(ly)?|a new feature|new, unrelated|different (task|topic|feature)|independent(ly)? of (the|this) feature)\b/i
const FINALIZE = /(^|\s)(\/finalize\b|finali[sz]e (the |this )?feature|(this|that) (completes|finishes|concludes) the feature|close (out )?the feature|the feature is (now )?(complete|done|finished)|wrap up the feature|^last request\b)/i
const OPEN_ENDED = /\b(over (several|multiple|a few) (requests|messages|steps|turns)|in (several|multiple) (requests|steps|phases|stages)|we are going to|step by step|first (request|step|phase)|phase \d|in later requests)\b/i
const IMPERATIVE = /\b(implement|add|create|build|write|migrate|support|refactor|make|introduce|replace|remove|rename|extend|integrate|design|record|decide|expose|update|change|fix|ensure)\b/i
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/

const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex')
const sentencesOf = (text) => String(text).split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 2)

/** The plan a feature carries, from the request itself: its listed items, else its imperative sentences, else the whole request. */
function planOf(text) {
  const listed = String(text).split('\n').map((l) => LIST_ITEM.exec(l)).filter(Boolean).map((m) => m[1].trim())
  const items = (listed.length >= LIMITS.featureMinItems ? listed : sentencesOf(text).filter((s) => IMPERATIVE.test(s)))
  const chosen = (items.length ? items : [String(text).trim()]).slice(0, LIMITS.maxPlanItems).map((s) => clip(s, LIMITS.maxItemChars))
  return { items: chosen, openEnded: OPEN_ENDED.test(text), digest: sha256(JSON.stringify(chosen)) }
}

/**
 * @param {object} input
 * @param {string} input.prompt the submission text
 * @param {string|null} input.conversationId the authorized conversation (the native-chat session), or null outside a conversation
 * @param {string} input.workspace
 * @param {Array<{featureId:string, conversationId:string|null, workspace:string, open:boolean, lastActivityAt?:string}>} input.openFeatures the Controller's record
 * @returns {{ version, kind: 'standalone'|'feature'|'subsequent', featureId: string|null, finalize: boolean, finalizeOnly: boolean, plan: object|null, certainty: 'certain'|'uncertain', reasons: string[], digest: string }}
 */
function classify(input) {
  const reasons = []
  let text = String(input && input.prompt || '')
  // an explicit choice: a directive typed at the start of the request, or the same choice made in the UI (`explicit`), treated identically
  const directive = DIRECTIVE.exec(text); const dir = directive ? directive[1].toLowerCase() : (['standalone', 'feature', 'continue', 'finalize'].includes(input && input.explicit) ? input.explicit : null)
  if (directive) text = text.slice(directive[0].length)
  if (dir) reasons.push('directive:' + dir)
  const candidates = (input.openFeatures || []).filter((f) => f && f.open && input.conversationId && f.conversationId === input.conversationId && f.workspace === input.workspace)
    .sort((a, b) => String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || '')))
  const finalize = dir === 'finalize' || FINALIZE.test(text)
  const sentences = sentencesOf(text)
  const finalizeOnly = finalize && (dir === 'finalize' ? text.trim().length === 0 || text.trim().length <= LIMITS.finalizeOnlyMaxChars : text.trim().length <= LIMITS.finalizeOnlyMaxChars) && !sentences.some((s) => IMPERATIVE.test(s) && !FINALIZE.test(s))
  const unrelated = UNRELATED.test(text)
  const related = dir === 'continue' || dir === 'finalize' || CONTINUE.test(text) || FEATURE_REFERENCE.test(text)
  const done = (o) => { const out = { version: VERSION, featureId: null, finalize: false, finalizeOnly: false, plan: null, certainty: 'certain', ...o, reasons }; out.digest = sha256(JSON.stringify({ v: VERSION, k: out.kind, f: out.featureId, fi: out.finalize, fo: out.finalizeOnly, p: out.plan && out.plan.digest, c: out.certainty })); return out }

  // ── a subsequent task of an open feature: same conversation + workspace AND positive evidence, never against an explicit "unrelated" ──
  if (candidates.length && !unrelated && dir !== 'standalone' && dir !== 'feature') {
    if (related) {
      if (candidates.length > 1) reasons.push('several-open-features:most-recent')
      reasons.push(dir === 'continue' || dir === 'finalize' ? 'explicit-continuation' : CONTINUE.test(text) ? 'continuation-marker' : 'feature-reference')
      return done({ kind: 'subsequent', featureId: candidates[0].featureId, finalize, finalizeOnly })
    }
    reasons.push('open-feature-in-conversation-but-no-evidence-of-relation')
  } else if (candidates.length && unrelated) reasons.push('explicitly-unrelated')
  if (finalizeOnly) { reasons.push(candidates.length ? 'finalize-without-evidence' : 'finalize-without-open-feature'); return done({ kind: 'feature', plan: planOf(text || String(input.prompt || '')), certainty: 'uncertain', finalize: false }) }

  // ── new work: feature or standalone ──
  const plan = planOf(text)
  const listed = String(text).split('\n').filter((l) => LIST_ITEM.test(l)).length
  const objectives = sentences.filter((s) => IMPERATIVE.test(s)).length
  if (dir === 'feature') return done({ kind: 'feature', plan })
  const featureSignals = []
  if (listed >= LIMITS.featureMinItems) featureSignals.push('plan:listed-items:' + listed)
  if (objectives >= LIMITS.featureMinObjectives) featureSignals.push('plan:objectives:' + objectives)
  if (plan.openEnded) featureSignals.push('open-ended-intent')
  if (text.length > LIMITS.featureMinChars) featureSignals.push('long-request:' + text.length)
  if (featureSignals.length) { reasons.push(...featureSignals); return done({ kind: 'feature', plan }) }
  const small = text.trim().length <= LIMITS.standaloneMaxChars && sentences.length <= LIMITS.standaloneMaxSentences && objectives <= 1
  if (dir === 'standalone' || small) { reasons.push(dir === 'standalone' ? 'explicit-standalone' : 'bounded-single-objective'); return done({ kind: 'standalone' }) }
  reasons.push('uncertain:conservative-feature')
  return done({ kind: 'feature', plan, certainty: 'uncertain' })
}

/** The task text without a leading Controller directive (the worker never sees `/feature`, `/standalone`, …). */
function taskTextOf(prompt) { const m = DIRECTIVE.exec(String(prompt)); const rest = m ? String(prompt).slice(m[0].length) : String(prompt); return rest.trim() ? rest : String(prompt) }

/** One sentence: does it only close the feature / does it ask for work? (used by the feature plan, so both modules read the user's words the same way) */
const isFinalization = (s) => FINALIZE.test(s) && !IMPERATIVE.test(String(s).replace(FINALIZE, ' '))
const asksForWork = (s) => IMPERATIVE.test(s)

module.exports = { VERSION, LIMITS, classify, planOf, taskTextOf, isFinalization, asksForWork }

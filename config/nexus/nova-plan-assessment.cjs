'use strict'

/**
 * nexus/nova-plan-assessment — the reviewer's side of the feature plan: what one review is asked about the Controller's plan items, and the Controller's validation of
 * the answer against the candidate's own bytes. Pure, and deliberately separate from nova-feature-plan: the independent review (N03) loads only this, so it can
 * neither read a request, nor write a plan version, nor derive that an item or a feature is complete.
 */

const crypto = require('node:crypto')

const LIMITS = Object.freeze({ items: 64, perReview: 10, refs: 3, quoteMin: 6, quoteMax: 400, pathChars: 200, noteChars: 120 })
const ASSESSMENT_SCHEMA = 'nexus.plan-assessment/1'
const STATUSES = Object.freeze(['met', 'unmet', 'uncertain', 'no-requirement'])
// prose proves only a requirement about prose: a file in which somebody wrote "done" is a claim, not a delivery
const PROSE_FILE = /\.(?:md|markdown|txt|rst|adoc|log)$/i
const ABOUT_PROSE = /\b(?:readme|docs?|documentation|document|documents|documented|changelog|guides?|notes?|licen[cs]e|instructions?|how[- ]?to|tutorials?|manual|faq|contributing|getting started|quick[- ]?start|usage (?:docs?|guide|instructions|examples?|section)|(?:setup|run|install(?:ation)?) (?:instructions|guide|steps|section))\b|\.(?:md|markdown|txt|rst|adoc)\b/i
const provesDelivery = (item, p) => !PROSE_FILE.test(p) || ABOUT_PROSE.test(item.text + ' ' + item.criteria.join(' '))
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex')

// ── the review section and its validation ────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** What one review is asked to assess (batched: never a request per item). */
function assessmentSpec(plan, items, mustHold) {
  return { schema: ASSESSMENT_SCHEMA, planVersion: plan.version, planDigest: plan.digest, items: items.slice(0, LIMITS.perReview).map((i) => ({ id: i.id, text: i.text, criteria: i.criteria, kind: i.kind, digest: i.digest, mustHold: mustHold.has(i.id) })) }
}
function renderSpec(spec) {
  return ['=== FEATURE PLAN ITEMS TO ASSESS (the Controller\'s plan; a separate duty from your verdict) ===',
    'Add "items" to your JSON object, with EXACTLY one entry for EVERY id below and no other id:',
    '"items":[{"id":"I1","status":"met"|"unmet"|"uncertain"|"no-requirement","evidence":[{"path":"<file>","quote":"<exact text copied from that file of the candidate>"} or {"check":"<checkId above>"} or {"deleted":"<path>"}],"note":"<short>"}]',
    'Use "met" only for what THIS candidate really contains, never because someone says it is done. For "met" give 1 to ' + LIMITS.refs + ' references; the Controller checks each one against the candidate, and one wrong reference invalidates the item. A quote is copied exactly, ' + LIMITS.quoteMin + ' to ' + LIMITS.quoteMax + ' characters, from the code or text that implements the item. "no-requirement" only where marked [background].',
    'An item whose code was ALREADY in the repository before this task (an unchanged file shown below) is "met" too: cite that code. Do not answer "uncertain" only because this task did not change it.',
    ...spec.items.map((i) => i.id + (i.kind === 'residual' ? ' [background]' : i.kind === 'invariant' ? ' [must keep holding]' : '') + ': ' + i.text + (i.criteria.length ? '\n' + i.criteria.map((c) => '   acceptance: ' + c).join('\n') : '')),
  ].join('\n')
}
const safePath = (p) => typeof p === 'string' && p.length > 0 && p.length <= LIMITS.pathChars && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '' || s === '.' || s === '..')
/**
 * Validate the reviewer's `items` against the plan spec and the candidate's OWN bytes. `files`/`base`: Map path -> { blob, mode } of live files (base null = unknown);
 * `read(path)`: the candidate file's text or null; `checks`: the deterministic results of this candidate. Returns the assessment as it is recorded: the status
 * and note are the model's statement; `refs[].ok`, blobs and `changed` are the Controller's deterministic findings. Any defect invalidates the entry.
 */
function validateAssessment(spec, raw, { files, base, read, checks, truncated }) {
  const problems = []
  if (truncated) problems.push('truncated')
  if (!Array.isArray(raw)) problems.push('items-missing')
  const list = Array.isArray(raw) ? raw : []
  const known = new Set(spec.items.map((i) => i.id)); const counts = new Map()
  for (const e of list) { const id = e && typeof e.id === 'string' ? e.id : null; if (!known.has(id)) problems.push('unknown-item'); else counts.set(id, (counts.get(id) || 0) + 1) }
  const entries = spec.items.map((item) => {
    const of = list.filter((e) => e && e.id === item.id); const base0 = { id: item.id, itemDigest: item.digest, status: null, valid: false, problem: null, refs: [], note: null }
    if (!of.length) return { ...base0, problem: 'assessment-missing' }
    if (counts.get(item.id) !== 1) return { ...base0, problem: 'assessment-ambiguous' }
    const e = of[0]
    if (!STATUSES.includes(e.status)) return { ...base0, problem: 'status-invalid' }
    const out = { ...base0, status: e.status, note: e.note === undefined ? null : clip(e.note, LIMITS.noteChars) }
    if (e.status === 'no-requirement') return item.kind === 'residual' ? { ...out, valid: true } : { ...out, problem: 'no-requirement-not-allowed' }
    if (e.status !== 'met') return { ...out, valid: true }
    const ev = Array.isArray(e.evidence) ? e.evidence : null
    if (!ev || !ev.length) return { ...out, problem: 'evidence-missing' }
    if (ev.length > LIMITS.refs) return { ...out, problem: 'too-many-references' }
    out.refs = ev.map((r) => {
      if (r && typeof r.check === 'string') { const k = (checks || []).find((c) => c.checkId === r.check); return { type: 'check', checkId: clip(r.check, 64), outcome: k ? k.outcome : null, ok: Boolean(k && k.outcome === 'pass' && k.checkId !== 'candidate-integrity') } }
      if (r && typeof r.deleted === 'string') { const p = r.deleted; return { type: 'deleted', path: clip(p, LIMITS.pathChars), ok: safePath(p) && Boolean(base && base.has(p)) && !files.has(p) } }
      const p = r && r.path; const q = r && typeof r.quote === 'string' ? r.quote.trim() : ''
      const f = safePath(p) ? files.get(p) : null; const text = f && q.length <= LIMITS.quoteMax && q.replace(/\s/g, '').length >= LIMITS.quoteMin ? read(p) : null
      return { type: 'code', path: clip(p, LIMITS.pathChars), quoteDigest: sha256(q), blob: f ? f.blob : null, changed: f && base ? !base.has(p) || base.get(p).blob !== f.blob : null, ok: typeof text === 'string' && text.includes(q) }
    })
    if (out.refs.some((r) => !r.ok)) return { ...out, problem: 'invalid-evidence-reference' }
    // a delivered change must cite code (or a removal) in the candidate; a check or prose alone never proves one. Code that already existed before this feature
    // counts: when the requirement is already in place, the item is met and is marked `preExisting` (the feature did not have to change it).
    if (item.kind === 'change' && !out.refs.some((r) => r.type === 'deleted' || (r.type === 'code' && provesDelivery(item, r.path)))) return { ...out, problem: 'no-code-content-cited' }
    if (item.kind === 'change') out.preExisting = !base ? null : !out.refs.some((r) => r.type === 'deleted' || (r.type === 'code' && r.changed === true && provesDelivery(item, r.path)))
    return { ...out, valid: true }
  })
  return { schema: ASSESSMENT_SCHEMA, basis: 'model-assessed, references checked by the Controller', planVersion: spec.planVersion, planDigest: spec.planDigest, usable: problems.length === 0, problems: [...new Set(problems)], entries }
}
/** Items the reviewer itself calls unmet although this candidate had to hold them: a rejection, whatever verdict it wrote. */
const contradictions = (spec, a) => a.entries.filter((e) => e.valid && e.status === 'unmet' && spec.items.some((i) => i.id === e.id && i.mustHold)).map((e) => e.id)

module.exports = { ASSESSMENT_SCHEMA, LIMITS, STATUSES, ABOUT_PROSE, provesDelivery, clip, sha256, assessmentSpec, renderSpec, validateAssessment, contradictions }

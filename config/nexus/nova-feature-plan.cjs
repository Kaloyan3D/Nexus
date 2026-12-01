'use strict'

/**
 * nexus/nova-feature-plan — the Controller-owned, versioned PLAN of a feature and the derivation of its completion. Pure: no I/O, no authority, no model.
 *
 * The plan is a fold over `plan_version` records of the lifecycle's hash-chained log. Only an authorized SUBMISSION produces one (the lifecycle writes it from the
 * user's own words): a submission ADDS items, or SUPERSEDES one by naming it (`[supersedes I2] …`). No record removes an item or makes it optional; a worker, a
 * reviewer and Sentry have no operation on the plan at all.
 *
 * Nothing stores "this item is complete". An item's state is DERIVED, on every read, from trusted journal records of the feature's own accepted candidates:
 *   pending      nothing accepted delivers it yet (or a file it names does not exist in the head candidate);
 *   implemented  an accepted candidate exists, but there is no sufficient, current verification evidence;
 *   blocked      the newest valid assessment says it is NOT met;
 *   verified     all of: a structured reviewer assessment `met` (model-based) whose every evidence reference the Controller checked against the candidate's own
 *                bytes (deterministic), the named files exist, a change item cites content the feature really changed, the deterministic checks of the head
 *                candidate passed, and the evidence still applies to the head candidate.
 * A worker's claim is not an input. The reviewer alone can never verify an item, and can always refuse one. Missing, ambiguous, truncated or malformed
 * assessments count as nothing.
 */

const crypto = require('node:crypto')
const Classification = require('./nova-work-classification.cjs')

const SCHEMA = 'nexus.feature-plan/1'
const ASSESSMENT_SCHEMA = 'nexus.plan-assessment/1'
const LIMITS = Object.freeze({ items: 64, perReview: 10, refs: 3, quoteMin: 6, quoteMax: 400, pathChars: 200, noteChars: 120 })
const STATUSES = Object.freeze(['met', 'unmet', 'uncertain', 'no-requirement'])
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex')
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))

// ── extraction ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const LIST = /^(\s*)(?:[-*•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/
const OBLIGATION = /\b(must|shall|should|needs? to|has to|have to|required|never|always|cannot|may not)\b/i
const INVARIANT = /^\s*(?:please\s+)?(?:no|keep|preserve|maintain|leave|avoid|do not|don't|never)\b|\b(?:must not|should not|still|existing (?:callers|tests|behaviou?r|api))\b/i
// a sentence that tells what the software does or uses states a requirement, even without an imperative: only plain background may be dismissed by a reviewer
const SPECIFIES = /\b(?:returns?|accepts?|rejects?|throws?|raises?|responds?|supports?|handles?|validates?|displays?|shows?|prints?|outputs?|logs?|stores?|persists?|emits?|exits?|sorts?|parses?|exports?|implements?|prevents?|allows?|limits?|uses?|use|test|document|call|include|exclude|set|return|no longer|only|at (?:most|least))\b/i
const NEGATIVE = /\b(?:do not|don't|never|must not|should not|avoid|without)\b/i
const REMOVAL = /\b(?:remove|delete|drop|rename|move)\b/i
const OPTIONAL = /^\(?\s*optional(?:ly)?\s*\)?\s*[:,)\s-]/i
const ANNOUNCEMENT = /\b(?:over (?:several|multiple|a few) (?:requests|messages|steps|turns)|in (?:several|multiple) (?:requests|steps|phases|stages)|in later requests)\b/i
const SUPERSEDES = /^\s*(?:\[\s*supersedes\s+(I\d+)\s*\]|supersedes?\s+(I\d+)\s*:)\s*/i
const FILE = /(?:^|[\s"'`(,])((?:[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|py|rb|go|rs|java|kt|c|h|cc|cpp|cs|php|swift|sh|sql|yml|yaml|toml|html|css|scss|txt|xml))(?=$|[\s"'`),:;!?]|\.(?:\s|$))/gi
// prose proves only a requirement about prose: a file in which somebody wrote "done" is a claim, not a delivery
const PROSE_FILE = /\.(?:md|markdown|txt|rst|adoc|log)$/i
const ABOUT_PROSE = /\b(?:readme|docs?|documentation|document|changelog|guide|notes?|licen[cs]e)\b|\.(?:md|markdown|txt|rst|adoc)\b/i
const provesDelivery = (item, p) => !PROSE_FILE.test(p) || ABOUT_PROSE.test(item.text + ' ' + item.criteria.join(' '))
const PRODUCT_NAMES = new Set(['node.js', 'next.js', 'vue.js', 'nuxt.js', 'express.js', 'react.js', 'three.js', 'd3.js', 'nest.js', 'ember.js', 'backbone.js'])
const sentencesOf = (text) => String(text).split(/(?<=[.!?])\s+(?=[A-Z0-9"'`([/])|\n+/).map((s) => s.trim()).filter((s) => s.replace(/[^\p{L}\p{N}]/gu, '').length > 1)

/** Files the requirement names (a deterministic anchor). A negative requirement ("do not touch x.js") names no deliverable. */
function artifactsOf(text) {
  if (NEGATIVE.test(text)) return []
  return [...new Set([...String(text).matchAll(FILE)].map((m) => m[1]).filter((p) => !PRODUCT_NAMES.has(p.toLowerCase())))].slice(0, 12)
}
const kindOf = (text) => (INVARIANT.test(text) ? 'invariant' : 'change')

/**
 * Every requirement of one submission, from the user's own words: list items (nested bullets are their acceptance criteria), and each sentence outside a list that
 * asks for or obliges something. What is left over (background) becomes ONE `residual` item, so nothing the user wrote is silently dropped from the plan.
 */
function extract(text) {
  const lines = String(text).split('\n'); const out = []; const prose = []; const residual = []
  let cur = null; let fence = false; let lead = -1
  const nextIsList = (i) => { for (let j = i + 1; j < lines.length; j += 1) { if (!lines[j].trim()) continue; return LIST.test(lines[j]) } return false }
  lines.forEach((line, i) => {
    if (/^\s*```/.test(line)) { fence = !fence; if (cur) cur.text += '\n' + line; else residual.push(line); return }
    if (fence) { if (cur) cur.text += '\n' + line; else residual.push(line); return }
    const m = LIST.exec(line)
    if (m) {
      const indent = m[1].replace(/\t/g, '    ').length
      if (cur && lead >= 0 && indent > lead) cur.criteria.push(m[2].trim())
      else { lead = indent; cur = { text: m[2].trim(), criteria: [] }; out.push(cur) }
      return
    }
    if (!line.trim()) { if (!nextIsList(i)) { cur = null; lead = -1 } return }
    if (cur && /^\s{2,}\S/.test(line)) { if (cur.criteria.length) cur.criteria[cur.criteria.length - 1] += ' ' + line.trim(); else cur.text += ' ' + line.trim(); return }
    cur = null; lead = -1
    if (/:\s*$/.test(line) && nextIsList(i)) { const head = sentencesOf(line); if (head.length > 1) prose.push(...head.slice(0, -1)); return }   // a list's lead-in
    prose.push(...sentencesOf(line))
  })
  for (const s of prose) {
    if (Classification.isFinalization(s)) continue
    if (ANNOUNCEMENT.test(s)) { residual.push(s); continue }   // "we are going to build … over several requests" opens the scope; it is not itself a deliverable
    if (Classification.asksForWork(s) || OBLIGATION.test(s) || INVARIANT.test(s) || NEGATIVE.test(s) || SPECIFIES.test(s) || SUPERSEDES.test(s)) out.push({ text: s, criteria: [] })
    else residual.push(s)
  }
  const items = out.map((x) => {
    const sup = SUPERSEDES.exec(x.text); const body = sup ? x.text.slice(sup[0].length).trim() : x.text
    return { text: body, criteria: x.criteria, kind: kindOf(body), required: !OPTIONAL.test(body), supersedes: sup ? (sup[1] || sup[2]).toUpperCase() : null }
  }).filter((x) => x.text)
  const rest = residual.map((s) => s.trim()).filter(Boolean)
  if (!items.length && rest.length) return [{ text: rest.join('\n'), criteria: [], kind: 'change', required: true, supersedes: null }]
  if (rest.length) items.push({ text: rest.join('\n'), criteria: [], kind: 'residual', required: true, supersedes: null })
  return items
}

// ── the versioned plan ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const itemDigest = (i) => sha256(canonical({ id: i.id, text: i.text, criteria: i.criteria, kind: i.kind, required: i.required }))
const planDigest = (version, items) => sha256(canonical({ schema: SCHEMA, version, items: items.map((i) => [i.id, i.digest, i.supersededBy || null]) }))
const empty = () => ({ ok: true, problem: null, version: 0, digest: null, scope: null, items: [], submissions: [] })

/**
 * The next plan version for one submission: its items get the next stable ids (I1, I2, …: never reused, never renumbered); an item that names another one supersedes
 * it. Deterministic, so a restart rebuilds exactly the same record.
 */
function nextVersion(plan, { submissionId, prompt, scope }) {
  const found = extract(prompt); let n = plan.items.length
  const added = []; const superseded = []
  for (const x of found) {
    const item = { id: 'I' + (n += 1), text: x.text, criteria: x.criteria, kind: x.kind, required: x.required, artifacts: artifactsOf(x.text), submissionId }
    item.digest = itemDigest(item); added.push(item)
    if (x.supersedes) {
      const target = plan.items.find((i) => i.id === x.supersedes && !i.supersededBy)
      if (!target || superseded.some((s) => s.id === x.supersedes)) return { ok: false, code: 'PLAN_SUPERSESSION_UNKNOWN', message: 'the request supersedes ' + x.supersedes + ', which is not an open requirement of this feature' }
      superseded.push({ id: x.supersedes, by: item.id })
    }
  }
  if (n > LIMITS.items) return { ok: false, code: 'PLAN_TOO_LARGE', message: 'a feature plan has at most ' + LIMITS.items + ' requirements; this request would make it ' + n }
  const version = plan.version + 1
  const rec = { schema: SCHEMA, version, submissionId, scope: version === 1 ? scope : plan.scope, added, superseded }
  const next = apply(plan, rec, true)
  return next.ok ? { ok: true, record: { ...rec, planDigest: next.digest } } : { ok: false, code: 'PLAN_INVALID', message: next.problem }
}
function apply(plan, r, building = false) {
  const bad = (problem) => ({ ...plan, ok: false, problem })
  if (!r || r.schema !== SCHEMA || r.version !== plan.version + 1 || !Array.isArray(r.added) || !Array.isArray(r.superseded)) return bad('plan-record-invalid')
  if (plan.submissions.includes(r.submissionId)) return bad('plan-submission-repeated')
  if (!['closed', 'open', 'unresolved'].includes(r.scope) || (plan.scope && plan.scope !== r.scope)) return bad('plan-scope-invalid')
  const items = plan.items.map((i) => ({ ...i }))
  for (const a of r.added) {
    if (a.id !== 'I' + (items.length + 1) || a.submissionId !== r.submissionId || a.digest !== itemDigest(a) || canonical(a.artifacts) !== canonical(artifactsOf(a.text))) return bad('plan-item-invalid:' + clip(a.id, 8))
    items.push({ ...a, supersededBy: null })
  }
  for (const s of r.superseded) {
    const t = items.find((i) => i.id === s.id); const by = r.added.find((i) => i.id === s.by)
    // a requirement is replaced only by a requirement: superseding never turns a required item into an optional one
    if (!t || t.supersededBy || !by || t.submissionId === r.submissionId || (t.required && !by.required)) return bad('plan-supersession-invalid:' + clip(s.id, 8))
    t.supersededBy = by.id
  }
  const digest = planDigest(r.version, items)
  if (!building && r.planDigest !== digest) return bad('plan-digest-mismatch')
  return { ok: true, problem: null, version: r.version, digest, scope: r.scope, items, submissions: [...plan.submissions, r.submissionId] }
}
/** The authoritative plan: the fold over the log's plan records. Anything inconsistent makes the whole plan unusable (fail closed), never a partial one. */
const next = (plan, record) => apply(plan, record)
function fold(records) { let p = empty(); for (const r of records) if (r.type === 'plan_version') { p = apply(p, r); if (!p.ok) return p } return p }
const openItems = (plan) => plan.items.filter((i) => !i.supersededBy)
const requiredItems = (plan) => openItems(plan).filter((i) => i.required)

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
    // a delivered change must cite content the feature itself changed (or removed); a check alone never proves one
    if (item.kind === 'change' && !out.refs.some((r) => r.type === 'deleted' || (r.type === 'code' && r.changed === true && provesDelivery(item, r.path)))) return { ...out, problem: base ? 'no-changed-content-cited' : 'feature-baseline-unavailable' }
    return { ...out, valid: true }
  })
  return { schema: ASSESSMENT_SCHEMA, basis: 'model-assessed, references checked by the Controller', planVersion: spec.planVersion, planDigest: spec.planDigest, usable: problems.length === 0, problems: [...new Set(problems)], entries }
}
/** Items the reviewer itself calls unmet although this candidate had to hold them: a rejection, whatever verdict it wrote. */
const contradictions = (spec, a) => a.entries.filter((e) => e.valid && e.status === 'unmet' && spec.items.some((i) => i.id === e.id && i.mustHold)).map((e) => e.id)

// ── evidence applicability ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const live = (m, p) => m.files.has(p)
const same = (a, b) => Boolean(a && b) && a.blob === b.blob && (a.mode || null) === (b.mode || null) && (a.target || null) === (b.target || null)
function closure(graph, from) {
  const out = new Set(); const stack = [...from]
  while (stack.length) { const p = stack.pop(); for (const q of (graph && graph.imports.get(p)) || []) if (!out.has(q)) { out.add(q); stack.push(q) } }
  return out
}
function changedBetween(a, b) { const out = new Set(); for (const [p, e] of a.files) if (!same(e, b.files.get(p))) out.add(p); for (const p of b.files.keys()) if (!live(a, p)) out.add(p); return out }
/** Why evidence taken on candidate `from` no longer holds on `to`, or null. `buildConfig(path)`: dependency/build configuration (affects everything). */
function staleReason(item, entry, from, to, buildConfig) {
  if (from.snapshotDigest === to.snapshotDigest) return null
  if (entry.status === 'no-requirement') return null          // a statement about the user's words, not about the code
  const changed = changedBetween(from, to); if (!changed.size) return null
  if (item.kind !== 'change') return 'candidate-changed'      // "keep … working" and background are judged on the whole candidate
  for (const p of changed) if (buildConfig(p)) return 'build-or-dependency-config-changed'
  const bound = [...new Set([...entry.refs.filter((r) => r.path).map((r) => r.path), ...resolveArtifacts(item, from)])]
  for (const p of bound) if (changed.has(p)) return 'evidence-file-changed:' + clip(p, 80)
  for (const g of [from, to]) {
    if (!g.graph || g.graph.truncated || bound.some((p) => g.graph.unanalyzed.has(p))) return 'dependencies-unknown'
    for (const p of closure(g.graph, bound)) if (changed.has(p)) return 'dependency-changed:' + clip(p, 80)
  }
  return null
}
const resolveArtifacts = (item, m) => item.artifacts.flatMap((a) => (live(m, a) ? [a] : [...m.files.keys()].filter((p) => !a.includes('/') && p.endsWith('/' + a))))
function missingArtifacts(item, m, base) {
  return item.artifacts.filter((a) => { const has = (x) => Boolean(x) && (live(x, a) || (!a.includes('/') && [...x.files.keys()].some((p) => p.endsWith('/' + a)))); return !has(m) && !(REMOVAL.test(item.text) && has(base)) })
}

// ── the derived state ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * @param {object} x
 * @param x.plan the folded plan; x.sources: the feature's verifications in order, each { order, role, taskId, submissionId, candidate, planId, passed, independent,
 *   checks:[{checkId,outcome}], assessment|null, accepted }; x.head the candidate judged { candidateId, snapshotDigest }; x.snapshot(digest) -> { files, graph, snapshotDigest } or null
 * @param x.sentry what the feature ledger holds for the head candidate (profile, disposition, revision): recorded with every item, decided by the adaptive policy alone
 * @param x.base the snapshot digest before the feature; x.buildConfig(path)
 */
function evaluate({ plan, sources, head, snapshot, base, buildConfig = () => false, headChecks = null, sentry = null }) {
  const headSnap = head ? snapshot(head.snapshotDigest) : null; const baseSnap = base ? snapshot(base) : null
  const headSource = head ? [...sources].reverse().find((s) => s.candidate.snapshotDigest === head.snapshotDigest && s.accepted && s.passed) : null
  const deterministic = headChecks || (headSource ? headSource.checks : [])   // `headChecks`: the candidate under review right now (its results are recorded, its verdict is not)
  const checksPass = Boolean(headChecks || headSource) && deterministic.length > 0 && deterministic.every((c) => c.outcome === 'pass')
  const items = openItems(plan).map((item) => {
    const out = { id: item.id, text: item.text, criteria: item.criteria, kind: item.kind, required: item.required, submissionId: item.submissionId, digest: item.digest, state: 'pending', reasons: [], candidate: null, evidence: { deterministic: [], model: null, sentry } }
    const delivered = sources.some((s) => s.accepted && s.passed && s.submissionId === item.submissionId)
    const last = [...sources].reverse().map((s) => ({ s, e: s.accepted && s.passed && s.independent && s.assessment ? s.assessment.entries.find((e) => e.id === item.id && e.itemDigest === item.digest) : null })).filter((x) => x.e)
    const problem = (x) => (!x.s.assessment.usable ? 'assessment-' + x.s.assessment.problems[0] : x.e.problem)
    const substantive = last.find((x) => x.s.assessment.usable && x.e.valid)
    if (!headSnap) { out.reasons.push('no-readable-head-candidate'); return out }
    const missing = missingArtifacts(item, headSnap, baseSnap)
    if (!substantive) {
      if (delivered && !missing.length) out.state = 'implemented'
      out.reasons.push(...missing.map((a) => 'file-missing:' + clip(a, 80)), last.length ? problem(last[0]) : 'not-assessed'); return out
    }
    const { s, e } = substantive
    out.candidate = { candidateId: s.candidate.candidateId, snapshotDigest: s.candidate.snapshotDigest }
    out.evidence.model = { basis: 'independent-review', status: e.status, taskId: s.taskId, planId: s.planId, planVersion: s.assessment.planVersion, note: e.note }
    out.evidence.deterministic = [...deterministic.map((c) => ({ type: 'check', checkId: c.checkId, outcome: c.outcome })), ...e.refs.map(({ ok, ...r }) => ({ ...r, basis: 'reference-checked-by-the-controller' })), ...resolveArtifacts(item, headSnap).map((p) => ({ type: 'file', path: p, blob: headSnap.files.get(p).blob }))]
    if (e.status === 'unmet') { out.state = 'blocked'; out.reasons.push('assessed-unmet'); return out }
    out.state = 'implemented'
    if (e.status === 'uncertain') out.reasons.push('assessed-uncertain')
    const from = snapshot(s.candidate.snapshotDigest)
    const stale = from ? staleReason(item, e, from, headSnap, buildConfig) : 'evidence-candidate-unreadable'
    if (stale) out.reasons.push('evidence-stale:' + stale)
    if (last[0] !== substantive && last[0].s.order > s.order && stale) out.reasons.push(problem(last[0]))
    if (missing.length) { out.state = 'pending'; out.reasons.push(...missing.map((a) => 'file-missing:' + clip(a, 80))) }
    if (item.kind === 'change' && !e.refs.some((r) => (r.type === 'deleted' && baseSnap && live(baseSnap, r.path) && !live(headSnap, r.path)) || (r.type === 'code' && provesDelivery(item, r.path) && baseSnap && live(headSnap, r.path) && !same(baseSnap.files.get(r.path), headSnap.files.get(r.path))))) out.reasons.push(baseSnap ? 'no-change-in-the-feature' : 'feature-baseline-unavailable')
    if (!checksPass) out.reasons.push('deterministic-checks-not-passed')
    if (!out.reasons.length) out.state = 'verified'
    return out
  })
  const required = items.filter((i) => i.required); const counts = { required: required.length, pending: 0, implemented: 0, verified: 0, blocked: 0 }; for (const i of required) counts[i.state] += 1
  const digest = sha256(canonical({ plan: plan.digest, head: head && head.snapshotDigest, items: items.map((i) => [i.id, i.digest, i.state, i.reasons, i.candidate, i.evidence]) }))
  return { planVersion: plan.version, planDigest: plan.digest, head: head || null, items, counts, allVerified: required.length > 0 && counts.verified === required.length, digest, headSource: headSource ? { taskId: headSource.taskId, planId: headSource.planId } : null }
}

module.exports = { SCHEMA, ASSESSMENT_SCHEMA, LIMITS, extract, artifactsOf, nextVersion, next, fold, empty, openItems, requiredItems, assessmentSpec, renderSpec, validateAssessment, contradictions, staleReason, evaluate, planDigest, itemDigest, sha256, canonical }

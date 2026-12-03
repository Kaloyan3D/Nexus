'use strict'

/**
 * nexus/sentry-revalidation — which OPEN Sentry findings a newly published repair revision may have affected (pure, no I/O, no authority).
 *
 * The defect it answers: a finding changes state only through a revision-bound retest verdict, and the repair lifecycle retested only the findings of the cycle that
 * produced the revision. A later repair could fix a DIFFERENT open finding incidentally (same file, or a file it imports); that finding then stayed `outstanding`,
 * kept blocking and spent repair budget on code that was already correct.
 *
 * This module only NAMES candidates for an independent Sentry retest. Its signals (a changed location, a changed transitive import, an unlocatable finding) are
 * conservative reasons to ASK, never evidence that a finding is fixed: a finding closes only on an accepted retest verdict bound to the new revision (the ledger's
 * own rule). It never acknowledges, suppresses, downgrades or re-triages anything, and it never calls Sentry. See docs/architecture/NEXUS-NOVA-REVISION-AWARE-REVALIDATION-DESIGN.md.
 */

const OPEN = Object.freeze(['outstanding', 'still-reproduces', 'retest-inconclusive'])   // the ledger's OPEN_FINDING
const SEV = Object.freeze({ critical: 5, high: 4, medium: 3, low: 2, info: 1 })
const RETEST_MAX = 12                                                                     // sentry-contract RETEST_MAX: one retest takes at most this many findings
const MAX_CHANGED = 400                                                                   // a pathological diff is not walked
const MAX_CLOSURE = 2000                                                                  // nor a pathological import graph

const asSet = (v) => (v instanceof Set ? v : new Set(Array.isArray(v) ? v : []))
const pathsOf = (f) => (Array.isArray(f && f.locations) ? f.locations.map((l) => (l && typeof l.path === 'string' ? l.path : '')).filter(Boolean) : [])

/** Everything `from` imports, directly or transitively (bounded, cycle-safe). `graph.imports` is the candidate's own import graph (Map<path, Set<path>>). */
function transitiveImports(graph, from) {
  const out = new Set(); const stack = [from]
  while (stack.length && out.size < MAX_CLOSURE) {
    const p = stack.pop(); const next = graph && graph.imports && typeof graph.imports.get === 'function' ? graph.imports.get(p) : null
    for (const q of next || []) if (!out.has(q) && q !== from) { out.add(q); stack.push(q) }
  }
  return out
}

/** The newest revision the finding was evidenced on: its last retest's, else its source run's. `null` when unknown (then it is never treated as current). */
function evidenceRevisionOf(f, runs) {
  if (f && f.retest && f.retest.revisionId) return f.retest.revisionId
  const run = f && runs && runs[f.runId]
  return run && run.revisionId ? run.revisionId : null
}

/**
 * @param {{ findings: Array<object>, runs?: object, changedPaths?: string[], changedSince?: (finding: object) => string[], graph?: object, headRevisionId: string, exclude?: Iterable<string>, ownCount?: number, limit?: number }} input
 *   findings: the ledger view's finding records (key, state, severity, triage, locations, runId, retest); runs: the ledger view's `runs` (revisionId by runId)
 * @returns {{ selected: Array<{ key: string, reasons: string[] }>, omitted: string[], skipped: Array<{ key: string, why: string }> }}
 */
function selectRevalidation(input) {
  const empty = { selected: [], omitted: [], skipped: [] }
  if (!input || !Array.isArray(input.findings) || !input.headRevisionId) return empty
  const clean = (arr) => (Array.isArray(arr) ? arr : []).filter((p) => typeof p === 'string' && p).slice(0, MAX_CHANGED)
  const changed = clean(input.changedPaths)
  // `changedSince(finding)` (optional) gives the paths changed AFTER that finding's evidence (cumulative over several revisions); without it one global list applies
  const perFinding = typeof input.changedSince === 'function' ? input.changedSince : null
  if (!perFinding && !changed.length) return empty       // nothing changed: there is no reason to ask again
  const exclude = asSet(input.exclude ? [...input.exclude] : [])
  const room = Math.max(0, Math.min(input.limit === undefined ? RETEST_MAX : input.limit, RETEST_MAX) - (input.ownCount || 0))
  const skipped = []; const picked = []
  for (const f of input.findings) {
    if (!f || typeof f.key !== 'string') continue
    if (exclude.has(f.key)) continue                                                       // the cycle's own findings were just retested
    if (!OPEN.includes(f.state)) continue                                                  // resolved or acknowledged: closed by the ledger's own rules
    const rev = evidenceRevisionOf(f, input.runs)
    if (rev === input.headRevisionId) { skipped.push({ key: f.key, why: 'already-evidenced-on-this-revision' }); continue }   // current evidence: never asked twice
    const locs = pathsOf(f); const reasons = []
    const mine = perFinding ? clean(perFinding(f)) : changed
    if (!mine.length) continue                                                              // nothing changed since this finding's evidence
    const changedSet = new Set(mine)
    if (!locs.length) reasons.push('no-location')
    else {
      if (locs.some((p) => changedSet.has(p))) reasons.push('location-changed')
      else if (locs.some((p) => { const deps = transitiveImports(input.graph, p); return mine.some((c) => deps.has(c)) })) reasons.push('dependency-changed')
    }
    if (!reasons.length) continue                                                           // unrelated to every changed file
    picked.push({ f, reasons })
  }
  picked.sort((a, b) => (SEV[b.f.severity] || 0) - (SEV[a.f.severity] || 0) || ((a.f.triage && a.f.triage.class) === 'actionable' ? 0 : 1) - ((b.f.triage && b.f.triage.class) === 'actionable' ? 0 : 1) || (a.f.key < b.f.key ? -1 : a.f.key > b.f.key ? 1 : 0))
  const selected = picked.slice(0, room).map((x) => ({ key: x.f.key, reasons: x.reasons }))
  return { selected, omitted: picked.slice(room).map((x) => x.f.key), skipped }
}

module.exports = { selectRevalidation, transitiveImports, evidenceRevisionOf, OPEN, RETEST_MAX }

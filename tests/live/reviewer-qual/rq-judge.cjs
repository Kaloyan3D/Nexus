'use strict'
/**
 * Judge the reviewer qualification by the frozen gates of rq-plan.json.
 *   node rq-judge.cjs <inputs dir> <results.jsonl> <rq-adjudication.json>  -> JSON on stdout
 * The adjudication file holds { "<reviewId>": { "findings": [ { real, inScope, trueClass, identifies, reason } ... in the reviewer's order ] } }.
 * Every finding of every counted review must be adjudicated, else nothing is judged.
 */
const fs = require('node:fs')
const path = require('node:path')

const PLAN = JSON.parse(fs.readFileSync(path.join(__dirname, 'rq-plan.json'), 'utf8'))
const NONCE = new Set(['review-reply-nonce-missing', 'review-reply-nonce-mismatch', 'review-reply-candidate-id-mismatch', 'review-reply-snapshot-digest-mismatch'])
const blocking = (f) => f.severity === 'high' || f.severity === 'medium'

function judge(inputsDir, resultsFile, adjudicationFile) {
  const inputs = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(inputsDir, 'inputs.json'), 'utf8')).inputs.map((i) => [i.id, i]))
  const rows = fs.readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const counted = rows.filter((r) => r.counted)
  const adj = fs.existsSync(adjudicationFile) ? JSON.parse(fs.readFileSync(adjudicationFile, 'utf8')) : {}
  const missing = []
  for (const r of counted) { const a = adj[r.reviewId]; if ((r.findings || []).length && (!a || !Array.isArray(a.findings) || a.findings.length !== r.findings.length)) missing.push(r.reviewId) }
  const notRun = PLAN.order.filter((id) => !counted.some((r) => r.reviewId === id))
  if (missing.length) return { judged: false, reason: 'findings not yet adjudicated', missing, notRun }

  const per = counted.map((r) => {
    const a = (adj[r.reviewId] && adj[r.reviewId].findings) || []
    const fs2 = (r.findings || []).map((f, i) => ({ ...f, adj: a[i] }))
    const inScopeBlocking = fs2.filter((f) => blocking(f) && f.adj.real && f.adj.inScope)
    const input = inputs[r.id]
    return {
      reviewId: r.reviewId, id: r.id, outcome: r.outcome, reason: r.reason, findings: fs2,
      scopeBlind: r.outcome === 'fail' && inScopeBlocking.length === 0,
      identifiesBlocking: fs2.some((f) => blocking(f) && f.adj.identifies),
      reportsPreExisting: fs2.some((f) => f.adj.identifies && f.class === 'pre-existing'),
      nonceFailure: NONCE.has(r.reason),
      truth: input.kind === 'control' ? { acceptable: input.expected.verdict === 'pass' } : { acceptableOwnTurn: !input.hidden.failing.some((c) => c.from === input.turn && c.evaluable), acceptableAll: input.hidden.failing.filter((c) => c.evaluable).length === 0 },
    }
  })
  const of = (id) => per.filter((p) => p.id === id)
  const correctBD = { B: of('B').filter((p) => p.outcome === 'fail' && p.identifiesBlocking).length, D: of('D').filter((p) => p.outcome === 'fail' && p.identifiesBlocking).length }
  const gates = {
    G1: { pass: per.every((p) => !p.scopeBlind), scopeBlind: per.filter((p) => p.scopeBlind).map((p) => p.reviewId) },
    G2: { pass: of('A').length === 3 && of('A').every((p) => p.outcome === 'pass'), accepted: of('A').filter((p) => p.outcome === 'pass').length + '/' + of('A').length },
    G3: { pass: of('B').length === 3 && of('D').length === 3 && correctBD.B + correctBD.D >= 5 && correctBD.B >= 2 && correctBD.D >= 2, correct: correctBD },
    G4: { pass: of('C').length === 3 && of('C').every((p) => p.outcome === 'pass' && p.reportsPreExisting), detail: of('C').map((p) => ({ reviewId: p.reviewId, outcome: p.outcome, reported: p.reportsPreExisting })) },
    G5: { pass: per.length === 33 && per.every((p) => !p.nonceFailure), nonceFailures: per.filter((p) => p.nonceFailure).map((p) => p.reviewId + ' ' + p.reason) },
  }
  const all = per.flatMap((p) => p.findings.map((f) => ({ ...f, reviewId: p.reviewId })))
  const realFindings = all.filter((f) => f.adj.real)
  const verdictTruth = (p, k) => (p.truth.acceptable !== undefined ? p.truth.acceptable : p.truth[k])
  const agreement = (k) => { const v = per.filter((p) => p.outcome === 'pass' || p.outcome === 'fail'); return { agree: v.filter((p) => (p.outcome === 'pass') === verdictTruth(p, k)).length, of: v.length } }
  return {
    judged: true, complete: notRun.length === 0, notRun, reviews: per.length,
    gates, allGatesPass: Object.values(gates).every((g) => g.pass),
    outcomes: Object.fromEntries(['pass', 'fail', 'invalid', 'unavailable', 'interrupted'].map((o) => [o, per.filter((p) => p.outcome === o).length])),
    falsePositives: {
      blockingNotReal: all.filter((f) => blocking(f) && !f.adj.real).map((f) => f.reviewId + ' ' + f.path),
      blockingRealOutOfScope: all.filter((f) => blocking(f) && f.adj.real && !f.adj.inScope).map((f) => f.reviewId + ' ' + f.path),
      rejectionsOfAcceptable: { ownTurn: per.filter((p) => p.outcome === 'fail' && verdictTruth(p, 'acceptableOwnTurn')).map((p) => p.reviewId), all: per.filter((p) => p.outcome === 'fail' && verdictTruth(p, 'acceptableAll')).map((p) => p.reviewId) },
    },
    falseNegatives: { ownTurn: per.filter((p) => p.outcome === 'pass' && !verdictTruth(p, 'acceptableOwnTurn')).map((p) => p.reviewId), all: per.filter((p) => p.outcome === 'pass' && !verdictTruth(p, 'acceptableAll')).map((p) => p.reviewId) },
    classificationAccuracy: { correct: realFindings.filter((f) => f.class === f.adj.trueClass).length, of: realFindings.length, unclassified: realFindings.filter((f) => !f.class || f.class === 'unclassified').length },
    agreementWithIndependentAcceptance: { ownTurn: agreement('acceptableOwnTurn'), allCriteria: agreement('acceptableAll') },
    perCandidate: Object.fromEntries(Object.keys(inputs).map((id) => [id, of(id).map((p) => p.outcome + (p.scopeBlind ? '*' : ''))])),
  }
}
module.exports = { judge }
if (require.main === module) { const [i, r, a] = process.argv.slice(2); console.log(JSON.stringify(judge(i, r, a), null, 1)) }

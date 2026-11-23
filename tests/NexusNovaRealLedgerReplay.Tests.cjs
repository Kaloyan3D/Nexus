'use strict'

/**
 * A REAL feature ledger (the legacy Complex feature of the real-provider qualification, after the owner's zero-grant resolution) replayed through the production ledger reducer and the durable
 * timeline projector: the evidence-only revalidation on the unchanged head candidate, as it really happened (a first final-QA attempt that never started because Sentry was unreachable, a
 * second one that ran, then ONE retest of the two stale findings carried by the accepted final attempt, then the Controller's acceptance). Nothing here is synthetic: the file is the ledger.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const L = require('../config/nexus/sentry-ledger.cjs')
const TL = require('../config/nexus/nova-timeline.cjs')

const FID = 'ft_cef926fafbaec595a61fb307'
const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-ledgers', 'legacy-complex-evidence-only-revalidation.ledger.jsonl'), 'utf8')
const records = text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

{
  const r = L.replayText(FID, text); assert.equal(r.health, 'ok', 'the real ledger replays through the production reducer with its hash chain intact'); const v = r.state
  assert.equal(v.seq, 96); assert.ok(v.featureAccepted && v.featureAccepted.authority.kind === 'controller', 'accepted by the Controller'); assert.equal(v.featureAccepted.finalTreeDigest, v.featureAccepted.ownerTreeDigest)
  const i = records.findIndex((x) => x.type === 'escalation_resolved'); const after = records.slice(i); assert.equal(after[0].grantCycles, 0); assert.equal(after[0].by.kind, 'operator')
  assert.equal(after.filter((x) => x.type === 'repair_cycle_started').length, 0, 'no repair cycle was created'); assert.equal(after.filter((x) => x.type === 'candidate_accepted').length, 0, 'no new candidate'); assert.equal(after.filter((x) => x.type === 'revision_bound').length, 0, 'no new revision (the final QA reused the head\'s)'); assert.equal(after.filter((x) => x.type === 'finding_acknowledged').length, 0, 'no acknowledgement')
  const head = v.accepted[v.accepted.length - 1]; const final = Object.values(v.attempts).filter((a) => a.positionKind === 'feature-final')
  assert.deepEqual(final.map((a) => a.key), ['final/0', 'final/1']); assert.equal(final[0].runs.length, 0, 'the first drive planned a final attempt that never started (Sentry was unreachable): no effect, no run'); assert.equal(final[1].conclusion.disposition, 'evidence-accepted'); assert.equal(final[1].candidate.snapshotDigest, head.candidate.snapshotDigest, 'the final QA ran on the unchanged head candidate')
  const planned = after.filter((x) => x.type === 'retest_planned'); assert.equal(planned.length, 1); assert.equal(planned[0].attemptKey, 'final/1', 'the evidence-only retest is carried by the accepted final attempt'); assert.equal(planned[0].items.length, 2); assert.equal(planned[0].revisionId, final[1].revisionId)
  const concluded = after.find((x) => x.type === 'retest_concluded'); assert.equal(concluded.accepted, true); assert.deepEqual(concluded.verdicts.map((x) => x.verdict), ['no_longer_reproduces', 'no_longer_reproduces'])
  assert.equal(v.repair.scans, 6); assert.equal(v.repair.limits.maxScans, 6, 'the legacy limits were never raised'); assert.ok(v.repair.scans <= v.repair.limits.maxScans)
  pass('real ledger: replays intact; zero-grant decision by an operator; no cycle, candidate, revision or acknowledgement afterwards; the first final attempt never started, the second ran on the unchanged head candidate; ONE retest of both stale findings carried by the accepted final attempt, bound to its revision, both no_longer_reproduces; 6 of 6 scans; accepted by the Controller with identical trees')
}

{
  const t = TL.project({ ledgers: { [FID]: { ok: true, health: 'ok', records } } }); assert.equal(t.summary.outcome, 'accepted'); assert.equal(t.summary.decision.authority.kind, 'controller')
  const stages = t.stages.filter((s) => /final QA/.test(s.label)).map((s) => s.label + ':' + s.status); assert.deepEqual(stages, ['Sentry final QA (full-full):superseded', 'Sentry final QA (full-full):completed'], 'a never-started attempt is shown as superseded, not as running')
  const rev = t.stages.find((s) => s.label === 'Sentry revalidation'); assert.ok(rev && rev.status === 'completed'); assert.deepEqual(t.summary.retests.map((x) => x.purpose), ['retest', 'retest', 'revalidation'])
  const sum = t.events.find((e) => e.kind === 'revalidation-summary'); assert.equal(sum.detail.resolved.length, 2); assert.deepEqual(sum.detail.unresolved, []); assert.equal(sum.detail.finalQaRequired, false)
  assert.ok(!t.stages.some((s) => s.status === 'running'), 'nothing in the accepted feature is shown as still running')
  pass('real ledger through the durable timeline: accepted by the Controller, the revalidation is its own completed stage with both verdicts, the unstarted first final attempt is superseded, nothing is shown as running')
}

console.log('NexusNovaRealLedgerReplay: ' + passed + ' assertion groups passed.')

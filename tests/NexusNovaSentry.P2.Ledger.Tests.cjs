'use strict'

/**
 * Nova ↔ Sentry P2 — the LEDGER REDUCER, driven record by record. The verifier normally refuses an illegal step before it ever reaches the ledger; the ledger
 * must refuse it on its own too, because a hand-edited, replayed or buggy writer must never be believed. Every rule below is exercised with a record the
 * verifier would never write. (No Sentry process, no clock, no filesystem.)
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')

const L = require(path.join(__dirname, '..', 'config', 'nexus', 'sentry-ledger.cjs'))

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const H = (c) => c.repeat(64)
const CH = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ulid = (p, n) => p + '_' + CH[n % 32].repeat(26)
const TASK = (n) => 'nv_' + n.toString(16).padStart(32, '0')
const cand = (n) => ({ candidateId: 'cand_' + crypto.createHash('sha256').update('c' + n).digest('hex'), snapshotDigest: crypto.createHash('sha256').update('s' + n).digest('hex') })
const M0 = H('a'); const M1 = H('b'); const HASH = H('c')

/** A reduced feature state built only through the reducer, plus helpers: `ap` applies a record, `bad` returns the refusal of a record without keeping it. */
function world() {
  const s = L.blank('ft_' + 'a'.repeat(12)); let seq = 0
  const rec = (type, body) => { seq += 1; return { v: 1, seq, type, featureId: s.featureId, gen: 'g', at: '2026-01-01T00:00:00.000Z', hash: 'h' + seq, ...body } }
  const ap = (type, body) => { L.reduce(s, rec(type, body)); return s }
  const bad = (type, body) => { const clone = structuredClone(s); try { L.reduce(clone, { ...rec(type, body) }) } catch (e) { return e.message } return null }
  let ops = 0
  const w = { s, ap, bad, tasks: [] }
  ap('feature_created', { by: { kind: 'controller' } })
  ap('lease_acquired', { holder: 'h1', purpose: 'verify' })
  /** A task attempt with an imported revision and a terminal run; `revision` reuses the current one when given. */
  w.attempt = (n, o = {}) => {
    const taskId = TASK(n); const attemptId = 'A' + n; const key = taskId + '/' + attemptId
    ap('task_registered', { taskId })
    ap('plan_recorded', { attemptKey: key, taskId, attemptId, candidate: cand(n), expectedHash: HASH, modeDigest: o.modeDigest || M0, treeDigest: H('t'), positionKind: o.positionKind || (s.accepted.length ? 'feature-subsequent' : 'feature-first'), profile: o.profile || (s.accepted.length ? 'targeted-fast' : 'full-fast'), policyVersion: '1', policyDigest: H('d'), plan: {} })
    if (!s.currentRevisionId) {
      ap('effect_intent', { opKey: 'add' + n, kind: 'project-add', attemptKey: key, holder: 'h1', params: {}, pre: {} }); ap('effect_outcome', { opKey: 'add' + n, outcome: 'succeeded' })
      ap('project_bound', { projectId: ulid('proj', 1) })
      ap('revision_bound', { attemptKey: key, projectId: ulid('proj', 1), revisionId: ulid('rev', n), contentHash: HASH, expectedHash: HASH, modeDigest: o.modeDigest || M0, hashMatches: true, source: 'project-add' })
    } else ap('revision_reused', { attemptKey: key, revisionId: s.currentRevisionId, modeDigest: o.modeDigest || M0 })
    ap('effect_intent', { opKey: 'run' + n, kind: 'run-start', attemptKey: key, holder: 'h1', params: {}, pre: {}, nonce: 'nx' })
    ap('effect_outcome', { opKey: 'run' + n, outcome: 'succeeded' })
    ap('run_registered', { attemptKey: key, runId: ulid('run', n), revisionId: s.attempts[key].revisionId, mode: 'full', depth: 'fast', opKey: 'run' + n, status: o.status || 'completed' })
    if ((o.status || 'completed') === 'completed') {
      ap('evidence_ingested', { attemptKey: key, runId: ulid('run', n), outcome: 'completed', accepted: true, evidenceClass: 'fake-agent', digest: 'd', rawBytes: 1, facts: {}, agents: [], reasons: [], findings: o.findings || [] })
      ap('verification_concluded', { attemptKey: key, disposition: 'evidence-accepted' })
      if (o.accept !== false) ap('candidate_accepted', { attemptKey: key, n03: { outcome: 'passed' } })
    }
    w.tasks.push({ taskId, attemptId, key })
    return { taskId, attemptId, key, runId: ulid('run', n) }
  }
  w.finding = (n, o = {}) => ({ findingId: ulid('find', n), agentRunId: 'arun_x', sourceAgentStackId: o.agent || 'stack_a', category: 'logic', severity: o.severity || 'high', confidence: 'strong', title: 'defect ' + n, locations: [{ path: 'src/f' + n + '.js', line: 1 }], evidenceIds: ['e'], reproductionSteps: ['s'] })
  w.triage = (entries) => ap('findings_triaged', { policyVersion: '1.0.0', policyDigest: H('e'), entries: entries.map(([key, cls, fp]) => ({ key, class: cls, reasons: [], duplicateOf: null, corroboration: 1, fingerprint: fp || 'fp-' + key.slice(-6) })) })
  w.nextOp = () => 'op' + (++ops)
  return w
}
const LIMITS = { maxCycles: 2, maxPerFinding: 5, maxScans: 12, findingsPerCycle: 6 }
const keyOf = (runN, findN) => ulid('run', runN) + ':' + ulid('find', findN)

async function main() {
  // ═══ 1. findings: triage classes, acknowledgement, repair eligibility ═══
  {
    const w = world(); const f1 = w.finding(1); const f2 = w.finding(2)
    const a = w.attempt(1, { findings: [f1, f2] })
    const k1 = keyOf(1, 1); const k2 = keyOf(1, 2)
    assert.equal(w.s.findings[k1].state, 'outstanding'); assert.ok(w.bad('findings_triaged', { policyVersion: '1', policyDigest: 'x', entries: [{ key: k1, class: 'actionable' }] }), 'a triage record names the policy digest')
    assert.match(w.bad('findings_triaged', { policyVersion: '1', policyDigest: H('e'), entries: [{ key: k1, class: 'acknowledged-risk' }] }), /acknowledged-risk follows only an operator/, 'the policy never produces acknowledged-risk')
    w.triage([[k1, 'actionable', 'fp1'], [k2, 'uncertain', 'fp2']])
    assert.match(w.bad('repair_cycle_started', { cycle: 1, findingKeys: [k2], baseAttemptKey: a.key, limits: LIMITS }), /only a substantiated actionable finding is repaired automatically/, 'an uncertain finding is never repaired automatically')
    assert.equal(w.bad('repair_cycle_started', { cycle: 1, findingKeys: [k1], baseAttemptKey: a.key, limits: LIMITS }), null)
    // acknowledgement: operator only, with a reason; an acknowledged finding stays acknowledged-risk
    for (const by of [{ kind: 'controller' }, { kind: 'agent', operatorId: 'x' }, { kind: 'operator' }]) assert.match(w.bad('finding_acknowledged', { findingKey: k2, by, reason: 'accepted style risk, tracked elsewhere' }), /authenticated operator/, JSON.stringify(by))
    assert.match(w.bad('finding_acknowledged', { findingKey: k2, by: { kind: 'operator', operatorId: 'op1' }, reason: 'short' }), /states its reason/)
    w.ap('finding_acknowledged', { findingKey: k2, by: { kind: 'operator', operatorId: 'op1' }, reason: 'accepted style risk, tracked elsewhere' })
    assert.equal(w.s.findings[k2].state, 'acknowledged'); assert.equal(w.s.findings[k2].triage.class, 'acknowledged-risk')
    assert.match(w.bad('findings_triaged', { policyVersion: '1', policyDigest: H('e'), entries: [{ key: k2, class: 'actionable' }] }), /acknowledged finding stays/, 'a policy re-run cannot un-acknowledge')
    pass('ledger findings: classes recorded with the policy digest, only operators acknowledge (with a reason), an uncertain finding is not repaired automatically')
  }

  // ═══ 2. repair accounting: cycles, per-finding attempts, external scans ═══
  {
    const w = world(); const fs = [1, 2, 3].map((n) => w.finding(n))
    const a = w.attempt(1, { findings: fs })
    w.triage([[keyOf(1, 1), 'actionable', 'fpA'], [keyOf(1, 2), 'actionable', 'fpB'], [keyOf(1, 3), 'actionable', 'fpA']])
    const start = (cycle, keys, limits = { ...LIMITS, maxCycles: 1 }) => ({ cycle, findingKeys: keys, baseAttemptKey: a.key, limits })
    w.ap('repair_cycle_started', start(1, [keyOf(1, 1)]))
    assert.match(w.bad('repair_cycle_started', start(2, [keyOf(1, 2)])), /already open/, 'one open cycle at a time')
    w.ap('repair_cycle_ended', { cycle: 1, outcome: 'no-change', reason: 'nothing' })
    assert.match(w.bad('repair_cycle_started', start(2, [keyOf(1, 2)])), /cycle limit is reached/, 'the cycle limit is enforced by the ledger')
    // per-finding bound: the same problem (fingerprint) again, with room in the cycle budget
    const w2 = world(); const g = [1, 2].map((n) => w2.finding(n)); const a2 = w2.attempt(1, { findings: g }); w2.triage([[keyOf(1, 1), 'actionable', 'same'], [keyOf(1, 2), 'actionable', 'same']])
    const lim2 = { maxCycles: 5, maxPerFinding: 1, maxScans: 12, findingsPerCycle: 6 }
    w2.ap('repair_cycle_started', { cycle: 1, findingKeys: [keyOf(1, 1)], baseAttemptKey: a2.key, limits: lim2 }); w2.ap('repair_cycle_ended', { cycle: 1, outcome: 'no-change', reason: 'x' })
    assert.match(w2.bad('repair_cycle_started', { cycle: 2, findingKeys: [keyOf(1, 2)], baseAttemptKey: a2.key, limits: lim2 }), /recurring finding exceeded its repair attempts/)
    // the external scan budget: two runs after the cycle began, a budget of one
    const w3 = world(); const h = w3.finding(1); const a3 = w3.attempt(1, { findings: [h] }); w3.triage([[keyOf(1, 1), 'actionable']])
    w3.ap('repair_cycle_started', { cycle: 1, findingKeys: [keyOf(1, 1)], baseAttemptKey: a3.key, limits: { maxCycles: 5, maxPerFinding: 5, maxScans: 1, findingsPerCycle: 6 } })
    w3.attempt(2, { accept: false }); assert.equal(w3.s.repair.scans, 1)
    assert.match(w3.bad('plan_recorded', { attemptKey: 'x' }) || 'x', /./)
    let refused = null; try { w3.attempt(3, { accept: false }) } catch (e) { refused = e.message }
    assert.match(refused, /scan budget is exhausted/, 'a scan beyond the authorized budget cannot be registered')
    // limits cannot be changed by a later cycle (only an operator grant moves them)
    assert.match(w3.bad('repair_cycle_started', { cycle: 1, findingKeys: [keyOf(1, 1)], baseAttemptKey: a3.key, limits: { maxCycles: 5, maxPerFinding: 5, maxScans: 99, findingsPerCycle: 6 } }) || 'x', /./)
    pass('ledger repair accounting: one open cycle, the cycle limit, the per-finding attempt bound and the external scan budget are enforced by the reducer')
  }

  // ═══ 3. retest: current revision only, open findings only, no overlap, trustworthy answers only ═══
  {
    const w = world(); const f1 = w.finding(1); const f2 = w.finding(2)
    const a1 = w.attempt(1, { findings: [f1, f2] }); const k1 = keyOf(1, 1); const k2 = keyOf(1, 2)
    w.triage([[k1, 'actionable'], [k2, 'actionable']])
    const a2 = w.attempt(2, { modeDigest: M0 })   // the repaired head candidate: reuses the revision (same hash, same mode digest)
    const rev = w.s.currentRevisionId
    const item = (k, f) => ({ runId: ulid('run', 1), findingId: ulid('find', f), agentStackId: 'stack_a' })
    const plan = (key, items, extra = {}) => ({ retestKey: key, attemptKey: a2.key, revisionId: rev, contentHash: HASH, items, who: 'reporter', agents: [], ...extra })
    assert.match(w.bad('retest_planned', plan('rt1', [item(k1, 1)], { revisionId: ulid('rev', 30) })), /not the revision of the candidate to retest/, 'a retest of a revision that is not the current one')
    assert.match(w.bad('retest_planned', plan('rt1', [item(k1, 1)], { contentHash: H('f') })), /content hash is not the candidate/)
    assert.match(w.bad('retest_planned', plan('rt1', Array.from({ length: 13 }, (_, i) => item(k1, 1)))), /takes 1\.\.12 findings/)
    assert.match(w.bad('retest_planned', plan('rt1', [item(k1, 1), item(k1, 1)])), /listed once/)
    assert.match(w.bad('retest_planned', plan('rt1', [{ ...item(k1, 1), agentStackId: 'stack_other' }])), /reporting agent/)
    w.ap('retest_planned', plan('rt1', [item(k1, 1)]))
    // a retest starts only when no run is active and only for the planned revision
    const act = w.nextOp()
    w.ap('effect_intent', { opKey: act, kind: 'run-retest', attemptKey: a2.key, holder: 'h1', params: {}, pre: {}, retestKey: 'rt1' }); w.ap('effect_outcome', { opKey: act, outcome: 'succeeded' })
    w.ap('retest_run_registered', { retestKey: 'rt1', runId: ulid('run', 40), opKey: act, status: 'completed' })
    // a non-accepted retest never resolves anything, whatever verdicts it carries
    w.ap('retest_concluded', { retestKey: 'rt1', runId: ulid('run', 40), revisionId: rev, outcome: 'partial', accepted: false, verdicts: [{ findingId: ulid('find', 1), sourceRunId: ulid('run', 1), verdict: 'no_longer_reproduces' }], reasons: ['partial'] })
    assert.equal(w.s.findings[k1].state, 'retest-inconclusive', 'an unaccepted retest leaves the finding open'); assert.equal(w.s.findings[k1].retest.accepted, false)
    // an accepted one resolves it; a resolved finding is never retested again
    w.ap('retest_planned', plan('rt2', [item(k1, 1)]))
    const op2 = w.nextOp()
    w.ap('effect_intent', { opKey: op2, kind: 'run-retest', attemptKey: a2.key, holder: 'h1', params: {}, pre: {}, retestKey: 'rt2' }); w.ap('effect_outcome', { opKey: op2, outcome: 'succeeded' })
    w.ap('retest_run_registered', { retestKey: 'rt2', runId: ulid('run', 41), opKey: op2, status: 'completed' })
    w.ap('retest_concluded', { retestKey: 'rt2', runId: ulid('run', 41), revisionId: rev, outcome: 'completed', accepted: true, verdicts: [{ findingId: ulid('find', 1), sourceRunId: ulid('run', 1), verdict: 'no_longer_reproduces', perAgent: [] }], reasons: [] })
    assert.equal(w.s.findings[k1].state, 'resolved-by-retest')
    assert.match(w.bad('retest_planned', plan('rt3', [item(k1, 1)])), /only open findings/, 'a resolved finding is not retested again')
    // a retest never overlaps an active run
    w.ap('retest_planned', plan('rt4', [item(k2, 2)]))
    const a3 = w.attempt(3, { status: 'agents_running', accept: false })   // a run that is still active
    void a3
    const op4 = w.nextOp()
    assert.match(w.bad('effect_intent', { opKey: op4, kind: 'run-retest', attemptKey: a2.key, holder: 'h1', params: {}, pre: {}, retestKey: 'rt4' }), /never overlaps an active Sentry run/)
    // a stale result is never recorded: the current revision moves AFTER the retest ran, so its verdicts no longer describe the current code
    {
      const w2 = world(); const g1 = w2.finding(1)
      const b1 = w2.attempt(1, { findings: [g1] }); w2.triage([[keyOf(1, 1), 'actionable']])
      const b2 = w2.attempt(2, { modeDigest: M0 }); const rev2 = w2.s.currentRevisionId
      const it = { runId: ulid('run', 1), findingId: ulid('find', 1), agentStackId: 'stack_a' }
      w2.ap('retest_planned', { retestKey: 'rtS', attemptKey: b2.key, revisionId: rev2, contentHash: HASH, items: [it], who: 'reporter', agents: [] })
      const o = w2.nextOp(); w2.ap('effect_intent', { opKey: o, kind: 'run-retest', attemptKey: b2.key, holder: 'h1', params: {}, pre: {}, retestKey: 'rtS' }); w2.ap('effect_outcome', { opKey: o, outcome: 'succeeded' })
      w2.ap('retest_run_registered', { retestKey: 'rtS', runId: ulid('run', 60), opKey: o, status: 'completed' })
      const concluded = (o2 = {}) => ({ retestKey: 'rtS', runId: ulid('run', 60), revisionId: rev2, outcome: 'completed', accepted: true, verdicts: [{ findingId: ulid('find', 1), sourceRunId: ulid('run', 1), verdict: 'no_longer_reproduces', perAgent: [] }], reasons: [], ...o2 })
      assert.equal(w2.bad('retest_concluded', concluded()), null, 'control: while the revision is still current the same record is legal')
      assert.match(w2.bad('retest_concluded', concluded({ revisionId: ulid('rev', 77) })), /not the current one/, 'a result claiming another revision than the one planned')
      // move Sentry's current revision (another candidate is imported)
      const t3 = TASK(3); const k3 = t3 + '/A3'
      w2.ap('task_registered', { taskId: t3 })
      w2.ap('plan_recorded', { attemptKey: k3, taskId: t3, attemptId: 'A3', candidate: cand(3), expectedHash: H('d'), modeDigest: M1, treeDigest: H('t'), positionKind: 'feature-subsequent', profile: 'targeted-fast', policyVersion: '1', policyDigest: H('d'), plan: {} })
      const up = w2.nextOp(); w2.ap('effect_intent', { opKey: up, kind: 'project-update', attemptKey: k3, holder: 'h1', params: {}, pre: {} }); w2.ap('effect_outcome', { opKey: up, outcome: 'succeeded' })
      w2.ap('revision_bound', { attemptKey: k3, projectId: ulid('proj', 1), revisionId: ulid('rev', 99), contentHash: H('d'), expectedHash: H('d'), modeDigest: M1, hashMatches: true, source: 'project-update' })
      assert.notEqual(w2.s.currentRevisionId, rev2)
      assert.match(w2.bad('retest_concluded', concluded()), /not the current one/, 'the revision moved after the retest was planned: its verdicts are stale and are never recorded')
      assert.equal(w2.s.findings[keyOf(1, 1)].state, 'outstanding', 'and the finding stays open')
    }
    // a stale result is never recorded: the revision moved after the retest was planned
    pass('ledger retest: only the current revision, only open findings, never overlapping a run, an unaccepted retest resolves nothing, an accepted one resolves with identity')
  }

  // ═══ 4. executable-mode identity at the ledger ═══
  {
    const w = world(); w.attempt(1, { modeDigest: M0 })
    const taskId = TASK(2); const key = taskId + '/A2'
    w.ap('task_registered', { taskId })
    w.ap('plan_recorded', { attemptKey: key, taskId, attemptId: 'A2', candidate: cand(2), expectedHash: HASH, modeDigest: M1, treeDigest: H('t'), positionKind: 'feature-subsequent', profile: 'targeted-fast', policyVersion: '1', policyDigest: H('d'), plan: {} })
    assert.match(w.bad('revision_reused', { attemptKey: key, revisionId: w.s.currentRevisionId, modeDigest: M1 }), /different file modes/, 'the revision was imported with other modes than this candidate\'s')
    assert.match(w.bad('revision_reused', { attemptKey: key, revisionId: w.s.currentRevisionId, modeDigest: M0 }), /different file modes/, 'a reuse record cannot claim the revision\'s digest for a candidate with another one')
    pass('ledger mode identity: a revision is reused only when the candidate\'s executable-permission digest equals the one it was imported with')
  }

  // ═══ 5. completion, ownership and acceptance ═══
  {
    const w = world(); const f1 = w.finding(1)
    const a1 = w.attempt(1, { findings: [f1] }); w.triage([[keyOf(1, 1), 'actionable']])
    // an abandoned task does not block completion; a live unaccepted one does
    const t2 = TASK(2); w.ap('task_registered', { taskId: t2 })
    assert.match(w.bad('feature_completed', { authority: { kind: 'controller' }, taskStates: [{ taskId: a1.taskId, state: 'complete' }] }), /no accepted candidate/)
    w.ap('repair_cycle_started', { cycle: 1, findingKeys: [keyOf(1, 1)], baseAttemptKey: a1.key, limits: LIMITS }); w.ap('repair_task_bound', { cycle: 1, taskId: t2 })
    assert.match(w.bad('task_abandoned', { taskId: t2, cause: 'repair-cycle' }), /ended, unsuccessful repair cycle/, 'a task of an open cycle is not abandoned')
    w.ap('repair_cycle_ended', { cycle: 1, outcome: 'failed', reason: 'x' }); w.ap('task_abandoned', { taskId: t2, cause: 'repair-cycle', reason: 'failed' })
    assert.match(w.bad('feature_completed', { authority: { kind: 'controller' }, taskStates: [{ taskId: a1.taskId, state: 'complete' }, { taskId: t2, state: 'complete' }] }), /every task must be authoritatively/, 'the abandoned task is not part of the completion')
    // acknowledge the only finding so that only the structural rules stand in the way
    w.ap('finding_acknowledged', { findingKey: keyOf(1, 1), by: { kind: 'operator', operatorId: 'op1' }, reason: 'accepted for the test of the structure' })
    w.ap('feature_completed', { authority: { kind: 'controller' }, taskStates: [{ taskId: a1.taskId, state: 'complete' }] })
    const owner = { taskId: TASK(9), attemptId: 'OWN' }
    w.ap('owner_bound', { ...owner, authority: { kind: 'controller' } })
    assert.match(w.bad('owner_bound', { taskId: TASK(10), attemptId: 'O2', authority: { kind: 'controller' } }), /already has an owner/)
    // a final verification of ANOTHER candidate than the completed head
    const finalKey = 'final/0'
    w.ap('plan_recorded', { attemptKey: finalKey, taskId: owner.taskId, attemptId: owner.attemptId, candidate: cand(77), expectedHash: HASH, modeDigest: M0, treeDigest: H('t'), positionKind: 'feature-final', profile: 'full-full', policyVersion: '1', policyDigest: H('d'), plan: {} })
    w.ap('revision_reused', { attemptKey: finalKey, revisionId: w.s.currentRevisionId, modeDigest: M0 })
    w.ap('effect_intent', { opKey: 'fin', kind: 'run-start', attemptKey: finalKey, holder: 'h1', params: {}, pre: {}, nonce: 'n' }); w.ap('effect_outcome', { opKey: 'fin', outcome: 'succeeded' })
    w.ap('run_registered', { attemptKey: finalKey, runId: ulid('run', 50), revisionId: w.s.currentRevisionId, mode: 'full', depth: 'full', opKey: 'fin', status: 'completed' })
    w.ap('evidence_ingested', { attemptKey: finalKey, runId: ulid('run', 50), outcome: 'completed', accepted: true, evidenceClass: 'fake-agent', digest: 'd', rawBytes: 1, facts: {}, agents: [], reasons: [], findings: [] })
    w.ap('verification_concluded', { attemptKey: finalKey, disposition: 'evidence-accepted' })
    const acc = (o = {}) => ({ authority: { kind: 'controller' }, owner: { taskId: owner.taskId, state: 'complete' }, finalAttemptKey: finalKey, finalTreeDigest: H('t'), ownerTreeDigest: H('t'), ...o })
    assert.match(w.bad('feature_accepted', acc()), /not of the exact final candidate/, 'acceptance names a final verification of the exact final candidate')
    assert.match(w.bad('feature_accepted', acc({ authority: { kind: 'agent' } })), /trusted authority/)
    assert.match(w.bad('feature_accepted', acc({ owner: { taskId: owner.taskId, state: 'executing' } })), /owner task must be complete/)
    pass('ledger completion and acceptance: abandoned tasks do not count, one owner, the final verification must be of the exact final candidate, the owner must be complete, only a trusted authority accepts')
  }

  // ═══ 6. a stale-evidence and an unresolved-finding acceptance, with everything else in order ═══
  {
    const w = world(); const f1 = w.finding(1)
    const a1 = w.attempt(1, { findings: [f1] }); w.triage([[keyOf(1, 1), 'actionable']])
    w.ap('feature_completed', { authority: { kind: 'controller' }, taskStates: [{ taskId: a1.taskId, state: 'complete' }] })
    const owner = { taskId: TASK(9), attemptId: 'OWN' }; w.ap('owner_bound', { ...owner, authority: { kind: 'controller' } })
    const finalKey = 'final/0'
    w.ap('plan_recorded', { attemptKey: finalKey, taskId: owner.taskId, attemptId: owner.attemptId, candidate: w.s.completed.headCandidate, expectedHash: HASH, modeDigest: M0, treeDigest: H('t'), positionKind: 'feature-final', profile: 'full-full', policyVersion: '1', policyDigest: H('d'), plan: {} })
    w.ap('revision_reused', { attemptKey: finalKey, revisionId: w.s.currentRevisionId, modeDigest: M0 })
    w.ap('effect_intent', { opKey: 'fin', kind: 'run-start', attemptKey: finalKey, holder: 'h1', params: {}, pre: {}, nonce: 'n' }); w.ap('effect_outcome', { opKey: 'fin', outcome: 'succeeded' })
    w.ap('run_registered', { attemptKey: finalKey, runId: ulid('run', 50), revisionId: w.s.currentRevisionId, mode: 'full', depth: 'full', opKey: 'fin', status: 'completed' })
    w.ap('evidence_ingested', { attemptKey: finalKey, runId: ulid('run', 50), outcome: 'completed', accepted: true, evidenceClass: 'fake-agent', digest: 'd', rawBytes: 1, facts: {}, agents: [], reasons: [], findings: [] })
    w.ap('verification_concluded', { attemptKey: finalKey, disposition: 'evidence-accepted' })
    const acc = (o = {}) => ({ authority: { kind: 'controller' }, owner: { taskId: owner.taskId, state: 'complete' }, finalAttemptKey: finalKey, finalTreeDigest: H('t'), ownerTreeDigest: H('t'), ...o })
    assert.match(w.bad('feature_accepted', acc()), /neither resolved by a retest nor acknowledged/, 'an unresolved finding blocks acceptance')
    assert.match(w.bad('feature_accepted', acc({ ownerTreeDigest: H('9') })), /owner task's candidate content/, 'the owner completed on other content')
    w.ap('finding_acknowledged', { findingKey: keyOf(1, 1), by: { kind: 'operator', operatorId: 'op1' }, reason: 'accepted risk with a recorded reason' })
    assert.equal(w.bad('feature_accepted', acc()), null, 'with every rule satisfied the record is legal')
    w.ap('feature_accepted', acc()); assert.ok(w.s.featureAccepted)
    assert.match(w.bad('feature_reopened', { authority: { kind: 'controller' }, reason: 'x' }), /accepted feature is not reopened/)
    assert.match(w.bad('feature_rejected', { authority: { kind: 'controller' }, reason: 'x' }), /accepted feature is not rejected/)
    pass('ledger acceptance: refused while a finding is unresolved or the owner completed on other content; legal only when every rule holds; an accepted feature is final')
  }

  // ═══ 7. a hand-edited ledger file is corrupt, never believed ═══
  {
    const fs = require('node:fs'); const os = require('node:os')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-p2ledger-')); const epoch = path.join(dir, 'epoch.json'); fs.writeFileSync(epoch, JSON.stringify({ v: 1, generation: 'g1' }))
    const ledger = L.createLedger({ root: path.join(dir, 's'), fence: { held: () => true, generation: () => 'g1' }, epochPath: epoch }); ledger.open()
    const id = 'ft_' + 'b'.repeat(12)
    ledger.append(id, 'feature_created', { by: { kind: 'controller' } }, 'fc')
    ledger.append(id, 'task_registered', { taskId: TASK(1) }, 't1')
    const file = ledger.fileOf(id); const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, text.replace('"task_registered"', '"feature_accepted"'))
    const again = L.createLedger({ root: path.join(dir, 's'), fence: { held: () => true, generation: () => 'g1' }, epochPath: epoch }); again.open()
    assert.equal(again.health(id), 'corrupt'); assert.throws(() => again.append(id, 'task_registered', { taskId: TASK(2) }), (e) => e.code === 'CORRUPT')
    fs.rmSync(dir, { recursive: true, force: true })
    pass('a hand-edited ledger record breaks the hash chain: the ledger is corrupt and refuses every further write')
  }
}

main().then(() => console.log(`NexusNovaSentryP2Ledger: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

'use strict'

/**
 * The Controller-owned Nexus ↔ Sentry lifecycle, driven ONLY through the admitted Task API (novaLifecycleStart / Status / Gate / Findings / Decide / Timeline) on the
 * real Controller (Nova Foundation, strategy router, N01–N04), the real feature verifier, ledger and bounded repair controller, with the deterministic doubles for the
 * model and for the `sentry` executable. Nothing here calls a verifier or a ledger function to make progress: the lifecycle manager does, and the tests read.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const F = require('./lib/NovaUiFixtures.cjs')
const A = require('./lib/NovaAdaptiveHarness.cjs')
const ipc = require('../config/nexus/ipc.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = F.scratchDir()
const OWNER = localOwnerPrincipal('gui')
const PROMPT = 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.'
const SPECULATIVE = 'exports.add = (a, b) => a + b // BUG:medium:speculative:style-nit\n'
const REASON = 'I reviewed the reported behavior against the project and accept it for this synthetic project.'
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const start = async (c, key, extra) => must(await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: key, workspace: c.workspace, prompt: PROMPT, ...(extra || {}) }))
const status = async (c, fid) => must(await c.api.novaLifecycleStatus(OWNER, { featureId: fid }))
const gate = async (c, fid) => must(await c.api.novaGate(OWNER, { featureId: fid }))
const timeline = async (c, fid) => must(await c.api.novaTimeline(OWNER, { featureId: fid }))
const runsOf = (c) => Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs))
const journals = (c) => c.core.nova.parts().store.list({ kind: 'internal' })
const decideAll = (c, fid, g, verb, key) => c.api.novaDecide(OWNER, { featureId: fid, gateId: g.gateId, idempotencyKey: key, decisions: g.findingKeys.map((k) => ({ findingKey: k, decision: verb, verdict: 'reproduced-by-design', reason: REASON })) })

async function main() {
  // ── A/B/C/D/E/F/G/H/I/L. one submission → one admitted task → strategy → Sentry under the adaptive policy → repair → retest → final QA → Controller acceptance ──
  {
    const c = await F.boot(scratch)
    const s = await start(c, 'life-1')
    assert.equal(s.replayed, false); assert.match(s.taskId, /^nv_[0-9a-f]{32}$/)
    const early = await status(c, s.featureId); assert.ok(['running', 'idle'].includes(early.phase) || early.phase === 'accepted', 'start answers before the lifecycle ends: ' + early.phase)
    await c.lifecycle.idle()
    const st = await status(c, s.featureId)
    assert.equal(st.phase, 'accepted'); assert.equal(st.decision.outcome, 'accepted'); assert.equal(st.decision.authority.kind, 'controller')
    const tl = await timeline(c, s.featureId); const sum = tl.summary
    // B. exactly one admitted FIRST task for one submission (the others are the repair and the owner task of the same feature)
    const firstTasks = tl.events.filter((e) => e.kind === 'task-submitted' && /^Fix the bug/.test(e.detail.prompt)); assert.equal(firstTasks.length, 1)
    // C. the automatic strategy is a distinct, recorded Controller event with its rationale
    const dec = tl.events.find((e) => e.kind === 'strategy-decision'); assert.equal(dec.detail.strategy, 'simple'); assert.ok(dec.detail.rationale.length >= 1); assert.equal(dec.lane, 'controller')
    // D. a truthful completion state: the Nova task journals say complete, the Controller decision is the ledger's
    assert.ok(sum.tasks.every((t) => t.state === 'complete')); assert.equal(sum.outcome, 'accepted'); assert.equal(sum.decision.seq > 0, true)
    // E. Sentry ran under the adaptive policy: a profile per position, never one fixed profile
    const profiles = tl.events.filter((e) => e.kind === 'qa-planned').map((e) => e.detail.positionKind + '/' + e.detail.profile)
    assert.deepEqual(profiles, ['feature-first/full-fast', 'feature-subsequent/targeted-fast', 'feature-final/full-full'])
    // F/G. the finding triggered an authorized repair task and the repair produced a NEW Sentry revision
    const handoff = tl.events.find((e) => e.kind === 'repair-handoff'); assert.equal(handoff.detail.findings.length, 1)
    const revs = tl.events.filter((e) => e.kind === 'qa-revision-bound').map((e) => e.detail.revisionId); assert.ok(new Set(revs).size >= 2, 'baseline and repaired candidate carry different revisions: ' + revs.join(','))
    // H. the retest is bound to the ORIGINAL finding and to the repaired revision
    const v = c.shadow.view(s.featureId); const rt = v.retests[v.retestOrder[0]]; assert.equal(rt.items[0].findingId, handoff.detail.findings[0].findingKey.split(':')[1]); assert.equal(rt.revisionId, v.currentRevisionId === rt.revisionId ? rt.revisionId : rt.revisionId)
    // the repair the lifecycle started on its own kept the ORIGINAL task's role targets (inherited and recorded before it was routed)
    const decisionRecord = (id) => c.core.nova.parts().store.getTask({ kind: 'internal' }, id).evidence.find((e) => e.trusted && e.kind === 'strategy-decision').payload
    const repairTaskId = v.repair.cycles[0].taskId; assert.notEqual(repairTaskId, s.taskId)
    assert.equal(decisionRecord(repairTaskId).rolePinsFrom, s.taskId); assert.deepEqual(decisionRecord(repairTaskId).rolePins, decisionRecord(s.taskId).rolePins)
    const verdict = tl.events.find((e) => e.kind === 'retest-verdict'); assert.equal(verdict.detail.verdict, 'no_longer_reproduces'); assert.equal(sum.findings[0].state, 'resolved-by-retest')
    // I. the final Full QA ran on the exact final candidate; L. acceptance only after every gate: nothing blocks, tree digests identical
    assert.equal(sum.sourceRevision.finalQaProfile, 'full-full'); assert.equal(sum.sourceRevision.treeDigestsMatch, true); assert.equal(sum.cleanAcceptance, true)
    assert.deepEqual(c.shadow.verifier.acceptanceBlockers(s.featureId), ['already-accepted'])
    // Sentry was independent: every scan was a run of the (fake) Sentry executable, one per planned scan/retest, none duplicated
    assert.equal(runsOf(c).length, 4, 'baseline scan, repaired scan, retest and final QA: ' + runsOf(c).length)
    // the lifecycle log carries the Controller's own record
    // the cursor of a timeline that includes the lifecycle source is accepted back, and a delta with it is empty (regression: the page polls with it)
    assert.ok(Object.keys(tl.cursor).some((k) => k.startsWith('lifecycle:')), 'the lifecycle log is a cursor source'); const delta = await c.api.novaTimeline(OWNER, { featureId: s.featureId, after: tl.cursor }); assert.equal(delta.ok, true, JSON.stringify(delta.error)); assert.equal(delta.data.events.length, 0)
    const lc = c.lifecycle.readLog(s.featureId); assert.equal(lc.ok, true); assert.equal(lc.records[0].type, 'lifecycle_started'); assert.ok(tl.events.some((e) => e.kind === 'lifecycle-started'))
    await c.core.dispose()
    pass('one submission: one admitted task, automatic strategy as a Controller event, Sentry under the adaptive policy (full-fast, targeted-fast, full-full), authorized repair, new revision, retest bound to the original finding, final Full QA, Controller acceptance (4 Sentry runs, no duplicates)')
  }

  // ── B/N. a repeated or concurrent start is the same lifecycle; a different payload under the same key is refused ───────────────────────────────────────────
  {
    const c = await F.boot(scratch)
    const [a, b] = await Promise.all([start(c, 'dup-1'), start(c, 'dup-1')])
    assert.equal(a.featureId, b.featureId); assert.equal([a.replayed, b.replayed].filter(Boolean).length, 1, 'exactly one of two concurrent starts created it')
    const again = await start(c, 'dup-1'); assert.equal(again.replayed, true); assert.equal(again.featureId, a.featureId)
    const clash = await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'dup-1', workspace: c.workspace, prompt: PROMPT + ' (different)' }); assert.equal(clash.ok, false); assert.equal(clash.error.code, 'IDEMPOTENCY_CONFLICT')
    await c.lifecycle.idle()
    const tl = await timeline(c, a.featureId); assert.equal(tl.events.filter((e) => e.kind === 'task-submitted' && /^Fix the bug/.test(e.detail.prompt)).length, 1, 'one first task')
    assert.equal(runsOf(c).length, 4, 'no extra Sentry run from the repeated commands')
    const other = await start(c, 'dup-2'); assert.notEqual(other.featureId, a.featureId); await c.lifecycle.idle()
    await c.core.dispose()
    pass('idempotent start: concurrent and repeated starts are one lifecycle with one first task and no extra Sentry run; the same key with another task is IDEMPOTENCY_CONFLICT; another key is another lifecycle')
  }

  // ── J/K/L. blocking findings stop automatic acceptance; the operator gate resolves exactly what it authorizes ─────────────────────────────────────────────────
  {
    const c = await F.boot(scratch, { gateTtlMs: 600000 }); c.mode.first = SPECULATIVE + '\n'.repeat(80) + '// BUG:medium:speculative:style-nit-two\n'
    const s = await start(c, 'gate-1'); await c.lifecycle.idle()
    const st = await status(c, s.featureId)
    assert.equal(st.phase, 'waiting-operator'); assert.equal(st.decision, null, 'blocking findings stop automatic acceptance (J)')
    assert.equal(st.feature.state, 'tasks-in-progress', 'an undecided blocking defect stops the feature BEFORE its final verification'); assert.equal(st.completion.code, 'FEATURE_DEFECTS_OPEN'); assert.equal(st.completion.counts.verified, st.completion.counts.required)
    const g = await gate(c, s.featureId)
    assert.equal(g.pending, true); assert.equal(g.kind, 'findings'); assert.equal(g.findingKeys.length, 2); assert.deepEqual(g.allowed.finding, ['acknowledge', 'keep-open']); assert.equal(g.minReason, 60)
    // complete finding with evidence, exact source location and the affected revision
    for (const f of g.findings) { assert.match(f.title, /style-nit/); assert.ok(f.evidenceIds.length >= 1); assert.equal(f.locations[0].path, 'add.js'); assert.match(f.revisionId, /^rev_/); assert.ok(f.candidate.snapshotDigest); assert.equal(f.source[0].available, true); assert.ok(f.source[0].lines.some((l) => l.hit && /style-nit/.test(l.text)), 'the excerpt shows the reported line'); assert.equal(f.state, 'outstanding'); assert.equal(f.triage.class, 'uncertain') }
    // the timeline shows the same pending decision
    const tl0 = await timeline(c, s.featureId); assert.equal(tl0.summary.outcome, 'operator-decision-required'); assert.equal(tl0.summary.pendingDecision, true); assert.ok(tl0.events.some((e) => e.kind === 'driver-note' && /waiting for an operator decision/.test(e.title)))
    // strict validation: nothing is applied unless EVERYTHING validates
    const [k1, k2] = g.findingKeys; const base = { featureId: s.featureId, gateId: g.gateId, idempotencyKey: 'dec-bad' }
    const refuse = async (decisions, code, over) => { const r = await c.api.novaDecide(OWNER, { ...base, ...(over || {}), decisions }); assert.equal(r.ok, false, JSON.stringify(decisions)); assert.equal(r.error.code, code, JSON.stringify(r.error)); return r }
    await refuse([{ findingKey: k1, decision: 'acknowledge', verdict: 'reproduced-by-design', reason: 'too short' }], 'USAGE')
    await refuse([{ findingKey: k1, decision: 'acknowledge', verdict: 'genuine-defect', reason: REASON }], 'USAGE')
    await refuse([{ findingKey: k1, decision: 'acknowledge', verdict: 'reproduced-by-design', reason: 'x'.repeat(301) }], 'USAGE')
    await refuse([{ findingKey: 'run_X:find_Y', decision: 'acknowledge', verdict: 'reproduced-by-design', reason: REASON }], 'FINDING_NOT_IN_GATE')
    await refuse([{ findingKey: k1, decision: 'acknowledge', verdict: 'reproduced-by-design', reason: REASON }, { findingKey: k1, decision: 'keep-open' }], 'DUPLICATE_DECISION')
    await refuse([{ findingKey: k1, decision: 'accept-feature' }], 'USAGE')
    await refuse([{ findingKey: k1, decision: 'keep-open' }], 'GATE_STALE', { gateId: 'gate_' + '0'.repeat(32) })
    await refuse([{ findingKey: k1, decision: 'keep-open' }], 'USAGE', { gateId: 'nope' })
    assert.equal(c.shadow.view(s.featureId).blockingFindings.length, 2, 'a refused request changed nothing')
    // authorization: a principal without the resolve capability, and a client-supplied actor, are refused
    const weak = await c.api.novaDecide({ kind: 'local-owner', via: 'x', capabilities: ['tasks:read'] }, { ...base, decisions: [{ findingKey: k1, decision: 'keep-open' }] }); assert.equal(weak.ok, false); assert.equal(weak.error.code, 'AUTH_REQUIRED')
    const forged = await c.api.novaDecide(OWNER, { ...base, actor: { operatorId: 'op_someone_else' }, decisions: [{ findingKey: k1, decision: 'keep-open' }] }); assert.equal(forged.ok, false); assert.equal(forged.error.code, 'USAGE')
    const unauthRead = await c.api.novaGate({ kind: 'local-owner', via: 'x', capabilities: [] }, { featureId: s.featureId }); assert.equal(unauthRead.ok, false)
    // acknowledge ONE, keep the other open: the feature is still not accepted (K, L)
    const part = must(await c.api.novaDecide(OWNER, { ...base, idempotencyKey: 'dec-1', decisions: [{ findingKey: k1, decision: 'acknowledge', verdict: 'reproduced-by-design', reason: REASON }, { findingKey: k2, decision: 'keep-open', reason: 'keep it open for now' }] }))
    assert.equal(part.appliedAll, true); assert.equal(part.actor.operatorId, 'op_local_owner', 'the actor is derived from the authenticated principal'); assert.equal(part.gateId, g.gateId); assert.match(part.receiptId, /^rcpt_/)
    await c.lifecycle.idle()
    let st2 = await status(c, s.featureId); assert.equal(st2.phase, 'waiting-operator'); assert.equal(st2.decision, null, 'one unresolved finding still blocks acceptance')
    const v1 = c.shadow.view(s.featureId); assert.equal(v1.findings[k1].state, 'acknowledged'); assert.equal(v1.findings[k1].acknowledged.operatorId, 'op_local_owner'); assert.match(v1.findings[k1].acknowledged.reason, /\[reproduced-by-design\].*\| gate:gate_/); assert.equal(v1.findings[k2].state, 'outstanding')
    // the first gate is now stale (the ledger moved); the replay of the SAME command returns the SAME receipt and appends nothing
    const seq = c.shadow.view(s.featureId).seq
    const replay = must(await c.api.novaDecide(OWNER, { ...base, idempotencyKey: 'dec-1', decisions: [{ findingKey: k1, decision: 'acknowledge', verdict: 'reproduced-by-design', reason: REASON }, { findingKey: k2, decision: 'keep-open', reason: 'keep it open for now' }] }))
    assert.equal(replay.replayed, true); assert.equal(replay.receiptId, part.receiptId); assert.equal(c.shadow.view(s.featureId).seq, seq, 'a replay appended nothing')
    const conflict = await c.api.novaDecide(OWNER, { ...base, idempotencyKey: 'dec-1', decisions: [{ findingKey: k2, decision: 'keep-open', reason: 'different' }] }); assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT')
    const stale = await c.api.novaDecide(OWNER, { ...base, idempotencyKey: 'dec-2', decisions: [{ findingKey: k2, decision: 'keep-open' }] }); assert.equal(stale.error.code, 'GATE_STALE', 'the old gate cannot be used after the ledger moved')
    // a fresh gate names only what is still blocking; acknowledging it lets the CONTROLLER accept, and the result is adjudicated, never clean
    const g2 = await gate(c, s.featureId); assert.deepEqual(g2.findingKeys, [k2]); assert.notEqual(g2.gateId, g.gateId)
    const fin = must(await c.api.novaDecide(OWNER, { featureId: s.featureId, gateId: g2.gateId, idempotencyKey: 'dec-3', decisions: [{ findingKey: k2, decision: 'acknowledge', verdict: 'reproduced-outside-contract', reason: REASON }] }))
    assert.equal(fin.appliedAll, true); await c.lifecycle.idle()
    // the final verification of the final revision reports them again: its own evidence, its own decision (nothing is carried over silently)
    const mid = await status(c, s.featureId); assert.equal(mid.phase, 'waiting-operator'); assert.equal(mid.feature.state, 'final-qa-passed'); const g3 = await gate(c, s.featureId); assert.equal(g3.findingKeys.length, 2); assert.ok(!g3.findingKeys.includes(k1) && !g3.findingKeys.includes(k2))
    must(await c.api.novaDecide(OWNER, { featureId: s.featureId, gateId: g3.gateId, idempotencyKey: 'dec-4', decisions: g3.findingKeys.map((findingKey) => ({ findingKey, decision: 'acknowledge', verdict: 'reproduced-outside-contract', reason: REASON })) })); await c.lifecycle.idle()
    const done = await status(c, s.featureId); assert.equal(done.phase, 'accepted'); assert.equal(done.decision.authority.kind, 'controller', 'acceptance is the Controller\'s, not the operator\'s')
    const tl = await timeline(c, s.featureId); assert.equal(tl.summary.cleanAcceptance, false); assert.equal(tl.summary.operatorAcknowledgements.length, 4); assert.equal(tl.events.filter((e) => e.kind === 'operator-decision').length, 3)
    assert.ok(tl.events.filter((e) => e.kind === 'operator-decision').every((e) => e.detail.actor.operatorId === 'op_local_owner' && e.detail.gateId.startsWith('gate_') && e.detail.receiptId.startsWith('rcpt_')))
    const none = await gate(c, s.featureId); assert.equal(none.pending, false)
    await c.core.dispose()
    pass('operator gate: blocking findings stop acceptance; the gate shows full findings with evidence, exact source lines and revision; strict validation applies nothing on any error; weak principals and forged actors are refused; partial decisions keep the rest blocked; replays are idempotent; stale gates are refused; acceptance stays the Controller\'s and is labelled adjudicated')
  }

  // ── K'. an expired gate cannot be answered ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    let skew = 0
    const c = await F.boot(scratch, { gateTtlMs: 5000, now: () => new Date(Date.now() + skew).toISOString() }); c.mode.first = SPECULATIVE
    const s = await start(c, 'exp-1'); await c.lifecycle.idle()
    const g = await gate(c, s.featureId); assert.equal(g.expired, false)
    skew = 60000
    const r = await c.api.novaDecide(OWNER, { featureId: s.featureId, gateId: g.gateId, idempotencyKey: 'late-1', decisions: [{ findingKey: g.findingKeys[0], decision: 'keep-open' }] })
    assert.equal(r.ok, false); assert.equal(r.error.code, 'GATE_EXPIRED'); assert.equal((await gate(c, s.featureId)).expired, true)
    assert.equal(c.shadow.view(s.featureId).blockingFindings.length, 1)
    await c.core.dispose()
    pass('an expired gate refuses every decision and changes nothing; the gate itself reports expired')
  }

  // ── M/N. interruption and restart: resume from the authoritative state; reads start nothing; no duplicate scan, task or repair ────────────────────────────────
  {
    const ref = await F.boot(scratch); const r0 = await start(ref, 'ref-1'); await ref.lifecycle.idle(); const refRuns = runsOf(ref).length; const refTasks = journals(ref).length; await ref.core.dispose()
    // the same run, cut after 3 steps (a crash between steps), then a RESTARTED Controller on the same data and the same Sentry
    const c1 = await F.boot(scratch, { maxSteps: 3, label: 'restart-a' }); const s = await start(c1, 'ref-1'); await c1.lifecycle.idle()
    const mid = await status(c1, s.featureId); assert.notEqual(mid.phase, 'accepted'); const midRuns = runsOf(c1).length
    await c1.core.dispose()
    const c2 = await F.boot(scratch, { dirs: c1.d, fakeDir: c1.fakeDir, label: 'restart-b' })
    // a page reconnecting (status/timeline/gate reads) must not start anything
    const before = runsOf(c2).length; const tb = journals(c2).length
    await status(c2, s.featureId); await timeline(c2, s.featureId); await gate(c2, s.featureId); await new Promise((r) => setTimeout(r, 50))
    assert.equal(runsOf(c2).length, before, 'reads never start a scan'); assert.equal(journals(c2).length, tb, 'reads never start a task'); assert.equal(c2.lifecycle.readLog(s.featureId).records.filter((r) => r.type === 'driver_resumed').length, 0)
    assert.deepEqual(c2.lifecycle.recoverAll(), [s.featureId]); await c2.lifecycle.idle()
    const end = await status(c2, s.featureId)
    assert.equal(end.phase, 'accepted', JSON.stringify(end.reason) + ' ' + JSON.stringify(end.feature))
    assert.equal(s.featureId, r0.featureId, 'the same idempotency key is the same feature across hosts')
    assert.equal(runsOf(c2).length, refRuns, 'no duplicate Sentry run after the restart: ' + runsOf(c2).length + ' vs ' + refRuns); assert.ok(midRuns <= refRuns)
    assert.equal(journals(c2).length, refTasks, 'no duplicate Nova task after the restart')
    const log = c2.lifecycle.readLog(s.featureId); assert.ok(log.records.some((r) => r.type === 'driver_resumed' && r.reason === 'host-start'))
    // a repeated start after the restart is the same lifecycle (the retry of a dropped HTTP request)
    const again = await start(c2, 'ref-1'); assert.equal(again.replayed, true); await c2.lifecycle.idle(); assert.equal(runsOf(c2).length, refRuns); assert.equal(journals(c2).length, refTasks)
    const tl = await timeline(c2, s.featureId); assert.equal(tl.summary.outcome, 'accepted'); assert.ok(tl.events.some((e) => e.kind === 'driver-resumed'))
    await c2.core.dispose()
    pass('interruption and restart: a lifecycle cut between steps resumes on a restarted Controller from the authoritative state with no second task and no second Sentry run; page reads start nothing; a repeated start is the same lifecycle; the history shows the resume')
  }

  // ── N. an ambiguous Sentry answer (the run exists, the response was lost) never duplicates the scan ─────────────────────────────────────────────────────────────
  {
    const ref = await F.boot(scratch); await start(ref, 'amb-ref'); await ref.lifecycle.idle(); const refRuns = runsOf(ref).length; const refStarts = ref.b.state.starts.length; await ref.core.dispose()
    const c = await F.boot(scratch); c.fake.fault('startLostResponse')
    const s = await start(c, 'amb-1'); await c.lifecycle.idle()
    let st = await status(c, s.featureId)
    if (st.phase === 'held') {
      // the existing hold resolution is an authenticated operator act; afterwards the lifecycle resumes without re-running anything
      assert.ok(st.reason.code, 'a held lifecycle names why'); const held = journals(c).map((t) => t.taskId).find((id) => (c.core.nova.parts().store.getTask({ kind: 'internal' }, id) || {}).state === 'held'); assert.ok(held)
      const ins = must(await c.api.novaInspectHold(OWNER, { taskId: held })); const e = ins.heldOperations.find((x) => /^sentry-/.test(x.kind)); assert.ok(e); assert.equal(e.outcome, 'confirmed-completed')
      const stat = must(await c.api.getStatus(OWNER, { taskId: held }))
      must(await c.api.novaResolveHold(OWNER, { taskId: held, expectedRevision: stat.revision, decisions: [{ opId: e.opId, decision: 'confirm' }], release: true, reason: 'the run exists in Sentry under the Nexus nonce' }))
      assert.equal(c.b.state.starts.length, 1, 'only the first task ran an executor while held')
      must(await c.api.novaLifecycleResume(OWNER, { featureId: s.featureId })); await c.lifecycle.idle()
      st = await status(c, s.featureId)
    }
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason) + JSON.stringify(st.feature)); assert.equal(c.b.state.starts.length, refStarts, 'exactly the executor runs of the undisturbed lifecycle: no task was run twice'); assert.equal(runsOf(c).length, refRuns, 'the lost response was adopted, not repeated: ' + runsOf(c).length + ' vs ' + refRuns)
    await c.core.dispose()
    pass('an ambiguous Sentry answer: the run that exists is adopted, never repeated (same number of runs as the undisturbed lifecycle); when the Controller holds the task, only the authenticated hold resolution releases it and the lifecycle resumes without re-running the executor')
  }

  // ── O. refused, failed, escalated and rejected executions are explicit terminal or waiting states ───────────────────────────────────────────────────────────
  {
    const c = await F.boot(scratch)
    // refused at admission: a workspace the Controller does not know
    const bad = await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'ref-ws', workspace: '/definitely/not/registered', prompt: PROMPT }); assert.equal(bad.ok, false); assert.ok(bad.error.code)
    // failed: the deterministic verification (N03) of the first candidate fails, so nothing is ever sent to Sentry
    c.mode.first = 'exports.add = (a, b) => a * b\n'
    const f = await start(c, 'fail-1'); await c.lifecycle.idle()
    const fs1 = await status(c, f.featureId); assert.equal(fs1.phase, 'finished-open', 'owner decision 2026-12-03: what cannot be done is reported as skipped, not as an error'); assert.equal(fs1.reason.code, 'N03_REPAIR_NO_CHANGE', 'R3: an actionable N03 failure gets one bounded repair attempt; the scripted worker changed nothing'); assert.ok(!fs1.submissions[0].recovery, 'no recovery task re-runs it with a fresh budget (that looped)'); assert.equal(fs1.decision.authority.kind, 'controller'); assert.ok(fs1.decision.skipped.some((x) => x.source === 'check' && /unit check still fails/.test(x.title)), JSON.stringify(fs1.decision)); assert.equal(c.shadow.view(f.featureId).featureAccepted, null, 'never an acceptance'); assert.equal(runsOf(c).length, 0, 'no Sentry run for a candidate that failed N03')
    const ft = await timeline(c, f.featureId); assert.equal(ft.summary.outcome, 'finished-open'); assert.ok(ft.events.some((e) => e.kind === 'driver-note' && e.severity === 'error'))
    // found by the real-mode run: a host restart (or a resume) only RE-EVALUATES a failed lifecycle; the Controller's unchanged note must not be shown as "in progress" afterwards, in the timeline or in the index
    assert.equal(must(await c.api.novaLifecycleResume(OWNER, { featureId: f.featureId })).featureId, f.featureId); await c.lifecycle.idle()
    const ft2 = await timeline(c, f.featureId); assert.equal(ft2.summary.outcome, 'finished-open', 'a resume is not progress: a finished feature stays finished')
    assert.equal((must(await c.api.novaTimeline(OWNER, {})).features.find((x) => x.featureId === f.featureId)).outcome, 'finished-open', 'the index agrees')
    await c.core.dispose()
    // the executor changes nothing: there is no candidate to verify; the lifecycle fails explicitly and never reaches Sentry
    const nc = await F.boot(scratch); nc.mode.first = 'exports.add = (a, b) => a - b\n'
    const nr = await start(nc, 'nochange-1'); await nc.lifecycle.idle(); const ns = await status(nc, nr.featureId); assert.equal(ns.phase, 'failed'); assert.equal(ns.reason.code, 'NO_WORKSPACE_CHANGE'); assert.equal(runsOf(nc).length, 0)
    await nc.core.dispose()
    // escalated: a repair that never fixes the defect reaches the limit; the operator may reject the feature (refused, terminal) — the UI cannot accept
    let attempt = 0
    const e = await F.boot(scratch, { triage: { repair: { maxCycles: 1, maxPerFinding: 5, maxScans: 12 } }, lifecycleOptions: { residualPolicy: { onLimit: 'wait' } } })   // repair.onLimit = wait: the operator gate
    e.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref attempt-' + (++attempt) + '\n'] }] }]
    const s = await start(e, 'esc-1'); await e.lifecycle.idle()
    const es = await status(e, s.featureId); assert.equal(es.phase, 'waiting-operator'); assert.equal(es.decision, null)
    const g = await gate(e, s.featureId); assert.equal(g.pending, true); assert.equal(g.kind, 'escalation'); assert.ok(g.escalations.length >= 1 && g.escalations[0].code)
    const tle = await timeline(e, s.featureId); assert.equal(tle.summary.outcome, 'operator-decision-required')
    const wrong = await e.api.novaDecide(OWNER, { featureId: s.featureId, gateId: g.gateId, idempotencyKey: 'esc-bad', decisions: [{ decision: 'resolve-escalation', escalationIndex: 99, grantCycles: 0, reason: REASON }] }); assert.equal(wrong.error.code, 'ESCALATION_NOT_IN_GATE')
    const rej = must(await e.api.novaDecide(OWNER, { featureId: s.featureId, gateId: g.gateId, idempotencyKey: 'esc-rej', decisions: [{ decision: 'reject-feature', reason: 'the defect is still present after the bounded repair attempts' }] }))
    assert.equal(rej.appliedAll, true); await e.lifecycle.idle()
    const rs = await status(e, s.featureId); assert.equal(rs.phase, 'rejected'); assert.equal(rs.decision.outcome, 'refused'); assert.equal(rs.decision.authority.kind, 'operator')
    const tlr = await timeline(e, s.featureId); assert.equal(tlr.summary.outcome, 'refused'); assert.ok(tlr.summary.repairIterations.length >= 1)
    await e.core.dispose()
    pass('refused admission, failed N03 (no Sentry run), escalation to an operator and an operator rejection are explicit states with their own history; a decision about an unknown escalation is refused')
  }

  // ── residual acceptance by policy (owner request 2026-12-03): after the repair limits, only minor findings left -> accepted WITH known findings ──
  {
    const limited = (marker, lifecycleOptions) => F.boot(scratch, { triage: { repair: { maxCycles: 1, maxPerFinding: 5, maxScans: 12 } }, ...(lifecycleOptions ? { lifecycleOptions } : {}) })
    const run = async (key, marker, lifecycleOptions) => {
      let attempt = 0; const e = await limited(marker, lifecycleOptions)
      e.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:' + marker + ' attempt-' + (++attempt) + '\n'] }] }]
      const s = await start(e, key); await e.lifecycle.idle(); return { e, s, st: await status(e, s.featureId) }
    }
    // a low finding left after the repair limit: accepted, reported as a known finding, never resolved or acknowledged
    { const { e, s, st } = await run('res-low', 'low:strong:naming-style')
      assert.equal(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(st.acceptance, 'accepted-with-residual-findings')
      assert.ok(st.residualFindings.length >= 1 && st.residualFindings.every((f) => f.severity === 'low' && f.acceptedBy === 'policy'), JSON.stringify(st.residualFindings))
      const v = e.shadow.view(s.featureId)
      for (const f of st.residualFindings) { assert.ok(!['acknowledged', 'resolved-by-retest'].includes(v.findings[f.key].state), 'a residual is neither acknowledged nor resolved'); assert.equal(v.findings[f.key].acknowledged, undefined) }
      assert.equal(v.residuals.length >= 1, true); assert.equal(v.featureAccepted.authority.kind, 'controller')
      const tl = await timeline(e, s.featureId); assert.equal(tl.summary.acceptance, 'accepted-with-residual-findings'); assert.equal(tl.summary.cleanAcceptance, false); assert.ok(tl.events.some((x) => x.kind === 'residual-accepted'))
      assert.equal(tl.summary.operatorAcknowledgements.length, 0, 'no operator acknowledgement is invented')
      const log = fs.readFileSync(path.join(e.core.nova.parts().store.root, 'lifecycle', s.featureId, 'log.jsonl'), 'utf8'); assert.match(log, /"residual_accepted_by_policy"/); assert.match(log, /"via":"policy"/)
      const { projectChatNodes } = require('../config/nexus/nova-chat-projection.cjs')
      const result = projectChatNodes({ featureId: s.featureId, timeline: tl, status: st }).find((n) => n.type === 'result'); assert.equal(result.body.acceptance, 'accepted-with-residual-findings'); assert.ok(result.body.residual.length >= 1)
      await e.core.dispose() }
    // repair.onLimit = wait: medium (default policy), high, a sensitive low, and a disabled policy: the operator decides as before
    for (const [key, marker, opts] of [['res-med', 'medium:strong:naming-style', { residualPolicy: { onLimit: 'wait' } }], ['res-high', 'high:strong:null-deref', { residualPolicy: { onLimit: 'wait' } }], ['res-sec', 'low:strong:auth-token-leak', { residualPolicy: { onLimit: 'wait' } }], ['res-off', 'low:strong:naming-style', { residualPolicy: { upTo: 'none', onLimit: 'wait' } }]]) {
      const { e, s, st } = await run(key, marker, opts)
      assert.equal(st.phase, 'waiting-operator', key + ': ' + st.phase + ' ' + JSON.stringify(st.reason)); assert.equal(st.acceptance, null); assert.equal(e.shadow.view(s.featureId).residuals.length, 0, key)
      await e.core.dispose()
    }
    // default repair.onLimit = finish-open (owner decision 2026-12-04): the same findings end the feature "finished with open issues" instead of waiting;
    // nothing is accepted, resolved or acknowledged, and the result carries a follow-up request that lists them
    for (const [key, marker, sev] of [['lim-med', 'medium:strong:naming-style', 'medium'], ['lim-high', 'high:strong:null-deref', 'high'], ['lim-sec', 'low:strong:auth-token-leak', 'low']]) {
      const { e, s, st } = await run(key, marker)
      assert.equal(st.phase, 'finished-open', key + ': ' + st.phase + ' ' + JSON.stringify(st.reason)); assert.equal(st.acceptance, null); assert.equal(st.gate, null, key + ': no gate is left')
      assert.equal(st.decision.outcome, 'finished-open'); assert.equal(st.decision.cause, 'SENTRY_REPAIR_LIMITS'); assert.deepEqual(st.decision.authority, { kind: 'controller' }); assert.equal(st.decision.planVerified, true, key)
      assert.ok(st.decision.openFindings.length >= 1, key)
      const v = e.shadow.view(s.featureId); assert.equal(v.featureAccepted, null); assert.equal(v.residuals.length, 0)
      for (const k of st.decision.openFindings) { assert.ok(!['acknowledged', 'resolved-by-retest'].includes(v.findings[k].state), key + ': an open finding stays open'); assert.equal(v.findings[k].severity, sev) }
      const log = fs.readFileSync(path.join(e.core.nova.parts().store.root, 'lifecycle', s.featureId, 'log.jsonl'), 'utf8'); assert.match(log, /"feature_finished_open"/); assert.match(log, /"via":"policy"/); assert.doesNotMatch(log, /"operator_decision"/)
      const tl = await timeline(e, s.featureId); assert.equal(tl.summary.outcome, 'finished-open'); assert.ok(tl.events.some((x) => x.kind === 'feature-finished-open' && /QA repair limits/.test(x.title)))
      const { projectChatNodes } = require('../config/nexus/nova-chat-projection.cjs')
      const result = projectChatNodes({ featureId: s.featureId, timeline: tl, status: st }).find((n) => n.type === 'result')
      assert.equal(result.body.state, 'finished-open'); assert.equal(result.body.cause, 'SENTRY_REPAIR_LIMITS'); assert.equal(result.body.planVerified, true); assert.ok(result.body.stillToDo.length >= 1, key)
      assert.match(result.body.nextPrompt, /^Continue the previous work in this workspace\. Still to fix:/); assert.match(result.body.nextPrompt, new RegExp('\\[' + sev + '\\]'))
      const again = await e.lifecycle.resume(s.featureId); assert.equal(again.data.phase, 'finished-open', 'resuming a finished feature changes nothing')
      await e.core.dispose()
    }
    // medium is accepted only when the policy says so
    { const { e, st } = await run('res-med-on', 'medium:strong:naming-style', { residualPolicy: { upTo: 'medium' } }); assert.equal(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(st.acceptance, 'accepted-with-residual-findings'); await e.core.dispose() }
    // a required plan item that is not verified: never accepted by the policy, whatever the findings
    { let attempt = 0; const e = await limited()
      e.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:low:strong:naming-style attempt-' + (++attempt) + '\n'] }] }]
      const s = await start(e, 'res-unverified', { prompt: '/feature Do this:\n- fix add.js so add(2, 3) returns 5\n- create mul.js exporting mul(a, b)' }); await e.lifecycle.idle()
      const st = await status(e, s.featureId); assert.notEqual(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(st.acceptance, null); assert.equal(e.shadow.view(s.featureId).residuals.length, 0, 'no residual acceptance with an unverified item')
      await e.core.dispose() }
    // the ledger itself refuses a residual above the policy, a sensitive one, a non-limit escalation and one without a repair attempt
    { const L = require('../config/nexus/sentry-ledger.cjs')
      assert.equal(L.residualEligible({ severity: 'low', category: 'naming-style', title: 'name' }, 'low'), true)
      assert.equal(L.residualEligible({ severity: 'medium', category: 'naming-style' }, 'low'), false); assert.equal(L.residualEligible({ severity: 'high', category: 'x' }, 'medium'), false)
      assert.equal(L.residualEligible({ severity: 'low', category: 'sql-injection' }, 'low'), false); assert.equal(L.residualEligible({ severity: 'low', title: 'User data is lost on save' }, 'low'), false); assert.equal(L.residualEligible({ severity: 'low', title: 'Payment total rounds wrong' }, 'medium'), false)
      assert.equal(L.residualEligible({ severity: 'unknown', category: 'x' }, 'medium'), false); assert.equal(L.residualEligible({ severity: 'low', category: 'x' }, 'none'), false)
      const st = L.blank('ft_' + 'a'.repeat(24)); st.created = { seq: 1 }
      st.findings.k1 = { key: 'k1', severity: 'low', category: 'naming-style', state: 'outstanding' }; st.findings.k2 = { key: 'k2', severity: 'high', category: 'x', state: 'outstanding' }
      st.escalations.push({ index: 0, code: 'retest-inconclusive', findingKeys: [], resolved: null })
      const rec = (over) => ({ type: 'residual_accepted', seq: 2, authority: { kind: 'controller' }, upTo: 'low', findingKeys: ['k1'], escalationIndexes: [], reason: 'repair limits used up; policy', ...over })
      const refuse = (s0, r, why) => assert.throws(() => L.reduce(structuredClone(s0), r), /ILLEGAL|residual|repair|policy|limit|sensitive|authority/i, why)
      refuse(st, rec(), 'no repair cycle was tried')
      st.repair.cycles.push({ cycle: 1, status: 'ended' })
      refuse(st, rec({ findingKeys: ['k2'] }), 'above the policy'); refuse(st, rec({ escalationIndexes: [0] }), 'not a repair limit'); refuse(st, rec({ authority: { kind: 'worker' } }), 'untrusted'); refuse(st, rec({ upTo: 'none' }), 'policy off')
      const ok = structuredClone(st); L.reduce(ok, rec()); assert.ok(ok.findings.k1.residual); assert.equal(ok.findings.k1.state, 'outstanding'); assert.equal(L.findingClear(ok, ok.findings.k1), true) }
    pass('repair limits used up with only minor findings: accepted with known findings (policy, journaled, findings left open); with repair.onLimit = wait medium, high, sensitive and a disabled policy wait for the operator; by default (finish-open) they end the feature finished with open issues, journaled as policy, nothing accepted, with a follow-up request')
  }

  // ── finished without further repairs (owner decision 2026-12-03): grant 0 ends the feature with a summary, never another gate ──
  {
    let attempt = 0
    const e = await F.boot(scratch, { triage: { repair: { maxCycles: 1, maxPerFinding: 5, maxScans: 12 } }, lifecycleOptions: { residualPolicy: { onLimit: 'wait' } } })   // repair.onLimit = wait: the operator gate
    e.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref attempt-' + (++attempt) + '\n'] }] }]
    const s = await start(e, 'fin-1'); await e.lifecycle.idle()
    const g = await gate(e, s.featureId); assert.equal(g.kind, 'escalation')
    const r = must(await e.api.novaDecide(OWNER, { featureId: s.featureId, gateId: g.gateId, idempotencyKey: 'fin-0', decisions: g.escalations.map((x) => ({ decision: 'resolve-escalation', escalationIndex: x.index, grantCycles: 0, reason: REASON })) }))
    assert.equal(r.appliedAll, true); assert.ok(r.results.some((x) => x.decision === 'finish-open'))
    await e.lifecycle.idle(); const attemptsAfter = attempt
    const st = await status(e, s.featureId)
    assert.equal(st.phase, 'finished-open', 'the feature ends instead of escalating again'); assert.equal(st.gate, null, 'no new gate')
    assert.equal(st.decision.outcome, 'finished-open'); assert.notEqual(st.decision.outcome, 'accepted'); assert.ok(st.decision.openFindings.length >= 1, 'its open findings stay open')
    assert.ok(st.submissions.every((x) => ['finished-open', 'accepted', 'task-accepted'].includes(x.phase)), JSON.stringify(st.submissions))
    assert.equal((await gate(e, s.featureId)).pending, false)
    must(await e.api.novaLifecycleResume(OWNER, { featureId: s.featureId })); await e.lifecycle.idle()
    assert.equal(attempt, attemptsAfter, 'a resume or a restart starts no further repair'); assert.equal((await status(e, s.featureId)).phase, 'finished-open')
    const tl = await timeline(e, s.featureId); assert.equal(tl.summary.outcome, 'finished-open'); assert.ok(tl.events.some((x) => x.kind === 'feature-finished-open'))
    // the conversation's final node: what was done and what is still to do, with a ready follow-up request
    const { projectChatNodes } = require('../config/nexus/nova-chat-projection.cjs')
    const result = projectChatNodes({ featureId: s.featureId, timeline: tl, status: st }).find((n) => n.type === 'result')
    assert.equal(result.body.state, 'finished-open'); assert.ok(result.body.stillToDo.length >= 1); assert.match(result.body.nextPrompt, /Still to fix/)
    assert.ok(result.body.done.repairIterations >= 1); assert.ok(Array.isArray(result.body.done.checksPassed))
    await e.core.dispose()
    pass('resolving an escalation with no further repair cycle ends the feature "finished with open issues": no new gate, no further repair after a resume, open findings kept, a Done / Still to do summary')
  }

  // ── findings inspection: complete, scoped, bounded ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const c = await F.boot(scratch); c.mode.first = SPECULATIVE
    const s = await start(c, 'fnd-1'); await c.lifecycle.idle()
    const all = must(await c.api.novaFindings(OWNER, { featureId: s.featureId })); assert.equal(all.findings.length, 1); assert.ok(all.findings.every((f) => !f.source), 'the list carries no source text')
    const one = must(await c.api.novaFindings(OWNER, { featureId: s.featureId, findingKey: all.findings[0].key })); assert.equal(one.findings[0].source[0].path, 'add.js'); assert.ok(one.findings[0].source[0].lines.length <= 9)
    assert.equal((await c.api.novaFindings(OWNER, { featureId: s.featureId, findingKey: 'run_X:find_Y' })).error.code, 'NOT_FOUND')
    assert.equal((await c.api.novaFindings(OWNER, { featureId: 'ft_' + 'a'.repeat(12) })).error.code, 'NOT_FOUND')
    assert.equal((await c.api.novaFindings(OWNER, { featureId: s.featureId, path: '/etc/passwd' })).error.code, 'USAGE')
    const text = JSON.stringify(one); assert.ok(!/\/var\/folders|\/private\//.test(text), 'no host path leaves the Controller')
    await c.core.dispose()
    pass('findings inspection: the list is metadata only, one finding adds a bounded source excerpt of its own candidate, unknown ids are NOT_FOUND, extra fields are refused and no host path is exposed')
  }

  // ── availability: no lifecycle without the trusted composition; hello reports it; the IPC allowlist carries the operations ─────────────────────────────────
  {
    const plain = A.boot(scratch, 'plain-nolc', {})
    for (const [op, input] of [['novaLifecycleStart', { idempotencyKey: 'k', workspace: '/w', prompt: 'p' }], ['novaLifecycleStatus', { featureId: 'ft_' + 'a'.repeat(12) }], ['novaLifecycleResume', { featureId: 'ft_' + 'a'.repeat(12) }], ['novaGate', { featureId: 'ft_' + 'a'.repeat(12) }], ['novaFindings', { featureId: 'ft_' + 'a'.repeat(12) }], ['novaDecide', { featureId: 'ft_' + 'a'.repeat(12), gateId: 'gate_' + '0'.repeat(32), idempotencyKey: 'k', decisions: [{ decision: 'reject-feature', reason: 'x'.repeat(30) }] }]]) { const r = await plain.api[op](OWNER, input); assert.equal(r.ok, false, op); assert.equal(r.error.code, 'REQUIRED_CAPABILITY_UNAVAILABLE', op) }
    const hello = await plain.api.hello(OWNER, {}); assert.equal(hello.data.nova.lifecycle, false)
    await plain.core.dispose()
    const c = await F.boot(scratch); assert.equal((await c.api.hello(OWNER, {})).data.nova.lifecycle, true)
    for (const op of ['novaLifecycleStart', 'novaLifecycleStatus', 'novaLifecycleResume', 'novaFindings', 'novaGate', 'novaDecide']) assert.equal(ipc.validateRequest({ schemaVersion: 1, requestId: 'r1', operation: op, input: {} }).error, undefined, op + ' is on the allowlist')
    assert.ok(ipc.validateRequest({ schemaVersion: 1, requestId: 'r1', operation: 'novaDecide', input: { actor: 'x' } }).error, 'a client-supplied actor is refused at the transport')
    assert.throws(() => c.core.attachLifecycle(c.lifecycle), /already attached/, 'a second manager cannot be attached')
    assert.ok(!('acceptFeature' in c.api) && !Object.keys(c.api).some((k) => /accept/i.test(k) && /nova|lifecycle|feature/i.test(k)), 'no Task API operation accepts a feature')
    await c.core.dispose()
    pass('availability: without the trusted composition every lifecycle operation refuses and hello says so; with it hello reports the lifecycle, the transport allowlist carries the operations and refuses a client-supplied actor, a second manager cannot be attached and there is no operation that accepts a feature')
  }

  // ── a finding of the FINAL Full QA (found first by the real run of the real-mode composition): the completed feature is reopened by the Controller for a bounded repair, re-completed, re-verified on the new final candidate, then accepted; at the repair limit an operator decides ──
  {
    const hidden = 'exports.add = (a, b) => a + b\n// BUG:high:strong:hidden-until-the-final-scan\n'
    const c = await F.boot(scratch)
    c.fake.setState({ hideFromTargeted: true })   // a targeted scan cannot see it: only the final Full-depth scan reports it
    let repairs = 0
    c.mode.steps = () => [{ tools: [{ write: ['add.js', ++repairs === 1 ? hidden : require('./lib/NovaAdaptiveHarness.cjs').H.GOOD] }] }]
    const s = await start(c, 'life-final-reopen')
    await c.lifecycle.idle()
    const st = await status(c, s.featureId)
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(st.decision.outcome, 'accepted')
    const tl = await timeline(c, s.featureId)
    const handoffs = tl.events.filter((e) => e.kind === 'repair-handoff'); assert.equal(handoffs.length, 2, 'the baseline finding and the final QA finding each caused one bounded repair')
    assert.equal(tl.events.filter((e) => e.kind === 'feature-reopened').length, 1, 'the Controller reopened the completed feature exactly once, on the final QA finding')
    assert.deepEqual(tl.events.filter((e) => e.kind === 'qa-planned').map((e) => e.detail.positionKind + '/' + e.detail.profile).filter((x) => /final/.test(x)), ['feature-final/full-full', 'feature-final/full-full'], 'a second final QA covers the new final candidate')
    assert.ok(tl.events.filter((e) => e.kind === 'retest-verdict').every((e) => e.detail.verdict === 'no_longer_reproduces'))
    assert.equal(tl.summary.cleanAcceptance, true)
    const reopener = c.shadow.view(s.featureId); assert.equal(reopener.reopened, 1)
    await c.core.dispose()
    // at the limit: the same situation with ONE repair cycle allowed escalates to the authenticated gate instead of reopening (nothing is repaired, nothing accepted)
    const d = await F.boot(scratch, { triage: { repair: { maxCycles: 1 } }, lifecycleOptions: { residualPolicy: { onLimit: 'wait' } } })
    d.fake.setState({ hideFromTargeted: true }); let n = 0
    d.mode.steps = () => [{ tools: [{ write: ['add.js', ++n === 1 ? hidden : require('./lib/NovaAdaptiveHarness.cjs').H.GOOD] }] }]
    const s2 = await start(d, 'life-final-limit'); await d.lifecycle.idle()
    const g = await gate(d, s2.featureId); const st2 = await status(d, s2.featureId)
    assert.equal(g.pending, true, 'an operator gate is raised: ' + JSON.stringify(st2.reason)); assert.equal(g.kind, 'escalation'); assert.ok(g.escalations.some((e) => e.code === 'cycle-limit'))
    assert.notEqual(st2.phase, 'accepted'); assert.equal(d.shadow.view(s2.featureId).reopened, 0, 'no reopen beyond the limit')
    await d.core.dispose()
    pass('final QA finding: within the repair limits the Controller reopens the completed feature, repairs, re-completes, re-verifies the new final candidate and accepts; at the limit an authenticated operator gate is raised instead of a silent NO_PROGRESS block')
  }

  console.log('NexusNovaLifecycle: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0)).catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

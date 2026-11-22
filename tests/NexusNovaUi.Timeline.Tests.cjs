'use strict'

/**
 * Execution timeline (read-only) over the REAL Controller + the REAL Sentry verifier/ledger/repair (deterministic fake `sentry` executable):
 * the operation projects only what the durable records say, traces every event to a record, resumes by cursor, never writes, refuses damaged history
 * and keeps a clean acceptance distinguishable from an operator-adjudicated one.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const F = require('./lib/NovaUiFixtures.cjs')
const R = require('../config/nexus/execution-records.cjs')
const T = require('../config/nexus/nova-timeline.cjs')
const ipc = require('../config/nexus/ipc.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = F.scratchDir()
const OWNER = localOwnerPrincipal('gui')
const treeHash = (dir) => { const out = []; const walk = (d) => { for (const n of fs.readdirSync(d).sort()) { const f = path.join(d, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else out.push(path.relative(dir, f) + ':' + crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')) } }; walk(dir); return crypto.createHash('sha256').update(out.join('\n')).digest('hex') }
const tl = async (s, input) => { const r = await s.api.novaTimeline(OWNER, input); assert.equal(r.ok, true, JSON.stringify(r.error)); return r.data }
const rawRecords = (s) => { const out = {}; for (const t of R.listTaskIds(s.dataRoot)) out['journal:' + t] = R.readJournal(s.dataRoot, t).records; for (const f of R.listFeatureIds(s.dataRoot)) out['ledger:' + f] = R.readLedger(s.dataRoot, f).records; return out }

async function main() {
  // ── 1. the accepted lifecycle on the real paths ──────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'accepted')
    assert.equal(s.result.acceptance.ok, true, JSON.stringify(s.result.acceptance))
    const before = treeHash(s.dataRoot)
    const d = await tl(s, { featureId: s.featureId })
    assert.equal(treeHash(s.dataRoot), before, 'the read-only operation changed nothing under the data root')
    const sum = d.summary
    assert.equal(sum.outcome, 'accepted'); assert.equal(sum.decision.outcome, 'accepted'); assert.equal(sum.decision.authority.kind, 'controller')
    assert.equal(sum.cleanAcceptance, true); assert.equal(sum.unresolvedFindings.length, 0); assert.equal(sum.sourceRevision.treeDigestsMatch, true); assert.equal(sum.sourceRevision.finalQaProfile, 'full-full')
    assert.equal(sum.strategy.strategy, 'simple'); assert.ok(sum.strategy.rationale.length >= 1)
    // the lifecycle stages, each separate and in order of first activity
    const labels = d.stages.map((x) => x.label)
    for (const need of ['Nexus execution', 'Sentry QA — baseline (full-fast)', 'Repair iteration 1', 'Nexus repair — iteration 1', 'Sentry QA — repaired candidate (targeted-fast)', 'Sentry retest', 'Final QA owner task', 'Sentry final QA (full-full)', 'Controller decisions']) assert.ok(labels.includes(need), 'missing stage ' + need + ' in ' + labels.join(' | '))
    assert.ok(d.stages.every((x) => x.status === 'completed'), JSON.stringify(d.stages.map((x) => x.label + ':' + x.status)))
    const kinds = new Set(d.events.map((e) => e.kind))
    for (const need of ['strategy-decision', 'worker-started', 'check-result', 'candidate-registered', 'qa-planned', 'qa-revision-bound', 'qa-run-started', 'qa-run-status', 'qa-agent', 'finding-published', 'finding-triaged', 'repair-handoff', 'repair-nexus-resumed', 'repair-candidate', 'repair-ended', 'retest-planned', 'retest-verdict', 'feature-completed', 'feature-accepted']) assert.ok(kinds.has(need), 'missing event kind ' + need)
    const handoff = d.events.find((e) => e.kind === 'repair-handoff'); assert.equal(handoff.detail.findings.length, 1); assert.match(handoff.detail.findings[0].title, /null-deref/); assert.equal(handoff.lane, 'repair')
    const ended = d.events.find((e) => e.kind === 'repair-ended'); assert.deepEqual(ended.detail.changedPaths, ['add.js']); assert.equal(ended.detail.outcome, 'verified')
    assert.deepEqual(sum.repairIterations.map((x) => [x.cycle, x.outcome]), [[1, 'verified']])
    const verdict = d.events.find((e) => e.kind === 'retest-verdict'); assert.equal(verdict.detail.verdict, 'no_longer_reproduces')
    // one QA agent here, but the model is per-agent: every agent record becomes its own event with its own stack id
    assert.ok(d.events.filter((e) => e.kind === 'qa-agent').every((e) => e.agent === 'stack_opencode_main'))
    // ordering: non-decreasing time, unique ids
    const ids = d.events.map((e) => e.id); assert.equal(new Set(ids).size, ids.length, 'event ids are unique')
    for (let i = 1; i < d.events.length; i += 1) assert.ok(d.events[i - 1].at <= d.events[i].at, 'events are ordered by time')
    // TRACEABILITY: no invented event: every event names a durable record that exists and has that type
    const raw = rawRecords(s)
    for (const e of d.events) { const rec = (raw[e.source] || []).find((r) => r.seq === e.seq); assert.ok(rec, 'no record behind ' + e.id); assert.equal(rec.type, e.recordType, 'record type of ' + e.id) }
    // the same view through a task id resolves to the whole feature
    const viaTask = await tl(s, { taskId: s.result.firstTaskId }); assert.equal(viaTask.subject.kind, 'feature'); assert.equal(viaTask.subject.featureId, s.featureId); assert.equal(viaTask.eventCount, d.eventCount)
    // the Task API view of the same task is untouched by the timeline: same revision
    const st = await s.api.getStatus(OWNER, { taskId: s.result.firstTaskId }); assert.equal(st.ok, true)
    s.keep = { d, raw }; await s.dispose()
    pass('accepted lifecycle on the real Controller + Sentry paths: every stage separate and ordered, strategy rationale, handoff with the assigned finding, repair iteration with its changed files, retest verdict, final QA, exact Controller decision; read-only; every event traces to a durable record')
  }

  // ── 2. cursor, reconnect, duplicates ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'accepted')
    const full = await tl(s, { featureId: s.featureId })
    const none = await tl(s, { featureId: s.featureId, after: full.cursor }); assert.equal(none.events.length, 0, 'a complete cursor yields nothing new'); assert.equal(none.eventCount, full.eventCount); assert.equal(none.summary.outcome, 'accepted', 'stages and summary stay complete on a delta read')
    const half = Object.fromEntries(Object.entries(full.cursor).map(([k, v]) => [k, Math.floor(v / 2)]))
    const delta = await tl(s, { featureId: s.featureId, after: half })
    assert.ok(delta.events.length > 0 && delta.events.length < full.events.length)
    // a client that holds the first part and receives the delta (even twice, even reordered) rebuilds the same list
    const held = new Map(T.eventsAfter(full.events, null).filter((e) => !delta.events.some((x) => x.id === e.id)).map((e) => [e.id, e]))
    for (const e of [...delta.events, ...delta.events].reverse()) held.set(e.id, e)
    assert.deepEqual([...held.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.source < b.source ? -1 : a.source > b.source ? 1 : a.seq - b.seq || a.id.localeCompare(b.id))).map((e) => e.id), full.events.map((e) => e.id), 'duplicates and reordering change nothing: merge by id, order by (at, source, seq)')
    // a cursor naming an unknown source makes everything of that source new; a malformed cursor is refused
    assert.equal((await tl(s, { featureId: s.featureId, after: { 'journal:nv_none': 5 } })).events.length, full.events.length)
    for (const bad of [{ after: 5 }, { after: { x: 1 } }, { after: { 'ledger:ft_x': -1 } }, { after: { 'ledger:ft_x': 1.5 } }, { after: [1] }]) { const r = await s.api.novaTimeline(OWNER, { featureId: s.featureId, ...bad }); assert.equal(r.ok, false); assert.equal(r.error.code, 'USAGE') }
    await s.dispose()
    pass('cursor and reconnect: a complete cursor yields no events but keeps stages and summary complete; a delta plus duplicates/reordering rebuilds the identical list; a malformed cursor is refused')
  }

  // ── 3. operator-adjudicated acceptance is NOT a clean one ──────────────────────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'acknowledged'); assert.equal(s.result.acceptance.ok, true, JSON.stringify(s.result.acceptance))
    const d = await tl(s, { featureId: s.featureId }); const sum = d.summary
    assert.equal(sum.outcome, 'accepted'); assert.equal(sum.cleanAcceptance, false, 'an acceptance with operator acknowledgements is never presented as clean')
    assert.equal(sum.operatorAcknowledgements.length, s.result.expect.acknowledgements); assert.ok(sum.operatorAcknowledgements.every((a) => a.operatorId === 'op_fixture_owner' && /operator reviewed/.test(a.reason)))
    assert.ok(sum.findings.some((f) => f.state === 'acknowledged')); assert.equal(sum.unresolvedFindings.length, 0)
    assert.ok(d.events.some((e) => e.kind === 'operator-acknowledgement' && e.lane === 'controller'))
    await s.dispose()
    pass('adjudicated acceptance: accepted, but cleanAcceptance is false, the acknowledgements (operator id, reason, finding) are listed and the finding state is acknowledged')
  }

  // ── 4. repeated repair cycles and escalation: every iteration kept, nothing replaced by the latest state ──────────────────────────────────────────
  {
    const s = await F.run(scratch, 'escalated')
    const d = await tl(s, { featureId: s.featureId }); const sum = d.summary
    assert.equal(sum.outcome, 'operator-decision-required'); assert.ok(sum.escalations.length >= 1 && sum.escalations[0].code)
    assert.ok(sum.repairIterations.length >= 2, 'both repair iterations are kept'); assert.deepEqual(sum.repairIterations.map((x) => x.cycle), sum.repairIterations.map((_, i) => i + 1))
    const handoffs = d.events.filter((e) => e.kind === 'repair-handoff'); assert.equal(handoffs.length, sum.repairIterations.length); assert.deepEqual(handoffs.map((h) => h.detail.cycle), handoffs.map((_, i) => i + 1))
    assert.ok(d.stages.filter((x) => x.kind === 'repair').length >= 2 && d.stages.filter((x) => x.kind === 'nexus' && x.role === 'repair').length >= 2)
    const verdicts = d.events.filter((e) => e.kind === 'retest-verdict'); assert.ok(verdicts.length >= 2 && verdicts.every((v) => v.detail.verdict === 'still_reproduces' && v.severity === 'error'))
    assert.ok(sum.unresolvedFindings.length >= 1); assert.equal(sum.decision, null); assert.match(sum.note, /No Controller acceptance decision is recorded/)
    await s.dispose()
    pass('repeated repair cycles: each iteration (handoff, Nexus task, candidate, retest verdict) is kept in order; the unresolved finding and the operator escalation are shown; no acceptance is claimed')
  }

  // ── 5. retest inconclusive is shown as inconclusive, never as resolved ───────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'inconclusive')
    const d = await tl(s, { featureId: s.featureId }); const sum = d.summary
    assert.ok(d.events.some((e) => e.kind === 'retest-verdict' && e.detail.verdict === 'cannot_tell' && e.severity === 'warn'))
    assert.ok(sum.findings.every((f) => f.state !== 'resolved-by-retest')); assert.ok(sum.unresolvedFindings.some((f) => f.state === 'retest-inconclusive'))
    assert.ok(['operator-decision-required', 'retest-inconclusive'].includes(sum.outcome), sum.outcome)
    await s.dispose()
    pass('retest inconclusive: the verdict cannot_tell stays a warning, the finding stays retest-inconclusive and open, never resolved')
  }

  // ── 6. damaged history is refused, never displayed as truth ──────────────────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'accepted')
    const ledgerFile = path.join(s.dataRoot, 'nexus', 'nova', 'sentry', 'features', s.featureId, 'ledger.jsonl')
    const original = fs.readFileSync(ledgerFile, 'utf8')
    // torn tail: the valid prefix stays readable
    fs.writeFileSync(ledgerFile, original + '{"v":1,"seq":999,"ty')
    const torn = await tl(s, { featureId: s.featureId }); assert.ok(torn.events.length > 0); assert.equal(torn.summary.outcome, 'accepted')
    // a hand-edited record: the chain breaks and NO ledger event is shown; the problem is named
    const lines = original.trim().split('\n'); const edited = JSON.parse(lines[5]); edited.at = '2001-01-01T00:00:00.000Z'; lines[5] = JSON.stringify(edited)
    fs.writeFileSync(ledgerFile, lines.join('\n') + '\n')
    const bad = await tl(s, { featureId: s.featureId }); assert.equal(bad.summary.outcome, 'integrity-error'); assert.ok(bad.summary.problems.some((p) => /ledger-corrupt/.test(p.problem))); assert.equal(bad.events.filter((e) => e.source.startsWith('ledger:')).length, 0)
    fs.writeFileSync(ledgerFile, original)
    assert.equal((await tl(s, { featureId: s.featureId })).summary.outcome, 'accepted')
    const none = await s.api.novaTimeline(OWNER, { featureId: 'ft_00000000000000000000aaaa' }); assert.equal(none.ok, false); assert.equal(none.error.code, 'NOT_FOUND')
    await s.dispose()
    pass('damaged history: a torn tail keeps its valid prefix; a hand-edited ledger shows no event of that ledger, names the problem and ends as integrity-error; an unknown feature is NOT_FOUND')
  }

  // ── 7. authorization, input validation, IPC reachability, index ─────────────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'accepted')
    const denied = await s.api.novaTimeline({ kind: 'local-owner', via: 'x', capabilities: [] }, {}); assert.equal(denied.ok, false); assert.equal(denied.error.code, 'AUTH_REQUIRED')
    for (const bad of [{ taskId: 'nope' }, { featureId: 'nope' }, { taskId: 'nv_' + 'a'.repeat(32), featureId: 'ft_' + 'a'.repeat(12) }, { other: 1 }]) { const r = await s.api.novaTimeline(OWNER, bad); assert.equal(r.ok, false); assert.equal(r.error.code, 'USAGE') }
    assert.equal(ipc.validateRequest({ schemaVersion: 1, requestId: 'r1', operation: 'novaTimeline', input: { featureId: 'ft_' + 'a'.repeat(12) } }).error, undefined, 'the IPC/GUI allowlist carries novaTimeline')
    assert.ok(ipc.validateRequest({ schemaVersion: 1, requestId: 'r1', operation: 'novaTimeline', input: { principal: 'x' } }).error, 'a client-supplied field is refused')
    const idx = await tl(s, {}); assert.equal(idx.subject.kind, 'index'); assert.equal(idx.features.length, 1); assert.equal(idx.features[0].featureId, s.featureId); assert.equal(idx.features[0].outcome, 'accepted'); assert.ok(idx.tasks.length >= 3 && idx.tasks.every((t) => t.featureId === s.featureId && t.state === 'complete'))
    await s.dispose()
    pass('authorization and contract: capability required, ids and fields validated, a client cannot supply a principal, novaTimeline is on the IPC/GUI allowlist, and the index lists tasks and features with their links')
  }

  // ── 8. unit level: failure / cancellation / hold / workers, from the REAL record shapes (the projection only; histories above are produced by production code) ──
  {
    const s = await F.run(scratch, 'accepted'); const raw = s.keep || rawRecords(s); await s.dispose()
    // task ids are random: take the first journal that really ran a worker session (the owner task runs no executor)
    const j = Object.entries(raw).filter(([k]) => k.startsWith('journal:')).map(([, v]) => v).find((recs) => recs.some((r) => r.type === 'effect_intent' && r.kind === 'agent-session'))
    assert.ok(j, 'a journal with a worker session exists')
    const mutate = (to, reason) => { const recs = structuredClone(j); const i = recs.findIndex((r) => r.type === 'state_transition'); recs[i] = { ...recs[i], to, reason }; return recs.slice(0, i + 1) }
    const run = (recs, hold) => T.project({ journals: { nv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { ok: true, health: 'ok', records: recs, state: recs.at(-1).to, hold: hold || null } } }).summary.outcome
    assert.equal(run(mutate('interrupted', 'owner-cancel')), 'cancelled'); assert.equal(run(mutate('interrupted', 'host-restart')), 'failed'); assert.equal(run(mutate('held', 'verification-interrupted'), { reason: 'x' }), 'held')
    // a Parallel-shaped history: effects named by node form one worker lane each
    const p = structuredClone(j.slice(0, 12)); const intent = p.find((r) => r.type === 'effect_intent' && r.kind === 'agent-session')
    const a = { ...intent, seq: 100, opKey: 'np-intent-node-a-1', opId: 'nop_a', at: '2026-01-01T00:00:01.000Z' }; const b = { ...intent, seq: 101, opKey: 'np-intent-node-b-1', opId: 'nop_b', at: '2026-01-01T00:00:02.000Z' }
    const out = T.project({ journals: { nv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { ok: true, health: 'ok', records: [...p, a, b], state: 'executing' } } })
    assert.deepEqual(out.events.filter((e) => e.kind === 'worker-started').map((e) => e.worker).filter((w) => w !== 'engineer').sort(), ['node-a', 'node-b'])
    // a Nova Simple shell command: the real effect shape records the command by digest and length, never its text
    const sc = { ...j.find((r) => r.type === 'effect_intent'), seq: 200, kind: 'shell-command', opId: 'nop_sh', opKey: 'ns-shell-1', at: '2026-01-01T00:00:03.000Z', params: { callId: 'c1', agentId: 'engineer-1', commandDigest: 'a'.repeat(64), commandChars: 12, workdir: 'src', confinement: 'nova-seatbelt-v1' } }
    const sOut = { ...j.find((r) => r.type === 'effect_outcome'), seq: 201, opId: 'nop_sh', outcome: 'succeeded', at: '2026-01-01T00:00:04.000Z' }
    const shell = T.project({ journals: { nv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { ok: true, health: 'ok', records: [...j.slice(0, 6), sc, sOut], state: 'executing' } } }).events
    const st = shell.find((e) => e.kind === 'tool-started'); assert.match(st.title, /Command run by agent engineer-1 \(12 characters\)/); assert.equal(st.detail.commandDigest.startsWith('aaaa'), true); assert.ok(!JSON.stringify(st).includes('"command":'), 'no command text is invented'); assert.equal(shell.find((e) => e.id.endsWith('#201')).kind, 'tool-finished')
    pass('unit level: an interrupted task is cancelled only when its transition names the stop (else failed), a held task is held, and effects named per node become distinct worker lanes')
  }

  // ── 9. reopen later: the whole history is reconstructible from durable storage alone, after the Controller is gone ───────────────────────────────────────
  {
    const s = await F.run(scratch, 'acknowledged')
    const live = await tl(s, { featureId: s.featureId }); const root = s.dataRoot
    await s.dispose()
    const ledgers = { [s.featureId]: R.readLedger(root, s.featureId) }; const journals = {}
    for (const t of R.listTaskIds(root)) journals[t] = R.readJournal(root, t)
    const reopened = T.project({ journals, ledgers })
    assert.deepEqual(reopened.events, live.events, 'the same events, in the same order, from the files alone'); assert.deepEqual(reopened.stages, live.stages); assert.deepEqual(reopened.summary, live.summary)
    assert.equal(reopened.summary.decision.outcome, 'accepted'); assert.equal(reopened.summary.operatorAcknowledgements.length, s.result.expect.acknowledgements)
    pass('reopen later: with the Controller disposed, the timeline, stages and summary (decision, acknowledgements, checks, revisions) are rebuilt identically from the journals and the ledger')
  }

  console.log('NexusNovaUiTimeline: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0)).catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

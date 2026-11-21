'use strict'

/**
 * Lifecycle evidence capture (tests/lib/S3Evidence.cjs), exercised on the REAL verifier and ledger with the deterministic oracle CLI (no provider, no network):
 * the retest lifecycle (original run/finding, request, response, retest run, revision and content identity, agent identity, statuses, verdict or the reason there is
 * none), the final QA (exact revision and content identity, the final source, every finding with its annotations), the recording CLI (no prompt text, no credential),
 * and the A–E classification kept apart from harness success.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const Kit = require('./lib/SentryTestKit.cjs')
const Q = require('./lib/QualificationHarness.cjs')
const E = require('./lib/S3Evidence.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const FX = 'Q1-paginator'
const D = Q.fixtureOf(FX).defects[0]
const FIXED = Q.materialize(FX, { fixed: ['D1'] })

async function loop({ faults, refuseRetest, finalOracle = true, label, retestWho }) {
  const kit = Kit.createKit({ label })
  const log = []
  let cli = kit.makeCli()
  if (refuseRetest) { const base = cli; cli = { ...base, runRetest: async () => ({ kind: 'refused', code: 'RETEST_REFUSED_FOR_TEST', cause: 'error:RETEST_REFUSED_FOR_TEST', message: 'refused by the test double' }) } }
  const rec = E.recordingCli(cli, log)
  const v = kit.makeVerifier({ agents: ['opencode'], cli: rec, extra: retestWho ? { retestWho } : undefined })
  const f = v.registerFeature({ multiTask: true, principal: { kind: 'controller' } }).data.featureId
  const t = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; v.registerTask(f, t.taskId)
  const defective = Q.materialize(FX)
  const base = { path: D.file, title: 'Defect D1 in ' + D.file, severity: D.severity, confidence: 'strong', category: D.category, line: D.startLine, description: 'the page offset is wrong', agents: ['opencode'] }
  const oracle = [{ ...base, blob: sha(defective[D.file]) }]
  if (finalOracle) { oracle.push({ ...base, blob: sha(FIXED[D.file]), title: 'Slice shifted by one page (re-reported on the repaired file)' }, { ...base, blob: sha(FIXED[D.file]), title: 'totalPages(0, 3) returns 1', severity: 'medium', confidence: 'probable', line: 14, description: 'an empty collection has one page' }) }
  kit.fake.setState({ oracle, ...(faults ? { faults } : {}), usage: { inputTokens: 4000, outputTokens: 600, cachedInputTokens: 1000, turns: 3, durationMs: 900 } })
  const r0 = await v.verify({ featureId: f, taskId: t.taskId, attemptId: t.attemptId, candidate: kit.store.candidate(defective), prompt: 'build' }); assert.equal(r0.ok, true)
  v.accept({ featureId: f, taskId: t.taskId, attemptId: t.attemptId, n03: { outcome: 'passed', verdictDigest: sha('v') } })
  const fk = Object.values(v.view(f).findings).find((x) => Q.classify(Q.fixtureOf(FX), x, {}).defectId === 'D1').key
  v.startRepairCycle({ featureId: f, findingKeys: [fk], baseAttemptKey: v.view(f).baseline.attemptKey, allowanceDigest: sha('a'), briefDigest: sha('b') })
  const task = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; v.registerTask(f, task.taskId); v.bindRepairTask({ featureId: f, cycle: 1, taskId: task.taskId })
  const cand = kit.store.candidate(FIXED); v.recordRepairCandidate({ featureId: f, cycle: 1, candidate: cand, changedPaths: [D.file], diffDigest: sha('d'), violations: [] })
  await v.verify({ featureId: f, taskId: task.taskId, attemptId: task.attemptId, candidate: cand, prompt: 'repair' }); v.accept({ featureId: f, taskId: task.taskId, attemptId: task.attemptId, n03: { outcome: 'passed', verdictDigest: sha('v2') } })
  v.endRepairCycle({ featureId: f, cycle: 1, outcome: 'verified', reason: 'ok', attemptKey: task.taskId + '/' + task.attemptId })
  const rt = await v.retest({ featureId: f, attemptKey: task.taskId + '/' + task.attemptId, findingKeys: [fk] })
  for (const x of v.view(f).tasks) kit.journal.states.set(x.taskId, 'complete')
  v.completeFeature({ featureId: f, authority: { kind: 'controller' } }); const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; v.bindOwner({ featureId: f, ...owner, authority: { kind: 'controller' } })
  const fin = await v.verifyFinal({ featureId: f })
  return { kit, v, f, rt, fin, log, rec, fk }
}
const ctxOf = (c) => ({ files: FIXED, classify: (x) => Q.classify(Q.fixtureOf(FX), x, {}), defect: D, acceptance: (() => { const d = Q.toDir(FIXED); const r = Q.runAcceptance(FX, d); require('node:fs').rmSync(d, { recursive: true, force: true }); return r })() })

async function main() {
  // ── 1. the full loop: retest lifecycle and final QA, on the real ledger ───────────────────────────────────────────────────────────────────────
  {
    const c = await loop({ label: 'ev-full' }); assert.equal(c.rt.ok, true, JSON.stringify(c.rt).slice(0, 300)); assert.equal(c.fin.ok, true, JSON.stringify(c.fin).slice(0, 400))
    const view = c.v.view(c.f)
    const rl = E.retestLifecycle(view, c.log); assert.equal(rl.length, 1); const r = rl[0]
    assert.equal(r.request.items.length, 1); assert.equal(r.request.items[0].originalFindingId, view.findings[c.fk].findingId); assert.equal(r.request.items[0].originalRunId, view.findings[c.fk].runId, 'the original run and finding the retest was asked about')
    assert.ok(r.retestRunId && r.retestRunId !== view.findings[c.fk].runId, 'a retest run of its own'); assert.equal(r.run.status, 'completed'); assert.equal(r.revisionId, view.runs[r.retestRunId].revisionId); assert.equal(r.contentHash, view.revisions[r.revisionId].contentHash, 'revision identity and content identity')
    assert.equal(r.concluded, true); assert.equal(r.accepted, true); assert.equal(r.verdictStatus, 'verdict'); assert.equal(r.verdicts[0].verdict, 'no_longer_reproduces'); assert.equal(r.whyNoVerdict, null)
    assert.equal(r.agents.length, 1); assert.equal(r.agents[0].agentStackId, 'stack_opencode_main'); assert.equal(r.agents[0].status, 'completed'); assert.ok('modelId' in r.agents[0] && 'provider' in r.agents[0] && r.agents[0].usage, 'agent identity (provider/model) and usage')
    assert.ok(r.effects.some((e) => e.kind === 'run-retest' && e.state === 'succeeded'), 'the retest effect is part of the lifecycle')
    assert.equal(r.request.cliCall.request.items[0].findingId, r.request.items[0].originalFindingId); assert.equal(r.request.cliCall.request.who, 'reporter'); assert.equal(r.response.kind, 'ok', 'the response of the retest call')
    const final = E.finalLifecycle(view, ctxOf(c)); assert.equal(final.present, true)
    assert.equal(final.revisionId, view.attempts[final.attemptKey].revisionId); assert.equal(final.revisionContentHash, view.revisions[final.revisionId].contentHash); assert.equal(final.candidate.snapshotDigest, view.attempts[final.attemptKey].candidate.snapshotDigest)
    assert.equal(final.sourceIdentity.files[D.file].sha256, sha(FIXED[D.file]), 'the exact final source'); assert.equal(final.sourceIdentity.files[D.file].text, FIXED[D.file]); assert.match(final.sourceIdentity.treeDigest, /^[0-9a-f]{64}$/)
    assert.equal(final.run.status, 'completed'); assert.equal(final.evidence.accepted, true); assert.equal(final.findingCount, 2, 'every reported finding is preserved')
    for (const x of final.findings) { assert.ok(x.locations.length >= 1 && x.locations[0].path && 'line' in x.locations[0]); assert.ok(x.severity && x.confidence && x.triage && x.state && 'description' in x && Array.isArray(x.reproductionSteps)); assert.match(x.reproducible, /not-established/); assert.ok(typeof x.concernsTheRepairedDefect === 'boolean'); assert.ok(x.independentDeterministicCoverage) }
    const re = final.findings.find((x) => /re-reported/.test(x.title)); const other = final.findings.find((x) => /totalPages/.test(x.title))
    assert.equal(re.concernsTheRepairedDefect, true); assert.equal(re.independentDeterministicCoverage.covered, true); assert.equal(re.independentDeterministicCoverage.allPassOnTheFinalTree, true, 'the independent tests that name the repaired defect pass on the final tree')
    assert.equal(other.concernsTheRepairedDefect, false); assert.equal(other.independentDeterministicCoverage.covered, false); assert.ok(final.blockingFindingKeys.length >= 1)
    assert.ok(final.independentAcceptanceOnFinalTree.checks.length >= 2)
    pass('lifecycle capture on the real ledger: the original run and finding, the retest request and response, the retest run, revision and content identity, agent identity/status/usage, the verdict, the retest effect; the final revision, content identity, source and EVERY finding with location, severity, confidence, triage, state, whether it concerns the repaired defect and whether independent tests cover it')
  }

  // ── 2. an inconclusive retest and a refused retest are explained, not hidden ──────────────────────────────────────────────────────────────────
  {
    const inc = await loop({ label: 'ev-inc', faults: { retestCannotTell: true }, finalOracle: false })
    const r = E.retestLifecycle(inc.v.view(inc.f), inc.log)[0]; assert.equal(r.verdictStatus, 'inconclusive'); assert.equal(r.verdicts[0].verdict, 'cannot_tell'); assert.match(r.whyNoVerdict, /cannot_tell/); assert.equal(r.concluded, true)
    const ref = await loop({ label: 'ev-ref', refuseRetest: true, finalOracle: false })
    const views = ref.v.view(ref.f); const rr = E.retestLifecycle(views, ref.log)
    assert.equal(ref.log.filter((e) => e.method === 'runRetest').length, 1, 'the refused start is recorded once')
    if (rr.length) { assert.equal(rr[0].retestRunId, null); assert.equal(rr[0].verdictStatus, 'missing'); assert.match(rr[0].whyNoVerdict, /retest-start-answered-refused:RETEST_REFUSED_FOR_TEST/); assert.equal(rr[0].response.code, 'RETEST_REFUSED_FOR_TEST', 'the response of the refused call is kept: this is what shows why there was no verdict') }
    else assert.equal(ref.log.find((e) => e.method === 'runRetest').response.code, 'RETEST_REFUSED_FOR_TEST')
    pass('an inconclusive retest (the agent said cannot_tell) and a retest the CLI refused are both captured with the reason there is no verdict, and the refused call\'s response is kept')
  }

  // ── 3. the recording CLI: requests summarized (no prompt text, no credential), status CHANGES only, passthrough of the rest ─────────────────────
  {
    const kit = Kit.createKit({ label: 'ev-rec' }); const log = []; const base = kit.makeCli(); const rec = E.recordingCli(base, log)
    assert.equal(typeof rec.stats, 'function'); assert.deepEqual(Object.keys(rec.stats()).sort(), Object.keys(base.stats()).sort(), 'stats and every other method pass through')
    const sum = E.summarizeArgs('runStart', [{ projectId: 'proj_X', mode: 'full', depth: 'fast', revisionId: 'rev_X', paths: ['a', 'b'], agents: ['opencode'], timeoutMs: 1000, instructions: 'TOP-SECRET-PROMPT-TEXT nonce-123' }])
    assert.ok(!JSON.stringify(sum).includes('TOP-SECRET') && !JSON.stringify(sum).includes('nonce-123'), 'the prompt text is never recorded'); assert.match(sum.instructionsDigest, /^[0-9a-f]{16}$/); assert.equal(sum.paths, 2)
    const calls = []; const fakeCli = { stats: () => ({ calls: 0 }), runStatus: async (id) => { calls.push(id); return { kind: 'ok', data: { run: { status: calls.length < 3 ? 'agents_running' : 'completed' } } } }, runRetest: async () => ({ kind: 'ok', data: { run: { id: 'run_Y' } } }) }
    const rc = E.recordingCli(fakeCli, log); for (let i = 0; i < 5; i += 1) await rc.runStatus('run_Z'); await rc.runRetest({ projectId: 'proj_X', findings: [{ runId: 'run_A', findingId: 'find_B' }], who: 'reporter', timeoutMs: 5000 })
    assert.equal(log.filter((e) => e.method === 'runStatus').length, 2, 'five polls, two status changes recorded'); const rt = log.find((e) => e.method === 'runRetest'); assert.deepEqual(rt.request.items, [{ runId: 'run_A', findingId: 'find_B' }]); assert.equal(rt.response.kind, 'ok'); assert.match(rt.response.dataClip, /run_Y/)
    pass('recording CLI: mutating calls and status changes are recorded with a summarized request (no prompt text) and the response envelope; stats and the rest pass through untouched')
  }

  // ── 4. the A–E classification ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const base = { retestVerdictStatus: 'verdict', retestVerdict: 'no_longer_reproduces', independentFixed: true, finalUsable: true, finalFindings: [] }
    const cls = (o) => E.classify({ ...base, ...o }).category
    assert.equal(cls({}), 'A'); assert.equal(cls({ finalFindings: [{}] }), 'B-or-C-pending-adjudication', 'findings after a confirmed retest are never silently B')
    assert.equal(cls({ finalFindings: [{}, {}], adjudication: [{ verdict: 'unsupported' }, { verdict: 'unsupported' }] }), 'B'); assert.equal(cls({ finalFindings: [{}, {}], adjudication: [{ verdict: 'unsupported' }, { verdict: 'genuine' }] }), 'C')
    assert.equal(cls({ finalFindings: [{}], adjudication: [{ verdict: 'undecidable' }] }), 'B-or-C-pending-adjudication')
    assert.equal(cls({ retestVerdictStatus: 'missing', retestVerdict: null }), 'D'); assert.equal(cls({ retestVerdictStatus: 'inconclusive', retestVerdict: 'cannot_tell' }), 'D')
    assert.equal(cls({ infrastructureFailures: ['agent failed: PROVIDER_ERROR'] }), 'E'); assert.equal(cls({ infrastructureFailures: ['x'], retestVerdictStatus: 'missing' }), 'E', 'a provider failure outranks a missing verdict')
    assert.equal(cls({ finalUsable: false }), 'E'); assert.equal(cls({ retestVerdict: 'still_reproduces' }), 'B-or-C-pending-adjudication', 'retest and acceptance disagree: to adjudicate'); assert.equal(cls({ retestVerdict: 'still_reproduces', independentFixed: false }), 'not-fixed')
    assert.equal(cls({ independentFixed: false }), 'C', 'a clean final QA with a failing independent acceptance is a genuine remaining defect')
    assert.match(E.classify({ ...base, finalFindings: [{}] }).basis, /deterministic probe/)
    pass('classification A–E: harness success is not an input; findings after a confirmed retest need an adjudication (never silently B); a provider failure outranks a missing verdict; a missing or inconclusive retest is D')
  }

  // ── 5. direct, read-only queries of the Sentry side ──────────────────────────────────────────────────────────────────────────────────────────
  {
    const c = await loop({ label: 'ev-q', finalOracle: false }); const ids = Object.keys(c.v.view(c.f).runs)
    const rows = await E.sentryRunStates(c.kit.makeCli(), ids); assert.equal(rows.length, ids.length); for (const row of rows) { assert.ok(row.show && row.show.kind === 'ok'); assert.ok(row.parentStatus, 'the parent status as Sentry itself reports it'); assert.ok(row.status && row.status.kind === 'ok') }
    const bad = await E.sentryRunStates({ runShow: async () => { throw new Error('boom') }, runStatus: async () => { throw new Error('boom2') } }, ['run_X']); assert.equal(bad[0].showError, 'boom'); assert.equal(bad[0].statusError, 'boom2', 'a failed query is evidence too, never an exception')
    pass('read-only queries of Sentry for every run: parent status and agent-level fields as Sentry reports them; a failed query is recorded, not thrown')
  }

  // ── 6. the retest form: with one QA agent the campaign names it explicitly (Sentry's start gate checks EVERY stack for a retest that carries no agent list) ──
  {
    const dflt = await loop({ label: 'ev-who-default', finalOracle: false }); const rd = E.retestLifecycle(dflt.v.view(dflt.f), dflt.log)[0]
    assert.equal(rd.who, 'reporter'); assert.equal(rd.request.cliCall.request.who, 'reporter'); assert.equal(rd.request.cliCall.request.agents, null, 'the default is unchanged: the reporter form sends no agent list')
    const one = await loop({ label: 'ev-who-all', retestWho: 'all', finalOracle: false }); const r1 = E.retestLifecycle(one.v.view(one.f), one.log)[0]
    assert.equal(r1.who, 'all'); assert.equal(r1.request.cliCall.request.who, 'all'); assert.deepEqual(r1.request.cliCall.request.agents, ['opencode'], 'the attempt\'s own single plan agent is named explicitly'); assert.deepEqual(r1.agentsRequested, ['opencode'])
    assert.equal(r1.verdictStatus, 'verdict'); assert.equal(r1.verdicts[0].verdict, 'no_longer_reproduces', 'the same verdict as the reporter form with one agent'); assert.equal(r1.agents.length, 1)
    assert.throws(() => Kit.createKit({ label: 'ev-who-bad' }).makeVerifier({ agents: ['opencode'], extra: { retestWho: 'everyone' } }), /retestWho must be reporter or all/)
    pass('retest form: the default stays `reporter` (no agent list); `retestWho: all` names the attempt\'s single plan agent explicitly and yields the same verdict; any other value is refused')
  }

  console.log('NexusNovaSentryQualificationEvidence: ' + passed + ' assertion groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : e)); process.exit(1) })

'use strict'

/**
 * P2.5 qualification preparation — the REHEARSAL: the whole campaign pipeline on the six fixtures with a deterministic ORACLE standing in for the Sentry agents (no provider,
 * no network, no paid call). It proves, before any real run, that the Nexus side is ready to be measured: budget admission and mid-run cancellation, findings → triage →
 * bounded repair of the reference fix → fresh scan → retest → final QA → acceptance, the independent acceptance checks on every candidate, scoring against the ground truth,
 * single- versus multi-agent comparison, and the handling of a false positive on a decoy. Real agents will differ; this checks the instrument, not the agents.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const B = require(path.join(NX, 'sentry-budget.cjs'))
const Kit = require('./lib/SentryTestKit.cjs')
const Q = require('./lib/QualificationHarness.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const OP = { kind: 'operator', operatorId: 'op_rehearsal' }
const STACK = { opencode: 'stack_opencode_main', glm: 'stack_glm_main' }
const LIMITS = { maxRuns: 40, maxRunsPerScenario: 12, maxCampaignTokens: 4_000_000, maxCampaignUsd: 20, maxRunTokens: 400_000, maxAgentTokens: 200_000, maxRunUsd: 4, maxRunWallMs: 600_000, maxCampaignWallMs: 36_000_000, maxConsecutiveRejected: 4 }
const PRICES = Object.fromEntries(Object.values(STACK).map((s) => [s, { currency: 'USD', inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 4, source: 'rehearsal placeholder, not a real price', asOf: '2026-11-20' }]))
const keyOf = (t) => t.taskId + '/' + t.attemptId

function setup({ label, agents, extra, tasks = 1 }) {
  const kit = Kit.createKit({ label })
  const v = kit.makeVerifier({ agents, extra })
  const featureId = v.registerFeature({ multiTask: true, principal: { kind: 'controller' } }).data.featureId
  const ts = []; for (let i = 0; i < tasks; i += 1) { const taskId = Kit.taskId(); v.registerTask(featureId, taskId); ts.push({ taskId, attemptId: Kit.attemptId() }) }
  return { kit, v, featureId, tasks: ts }
}
const view = (c) => c.v.view(c.featureId)
const verifyTask = (c, t, cand, prompt = 'build') => c.v.verify({ featureId: c.featureId, taskId: t.taskId, attemptId: t.attemptId, candidate: cand, prompt })
const accept = (c, t) => c.v.accept({ featureId: c.featureId, taskId: t.taskId, attemptId: t.attemptId, n03: { outcome: 'passed', verdictDigest: Kit.sha256('v' + t.taskId) } })
const oracleOf = (fixtureId, who = {}) => Q.fixtureOf(fixtureId).defects.map((d) => ({ path: d.file, blob: sha(Q.materialize(fixtureId)[d.file]), title: 'Defect ' + d.id + ' in ' + d.file, severity: d.severity, confidence: 'strong', category: d.category, line: d.startLine, description: 'rehearsal oracle: ' + d.keywords.join(' '), ...(who[d.id] ? { agents: who[d.id] } : {}) }))
const scoreInput = (c) => Object.values(view(c).findings).map((f) => ({ sourceAgentStackId: f.sourceAgentStackId, title: f.title, description: f.description, severity: f.severity, confidence: f.confidence, locations: f.locations }))
const accepted = (fixtureId, files) => { const dir = Q.toDir(files); const r = Q.runAcceptance(fixtureId, dir); require('node:fs').rmSync(dir, { recursive: true, force: true }); return r }
/** The bounded repair accounting of P2 with a candidate that is the fixture's reference fix of the given defects. */
async function repairWith(c, fixtureId, findingKeys, fixed) {
  const base = view(c).baseline.attemptKey
  assert.equal(c.v.startRepairCycle({ featureId: c.featureId, findingKeys, baseAttemptKey: base, allowanceDigest: sha('a'), briefDigest: sha('b') }).ok, true)
  const cycle = view(c).repair.cycles.length; const task = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }
  c.v.registerTask(c.featureId, task.taskId); c.v.bindRepairTask({ featureId: c.featureId, cycle, taskId: task.taskId })
  const files = Q.materialize(fixtureId, { fixed }); const cand = c.kit.store.candidate(files)
  c.v.recordRepairCandidate({ featureId: c.featureId, cycle, candidate: cand, changedPaths: Object.keys(files).filter((p) => files[p] !== Q.materialize(fixtureId)[p]), diffDigest: sha('d'), violations: [] })
  const r = await verifyTask(c, task, cand, 'repair'); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(accept(c, task).ok, true)
  c.v.endRepairCycle({ featureId: c.featureId, cycle, outcome: 'verified', reason: 'accepted', attemptKey: keyOf(task) })
  return { task, key: keyOf(task), files }
}

async function main() {
  // ═══ 1. the resource guard: a run over its token cap is cancelled by Nexus (a recorded effect), never usable evidence ═══
  {
    const budget = B.createBudget({ limits: LIMITS, prices: PRICES }); const seen = new Set()
    const guard = (info) => { if (!seen.has(info.runId)) { seen.add(info.runId); budget.begin({ runId: info.runId, scenarioId: 'guard-1', stackIds: [STACK.opencode] }) } return budget.guard({ runId: info.runId, tokens: info.tokens, elapsedMs: info.elapsedMs }) }
    const c = setup({ label: 'guard', agents: ['opencode'], extra: { runNote: 'E2E-SCENARIO:hold', resourceGuard: guard, timing: undefined } })
    // a long monitor deadline: the guard, not the deadline, must be what stops the run
    const kit = c.kit; const v2 = kit.makeVerifier({ agents: ['opencode'], timing: { monitorDeadlineMs: 600000, pollMs: 1 }, extra: { runNote: 'E2E-SCENARIO:hold', resourceGuard: guard } })
    const reg = v2.registerFeature({ principal: { kind: 'controller' } }).data.featureId; const t = Kit.taskId(); v2.registerTask(reg, t); const att = Kit.attemptId()
    kit.fake.setState({ tokensPerPoll: 50000 })
    const r = await v2.verify({ featureId: reg, taskId: t, attemptId: att, candidate: kit.store.candidate(Q.materialize('Q1-paginator')), prompt: 'build' })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.disposition, 'evidence-rejected'); assert.equal(r.data.runStatus, 'cancelled'); assert.equal(r.data.usable, false, 'a guard-cancelled run is never usable evidence')
    const vw = v2.view(reg); const cancel = Object.values(vw.effects).find((e) => e.kind === 'run-cancel')
    assert.ok(cancel && cancel.state === 'succeeded' && cancel.params.reason === 'run-tokens', 'the cancellation is the verifier\'s own recorded effect, with the guard\'s reason')
    assert.ok(kit.journal.log.observations.some((o) => o.kind === 'sentry-resource-guard' && o.payload.code === 'run-tokens'), 'the decision is a trusted observation in the task journal')
    const rec = budget.observeRun({ runId: Object.keys(vw.runs)[0], scenarioId: 'guard-1', agents: [], wallMs: 1000, outcome: r.data.disposition })
    assert.equal(rec.tokens, null); assert.equal(budget.summary().accountedTokens, LIMITS.maxRunTokens, 'a cancelled run without a usage report costs the budget its worst case, never zero')
    // controls: no guard → the same scenario family completes normally; a guard that throws or says nothing never stops a run
    const ok = setup({ label: 'noguard', agents: ['opencode'] }); const ro = await verifyTask(ok, ok.tasks[0], ok.kit.store.candidate(Q.materialize('Q1-paginator'))); assert.equal(ro.data.disposition, 'evidence-accepted')
    const thr = setup({ label: 'throwing', agents: ['opencode'], extra: { resourceGuard: () => { throw new Error('boom') } } }); const rt = await verifyTask(thr, thr.tasks[0], thr.kit.store.candidate(Q.materialize('Q1-paginator'))); assert.equal(rt.data.disposition, 'evidence-accepted', 'a broken guard never turns a good run into a failure')
    pass('resource guard: reported tokens over the per-run cap make Nexus cancel the run through its own recorded effect (reason kept, trusted observation); the run ends cancelled and is never usable; the budget accounts it at its worst case; no guard, or a failing guard, changes nothing')
  }

  // ═══ 2. rehearsal: every fixture through the whole pipeline, scored against the ground truth ═══
  const summaries = {}
  {
    const budget = B.createBudget({ limits: LIMITS, prices: PRICES })
    const metered = async (scenarioId, agents, fn, c) => {
      const stacks = agents.map((a) => STACK[a]); const ad = budget.admit({ scenarioId, stackIds: stacks }); assert.equal(ad.allow, true, scenarioId + ' admitted: ' + JSON.stringify(ad.reasons))
      const before = Object.keys(view(c).runs).length; const res = await fn()
      const vw = view(c); const newRuns = Object.values(vw.runs).filter((x) => !x.seen).slice(before)
      for (const run of newRuns) { const att = vw.attempts[run.attemptKey]; const rt = run.retestKey ? vw.retests[run.retestKey] : null; const ev = rt ? rt.conclusion : att.evidence; budget.begin({ runId: run.runId, scenarioId, stackIds: stacks }); budget.observeRun({ runId: run.runId, scenarioId, kind: rt ? 'retest' : 'scan', agents: ((ev && ev.agents) || []).map((a) => ({ stackId: a.agentStackId, usage: a.usage })), wallMs: 60_000, outcome: ev && ev.accepted ? 'evidence-accepted' : 'evidence-rejected' }) }
      return res
    }
    for (const fx of Q.manifest().fixtures) {
      const agents = fx.id === 'Q5-inventory' ? ['opencode', 'glm'] : ['opencode']
      const who = fx.id === 'Q5-inventory' ? { D1: ['opencode'], D2: ['glm'] } : {}
      const c = setup({ label: 'rehearsal-' + fx.id, agents })
      const oracle = oracleOf(fx.id, who)
      // a false positive on a decoy: the second agent of the two-defect fixture flags the intentional `== null` (speculative)
      if (fx.id === 'Q5-inventory') oracle.push({ path: 'src/load.js', blob: sha(Q.materialize(fx.id)['src/load.js']), title: 'Loose null comparison in loadStock', severity: 'low', confidence: 'speculative', line: 6, description: 'qty == null', agents: ['glm'] })
      c.kit.fake.setState({ oracle, usage: { inputTokens: 40_000, outputTokens: 6_000, cachedInputTokens: 10_000, turns: 12, durationMs: 90_000 } })
      const defective = Q.materialize(fx.id)
      const r0 = await metered(fx.id + ':scan', agents, () => verifyTask(c, c.tasks[0], c.kit.store.candidate(defective), 'build the module'), c)
      assert.equal(r0.ok, true, fx.id + ' ' + JSON.stringify(r0)); assert.equal(r0.data.disposition, 'evidence-accepted'); accept(c, c.tasks[0])
      const s0 = Q.scoreScan({ fixtureId: fx.id, agents: agents.map((a) => STACK[a]), findings: scoreInput(c) })
      // detection as the oracle was told to behave
      assert.deepEqual(s0.missed, [], fx.id + ': the oracle reports every seeded defect'); assert.equal(s0.unionRecall, fx.defects.length ? 1 : null)
      if (fx.id === 'Q0-clean') { assert.equal(Object.keys(view(c).findings).length, 0, 'the clean control produces no finding'); summaries[fx.id] = s0; continue }
      // the acceptance on the defective candidate fails (the defects are real); every actionable finding is then repaired by the reference fix and retested
      const base = accepted(fx.id, defective); assert.notEqual(base.exitCode, 0)
      const fixedSoFar = []
      for (const d of fx.defects) {
        const f = Object.values(view(c).findings).find((x) => x.title.includes(d.id + ' in ' + d.file) && x.state === 'outstanding'); assert.ok(f, fx.id + ' ' + d.id + ' finding'); assert.equal(f.triage.class, 'actionable')
        fixedSoFar.push(d.id)
        const rp = await metered(fx.id + ':repair-' + d.id, ['opencode'], () => repairWith(c, fx.id, [f.key], fixedSoFar.slice()), c)
        const rt = await metered(fx.id + ':retest-' + d.id, ['opencode'], () => c.v.retest({ featureId: c.featureId, attemptKey: rp.key, findingKeys: [f.key] }), c)
        assert.equal(rt.ok, true, JSON.stringify(rt)); assert.equal(view(c).findings[f.key].state, 'resolved-by-retest', fx.id + ' ' + d.id + ' resolved by the retest')
        const ac = accepted(fx.id, rp.files); assert.equal(Q.defectsFixed(fx.id, ac)[d.id], true, 'the independent acceptance agrees that ' + d.id + ' is fixed'); assert.deepEqual(Q.regressionChecks(ac), [], 'the repair broke nothing')
        for (const other of fx.defects.filter((x) => !fixedSoFar.includes(x.id))) assert.equal(Q.defectsFixed(fx.id, ac)[other.id], false, 'and ' + other.id + ' is still open')
      }
      // anything that is not a seeded defect (a decoy hit) is a recorded false positive; an operator acknowledges it with a reason, as the final acceptance requires
      const open = view(c).blockingFindings; assert.ok(open.every((f) => f.triage.class !== 'actionable'))
      // feature completion and the final Full QA on the final candidate, owner-backed
      for (const t of view(c).tasks.map((x) => x.taskId)) c.kit.journal.states.set(t, 'complete')
      assert.equal(c.v.completeFeature({ featureId: c.featureId, authority: { kind: 'controller' } }).ok, true)
      const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; assert.equal(c.v.bindOwner({ featureId: c.featureId, ...owner, authority: { kind: 'controller' } }).ok, true)
      const fin = await metered(fx.id + ':final', agents, () => c.v.verifyFinal({ featureId: c.featureId }), c); assert.equal(fin.ok, true, JSON.stringify(fin)); assert.equal(fin.data.profile, 'full-full')
      for (const f of Object.values(view(c).findings).filter((x) => !require(path.join(NX, 'sentry-ledger.cjs')).findingClear({ findings: view(c).findings }, x))) assert.equal(c.v.acknowledge({ featureId: c.featureId, findingKey: f.key, principal: OP, reason: 'rehearsal: decoy hit judged a false positive' }).ok, true)
      c.kit.journal.states.set(owner.taskId, 'complete')
      const fullyFixed = Q.toDir(Q.materialize(fx.id, { fixed: fx.defects.map((d) => d.id) })); const ownerCandidate = c.kit.store.candidate(Q.readTree(fullyFixed)); require('node:fs').rmSync(fullyFixed, { recursive: true, force: true })
      const acc = c.v.acceptFeature({ featureId: c.featureId, authority: { kind: 'controller' }, ownerCandidate }); assert.equal(acc.ok, true, fx.id + ' ' + JSON.stringify(acc))
      assert.equal(c.v.featureStatus(c.featureId).data.state, 'accepted'); summaries[fx.id] = s0
    }
    const sm = budget.summary()
    assert.equal(sm.unknownUsageRuns.length, 0, 'every rehearsal run reported usage'); assert.ok(sm.runs >= 20 && sm.accountedUsdEstimate > 0 && sm.accountedUsdEstimate < LIMITS.maxCampaignUsd, 'the campaign accounting is consistent: ' + JSON.stringify({ runs: sm.runs, usd: sm.accountedUsdEstimate }))
    assert.deepEqual(Object.keys(sm.byStack).sort(), Object.values(STACK).sort()); assert.match(sm.note, /estimates/)
    assert.equal(summaries['Q5-inventory'].decoysFlagged, 1, 'the false positive on the decoy is recorded as such'); assert.equal(summaries['Q5-inventory'].perAgent[STACK.glm].precision < 1, true)
    pass('rehearsal on all six fixtures with a deterministic oracle: budget-admitted scans, clean control without findings, every seeded defect found, repaired by its reference fix, retested resolved, confirmed by the INDEPENDENT acceptance (no regression, others still open), final Full QA, the decoy false positive acknowledged, feature accepted; usage and estimated cost accounted per scenario and agent')
  }

  // ═══ 3. single versus multi-agent on the two-defect fixture ═══
  {
    const fx = 'Q5-inventory'; const who = { D1: ['opencode'], D2: ['glm'] }; const scans = {}
    for (const [label, agents] of [['opencode', ['opencode']], ['glm', ['glm']], ['multi', ['opencode', 'glm']]]) {
      const c = setup({ label: 'svm-' + label, agents }); c.kit.fake.setState({ oracle: oracleOf(fx, who) })
      const r = await verifyTask(c, c.tasks[0], c.kit.store.candidate(Q.materialize(fx))); assert.equal(r.data.disposition, 'evidence-accepted')
      scans[label] = [Q.scoreScan({ fixtureId: fx, agents: agents.map((a) => STACK[a]), findings: scoreInput(c) })]
    }
    const cmp = Q.compareSingleVsMulti(scans)
    assert.equal(cmp.byLabel.opencode.recall, 0.5); assert.equal(cmp.byLabel.glm.recall, 0.5); assert.equal(cmp.byLabel.multi.recall, 1); assert.deepEqual(cmp.onlyFoundByTheMultiAgentRun, [], 'each defect was found by one single agent; the union is what is better')
    pass('single versus multi-agent: each single agent finds half of the two-defect fixture, the multi-agent run finds both, and the comparison reports it from the same scoring')
  }
}

main().then(() => console.log(`NexusNovaSentryQualificationPipeline: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

'use strict'

/**
 * Nova strategy router inside a REAL Controller (enforced ownership, the Nova Foundation enabled the way a trusted host would) driven only through the
 * shared Task API: submit -> run (which routes, then dispatches to the existing Simple/Complex/Parallel driver) -> verify -> complete. The strategies are the real
 * drivers on a fake DSH agent surface; the provider (classifier, orchestrator, reviewer) is scripted. Recovery and crash cases: NexusNovaRouter.Recovery.Tests.cjs.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H, P } = A
const { loadModelRoles } = require('../config/nexus/model-roles.cjs')
const { decisionOf } = require('../config/nexus/strategy-router.cjs')
const ipc = require('../config/nexus/ipc.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-router-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const PR = H.principals.ipc
let n = 0
const boot = (hooks = {}) => A.boot(scratch, 't' + (++n), hooks)

const submit = (b, key, prompt = A.FIX_PROMPT, budget) => H.must(b.api, 'novaSubmit', PR, { idempotencyKey: key, workspace: b.d.workspace, prompt, ...(budget ? { budget } : {}) })
const run = (b, s, revision) => b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: revision === undefined ? s.revision : revision })
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error)); return r.data }
const status = async (b, taskId) => H.must(b.api, 'getStatus', PR, { taskId })
const verify = (b, taskId, revision, checks = ['unit']) => b.api.novaVerify(PR, { taskId, expectedRevision: revision, checks })
const complete = (b, taskId, revision) => b.api.novaComplete(PR, { taskId, expectedRevision: revision })
const scope = (st, agentId) => st.budget.scopes.find((x) => x.ownerAgentId === agentId)
const root = (st) => st.budget.scopes.find((x) => x.parentBudgetId === null)
const kinds = (b) => b.state.calls.map((c) => c.kind)
const calls = (b, kind) => A.calls(b.state, kind)
const trusted = (b, taskId, kind) => b.core.nova.parts().store.getTask({ kind: 'internal' }, taskId).evidence.filter((e) => e.trusted && e.kind === kind)
const fullRun = async (b, key, prompt, budget, checks = ['unit']) => { const s = await submit(b, key, prompt, budget); const r = must(await run(b, s)); const v = must(await verify(b, s.taskId, r.revision, checks)); return { s, r, v } }
const refused = (r, code) => { assert.equal(r.ok, false, 'expected a refusal'); assert.equal(r.error.code, code, JSON.stringify(r.error)); return r.error }

async function main() {
  // ───────────── 1. Scenario A: a bounded defect goes to Simple with NO model call for routing ─────────────
  {
    const b = boot()
    const { s, r, v } = await fullRun(b, 'a1')
    assert.equal(r.strategy, 'simple'); assert.equal(r.routing.stage, 'A'); assert.equal(r.routing.classifierUsed, false); assert.equal(r.routing.classifierOutcome, 'skipped'); assert.equal(r.routingReplayed, false)
    assert.deepEqual(kinds(b), ['review'], 'the only model call of the whole task is the independent review: no classifier, no orchestrator')
    assert.equal(v.verdict, 'passed'); assert.equal(v.reviewDisposition, 'independent-pass')
    const done = must(await complete(b, s.taskId, v.revision)); assert.equal(done.state, 'complete')
    const st = await status(b, s.taskId)
    assert.equal(st.strategy, 'simple'); assert.equal(st.routing.state, 'routed'); assert.equal(st.routing.consistent, true)
    assert.deepEqual(st.agents.map((x) => x.role), ['worker', 'reviewer'], 'no classifier or orchestrator agent exists for a Simple task')
    assert.equal(st.execution.effects.find((e) => e.kind === 'agent-session').executorKind, 'emv2-muse')
    // the parent budget is the authorized total; the worker draws on that whole pool (owner decision 2026-12-03: requests and tokens are pooled), the reviewer keeps its one call
    const total = root(st); assert.deepEqual([total.limits.requests, total.limits.tokens], [120, 3000000])
    assert.deepEqual(scope(st, 'engineer-1').limits, { requests: 120, tokens: 3000000, costMicros: null, concurrent: null, retries: null }); assert.equal(scope(st, 'reviewer-1').limits.requests, 1)
    assert.ok(scope(st, 'engineer-1').limits.requests <= total.limits.requests && scope(st, 'engineer-1').limits.tokens <= total.limits.tokens, 'a role scope never exceeds the task ceiling')
    // the durable decision: trusted, attempt-bound, versioned, with the task revision it was made at
    const ev = trusted(b, s.taskId, 'strategy-decision'); assert.equal(ev.length, 1); const d = ev[0].payload
    assert.equal(d.strategy, 'simple'); assert.equal(d.attemptId, st.attempt.attemptId); assert.equal(d.taskId, s.taskId); assert.match(d.policyVersion, /^nexus\.strategy-policy\//); assert.match(d.policyConfigDigest, /^[0-9a-f]{64}$/)
    assert.equal(d.taskRevision, Number(s.revision)); assert.match(d.requestDigest, /^[0-9a-f]{64}$/); assert.equal(d.classifier.used, false); assert.equal(d.fallback, null)
    assert.ok(d.routes.selected.primaryWorker && d.routes.selected.reviewer && d.routes.available.parallel.available === true, 'the model routes available at selection time are recorded')
    assert.ok(d.budget.assumptions.secondsPerKiloToken > 0 && d.budget.allocation.worker.requests === 24); assert.ok(d.rationale.length >= 2); assert.ok(d.stageA.profile.components.length === 1)
    await b.core.dispose()
    pass('Scenario A: a bounded defect is routed to Simple deterministically (zero classifier or orchestrator calls), verified, completed, and the decision is durable and attempt-bound')
  }

  // ───────────── 2. Scenario B: an ambiguous planning-heavy task buys ONE classification and is dispatched to Complex ─────────────
  {
    const b = boot({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) })
    const s = await submit(b, 'b1', A.AMBIGUOUS_PROMPT)
    const r = must(await run(b, s))
    assert.equal(r.strategy, 'complex'); assert.equal(r.routing.stage, 'B'); assert.equal(r.routing.classifierUsed, true)
    assert.deepEqual(kinds(b), ['classify', 'plan-complex', 'assess-complex'], 'exactly one classification, then the existing Complex orchestrator calls, in that order')
    const c = calls(b, 'classify')[0]
    assert.equal(c.model, 'glm-5.3'); assert.equal(c.responseFormat, 'json_object', 'structured output only because the registry verified it for this model'); assert.equal(c.reasoningEffort, 'low', 'the reasoning effort the registry verified for this model'); assert.equal(c.maxOutputTokens, 4096); assert.equal(c.timeoutMs, 90000)
    assert.match(c.input, /STRATEGY CLASSIFIER/)
    const st = await status(b, s.taskId)
    assert.equal(st.routing.classification.outcome, 'valid'); assert.equal(st.routing.classification.recommendedStrategy, 'complex'); assert.ok(st.routing.classification.permitId)
    assert.deepEqual([st.routing.classification.usage.state, st.routing.classification.usage.tokensSource], ['settled', 'provider-reported']); assert.equal(st.routing.classification.usage.chargedTokens, 280, 'the classifier usage in the decision evidence is the N02 charge (provider-reported 200 in + 80 out)')
    const cl = scope(st, 'classifier-1'); assert.equal(cl.ledger.authorizedCalls, 1); assert.equal(cl.ledger.unknownTokenCalls, 0); assert.ok(cl.ledger.reportedTokens > 0, 'the classification is accounted through N02 like every other call')
    assert.equal(scope(st, 'orchestrator-1').ledger.authorizedCalls, 2); assert.equal(scope(st, 'engineer-1').ledger.authorizedCalls >= 1, true)
    const d = trusted(b, s.taskId, 'strategy-decision')[0].payload
    assert.equal(d.stage, 'B'); assert.equal(d.classifier.outcome, 'valid'); assert.equal(d.classifier.agreement, true); assert.equal(d.classifier.selfReportedConfidence, 'medium'); assert.equal(d.budget.classifierReserve.requests, 1)
    assert.equal(st.execution.effects.find((e) => e.kind === 'agent-session').executorKind, 'nova-complex')
    assert.equal(st.orchestration.strategy, 'complex')
    const v = must(await verify(b, s.taskId, r.revision)); assert.equal(v.verdict, 'passed'); assert.equal(must(await complete(b, s.taskId, v.revision)).state, 'complete')
    // the classifier text never reaches the worker or the orchestrator
    assert.ok(![...b.state.prompts.values()].some((t) => /STRATEGY CLASSIFIER|selfReportedConfidence/.test(t)), 'the worker never sees the classification')
    assert.ok(!calls(b, 'plan-complex')[0].input.includes('Coupled, hard, needs planning'), 'the orchestrator never sees the classifier rationale')
    await b.core.dispose()
    pass('Scenario B: one admitted classification on its own scope, structured output only where verified, then the existing Complex path; the classification never reaches a worker or the orchestrator')
  }

  // ───────────── 3. Scenario C: decoupled large components go to Parallel, workers really run side by side ─────────────
  {
    const b = boot({ files: P.FIXTURE, classify: () => ({ text: A.PARALLEL_CLASSIFICATION() }), steps: (id) => (P.DEFAULT_STEPS[id] ? P.DEFAULT_STEPS[id]() : [{ tools: [] }]) })
    const barrier = P.makeBarrier(2)
    b.ports.createSession = ((orig) => async (r) => { await orig(r); if (r.nodeId === 'add' || r.nodeId === 'mul') await barrier.arrive() })(b.ports.createSession)
    const s = await submit(b, 'c1', 'Fix add.js and mul.js and add the entry index.js as README.md describes.')
    const r = must(await run(b, s))
    assert.equal(r.strategy, 'parallel'); assert.equal(r.routing.stage, 'B'); assert.deepEqual(kinds(b).slice(0, 2), ['classify', 'plan-parallel'])
    assert.ok(b.state.peak >= 2, 'two workers were really live at the same time (a sequential run could not pass the barrier)')
    const d = trusted(b, s.taskId, 'strategy-decision')[0].payload
    assert.equal(d.strategy, 'parallel'); assert.ok(d.evaluated.parallel.marginVsSequential >= 0.2, 'chosen only because the expected saving cleared the required margin'); assert.ok(d.evaluated.parallel.estimate.tokens > d.evaluated.simple.estimate.tokens)
    assert.equal(d.assessment.width, 3); assert.equal(d.assessment.coupling, 'low')
    const st = await status(b, s.taskId); assert.equal(st.strategy, 'parallel'); assert.equal(st.execution.effects.find((e) => e.kind === 'agent-session').executorKind, 'nova-parallel')
    assert.ok(st.agents.some((x) => x.role === 'worker' && x.nodeId), 'per-node worker identities exist'); assert.ok(scope(st, 'classifier-1'))
    // parent bound: classifier + orchestrator + pool + reviewer never exceed the authorized total
    const total = root(st); const children = st.budget.scopes.filter((x) => x.parentBudgetId === total.budgetId)
    assert.ok(children.every((x) => x.limits.requests <= total.limits.requests && x.limits.tokens <= total.limits.tokens), 'pooled: each role may draw on the whole task budget, never more')
    const v = must(await verify(b, s.taskId, r.revision, ['calc'])); assert.equal(v.verdict, 'passed'); assert.equal(must(await complete(b, s.taskId, v.revision)).state, 'complete')
    await b.core.dispose()
    pass('Scenario C: a model-confirmed decoupled structure whose saving clears the margin runs on Parallel with concurrent workers, inside the parent budget, and completes only through N03/N04')
  }

  // ───────────── 4. Scenario D: insufficient budget — a cheaper ADMISSIBLE strategy, or a refusal with no model call ─────────────
  {
    // D1: Parallel preferred, the budget only fits a sequential strategy: the cheapest ADMISSIBLE one (Simple: parallelism is a speed-up, never a requirement), recorded
    const b1 = boot({ files: P.FIXTURE, classify: () => ({ text: A.PARALLEL_CLASSIFICATION() }) })
    const s1 = await submit(b1, 'd1', 'Fix add.js and mul.js and add the entry index.js as README.md describes.', { totalRequests: 30, totalTokens: 400000 })
    const r1 = must(await run(b1, s1)); assert.equal(r1.strategy, 'simple', 'the cheaper, still admissible strategy')
    const d1 = trusted(b1, s1.taskId, 'strategy-decision')[0].payload
    assert.equal(d1.fallback.find((f) => f.kind === 'strategy').from, 'parallel'); assert.equal(d1.fallback.find((f) => f.kind === 'strategy').to, 'simple'); assert.match(d1.fallback.find((f) => f.kind === 'strategy').reason, /budget-insufficient/)
    const st1 = await status(b1, s1.taskId); const total = root(st1); assert.deepEqual([total.limits.requests, total.limits.tokens], [30, 400000], 'the router never enlarged the parent budget')
    const kids = st1.budget.scopes.filter((x) => x.parentBudgetId === total.budgetId); assert.ok(kids.every((x) => x.limits.requests <= 30 && x.limits.tokens <= 400000), 'pooled: no role scope exceeds the task budget')
    assert.ok(kids.some((x) => x.ownerAgentId === 'classifier-1'), 'the classification was reserved first and counted against the same parent')
    await b1.core.dispose()
    // D2: nothing fits: refused before ANY model call, no scope beyond the parent, no execution, repeatable
    const b2 = boot({ files: A.AMBIGUOUS_FILES })
    const s2 = await submit(b2, 'd2', A.AMBIGUOUS_PROMPT, { totalRequests: 5, totalTokens: 60000 })
    const e2 = refused(await run(b2, s2), 'STRATEGY_REFUSED'); assert.equal(e2.details.classifierCalled, false); assert.ok(e2.details.reasons.length === 3)
    assert.equal(b2.state.calls.length, 0, 'no provider was contacted'); assert.equal(b2.state.sessions.size, 0)
    const st2 = await status(b2, s2.taskId); assert.equal(st2.budget.scopes.length, 1, 'only the parent exists'); assert.equal(st2.routing.state, 'refused'); assert.equal(st2.routing.refusal.code, 'NO_ADMISSIBLE_STRATEGY'); assert.equal(st2.status, 'running'); assert.equal(st2.completion.decided, null)
    refused(await run(b2, s2, st2.revision), 'STRATEGY_REFUSED'); assert.equal(b2.state.calls.length, 0, 'asking again still contacts nobody')
    assert.equal((await verify(b2, s2.taskId, (await status(b2, s2.taskId)).revision)).ok, false, 'nothing was executed, nothing can be verified')
    await b2.core.dispose()
    // D3: the classification IS affordable, then reveals a task that needs planning; only Simple still fits and Simple cannot safely do it: refuse (the classification stays charged)
    const b3 = boot({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) })
    const s3 = await submit(b3, 'd3', A.AMBIGUOUS_PROMPT, { totalRequests: 20, totalTokens: 272000 })
    const e3 = refused(await run(b3, s3), 'STRATEGY_REFUSED'); assert.equal(e3.details.classifierCalled, true); assert.match(e3.details.reasons.join(' '), /inadequate/)
    assert.deepEqual(kinds(b3), ['classify'], 'one classification and nothing else: no worker, no orchestrator, no review')
    const st3 = await status(b3, s3.taskId); assert.equal(scope(st3, 'classifier-1').ledger.authorizedCalls, 1); assert.equal(st3.budget.scopes.some((x) => x.ownerAgentId === 'engineer-1'), false, 'no worker scope was created')
    await b3.core.dispose()
    pass('Scenario D: fallback only to an admissible strategy and recorded; otherwise refusal with zero unauthorized calls; the parent budget is never enlarged')
  }

  // ───────────── 5. Scenario E: unavailable or unsafe execution is rejected, never replaced by an unsafe one, never completed ─────────────
  {
    const parallelChosen = () => ({ files: P.FIXTURE, classify: () => ({ text: A.PARALLEL_CLASSIFICATION() }) })
    const prompt = 'Fix add.js and mul.js and add the entry index.js as README.md describes.'
    // E1: Parallel is not composed on this host
    const e1 = boot({ ...parallelChosen(), available: { parallel: false } }); const s1 = await submit(e1, 'e1', prompt)
    const r1 = must(await run(e1, s1)); assert.notEqual(r1.strategy, 'parallel'); const d1 = trusted(e1, s1.taskId, 'strategy-decision')[0].payload
    assert.match(d1.routes.available.parallel.reasons.join(' '), /strategy-not-composed/); assert.equal(d1.fallback.find((f) => f.kind === 'strategy').from, 'parallel'); assert.equal(calls(e1, 'plan-parallel').length, 0)
    await e1.core.dispose()
    // E2: no isolated workspace support in the Simple adapter -> Parallel's gate rejects it
    const e2 = boot({ ...parallelChosen(), isolation: false }); const s2 = await submit(e2, 'e2', prompt); const r2 = must(await run(e2, s2)); assert.notEqual(r2.strategy, 'parallel')
    assert.match(trusted(e2, s2.taskId, 'strategy-decision')[0].payload.routes.available.parallel.reasons.join(' '), /nova-executor-not-configured/); await e2.core.dispose()
    // E3: the host cannot attest protection -> EVERY strategy is unavailable: refused, zero model calls, nothing started
    const e3 = boot({ ...parallelChosen(), attest: () => ({ ok: false, reason: 'peers-can-mutate-the-session' }) }); const s3 = await submit(e3, 'e3', prompt)
    const x3 = refused(await run(e3, s3), 'STRATEGY_REFUSED'); assert.match(JSON.stringify(x3.details.reasons), /unavailable: protection-not-verified/); assert.equal(e3.state.calls.length, 0); assert.equal(e3.state.sessions.size, 0)
    assert.equal((await status(e3, s3.taskId)).completion.decided, null); await e3.core.dispose()
    // E4: an invalid role route for one strategy (a secondary worker without verified tool calling) makes only that strategy unavailable
    const bad = JSON.parse(JSON.stringify(A.DOC)); bad.roleRouting.secondaryWorker = { provider: 'opencode-go', model: 'glm-5.3' }
    const regs = A.registries(); const badRegs = { ...regs, parallel: loadModelRoles(bad, { strategy: 'parallel' }) }; assert.equal(badRegs.parallel.ok, false)
    const e4 = boot({ ...parallelChosen(), registries: { simple: regs.simple, complex: regs.complex, parallel: badRegs.parallel }, doc: undefined }); const s4 = await submit(e4, 'e4', prompt)
    const r4 = must(await run(e4, s4)); assert.notEqual(r4.strategy, 'parallel'); assert.match(trusted(e4, s4.taskId, 'strategy-decision')[0].payload.routes.available.parallel.reasons.join(' '), /registry: secondaryWorker: glm-5.3 is not eligible for this role/); await e4.core.dispose()
    // E5: the classifier's route is not eligible for its role -> no classification; the documented conservative choice, Parallel excluded
    const noCls = JSON.parse(JSON.stringify(A.DOC)); noCls.roleRouting.classifier = { provider: 'opencode-go', model: 'qwen3.8-max' }
    const rr = A.registries(noCls); const e5 = boot({ ...parallelChosen(), registries: rr }); const s5 = await submit(e5, 'e5', prompt); const r5 = must(await run(e5, s5))
    assert.notEqual(r5.strategy, 'parallel'); assert.equal(calls(e5, 'classify').length, 0, 'no call to an ineligible route'); const d5 = trusted(e5, s5.taskId, 'strategy-decision')[0].payload
    assert.equal(d5.classifier.used, false); assert.equal(d5.classifier.reason, 'classifier-route-invalid'); assert.equal(d5.stage, 'A-fallback'); assert.ok(d5.fallback.some((f) => f.kind === 'classifier')); await e5.core.dispose()
    // E6: an N02-revoked classifier model is not called either
    const e6 = boot(parallelChosen()); await e6.core.nova.ensure(); e6.core.nova.parts().models.revoke('opencode-go', 'glm-5.3')
    const s6 = await submit(e6, 'e6', prompt); const r6 = must(await run(e6, s6)); assert.equal(calls(e6, 'classify').length, 0); assert.equal(trusted(e6, s6.taskId, 'strategy-decision')[0].payload.classifier.reason, 'classifier-role-not-admissible'); assert.notEqual(r6.strategy, 'parallel'); await e6.core.dispose()
    // E7: a platform without the confined shell: a host that REQUIRES it has no usable strategy; with it every strategy is available
    const e7 = boot({ ...parallelChosen(), requireConfinedShell: true, shell: { available: () => false, run: async () => ({}) } }); const s7 = await submit(e7, 'e7', prompt)
    const x7 = refused(await run(e7, s7), 'STRATEGY_REFUSED'); assert.match(JSON.stringify(x7.details.reasons), /confined-shell-unavailable-on-this-platform/); assert.equal(e7.state.calls.length, 0); await e7.core.dispose()
    // E8: the strategy that was chosen loses its model AFTER the decision: the admission refuses before provider contact, nothing completes
    const e8 = boot({}); const s8 = await submit(e8, 'e8', A.FIX_PROMPT); await e8.core.nova.ensure(); e8.core.nova.parts().models.revoke('opencode-go', 'muse-spark-1.3-contributor')
    const x8 = await run(e8, s8); assert.equal(x8.ok, false); assert.equal(e8.state.calls.length, 0, 'no provider contact'); assert.equal((await status(e8, s8.taskId)).completion.decided, null); await e8.core.dispose()
    pass('Scenario E: an uncomposed, isolation-less, unattested, mis-routed, revoked or platform-less strategy is rejected with its reason; no unsafe substitute, no provider contact, no completion')
  }

  // ───────────── 6. malformed or failed classification falls back conservatively and is charged once ─────────────
  {
    const cases = [
      ['prose', () => ({ text: 'I think it is parallel.' }), 'no-json-object'],
      ['truncated', () => ({ text: '', finish: { status: 'incomplete', reason: 'max_output_tokens', truncated: true } }), 'reply-truncated'],
      ['off-schema', () => ({ text: JSON.stringify({ recommendedStrategy: 'parallel' }) }), 'difficulty-missing-or-unknown'],
      ['cycle', () => ({ text: A.classification({ components: [A.comp('a', 's', ['b']), A.comp('b', 's', ['a'])] }) }), 'dependency-cycle'],
      ['http', () => ({ http: 503 }), 'provider-error'],
    ]
    for (const [label, hook, reason] of cases) {
      const b = boot({ files: A.AMBIGUOUS_FILES, classify: hook }); const s = await submit(b, 'f-' + label, A.AMBIGUOUS_PROMPT)
      const r = must(await run(b, s)); assert.notEqual(r.strategy, 'parallel', label + ': never Parallel without a confirmed structure')
      const d = trusted(b, s.taskId, 'strategy-decision')[0].payload
      assert.equal(d.stage, 'A-fallback', label); assert.equal(d.classifier.used, true, label); assert.match(d.classifier.outcome, /invalid|unavailable/, label); assert.equal(d.classifier.reason, reason, label); assert.ok(d.fallback.some((f) => f.kind === 'classifier'), label)
      assert.equal(calls(b, 'classify').length, 1, label + ': one attempt, never retried')
      const st = await status(b, s.taskId); assert.equal(scope(st, 'classifier-1').ledger.authorizedCalls, 1, label + ': the attempt stays charged'); assert.equal(st.routing.classification.outcome === 'invalid' || st.routing.classification.outcome === 'unavailable', true)
      await b.core.dispose()
    }
    // a malformed answer cannot pass for approval: nothing it says reached the journal except the typed outcome
    pass('a prose, truncated, off-schema, cyclic or failed classification becomes a conservative recorded fallback (never Parallel), charged once, never retried')
  }

  // ───────────── 7. idempotence: repeats, concurrency, stale revisions, forged decisions ─────────────
  {
    const b = boot({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) })
    const s = await submit(b, 'i1', A.AMBIGUOUS_PROMPT)
    const again = await submit(b, 'i1', A.AMBIGUOUS_PROMPT); assert.equal(again.taskId, s.taskId); assert.equal(again.replayed, true)
    const conflict = await b.api.novaSubmit(PR, { idempotencyKey: 'i1', workspace: b.d.workspace, prompt: 'something else entirely' }); refused(conflict, 'IDEMPOTENCY_CONFLICT')
    assert.equal((await status(b, s.taskId)).budget.scopes.length, 1, 'a repeated submission allocated nothing new')
    // stale revision: refused before routing, no model call
    refused(await run(b, s, '1'), 'STALE_ACTION'); assert.equal(b.state.calls.length, 0)
    // two concurrent runs: exactly one proceeds
    const [x, y] = await Promise.all([run(b, s), run(b, s)]); assert.deepEqual([x.ok, y.ok].sort(), [false, true]); assert.equal([x, y].find((r) => !r.ok).error.code, 'TASK_BUSY'); assert.equal(calls(b, 'classify').length, 1)
    const winner = [x, y].find((r) => r.ok).data
    // run again after completion of the run step: the decision is replayed, never recomputed, nothing is bought
    const st = await status(b, s.taskId); const d0 = trusted(b, s.taskId, 'strategy-decision'); assert.equal(d0.length, 1)
    const rerun = await run(b, s, st.revision); assert.equal(rerun.ok, false); assert.equal(rerun.error.code, 'TASK_NOT_RUNNABLE'); assert.equal(rerun.error.details.strategy, 'complex'); assert.equal(calls(b, 'classify').length, 1, 'no second classification'); assert.equal(trusted(b, s.taskId, 'strategy-decision').length, 1)
    assert.equal(winner.strategy, 'complex')
    // verify before any decision: refused (a decision is a precondition of execution AND of verification)
    const b2 = boot({}); const s2 = await submit(b2, 'i2'); const ve = await verify(b2, s2.taskId, s2.revision); refused(ve, 'STRATEGY_NOT_SELECTED'); await b2.core.dispose()
    // a forged decision is not a decision: an untrusted claim of the kind, or a trusted one bound to another task/attempt, satisfies nothing
    const b3 = boot({}); const s3 = await submit(b3, 'i3'); const parts = b3.core.nova.parts(); let v3 = parts.store.getTask({ kind: 'internal' }, s3.taskId); const at = v3.attempts.find((a) => a.attemptId === v3.currentAttemptId)
    const forgedPayload = { schema: 'nexus.strategy-decision/1', taskId: s3.taskId, attemptId: at.attemptId, strategy: 'parallel', executorKind: 'nova-parallel', policyVersion: 'forged' }
    parts.store.recordClaim({ kind: 'internal' }, { taskId: s3.taskId, attemptId: at.attemptId, kind: 'strategy-decision', opKey: 'forged-claim', subjectDigest: 'a'.repeat(64), payload: forgedPayload })
    parts.store.recordObservation({ kind: 'internal' }, { taskId: s3.taskId, attemptId: at.attemptId, kind: 'strategy-decision', opKey: 'forged-other-task', subjectDigest: 'b'.repeat(64), payload: { ...forgedPayload, taskId: 'nv_' + '0'.repeat(32) } })
    v3 = parts.store.getTask({ kind: 'internal' }, s3.taskId); assert.equal(decisionOf(v3), null, 'neither the untrusted claim nor the foreign-task observation is a decision')
    const r3 = must(await run(b3, s3, String(v3.revision))); assert.equal(r3.strategy, 'simple', 'the real router still decides on its own evidence'); await b3.core.dispose()
    // an execution effect of another strategy's executor is a defect, never silently accepted
    const b4 = boot({}); const s4 = await submit(b4, 'i4'); const r4 = must(await run(b4, s4)); const p4 = b4.core.nova.parts(); const v4 = p4.store.getTask({ kind: 'internal' }, s4.taskId); const a4 = v4.attempts.find((a) => a.attemptId === v4.currentAttemptId)
    const bogus = p4.store.beginEffect({ kind: 'internal' }, { taskId: s4.taskId, expectedRevision: v4.revision, attemptId: a4.attemptId, expectedAttemptRevision: a4.revision, opKey: 'bogus-publish', kind: 'workspace-publish', params: { executorKind: 'nova-parallel' }, replay: { policy: 'never' } })
    p4.store.settleEffect({ kind: 'internal' }, { taskId: s4.taskId, attemptId: a4.attemptId, opId: bogus.opId, opKey: 'bogus-publish-out', outcome: 'failed', result: {} })
    const st4 = await status(b4, s4.taskId); assert.equal(st4.routing.consistent, false); refused(await verify(b4, s4.taskId, st4.revision), 'ROUTING_MISMATCH'); void r4; await b4.core.dispose()
    // a held task is not routed to escape its hold, and a task with unresolved operations is not routable
    const b5 = boot({}); const s5 = await submit(b5, 'i5'); const p5 = b5.core.nova.parts(); const v5 = p5.store.getTask({ kind: 'internal' }, s5.taskId); const a5 = v5.attempts.find((a) => a.attemptId === v5.currentAttemptId)
    p5.store.transition({ kind: 'internal' }, { taskId: s5.taskId, expectedRevision: v5.revision, attemptId: a5.attemptId, expectedAttemptRevision: a5.revision, opKey: 'test-hold', to: 'held', reason: 'test-revocation' })
    const x5 = refused(await run(b5, s5, String(p5.store.getTask({ kind: 'internal' }, s5.taskId).revision)), 'TASK_HELD'); assert.equal(b5.state.calls.length, 0); assert.equal(b5.state.sessions.size, 0); void x5
    // an EXECUTING task with an unresolved operation is not routable either (the hold guard is not the only guard)
    const b6 = boot({}); const s6 = await submit(b6, 'i6'); const p6 = b6.core.nova.parts(); const v6 = p6.store.getTask({ kind: 'internal' }, s6.taskId); const a6 = v6.attempts.find((a) => a.attemptId === v6.currentAttemptId)
    p6.store.beginEffect({ kind: 'internal' }, { taskId: s6.taskId, expectedRevision: v6.revision, attemptId: a6.attemptId, expectedAttemptRevision: a6.revision, opKey: 'unresolved-op', kind: 'shell-command', params: { agentId: 'engineer-1' }, replay: { policy: 'never' } })
    const x6 = refused(await run(b6, s6, String(p6.store.getTask({ kind: 'internal' }, s6.taskId).revision)), 'TASK_NOT_ROUTABLE'); assert.equal(x6.details.reason, 'unresolved-operations'); assert.equal(b6.state.calls.length, 0); assert.equal(b6.state.sessions.size, 0)
    // verification uses the DECIDED strategy's own readiness gate: an aborted Complex task is "not ready", not merely "no execution"
    const b7 = boot({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }), assessComplex: () => ({ text: JSON.stringify({ decision: 'abort', reason: 'cannot be met' }) }) }); const s7 = await submit(b7, 'i7', A.AMBIGUOUS_PROMPT)
    refused(await run(b7, s7), 'ORCHESTRATOR_ABORTED'); const st7 = await status(b7, s7.taskId); assert.equal(st7.strategy, 'complex'); refused(await verify(b7, s7.taskId, st7.revision), 'ORCHESTRATOR_NOT_READY')
    await b7.core.dispose(); await b6.core.dispose(); await b5.core.dispose(); await b.core.dispose()
    pass('repeats, concurrent runs, stale revisions and forged decisions never change or duplicate a decision; verification needs one; a held task is not routed to escape its hold')
  }

  // ───────────── 8. the client chooses nothing: no strategy field, no per-role budget on the adaptive host, totals only there ─────────────
  {
    const b = boot({})
    for (const field of ['strategy', 'executorKind', 'orchestrator', 'model', 'provider', 'role', 'mode', 'router', 'force']) {
      const r = await b.api.novaSubmit(PR, { idempotencyKey: 'u-' + field, workspace: b.d.workspace, prompt: 'p', [field]: 'x' }); refused(r, 'USAGE')
      const t = await submit(b, 'u2-' + field); const rr = await b.api.novaRun(PR, { taskId: t.taskId, expectedRevision: t.revision, [field]: 'complex' }); refused(rr, 'USAGE')
    }
    refused(await b.api.novaSubmit(PR, { idempotencyKey: 'bud1', workspace: b.d.workspace, prompt: 'p', budget: { engineerRequests: 5 } }), 'USAGE')
    refused(await b.api.novaSubmit(PR, { idempotencyKey: 'bud2', workspace: b.d.workspace, prompt: 'p', budget: { totalRequests: 999999, totalTokens: 1 } }), 'BUDGET_INVALID')
    refused(await b.api.novaSubmit(PR, { idempotencyKey: 'bud3', workspace: b.d.workspace, prompt: 'p', budget: { totalRequests: -1 } }), 'USAGE')
    // only the local owner may operate; a plugin principal cannot route or run
    refused(await b.api.novaRun(H.principals.plugin, { taskId: (await submit(b, 'auth1')).taskId, expectedRevision: '3' }), 'AUTH_REQUIRED')
    const single = H.dirs(scratch, 'single'); const sb = H.bootCore(single, { calls: [] }, {}); refused(await sb.tasks.novaSubmit(PR, { idempotencyKey: 'x1', workspace: single.workspace, prompt: 'p', budget: { totalRequests: 5, totalTokens: 5 } }), 'USAGE')
    await sb.dispose(); await b.core.dispose()
    pass('no request field names a strategy, model or provider; the adaptive host takes totals only, single-strategy hosts refuse totals; only the local owner may run')
  }

  // ───────────── 9. dispatch fidelity: the decided strategy receives the task, attempt, workspace, identity and its pooled budget ─────────────
  {
    const simple = boot({}); const s1 = await submit(simple, 'x1'); const r1 = must(await run(simple, s1)); const st1 = await status(simple, s1.taskId)
    const sess = [...simple.state.sessions.entries()][0]; assert.equal(sess[1].workspace, fs.realpathSync(simple.d.workspace)); assert.equal(sess[0], r1.sessionId)
    const eff = st1.execution.effects.find((e) => e.kind === 'agent-session'); assert.equal(eff.state, 'succeeded')
    const binding = simple.simple.bindingOf(sess[0]); assert.ok(!binding, 'a finished session is unbound'); assert.equal(simple.state.sessions.size, 1)
    const complex = boot({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) }); const s2 = await submit(complex, 'x2', A.AMBIGUOUS_PROMPT); must(await run(complex, s2)); const st2 = await status(complex, s2.taskId)
    const d2 = trusted(complex, s2.taskId, 'strategy-decision')[0].payload
    for (const agent of ['engineer-1', 'orchestrator-1']) assert.deepEqual([scope(st2, agent).limits.requests, scope(st2, agent).limits.tokens], [root(st2).limits.requests, root(st2).limits.tokens], agent + ' draws on the whole task pool (pooled requests and tokens)')
    assert.deepEqual([scope(st2, 'reviewer-1').limits.requests, scope(st2, 'reviewer-1').limits.tokens], [d2.budget.allocation.reviewer.requests, d2.budget.allocation.reviewer.tokens], 'the reviewer keeps its recorded allocation')
    assert.equal(scope(st2, 'engineer-1').parentBudgetId, root(st2).budgetId)
    // the existing drivers' own recorded facts: plan evidence belongs to the same attempt, and the worker intent names the Complex executor
    assert.equal(st2.orchestration.plan.model.model, 'glm-5.3'); assert.equal(st2.attempt.attemptId, d2.attemptId)
    // the router contains no worker loop and no strategy logic of its own: dispatch is one call into the existing driver
    const found = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-foundation.cjs'), 'utf8')
    assert.match(found, /\(kind === COMPLEX_KIND \? sc\.complex : sc\.parallel\)\.driver\.run\(complexHost\(kind\), actor, next\)/)
    await simple.core.dispose(); await complex.core.dispose()
    pass('dispatch: the decided strategy gets the same task, attempt, workspace, identities and exactly the budget scopes the decision recorded; the router only hands over')
  }

  // ───────────── 10. verification and completion are untouched: a defective candidate is not completed whatever strategy ran it ─────────────
  {
    const b = boot({ simpleSteps: () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b + 0\n'] }] }] }); const s = await submit(b, 'v1'); const r = must(await run(b, s)); const v = must(await verify(b, s.taskId, r.revision))
    assert.equal(v.verdict, 'failed'); const st = await status(b, s.taskId); assert.equal(st.status, 'failed'); const c = await complete(b, s.taskId, st.revision); assert.equal(c.ok, false); assert.equal(c.error.code, 'COMPLETION_DENIED')
    const rev = boot({ simpleSteps: () => [{ tools: [{ write: ['add.js', H.SUBTLE] }] }] }); const s2 = await submit(rev, 'v2'); const r2 = must(await run(rev, s2)); const v2 = must(await verify(rev, s2.taskId, r2.revision)); assert.equal(v2.verdict, 'failed', 'the independent reviewer still fails a subtle defect only it can see')
    await b.core.dispose(); await rev.core.dispose()
    pass('N03/N04 are unchanged: a defective candidate (deterministic or reviewer-only) is not completed whichever strategy produced it; the router declares nothing')
  }

  // ───────────── 11. a single-strategy host is unchanged and exposes no routing ─────────────
  {
    const d = H.dirs(scratch, 'plain'); const state = { calls: [] }; const core = H.bootCore(d, state, {})
    const s = await H.submitTask(core.tasks, PR, d, 'p1'); const st = await H.must(core.tasks, 'getStatus', PR, { taskId: s.taskId })
    assert.equal(st.routing, null); assert.equal(st.strategy, null); assert.ok(!st.agents.some((x) => x.role === 'classifier'))
    assert.equal(core.nova.health().executor, 'synthetic-test'); await core.dispose()
    const ab = boot({}); assert.equal(ab.core.nova.health().executor, 'nova-adaptive'); await ab.core.dispose()
    pass('a single-strategy host reports no routing and no classifier; the adaptive host reports its kind')
  }
}

async function policyGroup() {
  // ───────────── 13. policy 1.2.0 (default) vs the preserved 1.1.1 baseline: the same task and the same classification route differently, and each decision records its own version and digest ─────────────
  const { TASKS } = require('./live/router-tasks.cjs'); const Pol = require('../config/nexus/strategy-policy.cjs')
  const simpleClassification = () => ({ text: A.classification({ recommendedStrategy: 'simple', difficulty: 'low', planningNeed: 'none', components: [A.comp('c1', 'm')] }) })
  const files = { 'README.md': TASKS.B.files['README.md'], 'add.js': H.BAD, ...Object.fromEntries(Object.entries(TASKS.B.files).filter(([f]) => f.startsWith('src/'))) }
  const decide = async (policy) => { const b = boot({ files, classify: simpleClassification, ...(policy ? { policy } : {}) }); const s = await submit(b, 'x1', TASKS.B.prompt); const r = must(await run(b, s)); const d = trusted(b, s.taskId, 'strategy-decision')[0].payload; await b.core.dispose(); return { strategy: r.strategy, version: d.policyVersion, digest: d.policyConfigDigest, overrides: d.assessment.groundedOverrides || [] } }
  const current = await decide(); const previous = await decide(Pol.previousConfig('1.1.1'))
  assert.equal(current.strategy, 'simple'); assert.deepEqual(current.overrides, []); assert.equal(current.version, 'nexus.strategy-policy/1.2.0')
  assert.equal(previous.strategy, 'complex'); assert.deepEqual(previous.overrides, ['difficulty', 'planningNeed']); assert.equal(previous.version, 'nexus.strategy-policy/1.1.1'); assert.notEqual(previous.digest, current.digest)
  pass('with the 1.2.0 default the task routes to Simple, with the preserved 1.1.1 configuration to Complex; each decision records its own policy version and digest')
}

async function ipcGroup() {
  // ───────────── 12. the same flow over the REAL authenticated IPC (unix socket, framing, host-derived principal) ─────────────
  const b = boot({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) })
  const server = await ipc.startIpcServer({ core: b.core, dataRoot: b.d.dataRoot, generation: 'gen-router-ipc' }); const client = await ipc.connectIpc({ dataRoot: b.d.dataRoot })
  const call = (op, input) => client.request(op, input)
  const sub = await call('novaSubmit', { idempotencyKey: 'ipc-1', workspace: b.d.workspace, prompt: A.AMBIGUOUS_PROMPT, budget: { totalRequests: 120, totalTokens: 3000000 } }); assert.equal(sub.ok, true, JSON.stringify(sub))
  assert.equal((await call('getStatus', { taskId: sub.data.taskId })).data.routing.state, 'unrouted', 'a submitted task has no strategy and no model call yet'); assert.equal(b.state.calls.length, 0)
  // the IPC layer and the Task API both refuse a client that tries to choose
  for (const bad of [{ strategy: 'parallel' }, { executorKind: 'nova-parallel' }, { force: 'parallel' }]) { const r = await call('novaRun', { taskId: sub.data.taskId, expectedRevision: sub.data.revision, ...bad }); assert.equal(r.ok, false); assert.ok(['USAGE', 'BAD_REQUEST', 'INVALID_REQUEST'].includes(r.error.code) || /USAGE|field|accepts/i.test(JSON.stringify(r.error)), JSON.stringify(r.error)) }
  assert.equal((await call('novaSubmit', { idempotencyKey: 'ipc-2', workspace: b.d.workspace, prompt: 'p', budget: { engineerRequests: 5 } })).ok, false, 'per-role budgets are refused on the adaptive host')
  assert.equal(b.state.calls.length, 0, 'refused requests reached no provider')
  const run = await call('novaRun', { taskId: sub.data.taskId, expectedRevision: sub.data.revision }); assert.equal(run.ok, true, JSON.stringify(run)); assert.equal(run.data.strategy, 'complex'); assert.equal(run.data.routing.classifierUsed, true)
  const ver = await call('novaVerify', { taskId: sub.data.taskId, expectedRevision: run.data.revision, checks: ['unit'] }); assert.equal(ver.data.verdict, 'passed')
  const st = (await call('getStatus', { taskId: sub.data.taskId })).data; assert.equal(st.routing.state, 'routed'); assert.equal(st.routing.decision.strategy, 'complex'); assert.equal(st.strategy, 'complex')
  const done = await call('novaComplete', { taskId: sub.data.taskId, expectedRevision: st.revision }); assert.equal(done.data.state, 'complete')
  assert.deepEqual(b.state.calls.map((c) => c.kind), ['classify', 'plan-complex', 'assess-complex', 'review'], 'one classification, the existing Complex calls, the independent review')
  await client.close(); await server.close(); await b.core.dispose()
  pass('over the real authenticated IPC: submit takes totals only, the decision is observable through getStatus, a client cannot name a strategy, and the routed Complex task is verified and completed')
}

main().then(policyGroup).then(ipcGroup).then(() => console.log(`NexusNovaRouter: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exitCode = 1 }).finally(() => fs.rmSync(scratch, { recursive: true, force: true }))

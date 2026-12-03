'use strict'

/**
 * R3 — the N03 repair lifecycle, on the real Controller (Nova Foundation, router, N01–N04, the corrected reviewer, the feature verifier and the
 * lifecycle stepper) with the deterministic doubles. An ACTIONABLE N03 failure (a failed deterministic check, or a review rejection with a concrete
 * blocking finding) opens the next attempt of the SAME task (`repair_pending → executing`) with the Controller's brief; the new candidate is verified
 * from scratch; Sentry never sees a candidate N03 has not passed; anything without a concrete defect, and anything over the attempt limit, fails closed.
 */
const assert = require('node:assert/strict')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const N03 = require('../config/nexus/n03-repair.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const OWNER = localOwnerPrincipal('gui')
const PROMPT = 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.'
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const WORKER_STEPS = 25   // enough scripted model calls to spend a 25-request pool
const COMMENTED = 'exports.add = (a, b) => a + b // the old body was a - b\n'   // passes the unit check, the honest reviewer rejects it (a concrete finding)
const runsOf = (c) => Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs))
const taskOf = (c, id) => c.core.nova.parts().store.getTask({ kind: 'internal' }, id)

async function lifecycle(c, key) {
  const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: key, workspace: c.workspace, prompt: PROMPT }))
  await c.lifecycle.idle()
  return { s, st: must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId })) }
}

async function main() {
  // ── 1. a concrete reviewer rejection → one N03 repair attempt of the same task → re-verified from scratch → Sentry → accepted ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    const prompts = []
    c.mode.simple = (r) => { prompts.push(r.text); return [{ tools: [{ write: ['add.js', prompts.length === 1 ? COMMENTED : H.GOOD] }] }] }
    const { s, st } = await lifecycle(c, 'n03-review')
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason))
    const t = taskOf(c, s.taskId)
    assert.equal(t.attempts.length, 2, 'one N03 repair attempt of the SAME task')
    const brief = N03.briefOf(t, t.attempts[1].attemptId)
    assert.ok(brief && brief.kinds.includes('reviewer') && brief.findings[0].path === 'add.js', JSON.stringify(brief))
    assert.equal(t.request.prompt, PROMPT, 'the original request is unchanged')
    assert.ok(prompts[1].startsWith(PROMPT) && /NEXUS N03 REPAIR/.test(prompts[1]) && /add\.js: defect/.test(prompts[1]), 'the repair attempt\'s worker gets the request AND the brief')
    const reviews = c.b.state.calls.filter((k) => k.kind === 'review').map((k) => String(k.input))
    assert.equal(reviews.length, 2, 'a NEW independent review of the repaired candidate')
    assert.match(reviews[1], /=== CONTROLLER INSTRUCTIONS FOR THIS TASK[^\n]*\n=== NEXUS N03 REPAIR/)
    assert.match(reviews[1], /later attempt of the SAME task/)
    assert.ok(reviews[1].includes('=== THE CURRENT REQUEST (the user\'s own words) ===\n' + PROMPT))
    assert.match(reviews[1], /--- diff: add\.js\n@@ after line 0 @@\n-exports\.add = \(a, b\) => a - b/, 'the diff is against the workspace BEFORE the task (the whole change is judged)')
    const verdicts = t.verifications.map((p) => p.verdict && p.verdict.outcome)
    assert.deepEqual(verdicts, ['failed', 'passed'])
    // Sentry saw only the candidate N03 passed (the repaired one): the first scan's candidate is attempt 2's
    const plans = Object.values(c.shadow.view(s.featureId).attempts)
    assert.ok(plans.every((a) => a.taskId !== s.taskId || a.attemptId === t.attempts[1].attemptId), 'no Sentry plan for the rejected attempt')
    const log = c.lifecycle.readLog(s.featureId).records.filter((r) => r.type === 'n03_repair_opened')
    assert.equal(log.length, 1); assert.deepEqual(log[0].kinds, ['reviewer'])
    await c.core.dispose()
    pass('reviewer rejection with a concrete finding: one bounded N03 repair attempt of the same task (request unchanged, brief to the worker), new independent review with the brief as Controller instructions and a diff against the pre-task workspace, Sentry only after N03 passed, accepted')
  }

  // ── 2. a failed deterministic check (and the review of the same defect) → repair → accepted ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    let n = 0
    c.mode.simple = () => [{ tools: [{ write: ['add.js', ++n === 1 ? 'exports.add = (a, b) => a - b // attempt 1\n' : H.GOOD] }] }]
    const { s, st } = await lifecycle(c, 'n03-unit')
    assert.equal(st.phase, 'accepted', JSON.stringify(st.reason))
    const t = taskOf(c, s.taskId); const brief = N03.briefOf(t, t.attempts[1].attemptId)
    assert.deepEqual(brief.kinds, ['deterministic', 'reviewer'])
    assert.equal(brief.failedChecks[0].checkId, 'unit'); assert.equal(brief.failedChecks[0].exitCode, 1)
    assert.match(brief.brief, /- unit: failed \(exit 1\)/); assert.match(brief.brief, /FAIL: add\(2,3\)/, 'the failing output reaches the worker')
    await c.core.dispose()
    pass('failed deterministic check: the brief carries the check, its exit code and the end of its output; the repaired candidate passes and is accepted')
  }

  // ── 3. the defect persists → the attempt limit ends the task, fail closed; Sentry is never called ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    let k = 0
    c.mode.simple = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b // attempt ' + (++k) + '\n'] }] }]
    c.b.state.varyFindings = true   // each attempt's defect differs, so every repair is progress and the attempt limit ends the task
    const { s, st } = await lifecycle(c, 'n03-limit')
    // owner decision 2026-12-03: not an error and no recovery loop: the feature finishes with the open defects listed as skipped (never accepted)
    assert.equal(st.phase, 'finished-open'); assert.equal(st.reason.code, 'N03_REPAIR_LIMIT', JSON.stringify(st.reason))
    assert.equal(st.decision.authority.kind, 'controller'); assert.equal(st.decision.cause, 'N03_REPAIR_LIMIT'); assert.ok(st.decision.skipped.some((x) => x.source === 'check' && /unit/.test(x.title)) && st.decision.skipped.some((x) => x.source === 'review' && x.location === 'add.js'), JSON.stringify(st.decision.skipped))
    assert.equal(c.shadow.view(s.featureId).featureAccepted, null, 'never an acceptance')
    assert.match(st.reason.message, /deterministic and reviewer verification of the task still fails after 2 N03 repair attempt/)
    const t = taskOf(c, s.taskId)
    assert.equal(t.attempts.length, 1 + N03.DEFAULTS.maxAttempts); assert.equal(t.state, 'repair_pending')
    assert.equal(runsOf(c).length, 0, 'Sentry never received a candidate N03 did not pass')
    await c.core.dispose()
    pass('persistent defect: exactly ' + N03.DEFAULTS.maxAttempts + ' N03 repair attempts, then N03_REPAIR_LIMIT: finished with the failing check and the review finding listed as skipped, never accepted; zero Sentry runs')
  }

  // ── 3c. a repair attempt whose orchestrator plan stays unreadable (asked twice): the run does not end in an error; it finishes with the first
  //       candidate's defects reported as skipped ──
  {
    let plans = 0
    const good = JSON.stringify({ summary: 'Fix it.', steps: [{ id: 's1', title: 'implement' }], acceptance: ['add works'], risks: [], workerBrief: 'Implement the task and run the tests.' })
    const c = await F.boot(F.scratchDir(), { noFeature: true, hooks: { force: 'complex', planComplex: () => (++plans === 1 ? { text: good } : { text: 'Sure! Here is the plan: {"summary": "Fix it", "steps": [' }) } })
    c.mode.simple = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b // complex\n'] }] }]   // the Complex worker runs the same scripted session
    const { s, st } = await lifecycle(c, 'n03-plan-unreadable')
    assert.equal(st.phase, 'finished-open', JSON.stringify(st.reason)); assert.equal(st.reason.code, 'ORCHESTRATOR_INVALID', JSON.stringify(st.reason))
    assert.equal(plans, 3, 'the first plan, then the repair plan asked twice (one automatic retry)')
    assert.ok(st.decision.skipped.length >= 1, JSON.stringify(st.decision)); assert.equal(c.shadow.view(s.featureId).featureAccepted, null)
    const t = taskOf(c, s.taskId); assert.equal(t.evidence.filter((e) => e.trusted && e.kind === 'orchestrator-reply-invalid').length, 2, 'both unreadable replies are kept for inspection')
    await c.core.dispose()
    pass('a repair attempt whose plan stays unreadable after one automatic retry: both raw replies kept; the feature finishes with the earlier defects reported as skipped, never accepted')
  }

  // ── 3b. a repair that ends with the SAME defects as the attempt before it: no further repair, no recovery task; finished with them skipped ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    let k = 0
    c.mode.simple = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b // attempt ' + (++k) + '\n'] }] }]
    const { s, st } = await lifecycle(c, 'n03-same')
    assert.equal(st.phase, 'finished-open'); assert.equal(st.reason.code, 'N03_NO_PROGRESS', JSON.stringify(st.reason)); assert.match(st.reason.message, /same deterministic and reviewer defects/)
    const t = taskOf(c, s.taskId); assert.equal(t.attempts.length, 2, 'one repair attempt, and no second one that would repeat it')
    assert.equal(st.decision.cause, 'N03_NO_PROGRESS'); assert.equal(st.decision.skipped.length, 2, JSON.stringify(st.decision.skipped))
    assert.ok(!(st.submissions[0] || {}).recovery, 'no recovery task re-runs the same work with a fresh budget')
    assert.equal(runsOf(c).length, 0); assert.equal(c.shadow.view(s.featureId).featureAccepted, null)
    await c.core.dispose()
    pass('no progress: a repair with the same defects as the attempt before it stops the repairs; the feature finishes with them listed as skipped, no recovery loop, never accepted')
  }

  // ── 4. a review without a verdict (identity mismatch) is NOT repairable: fail closed with the reason ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    c.mode.simple = () => [{ tools: [{ write: ['add.js', H.GOOD] }] }]
    c.b.state.reviewMode = 'wrong-candidate'
    const { s, st } = await lifecycle(c, 'n03-invalid')
    // a review without a verdict never becomes a failed verdict: the task waits for an explicit operator decision (existing rule), and R3 never repairs it
    assert.equal(st.phase, 'held'); assert.equal(st.reason.code, 'VERIFICATION_INTERRUPTED', JSON.stringify(st.reason))
    const tv = taskOf(c, s.taskId); assert.equal(tv.state, 'verifying'); assert.equal(tv.attempts.length, 1, 'no repair attempt for a verification without a verdict')
    assert.equal(runsOf(c).length, 0)
    await c.core.dispose()
    pass('a review without a verdict (identity mismatch): no repair attempt; the task stays held for an explicit operator decision (the existing rule); no Sentry run')
  }

  // ── authority and budget: Controller-only; never beyond the task's own budget ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true }); let n = 0
    c.mode.simple = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b // ' + (++n) + '\n'] }] }]
    const { s } = await lifecycle(c, 'n03-auth'); const t = taskOf(c, s.taskId); assert.equal(t.state, 'repair_pending')
    for (const principal of [undefined, OWNER, { kind: 'operator', operatorId: 'x' }, { kind: 'controller' }]) {
      const r = c.core.nova.openN03Repair(principal, { taskId: s.taskId, expectedRevision: String(t.revision) })
      assert.equal(r.ok, false); assert.equal((r.error || r).code, 'UNAUTHORIZED', JSON.stringify(principal))
    }
    assert.equal(taskOf(c, s.taskId).attempts.length, t.attempts.length); await c.core.dispose()
    // pooled requests (owner decision 2026-12-03): the first attempt itself drains the shared pool. 24 steps leave 1 request (no room for a
    // review plus a worker request); 25 steps spend the whole pool, so the worker has nothing left either
    for (const [label, totalRequests, steps] of [['root', 25, 24], ['worker', 25, WORKER_STEPS]]) {
      const d = await F.boot(F.scratchDir(), { noFeature: true }); let w = 0
      d.mode.simple = () => { w += 1; return Array.from({ length: steps - 1 }, (_, i) => ({ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b // ' + w + '.' + i + '\n'] }] })) .concat(steps === 1 ? [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a - b // ' + w + '\n'] }] }] : []) }
      const x = must(await d.api.novaLifecycleStart(OWNER, { idempotencyKey: 'n03-bud-' + label, workspace: d.workspace, prompt: PROMPT, budget: { totalRequests, totalTokens: 3000000 } })); await d.lifecycle.idle()
      const st = must(await d.api.novaLifecycleStatus(OWNER, { featureId: x.featureId })); const bt = taskOf(d, x.taskId)
      assert.equal(st.reason.code, 'N03_REPAIR_BUDGET', label + ': ' + JSON.stringify(st.reason)); assert.equal(st.phase, 'finished-open', label + ': the budget stop finishes with what was skipped, not an error'); assert.match(st.reason.message, label === 'root' ? /root budget has no room/ : /worker budget of the task is exhausted/)
      assert.equal(bt.attempts.length, 1, label + ': no attempt is opened'); assert.equal(runsOf(d).length, 0); await d.core.dispose()
    }
    pass('authority and budget: only the Controller opens a repair attempt; a full root budget or an exhausted worker budget opens none (N03_REPAIR_BUDGET)')
  }

  // ── 5. pure decision rules ──
  {
    const view = (results, extra = {}) => ({ state: 'repair_pending', currentAttemptId: 'a1', attempts: [{ attemptId: 'a1', candidate: { candidateId: 'c1' } }], verifications: [{ planId: 'p1', candidateId: 'c1', verdict: { outcome: 'failed' } }], evidence: results.map((payload) => ({ trusted: true, kind: 'check-result', payload: { planId: 'p1', ...payload } })), ...extra })
    assert.equal(N03.repairFacts(view([{ checkId: 'independent-review', outcome: 'fail', findings: [{ class: 'pre-existing', severity: 'high', path: 'x', message: 'm' }, { class: 'out-of-scope', severity: 'medium', path: 'y', message: 'm' }] }])).refusal, 'no-concrete-defect', 'pre-existing/out-of-scope findings are not a reason to repair')
    assert.equal(N03.repairFacts(view([{ checkId: 'independent-review', outcome: 'fail', findings: [{ class: 'requirement', severity: 'low', path: 'x', message: 'm' }] }])).refusal, 'no-concrete-defect', 'low severity only')
    assert.equal(N03.repairFacts(view([{ checkId: 'independent-review', outcome: 'fail', findings: [{ class: 'requirement', severity: 'medium', path: 'x', message: 'm' }] }])).actionable, true)
    assert.equal(N03.repairFacts(view([{ checkId: 'candidate-integrity', outcome: 'fail' }, { checkId: 'unit', outcome: 'fail', exitCode: 1 }])).refusal, 'candidate-integrity-failed', 'integrity always fails closed')
    assert.equal(N03.repairFacts(view([{ checkId: 'unit', outcome: 'unavailable' }])).refusal, 'verification-without-verdict')
    assert.equal(N03.repairFacts(view([{ checkId: 'unit', outcome: 'fail', exitCode: 1 }]), { maxAttempts: 0 }).refusal, 'repair-limit-reached')
    assert.equal(N03.repairFacts({ ...view([]), state: 'reviewing_or_exempt' }).refusal, 'not-repair-pending')
    const big = N03.repairBrief({ attemptsUsed: 0, limit: 2, failedChecks: [], findings: Array.from({ length: 12 }, (_, i) => ({ class: 'regression', severity: 'high', path: 'f' + i + '.js', message: 'x'.repeat(600) })) })
    assert.ok(big.brief.length <= N03.DEFAULTS.maxBriefChars && /truncated to its bound/.test(big.brief))
    assert.equal(N03.taskTextOf({ request: { prompt: 'P' }, currentAttemptId: 'a2', evidence: [{ trusted: true, kind: N03.BRIEF_KIND, attemptId: 'a1', payload: { brief: 'OLD' } }] }), 'P', 'a brief of an EARLIER attempt never reaches a later one')
    pass('decision rules: pre-existing/out-of-scope/low findings never repaired, integrity and no-verdict fail closed, the limit, the bound, attempt-scoped briefs')
  }
  console.log('NexusNovaN03Repair: ' + passed + ' groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exitCode = 1 })

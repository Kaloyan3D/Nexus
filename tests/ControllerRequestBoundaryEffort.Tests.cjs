'use strict'

/**
 * Controller request boundary x adaptive reasoning effort (EMv2 Governor fix).
 *
 * DSH fixes a step's selection (`agent.model.current()`) BEFORE `agent/pre-step`; the pre-step arm therefore records the
 * selection for the FOLLOWING step. The request guard must validate step N against the arm that fixed step N's
 * selection, not against the arm made in step N's own pre-step (which belongs to step N+1). Uses the DSH-ordering test
 * double (tests/lib/AgentRequestComposition.cjs) and the real boundary module.
 */

const assert = require('node:assert/strict')
const { createPresetCtx, runAgentStep, attachModel, waterfall } = require('./lib/AgentRequestComposition.cjs')
const { installControllerRequestBoundary } = require('../config/Controller-RequestBoundary.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

/** A plane like Muse: adaptive effort comes from mutable "Governor state", the route from fixed controller state. */
function plane(options = {}) {
  const state = { effort: options.effort || 'medium', route: { provider: 'p', model: 'm' }, prepared: [], failures: [] }
  const binding = { taskId: 'task_' + 'a'.repeat(32), taskInstanceId: 'ti', engine: 'muse' }
  const ctx = createPresetCtx()
  installControllerRequestBoundary(ctx, {
    targetFor() { return { provider: state.route.provider, model: state.route.model, reasoning: state.effort, binding, installRoot: '/x' } },
    prepare() { state.prepared.push(state.effort); return { effort: state.effort } },
    finalize(proposed, target, adaptive) { return { ...proposed, provider: target.provider, model: target.model, reasoningEffort: adaptive.effort } },
    fail(reason) { const e = new Error('blocked (' + reason + ')'); e.code = 'blocked'; e.reason = reason; state.failures.push(reason); return e },
  })
  const agent = { session: { id: 'sess-1' }, options: { provider: 'p', model: 'm', reasoningEffort: 'medium' } }
  const seed = async () => ({ provider: 'p', model: 'm', reasoningEffort: 'medium', maxTokens: 100 })
  const step = (opts) => runAgentStep(ctx, { agent, turn: 1, step: 1 }, seed, opts)
  return { state, agent, step, ctx }
}

async function main() {
  // 1. Reproduction of the reported failure: the Governor moves effort between two steps of one turn.
  {
    const p = plane()
    const first = await p.step()                                   // step 1 (claim): medium
    assert.equal(first.reasoningEffort, 'medium')
    p.state.effort = 'high'                                        // the Governor tool changed the state after step 1
    let outcome
    try { outcome = await p.step({ claim: false }) } catch (error) { outcome = error }
    // BEFORE the fix this threw `effective-effort-differs-from-armed-effort`; the fix makes step 2 proceed.
    assert.ok(!(outcome instanceof Error), 'step 2 must not be blocked by a legitimate Governor change: ' + (outcome && outcome.message))
    pass('reproduction: a Governor effort change between steps no longer blocks the next step')
  }
  // 2. the next authorized request carries the new effort; the request in flight keeps the one that fixed its selection
  {
    const p = plane(); const efforts = []
    efforts.push((await p.step()).reasoningEffort)                 // step 1: medium
    p.state.effort = 'high'                                        // Governor decision after step 1
    const inFlight = await p.step({ claim: false }); efforts.push(inFlight.reasoningEffort)   // step 2: still medium (fixed before the change)
    efforts.push((await p.step({ claim: false })).reasoningEffort) // step 3: the arm made in step 2's pre-step
    assert.deepEqual(efforts, ['medium', 'medium', 'high'], 'the change takes effect on the NEXT request, never on the one in flight')
    assert.equal(Object.isFrozen(inFlight), true, 'a dispatched request is immutable')
    assert.equal(inFlight.reasoningEffort, 'medium'); assert.equal(p.agent.model.current().reasoningEffort, 'high', 'the recorded selection already names the following step')
    pass('a Governor decision changes the next authorized request (medium, medium, high); the in-flight request keeps its effort and is frozen')
  }

  // 3. several Governor decisions in a row never corrupt request state
  {
    const p = plane(); const seen = []
    const sequence = ['medium', 'high', 'low', 'high', 'xhigh', 'medium', 'medium']
    p.state.effort = sequence[0]
    seen.push((await p.step()).reasoningEffort)
    for (const next of sequence.slice(1)) { p.state.effort = next; seen.push((await p.step({ claim: false })).reasoningEffort) }
    // request n carries the effort armed at pre-step n-1 (the state when that step began)
    assert.deepEqual(seen, ['medium', 'medium', 'high', 'low', 'high', 'xhigh', 'medium'])
    assert.deepEqual(p.state.failures, [], 'no refusal along the way')
    // several decisions inside ONE step (between two requests) collapse to the last state at the next arm
    const q = plane(); await q.step(); q.state.effort = 'high'; q.state.effort = 'low'; q.state.effort = 'xhigh'
    assert.equal((await q.step({ claim: false })).reasoningEffort, 'medium'); assert.equal((await q.step({ claim: false })).reasoningEffort, 'xhigh')
    pass('a series of Governor decisions (including several between two requests) yields the expected one-step-delayed efforts with no refusal')
  }

  // 4. stale and unauthorized mutations are still refused
  {
    // (a) a downstream listener tries to rewrite the effort of the in-flight request
    let p = plane(); await p.step()
    p.ctx.on('agent/request', async (payload, next) => ({ ...(await next()), reasoningEffort: 'xhigh' }))
    await assert.rejects(() => p.step({ claim: false }), (e) => e.reason === 'effective-effort-differs-from-armed-effort')
    // (b) another party writes a model selection between the arm and the request
    p = plane(); await p.step()
    p.ctx.on('agent/pre-step', (payload, next) => { payload.agent.model.select({ provider: 'p', model: 'm', reasoningEffort: 'low' }); return next() })
    await assert.rejects(() => p.step({ claim: false }), (e) => e.reason === 'step-selection-differs-from-controller-target')
    // (c) the controller route changes mid-turn: the old arm is stale
    p = plane(); await p.step(); p.state.route = { provider: 'p', model: 'other' }
    await assert.rejects(() => p.step({ claim: false }), (e) => ['controller-route-selection-stale', 'effective-route-differs-from-controller-target', 'step-selection-differs-from-controller-target'].includes(e.reason))
    // (d) a request reaching the guard with no arm at all (no claim, no pre-step) is refused
    p = plane(); attachModel(p.agent, { provider: 'p', model: 'm', reasoningEffort: 'medium' }); p.agent.ctx = p.ctx.scopeFor(p.agent)
    await assert.rejects(() => waterfall(p.ctx, 'agent/request', { agent: p.agent, turn: 1, step: 1 }, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'medium' }), p.agent), (e) => e.reason === 'controller-route-selection-not-armed')
    pass('stale or unauthorized changes are still refused: in-flight effort rewrite, a foreign model selection, a route change mid-turn, and an unarmed request')
  }

  // 5. a refused arm (capability) is never papered over, and session continuation re-arms from the current state
  {
    const state = { effort: 'medium', refuse: false }
    const binding = { taskId: 'task_' + 'b'.repeat(32), taskInstanceId: 'ti', engine: 'muse' }
    const ctx = createPresetCtx()
    installControllerRequestBoundary(ctx, {
      targetFor() { return { provider: 'p', model: 'm', reasoning: state.effort, binding, installRoot: '/x' } },
      prepare() { if (state.refuse) { const e = new Error('capability refusal'); e.code = 'cap'; throw e } return { effort: state.effort } },
      finalize(proposed, target, adaptive) { return { ...proposed, reasoningEffort: adaptive.effort } },
      fail(reason) { const e = new Error('blocked (' + reason + ')'); e.reason = reason; return e },
    })
    const agent = { session: { id: 'sess-2' }, options: { provider: 'p', model: 'm', reasoningEffort: 'medium' } }
    const seed = async () => ({ provider: 'p', model: 'm', reasoningEffort: 'medium', maxTokens: 10 })
    const step = (o) => runAgentStep(ctx, { agent, turn: 1, step: 1 }, seed, o)
    await step()
    state.refuse = true
    await assert.rejects(() => step({ claim: false }), (e) => e.code === 'cap', 'an unsupported effort for the following step refuses the request: no fallback effort')
    // session continuation: a new turn (claim) arms from the CURRENT state, so the first request of the new turn already carries it
    state.refuse = false; state.effort = 'high'
    const resumed = await step()                                    // claim: a new message / continuation
    assert.equal(resumed.reasoningEffort, 'high', 'a continued session starts with the effort the Governor left')
    pass('a refused arm still refuses the request (no fallback effort); a continued turn is armed from the current Governor state')
  }

}

main().then(() => { console.log('ControllerRequestBoundaryEffort: ' + passed + ' assertion groups passed.') }, (error) => { console.error('FAIL:', error && error.stack || error); process.exit(1) })

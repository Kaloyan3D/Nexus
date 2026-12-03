'use strict'

/**
 * Deterministic fixtures for the real-strategy integration: how the REAL router and policy decide for the synthetic Complex/Parallel UI tasks given the classifications the REAL
 * classifier produced (recorded shapes), the classifier path-validation investigation (the validation stays strict; the evidence now says why a path was refused), the gateway
 * billing-route capture, and the composition of the three existing strategies. No model is called.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('./lib/NovaAdaptiveHarness.cjs'); const { H } = A
const C = require('../config/nexus/strategy-classifier.cjs')
const T = require('./lib/ResponsesTransport.cjs')
const UI = require('./live/nova-ui-tasks.cjs')
const { TASKS } = require('./live/router-tasks.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-real-strategies-'))
const cls = (over) => A.classification(over)
const comps = (spec) => spec.map(([id, size, deps = []]) => A.comp(id, size, deps))

async function decide(label, task, classify, hooks = {}) {
  const b = A.boot(scratch, label, { files: task.files, maxConcurrent: 3, maxNodes: 6, classify, ...hooks })
  const s = await H.submitTask(b.api, H.principals.ipc, b.d, label, task.prompt, { totalRequests: 150, totalTokens: 3000000 })
  await b.api.novaRun(H.principals.ipc, { taskId: s.taskId, expectedRevision: s.revision }).catch(() => {})
  const view = b.core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId)
  const ev = (k) => view.evidence.filter((e) => e.trusted && e.kind === k).map((e) => e.payload)
  const out = { decision: ev('strategy-decision')[0], classification: ev('strategy-classification')[0], view, b }
  return out
}

async function main() {
  // ── 1. natural routing with the classifications the REAL classifier produced (recorded shapes) ──
  {
    // CX (stated planning need): the real classifier said complex / planning required / coupling high
    const cx = await decide('cx', UI.CX, () => ({ text: cls({ recommendedStrategy: 'complex', rationale: 'recorded real shape', difficulty: 'medium', planningNeed: 'required', couplingRisk: 'high', components: comps([['c1', 'xs'], ['c2', 'xs', ['c1']], ['c3', 'xs', ['c1', 'c2']], ['c4', 'xs', ['c1']], ['c5', 'xs', ['c2', 'c3', 'c4']], ['c6', 'xs', ['c5']]]) }) }))
    assert.equal(cx.decision.strategy, 'complex'); assert.equal(cx.decision.stage, 'B'); assert.ok(!cx.decision.forced); assert.equal(cx.classification.outcome, 'valid')
    // the original coupled-refactor wording (planning only "helpful"): the policy keeps Simple because Complex costs more and Simple is still adequate
    const b0 = await decide('b0', TASKS.B, () => ({ text: cls({ recommendedStrategy: 'complex', rationale: 'recorded real shape', difficulty: 'medium', planningNeed: 'helpful', couplingRisk: 'high', components: comps([['c1', 's'], ['c2', 's', ['c1']], ['c3', 's', ['c1']], ['c4', 's', ['c2', 'c3']]]) }) }))
    assert.equal(b0.decision.strategy, 'simple'); assert.ok(b0.decision.rationale.some((r) => /complex was admissible but costlier/.test(r)))
    // C2 (five independent modules) with the sizes the real classifier gave (m/s/s/m/m + entry): it recommended Parallel, the POLICY refuses it (saving below the 20% bar)
    const c2 = await decide('c2', TASKS.C2, () => ({ text: cls({ recommendedStrategy: 'parallel', rationale: 'recorded real shape', difficulty: 'medium', planningNeed: 'helpful', couplingRisk: 'low', components: comps([['c1', 'm'], ['c2', 's'], ['c3', 's'], ['c4', 'm'], ['c5', 'm'], ['c6', 'xs', ['c1', 'c2', 'c3', 'c4', 'c5']]]), parallelOpportunities: [['c1', 'c2', 'c3', 'c4', 'c5']] }) }))
    assert.equal(c2.decision.strategy, 'simple'); assert.ok(c2.decision.rationale.some((r) => /below the required 20%/.test(r)), 'the cost model, not the classifier, refuses Parallel for medium-sized modules')
    // five EXTRA-LARGE independent modules: Parallel pays for its overhead, and it is chosen (no override)
    const px = await decide('px', UI.PX, () => ({ text: cls({ recommendedStrategy: 'parallel', rationale: 'five very large independent modules', difficulty: 'medium', planningNeed: 'helpful', couplingRisk: 'low', components: comps([['c1', 'xl'], ['c2', 'xl'], ['c3', 'xl'], ['c4', 'xl'], ['c5', 'xl'], ['c6', 'xs', ['c1', 'c2', 'c3', 'c4', 'c5']]]), parallelOpportunities: [['c1', 'c2', 'c3', 'c4', 'c5']] }) }))
    assert.equal(px.decision.strategy, 'parallel'); assert.ok(!px.decision.forced); assert.equal(px.classification.outcome, 'valid')
    for (const x of [cx, b0, c2, px]) await x.b.core.dispose()
    pass('routing: with the real classifier\'s recorded classifications the real router chooses Complex for the stated-planning migration, Simple where Complex/Parallel do not pay (the policy overrules a classifier recommendation of Parallel for medium modules) and Parallel for five extra-large independent modules — never forced')
  }

  // ── 2. classifier paths (NX-07): formatting is normalized, anything that could point elsewhere stays refused, the evidence says why ──
  {
    const mk = (paths) => cls({ components: [{ id: 'c1', title: 't', paths, size: 'xs', dependsOn: [] }] })
    const accepted = { 'src/a.js': ['src/a.js', null], 'test/': ['test/', 'directory'], 'internal/config//': ['internal/config/', 'directory'], './src/a.js': ['src/a.js', 'dot-prefix-removed'], './src/': ['src/', 'dot-prefix-removed+directory'], '.': [null, 'workspace-root-dropped'], './': [null, 'workspace-root-dropped'] }
    for (const [p, [norm, note]] of Object.entries(accepted)) {
      const r = C.parseClassification(mk([p])); assert.equal(r.ok, true, p)
      assert.deepEqual(r.classification.components[0].paths, norm ? [norm] : [], p); assert.deepEqual(r.classification.pathNotes, note ? [{ component: 'c1', note }] : [], p)
    }
    const refused = { '/etc/x': 'absolute', 'a/../b': 'parent-segment', '../x': 'parent-segment', './../x': 'parent-segment', 'a/./b': 'dot-segment', 'a//b': 'empty-segment', 'C:\\x': 'backslash', 'C:/x': 'drive-letter', 'x\\y': 'backslash', '~/.ssh/id': 'home-relative', '~': 'home-relative', '': 'empty', '  ': 'empty', 'a\0b': 'nul-character' }
    for (const [p, kind] of Object.entries(refused)) {
      const r = C.parseClassification(mk([p])); assert.equal(r.ok, false, JSON.stringify(p) + ' stays refused'); assert.equal(r.reason, 'component-path-unsafe'); assert.equal(r.detail.rejected[0].kind, kind, JSON.stringify(p)); assert.ok(r.detail.rejected[0].sample.length <= 60)
    }
    assert.equal(C.parseClassification(mk(['ok.js', 'test/', '../x', '/y', '~/z'])).detail.rejected.length, 3, 'at most three refused paths are described')
    assert.equal(C.parseClassification(mk('src/')).reason, 'component-paths-invalid', 'paths must be a list')
    // through the real router: a directory path is a valid classification now (Stage B), recorded with what was normalized
    const ok = await decide('dir', UI.CX, () => ({ text: mk(['src/pipeline/', 'pipeline.test.js']).replace('"recommendedStrategy":"simple"', '"recommendedStrategy":"complex"') }))
    assert.equal(ok.classification.outcome, 'valid'); assert.equal(ok.decision.stage, 'B'); assert.deepEqual(ok.classification.classification.pathNotes, [{ component: 'c1', note: 'directory' }])
    const rv = ok.b.core.nova.status(ok.view.taskId).data.routing; assert.deepEqual(rv.classification.pathNotes, [{ component: 'c1', note: 'directory' }], 'the routing view shows what was normalized')
    await ok.b.core.dispose()
    // an unsafe path still makes the classification invalid: the conservative fallback, with the kind of the offending path in the routing view
    const fb = await decide('fb', UI.CX, () => ({ text: mk(['../outside/', 'pipeline.test.js']).replace('"recommendedStrategy":"simple"', '"recommendedStrategy":"complex"') }))
    assert.equal(fb.classification.outcome, 'invalid'); assert.equal(fb.classification.reason, 'component-path-unsafe'); assert.equal(fb.classification.reasonDetail.rejected[0].kind, 'parent-segment')
    assert.equal(fb.b.core.nova.status(fb.view.taskId).data.routing.classification.reasonDetail.rejected[0].kind, 'parent-segment', 'the routing view carries the refusal detail (it was journaled but not shown)')
    assert.notEqual(fb.decision.strategy, 'parallel', 'the conservative fallback never picks Parallel (it needs a confirmed structure)'); assert.equal(fb.decision.stage, 'A-fallback'); assert.ok(fb.decision.rationale.some((r) => /classification was invalid \(component-path-unsafe\)/.test(r)))
    await fb.b.core.dispose()
    pass('classifier paths: a directory, a ./ prefix and the workspace root are normalized (and noted); absolute, drive, home, .., inner . or empty segments, backslash and NUL stay refused; the routing view carries the refusal detail and the notes; the fallback stays conservative')
  }


  // ── 3. the gateway's billing-route statement is captured per response (the only billing evidence an API key can read) ──
  {
    const good = T.describe({ status: 'completed', output: [], usage: { cost: 0, opencode: { billing_source: 'go' }, output_tokens_details: {} } }).diagnostics
    assert.equal(good.billingSource, 'go'); assert.equal(good.reportedCost, 0)
    assert.equal(T.describe({ status: 'completed', output: [], usage: { opencode: { billing_source: 'zen' } } }).diagnostics.billingSource, 'zen', 'a different route would be visible')
    for (const bad of ['x y;DROP', 'a'.repeat(40), 5, null, undefined]) assert.equal(T.describe({ status: 'completed', output: [], usage: { opencode: { billing_source: bad } } }).diagnostics.billingSource, null, 'only a bounded plain word is kept')
    assert.equal(T.describe({ status: 'completed', output: [] }).diagnostics.billingSource, null)
    pass('billing route: the gateway\'s per-response `billing_source` is captured as a bounded word next to the usage (go = the Go subscription; any other route would show), never trusted beyond that')
  }

  // ── 4. the three strategies exist behind the one router in the real composition and the synthetic tasks carry a hidden acceptance ──
  {
    for (const id of ['CX', 'PX']) { assert.ok(UI[id].accept.length > 200 && UI[id].files['README.md'] && UI[id].prompt.length > 200); assert.notEqual(UI[id].prompt, TASKS[id === 'CX' ? 'B' : 'C2'].prompt) }
    assert.match(UI.CX.prompt, /careful planning and supervision/); assert.match(UI.PX.prompt, /share no code/)
    pass('tasks: the Complex and Parallel UI tasks reuse the validated router-campaign repositories and hidden acceptance; only the prompt states the scope honestly')
  }

  // ── 5. Complex and Parallel under the SAME Controller-owned lifecycle (fake QA runtime, scripted workers): one authority, durable worker identities, Sentry verifies the authoritative candidate ──
  {
    const F = require('./lib/NovaUiFixtures.cjs'); const Act = require('../config/nexus/session-activity.cjs'); const R = require('../config/nexus/execution-records.cjs')
    const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs'); const OWNER = localOwnerPrincipal('gui'); const Pf = A.P
    const run = async (hooks, key, prompt, budget, files) => {
      const c = await F.boot(scratch, { hooks, noFeature: true })
      if (files) c.mode.simple = (r) => (/NEXUS REPAIR TASK/.test(r.text) ? [{ tools: [{ write: ['add.js', c.mode.fix] }] }] : [{ tools: files.map((w) => ({ write: w })) }])
      const s = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: key, workspace: c.workspace, prompt, ...(budget ? { budget } : {}) }); assert.equal(s.ok, true, JSON.stringify(s.error))
      await c.lifecycle.idle()
      const st = (await c.api.novaLifecycleStatus(OWNER, { featureId: s.data.featureId })).data; const tl = (await c.api.novaTimeline(OWNER, { featureId: s.data.featureId })).data
      return { c, s: s.data, st, tl }
    }
    // Complex: routed naturally by the (fixture) classification, one worker session, plan recorded, accepted by the Controller after Sentry verification
    const cx = await run({ files: A.AMBIGUOUS_FILES, classify: () => ({ text: A.COMPLEX_CLASSIFICATION() }) }, 'rs-cx', A.AMBIGUOUS_PROMPT, undefined, [['add.js', 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref\n'], ['mul.js', 'exports.mul = (a, b) => a * b\n'], ['index.js', 'module.exports = { ...require(\'./add\'), ...require(\'./mul\') }\n']])   // the plan needs every file the request names
    assert.equal(cx.st.phase, 'accepted'); assert.equal(cx.tl.summary.strategy.strategy, 'complex'); assert.ok(!cx.tl.summary.strategy.forced); assert.equal(cx.tl.summary.decision.authority.kind, 'controller')
    assert.ok(cx.tl.events.some((e) => e.kind === 'orchestration-plan'), 'the recorded Complex plan is on the timeline (only what the driver recorded)'); assert.ok(cx.tl.events.some((e) => e.kind === 'qa-result' && e.detail.accepted))
    const cxLinks = Act.linksFromJournals(Object.fromEntries(R.listTaskIds(cx.c.dataRoot).map((t) => [t, R.readJournal(cx.c.dataRoot, t)]))); assert.ok(cxLinks.some((l) => l.executorKind === 'nova-complex' && l.verified && l.worker.id === 'complex-worker'), 'the Complex worker session has a verified durable identity')
    await cx.c.core.dispose()
    // Parallel (through the documented router seam: the calibrated policy only chooses it for extra-large independent modules): three isolated workers, one integrated candidate, Sentry on THAT candidate
    const px = await run({ force: 'parallel', files: Pf.FIXTURE, maxConcurrent: 3, maxNodes: 4, assessParallel: () => ({ text: JSON.stringify(Pf.READY) }), steps: (id) => (Pf.DEFAULT_STEPS[id] ? Pf.DEFAULT_STEPS[id]() : [{ tools: [] }]) }, 'rs-px', 'fix add and mul, then wire them into index')
    assert.equal(px.st.phase, 'accepted'); assert.equal(px.tl.summary.strategy.strategy, 'parallel'); assert.equal(px.tl.summary.strategy.forced, true, 'a forced strategy is labelled as such'); assert.equal(px.tl.summary.decision.authority.kind, 'controller')
    assert.deepEqual([...new Set(px.tl.events.filter((e) => e.worker).map((e) => e.worker))].sort(), ['add', 'idx', 'mul'])
    const journals = Object.fromEntries(R.listTaskIds(px.c.dataRoot).map((t) => [t, R.readJournal(px.c.dataRoot, t)])); const links = Act.linksFromJournals(journals).filter((l) => l.executorKind === 'nova-parallel')
    assert.deepEqual(links.map((l) => l.worker.id).sort(), ['add', 'idx', 'mul']); assert.ok(links.every((l) => l.verified && l.worker.isolated && l.cwdRoots[0] !== px.c.workspace && !l.cwdRoots[0].startsWith(px.c.dataRoot)), 'every worker has its own verified session and its own directory, outside the Controller state and the task workspace')
    assert.equal(new Set(links.map((l) => l.cwdRoots[0])).size, 3, 'three distinct worker directories')
    // Sentry verified the AUTHORITATIVE candidate (the integrated, frozen one the Controller registered), not a worker copy
    const task0 = Object.values(journals).find((j) => j.records.some((r) => r.kind === 'agent-session' && r.params && r.params.executorKind === 'nova-parallel')); const cand = task0.records.filter((r) => r.type === 'candidate_registered').pop()
    const planned = px.tl.events.find((e) => e.kind === 'qa-planned' && e.detail.positionKind === 'feature-first'); assert.equal(planned.detail.candidate.snapshotDigest, cand.identity.snapshotDigest, 'the Sentry plan names the Controller\'s frozen candidate')
    const bound = px.tl.events.find((e) => e.kind === 'qa-revision-bound'); assert.equal(bound.detail.hashMatches, true)
    const finals = px.tl.summary.sourceRevision; assert.equal(finals.treeDigestsMatch, true, 'the accepted final tree is the owner task\'s tree')
    await px.c.core.dispose()
    pass('Complex and Parallel under the same Controller-owned lifecycle: routed by the existing router (Parallel through its documented seam, labelled forced), one worker session (Complex) / three isolated verified worker sessions (Parallel) with durable identities and distinct directories outside the Controller state, QA on the Controller\'s frozen candidate, Controller acceptance')
  }

  // ── 6. what the page shows of a REAL Complex plan and of the orchestrator's assessments (shapes recorded from the real run): only what the driver recorded ──
  {
    const TL = require('../config/nexus/nova-timeline.cjs'); const ND = require('../ui/nexus-controller/lib/nova-dashboard-core.cjs')
    const ev = (seq, kind, payload) => ({ seq, type: 'evidence_recorded', at: '2026-01-01T00:00:0' + seq + 'Z', evidence: { kind, class: 'controller', payload } })
    const records = [{ seq: 1, type: 'task_created', at: '2026-01-01T00:00:01Z', mode: 'nova-foundation', request: { prompt: 'p' } },
      ev(2, 'orchestration-plan', { plan: { summary: 'Migrate to integer cents <b>x</b>', steps: [{ id: 's1', title: 'Read all files', detail: 'Inspect README.md and the modules.' }, { id: 's2', title: 'Design new interfaces', detail: 'Decide the data shapes.' }], acceptance: ['pipeline.test.js passes', 'README amounts exact'], risks: ['rounding of tax'] }, planDigest: 'd', model: { provider: 'opencode-go', model: 'glm-5.3' }, permitId: 'nop_x' }),
      ev(3, 'orchestration-decision', { round: 1, decision: 'continue', reason: 'pipeline was not updated', guidance: 'update src/pipeline <script>', forcedByLimit: false, model: { provider: 'opencode-go', model: 'glm-5.3' } }),
      ev(4, 'orchestration-decision', { round: 2, decision: 'round-limit', reason: 'still not migrated', guidance: 'verify amounts', forcedByLimit: true, model: { provider: 'opencode-go', model: 'glm-5.3' } })]
    const m = TL.project({ journals: { nv_x: { ok: true, state: 'executing', hold: null, health: 'ok', records } } })
    const plan = m.events.find((e) => e.kind === 'orchestration-plan'); const dec = m.events.filter((e) => e.kind === 'orchestration-decision')
    assert.equal(plan.title, 'Orchestrator plan: 2 ordered step(s)'); assert.equal(plan.detail.dependenciesRecorded, false); assert.deepEqual(dec.map((e) => [e.title, e.severity]), [['Orchestrator assessment, round 1: continue', 'info'], ['Orchestrator assessment, round 2: round-limit (forced by the round limit)', 'warn']])
    const html = ND.renderEvent(plan); assert.match(html, /Ordered steps \(this plan records no dependencies between them\)/); assert.ok(!/<th>Depends on<\/th>/.test(html), 'no dependency column is invented'); assert.match(html, /Read all files/); assert.match(html, /Inspect README\.md/); assert.match(html, /pipeline\.test\.js passes/); assert.match(html, /rounding of tax/); assert.ok(!html.includes('<b>x</b>'), 'plan text is escaped')
    const dh = ND.renderEvent(dec[1]); assert.match(dh, /Forced by the round limit<\/dt><dd>yes/); assert.match(dh, /still not migrated/); assert.match(dh, /glm-5\.3/); assert.ok(!dh.includes('<script>')); assert.ok(!/<script>/.test(ND.renderEvent(dec[0])), 'model text is inert')
    pass('Complex planning on the page: the real plan\'s summary, ordered steps (no invented dependency column), acceptance criteria and risks, and each orchestrator assessment round with its decision, reason, guidance, limit flag and model, all as escaped plain text')
  }

  console.log('NexusNovaRealStrategies: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

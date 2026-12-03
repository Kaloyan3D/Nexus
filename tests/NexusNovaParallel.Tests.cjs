'use strict'

/**
 * Nova Parallel (roadmap P6): ONE orchestrator coordinating SEVERAL concurrent workers over an explicit task DAG, ONE integration
 * owner, and an integrated candidate that N03/N04 verify and complete. The workers are the existing EMv2 Muse path (Nova Simple
 * adapter, emulated at the DSH EVENT level; tools really edit each worker's isolated directory); the orchestrator is a Controller-side
 * planner behind a scripted transport. N01-N04, the role registry and the Parallel driver are the real modules. No network, no
 * credential, no model: this is NOT live-model evidence (live: tests/live/NexusNovaParallel.Live.mjs). Crash/cancel/fencing/gates
 * are in NexusNovaParallel.Recovery.Tests.cjs.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const P = require('./lib/NovaParallelHarness.cjs')
const { H, boot, makeBarrier, planText, node, READY, BUDGET, tick } = P
const parallelModule = require('../config/nexus/nova-parallel.cjs')
const { parseAssessment, planPrompt, nodePrompt, assessPrompt, LIMITS, PLAN_KIND, DECISION_KIND, BASELINE_KIND, NODE_RESULT_KIND, INTEGRATION_KIND } = parallelModule
const W = require('../config/nexus/worktrees.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-parallel-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const I = { kind: 'internal' }
const { ipc: PR } = H.principals
const status = async (api, taskId) => { const r = await api.getStatus(PR, { taskId }); assert.equal(r.ok, true, JSON.stringify(r)); return r.data }
const submit = async (b, key, budget = BUDGET, prompt = 'fix add and mul, then wire them into index') => { const s = await H.submitTask(b.api, PR, b.d, key, prompt, budget); b.state.taskId = s.taskId; return s }
const run = (b, s) => b.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision })
const rerun = async (b, taskId) => run(b, { taskId, revision: (await status(b.api, taskId)).revision })
const verify = (b, taskId, revision, checks = ['unit']) => b.api.novaVerify(PR, { taskId, expectedRevision: revision, checks })
const kinds = (b) => b.state.calls.map((c) => c.kind)
const count = (b, kind) => b.state.calls.filter((c) => c.kind === kind).length
const scope = (st, agentId) => st.budget.scopes.find((x) => x.ownerAgentId === agentId)
const viewOf = (b, taskId) => b.core.nova.parts().store.getTask(I, taskId)
const evidenceOf = (b, taskId, kind) => viewOf(b, taskId).evidence.filter((e) => e.trusted && e.kind === kind)
const sessionsOf = (b, taskId) => viewOf(b, taskId).effects.filter((e) => e.kind === 'agent-session')
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8')
const untouched = (b) => { for (const [f, t] of Object.entries(P.FIXTURE)) assert.equal(read(b.d.workspace, f), t, 'the task workspace is untouched: ' + f); assert.equal(fs.readdirSync(b.d.workspace).sort().join(','), Object.keys(P.FIXTURE).sort().join(','), 'no file was added to the task workspace') }
const writes = (files) => [{ tools: Object.entries(files).map(([f, t]) => ({ write: [f, t] })) }]
const sleepStep = (ms, files) => [{ provider: async () => { await tick(ms); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: Object.entries(files).map(([f, t]) => ({ write: [f, t] })) }]
const overlaps = (state, a, b) => { const sa = state.starts.find((s) => s.nodeId === a); const ea = state.ends.find((s) => s.nodeId === a); const sb = state.starts.find((s) => s.nodeId === b); const eb = state.ends.find((s) => s.nodeId === b); return sa.at < eb.at && sb.at < ea.at }

async function main() {
  // ───────────── 1. strict assessment schema, bounded prompts, and what the Parallel code is NOT allowed to touch ─────────────
  {
    assert.deepEqual(parseAssessment('{"decision":"ready","reason":"ok"}'), { ok: true, decision: { decision: 'ready', reason: 'ok' } }); assert.equal(parseAssessment('{"decision":"abort"}').decision.decision, 'abort')
    for (const [reply, reason] of [['{"decision":"continue","guidance":"more"}', 'decision-missing-or-unknown'], ['{"decision":"complete"}', 'decision-missing-or-unknown'], ['ready', 'no-json-object'], ['{}', 'decision-missing-or-unknown'], ['[1]', 'no-json-object']]) assert.deepEqual(parseAssessment(reply), { ok: false, reason }, reply)
    assert.deepEqual(Object.keys(parseAssessment('{"decision":"ready","verdict":"passed","completed":true,"evidence":[1],"publish":true}').decision).sort(), ['decision', 'reason'], 'a claimed verdict, completion, evidence or publish instruction is dropped')
    const plan = { summary: 'S', nodes: [node('a')] }
    const huge = assessPrompt({ objective: 'o', plan, digest: { blob: 'z'.repeat(100000) } }); assert.ok(huge.length < LIMITS.digestChars + 2500, 'the assessment prompt is bounded however large the worker output is')
    const wp = nodePrompt({ objective: 'x'.repeat(10000), plan, node: node('a', { paths: ['a.js'] }), deps: [{ id: 'd', title: 'D', changed: Array.from({ length: 50 }, (_, i) => 'added f' + i + '.js') }], rebase: { conflicts: [{ path: 'shared.js', kind: 'content' }] } })
    assert.ok(wp.length < 4000 + 9000 && wp.includes('worker "a"') && wp.includes('REBASE NOTICE') && wp.includes('BRIEF-a') && wp.includes('EXPECTED TO TOUCH: a.js'), 'the node prompt names the worker, its brief, its paths and the rebase notice; the objective is clipped')
    assert.match(planPrompt({ objective: 'OBJ', summary: { fileCount: 1, files: ['a (1 bytes)'], readme: '' }, maxNodes: 4, maxConcurrent: 2 }), /at most 4;.*at most 2 workers/)
    const src = ['nova-parallel', 'parallel-dag', 'worktrees', 'integration', 'nova-orchestrator'].map((f) => fs.readFileSync(path.join(H.sourceRoot, 'config', 'nexus', f + '.cjs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')).join('\n')
    assert.doesNotMatch(src.replace(/childProcess\.spawnSync\('git', \['merge-file'[^\n]*\n/, ''), /spawn\(|exec\(|execFile|fetch\(|node:net|node:http|https?:\/\//, 'no process (other than the fixed `git merge-file` text merge), network or provider path of its own')
    assert.doesNotMatch(src, /recordClaim|recordAttestation|overrideReview|decideCompletion|finalize\(|\.transition\(|captureCandidate|runCheck|runReview/, 'the Parallel code cannot record claims or attestations, decide a verdict or completion, or run verification')
    assert.equal(require('../config/nexus/nova-parallel.cjs').createNovaParallel({ roles: P.ROLES, transport: { call() {} } }).readiness({ currentAttemptId: 'a', evidence: [], effects: [] }).ready, false)
    assert.throws(() => P.createNovaParallel({ transport: { call() {} } }), /role registry/); assert.throws(() => P.createNovaParallel({ roles: P.ROLES }), /transport/)
    const d = P.createNovaParallel({ roles: P.ROLES, transport: { call() {} } }); assert.deepEqual([d.maxConcurrent, d.maxNodes, d.maxNodeAttempts], [2, 4, 2], 'defaults: two active workers, four nodes, one rebase/retry'); const e = P.createNovaParallel({ roles: P.ROLES, transport: { call() {} }, maxConcurrent: 99, maxNodes: 99, maxNodeAttempts: 99 }); assert.deepEqual([e.maxConcurrent, e.maxNodes, e.maxNodeAttempts], [2, 4, 2], 'out-of-range options fall back to the defaults')
    pass('the assessment schema is strict (only ready/abort; claimed verdict, completion or publish dropped), prompts are bounded, and the Parallel code contains no process, network, verdict, completion or verification path')
  }

  // ───────────── 2. the full lifecycle with GENUINELY concurrent workers, dependency ordering and one integrated candidate ─────────────
  {
    const barrier = makeBarrier(2)   // satisfiable only if two workers are in flight at the same time
    let idxBase = null; let atAssess = null
    const b = boot(scratch, 'happy', {
      steps: (id) => (id === 'add' || id === 'mul' ? [{ provider: async () => { await barrier.arrive(); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: [id + '.js', id === 'add' ? P.GOOD_ADD : P.GOOD_MUL] }] }] : P.DEFAULT_STEPS[id]()),
      onCreate: (info) => { if (info.nodeId === 'idx') idxBase = { add: read(info.workspace, 'add.js'), mul: read(info.workspace, 'mul.js') } },
      assess: () => { atAssess = { add: read(b.d.workspace, 'add.js'), files: fs.readdirSync(b.d.workspace).sort() }; return { text: JSON.stringify(READY) } },
    })
    const s = await submit(b, 'k'); const r = await run(b, s); assert.equal(r.ok, true, JSON.stringify(r.error))
    assert.deepEqual([r.data.strategy, r.data.decision, r.data.orchestratorRequests, r.data.workerRequests, r.data.nodes.map((n) => n.state)], ['parallel', 'ready', 2, 3, ['integrated', 'integrated', 'integrated']])
    assert.equal(barrier.arrived, 2, 'two workers reached the barrier: they really ran at the same time'); assert.equal(b.state.peak, 2); assert.equal(r.data.concurrency.peak, 2); assert.equal(overlaps(b.state, 'add', 'mul'), true, 'the add and mul sessions overlap in time')
    assert.equal(overlaps(b.state, 'add', 'idx') || overlaps(b.state, 'mul', 'idx'), false, 'idx depends on both and ran strictly after them')
    assert.deepEqual(idxBase, { add: P.GOOD_ADD, mul: P.GOOD_MUL }, 'the dependent node started from a copy that ALREADY contained its dependencies\' integrated results')
    assert.deepEqual(b.state.calls.slice(0, 2).map((c) => [c.kind, c.maxOutputTokens, c.responseFormat]), [['plan', 24576, 'json_object'], ['assess', 8192, 'json_object']], 'the plan call gets room for a reasoning model to think and still emit a graph; the verdict call a smaller bound; both ask for structured output (verified json-object route)')
    assert.deepEqual(b.state.calls.slice(0, 2).map((c) => c.reasoningEffort), ['low', 'low'], 'low reasoning effort is asked of the orchestrator because the registry VERIFIED the routed model accepts it')
    assert.deepEqual(kinds(b), ['plan', 'assess'], 'one orchestrator call to plan and one to assess: no per-node supervision'); assert.ok(b.state.calls.every((c) => c.workersRunning === 0), 'the orchestrator is never called while a worker runs')
    assert.equal(atAssess.add, P.BAD_ADD, 'the task workspace is untouched while the orchestrator assesses: nothing is published before the integrated result is accepted'); assert.deepEqual(atAssess.files, Object.keys(P.FIXTURE).sort())
    assert.deepEqual([read(b.d.workspace, 'add.js'), read(b.d.workspace, 'mul.js'), read(b.d.workspace, 'index.js')], [P.GOOD_ADD, P.GOOD_MUL, P.GOOD_INDEX], 'the integrated candidate was published to the task workspace')
    const ws = new Set(); for (const e of sessionsOf(b, s.taskId)) { ws.add(e.params.workspaceRoot); assert.ok(!e.params.workspaceRoot.startsWith(b.d.workspace) && !b.d.workspace.startsWith(e.params.workspaceRoot), 'a worker directory is unrelated to the task workspace'); assert.ok(e.params.workspaceRoot.startsWith(fs.realpathSync(b.wsRoot) + path.sep), 'under the trusted isolated root') }
    assert.equal(ws.size, 3, 'every worker had a dedicated directory'); assert.deepEqual(fs.readdirSync(b.wsRoot), [], 'integrated workers\' directories are removed after the publish')
    // durable per-node execution history in the N01 journal
    const v = viewOf(b, s.taskId); const ev = (k) => v.evidence.filter((e) => e.trusted && e.kind === k)
    assert.deepEqual([ev(BASELINE_KIND).length, ev(PLAN_KIND).length, ev(NODE_RESULT_KIND).length, ev(INTEGRATION_KIND).length, ev(DECISION_KIND).length], [1, 1, 3, 3, 1]); assert.ok(['parallel-baseline', 'orchestration-plan', 'parallel-node-result', 'parallel-integration', 'orchestration-decision'].every((k) => ev(k).every((e) => e.origin === 'controller')), 'plan, node results, integrations and decisions are Controller observations, not agent claims')
    assert.deepEqual(sessionsOf(b, s.taskId).map((e) => [e.params.nodeId, e.params.nodeAttempt, e.state]).sort(), [['add', 1, 'succeeded'], ['idx', 1, 'succeeded'], ['mul', 1, 'succeeded']]); assert.equal(v.effects.filter((e) => e.kind === 'workspace-publish' && e.state === 'succeeded').length, 1)
    assert.equal(ev(INTEGRATION_KIND).find((e) => e.payload.nodeId === 'idx').payload.treeDigestAfter, r.data.integratedTreeDigest, 'the last integration record is the exact tree that was published')
    const mid = await status(b.api, s.taskId); assert.deepEqual([mid.strategy, mid.status], ['parallel', 'running'])
    const vr = await verify(b, s.taskId, r.data.revision); assert.equal(vr.ok, true, JSON.stringify(vr.error)); assert.equal(vr.data.verdict, 'passed')
    const c = await b.api.novaComplete(PR, { taskId: s.taskId, expectedRevision: vr.data.revision }); assert.equal(c.ok, true, JSON.stringify(c.error)); assert.equal(c.data.state, 'complete')
    const st = await status(b.api, s.taskId)
    assert.equal(st.status, 'completed'); assert.deepEqual(st.agents.map((a) => a.role + ':' + a.agentId), ['orchestrator:orchestrator-1', 'worker:worker-add', 'worker:worker-mul', 'worker:worker-idx', 'reviewer:reviewer-1'], 'one stable identity per worker node, separate from the orchestrator and the reviewer')
    assert.equal(new Set(st.agents.map((a) => a.budgetId)).size, 5, 'five budget scopes'); assert.ok(st.agents.filter((a) => a.role === 'worker').every((a) => a.route === 'opencode-go/muse-spark-1.3-contributor' && a.usage.authorizedCalls === 1 && a.usage.reportedTokens === 120), 'each worker is charged only for its own request, from provider-reported usage')
    assert.deepEqual([st.agents[0].route, st.agents[4].route], ['opencode-go/glm-5.3', 'opencode-go/kimi-k3']); assert.deepEqual(st.agents.map((a) => a.nodeId), [undefined, 'add', 'mul', 'idx', undefined])
    const root = scope(st, 'controller'); const pool = scope(st, 'engineer-1'); const nodesLim = st.agents.filter((a) => a.role === 'worker').map((a) => a.limits)
    assert.deepEqual([pool.limits.requests, nodesLim.map((l) => l.requests)], [9, [3, 3, 3]], 'the worker pool is split by weight into per-node scopes'); assert.ok(nodesLim.reduce((n, l) => n + l.requests, 0) <= pool.limits.requests && nodesLim.reduce((n, l) => n + l.tokens, 0) <= pool.limits.tokens, 'node scopes are carved from the pool and never exceed it')
    assert.ok(root.limits.requests === 9 + 1 + 4 && st.budget.scopes.filter((x) => x.parentBudgetId === pool.budgetId).length === 3, 'orchestrator, pool and reviewer are children of the root; the three node scopes are children of the pool')
    assert.deepEqual([st.orchestration.rounds, st.orchestration.decisions[0].decision, st.orchestration.plan.nodes.length, st.orchestration.plan.topology.width, st.orchestration.publish.state], [1, 'ready', 3, 2, 'succeeded']); assert.ok(st.orchestration.nodes.every((n) => n.state === 'integrated' && n.attempts === 1 && n.route))
    assert.doesNotMatch(JSON.stringify(st), /BRIEF-add|BRIEF-mul|BRIEF-idx/, 'the status projection carries bounded titles and states, never a worker brief')
    assert.equal(count(b, 'review'), 1, 'the independent reviewer reviewed the ONE integrated candidate'); assert.equal(st.review.independent, true); assert.equal(b.simple.openRequests(), 0)
    assert.equal(b.parallel.driver.readiness(viewOf(b, s.taskId)).ready, true)
    await b.core.dispose()
    pass('Parallel runs baseline -> plan (explicit DAG) -> TWO CONCURRENT workers (barrier-proven) -> dependent node on the integrated result -> assessment -> publish -> N03 verification -> N04 completion, with one identity/scope/route per worker and a durable per-node journal')
  }

  {
    const plain = JSON.parse(JSON.stringify(P.DOC)); plain.models.find((m) => m.model === 'glm-5.3').reasoning = { configurable: false, levels: [] }
    const { loadModelRoles } = require('../config/nexus/model-roles.cjs'); const roles = loadModelRoles(plain, { strategy: 'parallel' }); assert.equal(roles.ok, true)
    const n = boot(scratch, 'no-effort', { roles }); const ns = await submit(n, 'k'); assert.equal((await run(n, ns)).ok, true); assert.deepEqual(n.state.calls.slice(0, 2).map((c) => c.reasoningEffort), [undefined, undefined], 'a model without the verified option gets the unchanged request'); await n.core.dispose()
    const off = boot(scratch, 'effort-off', { orchestratorReasoningEffort: null }); const os2 = await submit(off, 'k'); assert.equal((await run(off, os2)).ok, true); assert.deepEqual(off.state.calls.slice(0, 2).map((c) => c.reasoningEffort), [undefined, undefined], 'the host can turn it off'); await off.core.dispose()
    const { createResponsesTransport } = require('./lib/ResponsesTransport.cjs'); const bodies = []
    const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ status: 'completed', model: 'm', output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }], usage: { input_tokens: 1, output_tokens: 1 } }) } }
    const t = createResponsesTransport({ baseURL: 'https://example.invalid/v1', getApiKey: () => 'test-key-not-real', fetchImpl })
    await t.call({ model: 'm', input: 'x', maxOutputTokens: 64 }); await t.call({ model: 'm', input: 'x', maxOutputTokens: 64, reasoningEffort: 'low' }); await t.call({ model: 'm', input: 'x', maxOutputTokens: 64, reasoningEffort: 'extreme' })
    assert.deepEqual(bodies.map((x) => x.reasoning), [undefined, { effort: 'low' }, undefined], 'the transport honours exactly the three effort values, per request')
    pass('reasoning effort is requested of the orchestrator only where the registry verified the routed model accepts it (and the host has not turned it off); the transport sends exactly one of low/medium/high per request')
  }

  // ───────────── 3. scheduling: dependency order, concurrency cap, deterministic start order, path locks ─────────────
  {
    // a chain never overlaps, and each node builds on the previous result
    const bases = {}
    const chain = boot(scratch, 'chain', { maxConcurrent: 3, plan: () => ({ text: planText([node('a'), node('b', { dependsOn: ['a'] }), node('c', { dependsOn: ['b'] })]) }), onCreate: (info) => { bases[info.nodeId] = fs.readdirSync(info.workspace).sort() }, steps: (id) => sleepStep(15, { ['out/' + id + '.txt']: id + '\n' }) })
    const cs = await submit(chain, 'k', { ...BUDGET, engineerRequests: 3 }); const cr = await run(chain, cs); assert.equal(cr.ok, true, JSON.stringify(cr.error))
    assert.deepEqual([chain.state.peak, chain.state.starts.map((x) => x.nodeId)], [1, ['a', 'b', 'c']], 'a dependency chain runs one node at a time, in order, even with three slots free')
    assert.equal(bases.a.includes('out'), false); assert.equal(fs.existsSync(path.join(chain.d.workspace, 'out', 'c.txt')), true); assert.equal(chain.state.ends[0].nodeId, 'a'); assert.ok(chain.state.starts[1].at >= chain.state.ends[0].at)
    assert.deepEqual(sessionsOf(chain, cs.taskId).map((e) => e.params.nodeId).sort(), ['a', 'b', 'c']); await chain.core.dispose()
    // four independent nodes, two slots: exactly two at a time, the rest start as slots free up, in (depth, id) order
    const barrier = makeBarrier(2)
    const wide = boot(scratch, 'wide', { maxConcurrent: 2, plan: () => ({ text: planText(['n1', 'n2', 'n3', 'n4'].map((id) => node(id, { paths: ['out/' + id + '.txt'] }))) }), steps: (id) => (id === 'n1' || id === 'n2' ? [{ provider: async () => { await barrier.arrive(); await tick(30); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: ['out/' + id + '.txt', id] }] }] : sleepStep(10, { ['out/' + id + '.txt']: id })) })
    const ws = await submit(wide, 'k', { ...BUDGET, engineerRequests: 8 }); const wr = await run(wide, ws); assert.equal(wr.ok, true, JSON.stringify(wr.error))
    assert.equal(wide.state.peak, 2, 'never more than maxConcurrent live sessions'); assert.deepEqual(wide.state.starts.map((x) => x.nodeId).slice(0, 2), ['n1', 'n2'], 'the first ready nodes are taken in id order'); assert.ok(wide.state.starts[2].at >= Math.min(wide.state.ends[0].at, wide.state.ends[1].at), 'the third node started only once a slot was free')
    assert.deepEqual(wide.state.starts.map((x) => x.nodeId).sort(), ['n1', 'n2', 'n3', 'n4']); assert.deepEqual(fs.readdirSync(path.join(wide.d.workspace, 'out')).sort(), ['n1.txt', 'n2.txt', 'n3.txt', 'n4.txt']); await wide.core.dispose()
    // path locks: overlapping declared paths never run together; the second node builds on the first one's integrated result
    const lockBases = {}; const lb = makeBarrier(2)
    const locked = boot(scratch, 'locks', { maxConcurrent: 3, plan: () => ({ text: planText([node('p1', { paths: ['lib/'] }), node('p2', { paths: ['lib/x.js'] }), node('p3', { paths: ['docs/'] })]) }), onCreate: (info) => { lockBases[info.nodeId] = fs.existsSync(path.join(info.workspace, 'lib', 'a.js')) },
      steps: (id) => (id === 'p1' ? [{ provider: async () => { await lb.arrive(); await tick(40); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: ['lib/a.js', 'a'] }] }] : id === 'p3' ? [{ provider: async () => { await lb.arrive(); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: ['docs/d.md', 'd'] }] }] : writes({ 'lib/x.js': 'x' })) })
    const ls = await submit(locked, 'k', { ...BUDGET, engineerRequests: 3 }); const lr = await run(locked, ls); assert.equal(lr.ok, true, JSON.stringify(lr.error))
    assert.equal(overlaps(locked.state, 'p1', 'p3'), true, 'disjoint paths run together'); assert.equal(overlaps(locked.state, 'p1', 'p2'), false, 'p2 overlaps p1\'s declared directory and waited for it'); assert.deepEqual([lockBases.p1, lockBases.p2], [false, true], 'p2 started from a copy containing p1\'s result')
    assert.equal((await status(locked.api, ls.taskId)).orchestration.nodes.every((n) => n.conflicts === 0), true, 'the lock removed the predictable conflict'); await locked.core.dispose()
    pass('scheduling is dependency-aware and deterministic on a real run: a chain runs strictly in order, at most maxConcurrent sessions are live, ready nodes start in (depth, id) order as slots free up, and overlapping declared paths are serialized so the second builds on the first')
  }

  // ───────────── 4. the orchestrator plan fails closed: no worker, no budget carved, workspace untouched ─────────────
  {
    const planFailures = [
      ['prose', { text: 'Sure, I will plan this.' }, 'ORCHESTRATOR_INVALID', 'no-json-object'],
      ['truncated', { text: '{"summary":"x","nodes":[', finish: { truncated: true } }, 'ORCHESTRATOR_INVALID', 'reply-truncated'],
      ['cycle', { text: planText([node('a', { dependsOn: ['b'] }), node('b', { dependsOn: ['a'] })]) }, 'ORCHESTRATOR_INVALID', 'dependency-cycle'],
      ['unknown dependency', { text: planText([node('a', { dependsOn: ['ghost'] })]) }, 'ORCHESTRATOR_INVALID', 'dependency-unknown'],
      ['too many nodes', { text: planText(['a', 'b', 'c', 'd', 'e'].map((i) => node(i))) }, 'ORCHESTRATOR_INVALID', 'nodes-invalid'],
      ['unsafe path', { text: planText([node('a', { paths: ['../escape'] })]) }, 'ORCHESTRATOR_INVALID', 'paths-invalid'],
      ['definite provider error', { http: 503 }, 'ORCHESTRATOR_UNAVAILABLE', undefined],
    ]
    for (const [label, spec, code, reason] of planFailures) {
      const b = boot(scratch, 'plan-' + label.replace(/\W+/g, '-'), { plan: () => spec }); const s = await submit(b, 'k'); const r = await run(b, s)
      assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, code, reason], label + ': ' + JSON.stringify(r.error))
      assert.equal(b.state.starts.length, 0, label + ': no worker was started'); untouched(b)
      const st = await status(b.api, s.taskId); assert.equal(st.evidence.byKind[PLAN_KIND] || 0, 0, label + ': an invalid reply never becomes a plan'); assert.equal(st.agents.filter((a) => a.role === 'worker').length, 0, label + ': no worker budget scope was carved'); assert.notEqual(st.status, 'held', label)
      assert.equal((await verify(b, s.taskId, st.revision)).error.code, 'ORCHESTRATOR_NOT_READY', label); assert.equal(fs.readdirSync(b.wsRoot).length, 0, label + ': no worker directory exists')
      await b.core.dispose()
    }
    const amb = boot(scratch, 'plan-ambiguous', { plan: () => ({ throw: 'socket hang up' }) }); const as = await submit(amb, 'k'); const ar = await run(amb, as)
    assert.deepEqual([ar.ok, ar.error.code], [false, 'OUTCOME_UNCERTAIN']); const ast = await status(amb.api, as.taskId); assert.equal(ast.status, 'held'); assert.equal(count(amb, 'plan'), 1, 'an ambiguous orchestrator call is never retried'); assert.equal(amb.state.starts.length, 0); await amb.core.dispose()
    // a pool that cannot give every node one request refuses before any worker starts; the paid plan is kept
    const small = boot(scratch, 'pool-small'); const ss = await submit(small, 'k', { ...BUDGET, engineerRequests: 2 }); const sr = await run(small, ss)
    assert.deepEqual([sr.ok, sr.error.code], [false, 'BUDGET_INVALID']); assert.match(sr.error.message, /cannot give each of the 3 nodes at least one request/); assert.equal(small.state.starts.length, 0); assert.equal((await status(small.api, ss.taskId)).evidence.byKind[PLAN_KIND], 1); untouched(small); await small.core.dispose()
    // an unsupported workspace (a symlink) is refused before ANY model call
    const link = boot(scratch, 'symlink'); fs.symlinkSync('README.md', path.join(link.d.workspace, 'linky')); const lk = await submit(link, 'k'); const lr = await run(link, lk)
    assert.deepEqual([lr.ok, lr.error.code, lr.error.details.reason, lr.error.details.path], [false, 'WORKSPACE_UNSUPPORTED', 'symlink', 'linky']); assert.equal(link.state.calls.length, 0, 'no provider contact for a workspace Parallel cannot carry'); await link.core.dispose()
    pass('an invalid, truncated, cyclic, oversized or unsafe plan never becomes a plan (no worker, no budget scope, workspace untouched); an ambiguous plan call holds the task and is never retried; a pool too small for the plan and an unsupported workspace are refused before any worker or model call')
  }

  // ───────────── 5. node failure: transitive blocking, independent nodes continue, nothing published, completed nodes never restarted ─────────────
  {
    let attempt = 0
    const b = boot(scratch, 'node-failure', {
      plan: () => ({ text: planText([node('add', { paths: ['add.js'] }), node('mul', { paths: ['mul.js'] }), node('idx', { dependsOn: ['mul'], paths: ['index.js'] }), node('doc', { paths: ['docs/'] })]) }), maxConcurrent: 4, maxNodes: 4, retryPlugin: false,
      steps: (id, info) => (id === 'mul' && info.attempt === 1 ? [{ provider: () => ({ failure: { code: 'RATE_LIMITED', message: 'slow down' } }) }] : id === 'add' ? writes({ 'add.js': P.GOOD_ADD }) : id === 'mul' ? writes({ 'mul.js': P.GOOD_MUL }) : id === 'idx' ? writes({ 'index.js': P.GOOD_INDEX }) : writes({ 'docs/NOTES.md': 'notes\n' })),
      novaExtra: {},
    })
    // a definite provider refusal ends the worker's turn in error without an uncertain permit: configure the fake loop to NOT retry
    const origCreate = b.parallel.ports.prompt
    const s = await submit(b, 'k', { ...BUDGET, engineerRequests: 12 }); const r = await run(b, s)
    assert.deepEqual([r.ok, r.error.code], [false, 'PARALLEL_INCOMPLETE'], JSON.stringify(r.error)); const byId = Object.fromEntries(r.error.details.nodes.map((n) => [n.id, n]))
    assert.deepEqual([byId.add.state, byId.doc.state, byId.mul.state, byId.idx.state, byId.idx.reason], ['integrated', 'integrated', 'failed', 'blocked', 'blocked-by-failed-dependency'], 'the failed node blocks only its transitive dependent; independent nodes finish and are integrated')
    assert.deepEqual(b.state.starts.map((x) => x.nodeId).sort(), ['add', 'doc', 'mul'], 'the blocked node never started'); untouched(b); assert.deepEqual(kinds(b), ['plan'], 'no assessment is bought for an incomplete run')
    const st = await status(b.api, s.taskId); assert.deepEqual([st.status, st.orchestration.publish], ['running', null]); assert.equal((await verify(b, s.taskId, st.revision)).error.code, 'ORCHESTRATOR_NOT_READY', 'worker success alone is not a candidate: nothing is verifiable until the integrated result is accepted and published')
    assert.ok(fs.readdirSync(path.join(b.wsRoot, s.taskId)).some((d) => d.startsWith('mul-')), 'the failed node\'s directory is kept for inspection'); assert.equal(fs.readdirSync(path.join(b.wsRoot, s.taskId)).some((d) => d.startsWith('add-')), false, 'an integrated node\'s directory is removed')
    // a later run retries ONLY the failed node (its second attempt); the nodes that completed are not restarted
    const sessionsBefore = sessionsOf(b, s.taskId).length
    const again = await rerun(b, s.taskId); assert.equal(again.ok, true, JSON.stringify(again.error))
    assert.deepEqual(b.state.starts.map((x) => x.nodeId + ':' + x.attempt).sort(), ['add:1', 'doc:1', 'idx:1', 'mul:1', 'mul:2'], 'only the failed node ran again, then its dependent; add and doc were NOT restarted'); assert.equal(sessionsOf(b, s.taskId).length, sessionsBefore + 2)
    assert.equal(count(b, 'plan'), 1, 'the persisted plan was reused'); assert.equal(count(b, 'assess'), 1)
    const v = await verify(b, s.taskId, again.data.revision); assert.equal(v.data.verdict, 'passed'); assert.equal((await status(b.api, s.taskId)).orchestration.nodes.find((n) => n.id === 'mul').attempts, 2)
    await b.core.dispose(); void origCreate
    pass('a failed node blocks only its transitive dependents while independent nodes finish and integrate; nothing is assessed or published for an incomplete run (verification refused); the next run retries only the failed node and never restarts a completed one')
  }

  // ───────────── 6. integration conflicts: detected, never silently overwritten; rebase once, merge cleanly, or stop ─────────────
  {
    const fixes = [{ write: ['add.js', P.GOOD_ADD] }, { write: ['mul.js', P.GOOD_MUL] }]   // the winner also fixes add/mul so the merged candidate can pass the unit check
    const edit = (from, to, withFixes) => [{ tools: [{ edit: ['shared.js', from, to] }, ...(withFixes ? fixes : [])] }]
    const slowEdit = (ms, from, to) => [{ provider: async () => { await tick(ms); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ edit: ['shared.js', from, to] }] }]
    const two = () => ({ text: planText([node('x'), node('y')]) })
    // (a) same line edited by two concurrent workers: the second to finish conflicts, is RE-RUN on top of the first's result, and both survive
    const a = boot(scratch, 'rebase', { maxConcurrent: 2, plan: two, steps: (id, info) => (id === 'x' ? edit('alpha: 1', 'alpha: 100', true) : info.attempt === 1 ? slowEdit(90, 'alpha: 1', 'alpha: 200') : edit('beta: 2', 'beta: 200')) })
    const as = await submit(a, 'k', { ...BUDGET, engineerRequests: 6 }); const ar = await run(a, as); assert.equal(ar.ok, true, JSON.stringify(ar.error))
    assert.deepEqual(a.state.starts.map((x) => x.nodeId + ':' + x.attempt).sort(), ['x:1', 'y:1', 'y:2'], 'y was re-run once; x was not restarted'); assert.equal(overlaps(a.state, 'x', 'y'), true, 'the conflicting nodes really ran concurrently')
    const shared = read(a.d.workspace, 'shared.js'); assert.match(shared, /alpha: 100/); assert.match(shared, /beta: 200/); assert.doesNotMatch(shared, /alpha: 200/, 'the losing worker\'s conflicting edit was NOT written over the winner\'s')
    const yInteg = evidenceOf(a, as.taskId, INTEGRATION_KIND).filter((e) => e.payload.nodeId === 'y'); assert.deepEqual(yInteg.map((e) => e.payload.outcome), ['conflict', 'integrated']); assert.deepEqual(yInteg[0].payload.conflicts, [{ path: 'shared.js', kind: 'content', detail: 'overlapping-changes' }]); assert.equal(yInteg[0].payload.treeDigestBefore, yInteg[0].payload.treeDigestAfter, 'a conflicting import changes nothing')
    assert.match(a.state.prompts.get(sessionsOf(a, as.taskId).find((e) => e.params.nodeId === 'y' && e.params.nodeAttempt === 2).params.sessionId), /REBASE NOTICE[\s\S]*shared\.js: content[\s\S]*Redo your part ON TOP/, 'the rebased worker is told what conflicted and that its copy already holds the others\' work')
    assert.deepEqual(sessionsOf(a, as.taskId).filter((e) => e.params.nodeId === 'y').map((e) => e.state), ['succeeded', 'succeeded']); const ast = await status(a.api, as.taskId); assert.deepEqual(ast.orchestration.nodes.map((n) => [n.id, n.attempts, n.conflicts]), [['x', 1, 0], ['y', 2, 1]]); assert.equal(scope(ast, 'worker-y').ledger.authorizedCalls, 2, 'the rebase is paid from the node\'s OWN scope')
    assert.equal((await verify(a, as.taskId, ar.data.revision)).data.verdict, 'passed', 'the rebased candidate is verified like any other'); await a.core.dispose()
    // (b) a conflict that cannot be rebased (attempt bound 1) stops the run: nothing is published, nothing is lost
    const kinds2 = [
      ['content', () => ({ text: planText([node('x'), node('y')]) }), (id) => (id === 'x' ? edit('alpha: 1', 'alpha: 100') : slowEdit(90, 'alpha: 1', 'alpha: 200')), 'content'],
      ['add-add', () => ({ text: planText([node('x'), node('y')]) }), (id) => (id === 'x' ? writes({ 'new.txt': 'from x' }) : sleepStep(60, { 'new.txt': 'from y' })), 'add-add'],
      ['modify-delete', () => ({ text: planText([node('x'), node('y')]) }), (id) => (id === 'x' ? [{ tools: [{ delete: 'README.md' }] }] : [{ provider: async () => { await tick(60); return { usage: { inputTokens: 100, outputTokens: 20 } } }, tools: [{ write: ['README.md', 'edited by y\n'] }] }]), 'modify-delete'],
    ]
    for (const [label, plan, steps, kind] of kinds2) {
      const c = boot(scratch, 'conflict-' + label, { maxConcurrent: 2, maxNodeAttempts: 1, plan, steps }); const cs = await submit(c, 'k', { ...BUDGET, engineerRequests: 4 }); const cr = await run(c, cs)
      assert.deepEqual([cr.ok, cr.error.code, cr.error.details.conflicts.map((x) => [x.nodeId, x.conflicts[0].kind])], [false, 'INTEGRATION_CONFLICT', [['y', kind]]], label + ': ' + JSON.stringify(cr.error)); untouched(c); assert.deepEqual(kinds(c), ['plan'], label + ': nothing is assessed')
      const cst = await status(c.api, cs.taskId); assert.deepEqual([cst.orchestration.nodes.map((n) => n.state), cst.orchestration.publish], [['integrated', 'conflict'], null], label); assert.equal((await verify(c, cs.taskId, cst.revision)).error.code, 'ORCHESTRATOR_NOT_READY', label)
      assert.ok(fs.readdirSync(path.join(c.wsRoot, cs.taskId)).some((d) => d.startsWith('y-')), label + ': the conflicting worker\'s directory is quarantined for inspection'); await c.core.dispose()
    }
    // (c) edits to DIFFERENT regions of one file merge cleanly (Controller three-way text merge), and the merge is disclosed, not hidden
    const m = boot(scratch, 'merge', { maxConcurrent: 2, plan: two, assess: (n, input) => { m.state.assessInput = input; return { text: JSON.stringify(READY) } }, steps: (id) => (id === 'x' ? edit('alpha: 1', 'alpha: 100', true) : slowEdit(80, 'theta: 8', 'theta: 800')) })
    const ms = await submit(m, 'k', { ...BUDGET, engineerRequests: 4 }); const mr = await run(m, ms); assert.equal(mr.ok, true, JSON.stringify(mr.error))
    assert.match(read(m.d.workspace, 'shared.js'), /alpha: 100[\s\S]*theta: 800/, 'both workers\' edits survive in the one file'); assert.deepEqual(m.state.starts.map((x) => x.nodeId + ':' + x.attempt).sort(), ['x:1', 'y:1'], 'no re-run was needed')
    assert.equal(evidenceOf(m, ms.taskId, INTEGRATION_KIND).flatMap((e) => e.payload.results).filter((r) => r.how === 'merged').length, 1); assert.match(m.state.assessInput, /"filesMergedByTheController": \[\s*"shared\.js"\s*\]/, 'the orchestrator is shown which file the Controller had to merge')
    assert.equal((await verify(m, ms.taskId, mr.data.revision)).data.verdict, 'passed', 'the merged candidate is verified like any other'); await m.core.dispose()
    // (d) two workers producing an IDENTICAL result converge (not a conflict)
    const d = boot(scratch, 'converge', { maxConcurrent: 2, plan: two, steps: (id) => (id === 'x' ? writes({ 'docs/same.md': 'same\n', 'docs/x.md': 'x\n' }) : sleepStep(50, { 'docs/same.md': 'same\n', 'docs/y.md': 'y\n' })) })
    const ds = await submit(d, 'k', { ...BUDGET, engineerRequests: 4 }); const dr = await run(d, ds); assert.equal(dr.ok, true, JSON.stringify(dr.error)); assert.deepEqual(fs.readdirSync(path.join(d.d.workspace, 'docs')).sort(), ['same.md', 'x.md', 'y.md']); assert.ok(evidenceOf(d, ds.taskId, INTEGRATION_KIND).some((e) => e.payload.results.some((r) => r.how === 'converged')))
    await d.core.dispose()
    pass('integration conflicts are detected and never overwritten: a same-line edit is re-run once on top of the winner (paid from the node\'s own scope), an unrebasable content / add-add / modify-delete conflict stops the run with nothing published and the loser quarantined, disjoint edits of one file merge cleanly and are disclosed, identical results converge')
  }

  // ───────────── 7. budgets: per-node scopes carved from the pool, isolated exhaustion, orchestrator cap ─────────────
  {
    const weights = boot(scratch, 'weights', { plan: () => ({ text: planText([node('a', { weight: 3 }), node('b', { weight: 1 })]) }), maxConcurrent: 2, steps: (id) => writes({ ['out/' + id + '.txt']: id }) })
    const ws = await submit(weights, 'k', { ...BUDGET, engineerRequests: 8, engineerTokens: 80000 }); const wr = await run(weights, ws); assert.equal(wr.ok, true, JSON.stringify(wr.error))
    const wst = await status(weights.api, ws.taskId); assert.deepEqual(wst.agents.filter((a) => a.role === 'worker').map((a) => [a.agentId, a.limits.requests, a.limits.tokens]), [['worker-a', 6, 60000], ['worker-b', 2, 20000]], 'the pool is split by node weight'); await weights.core.dispose()
    // a node that exhausts ITS scope fails alone: the others are charged nothing extra and finish
    const ex = boot(scratch, 'exhaust', { retryPlugin: false, maxConcurrent: 2, plan: () => ({ text: planText([node('add', { paths: ['add.js'] }), node('mul', { paths: ['mul.js'] })]) }), steps: (id) => (id === 'mul' ? [{}, {}, { tools: [{ write: ['mul.js', P.GOOD_MUL] }] }, {}] : writes({ 'add.js': P.GOOD_ADD })) })
    const es = await submit(ex, 'k', { ...BUDGET, engineerRequests: 6 }); const er = await run(ex, es)
    assert.deepEqual([er.ok, er.error.code, Object.fromEntries(er.error.details.nodes.map((n) => [n.id, n.state]))], [false, 'PARALLEL_INCOMPLETE', { add: 'integrated', mul: 'failed' }], JSON.stringify(er.error))
    const est = await status(ex.api, es.taskId); assert.deepEqual([scope(est, 'worker-mul').remaining.requests, scope(est, 'worker-mul').ledger.authorizedCalls, scope(est, 'worker-add').remaining.requests, scope(est, 'worker-add').ledger.authorizedCalls], [0, 3, 2, 1], 'mul spent exactly its three requests (the fourth was refused before any provider contact); add\'s scope is untouched by it')
    assert.equal(ex.simple.metrics().requestsRefused >= 1, true); untouched(ex); assert.ok(scope(est, 'orchestrator-1').remaining.requests >= 3, 'the orchestrator scope is not consumed by a worker'); await ex.core.dispose()
    // the orchestrator scope caps ITS calls: the assessment is refused before provider contact, nothing is published, the workers are not re-run
    const cap = boot(scratch, 'orch-cap'); const cs = await submit(cap, 'k', { ...BUDGET, orchestratorRequests: 1 }); const cr = await run(cap, cs)
    assert.deepEqual([cr.ok, cr.error.code, cr.error.details.workerFinished, cr.error.details.providerContacted], [false, 'ORCHESTRATOR_REFUSED', true, false]); assert.deepEqual(kinds(cap), ['plan']); untouched(cap); assert.equal(cap.state.starts.length, 3)
    assert.equal((await verify(cap, cs.taskId, (await status(cap.api, cs.taskId)).revision)).error.code, 'ORCHESTRATOR_NOT_READY'); await cap.core.dispose()
    // the Controller limit still bounds the whole tree; the strategy, topology and routes are never request fields
    const over = boot(scratch, 'limit'); assert.deepEqual([(await over.api.novaSubmit(PR, { idempotencyKey: 'big', workspace: over.d.workspace, prompt: 'p', budget: { engineerRequests: 60, reviewerRequests: 5 } })).error.code], ['BUDGET_INVALID'])
    for (const field of ['strategy', 'executorKind', 'nodes', 'workers', 'maxConcurrent', 'model', 'provider', 'role', 'route', 'mode']) { assert.equal((await over.api.novaSubmit(PR, { idempotencyKey: 'x-' + field, workspace: over.d.workspace, prompt: 'p', [field]: 'parallel' })).error.code, 'USAGE', 'novaSubmit ' + field) }
    const sub = await submit(over, 'ok'); for (const field of ['strategy', 'nodes', 'maxConcurrent', 'workspacesRoot']) assert.equal((await over.api.novaRun(PR, { taskId: sub.taskId, expectedRevision: sub.revision, [field]: 'x' })).error.code, 'USAGE', 'novaRun ' + field); assert.equal(over.state.calls.length, 0, 'a refused request reaches no model'); await over.core.dispose()
    pass('the worker pool is split by weight into per-node scopes (child <= pool <= root, bounded by the Controller limit); a node that exhausts its scope fails alone and the orchestrator scope is untouched; the orchestrator scope caps its own calls before provider contact; strategy, topology and routes are not request fields')
  }

  // ───────────── 8. the orchestrator assessment fails closed AND is resumable: a finished worker is never restarted ─────────────
  {
    for (const [label, bad, code] of [['prose', { text: 'looks ready to me!' }, 'ORCHESTRATOR_INVALID'], ['unknown decision', { text: '{"decision":"complete"}' }, 'ORCHESTRATOR_INVALID'], ['http', { http: 503 }, 'ORCHESTRATOR_UNAVAILABLE'], ['continue (no repair loop)', { text: '{"decision":"continue","guidance":"again"}' }, 'ORCHESTRATOR_INVALID']]) {
      const b = boot(scratch, 'assess-' + label.replace(/\W+/g, '-'), { assess: (n) => (n === 1 ? bad : { text: JSON.stringify(READY) }) }); const s = await submit(b, 'k'); const r = await run(b, s)
      if (code === 'ORCHESTRATOR_INVALID') {
        // owner decision 2026-12-03: one unreadable or off-schema assessment is asked again automatically (a new admitted call); no worker is restarted
        assert.equal(r.ok, true, label + ': ' + JSON.stringify(r.error)); assert.equal(b.state.starts.length, 3, label); assert.deepEqual(kinds(b), ['plan', 'assess', 'assess'], label)
        const fin = await status(b.api, s.taskId); assert.deepEqual([scope(fin, 'orchestrator-1').ledger.authorizedCalls, fin.orchestration.rounds], [3, 1], label + ': both calls stay charged; one decision is recorded')
        await b.core.dispose(); continue
      }
      assert.deepEqual([r.ok, r.error.code, r.error.details.workerFinished], [false, code, true], label + ': ' + JSON.stringify(r.error)); untouched(b); assert.equal(b.state.starts.length, 3)
      const st = await status(b.api, s.taskId); assert.equal(st.orchestration.nodes.every((n) => n.state === 'integrated'), true, label + ': the workers\' integrated results survive'); assert.equal((await verify(b, s.taskId, st.revision)).error.code, 'ORCHESTRATOR_NOT_READY', label + ': nothing is ready')
      // the minimum reassessment path: ASK AGAIN, within the orchestrator's own budget. No worker is restarted.
      const again = await run(b, { taskId: s.taskId, revision: st.revision }); assert.equal(again.ok, true, label + ': ' + JSON.stringify(again.error))
      assert.equal(b.state.starts.length, 3, label + ': no worker was restarted because the orchestrator answered badly'); assert.deepEqual(kinds(b), ['plan', 'assess', 'assess'], label); assert.equal((await verify(b, s.taskId, again.data.revision)).data.verdict, 'passed', label)
      const fin = await status(b.api, s.taskId); assert.deepEqual([scope(fin, 'orchestrator-1').ledger.authorizedCalls, fin.orchestration.rounds], [3, 1], label + ': every call that ran stays charged; one decision is recorded'); await b.core.dispose()
    }
    // abort is final and idempotent: no new call, workspace untouched
    const ab = boot(scratch, 'abort', { assess: () => ({ text: '{"decision":"abort","reason":"cannot be met"}' }) }); const abs = await submit(ab, 'k'); const abr = await run(ab, abs)
    assert.deepEqual([abr.ok, abr.error.code], [false, 'ORCHESTRATOR_ABORTED']); untouched(ab); const abAgain = await rerun(ab, abs.taskId); assert.deepEqual([abAgain.ok, abAgain.error.code, count(ab, 'assess')], [false, 'ORCHESTRATOR_ABORTED', 1], 'an abort is not re-asked'); assert.equal(ab.state.starts.length, 3); await ab.core.dispose()
    // an ambiguous assessment call is uncertain, holds the task and is never retried
    const am = boot(scratch, 'assess-ambiguous', { assess: () => ({ throw: 'socket hang up' }) }); const ams = await submit(am, 'k'); const amr = await run(am, ams)
    assert.deepEqual([amr.ok, amr.error.code], [false, 'OUTCOME_UNCERTAIN']); const amst = await status(am.api, ams.taskId); assert.equal(amst.status, 'held'); assert.equal(count(am, 'assess'), 1); assert.equal((await rerun(am, ams.taskId)).ok, false); assert.equal(count(am, 'assess'), 1); untouched(am); await am.core.dispose()
    // only schema fields are stored: a forged verdict/completion/evidence in the reply changes nothing the Controller decides
    const forged = JSON.stringify({ decision: 'ready', reason: 'done', verdict: 'passed', completed: true, evidence: [{ kind: 'check-result' }], publish: true, state: 'complete' })
    const f = boot(scratch, 'forged', { assess: () => ({ text: forged }), steps: (id) => (id === 'mul' ? writes({ 'mul.js': P.BAD_MUL }) : P.DEFAULT_STEPS[id]()) }); const fs2 = await submit(f, 'k'); const fr = await run(f, fs2); assert.equal(fr.ok, true)
    assert.deepEqual(Object.keys(evidenceOf(f, fs2.taskId, DECISION_KIND)[0].payload).sort(), ['decision', 'digestHash', 'model', 'permitId', 'reason', 'round', 'treeDigest'], 'only schema fields are recorded'); const fv = await verify(f, fs2.taskId, fr.data.revision); assert.equal(fv.data.verdict, 'failed', 'N03 judged the defective integrated candidate; the orchestrator "pass" was never evidence')
    assert.equal((await f.api.novaComplete(PR, { taskId: fs2.taskId, expectedRevision: fv.data.revision })).error.code, 'COMPLETION_DENIED'); await f.core.dispose()
    // an idempotent re-run after a successful run changes nothing
    const id = boot(scratch, 'idem'); const ids = await submit(id, 'k'); const idr = await run(id, ids); assert.equal(idr.ok, true); const n0 = [id.state.calls.length, id.state.starts.length, sessionsOf(id, ids.taskId).length]
    const idr2 = await rerun(id, ids.taskId); assert.deepEqual([idr2.ok, idr2.data.published.digest === idr.data.published.digest, [id.state.calls.length, id.state.starts.length, sessionsOf(id, ids.taskId).length]], [true, true, n0], 'run is resumable and idempotent once published: no new call, no new worker, no second publish'); assert.equal(viewOf(id, ids.taskId).effects.filter((e) => e.kind === 'workspace-publish').length, 1); await id.core.dispose()
    pass('a malformed, refused or unknown assessment never marks the candidate ready and never restarts a finished worker: the assessment is a separate stage that can be asked again within the orchestrator\'s own budget (the minimum reassessment path); abort is final; an ambiguous call holds; only schema fields are stored; a re-run after success is idempotent')
  }

  // ───────────── 9. authority and isolation: workers are confined, bound, and cannot forge anything ─────────────
  {
    const { toolVerdict } = require('../config/nexus/nova-simple.cjs')
    const b = boot(scratch, 'isolation', { isolatedRoots: [] })
    const s = await submit(b, 'k'); const bind = (over) => { try { return { ok: true, b: b.simple.bindSession({ taskId: s.taskId, agentId: 'engineer-1', ...over }) } } catch (e) { return { ok: false, code: e.code } } }
    assert.deepEqual([b.simple.isolationAvailable(), bind({ sessionId: 'sess-a', isolated: { root: b.d.workspace } }).code], [false, 'ISOLATION_NOT_CONFIGURED'], 'an adapter composed without isolated roots can bind only the task workspace (Simple/Complex behavior unchanged)'); await b.core.dispose()
    const t = boot(scratch, 'isolation2', { isolatedRoots: [] }); const tb = P.createNovaSimple({ foundation: { ensure: () => t.core.nova.ensure() }, route: P.ROLES.route('primaryWorker'), perRequestInputTokens: 500, perRequestOutputTokens: 100, protectedRoots: [t.core.dataRoot], isolatedRoots: [t.d.root] })
    const ts = await submit(t, 'k'); const mk = (name) => { const p = path.join(t.d.root, 'iso-' + name); fs.mkdirSync(p, { recursive: true }); return fs.realpathSync(p) }
    const tryBind = (over) => { try { return { ok: true, b: tb.bindSession({ taskId: ts.taskId, agentId: 'engineer-1', ...over }) } } catch (e) { return { ok: false, code: e.code, message: e.message } } }
    const w1 = mk('w1'); const first = tryBind({ sessionId: 'sess-1', isolated: { root: w1 } }); assert.equal(first.ok, true, JSON.stringify(first)); assert.deepEqual([first.b.workspaceRoot, first.b.isolated, first.b.workspaceId], [w1, true, first.b.workspaceId], 'the binding runs in the isolated directory but keeps the task\'s N02 workspace identity')
    assert.equal(tryBind({ sessionId: 'sess-2', isolated: { root: mk('w2') } }).code, 'AGENT_HAS_SESSION', 'one live session per worker identity'); assert.equal(tryBind({ sessionId: 'sess-3', agentId: 'reviewer-1', isolated: { root: mk('w3') } }).ok, true, 'a second worker identity may run at the same time')
    assert.equal(tryBind({ sessionId: 'sess-4', agentId: 'orchestrator-1', isolated: { root: path.join(w1, 'nested') } }).code, 'ISOLATION_INVALID', 'a directory that does not exist is refused'); fs.mkdirSync(path.join(w1, 'nested')); assert.equal(tryBind({ sessionId: 'sess-4', agentId: 'orchestrator-1', isolated: { root: path.join(w1, 'nested') } }).code, 'ISOLATION_INVALID', 'a directory inside another worker\'s directory is refused')
    assert.equal(tryBind({ sessionId: 'sess-5', agentId: 'orchestrator-1', isolated: { root: t.d.workspace } }).code, 'ISOLATION_INVALID', 'the task workspace itself is never an isolated directory'); assert.equal(tryBind({ sessionId: 'sess-6', agentId: 'orchestrator-1', isolated: { root: t.core.dataRoot } }).code, 'ISOLATION_INVALID', 'Controller state is never an isolated directory')
    assert.equal(tryBind({ sessionId: 'sess-7', agentId: 'orchestrator-1', isolated: { root: t.d.root } }).code, 'ISOLATION_INVALID', 'the isolated root itself (not strictly inside) and any directory overlapping state or the workspace are refused')
    const lnk = path.join(t.d.root, 'iso-link'); fs.symlinkSync(w1, lnk); assert.equal(tryBind({ sessionId: 'sess-8', agentId: 'orchestrator-1', isolated: { root: lnk } }).code, 'ISOLATION_INVALID', 'a symlinked directory is refused')
    assert.equal(tryBind({ sessionId: 'sess-9', agentId: 'orchestrator-1', workspaceRoot: t.d.workspace }).code, 'TASK_HAS_SESSION', 'a session in the task workspace cannot join live isolated workers'); tb.unbindSession('sess-1'); tb.unbindSession('sess-3'); assert.equal(tryBind({ sessionId: 'sess-9', agentId: 'orchestrator-1', workspaceRoot: t.d.workspace }).ok, true); assert.equal(tryBind({ sessionId: 'sess-10', agentId: 'reviewer-1', isolated: { root: mk('w10') } }).code, 'TASK_HAS_SESSION', 'and isolated workers cannot join a session in the task workspace')
    // tool confinement follows the binding: a worker may touch its own directory and nothing else (sibling workers, the task workspace, Controller state)
    const mine = { workspaceRoot: w1 }; const protectedRoots = [t.core.dataRoot]
    assert.equal(toolVerdict(mine, 'write', { file_path: path.join(w1, 'a.txt') }, protectedRoots), null, 'its own directory'); assert.equal(toolVerdict(mine, 'write', { file_path: 'a/b.txt' }, protectedRoots), null)
    for (const [label, target] of [['a sibling worker', path.join(t.d.root, 'iso-w2', 'x.txt')], ['the task workspace', path.join(t.d.workspace, 'x.txt')], ['controller state', path.join(t.core.dataRoot, 'x')], ['a parent', path.join(w1, '..', 'x.txt')]]) assert.equal(toolVerdict(mine, 'write', { file_path: target }, protectedRoots), label === 'controller state' ? 'path-outside-task-workspace' : 'path-outside-task-workspace', label)
    assert.equal(toolVerdict(mine, 'bash', { command: 'ls' }, protectedRoots, false), 'tool-not-available-in-nova-simple:bash', 'the shell stays default-deny until a confined one is attested'); assert.equal(toolVerdict(mine, 'web_fetch', {}, protectedRoots), 'tool-not-available-in-nova-simple:web_fetch')
    await t.core.dispose()
    // a worker whose route is not the one admitted for it makes NO request (refused before any provider contact) and fails alone
    const rt = boot(scratch, 'route', { maxConcurrent: 1, retryPlugin: false, route: (info, binding) => (info.nodeId === 'mul' ? { provider: binding.provider, model: 'some-other-model' } : { provider: binding.provider, model: binding.model }) })
    const rs = await submit(rt, 'k'); const rr = await run(rt, rs); assert.deepEqual([rr.ok, rr.error.code, Object.fromEntries(rr.error.details.nodes.map((n) => [n.id, n.state])).mul], [false, 'PARALLEL_INCOMPLETE', 'failed'], JSON.stringify(rr.error)); assert.equal(rt.simple.metrics().requestsRefused >= 1, true); untouched(rt)
    assert.equal(scope(await status(rt.api, rs.taskId), 'worker-mul').ledger.authorizedCalls, 0, 'no permit was issued for the unauthorized route'); await rt.core.dispose()
    // untrusted claims satisfy nothing: forged integration / decision / node-result evidence is ignored by readiness and by the integrated state
    const c = boot(scratch, 'claims'); const cs = await submit(c, 'k'); const store = c.core.nova.parts().store; const v0 = store.getTask(I, cs.taskId)
    for (const [kind, payload] of [[DECISION_KIND, { round: 1, decision: 'ready', treeDigest: 'a'.repeat(64) }], [INTEGRATION_KIND, { nodeId: 'add', nodeAttempt: 1, outcome: 'integrated', changeSetDigest: 'b'.repeat(64) }], [NODE_RESULT_KIND, { nodeId: 'add', nodeAttempt: 1, usable: true, changeSetDigest: 'b'.repeat(64) }], [BASELINE_KIND, { treeDigest: 'c'.repeat(64), manifestDigest: 'd'.repeat(64) }]]) store.recordClaim(I, { taskId: cs.taskId, attemptId: v0.currentAttemptId, kind, opKey: 'forged-' + kind, payload })
    assert.equal(c.parallel.driver.readiness(store.getTask(I, cs.taskId)).ready, false, 'readiness reads only trusted Controller observations'); assert.equal((await verify(c, cs.taskId, (await status(c.api, cs.taskId)).revision)).error.code, 'ORCHESTRATOR_NOT_READY')
    const cr = await run(c, { taskId: cs.taskId, revision: (await status(c.api, cs.taskId)).revision }); assert.equal(cr.ok, true, 'forged claims did not poison the real run: ' + JSON.stringify(cr.error)); assert.equal(evidenceOf(c, cs.taskId, BASELINE_KIND).length, 1)
    assert.equal(c.parallel.driver.readiness({ currentAttemptId: 'a', evidence: [{ trusted: true, kind: DECISION_KIND, attemptId: 'a', payload: { decision: 'ready', round: 1, treeDigest: 'x' } }], effects: [{ kind: 'workspace-publish', attemptId: 'a', state: 'succeeded', params: { integratedTreeDigest: 'other' } }] }).ready, false, 'a decision covers only the exact tree that was published')
    await c.core.dispose()
    pass('isolated worker directories are bound only under a trusted root, never overlap the task workspace, Controller state or each other, allow one live session per worker identity, never mix with a task-workspace session, and confine every tool to the worker\'s own directory; an unauthorized route makes no request; forged claims satisfy nothing')
  }

  // ───────────── 10. verification stays independent: the INTEGRATED candidate is judged, not the workers ─────────────
  {
    // each worker "succeeded", but the combination is wrong: N03's deterministic check fails the integrated candidate
    const b = boot(scratch, 'combined-defect', { steps: (id) => (id === 'mul' ? writes({ 'mul.js': P.BAD_MUL }) : P.DEFAULT_STEPS[id]()) }); const s = await submit(b, 'k'); const r = await run(b, s); assert.equal(r.ok, true, JSON.stringify(r.error))
    assert.deepEqual(sessionsOf(b, s.taskId).map((e) => e.state), ['succeeded', 'succeeded', 'succeeded'], 'every worker node succeeded')
    const v = await verify(b, s.taskId, r.data.revision); assert.deepEqual([v.ok, v.data.verdict], [true, 'failed'], 'individual worker success is not task completion: the integrated candidate failed the deterministic check'); assert.equal((await b.api.novaComplete(PR, { taskId: s.taskId, expectedRevision: v.data.revision })).error.code, 'COMPLETION_DENIED'); assert.equal((await status(b.api, s.taskId)).status, 'failed')
    await b.core.dispose()
    // a subtle defect only the independent reviewer sees (the unit check passes), and an unavailable reviewer leaves the verdict open
    const sub = boot(scratch, 'subtle', { steps: (id) => (id === 'add' ? writes({ 'add.js': H.SUBTLE }) : P.DEFAULT_STEPS[id]()) }); const ss = await submit(sub, 'k'); const sr = await run(sub, ss); const sv = await verify(sub, ss.taskId, sr.data.revision)
    assert.deepEqual([sv.data.verdict, count(sub, 'review')], ['failed', 1], 'the independent reviewer reviewed the ONE integrated snapshot and failed the subtle defect'); const sst = await status(sub.api, ss.taskId); assert.deepEqual([sst.review.outcome, sst.review.independent], ['fail', true])
    const un = boot(scratch, 'review-unavailable'); un.state.reviewMode = 'http'; const us = await submit(un, 'k'); const ur = await run(un, us); const uv = await verify(un, us.taskId, ur.data.revision); assert.deepEqual([uv.ok, uv.data.awaiting], [true, 'review-resolution'], 'an unusable review is never a pass')
    // the candidate is captured from the PUBLISHED task workspace: N03 sees exactly the integrated tree
    const cand = (await status(un.api, us.taskId)); assert.ok(cand.candidate.snapshotDigest); await sub.core.dispose(); await un.core.dispose()
    // defense in depth: even if the strategy's readiness were wrong (buggy or malicious), verify itself requires a PUBLISHED integrated candidate: workers that finished are not an execution to verify
    const nr = boot(scratch, 'ready-without-publish', { assess: () => ({ text: 'looks ready to me!' }) }); const nrs = await submit(nr, 'k'); const nrr = await run(nr, nrs); assert.equal(nrr.error.code, 'ORCHESTRATOR_INVALID'); assert.equal(sessionsOf(nr, nrs.taskId).every((e) => e.state === 'succeeded'), true)
    nr.parallel.driver = { ...nr.parallel.driver, readiness: () => ({ ready: true, decision: 'ready', round: 1 }) }
    const nrv = await verify(nr, nrs.taskId, (await status(nr.api, nrs.taskId)).revision); assert.deepEqual([nrv.ok, nrv.error.code], [false, 'EXECUTION_NOT_RECORDED'], 'a task whose workers all succeeded but whose integrated candidate was never published has nothing to verify, whatever the strategy says'); untouched(nr); await nr.core.dispose()
    pass('N03 judges the integrated candidate, not the workers: workers that each succeeded but combine wrongly fail the deterministic check, a subtle defect only the independent reviewer sees fails the candidate (one review of one snapshot), an unavailable reviewer never counts as a pass, and completion is denied')
  }

  // the registry-derived reviewer request policy applies to the ONE review of the integrated candidate; it changes the request only
  {
    const policy = P.ROLES.reviewerPolicy()
    const on = boot(scratch, 'policy-on', { novaExtra: { reviewerPolicy: policy } }); const s = await submit(on, 'k'); const r = await run(on, s); const v = await verify(on, s.taskId, r.data.revision)
    const review = on.state.calls.filter((c) => c.kind === 'review'); assert.deepEqual([v.data.verdict, review.length], ['passed', 1])
    assert.deepEqual([review[0].maxOutputTokens, review[0].responseFormat, review[0].reasoningEffort, review[0].timeoutMs], [8192, 'json_object', 'low', 240000], 'the reviewer request of the integrated candidate carries the verified policy')
    for (const mode of ['truncated', 'prose', 'http']) { const y = boot(scratch, 'policy-' + mode, { novaExtra: { reviewerPolicy: policy } }); y.state.reviewMode = mode; const ys = await submit(y, 'k'); const yr = await run(y, ys); const yv = await verify(y, ys.taskId, yr.data.revision); assert.notEqual(yv.data.verdict, 'passed', mode + ': never a pass under the policy'); assert.equal(yv.data.awaiting, 'review-resolution', mode); await y.core.dispose() }
    await on.core.dispose()
    pass('Parallel uses the registry-derived reviewer policy for the review of the integrated candidate; truncated, prose and unavailable reviews still never pass')
  }

  // ───────────── 11. the destination is guarded: stale base, dirty workspace, in-process publish failure ─────────────
  {
    // the user edits the task workspace while the orchestrator is assessing: publish is refused, the edit survives, nothing is re-run
    let fired = false
    const b = boot(scratch, 'dirty', { assess: () => { if (!fired) { fired = true; fs.writeFileSync(path.join(b.d.workspace, 'README.md'), 'edited by the user\n') } return { text: JSON.stringify(READY) } } })
    const s = await submit(b, 'k'); const r = await run(b, s); assert.deepEqual([r.ok, r.error.code, r.error.details.reason], [false, 'DESTINATION_CHANGED', 'DESTINATION_CHANGED'], JSON.stringify(r.error)); assert.deepEqual(r.error.details.paths, ['README.md'])
    assert.equal(read(b.d.workspace, 'README.md'), 'edited by the user\n', 'the user\'s edit survives'); assert.equal(read(b.d.workspace, 'add.js'), P.BAD_ADD, 'nothing was published'); assert.equal(fs.existsSync(path.join(b.d.workspace, 'index.js')), false)
    const st = await status(b.api, s.taskId); assert.deepEqual([st.orchestration.publish.state, st.orchestration.nodes.every((n) => n.state === 'integrated')], ['failed', true], 'a clean refusal: the publish effect is failed, the integrated results are preserved'); assert.equal((await verify(b, s.taskId, st.revision)).error.code, 'ORCHESTRATOR_NOT_READY')
    // a later run (workspace changed since the start) is refused BEFORE any work
    const again = await run(b, { taskId: s.taskId, revision: st.revision }); assert.deepEqual([again.ok, again.error.code], [false, 'DESTINATION_CHANGED']); assert.equal(b.state.starts.length, 3)
    // the user reverts: the run publishes the already integrated result without re-running a worker or re-buying an assessment
    fs.writeFileSync(path.join(b.d.workspace, 'README.md'), P.FIXTURE['README.md']); const ok = await rerun(b, s.taskId); assert.equal(ok.ok, true, JSON.stringify(ok.error)); assert.deepEqual([b.state.starts.length, count(b, 'assess'), count(b, 'plan')], [3, 1, 1])
    assert.equal(read(b.d.workspace, 'index.js'), P.GOOD_INDEX); assert.deepEqual(viewOf(b, s.taskId).effects.filter((e) => e.kind === 'workspace-publish').map((e) => e.state), ['failed', 'succeeded']); assert.equal((await verify(b, s.taskId, ok.data.revision)).data.verdict, 'passed'); await b.core.dispose()
    // a file ADDED by the user is a change too
    let added = false; const ad = boot(scratch, 'dirty-add', { assess: () => { if (!added) { added = true; fs.writeFileSync(path.join(ad.d.workspace, 'notes.txt'), 'mine') } return { text: JSON.stringify(READY) } } }); const ads = await submit(ad, 'k'); const adr = await run(ad, ads)
    assert.deepEqual([adr.ok, adr.error.code, adr.error.details.paths], [false, 'DESTINATION_CHANGED', ['notes.txt']]); assert.equal(read(ad.d.workspace, 'notes.txt'), 'mine'); await ad.core.dispose()
    // an in-process failure while publishing is rolled back to the exact baseline; the task stays runnable; a second failure ends the attempts
    let armed = true; let hits = 0
    const f = boot(scratch, 'publish-fail', { faultPoint: (name) => { if (armed && name === 'parallel:publish-op-last') { hits += 1; throw new Error('disk full') } } }); const fs3 = await submit(f, 'k'); const fr = await run(f, fs3)
    assert.deepEqual([fr.ok, fr.error.code, fr.error.details.rollback, fr.error.details.applied], [false, 'PUBLISH_FAILED', 'complete', 2], JSON.stringify(fr.error)); untouched(f); assert.equal((await status(f.api, fs3.taskId)).status, 'running', 'a rolled-back publish is not an uncertain effect')
    const fr2 = await rerun(f, fs3.taskId); assert.equal(fr2.error.code, 'PUBLISH_FAILED'); untouched(f); const fr3 = await rerun(f, fs3.taskId); assert.deepEqual([fr3.ok, fr3.error.code, fr3.error.details.attempts], [false, 'PUBLISH_FAILED', 2], 'publishing is attempted at most twice'); assert.equal(hits, 2); armed = false
    assert.equal(f.state.starts.length, 3, 'no worker re-ran for any publish attempt'); await f.core.dispose()
    pass('publish is guarded: a workspace the user changed (edited or added a file) is never overwritten and is refused before any work on a later run, the integrated results are kept so a reverted workspace publishes without re-running a worker, and an in-process publish failure rolls back to the exact baseline within a bounded number of attempts')
  }
}

main().then(() => { console.log('NexusNovaParallel: ' + passed + ' assertion groups passed.'); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } }, (error) => { console.error(error); process.exitCode = 1 })

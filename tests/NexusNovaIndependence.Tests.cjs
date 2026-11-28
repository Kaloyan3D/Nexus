'use strict'

/**
 * Nexus Nova is independent of Engineering Mode v1/v2.
 *
 * Deterministic half (the real-host half is NexusNovaIndependence.RealHost.Tests.mjs): the worker target is Nova configuration only; the adapter admits and
 * re-checks exactly that target; a task keeps the role targets its strategy decision recorded, a repair inherits them, and nothing is ever substituted; the
 * Nova preset and its closure contain no Engineering plane; the UI treats Nova sessions as Nova. No network, no credential, no model.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')

const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H } = A
const { SimulatedCrash } = require('../config/nexus/task-store.cjs')
const { createNovaSimple, NOVA_WORKER_PRESET } = require('../config/nexus/nova-simple.cjs')
const { loadModelRoles, WORKER_DEFAULTS } = require('../config/nexus/model-roles.cjs')
const { createFakeCtx } = require('./lib/FakeDshAgent.cjs')
const status = require('../ui/nexus-controller/lib/status.cjs')

const ROOT = path.resolve(__dirname, '..')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-indep-'))
const runtimeRoot = process.env.NEXUS_RUNTIME_ROOT || path.join(os.homedir(), '.local', 'share', 'nexus')
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const PR = H.principals.ipc
let n = 0
const boot = (hooks = {}) => A.boot(scratch, 'i' + (++n), hooks)
const clone = (v) => JSON.parse(JSON.stringify(v))
/** A changed Nova configuration: another worker effort and another (eligible) reviewer. */
function changedDoc() {
  const doc = clone(A.DOC)
  doc.roleRouting.primaryWorker.reasoningEffort = 'high'; doc.roleRouting.secondaryWorker.reasoningEffort = 'high'
  doc.roleRouting.reviewer = { provider: 'opencode-go', model: 'qwen3.8-max' }
  return doc
}
const submit = (b, key) => H.must(b.api, 'novaSubmit', PR, { idempotencyKey: key, workspace: b.d.workspace, prompt: A.FIX_PROMPT })
const run = (b, taskId, revision) => b.api.novaRun(PR, { taskId, expectedRevision: revision })
const journal = (b, taskId) => b.core.nova.parts().store.getTask({ kind: 'internal' }, taskId)
const decisionOf = (b, taskId) => journal(b, taskId).evidence.find((e) => e.trusted && e.kind === 'strategy-decision').payload
const sessionIntents = (b, taskId) => journal(b, taskId).effects.filter((e) => e.kind === 'agent-session')
const revisionOf = async (b, taskId) => (await H.must(b.api, 'getStatus', PR, { taskId })).revision
const reviews = (b) => A.calls(b.state, 'review').map((c) => c.model)
const resetAdd = (b) => fs.writeFileSync(path.join(b.d.workspace, 'add.js'), H.BAD)

async function main() {
  // ───────────── 1. the worker target is Nova configuration, validated against what the model was verified for ─────────────
  {
    const roles = loadModelRoles(A.DOC, { strategy: 'parallel' })
    assert.deepEqual(roles.route('primaryWorker'), { role: 'primaryWorker', provider: 'opencode-go', model: 'muse-spark-1.3-contributor', reasoningEffort: 'medium', maxOutputTokens: 32768 })
    assert.deepEqual(Object.keys(roles.route('reviewer')).sort(), ['model', 'provider', 'role'], 'non-worker routes are unchanged')
    const problem = (mutate) => { const doc = clone(A.DOC); mutate(doc); return loadModelRoles(doc, { strategy: 'simple' }).problems.join(' | ') }
    assert.match(problem((d) => { d.roleRouting.primaryWorker.reasoningEffort = 'max' }), /no verified reasoning effort `max`/)
    assert.match(problem((d) => { d.models[0].reasoning.levels = ['low', 'high']; delete d.roleRouting.primaryWorker.reasoningEffort }), /needs an explicit reasoningEffort/)
    assert.match(problem((d) => { d.roleRouting.primaryWorker.maxOutputTokens = 131073 }), /within the verified model limit/)
    const plain = clone(A.DOC); plain.models[0].reasoning = { configurable: false, levels: [] }; delete plain.roleRouting.primaryWorker.reasoningEffort; delete plain.roleRouting.secondaryWorker.reasoningEffort; delete plain.roleRouting.primaryWorker.maxOutputTokens
    assert.equal(loadModelRoles(plain, { strategy: 'simple' }).route('primaryWorker').reasoningEffort, null, 'a model without configurable reasoning is sent no effort')
    assert.equal(WORKER_DEFAULTS.reasoningEffort, 'medium')
    // another tool-capable model is a configuration change: registry entry + role routing, no preset, profile or strategy code
    const other = clone(A.DOC)
    other.models.push({ provider: 'opencode-go', model: 'fixture-tool-model', roles: ['primaryWorker', 'secondaryWorker'], capabilities: ['tool-calling', 'reasoning'], limits: { contextTokens: 200000, maxOutputTokens: 16000 }, reasoning: { configurable: true, levels: ['low', 'high'] }, pricing: null, availability: { status: 'verified', verifiedAt: '2026-11-26', evidence: 'TEST FIXTURE ONLY' } })
    other.roleRouting.primaryWorker = { provider: 'opencode-go', model: 'fixture-tool-model', reasoningEffort: 'high' }
    const routed = loadModelRoles(other, { strategy: 'simple' })
    assert.equal(routed.ok, true, routed.problems.join('; '))
    assert.deepEqual(routed.route('primaryWorker'), { role: 'primaryWorker', provider: 'opencode-go', model: 'fixture-tool-model', reasoningEffort: 'high', maxOutputTokens: 16000 })
    // eligibility is not weakened: the same model without verified tool calling cannot be a worker
    other.models[other.models.length - 1].capabilities = ['reasoning']
    assert.match(loadModelRoles(other, { strategy: 'simple' }).problems.join(' '), /no verified tool-calling capability/)
    pass('worker model, effort and output cap come from Nova configuration, only values the model was verified for are accepted, another verified tool-capable model needs configuration only, and tool-calling verification is still required')
  }

  // ───────────── 2. the adapter publishes the target, admits only it, and checks it again at the transport ─────────────
  {
    const b = boot({})
    const s = await submit(b, 'k')
    const ran = await run(b, s.taskId, s.revision); assert.equal(ran.ok, true, JSON.stringify(ran.error))
    const intent = sessionIntents(b, s.taskId)[0]
    assert.equal(intent.params.preset, NOVA_WORKER_PRESET)
    assert.deepEqual(intent.params.target, { provider: 'opencode-go', model: 'muse-spark-1.3-contributor', reasoningEffort: 'medium', maxOutputTokens: 32768 }, 'the authorized target is durable before the session exists')
    // a request with another effort is refused before the provider is contacted
    const c = boot({ simpleSteps: () => [{ effort: 'xhigh', tools: [] }] })
    const t = await submit(c, 'k'); const refused = await run(c, t.taskId, t.revision)
    assert.equal(refused.ok, false); assert.equal(c.simple.metrics().requestsAdmitted, 0); assert.equal(c.simple.metrics().lastRefusal.code, 'ROUTE_NOT_AUTHORIZED'); assert.match(c.simple.metrics().lastRefusal.message, /reasoning effort/)

    const ctx = createFakeCtx()
    const adapter = createNovaSimple({ foundation: { ensure: () => b.core.nova.ensure() }, route: { provider: 'p', model: 'm', reasoningEffort: 'low', maxOutputTokens: 100 } })
    adapter.attach(ctx)
    assert.equal(await ctx.waterfall('nova/worker-target', 'unbound-session', () => null), null, 'only the adapter that bound a session answers for it')
    // the task that already ran is routed (it has budget scopes) and its own session is unbound again
    adapter.bindSession({ sessionId: 'bound-1', taskId: s.taskId, agentId: 'engineer-1', workspaceRoot: fs.realpathSync(b.d.workspace) })
    assert.deepEqual({ ...(await ctx.waterfall('nova/worker-target', 'bound-1', () => null)) }, { provider: 'p', model: 'm', reasoningEffort: 'low', maxOutputTokens: 100 })
    const send = (request) => ctx.waterfall('llm/stream', request, () => 'sent')
    const exact = { sessionId: 'bound-1', provider: 'p', model: 'm', reasoningEffort: 'low', maxTokens: 100 }
    assert.equal(await send(exact), 'sent')
    for (const wrong of [{ provider: 'q' }, { model: 'other' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: undefined }, { maxTokens: 101 }, { maxTokens: undefined }]) await assert.rejects(send({ ...exact, ...wrong }), /ROUTE_NOT_AUTHORIZED/, JSON.stringify(wrong))
    // a target that names no effort must leave WITHOUT one: a provider default filled in by DSH is not the Controller's choice
    const bare = createNovaSimple({ foundation: { ensure: () => b.core.nova.ensure() }, route: { provider: 'p', model: 'm' } }); const bareCtx = createFakeCtx(); bare.attach(bareCtx)
    bare.bindSession({ sessionId: 'bare-1', taskId: s.taskId, agentId: 'engineer-1', workspaceRoot: fs.realpathSync(b.d.workspace) })
    assert.equal(await bareCtx.waterfall('llm/stream', { sessionId: 'bare-1', provider: 'p', model: 'm' }, () => 'sent'), 'sent')
    await assert.rejects(bareCtx.waterfall('llm/stream', { sessionId: 'bare-1', provider: 'p', model: 'm', reasoningEffort: 'xhigh' }, () => 'sent'), /ROUTE_NOT_AUTHORIZED/)
    // DSH's auxiliary calls choose their own effort and cap, but only ever on the authorized provider and model
    // an auxiliary reply is metered as it streams, so the transport stand-in is a stream here
    let dispatched = 0
    const auxiliary = async (request) => { const chunks = []; for await (const chunk of await ctx.waterfall('llm/stream', request, () => { dispatched += 1; return (async function* () { yield 'sent' })() })) chunks.push(chunk); return chunks }
    for (const purpose of ['session-title', 'compaction']) {
      for (const wrong of [{ provider: 'q' }, { model: 'other' }]) await assert.rejects(auxiliary({ ...exact, purpose, ...wrong }), /ROUTE_NOT_AUTHORIZED/, purpose + ' ' + JSON.stringify(wrong))
    }
    assert.equal(dispatched, 0)
    assert.deepEqual(await auxiliary({ ...exact, purpose: 'session-title', reasoningEffort: 'minimal', maxTokens: 4096 }), ['sent'], 'a title on the worker route')
    // a compaction is an admitted model call: the right route is not enough, and N02 has no eligible model 'm' here, so nothing is sent
    await assert.rejects(auxiliary({ ...exact, purpose: 'compaction', reasoningEffort: 'minimal', maxTokens: 4096 }), (e) => e.code === 'ADMISSION_REFUSED' && /model-unknown/.test(e.message))
    assert.equal(dispatched, 1)
    assert.equal(await send({ ...exact, sessionId: 'someone-else', model: 'other' }), 'sent', 'other sessions are untouched')
    pass('the adapter is the only source of a bound session\'s target: recorded durably before the session, admission refuses another effort before provider contact, and the transport check refuses any other provider, model or effort')
  }

  // ───────────── 3. a task keeps its role targets; a repair inherits them; a new task takes the new configuration ─────────────
  {
    const first = boot({ generation: 'gen-1' })
    const a = await submit(first, 'a'); const ranA = await run(first, a.taskId, a.revision); assert.equal(ranA.ok, true, JSON.stringify(ranA.error))
    const pins = decisionOf(first, a.taskId).rolePins
    assert.deepEqual(Object.keys(pins).sort(), ['classifier', 'orchestrator', 'primaryWorker', 'reviewer', 'secondaryWorker'], 'the decision records every role, so a follow-up of any strategy is pinned')
    assert.equal(pins.primaryWorker.reasoningEffort, 'medium'); assert.equal(pins.reviewer.model, 'kimi-k3')
    await first.core.dispose()

    const second = boot({ dirs: first.d, generation: 'gen-2', doc: changedDoc() })
    // the review of task A runs AFTER the configuration changed: it uses the reviewer A was routed with
    const verified = await second.api.novaVerify(PR, { taskId: a.taskId, expectedRevision: await revisionOf(second, a.taskId), checks: ['unit'] })
    assert.equal(verified.ok, true, JSON.stringify(verified.error)); assert.deepEqual(reviews(second), ['kimi-k3'])
    assert.equal((await second.api.novaComplete(PR, { taskId: a.taskId, expectedRevision: await revisionOf(second, a.taskId) })).ok, true)

    resetAdd(second)
    const repair = await submit(second, 'repair')
    const inherited = second.core.nova.inheritRolePins(repair.taskId, a.taskId)
    assert.equal(inherited.ok, true, JSON.stringify(inherited)); assert.equal(inherited.data.inherited, true)
    const ranRepair = await run(second, repair.taskId, inherited.data.revision); assert.equal(ranRepair.ok, true, JSON.stringify(ranRepair.error))
    assert.deepEqual(decisionOf(second, repair.taskId).rolePins, pins); assert.equal(decisionOf(second, repair.taskId).rolePinsFrom, a.taskId)
    assert.equal(sessionIntents(second, repair.taskId)[0].params.target.reasoningEffort, 'medium', 'the repair worker keeps the origin effort')
    assert.equal((await second.api.novaVerify(PR, { taskId: repair.taskId, expectedRevision: await revisionOf(second, repair.taskId), checks: ['unit'] })).ok, true)
    assert.deepEqual(reviews(second), ['kimi-k3', 'kimi-k3'], 'the repair is reviewed by the origin reviewer')
    assert.equal(second.core.nova.inheritRolePins(repair.taskId, a.taskId).code, 'PIN_TOO_LATE')
    assert.equal((await second.api.novaComplete(PR, { taskId: repair.taskId, expectedRevision: await revisionOf(second, repair.taskId) })).ok, true)

    resetAdd(second)
    const fresh = await submit(second, 'fresh'); const ranFresh = await run(second, fresh.taskId, fresh.revision); assert.equal(ranFresh.ok, true, JSON.stringify(ranFresh.error))
    assert.equal(sessionIntents(second, fresh.taskId)[0].params.target.reasoningEffort, 'high'); assert.equal(decisionOf(second, fresh.taskId).rolePins.reviewer.model, 'qwen3.8-max')
    pass('role pins: a configuration change never moves a routed task\'s later review, a repair inherits the origin task\'s models, effort and reviewer, and a new task takes the new configuration')
  }

  // ───────────── 4. a pinned model that is no longer eligible stops the follow-up; nothing is substituted ─────────────
  {
    const first = boot({ generation: 'gen-1' })
    const a = await submit(first, 'a'); assert.equal((await run(first, a.taskId, a.revision)).ok, true)
    await first.core.dispose()
    const withdrawn = changedDoc(); withdrawn.models.find((m) => m.model === 'kimi-k3').availability = { status: 'unavailable', verifiedAt: '2026-11-26', evidence: 'TEST FIXTURE ONLY' }
    const second = boot({ dirs: first.d, generation: 'gen-2', doc: withdrawn })
    resetAdd(second)
    const repair = await submit(second, 'repair')
    const inherited = second.core.nova.inheritRolePins(repair.taskId, a.taskId); assert.equal(inherited.ok, true, JSON.stringify(inherited))
    const refused = await run(second, repair.taskId, inherited.data.revision)
    assert.equal(refused.ok, false); assert.match(JSON.stringify(refused.error), /PINNED_ROUTE_NOT_ELIGIBLE/)
    assert.equal(sessionIntents(second, repair.taskId).length, 0, 'no session, no model request, no substitute model')
    assert.equal(second.state.starts.length, 0)
    pass('a follow-up whose pinned reviewer is no longer eligible is refused before any session, and no other model is substituted')
  }

  // ───────────── 5. restart between routing and execution; and decisions recorded before role pins existed ─────────────
  {
    let armed = true
    const first = boot({ generation: 'gen-1', faultPoint: (name) => { if (armed && name === 'router:after-allocation') throw new SimulatedCrash(name) } })
    const s = await submit(first, 'k'); await assert.rejects(run(first, s.taskId, s.revision), SimulatedCrash); armed = false
    const second = boot({ dirs: first.d, generation: 'gen-2', doc: changedDoc() })
    const resumed = await run(second, s.taskId, await revisionOf(second, s.taskId)); assert.equal(resumed.ok, true, JSON.stringify(resumed.error))
    assert.equal(sessionIntents(second, s.taskId)[0].params.target.reasoningEffort, 'medium', 'routed before the restart: the recorded pins win over the new configuration')

    const noPins = (router) => ({ ...router, decisionOf: (view) => { const d = router.decisionOf(view); if (!d) return d; const { rolePins, ...old } = d; return old } })
    const old = boot({ generation: 'gen-1', routerWrap: noPins })
    const t = await submit(old, 'k'); assert.equal((await run(old, t.taskId, t.revision)).ok, true)
    await old.core.dispose()
    const same = boot({ dirs: old.d, generation: 'gen-2', routerWrap: noPins, doc: changedDoc() })
    const moved = await same.api.novaVerify(PR, { taskId: t.taskId, expectedRevision: await revisionOf(same, t.taskId), checks: ['unit'] })
    assert.equal(moved.ok, false); assert.match(JSON.stringify(moved.error), /pinned-route-changed/); assert.deepEqual(reviews(same), [], 'a pre-pin decision is never silently moved to another reviewer')
    await same.core.dispose()
    const back = boot({ dirs: old.d, generation: 'gen-3', routerWrap: noPins })
    assert.equal((await back.api.novaVerify(PR, { taskId: t.taskId, expectedRevision: await revisionOf(back, t.taskId), checks: ['unit'] })).ok, true)
    assert.deepEqual(reviews(back), ['kimi-k3'])
    pass('compatibility: a restart keeps the recorded pins; a decision from before role pins keeps its recorded routes (a changed route is refused, never substituted) and verifies once the configuration names it again')
  }

  // ───────────── 6. the Nova preset and its closure contain nothing of the Engineering planes; Engineering planes are byte-identical ─────────────
  {
    const install = path.join(scratch, 'patch'); fs.mkdirSync(path.join(install, 'config'), { recursive: true }); fs.mkdirSync(path.join(install, 'data'))
    fs.symlinkSync(path.join(runtimeRoot, 'app'), path.join(install, 'app'))
    for (const f of ['home.cordis.patch.yml', 'settings.yaml', 'delegation-block.yml', 'preset.yml', 'preset-muse.yml', 'preset-nova.yml']) fs.copyFileSync(path.join(ROOT, 'config', f), path.join(install, 'config', f))
    const builder = require('../scripts/Build-NexusHomePatch.cjs')
    const output = builder.build(install, { check: true }).output
    const block = (text, id) => { const from = text.indexOf('    - id: preset-' + id + '\n'); assert.ok(from >= 0, id); const rest = text.slice(from + 10); const next = /\n    - id: preset-|\n# ---- END NEXUS GENERATED/.exec(rest); return text.slice(from, from + 10 + (next ? next.index : rest.length)) }
    const nova = block(output, NOVA_WORKER_PRESET)
    assert.match(nova, /Nova-WorkerPlane\.cjs/)
    for (const forbidden of [/AihController/, /Engineering-Isolation/, /DeepSeek-Isolation/, /Muse-/, /aih-muse/, /dsh-tool-subagent/, /dsh-tool-workflow/, /deepseek_/, /muse_update_reasoning_state/, /AIH_PERSONA_MUSE|AIH_PERSONA_DEEPSEEK/]) assert.doesNotMatch(nova, forbidden, String(forbidden))
    assert.deepEqual([...builder.DEFAULT_PLANES].sort(), ['aih-engineering', 'aih-muse'], 'Nova is never the saved default of new sessions')
    // the three Engineering planes generate exactly as before this change
    const before = path.join(scratch, 'Build-NexusHomePatch.before.cjs')
    fs.writeFileSync(before, execFileSync('git', ['-C', ROOT, 'show', '4c3064bb:scripts/Build-NexusHomePatch.cjs'], { encoding: 'utf8' }))
    // that older builder also declared the since-removed DeepSeek Only plane, so it gets that plane's metadata file back
    fs.writeFileSync(path.join(install, 'config', 'preset-deepseek.yml'), execFileSync('git', ['-C', ROOT, 'show', '4c3064bb:config/preset-deepseek.yml'], { encoding: 'utf8' }))
    const previous = require(before).build(install, { check: true }).output
    for (const id of ['aih-engineering', 'aih-muse']) assert.equal(block(output, id).trimEnd(), block(previous, id).trimEnd(), id + ' is unchanged')

    const closure = require('../scripts/MusePresetDependencyClosure.cjs').closure(ROOT, { profile: 'nova', requireTracked: false })
    assert.deepEqual(closure.filter((f) => /AihController|-Isolation|Muse-Reasoning|ContextComp|^Routing|delegation|nexus\//.test(f)), [], 'no Engineering controller, isolation, governor or context module: ' + closure.join(', '))
    assert.ok(closure.includes('Controller-RequestBoundary.cjs'), 'the one shared request boundary is reused')
    for (const file of ['nova-foundation.cjs', 'nova-simple.cjs', 'nova-complex.cjs', 'nova-parallel.cjs', 'nova-lifecycle.cjs', 'nova-orchestrator.cjs', 'strategy-router.cjs']) {
      const code = fs.readFileSync(path.join(ROOT, 'config', 'nexus', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      assert.doesNotMatch(code, /aih-muse|aih-engineering|aih-deepseek|engineering-profile|Route\.ps1|Routing\.ps1|require\([^)]*(AihController|Isolation|Muse-)/, file)
    }
    pass('the Nova preset mounts one boundary plugin and no Engineering controller, isolation, governor, delegation or persona; the three Engineering presets are byte-identical to before; no Nova driver names an Engineering preset, profile or router')
  }

  // ───────────── 7. the UI treats Nova sessions as Nova: no Engineering Profile, no Engineering pills ─────────────
  {
    const dataRoot = path.join(scratch, 'ui-data'); fs.mkdirSync(path.join(dataRoot, 'nexus', 'nova', 'conversations'), { recursive: true })
    const binding = (id, body) => fs.writeFileSync(path.join(dataRoot, 'nexus', 'nova', 'conversations', id + '.json'), body)
    binding('conv-1', JSON.stringify({ nova: true })); binding('conv-off', JSON.stringify({ nova: false })); binding('conv-bad', '{broken')
    const read = (f) => fs.readFileSync(f, 'utf8')
    const worker = 'nova_' + 'a'.repeat(32)
    assert.deepEqual(status.novaSessionOf(dataRoot, worker, null, read), { kind: 'worker' })
    assert.deepEqual(status.novaSessionOf(dataRoot, 'conv-1', 'aih-engineering', read), { kind: 'conversation' }, 'a conversation bound before the Nova preset existed is still Nova')
    assert.deepEqual(status.novaSessionOf(dataRoot, 'conv-bad', 'aih-muse', read), { kind: 'conversation' }, 'an unreadable binding never shows Engineering controls')
    assert.equal(status.novaSessionOf(dataRoot, 'conv-off', 'aih-engineering', read), null); assert.equal(status.novaSessionOf(dataRoot, 'ordinary', 'aih-muse', read), null)
    assert.deepEqual(status.novaSessionOf(dataRoot, 'x', NOVA_WORKER_PRESET, read), { kind: 'session' })
    fs.writeFileSync(path.join(dataRoot, 'nexus-settings.yaml'), 'engineering-profile: glm-codex\n')
    const snapshot = await status.buildControllerSnapshot({ dataRoot, sessionId: 'conv-1', settingsPath: path.join(dataRoot, 'nexus-settings.yaml'), statePath: path.join(dataRoot, 'aih-state.json'), profilesPath: path.join(ROOT, 'config', 'engineering-profiles.json'), policyPath: path.join(ROOT, 'config', 'routing-policy.json'), registryPath: path.join(ROOT, 'config', 'model-registry.json') })
    assert.equal(snapshot.composer.mode, 'nova'); assert.equal(snapshot.composer.preferredEngineer, null)

    const requireFromApp = createRequire(path.join(runtimeRoot, 'app', 'package.json'))
    const load = (file) => { let exported = null; const modules = { react: requireFromApp('react'), 'react/jsx-runtime': requireFromApp('react/jsx-runtime') }; const sandbox = { console, URL, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, window: { location: { href: 'http://127.0.0.1/' }, history: { state: null, replaceState() {} }, localStorage: { getItem: () => null, setItem() {} }, setInterval: () => 1, clearInterval() {}, __ModuleLoader__: { load(def) { exported = def.factory((name) => { if (!modules[name]) throw new Error('unexpected require: ' + name); return modules[name] }) } } }, document: { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } } }; vm.createContext(sandbox); vm.runInContext(read(path.join(ROOT, file)), sandbox); return exported }
    const ui = load('ui/nexus-controller/lib/client.js')
    const mode = (...args) => ui.composerModeOfSession(...args).mode
    assert.equal(mode(null, null, null, worker), 'nova', 'a worker session is Nova before any snapshot arrives')
    assert.equal(mode({ agentPreset: 'aih-engineering' }, { composer: { mode: 'nova' } }, null, 'conv-1'), 'nova', 'the host verdict outranks an Engineering preset')
    assert.equal(mode({ agentPreset: NOVA_WORKER_PRESET }, null, null, 'x'), 'nova'); assert.equal(mode(null, null, '__nexus-nova', undefined), 'nova', 'the staged Nova choice on a blank session')
    assert.equal(mode({ agentPreset: 'aih-muse' }, null, '__nexus-nova', 'ordinary'), 'engineering', 'an existing Engineering session keeps its controls')
    assert.equal(ui.executorChipContent({ composer: { mode: 'nova' }, execution: { model: 'x' } }, null, 'nova', { provider: 'a', model: 'b' }), null, 'no Engineering executor pill in a Nova session')
    pass('UI: Nova conversations (old and new), Nova worker and repair sessions and the staged Nova choice show no Engineering Profile or executor pill; ordinary Engineering sessions are unchanged')
  }

  console.log('NexusNovaIndependence: ' + passed + ' assertion groups passed.')
}

main().then(() => { fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

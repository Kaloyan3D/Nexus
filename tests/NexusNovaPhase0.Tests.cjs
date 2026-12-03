'use strict'
/**
 * Nova Phase 0 (independent of Nexus Continuum): the worker preset offers no tool Nova always refuses; worker usage counts every input class
 * the provider processed; DSH's compaction calls are admitted and budgeted; every model request leaves a usage record.
 * Real pinned DSH agent loop, token meter and compaction engine inside a real Nova task; the model is a scripted adapter. No provider.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const H = require('./lib/NovaControllerHarness.cjs')
const B = require('../config/nexus/budget.cjs')
const { createNovaSimple, toolVerdict } = require('../config/nexus/nova-simple.cjs')
const patch = require('../scripts/Build-NexusHomePatch.cjs')
const { createDshModelTransport } = require('../config/nexus/dsh-model-transport.cjs')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
const appRequire = createRequire(path.join(ROOT || path.join(os.homedir(), '.local/share/nexus'), 'app/package.json'))
const INTERNAL = { kind: 'internal' }
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase0-'))

// the 16 tools the review measured as offered to a worker and always refused
const REFUSED = ['ask_user_question', 'create_goal', 'get_goal', 'job_kill', 'job_list', 'job_output', 'plugin_manager', 'present', 'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view', 'skill', 'update_goal', 'web_fetch', 'web_search']

async function dshWorld(usageFor, compaction) {
  const { Context } = appRequire('@deepseek-ai/cordis')
  const llm = appRequire('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  await ctx.plugin(llm.default); await ctx.plugin(appRequire('@deepseek-ai/dsh-session').default); await ctx.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-system-prompt').default, { persona: 'phase0 worker' }); await ctx.plugin(appRequire('@deepseek-ai/dsh-tools').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-tool-executor-native')); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-token-meter').default); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  const sent = []
  class Scripted extends llm.LlmAdapter {
    providerRetryPolicy() { return llm.resolveRetryPolicy({ mode: 'normal', maxRetries: 0, retryableCodes: ['NONE'] }, 'phase0') }
    resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100000 } }) }
    async *stream(options) {
      sent.push({ purpose: options.purpose || null, sessionId: options.sessionId })
      const plan = usageFor(options, sent.filter((s) => s.purpose === (options.purpose || null)).length)
      if (plan.fail) { yield { type: 'finish', reason: { kind: 'error', failure: plan.fail } }; return }
      if (plan.reply === 'tool-call') {
        // the shape seen on a real provider: a one-line preamble as text, then a tool call; or the same ending 'stop'
        yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Auditing every module now.' } }
        yield { type: 'block-start', index: 1, blockType: 'tool-call' }; yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_summary', name: 'glob', arguments: '{"pattern":"**/*"}' } }
        if (plan.usage) yield { type: 'usage', usage: plan.usage }
        yield { type: 'finish', reason: { kind: plan.finish || 'tool-calls' } }; return
      }
      const text = options.purpose ? 'SUMMARY OF EARLIER WORK' : 'answer ' + 'x'.repeat(1500)
      yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      if (plan.usage) yield { type: 'usage', usage: plan.usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['p'], new Scripted())
  const executed = []
  ctx.tools.register(appRequire('@deepseek-ai/dsh-tools').defineTool({ name: 'glob', description: 'spy', parameters: { pattern: { type: 'string', description: 'p' } }, output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] }, execute: async (args) => { executed.push(args); return 'ran' } }))
  const { BasicCompactionEngine } = appRequire('@deepseek-ai/dsh-compaction-basic')
  // the Nova preset bounds the summary request (checked above); the scripted model's own limit here is 4,096
  const engine = new BasicCompactionEngine(ctx, { auto: false, ...(compaction || { maxTokens: 4096 }) })
  return { ctx, llm, engine, sent, executed }
}

/** A real Nova task; `inside` runs while the task is executing, with a real DSH worker session bound to it. */
async function inExecutingTask(label, { budget, usageFor, compaction }, inside) {
  const state = { calls: [] }; const d = H.dirs(scratch, label); const logs = []; const out = {}
  let core = null; let taskId = null
  const executor = async ({ workspaceRoot }) => {
    const world = await dshWorld(usageFor, compaction)
    const parts = core.nova.ensure().data
    const simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: { provider: 'p', model: 'eng' }, log: (e) => logs.push(e), perRequestInputTokens: 24000, perRequestOutputTokens: 4096 })
    const detach = simple.attach(world.ctx)
    try {
      const view = () => parts.store.getTask(INTERNAL, taskId)
      const owner = view().budgets.find((b) => b.ownerAgentId && b.parentBudgetId) || view().budgets[0]
      const sessionId = 'nova_' + crypto.randomBytes(16).toString('hex')
      const agent = await world.ctx.agentLoop.create(sessionId, { provider: 'p', model: 'eng', maxTokens: 4096 })
      simple.bindSession({ sessionId, taskId, agentId: owner.ownerAgentId, route: { provider: 'p', model: 'eng', maxOutputTokens: 4096 } })
      const steps = () => world.sent.filter((s) => !s.purpose).length
      const turn = async (text) => { const before = steps(); await oneTurn(text); assert.equal(steps(), before + 1, 'the turn never reached the model: ' + JSON.stringify(simple.metrics())) }
      const oneTurn = (text) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('turn timed out')), 20000)
        const off = world.ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); resolve() } })
        agent.followup(world.llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      })
      // Nova records a failing executor as a failed task, so what fails in here is kept and rethrown outside
      try { await inside({ world, simple, agent, turn, view, logs, taskId, agentId: owner.ownerAgentId, foundation: { ensure: () => core.nova.ensure() } }); out.completed = true } catch (error) { out.error = error; throw error }
    } finally { detach(); await world.ctx.fiber.dispose().catch(() => {}) }
    fs.writeFileSync(path.join(workspaceRoot, 'add.js'), H.GOOD)
    return { summary: 'done' }
  }
  core = H.bootCore(d, state, { executor })
  try {
    const submitted = await H.submitTask(core.tasks, H.principals.gui, d, 'phase0-' + label, 'write add', budget || { engineerRequests: 8, engineerTokens: 200000 })
    taskId = submitted.taskId
    const run = await core.tasks.novaRun(H.principals.gui, { taskId, expectedRevision: submitted.revision })
    if (out.error) throw out.error
    assert.ok(out.completed, label + ': the checks inside the task never ran to completion: ' + JSON.stringify(run).slice(0, 400))
  } finally { await core.dispose() }
}

// the harness's executor takes one permit of its own; the worker adapter's calls are the ones with a logical operation
const modelEffects = (view) => view.effects.filter((e) => e.kind === 'model-permit' && e.params.logicalOp !== null)
const settled = (e) => e.outcome && e.outcome.result && e.outcome.result.usage && e.outcome.result.usage.tokens
const FULL = { inputTokens: 400, cacheReadTokens: 5000, cacheWriteTokens: 300, outputTokens: 50, reasoningTokens: 10 }

async function main() {
  // ── 1. the worker preset offers nothing Nova always refuses, and keeps every tool Nova allows ──
  {
    const binding = { workspaceRoot: scratch }
    for (const name of REFUSED) assert.match(String(toolVerdict(binding, name, {}, [], true)), /^tool-not-available/, name + ' is refused by the current gate')
    const rows = patch.NOVA_OMITTED_ROWS
    assert.deepEqual([...rows].sort(), ['present', 'tool-ask-user', 'tool-goal', 'tool-jobs', 'tool-plugin-manager', 'tool-plugin-market', 'tool-schedule', 'tool-skill', 'tool-web'])
    if (ROOT) {
      // an installation made of the pinned DSH app and THIS checkout's configuration, never the installed copy of it
      const install = path.join(scratch, 'install'); fs.mkdirSync(path.join(install, 'config'), { recursive: true }); fs.mkdirSync(path.join(install, 'data'))
      fs.symlinkSync(path.join(ROOT, 'app'), path.join(install, 'app'))
      for (const f of ['home.cordis.patch.yml', 'settings.yaml', 'delegation-block.yml', 'preset.yml', 'preset-muse.yml', 'preset-nova.yml']) fs.copyFileSync(path.join(__dirname, '..', 'config', f), path.join(install, 'config', f))
      const composed = patch.build(install, { check: true }).output
      const preset = (id) => { const at = composed.indexOf('    - id: preset-' + id + '\n'); const next = composed.indexOf('\n    - id: preset-', at + 10); return composed.slice(at, next < 0 ? composed.indexOf(patch.END, at) : next) }
      const ids = (text) => [...text.matchAll(/^\s+- id: (\S+)$/gm)].map((m) => m[1])
      const nova = ids(preset('aih-nova-worker')); const engineering = ids(preset('aih-engineering'))
      for (const row of rows) { assert.ok(!nova.includes(row), 'nova keeps ' + row); assert.ok(engineering.includes(row), 'the Engineering preset is unchanged: ' + row) }
      assert.match(preset('aih-nova-worker'), /\n( +)- id: compaction-basic\n\1  name: '@deepseek-ai\/dsh-compaction-basic'\n\1  config:\n\1    maxTokens: 8192\n/, 'Nova bounds the summary request')
      assert.doesNotMatch(preset('aih-engineering'), /maxTokens: 8192/, 'the Engineering preset keeps DSH defaults')
      assert.match(preset('aih-nova-worker'), /\n( +)- id: tool-bash\n\1  name: '@deepseek-ai\/dsh-tool-bash'\n(\1  disabled: .*\n)?\1  config:\n\1    enableRunInBackground: false\n/, 'a Nova shell never offers a background job nobody can serve')
      assert.doesNotMatch(preset('aih-engineering'), /enableRunInBackground/)
      for (const row of ['tool-bash', 'tool-fs', 'tool-fs-search', 'tool-todo', 'compaction-basic', 'tool-result-pruner', 'plan-mode', 'agent-instructions', 'skill-filesystem', 'aih-nova-worker']) assert.ok(nova.includes(row), 'nova lost ' + row)
    } else console.log('SKIP: composition check needs NEXUS_RUNTIME_ROOT')
    pass('the Nova preset omits exactly the rows behind the 16 always-refused tools; Engineering keeps them; every allowed capability stays')
  }

  // ── 2. one usage conversion: every input class, unknown stays unknown ──
  {
    assert.deepEqual(B.usageFromDsh(FULL).tokens, { input: 5700, output: 50, source: 'provider', detail: { uncachedInput: 400, cacheRead: 5000, cacheWrite: 300, reasoning: 10 } })
    assert.deepEqual(B.usageFromDsh({ inputTokens: 900, outputTokens: 5 }).tokens, { input: 900, output: 5, source: 'provider', detail: { uncachedInput: 900, cacheRead: null, cacheWrite: null, reasoning: null } })
    assert.equal(B.usageFromDsh({ outputTokens: 5 }), undefined); assert.equal(B.usageFromDsh(undefined), undefined)
    const kept = B.normalizeUsage(B.usageFromDsh(FULL)); assert.deepEqual([kept.tokens.input, kept.tokens.total, kept.tokens.detail.cacheRead, kept.issues], [5700, 5750, 5000, []])
    const bad = B.normalizeUsage({ tokens: { input: 10, output: 1, source: 'provider', detail: { uncachedInput: 1, cacheRead: 2, cacheWrite: null, reasoning: null } }, cost: { source: 'unknown' } })
    assert.deepEqual([bad.tokens.input, bad.tokens.detail, bad.issues], [10, undefined, ['tokens-detail-inconsistent']], 'a breakdown that does not add up is not kept')
    pass('cache reads and writes count as input; the breakdown is kept only when it adds up; a class the provider did not report stays null')
  }

  // ── controller calls (planning, review, classification) leave the same record, and an unsent request leaves none ──
  {
    const records = []
    const transport = (chunks, thrown) => createDshModelTransport({ log: (e) => records.push(e), llm: () => ({ stream: () => (async function* () { if (thrown) throw thrown; yield* chunks })() }) })
    const call = (t) => t.call({ provider: 'p', model: 'eng', input: 'SECRET-PROMPT-TEXT', maxOutputTokens: 64, sessionId: 'plan' }).then(() => 'ok', () => 'failed')
    assert.equal(await call(transport([{ type: 'usage', usage: FULL }, { type: 'finish', reason: { kind: 'stop' } }])), 'ok')
    assert.equal(await call(transport([{ type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK', message: 'hung up' } } }])), 'failed')
    assert.equal(await call(transport([{ type: 'text-delta', text: 'half' }])), 'failed')
    assert.equal(await call(transport([], Object.assign(new Error('no key'), { code: 'MISSING_CREDENTIAL' }))), 'failed')
    const usageRecords = records.filter((r) => r.event === 'nova-request-usage')
    assert.deepEqual(usageRecords.map((r) => [r.kind, r.finish, r.usage && r.usage.cacheRead]), [['controller', 'stop', 5000], ['controller', 'error', null], ['controller', 'none', null]])
    // an unsent request leaves no usage record, only the diagnostic of WHY it was not sent (its code; never the prompt)
    assert.deepEqual(records.filter((r) => r.event === 'nova-request-not-sent').map((r) => r.code), ['MISSING_CREDENTIAL'])
    assert.ok(!JSON.stringify(records).includes('SECRET-PROMPT-TEXT'))
    pass('controller calls record one line per request that may have reached a provider, with unknown usage as null and no content')
  }

  if (!ROOT) { console.log('SKIP: the real-DSH checks need NEXUS_RUNTIME_ROOT'); console.log('NexusNovaPhase0: ' + passed + ' groups passed.'); return }

  // ── 3. a worker step and a compaction, inside a real Nova task ──
  await inExecutingTask('budgeted', { usageFor: (o) => ({ usage: o.purpose === 'compaction' ? { inputTokens: 700, cacheReadTokens: 9000, outputTokens: 120 } : FULL }) }, async (w) => {
    await w.turn('first ' + 'a'.repeat(30000))
    await w.turn('second ' + 'b'.repeat(30000))
    const steps = modelEffects(w.view())
    assert.equal(steps.length, 2, JSON.stringify(w.view().effects.map((e) => [e.kind, e.state])))
    for (const e of steps) assert.deepEqual([settled(e).input, settled(e).output, settled(e).detail.cacheRead, settled(e).detail.cacheWrite], [5700, 50, 5000, 300], 'the journal holds every input class')
    const before = w.world.sent.filter((s) => s.purpose === 'compaction').length
    const compacted = await w.world.engine.compactNow(w.agent, new AbortController().signal)
    assert.notEqual(compacted, null); assert.equal(w.world.sent.filter((s) => s.purpose === 'compaction').length, before + 1)
    const all = modelEffects(w.view()); assert.equal(all.length, 3)
    const summary = all.at(-1); assert.equal(summary.state, 'succeeded', JSON.stringify(summary))
    assert.deepEqual([settled(summary).input, settled(summary).output, settled(summary).detail.cacheWrite], [9700, 120, null])
    const records = w.logs.filter((e) => e.event === 'nova-request-usage')
    assert.deepEqual(records.map((r) => [r.kind, r.budgeted, r.usage && r.usage.uncachedInput, r.usage && r.usage.cacheRead, r.usage && r.usage.cacheWrite]), [['step', true, 400, 5000, 300], ['step', true, 400, 5000, 300], ['compaction', true, 700, 9000, null]])
    assert.ok(!JSON.stringify(records).includes('a'.repeat(40)), 'usage records hold no content')
    assert.equal(w.simple.metrics().compactionsAdmitted, 1)
    // other auxiliary calls (titles) are recorded too, but this phase does not admit or budget them
    for await (const chunk of w.world.ctx.llm.stream({ provider: 'p', model: 'eng', messages: [], maxTokens: 64, sessionId: w.agent.session.id, purpose: 'title' })) void chunk
    const title = w.logs.filter((e) => e.event === 'nova-request-usage').at(-1)
    assert.deepEqual([title.kind, title.budgeted, title.usage.cacheRead], ['auxiliary:title', false, 5000]); assert.equal(modelEffects(w.view()).length, 3)
    // an auxiliary call may not name another route, and a refused one is neither sent nor recorded
    const count = w.world.sent.length
    await assert.rejects(async () => { for await (const chunk of w.world.ctx.llm.stream({ provider: 'p', model: 'other', messages: [], maxTokens: 64, sessionId: w.agent.session.id, purpose: 'compaction' })) void chunk })
    await assert.rejects(async () => { for await (const chunk of w.world.ctx.llm.stream({ provider: 'p', model: 'other', messages: [], maxTokens: 64, sessionId: w.agent.session.id, purpose: 'title' })) void chunk }, /ROUTE_NOT_AUTHORIZED/)
    assert.equal(w.world.sent.length, count)
  })
  pass('a step and a compaction are each admitted, settled with every input class and recorded, with no content in the records')

  // ── 4. a compaction the budget cannot pay is refused before anything is sent ──
  await inExecutingTask('broke', { budget: { engineerRequests: 8, engineerTokens: 60000 }, usageFor: () => ({ usage: { inputTokens: 100, cacheReadTokens: 40000, outputTokens: 50 } }) }, async (w) => {
    await w.turn('first ' + 'a'.repeat(30000))
    assert.equal(modelEffects(w.view()).length, 1, 'the one step was admitted and settled')
    const sentBefore = w.world.sent.filter((s) => s.purpose === 'compaction').length
    const effectsBefore = modelEffects(w.view()).length
    await assert.rejects(w.world.engine.compactNow(w.agent, new AbortController().signal))
    assert.equal(w.world.sent.filter((s) => s.purpose === 'compaction').length, sentBefore, 'nothing reached the model')
    assert.equal(w.simple.metrics().compactionsAdmitted, 0); assert.equal(w.simple.metrics().requestsRefused, 1, JSON.stringify(w.simple.metrics()))
    assert.match(w.simple.metrics().lastRefusal.code + ' ' + w.simple.metrics().lastRefusal.message, /budget/i, JSON.stringify(w.simple.metrics().lastRefusal))
    assert.equal(modelEffects(w.view()).length, effectsBefore, 'a refused compaction leaves no admitted call behind')
  })
  pass('cached input counts against the budget: a compaction that no longer fits is refused and never sent')

  // DSH's own default asks for its 65,536-token headroom as output: that cannot be admitted for a smaller model, and is never sent unadmitted
  await inExecutingTask('unbounded', { budget: { engineerRequests: 8, engineerTokens: 300000 }, usageFor: () => ({ usage: FULL }), compaction: {} }, async (w) => {
    await w.turn('first ' + 'a'.repeat(30000)); await w.turn('second ' + 'b'.repeat(30000))
    await assert.rejects(w.world.engine.compactNow(w.agent, new AbortController().signal), (e) => /output-exceeds-model-limit/.test(String(e.cause && e.cause.message)))
    assert.equal(w.world.sent.filter((s) => s.purpose === 'compaction').length, 0)
  })
  pass('an unbounded DSH summary request is refused at admission, which is why the Nova preset bounds it')

  // ── 5. a compaction that ends without saying whether it was processed holds the task; a definite failure does not ──
  await inExecutingTask('ambiguous', { usageFor: (o) => (o.purpose ? { fail: { message: 'socket hang up', code: 'NETWORK' } } : { usage: FULL }) }, async (w) => {
    await w.turn('first ' + 'a'.repeat(30000)); await w.turn('second ' + 'b'.repeat(30000))
    await assert.rejects(w.world.engine.compactNow(w.agent, new AbortController().signal))
    const effect = modelEffects(w.view()).at(-1)
    assert.ok(w.view().hold, 'an unknown outcome holds the task: ' + JSON.stringify(effect))
    assert.equal(w.logs.filter((e) => e.event === 'nova-request-usage' && e.kind === 'compaction')[0].usage, null, 'unknown usage is null, not zero')
  })
  await inExecutingTask('definite', { usageFor: (o) => (o.purpose ? { fail: { message: 'bad request', code: 'INVALID_REQUEST' } } : { usage: FULL }) }, async (w) => {
    await w.turn('first ' + 'a'.repeat(30000)); await w.turn('second ' + 'b'.repeat(30000))
    await assert.rejects(w.world.engine.compactNow(w.agent, new AbortController().signal))
    assert.equal(w.view().hold, null); assert.equal(modelEffects(w.view()).length, 3)
    assert.equal(modelEffects(w.view()).at(-1).state, 'failed', JSON.stringify(modelEffects(w.view()).at(-1)))
  })
  pass('an ambiguous compaction failure is settled uncertain and holds the task; a definite one is settled as a provider error')

  // ── a compaction reply that attempts a tool call: finished and charged, but never a summary and never executed ──
  for (const finish of ['tool-calls', 'stop']) {
    await inExecutingTask('invalid-summary-' + finish, { usageFor: (o) => (o.purpose ? { reply: 'tool-call', finish, usage: { inputTokens: 40, cacheReadTokens: 4400, outputTokens: 150 } } : { usage: FULL }) }, async (w) => {
      await w.turn('first ' + 'a'.repeat(30000)); await w.turn('second ' + 'b'.repeat(30000))
      const surface = w.agent.session.surface.nodes.join()
      await assert.rejects(w.world.engine.compactNow(w.agent, new AbortController().signal), (e) => /not accepted as a summary/.test(String(e.cause && e.cause.message)))
      assert.equal(w.agent.session.surface.nodes.join(), surface, 'the history is exactly as it was: no summary replaced anything')
      assert.deepEqual(w.world.executed, [], 'no tool ran')
      const effect = modelEffects(w.view()).at(-1)
      assert.equal(effect.state, 'succeeded', 'the inference completed: ' + JSON.stringify(effect.outcome))
      assert.deepEqual([settled(effect).input, settled(effect).output], [4440, 150], 'and its usage is charged')
      assert.equal(w.view().hold, null, 'nothing is held')
      const rec = w.logs.filter((e) => e.event === 'nova-request-usage' && e.kind === 'compaction').at(-1)
      assert.deepEqual([rec.finish, rec.summaryRejected, rec.usage.cacheRead], [finish, 'tool-call', 4400])
      assert.ok(w.logs.some((e) => e.event === 'nova-compaction-summary-rejected')); assert.equal(w.simple.metrics().compactionSummariesRejected, 1)
      await w.turn('third, the task goes on')
    })
  }
  pass('a compaction reply with a tool call is settled and charged, refused as a summary, never executed; history and task are untouched')

  // ── 6. a command the shell executor killed at its timeout is journalled as failed, from the structured result only ──
  await inExecutingTask('shell-timeout', { usageFor: () => ({ usage: FULL }) }, async (w) => {
    const listeners = new Map()
    const ctx = { on: (name, fn) => { listeners.set(name, fn); return () => {} }, get: (name) => (name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : null) }
    const adapter = createNovaSimple({ foundation: w.foundation, route: { provider: 'p', model: 'eng' }, shell: { available: () => true, install: () => () => {} } })
    adapter.attach(ctx)
    adapter.bindSession({ sessionId: 'shell-session', taskId: w.taskId, agentId: w.agentId, route: { provider: 'p', model: 'eng' } })
    const run = async (callId, text, value) => {
      const exec = { agent: { session: { id: 'shell-session' } }, callId, name: 'bash', args: { command: 'true' } }
      assert.equal(await listeners.get('tools/pre-execute')(exec, () => 'allowed'), 'allowed')
      await listeners.get('tools/post-execute')(exec, { content: [{ type: 'text', text }], isError: false, value }, () => 'accepted')
      const effect = w.view().effects.filter((e) => e.kind === 'shell-command').at(-1)
      return [effect.state, effect.outcome.result.timedOut || false, effect.outcome.result.terminatedBy || null]
    }
    assert.deepEqual(await run('c1', '(no output)\n[timed out after 1500ms]\n[killed by signal: SIGTERM]', { kind: 'foreground', timedOut: true, signal: 'SIGTERM' }), ['failed', true, 'shell-executor'])
    assert.deepEqual(await run('c2', 'boom\n[exit code: 3]', { kind: 'foreground', timedOut: false, exitCode: 3 }), ['succeeded', false, null])
    assert.deepEqual(await run('c3', 'the log says [timed out after 1ms] [killed by signal: SIGTERM]', { kind: 'foreground', timedOut: false, exitCode: 0 }), ['succeeded', false, null], 'printed text decides nothing')
    assert.equal(w.view().hold, null)
  })
  pass('a foreground timeout is journalled as a failed command with a confirmed end; output text cannot fake it')

  console.log('NexusNovaPhase0: ' + passed + ' groups passed.')
}

main().then(() => { fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (e) => { console.error("FAIL: " + (e && e.stack || e) + (e && e.cause ? " CAUSE: " + (e.cause.stack || e.cause.message || JSON.stringify(e.cause)) : "")); process.exit(1) })

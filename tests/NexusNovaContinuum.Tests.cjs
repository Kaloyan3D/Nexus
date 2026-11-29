'use strict'
/**
 * Nexus Continuum V3 inside Nova: DSH compacts; Continuum keeps the Controller's instructions, recalls exact earlier output, recovers only
 * what the workspace still confirms, guards edits made from a lost view, and leaves a fresh recall reply unpruned.
 * Real Nova task, journal, admission and tool gate; real pinned DSH loop, compaction engine, pruner; the two real preset plugins; real files.
 * The model is a script. No provider.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createRequire } = require('node:module')
const H = require('./lib/NovaControllerHarness.cjs')
const { createNovaSimple, toolVerdict } = require('../config/nexus/nova-simple.cjs')
const { createNovaContinuum, ANCHOR_KIND } = require('../config/nexus/nova-continuum.cjs')
const { readNovaSettings } = require('../config/nexus/continuum-settings.cjs')
const P = require('../config/nexus/continuum-pages.cjs')
const { isRefusedSourceKind } = require('../config/Nexus-MessageSource.cjs')
const plane = require('../config/Nova-ContinuumPlane.cjs')
const prunerGuard = require('../config/Nova-ContinuumPrunerGuard.cjs')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
if (!ROOT) { console.log('SKIP: NexusNovaContinuum needs NEXUS_RUNTIME_ROOT'); process.exit(0) }
const appRequire = createRequire(path.join(ROOT, 'app/package.json'))
const llm = appRequire('@deepseek-ai/dsh-llm')
const toolsPkg = appRequire('@deepseek-ai/dsh-tools')
const INTERNAL = { kind: 'internal' }
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-continuum-'))
const textOf = (m) => (Array.isArray(m.content) ? m.content : []).map((b) => b.text || b.arguments || '').join('')

// ── a worker's files and tools: real files in the task workspace, DSH's read envelope ──
const source = (name, lines = 90) => Array.from({ length: lines }, (_, i) => 'const ' + name + '_value_' + (i + 1) + ' = transform("' + name + '", ' + (i + 1) + ') // deliberate padding for a realistic size').join('\n')
const readEnvelope = (file, offset, limit) => {
  const all = fs.readFileSync(file, 'utf8').split('\n'); const from = offset ? Number(offset) : 1; const picked = all.slice(from - 1, limit ? from - 1 + Number(limit) : undefined)
  const end = from + picked.length - 1
  return '<path>' + file + '</path>\n<type>file</type>\n<content>\n' + picked.map((t, i) => (from + i) + ': ' + t).join('\n') + '\n\n' + (end < all.length ? '(Showing lines ' + from + '-' + end + ' of ' + all.length + '. Use offset=' + (end + 1) + ' to continue.)' : '(End of file - total ' + all.length + ' lines)') + '\n</content>'
}

async function dshWorld({ model, prunerConfig = { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }, bashOutput }) {
  const { Context } = appRequire('@deepseek-ai/cordis')
  const ctx = new Context()
  await ctx.plugin(llm.default); await ctx.plugin(appRequire('@deepseek-ai/dsh-session').default); await ctx.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-system-prompt').default, { persona: 'continuum worker' }); await ctx.plugin(toolsPkg.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-tool-executor-native')); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-token-meter').default); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  await ctx.plugin(appRequire('@deepseek-ai/dsh-compaction-tool-result-pruner').default, prunerConfig)
  const requests = []; const compactions = []
  class Scripted extends llm.LlmAdapter {
    providerRetryPolicy() { return llm.resolveRetryPolicy({ mode: 'normal', maxRetries: 0, retryableCodes: ['NONE'] }, 'continuum') }
    resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100000 } }) }
    async *stream(options) {
      if (options.purpose) {
        compactions.push(options.messages.slice())
        yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SUMMARY: the worker looked at some files.' } }; yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 20 } }; yield { type: 'finish', reason: { kind: 'stop' } }; return
      }
      requests.push(options.messages.slice())
      const step = model(options)
      if (step.calls) {
        let index = 0
        for (const c of step.calls) { yield { type: 'block-start', index, blockType: 'tool-call' }; yield { type: 'block-end', index, block: { type: 'tool-call', id: c.id, name: c.name, arguments: JSON.stringify(c.args) } }; index += 1 }
        yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 30 } }; yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: step.say || 'done' } }; yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 10 } }; yield { type: 'finish', reason: { kind: 'stop' } } }
    }
  }
  ctx.llm.registerAdapter(['p'], new Scripted())
  const tool = (name, params, run) => ctx.tools.register(toolsPkg.defineTool({ name, description: name, parameters: Object.fromEntries(params.map((k) => [k, { type: 'string', description: k }])), output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] }, execute: run }))
  tool('read', ['file_path', 'offset', 'limit'], async (a) => readEnvelope(a.file_path, a.offset, a.limit))
  tool('edit', ['file_path', 'old_string', 'new_string'], async (a) => { const body = fs.readFileSync(a.file_path, 'utf8'); if (!body.includes(a.old_string)) throw new Error('old_string not found'); fs.writeFileSync(a.file_path, body.replace(a.old_string, a.new_string)); return 'The file ' + a.file_path + ' has been updated.' })
  tool('write', ['file_path', 'content'], async (a) => { fs.writeFileSync(a.file_path, a.content); return 'The file ' + a.file_path + ' has been written.' })
  tool('bash', ['command', 'description'], async (a) => bashOutput(a.command))
  await ctx.plugin({ name: plane.name, inject: plane.inject, apply: plane.apply }, { defineTool: toolsPkg.defineTool })
  await ctx.plugin({ name: prunerGuard.name, inject: prunerGuard.inject, apply: prunerGuard.apply })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  const { BasicCompactionEngine } = appRequire('@deepseek-ai/dsh-compaction-basic')
  const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 4096, retainTokens: 150 })
  return { ctx, engine, requests, compactions }
}

/** A real Nova task; `inside` runs while it is executing, with worker sessions bound through the real adapter. */
async function inNovaTask(label, { continuum: continuumConfig = {}, enabled = true, prompt }, inside) {
  const d = H.dirs(scratch, label); const logs = []; const out = {}
  let core = null; let taskId = null
  const executor = async ({ workspaceRoot }) => {
    fs.mkdirSync(path.join(workspaceRoot, 'src'), { recursive: true })
    for (const name of ['auth', 'billing', 'search', 'report']) fs.writeFileSync(path.join(workspaceRoot, 'src', name + '.js'), source(name))
    const script = []; const bashResults = {}
    const world = await dshWorld({ model: () => script.shift() || { say: 'done' }, bashOutput: (command) => bashResults[command] || 'ok' })
    const parts = core.nova.ensure().data
    const records = { view: (id) => parts.store.getTask(INTERNAL, id), anchor: ({ taskId: t, attemptId, opKey, payload }) => parts.store.recordObservation(INTERNAL, { taskId: t, attemptId, kind: ANCHOR_KIND, opKey, subjectDigest: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex'), payload }) }
    const continuum = enabled ? createNovaContinuum({ records, config: continuumConfig, log: (e) => logs.push(e) }) : null
    const simple = createNovaSimple({ foundation: { ensure: () => core.nova.ensure() }, route: { provider: 'p', model: 'eng' }, log: (e) => logs.push(e), perRequestInputTokens: 24000, perRequestOutputTokens: 4096, ...(continuum ? { continuum, createUserMessage: llm.createUserMessage } : {}), shell: { available: () => true, install: () => () => {} } })
    const detach = simple.attach(world.ctx)
    try {
      const view = () => parts.store.getTask(INTERNAL, taskId)
      const owner = view().budgets.find((b) => b.ownerAgentId && b.parentBudgetId) || view().budgets[0]
      const sessionId = 'nova_' + crypto.randomBytes(16).toString('hex')
      const agent = await world.ctx.agentLoop.create(sessionId, { provider: 'p', model: 'eng', maxTokens: 4096 })
      simple.bindSession({ sessionId, taskId, agentId: owner.ownerAgentId, route: { provider: 'p', model: 'eng', maxOutputTokens: 4096 } })
      const turn = async (text, ...steps) => {
        script.push(...steps)
        const before = world.requests.length
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('turn timed out ' + JSON.stringify(simple.metrics()))), 30000)
          const off = world.ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); resolve() } })
          agent.followup(llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        })
        assert.ok(world.requests.length > before, 'the turn never reached the model: ' + JSON.stringify(simple.metrics()))
        assert.equal(script.length, 0, 'the turn did not use its whole script: ' + JSON.stringify(simple.metrics().lastRefusal))
        return world.requests.slice(before)
      }
      const compact = async () => assert.ok(await world.engine.compactNow(agent, new AbortController().signal), 'nothing was compacted')
      const file = (name) => path.join(workspaceRoot, 'src', name + '.js')
      const results = (id) => world.requests.at(-1).filter((m) => m.role === 'tool' && m.toolCallId === id).map(textOf)[0]
      const surfaceTexts = () => agent.session.surface.nodes.map((s) => agent.session.deriveEventMessage(agent.session.eventAt(s))).filter(Boolean).map(textOf)
      // every session a test leaves behind must survive DSH's durable read: a real host rejects the whole turn otherwise
      const durable = () => { for (const event of agent.session.snapshotEvents()) { const messages = event.type === 'user/message' ? [event.data] : event.data && event.data.message ? [event.data.message] : []; for (const m of messages) if (isRefusedSourceKind(m.source) && m.role !== 'assistant') throw new Error('format v4 would refuse ' + event.type + ' ' + JSON.stringify(m.source)) } }
      try { await inside({ world, simple, continuum, agent, session: agent.session, turn, compact, view, logs, taskId, workspaceRoot, file, bashResults, results, surfaceTexts, records, sessionId, parts, owner }); durable(); out.completed = true } catch (error) { out.error = error; throw error }
    } finally { detach(); await world.ctx.fiber.dispose().catch(() => {}) }
    fs.writeFileSync(path.join(workspaceRoot, 'add.js'), H.GOOD)
    return { summary: 'done' }
  }
  core = H.bootCore(d, { calls: [] }, { executor })
  try {
    const submitted = await H.submitTask(core.tasks, H.principals.gui, d, 'continuum-' + label, prompt || 'write add', { engineerRequests: 18, engineerTokens: 380000 })
    taskId = submitted.taskId
    const run = await core.tasks.novaRun(H.principals.gui, { taskId, expectedRevision: submitted.revision })
    if (out.error) throw out.error
    assert.ok(out.completed, label + ': the checks never ran to completion: ' + JSON.stringify(run).slice(0, 400))
  } finally { await core.dispose() }
}

const call = (id, name, args) => ({ calls: [{ id, name, args }] })
const read = (id, file, extra = {}) => call(id, 'read', { file_path: file, ...extra })
const records = (messages) => messages.filter((m) => textOf(m).startsWith(P.RECORD_MARK))
const evidences = (messages) => messages.filter((m) => textOf(m).startsWith(P.EVIDENCE_MARK))
const OBJECTIVE = 'OBJECTIVE-7731: fix the token check in src/auth.js. CONSTRAINT: never change src/billing.js and keep every exported name.'
const BRIEF = OBJECTIVE + '\n\nACCEPTANCE:\n- the token check rejects expired tokens\n- ' + 'context '.repeat(150)

async function main() {
  // ── settings and composition ──
  {
    assert.deepEqual(readNovaSettings({}), { continuum: false, compaction: null })
    assert.deepEqual(readNovaSettings({ 'nova-continuum': { enabled: true }, 'nova-compaction': { thresholdRatio: 0.1 } }), { continuum: true, compaction: { thresholdRatio: 0.1 } })
    for (const bad of [{ 'nova-continuum': { enabled: 'yes' } }, { 'nova-continuum': { enabled: true, extra: 1 } }, { 'nova-compaction': { maxTokens: 10 } }, { 'nova-compaction': { thresholdRatio: -1 } }, { 'nova-compaction': { modelPolicies: [{ model: 'm' }] } }]) assert.throws(() => readNovaSettings(bad), /nova settings/, JSON.stringify(bad))
    const repo = path.join(__dirname, '..')
    const compose = (builder, extra) => {
      const install = fs.mkdtempSync(path.join(scratch, 'compose-')); fs.mkdirSync(path.join(install, 'config')); fs.mkdirSync(path.join(install, 'data'))
      fs.symlinkSync(path.join(ROOT, 'app'), path.join(install, 'app'))
      for (const f of ['home.cordis.patch.yml', 'settings.yaml', 'delegation-block.yml', 'preset.yml', 'preset-muse.yml', 'preset-nova.yml']) fs.copyFileSync(path.join(repo, 'config', f), path.join(install, 'config', f))
      fs.writeFileSync(path.join(install, 'data', 'nexus-settings.yaml'), fs.readFileSync(path.join(repo, 'config', 'settings.yaml'), 'utf8') + (extra || ''))
      return builder.build(install, { check: true }).output.split(install).join('<install>')
    }
    const builder = require('../scripts/Build-NexusHomePatch.cjs')
    const preset = (text, id) => { const at = text.indexOf('    - id: preset-' + id + '\n'); const next = text.indexOf('\n    - id: preset-', at + 10); return text.slice(at, next < 0 ? text.indexOf(builder.END, at) : next).trimEnd() }
    const off = compose(builder, '')
    // the Phase 0 composer, for the byte comparison
    const oldDir = fs.mkdtempSync(path.join(scratch, 'phase0-composer-')); const oldFile = path.join(oldDir, 'Build-NexusHomePatch.cjs')
    fs.writeFileSync(oldFile, execFileSync('git', ['-C', repo, 'show', '61067d2c:scripts/Build-NexusHomePatch.cjs'], { encoding: 'utf8' }))
    assert.equal(off, compose(require(oldFile), ''), 'with neither setting the composition is the Phase 0 one, byte for byte')
    assert.equal(off, compose(builder, '\nnova-continuum:\n  enabled: false\n'))
    assert.ok(!/Continuum/.test(off))
    const tuned = compose(builder, '\nnova-compaction:\n  thresholdRatio: 0.1\n  retainRatio: 0.04\n')
    assert.match(preset(tuned, 'aih-nova-worker'), /- id: compaction-basic\n +name: .*\n +config:\n +maxTokens: 8192\n +thresholdRatio: 0\.1\n +retainRatio: 0\.04\n/)
    assert.ok(!/Continuum/.test(tuned), 'compaction settings alone add nothing of Continuum')
    const on = compose(builder, '\nnova-compaction:\n  thresholdRatio: 0.1\nnova-continuum:\n  enabled: true\n')
    assert.match(preset(on, 'aih-nova-worker'), /\n( +)- id: tool-result-pruner\n(\1 .*\n)+\1- id: nova-continuum-pruner-guard\n\1  name: 'file:.*Nova-ContinuumPrunerGuard\.cjs'\n/, 'the guard sits in the pruner’s own group')
    assert.match(preset(on, 'aih-nova-worker'), /- id: aih-nova-continuum\n +name: 'file:.*aih-nova-worker\/Nova-ContinuumPlane\.cjs'/)
    for (const id of ['aih-engineering', 'aih-muse']) { assert.equal(preset(on, id), preset(off, id), id + ' is untouched'); assert.equal(preset(tuned, id), preset(off, id)) }
    const closure = require('../scripts/MusePresetDependencyClosure.cjs').closure(repo, { profile: 'nova', requireTracked: false })
    assert.ok(closure.includes('Nova-ContinuumPlane.cjs') && closure.includes('Nova-ContinuumPrunerGuard.cjs'), closure.join())
    pass('with neither setting the composed presets are the Phase 0 ones byte for byte; compaction keys and Continuum touch only the Nova preset, and the guard sits beside DSH’s pruner')
  }

  // ── a long brief never crowds out the current guidance ──
  {
    const R = require('../config/nexus/continuum-records.cjs')
    const index = P.createIndex(); index.instructions.push({ seq: 1, text: 'LONG-BRIEF ' + 'b'.repeat(30000) }, { seq: 2, text: 'ORCHESTRATOR GUIDANCE:\nCURRENT-ONE ' + 'g'.repeat(1500) })
    const built = R.afterCompaction({ index, view: null, absent: () => true, surfaceUserTexts: [], outputOf: () => [], compaction: 1, previousCheckpoint: null })
    assert.deepEqual(built.parts.instructions, ['brief', 'guidance']); assert.ok(built.text.includes(index.instructions[1].text), 'the current guidance is whole')
    assert.match(built.text, /too long to restate in full/); assert.ok(built.text.length < R.LIMITS.instructionChars + index.instructions[1].text.length + built.checkpoint.length + 900, 'the record stays bounded: ' + built.text.length)
    // a brief within its own limit stays whole however long the guidance is, and each has its own cap
    const both = P.createIndex(); both.instructions.push({ seq: 1, text: 'BRIEF ' + 'b'.repeat(15000) }, { seq: 2, text: 'GUIDANCE ' + 'g'.repeat(5000) })
    const kept = R.afterCompaction({ index: both, view: null, absent: () => true, surfaceUserTexts: [], outputOf: () => [], compaction: 1, previousCheckpoint: null })
    assert.ok(kept.text.includes(both.instructions[0].text) && kept.text.includes(both.instructions[1].text), 'both whole')
    const huge = P.createIndex(); huge.instructions.push({ seq: 1, text: 'short brief' }, { seq: 2, text: 'GUIDANCE ' + 'g'.repeat(40000) })
    assert.ok(R.afterCompaction({ index: huge, view: null, absent: () => true, surfaceUserTexts: [], outputOf: () => [], compaction: 1, previousCheckpoint: null }).text.length < R.LIMITS.guidanceChars + 1200 + R.LIMITS.checkpointChars)
    pass('the brief and the current guidance have separate limits: neither crowds out the other, and the record stays bounded')
  }

  // ── without the flag nothing exists ──
  {
    assert.match(String(toolVerdict({ workspaceRoot: scratch }, 'recall', { page: 'p1' }, [], true)), /^tool-not-available/)
    await inNovaTask('off', { enabled: false, prompt: OBJECTIVE }, async (w) => {
      await w.turn(BRIEF, read('r1', w.file('auth')), call('q', 'recall', { page: 'p1' }), { say: 'ok' })
      assert.match(w.results('q'), /tool-not-available-in-nova-simple:recall/)
      await w.turn('continue', read('r2', w.file('billing')), { say: 'ok' }); await w.compact(); await w.turn('go on', call('e', 'edit', { file_path: w.file('auth'), old_string: 'auth_value_3 ', new_string: 'x ' }), { say: 'ok' })
      assert.match(w.results('e'), /has been updated/)
      assert.equal(records(w.world.requests.at(-1)).length, 0)
      assert.ok(!w.logs.some((e) => /^continuum/.test(e.event)) && !w.logs.some((e) => e.continuum))
    })
    pass('with Continuum off, Nova refuses the recall tool, appends nothing after compaction, guards no edit and records no Continuum field')
  }

  // ── after compaction: instructions restated once, checkpoint from the journal, exact recall ──
  await inNovaTask('protect', { prompt: OBJECTIVE }, async (w) => {
    w.bashResults['npm test'] = 'FAIL token expiry\n  at src/auth.js:41\nassertion: expected rejection\n[exit code: 1]'
    w.bashResults["cat > out.txt <<'EOF'\nalpha\nbeta\nEOF"] = 'heredoc output line one\nline two'
    await w.turn(BRIEF, read('r1', w.file('auth')), call('t1', 'bash', { command: 'npm test' }), call('h1', 'bash', { command: "cat > out.txt <<'EOF'\nalpha\nbeta\nEOF" }), { say: 'looking' })
    await w.turn('ORCHESTRATOR GUIDANCE:\nOLD-GUIDANCE: check the report module first.', read('r2', w.file('report')), { say: 'ok' })
    await w.turn('ORCHESTRATOR GUIDANCE:\nNEW-GUIDANCE: leave the report module; handle expiry only.', read('r3', w.file('search')), { say: 'ok' })
    assert.equal(records(w.world.requests.at(-1)).length, 0, 'nothing is added before any compaction')
    await w.compact()
    assert.ok(!w.surfaceTexts().some((t) => t.includes(BRIEF)), 'the compaction really removed the brief')
    const [first] = await w.turn('ORCHESTRATOR GUIDANCE:\nNEWEST-GUIDANCE: finish the expiry check.', { say: 'resuming' })
    const added = records(first); assert.equal(added.length, 1)
    const text = textOf(added[0])
    assert.ok(text.includes(BRIEF), 'the brief comes back verbatim, with its constraint')
    assert.ok(!text.includes('OLD-GUIDANCE'), 'superseded guidance is not restated')
    assert.ok(!text.includes('NEW-GUIDANCE'), 'guidance replaced by the one arriving with this very request is not restated as current')
    assert.ok(!/## [^\n]*guidance[^\n]*\nORCHESTRATOR GUIDANCE:\nNEWEST/.test(text), 'guidance still in context is not repeated')
    assert.match(text, /## Unresolved failure[\s\S]*\$ npm test[\s\S]*src\/auth\.js:41/)
    assert.match(text, /## Checkpoint[\s\S]*Phase: task executing, attempt 1 of 1\./); assert.match(text, /Commands the Controller observed in this attempt: 2 ran to completion \(whether they passed is in their output, not in this count\), 0 did not/)
    assert.ok(!/passed\.|succeeded|0 failed/.test(/Commands the Controller observed[^\n]*/.exec(text)[0].replace('whether they passed is', '')), 'a failing test run is never described as a success')
    assert.match(text, /exact original through recall \(\d+ of \d+; recall with only a pattern finds the others\): .*p\d+ read /)
    assert.ok(text.length < BRIEF.length + 4200, 'the record is compact: ' + text.length)
    assert.equal(added[0].source.kind, P.SOURCE_KIND); assert.equal(added[0].role, 'user', 'restated with a user message’s authority, never as a system prompt')
    // it is not injected again while it is still there
    await w.turn('keep going', { say: 'a' }); await w.turn('and again', { say: 'b' })
    assert.equal(w.surfaceTexts().filter((t) => t.startsWith(P.RECORD_MARK)).length, 1)
    assert.equal(w.surfaceTexts().filter((t) => t.includes(BRIEF)).length, 1, 'one copy of the instructions, no more')

    // exact recall through the preset tool, with selections and freshness
    const page = /(p\d+) read [^;]*auth\.js/.exec(text) || /(p\d+) read/.exec(text)
    const authPage = [...text.matchAll(/(p\d+) read ([^;\n]+)/g)].find((m) => /auth\.js/.test(m[2]))[1]
    // finding a page the record does not list: ids and one line each, from this session only, only what left context
    const found = w.continuum.recall(w.session, { pattern: 'auth_value_77 =' })
    assert.match(found, new RegExp('^\\[continuum search\\] 1 earlier output\\(s\\) no longer in context contain .*\\n' + authPage + ' read .*auth\\.js\\n +77: const auth_value_77 ='))
    assert.ok(found.length < 400, 'a search returns places, not contents')
    assert.match(w.continuum.recall(w.session, { pattern: 'no-such-text-anywhere' }), /no earlier output that left context contains/)
    {
      // a multi-line command still gives a one-line header, so the original starts right after it
      const event = w.session.snapshotEvents().find((e) => e.type === 'tool/result' && e.data.message.toolCallId === 'h1')
      const reply = w.continuum.recall(w.session, { page: 'p' + event.seq })
      assert.equal(reply.slice(reply.indexOf('\n') + 1), 'heredoc output line one\nline two'); assert.match(reply.slice(0, reply.indexOf('\n')), /^\[continuum p\d+ · exact earlier output of bash cat > out\.txt <<'EOF' alpha beta EOF · .*\]$/)
    }
    assert.match(w.continuum.recall(w.session, { pattern: 'ab' }), /needs a page id, or a "pattern" of at least 4/)
    await w.turn('recall it', call('q1', 'recall', { page: authPage }), { say: 'got' })
    assert.match(w.continuum.recall(w.session, { pattern: 'auth_value_77 =' }), /no earlier output that left context contains/, 'what is in context again (through the recall) is not offered')
    const whole = w.results('q1')
    assert.ok(whole.endsWith(readEnvelope(w.file('auth'))), 'the exact original'); assert.match(whole.split('\n')[0], /CURRENT: the file is unchanged since this was read/)
    fs.writeFileSync(w.file('auth'), fs.readFileSync(w.file('auth'), 'utf8').replace('auth_value_41 =', 'auth_value_41_changed ='))
    // several recalls in one model step
    await w.turn('selections', { calls: [{ id: 'q2', name: 'recall', args: { page: authPage, lines: '40-42' } }, { id: 'q3', name: 'recall', args: { page: authPage, pattern: 'auth_value_77 ' } }, { id: 'q4', name: 'recall', args: { page: 'p999999' } }, { id: 'q5', name: 'recall', args: { page: authPage, lines: 'all' } }] }, { say: 'got' })
    const some = w.results('q2'); assert.match(some.split('\n')[0], /exact file lines 40-42 .*HISTORICAL: the file has changed since/); assert.equal(some.split('\n').length, 4); assert.match(some, /^41: const auth_value_41 = /m, 'history, not the current file')
    assert.deepEqual(w.results('q3').split('\n').slice(1).map((l) => l.replace(/^\d+\| (\d+): .*$/, '$1')), ['…', '75', '76', '77', '78', '79'])
    assert.match(w.results('q4'), /No page p999999 in this session/); assert.match(w.results('q5'), /lines must be/)
    assert.equal(w.continuum.recall({ id: 'some-other-session' }, { page: authPage }), 'recall is not available in this session')

    // the journal holds the digests of what left context, and a fresh instance verifies against them
    const anchors = w.view().evidence.filter((e) => e.kind === ANCHOR_KIND)
    assert.equal(anchors.length, 1); assert.ok(anchors[0].trusted && anchors[0].payload.pages.some((row) => row[0] === authPage))
    assert.ok(!JSON.stringify(anchors[0].payload).includes('auth_value_12'), 'digests only, no content')
    const restarted = createNovaContinuum({ records: w.records }); restarted.bind({ sessionId: w.sessionId, taskId: w.taskId, attemptId: w.view().currentAttemptId, workspaceRoot: w.workspaceRoot })
    const again = restarted.recall(w.session, { page: authPage }); assert.equal(again.slice(again.indexOf('\n')), whole.slice(whole.indexOf('\n'))); assert.match(again, /HISTORICAL: the file has changed since/, 'after a restart the observation comes from the journal')
    const tampered = createNovaContinuum({ records: { ...w.records, view: (id) => { const v = structuredClone(w.records.view(id)); for (const e of v.evidence) if (e.kind === ANCHOR_KIND) for (const row of e.payload.pages) if (row[0] === authPage) row[2] = '0'.repeat(64); return v } } })
    tampered.bind({ sessionId: w.sessionId, taskId: w.taskId, attemptId: w.view().currentAttemptId, workspaceRoot: w.workspaceRoot })
    assert.match(tampered.recall(w.session, { page: authPage }), /is not returned: the content does not match the digest recorded in the task journal/); assert.equal(tampered.metrics().integrityFailures, 1)
    // search must not surface text from a page that fails the same check
    assert.match(w.continuum.recall(w.session, { pattern: 'report_value_5 =' }), /1 earlier output/)
    const corrupt = createNovaContinuum({ records: { ...w.records, view: (id) => { const v = structuredClone(w.records.view(id)); for (const e of v.evidence) if (e.kind === ANCHOR_KIND) for (const row of e.payload.pages) row[2] = '0'.repeat(64); return v } } })
    corrupt.bind({ sessionId: w.sessionId, taskId: w.taskId, attemptId: w.view().currentAttemptId, workspaceRoot: w.workspaceRoot })
    assert.match(corrupt.recall(w.session, { pattern: 'report_value_5 =' }), /no earlier output that left context contains/)

    // accounting: every request admitted; recall-related requests and added tokens are recorded
    const steps = w.logs.filter((e) => e.event === 'nova-request-usage' && e.kind === 'step')
    assert.equal(w.simple.metrics().requestsAdmitted, steps.length); assert.equal(w.simple.metrics().compactionsAdmitted, 1)
    assert.ok(steps.some((s) => s.continuum.recallRelated && s.continuum.estimatedAddedTokens.recallReplies > 0)); assert.ok(steps.some((s) => s.continuum.estimatedAddedTokens.record > 0))
    pass('after DSH compaction the lost instructions return once and verbatim, with a journal checkpoint; recall is exact, selectable, labelled with real freshness, this session only, journal-verified across a restart; overhead is recorded')
  })

  // ── B and C bring back only what the workspace still confirms ──
  await inNovaTask('recovery', { prompt: OBJECTIVE }, async (w) => {
    w.bashResults['node test/auth.js'] = 'TypeError\n    at check (src/auth.js:60:7)\n[exit code: 1]'
    w.bashResults['node test/billing.js'] = 'TypeError\n    at check (src/billing.js:12:7)\n[exit code: 1]'
    await w.turn(BRIEF, read('a', w.file('auth')), read('b', w.file('billing')), read('c', w.file('search')), read('d', w.file('report')), { say: 'read' })
    await w.compact()
    fs.writeFileSync(w.file('billing'), source('billing_v2'))   // changed outside the session
    const sent = await w.turn('run the tests', call('t', 'bash', { command: 'node test/auth.js' }), call('u', 'bash', { command: 'node test/billing.js' }), { say: 'seen' })
    const back = evidences(sent.at(-1))
    assert.equal(back.length, 1, 'the unchanged file’s evidence only: ' + back.map((m) => textOf(m).split('\n')[0]).join(' | '))
    const body = textOf(back[0]).split('\n')
    assert.match(body[0], /^\[continuum recovered evidence p\d+ lines 30-90\] named by a failed command\..*the file is unchanged since/)
    assert.equal(body.length - 1, 61, 'only the lines around what the failure names')
    assert.ok(w.continuum.metrics().recoveryWithheld >= 1, 'evidence of the changed file stayed out')
    // C: new Controller guidance names a file
    const [after] = await w.turn('ORCHESTRATOR GUIDANCE:\nNow align src/search.js with the check.', { say: 'ok' })
    assert.ok(evidences(after).some((m) => /named by new Controller guidance/.test(textOf(m)) && textOf(m).includes('search_value_90 ')), JSON.stringify(w.continuum.metrics()))
    pass('a failing command and new Controller guidance bring back the named part of unchanged files only; evidence of a file changed on disk is withheld')
  })

  // ── the edit guard ──
  await inNovaTask('guard', { prompt: OBJECTIVE, continuum: { toolRecovery: false, controllerRecovery: false } }, async (w) => {
    await w.turn(BRIEF, { calls: [{ id: 'a', name: 'read', args: { file_path: w.file('auth') } }, { id: 'b', name: 'read', args: { file_path: w.file('billing') } }] }, { say: 'read' })
    await w.turn('edit before any compaction', call('e0', 'edit', { file_path: w.file('auth'), old_string: 'auth_value_2 =', new_string: 'auth_value_2b =' }), { say: 'ok' })
    assert.match(w.results('e0'), /has been updated/, 'no guard while the view is in context and current')
    await w.turn('more', { calls: [{ id: 'c', name: 'read', args: { file_path: w.file('search') } }, { id: 'd', name: 'read', args: { file_path: w.file('report') } }] }, { say: 'read' })
    await w.compact()
    await w.turn('edit from memory', call('e1', 'edit', { file_path: w.file('billing'), old_string: 'billing_value_5 =', new_string: 'billing_value_5b =' }), { say: 'denied' })
    assert.match(w.results('e1'), /continuum-current-read-required: your earlier view of this file is no longer in context/)
    assert.ok(fs.readFileSync(w.file('billing'), 'utf8').includes('billing_value_5 ='), 'the file was not touched')
    await w.turn('read then edit', read('f', w.file('billing'), { offset: '1', limit: '10' }), call('e2', 'edit', { file_path: w.file('billing'), old_string: 'billing_value_50 =', new_string: 'x =' }), call('e3', 'edit', { file_path: w.file('billing'), old_string: 'billing_value_5 =', new_string: 'billing_value_5b =' }), { say: 'ok' })
    assert.match(w.results('e2'), /continuum-current-read-required/, 'a window does not cover lines it did not show')
    assert.match(w.results('e3'), /has been updated/)
    assert.equal(w.continuum.metrics().editsDenied, 2)
  })
  await inNovaTask('guard-write', { prompt: OBJECTIVE, continuum: { toolRecovery: false, controllerRecovery: false } }, async (w) => {
    await w.turn(BRIEF, { calls: [{ id: 'a', name: 'read', args: { file_path: w.file('billing') } }, { id: 'b', name: 'read', args: { file_path: w.file('search') } }, { id: 'c', name: 'read', args: { file_path: w.file('report') } }] }, { say: 'read' })
    await w.compact()
    await w.turn('overwrite', { calls: [{ id: 'w1', name: 'write', args: { file_path: w.file('search'), content: 'x' } }, { id: 'w2', name: 'write', args: { file_path: path.join(w.workspaceRoot, 'src', 'new.js'), content: 'new file' } }] }, { say: 'ok' })
    assert.match(w.results('w1'), /continuum-current-read-required/); assert.match(w.results('w2'), /has been written/, 'a file never seen is left to DSH')
    await w.turn('window then overwrite', read('g0', w.file('search'), { offset: '1', limit: '5' }), call('w0', 'write', { file_path: w.file('search'), content: 'x' }), { say: 'no' })
    assert.match(w.results('w0'), /continuum-current-read-required/, 'a window does not license overwriting the whole file')
    await w.turn('whole read then overwrite', read('g', w.file('search')), call('w3', 'write', { file_path: w.file('search'), content: 'rewritten' }), { say: 'ok' })
    assert.match(w.results('w3'), /has been written/)
    await w.turn('read billing', read('h', w.file('billing')), { say: 'ok' })
    fs.writeFileSync(w.file('billing'), source('billing_v3'))
    await w.turn('stale after an outside change', call('e4', 'edit', { file_path: w.file('billing'), old_string: 'billing_v3_value_7 =', new_string: 'y =' }), { say: 'no' })
    assert.match(w.results('e4'), /continuum-current-read-required: (this file has changed since you last saw it|your earlier view)/)
    assert.equal(w.continuum.metrics().editsDenied, 3)
    pass('a change to a file whose view left context or no longer matches the disk waits for a current read of the part being changed; new files and current views are untouched')
  })

  // ── DSH's pruner leaves a fresh recall reply whole, for a bounded time ──
  await inNovaTask('pruner', { prompt: OBJECTIVE, continuum: { protectRecallSteps: 2, protect: false, checkpoint: false, toolRecovery: false, controllerRecovery: false } }, async (w) => {
    fs.writeFileSync(w.file('auth'), source('auth', 200))
    await w.turn(BRIEF, read('a', w.file('auth')), { say: 'read' })
    const page = [...w.session.snapshotEvents()].find((e) => e.type === 'tool/result').seq
    await w.turn('recall', call('q', 'recall', { page: 'p' + page }), { say: 'got' })
    const reply = () => w.surfaceTexts().find((t) => t.startsWith('[continuum p' + page))
    assert.ok(reply().length > 8192)
    // the pruner as DSH's compaction runs it, while the reply is new
    const pruner = w.world.ctx.get('toolResultPruner')
    const readResult = () => w.surfaceTexts().find((t) => t.startsWith('<path>'))
    let changed = null
    const probe = w.world.ctx.on('agent/pre-step', async (payload, next) => { if (changed === null) changed = pruner.pruneSession(payload.agent.session); return next() })
    await w.turn('next step', { say: 'a' }); probe()
    assert.ok(changed.pruned.length >= 1 && changed.pruned.every((p) => p.callId !== 'q'), JSON.stringify(changed.pruned))
    assert.ok(!reply().includes('[... tool result middle pruned ...]'), 'the fresh recall reply is whole')
    assert.ok(readResult().includes('[... tool result middle pruned ...]'), 'every other large result is pruned as DSH does it')
    // two steps later the protection has ended
    await w.turn('later', { say: 'b' }); await w.turn('much later', { say: 'c' })
    const later = pruner.pruneSession(w.session)
    assert.ok(later.pruned.some((p) => p.callId === 'q'), 'protection is bounded: ' + JSON.stringify(later.pruned))
    assert.equal(w.world.ctx.waterfall('nova/continuum-protect', { id: 'unbound' }, () => null), null)
    pass('a new recall reply survives DSH’s pruner while the model needs it; other results are pruned as before, and the protection ends')
  })

  // ── a fault inside Continuum leaves plain DSH ──
  await inNovaTask('fault', { prompt: OBJECTIVE }, async (w) => {
    await w.turn(BRIEF, read('a', w.file('auth')), read('b', w.file('billing')), { say: 'read' }); await w.compact()
    const realView = w.records.view; w.records.view = () => { throw new Error('journal offline') }
    const [sent] = await w.turn('go', { say: 'ok' }); w.records.view = realView
    const [record] = records(sent)
    assert.ok(record && textOf(record).includes(BRIEF), 'the instructions the session itself holds are still restated')
    assert.ok(!/Phase: |Recorded |Verification: /.test(textOf(record)), 'no journal statement is made without the journal')
    assert.equal(w.continuum.metrics().errors, 0)
    pass('if the journal cannot be read, the run continues; nothing is invented')
  })

  console.log('NexusNovaContinuum: ' + passed + ' groups passed.')
}

main().then(() => { fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0) }, (e) => { console.error('FAIL: ' + (e && e.stack || e)); if (e && e.cause) console.error('CAUSE: ' + (e.cause.stack || e.cause.message)); process.exit(1) })

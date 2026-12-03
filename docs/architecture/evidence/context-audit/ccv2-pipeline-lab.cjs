'use strict'
/**
 * LABORATORY experiment: the intended Compiler V2 pipeline end to end. Production cannot run it: the durable-write switch is hard-coded off.
 * The repository's own research laboratory (tests/Ccv2ResearchRunner.cjs) copies the checkout to a temporary directory and forces the switch
 * on IN THAT COPY ONLY. Real pinned DSH events go through the shipped memory producer, compiler, ladder, packer and renderer (native
 * projection, DeepSeek route and its local tokenizer, the only production counter that ships). No network, no provider, no credential.
 *
 * Run:  NEXUS_RUNTIME_ROOT=<install> GIT_CONFIG_GLOBAL=<file with a fixture user.name/email> node docs/architecture/evidence/context-audit/ccv2-pipeline-lab.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const REPO = path.resolve(__dirname, '../../../..')
const { createLaboratory } = require(path.join(REPO, 'tests/Ccv2ResearchRunner.cjs'))
const X = require('./compaction-experiment.cjs')

const PROVIDER = 'flash-max-direct'; const MODEL = 'deepseek-v4-flash'   // a DeepSeek route of the registry with the shipped tokenizer
const NS = { taskId: 'TASK-AUDIT-A', taskInstanceId: 'task_audit_a_0001', repositoryId: 'repo-audit', checkoutId: 'co-audit' }

;(async () => {
  const counterfactual = process.argv.includes('--counterfactual')
  const lab = createLaboratory()
  if (counterfactual) {   // NOT in the shipped code: recognise DSH 0.2 tool-result messages (role 'tool', toolCallId)
    const file = path.join(lab.area, 'config/ContextCompilerShadowHostV2.cjs'); const src = fs.readFileSync(file, 'utf8')
    const from = "  const source = message.source;\n  if (isPlainObject(source) && typeof source.callId === 'string' && source.callId !== '') {"
    if (!src.includes(from)) throw new Error('counterfactual anchor missing')
    fs.writeFileSync(file, src.replace(from, "  if (message.role === 'tool' && typeof message.toolCallId === 'string') results.push(message.toolCallId);\n" + from))
  }
  // trace only, in the private copy: record where a fallback is decided and what threw
  const traces = []; global.__auditTrace = (what) => traces.push(String(what).slice(0, 300))
  { const file = path.join(lab.area, 'config/ContextCompilerActiveHostV2.cjs'); let src = fs.readFileSync(file, 'utf8')
    src = src.replace(/function legacyResult\(([^)]*)\) \{/, (m, args) => m + " global.__auditTrace && global.__auditTrace('fallback at ' + new Error().stack.split('\\n')[2].trim().replace(/\\(.*[\\/]/, '('));")
    src = src.replace(/catch \(error\) \{/g, "catch (error) { global.__auditTrace && global.__auditTrace('caught: ' + (error && error.message));")
    fs.writeFileSync(file, src)
    const active = path.join(lab.area, 'config/ContextCompilerActiveV2.cjs'); let text = fs.readFileSync(active, 'utf8')
    text = text.replace(/catch \((\w+)\) \{/g, "catch ($1) { global.__auditTrace && global.__auditTrace('active: ' + ($1 && $1.message));")
    fs.writeFileSync(active, text) }
  for (const name of ['ContextCompilerV2.cjs', 'ContextBudgetAllocatorV2.cjs', 'ContextCompressionLadderV2.cjs', 'ContextPromptLayoutV2.cjs', 'ContextPromptRendererV2.cjs']) {
    const file = path.join(lab.area, 'config', name); let src = fs.readFileSync(file, 'utf8')
    src = src.replace(/function (fail[A-Za-z]*)\(([^)]*)\) \{/g, (m, fn, args) => m + " global.__auditTrace && global.__auditTrace('" + name + " " + fn + ": ' + Array.from(arguments).join(' '));")
    fs.writeFileSync(file, src) }
  const cfg = (name) => require(path.join(lab.area, 'config', name))
  const producerV2 = cfg('ContextMemoryProducerV2.cjs'); const host = cfg('ContextCompilerActiveHostV2.cjs')
  const results = { route: PROVIDER + '/' + MODEL }
  try {
    // 1. the real DSH session of the fixture; the request of turn 4 is the one Compiler V2 would replace
    const w = await X.build({ window: 1048576, auto: false, pruner: false })
    let events = null; let request = null
    for (let i = 0; i < 2; i += 1) await w.runTurn(i)
    let early = null
    { let done = false; var offEarly = w.ctx.on('llm/stream', (options, next) => { if (!done) { done = true; early = { request: options, events: JSON.parse(JSON.stringify(w.agent.session.snapshotEvents())) } } return next() }, { global: true }) }
    await w.runTurn(2); offEarly()
    const capture = (set) => { let done = false; return w.ctx.on('llm/stream', (options, next) => { if (!done) { done = true; set(options, JSON.parse(JSON.stringify(w.agent.session.snapshotEvents()))) } return next() }, { global: true }) }
    const off = capture((o, e) => { request = o; events = e })
    await w.runTurn(3); off()
    const sessionId = String(w.agent.session.id)
    await w.ctx.fiber.dispose()

    // 2. the shipped producer over those events
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ccv2-audit-ws-'))
    fs.writeFileSync(path.join(workspace, 'limiter.ts'), 'export const x = 1\n')
    for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'base']]) execFileSync('git', a, { cwd: workspace })
    const namespace = { ...NS, sessionId, workspaceId: workspace }
    const manifest = { schemaVersion: 1, taskId: NS.taskId, taskInstanceId: NS.taskInstanceId, description: 'Fix the flaky limiter.', status: 'implementing', acceptanceCriteria: ['Tests pass.'], verification: { required: [], outcomes: [] }, failureSignatures: [], baseCommit: null }
    const produced = producerV2.replaySessionV2({ workspace, namespace, events, controllerAuthority: () => ({ manifest, authorityRecord: null }) })
    const memoryDir = producerV2.memoryDirForV2(workspace, NS.taskId)
    const shadow = cfg('ContextCompilerShadowHostV2.cjs')
    const sealed = shadow.readSealedCheckpointForTaskV2(memoryDir).sealed
    const pages = shadow.readStagedPagesV2(memoryDir, { taskId: NS.taskId, taskInstanceId: NS.taskInstanceId, sessionId }).pages || []
    const decisions = shadow.readStagedDecisionsV2(memoryDir, { taskId: NS.taskId, taskInstanceId: NS.taskInstanceId, sessionId }).decisions || []
    const tierOf = new Map(decisions.map((d) => [d.pageId || (d.subject && d.subject.pageId), d.tier]))
    results.producer = {
      events: events.length, sealedGeneration: sealed && sealed.generation, pages: pages.length, decisions: decisions.length,
      tiers: decisions.reduce((n, d) => { n[d.tier] = (n[d.tier] || 0) + 1; return n }, {}),
      checkpointConstraints: sealed ? sealed.constraints : null, checkpointDecisions: sealed ? sealed.decisions : null,
      checkpointObjective: sealed && sealed.objective, produced: produced && Object.keys(produced),
    }

    // 3. the shipped native active projection on the turn-4 request
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccv2-audit-root-'))
    fs.mkdirSync(path.join(root, 'data', 'routing'), { recursive: true })
    const bindingsPath = path.join(root, 'data', 'routing', 'session-bindings.json')
    fs.writeFileSync(bindingsPath, JSON.stringify({ schemaVersion: 1, bindings: { [sessionId]: { sessionId, ...NS, workspace, workspaceId: workspace, preset: 'aih-muse', engine: 'muse' } } }))
    const source = { sessionId, readEvent: (seq) => events[seq] || null, events: () => events }
    const live = { ...request, provider: PROVIDER, model: MODEL, reasoningEffort: 'max', routingAuthority: { source: 'controller', target: { provider: PROVIDER, model: MODEL } }, metadata: { taskId: NS.taskId, turnId: 'live' }, maxTokens: 8192, sessionId, system: request.system || '', tools: request.tools || [] }
    const policy = { mode: 'active', valid: true, target: null, safetyReserveTokens: 0 }
    const attempt = (messages, label) => {
      const started = process.hrtime.bigint()
      const outcome = host.applyActiveProjectionV2({ request: { ...live, messages }, policy, installRoot: lab.area, bindingsPath, sessionSourceFor: () => source })
      const ms = Number(process.hrtime.bigint() - started) / 1e6
      const compiled = outcome.mode === 'CCV2_COMPILED' ? outcome.request : null
      const why = outcome.decision ? Object.fromEntries(Object.entries(outcome.decision).filter(([k, v]) => v !== null && typeof v !== 'object')) : null
      if (!compiled && why) console.log('decision (' + label + '): ' + JSON.stringify(why).slice(0, 700))
      return { label, mode: outcome.mode, fallbackReason: outcome.fallbackReason || null, ms: Math.round(ms), request: compiled ? X.measure(compiled) : null, compiledText: compiled ? X.textOf(compiled.messages) : null }
    }
    results.native = X.measure(live)
    // why a projection falls back: the shipped readers and checks, one at a time
    const diagnose = (messages) => {
      const turn = shadow.extractLiveCurrentTurnV2(messages); const coverage = shadow.readStagedCoverageV2(memoryDir)
      const exact = turn.turn ? shadow.readStagedExactMaterialV2({ workspace, sealed, pages, decisions, sessionSource: source }) : { skipped: 'no-turn' }
      return { liveTurn: turn.turn ? 'found' : turn.skipped, coverageCheck: turn.turn && coverage.coverage ? shadow.checkLiveCoverageV2(messages, coverage.coverage, turn.turn.text) : coverage.skipped || 'no-coverage-file',
        uncoveredRoles: coverage.coverage ? messages.map((m, i) => (coverage.coverage.hashes.has(require('node:crypto').createHash('sha256').update(cfg('ContextCheckpointV2.cjs').canonicalJsonOf ? cfg('ContextCheckpointV2.cjs').canonicalJsonOf(m) : JSON.stringify(cfg('ContextCheckpointV2.cjs').canonicalize(m))).digest('hex')) ? null : i + ':' + m.role + ':' + ((m.source && m.source.kind) || ''))).filter(Boolean) : null,
        exactMaterial: exact.material ? 'ok' : exact.skipped }
    }
    results.diagnosis = { asBuilt: diagnose(live.messages), olderShape: diagnose(live.messages.filter((m) => m.role !== 'system')) }
    console.log('diagnosis: ' + JSON.stringify(results.diagnosis))
    results.asDshBuildsIt = attempt(live.messages, 'the request exactly as the pinned DSH built it')
    // DSH 0.2 carries the system prompt as the first message; the host was written for request.system. Retried in that older shape to see the algorithm.
    const systemText = live.messages.filter((m) => m.role === 'system').map((m) => m.content.map((c) => c.text || '').join('')).join('\n')
    live.system = systemText
    traces.length = 0
    results.olderShape = attempt(live.messages.filter((m) => m.role !== 'system'), 'system prompt moved to request.system (the pre-0.2 shape)')
    results.olderShapeTrace = traces.slice(-4)
    console.log('older-shape trace: ' + JSON.stringify(results.olderShapeTrace))
    // the same compile one turn earlier (its own producer replay), to see how much of the compiled text a prefix cache could reuse next time
    if (results.olderShape.compiledText) {
      const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ccv2-audit-ws2-'))
      fs.writeFileSync(path.join(ws2, 'limiter.ts'), 'export const x = 1\n')
      for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'base']]) execFileSync('git', a, { cwd: ws2 })
      producerV2.replaySessionV2({ workspace: ws2, namespace: { ...NS, sessionId, workspaceId: ws2 }, events: early.events, controllerAuthority: () => ({ manifest, authorityRecord: null }) })
      fs.writeFileSync(bindingsPath, JSON.stringify({ schemaVersion: 1, bindings: { [sessionId]: { sessionId, ...NS, workspace: ws2, workspaceId: ws2, preset: 'aih-muse', engine: 'muse' } } }))
      const src2 = { sessionId, readEvent: (seq) => early.events[seq] || null, events: () => early.events }
      const before = host.applyActiveProjectionV2({ request: { ...live, system: systemText, messages: early.request.messages.filter((m) => m.role !== 'system') }, policy, installRoot: lab.area, bindingsPath, sessionSourceFor: () => src2 })
      if (before.mode === 'CCV2_COMPILED') {
        const a = JSON.stringify(before.request.messages.map((m) => [m.role, m.content])); const b = results.olderShape.compiledText
        const x = X.textOf(before.request.messages); let k = 0; while (k < Math.min(x.length, b.length) && x[k] === b[k]) k += 1
        results.cacheReuseBetweenCompiledRequests = { previousCompiledChars: x.length, nextCompiledChars: b.length, commonPrefixChars: k, previousMessages: before.request.messages.length }
        console.log('prompt-cache reuse between two compiled requests: ' + k + ' of ' + x.length + ' chars identical from the start')
      } else console.log('earlier turn did not compile: ' + before.fallbackReason)
      fs.rmSync(ws2, { recursive: true, force: true })
    }
    fs.rmSync(workspace, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true })
  } finally { fs.rmSync(lab.area, { recursive: true, force: true }) }
  results.counterfactualToolResultShape = counterfactual
  fs.writeFileSync(path.join(__dirname, counterfactual ? 'ccv2-pipeline-lab-counterfactual.json' : 'ccv2-pipeline-lab.json'), JSON.stringify(results, null, 2) + '\n')
  const p = results.producer
  console.log('producer: ' + p.events + ' real DSH events -> sealed generation ' + p.sealedGeneration + ', ' + p.pages + ' pages, tiers ' + JSON.stringify(p.tiers))
  console.log('typed constraints in the sealed checkpoint: ' + JSON.stringify(p.checkpointConstraints) + ' | decisions: ' + JSON.stringify(p.checkpointDecisions))
  console.log('native request: ' + results.native.deepseekTokens + ' tokens, ' + results.native.serializedBytes + ' bytes')
  for (const r of [results.asDshBuildsIt, results.olderShape]) {
    console.log('\n' + r.label + ' -> ' + r.mode + (r.fallbackReason ? ' (' + r.fallbackReason + ')' : '') + ' in ' + r.ms + ' ms')
    if (r.request) { console.log('  compiled: ' + r.request.messages + ' messages, ' + r.request.deepseekTokens + ' tokens, ' + r.request.serializedBytes + ' bytes'); console.log('  facts kept: ' + (X.FACTS.filter((f) => r.request.facts[f]).join(' ') || 'none')); console.log('  facts lost: ' + (X.FACTS.filter((f) => !r.request.facts[f]).join(' ') || 'none')) }
  }
})().catch((error) => { console.error(error.stack); process.exit(1) })

'use strict'

/**
 * The Nova Model Registry (config/nexus/{nova-settings,model-catalog,dsh-model-transport}.cjs and the Sentry agent guard). No provider and no host:
 * a fake DSH model service. The end-to-end behaviour on the real pinned host is tests/live/NexusNovaSettings.Intercept.mjs.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const S = require('../config/nexus/nova-settings.cjs')
const { discoverCatalog } = require('../config/nexus/model-catalog.cjs')
const { createDshModelTransport } = require('../config/nexus/dsh-model-transport.cjs')
const { loadModelRoles } = require('../config/nexus/model-roles.cjs')
const { createModelPolicy } = require('../config/nexus/model-eligibility.cjs')
const { pinnedAgentGuard } = require('../config/nexus/dev/nova-dev-composition.cjs')
const KNOWN_AGENTS = require('../config/nexus/sentry-contract.cjs').AGENTS

const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-models.json'), 'utf8'))
const MIXED = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'nova-models.mixed-providers.test.json'), 'utf8'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

const LEVELS = { 'opencode-go/muse-spark-1.3-contributor': ['minimal', 'low', 'medium', 'high', 'xhigh'], 'opencode-go/glm-5.3': ['low'], 'opencode-go/kimi-k3': ['low'], 'zai-direct/glm-5.3': ['off', 'high', 'max'], 'zai-direct/glm-5.3-flash': ['off', 'high'] }
const fakeLlm = (options = {}) => ({
  listProviders: () => [{ id: 'opencode-go', name: 'OpenCode Go' }, { id: 'zai-direct', name: 'Z.ai GLM (direct)' }, { id: 'no-key', name: 'No Key' }, { id: 'broken', name: 'Broken' }],
  listModels: async (p) => { if (p === 'broken') throw new Error('boom'); if (p === 'no-key') return []; return Object.keys(LEVELS).filter((k) => k.startsWith(p + '/') && !(options.removed || []).includes(k)).map((k) => ({ provider: p, id: k.slice(p.length + 1), name: k.slice(p.length + 1), apiKeyEnv: 'LEAK_ENV', baseURL: 'https://leak.example' })) },
  resolveModelInfo: async (p, m) => ({ name: m, context: { contextWindow: 1000 }, defaultMaxTokens: p === 'opencode-go' && m.startsWith('muse') ? 131072 : undefined, baseURL: 'https://leak.example', headers: { authorization: 'LEAK' }, reasoning: (LEVELS[p + '/' + m] || []).length ? { efforts: LEVELS[p + '/' + m].map((id) => ({ id, name: id })) } : undefined }),
})
const AGENTS = (ready = ['opencode', 'deepseek', 'glm']) => ({ connected: true, agents: ['opencode', 'deepseek', 'glm'].map((id) => ({ id, name: id.toUpperCase(), ready: ready.includes(id) })) })
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nova-settings-'))
const draft = (settings) => { const c = settings.current(); return { expectedRevision: c.revision, assignments: JSON.parse(JSON.stringify(c.assignments)), sentryAgents: [...c.sentry.agents] } }

async function main() {
  // 1. discovery: DSH's catalog only, and only the named fields
  const catalog = await discoverCatalog(fakeLlm())
  assert.equal(catalog.ok, true)
  assert.deepEqual(catalog.providers.map((p) => [p.id, p.connected, p.models.length]), [['opencode-go', true, 3], ['zai-direct', true, 2], ['no-key', false, 0], ['broken', false, 0]])
  assert.doesNotMatch(JSON.stringify(catalog), /LEAK|leak\.example|apiKeyEnv|authorization/)
  assert.match(catalog.providers[3].reason, /boom/)
  const unavailable = await discoverCatalog(undefined); assert.equal(unavailable.ok, false)
  const noLevels = await discoverCatalog({ ...fakeLlm(), listModels: async () => [{ provider: 'opencode-go', id: 'x', name: 'x' }], listProviders: () => [{ id: 'opencode-go', name: 'o' }], resolveModelInfo: async () => ({ name: 'x' }), resolveCallConfig: async () => { throw new Error('does not support reasoning effort "xhigh"') } })
  assert.match(noLevels.providers[0].models[0].callProblem, /xhigh/)
  pass('discovery reads DSH\'s providers and models, reports unconnected and uncallable ones, and passes through no endpoint, header or key reference')

  // 2. defaults are the qualified configuration, per strategy and independent
  const dir = tmp(); const settings = S.createNovaSettings({ file: path.join(dir, 'model-settings.json'), document: DOC, knownAgents: KNOWN_AGENTS })
  assert.equal(settings.current().revision, 0)
  assert.deepEqual(settings.current().assignments.parallel, { orchestrator: DOC.roleRouting.orchestrator, primaryWorker: DOC.roleRouting.primaryWorker, secondaryWorker: DOC.roleRouting.secondaryWorker })
  assert.deepEqual(settings.current().sentry.agents, ['opencode'])
  assert.deepEqual(S.validateAssignments(DOC, settings.current().assignments, catalog), [])
  assert.equal(fs.existsSync(path.join(dir, 'model-settings.json')), false, 'reading writes nothing')
  pass('with nothing saved the assignments are the qualified nova-models.json routes, valid against the catalog, and nothing is written')

  // 3. save, independence of strategies, refusals
  const input = draft(settings); input.assignments.complex.orchestrator = { provider: 'opencode-go', model: 'kimi-k3' }; input.sentryAgents = ['opencode', 'glm']
  assert.deepEqual(settings.save(input, { catalog, agents: AGENTS() }), { ok: true, revision: 1 })
  const regs = settings.registries(settings.current().assignments)
  assert.equal(regs.complex.route('orchestrator').model, 'kimi-k3'); assert.equal(regs.parallel.route('orchestrator').model, 'glm-5.3')
  assert.equal(fs.statSync(path.join(dir, 'model-settings.json')).mode & 0o777, 0o600)
  assert.equal(settings.save(input, { catalog, agents: AGENTS() }).code, 'STALE_SETTINGS')
  const refused = (edit, pattern, agents = AGENTS()) => { const d = draft(settings); edit(d); const r = settings.save(d, { catalog, agents }); assert.equal(r.ok, false, String(pattern)); assert.match(JSON.stringify(r.problems), pattern) }
  refused((d) => { d.assignments.simple.primaryWorker = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high' } }, /not registered/)
  refused((d) => { d.assignments.simple.primaryWorker = { provider: 'opencode-go', model: 'glm-5.3' } }, /not eligible/)
  refused((d) => { d.assignments.shared.reviewer = { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'high' } }, /no verified reasoning effort/)
  refused((d) => { d.assignments.simple.primaryWorker.maxOutputTokens = 200000 }, /output|maxOutputTokens/)
  refused((d) => { d.assignments.simple.primaryWorker.apiKey = 'x' }, /unknown field/)
  refused((d) => { d.assignments.simple.extra = { provider: 'a', model: 'b' } }, /unknown role/)
  refused((d) => { delete d.assignments.parallel.secondaryWorker }, /no model selected/)
  refused((d) => { d.sentryAgents = [] }, /at least one/)
  refused((d) => { d.sentryAgents = ['opencode', 'opencode'] }, /unknown or repeated/)
  refused((d) => { d.sentryAgents = ['opencode', 'invented'] }, /unknown or repeated/)
  refused((d) => { d.sentryAgents = ['opencode', 'glm'] }, /GLM is not ready/, AGENTS(['opencode']))
  refused((d) => { d.sentryAgents = ['chatgpt'] }, /does not offer/)
  refused((d) => { d.sentryAgents = ['opencode'] }, /not connected/, { connected: false, agents: [] })
  assert.equal(settings.current().revision, 1, 'no refused save is stored')
  const offline = draft(settings); assert.equal(settings.save(offline, { catalog, agents: { connected: false, agents: [] } }).ok, true, 'an unchanged agent selection stays saveable while Sentry is away')
  pass('each strategy keeps its own routes; stale, unverified, ineligible, malformed and unready selections are refused with the reason and not stored')

  // 4. DSH is authoritative for what exists now
  const gone = await discoverCatalog(fakeLlm({ removed: ['opencode-go/kimi-k3'] }))
  const problems = S.validateAssignments(DOC, settings.current().assignments, gone)
  assert.deepEqual(problems.map((p) => p.slot).sort(), ['complex.orchestrator', 'shared.reviewer'])
  assert.ok(problems.every((p) => /does not declare the model/.test(p.message)))
  assert.ok(settings.snapshotProblems(settings.snapshot(), gone, AGENTS()).length === 2)
  assert.match(settings.snapshotProblems(settings.snapshot(), catalog, AGENTS(['opencode'])).join(), /GLM is not ready/)
  pass('a route DSH no longer declares, or an agent that stopped being ready, blocks a start with the exact reason; nothing is substituted')

  // 5. snapshots: pinned once, digest-checked, independent of later saves
  const snap = settings.snapshot()
  const store = { records: [], recordObservation(_who, r) { this.records.push(r) } }
  const view = { taskId: 't1', currentAttemptId: 'a1', attempts: [{ attemptId: 'a1' }], evidence: [] }
  S.recordTaskSnapshot(store, view, snap)
  assert.equal(store.records.length, 1); assert.equal(store.records[0].kind, S.SNAPSHOT_KIND)
  const pinnedView = { ...view, evidence: [{ trusted: true, kind: S.SNAPSHOT_KIND, payload: store.records[0].payload }] }
  const later = draft(settings); later.assignments.complex.orchestrator = { provider: 'opencode-go', model: 'glm-5.3' }; later.sentryAgents = ['deepseek']
  assert.equal(settings.save(later, { catalog, agents: AGENTS() }).ok, true)
  const config = settings.configForTask({ parts: () => ({ store }) }, pinnedView)
  assert.equal(config.registries.complex.route('orchestrator').model, 'kimi-k3'); assert.deepEqual(config.snapshot.sentryAgents, ['opencode', 'glm']); assert.equal(store.records.length, 1)
  S.recordTaskSnapshot(store, pinnedView, settings.snapshot()); assert.equal(store.records.length, 1, 'a pinned task is never re-pinned')
  const tampered = JSON.parse(JSON.stringify(snap)); tampered.assignments.complex.orchestrator.model = 'glm-5.3'
  assert.throws(() => S.checkedSnapshot(tampered), /does not match its digest/)
  assert.equal(S.snapshotOfTask({ evidence: [{ trusted: false, kind: S.SNAPSHOT_KIND, payload: store.records[0].payload }] }), null, 'an untrusted record pins nothing')
  pass('a task keeps the snapshot of its lifecycle through later saves; a changed or untrusted record is refused')

  // 6. a damaged file is an error, never silently the defaults
  fs.writeFileSync(path.join(dir, 'model-settings.json'), '{"schema":"nexus.nova-model-settings/1"')
  assert.throws(() => settings.current(), /damaged/); assert.throws(() => settings.snapshot(), /damaged/)
  assert.match(settings.view(catalog, AGENTS()).unreadable, /damaged/)
  settings.reset(); assert.deepEqual(settings.current().sentry.agents, ['opencode'])
  pass('a damaged settings file stops lifecycles and is reported until the user resets it')

  // 7. mixed providers resolve per strategy (TEST eligibility), with effort and cap carried into the route
  const mixed = S.createNovaSettings({ file: path.join(tmp(), 'm.json'), document: MIXED, knownAgents: KNOWN_AGENTS })
  const m = draft(mixed); m.assignments.complex.orchestrator = { provider: 'zai-direct', model: 'glm-5.3', reasoningEffort: 'max', maxOutputTokens: 9000 }; m.assignments.parallel.secondaryWorker = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high' }
  assert.equal(mixed.save(m, { catalog, agents: AGENTS() }).ok, true)
  const mr = mixed.registries(mixed.current().assignments)
  assert.deepEqual(mr.complex.route('orchestrator'), { role: 'orchestrator', provider: 'zai-direct', model: 'glm-5.3', reasoningEffort: 'max', maxOutputTokens: 9000 })
  assert.equal(mr.parallel.route('secondaryWorker').provider, 'zai-direct'); assert.equal(mr.simple.route('primaryWorker').provider, 'opencode-go')
  const choices = mixed.view(catalog, AGENTS()).slots['parallel.secondaryWorker'].choices['zai-direct\nglm-5.3-flash']
  assert.deepEqual([choices.eligible, choices.reasoningLevels], [true, ['high']])
  pass('mixed-provider assignments resolve per strategy with their own effort and output limit')

  // 8. the DSH transport: exact request, no hidden default, honest failure classes
  const sent = []
  const streamOf = (chunks, thrown) => ({ stream: (o) => { sent.push(o); return (async function* () { if (thrown) throw thrown; for (const c of chunks) yield c })() } })
  const call = (llm, extra) => createDshModelTransport({ llm: () => llm }).call({ provider: 'p', model: 'm', input: 'hello', maxOutputTokens: 77, sessionId: 'plan-1', ...extra })
  const good = await call(streamOf([{ type: 'text-delta', text: '{"a":' }, { type: 'text-delta', text: '1}' }, { type: 'usage', usage: { inputTokens: 3, cacheReadTokens: 2, outputTokens: 4 } }, { type: 'finish', reason: { kind: 'stop' } }]), { reasoningEffort: 'low' })
  assert.equal(good.text, '{"a":1}'); assert.deepEqual(good.usage.tokens, { input: 5, output: 4, source: 'provider', detail: { uncachedInput: 3, cacheRead: 2, cacheWrite: null, reasoning: null } })
  assert.deepEqual([sent[0].provider, sent[0].model, sent[0].reasoningEffort, sent[0].maxTokens, sent[0].messages.length], ['p', 'm', 'low', 77, 1])
  assert.match(sent[0].sessionId, /^nova_ctl_[0-9a-f]{24}$/); assert.equal(sent[0].tools, undefined)
  await assert.rejects(call(streamOf([], Object.assign(new Error('no key'), { code: 'MISSING_CREDENTIAL' }))), (e) => e.notSent === true)
  await assert.rejects(call(streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'x' } } }])), (e) => e.notSent === true)
  assert.deepEqual(await call(streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'x', status: 401 } } }])), { ok: false, status: 401, error: 'AUTH' })
  await assert.rejects(call(streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK', message: 'Bearer abcdefghij123456 hung up' } } }])), (e) => !e.notSent && !/abcdefghij/.test(e.message))
  await assert.rejects(call(streamOf([{ type: 'text-delta', text: 'half' }])), (e) => !e.notSent)
  await assert.rejects(createDshModelTransport({ llm: () => undefined }).call({ provider: 'p', model: 'm', input: 'x', maxOutputTokens: 20 }), (e) => e.notSent === true)
  pass('controller calls go to DSH with exactly the route, effort and cap; unsent, refused and uncertain outcomes stay distinct and keys are scrubbed')

  // 9. the Sentry guard: only the feature's pinned agents, all of them
  const guard = pinnedAgentGuard(() => ['opencode', 'glm', 'deepseek'], (project) => (project === 'p1' ? ['opencode', 'glm'] : project === 'p2' ? ['claude'] : null))
  assert.equal(guard('runStart', [{ projectId: 'p1', agents: ['glm', 'opencode'] }]), null)
  assert.match(guard('runStart', [{ projectId: 'p1', agents: ['opencode'] }]), /exactly the pinned/)
  assert.match(guard('runStart', [{ projectId: 'p1', agents: ['opencode', 'glm', 'deepseek'] }]), /exactly the pinned/)
  assert.equal(guard('runRetest', [{ projectId: 'p1', who: 'all', agents: ['opencode', 'glm'] }]), null)
  assert.match(guard('runRetest', [{ projectId: 'p1', who: 'reporter' }]), /who all/)
  assert.match(guard('runRetest', [{ projectId: 'p1', who: 'all', agents: ['glm'] }]), /exactly|who all/)
  assert.match(guard('runStart', [{ projectId: 'p2', agents: ['claude'] }]), /not offered/)
  assert.match(guard('runStart', [{ projectId: 'unknown', agents: ['opencode'] }]), /no pinned/)
  assert.equal(guard('runStatus', ['x']), null)
  pass('every Sentry start and retest must name exactly the agents pinned to its feature, all of them offered by the connected runtime')

  // 10. Engineering's routing guard: a session-less Nova controller call passes; a real session carrying the prefix is checked like any other
  const sessions = new Map()
  let listener = null
  const guardCtx = { on(name, fn) { if (name === 'llm/stream') listener = fn }, get: (name) => (name === 'sessions' ? sessions : undefined) }
  Object.defineProperty(guardCtx, 'sessions', { get() { throw new Error('cannot get property "sessions" without inject') } })   // as in DSH's plugin scope
  require('../config/Routing-Integrity.cjs').apply(guardCtx)
  const controllerId = 'nova_ctl_' + 'a'.repeat(24)
  assert.equal(listener({ sessionId: controllerId, provider: 'p', model: 'm' }, () => 'passed'), 'passed')
  sessions.set(controllerId, { header: { agentPreset: 'aih-muse' } })
  let reached = false
  assert.throws(() => listener({ sessionId: controllerId, provider: 'p', model: 'm' }, () => { reached = true }))
  assert.equal(reached, false, 'a real session with the prefix does not skip the guard')
  assert.throws(() => listener({ sessionId: 'some-other-unknown-id', provider: 'p', model: 'm' }, () => { reached = true }), 'any other unknown id behaves as before')
  assert.equal(reached, false)
  pass('the Engineering routing guard lets only a session-less Nova controller call through')

  // ── the DEVELOPMENT policy: verification optional ──────────────────────────────────────────────────────────────────
  // a provider and models no Nova file has ever heard of, newly configured in DSH
  const ACME = { 'acme-coder': { levels: ['low', 'high'], cap: null }, 'acme-mid': { levels: ['low', 'medium'], cap: 16000 }, 'acme-plain': { levels: [], cap: null } }
  const base = fakeLlm()
  const acmeLlm = { listProviders: () => [...base.listProviders(), { id: 'acme-direct', name: 'Acme' }], listModels: async (p) => (p === 'acme-direct' ? Object.keys(ACME).map((id) => ({ provider: p, id, name: id })) : base.listModels(p)),
    resolveModelInfo: async (p, m) => (p === 'acme-direct' ? { name: m, context: { contextWindow: 64000 }, ...(ACME[m].cap ? { defaultMaxTokens: ACME[m].cap } : {}), ...(ACME[m].levels.length ? { reasoning: { efforts: ACME[m].levels.map((id) => ({ id, name: id })) } } : {}) } : base.resolveModelInfo(p, m)) }
  const live = await discoverCatalog(acmeLlm)
  const strict = S.createNovaSettings({ file: path.join(tmp(), 's.json'), document: DOC, knownAgents: KNOWN_AGENTS })
  const open_ = S.createNovaSettings({ file: path.join(tmp(), 'o.json'), document: DOC, knownAgents: KNOWN_AGENTS, verification: 'optional' })
  const acme = (model, extra) => ({ provider: 'acme-direct', model, ...extra })
  const strictChoice = strict.view(live, AGENTS()).slots['shared.reviewer'].choices['acme-direct\nacme-coder']
  assert.deepEqual([strictChoice.eligible, strictChoice.reason], [false, 'configured in DSH, not verified for Nova'])
  const openView = open_.view(live, AGENTS())
  assert.equal(openView.verification, 'optional'); assert.equal(strict.view(live, AGENTS()).verification, 'required')
  for (const [slot, state] of Object.entries(openView.slots)) for (const [key, choice] of Object.entries(state.choices)) assert.equal(choice.eligible, true, slot + ' ' + key + ': ' + choice.reason)
  assert.equal(openView.slots['simple.primaryWorker'].choices['opencode-go\nmuse-spark-1.3-contributor'].verified, true)
  assert.equal(openView.slots['simple.primaryWorker'].choices['opencode-go\nglm-5.3'].verified, false, 'a worker without recorded tool calling is only labelled')
  assert.equal(openView.slots['shared.reviewer'].choices['acme-direct\nacme-plain'].verified, false)
  assert.deepEqual(openView.slots['shared.reviewer'].choices['acme-direct\nacme-coder'].reasoningLevels, ['low', 'high'], 'the levels are DSH\'s')
  pass('optional verification: every model DSH lists is selectable for every role, labelled unverified where Nova has no record; the strict default refuses the same models')

  const everyRole = (d) => { d.assignments = { shared: { classifier: acme('acme-plain'), reviewer: acme('acme-coder', { reasoningEffort: 'high' }) }, simple: { primaryWorker: acme('acme-mid') }, complex: { orchestrator: acme('acme-coder'), primaryWorker: acme('acme-coder', { reasoningEffort: 'high' }) }, parallel: { orchestrator: acme('acme-mid'), primaryWorker: { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'low' }, secondaryWorker: acme('acme-plain') } } }
  const blocked = (edit, pattern) => { const d = draft(open_); everyRole(d); edit(d); const r = open_.save(d, { catalog: live, agents: AGENTS() }); assert.equal(r.ok, false, String(pattern)); assert.match(JSON.stringify(r.problems), pattern) }
  blocked((d) => { d.assignments.simple.primaryWorker = acme('no-such-model') }, /does not declare the model/)
  blocked((d) => { d.assignments.simple.primaryWorker = { provider: 'no-such-provider', model: 'x' } }, /no configured provider/)
  blocked((d) => { d.assignments.simple.primaryWorker = { provider: 'no-key', model: 'x' } }, /not connected/)
  blocked((d) => { d.assignments.complex.primaryWorker = acme('acme-coder') }, /choose a reasoning level for this worker: DSH offers low, high/)
  blocked((d) => { d.assignments.shared.reviewer = acme('acme-coder', { reasoningEffort: 'max' }) }, /DSH offers no `max`/)
  blocked((d) => { d.assignments.shared.classifier = acme('acme-plain', { reasoningEffort: 'low' }) }, /DSH offers no `low`/)
  blocked((d) => { d.assignments.simple.primaryWorker = acme('acme-mid', { maxOutputTokens: 20000 }) }, /above the 16000/)
  blocked((d) => { d.assignments.simple.primaryWorker = { provider: 'opencode-go', model: 'muse-spark-1.3-contributor', maxOutputTokens: 200000 } }, /output limit|maxOutputTokens/)
  const ok = draft(open_); everyRole(ok); assert.equal(open_.save(ok, { catalog: live, agents: AGENTS() }).ok, true)
  pass('what stays enforced: the model and a connected provider must exist in DSH, reasoning levels and output limits must be DSH\'s, recorded limits hold')

  // recorded provider authorization is unchanged by the policy
  for (const [edit, pattern] of [[(d) => { d.providers['opencode-go'].authorizedRoles = d.providers['opencode-go'].authorizedRoles.filter((r) => r !== 'reviewer'); for (const m of d.models) m.roles = m.roles.filter((r) => r !== 'reviewer') }, /not authorized for this role/], [(d) => { d.providers['opencode-go'].authorizedStrategies = ['simple', 'complex'] }, /not authorized for strategy parallel/], [(d) => { d.activeProviders.complex = [] }, /not in the active provider pool of strategy complex/]]) {
    const doc = JSON.parse(JSON.stringify(DOC)); edit(doc)
    assert.match(S.validateAssignments(doc, S.defaultAssignments(DOC), live, 'optional').map((p) => p.message).join(' '), pattern)
  }
  pass('a provider Nova records keeps its role, strategy and pool authorization')

  // a task pins explicit values: what DSH offers for unverified routes, and exactly the old behaviour for verified ones
  const snapNew = open_.snapshot(live)
  assert.deepEqual(snapNew.assignments.simple.primaryWorker, acme('acme-mid', { reasoningEffort: 'medium', maxOutputTokens: 16000 }))
  assert.deepEqual(snapNew.assignments.complex.orchestrator, acme('acme-coder', { reasoningEffort: 'low' }))
  // a role that asks for more output than DSH declares gets DSH's limit (orchestrator 24,576 > 16,000); one that asks for less is untouched
  assert.deepEqual(snapNew.assignments.parallel.orchestrator, acme('acme-mid', { reasoningEffort: 'low', maxOutputTokens: 16000 }))
  assert.deepEqual(S.resolveDefaults(DOC, { ...snapNew.assignments, shared: { classifier: acme('acme-mid'), reviewer: acme('acme-mid') } }, live).shared, { classifier: acme('acme-mid', { reasoningEffort: 'low' }), reviewer: acme('acme-mid', { reasoningEffort: 'low' }) })
  assert.deepEqual(snapNew.assignments.shared.classifier, acme('acme-plain'), 'no level exists, so none is invented')
  const fresh = S.createNovaSettings({ file: path.join(tmp(), 'f.json'), document: DOC, knownAgents: KNOWN_AGENTS, verification: 'optional' })
  assert.deepEqual(fresh.snapshot(live).assignments, strict.snapshot().assignments, 'the qualified defaults are pinned exactly as before')
  assert.deepEqual(open_.snapshotProblems(snapNew, live, AGENTS()), [])
  const pinnedRegs = open_.registries(snapNew.assignments)
  assert.deepEqual(pinnedRegs.simple.route('primaryWorker'), { role: 'primaryWorker', provider: 'acme-direct', model: 'acme-mid', reasoningEffort: 'medium', maxOutputTokens: 16000 })
  assert.deepEqual(pinnedRegs.parallel.route('secondaryWorker'), { role: 'secondaryWorker', provider: 'acme-direct', model: 'acme-plain', reasoningEffort: null, maxOutputTokens: 32768 })
  assert.equal(pinnedRegs.simple.reviewerPolicy().reasoningEffort, 'high'); assert.equal(pinnedRegs.simple.classifierPolicy().reasoningEffort, null)
  const orch = pinnedRegs.complex.route('orchestrator')
  assert.equal(pinnedRegs.complex.reasoningEffort('orchestrator', 'low', orch), true); assert.equal(pinnedRegs.complex.reasoningEffort('orchestrator', 'high', orch), false, 'only the level the route names is requested from an unverified model')
  assert.equal(pinnedRegs.simple.supports('reviewer', 'json-object', pinnedRegs.simple.route('reviewer')), false, 'no capability is claimed for an unverified model')
  assert.equal(loadModelRoles({ ...DOC, roleRouting: { ...snapNew.assignments.shared, ...snapNew.assignments.simple } }, { strategy: 'simple' }).ok, false, 'without the option the production rule refuses it')
  assert.throws(() => loadModelRoles(DOC, { verification: 'off' }), /unknown verification policy/)
  assert.equal(JSON.stringify(DOC).includes('acme'), false, 'nova-models.json was not touched')
  pass('a newly configured model resolves to explicit pinned targets without any nova-models.json record; the default resolver still refuses it')

  // N02 admission under the same policy
  const catalogEntries = loadModelRoles(DOC).catalog()
  const declared = (p, m) => (p === 'acme-direct' && ACME[m] ? { contextTokens: 64000, maxOutputTokens: ACME[m].cap, usageReporting: 'partial', billing: 'unknown' } : null)
  const ask = (policy, o) => { const r = policy.check({ provider: 'acme-direct', model: 'acme-mid', role: 'engineer', requiredCapabilities: ['tool-calling'], maxOutputTokens: 8000, inputTokensUpperBound: 1000, ...o }); return r.ok ? 'ok' : r.reason }
  const production = createModelPolicy({ catalog: catalogEntries, declared })
  assert.equal(ask(production), 'model-unknown', 'the default policy ignores declared routes')
  assert.equal(ask(production, { provider: 'opencode-go', model: 'glm-5.3' }), 'role-not-permitted-for-model')
  const dev = createModelPolicy({ catalog: catalogEntries, verification: 'optional', declared })
  assert.equal(ask(dev), 'ok'); assert.equal(ask(dev, { provider: 'opencode-go', model: 'glm-5.3' }), 'ok')
  assert.equal(ask(dev, { model: 'no-such-model' }), 'model-unknown'); assert.equal(ask(dev, { maxOutputTokens: 17000 }), 'output-exceeds-model-limit'); assert.equal(ask(dev, { inputTokensUpperBound: 60000 }), 'context-exceeds-model-limit')
  assert.equal(ask(dev, { requiredCapabilities: ['made-up'] }), 'capability-unknown:made-up')
  dev.setRestrictions({ denyProviders: ['acme-direct'] }); assert.equal(ask(dev), 'provider-restricted'); dev.setRestrictions({})
  dev.revoke('acme-direct', 'acme-mid'); assert.equal(ask(dev), 'eligibility-revoked')
  assert.equal(dev.check({ provider: 'acme-direct', model: 'acme-mid', role: 'engineer' }).ok, false)
  pass('admission: only DSH-declared unrecorded routes are admitted in development; existence, limits, restrictions and revocation still apply; the default policy is unchanged')

  console.log('NexusNovaSettings: ' + passed + ' groups passed.')
}

main().catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

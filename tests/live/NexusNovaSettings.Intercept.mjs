// End-to-end check of the Nova Model Registry on a REAL pinned DSH host in `intercepted` mode (scripts/Prepare-NovaDevHost.sh, start.sh --nova-intercept):
// real DSH catalog, real Settings route, native Nova chat, real strategy wiring and DSH provider adapters. Every provider request is answered by
// tests/lib/NovaProviderIntercept.cjs, which records what the request asked for. Sentry is the project's fake runtime. Nothing leaves the machine.
//
//   node tests/live/NexusNovaSettings.Intercept.mjs <host dir> <port> <phase> <observations.json>
//
// Phases (each after a host start the driver script performs): defaults (production eligibility), mixed, complex, parallel (a TEST eligibility
// fixture that also verifies two zai-direct routes), revoked (production eligibility again, with a saved zai-direct assignment).
// The owner launch token is read from the host log in-process and never printed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const [host, port, phase, outFile] = process.argv.slice(2)
const data = path.join(host, 'root', 'data'); const nova = path.join(data, 'nexus', 'nova')
const launch = new RegExp('http://127\\.0\\.0\\.1:' + port + '/\\?token=[A-Za-z0-9_-]+').exec(fs.readFileSync(path.join(host, 'dsh.out.log'), 'utf8'))
if (!launch) { console.error('the host has not printed its launch URL yet'); process.exit(3) }
const minted = await fetch(launch[0], { redirect: 'manual' })
const base = 'http://127.0.0.1:' + port
const headers = { 'content-type': 'application/json', cookie: (minted.headers.get('set-cookie') || '').split(';')[0], origin: base }
const request = async (p, body) => { const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) }); const text = await r.text(); let json = null; try { json = JSON.parse(text) } catch { json = null } return { status: r.status, text, json } }
const api = async (method, args) => (await request('/api/' + method, { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request: args } } })).json.result
const wait = async (fn, label, ms = 120000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout: ' + label); await new Promise((r) => setTimeout(r, 300)) } }

const observations = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : { schema: 'nexus.nova-settings-intercept/1', phases: {} }
const seen = { checks: [], lifecycles: {} }
const check = (label) => { seen.checks.push(label); console.log('PASS: ' + label) }

// ── Settings through the same route the page uses ──
const FORBIDDEN = /nx-intercept-placeholder|apiKey|authorization|Bearer |baseURL|https?:\/\/|_API_KEY/i
let replies = 0
const settings = async () => { const r = await request('/nexus/nova-chat/settings'); replies += 1; assert.doesNotMatch(r.text, FORBIDDEN, 'no credential or endpoint in the settings reply'); return r.json.data }
const post = async (body) => { const r = await request('/nexus/nova-chat/settings', body); replies += 1; assert.doesNotMatch(r.text, FORBIDDEN); return r }
const draft = (view) => { const assignments = {}; for (const [slot, s] of Object.entries(view.slots)) { const [g, role] = slot.split('.'); (assignments[g] ||= {})[role] = { ...s.value } } return { assignments, sentryAgents: [...view.sentry.selected] } }
const save = async (edit) => { const view = await settings(); const d = draft(view); edit(d); return post({ action: 'save', expectedRevision: view.revision, ...d }) }
const saved = async (edit, label) => { const r = await save(edit); assert.equal(r.status, 200, label + ': ' + r.text.slice(0, 600)); return r.json.data }

// ── the fake Sentry runtime's offer ──
const fakeState = path.join(nova, 'dev-sentry', 'state.json')
const NAMES = { opencode: 'OpenCode QA Agent', deepseek: 'DeepSeek QA Agent', glm: 'GLM QA Agent', chatgpt: 'ChatGPT QA Agent', claude: 'Claude QA Agent' }
const fakeOffer = (ids, unready = []) => { const s = JSON.parse(fs.readFileSync(fakeState, 'utf8')); s.agentIds = ids; s.agentNames = NAMES; s.faults.unconfiguredAgents = unready; fs.writeFileSync(fakeState, JSON.stringify(s)) }

// ── what actually reached the provider position, and what Sentry was actually asked ──
const requestLog = path.join(host, 'intercept', 'requests.jsonl')
const requests = () => fs.readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
const rows = (list) => [...new Set(list.filter((r) => !r.refused).map((r) => [r.role, r.host, r.model, r.reasoningEffort, r.maxOutputTokens, r.key].join(' | ')))].sort()
const cliLog = () => { try { return fs.readFileSync(path.join(nova, 'sentry-cli-evidence.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }
const ledger = (fid) => fs.readFileSync(path.join(nova, 'sentry', 'features', fid, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)

let repo = 0
function workspace(name) {
  const dir = path.join(host, 'workspace', phase + '-' + name + '-' + (++repo))
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.join(dir, 'test'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'add.js'), 'exports.add = (a, b) => a - b\n'); fs.writeFileSync(path.join(dir, 'test', 'smoke.test.js'), "console.log('smoke ok')\n"); fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"calc","version":"1.0.0"}\n')
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'base']]) execFileSync('git', args, { cwd: dir })
  return dir
}
/** One task through the native Nova chat. `during` runs while the first worker request is held at the provider. */
async function novaTask(name, prompt, { during, expectRefusal } = {}) {
  const dir = workspace(name)
  const registered = await api('workspace/create', { path: dir }); const workspaceId = registered.value.workspace.workspaceId
  const created = await api('session/create', { workspaceId, agentPreset: 'aih-nova-worker' }); const sessionId = created.value.sessionId
  const mode = await request('/nexus/nova-chat/conversation', { sessionId, enabled: true }); assert.ok(mode.json.ok, mode.text)
  const before = requests().length; const cliBefore = cliLog().length
  const holdFile = path.join(host, 'intercept', 'hold'); if (during) fs.writeFileSync(holdFile, 'x')
  await api('session/prompt', { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: prompt + ' (case ' + name + ')' }] })
  const view = async () => (await request('/nexus/nova-chat/conversation?sessionId=' + sessionId)).json.data
  if (during) { await wait(async () => requests().slice(before).some((r) => r.role.startsWith('worker')), name + ': a worker request is held at the provider'); await during(); fs.rmSync(holdFile, { force: true }) }
  const run = await wait(async () => { const v = await view(); const r = v.runs[v.runs.length - 1]; return r && (r.refusal || ['accepted', 'rejected', 'failed', 'blocked', 'held', 'waiting-operator', 'refused-start', 'integrity-error'].includes(r.phase) || r.state === 'refused') ? r : null }, name + ': the lifecycle ends', 180000)
  const mine = requests().slice(before); const cli = cliLog().slice(cliBefore)
  if (expectRefusal) { assert.ok(run.refusal, name + ' is refused: ' + JSON.stringify(run)); return { run, mine, cli } }
  assert.equal(run.phase, 'accepted', name + ': ' + JSON.stringify(run) + ' ' + JSON.stringify(rows(mine)))
  const intake = JSON.parse(fs.readFileSync(path.join(nova, 'lifecycle', run.featureId, 'intake.json'), 'utf8'))
  const entries = ledger(run.featureId)
  const plans = entries.filter((e) => e.type === 'plan_recorded').map((e) => ({ key: e.attemptKey, profile: e.profile, agents: e.plan.agents }))
  const retests = entries.filter((e) => e.type === 'retest_planned').map((e) => ({ who: e.who, agents: e.agents }))
  const sent = cli.filter((c) => c.method === 'runStart' || c.method === 'runRetest').map((c) => ({ method: c.method, agents: c.request.agents, who: c.request.who, refused: Boolean(c.policyRefused) }))
  const summary = { featureId: run.featureId, settingsRevision: intake.settings.revision, pinnedAgents: intake.settings.sentryAgents, repairCycles: entries.filter((e) => e.type === 'repair_cycle_started').length, requests: rows(mine), sentryPlans: plans, sentryRetests: retests, sentryCalls: sent }
  seen.lifecycles[name] = summary
  return { run, mine, cli, intake, entries, plans, retests, sent, summary }
}
const sameSet = (a, b) => assert.deepEqual([...a].sort(), [...b].sort())
/** Every Sentry step of one feature (verification, retests, revalidation, final QA) was asked for exactly `agents`. */
function onlyAgents(r, agents, label) {
  assert.ok(r.sent.length >= 1 && r.plans.length >= 1, label + ': Sentry was asked'); assert.ok(r.sent.every((c) => !c.refused), label + ': no call was refused by the guard')
  for (const p of r.plans) sameSet(p.agents, agents)
  for (const c of r.sent) sameSet(c.agents, agents)
  for (const t of r.retests) sameSet(t.agents, agents)
}
const workerRows = (r) => r.summary.requests.filter((x) => x.startsWith('worker'))
const route = (role, hostName, model, effort, cap, key) => [role, hostName, model, effort, cap, key].join(' | ')
const OPENCODE = 'opencode.ai'; const ZAI = 'api.z.ai'; const OK = 'opencode placeholder'; const ZK = 'zai placeholder'
const MUSE = 'muse-spark-1.3-contributor'
// DSH's `zai-direct` route declares no `reasoning_effort` support, so its adapter sends any chosen level (`high` or `max`) as `thinking: enabled`
const ZAI_HIGH = 'thinking:enabled'; const ZAI_MAX = 'thinking:enabled'

if (phase === 'defaults') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt'])
  const view = await settings()
  const providers = Object.fromEntries(view.catalog.providers.map((p) => [p.id, p.models]))
  assert.equal(providers['opencode-go'], 3); assert.equal(providers['zai-direct'], 2)
  const glm = view.models.filter((m) => m.model === 'glm-5.3'); assert.deepEqual(glm.map((m) => m.provider).sort(), ['opencode-go', 'zai-direct'])
  assert.ok(Object.values(view.slots).every((s) => s.problem === null)); assert.equal(view.isDefault, true)
  check('the DSH catalog fills Settings: ' + view.models.length + ' models; glm-5.3 from two providers is two separate routes; the qualified defaults are valid')
  for (const slot of Object.values(view.slots)) for (const [key, choice] of Object.entries(slot.choices)) if (key.startsWith('zai-direct')) assert.deepEqual([choice.eligible, choice.reason], [false, 'configured in DSH, not verified for Nova'])
  const refused = await save((d) => { d.assignments.simple.primaryWorker = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high' } })
  assert.equal(refused.status, 409); assert.match(refused.text, /not registered/)
  const unknown = await save((d) => { d.assignments.shared.reviewer = { provider: 'opencode-go', model: 'no-such-model' } }); assert.equal(unknown.status, 409)
  const badEffort = await save((d) => { d.assignments.shared.reviewer.reasoningEffort = 'high' }); assert.equal(badEffort.status, 409); assert.match(badEffort.text, /no verified reasoning effort/)
  const empty = await save((d) => { d.sentryAgents = [] }); assert.equal(empty.status, 409); assert.match(empty.text, /at least one/)
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt'], ['glm'])
  const unready = await save((d) => { d.sentryAgents = ['opencode', 'glm'] }); assert.equal(unready.status, 409); assert.match(unready.text, /not ready/)
  assert.equal((await settings()).sentry.agents.find((a) => a.id === 'glm').ready, false)
  const stale = await post({ action: 'save', expectedRevision: 99, ...draft(await settings()) }); assert.match(stale.text, /STALE_SETTINGS/)
  assert.equal((await settings()).revision, 0, 'nothing refused was stored')
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt'])
  check('saving is refused for a route Nova has not verified, an unknown model, an unverified effort, an empty or unready Sentry selection and a stale page')

  // Settings change while a lifecycle is running: it keeps what it started with
  const first = await novaTask('one-agent', 'Fix add.js so add returns the sum [[defect]]', { during: async () => {
    await saved((d) => { d.assignments.simple.primaryWorker.reasoningEffort = 'high'; d.assignments.shared.reviewer = { provider: 'opencode-go', model: 'glm-5.3' }; d.sentryAgents = ['opencode', 'deepseek', 'glm'] }, 'change during a run')
  } })
  assert.equal(first.summary.repairCycles, 1); assert.equal(first.summary.settingsRevision, 0)
  sameSet(workerRows(first), [route('worker', OPENCODE, MUSE, 'medium', 32768, OK), route('worker (repair)', OPENCODE, MUSE, 'medium', 32768, OK)])
  assert.ok(first.summary.requests.includes(route('reviewer', OPENCODE, 'kimi-k3', 'low', 8192, OK)), JSON.stringify(first.summary.requests))
  assert.ok(!first.mine.some((r) => r.role === 'reviewer' && r.model !== 'kimi-k3'))
  onlyAgents(first, ['opencode'], 'one agent')
  check('Simple with one Sentry agent: defect, repair, retest, final QA and acceptance; settings changed mid-run changed neither its models (repair included) nor its Sentry agents')

  // an unrelated Engineering profile change, then a new task with the new settings
  const profile = await request('/nexus/engineering-profile-action.json', { action: 'select', profileId: 'muse-spark-1.3-contributor' }); assert.ok(profile.json && profile.json.ok, profile.text)
  const several = await novaTask('several-agents', 'Fix add.js so add returns the sum [[defect]]')
  assert.equal(several.summary.settingsRevision, 1)
  sameSet(workerRows(several), [route('worker', OPENCODE, MUSE, 'high', 32768, OK), route('worker (repair)', OPENCODE, MUSE, 'high', 32768, OK)])
  assert.ok(several.summary.requests.includes(route('reviewer', OPENCODE, 'glm-5.3', 'low', 8192, OK)), JSON.stringify(several.summary.requests))
  onlyAgents(several, ['opencode', 'deepseek', 'glm'], 'three agents')
  assert.ok(!requests().some((r) => /meta\.ai/.test(r.host)), 'no request ever went to the Engineering profile provider')
  check('a new task uses the saved settings (effort high, other reviewer, three Sentry agents on every run and retest); an Engineering profile switch changed nothing')

  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt'], ['deepseek'])
  const blocked = await novaTask('unavailable-agent', 'Fix add.js', { expectRefusal: true })
  assert.match(JSON.stringify(blocked.run.refusal), /MODEL_SETTINGS_INVALID/); assert.match(JSON.stringify(blocked.run.refusal), /not ready/)
  assert.equal(blocked.mine.length, 0, 'no model request'); assert.equal(blocked.cli.filter((c) => c.method === 'runStart').length, 0, 'no Sentry run')
  seen.unavailableAgentRefusal = blocked.run.refusal
  check('a selected agent that stopped being ready refuses the next task before any model or Sentry call; coverage is not reduced')

  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  await saved((d) => { d.sentryAgents = ['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'] }, 'select all')
  const all = await novaTask('all-agents', 'Fix add.js so add returns the sum [[defect]]')
  onlyAgents(all, ['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'], 'all agents')
  check('all five agents the runtime offers: every run, retest and final QA names exactly those five')
  seen.settingsAtEnd = JSON.parse(fs.readFileSync(path.join(nova, 'model-settings.json'), 'utf8'))
}

if (phase === 'mixed') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  const view = await settings()
  assert.equal(view.revision, observations.phases.defaults.settingsAtEnd.revision); assert.deepEqual(draft(view).assignments, observations.phases.defaults.settingsAtEnd.assignments); sameSet(view.sentry.selected, observations.phases.defaults.settingsAtEnd.sentry.agents)
  check('saved assignments and Sentry selection survived a host restart')
  await saved((d) => { d.assignments.simple.primaryWorker = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high', maxOutputTokens: 12000 }; d.sentryAgents = ['opencode', 'glm'] }, 'zai worker')
  const mixed = await novaTask('mixed-simple', 'Fix add.js so add returns the sum [[defect]]')
  sameSet(workerRows(mixed), [route('worker', ZAI, 'glm-5.3-flash', ZAI_HIGH, 12000, ZK), route('worker (repair)', ZAI, 'glm-5.3-flash', ZAI_HIGH, 12000, ZK)])
  assert.ok(mixed.mine.filter((r) => r.role === 'reviewer').every((r) => r.host === OPENCODE && r.key === OK))
  onlyAgents(mixed, ['opencode', 'glm'], 'two agents')
  check('mixed providers on the wire: the worker and its repair at api.z.ai with the Z.ai key and the chosen effort and limit; the reviewer at opencode.ai with the OpenCode key')
}

if (phase === 'complex') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  await saved((d) => { d.assignments.complex.orchestrator = { provider: 'zai-direct', model: 'glm-5.3', reasoningEffort: 'max' }; d.assignments.complex.primaryWorker = { provider: 'opencode-go', model: MUSE, reasoningEffort: 'low' } }, 'complex')
  const complex = await novaTask('complex', 'Fix add.js so add returns the sum')
  const orchestrator = complex.mine.filter((r) => r.role.startsWith('orchestrator'))
  assert.ok(orchestrator.length >= 2 && orchestrator.every((r) => r.host === ZAI && r.model === 'glm-5.3' && r.reasoningEffort === ZAI_MAX && r.key === ZK), JSON.stringify(rows(orchestrator)))
  sameSet(workerRows(complex), [route('worker', OPENCODE, MUSE, 'low', 32768, OK)])
  check('Complex: orchestrator on zai-direct/glm-5.3 (chosen level max, sent by DSH as thinking: enabled), worker on opencode-go (low): each at its own provider with its own key; Simple\'s Z.ai worker was not used')
}

if (phase === 'parallel') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  await saved((d) => { d.assignments.parallel.orchestrator = { provider: 'opencode-go', model: 'kimi-k3' }; d.assignments.parallel.primaryWorker = { provider: 'opencode-go', model: MUSE }; d.assignments.parallel.secondaryWorker = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high' } }, 'parallel')
  const parallel = await novaTask('parallel', 'Fix add.js and add note.js')
  const orchestrator = parallel.mine.filter((r) => r.role.startsWith('orchestrator'))
  assert.ok(orchestrator.length >= 2 && orchestrator.every((r) => r.host === OPENCODE && r.model === 'kimi-k3' && r.reasoningEffort === 'low'), JSON.stringify(rows(orchestrator)))
  sameSet(workerRows(parallel), [route('worker (parallel step core)', OPENCODE, MUSE, 'medium', 32768, OK), route('worker (parallel step extra)', ZAI, 'glm-5.3-flash', ZAI_HIGH, 32768, ZK)])
  check('Parallel: its own orchestrator (kimi-k3), primary worker on opencode-go and secondary worker on zai-direct, each at its own provider')
}

if (phase === 'revoked') {
  const view = await settings()
  const problem = view.slots['parallel.secondaryWorker'].problem
  assert.match(problem, /not registered|not eligible|not verified/); assert.ok(view.slots['simple.primaryWorker'].problem)
  seen.revokedProblems = Object.fromEntries(Object.entries(view.slots).filter(([, s]) => s.problem).map(([k, s]) => [k, s.problem]))
  const blocked = await novaTask('revoked', 'Fix add.js', { expectRefusal: true })
  assert.match(JSON.stringify(blocked.run.refusal), /MODEL_SETTINGS_INVALID/); assert.equal(blocked.mine.length, 0, 'no model request, so no substitute model either')
  seen.revokedRefusal = blocked.run.refusal
  const reset = await post({ action: 'reset' }); assert.equal(reset.status, 200); assert.equal(reset.json.data.isDefault, true); assert.ok(Object.values(reset.json.data.slots).every((s) => s.problem === null))
  check('after eligibility is withdrawn the page names each invalid role, a new task is refused with no model request, and reset restores the qualified defaults')
}

seen.settingsRepliesScanned = replies
seen.providerHosts = [...new Set(requests().map((r) => r.host))].sort()
seen.refusedOutbound = [...new Set(requests().filter((r) => r.refused).map((r) => r.host + r.path))].sort()
observations.phases[phase] = seen
fs.writeFileSync(outFile, JSON.stringify(observations, null, 1) + '\n')
console.log(phase + ': ' + seen.checks.length + ' checks passed; ' + replies + ' settings replies held no credential or endpoint')

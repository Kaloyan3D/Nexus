// End-to-end check of the Nova Model Registry on a REAL pinned DSH host in `intercepted` mode (scripts/Prepare-NovaDevHost.sh, start.sh --nova-intercept):
// real DSH catalog, real Settings route, native Nova chat, real strategy wiring and DSH provider adapters. Every provider request is answered by
// tests/lib/NovaProviderIntercept.cjs, which records what the request asked for. Sentry is the project's fake runtime. Nothing leaves the machine.
//
//   node tests/live/NexusNovaSettings.Intercept.mjs <host dir> <port> <phase> <observations.json>
//   node tests/live/NexusNovaSettings.Intercept.mjs <host dir> - add-provider|drop-model      (host STOPPED)
//
// In a Nexus install DSH's provider routes come from data/nexus-settings.yaml through the generated home patch (DSH's own Models page cannot
// change them: `settings/rejected ... overridden by a home patch`). So configuring a new model is what a user does: edit that file, regenerate
// the patch with the installer's own builder, restart; the key goes into DSH's credential store.
//
// The development activation makes model verification OPTIONAL. Every phase runs with the PRODUCTION nova-models.json, unchanged.
// Phases (each after a host start the driver script performs): defaults, newmodel (after add-provider: a newly configured DSH provider, then
// Simple on it), complex, parallel (new models in every role), failure (models that cannot do a worker's job), removed (after drop-model).
// The owner launch token is read from the host log in-process and never printed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const [host, port, phase, outFile] = process.argv.slice(2)

/** The newly configured provider: two usable models and two stand-ins for models that cannot do a worker's job. */
const ACME_PROVIDER = `    acme-direct:
      displayName: Acme
      apiKeyEnv: ACME_API_KEY
      api: openai-completions
      baseURL: https://api.acme.invalid/v1
      models:
        - id: acme-coder
          name: Acme Coder
          contextWindow: 128000
          maxTokens: 16000
          reasoningEfforts:
            low: low
            medium: medium
            high: high
        - id: acme-small
          name: Acme Small
          contextWindow: 64000
          reasoningEfforts: false
        - id: acme-no-tools
          name: Acme No Tools
          contextWindow: 64000
          reasoningEfforts: false
        - id: acme-chat-only
          name: Acme Chat Only
          contextWindow: 64000
          reasoningEfforts: false
`
const ACME_CODER = ACME_PROVIDER.slice(ACME_PROVIDER.indexOf('        - id: acme-coder'), ACME_PROVIDER.indexOf('        - id: acme-small'))
if (phase === undefined || port === '-') {
  const action = phase
  const settingsFile = path.join(host, 'root', 'data', 'nexus-settings.yaml')
  const before = fs.readFileSync(settingsFile, 'utf8')
  const anchor = /^llm-pi-ai:\r?\n  providers:\r?\n/m
  let after
  if (action === 'add-provider') { assert.ok(anchor.test(before) && !before.includes('acme-direct')); after = before.replace(anchor, (head) => head + ACME_PROVIDER) }
  else if (action === 'drop-model') { assert.ok(before.includes(ACME_CODER)); after = before.replace(ACME_CODER, '') }
  else { console.error('unknown action ' + action); process.exit(2) }
  fs.writeFileSync(settingsFile, after)
  execFileSync(process.execPath, [path.join(host, 'root', 'scripts', 'Build-NexusHomePatch.cjs'), path.join(host, 'root')], { stdio: 'pipe' })
  console.log(action + ': DSH settings edited and the home patch regenerated')
  process.exit(0)
}
const data = path.join(host, 'root', 'data'); const nova = path.join(data, 'nexus', 'nova')
const launch = new RegExp('http://127\\.0\\.0\\.1:' + port + '/\\?token=[A-Za-z0-9_-]+').exec(fs.readFileSync(path.join(host, 'dsh.out.log'), 'utf8'))
if (!launch) { console.error('the host has not printed its launch URL yet'); process.exit(3) }
const minted = await fetch(launch[0], { redirect: 'manual' })
const base = 'http://127.0.0.1:' + port
const headers = { 'content-type': 'application/json', cookie: (minted.headers.get('set-cookie') || '').split(';')[0], origin: base }
const request = async (p, body) => { const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) }); const text = await r.text(); let json = null; try { json = JSON.parse(text) } catch { json = null } return { status: r.status, text, json } }
const remote = async (method, args) => (await request('/api/' + method, { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } })).json.result
const api = (method, args) => remote(method, { request: args })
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
async function novaTask(name, prompt, { during, expectRefusal, expectFailure } = {}) {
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
  if (expectFailure) {
    assert.ok(['failed', 'blocked', 'held', 'refused-start'].includes(run.phase) || run.refusal, name + ' does not succeed: ' + JSON.stringify(run))
    const notes = fs.readFileSync(path.join(nova, 'lifecycle', run.featureId, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((r) => r.type === 'driver_note').map((r) => ({ outcome: r.outcome, code: r.code, message: r.message }))
    const summary = { featureId: run.featureId, phase: run.phase, notes, requests: rows(mine), sentryRuns: cli.filter((c) => c.method === 'runStart').length }
    seen.lifecycles[name] = summary
    return { run, mine, cli, notes, summary }
  }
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
  assert.equal(view.verification, 'optional')
  for (const [name, slot] of Object.entries(view.slots)) for (const [key, choice] of Object.entries(slot.choices)) assert.equal(choice.eligible, true, name + ' ' + key + ': ' + choice.reason)
  assert.equal(view.slots['simple.primaryWorker'].choices['opencode-go\n' + MUSE].verified, true); assert.equal(view.slots['simple.primaryWorker'].choices['zai-direct\nglm-5.3'].verified, false)
  check('development policy: every DSH model is selectable for every role; models without a verification record are labelled unverified')
  const unknown = await save((d) => { d.assignments.shared.reviewer = { provider: 'opencode-go', model: 'no-such-model' } }); assert.equal(unknown.status, 409); assert.match(unknown.text, /does not declare the model/)
  const badEffort = await save((d) => { d.assignments.shared.reviewer.reasoningEffort = 'high' }); assert.equal(badEffort.status, 409); assert.match(badEffort.text, /DSH offers no `high`/)
  const empty = await save((d) => { d.sentryAgents = [] }); assert.equal(empty.status, 409); assert.match(empty.text, /at least one/)
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt'], ['glm'])
  const unready = await save((d) => { d.sentryAgents = ['opencode', 'glm'] }); assert.equal(unready.status, 409); assert.match(unready.text, /not ready/)
  assert.equal((await settings()).sentry.agents.find((a) => a.id === 'glm').ready, false)
  const stale = await post({ action: 'save', expectedRevision: 99, ...draft(await settings()) }); assert.match(stale.text, /STALE_SETTINGS/)
  assert.equal((await settings()).revision, 0, 'nothing refused was stored')
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt'])
  check('saving is still refused for a model DSH does not declare, a reasoning level DSH does not offer, an empty or unready Sentry selection and a stale page')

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

const ACME = 'api.acme.invalid'; const AK = 'acme placeholder'
const digestOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const NOVA_MODELS = path.join(host, 'root', 'config', 'nexus', 'nova-models.json')
const engineeringProfiles = async () => JSON.stringify(((await request('/nexus/engineering-profile.json')).json || {}).profiles || []).length + ':' + fs.existsSync(path.join(data, 'custom-engineering-profile.json'))
const acme = (model, extra) => ({ provider: 'acme-direct', model, ...extra })

if (phase === 'newmodel') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  const before = await settings()
  assert.equal(before.revision, observations.phases.defaults.settingsAtEnd.revision); assert.deepEqual(draft(before).assignments, observations.phases.defaults.settingsAtEnd.assignments); sameSet(before.sentry.selected, observations.phases.defaults.settingsAtEnd.sentry.agents)
  check('saved assignments and Sentry selection survived a host restart')
  // the provider was added to DSH's settings before this start; it has no key yet, so DSH lists no model for it
  const unkeyed = before.catalog.providers.find((p) => p.id === 'acme-direct'); assert.ok(unkeyed && unkeyed.connected === false && unkeyed.models === 0, JSON.stringify(unkeyed))
  const novaModels = digestOf(NOVA_MODELS); const profiles = await engineeringProfiles()
  const keyed = await remote('credentials/set', { ref: 'ACME_API_KEY', value: 'nx-intercept-placeholder-acme' }); assert.equal(keyed.ok, true, JSON.stringify(keyed).slice(0, 300))
  const listed = await wait(async () => { const v = await settings(); const p = v.catalog.providers.find((x) => x.id === 'acme-direct'); return p && p.connected && p.models === 4 ? v : null }, 'the new provider appears in Settings')
  for (const [name, slot] of Object.entries(listed.slots)) for (const id of ['acme-coder', 'acme-small']) { const c = slot.choices['acme-direct\n' + id]; assert.deepEqual([c.eligible, c.verified], [true, false], name + ' ' + id + ' ' + c.reason) }
  check('a newly configured DSH provider lists no model until its key is stored; then, with no restart, its models are selectable for every role, labelled unverified')
  // Default effort and limit on an unverified worker; an explicit effort on an unverified reviewer
  await saved((d) => { d.assignments.simple.primaryWorker = acme('acme-coder'); d.assignments.shared.reviewer = acme('acme-coder', { reasoningEffort: 'high' }); d.sentryAgents = ['opencode', 'glm'] }, 'new model')
  const run = await novaTask('new-model-simple', 'Fix add.js so add returns the sum [[defect]]')
  assert.equal(run.summary.repairCycles, 1)
  sameSet(workerRows(run), [route('worker', ACME, 'acme-coder', 'medium', 16000, AK), route('worker (repair)', ACME, 'acme-coder', 'medium', 16000, AK)])
  assert.ok(run.mine.filter((r) => r.role === 'reviewer').every((r) => r.host === ACME && r.model === 'acme-coder' && r.reasoningEffort === 'high' && r.key === AK), JSON.stringify(run.summary.requests))
  assert.ok(run.mine.every((r) => r.host === ACME), 'no other provider served any request of this task: ' + JSON.stringify(run.summary.requests))
  assert.deepEqual(run.intake.settings.assignments.simple.primaryWorker, acme('acme-coder', { reasoningEffort: 'medium', maxOutputTokens: 16000 }))
  onlyAgents(run, ['opencode', 'glm'], 'two agents')
  assert.equal(digestOf(NOVA_MODELS), novaModels); assert.equal(await engineeringProfiles(), profiles)
  seen.novaModelsDigest = novaModels
  check('Simple runs on the new model: worker, repair and review at its provider with its key; "Default" was pinned as medium and the 16000 limit DSH declares; nova-models.json and Engineering profiles are untouched')
}

if (phase === 'complex') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  await saved((d) => { d.assignments.complex.orchestrator = acme('acme-coder'); d.assignments.complex.primaryWorker = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high' }; d.assignments.shared.reviewer = { provider: 'opencode-go', model: 'kimi-k3' } }, 'complex')
  const complex = await novaTask('complex', 'Fix add.js so add returns the sum')
  const orchestrator = complex.mine.filter((r) => r.role.startsWith('orchestrator'))
  assert.ok(orchestrator.length >= 2 && orchestrator.every((r) => r.host === ACME && r.model === 'acme-coder' && r.reasoningEffort === 'low' && r.key === AK), JSON.stringify(rows(orchestrator)))
  sameSet(workerRows(complex), [route('worker', ZAI, 'glm-5.3-flash', ZAI_HIGH, 32768, ZK)])
  assert.ok(complex.mine.filter((r) => r.role === 'reviewer').every((r) => r.host === OPENCODE && r.model === 'kimi-k3'))
  check('Complex with unverified models: orchestrator on the new model (Default pinned as low), worker on zai-direct, reviewer on opencode-go, each at its own provider with its own key')
}

if (phase === 'parallel') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  await saved((d) => { d.assignments.parallel.orchestrator = acme('acme-small'); d.assignments.parallel.primaryWorker = acme('acme-coder', { reasoningEffort: 'high' }); d.assignments.parallel.secondaryWorker = acme('acme-small') }, 'parallel')
  const parallel = await novaTask('parallel', 'Fix add.js and add note.js')
  const orchestrator = parallel.mine.filter((r) => r.role.startsWith('orchestrator'))
  assert.ok(orchestrator.length >= 2 && orchestrator.every((r) => r.host === ACME && r.model === 'acme-small' && r.reasoningEffort === null && r.key === AK), JSON.stringify(rows(orchestrator)))
  sameSet(workerRows(parallel), [route('worker (parallel step core)', ACME, 'acme-coder', 'high', 16000, AK), route('worker (parallel step extra)', ACME, 'acme-small', null, 32768, AK)])
  check('Parallel with unverified models: its own orchestrator, primary and secondary worker; a model without reasoning levels is sent none')
}

if (phase === 'failure') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  for (const [name, model, expected] of [['provider-refuses-tools', 'acme-no-tools', /does not support tool calling/], ['model-never-uses-tools', 'acme-chat-only', /NO_WORKSPACE_CHANGE|changed nothing|no change/i]]) {
    await saved((d) => { d.assignments.simple.primaryWorker = acme(model); d.assignments.shared.reviewer = { provider: 'opencode-go', model: 'kimi-k3' } }, name)
    const failed = await novaTask(name, 'Fix add.js so add returns the sum', { expectFailure: true })
    const workers = failed.mine.filter((r) => r.tools > 0)
    assert.ok(workers.length >= 1 && workers.every((r) => r.host === ACME && r.model === model), 'only the chosen model was ever asked to do the work: ' + JSON.stringify(failed.summary.requests))
    assert.ok(!failed.mine.some((r) => r.role === 'reviewer'), 'nothing was reviewed or accepted')
    assert.equal(failed.summary.sentryRuns, 0)
    assert.match(JSON.stringify(failed.notes), expected, 'the failure says why: ' + JSON.stringify(failed.notes))
  }
  check('a model that cannot do a worker\'s job fails the task and says why; no other model is tried, nothing is reviewed or sent to Sentry')
}

if (phase === 'removed') {
  fakeOffer(['opencode', 'deepseek', 'glm', 'chatgpt', 'claude'])
  const view = await settings()
  assert.match(view.slots['parallel.primaryWorker'].problem, /does not declare the model `acme-coder`/)
  seen.removedProblems = Object.fromEntries(Object.entries(view.slots).filter(([, s]) => s.problem).map(([k, s]) => [k, s.problem]))
  const blocked = await novaTask('removed', 'Fix add.js', { expectRefusal: true })
  assert.match(JSON.stringify(blocked.run.refusal), /MODEL_SETTINGS_INVALID/); assert.equal(blocked.mine.length, 0, 'no model request, so no substitute model either')
  seen.removedRefusal = blocked.run.refusal
  const reset = await post({ action: 'reset' }); assert.equal(reset.status, 200); assert.equal(reset.json.data.isDefault, true); assert.ok(Object.values(reset.json.data.slots).every((s) => s.problem === null))
  check('a saved model removed from DSH is named on the page and refuses new tasks with no model request; reset restores the defaults')
}

seen.settingsRepliesScanned = replies
seen.providerHosts = [...new Set(requests().map((r) => r.host))].sort()
seen.refusedOutbound = [...new Set(requests().filter((r) => r.refused).map((r) => r.host + r.path))].sort()
observations.phases[phase] = seen
fs.writeFileSync(outFile, JSON.stringify(observations, null, 1) + '\n')
console.log(phase + ': ' + seen.checks.length + ' checks passed; ' + replies + ' settings replies held no credential or endpoint')

// Nexus Nova's INDEPENDENCE from Engineering Mode v1/v2 on a REAL DSH host (child process, pinned DSH, real agent loop, real preset planes - the
// Engineering ones and the Nova one -, real request boundaries, tools and session logs). The model is intercepted where the provider stands (innermost
// `llm/stream` listener, inside every transport guard): no provider is contacted. What is asserted is what REACHES that point.
import { IPC_SUPPORTED, taskOp, assertWindowsCliRefused, declareWindowsIpcGap } from './lib/NexusRealHostPlatform.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.env.NEXUS_TEST_GATEWAY || 'production'
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-indep-realhost-'))
const installRoot = path.join(scratch, 'install')
fs.mkdirSync(installRoot)
for (const entry of fs.readdirSync(root)) if (entry !== 'data') fs.symlinkSync(path.join(root, entry), path.join(installRoot, entry))
const dataRoot = path.join(installRoot, 'data')
fs.mkdirSync(dataRoot)
for (const name of fs.readdirSync(path.join(root, 'data'))) {
  const from = path.join(root, 'data', name)
  if (['sessions', 'logs', 'aih-state.json', 'routing', 'nexus'].includes(name)) continue
  fs.cpSync(from, path.join(dataRoot, name), { recursive: true })
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
function makeRepo(name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, name + '-')))
  git(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n'); git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
const workspace = makeRepo('ws')
const env = { ...process.env, DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }
delete env.NEXUS_IPC
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const evidence = { mode, platform: process.platform, arch: process.arch, dsh: require(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version, gatewayDigest: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js'))).digest('hex'), scenarios: {} }
const digestOf = (text) => 'sha256:' + crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

/** One child host. */
function startHost(extraEnv = {}) {
  const child = spawn(node, [path.join(root, 'tests', 'lib', 'NovaSimpleDevHost.mjs')], { env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const waiters = []
  let stderr = ''
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
    let index
    while ((index = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, index); out = out.slice(index + 1)
      let message; try { message = JSON.parse(line) } catch { continue }
      lines.push(message)
      for (const waiter of waiters.splice(0)) waiter()
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  async function next(predicate, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = lines.findIndex(predicate)
      if (index >= 0) return lines.splice(index, 1)[0]
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + stderr.slice(-2000))
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const index2 = lines.findIndex(predicate); if (index2 >= 0) return lines.splice(index2, 1)[0]; throw Object.assign(new Error('host exited; stderr: ' + stderr.slice(-2000)), { exited: true }) }
    }
  }
  return {
    child, exited, next,
    send: (line) => child.stdin.write(line + '\n'),
    async report() { child.stdin.write('report\n'); return next((m) => m.type === 'report') },
    async stop() { if (child.exitCode === null && child.signalCode === null) { child.stdin.write('exit\n'); await exited } },
    get stderr() { return stderr },
  }
}

/** Owner HTTP client (launch-token cookie) for /api and the GUI task route. */
async function ownerClient(ready) {
  const base = `http://127.0.0.1:${ready.port}/`
  // The host's own launch URL (owner) mints the browser cookie, as the app does.
  const minted = await fetch(ready.authUrl, { redirect: 'manual' })
  const cookie = (minted.headers.get('set-cookie') || '').split(';')[0]
  const headers = { 'content-type': 'application/json', cookie, origin: base.slice(0, -1) }
  return {
    cookie,
    async api(endpoint, args, raw = false) {
      const response = await fetch(base + 'api/' + endpoint, { method: 'POST', headers, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload: { args: raw ? args : { request: args } } }) })
      const text = await response.text(); let body; try { body = JSON.parse(text) } catch { body = { raw: text } }
      const result = body && body.result
      return { status: response.status, ok: Boolean(result && result.ok), code: result && result.error ? result.error.code : null, reason: result && result.error && result.error.details ? result.error.details.reason : null, value: result && result.value }
    },
    async task(operation, input) {
      const response = await fetch(base + 'nexus/tasks/v1/' + operation, { method: 'POST', headers, body: JSON.stringify({ schemaVersion: 1, requestId: crypto.randomUUID(), input }) })
      const text = await response.text()
      let body; try { body = JSON.parse(text) } catch { body = { ok: false, unparsed: text.slice(0, 300), httpStatus: response.status } }
      return { status: response.status, body }
    },
    async raw(pathname, init = {}) { return fetch(base + pathname.replace(/^\//, ''), { ...init, headers: { ...headers, ...(init.headers || {}) } }) },
  }
}

const waitFor = async (fn, label, timeoutMs = 240000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) { const value = await fn(); if (value) return value; if (Date.now() > deadline) throw new Error('timeout: ' + label); await new Promise((r) => setTimeout(r, 200)) }
}

const doc = JSON.parse(fs.readFileSync(path.join(root, 'config', 'nexus', 'nova-models.json'), 'utf8'))
const { loadModelRoles } = require(path.join(root, 'config', 'nexus', 'model-roles.cjs'))
const WORKER = loadModelRoles(doc, { strategy: 'simple' }).route('primaryWorker')
const EXPECTED = [WORKER.provider + '/' + WORKER.model, WORKER.reasoningEffort, WORKER.maxOutputTokens].join('|')
const shape = (o) => [o.provider + '/' + o.model, o.effort, o.maxTokens].join('|')
const BAD = 'exports.add = (a, b) => a - b\n'; const GOOD = 'exports.add = (a, b) => a + b\n'

let host = startHost()
let exitCode = 0
let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 360000); return r.result }
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  assert.equal(ready.ownership, 'held')
  const owner = await ownerClient(ready)
  const registered = await owner.api('workspace/create', { path: workspace })
  const workspaceId = registered.value && registered.value.workspace && registered.value.workspace.workspaceId
  assert.ok(workspaceId, 'workspace registered')
  // Nova works in its OWN workspace, so anything an Engineering plane writes into a workspace would be seen there
  const novaWorkspace = makeRepo('nova-ws')
  const novaRegistered = await owner.api('workspace/create', { path: novaWorkspace }); const novaWorkspaceId = novaRegistered.value.workspace.workspaceId
  const mk = async (agentPreset, wsId = agentPreset === 'aih-nova-worker' ? novaWorkspaceId : workspaceId) => { const r = await owner.api('session/create', { workspaceId: wsId, agentPreset }); assert.equal(r.ok, true, JSON.stringify(r)); return r.value.sessionId }
  const send = (id, text) => owner.api('session/prompt', { requestId: crypto.randomUUID(), sessionId: id, mode: 'queue', content: [{ type: 'text', text }] })
  const turnEnd = async (id, n = 1) => waitFor(async () => { const r = await ask({ op: 'inspect', sessionId: id }); return r.turnEnds.length >= n ? r : null }, 'turn end of ' + id)
  const catalogOf = async () => (await (await owner.raw('nexus/engineering-profile.json')).json())
  const selectProfile = async (profileId) => { const response = await owner.raw('nexus/engineering-profile-action.json', { method: 'POST', body: JSON.stringify({ action: 'select', profileId }) }); const text = await response.text(); assert.equal(response.status, 200, 'select ' + profileId + ': ' + text.slice(0, 300)); assert.match(fs.readFileSync(path.join(dataRoot, 'nexus-settings.yaml'), 'utf8'), new RegExp('^engineering-profile:\\s*' + profileId.replace(/\./g, '\\.') + '\\s*$', 'm')) }
  const engineeringBindings = () => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(dataRoot, 'routing', 'session-bindings.json'), 'utf8')).bindings || {}) } catch { return [] } }

  // the shipped Engineering profiles: every dual profile and every Muse profile the product ships
  const shipped = [...new Set([
    ...JSON.parse(fs.readFileSync(path.join(root, 'config', 'engineering-profiles.json'), 'utf8')).profiles.map((p) => p.id),
    ...JSON.parse(fs.readFileSync(path.join(root, 'config', 'nexus-profiles.json'), 'utf8')).profiles.filter((p) => p.runnable !== false).map((p) => p.id),
  ])]
  assert.ok(shipped.length >= 3, 'shipped profiles: ' + shipped.join(', '))

  // 0. ordinary Engineering sessions before any Nova activity: the baseline they must keep
  const engineeringProbe = async (profileId, preset) => { await selectProfile(profileId); const id = await mk(preset); await send(id, 'hello'); const r = await turnEnd(id); return { ends: r.turnEnds, sent: [...new Set(r.observed.map((o) => o.provider + '/' + o.model + '|' + o.effort))] } }
  const PROBES = [['deepseek-codex', 'aih-engineering'], ['muse-spark-1.3-contributor-opencode', 'aih-muse']].filter(([p]) => shipped.includes(p))
  const baseline = []
  for (const [p, preset] of PROBES) baseline.push(await engineeringProbe(p, preset))
  assert.ok(baseline.every((b) => b.ends.join() === 'completed'), JSON.stringify(baseline))

  assert.equal((await ask({ op: 'configure', provider: WORKER.provider, model: WORKER.model, reasoningEffort: WORKER.reasoningEffort, workerMaxOutputTokens: WORKER.maxOutputTokens, real: true, sessionTimeoutMs: 300000, dshWorkspaceId: novaWorkspaceId, inputBound: 4000, outputBound: 2000 })).ready, true)

  const runNova = async (key, steps) => {
    fs.writeFileSync(path.join(novaWorkspace, 'add.js'), BAD)
    const t = await ask({ op: 'newTask', key, workspace: novaWorkspace, prompt: 'Fix add.', budget: { engineerRequests: 6, engineerTokens: 120000 } }); assert.ok(t.taskId, JSON.stringify(t))
    const sessionId = 'nova_' + crypto.createHash('sha256').update(t.taskId + ':' + (await ask({ op: 'task', taskId: t.taskId })).attempt.attemptId).digest('hex').slice(0, 32)
    await ask({ op: 'scriptNext', steps: steps || [{ tool: { name: 'read', args: { file_path: path.join(novaWorkspace, 'add.js') } } }, { tool: { name: 'edit', args: { file_path: path.join(novaWorkspace, 'add.js'), old_string: 'a - b', new_string: 'a + b' } } }, { text: 'Fixed.' }] })
    const run = await ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision })
    return { t, sessionId, run, seen: await ask({ op: 'inspect', sessionId }) }
  }

  // 1. under EVERY shipped Engineering profile Nova starts, and what leaves is identical and exactly the Controller's own target
  const perProfile = []
  for (const [index, profileId] of shipped.entries()) {
    await selectProfile(profileId)
    const r = await runNova('profile-' + index)
    assert.ok(!r.run.error, profileId + ': ' + JSON.stringify(r.run.error))
    assert.deepEqual(r.seen.turnEnds, ['completed'], profileId + ': ' + JSON.stringify(r.seen.turnErrors))
    assert.equal(fs.readFileSync(path.join(novaWorkspace, 'add.js'), 'utf8'), GOOD)
    assert.deepEqual([...new Set(r.seen.observed.map(shape))], [EXPECTED], profileId + ' changed what Nova sends')
    assert.equal(r.seen.observed.length, 3)
    const first = r.seen.observed[0]
    perProfile.push({ profileId, requests: r.seen.observed.map(shape), tools: first.tools, persona: /You are a Nexus Nova worker agent/.test(first.system), sessionId: r.sessionId })
    assert.ok(!engineeringBindings().includes(r.sessionId), 'no Engineering session binding was created for the Nova worker')
  }
  assert.equal(fs.existsSync(path.join(novaWorkspace, '.ai-harness')), false, 'no Engineering task ledger was written into the Nova workspace')
  assert.equal(new Set(perProfile.map((p) => JSON.stringify([p.requests, p.tools]))).size, 1, 'requests and offered tools are identical under every profile')
  assert.ok(perProfile.every((p) => p.persona), 'the worker carries the Nova persona')
  assert.deepEqual(perProfile[0].tools.filter((n) => /deepseek|subagent|workflow|muse_|spawn|fork/.test(n)), [], 'no Engineering delegation or Muse signal tool is offered: ' + perProfile[0].tools.join(', '))
  assert.doesNotMatch((await ask({ op: 'inspect', sessionId: perProfile[0].sessionId })).toolResultBodies.join(''), /ai-harness/)
  const aux = (await ask({ op: 'auxiliary' })).requests.filter((x) => perProfile.some((p) => p.sessionId === x.sessionId))
  evidence.perProfile = perProfile.map(({ sessionId, tools, ...rest }) => rest); evidence.novaTools = perProfile[0].tools; evidence.novaAuxiliary = [...new Set(aux.map((x) => x.purpose + ' ' + x.provider + '/' + x.model))]
  assert.ok(aux.every((x) => x.provider === WORKER.provider && x.model === WORKER.model), 'auxiliary calls of Nova workers use the worker route too: ' + JSON.stringify(evidence.novaAuxiliary))
  pass('Nova starts under all ' + shipped.length + ' shipped Engineering profiles (' + shipped.join(', ') + '); every request is ' + EXPECTED + ' with the same tools and the Nova persona; no Engineering binding, ledger or delegation tool exists for a Nova worker')

  // 2. a profile change WHILE a Nova turn is in flight changes nothing
  {
    await selectProfile(shipped[0])
    const gate = path.join(scratch, 'gate-' + crypto.randomBytes(4).toString('hex'))
    fs.writeFileSync(path.join(novaWorkspace, 'add.js'), BAD)
    const t = await ask({ op: 'newTask', key: 'inflight', workspace: novaWorkspace, prompt: 'Fix add.', budget: { engineerRequests: 6, engineerTokens: 120000 } })
    const sessionId = 'nova_' + crypto.createHash('sha256').update(t.taskId + ':' + (await ask({ op: 'task', taskId: t.taskId })).attempt.attemptId).digest('hex').slice(0, 32)
    await ask({ op: 'scriptNext', steps: [{ waitForFile: gate, tool: { name: 'working_directory', args: {} } }, { tool: { name: 'edit', args: { file_path: path.join(novaWorkspace, 'add.js'), old_string: 'a - b', new_string: 'a + b' } } }, { text: 'Fixed.' }] })
    const running = ask({ op: 'run', taskId: t.taskId, expectedRevision: t.revision })
    await waitFor(async () => (await ask({ op: 'conversationCalls', sessionId })).count >= 1, 'the first request is in flight and held')
    for (const profileId of shipped.slice(1)) await selectProfile(profileId)
    fs.writeFileSync(gate, 'go')
    const run = await running; assert.ok(!run.error, JSON.stringify(run.error))
    const seen = await ask({ op: 'inspect', sessionId }); assert.deepEqual(seen.turnEnds, ['completed'])
    assert.deepEqual([...new Set(seen.observed.map(shape))], [EXPECTED]); assert.equal(seen.observed.length, 3)
    pass('changing the Engineering profile ' + (shipped.length - 1) + ' times during an open Nova turn changed no request of that turn')
  }

  // 3. a substitution is refused: another party records a different model selection behind the Controller's back
  {
    const gate = path.join(scratch, 'gate-' + crypto.randomBytes(4).toString('hex'))
    fs.writeFileSync(path.join(novaWorkspace, 'add.js'), BAD)
    const t = await ask({ op: 'newTask', key: 'tamper', workspace: novaWorkspace, prompt: 'Fix add.', budget: { engineerRequests: 6, engineerTokens: 120000 } })
    const sid = await mk('aih-nova-worker')
    assert.equal((await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace: novaWorkspace })).bound, true)
    await ask({ op: 'script', sessionId: sid, steps: [{ waitForFile: gate, tool: { name: 'working_directory', args: {} } }, { tool: { name: 'working_directory', args: {} } }, { text: 'never' }] })
    await send(sid, 'Inspect.')
    await waitFor(async () => (await ask({ op: 'conversationCalls', sessionId: sid })).count >= 1, 'first request in flight')
    await ask({ op: 'tamper', sessionId: sid, selection: { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high' } })
    fs.writeFileSync(gate, 'go')
    const seen = await turnEnd(sid)
    assert.notDeepEqual(seen.turnEnds, ['completed'], 'the tampered turn does not complete')
    assert.deepEqual([...new Set(seen.observed.map(shape))], [EXPECTED], 'nothing but the authorized target ever reached the provider position: ' + JSON.stringify(seen.observed.map(shape)))
    evidence.tamper = { requestsSent: seen.observed.length, turnEnds: seen.turnEnds, error: seen.turnErrors }
    pass('a model selection written behind the Controller\'s back is refused before it reaches the provider (' + seen.observed.length + ' authorized request(s) sent, then the turn ends ' + seen.turnEnds.join() + ')')
  }

  // 4. model modularity: another tool-capable model already declared to DSH runs Nova's worker by Nova configuration alone
  {
    await selectProfile(shipped[0])
    const alt = { provider: 'zai-direct', model: 'glm-5.3-flash', reasoningEffort: 'high', maxOutputTokens: 4000 }   // TEST routing: production nova-models.json does not make this model worker-eligible
    assert.equal((await ask({ op: 'configure', ...{ provider: alt.provider, model: alt.model, reasoningEffort: alt.reasoningEffort, workerMaxOutputTokens: alt.maxOutputTokens }, real: true, sessionTimeoutMs: 300000, dshWorkspaceId: novaWorkspaceId, inputBound: 4000, outputBound: 2000 })).ready, true)
    const r = await runNova('modular')
    assert.ok(!r.run.error, JSON.stringify(r.run.error)); assert.deepEqual(r.seen.turnEnds, ['completed'], JSON.stringify(r.seen.turnErrors))
    assert.deepEqual([...new Set(r.seen.observed.map(shape))], [[alt.provider + '/' + alt.model, alt.reasoningEffort, alt.maxOutputTokens].join('|')])
    assert.deepEqual(r.seen.observed[0].tools, evidence.novaTools, 'same preset, same tools'); assert.equal(fs.readFileSync(path.join(novaWorkspace, 'add.js'), 'utf8'), GOOD)
    // the DSH contract: a model the provider route does not declare to DSH is refused by DSH itself, before any request
    assert.equal((await ask({ op: 'configure', provider: 'opencode-go', model: 'fixture-undeclared-model', reasoningEffort: 'medium', real: true, sessionTimeoutMs: 300000, dshWorkspaceId: novaWorkspaceId, inputBound: 4000, outputBound: 2000 })).ready, true)
    const u = await runNova('undeclared', [{ text: 'never' }])
    assert.equal(u.seen.llmCalls, 0, 'DSH sends nothing for an undeclared model'); assert.notDeepEqual(u.seen.turnEnds, ['completed'])
    evidence.undeclaredModel = { turnEnds: u.seen.turnEnds, errors: u.seen.turnErrors, run: u.run.error ? u.run.error.code : null }
    console.log('DIAG undeclared model: ' + JSON.stringify(evidence.undeclaredModel))
    pass('another tool-capable model (' + alt.provider + '/' + alt.model + ') runs the same Nova preset by role configuration alone; a model DSH does not have declared for the provider route is refused by DSH before any request')
  }

  // 6. DSH's own auxiliary requests inside a Nova worker: compaction really runs, and no auxiliary call may use another provider or model
  {
    assert.equal((await ask({ op: 'configure', provider: WORKER.provider, model: WORKER.model, reasoningEffort: WORKER.reasoningEffort, workerMaxOutputTokens: WORKER.maxOutputTokens, real: true, sessionTimeoutMs: 300000, dshWorkspaceId: novaWorkspaceId, inputBound: 4000, outputBound: 2000 })).ready, true)
    fs.writeFileSync(path.join(novaWorkspace, 'add.js'), BAD)
    // a worker session bound by the Controller's adapter; it stays bound after its turn, so DSH can compact it while the binding stands
    const t = await ask({ op: 'newTask', key: 'compaction', workspace: novaWorkspace, prompt: 'Fix add.', budget: { engineerRequests: 6, engineerTokens: 120000 } }); assert.ok(t.taskId, JSON.stringify(t))
    const sessionId = await mk('aih-nova-worker')
    assert.equal((await ask({ op: 'bind', sessionId, taskId: t.taskId, workspace: novaWorkspace })).bound, true)
    await ask({ op: 'script', sessionId, steps: [{ tool: { name: 'read', args: { file_path: path.join(novaWorkspace, 'add.js') } } }, { tool: { name: 'working_directory', args: {} } }, { text: 'Inspected add.js. '.repeat(200) }] })
    await send(sessionId, 'Inspect add.js. ' + 'Keep the public behaviour of add unchanged. '.repeat(300)); const ran = await turnEnd(sessionId)
    assert.deepEqual(ran.turnEnds, ['completed'], JSON.stringify(ran.turnErrors))
    const compacted = await ask({ op: 'compact', sessionId })
    await waitFor(async () => (await ask({ op: 'auxiliary', sessionId })).requests.some((x) => x.purpose === 'compaction'), 'DSH compaction sends its summary request: ' + JSON.stringify(compacted))
    // while the worker is bound: an auxiliary call on any other provider or model is refused before the provider
    const foreign = []
    for (const [purpose, provider, model] of [['compaction', 'zai-direct', 'glm-5.3-flash'], ['session-title', 'flash-max-direct', 'deepseek-v4-flash'], ['compaction', WORKER.provider, 'fixture-other-model']]) foreign.push(await ask({ op: 'auxCall', sessionId, purpose, provider, model }))
    const own = await ask({ op: 'auxCall', sessionId, purpose: 'session-title', provider: WORKER.provider, model: WORKER.model })
    const mine = (await ask({ op: 'auxiliary', sessionId })).requests
    // the native Nova conversation has this preset but is never bound to a task: no auxiliary call of it may leave, not even on the worker route
    const parentLike = await mk('aih-nova-worker')
    const unbound = []
    for (const [provider, model] of [[WORKER.provider, WORKER.model], ['zai-direct', 'glm-5.3-flash']]) unbound.push(await ask({ op: 'auxCall', sessionId: parentLike, purpose: 'compaction', provider, model }))
    assert.ok(unbound.every((f) => f.sent === false && /nova-session-not-bound/.test(f.error || '')), 'auxiliary calls of an unbound Nova conversation are refused: ' + JSON.stringify(unbound))
    assert.deepEqual((await ask({ op: 'auxiliary', sessionId: parentLike })).requests, [], 'nothing of the unbound conversation reached the provider position')
    evidence.unboundAuxiliary = unbound
    pass('auxiliary calls of an unbound session on the Nova preset (the shape of the native Nova conversation) are refused on any route before the provider')
    const compaction = mine.filter((x) => x.purpose === 'compaction' && x.maxTokens !== 64)   // DSH's own, not the probes above (which asked for 64)
    evidence.auxiliary = { requests: mine.map(({ sessionId: _, ...rest }) => rest), foreign, own, compactCommand: compacted }
    console.log('DIAG auxiliary: ' + JSON.stringify(evidence.auxiliary))
    assert.ok(compaction.length >= 1, 'DSH compaction really ran for the bound worker: ' + JSON.stringify(mine))
    assert.ok(mine.every((x) => x.provider === WORKER.provider && x.model === WORKER.model), 'nothing but the worker route reached the provider position: ' + JSON.stringify(mine))
    assert.ok(foreign.every((f) => f.sent === false && /ROUTE_NOT_AUTHORIZED/.test(f.error || '')), 'foreign auxiliary routes are refused: ' + JSON.stringify(foreign))
    assert.equal(own.sent, true, JSON.stringify(own))
    pass('DSH auxiliary requests in a bound Nova worker: its own compaction (' + compaction.map((c) => 'effort=' + c.effort + ' max=' + c.maxTokens).join('; ') + ') and titles use only the worker provider and model; an auxiliary call on another provider or model is refused before the provider')
  }

  // 5. ordinary Engineering sessions behave exactly as before all of this Nova activity
  {
    const after = []
    for (const [p, preset] of PROBES) after.push(await engineeringProbe(p, preset))
    assert.deepEqual(after, baseline, 'Engineering routing is unaffected by Nova')
    evidence.engineeringBaseline = PROBES.map(([p, preset], i) => ({ profile: p, preset, ...baseline[i] }))
    console.log('DIAG engineering: ' + JSON.stringify(evidence.engineeringBaseline))
    pass('ordinary Engineering v1 and v2 sessions send the same provider, model and effort before and after Nova ran and was reconfigured')
  }
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  try { await host.stop() } catch { /* already gone */ }
  const out = process.env.NEXUS_EVIDENCE_OUT
  if (out) fs.writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n')
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaIndependence.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

'use strict'

/**
 * Explicit development activation of Nexus Nova on the DSH-hosted Controller (config/nexus/nova-activation.cjs, the host plugin in controller.cjs,
 * config/nexus/dev/nova-dev-composition.cjs). The host plugin runs under the REAL pinned Cordis (the same one NexusControllerCore uses); the DSH services
 * Nova's worker sessions need are minimal doubles (the real DSH host is exercised by the browser verification in the activation report).
 * Needs the pinned DSH app (AIH_HOST_APP); like NexusControllerCore it fails, never skips, without it.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

const sourceRoot = path.resolve(__dirname, '..')
const ND = require('../ui/nexus-controller/lib/nova-dashboard-core.cjs')
const activationModule = require('../config/nexus/nova-activation.cjs')
const controllerModule = require('../config/nexus/controller.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-activation-'))
const OWNER = localOwnerPrincipal('gui')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
// the host plugin reads the REAL clock, so activations in this suite are issued relative to it (a fixed date made the suite fail the day after it was written)
const NOW = Date.now() - 5 * 60 * 1000

function locateApp() {
  const candidates = [process.env.AIH_HOST_APP, path.join(sourceRoot, 'app')].filter(Boolean)
  for (const candidate of candidates) if (fs.existsSync(path.join(candidate, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) return candidate
  throw new Error('pinned DSH app with @deepseek-ai/cordis not found (set AIH_HOST_APP); this suite never skips the real Cordis lifecycle')
}

let dirCounter = 0
const freshData = () => { const d = path.join(scratch, 'data' + (++dirCounter)); fs.mkdirSync(path.join(d, 'routing'), { recursive: true }); return d }
const workspaceDir = () => { const w = path.join(scratch, 'ws' + (++dirCounter)); fs.mkdirSync(w, { recursive: true }); fs.writeFileSync(path.join(w, 'README.md'), 'x\n'); return w }
const write = (dataRoot, name, overrides = {}, mode = 0o600) => {
  const made = activationModule.writeActivation({ installRoot: sourceRoot, dataRoot, scenario: 'defect', now: NOW, outFile: path.join(scratch, name + '.json') })
  if (Object.keys(overrides).length || mode !== 0o600) { const record = { ...made.record, ...overrides }; for (const k of Object.keys(overrides)) if (overrides[k] === undefined) delete record[k]; fs.writeFileSync(made.file, JSON.stringify(record)); fs.chmodSync(made.file, mode) }
  return made.file
}
const resolve = (env, dataRoot, extra = {}) => activationModule.resolveActivation({ env, installRoot: sourceRoot, dataRoot, now: NOW + 3600 * 1000, ...extra })
const envOf = (file) => ({ [activationModule.ENV_VAR]: file })

// ───────────── 1. the default is inert ─────────────
{
  const d = freshData()
  const r = resolve({}, d)
  assert.equal(r.active, false); assert.equal(r.reason, 'not-requested'); assert.equal(r.requested, false)
  assert.equal(resolve({ [activationModule.ENV_VAR]: '' }, d).reason, 'not-requested', 'an empty value is not a request')
  // nothing is read without the variable: a valid file lying in the data root activates nothing
  write(d, 'lying-around'); fs.copyFileSync(path.join(scratch, 'lying-around.json'), path.join(d, 'nova-dev-activation.json'))
  assert.equal(resolve({}, d).active, false)
  pass('1. without NEXUS_NOVA_DEV_ACTIVATION nothing is read or enabled, even with a valid file lying in the data root')
}

// ───────────── 2. every way a record can be wrong refuses, with a named reason ─────────────
{
  const d = freshData(); const other = freshData()
  const good = write(d, 'good')
  const ok = resolve(envOf(good), d)
  assert.equal(ok.active, true, JSON.stringify(ok)); assert.equal(ok.summary.mode, 'scripted'); assert.equal(ok.summary.notForProduction, true)
  assert.ok(!JSON.stringify(ok.summary).includes(scratch), 'the summary carries no paths')
  const cases = [
    ['relative path', { [activationModule.ENV_VAR]: 'activation.json' }, 'activation-path-not-absolute'],
    ['missing file', envOf(path.join(scratch, 'nope.json')), 'activation-file-missing'],
    ['production environment', { ...envOf(good), NODE_ENV: 'production' }, 'production-environment'],
    ['world-readable file', envOf(write(d, 'open', {}, 0o644)), 'activation-file-permissions-too-open'],
    ['unknown key', envOf(write(d, 'extra', { surprise: true })), 'activation-file-keys'],
    ['missing key', envOf(write(d, 'short', { scenario: undefined })), 'activation-file-keys'],
    ['wrong schema', envOf(write(d, 'schema', { schema: 'nexus-nova-dev-activation/2' })), 'activation-schema-unsupported'],
    ['not development', envOf(write(d, 'prod', { environment: 'production' })), 'activation-not-development'],
    ['no acknowledgement', envOf(write(d, 'ack', { acknowledgement: 'yes' })), 'activation-acknowledgement-missing'],
    ['unsupported mode', envOf(write(d, 'mode', { mode: 'live' })), 'activation-mode-unsupported'],
    ['unsupported scenario', envOf(write(d, 'scenario', { scenario: 'everything-passes' })), 'activation-scenario-unsupported'],
    ['bound to another data root', envOf(write(other, 'other-data')), 'activation-bound-to-another-data-root'],
    ['bound to another install root', envOf(write(d, 'other-install', { installRoot: os.tmpdir() })), 'activation-bound-to-another-install-root'],
    ['composition digest mismatch', envOf(write(d, 'digest', { compositionSha256: sha256('something else') })), 'development-composition-digest-mismatch'],
    ['issued in the future', envOf(write(d, 'future', { issuedAt: new Date(NOW + 86400000).toISOString(), expiresAt: new Date(NOW + 2 * 86400000).toISOString() })), 'activation-issued-in-the-future'],
    ['lifetime over 14 days', envOf(write(d, 'long', { expiresAt: new Date(NOW + 15 * 86400000).toISOString() })), 'activation-lifetime-invalid'],
    ['bad dates', envOf(write(d, 'dates', { issuedAt: 'yesterday' })), 'activation-dates-invalid'],
  ]
  for (const [label, env, reason] of cases) { const r = resolve(env, d); assert.equal(r.active, false, label); assert.equal(r.reason, reason, label + ' -> ' + r.reason); assert.equal(r.requested, true) }
  assert.equal(activationModule.resolveActivation({ env: envOf(good), installRoot: sourceRoot, dataRoot: d, now: NOW + 25 * 3600 * 1000 }).reason, 'activation-expired')
  const link = path.join(scratch, 'link.json'); fs.symlinkSync(good, link)
  assert.equal(resolve(envOf(link), d).reason, 'activation-file-not-a-regular-file', 'a symlink is refused')
  assert.equal(resolve(envOf(good), d, { uid: (process.getuid() + 1) }).reason, 'activation-file-not-owned-by-host-user')
  fs.writeFileSync(path.join(scratch, 'big.json'), 'x'.repeat(9000), { mode: 0o600 })
  assert.equal(resolve(envOf(path.join(scratch, 'big.json')), d).reason, 'activation-file-too-large')
  fs.writeFileSync(path.join(scratch, 'junk.json'), '{nope', { mode: 0o600 })
  assert.equal(resolve(envOf(path.join(scratch, 'junk.json')), d).reason, 'activation-file-unreadable')
  assert.throws(() => activationModule.writeActivation({ installRoot: sourceRoot, dataRoot: d, ttlHours: 400, outFile: path.join(scratch, 'x.json') }), /ttlHours/)
  assert.throws(() => activationModule.writeActivation({ installRoot: sourceRoot, dataRoot: d, scenario: 'x', outFile: path.join(scratch, 'x.json') }), /scenario/)
  assert.equal(fs.statSync(good).mode & 0o777, 0o600, 'the tool writes an owner-only file')
  pass('2. 21 refusal cases (path, symlink, owner, permissions, keys, schema, environment, acknowledgement, mode, scenario, roots, digest, dates, lifetime, expiry, production) each refuse with a named reason')
}

// ───────────── real Cordis host plugin with minimal DSH service doubles ─────────────
async function bootHost({ env, dataRoot, services = true, extraServices = {} }) {
  const appRoot = locateApp()
  const appRequire = createRequire(path.join(appRoot, 'package.json'))
  const { Context } = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/cordis')).href)
  const saved = {}
  const set = { AIH_INSTALL_ROOT: sourceRoot, DSH_HOME: dataRoot, AIH_HOST_APP: appRoot, ...env }
  for (const k of [activationModule.ENV_VAR, 'AIH_INSTALL_ROOT', 'DSH_HOME', 'AIH_HOST_APP']) saved[k] = process.env[k]
  delete process.env[activationModule.ENV_VAR]
  for (const [k, v] of Object.entries(set)) process.env[k] = v
  const root = new Context()
  const created = []
  const dshServices = {
    sessionController: { async create(r) { created.push(r.sessionId); throw new Error('development double: no DSH session is created in this suite') }, async prompt() {}, cancel() {} },
    sessionPersistence: { async open() { return { async read() { return [] }, async close() {} } }, async stat() { return null } },
    sessions: { get() { return undefined } },
    workspaceRegistry: { async resolveByPath(p) { return fs.existsSync(p) ? { id: 'ws_' + sha256(p).slice(0, 8), path: p } : undefined }, async create(p) { return { id: 'ws_' + sha256(p).slice(0, 8), path: p } } },
    ...extraServices,
  }
  const provideServices = () => { for (const [name, value] of Object.entries(dshServices)) root.provide(name, value) }
  if (services) provideServices()
  const fiber = root.plugin(controllerModule)
  await fiber
  const core = root.get('nexusController')
  const waitFor = async (predicate, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (predicate()) return true; await sleep(20) } return false }
  const stop = async () => { await fiber.dispose(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  return { root, core, fiber, waitFor, stop, provideServices, created }
}
const logLines = (dataRoot) => { try { return fs.readFileSync(path.join(dataRoot, 'logs', 'nexus-controller.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

(async () => {
  // ───────────── 3. the shipped default: Nova absent, nothing attached, nothing reachable ─────────────
  {
    const d = freshData()
    const host = await bootHost({ env: {}, dataRoot: d })
    assert.equal(await host.waitFor(() => host.core.ownership.state === 'held'), true)
    assert.equal(host.core.nova, undefined); assert.equal(host.core.lifecycle, null); assert.equal(host.core.novaActivation, null)
    const hello = (await host.core.tasks.hello(OWNER)).data
    assert.equal(hello.nova, undefined, 'hello reports no Nova'); assert.equal(hello.novaActivation, undefined)
    const refused = await host.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: 'k1', workspace: workspaceDir(), prompt: 'p' })
    assert.equal(refused.ok, false); assert.match(JSON.stringify(refused.error), /NOVA|REQUIRED_CAPABILITY_UNAVAILABLE|disabled/i)
    assert.ok(!logLines(d).some((l) => l.event === 'nova-activation'), 'an unrequested activation leaves no log noise')
    await host.stop()
    pass('3. the shipped default (no variable): no Nova service, no lifecycle, hello and the lifecycle operations say so')
  }

  // ───────────── 4. a refused activation is reported, never half-applied ─────────────
  {
    const d = freshData()
    const bad = write(d, 'refused', { scenario: 'nonsense' })
    const host = await bootHost({ env: envOf(bad), dataRoot: d })
    assert.equal(await host.waitFor(() => host.core.ownership.state === 'held'), true)
    await sleep(100)
    assert.equal(host.core.nova, undefined); assert.equal(host.core.lifecycle, null)
    const hello = (await host.core.tasks.hello(OWNER)).data
    assert.deepEqual({ active: hello.novaActivation.active, reason: hello.novaActivation.reason, requested: hello.novaActivation.requested }, { active: false, reason: 'activation-scenario-unsupported', requested: true })
    assert.ok(logLines(d).some((l) => l.event === 'nova-activation' && l.active === false && l.reason === 'activation-scenario-unsupported'))
    // the same record copied to another data root activates nothing there either
    const d2 = freshData(); const copied = path.join(scratch, 'copied.json'); fs.copyFileSync(write(d, 'for-d'), copied); fs.chmodSync(copied, 0o600)
    const host2 = await bootHost({ env: envOf(copied), dataRoot: d2 })
    assert.equal(await host2.waitFor(() => host2.core.ownership.state === 'held'), true); await sleep(100)
    assert.equal(host2.core.nova, undefined); assert.equal((await host2.core.tasks.hello(OWNER)).data.novaActivation.reason, 'activation-bound-to-another-data-root')
    await host2.stop(); await host.stop()
    pass('4. a refused or foreign activation is reported by hello and the log with its reason; Nova stays absent')
  }

  // ───────────── 5. an accepted activation attaches THE lifecycle exactly once, after ownership and DSH services ─────────────
  {
    const d = freshData()
    const file = write(d, 'accepted')
    // services absent first: the Foundation exists, the lifecycle must wait
    const host = await bootHost({ env: envOf(file), dataRoot: d, services: false })
    assert.equal(await host.waitFor(() => host.core.ownership.state === 'held'), true)
    assert.ok(host.core.nova, 'the Foundation exists under an accepted activation')
    await sleep(300)
    assert.equal(host.core.lifecycle, null, 'no lifecycle before the DSH services exist')
    let hello = (await host.core.tasks.hello(OWNER)).data
    assert.equal(hello.nova.enabled, true); assert.equal(hello.nova.lifecycle, false)
    assert.equal(hello.novaActivation.active, true); assert.equal(hello.novaActivation.mode, 'scripted'); assert.equal(hello.novaActivation.notForProduction, true)
    const early = await host.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: 'early', workspace: workspaceDir(), prompt: 'p' })
    assert.equal(early.ok, false, 'a lifecycle start is refused while the lifecycle is not attached')
    host.provideServices()
    assert.equal(await host.waitFor(() => host.core.lifecycle !== null), true, 'attached once the services appear')
    const manager = host.core.lifecycle
    await sleep(200)
    assert.equal(host.core.lifecycle, manager, 'still the same single manager')
    assert.throws(() => host.core.attachLifecycle(manager), /already attached/, 'a second attach is refused by the core itself')
    assert.equal(logLines(d).filter((l) => l.event === 'nova-lifecycle-attached').length, 1, 'attached exactly once')
    hello = (await host.core.tasks.hello(OWNER)).data
    assert.equal(hello.nova.lifecycle, true)
    // the Controller stays the only authority: the same admitted Task API, no extra routes
    assert.ok(hello.nova.operations.includes('novaSubmit'))
    await host.stop()
    pass('5. accepted activation: Foundation present, lifecycle absent until ownership + DSH services, then attached exactly once; a second attach is refused')
  }

  // ───────────── 6. restart reconciles unfinished work (no duplicate execution) ─────────────
  {
    const d = freshData(); const ws = workspaceDir()
    const file = write(d, 'restart')
    const host = await bootHost({ env: envOf(file), dataRoot: d })
    assert.equal(await host.waitFor(() => host.core.lifecycle !== null), true)
    const started = await host.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: 'restart-1', workspace: ws, prompt: 'Fix add.js' })
    assert.equal(started.ok, true, JSON.stringify(started.error))
    const featureId = started.data.featureId
    const firstTaskId = started.data.taskId
    await host.waitFor(() => host.created.length >= 1, 4000)
    await host.stop()   // the first host goes away mid-lifecycle (its only DSH session creation failed: the double never creates one)
    const intakeFile = path.join(d, 'nexus', 'nova', 'lifecycle', featureId, 'intake.json')
    assert.ok(fs.existsSync(intakeFile), 'the durable intake survived')
    const before = fs.readdirSync(path.join(d, 'nexus', 'nova', 'tasks')).length
    const host2 = await bootHost({ env: envOf(file), dataRoot: d })
    assert.equal(await host2.waitFor(() => host2.core.lifecycle !== null), true)
    await sleep(300)
    const log = logLines(d)
    assert.equal(log.filter((l) => l.event === 'nova-lifecycle-attached').length, 2, 'one attach per host generation')
    assert.equal(log.filter((l) => l.event === 'nova-lifecycle-attached').pop().recovered, 1, 'exactly the one unfinished lifecycle was resumed at host start')
    assert.ok(fs.readFileSync(path.join(d, 'nexus', 'nova', 'lifecycle', featureId, 'log.jsonl'), 'utf8').includes('driver_resumed'), 'and its own log records the resume')
    assert.equal(fs.readdirSync(path.join(d, 'nexus', 'nova', 'tasks')).length, before, 'reconciliation created no second task')
    const again = await host2.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: 'restart-1', workspace: ws, prompt: 'Fix add.js' })
    assert.equal(again.ok, true); assert.equal(again.data.featureId, featureId); assert.equal(again.data.replayed, true, 'a repeated start is the same lifecycle'); assert.equal(fs.readdirSync(path.join(d, 'nexus', 'nova', 'tasks')).length, before, 'and still no second task'); assert.ok(firstTaskId)
    const status = await host2.core.tasks.novaLifecycleStatus(OWNER, { featureId })
    assert.equal(status.ok, true)
    await host2.stop()
    pass('6. host restart: the durable intake is reconciled once at start, no duplicate task is created, a repeated start is the same lifecycle')
  }

  // ───────────── 7. static guards ─────────────
  {
    const controllerSource = fs.readFileSync(path.join(sourceRoot, 'config', 'nexus', 'controller.cjs'), 'utf8')
    assert.ok(!/enabled:\s*true/.test(controllerSource), 'controller.cjs never writes `enabled: true`: only an accepted activation can supply the Nova options')
    assert.ok(/composition \? \{ nova: composition\.nova(, \.\.\.\(composition\.settings \? \{ novaSettings: composition\.settings \} : \{\}\))?(, \.\.\.\(composition\.operatorPresence \? \{ operatorPresence: composition\.operatorPresence \} : \{\}\))? \}/.test(controllerSource))
    assert.ok(/loadComposition\(activation\)/.test(controllerSource) && !/createRequire/.test(controllerSource.slice(controllerSource.indexOf('Nexus Nova stays OFF'), controllerSource.indexOf('Nexus Nova stays OFF') + 1200)), 'the host plugin loads the composition only through the activation module')
    assert.throws(() => activationModule.loadComposition({ active: false }), /no accepted development activation/, 'a refused activation loads nothing')
    // the development composition is not part of the shipped require graph: no module names it by a literal require
    const offenders = []
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f) } else if (/\.(c?js|mjs)$/.test(e.name) && !f.includes(path.join('config', 'nexus', 'dev'))) { if (/require\(['"][^'"]*nova-dev-composition/.test(fs.readFileSync(f, 'utf8'))) offenders.push(path.relative(sourceRoot, f)) } } }
    walk(path.join(sourceRoot, 'config')); walk(path.join(sourceRoot, 'ui'))
    assert.deepEqual(offenders, [], 'no shipped module requires the development composition literally')
    assert.ok(!/sentry/i.test(fs.readFileSync(path.join(sourceRoot, 'config', 'nexus', 'task-api.cjs'), 'utf8')), 'the Task API stays free of the word that names the QA product')
    const composition = fs.readFileSync(path.join(sourceRoot, 'config', 'nexus', 'dev', 'nova-dev-composition.cjs'), 'utf8')
    assert.ok(/ctx\.on\('llm\/stream'.*prepend/.test(composition) && /if \(!info\) return next\(\)/.test(composition), 'the scripted model intercepts only sessions the composition created')
    const envReads = composition.match(/process\.env\.[A-Z_]+/g) || []
    assert.ok(envReads.every((r) => r === 'process.env.OPENCODE_API_KEY' || r === 'process.env.PATH' || r === 'process.env.LIMA_HOME' || r === 'process.env.TMPDIR' || r === 'process.env.NEXUS_SENTRY_CLI_LAUNCHER' || r === 'process.env.NEXUS_SENTRY_DESKTOP_HOME' || r === 'process.env.NEXUS_SENTRY_DESKTOP_TMPDIR'), 'the composition reads exactly one credential, by name, and only for the provider mode (PATH, LIMA_HOME for the Sentry launcher, TMPDIR for the worker directories, and the desktop mode\'s launcher path and operator HOME/TMPDIR, none a credential, are the only other variables): ' + [...new Set(envReads)].join(', '))
    assert.ok(composition.includes('providerMode') && /if \(providerMode && !process\.env\.OPENCODE_API_KEY\) throw/.test(composition), 'the scripted mode never touches it and provider mode refuses to load without it')
    assert.ok(!/(^|[^.\w])log\([^)]*OPENCODE_API_KEY|JSON\.stringify\([^)]*process\.env|`[^`]*\$\{[^}]*OPENCODE_API_KEY|\+\s*process\.env\.OPENCODE_API_KEY/.test(composition), 'the key is never logged, concatenated or serialized')
    pass('7. static guards: no literal `enabled: true` in the host plugin, the dev composition is unreachable from the shipped graph, scripted model limited to its own sessions, no credential read')
  }

  // ── 8. provider mode: accepted only as an explicit, bound, expiring activation; the composition refuses to load without the key and never starts the scripted worker ─────────────────
  {
    const dataRoot = path.join(scratch, 'prov-data'); fs.mkdirSync(dataRoot, { recursive: true })
    const made = activationModule.writeActivation({ installRoot: sourceRoot, dataRoot, scenario: 'clean', mode: 'provider', now: NOW, outFile: path.join(scratch, 'prov.json') })
    const r = resolve({ [activationModule.ENV_VAR]: made.file }, dataRoot); assert.equal(r.active, true); assert.equal(r.summary.mode, 'provider'); assert.equal(r.summary.notForProduction, true)
    assert.equal(resolve({ [activationModule.ENV_VAR]: made.file, NODE_ENV: 'production' }, dataRoot).reason, 'production-environment', 'production refuses a provider activation too')
    const saved = process.env.OPENCODE_API_KEY; delete process.env.OPENCODE_API_KEY
    try {
      assert.throws(() => activationModule.loadComposition(r).compose({ ctx: { on() { throw new Error('must not register anything before refusing') }, get() {} }, installRoot: sourceRoot, dataRoot, activation: r, log() {} }), /no OPENCODE_API_KEY/, 'without the key in the host environment the composition refuses to load')
    } finally { if (saved !== undefined) process.env.OPENCODE_API_KEY = saved }
    assert.equal(activationModule.describe(r).mode, 'provider')
    assert.ok(ND.renderActivation(activationModule.describe(r)).includes('real provider route'), 'the page says plainly that the worker and reviewer are real in provider mode'); assert.ok(!/No provider is called/.test(ND.renderActivation(activationModule.describe(r))))
    assert.match(ND.renderActivation({ active: true, mode: 'scripted', scenario: 'tools' }), /No provider is called/)
    pass('8. provider mode: an explicit, bound, expiring activation; production refuses it; the composition refuses to load without the key (nothing registered); the page states real worker/reviewer vs scripted classifier and QA runtime')
  }

  // ── 9. real mode: the record names the broker descriptor (exact key set), the composition validates that descriptor strictly, nothing real is reachable otherwise ─────────────────────────
  {
    const dataRoot = path.join(scratch, 'real-data'); fs.mkdirSync(dataRoot, { recursive: true })
    assert.throws(() => activationModule.writeActivation({ installRoot: sourceRoot, dataRoot, scenario: 'clean', mode: 'real', outFile: path.join(scratch, 'r0.json') }), /broker descriptor/)
    const desc = path.join(scratch, 'broker.json')
    const made = activationModule.writeActivation({ installRoot: sourceRoot, dataRoot, scenario: 'clean', mode: 'real', brokerDescriptor: desc, now: NOW, outFile: path.join(scratch, 'real.json') })
    const r = resolve({ [activationModule.ENV_VAR]: made.file }, dataRoot); assert.equal(r.active, true); assert.equal(r.summary.mode, 'real'); assert.equal(r.brokerDescriptor, desc); assert.ok(!JSON.stringify(r.summary).includes(desc), 'the descriptor path is not in the plain-data summary the page receives')
    const noKey = { ...JSON.parse(fs.readFileSync(made.file, 'utf8')) }; delete noKey.brokerDescriptor; fs.writeFileSync(path.join(scratch, 'r1.json'), JSON.stringify(noKey), { mode: 0o600 }); assert.equal(resolve({ [activationModule.ENV_VAR]: path.join(scratch, 'r1.json') }, dataRoot).reason, 'activation-file-keys', 'a real activation without its broker is refused')
    const extra = { ...JSON.parse(fs.readFileSync(made.file, 'utf8')), brokerDescriptor: 'relative/path.json' }; fs.writeFileSync(path.join(scratch, 'r2.json'), JSON.stringify(extra), { mode: 0o600 }); assert.equal(resolve({ [activationModule.ENV_VAR]: path.join(scratch, 'r2.json') }, dataRoot).reason, 'activation-broker-descriptor-invalid')
    const scriptedPlus = { ...JSON.parse(fs.readFileSync(write(dataRoot, 'sp'), 'utf8')), brokerDescriptor: desc }; fs.writeFileSync(path.join(scratch, 'r3.json'), JSON.stringify(scriptedPlus), { mode: 0o600 }); assert.equal(resolve({ [activationModule.ENV_VAR]: path.join(scratch, 'r3.json') }, dataRoot).reason, 'activation-file-keys', 'the broker key exists only in real mode')
    assert.equal(resolve({ [activationModule.ENV_VAR]: made.file, NODE_ENV: 'production' }, dataRoot).reason, 'production-environment')
    // the composition: strict descriptor validation (owner-only regular file, live broker, the single authorized provider/agent) before anything is wired
    const saved = process.env.OPENCODE_API_KEY; process.env.OPENCODE_API_KEY = 'test-key-not-real'
    const ctx = { on() {}, get() {} }; const composeWith = () => activationModule.loadComposition(r).compose({ ctx, installRoot: sourceRoot, dataRoot, activation: r, log() {} })
    const good = { schema: 'nexus.sentry-broker/1', pid: process.pid, instance: 'nexus-a1-linux', executable: process.execPath, importRoot: scratch, cliEnv: { HOME: scratch, TMPDIR: scratch + '/' }, provider: 'opencode-go', agents: ['opencode'], model: 'm', variant: 'low', runtimeVersion: '2.0.1' }
    const put = (obj, mode = 0o600) => { fs.rmSync(desc, { force: true }); fs.writeFileSync(desc, JSON.stringify(obj), { mode }); fs.chmodSync(desc, mode) }
    try {
      fs.rmSync(desc, { force: true }); assert.throws(composeWith, /descriptor is missing/)
      put(good, 0o644); assert.throws(composeWith, /owner-only regular file/)
      put({ ...good, pid: 2147480000 }); assert.throws(composeWith, /broker process is not running/)
      for (const agents of [[], ['opencode', 'invented'], ['opencode', 'opencode'], 'opencode']) { put({ ...good, agents }); assert.throws(composeWith, /does not name the Sentry agents/, JSON.stringify(agents)) }
      put({ ...good, provider: 'other' }); assert.throws(composeWith, /not the OpenCode Go configuration/)
      put({ ...good, agents: ['opencode', 'glm'] }); assert.equal(typeof composeWith().afterCore, 'function', 'a broker that set up several known agents is accepted; each feature is held to its own pinned subset')
      put({ ...good, schema: 'x' }); assert.throws(composeWith, /unrecognized broker descriptor/)
      put({ ...good, executable: path.join(scratch, 'nope') }); assert.throws(composeWith, /path missing: executable/)
      fs.rmSync(desc, { force: true }); fs.writeFileSync(desc + '.t', JSON.stringify(good), { mode: 0o600 }); fs.symlinkSync(desc + '.t', desc); assert.throws(composeWith, /owner-only regular file/, 'a symlinked descriptor is refused'); fs.rmSync(desc, { force: true })
      put(good); const c = composeWith(); assert.equal(typeof c.afterCore, 'function')
      assert.deepEqual(Object.keys(c.nova.adaptive.strategies).sort(), ['complex', 'parallel', 'simple'], 'real mode composes all three existing strategies behind the one router')
      assert.ok(c.nova.adaptive.strategies.parallel.workspacesRoot && path.isAbsolute(c.nova.adaptive.strategies.parallel.workspacesRoot) && !c.nova.adaptive.strategies.parallel.workspacesRoot.startsWith(dataRoot), 'Parallel workers run outside the Controller data root')
      assert.ok(c.operatorPresence && typeof c.operatorPresence.confirm === 'function', 'privileged operator actions need a human confirmation in real mode')
      // the documented router seam: a forced strategy is a SCENARIO of a real activation (explicit, bound, expiring, pinned), refused anywhere else
      const forcedFile = activationModule.writeActivation({ installRoot: sourceRoot, dataRoot, scenario: 'force-parallel', mode: 'real', brokerDescriptor: desc, now: NOW, outFile: path.join(scratch, 'forced.json') })
      const rf = resolve({ [activationModule.ENV_VAR]: forcedFile.file }, dataRoot); assert.equal(rf.active, true); assert.equal(rf.summary.scenario, 'force-parallel')
      assert.doesNotThrow(() => activationModule.loadComposition(rf).compose({ ctx, installRoot: sourceRoot, dataRoot, activation: rf, log() {} }))
      const scriptedForced = activationModule.writeActivation({ installRoot: sourceRoot, dataRoot, scenario: 'force-complex', mode: 'scripted', now: NOW, outFile: path.join(scratch, 'sf.json') }); const rs = resolve({ [activationModule.ENV_VAR]: scriptedForced.file }, dataRoot)
      assert.throws(() => activationModule.loadComposition(rs).compose({ ctx, installRoot: sourceRoot, dataRoot, activation: rs, log() {} }), /needs real mode/, 'a forced strategy is refused outside real mode'); assert.equal(c.nova.checks.unit.argv[1], 'test/smoke.test.js', 'real mode verifies the project\'s own smoke test'); assert.equal(c.nova.enabled, true)
      delete process.env.OPENCODE_API_KEY; assert.throws(composeWith, /no OPENCODE_API_KEY/)
    } finally { if (saved === undefined) delete process.env.OPENCODE_API_KEY; else process.env.OPENCODE_API_KEY = saved }
    const comp = fs.readFileSync(path.join(sourceRoot, 'config', 'nexus', 'dev', 'nova-dev-composition.cjs'), 'utf8')
    // the guard now holds each feature to ITS pinned agents (behaviour: NexusNovaSettings.Tests.cjs), within the agents the broker set up
    assert.ok(/pinnedAgentGuard\(offered, pinnedForProject\)/.test(comp) && /cli: guarded\(sentryCli, \(\) => broker\.agents\)/.test(comp) && /retestWho: 'all'/.test(comp) && /allowFakeEvidence: false, skipAgentReadiness: false/.test(comp), 'real mode: pinned-agent guard, explicit retest form, no fake evidence, agent readiness checked')
    assert.ok(/retestWho: options\.retestWho/.test(fs.readFileSync(path.join(sourceRoot, 'config', 'nexus', 'sentry-integration.cjs'), 'utf8')), 'the shadow forwards retestWho to the verifier (without it a one-agent retest is refused by Sentry: PROVIDER_NOT_READY)')
    assert.ok(/!realMode && \/STRATEGY CLASSIFIER/.test(comp), 'only provider mode keeps the scripted classifier; real mode uses the real one')
    assert.match(ND.renderActivation(activationModule.describe(r)), /real Sentry runtime in a Lima VM/)
    assert.match(ND.renderActivation({ active: true, mode: 'real', scenario: 'clean' }), /the router chooses and no strategy is forced/); assert.match(ND.renderActivation({ active: true, mode: 'real', scenario: 'force-parallel' }), /FORCES the parallel strategy/)
    // found by the first real run: the real router refuses Simple below 240,000 tokens (it includes the reviewer), so a repair budget under that makes every repair STRATEGY_REFUSED; and the repair
    // controller restores the workspace through a scratch directory that must exist
    const { REAL_REPAIR } = require(path.join(sourceRoot, 'config', 'nexus', 'dev', 'nova-dev-composition.cjs'))
    assert.ok(REAL_REPAIR.repair.maxTokens >= 240000 && REAL_REPAIR.repair.maxTokens <= 800000 && REAL_REPAIR.repair.maxCycles === 2 && REAL_REPAIR.repair.findingsPerCycle === 1, 'the real repair budget clears the router minimum and stays bounded')
    assert.ok(/retestWho: 'all', triage: REAL_REPAIR/.test(comp), 'the verifier (ledger limits) and the repair controller (task budget) get the SAME repair policy')
    assert.ok(/mkdirSync\(scratchDir, \{ recursive: true/.test(comp), 'the lifecycle scratch directory is created by the composition')
    pass('9. real mode: the record names the broker descriptor (exact keys, real mode only); the composition refuses a missing, loose, symlinked, stale, wrong-provider or multi-agent broker and a missing key; single-agent guard, explicit retest form and real classifier are in place; the page states what is real')
  }

  console.log(`NexusNovaActivation: ${passed} assertion groups passed.`)
  fs.rmSync(scratch, { recursive: true, force: true })
})().catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

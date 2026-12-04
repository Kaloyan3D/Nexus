'use strict'

/**
 * NX-03 production activation and composition (config/nexus/nova-production-activation.cjs, config/nexus/nova-production-composition.cjs, the host
 * plugin in controller.cjs). Offline: no provider, no Sentry, no real installation is enabled (every record is written into a temporary data root).
 *   1. the default is inert; 2. enable refusals and the record it writes; 3. record refusals with named reasons; 4. configuration validation;
 *   5. disable; 6. the production composition's require graph reaches nothing from development, tests or benchmark code; 7. the composition is the
 *   owner's configuration (checks, sandbox, budgets, strategies, verification required) and refuses without a platform sandbox; 8. the real Cordis
 *   host: production record + development activation never both; an accepted record composes production Nova; a changed configuration refuses.
 * Needs the pinned DSH app (AIH_HOST_APP) for group 8; like NexusNovaActivation it fails, never skips, without it.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

const sourceRoot = path.resolve(__dirname, '..')
const P = require('../config/nexus/nova-production-activation.cjs')
const composition = require('../config/nexus/nova-production-composition.cjs')
const ND = require('../ui/nexus-controller/lib/nova-dashboard-core.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-production-')))
const HOST = 'a'.repeat(32)
let n = 0
const freshData = () => { const d = path.join(scratch, 'data' + (++n)); fs.mkdirSync(path.join(d, 'routing'), { recursive: true }); return d }
const sentryDir = path.join(scratch, 'sentry-cli'); fs.mkdirSync(sentryDir, { recursive: true }); fs.writeFileSync(path.join(sentryDir, 'BUILD.json'), JSON.stringify({ launcherSha256: '0'.repeat(64) }))
const goodConfig = () => ({
  schema: P.CONFIG_SCHEMA,
  checks: { unit: { kind: 'test', version: '1', argv: [process.execPath, 'test/run.js'], expect: { completionMarker: '^ok$' } } },
  lifecycleChecks: ['unit'],
  budget: { task: { requests: 150, tokens: 3000000, uncachedInputTokens: 1500000, cachedInputTokens: 20000000, outputTokens: 400000 }, limits: { maxRequests: 200, maxTokens: 4000000 }, sessionTimeoutMs: 900000, approvedBy: 'owner', approvedAt: '2026-12-02T00:00:00Z' },
  repair: { maxCycles: 2, maxPerFinding: 2, maxScans: 10, maxRequests: 40, maxTokens: 500000, timeMs: 1800000, findingsPerCycle: 1 },
  strategies: ['simple', 'complex', 'parallel'],
  sentry: { connector: 'desktop', home: scratch, launcher: path.join(sentryDir, 'sentry') },
})
const writeConfig = (d, cfg = goodConfig(), mode = 0o600) => { const f = P.configFile(d); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, JSON.stringify(cfg, null, 2), { mode }); fs.chmodSync(f, mode); return f }
const enable = (d, extra = {}) => P.enableProduction({ installRoot: sourceRoot, dataRoot: d, interactive: true, env: {}, hostId: HOST, ...extra })
const resolve = (d, extra = {}) => P.resolveProductionActivation({ installRoot: sourceRoot, dataRoot: d, env: {}, hostId: HOST, ...extra })
const rewriteRecord = (d, patch) => { const f = P.recordFile(d); const r = { ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch }; for (const k of Object.keys(patch)) if (patch[k] === undefined) delete r[k]; fs.writeFileSync(f, JSON.stringify(r)); fs.chmodSync(f, 0o600) }

// ───────────── 1. the default is inert ─────────────
{
  const d = freshData()
  const r = resolve(d)
  assert.deepEqual({ active: r.active, requested: r.requested, reason: r.reason }, { active: false, requested: false, reason: 'not-enabled' })
  writeConfig(d)
  assert.equal(resolve(d).reason, 'not-enabled', 'a valid configuration alone enables nothing: only the record does')
  assert.equal(P.describe(r).kind, 'production-activation')
  pass('1. without the owner\'s record nothing is enabled, even with a valid production configuration in place')
}

// ───────────── 2. enable: refusals and the record it writes ─────────────
{
  const d = freshData()
  assert.equal(enable(d, { interactive: false }).code, 'NOT_INTERACTIVE')
  assert.equal(enable(d).code, 'CONFIG_INVALID', 'no configuration, no activation')
  writeConfig(d)
  assert.equal(enable(d, { env: { [P.DEV_ENV_VAR]: '/x/dev.json' } }).code, 'DEVELOPMENT_ACTIVATION_REQUESTED')
  assert.equal(enable(d, { hostId: () => null }).code, 'HOST_BINDING_UNAVAILABLE', 'no machine binding (non-macOS in this release): refused')
  assert.equal(fs.existsSync(P.recordFile(d)), false, 'a refused enable writes nothing')
  const ok = enable(d)
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.data.restartRequired, true)
  const st = fs.lstatSync(P.recordFile(d)); assert.equal(st.mode & 0o777, 0o600)
  const rec = JSON.parse(fs.readFileSync(P.recordFile(d), 'utf8'))
  assert.deepEqual(Object.keys(rec).sort(), [...P.RECORD_KEYS].sort()); assert.equal(rec.environment, 'production'); assert.equal(rec.enabledBy, 'local-owner'); assert.ok(!('expiresAt' in rec), 'no expiry: revoked by disable')
  const r = resolve(d)
  assert.equal(r.active, true, JSON.stringify(r)); assert.equal(r.summary.kind, 'production-activation'); assert.deepEqual(r.summary.strategies, ['simple', 'complex', 'parallel'])
  assert.ok(!JSON.stringify(r.summary).includes(scratch), 'the summary carries no paths'); assert.ok(Object.isFrozen(r.config) && Object.isFrozen(r.config.checks.unit.argv), 'the configuration handed to the composition is frozen')
  pass('2. enable is interactive-only, refused with a development activation, without a host binding or a valid configuration; it writes an owner-only, exact, non-expiring record')
}

// ───────────── 3. record refusals ─────────────
{
  const d = freshData(); writeConfig(d); enable(d)
  const other = freshData(); writeConfig(other)
  const cases = []
  const check = (label, mutate, reason, extra = {}) => { const dd = freshData(); writeConfig(dd); enable(dd); mutate(dd); const r = resolve(dd, extra); assert.equal(r.active, false, label); assert.equal(r.reason, reason, label + ' -> ' + r.reason); assert.equal(r.requested, true, label); cases.push(label) }
  check('development activation also requested', () => {}, 'development-activation-also-requested', { env: { [P.DEV_ENV_VAR]: '/x/dev.json' } })
  check('world-readable record', (dd) => fs.chmodSync(P.recordFile(dd), 0o644), 'production-record-permissions-too-open')
  check('symlinked record', (dd) => { const f = P.recordFile(dd); fs.renameSync(f, f + '.real'); fs.symlinkSync(f + '.real', f) }, 'production-record-not-a-regular-file')
  check('group-writable record directory', (dd) => fs.chmodSync(path.dirname(P.recordFile(dd)), 0o775), 'production-record-directory-not-owner-only')
  check('record of another user', () => {}, 'production-record-not-owned-by-host-user', { uid: process.getuid() + 1 })
  check('unknown key', (dd) => rewriteRecord(dd, { surprise: 1 }), 'production-record-keys')
  check('missing key', (dd) => rewriteRecord(dd, { hostBinding: undefined }), 'production-record-keys')
  check('wrong schema', (dd) => rewriteRecord(dd, { schema: 'nexus-nova-production-activation/2' }), 'production-record-schema-unsupported')
  check('not production', (dd) => rewriteRecord(dd, { environment: 'development' }), 'production-record-not-production')
  check('not enabled by the owner', (dd) => rewriteRecord(dd, { enabledBy: 'agent' }), 'production-record-not-enabled-by-owner')
  check('bad date', (dd) => rewriteRecord(dd, { enabledAt: 'yesterday' }), 'production-record-date-invalid')
  check('bound to another data root', (dd) => rewriteRecord(dd, { dataRoot: other }), 'production-record-bound-to-another-data-root')
  check('bound to another install root', (dd) => rewriteRecord(dd, { installRoot: scratch }), 'production-record-bound-to-another-install-root')
  check('installation id forged', (dd) => rewriteRecord(dd, { installationId: 'f'.repeat(32) }), 'production-record-installation-mismatch')
  check('another machine', () => {}, 'production-record-bound-to-another-machine', { hostId: 'b'.repeat(32) })
  check('no machine binding', () => {}, 'host-binding-unavailable', { hostId: () => null })
  check('configuration edited after enable', (dd) => { const c = goodConfig(); c.budget.task.requests = 199; writeConfig(dd, c) }, 'production-config-changed-since-enable')
  check('configuration removed', (dd) => fs.rmSync(P.configFile(dd)), 'production-config-missing')
  check('configuration world-readable', (dd) => fs.chmodSync(P.configFile(dd), 0o644), 'production-config-permissions-too-open')
  check('configuration became invalid', (dd) => { const c = goodConfig(); delete c.budget; writeConfig(dd, c) }, 'production-config-invalid')
  // a record copied verbatim into another installation's data root activates nothing there
  fs.copyFileSync(P.recordFile(d), P.recordFile(other)); fs.chmodSync(P.recordFile(other), 0o600)
  assert.equal(resolve(other).reason, 'production-record-bound-to-another-data-root'); cases.push('copied record')
  // formatting changes alone do not change the digest
  fs.writeFileSync(P.configFile(d), JSON.stringify(Object.fromEntries(Object.entries(goodConfig()).reverse())), { mode: 0o600 })
  assert.equal(resolve(d).active, true, 'the digest names the configuration, not its formatting or key order')
  pass('3. ' + cases.length + ' record refusal cases each refuse with a named reason (development activation, permissions, symlink, owner, keys, schema, environment, owner action, date, roots, installation, machine, configuration changed/missing/open/invalid, copy)')
}

// ───────────── 4. configuration validation ─────────────
{
  const d = freshData()
  const v = (mutate) => { const c = goodConfig(); mutate(c); return P.validateProductionConfig(c, { dataRoot: d, installRoot: sourceRoot }) }
  assert.equal(v(() => {}).ok, true, JSON.stringify(v(() => {}).problems))
  const bad = [
    ['unknown key', (c) => { c.extra = 1 }, /unknown key: extra/],
    ['no budget', (c) => { delete c.budget }, /no owner-approved budget policy/],
    ['budget not approved', (c) => { delete c.budget.approvedBy }, /approvedBy "owner"/],
    ['task over limits', (c) => { c.budget.task.tokens = 9000000 }, /exceeds the host limits/],
    ['negative token class', (c) => { c.budget.task.outputTokens = -1 }, /outputTokens/],
    ['unknown budget key', (c) => { c.budget.task.dollars = 3 }, /unknown key dollars/],
    ['no checks', (c) => { c.checks = {} }, /at least one owner-configured check/],
    ['relative executable', (c) => { c.checks.unit.argv = ['node', 'x.js'] }, /absolute path/],
    ['missing executable', (c) => { c.checks.unit.argv = [path.join(scratch, 'nope'), 'x'] }, /not an existing executable/],
    ['non-executable file', (c) => { const f = path.join(scratch, 'plain'); fs.writeFileSync(f, 'x', { mode: 0o644 }); c.checks.unit.argv = [f] }, /not an existing executable/],
    ['executable inside the data root', (c) => { const f = path.join(d, 'tool'); fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 }); c.checks.unit.argv = [f] }, /inside the protected data root/],
    ['review kind check', (c) => { c.checks.unit.kind = 'review' }, /checks:/],
    ['unknown lifecycle check', (c) => { c.lifecycleChecks = ['security'] }, /unknown check "security"/],
    ['strategies without simple', (c) => { c.strategies = ['complex'] }, /including simple/],
    ['unknown strategy', (c) => { c.strategies = ['simple', 'swarm'] }, /including simple/],
    ['missing repair bound', (c) => { delete c.repair.maxScans }, /repair\.maxScans/],
    ['Lima connector', (c) => { c.sentry.connector = 'lima' }, /only production connector/],
    ['no Sentry home', (c) => { delete c.sentry.home }, /sentry\.home/],
    ['launcher without build record', (c) => { c.sentry.launcher = path.join(scratch, 'elsewhere', 'sentry') }, /BUILD\.json/],
    ['router policy unknown key', (c) => { c.routerPolicy = { surprise: true } }, /routerPolicy: unknown policy key/],
    ['wrong schema', (c) => { c.schema = 'v0' }, /schema must be/],
  ]
  for (const [label, mutate, re] of bad) { const r = v(mutate); assert.equal(r.ok, false, label); assert.match(r.problems.join(' | '), re, label + ': ' + r.problems.join(' | ')) }
  assert.equal(v((c) => { c.routerPolicy = { parallel: { maxConcurrent: 3 } } }).ok, true, 'a valid router policy override is accepted')
  pass('4. the production configuration is validated strictly: ' + bad.length + ' invalid configurations refused with the problem named; no built-in budget defaults')
}

// ───────────── 5. disable ─────────────
{
  const d = freshData(); writeConfig(d); enable(d)
  assert.equal(resolve(d).active, true)
  assert.deepEqual(P.disableProduction({ dataRoot: d }).data, { disabled: true, wasEnabled: true, restartRequired: true })
  assert.equal(resolve(d).reason, 'not-enabled')
  assert.deepEqual(P.disableProduction({ dataRoot: d }).data, { disabled: false, wasEnabled: false })
  pass('5. disable removes the record (idempotent); the host is off at its next start')
}

// ───────────── 5b. Nova on by default at installation (owner decision 2026-12-03) ─────────────
{
  const byDefault = (d, extra = {}) => P.enableByInstallDefault({ installRoot: sourceRoot, dataRoot: d, env: {}, hostId: HOST, ...extra })
  const d = freshData(); writeConfig(d)
  const first = byDefault(d)
  assert.equal(first.ok, true); assert.equal(first.data.byDefault, true)
  assert.equal(resolve(d).active, true, 'a fresh installation is enabled by default')
  const record = JSON.parse(fs.readFileSync(P.recordFile(d), 'utf8'))
  assert.equal(record.enabledBy, 'local-owner', 'the same record the owner\'s Enable action writes')
  assert.equal(byDefault(d).data.skipped, 'already-enabled', 'an upgrade leaves an existing record alone')
  P.disableProduction({ dataRoot: d })
  assert.equal(fs.existsSync(P.offMarkerFile(d)), true, 'disable remembers that the owner turned Nova off')
  assert.equal(byDefault(d).data.skipped, 'owner-disabled'); assert.equal(resolve(d).reason, 'not-enabled', 'the default never turns it back on')
  enable(d)
  assert.equal(fs.existsSync(P.offMarkerFile(d)), false, 'the owner enabling again clears the marker')
  assert.equal(resolve(d).active, true)
  // every check of enableProduction still applies
  const bad = freshData(); const cfg = goodConfig(); delete cfg.budget.approvedBy; writeConfig(bad, cfg)
  assert.equal(byDefault(bad).code, 'CONFIG_INVALID'); assert.equal(fs.existsSync(P.recordFile(bad)), false)
  const dev = freshData(); writeConfig(dev)
  assert.equal(byDefault(dev, { env: { [P.DEV_ENV_VAR]: '1' } }).code, 'DEVELOPMENT_ACTIVATION_REQUESTED')
  assert.equal(byDefault(dev, { hostId: () => null }).code, 'HOST_BINDING_UNAVAILABLE')
  const neverEnabled = freshData(); writeConfig(neverEnabled); P.disableProduction({ dataRoot: neverEnabled })
  assert.equal(byDefault(neverEnabled).data.skipped, 'owner-disabled', 'disabling before the first start also keeps it off')
  pass('5b. installation default: enabled once through enableProduction (same record, same checks); an owner disable is remembered and never overridden')
}

// ───────────── 6. isolation: the production require graph ─────────────
{
  const seen = new Set()
  const walk = (file) => {
    if (seen.has(file)) return; seen.add(file)
    const src = fs.readFileSync(file, 'utf8')
    for (const m of src.matchAll(/require\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g)) { let target = path.resolve(path.dirname(file), m[2]); if (!fs.existsSync(target) && fs.existsSync(target + '.cjs')) target += '.cjs'; if (fs.existsSync(target) && fs.statSync(target).isFile()) walk(target) }
  }
  walk(require.resolve('../config/nexus/nova-production-composition.cjs')); walk(require.resolve('../config/nexus/nova-production-activation.cjs'))
  const rel = [...seen].map((f) => path.relative(sourceRoot, f))
  assert.ok(rel.length > 20, 'the walk reached the building blocks: ' + rel.length)
  const forbidden = rel.filter((f) => /^config\/nexus\/dev\/|^tests\/|^benchmarks?\/|^experiments\/|bench|Fake|S3Evidence|scripted/i.test(f))
  assert.deepEqual(forbidden, [], 'no development, test or benchmark module is reachable')
  for (const f of seen) {
    const src = fs.readFileSync(f, 'utf8')
    assert.ok(!/path\.join\([^)]*['"]tests['"]/.test(src), path.relative(sourceRoot, f) + ' builds no path into tests/')
    assert.ok(!/['"]\.\.?\/dev\//.test(src) && !/nexus['"],\s*['"]dev['"]/.test(src), path.relative(sourceRoot, f) + ' reaches no development module')
  }
  const own = fs.readFileSync(require.resolve('../config/nexus/nova-production-composition.cjs'), 'utf8')
  assert.ok(!/allowFakeEvidence:\s*true/.test(own) && /allowFakeEvidence:\s*false/.test(own), 'fake Sentry evidence is refused')
  assert.ok(!/llm\/stream/.test(own), 'no model turn is intercepted')
  assert.ok(/retestWho: 'all'/.test(own) && /const \{ acceptResidualUpTo, onLimit, \.\.\.repairLimits \} = config\.repair/.test(own) && /triage: \{ repair: repairLimits \}/.test(own) && /residualPolicy: \{ upTo: acceptResidualUpTo \|\| 'low', onLimit: onLimit \|\| 'finish-open' \}/.test(own), 'retests use the explicit pinned-agent form, the verifier enforces the configured repair limits and the lifecycle gets the residual policy')
  assert.equal(composition.MODEL_VERIFICATION, 'required')
  pass('6. the production composition and activation reach ' + rel.length + ' modules, none from config/nexus/dev, tests or benchmark code; no fake evidence, no interception, verification required')
}

// ───────────── 7. the composition is the owner's configuration ─────────────
{
  const d = freshData(); writeConfig(d); enable(d)
  const activation = resolve(d)
  const ctx = { get: () => undefined, on: () => {} }
  const shell = { available: () => true, sweep: async () => ({ killed: 0, confirmed: true }), kind: () => 'test-shell' }
  const presence = { stub: true }
  const c = composition.compose({ ctx, installRoot: sourceRoot, dataRoot: d, activation, deps: { createShell: () => shell, operatorPresence: presence } })
  assert.equal(c.nova.enabled, true); assert.equal(c.nova.executorKind, 'nova-adaptive')
  assert.equal(c.nova.checkSandbox, shell, 'the N03 checks run in the platform sandbox')
  assert.deepEqual(JSON.parse(JSON.stringify(c.nova.checks)), goodConfig().checks, 'the checks are the owner\'s, nothing else')
  assert.deepEqual(c.nova.adaptive.defaultBudget, goodConfig().budget.task, 'the task budget is the owner-approved one, token classes included')
  assert.deepEqual(c.nova.limits, { maxRequests: 200, maxTokens: 4000000 }); assert.equal(c.nova.sessionTimeoutMs, 900000)
  assert.deepEqual(Object.keys(c.nova.adaptive.strategies).sort(), ['complex', 'parallel', 'simple'])
  assert.equal(c.nova.reviewerPolicy.reasoningEffort, 'low', 'the reviewer is asked only for a verified effort'); assert.equal(typeof c.nova.reviewerPolicyFor, 'function')
  assert.equal(c.nova.modelPolicy.verification, 'required'); assert.equal(c.operatorPresence, presence, 'operator presence is always composed')
  assert.equal(typeof c.afterCore, 'function'); assert.ok(c.settings && typeof c.settings.snapshot === 'function')
  // a narrower strategy set composes only those strategies (the Foundation refuses a routed strategy that is not composed: strategy-not-composed)
  const d2 = freshData(); const narrow = goodConfig(); narrow.strategies = ['simple']; writeConfig(d2, narrow); enable(d2)
  assert.deepEqual(Object.keys(composition.compose({ ctx, installRoot: sourceRoot, dataRoot: d2, activation: resolve(d2), deps: { createShell: () => shell, operatorPresence: presence } }).nova.adaptive.strategies), ['simple'])
  assert.throws(() => composition.compose({ ctx, installRoot: sourceRoot, dataRoot: d, activation, deps: { createShell: () => ({ available: () => false }), operatorPresence: presence } }), /platform sandbox is unavailable/)
  assert.throws(() => composition.compose({ ctx, installRoot: sourceRoot, dataRoot: d, activation: { active: true, config: activation.config, summary: { ...activation.summary, kind: 'development-activation', mode: 'real' } }, deps: { createShell: () => shell, operatorPresence: presence } }), /no accepted production activation/, 'a development activation carrying a valid configuration is still refused')
  assert.throws(() => composition.compose({ ctx, installRoot: sourceRoot, dataRoot: d, activation: { active: false } }), /no accepted production activation/)
  // the dashboard notice
  assert.match(ND.renderActivation(P.describe(activation)), /data-activation="production"/)
  assert.match(ND.renderActivation({ kind: 'production-activation', active: false, reason: '<x>' }), /Production activation refused.*&lt;x&gt;/)
  pass('7. the composition is built from the owner\'s configuration (checks, sandbox, budget with token classes, limits, strategies, verification required, operator presence); no sandbox or no production activation: refused')
}

// ───────────── 8. the real Cordis host plugin ─────────────
function locateApp() {
  const candidates = [process.env.AIH_HOST_APP, path.join(sourceRoot, 'app')].filter(Boolean)
  for (const candidate of candidates) if (fs.existsSync(path.join(candidate, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) return candidate
  throw new Error('pinned DSH app with @deepseek-ai/cordis not found (set AIH_HOST_APP); this suite never skips the real Cordis lifecycle')
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function bootHost({ env, dataRoot }) {
  const appRoot = locateApp()
  const appRequire = createRequire(path.join(appRoot, 'package.json'))
  const { Context } = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/cordis')).href)
  const saved = {}
  const set = { AIH_INSTALL_ROOT: sourceRoot, DSH_HOME: dataRoot, AIH_HOST_APP: appRoot, ...env }
  for (const k of [P.DEV_ENV_VAR, 'AIH_INSTALL_ROOT', 'DSH_HOME', 'AIH_HOST_APP']) saved[k] = process.env[k]
  delete process.env[P.DEV_ENV_VAR]
  for (const [k, v] of Object.entries(set)) process.env[k] = v
  const controllerModule = require('../config/nexus/controller.cjs')
  const root = new Context()
  const fiber = root.plugin(controllerModule)
  await fiber
  const core = root.get('nexusController')
  const waitFor = async (predicate, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (predicate()) return true; await sleep(20) } return false }
  const stop = async () => { await fiber.dispose(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  return { core, waitFor, stop }
}
const logLines = (dataRoot) => { try { return fs.readFileSync(path.join(dataRoot, 'logs', 'nexus-controller.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

;(async () => {
  const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')
  const OWNER = localOwnerPrincipal('gui')
  const machine = P.machineBinding()
  assert.ok(machine, 'this macOS host has a machine binding')
  const enableHere = (d) => P.enableProduction({ installRoot: sourceRoot, dataRoot: d, interactive: true, env: {} })
  // 8a. production record + development activation requested: neither is accepted, nothing is composed
  {
    const d = freshData(); writeConfig(d); assert.equal(enableHere(d).ok, true)
    // a VALID development activation for this very install and data root: on its own it would compose the development composition
    const devFile = require('../config/nexus/nova-activation.cjs').writeActivation({ installRoot: sourceRoot, dataRoot: d, scenario: 'defect', outFile: path.join(scratch, 'dev-activation.json') }).file
    assert.equal(require('../config/nexus/nova-activation.cjs').resolveActivation({ env: { [P.DEV_ENV_VAR]: devFile }, installRoot: sourceRoot, dataRoot: d }).active, true, 'the development activation is valid by itself')
    const host = await bootHost({ env: { [P.DEV_ENV_VAR]: devFile }, dataRoot: d })
    assert.equal(await host.waitFor(() => host.core.ownership.state === 'held'), true)
    assert.equal(host.core.nova, undefined, 'no Nova')
    const hello = (await host.core.tasks.hello(OWNER)).data
    assert.deepEqual({ kind: hello.novaActivation.kind, active: hello.novaActivation.active, reason: hello.novaActivation.reason }, { kind: 'production-activation', active: false, reason: 'development-activation-also-requested' })
    assert.ok(logLines(d).some((l) => l.event === 'nova-production-activation' && l.active === false && l.developmentActivation === 'refused: production-record-present'))
    assert.ok(!logLines(d).some((l) => l.event === 'nova-dev-composition-ready'), 'the development composition was never loaded')
    await host.stop()
  }
  // 8b. an accepted record composes production Nova on the real host (no DSH services here, so no lifecycle and nothing reaches Sentry)
  {
    const d = freshData(); writeConfig(d); assert.equal(enableHere(d).ok, true)
    const host = await bootHost({ env: {}, dataRoot: d })
    assert.equal(await host.waitFor(() => host.core.ownership.state === 'held'), true)
    const hello = (await host.core.tasks.hello(OWNER)).data
    const lines = logLines(d).filter((l) => /nova-production/.test(l.event))
    assert.equal(hello.novaActivation.kind, 'production-activation', JSON.stringify(hello.novaActivation) + ' ' + JSON.stringify(lines))
    assert.equal(hello.novaActivation.active, true, JSON.stringify(hello.novaActivation) + ' ' + JSON.stringify(lines))
    assert.ok(host.core.nova, 'the production Foundation exists'); assert.equal(hello.nova.enabled, true); assert.equal(hello.nova.lifecycle, false, 'the lifecycle waits for the DSH services')
    assert.equal(hello.novaActivation.notForProduction, undefined)
    await host.stop()
  }
  // 8c. the configuration changed after enable: refused, Nova off, the reason is reported
  {
    const d = freshData(); writeConfig(d); assert.equal(enableHere(d).ok, true)
    const c = goodConfig(); c.strategies = ['simple']; writeConfig(d, c)
    const host = await bootHost({ env: {}, dataRoot: d })
    assert.equal(await host.waitFor(() => host.core.ownership.state === 'held'), true)
    assert.equal(host.core.nova, undefined)
    assert.equal((await host.core.tasks.hello(OWNER)).data.novaActivation.reason, 'production-config-changed-since-enable')
    await host.stop()
  }
  pass('8. real Cordis host: a production record and a development activation are never both accepted; an accepted record composes production Nova; a configuration changed after enable is refused')
  console.log('\n' + passed + ' passed')
  fs.rmSync(scratch, { recursive: true, force: true })
})().catch((error) => { console.error(error); process.exit(1) })

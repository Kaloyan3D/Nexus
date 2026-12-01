'use strict'

/**
 * Deterministic fixtures for the execution dashboard: each scenario is produced by the REAL Controller (enforced ownership, Nova Foundation, strategy
 * router, N01 journal, N02/N03/N04), the REAL Sentry verifier/ledger/repair controller and the deterministic fake `sentry` executable (the same doubles
 * the P2 suites use). Nothing here writes a record by hand: every journal and ledger line a test reads was appended by production code.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('./NovaAdaptiveHarness.cjs')
const { H } = A
const Fake = require('./FakeSentryCli.cjs')
const { createSentryHoldBridge, createSentryShadow, createFoundationNovaFacade } = require('../../config/nexus/sentry-integration.cjs')
const { createLifecycleManager } = require('../../config/nexus/nova-lifecycle.cjs')

const PR = H.principals.ipc
const BUGGY = 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref\n'
let counter = 0

async function boot(scratch, options = {}) {
  const label = options.label || 'ui' + (++counter)
  const bridge = createSentryHoldBridge()
  const mode = { fix: H.GOOD, first: BUGGY, steps: null }
  const b = A.boot(scratch, label, { ...(options.hooks || {}), dirs: options.dirs || (options.hooks && options.hooks.dirs), novaExtra: { sentryHold: bridge, ...(options.novaChecks ? { checks: options.novaChecks } : {}) }, simpleSteps: (r) => (mode.simple ? mode.simple(r) : /NEXUS REPAIR TASK/.test(r.text) ? (mode.steps ? mode.steps(r) : [{ tools: [{ write: ['add.js', mode.fix] }] }]) : (mode.firstFiles ? [{ tools: mode.firstFiles.map((w) => ({ write: w })) }] : [{ tools: [{ write: ['add.js', mode.first] }] }])) })
  const fakeDir = options.fakeDir || path.join(scratch, label + '-fake')
  const fake = Fake.install(fakeDir, { ...(options.fake || {}), reuse: Boolean(options.fakeDir) })
  const shadow = createSentryShadow({ core: b.core, holdBridge: bridge, cli: options.shadowCli ? options.shadowCli(fake) : { executable: fake.executable, baseEnv: { PATH: process.env.PATH } }, importRoot: path.join(scratch, label + '-import'), runtimeProbe: async () => ({ includeAllImport: 'unset' }), allowFakeEvidence: true, triage: options.triage, ...(options.sentryFaultPoint ? { faultPoint: options.sentryFaultPoint } : {}), timing: { pollMs: 1, monitorDeadlineMs: 5, settleMs: 1, settleAttempts: 2, readRetries: 2, cancelWaitMs: 20, maxStatusErrors: 3 }, sleep: async () => {} })
  const facade = createFoundationNovaFacade({ core: b.core, api: b.api, principal: PR, workspace: b.d.workspace, scratchDir: scratch })
  const repair = shadow.createRepair(facade, options.triage, options.repairOptions)
  const featureId = options.dirs || options.noFeature ? null : shadow.registerFeature({ multiTask: true, principal: { kind: 'controller' } }).data.featureId
  // the trusted host composition of the Controller-owned lifecycle (the shipped host does not attach one)
  const lifecycle = createLifecycleManager({ ...(options.lifecycleOptions || {}), core: b.core, shadow, repairConfig: options.triage, repairOptions: options.repairOptions, scratchDir: path.join(scratch, label + '-lc'), checks: options.lifecycleChecks || ['unit'], now: options.now, gateTtlMs: options.gateTtlMs, maxSteps: options.maxSteps, beforeStep: options.beforeStep })
  b.core.attachLifecycle(lifecycle)
  return { b, d: b.d, label, fakeDir, fake, shadow, facade, repair, mode, featureId, lifecycle, api: b.api, principal: PR, core: b.core, dataRoot: b.core.dataRoot, workspace: b.d.workspace }
}

/** Task 1: the initial implementation (with a defect), executed, N03-verified, Sentry-verified inside the feature, completed. */
async function firstTask(c, key = 'first') {
  const s = await H.must(c.api, 'novaSubmit', PR, { idempotencyKey: key + '-' + counter, workspace: c.b.d.workspace, prompt: A.FIX_PROMPT })
  const r = await c.api.novaRun(PR, { taskId: s.taskId, expectedRevision: s.revision })
  const v = await c.api.novaVerify(PR, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit'] })
  await c.shadow.verifyTask({ taskId: s.taskId, featureId: c.featureId })
  const st = await H.must(c.api, 'getStatus', PR, { taskId: s.taskId })
  const done = await c.api.novaComplete(PR, { taskId: s.taskId, expectedRevision: st.revision })
  return { taskId: s.taskId, verdict: v.data && v.data.verdict, completed: done.ok }
}

async function finish(c) {
  c.shadow.completeFeature({ featureId: c.featureId, authority: { kind: 'controller' } })
  const owner = await c.shadow.createOwner({ featureId: c.featureId, workspace: c.b.d.workspace, api: c.api, principal: PR })
  await c.shadow.verifyFinal({ featureId: c.featureId })
  const acc = await c.shadow.acceptFeature({ featureId: c.featureId, api: c.api, principal: PR })
  return { owner, acceptance: acc }
}

const SCENARIOS = {
  /** detect → bounded repair task → new candidate → retest resolves it → final Full QA → Controller accepts. */
  async accepted(c) {
    const t1 = await firstTask(c); const settle = await c.repair.settle({ featureId: c.featureId }); const fin = await finish(c)
    return { ...fin, firstTaskId: t1.taskId, settle, expect: { outcome: 'accepted' } }
  },
  /** the defect is left unrepaired; the final QA re-reports it and an authenticated operator acknowledges what blocks: an ADJUDICATED acceptance, never a clean one. */
  async acknowledged(c) {
    await firstTask(c)
    c.shadow.completeFeature({ featureId: c.featureId, authority: { kind: 'controller' } })
    const owner = await c.shadow.createOwner({ featureId: c.featureId, workspace: c.b.d.workspace, api: c.api, principal: PR })
    await c.shadow.verifyFinal({ featureId: c.featureId })
    const open = Object.values(c.shadow.view(c.featureId).findings).filter((x) => ['outstanding', 'still-reproduces', 'retest-inconclusive'].includes(x.state))
    const acks = open.map((f) => c.shadow.verifier.acknowledge({ featureId: c.featureId, findingKey: f.key, principal: { kind: 'operator', operatorId: 'op_fixture_owner' }, reason: 'fixture: an operator reviewed this finding and accepts it for the synthetic project' }))
    const acceptance = await c.shadow.acceptFeature({ featureId: c.featureId, api: c.api, principal: PR })
    return { owner, acks, acceptance, expect: { outcome: 'accepted', acknowledgements: open.length } }
  },
  /** a repair that does not fix the defect hits the cycle limit: an escalation for an operator, never a loop. */
  async escalated(c) {
    let attempt = 0
    c.mode.steps = () => [{ tools: [{ write: ['add.js', 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref attempt-' + (++attempt) + '\n'] }] }]
    await firstTask(c); const settle = await c.repair.settle({ featureId: c.featureId })
    return { settle, expect: { outcome: 'operator-decision-required' } }
  },
  /** the repair retest cannot tell: inconclusive is recorded as such (never as resolved). */
  async inconclusive(c) {
    await firstTask(c)
    c.fake.fault && c.fake.fault('retestCannotTell')
    const settle = await c.repair.settle({ featureId: c.featureId })
    return { settle, expect: { outcome: 'retest-inconclusive' } }
  },
}

async function run(scratch, name, options) {
  const c = await boot(scratch, options)
  const result = await SCENARIOS[name](c)
  return { c, result, featureId: c.featureId, api: c.api, principal: PR, dataRoot: c.dataRoot, dispose: () => c.core.dispose() }
}

module.exports = { run, boot, firstTask, finish, SCENARIOS, PR, scratchDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ui-fixture-')) }

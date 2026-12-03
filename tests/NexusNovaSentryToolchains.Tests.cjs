'use strict'
// NexusNovaSentryToolchains.Tests.cjs — Sentry Project Setup before a QA run (config/nexus/sentry-toolchains.cjs + its verifier hook).
// A scripted fake of the five Setup CLI calls: what the project asks for, what the agents need, assessments that take a few polls, installs
// that succeed or fail. Proves: reuse of fresh assessments and installed toolchains (and no call at all for a prepared revision), assessment
// only for the selected agents that need one, polling to completion, install + verification, failures that stop the run, older Sentry skipped.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const T = require('../config/nexus/sentry-toolchains.cjs')
const E = require('../config/nexus/sentry-cli-evidence.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const P = 'proj_01HZZZZZZZZZZZZZZZZZZZZZZZ'

function fakeSentry({ needs = {}, selection = [], library = { go: ['1.22', '1.23'], python: ['3.12'], node: ['22'] }, installed = [], failInstall = [], assessPolls = 2, installPolls = 2, toolchainNeedsFeature = true, notRunning = false } = {}) {
  const calls = []
  const assessing = new Map(); const installing = new Map(); const have = new Set(installed); const errors = new Map()
  const ok = (data) => ({ kind: 'ok', data })
  const tick = () => {
    for (const [a, n] of assessing) { if (n <= 1) { assessing.delete(a); needs[a] = needs[a + ':after'] || { state: 'fresh', needs: [] } } else assessing.set(a, n - 1) }
    for (const [k, n] of installing) { if (n <= 1) { installing.delete(k); if (failInstall.includes(k)) errors.set(k, 'download failed'); else have.add(k) } else installing.set(k, n - 1) }
  }
  const cli = {
    capabilities: async () => { calls.push('capabilities'); return notRunning ? { kind: 'refused', notRunning: true, code: 'SENTRY_DESKTOP_NOT_RUNNING' } : ok({ features: { toolchainNeeds: toolchainNeedsFeature } }) },
    toolchainNeeds: async (id) => { calls.push('needs'); tick(); return ok({ projectId: id, needs: { projectId: id, agents: ['opencode', 'glm', 'deepseek'].map((a) => ({ agentStackId: 'stack_' + a + '_main', state: 'none', ...(needs[a] || {}), assessing: assessing.has(a) })) } }) },
    toolchainAssess: async (id, agents) => { calls.push('assess:' + agents.join(',')); for (const a of agents) assessing.set(a, assessPolls); return ok({ projectId: id, assessment: { started: agents.map((a) => 'stack_' + a + '_main') } }) },
    toolchainSelection: async (id) => { calls.push('selection'); return ok({ projectId: id, selection: { projectId: id, items: selection.map((s) => ({ ...s, state: have.has(s.packId + '@' + s.offered) ? 'match' : s.state })) } }) },
    toolchainStatus: async () => { calls.push('status'); tick(); return ok({ toolchains: Object.entries(library).map(([id, versions]) => ({ id, versions: versions.map((v) => { const k = id + '@' + v; return { version: v, installed: have.has(k), installing: installing.has(k), ...(errors.has(k) ? { error: errors.get(k) } : {}), ...(have.has(k) ? { verification: id + ' ' + v + ' ok' } : {}) } }) })) }) },
    toolchainInstall: async (p, v) => { calls.push('install:' + p + '@' + v); errors.delete(p + '@' + v); installing.set(p + '@' + v, installPolls); return ok({ packId: p, version: v, result: { started: true } }) },
  }
  return { cli, calls, have }
}
const preparer = (cli) => T.createToolchainPreparer({ cli, sleep: async () => {}, pollMs: 1 })

async function main() {
  {
    const s = fakeSentry({ needs: { opencode: { state: 'fresh', needs: [{ packId: 'go', version: '1.22', reason: 'go.mod' }] }, glm: { state: 'fresh', needs: [] } }, installed: ['go@1.22'] })
    const t = preparer(s.cli)
    const r = await t.prepare({ projectId: P, revisionId: 'rev_a', agents: ['opencode', 'glm'] })
    assert.equal(r.ok, true); assert.deepEqual(r.data.assessed, []); assert.deepEqual(r.data.installed, []); assert.equal(r.data.alreadyInstalled[0].packId, 'go')
    assert.ok(!s.calls.some((c) => c.startsWith('assess') || c.startsWith('install')), 'nothing asked, nothing installed')
    const before = s.calls.length
    const again = await t.prepare({ projectId: P, revisionId: 'rev_a', agents: ['glm', 'opencode'] })
    assert.equal(again.data.reused, true); assert.equal(s.calls.length, before, 'a prepared revision (repair / retest) makes no Sentry call at all')
    pass('1. fresh assessments and installed toolchains are reused; the same revision and agents are never prepared twice')
  }
  {
    const s = fakeSentry({ needs: { opencode: { state: 'fresh', needs: [] }, glm: { state: 'stale' }, 'glm:after': { state: 'fresh', needs: [{ packId: 'python', version: '3.12', reason: 'pytest' }] }, deepseek: { state: 'none' } } })
    const r = await preparer(s.cli).prepare({ projectId: P, revisionId: 'rev_b', agents: ['opencode', 'glm'] })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.deepEqual(s.calls.filter((c) => c.startsWith('assess')), ['assess:glm'], 'only the selected agent with a stale assessment is asked (not deepseek, not the fresh one)')
    assert.ok(s.calls.filter((c) => c === 'needs').length >= 3, 'the assessment is polled until it completes')
    assert.deepEqual(s.calls.filter((c) => c.startsWith('install')), ['install:python@3.12'])
    assert.deepEqual(r.data.installed.map((x) => [x.packId, x.version, x.source, x.verification]), [['python', '3.12', 'stack_glm_main', 'python 3.12 ok']])
    assert.ok(s.calls.indexOf('install:python@3.12') < s.calls.lastIndexOf('status'), 'the install is verified by reading status back')
    pass('2. a missing assessment is asked for and polled to completion; what the agent needs is installed and verified as installed')
  }
  {
    const s = fakeSentry({ needs: { opencode: { state: 'fresh', needs: [] } }, selection: [{ packId: 'go', requested: '1.23', offered: '1.23', state: 'not_installed', installed: [] }, { packId: 'ruby', requested: '3.3', state: 'not_offered', installed: [] }] })
    const r = await preparer(s.cli).prepare({ projectId: P, revisionId: 'rev_c', agents: ['opencode'] })
    assert.equal(r.ok, true); assert.deepEqual(s.calls.filter((c) => c.startsWith('install')), ['install:go@1.23'])
    assert.deepEqual(r.data.notOffered.map((x) => x.packId), ['ruby'], 'what Sentry\'s library does not offer is reported, never attempted')
    pass('3. what the project\'s own files ask for is installed; a toolchain Sentry does not offer is reported and skipped')
  }
  {
    const s = fakeSentry({ needs: { opencode: { state: 'fresh', needs: [{ packId: 'go', version: '1.22', reason: 'x' }] } }, failInstall: ['go@1.22'] })
    const t = preparer(s.cli)
    const r = await t.prepare({ projectId: P, revisionId: 'rev_d', agents: ['opencode'] })
    assert.equal(r.ok, false); assert.equal(r.code, 'TOOLCHAIN_INSTALL_FAILED'); assert.match(r.details.failed[0].error, /download failed/)
    const again = await t.prepare({ projectId: P, revisionId: 'rev_d', agents: ['opencode'] })
    assert.equal(again.ok, false); assert.equal(s.calls.filter((c) => c === 'install:go@1.22').length, 2, 'a failed preparation is not remembered: the next attempt installs again')
    pass('4. a failed install stops the run with the reason; a failure is never memoized')
  }
  {
    const s = fakeSentry({ needs: { opencode: { state: 'none' } }, assessPolls: 1000 })
    const t = T.createToolchainPreparer({ cli: s.cli, sleep: async () => {}, pollMs: 1, assessTimeoutMs: 0 })
    const r = await t.prepare({ projectId: P, revisionId: 'rev_e', agents: ['opencode'] })
    assert.equal(r.code, 'TOOLCHAIN_ASSESS_TIMEOUT'); assert.equal(r.retryable, true)
    const off = fakeSentry({ notRunning: true })
    const r2 = await preparer(off.cli).prepare({ projectId: P, revisionId: 'rev_f', agents: ['opencode'] })
    assert.equal(r2.code, 'SENTRY_UNAVAILABLE'); assert.equal(r2.retryable, true)
    const old = fakeSentry({ toolchainNeedsFeature: false })
    const r3 = await preparer(old.cli).prepare({ projectId: P, revisionId: 'rev_g', agents: ['opencode'] })
    assert.equal(r3.ok, true); assert.match(r3.data.skipped, /not-supported/); assert.deepEqual(old.calls, ['capabilities'])
    pass('5. an assessment that never finishes, a stopped Sentry Desktop (retryable) and a Sentry without the Setup commands (skipped) are handled')
  }
  {
    // the verifier prepares before every start and retest; the evidence log records assess and install without prompt text
    const src = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'sentry-verifier.cjs'), 'utf8')
    for (const [from, call] of [['async function startRun', 'cli.runStart('], ['async function startRetest', 'cli.runRetest(']]) {
      const body = src.slice(src.indexOf(from)); const prep = body.indexOf('prepareToolchains('); const start = body.indexOf(call)
      assert.ok(prep > 0 && prep < start && body.slice(prep, start).includes('if (!prep.ok) return prep'), from + ': preparation runs first and a failure starts nothing')
    }
    assert.deepEqual(E.summarizeArgs('toolchainInstall', ['go', '1.22']), { packId: 'go', version: '1.22' })
    assert.deepEqual(E.summarizeArgs('toolchainAssess', [P, ['opencode']]), { projectId: P, agents: ['opencode'] })
    assert.ok(E.RECORDED.includes('toolchainAssess') && E.RECORDED.includes('toolchainInstall'))
    pass('6. the verifier prepares before every run start and retest (a failure starts nothing); assess and install are in the evidence log')
  }
  console.log(`NexusNovaSentryToolchains: ${passed}/6 passed`)
}
module.exports = main
if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1 })

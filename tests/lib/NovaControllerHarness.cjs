'use strict'

/**
 * Shared fixture for the N04 Controller integration suites: a real Controller
 * core (createControllerCore, enforced ownership, Nova Foundation enabled by the
 * test the way a trusted host would), a synthetic provider transport (never a
 * real network, never a credential) and a synthetic controlled executor that
 * stands in for the future Nova agent loop.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourceRoot = path.join(__dirname, '..', '..')
const controllerModule = require('../../config/nexus/controller.cjs')
const taskApi = require('../../config/nexus/task-api.cjs')

// The Foundation accepts a synthetic executor only in an isolated test process (see nova-foundation executorGate).
process.env.NEXUS_NOVA_SYNTHETIC_EXECUTOR = 'isolated-test'
const NODE = process.execPath
const MODELS = [
  { provider: 'p', model: 'eng', capabilities: ['tool-calling'], limits: { contextTokens: 100000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription' },
  { provider: 'p', model: 'rev', capabilities: ['reasoning'], limits: { contextTokens: 100000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription' },
]
const UNIT_CHECK = { kind: 'test', version: '1', argv: [NODE, '-e', "const {add}=require('./add.js');if(add(2,3)!==5){console.error('FAIL: add(2,3)');process.exit(1)};console.log('TESTS DONE: 1 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }
const GOOD = 'exports.add = (a, b) => a + b\n'
const BAD = 'exports.add = (a, b) => a - b\n'
const SUBTLE = 'exports.add = (a, b) => (a === 0 ? b : a + b) // reviewer-only defect: ignores NaN handling\n'

/** Synthetic provider. `mode` selects reviewer behaviour; `calls` records every request. */
function makeTransport(state) {
  return {
    async call(request) {
      state.calls.push({ model: request.model, kind: /reviewNonce: /.test(request.input) ? 'review' : 'engineer', maxOutputTokens: request.maxOutputTokens, responseFormat: request.responseFormat, reasoningEffort: request.reasoningEffort, timeoutMs: request.timeoutMs })
      const usage = { tokens: { input: 100, output: 30, source: 'provider' }, cost: { source: 'unknown' } }
      const m = /reviewNonce: (\S+)/.exec(request.input)
      if (!m) {
        if (state.engineerMode === 'drop') throw new Error('socket hang up')
        return { ok: true, text: 'implementing', usage, reportedModel: request.model }
      }
      const reviewNonce = m[1]
      const shown = String(request.input).includes('=== FILES OF THE CANDIDATE') ? String(request.input).slice(String(request.input).indexOf('=== FILES OF THE CANDIDATE')) : String(request.input)   // the candidate, not the removed lines of its diff
      const bad = /a - b/.test(shown) || /reviewer-only defect/.test(shown)
      const reply = (o) => ({ ok: true, text: JSON.stringify({ reviewNonce, summary: 's', findings: [], ...o }), usage, reportedModel: request.model })
      const mode = state.reviewMode || 'honest'
      if (mode === 'drop') throw new Error('socket hang up')
      if (mode === 'prose') return { ok: true, text: 'looks fine to me', usage, reportedModel: request.model }
      if (mode === 'http') return { ok: false, status: 503, error: 'down' }
      if (mode === 'truncated') return { ok: true, text: '', finish: { status: 'incomplete', reason: 'max_output_tokens', truncated: true }, usage: { tokens: { input: 100, output: 400, source: 'provider' }, cost: { source: 'unknown' } }, reportedModel: request.model }
      if (mode === 'wrong-candidate') return { ...reply({ verdict: 'pass' }), text: JSON.stringify({ reviewNonce, candidateId: 'cand_' + 'f'.repeat(64), verdict: 'pass' }) }
      if (mode === 'wrong-snapshot') return { ...reply({ verdict: 'pass' }), text: JSON.stringify({ reviewNonce, snapshotDigest: 'f'.repeat(64), verdict: 'pass' }) }
      if (mode === 'always-pass') return reply({ verdict: 'pass' })
      return reply({ verdict: bad ? 'fail' : 'pass', findings: bad ? [{ severity: 'high', path: 'add.js', message: 'defect' }] : [] })
    },
  }
}

function makeExecutor(state) {
  return async ({ workspaceRoot, prompt }) => {
    state.executed = (state.executed || 0) + 1
    const code = /SUBTLE/.test(prompt) ? SUBTLE : /DEFECT/.test(prompt) ? BAD : GOOD
    fs.writeFileSync(path.join(workspaceRoot, 'add.js'), code)
    return { summary: 'wrote add.js' }
  }
}

function dirs(base, name) {
  const root = fs.mkdtempSync(path.join(base, name + '-'))
  const dataRoot = path.join(root, 'data'); const workspace = path.join(root, 'ws')
  fs.mkdirSync(path.join(dataRoot, 'routing'), { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'README.md'), 'Adds numbers.\n')
  return { root, dataRoot, workspace }
}

/** Create a Controller core under `dataRoot` as a trusted host would: enforced ownership + Nova enabled. */
function bootCore(d, state, options = {}) {
  const core = controllerModule.createControllerCore({
    installRoot: sourceRoot,
    dataRoot: d.dataRoot,
    enforceOwnership: true,
    managedIntake: false,
    workspaceAuthorizer: options.workspaceAuthorizer || (async (p) => options.authorized ? options.authorized(p) : true),
    nova: options.nova === false ? undefined : {
      enabled: true,
      models: MODELS,
      agents: { engineer: { provider: 'p', model: 'eng' }, reviewer: { provider: 'p', model: 'rev' } },
      transport: options.transport || makeTransport(state),
      executor: options.executor || makeExecutor(state),
      executorKind: 'synthetic-test',
      checks: { unit: UNIT_CHECK },
      faultPoint: options.faultPoint,
      verifierFaultPoint: options.verifierFaultPoint,
      ...(options.novaExtra || {}),
    },
  })
  if (options.hold !== false) core.setOwnership({ state: 'held', generation: options.generation || 'gen-' + Math.random().toString(16).slice(2, 10) })
  return core
}

const principals = { ipc: taskApi.localOwnerPrincipal('ipc'), gui: taskApi.localOwnerPrincipal('gui'), reader: Object.freeze({ kind: 'local-owner', via: 'ipc', capabilities: Object.freeze(['tasks:read']) }), plugin: Object.freeze({ kind: 'plugin', capabilities: Object.freeze(['nova:operate', 'tasks:read']) }) }

/** Drive one op and fail loudly (with the response) if it did not return ok. */
async function must(api, op, principal, input) {
  const r = await api[op](principal, input)
  if (!r.ok) throw new Error(op + ' failed: ' + JSON.stringify(r.error))
  return r.data
}

async function submitTask(api, principal, d, key, prompt = 'write add', budget) {
  return must(api, 'novaSubmit', principal, { idempotencyKey: key, workspace: d.workspace, prompt, ...(budget ? { budget } : {}) })
}

/** submit -> run -> verify; returns each step's data. */
async function toVerified(api, principal, d, key, prompt, checks = ['unit']) {
  const s = await submitTask(api, principal, d, key, prompt)
  const r = await must(api, 'novaRun', principal, { taskId: s.taskId, expectedRevision: s.revision })
  const v = await must(api, 'novaVerify', principal, { taskId: s.taskId, expectedRevision: r.revision, checks })
  return { taskId: s.taskId, submit: s, run: r, verify: v }
}

module.exports = { sourceRoot, MODELS, UNIT_CHECK, GOOD, BAD, SUBTLE, makeTransport, makeExecutor, dirs, bootCore, principals, must, submitTask, toVerified, NODE }

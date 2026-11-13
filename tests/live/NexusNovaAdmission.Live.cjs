'use strict'

/**
 * P3/N02 LIVE campaign (NOT part of the production lane): drives the N02
 * admission engine and trusted adapter against the real OpenCode Go
 * subscription endpoint, as an integration workload for accounting
 * observations only. It is NOT Nova orchestration and not a managed `nexus
 * submit`; it proves nothing about full Nova enforcement.
 *
 * Authorization: the user's existing OpenCode Go SUBSCRIPTION only. The
 * campaign is bounded (at most MAX_PROVIDER_CALLS requests, tiny output caps,
 * no retry loops), and every scenario states how many provider calls it may
 * make. The credential is read from the process environment variable named by
 * the Nexus provider config (`apiKeyEnv: OPENCODE_API_KEY`, config/settings.yaml),
 * is only ever placed in the Authorization header by the transport and is never
 * printed, written or put in an error. If it is not present the campaign does
 * not run (exit 3, "NOT RUN") — it never searches for credentials elsewhere.
 *
 *   OPENCODE_API_KEY=… node tests/live/NexusNovaAdmission.Live.cjs [--evidence <dir>]
 * Overrides (all optional): NEXUS_N02_LIVE_BASE_URL (default
 * https://opencode.ai/zen/go/v1), NEXUS_N02_LIVE_MODEL (default
 * muse-spark-1.3-contributor, the Go model in config/settings.yaml).
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createTaskStore } = require('../../config/nexus/task-store.cjs')
const { createModelPolicy } = require('../../config/nexus/model-eligibility.cjs')
const { createAdmission } = require('../../config/nexus/admission.cjs')
const { createModelCallAdapter } = require('../../config/nexus/model-call-adapter.cjs')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')

const MAX_PROVIDER_CALLS = 8
const baseURL = process.env.NEXUS_N02_LIVE_BASE_URL || 'https://opencode.ai/zen/go/v1'
const MODEL = process.env.NEXUS_N02_LIVE_MODEL || 'muse-spark-1.3-contributor'
const BAD_MODEL = 'nexus-n02-nonexistent-model'
const evidenceDir = process.argv.includes('--evidence') ? process.argv[process.argv.indexOf('--evidence') + 1] : null
const apiKey = process.env.OPENCODE_API_KEY
if (!apiKey) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment (the trusted Nexus provider connection is not available to this process). No request was made.'); process.exit(3) }

const P = { kind: 'internal' }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-n02-live-'))
const dataRoot = path.join(scratch, 'data'); const workspace = path.join(scratch, 'ws')
fs.mkdirSync(dataRoot, { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
const log = []
const record = (name, data) => { log.push({ scenario: name, at: new Date().toISOString(), ...data }); console.log('LIVE ' + name + ': ' + JSON.stringify(data)) }

async function main() {
  const fence = { held: () => true, generation: () => 'live-gen' }
  const store = createTaskStore({ dataRoot, fence }); store.open()
  const catalog = [
    { provider: 'opencode-go', model: MODEL, capabilities: ['tool-calling', 'reasoning'], limits: { contextTokens: 200000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription', pricing: null },
    { provider: 'opencode-go', model: BAD_MODEL, capabilities: [], limits: { contextTokens: 8000, maxOutputTokens: 256 }, usageReporting: 'none', billing: 'subscription', pricing: null },
  ]
  const models = createModelPolicy({ catalog })
  const admission = createAdmission({ store, fence, models, policy: { roles: { engineer: { operations: ['model-call'], tools: '*', capabilities: ['tool-calling', 'reasoning'] } } } })
  const transport = createResponsesTransport({ baseURL, getApiKey: () => apiKey, timeoutMs: 90000 })
  const adapter = createModelCallAdapter({ admission, transport })
  const calls = () => transport.stats().requests

  const created = store.createTask(P, { principalId: 'owner', idempotencyKey: 'live', mode: 'nova-simple', workspace: { id: 'ws-live', root: workspace }, request: {} })
  const taskId = created.taskId
  const attemptId = store.openAttempt(P, { taskId, expectedRevision: 1, opKey: 'open' }).attemptId
  const rev = () => store.getTask(P, taskId).revision
  const root = admission.allocate(P, { taskId, expectedRevision: rev(), opKey: 'root', parentBudgetId: null, ownerAgentId: 'lead', limits: { requests: 3, tokens: 4000, concurrent: 1 } })
  assert.equal(root.decision, 'admitted')
  let n = 0
  const request = (over = {}) => ({ taskId, attemptId, expectedRevision: rev(), idempotencyKey: 'live-' + (n += 1), principalId: 'owner', agent: { agentId: 'lead', role: 'engineer' }, budgetId: root.budgetId, operation: 'model-call', provider: 'opencode-go', model: MODEL, workspaceId: 'ws-live', expected: { inputTokensUpperBound: 200, maxOutputTokens: 64 }, ...over })
  const ctxOf = (p) => ({ taskId: p.taskId, agentId: p.agentId, provider: p.provider, model: p.model })
  const state = () => admission.status(P, taskId).budgets[root.budgetId]
  const prompt = 'Reply with exactly one word: pong'

  // 1. valid admission, real model, real usage
  let d = admission.admit(P, request()); assert.equal(d.decision, 'admitted')
  let before = calls()
  let r = await adapter.run(d.permit, ctxOf(d.permit), { input: prompt })
  record('1-valid-admission', { ok: r.ok, providerCalls: calls() - before, disposition: r.settled && r.settled.disposition, issues: r.settled && r.settled.issues, remaining: state().remaining, ledger: state().ledger, permitModel: d.permit.model })
  const firstOk = r.ok

  // 2. refused request: zero provider calls
  models.revoke('opencode-go', MODEL)
  before = calls(); const denied = admission.admit(P, request())
  record('2-refused-zero-calls', { decision: denied.decision, reason: denied.reason, providerCalls: calls() - before })
  assert.equal(calls() - before, 0)
  models.restore('opencode-go', MODEL)

  // 4+5. second explicit request after the first settled; then the budget limit (3 requests) through live execution
  d = admission.admit(P, request()); before = calls()
  r = await adapter.run(d.permit, ctxOf(d.permit), { input: prompt })
  record('5-second-request-after-settle', { ok: r.ok, providerCalls: calls() - before, disposition: r.settled && r.settled.disposition, remaining: state().remaining })
  // 6. provider error (unknown remote model id), bounded to one call
  d = admission.admit(P, request({ model: BAD_MODEL, expected: { inputTokensUpperBound: 50, maxOutputTokens: 32 } })); before = calls()
  r = await adapter.run(d.permit, ctxOf(d.permit), { input: prompt })
  record('6-provider-error', { ok: r.ok, stage: r.stage, status: r.status, providerCalls: calls() - before, state: admission.status(P, taskId).operations.at(-1).state, remaining: state().remaining })
  // 4. the limit: three authorized calls are spent, the fourth is refused with zero provider calls
  before = calls(); const exhausted = admission.admit(P, request())
  record('4-budget-limit-reached', { decision: exhausted.decision, reason: exhausted.reason, providerCalls: calls() - before, authorizedCalls: state().ledger.authorizedCalls })
  assert.equal(calls() - before, 0)
  // 3/7. reported usage and identity
  const ops = admission.status(P, taskId).operations
  const view = store.getTask(P, taskId)
  const settled = view.effects.filter((e) => e.outcome && e.outcome.result && e.outcome.result.usage).map((e) => ({ opId: e.opId, model: e.params.model, reportedModel: e.outcome.result.reportedModel, tokens: e.outcome.result.usage.tokens, cost: e.outcome.result.usage.cost, disposition: e.outcome.result.disposition, issues: e.outcome.result.issues, reserved: e.params.reserve }))
  record('3-7-usage-and-identity', { operations: ops.map((o) => ({ state: o.state, charge: o.charge })), settled })
  record('summary', { totalProviderCalls: calls(), bound: MAX_PROVIDER_CALLS, firstCallOk: firstOk })
  assert.ok(calls() <= MAX_PROVIDER_CALLS)
}

main().then(() => {
  if (evidenceDir) { fs.mkdirSync(evidenceDir, { recursive: true }); fs.writeFileSync(path.join(evidenceDir, 'live-campaign.json'), JSON.stringify({ baseURL, model: MODEL, records: log }, null, 1)) }
  fs.rmSync(scratch, { recursive: true, force: true })
}, (error) => { console.error('LIVE FAIL:', String(error && error.message ? error.message : error).split(apiKey).join('<redacted>')); process.exitCode = 1 })

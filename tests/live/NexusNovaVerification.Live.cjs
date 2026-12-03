'use strict'

/**
 * P3/N03 LIVE reviewer campaign (NOT part of the production lane). Runs the N03
 * independent-review path (capture -> plan -> N02 admission/permit -> real
 * provider -> evidence -> verdict) against the user's OpenCode Go SUBSCRIPTION
 * endpoint as an integration workload. It is not Nova orchestration, not a
 * managed `nexus submit`, and proves nothing about full Nova enforcement.
 *
 * Bounded: at most MAX_PROVIDER_CALLS requests, small output caps, no retry
 * loops; the reviewer scope allows exactly 3 requests so the 4th is refused by
 * N02 with zero provider calls. Credential: only from OPENCODE_API_KEY in the
 * process environment (never searched for elsewhere, never printed). Without it
 * the campaign does not run (exit 3). The model's verdicts are RECORDED, not
 * asserted: a real model may legitimately disagree with a human about a diff.
 *
 *   OPENCODE_API_KEY=… node tests/live/NexusNovaVerification.Live.cjs [--evidence <dir>]
 * Optional: NEXUS_N03_LIVE_BASE_URL, NEXUS_N03_LIVE_MODEL (default muse-spark-1.3-contributor).
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createTaskStore } = require('../../config/nexus/task-store.cjs')
const { createModelPolicy } = require('../../config/nexus/model-eligibility.cjs')
const { createAdmission } = require('../../config/nexus/admission.cjs')
const { createVerifier } = require('../../config/nexus/verification.cjs')
const { createReviewer } = require('../../config/nexus/review.cjs')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')

const MAX_PROVIDER_CALLS = 5
const OUTPUT_CAP = Number(process.env.NEXUS_N03_LIVE_MAX_OUTPUT_TOKENS) || 2048
const baseURL = process.env.NEXUS_N03_LIVE_BASE_URL || 'https://opencode.ai/zen/go/v1'
const MODEL = process.env.NEXUS_N03_LIVE_MODEL || 'muse-spark-1.3-contributor'
const evidenceDir = process.argv.includes('--evidence') ? process.argv[process.argv.indexOf('--evidence') + 1] : null
const apiKey = process.env.OPENCODE_API_KEY
if (!apiKey) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment (the trusted Nexus provider connection is not available to this process). No request was made.'); process.exit(3) }

const P = { kind: 'internal' }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-n03-live-'))
const log = []
const record = (name, data) => { log.push({ scenario: name, at: new Date().toISOString(), ...data }); console.log('LIVE ' + name + ': ' + JSON.stringify(data)) }

async function candidate(admission, store, verifier, label, files) {
  const workspace = path.join(scratch, label, 'ws'); fs.mkdirSync(workspace, { recursive: true })
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(workspace, rel), text)
  return workspace
}

async function main() {
  const dataRoot = path.join(scratch, 'data'); fs.mkdirSync(dataRoot, { recursive: true })
  const fence = { held: () => true, generation: () => 'live-gen' }
  const store = createTaskStore({ dataRoot, fence }); store.open()
  const models = createModelPolicy({ catalog: [{ provider: 'opencode-go', model: MODEL, capabilities: ['reasoning'], limits: { contextTokens: 200000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription', pricing: null }] })
  const admission = createAdmission({ store, fence, models, policy: { roles: { reviewer: { operations: ['model-call'], tools: [] } } } })
  const snapshotsDir = path.join(store.root, 'snapshots')
  const verifier = createVerifier({ store, fence, snapshotsDir, catalog: {}, scratchRoot: scratch })
  const transport = createResponsesTransport({ baseURL, getApiKey: () => apiKey, timeoutMs: 90000, reasoningEffort: process.env.NEXUS_N03_LIVE_REASONING_EFFORT || undefined, jsonObject: process.env.NEXUS_N03_LIVE_JSON_OBJECT === '1' })
  const reviewer = createReviewer({ verifier, admission, store, snapshotsDir, transport })
  const calls = () => transport.stats().requests

  const run = async (label, files, planKey, expectedVerdict) => {
    const workspace = await candidate(admission, store, verifier, label, files)
    const created = store.createTask(P, { principalId: 'owner', idempotencyKey: 'live-' + label, mode: 'nova-simple', workspace: { id: 'ws-' + label, root: workspace }, request: {} })
    const taskId = created.taskId
    const attemptId = store.openAttempt(P, { taskId, expectedRevision: 1, opKey: 'open' }).attemptId
    const root = admission.allocate(P, { taskId, expectedRevision: store.getTask(P, taskId).revision, opKey: 'root', parentBudgetId: null, ownerAgentId: 'lead', limits: { requests: 10, tokens: 100000 } })
    const rev = admission.allocate(P, { taskId, expectedRevision: store.getTask(P, taskId).revision, opKey: 'rev', parentBudgetId: root.budgetId, ownerAgentId: 'rev1', limits: { requests: 1, tokens: 20000 } })
    const cap = verifier.captureCandidate(P, { taskId, attemptId, git: false }); assert.equal(cap.ok, true, JSON.stringify(cap))
    const plan = verifier.plan(P, { taskId, attemptId, implementerAgentId: 'impl-agent', idempotencyKey: planKey, checks: [{ checkId: 'review', kind: 'review', required: true }] })
    await verifier.runCheck(P, { taskId, planId: plan.planId, checkId: 'candidate-integrity' })
    const before = calls()
    const r = await reviewer.runReview(P, { taskId, planId: plan.planId, checkId: 'review', reviewer: { agentId: 'rev1', role: 'reviewer', budgetId: rev.budgetId, provider: 'opencode-go', model: MODEL }, maxOutputTokens: OUTPUT_CAP })
    const fin = verifier.finalize(P, { taskId, planId: plan.planId })
    const view = store.getTask(P, taskId)
    const ev = view.evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'review')
    const op = view.effects[0]
    record(label, { providerCalls: calls() - before, reviewOutcome: r.outcome, reason: r.reason, verdict: fin.outcome, reviewDisposition: fin.reviewDisposition, reviewer: ev && ev.payload.reviewer && { agentId: ev.payload.reviewer.agentId, model: ev.payload.reviewer.model }, summary: ev && ev.payload.summary, expectedReviewerVerdict: expectedVerdict, substantiveVerdict: r.outcome === 'pass' || r.outcome === 'fail' ? (r.outcome === expectedVerdict ? 'appropriate' : 'INAPPROPRIATE') : 'none (no valid review)', diagnostics: ev && ev.payload.diagnostics, replyChars: ev && ev.payload.replyChars, outputCap: OUTPUT_CAP, findings: ev && ev.payload.findings, usage: op && op.outcome && op.outcome.result && { disposition: op.outcome.result.disposition, tokens: op.outcome.result.usage.tokens, reportedModel: op.outcome.result.reportedModel, issues: op.outcome.result.issues }, remaining: admission.status(P, taskId).budgets[rev.budgetId].remaining })
    return { taskId, attemptId, plan, rev, view }
  }

  await run('good-candidate', { 'add.js': 'exports.add = (a, b) => a + b\n', 'README.md': 'Adds two numbers.\n' }, 'g', 'pass')
  const bad = await run('defective-candidate', { 'add.js': 'exports.add = (a, b) => a - b   // BUG: subtracts\n', 'README.md': 'Adds two numbers.\n' }, 'b', 'fail')
  // N02 budget (reviewer scope: 1 request) refuses a second review on the same task with zero provider calls
  const second = verifier.plan(P, { taskId: bad.taskId, attemptId: bad.attemptId, implementerAgentId: 'impl-agent', idempotencyKey: 'b2', checks: [{ checkId: 'review', kind: 'review', required: true }] })
  const before = calls()
  const r = await reviewer.runReview(P, { taskId: bad.taskId, planId: second.planId, checkId: 'review', reviewer: { agentId: 'rev1', role: 'reviewer', budgetId: bad.rev.budgetId, provider: 'opencode-go', model: MODEL } })
  record('budget-refusal-zero-calls', { providerCalls: calls() - before, reviewOutcome: r.outcome, reason: r.reason })
  assert.equal(calls() - before, 0)
  record('summary', { totalProviderCalls: calls(), bound: MAX_PROVIDER_CALLS })
  assert.ok(calls() <= MAX_PROVIDER_CALLS)
}

main().then(() => {
  if (evidenceDir) { fs.mkdirSync(evidenceDir, { recursive: true }); fs.writeFileSync(path.join(evidenceDir, 'live-review-campaign.json'), JSON.stringify({ baseURL, model: MODEL, records: log }, null, 1)) }
  fs.rmSync(scratch, { recursive: true, force: true })
}, (error) => { console.error('LIVE FAIL:', String(error && error.message ? error.message : error).split(apiKey).join('<redacted>')); process.exitCode = 1 })

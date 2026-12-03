'use strict'

/**
 * P3/N04 LIVE campaign (NOT part of the production lane). Runs the integrated
 * Foundation lifecycle through the real Controller core and shared Task API
 * against the user's OpenCode Go SUBSCRIPTION endpoint: submit -> admission ->
 * permit -> REAL engineer model call -> synthetic controlled executor ->
 * capture -> deterministic check -> REAL independent review -> verdict ->
 * completion policy. The executor is synthetic (it writes a fixed file); only
 * the two model calls per candidate are real. It is not Nova agent execution and
 * proves nothing about it.
 *
 * Bounded: at most MAX_PROVIDER_CALLS requests; two candidates (one correct, one
 * defective) of two calls each, plus one budget refusal that makes zero calls.
 * Credential: only OPENCODE_API_KEY from the process environment (never searched
 * for elsewhere, never printed). Without it the campaign does not run (exit 3).
 * The model's verdicts are RECORDED against the expected verdict, not asserted.
 *
 *   OPENCODE_API_KEY=… node tests/live/NexusNovaController.Live.cjs [--evidence <dir>]
 * Optional: NEXUS_N04_LIVE_BASE_URL, NEXUS_N04_LIVE_MODEL (default muse-spark-1.3-contributor).
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const H = require('../lib/NovaControllerHarness.cjs')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')

const MAX_PROVIDER_CALLS = 5
const baseURL = process.env.NEXUS_N04_LIVE_BASE_URL || 'https://opencode.ai/zen/go/v1'
const MODEL = process.env.NEXUS_N04_LIVE_MODEL || 'muse-spark-1.3-contributor'
const evidenceDir = process.argv.includes('--evidence') ? process.argv[process.argv.indexOf('--evidence') + 1] : null
const apiKey = process.env.OPENCODE_API_KEY
if (!apiKey) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment (the trusted Nexus provider connection is not available to this process). No request was made.'); process.exit(3) }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-n04-live-'))
const log = []
const record = (name, data) => { log.push({ scenario: name, at: new Date().toISOString(), ...data }); console.log('LIVE ' + name + ': ' + JSON.stringify(data)) }

async function main() {
  const transport = createResponsesTransport({ baseURL, getApiKey: () => apiKey, timeoutMs: 90000 })
  let calls = 0
  const counting = { call: async (request, signal) => { calls += 1; if (calls > MAX_PROVIDER_CALLS) throw Object.assign(new Error('campaign call bound reached'), { notSent: true }); return transport.call(request, signal) } }
  const d = H.dirs(scratch, 'live')
  const catalog = [{ provider: 'opencode-go', model: MODEL, capabilities: ['reasoning'], limits: { contextTokens: 200000, maxOutputTokens: 4096 }, usageReporting: 'provider', billing: 'subscription', pricing: null }]
  const state = {}
  const core = require('../../config/nexus/controller.cjs').createControllerCore({
    installRoot: H.sourceRoot, dataRoot: d.dataRoot, enforceOwnership: true, managedIntake: false, workspaceAuthorizer: async () => true,
    nova: { enabled: true, models: catalog, agents: { engineer: { provider: 'opencode-go', model: MODEL }, reviewer: { provider: 'opencode-go', model: MODEL } }, transport: counting, executor: H.makeExecutor(state), executorKind: 'synthetic-test', checks: { unit: H.UNIT_CHECK }, engineerMaxOutputTokens: 2048, reviewerMaxOutputTokens: 2048 },
  })
  core.setOwnership({ state: 'held', generation: 'live-gen' })
  const api = core.tasks; const P = H.principals.ipc

  const lifecycle = async (label, prompt, expectedVerdict) => {
    const before = calls
    const s = await H.must(api, 'novaSubmit', P, { idempotencyKey: 'live-' + label, workspace: d.workspace, prompt, budget: { engineerRequests: 1, engineerTokens: 20000, reviewerRequests: 1, reviewerTokens: 20000 } })
    const r = await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
    if (!r.ok) { record(label, { runOk: false, error: r.error, providerCalls: calls - before }); return }
    const v = await api.novaVerify(P, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit'] })
    const st = (await api.getStatus(P, { taskId: s.taskId })).data
    const c = v.ok && v.data.verdict === 'passed' ? await api.novaComplete(P, { taskId: s.taskId, expectedRevision: st.revision }) : null
    const fin = (await api.getStatus(P, { taskId: s.taskId })).data
    const reviewOutcome = fin.review.outcome
    record(label, {
      providerCalls: calls - before, verify: v.ok ? { verdict: v.data.verdict, reviewDisposition: v.data.reviewDisposition, awaiting: v.data.awaiting || null } : v.error,
      reviewOutcome, expectedReviewerVerdict: expectedVerdict, substantiveVerdict: reviewOutcome === 'pass' || reviewOutcome === 'fail' ? (reviewOutcome === expectedVerdict ? 'appropriate' : 'INAPPROPRIATE') : 'none (no valid review)',
      completion: c ? (c.ok ? { state: c.data.state, reviewDisposition: c.data.completion.reviewDisposition } : c.error) : 'not-attempted', finalStatus: fin.status,
      candidateBound: fin.candidate && { candidateId: fin.candidate.candidateId, snapshotDigest: fin.candidate.snapshotDigest },
      budget: fin.budget.scopes.map((b) => ({ owner: b.ownerAgentId, remaining: b.remaining, reportedTokens: b.ledger.reportedTokens })),
      permits: fin.budget.operations.map((o) => o.state),
    })
  }
  await lifecycle('good-candidate', 'Reply with one short sentence confirming you will implement add(a, b).', 'pass')
  await lifecycle('defective-candidate', 'DEFECT Reply with one short sentence confirming you will implement add(a, b).', 'fail')
  const before = calls
  const s = await H.must(api, 'novaSubmit', P, { idempotencyKey: 'live-refusal', workspace: d.workspace, prompt: 'x', budget: { engineerTokens: 10 } })
  const r = await api.novaRun(P, { taskId: s.taskId, expectedRevision: s.revision })
  record('budget-refusal-zero-calls', { providerCalls: calls - before, runOk: r.ok, error: r.ok ? null : { code: r.error.code, decision: r.error.details.decision, reason: r.error.details.reason, providerContacted: r.error.details.providerContacted } })
  record('summary', { totalProviderCalls: calls, bound: MAX_PROVIDER_CALLS })
  await core.dispose()
}

main().then(() => {
  if (evidenceDir) { fs.mkdirSync(evidenceDir, { recursive: true }); fs.writeFileSync(path.join(evidenceDir, 'live-controller-campaign.json'), JSON.stringify({ baseURL, model: MODEL, records: log }, null, 1)) }
  fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0)
}, (error) => { console.error('LIVE FAIL:', String(error && error.message ? error.message : error).split(apiKey).join('<redacted>')); process.exit(1) })

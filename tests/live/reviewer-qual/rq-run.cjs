'use strict'
/**
 * Reviewer live qualification (rq-plan.json): each planned review runs through the REAL Nova review path of this build.
 *   N01 store -> N03 capture of the candidate -> plan (candidate-integrity, unit = the smoke check, security = the pinned security pack, review)
 *   -> the deterministic checks really run -> the Controller's review context (nexus/review-context.cjs, the Foundation's own builder)
 *   -> N02 admission -> runReview -> createDshModelTransport -> DSH's llm service with the host's own `opencode-go` provider entry and the
 *   OpenCode session-header plugin -> OpenCode Go -> strict parse with the review nonce -> recorded result.
 * Each review is its own task (a fresh run, so a fresh nonce). The reviewer policy is the one every Track M review recorded.
 *
 *   OPENCODE_API_KEY=… NEXUS_RQ_APPROVAL="<owner approval>" NODE_OPTIONS="--require <egress guard>" \
 *     node rq-run.cjs <inputs dir> <host cordis.patch.yml> <results.jsonl>
 *   node rq-run.cjs --fake <inputs dir> <host cordis.patch.yml> <results.jsonl>   (offline: the same path against a local fake Responses server)
 * Refuses without the approval text, without the egress guard, or when the frozen state does not verify. Never repeats a recorded review.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')

const ROOT = path.join(__dirname, '..', '..', '..')
const R = (m) => require(path.join(ROOT, 'config', m))
const PLAN = JSON.parse(fs.readFileSync(path.join(__dirname, 'rq-plan.json'), 'utf8'))
const FAKE = process.argv[2] === '--fake'
const [inputsDir, patchFile, resultsFile] = process.argv.slice(FAKE ? 3 : 2)
if (!resultsFile) { console.error('usage: rq-run.cjs [--fake] <inputs dir> <host cordis.patch.yml> <results.jsonl>'); process.exit(2) }
const approval = FAKE ? 'offline fake run' : process.env.NEXUS_RQ_APPROVAL || ''
if (!approval) { console.error('refusing: NEXUS_RQ_APPROVAL (the owner\'s approval of this qualification) is not set'); process.exit(4) }
// The egress guard acts by itself only inside the DSH host process (it recognises dsh/lib/bin.js); this runner is not that process, so it installs
// the guard ITSELF and proves it loaded (run 1 relied on NODE_OPTIONS alone and ran unguarded: docs/architecture/NEXUS-REVIEWER-QUALIFICATION-RUN1.md).
const GUARD_LOG = process.env.NEXUS_BENCH_GUARD_LOG; const GUARD_STOP = process.env.NEXUS_BENCH_STOP
if (!FAKE || process.env.RQ_FORCE_GUARD) {
  if (!GUARD_LOG || !GUARD_STOP) { console.error('refusing: NEXUS_BENCH_GUARD_LOG and NEXUS_BENCH_STOP are required (the egress guard)'); process.exit(7) }
  const guard = require('./egress-guard-usage.cjs')
  fs.appendFileSync(GUARD_LOG, JSON.stringify({ at: new Date().toISOString(), loaded: true, pid: process.pid, by: 'rq-run' }) + '\n', { mode: 0o600 })
  globalThis.fetch = guard.install(globalThis.fetch, { log: GUARD_LOG, stopFile: GUARD_STOP })
  if (!fs.readFileSync(GUARD_LOG, 'utf8').includes('"loaded":true,"pid":' + process.pid)) { console.error('refusing: the egress guard did not load'); process.exit(7) }
}
const frozen = require('./rq-freeze.cjs').verify(inputsDir)
if (frozen.length && !FAKE) { console.error('refusing: the frozen state does not verify:\n' + frozen.join('\n')); process.exit(8) }
if (!FAKE && !process.env.OPENCODE_API_KEY) { console.error('refusing: no OPENCODE_API_KEY in the process environment'); process.exit(3) }
const stopFile = process.env.NEXUS_BENCH_STOP || null
const trace = (s) => { if (process.env.RQ_TRACE) console.error('[rq] ' + new Date().toISOString().slice(11, 19) + ' ' + s) }

const { createTaskStore } = R('nexus/task-store.cjs')
const { createModelPolicy } = R('nexus/model-eligibility.cjs')
const { createAdmission } = R('nexus/admission.cjs')
const { createVerifier } = R('nexus/verification.cjs')
const { createReviewer } = R('nexus/review.cjs')
const { buildReviewContext } = R('nexus/review-context.cjs')
const { createDshModelTransport } = R('nexus/dsh-model-transport.cjs')
const snapshots = R('nexus/snapshot.cjs')
const SECURITY_CHECK = require(path.join(ROOT, 'config/nexus/dev/security-regression-pack.cjs')).SECURITY_CHECK
const SMOKE_CHECK = { kind: 'test', version: '1', argv: [process.execPath, 'test/smoke.test.js'], expect: { completionMarker: '^smoke ok$' } }   // = nova-dev-composition.cjs SMOKE_CHECK (checked by rq-freeze)
const REGISTRY = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/nexus/nova-models.json'), 'utf8'))

/** The host's own DSH provider entry for opencode-go (the reviewer's route), read from its cordis patch. */
function providerEntry(app) {
  const YAML = createRequire(path.join(app, 'package.json'))('yaml')
  const doc = YAML.parse(fs.readFileSync(patchFile, 'utf8'), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s) => s }], uniqueKeys: false })
  let found = null
  const walk = (o) => { if (found || !o || typeof o !== 'object') return; if (o['opencode-go'] && o['opencode-go'].apiKeyEnv && Array.isArray(o['opencode-go'].models)) { found = o['opencode-go']; return } for (const v of Object.values(o)) walk(v) }
  walk(doc)
  if (!found || !found.models.some((m) => m.id === PLAN.reviewer.model)) throw new Error('the host patch has no opencode-go entry with ' + PLAN.reviewer.model)
  return FAKE ? { ...found, baseURL: fakeServer.url, apiKeyEnv: 'RQ_FAKE_KEY' } : found
}

/** Offline only: a local Responses server that streams a well-formed review echoing the nonce it was shown. */
let fakeServer = null
async function startFake() {
  const http = require('node:http')
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d }); req.on('end', () => {
      const body = JSON.parse(raw); const text = JSON.stringify(body.input)
      const nonce = (/reviewNonce: ([0-9A-Z]{8})/.exec(text) || [])[1] || 'MISSING0'
      const reply = JSON.stringify({ reviewNonce: nonce, verdict: 'pass', summary: 'fake', findings: [{ class: 'pre-existing', severity: 'low', path: 'x.js', message: 'fake finding' }] })
      const id = 'resp_' + crypto.randomBytes(4).toString('hex'); const item = { id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] }
      const part = { type: 'output_text', text: '', annotations: [] }; const events = [{ type: 'response.created', response: { id, status: 'in_progress' } }, { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } }, { type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part }, { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: reply }, { type: 'response.output_text.done', output_index: 0, item_id: item.id, content_index: 0, text: reply }, { type: 'response.content_part.done', output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: reply } }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id, status: 'completed', model: body.model, usage: { input_tokens: Math.ceil(raw.length / 4), input_tokens_details: { cached_tokens: 0 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: Math.ceil(raw.length / 4) + 60 } } }]
      res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n'); res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  process.env.RQ_FAKE_KEY = 'placeholder-not-a-key'
  fakeServer = { url: 'http://127.0.0.1:' + server.address().port + '/v1', close: () => { server.closeAllConnections(); server.close() } }
}

async function bootLlm(app) {
  const appRequire = createRequire(path.join(app, 'package.json'))
  const { Context } = appRequire('@deepseek-ai/cordis')
  const ctx = new Context()
  await ctx.plugin(appRequire('@deepseek-ai/dsh-llm').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-llm-pi-ai'), { providers: { 'opencode-go': providerEntry(app) } })
  await ctx.plugin(require(path.join(ROOT, 'config/OpenCode-SessionHeader.cjs')))
  await new Promise((r) => setTimeout(r, 200))
  return ctx
}

function catalogEntry() {
  const m = REGISTRY.models.find((x) => x.provider === PLAN.reviewer.provider && x.model === PLAN.reviewer.model)
  const prov = REGISTRY.providers[m.provider]
  const ADMISSION_ROLE = R('nexus/model-roles.cjs').ADMISSION_ROLE
  return { provider: m.provider, model: m.model, available: true, roles: [...new Set((m.roles || []).map((r) => ADMISSION_ROLE[r] || r))], capabilities: [...(m.capabilities || [])], limits: { contextTokens: m.limits.contextTokens, maxOutputTokens: m.limits.maxOutputTokens }, usageReporting: prov.usageReporting || 'none', billing: prov.billing || 'unknown', pricing: m.pricing || null }
}

async function main() {
  const app = process.env.AIH_HOST_APP
  if (!app || !fs.existsSync(path.join(app, 'package.json'))) throw new Error('AIH_HOST_APP must name the DSH app of the host')
  const inputs = JSON.parse(fs.readFileSync(path.join(inputsDir, 'inputs.json'), 'utf8')).inputs
  const byId = Object.fromEntries(inputs.map((i) => [i.id, i]))
  const done = new Set((fs.existsSync(resultsFile) ? fs.readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((r) => r.counted).map((r) => r.reviewId))
  if (FAKE) await startFake()
  trace('boot llm')
  const ctx = await bootLlm(app)
  const usageLog = []; const replies = new Map(); const nonces = new Map()
  const dsh = createDshModelTransport({ llm: () => ctx.get('llm'), timeoutMs: PLAN.policy.timeoutMs, log: (e) => usageLog.push(e) })
  // record the raw reply text (the parser keeps only what it accepted) for diagnosis; nothing else changes
  const transport = { stats: dsh.stats, async call(request, signal) { nonces.set(request.sessionId, (/\nreviewNonce: (\S+)\n/.exec(String(request.input)) || [])[1] || null); const r = await dsh.call(request, signal); replies.set(request.sessionId, r && r.text); return r } }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-run-'))
  const fence = { held: () => true, generation: () => 'rq' }
  const store = createTaskStore({ dataRoot: path.join(scratch, 'data'), fence }); store.open()
  const models = createModelPolicy({ catalog: [catalogEntry()] })
  const admission = createAdmission({ store, fence, models, policy: { roles: { reviewer: { operations: ['model-call'], tools: [] } } } })
  const snapshotsDir = path.join(store.root, 'snapshots')
  fs.mkdirSync(path.join(scratch, 'checks'), { recursive: true })
  const verifier = createVerifier({ store, fence, snapshotsDir, catalog: { unit: SMOKE_CHECK, security: SECURITY_CHECK }, scratchRoot: path.join(scratch, 'checks') })
  const reviewer = createReviewer({ verifier, admission, store, snapshotsDir, transport })
  const P = { kind: 'internal' }
  let consecutiveProviderErrors = 0; let extraRuns = 0

  for (const reviewId of (process.env.RQ_ONLY ? process.env.RQ_ONLY.split(',') : PLAN.order)) {
    if (done.has(reviewId)) continue
    if (stopFile && fs.existsSync(stopFile)) { console.log('STOP: ' + fs.readFileSync(stopFile, 'utf8').slice(0, 200)); break }
    const [id, rep] = reviewId.split('#'); const input = byId[id]
    for (let attempt = 1; ; attempt += 1) {
      if (stopFile && fs.existsSync(stopFile)) { console.log('STOP: ' + fs.readFileSync(stopFile, 'utf8').slice(0, 200)); return }
      const key = reviewId + '/' + attempt + '/' + crypto.randomBytes(4).toString('hex')
      const ws = path.join(scratch, 'ws', key.replace(/[^A-Za-z0-9]/g, '_')); fs.cpSync(path.join(inputsDir, id, 'candidate'), ws, { recursive: true })
      const baselineDigest = snapshots.captureSnapshot({ root: path.join(inputsDir, id, 'baseline'), storeDir: snapshotsDir, git: false }).snapshotDigest
      const t = store.createTask(P, { principalId: 'owner', idempotencyKey: 'rq-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 32), mode: 'nova-simple', workspace: { id: 'ws_' + crypto.createHash('sha256').update(ws).digest('hex').slice(0, 32), root: ws }, request: { prompt: input.request } })
      const taskId = t.taskId
      const attemptId = store.openAttempt(P, { taskId, expectedRevision: store.getTask(P, taskId).revision, opKey: 'open' }).attemptId
      const rootBudget = admission.allocate(P, { taskId, expectedRevision: store.getTask(P, taskId).revision, opKey: 'root', parentBudgetId: null, ownerAgentId: 'rq-lead', limits: { requests: 2, tokens: PLAN.policy.reviewerBudgetTokens + 1000 } })
      const rev = admission.allocate(P, { taskId, expectedRevision: store.getTask(P, taskId).revision, opKey: 'rev', parentBudgetId: rootBudget.budgetId, ownerAgentId: 'rq-reviewer', limits: { requests: 1, tokens: PLAN.policy.reviewerBudgetTokens } })
      trace(reviewId + ' capture')
      const cap = verifier.captureCandidate(P, { taskId, attemptId, git: false }); if (!cap.ok) throw new Error('capture refused: ' + JSON.stringify(cap))
      const candidate = { candidateId: cap.candidateId, snapshotDigest: cap.snapshotDigest }
      if (candidate.snapshotDigest !== input.candidateDigest) throw new Error(id + ': captured candidate ' + candidate.snapshotDigest + ' is not the frozen input ' + input.candidateDigest)
      const plan = verifier.plan(P, { taskId, attemptId, implementerAgentId: 'rq-engineer', idempotencyKey: 'rq-plan-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 32), checks: [{ checkId: 'unit', required: true }, { checkId: 'security', required: true }, { checkId: PLAN.reviewCheckId, kind: 'review', required: true, overridable: true }] })
      if (!plan.planId) throw new Error('plan refused: ' + JSON.stringify(plan))
      trace(reviewId + ' checks')
      for (const c of store.getTask(P, taskId).verifications.find((v) => v.planId === plan.planId).checks) if (c.kind !== 'review') { trace(reviewId + ' check ' + c.checkId); await verifier.runCheck(P, { taskId, planId: plan.planId, checkId: c.checkId }) }
      // the Foundation's own builder; the baseline digest it reads from the Simple agent-session effect is supplied directly here (no worker ran)
      const reviewContext = { ...buildReviewContext(store.getTask(P, taskId), plan.planId, {}), baselineDigest }
      trace(reviewId + ' review')
      const t0 = Date.now(); const usageBefore = usageLog.length
      const r = await reviewer.runReview(P, { taskId, planId: plan.planId, checkId: PLAN.reviewCheckId, reviewContext, reviewer: { agentId: 'rq-reviewer', role: 'reviewer', budgetId: rev.budgetId, provider: PLAN.reviewer.provider, model: PLAN.reviewer.model }, maxOutputTokens: PLAN.policy.maxOutputTokens, responseFormat: PLAN.policy.responseFormat, reasoningEffort: PLAN.policy.reasoningEffort, timeoutMs: PLAN.policy.timeoutMs, fitInputToBudget: PLAN.policy.fitInputToBudget })
      const view = store.getTask(P, taskId)
      const ev = view.evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === PLAN.reviewCheckId)
      const checks = view.evidence.filter((e) => e.kind === 'check-result' && e.payload.planId === plan.planId && e.payload.checkId !== PLAN.reviewCheckId).map((e) => ({ checkId: e.payload.checkId, outcome: e.payload.outcome, exitCode: e.payload.exitCode === undefined ? null : e.payload.exitCode }))
      const providerError = r.outcome === 'unavailable' || r.outcome === 'interrupted'
      const counted = !providerError || attempt > PLAN.rerun.maxAttemptsPerReview || extraRuns >= PLAN.rerun.maxExtraRuns
      const row = {
        schema: 'nexus.reviewer-qual-result/1', reviewId, id, rep: Number(rep), attempt, counted, at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000),
        outcome: r.outcome, reason: r.reason || null, summary: ev && ev.payload.summary || null, findings: ev && ev.payload.findings || [],
        echo: ev && ev.payload.echo || null, context: ev && ev.payload.context || null, policy: ev && ev.payload.policy || null, inputTruncated: ev && ev.payload.inputTruncated,
        reviewer: ev && ev.payload.reviewer ? { provider: ev.payload.reviewer.provider, model: ev.payload.reviewer.model } : null,
        nonce: nonces.has(plan.planId) ? nonces.get(plan.planId) : null,
        checks, usage: usageLog.slice(usageBefore).map((u) => ({ finish: u.finish, usage: u.usage })), reply: replies.get(plan.planId) === undefined ? null : String(replies.get(plan.planId)).slice(0, 20000),
        ownerApproval: approval,
      }
      fs.appendFileSync(resultsFile, JSON.stringify(row) + '\n')
      console.log(reviewId + ' attempt ' + attempt + ': ' + r.outcome + (r.reason ? ' (' + r.reason + ')' : '') + ' ' + row.seconds + 's' + (counted ? '' : ' [provider error: re-run]'))
      if (providerError) { consecutiveProviderErrors += 1; if (consecutiveProviderErrors >= PLAN.stop.consecutiveProviderErrors) { console.log('STOP: ' + consecutiveProviderErrors + ' consecutive provider errors'); return } } else consecutiveProviderErrors = 0
      if (counted) break
      extraRuns += 1
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true })
  if (fakeServer) fakeServer.close()
}
// the DSH context and (offline) the fake server keep the event loop alive: exit explicitly either way
main().then(() => process.exit(process.exitCode || 0), (e) => { console.error('FAIL: ' + String(e && e.stack || e).split(String(process.env.OPENCODE_API_KEY || '\u0000')).join('<redacted>')); process.exit(1) })

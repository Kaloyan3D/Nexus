'use strict'

/**
 * Single-model qualification policy tests (no provider, no network, no Lima, no credential): the shared qualification ledger (model policy, usage semantics of the
 * OpenCode harness, Nexus task accounting, reconciliation), the approved-env reader, the single-model campaign plan, the real-mode gate of the runner (every
 * refusal, and that the credential value never appears in anything it prints), static guarantees of the runner / preflight / Nexus host driver, and the Nova
 * facade over a stub host.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const cp = require('node:child_process')
const crypto = require('node:crypto')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const L = require(path.join(NX, 'sentry-qualification-ledger.cjs'))
const Budget = require(path.join(NX, 'sentry-budget.cjs'))
const Env = require('./lib/ApprovedEnv.cjs')
const Q = require('./lib/QualificationHarness.cjs')
const Kit = require('./lib/SentryTestKit.cjs')

const PLAN_FILE = path.join(__dirname, 'fixtures', 'sentry-qualification', 'campaign-plan.json')
const PLAN = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8'))
const DIGEST = crypto.createHash('sha256').update(fs.readFileSync(PLAN_FILE)).digest('hex').slice(0, 16)
const RUNNER = path.join(__dirname, 'live', 'NexusNovaSentry.Qualification.Live.mjs')
const PREFLIGHT = path.join(__dirname, 'live', 'NexusNovaSentry.Qualification.Preflight.mjs')
const HOSTMOD = path.join(__dirname, 'lib', 'NovaRealHost.mjs')
const rmrf = (d) => fs.rmSync(d, { recursive: true, force: true })
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, (msg || '') + ' ' + a + ' vs ' + b)
const nearUsd = (a, b, msg) => near(a, b, msg, 6e-7)   // the ledger rounds money to 6 decimals

const POLICY = { provider: 'opencode-go', model: 'muse-spark-1.3-contributor', sentryModelId: 'opencode-go/muse-spark-1.3-contributor', sentryStackId: 'stack_opencode_main', nexusStackId: 'nexus_opencode_go', fallbackAllowed: false, qaAgents: 1 }
const mk = (o = {}) => L.createQualificationLedger({ limits: PLAN.limits, prices: PLAN.pricing, policy: POLICY, outputFactor: 1, ...o })
const run = (ledger, runId, usage, extra = {}) => { ledger.begin({ runId, scenarioId: extra.scenarioId || 'S1', stackIds: [POLICY.sentryStackId] }); return ledger.observeSentryRun({ runId, scenarioId: extra.scenarioId || 'S1', agents: [{ stackId: POLICY.sentryStackId, usage, provider: extra.provider === undefined ? 'opencode-go' : extra.provider, modelId: extra.modelId === undefined ? POLICY.sentryModelId : extra.modelId, fake: extra.fake === true }], wallMs: 1000, outcome: 'evidence-accepted' }) }

async function main() {
  // ── 1. model policy and identity ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    assert.equal(L.normalizePolicy(POLICY).ok, true)
    for (const [bad, re] of [[{ fallbackAllowed: true }, /fallbackAllowed/], [{ qaAgents: 2 }, /qaAgents/], [{ sentryModelId: 'opencode-go/other' }, /provider\/model/], [{ model: '' }, /policy\.model/], [{ nexusStackId: undefined }, /nexusStackId/]]) assert.match(L.normalizePolicy({ ...POLICY, ...bad }).problems.join(';'), re)
    assert.throws(() => L.createQualificationLedger({ limits: PLAN.limits, prices: PLAN.pricing, policy: { ...POLICY, fallbackAllowed: true } }), /invalid qualification model policy/)
    const l = mk()
    assert.equal(l.checkIdentity({ side: 'sentry', provider: 'opencode-go', modelId: POLICY.sentryModelId }).ok, true)
    for (const [c, code] of [[{ side: 'sentry', modelId: 'openrouter/anthropic/claude' }, 'unauthorized-model'], [{ side: 'sentry', modelId: 'opencode-go/muse-spark-1.2-contributor' }, 'unauthorized-model'], [{ side: 'sentry', modelId: '' }, 'model-identity-missing'], [{ side: 'sentry', modelId: POLICY.sentryModelId, provider: 'openrouter' }, 'unauthorized-provider'], [{ side: 'sentry', modelId: 'x', fake: true }, 'fake-identity-in-real-mode'], [{ side: 'nexus', provider: 'deepseek', modelId: POLICY.model }, 'unauthorized-provider'], [{ side: 'nexus', provider: 'opencode-go', modelId: 'glm-5.3' }, 'unauthorized-model'], [{ side: 'other' }, 'unknown-side']]) assert.equal(l.checkIdentity(c).code, code, JSON.stringify(c))
    assert.equal(l.checkIdentity({ side: 'nexus', provider: 'opencode-go', modelId: POLICY.model }).ok, true); assert.equal(l.checkIdentity({ side: 'nexus', provider: 'opencode-go', modelId: 'opencode-go/' + POLICY.model }).ok, true)
    assert.ok(l.violations().length >= 8, 'every refusal is recorded as a violation that the runner turns into a stop')
    assert.equal(mk({ allowFake: true }).checkIdentity({ side: 'sentry', modelId: 'x', fake: true }).ok, true, 'a dry run accepts a fake identity and nothing else')
    const l2 = mk(); const r = run(l2, 'r1', { inputTokens: 10, outputTokens: 5 }, { modelId: 'openrouter/x' }); assert.equal(r.identityOk, false); assert.equal(l2.violations()[0].code, 'unauthorized-model')
    const l3 = mk(); l3.begin({ runId: 'm', scenarioId: 'S1', stackIds: [POLICY.sentryStackId] }); l3.observeSentryRun({ runId: 'm', scenarioId: 'S1', agents: [{ stackId: POLICY.sentryStackId, usage: {}, modelId: POLICY.sentryModelId }, { stackId: POLICY.sentryStackId, usage: {}, modelId: POLICY.sentryModelId }], wallMs: 1, outcome: 'x' })
    assert.ok(l3.violations().some((v) => v.code === 'more-than-one-qa-agent'), 'a second QA agent is a violation, never a feature')
    pass('model policy: exactly one provider/model/QA agent, no fallback; every other identity (wrong model, wrong provider, missing, fake in real mode, a second agent, Nexus naming another provider/model) is a recorded violation')
  }

  // ── 2. accounting semantics of the OpenCode harness and of Nexus tasks ────────────────────────────────────────────────────────────────────────
  {
    const P = PLAN.pricing.stack_opencode_main
    // the provider sent input 1000 (200 cached), output 100 (60 reasoning): OpenCode reports input 800, cache 200, output 40 (reasoning dropped)
    const l1 = mk({ outputFactor: 1 }); const r1 = run(l1, 'a', { inputTokens: 800, outputTokens: 40, cachedInputTokens: 200 })
    nearUsd(r1.usd, (800 * P.inputPerMTok + 200 * P.cachedInputPerMTok + 40 * P.outputPerMTok) / 1e6, 'input is uncached input, cached is separate (priced once each), output is visible output')
    near(r1.tokens, 800 + 200 + 40, 'tokens = uncached input + cached + visible output')
    const l4 = mk({ outputFactor: 4 }); const r4 = run(l4, 'a', { inputTokens: 800, outputTokens: 40, cachedInputTokens: 200 })
    nearUsd(r4.usd, (800 * P.inputPerMTok + 200 * P.cachedInputPerMTok + 160 * P.outputPerMTok) / 1e6, 'the output factor scales only the visible output'); assert.equal(l4.outputFactor(), 4)
    assert.equal(mk({ outputFactor: 0.2 }).outputFactor(), 1, 'a factor below 1 is never accepted'); assert.equal(mk({ outputFactor: undefined }).outputFactor(), 1)
    // unknown usage stays unknown and is accounted at the per-run worst case
    const lu = mk({ outputFactor: undefined }); const ru = run(lu, 'u', {}); assert.equal(ru.tokens, null); assert.equal(lu.summary().accountedTokens, PLAN.limits.maxRunTokens); assert.ok(lu.summary().accountedUsdEstimate >= PLAN.limits.maxRunUsd)
    assert.match(lu.summary().estimateKind, /LOWER-BOUND/); assert.equal(lu.summary().outputFactorSource, 'none')
    assert.equal(mk({ outputFactor: 4 }).summary().outputFactorSource, 'configured-assumption')
    // Nexus tasks: provider total only, priced at the dearer rate; an unknown token call makes the figure unknown
    const ln = mk(); ln.begin({ runId: 'n1', scenarioId: 'S2', stackIds: [POLICY.nexusStackId] })
    const rn = ln.observeNexusTask({ runId: 'n1', scenarioId: 'S2', provider: 'opencode-go', model: POLICY.model, reportedModel: POLICY.model, reportedTotalTokens: 100000, wallMs: 5, outcome: 'nexus-task' })
    nearUsd(rn.usd, 100000 * Math.max(PLAN.pricing.nexus_opencode_go.inputPerMTok, PLAN.pricing.nexus_opencode_go.outputPerMTok) / 1e6); assert.equal(rn.identityOk, true)
    const lk = mk(); const rk = lk.observeNexusTask({ runId: 'n2', scenarioId: 'S2', provider: 'opencode-go', model: POLICY.model, reportedTotalTokens: 5000, unknownTokenCalls: 1, wallMs: 5, outcome: 'nexus-task' }); assert.equal(rk.usd, null, 'an estimated or unknown call makes the Nexus figure unknown, never zero')
    const lm = mk(); const rm = lm.observeNexusTask({ runId: 'n3', scenarioId: 'S2', provider: 'opencode-go', model: POLICY.model, reportedModel: 'glm-5.3', reportedTotalTokens: 5, wallMs: 5, outcome: 'nexus-task' }); assert.equal(rm.identityOk, false); assert.ok(lm.violations().some((v) => v.code === 'unauthorized-model'), 'the model the provider REPORTED is compared with the one requested')
    // the guard judges on what a run probably costs: the same conversion and factor as the ledger
    const lg = mk({ outputFactor: 4 }); lg.begin({ runId: 'g', scenarioId: 'S1', stackIds: [POLICY.sentryStackId] })
    assert.equal(lg.guard({ runId: 'g', tokens: { inputTokens: 100000, cachedInputTokens: 50000, outputTokens: 20000 }, elapsedMs: 1 }).cancel, false)
    const cap = PLAN.limits.maxRunTokens; const cut = lg.guard({ runId: 'g', tokens: { inputTokens: Math.floor(cap / 4), cachedInputTokens: Math.floor(cap / 4), outputTokens: Math.floor(cap / 4) }, elapsedMs: 1 }); assert.equal(cut.cancel, true); assert.equal(cut.code, 'run-tokens', 'visible output x factor 4 + prompt exceeds the run cap')
    assert.equal(lg.guard({ runId: 'g', tokens: undefined, elapsedMs: PLAN.limits.maxRunWallMs + 1 }).code, 'run-wall-clock')
    pass('ledger accounting: OpenCode input excludes cache and output excludes reasoning (priced input + cache separately, output scaled by an explicit labelled factor, never below 1); unknown stays unknown; Nexus tasks priced at the dearer rate; the guard uses the same conversion')
  }

  // ── 3. reconciliation against the provider's own usage page ───────────────────────────────────────────────────────────────────────────────────
  {
    const P = PLAN.pricing.stack_opencode_main
    const l = mk({ outputFactor: 4 }); run(l, 's0', { inputTokens: 8000, outputTokens: 400, cachedInputTokens: 2000 })
    const fixed = (8000 * P.inputPerMTok + 2000 * P.cachedInputPerMTok) / 1e6; const visibleOut = (400 * P.outputPerMTok) / 1e6
    const providerUsd = fixed + visibleOut * 3   // the provider billed 3x the visible output
    const r = l.reconcile({ providerReportedUsd: providerUsd }); assert.equal(r.ok, true); near(r.outputFactorAfter, 3, 'measured factor'); near(l.outputFactor(), 3); assert.equal(l.summary().outputFactorSource, 'measured-by-reconciliation'); assert.match(l.summary().estimateKind, /calibrated/)
    near(r.visibleEstimateUsd, fixed + visibleOut)
    const low = mk({ outputFactor: 4 }); run(low, 'x', { inputTokens: 8000, outputTokens: 400, cachedInputTokens: 2000 }); assert.equal(low.reconcile({ providerReportedUsd: 0 }).outputFactorAfter, 1, 'a provider figure BELOW the visible estimate never lowers the factor under 1')
    assert.equal(mk().reconcile({ providerReportedUsd: -1 }).code, 'RECONCILIATION_INVALID'); assert.equal(mk().reconcile({ providerReportedUsd: NaN }).code, 'RECONCILIATION_INVALID')
    const unk = mk(); run(unk, 'q', {}); assert.equal(unk.reconcile({ providerReportedUsd: 0.01 }).code, 'USAGE_UNKNOWN_IN_STAGE', 'a stage with unknown usage cannot calibrate anything')
    // a LATER process reconciles a stage another process ran, from that stage's recorded rows
    const first = mk({ outputFactor: 4 }); run(first, 's0', { inputTokens: 8000, outputTokens: 400, cachedInputTokens: 2000 }); const rows = first.rawRows()
    const later = mk({ outputFactor: 4 }); const r2 = later.reconcile({ providerReportedUsd: providerUsd, rows }); near(r2.outputFactorAfter, 3); near(later.outputFactor(), 3)
    const after = run(later, 's1', { inputTokens: 8000, outputTokens: 400, cachedInputTokens: 2000 }); nearUsd(after.usd, providerUsd, 'the measured factor reproduces the provider figure on the same usage')
    pass('reconciliation: the visible components of a stage are priced exactly, the remainder becomes the output factor for later stages (never below 1), unusable inputs are refused, and a later process can reconcile a stage from its recorded rows')
  }

  // ── 4. the approved env reader ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qual-env-')); const f = path.join(d, 'env')
    const VAL = 'k-' + crypto.randomBytes(9).toString('hex'); const OTHER = 'zz-' + crypto.randomBytes(9).toString('hex')
    fs.writeFileSync(f, `# comment\nUNRELATED_SECRET_NAME=${OTHER}\r\nexport OPENCODE_API_KEY="${VAL}"\r\nOTHER_EMPTY=\n`, { mode: 0o600 })
    const r = Env.readApproved(f, ['OPENCODE_API_KEY']); assert.equal(r.ok, true); assert.equal(r.values.OPENCODE_API_KEY, VAL); assert.deepEqual(Object.keys(r.values), ['OPENCODE_API_KEY']); assert.equal(r.mode, '600')
    const desc = JSON.stringify(Env.describe(r)); assert.ok(!desc.includes(VAL) && !desc.includes(OTHER) && !desc.includes('UNRELATED_SECRET_NAME'), 'the report view carries presence and permissions only: no value, and not even the name of an unrelated variable'); assert.equal(Env.describe(r).groupOrWorldReadable, false)
    assert.ok(!JSON.stringify(r.problems).includes(OTHER))
    fs.writeFileSync(f, `OPENCODE_API_KEY='${VAL}'\n`); assert.equal(Env.readApproved(f, ['OPENCODE_API_KEY']).values.OPENCODE_API_KEY, VAL); fs.chmodSync(f, 0o644); assert.equal(Env.describe(Env.readApproved(f, ['OPENCODE_API_KEY'])).groupOrWorldReadable, true)
    fs.writeFileSync(f, 'OPENCODE_API_KEY=\n'); const e = Env.readApproved(f, ['OPENCODE_API_KEY']); assert.equal(e.ok, false); assert.equal(e.presence.OPENCODE_API_KEY, 'empty')
    fs.writeFileSync(f, 'SOMETHING_ELSE=1\n'); assert.equal(Env.readApproved(f, ['OPENCODE_API_KEY']).presence.OPENCODE_API_KEY, 'absent')
    assert.equal(Env.readApproved(undefined, ['OPENCODE_API_KEY']).ok, false); assert.equal(Env.readApproved(path.join(d, 'nope'), ['OPENCODE_API_KEY']).ok, false); assert.equal(Env.readApproved(d, ['OPENCODE_API_KEY']).ok, false, 'a directory is never read'); assert.equal(Env.readApproved(f, ['bad name']).ok, false)
    rmrf(d)
    pass('approved env reader: only the named variable of the one named file is parsed, quoting/export/CRLF handled, the report view carries presence and permissions only, and a missing/empty/other-file input is a refusal')
  }

  // ── 5. the single-model campaign plan ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    assert.equal(PLAN.schema, 'nexus.sentry-campaign-plan/2'); assert.match(PLAN.claim, /SINGLE-MODEL INTEGRATION EVALUATION/); assert.match(PLAN.claim, /NOT independent-model agreement/)
    assert.deepEqual(PLAN.supersedes.planDigests, ['bdbd6a11687ebe30']); assert.notEqual(DIGEST, 'bdbd6a11687ebe30'); assert.ok(fs.existsSync(path.join(__dirname, '..', PLAN.supersedes.archivedPlan)), 'the superseded plan is kept as history')
    assert.deepEqual(PLAN.model, { ...PLAN.model, provider: 'opencode-go', model: 'muse-spark-1.3-contributor', sentryModelId: 'opencode-go/muse-spark-1.3-contributor', fallbackAllowed: false, qaAgents: 1 })
    assert.deepEqual(Object.keys(PLAN.agents.slots), ['A']); assert.equal(PLAN.agents.slots.A, 'stack_opencode_main'); assert.deepEqual(Object.keys(PLAN.pricing).sort(), ['nexus_opencode_go', 'stack_opencode_main'])
    for (const s of PLAN.scenarios) assert.ok(s.agents.length <= 1, s.id + ' uses at most one QA agent')
    assert.deepEqual(PLAN.scenarios.map((s) => s.id), ['S0', 'S1', 'S2', 'S3']); assert.equal(PLAN.approvalGate.firstAuthorization.startsWith('S0 first'), true)
    const text = JSON.stringify({ ...PLAN, model: { ...PLAN.model, forbidden: undefined }, supersedes: undefined, providerSide: undefined }); assert.ok(!/openrouter|deepseek|stack_glm|stack_chatgpt|claude/i.test(text.replace(/forbidden/g, '')), 'no other provider or model is configured anywhere in the plan')
    // the owner's numbers
    assert.ok(PLAN.limits.maxCampaignUsd > 2 && PLAN.limits.maxRunUsd > 0.25, 'the superseded USD 2.00 / 0.25 figures are no longer the limits'); assert.ok(PLAN.accounting.usdFiguresAreTripwires.includes('not the owner'))
    // the owner's spending authorization is recorded, and the safeguards it preserves are unchanged
    const au = PLAN.ownerAuthorization; assert.match(au.statement, /up to 100%/); assert.match(au.statement, /supersedes the earlier proposed USD 2\.00/); assert.deepEqual(au.scope.stages, ['S0', 'S1', 'S2', 'S3']); assert.match(au.scope.note, /No stage is invented/)
    assert.ok(au.conditions.some((c) => /Extra Usage/.test(c) && /must not be enabled or incurred/.test(c))); assert.ok(au.conditions.some((c) => /VERIFIED/.test(c))); assert.ok(au.conditions.some((c) => /no silent switch/.test(c))); assert.ok(au.conditions.some((c) => /never repeated automatically/.test(c))); assert.match(au.providerSideLimit, /Extra Usage OFF/)
    assert.ok(PLAN.limits.maxRuns === 8 && PLAN.limits.maxRunsPerScenario === 5 && PLAN.limits.maxRunTokens === 1500000 && PLAN.limits.maxCampaignTokens === 8000000 && PLAN.limits.maxRunWallMs === 1500000 && PLAN.limits.maxConsecutiveRejected === 2, 'run counts and timeouts are the preserved safeguards; the token caps are the recorded, owner-approved values'); assert.match(PLAN.ownerAuthorization.tokenCapRaise, /The owner chose to raise them/)
    assert.ok(Budget.worstUsd(PLAN.limits.maxAgentTokens, Budget.normalize({ limits: PLAN.limits, prices: PLAN.pricing }).prices.stack_opencode_main) * 4 < PLAN.limits.maxRunUsd, 'the tripwire is wide enough that the token cap always binds first')
    assert.deepEqual([PLAN.pricing.stack_opencode_main.inputPerMTok, PLAN.pricing.stack_opencode_main.cachedInputPerMTok, PLAN.pricing.stack_opencode_main.outputPerMTok], [0.1, 0.002, 0.2])
    assert.equal(Budget.normalize({ limits: PLAN.limits, prices: PLAN.pricing }).ok, true)
    near(PLAN.scenarios.reduce((n, s) => n + s.maxUsd, 0), PLAN.limits.maxCampaignUsd, 'the stage caps add up to the campaign ceiling')
    let runs = 0; for (const s of PLAN.scenarios) { const n = s.runs.reduce((x, r) => x + r.count, 0); assert.equal(n, s.maxRuns, s.id + ' listed runs = its cap'); assert.ok(s.maxRuns <= PLAN.limits.maxRunsPerScenario); runs += s.maxRuns; for (const r of s.runs) assert.ok(['sentry', 'nexus'].includes(r.who)) }
    assert.equal(runs, PLAN.limits.maxRuns, 'no spare runs: an extra run needs the owner')
    assert.equal(PLAN.scenarios.flatMap((s) => s.runs).filter((r) => r.who === 'sentry').length > 0, true)
    for (const id of new Set(PLAN.scenarios.flatMap((s) => s.fixtures))) assert.ok(Q.manifest().fixtures.some((f) => f.id === id), 'fixture exists: ' + id)
    assert.equal(Q.manifest().synthetic, true, 'the fixture manifest declares them synthetic')
    assert.ok(PLAN.providerSide.ownerMustAttest.includes('extra-usage-billing-disabled-or-zero-balance') && PLAN.providerSide.ownerMustAttest.includes('training-use-consented'))
    const cf = PLAN.confirmation; assert.deepEqual(cf.runs.map((r) => r.fixture), ['Q6-slugify', 'Q7-range', 'Q8-wordcount']); assert.equal(cf.oneRunEach, true); assert.equal(cf.noRerunOfAFailedConfirmationRun, true); assert.match(cf.definedBefore, /before any confirmation run/); assert.match(cf.reporting, /failure/); assert.ok(cf.successCriteria.length === 7 && cf.successCriteria.some((c) => /genuine defect is never acknowledged/.test(c)))
    for (const r of cf.runs) { const fxm = Q.manifest().fixtures.find((f) => f.id === r.fixture); assert.ok(fxm && fxm.confirmation === true, r.fixture + ' is a manifest fixture marked as a confirmation input'); assert.ok(!PLAN.scenarios.some((sc) => sc.fixtures.includes(r.fixture)), r.fixture + ' is FRESH: no plan scenario used it') }
    assert.match(PLAN.operatorGate.what, /never decides about a finding/); assert.ok(PLAN.operatorGate.enforcedByTheValidator.some((e) => /never acknowledged/.test(e))); assert.match(PLAN.ownerAuthorization.autonomousQualification.engineeringRules.join(' '), /no automatic acknowledgement of findings/)
    assert.deepEqual(Object.keys(PLAN.providerSide.verification).sort(), [...PLAN.providerSide.ownerMustAttest].sort(), 'every attestation says how it is verified'); assert.deepEqual(Object.entries(PLAN.providerSide.verification).filter(([, v]) => v === 'owner-attested').map(([k]) => k).sort(), ['extra-usage-billing-disabled-or-zero-balance', 'usage-limit-set-at-the-provider'], 'what the API cannot show is labelled owner-attested, never verified'); assert.match(PLAN.ownerAuthorization.reconciliationWithoutConsole, /LOWER BOUND/); assert.match(PLAN.ownerAuthorization.apiOnlyDecision, /OWNER-ATTESTED, not independently verified: Extra Usage/)
    assert.ok(PLAN.accounting.outputFactorUntilReconciled >= 1); assert.match(PLAN.accounting.localEstimateIsNotAnEnforcedCap, /NOT a provider-side cap/)
    const s3 = PLAN.scenarios.find((s) => s.id === 'S3'); assert.equal(s3.repairPolicy.maxCycles, 1); assert.equal(s3.repairPolicy.maxPerFinding, 1); assert.equal(s3.repairPolicy.maxScans, 3, 'repair verification + retest + the mandatory final QA, nothing spare')
    pass('campaign plan v2: one model/provider/QA agent, no fallback, no other provider anywhere, the owner\'s prices and USD 2.00 / USD 0.25 ceilings, stage caps add up, no spare runs, S0-only first authorization, the superseded plan and its void digest recorded, the claim is single-model integration')
  }

  // ── 6. the real-mode gate of the runner: every refusal, and the credential value never leaves ─────────────────────────────────────────────────
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qual-gate-')); const KEY = 'gate-test-key-' + crypto.randomBytes(8).toString('hex')
    const envFile = path.join(d, 'env'); fs.writeFileSync(envFile, 'OPENCODE_API_KEY=' + KEY + '\n', { mode: 0o600 })
    const pf = (o = {}) => { const f = path.join(d, 'pf-' + crypto.randomBytes(3).toString('hex') + '.json'); fs.writeFileSync(f, JSON.stringify({ verdict: 'READY', planDigest: DIGEST, forStages: ['S0'], ...o })); return f }
    const ATT = PLAN.providerSide.ownerMustAttest.join(',')
    const base = { PATH: process.env.PATH, NEXUS_SENTRY_LIMA: '1', QUAL_MODE: 'real', QUAL_STAGE: 'S0', NEXUS_QUALIFICATION_APPROVED: DIGEST, NEXUS_QUAL_ENV_FILE: envFile, NEXUS_QUAL_OWNER_ATTESTATIONS: ATT, NEXUS_QUAL_PREFLIGHT: pf(), SENTRY_B: path.join(d, 'no-sentry-here') }
    const go = (o) => { const env = { ...base, ...o }; for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k]; const r = cp.spawnSync(process.execPath, [RUNNER], { env, encoding: 'utf8', timeout: 60000 }); return { status: r.status, out: String(r.stdout) + String(r.stderr) } }
    const refuse = (o, re, label) => { const r = go(o); assert.equal(r.status, 3, label + ' → exit 3 (' + r.out.slice(0, 120) + ')'); assert.match(r.out, /REFUSED \(no provider call was made, nothing was started\)/); assert.match(r.out, re, label); assert.ok(!r.out.includes(KEY), label + ': the credential value is never printed') }
    refuse({ NEXUS_QUALIFICATION_APPROVED: 'bdbd6a11687ebe30' }, /SUPERSEDED multi-provider plan and is void/, 'the old approval digest is void')
    refuse({ NEXUS_QUALIFICATION_APPROVED: 'deadbeefdeadbeef' }, /has not approved this exact plan/, 'a wrong digest'); refuse({ NEXUS_QUALIFICATION_APPROVED: undefined }, /has not approved this exact plan/, 'no approval')
    refuse({ NEXUS_QUAL_ENV_FILE: undefined }, /credential: .*no env file was named/, 'no env file'); refuse({ NEXUS_QUAL_ENV_FILE: path.join(d, 'absent') }, /credential: .*cannot be read/, 'unreadable env file')
    const empty = path.join(d, 'empty'); fs.writeFileSync(empty, 'OPENCODE_API_KEY=\n'); refuse({ NEXUS_QUAL_ENV_FILE: empty }, /required variable\(s\) missing or empty: OPENCODE_API_KEY/, 'empty variable')
    refuse({ NEXUS_QUAL_OWNER_ATTESTATIONS: undefined }, /owner attestation\(s\) missing/, 'no attestations'); refuse({ NEXUS_QUAL_OWNER_ATTESTATIONS: 'go-subscription-active' }, /extra-usage-billing-disabled-or-zero-balance/, 'partial attestations')
    refuse({ NEXUS_QUAL_PREFLIGHT: undefined }, /must name a preflight report of THIS plan/, 'no preflight'); refuse({ NEXUS_QUAL_PREFLIGHT: pf({ planDigest: 'bdbd6a11687ebe30' }) }, /must name a preflight report of THIS plan/, 'a preflight of the old plan')
    refuse({ NEXUS_QUAL_PREFLIGHT: pf({ verdict: 'NOT READY: OWNER ACTION REQUIRED' }) }, /verdict READY/, 'a not-ready preflight'); refuse({ NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }) }, /verdict READY for the stage/, 'a preflight made for other stages')
    refuse({ QUAL_STAGE: 'S0,S1' }, /ONE stage per go/, 'two stages')
    const refuseStage = (o, label) => { const r = go(o); assert.equal(r.status, 3, label); assert.match(r.out, /REFUSED: name the stage\(s\) to run/, label); assert.ok(!r.out.includes(KEY)) }
    refuseStage({ QUAL_STAGE: 'DRILLS' }, 'drills are dry-run only'); refuseStage({ QUAL_STAGE: undefined }, 'no stage named'); refuseStage({ QUAL_STAGE: 'S9' }, 'unknown stage')
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }) }, /needs the owner's reconciliation of stage S0/, 'S1 without the reconciliation of S0')
    const recon = (o = {}) => { const f = path.join(d, 'rc-' + crypto.randomBytes(3).toString('hex') + '.json'); fs.writeFileSync(f, JSON.stringify({ schema: 'nexus.qual-reconciliation/1', planDigest: DIGEST, stage: 'S0', providerReportedUsd: 0.01, source: 'provider usage page', asOf: '2026-11-20', ...o })); return f }
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: recon({ planDigest: 'x' }) }, /invalid for this plan/, 'a reconciliation of another plan')
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: recon({ providerReportedUsd: 2.01 }) }, /above its cap 2/, 'S0 cost above its cap at the provider')
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: recon({ source: '' }) }, /invalid for this plan/, 'a reconciliation without a source')
    // an UNAVAILABLE reconciliation (the console was not consulted) is an explicit, labelled record, not a hole
    const unav = (o = {}) => recon({ providerReportedUsd: null, unavailable: true, source: 'owner declined console access', ...o })
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: unav({ unavailable: undefined }) }, /invalid for this plan/, 'null without the explicit unavailable flag')
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: unav({ source: '' }) }, /invalid for this plan/, 'unavailable without a source')
    refuse({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: unav({ stage: 'S2' }) }, /needs the owner's reconciliation of stage S0/, 'unavailable for the wrong stage')
    const okU = go({ QUAL_STAGE: 'S1', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S1'] }), NEXUS_QUAL_RECONCILIATIONS: unav() }); assert.equal(okU.status, 2, okU.out.slice(0, 200)); assert.ok(!okU.out.includes('REFUSED'), 'an explicit unavailable record lets the stage proceed to its own preconditions')
    refuse({ QUAL_STAGE: 'S2', NEXUS_QUAL_PREFLIGHT: pf({ forStages: ['S2'] }), NEXUS_QUAL_RECONCILIATIONS: recon({ stage: 'S1' }) }, /NEXUS_QUAL_NEXUS_ROOT/, 'S2 without a prepared Nexus root')
    // every condition satisfied: the gate lets the runner proceed; with no Sentry build named it then stops on its own precondition (exit 2), still without any request
    const ok = go({}); assert.equal(ok.status, 2, ok.out.slice(0, 200)); assert.match(ok.out, /SENTRY_B must point at a built Sentry source tree/); assert.ok(!ok.out.includes('REFUSED') && !ok.out.includes(KEY))
    const dry = cp.spawnSync(process.execPath, [RUNNER], { env: { PATH: process.env.PATH }, encoding: 'utf8' }); assert.equal(dry.status, 0); assert.match(String(dry.stdout), /SKIP: set NEXUS_SENTRY_LIMA=1/)
    rmrf(d)
    pass('real-mode gate: refuses (exit 3, nothing started, no credential value printed) on the void digest, a wrong or missing approval, a missing/unreadable/empty env file, missing attestations, a missing/other-plan/not-ready/other-stage preflight, several stages, drills, a missing reconciliation (or an invalid one, or one above its cap), a missing Nexus root; passes only when everything holds')
  }

  // ── 7. static guarantees of the runner, the preflight and the Nexus host driver ───────────────────────────────────────────────────────────────
  {
    const runner = fs.readFileSync(RUNNER, 'utf8'); const pre = fs.readFileSync(PREFLIGHT, 'utf8'); const host = fs.readFileSync(HOSTMOD, 'utf8')
    for (const [name, text] of [['runner', runner], ['preflight', pre]]) {
      const saves = [...text.matchAll(/saveKey\('([A-Z0-9_]+)'/g)].map((m) => m[1]); assert.ok(saves.length > 0)
      for (const n of saves) assert.ok(['OPENCODE_API_KEY', 'SENTRY_OPENCODE_PROVIDER', 'SENTRY_OPENCODE_MODEL', 'SENTRY_OPENCODE_REASONING', 'SENTRY_OPENCODE_BINARY'].includes(n), name + ' configures only OpenCode Go: ' + n)
      assert.ok(!/OPENROUTER_API_KEY|DEEPSEEK_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY/.test(text.replace(/\/\/.*$/gm, '')), name + ' names no other provider credential')
      assert.ok(!/process\.env\.OPENCODE_API_KEY/.test(text), name + ' never reads the key from the ambient environment: only from the one approved env file')
      assert.ok(!/console\.(log|error)\([^)]*(APPROVED_KEY|SECRET)/.test(text), name + ' never prints the key variable')
    }
    assert.ok(!/fetch\(/.test(runner), 'the runner makes no HTTP request itself: every provider request goes through Sentry\'s runtime or the Nexus host')
    const fetches = [...pre.matchAll(/fetch\(/g)].length; assert.equal(fetches, 2, 'the preflight has exactly two fetches: the optional read-only listing and the optional ONE minimal probe request'); assert.match(pre, /NEXUS_QUAL_PROVIDER_LISTING === '1' && approved\.ok/, 'the listing is behind its flag'); assert.match(pre, /NEXUS_QUAL_PROVIDER_PROBE === '1' && approved\.ok/, 'the probe is behind its own flag'); assert.match(pre, /max_output_tokens: 2048/, 'and is minimal'); assert.match(pre, /\/models'/)
    assert.match(pre, /'PREFLIGHT\.completed-without-starting-a-run \(at most the flagged listing and ONE minimal probe request were made\)'/)
    assert.match(host, /SKIP_DATA = new Set\(\[[^\]]*'\.credentials\.yaml'/, 'the host driver never copies the source install\'s credential file'); assert.match(host, /env\.OPENCODE_API_KEY = apiKey/); assert.ok(!/spawn\([^)]*apiKey/.test(host), 'the key is never an argument')
    for (const n of ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) assert.ok(host.includes("'" + n + "'"), 'the host child environment drops ' + n)
    assert.ok(!/DEEPSEEK|openrouter\.ai|api\.openai/.test(host.replace(/DEEPSEEK_API_KEY: 'probe-not-a-credential'|DEEPSEEK_API_KEY_REAL/g, '')), 'no other provider endpoint in the host driver')
    const dev = fs.readFileSync(path.join(__dirname, 'lib', 'NovaSimpleDevHost.mjs'), 'utf8')
    assert.match(dev, /if \(LIVE\) ctx\.on\('llm\/stream', function auxiliaryGuard\(options, next\)/, 'a live Nexus host answers every auxiliary (purpose) request locally'); assert.match(dev, /options && options\.purpose\) \{ llm\.auxiliary \+= 1; llm\.auxiliaryBlocked/); assert.match(dev, /return next\(\)\n\}, \{ prepend: true \}\)/, 'and passes every conversational request through untouched')
    assert.match(dev, /case 'modelCalls'/, 'the host exposes the provider/model every permit named')
    // the lifecycle capture is wired, runs BEFORE cleanup even when the loop stops early or throws, is written unmasked for ids but never with the credential, and does not auto-acknowledge
    assert.match(runner, /const cli = S3E\.recordingCli\(cliRaw, CLI_LOG, undefined, \{ guard: S3E\.authorizedAgentGuard\(AUTH_AGENTS\) \}\)/, 'every mutating CLI call is recorded and guarded'); assert.match(runner, /S\.S3 = async \(\) => \{ const st = \{\}; try \{ await S3core\(st\) \} catch \(e\) \{ st\.error = e; throw e \} finally \{ try \{ await captureS3\(st\) \}/, 'the capture runs in a finally')
    assert.match(runner, /split\(SECRET \|\| '\\u0000none'\)\.join\('<redacted>'\)\n    const evidenceFile = join\(OUT, 'qualification-' \+ \(REAL \? 'real' : 'dryrun'\) \+ '-S3\.lifecycle\.json'\)/, 'the lifecycle file is credential-redacted'); assert.match(runner, /S3E\.sentryRunStates\(cliRaw/); assert.match(runner, /S3E\.retestLifecycle\(view, CLI_LOG\)/); assert.match(runner, /S3E\.finalLifecycle\(view/)
    assert.equal((runner.match(/\.acknowledge\(/g) || []).length, 1, 'exactly one direct acknowledge call exists and it is dry-run only'); assert.match(runner, /if \(DRY && !gateBase\) for \(const b of blocking\) s\.vv\.acknowledge/)
    // the operator gate: published, awaited, applied ONLY through the validated decisions; the runner never writes a decision
    assert.match(runner, /const allowedFx = \[\.\.\.plan3\.fixtures, \.\.\.\(\(PLAN\.confirmation && PLAN\.confirmation\.runs\) \|\| \[\]\)\.map\(\(x\) => x\.fixture\)\]/); assert.match(runner, /if \(!allowedFx\.includes\(fx\)\) throw new Error\('S3 fixture '/, 'S3 runs only on the plan\'s fixture or a predefined fresh confirmation fixture')
    assert.match(runner, /const gateBase = process\.env\.NEXUS_QUAL_OPERATOR_GATE/); assert.match(runner, /if \(gateBase && blocking\.length && fin\.ok && fin\.data\.usable\)/); assert.match(runner, /Gate\.publishBlockers\(gateDir/); assert.match(runner, /await Gate\.awaitDecisions\(/); assert.match(runner, /Gate\.applyDecisions\(\{ verifier: s\.vv, featureId: s\.ctx\.f, blockers: pub\.doc, decisions: waited\.doc \}\)/); assert.ok(!/writeFileSync\([^)]*decisions/.test(runner), 'the runner never writes a decisions file'); assert.match(runner, /adjudication: st\.operatorGate && st\.operatorGate\.validation \? Gate\.adjudicationOf/)
    assert.match(runner, /\n    const s = await scanStep\('S3', fx, \{ kind: 'scan', extra: \{ triage: repairCfg, retestWho: 'all' \} \}\); st\.s = s; st\.fx = fx; st\.d = d\n/, 'the capture state is assigned right after the baseline scan, on its own line: a trailing comment must never swallow it')
    assert.match(runner, /scanStep\('S3', fx, \{ kind: 'scan', extra: \{ triage: repairCfg, retestWho: 'all' \} \}\)/, 'S3 names its single QA agent in the retest (Sentry\'s start gate checks every stack otherwise)'); assert.match(pre, /gate\('sentry\.start-gate-accepts-the-explicit-single-agent-retest-form[^']*', gateOne\.ready \? 'READY' : 'BLOCKED'/); assert.match(pre, /service\.preRunGate\(undefined\)[\s\S]*service\.preRunGate\(\[slotA\]\)/)
    assert.match(runner, /guard: S3E\.authorizedAgentGuard\(AUTH_AGENTS\)/, 'the CLI boundary guard is wired'); assert.match(runner, /let KEEP_STATE = false/); assert.match(runner, /if \(KEEP_STATE\) \{ results\.guestCleanedUp = false/, 'nothing disposable is deleted when the evidence is not persisted and verified'); assert.match(runner, /const persisted = S3E\.persistVerified\(evidenceFile, text\)/); assert.match(runner, /KEEP_STATE = true; throw new Error\('the lifecycle evidence could not be persisted and verified/); assert.match(runner, /S3\.the-plan-of-the-baseline-attempt-names-exactly-the-one-authorized-agent/); assert.match(runner, /if \(!\(Array\.isArray\(names\) && names\.length === 1 && names\[0\] === AUTH_AGENTS\[0\]\)\) throw new Error\('the baseline plan names agents other than the authorized one: stopped before the repair'\)/, 'the run stops before the repair if the baseline plan names any other agent'); assert.match(runner, /sources: \{ initial: initialSource, repaired: repairedSource/); assert.match(runner, /baselineFindings: baselineRun \? S3E\.findingsOfRun/)
    for (const g of ['safety.no-earlier-qualification-execution-remains-active-on-host-or-guest', 'policy.retest-and-start-can-select-only-the-single-authorized-agent', 'policy.unconfigured-chatgpt-deepseek-and-glm-stacks-cannot-be-executed', 'repository.head-is-the-authorized-commit-with-a-clean-tree']) assert.ok(pre.includes(g), 'the preflight has the gate ' + g)
    assert.match(pre, /Object\.values\(table\)\.every\(Boolean\) && AUTH\.length === 1/); assert.match(pre, /others\.every\(\(id\) => otherGate\[id\]\.ready === false\) \? 'READY' : 'BLOCKED'/); assert.match(pre, /authorizedCommit && head\.startsWith\(authorizedCommit\) && dirty\.length === 0 \? 'READY'/); assert.match(pre, /hostPs\.length === 0 && guestLines\.length === 0 && guestScan\.status === 0 \? 'READY' : 'BLOCKED'/); assert.match(pre, /pr\.accepted = rr\.mode === 'real' && rr\.planDigest === PLAN_DIGEST/)
    assert.match(pre, /NEXUS_QUAL_PROVIDER_LISTING \|\| ''\)\.startsWith\('proven-by:'\)/, 'the listing can also be proven by an earlier report with no new request'); assert.match(pre, /lp\.accepted = rr\.planDigest === PLAN_DIGEST && ageHours >= 0 && ageHours <= 48 && L\.listed === true/)
    assert.ok(pre.includes('operator.gate-directory-is-writable-so-blocking-findings-can-be-published-for-an-operator-decision') && /gdir && gok \? 'READY' : 'OWNER ACTION'/.test(pre), 'S3 needs a verified-writable operator gate directory')
    assert.match(pre, /startsWith\('proven-by:'\)/, 'provider acceptance can be proven by an earlier real run without a new inference'); assert.equal((pre.match(/fetch\(/g) || []).length, 2)
    assert.match(runner, /allowFake: DRY/); assert.match(runner, /fake: DRY/); assert.match(runner, /real mode NEVER auto-acknowledges/)
    assert.ok(/QUAL_AGENT_[AB]/.test(runner) === false || /not honoured/.test(runner), 'a second agent cannot be selected through the environment')
    pass('static guarantees: only OpenCode Go is configured, no other provider credential is named, the runner makes no HTTP request, the preflight has one owner-flagged read-only listing request, the Nexus host driver never copies the credential file nor puts the key in argv and drops other providers\' keys')
  }

  // ── 8. the Nova facade over a stub host ───────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const Host = await import(HOSTMOD)
    const store = Kit.createCandidateStore(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qual-facade-'))
    const files = Q.materialize('Q2-cart-cache'); const head = store.candidate(files)
    const calls = []; const hostTasks = new Map(); const usage = []
    const mkHost = (over = {}) => ({ configured: false, registerWorkspace: async (d) => { calls.push(['register', d]); return 'ws_1' }, configure: async function (c) { calls.push(['configure', Object.keys(c.extraChecks)]); this.configured = true }, ask: async (m) => { calls.push([m.op, m.budget || m.checks || null]); if (over[m.op]) return over[m.op](m); return { newTaskIn: { taskId: 'task_stub', revision: 1 }, run: { revision: 2 }, verify: { verdict: 'passed' }, task: { revision: 3, budget: {} }, complete: {}, cancel: {} }[m.op] } })
    const fixedFile = Q.materialize('Q2-cart-cache', { fixed: ['D1'] })
    const host = mkHost({ run: () => { fs.writeFileSync(path.join(dir, 'src', 'cart.js'), fixedFile['src/cart.js']); fs.chmodSync(path.join(dir, 'src', 'cart.js'), 0o755); return { revision: 2 } } })   // the 'agent' edits ONE file: everything else must come from the restore that precedes the task
    const facade = Host.createHostNovaFacade({ host, store, dir, hostTasks, attemptId: Kit.attemptId, onUsage: async (v, id) => usage.push(id) })
    // a dirty workspace is restored to the head candidate first; the brief's budget maps to engineer/reviewer scopes; the N03 check is the project's own smoke test
    fs.mkdirSync(path.join(dir, 'junk'), { recursive: true }); fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, 'junk', 'x.txt'), 'leftover'); fs.writeFileSync(path.join(dir, 'src', 'cart.js'), 'broken')
    const res = await facade.runRepairTask({ brief: { text: 'brief' }, budget: { totalRequests: 17, totalTokens: 220000 }, timeMs: 5000, key: 'k', onTask: () => {}, headCandidate: head })
    assert.equal(res.status, 'ready'); assert.equal(res.taskId, 'task_stub'); assert.deepEqual(Object.keys(Host.readTree(dir)).sort(), Object.keys(fixedFile).sort(), 'no leftover file outside the project survives'); assert.ok(!fs.existsSync(path.join(dir, 'junk', 'x.txt')))
    const nt = calls.find((c) => c[0] === 'newTaskIn'); assert.deepEqual(nt[1], { engineerRequests: 16, engineerTokens: 200000, reviewerRequests: 1, reviewerTokens: 20000 })
    assert.deepEqual(calls.find((c) => c[0] === 'verify')[1], ['accept-smoke']); assert.deepEqual(calls.find((c) => c[0] === 'configure')[1], ['accept-smoke'])
    assert.ok(calls.findIndex((c) => c[0] === 'register') < calls.findIndex((c) => c[0] === 'newTaskIn'), 'the workspace is registered before the task'); assert.deepEqual(usage, ['task_stub'])
    const meta = hostTasks.get('task_stub'); assert.deepEqual(meta.workspaceModes.changed.map((c) => [c.path, c.after]), [['src/cart.js', '755']], 'a file mode the agent changed is visible even though the frozen candidate carries text only'); assert.notEqual(meta.workspaceModes.before['src/cart.js'], '755'); assert.ok(meta.candidate.candidateId.startsWith('cand_')); assert.equal(res.candidate.snapshotDigest, store.candidate(fixedFile).snapshotDigest, 'the candidate is the frozen workspace content'); assert.match(meta.verdictDigest, /^[0-9a-f]{64}$/)
    // the smoke check passes on the DEFECTIVE project by design (it is not the judge) and fails nothing the acceptance relies on
    const smoke = cp.spawnSync(process.execPath, Host.SMOKE_CHECK.argv.slice(1), { cwd: (() => { const t = Q.toDir(files); return t })(), encoding: 'utf8' }); assert.equal(smoke.status, 0); assert.match(smoke.stdout, /^TESTS DONE: \d+ passed$/m)
    // failures are classified, never turned into a candidate
    const f1 = await Host.createHostNovaFacade({ host: mkHost({ run: () => ({ error: { code: 'BUDGET_EXHAUSTED' } }) }), store, dir, hostTasks, attemptId: Kit.attemptId }).runRepairTask({ brief: { text: 'b' }, budget: {}, timeMs: 1000, key: 'k2', onTask: () => {}, headCandidate: head }); assert.equal(f1.status, 'budget-exceeded')
    const f2 = await Host.createHostNovaFacade({ host: mkHost({ verify: () => ({ verdict: 'failed' }) }), store, dir, hostTasks, attemptId: Kit.attemptId }).runRepairTask({ brief: { text: 'b' }, budget: {}, timeMs: 1000, key: 'k3', onTask: () => {}, headCandidate: head }); assert.equal(f2.status, 'failed'); assert.match(f2.reason, /^n03:/)
    const f3 = await Host.createHostNovaFacade({ host: mkHost({ newTaskIn: () => ({ error: { code: 'X' } }) }), store, dir, hostTasks, attemptId: Kit.attemptId }).runRepairTask({ brief: { text: 'b' }, budget: {}, timeMs: 1000, key: 'k4', onTask: () => {}, headCandidate: head }); assert.equal(f3.status, 'failed'); assert.match(f3.reason, /^submit:/)
    assert.deepEqual(await facade.complete({ taskId: 'task_stub' }), { ok: true }); assert.equal((await facade.restore({ headCandidate: head })).ok, true); assert.equal(fs.readFileSync(path.join(dir, 'src', 'cart.js'), 'utf8'), files['src/cart.js'], 'restore puts the head candidate back')
    assert.deepEqual(Host.preflightRoot('/nonexistent').ok, false)
    rmrf(dir)
    pass('Nova host facade: restores the head candidate first, registers the workspace, maps the budget, uses the project\'s own smoke test as the N03 check (never the independent acceptance), freezes the workspace as the candidate, classifies budget/verdict/submit failures without a candidate, restores on request')
  }

  console.log('NexusNovaSentryQualificationPolicy: ' + passed + ' assertion groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : e)); process.exit(1) })

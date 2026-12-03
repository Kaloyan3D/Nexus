'use strict'

/**
 * nexus/sentry-verifier — the Controller-owned Sentry VERIFICATION driver: plan, bind, run, observe, ingest, conclude, recover.
 *
 * It composes the pure pieces (sentry-contract, sentry-scope, sentry-policy), the trusted CLI adapter (sentry-cli) and the durable feature
 * ledger (sentry-ledger). It is NOT a task authority: it never completes a task, never changes a verdict and never decides on its own
 * that a candidate is good. It produces verification EVIDENCE bound to one Nexus candidate and one Sentry revision, and a durable record
 * of what it decided, issued and observed. Accepting a candidate into the feature baseline needs the N03 verdict from the caller.
 *
 * Every external effect (project add/update, run start, run cancel) follows one discipline:
 *   lease  → the feature's exclusive Nexus lease is held (one holder, ledger-enforced; an update never overlaps a run);
 *   intent → recorded in the ledger (and as an N01 effect in the task journal) BEFORE the call, with the pre-operation observation
 *            (revision ids / run ids) and, for a run, a correlation nonce carried in `--instructions`;
 *   call   → exactly one CLI invocation; never retried by this module;
 *   outcome→ `succeeded`, `failed` (Sentry provably refused) or `uncertain` (anything else). An uncertain outcome is RECONCILED from
 *            observations under the lease (a revision-id set difference, a nonce match) and resolved only when the observation is
 *            unambiguous; otherwise the effect stays unresolved, the task is held (through the journal's own hold) and an authenticated
 *            operator resolves it. There is no caller-provided idempotency key in Sentry, so absence of evidence never counts as proof.
 * A run is bound explicitly (`--revision`), its targeted paths are validated against the candidate's own import view before the start (an
 * invalid path would otherwise fail asynchronously and without a reason), and its canonical result must be bound to the same revision,
 * snapshot, mode, depth, paths, agents and nonce before it is accepted as evidence. No merged "Sentry verdict" is ever produced.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./sentry-contract.cjs')
const Scope = require('./sentry-scope.cjs')
const Policy = require('./sentry-policy.cjs')
const Ledger = require('./sentry-ledger.cjs')
const Triage = require('./sentry-triage.cjs')
const Toolchains = require('./sentry-toolchains.cjs')

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const ok = (data) => ({ ok: true, data })
const fail = (code, message, details, retryable = false) => ({ ok: false, code, message, ...(details ? { details } : {}), retryable })
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms))
const DEFAULT_TIMING = Object.freeze({ pollMs: 1000, monitorDeadlineMs: 2 * 60 * 60 * 1000, runTimeoutMs: 90 * 60 * 1000, readRetries: 4, settleAttempts: 6, settleMs: 500, cancelWaitMs: 60000, maxStatusErrors: 8 })
const KINDS = Object.freeze({ plan: 'sentry-verification-plan', outcome: 'sentry-verification-outcome', retest: 'sentry-retest-outcome', guard: 'sentry-resource-guard', effect: { 'project-add': 'sentry-project-add', 'project-update': 'sentry-project-update', 'run-start': 'sentry-run-start', 'run-retest': 'sentry-run-retest', 'run-cancel': 'sentry-run-cancel' } })

function createSentryVerifier(options) {
  const { cli, ledger, candidates } = options
  if (!cli || !ledger || !candidates) throw new Error('the Sentry verifier needs a CLI adapter, a ledger and a candidate source')
  const journal = options.journal || null
  const importRoot = options.importRoot
  if (typeof importRoot !== 'string' || !path.isAbsolute(importRoot)) throw new Error('importRoot must be an absolute directory visible to the Sentry runtime')
  const policyNorm = Policy.normalizeConfig(options.policy)
  if (!policyNorm.ok) throw new Error('invalid verification policy: ' + policyNorm.problems.join('; '))
  const agents = options.agents || ['opencode']
  // the agents PINNED to a feature when its lifecycle started; every verification, retest and the final QA of it use them. A feature without a
  // pinned selection uses the composition's set.
  const pinnedAgents = (featureId) => { const own = typeof options.agentsFor === 'function' ? options.agentsFor(featureId) : null; return Array.isArray(own) && own.length ? own : null }
  if (!Array.isArray(agents) || agents.length === 0 || agents.some((a) => !C.AGENTS.includes(a))) throw new Error('invalid agent set')
  const timing = { ...DEFAULT_TIMING, ...(options.timing || {}) }
  const triageNorm = Triage.normalizeConfig(options.triage)
  if (!triageNorm.ok) throw new Error('invalid triage policy: ' + triageNorm.problems.join('; '))
  const sleep = options.sleep || sleepReal
  const faultPoint = options.faultPoint || (() => {})
  const holderBase = options.holder || 'nexus-controller'
  const allowFakeEvidence = options.allowFakeEvidence === true
  // optional, default off: a function over the monitored status ({ runId, attemptKey, status, tokens, elapsedMs }) that may ask for the run to be cancelled (a campaign budget governor)
  const resourceGuard = typeof options.resourceGuard === 'function' ? options.resourceGuard : null
  // The retest form a caller gets when it names none. `reporter` (the P2 default) sends no agent list, and Sentry's desktop start gate then checks EVERY stack for readiness:
  // with one configured QA agent that refuses with PROVIDER_NOT_READY (seen in the real S3). `all` names the attempt's own plan agents explicitly, which the gate checks alone;
  // with exactly one QA agent it is the same retest. Opt-in only: with several agents `all` is a different (and dearer) retest than `reporter`.
  const retestWhoDefault = options.retestWho === undefined ? 'reporter' : options.retestWho
  if (retestWhoDefault !== 'reporter' && retestWhoDefault !== 'all') throw new Error('retestWho must be reporter or all')
  // development only: the disposable harness runs fake agents in a Sentry that has no provider credentials, so `agent list` reports them unconfigured
  const skipAgentReadiness = options.skipAgentReadiness === true
  if (skipAgentReadiness && !allowFakeEvidence) throw new Error('skipAgentReadiness is a development option and needs allowFakeEvidence (fake agents) to be enabled')
  const runtimeProbe = options.runtimeProbe || null
  const stats = { plans: 0, imports: 0, reuses: 0, runsStarted: 0, retests: 0, reconciliations: 0, holds: 0, evidence: 0, cliCalls: 0 }
  // Sentry Project Setup (toolchains) before every start and retest; memoized per project + revision + agents. A CLI without the Setup
  // commands (test doubles) or `prepareToolchains: false` skips it.
  const toolchains = options.prepareToolchains !== false && typeof cli.toolchainNeeds === 'function' ? Toolchains.createToolchainPreparer({ cli, sleep, ...(options.toolchainTiming || {}) }) : null
  const prepareToolchains = async (projectId, revisionId, agents) => (toolchains ? toolchains.prepare({ projectId, revisionId, agents }) : ok({ skipped: 'disabled' }))
  let seqCounter = 0
  const treeCache = new Map()

  // ── candidate material ──────────────────────────────────────────────────────────────────────────────────────────────────────
  function materialOf(candidate) {
    const key = candidate.snapshotDigest
    if (treeCache.has(key)) return treeCache.get(key)
    const opened = candidates.open(candidate)
    const tree = Scope.treeOf(opened.manifest, opened.sizeOf)
    const imported = Scope.importedTree(tree)
    const graph = Scope.buildGraph(tree, opened.readBlob)
    const value = { opened, tree, imported, graph, expectedHash: Scope.expectedContentHash(imported), modeDigest: Scope.modeDigestOf(imported), treeDigest: Scope.treeDigestOf(opened.manifest) }
    treeCache.set(key, value)
    return value
  }
  const candidateOf = (c) => ({ candidateId: c.candidateId, snapshotDigest: c.snapshotDigest, manifestDigest: c.manifestDigest || null })

  // ── journal facade (optional) ───────────────────────────────────────────────────────────────────────────────────────────────
  /** The N01 journal only accepts an effect/observation that names a candidate the TASK ATTEMPT has: the feature owner's attempt has none (its candidate is frozen only at acceptance). */
  const candidateFor = (a) => (a.ownerBacked ? undefined : a.candidate.candidateId)
  const observe = (a, kind, opKey, payload) => { if (journal && a.taskId) { try { journal.observe({ taskId: a.taskId, attemptId: a.attemptId, kind, opKey, payload, candidateId: candidateFor(a) }) } catch (error) { return { error: clip(error && error.message, 160) } } } return null }
  const jBegin = (a, opKey, kind, params) => (journal && a.taskId ? journal.beginEffect({ taskId: a.taskId, attemptId: a.attemptId, opKey: 'sj-' + opKey + '-i', kind: KINDS.effect[kind], params, candidateId: candidateFor(a) }) : null)
  const jSettle = (a, opKey, handle, outcome, result, reason) => { if (journal && a.taskId && handle) journal.settleEffect({ taskId: a.taskId, attemptId: a.attemptId, opId: handle.opId, opKey: 'sj-' + opKey + '-o', outcome, result, reason }) }
  /** The task journal admits no effect while the task is held (an uncertain effect) or in a state that admits none. Only tasks carry a journal; the final QA does not. */
  const EFFECT_STATES = ['executing', 'candidate_frozen', 'verifying', 'reviewing_or_exempt']
  const journalRefuses = (a) => (journal && a.taskId && !EFFECT_STATES.includes(journal.taskState(a.taskId)) ? journal.taskState(a.taskId) : null)
  const pausedForJournal = (a, what, extra) => (journal && a.taskId && journal.taskState(a.taskId) === 'held' ? fail('TASK_HELD', 'The task is held in its journal after an uncertain Sentry ' + what + '. Verification continues from the feature ledger once an authenticated operator has resolved and released the hold (novaInspectHold / novaResolveHold).', { kind: what, ...(extra || {}) }) : null)

  // ── feature and task registration ───────────────────────────────────────────────────────────────────────────────────────────
  // `featureId` is optional: a Controller-owned lifecycle derives it from its idempotency key so that a retried start registers the SAME feature (the ledger replays the
  // creation under its operation key); without it every call creates a new random feature, as before.
  function registerFeature({ multiTask = true, principal, featureId: wanted } = {}) {
    if (!principal || !['operator', 'controller'].includes(principal.kind)) return fail('UNTRUSTED_PRINCIPAL', 'a feature is registered by the Controller or an authenticated operator')
    if (wanted !== undefined && !Ledger.FEATURE_ID.test(String(wanted))) return fail('USAGE', 'a feature id must look like ft_<hex>')
    const featureId = wanted === undefined ? Ledger.newFeatureId() : String(wanted)
    ledger.append(featureId, 'feature_created', { by: { kind: principal.kind, ...(principal.operatorId ? { operatorId: String(principal.operatorId) } : {}), standalone: !multiTask } }, 'feature-created')
    return ok({ featureId })
  }
  function registerTask(featureId, taskId) {
    const v = ledger.view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    if (v.tasks.some((t) => t.taskId === taskId)) return ok({ featureId, taskId, replayed: true })
    // a standalone unit holds exactly ONE task of its own; the only other task it may hold is the repair task of its own open repair cycle (P2: a Sentry
    // finding in a standalone task is repaired and retested like any other), bound to that cycle right after this registration
    const standalone = v.tasks.length >= 1 && featureStandalone(featureId)
    if (standalone && !v.repair.cycles.some((c) => c.status === 'open' && !c.taskId)) return fail('STANDALONE_FEATURE', 'a standalone verification unit holds exactly one task (plus the repair task of an open repair cycle)')
    ledger.append(featureId, 'task_registered', { taskId }, 'task-' + taskId)
    return ok({ featureId, taskId })
  }
  function featureStandalone(featureId) { try { const line = fs.readFileSync(ledger.fileOf(featureId), 'utf8').split('\n')[0]; return JSON.parse(line).by.standalone === true } catch { return false } }

  // ── planning ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function attemptKeyOf(taskId, attemptId) { return taskId + '/' + attemptId }

  /**
   * Plan the verification of a candidate: baseline, diff, impact, scope, profile. Durable and idempotent by attempt.
   * input: { featureId, taskId, attemptId, candidate:{candidateId,snapshotDigest,manifestDigest}, prompt, baseCandidate? (standalone), agents?, timeoutMs? }
   */
  function plan(input) {
    const v = ledger.view(input.featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    if (v.health !== 'ok') return fail('LEDGER_UNHEALTHY', 'the feature ledger is ' + v.health)
    const key = attemptKeyOf(input.taskId, input.attemptId)
    if (v.attempts[key]) return ok({ plan: v.attempts[key], replayed: true })
    if (!v.tasks.some((t) => t.taskId === input.taskId)) return fail('TASK_NOT_REGISTERED', 'the task is not part of this feature')
    if (v.accepted.some((a) => a.taskId === input.taskId)) return fail('TASK_ALREADY_ACCEPTED', 'this task already has an accepted candidate')
    if (v.abandoned[input.taskId]) return fail('TASK_ABANDONED', 'this task was abandoned (an ended, unsuccessful repair cycle): it is never verified or accepted')
    const standalone = featureStandalone(input.featureId)
    const cand = candidateOf(input.candidate)
    let material
    try { material = materialOf(cand) } catch (error) { return fail('CANDIDATE_UNREADABLE', 'the candidate snapshot cannot be opened: ' + clip(error && error.message, 120)) }
    // the baseline: the previous ACCEPTED candidate of this feature (never "the last imported Sentry revision")
    let positionKind; let baseline = null; let baseMaterial = null
    if (standalone) {
      positionKind = 'standalone'
      if (input.baseCandidate) { try { baseMaterial = materialOf(candidateOf(input.baseCandidate)); baseline = candidateOf(input.baseCandidate) } catch { baseMaterial = null } }
    } else if (v.accepted.length === 0) positionKind = 'feature-first'
    else {
      positionKind = 'feature-subsequent'
      baseline = v.baseline.candidate
      try { baseMaterial = materialOf(baseline) } catch { baseMaterial = null }
    }
    let scope = null; let diff = { known: false, paths: [], deleted: 0 }
    if (baseMaterial) {
      scope = Scope.deriveScope({ prev: baseMaterial.tree, cur: material.tree, prevGraph: baseMaterial.graph, curGraph: material.graph })
      const d = scope.changed
      const paths = [...d.added, ...d.modified, ...d.deleted, ...d.renamed.map((r) => r.to), ...d.modeOnly]
      let changedBytes = 0; for (const p of [...d.added, ...d.modified, ...d.renamed.map((r) => r.to)]) changedBytes += (material.tree.files.get(p) || {}).size || 0
      diff = { known: true, paths, deleted: d.deleted.length + d.renamed.length, changedBytes, modeChanged: (scope.permissionChanged || []).length }
    }
    const decision = Policy.selectProfile({ position: { kind: positionKind }, prompt: input.prompt || '', diff, scope: positionKind === 'feature-subsequent' ? scope : null }, { config: options.policy })
    const profile = decision.profile
    const chosenAgents = input.agents || pinnedAgents(input.featureId) || agents
    if (chosenAgents.some((a) => !C.AGENTS.includes(a))) return fail('INVALID_AGENTS', 'agents must be allowlisted')
    const targeted = profile.mode === 'targeted'
    const body = {
      mode: profile.mode, depth: profile.depth, agents: chosenAgents, timeoutMs: input.timeoutMs || timing.runTimeoutMs, allowFakeEvidence,
      scope: scope ? { baselineKnown: scope.baselineKnown, unsafe: scope.unsafe, changed: { added: scope.changed.added.slice(0, 100), modified: scope.changed.modified.slice(0, 100), deleted: scope.changed.deleted.slice(0, 100), renamed: scope.changed.renamed.slice(0, 50), modeOnly: scope.changed.modeOnly.slice(0, 50) }, permissionChanged: (scope.permissionChanged || []).slice(0, 50), impacted: scope.impacted.slice(0, 100), paths: targeted ? scope.paths : [], broadened: scope.broadened, importedChanges: scope.importedChanges, excludedOnly: scope.excludedOnly, digest: scope.digest } : null,
      risk: decision.risk, escalations: decision.escalations, rationale: decision.rationale, excludedFromImport: material.imported.excluded.length, importedFiles: material.imported.files.size,
    }
    ledger.append(input.featureId, 'plan_recorded', { attemptKey: key, taskId: input.taskId, attemptId: input.attemptId, candidate: cand, expectedHash: material.expectedHash, modeDigest: material.modeDigest, treeDigest: material.treeDigest, positionKind, profile: profile.id, policyVersion: decision.policyVersion, policyDigest: decision.policyConfigDigest, baseline: baseline ? { candidateId: baseline.candidateId, snapshotDigest: baseline.snapshotDigest } : null, plan: body }, 'plan-' + sha256(key).slice(0, 40))
    stats.plans += 1
    const a = ledger.view(input.featureId).attempts[key]
    observe({ taskId: input.taskId, attemptId: input.attemptId, candidate: cand }, KINDS.plan, 'sv-plan-' + sha256(key).slice(0, 24), { schema: 'nexus.sentry-verification-plan/1', featureId: input.featureId, candidateId: cand.candidateId, profile: profile.id, policyVersion: decision.policyVersion, positionKind, escalations: decision.escalations.slice(0, 10), baselineCandidateId: baseline ? baseline.candidateId : null, scopeDigest: body.scope && body.scope.digest, pathCount: body.scope ? body.scope.paths.length : 0 })
    return ok({ plan: a, replayed: false })
  }

  // ── CLI wrappers that must succeed to proceed ───────────────────────────────────────────────────────────────────────────────
  async function read(fn) {
    let last
    for (let i = 0; i < timing.readRetries; i += 1) { stats.cliCalls += 1; last = await fn(); if (last.kind === 'ok') return last; if (last.kind === 'refused' && last.notRunning) return last; if (i < timing.readRetries - 1) await sleep(timing.settleMs) }
    return last
  }
  const refusalResult = (r, what) => (r.notRunning ? fail('SENTRY_UNAVAILABLE', 'Sentry Desktop is not running (' + what + ')', { code: r.code }, true) : r.busy ? fail('SENTRY_BUSY', 'Sentry refused ' + what + ': ' + clip(r.message, 120), { code: r.code }, true) : fail('SENTRY_REFUSED', 'Sentry refused ' + what + ': ' + clip(r.message || r.cause, 160), { code: r.code }))

  async function preflight(a) {
    const cap = await read(() => cli.capabilities())
    if (cap.kind !== 'ok') return cap.kind === 'refused' ? refusalResult(cap, 'capabilities') : fail('SENTRY_UNAVAILABLE', 'capabilities could not be read: ' + clip(cap.cause || cap.message, 120), {}, true)
    const verdict = C.validateCapabilities(cap.envelope)
    if (!verdict.ok) return fail('CAPABILITY_MISMATCH', 'the installed Sentry does not satisfy the nexus-sentry-revision/1 contract', { problems: verdict.problems })
    const al = await read(() => cli.agentList())
    if (al.kind !== 'ok') return fail('SENTRY_UNAVAILABLE', 'the agent list could not be read', {}, true)
    const have = new Map((al.data.agents || []).map((x) => [x.id, x]))
    const missing = skipAgentReadiness ? [] : a.plan.agents.filter((id) => !(have.get(id) && have.get(id).configured === true))
    if (missing.length) return fail('AGENT_NOT_CONFIGURED', 'a requested agent is not configured in Sentry: ' + missing.join(','), { missing })
    if (!runtimeProbe) return fail('RUNTIME_CONFIG_UNVERIFIED', 'the runtime-side import configuration cannot be verified: no runtime probe is configured (the host environment says nothing about the environment of the runtime itself)')
    let probe
    try { probe = await runtimeProbe() } catch (error) { return fail('RUNTIME_CONFIG_UNVERIFIED', 'the runtime probe failed: ' + clip(error && error.message, 120), {}, true) }
    if (!probe || !['unset', '0'].includes(String(probe.includeAllImport))) return fail('RUNTIME_CONFIG_INCOMPATIBLE', 'SENTRY_IMPORT_INCLUDE_ALL is not unset/0 in the Sentry runtime (' + clip(probe && probe.includeAllImport, 12) + '): revision hashes would not be hashVersion 2', { includeAllImport: probe ? probe.includeAllImport : null })
    return ok({ capabilities: verdict.facts, agents: a.plan.agents, agentReadiness: skipAgentReadiness ? 'skipped-development' : 'configured', runtime: { includeAllImport: String(probe.includeAllImport) } })
  }

  // ── lease ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const activeHolders = new Set()
  function acquire(featureId, attemptKey, purpose) {
    const v = ledger.view(featureId)
    const holder = holderBase + ':' + ledger.generation() + ':' + attemptKey + ':' + (++seqCounter)
    if (v.lease && !activeHolders.has(v.lease.holder)) {
      // nobody alive in this host owns the lease (a crashed generation, or an operation that ended holding an effect)
      if (v.unresolvedEffects.length) return { ok: false, result: fail(v.lease.gen !== ledger.generation() ? 'LEASE_HELD_UNRESOLVED' : 'HELD_FOR_OPERATOR', 'an earlier Sentry effect under this feature\'s lease is unresolved: reconcile it or have an operator resolve it first', { effects: v.unresolvedEffects.map((e) => ({ opKey: e.opKey, kind: e.kind, state: e.state })) }) }
      try { ledger.append(featureId, 'lease_released', { holder: v.lease.holder }) } catch (error) { return { ok: false, result: fail('LEASE_HELD', 'the feature lease could not be freed: ' + clip(error.message, 120), {}, true) } }
    }
    try { ledger.append(featureId, 'lease_acquired', { holder, purpose }) } catch (error) { return { ok: false, result: fail('LEASE_HELD', 'another Controller operation holds this feature\'s Sentry lease', { holder: v.lease && v.lease.holder }, true) } }
    activeHolders.add(holder)
    return { ok: true, holder }
  }
  /** Free a lease nobody alive owns once nothing is unresolved (after a reconciliation or an operator resolution). */
  function freeStaleLease(featureId) {
    const v = ledger.view(featureId)
    if (v.lease && !activeHolders.has(v.lease.holder) && v.unresolvedEffects.length === 0) { try { ledger.append(featureId, 'lease_released', { holder: v.lease.holder }) } catch { /* not ours to free */ } }
  }
  function release(featureId, holder) { activeHolders.delete(holder); try { ledger.append(featureId, 'lease_released', { holder }) } catch { /* an unresolved effect keeps the lease by rule */ } }

  // ── effects ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function intend(featureId, holder, a, opKey, kind, params, pre, nonce, extra) {
    // the task journal may refuse (held task, a state that admits no effect): then NOTHING is recorded and nothing is called
    let handle
    try { handle = jBegin(a, opKey, kind, { opKey, featureId, attemptKey: a.key, ...params }) } catch (error) { throw Object.assign(new Error('the task journal refuses the effect: ' + clip(error && error.message, 160)), { name: 'JournalRefusal' }) }
    faultPoint('verifier:after-journal-intent:' + kind)
    ledger.append(featureId, 'effect_intent', { opKey, kind, attemptKey: a.key, holder, params, pre, ...(nonce ? { nonce } : {}), ...(extra || {}) })
    faultPoint('verifier:after-intent:' + kind)
    return handle
  }
  function settle(featureId, a, opKey, handle, outcome, result, reason) {
    jSettle(a, opKey, handle, outcome, result, reason)
    faultPoint('verifier:after-journal-outcome')
    ledger.append(featureId, 'effect_outcome', { opKey, outcome, result, reason })
    faultPoint('verifier:after-outcome:' + outcome)
  }
  const effectCount = (v, a, kind) => Object.values(v.effects).filter((e) => e.attemptKey === a.key && e.kind === kind).length

  // ── reconciliation (read-only observation + ledger resolution) ──────────────────────────────────────────────────────────────
  async function observeRevisions(projectId, ledgerState) {
    const r = await read(() => cli.projectRevisions(projectId))
    if (r.kind !== 'ok') return { ok: false, cause: r.kind + ':' + clip(r.cause || r.code, 60) }
    const parsed = C.readRevisions(r.envelope, projectId)
    if (!parsed.ok) return { ok: false, cause: 'revisions-' + parsed.reason }
    return { ok: true, ...parsed }
  }
  async function projectState(projectId) {
    const r = await read(() => cli.projectList())
    if (r.kind !== 'ok') return null
    const row = (r.data.projects || []).find((p) => p.projectId === projectId)
    return row ? row.state : null
  }

  /** What Sentry shows about an effect that ended uncertain. Returns { verdict:'done'|'not-done'|'unknown', facts }. Never writes. */
  async function observeEffect(featureId, opKey) {
    const v = ledger.view(featureId); const e = v.effects[opKey]
    if (!e) return { verdict: 'unknown', facts: { reason: 'unknown-effect' } }
    const a = v.attempts[e.attemptKey]
    stats.reconciliations += 1
    let observed = false
    for (let attempt = 0; attempt < timing.settleAttempts; attempt += 1) {
      if (attempt > 0) await sleep(timing.settleMs)
      if (e.kind === 'project-update') {
        const state = await projectState(v.projectId)
        const obs = await observeRevisions(v.projectId)
        if (!obs.ok) continue
        observed = true
        const before = new Set(e.pre.revisionIds || [])
        const fresh = obs.revisions.filter((r) => !before.has(r.revisionId))
        if (fresh.length === 1 && state === 'ready') {
          const r = fresh[0]
          if (r.current !== true) return { verdict: 'unknown', facts: { reason: 'new-revision-not-current', revisionId: r.revisionId } }
          if (r.contentHash !== a.expectedHash) return { verdict: 'unknown', facts: { reason: 'new-revision-hash-differs-from-expected', revisionId: r.revisionId } }
          return { verdict: 'done', facts: { revisionId: r.revisionId, contentHash: r.contentHash, newRevisions: 1 } }
        }
        if (fresh.length > 1) return { verdict: 'unknown', facts: { reason: 'several-new-revisions', count: fresh.length } }
        if (fresh.length === 0 && state === 'ready') { if (attempt === timing.settleAttempts - 1) return { verdict: 'not-done', facts: { newRevisions: 0, projectState: state } } ; continue }
        if (attempt === timing.settleAttempts - 1) return { verdict: 'unknown', facts: { reason: 'project-not-quiescent', projectState: state, newRevisions: fresh.length } }
        continue
      }
      if (e.kind === 'project-add') {
        const r = await read(() => cli.projectList())
        if (r.kind !== 'ok') continue
        observed = true
        const before = new Set(e.pre.projectIds || [])
        const fresh = (r.data.projects || []).filter((p) => !before.has(p.projectId))
        if (fresh.length === 1) {
          const owner = ledger.projectOwner(fresh[0].projectId)
          if (owner && owner !== featureId) return { verdict: 'unknown', facts: { reason: 'project-bound-to-another-feature' } }
          const obs = await observeRevisions(fresh[0].projectId)
          if (!obs.ok || obs.revisions.length !== 1 || obs.revisions[0].contentHash !== a.expectedHash) return { verdict: 'unknown', facts: { reason: 'new-project-does-not-match-the-candidate' } }
          return { verdict: 'done', facts: { projectId: fresh[0].projectId, revisionId: obs.revisions[0].revisionId, contentHash: obs.revisions[0].contentHash } }
        }
        if (fresh.length > 1) return { verdict: 'unknown', facts: { reason: 'several-new-projects', count: fresh.length } }
        // an import that has not committed yet is invisible: the absence of a project proves nothing
        return { verdict: 'unknown', facts: { reason: 'no-new-project-observed-an-import-in-progress-is-invisible' } }
      }
      if (e.kind === 'run-start') {
        const l = await read(() => cli.runList(v.projectId))
        if (l.kind !== 'ok') continue
        observed = true
        const before = new Set(e.pre.runIds || [])
        const fresh = (l.data.runs || []).filter((r) => !before.has(r.runId))
        const matched = []
        for (const r of fresh) {
          const s = await read(() => cli.runShow(r.runId))
          if (s.kind !== 'ok') { matched.push({ runId: r.runId, unreadable: true }); continue }
          const message = s.data.run && s.data.run.configuration && s.data.run.configuration.instructions && s.data.run.configuration.instructions.message
          if (typeof message === 'string' && e.nonce && message.includes(e.nonce)) matched.push({ runId: r.runId, status: r.status })
        }
        if (matched.length === 1 && !matched[0].unreadable) return { verdict: 'done', facts: { runId: matched[0].runId, status: matched[0].status, matchedBy: 'nonce', newRuns: fresh.length } }
        if (matched.length > 1) return { verdict: 'unknown', facts: { reason: 'several-runs-match-the-nonce', count: matched.length } }
        if (matched.some((m) => m.unreadable)) return { verdict: 'unknown', facts: { reason: 'a-new-run-could-not-be-read' } }
        if (fresh.length > 0) return { verdict: 'unknown', facts: { reason: 'new-runs-without-the-nonce', count: fresh.length } }
        continue
      }
      if (e.kind === 'run-retest') {
        // a retest carries no correlation nonce (Sentry 2.0.1): it is reconciled from the run history by its EXACT item set and agent selection; anything else is ambiguous and held
        const t = v.retests[e.retestKey]
        if (!t) return { verdict: 'unknown', facts: { reason: 'unknown-retest' } }
        const l = await read(() => cli.runList(v.projectId))
        if (l.kind !== 'ok') continue
        observed = true
        const before = new Set(e.pre.runIds || [])
        const fresh = (l.data.runs || []).filter((r) => !before.has(r.runId))
        const want = t.items.map((x) => x.runId + ':' + x.findingId).sort().join(',')
        const matched = []
        for (const r of fresh) {
          const s = await read(() => cli.runShow(r.runId))
          if (s.kind !== 'ok') { matched.push({ runId: r.runId, unreadable: true }); continue }
          const rt = s.data.run && s.data.run.configuration && s.data.run.configuration.retest
          if (rt && Array.isArray(rt.items) && rt.who === t.who && rt.items.map((x) => String(x.sourceRunId) + ':' + String(x.findingId)).sort().join(',') === want) matched.push({ runId: r.runId, status: r.status })
        }
        if (matched.length === 1 && !matched[0].unreadable) return { verdict: 'done', facts: { runId: matched[0].runId, status: matched[0].status, matchedBy: 'retest-items', newRuns: fresh.length } }
        if (matched.length > 1) return { verdict: 'unknown', facts: { reason: 'several-runs-match-the-retest-items', count: matched.length } }
        if (matched.some((m) => m.unreadable)) return { verdict: 'unknown', facts: { reason: 'a-new-run-could-not-be-read' } }
        if (fresh.length > 0) return { verdict: 'unknown', facts: { reason: 'new-runs-that-are-not-this-retest', count: fresh.length } }
        continue
      }
      if (e.kind === 'run-cancel') {
        const run = (e.params && e.params.runId && v.runs[e.params.runId]) || Object.values(v.runs).find((x) => x.attemptKey === e.attemptKey)
        if (!run) return { verdict: 'unknown', facts: { reason: 'no-run' } }
        const s = await read(() => cli.runStatus(run.runId))
        if (s.kind === 'ok') observed = true
        if (s.kind === 'ok' && C.TERMINAL_RUN.includes(s.data.status)) return { verdict: 'done', facts: { runId: run.runId, status: s.data.status } }
        continue
      }
    }
    // Sentry could not be read at all: nothing was learned, so nothing is concluded (neither done, not-done nor a hold)
    if (!observed) return { verdict: 'unobservable', facts: { reason: 'sentry-could-not-be-observed' } }
    // run-start with nothing new after the settle window: Sentry has no idempotency key, so this is NOT proof it did not start
    return { verdict: 'unknown', facts: { reason: e.kind === 'run-start' || e.kind === 'run-retest' ? 'no-matching-run-observed-absence-is-not-proof' : 'not-observable' } }
  }

  /** Reconcile one uncertain effect under the lease. Resolves it in the ledger only on an unambiguous observation, else holds. */
  async function reconcile(featureId, opKey) {
    const obs = await observeEffect(featureId, opKey)
    const v = ledger.view(featureId); const e = v.effects[opKey]; const a = v.attempts[e.attemptKey]
    if (obs.verdict === 'done' || obs.verdict === 'not-done') {
      ledger.append(featureId, 'effect_resolved', { opKey, resolution: obs.verdict === 'done' ? 'succeeded' : 'failed', by: { kind: 'reconciliation' }, observed: obs.facts })
      faultPoint('verifier:after-resolution')
      return { resolved: true, verdict: obs.verdict, facts: obs.facts }
    }
    if (obs.verdict === 'unobservable') return { resolved: false, verdict: 'unobservable', deferred: true, facts: obs.facts }
    ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'uncertain-sentry-effect:' + e.kind + ':' + (obs.facts.reason || 'unknown') })
    stats.holds += 1
    return { resolved: false, verdict: 'unknown', facts: obs.facts }
  }

  const heldResult = (a, e, r) => (r.deferred ? fail('SENTRY_UNAVAILABLE', 'Sentry could not be observed to settle an uncertain ' + e.kind + '; the effect stays unresolved under the lease and is reconciled when Sentry is reachable', { opKey: e.opKey, kind: e.kind }, true) : fail('HELD_FOR_OPERATOR', 'The outcome of a Sentry ' + e.kind + ' is uncertain and cannot be established from observation (' + (r.facts.reason || 'unknown') + '); the task is held for authenticated operator resolution. Nothing was retried.', { opKey: e.opKey, kind: e.kind, facts: r.facts, attemptKey: a.key }))

  /** Exclusive ownership: Sentry's current revision is the one the ledger recorded and Sentry holds no revision Nexus never recorded. Returns a failure (and a hold) or null. */
  async function checkOwnership(featureId, a) {
    const v = ledger.view(featureId)
    const obs = await observeRevisions(v.projectId)
    if (!obs.ok) return fail('SENTRY_UNAVAILABLE', 'the project revisions could not be read (' + obs.cause + ')', {}, true)
    if (v.currentRevisionId && obs.currentRevisionId !== v.currentRevisionId) {
      ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'sentry-current-revision-changed-outside-nexus' })
      stats.holds += 1
      return fail('SENTRY_PROJECT_CHANGED', 'the Sentry project\'s current revision is not the one Nexus recorded: it was changed outside Nexus (exclusive ownership is broken); held for the operator', { recorded: v.currentRevisionId, observed: obs.currentRevisionId })
    }
    const knownIds = new Set(Object.keys(v.revisions))
    const stray = obs.revisions.filter((r) => !knownIds.has(r.revisionId))
    if (stray.length) { ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'unrecorded-sentry-revisions:' + stray.length }); stats.holds += 1; return fail('SENTRY_PROJECT_CHANGED', 'Sentry holds revisions Nexus did not record (' + stray.length + '); held for the operator', { count: stray.length }) }
    return null
  }

  // ── revision binding ────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function ensureRevision(featureId, holder, a) {
    let v = ledger.view(featureId)
    const material = materialOf(a.candidate)
    // the feature is bound to one revision store: the revision Sentry holds must still be the one the ledger believes it holds
    if (v.projectId) {
      const own = await checkOwnership(featureId, a); if (own) return own
      const current = v.revisions[v.currentRevisionId]
      // Sentry's contentHash ignores file modes: reuse needs the SAME hash AND the same executable-permission digest (an unchanged hash is not unchanged behavior)
      if (current && current.hashMatches !== false && current.expectedHash === material.expectedHash && (current.modeDigest || null) === material.modeDigest) {
        ledger.append(featureId, 'revision_reused', { attemptKey: a.key, revisionId: v.currentRevisionId, modeDigest: material.modeDigest })
        stats.reuses += 1
        return ok({ revisionId: v.currentRevisionId, reused: true })
      }
    }
    // an import is needed: materialize the candidate where the Sentry runtime can read it
    const dir = path.join(importRoot, sha256(a.candidate.snapshotDigest).slice(0, 24))
    try { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.dirname(dir), { recursive: true }); material.opened.materialize(dir) } catch (error) { return fail('MATERIALIZE_FAILED', 'the candidate could not be materialized for import: ' + clip(error && error.message, 120)) }
    faultPoint('verifier:after-materialize')
    const kind = v.projectId ? 'project-update' : 'project-add'
    const tries = effectCount(v, a, kind)
    const opKey = 'su-' + sha256(a.key).slice(0, 16) + '-' + kind.replace('project-', '') + '-' + tries
    let pre = {}
    if (kind === 'project-update') { const o = await observeRevisions(v.projectId); if (!o.ok) return fail('SENTRY_UNAVAILABLE', 'the project revisions could not be read (' + o.cause + ')', {}, true); pre = { revisionIds: o.revisions.map((r) => r.revisionId), currentRevisionId: o.currentRevisionId } } else { const pl = await read(() => cli.projectList()); if (pl.kind !== 'ok') return fail('SENTRY_UNAVAILABLE', 'the project list could not be read', {}, true); pre = { projectIds: (pl.data.projects || []).map((p) => p.projectId) } }
    if (kind === 'project-update') { const rl = await read(() => cli.runList(v.projectId)); if (rl.kind !== 'ok') return fail('SENTRY_UNAVAILABLE', 'the run list could not be read', {}, true); if ((rl.data.runs || []).some((r) => !C.TERMINAL_RUN.includes(r.status))) return fail('SENTRY_BUSY', 'a Sentry run is active: a project update never overlaps it', {}, true) }
    const handle = intend(featureId, holder, a, opKey, kind, { expectedHash: material.expectedHash, candidateId: a.candidate.candidateId, sourceDigest: sha256(dir) }, pre)
    stats.cliCalls += 1; stats.imports += 1
    const r = kind === 'project-add' ? await cli.projectAdd(dir) : await cli.projectUpdate(v.projectId, dir)
    faultPoint('verifier:after-import-call')
    if (r.kind === 'ok') {
      const d = r.data
      if (!C.ID.revision.test(String(d.revisionId)) || !C.ID.project.test(String(d.projectId))) { settle(featureId, a, opKey, handle, 'uncertain', { reason: 'response-without-ids' }, 'unparsable-success'); const rec = await reconcile(featureId, opKey); return rec.resolved && rec.verdict === 'done' ? bindObserved(featureId, a, kind, rec.facts, material) : heldResult(a, ledger.view(featureId).effects[opKey], rec) }
      settle(featureId, a, opKey, handle, 'succeeded', { projectId: d.projectId, revisionId: d.revisionId }, null)
      return bindReadBack(featureId, a, kind, d.projectId, d.revisionId, pre, material)
    }
    if (r.kind === 'refused') { settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'refused:' + r.code); return refusalResult(r, kind) }
    if (r.kind === 'drift') { settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'drift'); return fail('SENTRY_DRIFT', 'Sentry reports its working copy no longer equals its recorded revision (PROJECT_COPY_DRIFT); stopped', { code: r.code }) }
    // uncertain: record, reconcile, never retry
    settle(featureId, a, opKey, handle, 'uncertain', { cause: r.cause || r.code || r.kind }, 'uncertain:' + clip(r.cause || r.code || r.kind, 60))
    const rec = await reconcile(featureId, opKey)
    if (rec.resolved && rec.verdict === 'done') { jResolve(a, opKey, handle, 'succeeded', rec.facts); const bound = await bindObserved(featureId, a, kind, rec.facts, material); return bound.ok ? (pausedForJournal(a, kind, { reconciled: 'done' }) || bound) : bound }
    if (rec.resolved && rec.verdict === 'not-done') { jResolve(a, opKey, handle, 'failed', rec.facts); return pausedForJournal(a, kind, { reconciled: 'not-done' }) || fail('IMPORT_NOT_COMMITTED', 'the Sentry ' + kind + ' did not commit (the project is quiescent and no new revision exists); nothing was retried — verify again to issue a new, separately recorded attempt', { opKey }, true) }
    return heldResult(a, ledger.view(featureId).effects[opKey], rec)
  }
  /** Journal side of a reconciled resolution: the task journal's own hold-resolution handles an operator; a reconciliation is recorded as the Controller's observation. */
  function jResolve(a, opKey, handle, resolution, facts) { observe(a, 'sentry-effect-reconciled', 'sj-' + opKey + '-rec', { schema: 'nexus.sentry-effect-reconciled/1', opKey, resolution, facts }) }

  async function bindReadBack(featureId, a, kind, projectId, revisionId, pre, material) {
    if (kind === 'project-add') {
      const owner = ledger.projectOwner(projectId)
      if (owner && owner !== featureId) { ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'sentry-project-bound-to-another-feature' }); return fail('PROJECT_CONFUSION', 'the Sentry project returned by the import is already bound to another feature', {}) }
      ledger.append(featureId, 'project_bound', { projectId })
    }
    const obs = await observeRevisions(projectId)
    if (!obs.ok) return fail('SENTRY_UNAVAILABLE', 'the revisions could not be read back (' + obs.cause + ')', { revisionId }, true)
    const before = new Set(pre.revisionIds || [])
    const fresh = obs.revisions.filter((r) => !before.has(r.revisionId))
    const mine = obs.revisions.find((r) => r.revisionId === revisionId)
    if (!mine || fresh.length !== 1 || fresh[0].revisionId !== revisionId || obs.currentRevisionId !== revisionId) {
      ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'revision-read-back-inconsistent' }); stats.holds += 1
      return fail('REVISION_READBACK_MISMATCH', 'the revision list does not show exactly one new current revision matching the response', { newRevisions: fresh.length })
    }
    return bindObserved(featureId, a, kind, { projectId, revisionId, contentHash: mine.contentHash }, material)
  }
  function bindObserved(featureId, a, kind, facts, material) {
    const v = ledger.view(featureId)
    if (!v.projectId && facts.projectId) ledger.append(featureId, 'project_bound', { projectId: facts.projectId })
    const matches = facts.contentHash === material.expectedHash
    ledger.append(featureId, 'revision_bound', { attemptKey: a.key, projectId: ledger.view(featureId).projectId, revisionId: facts.revisionId, contentHash: facts.contentHash, expectedHash: material.expectedHash, hashMatches: matches, modeDigest: material.modeDigest, source: kind })
    faultPoint('verifier:after-revision-bound')
    if (!matches) return fail('REVISION_HASH_MISMATCH', 'the revision Sentry created has a contentHash different from the one Nexus computed for the candidate: the import is not the candidate; no run was started', { revisionId: facts.revisionId })
    return ok({ revisionId: facts.revisionId, reused: false })
  }

  // ── run start ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function startRun(featureId, holder, a) {
    const v = ledger.view(featureId)
    const material = materialOf(a.candidate)
    const revision = v.revisions[a.revisionId]
    if (!revision || revision.hashMatches === false) return fail('REVISION_NOT_BOUND', 'the attempt has no hash-verified Sentry revision')
    // targeted paths: validate against the candidate's own import view BEFORE the start (Sentry would accept and fail later without a reason)
    let paths
    if (a.plan.mode === 'targeted') {
      paths = a.plan.scope && a.plan.scope.paths ? a.plan.scope.paths : []
      const problems = Scope.validateScopePaths(paths, material.imported)
      if (!paths.length || problems.length) return fail('INVALID_TARGET_SCOPE', 'the planned targeted scope is not valid for this revision: ' + (problems[0] ? problems[0].reason : 'empty'), { problems: problems.slice(0, 5) })
    }
    const obs = await observeRevisions(v.projectId)
    if (!obs.ok) return fail('SENTRY_UNAVAILABLE', 'the project revisions could not be read (' + obs.cause + ')', {}, true)
    const sentryRev = obs.revisions.find((r) => r.revisionId === a.revisionId)
    if (!sentryRev || sentryRev.contentHash !== revision.contentHash) return fail('REVISION_CHANGED', 'the Sentry revision no longer matches what Nexus bound')
    const rl = await read(() => cli.runList(v.projectId))
    if (rl.kind !== 'ok') return fail('SENTRY_UNAVAILABLE', 'the run list could not be read', {}, true)
    if ((rl.data.runs || []).some((r) => !C.TERMINAL_RUN.includes(r.status))) return fail('SENTRY_BUSY', 'a Sentry run is already active in this project', {}, true)
    const prep = await prepareToolchains(v.projectId, a.revisionId, a.plan.agents)
    if (!prep.ok) return prep
    const tries = effectCount(v, a, 'run-start')
    const opKey = 'sr-' + sha256(a.key).slice(0, 16) + '-' + tries
    const nonce = C.newNonce(a.key + ':' + tries)
    const startOptions = { projectId: v.projectId, mode: a.plan.mode, depth: a.plan.depth, revisionId: a.revisionId, ...(paths ? { paths } : {}), agents: a.plan.agents, nonce, timeoutMs: a.plan.timeoutMs, ...(options.runNote ? { note: options.runNote } : {}) }
    const handle = intend(featureId, holder, a, opKey, 'run-start', { mode: a.plan.mode, depth: a.plan.depth, revisionId: a.revisionId, pathsDigest: paths ? sha256(paths.join('\n')) : null, agents: a.plan.agents, nonceDigest: sha256(nonce) }, { runIds: (rl.data.runs || []).map((r) => r.runId) }, nonce)
    stats.cliCalls += 1; stats.runsStarted += 1
    const r = await cli.runStart(startOptions)
    faultPoint('verifier:after-start-call')
    if (r.kind === 'ok' && C.ID.run.test(String(r.data.runId))) {
      settle(featureId, a, opKey, handle, 'succeeded', { runId: r.data.runId, status: r.data.status }, null)
      ledger.append(featureId, 'run_registered', { attemptKey: a.key, runId: r.data.runId, revisionId: a.revisionId, mode: a.plan.mode, depth: a.plan.depth, opKey, status: String(r.data.status || 'agents_running') })
      faultPoint('verifier:after-run-registered')
      return ok({ runId: r.data.runId })
    }
    if (r.kind === 'refused') { settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'refused:' + r.code); return refusalResult(r, 'run start') }
    if (r.kind === 'drift') { settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'drift'); return fail('SENTRY_DRIFT', 'Sentry reports PROJECT_COPY_DRIFT; stopped', { code: r.code }) }
    settle(featureId, a, opKey, handle, 'uncertain', { cause: r.kind === 'ok' ? 'success-without-run-id' : (r.cause || r.code || r.kind) }, 'uncertain:' + clip(r.cause || r.code || r.kind, 60))
    const rec = await reconcile(featureId, opKey)
    if (rec.resolved && rec.verdict === 'done') {
      jResolve(a, opKey, handle, 'succeeded', rec.facts)
      ledger.append(featureId, 'run_registered', { attemptKey: a.key, runId: rec.facts.runId, revisionId: a.revisionId, mode: a.plan.mode, depth: a.plan.depth, opKey, status: String(rec.facts.status || 'agents_running') })
      return pausedForJournal(a, 'run-start', { reconciled: 'done', runId: rec.facts.runId }) || ok({ runId: rec.facts.runId, reconciled: true })
    }
    if (rec.resolved && rec.verdict === 'not-done') return pausedForJournal(a, 'run-start', { reconciled: 'not-done' }) || fail('RUN_NOT_STARTED', 'the run provably did not start', { opKey }, true)
    return heldResult(a, ledger.view(featureId).effects[opKey], rec)
  }

  // ── monitoring, cancellation, evidence ──────────────────────────────────────────────────────────────────────────────────────
  async function monitor(featureId, holder, a, runId) {
    let waited = 0; let errors = 0
    for (;;) {
      stats.cliCalls += 1
      const s = await cli.runStatus(runId)
      if (s.kind === 'ok') {
        errors = 0
        const status = String(s.data.status)
        const known = ledger.view(featureId).runs[runId]
        if (known && known.status !== status) ledger.append(featureId, 'run_observed', { runId, status })
        if (C.TERMINAL_RUN.includes(status)) return ok({ status })
        if (resourceGuard) {
          let g = null; try { g = resourceGuard({ runId, attemptKey: a.key, status, tokens: s.data.tokens || null, elapsedMs: waited }) } catch { g = null }
          // the guard only ever STOPS work: the cancellation is the verifier's own, recorded effect, and the run ends cancelled (never usable evidence)
          if (g && g.cancel) { observe(a, KINDS.guard, 'sv-guard-' + sha256(runId).slice(0, 24), { schema: 'nexus.sentry-resource-guard/1', runId, code: clip(g.code, 40), reason: clip(g.reason, 160) }); return cancelRun(featureId, holder, a, runId, g) }
        }
      } else { errors += 1; if (errors >= timing.maxStatusErrors) return fail('MONITOR_UNAVAILABLE', 'the run status could not be read repeatedly; the run continues in Sentry and is resumed later', { runId }, true) }
      if (waited >= timing.monitorDeadlineMs) return cancelRun(featureId, holder, a, runId)
      await sleep(timing.pollMs); waited += timing.pollMs
      faultPoint('verifier:monitor-tick')
    }
  }
  async function cancelRun(featureId, holder, a, runId, why) {
    const v = ledger.view(featureId)
    const opKey = 'sc-' + sha256(a.key + runId).slice(0, 16) + '-' + effectCount(v, a, 'run-cancel')
    const handle = intend(featureId, holder, a, opKey, 'run-cancel', { runId, ...(why ? { reason: clip(why.code || why.reason, 60) } : {}) }, {})
    stats.cliCalls += 1
    const r = await cli.runCancel(runId)
    if (r.kind === 'ok') settle(featureId, a, opKey, handle, 'succeeded', { status: r.data.status }, null)
    else if (r.kind === 'refused') settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'refused:' + r.code)
    else { settle(featureId, a, opKey, handle, 'uncertain', { cause: r.cause || r.code }, 'uncertain'); const rec = await reconcile(featureId, opKey); if (!rec.resolved) return heldResult(a, ledger.view(featureId).effects[opKey], rec); const pause = pausedForJournal(a, 'run-cancel', { reconciled: rec.verdict }); if (pause) return pause }
    // cancellation is asynchronous: wait for the terminal state, never assume it
    let waited = 0
    for (;;) {
      const s = await cli.runStatus(runId)
      if (s.kind === 'ok') { const status = String(s.data.status); const known = ledger.view(featureId).runs[runId]; if (known && known.status !== status) ledger.append(featureId, 'run_observed', { runId, status }); if (C.TERMINAL_RUN.includes(status)) return ok({ status, cancelled: true }) }
      if (waited >= timing.cancelWaitMs) { ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'cancellation-not-terminal' }); return fail('CANCEL_NOT_TERMINAL', 'the run did not reach a terminal state after the cancellation request', { runId }, true) }
      await sleep(timing.pollMs); waited += timing.pollMs
    }
  }
  async function ingest(featureId, a, runId) {
    const v = ledger.view(featureId)
    const revision = v.revisions[a.revisionId]
    let r
    for (let i = 0; i < timing.readRetries; i += 1) { stats.cliCalls += 1; r = await cli.runResult(runId); if (r.kind === 'ok' || r.kind === 'too-large' || r.kind === 'drift') break; if (r.kind === 'refused' && !r.busy) break; await sleep(timing.settleMs) }
    const base = { attemptKey: a.key, runId }
    if (r.kind === 'too-large') {
      ledger.append(featureId, 'evidence_ingested', { ...base, outcome: 'evidence-unavailable', accepted: false, evidenceClass: 'none', digest: null, rawBytes: null, facts: { code: r.code || 'EXPORT_TOO_LARGE' }, agents: [], reasons: ['canonical-result-not-retrievable:' + (r.code || 'too-large')], findings: [] })
      return ok({ outcome: 'evidence-unavailable', accepted: false, reasons: ['canonical-result-not-retrievable'] })
    }
    if (r.kind !== 'ok' || !r.data || typeof r.data.result !== 'object') {
      ledger.append(featureId, 'evidence_ingested', { ...base, outcome: 'evidence-unavailable', accepted: false, evidenceClass: 'none', digest: null, rawBytes: null, facts: { cause: clip(r.cause || r.code || r.kind, 60) }, agents: [], reasons: ['result-not-available:' + clip(r.cause || r.code || r.kind, 60)], findings: [] })
      return ok({ outcome: 'evidence-unavailable', accepted: false, reasons: ['result-not-available'] })
    }
    const rawBytes = r.rawBytes
    const verdict = C.validateRunResult(r.data.result, { runId, projectId: v.projectId, revisionId: a.revisionId, contentHash: revision.contentHash, mode: a.plan.mode, depth: a.plan.depth, paths: a.plan.mode === 'targeted' ? a.plan.scope.paths : undefined, agents: a.plan.agents, nonce: null, allowFakeEvidence: a.plan.allowFakeEvidence === true, rawBytes })
    // the nonce was recorded by the ledger on the run-start effect: check it explicitly so a result of another run can never be adopted
    const e = Object.values(v.effects).find((x) => x.kind === 'run-start' && v.runs[runId] && x.opKey === v.runs[runId].opKey)
    let reasons = verdict.reasons
    if (e && e.nonce) { const m = r.data.result.qaRun && r.data.result.qaRun.configuration && r.data.result.qaRun.configuration.instructions && r.data.result.qaRun.configuration.instructions.message; if (typeof m !== 'string' || !m.includes(e.nonce)) reasons = [...reasons, 'correlation-nonce-missing'] }
    const accepted = verdict.accepted && reasons.length === verdict.reasons.length
    const outcome = accepted ? 'completed' : (reasons.length > verdict.reasons.length ? 'evidence-invalid' : verdict.outcome)
    stats.evidence += 1
    ledger.append(featureId, 'evidence_ingested', { ...base, outcome, accepted, evidenceClass: verdict.evidenceClass, digest: sha256(JSON.stringify(r.data.result)), rawBytes, facts: { ...verdict.facts }, agents: verdict.agents, reasons, findings: verdict.findings })
    faultPoint('verifier:after-evidence')
    return ok({ outcome, accepted, reasons })
  }

  // ── the attempt state machine (resumable from the ledger alone) ────────────────────────────────────────────────────────────
  function conclude(featureId, a, disposition, reason) {
    const v = ledger.view(featureId); const cur = v.attempts[a.key]
    if (cur.conclusion) return cur.conclusion
    ledger.append(featureId, 'verification_concluded', { attemptKey: a.key, disposition, reason })
    const done = ledger.view(featureId).attempts[a.key]
    const ev = done.evidence
    observe(done, KINDS.outcome, 'sv-out-' + sha256(a.key).slice(0, 24), { schema: 'nexus.sentry-verification-outcome/1', featureId, candidateId: done.candidate.candidateId, profile: done.profile, disposition, reason: clip(reason, 200), revisionId: done.revisionId, runId: ev ? ev.runId : null, evidenceClass: ev ? ev.evidenceClass : null, runOutcome: ev ? ev.outcome : null, providerVerified: Boolean(ev && ev.evidenceClass === 'real-provider-candidate' && ev.accepted) })
    return done.conclusion
  }

  async function advance(featureId, attemptKey) {
    let v = ledger.view(featureId)
    let a = v.attempts[attemptKey]
    if (!a) return fail('UNKNOWN_ATTEMPT', 'no such planned attempt')
    if (a.conclusion) return ok(summary(featureId, attemptKey))
    if (a.profile === 'deterministic-only') { conclude(featureId, a, 'not-required', 'deterministic-only profile'); return ok(summary(featureId, attemptKey)) }
    const lease = acquire(featureId, attemptKey, 'verify')
    if (!lease.ok) return lease.result
    const holder = lease.holder
    try {
      // before ANY mutation: the installation must satisfy the contract (a mismatch must never cost a project import)
      const refused = journalRefuses(a)
      if (refused) return fail('TASK_STATE_REFUSES_SENTRY', 'the task journal admits no Sentry effect in state ' + refused + (refused === 'held' ? ': an authenticated operator resolves and releases the hold first' : ''), { state: refused })
      const pf = await preflight(a)
      if (!pf.ok) return pf
      for (let guard = 0; guard < 12; guard += 1) {
        v = ledger.view(featureId); a = v.attempts[attemptKey]
        if (a.conclusion) break
        if (v.unresolvedEffects.length) { const e = v.unresolvedEffects[0]; return fail('HELD_FOR_OPERATOR', 'an earlier Sentry effect is unresolved (' + e.kind + ')', { opKey: e.opKey }) }
        if (!a.revisionId) { const r = await ensureRevision(featureId, holder, a); if (!r.ok) return finishFailure(featureId, a, r); continue }
        const runId = a.runs[a.runs.length - 1]
        if (!runId) { const r = await startRun(featureId, holder, a); if (!r.ok) return finishFailure(featureId, a, r); continue }
        const run = v.runs[runId]
        if (!C.TERMINAL_RUN.includes(run.status)) { const r = await monitor(featureId, holder, a, runId); if (!r.ok) return finishFailure(featureId, a, r); continue }
        if (!a.evidence) { const r = await ingest(featureId, a, runId); if (!r.ok) return r; continue }
        triageRun(featureId, runId)
        const ev = a.evidence
        conclude(featureId, a, ev.accepted ? 'evidence-accepted' : ev.outcome === 'evidence-unavailable' ? 'evidence-unavailable' : 'evidence-rejected', ev.accepted ? 'bound, complete, trustworthy evidence of class ' + ev.evidenceClass : 'terminal run outcome ' + ev.outcome + ': ' + (ev.reasons || []).slice(0, 4).join(','))
      }
      return ok(summary(featureId, attemptKey))
    } catch (error) {
      if (error && error.name === 'LedgerError') return fail('LEDGER_REFUSED', clip(error.message, 200), { code: error.code })
      if (error && error.name === 'JournalRefusal') return fail('TASK_STATE_REFUSES_SENTRY', clip(error.message, 200), {})
      throw error
    } finally { release(featureId, holder) }
  }
  /** A definite failure that blocks verification concludes the attempt as unavailable only when it is not retryable by simply calling again. */
  function finishFailure(featureId, a, r) { return r }

  function summary(featureId, attemptKey) {
    const v = ledger.view(featureId); const a = v.attempts[attemptKey]
    const run = a.runs.length ? v.runs[a.runs[a.runs.length - 1]] : null
    const ev = a.evidence
    return { featureId, attemptKey, taskId: a.taskId, candidateId: a.candidate.candidateId, profile: a.profile, positionKind: a.positionKind, policyVersion: a.policyVersion, revisionId: a.revisionId, runId: run ? run.runId : null, runStatus: run ? run.status : null, evidence: ev ? { outcome: ev.outcome, accepted: ev.accepted, evidenceClass: ev.evidenceClass, reasons: ev.reasons, findingCount: Object.values(v.findings).filter((f) => f.attemptKey === a.key).length } : null, disposition: a.conclusion ? a.conclusion.disposition : null, usable: Boolean(a.conclusion && Ledger.ACCEPTABLE.includes(a.conclusion.disposition)), providerVerified: Boolean(ev && ev.accepted && ev.evidenceClass === 'real-provider-candidate'), accepted: a.accepted }
  }

  /** Plan and (if Sentry is required) execute the verification of one candidate. The caller records the N03 verdict separately through `accept`. */
  async function verify(input) {
    const planned = plan(input)
    if (!planned.ok) return planned
    return advance(input.featureId, attemptKeyOf(input.taskId, input.attemptId))
  }

  /** Accept the candidate into the feature baseline: needs a usable verification AND the N03 verdict (the caller's trusted evidence). */
  function accept({ featureId, taskId, attemptId, n03 }) {
    const key = attemptKeyOf(taskId, attemptId)
    const v = ledger.view(featureId); const a = v.attempts[key]
    if (!a) return fail('UNKNOWN_ATTEMPT', 'no such planned attempt')
    if (!a.conclusion || !Ledger.ACCEPTABLE.includes(a.conclusion.disposition)) return fail('VERIFICATION_NOT_USABLE', 'the verification has no usable conclusion: ' + (a.conclusion ? a.conclusion.disposition : 'not concluded'))
    if (!n03 || n03.outcome !== 'passed' || typeof n03.verdictDigest !== 'string') return fail('N03_NOT_PASSED', 'accepting a candidate needs the N03 passed verdict')
    try { ledger.append(featureId, 'candidate_accepted', { attemptKey: key, n03: { outcome: 'passed', verdictDigest: clip(n03.verdictDigest, 80) } }, 'accept-' + sha256(key).slice(0, 32)) } catch (error) { return fail('ACCEPT_REFUSED', clip(error.message, 160)) }
    return ok(summary(featureId, key))
  }
  function reject({ featureId, taskId, attemptId, reason }) {
    try { ledger.append(featureId, 'candidate_rejected', { attemptKey: attemptKeyOf(taskId, attemptId), reason: clip(reason, 200) }) } catch (error) { return fail('REJECT_REFUSED', clip(error.message, 160)) }
    return ok({ rejected: true })
  }

  /**
   * Record the feature as authoritatively complete. The authority is supplied by the Controller (never by a request field) and every
   * task's own journal state is re-read through the journal facade: an agent's statement that the feature is done is not an input.
   */
  function completeFeature({ featureId, authority }) {
    if (!authority || !['operator', 'controller'].includes(authority.kind)) return fail('UNTRUSTED_AUTHORITY', 'a feature is completed by the Controller or an authenticated operator, never by a claim')
    if (!journal || typeof journal.taskState !== 'function') return fail('NO_TASK_AUTHORITY', 'completion needs the task journal to confirm every task\'s state')
    const v = ledger.view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    // the Controller's feature plan (when the feature has one): completion needs every requirement verified on the head candidate, whoever asks for it
    const gate = typeof options.completionGate === 'function' ? options.completionGate(featureId, 'complete') : null
    if (gate && !gate.ok) return fail(gate.code, gate.message, gate.details)
    const taskStates = v.tasks.filter((t) => !v.abandoned[t.taskId]).map((t) => ({ taskId: t.taskId, state: journal.taskState(t.taskId) }))
    try { ledger.append(featureId, 'feature_completed', { authority: { kind: authority.kind, ...(authority.operatorId ? { operatorId: String(authority.operatorId) } : {}) }, taskStates, ...(gate ? { gate: gate.data } : {}) }, 'feature-completed-' + v.reopened) } catch (error) { return fail('COMPLETION_REFUSED', clip(error.message, 200), { taskStates }) }
    return ok({ featureId, finalRequired: true })
  }

  /** The final Full-depth QA of a completed feature, on the head accepted candidate (no new revision when Sentry already holds it). */
  async function verifyFinal({ featureId, agents: finalAgents, timeoutMs }) {
    const v = ledger.view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    if (!v.completed) return fail('FEATURE_NOT_COMPLETED', 'final QA needs the Controller to record the feature as completed first (the policy refuses an agent\'s claim)')
    if (v.finalDone) return fail('FINAL_ALREADY_DONE', 'the final QA already produced accepted evidence')
    const head = v.completed.headCandidate
    const n = v.attempts ? Object.values(v.attempts).filter((x) => x.positionKind === 'feature-final').length : 0
    const key = 'final/' + n
    if (!v.attempts[key]) {
      let material; try { material = materialOf(head) } catch (error) { return fail('CANDIDATE_UNREADABLE', 'the head candidate cannot be opened: ' + clip(error && error.message, 120)) }
      const decision = Policy.selectProfile({ position: { kind: 'feature-final', completionAuthoritative: true }, prompt: '', diff: { known: false, paths: [], deleted: 0 } }, { config: options.policy })
      const owner = v.owner
      ledger.append(featureId, 'plan_recorded', { attemptKey: key, taskId: owner ? owner.taskId : null, attemptId: owner ? owner.attemptId : 'final-' + n, candidate: head, expectedHash: material.expectedHash, modeDigest: material.modeDigest, treeDigest: material.treeDigest, positionKind: 'feature-final', profile: 'full-full', policyVersion: decision.policyVersion, policyDigest: decision.policyConfigDigest, baseline: null, plan: { mode: 'full', depth: 'full', agents: finalAgents || pinnedAgents(featureId) || agents, timeoutMs: timeoutMs || timing.runTimeoutMs, allowFakeEvidence, scope: null, risk: decision.risk, escalations: [], rationale: decision.rationale } })
      stats.plans += 1
    }
    return advance(featureId, key)
  }

  /** Resume everything a crash interrupted: reconcile uncertain effects, take over a stale lease, continue unconcluded attempts. */
  async function recover(featureId) {
    try { ledger.recover(featureId) } catch (error) { if (error && error.name === 'LedgerError') return fail('LEDGER_UNHEALTHY', 'the feature ledger cannot be recovered: ' + clip(error.message, 160), { code: error.code }); throw error }
    let v = ledger.view(featureId)
    if (v.health !== 'ok') return fail('LEDGER_UNHEALTHY', 'the feature ledger is ' + v.health)
    const report = { reconciled: [], resumed: [], held: [] }
    for (const e of v.unresolvedEffects) {
      if (e.state === 'intended') { ledger.append(featureId, 'effect_outcome', { opKey: e.opKey, outcome: 'uncertain', result: { cause: 'host-restarted-before-outcome' }, reason: 'crash-after-intent' }) }
      const rec = await reconcile(featureId, e.opKey)
      if (rec.resolved) report.reconciled.push({ opKey: e.opKey, kind: e.kind, verdict: rec.verdict }); else report.held.push({ opKey: e.opKey, kind: e.kind, reason: rec.facts.reason, deferred: rec.deferred === true })
      // adopting a reconciled run-start registers the run
      v = ledger.view(featureId); const ef = v.effects[e.opKey]; const a = v.attempts[ef.attemptKey]
      if (rec.resolved && rec.verdict === 'done' && ef.kind === 'run-retest' && !Object.values(v.runs).some((x) => x.opKey === ef.opKey)) ledger.append(featureId, 'retest_run_registered', { retestKey: ef.retestKey, runId: rec.facts.runId, opKey: ef.opKey, status: String(rec.facts.status || 'agents_running') })
      if (rec.resolved && rec.verdict === 'done' && ef.kind === 'run-start' && !Object.values(v.runs).some((x) => x.opKey === ef.opKey)) ledger.append(featureId, 'run_registered', { attemptKey: a.key, runId: rec.facts.runId, revisionId: a.revisionId, mode: a.plan.mode, depth: a.plan.depth, opKey: ef.opKey, status: String(rec.facts.status || 'agents_running') })
      if (rec.resolved && rec.verdict === 'done' && (ef.kind === 'project-update' || ef.kind === 'project-add') && !v.revisions[rec.facts.revisionId]) { const material = materialOf(a.candidate); bindObserved(featureId, a, ef.kind, rec.facts, material) }
    }
    v = ledger.view(featureId)
    // a crash between recording evidence and triaging its findings: triage is idempotent, so finish it
    for (const runId of new Set(Object.values(v.findings).filter((f) => !f.triage).map((f) => f.runId))) triageRun(featureId, runId)
    v = ledger.view(featureId)
    if (v.unresolvedEffects.length === 0) {
      for (const a of Object.values(v.attempts)) {
        if (a.conclusion || a.rejected) continue
        // only an attempt that was already in flight is resumed; a merely planned one waits for its caller (recovery never starts new paid work)
        const inFlight = Boolean(a.revisionId || a.runs.length || Object.values(v.effects).some((x) => x.attemptKey === a.key))
        if (!inFlight) continue
        const r = await advance(featureId, a.key)
        report.resumed.push({ attemptKey: a.key, ok: r.ok, code: r.ok ? null : r.code, disposition: r.ok ? r.data.disposition : null })
      }
      v = ledger.view(featureId)
      // a retest already running in Sentry is resumed (read-only polling and ingestion); a merely planned one waits for its caller
      for (const k of v.retestOrder) { const t = v.retests[k]; if (t.conclusion || !t.runId) continue; const r = await resumeRetest(featureId, k); report.resumed.push({ retestKey: k, ok: r.ok, code: r.ok ? null : r.code }) }
      v = ledger.view(featureId)
      freeStaleLease(featureId)
    }
    return ok(report)
  }

  /**
   * Hold-resolution hook (`driver.classifyHeldEffect`): what the Controller can establish about a held Sentry effect from READ-ONLY
   * observation. Returns { outcome:'confirmed-completed'|'confirmed-failed'|'unknown', basis, reason, facts }.
   */
  async function classifyHeldEffect(_host, _view, effect) {
    const p = effect.params || {}
    if (!p.featureId || !p.opKey) return { outcome: 'unknown', basis: null, reason: 'the effect carries no feature/operation reference', facts: {} }
    const obs = await observeEffect(p.featureId, p.opKey)
    if (obs.verdict === 'done') return { outcome: 'confirmed-completed', basis: 'sentry-observation', reason: 'Sentry shows exactly the expected result of this operation', facts: obs.facts }
    if (obs.verdict === 'unobservable') return { outcome: 'unknown', basis: null, reason: 'Sentry cannot be observed now; try again when it is reachable', facts: obs.facts }
    if (obs.verdict === 'not-done') return { outcome: 'confirmed-failed', basis: 'sentry-observation', reason: 'Sentry is quiescent and shows no result of this operation', facts: obs.facts }
    return { outcome: 'unknown', basis: null, reason: 'Sentry shows nothing conclusive (' + (obs.facts.reason || 'unknown') + '); only abandonment is possible', facts: obs.facts }
  }

  /** An authenticated operator resolves an unresolved effect the Controller could not settle (ledger side). */
  function operatorResolve({ featureId, opKey, resolution, operatorId, reason, observed }) {
    if (typeof operatorId !== 'string' || !operatorId) return fail('UNTRUSTED_PRINCIPAL', 'an operator resolution names the authenticated operator')
    try { ledger.append(featureId, 'effect_resolved', { opKey, resolution, by: { kind: 'operator', operatorId: clip(operatorId, 80), reason: clip(reason, 200) }, observed: observed || {} }) } catch (error) { return fail('RESOLVE_REFUSED', clip(error.message, 160)) }
    freeStaleLease(featureId)
    return ok({ resolved: true })
  }

  // ═══ P2 ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
  // ── findings triage (Controller-owned policy; every finding stays visible; never a merged verdict) ───────────────────────────
  function safeAppend(featureId, type, body, opKey, code) {
    try { return ok(ledger.append(featureId, type, body, opKey)) } catch (error) { if (error && error.name === 'LedgerError') return fail(code || 'LEDGER_REFUSED', clip(error.message, 240), { code: error.code }); throw error }
  }
  /** Triage the findings of one run (idempotent). Duplicates are judged within the run; recurrence is judged against every earlier finding. */
  function triageRun(featureId, runId) {
    const v = ledger.view(featureId)
    const batch = Object.values(v.findings).filter((f) => f.runId === runId)
    const pending = batch.filter((f) => !f.triage)
    if (!pending.length) return { triaged: 0 }
    const verdicts = Triage.triage(batch.map((f) => ({ ...f, ...(f.state === 'acknowledged' ? { status: 'acknowledged' } : {}) })), { config: options.triage })
    const earlier = Object.values(v.findings).filter((f) => f.runId !== runId && f.triage)
    const cycle = v.repair.cycles.find((c) => c.taskId && c.taskId === (v.attempts[pending[0].attemptKey] || {}).taskId)
    const rec = Triage.compareAfterRepair({ before: earlier, after: pending, repairChangedPaths: cycle ? cycle.changedPaths || [] : [] })
    const entries = pending.map((f) => { const t = verdicts.find((x) => x.key === f.key); const rc = rec.find((x) => x.key === f.key); return { key: f.key, class: t.class, reasons: t.reasons, duplicateOf: t.duplicateOf, corroboration: t.corroboration, fingerprint: t.fingerprint, recurrence: { kind: rc.kind, recursOf: rc.recursOf } } })
    const r = safeAppend(featureId, 'findings_triaged', { policyVersion: triageNorm.config.version, policyDigest: triageNorm.digest, entries }, 'triage-' + sha256(runId).slice(0, 40))
    return r.ok ? { triaged: entries.length } : { triaged: 0, error: r }
  }
  /** Only an authenticated operator acknowledges a finding: not an agent (Sentry's or the implementing one), not the Controller on its own. */
  function acknowledge({ featureId, findingKey, principal, reason }) {
    if (!principal || principal.kind !== 'operator' || typeof principal.operatorId !== 'string' || !principal.operatorId) return fail('UNTRUSTED_PRINCIPAL', 'a finding is acknowledged only by an authenticated operator; neither an agent nor a claim that the code is correct can dismiss it')
    return safeAppend(featureId, 'finding_acknowledged', { findingKey, by: { kind: 'operator', operatorId: clip(principal.operatorId, 80) }, reason: clip(reason, 300) }, 'ack-' + sha256(findingKey).slice(0, 32), 'ACKNOWLEDGE_REFUSED')
  }
  function clearHold({ featureId, index, principal, reason }) {
    if (!principal || principal.kind !== 'operator' || !principal.operatorId) return fail('UNTRUSTED_PRINCIPAL', 'a hold is cleared by an authenticated operator')
    return safeAppend(featureId, 'hold_cleared', { index, by: { kind: 'operator', operatorId: clip(principal.operatorId, 80) }, reason: clip(reason, 300) }, 'hold-clear-' + index, 'CLEAR_REFUSED')
  }

  // ── retest (Sentry 2.0.1 `--retest`): current revision only, ≤ 12 findings, bound to the repaired candidate and to each finding's identity ──
  const itemsDigest = (items) => sha256(items.map((x) => x.runId + ':' + x.findingId).sort().join(','))
  async function startRetest(featureId, holder, a, t) {
    const v = ledger.view(featureId)
    const revision = v.revisions[t.revisionId]
    if (!revision || revision.hashMatches === false) return fail('REVISION_NOT_BOUND', 'the retest has no hash-verified Sentry revision')
    // PROOF before the start: Sentry's current revision is the one planned, with exactly the candidate's hash (a retest cannot name a revision: it runs on whatever is current)
    const obs = await observeRevisions(v.projectId)
    if (!obs.ok) return fail('SENTRY_UNAVAILABLE', 'the project revisions could not be read (' + obs.cause + ')', {}, true)
    const sentryRev = obs.revisions.find((r) => r.revisionId === t.revisionId)
    if (obs.currentRevisionId !== t.revisionId || !sentryRev || sentryRev.contentHash !== revision.contentHash || sentryRev.contentHash !== a.expectedHash) return fail('REVISION_NOT_CURRENT', 'the Sentry current revision is not the repaired candidate\'s revision: a retest would test other code; nothing was started', { planned: t.revisionId, observed: obs.currentRevisionId })
    const rl = await read(() => cli.runList(v.projectId))
    if (rl.kind !== 'ok') return fail('SENTRY_UNAVAILABLE', 'the run list could not be read', {}, true)
    if ((rl.data.runs || []).some((r) => !C.TERMINAL_RUN.includes(r.status))) return fail('SENTRY_BUSY', 'a Sentry run is already active in this project', {}, true)
    const prep = await prepareToolchains(v.projectId, t.revisionId, t.agents || a.plan.agents)
    if (!prep.ok) return prep
    const tries = effectCount(v, a, 'run-retest')
    const opKey = 'rr-' + sha256(t.retestKey).slice(0, 16) + '-' + tries
    const call = { projectId: v.projectId, findings: t.items.map((x) => ({ runId: x.runId, findingId: x.findingId })), who: t.who, ...(t.who === 'all' ? { agents: t.agents } : {}), timeoutMs: t.timeoutMs || timing.runTimeoutMs }
    const handle = intend(featureId, holder, a, opKey, 'run-retest', { retestKey: t.retestKey, revisionId: t.revisionId, itemsDigest: itemsDigest(t.items), who: t.who, agents: t.agents }, { runIds: (rl.data.runs || []).map((r) => r.runId) }, null, { retestKey: t.retestKey })
    stats.cliCalls += 1; stats.retests += 1
    const r = await cli.runRetest(call)
    faultPoint('verifier:after-retest-call')
    const register = (runId, status) => { ledger.append(featureId, 'retest_run_registered', { retestKey: t.retestKey, runId, opKey, status: String(status || 'agents_running') }); faultPoint('verifier:after-retest-registered') }
    if (r.kind === 'ok' && C.ID.run.test(String(r.data.runId))) { settle(featureId, a, opKey, handle, 'succeeded', { runId: r.data.runId, status: r.data.status }, null); register(r.data.runId, r.data.status); return ok({ runId: r.data.runId }) }
    if (r.kind === 'refused') { settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'refused:' + r.code); return refusalResult(r, 'retest start') }
    if (r.kind === 'drift') { settle(featureId, a, opKey, handle, 'failed', { code: r.code }, 'drift'); return fail('SENTRY_DRIFT', 'Sentry reports PROJECT_COPY_DRIFT; stopped', { code: r.code }) }
    settle(featureId, a, opKey, handle, 'uncertain', { cause: r.kind === 'ok' ? 'success-without-run-id' : (r.cause || r.code || r.kind) }, 'uncertain:' + clip(r.cause || r.code || r.kind, 60))
    const rec = await reconcile(featureId, opKey)
    if (rec.resolved && rec.verdict === 'done') { jResolve(a, opKey, handle, 'succeeded', rec.facts); register(rec.facts.runId, rec.facts.status); return pausedForJournal(a, 'run-retest', { reconciled: 'done', runId: rec.facts.runId }) || ok({ runId: rec.facts.runId, reconciled: true }) }
    if (rec.resolved && rec.verdict === 'not-done') return pausedForJournal(a, 'run-retest', { reconciled: 'not-done' }) || fail('RETEST_NOT_STARTED', 'the retest provably did not start', { opKey }, true)
    return heldResult(a, ledger.view(featureId).effects[opKey], rec)
  }
  async function ingestRetest(featureId, a, t) {
    const v = ledger.view(featureId)
    const revision = v.revisions[t.revisionId]; const runId = t.runId
    let r
    for (let i = 0; i < timing.readRetries; i += 1) { stats.cliCalls += 1; r = await cli.runResult(runId); if (r.kind === 'ok' || r.kind === 'too-large' || r.kind === 'drift') break; if (r.kind === 'refused' && !r.busy) break; await sleep(timing.settleMs) }
    const conclude0 = (extra) => safeAppend(featureId, 'retest_concluded', { retestKey: t.retestKey, runId, revisionId: t.revisionId, verdicts: [], findings: [], digest: null, rawBytes: null, evidenceClass: 'none', agents: [], ...extra })
    if (r.kind === 'too-large') { const c = conclude0({ outcome: 'evidence-unavailable', accepted: false, reasons: ['canonical-result-not-retrievable:' + (r.code || 'too-large')] }); return c.ok ? ok({ accepted: false }) : c }
    if (r.kind !== 'ok' || !r.data || typeof r.data.result !== 'object') { const c = conclude0({ outcome: 'evidence-unavailable', accepted: false, reasons: ['result-not-available:' + clip(r.cause || r.code || r.kind, 60)] }); return c.ok ? ok({ accepted: false }) : c }
    const verdict = C.validateRetestRun(r.data.result, { runId, projectId: v.projectId, revisionId: t.revisionId, contentHash: revision.contentHash, items: t.items, who: t.who, allowFakeEvidence: a.plan.allowFakeEvidence === true, rawBytes: r.rawBytes })
    let verdicts = []; let reasons = verdict.reasons.slice(); let accepted = verdict.accepted
    if (accepted) {
      // the verdicts are read from Sentry's own findings document (it parses the agents' report lines): bound to this run, this revision and each finding identity
      stats.cliCalls += 1
      const f = await read(() => cli.projectFindings(v.projectId))
      const parsed = f.kind === 'ok' ? C.readRetestVerdicts(f.envelope, { projectId: v.projectId, runId, revisionId: t.revisionId, items: t.items }) : { ok: false, reason: 'findings-' + f.kind }
      if (!parsed.ok) { accepted = false; reasons = [...reasons, 'retest-verdicts-unreadable:' + parsed.reason] } else if (parsed.contentHash !== revision.contentHash) { accepted = false; reasons = [...reasons, 'retest-verdicts-for-another-content-hash'] } else verdicts = parsed.results.map((x) => ({ findingId: x.findingId, sourceRunId: x.sourceRunId, verdict: x.verdict, perAgent: x.perAgent.map((p) => ({ agentStackId: p.agentStackId, verdict: p.verdict, counted: p.counted, details: p.details })) }))
    }
    const c = safeAppend(featureId, 'retest_concluded', { retestKey: t.retestKey, runId, revisionId: t.revisionId, outcome: accepted ? 'completed' : (verdict.outcome === 'completed' ? 'evidence-invalid' : verdict.outcome), accepted, evidenceClass: verdict.evidenceClass, digest: sha256(JSON.stringify(r.data.result)), rawBytes: r.rawBytes, reasons, agents: verdict.agents, verdicts, findings: verdict.findings || [] })
    faultPoint('verifier:after-retest-evidence')
    if (!c.ok) return c
    triageRun(featureId, runId)
    return ok({ accepted })
  }
  async function advanceRetest(featureId, holder, a, retestKey) {
    for (let guard = 0; guard < 8; guard += 1) {
      const v = ledger.view(featureId); const t = v.retests[retestKey]
      if (t.conclusion) break
      if (v.unresolvedEffects.length) { const e = v.unresolvedEffects[0]; return fail('HELD_FOR_OPERATOR', 'an earlier Sentry effect is unresolved (' + e.kind + ')', { opKey: e.opKey }) }
      if (!t.runId) { const r = await startRetest(featureId, holder, a, t); if (!r.ok) return r; continue }
      const run = v.runs[t.runId]
      if (!C.TERMINAL_RUN.includes(run.status)) { const r = await monitor(featureId, holder, a, t.runId); if (!r.ok) return r; continue }
      const r = await ingestRetest(featureId, a, t); if (!r.ok) return r
    }
    return ok(retestSummary(featureId, retestKey))
  }
  function retestSummary(featureId, retestKey) {
    const v = ledger.view(featureId); const t = v.retests[retestKey]
    const verdicts = t.items.map((i) => { const f = v.findings[i.runId + ':' + i.findingId]; return { findingKey: f.key, findingId: i.findingId, sourceRunId: i.runId, state: f.state, verdict: f.retest && f.retest.retestKey === retestKey ? f.retest.verdict : null } })
    return { featureId, retestKey, attemptKey: t.attemptKey, revisionId: t.revisionId, contentHash: t.contentHash, runId: t.runId, who: t.who, concluded: Boolean(t.conclusion), accepted: Boolean(t.conclusion && t.conclusion.accepted), outcome: t.conclusion ? (t.conclusion.outcome || 'abandoned') : null, reasons: t.conclusion ? t.conclusion.reasons || [] : [], verdicts, newFindings: Object.values(v.findings).filter((f) => f.runId === t.runId).map((f) => f.key) }
  }
  /**
   * Retest findings on the CURRENT revision, which must be the repaired head candidate. input: { featureId, attemptKey, findingKeys?, who?, agents?, timeoutMs? }.
   * A successful retest resolves findings with evidence; it never replaces the final Full-depth verification, and a prior scan never approves a modified candidate.
   */
  async function retest({ featureId, attemptKey, findingKeys, who = retestWhoDefault, agents: retestAgents, timeoutMs }) {
    let v = ledger.view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    if (v.health !== 'ok') return fail('LEDGER_UNHEALTHY', 'the feature ledger is ' + v.health)
    const a0 = v.attempts[attemptKey]
    if (!a0) return fail('UNKNOWN_ATTEMPT', 'no such attempt')
    if (a0.taskId && v.abandoned[a0.taskId]) return fail('TASK_ABANDONED', 'the candidate\'s task was abandoned')
    const head = a0.positionKind === 'feature-final' ? (v.completed && v.completed.headCandidate) : (a0.accepted && v.baseline ? v.baseline.candidate : null)
    if (!head || !Ledger.sameCandidate(head, a0.candidate) || (a0.positionKind !== 'feature-final' && !a0.conclusion)) return fail('STALE_CANDIDATE', 'a retest runs only on the current feature head candidate after its own verification: a prior candidate\'s scan or revision never covers later code')
    if (who !== 'reporter' && who !== 'all') return fail('INVALID_RETEST', 'who must be reporter or all')
    if (v.repair.limits && v.repair.scans >= v.repair.limits.maxScans) return fail('SCAN_BUDGET_EXHAUSTED', 'the external Sentry scan budget of the repair is exhausted: escalate to an operator')
    let keys = findingKeys
    if (!keys) { const cyc = v.repair.cycles.find((c) => c.attemptKey === a0.key); keys = cyc ? cyc.findingKeys : [] }
    if (new Set(keys).size !== keys.length) return fail('INVALID_RETEST', 'a finding is listed once')
    keys = keys.filter((k) => v.findings[k] && Ledger.OPEN_FINDING.includes(v.findings[k].state))
    if (!keys.length) return fail('NO_FINDINGS_TO_RETEST', 'there is no open finding to retest')
    if (keys.length > C.RETEST_MAX) return fail('TOO_MANY_FINDINGS', 'one retest takes at most ' + C.RETEST_MAX + ' findings: split the call')
    const items = keys.map((k) => ({ runId: v.findings[k].runId, findingId: v.findings[k].findingId, agentStackId: v.findings[k].sourceAgentStackId }))
    const wanted = who === 'all' ? (retestAgents || a0.plan.agents) : undefined
    if (wanted && (!Array.isArray(wanted) || wanted.length === 0 || wanted.some((x) => !C.AGENTS.includes(x)))) return fail('INVALID_AGENTS', 'agents must be allowlisted')
    const lease = acquire(featureId, a0.key, 'retest')
    if (!lease.ok) return lease.result
    const holder = lease.holder
    try {
      const refused = journalRefuses(a0)
      if (refused) return fail('TASK_STATE_REFUSES_SENTRY', 'the task journal admits no Sentry effect in state ' + refused, { state: refused })
      const pf = await preflight(a0); if (!pf.ok) return pf
      let cur = ledger.view(featureId)
      let a = cur.attempts[attemptKey]
      const own = await checkOwnership(featureId, a); if (own) return own
      if (!a.revisionId || a.revisionId !== cur.currentRevisionId) { const r = await ensureRevision(featureId, holder, a); if (!r.ok) return r }
      v = ledger.view(featureId); a = v.attempts[attemptKey]
      if (!a.revisionId || a.revisionId !== v.currentRevisionId) return fail('REVISION_NOT_CURRENT', 'the candidate\'s revision is not the one Sentry currently holds')
      const digest = itemsDigest(items)
      // an earlier retest of these exact findings that never concluded is resumed (never started a second time); one for another revision is abandoned
      let retestKey = null
      for (const k of v.retestOrder) { const t = v.retests[k]; if (t.attemptKey !== a.key || t.conclusion || itemsDigest(t.items) !== digest) continue; if (t.revisionId === a.revisionId && t.who === who) { retestKey = k; break } if (!t.runId || C.TERMINAL_RUN.includes((v.runs[t.runId] || {}).status)) { const ab = safeAppend(featureId, 'retest_abandoned', { retestKey: k, reason: 'revision-or-selection-changed' }); if (!ab.ok) return ab } else return fail('STALE_RETEST_IN_FLIGHT', 'an earlier retest of these findings is still running on another revision') }
      if (!retestKey) {
        const n = v.retestOrder.filter((k) => v.retests[k].attemptKey === a.key).length
        retestKey = 'rt-' + sha256(a.key + '|' + digest).slice(0, 12) + '-' + n
        const rev = v.revisions[a.revisionId]
        const p = safeAppend(featureId, 'retest_planned', { retestKey, attemptKey: a.key, revisionId: a.revisionId, contentHash: rev.contentHash, items, who, agents: wanted || [], timeoutMs: timeoutMs || timing.runTimeoutMs }, 'rtp-' + retestKey, 'RETEST_REFUSED')
        if (!p.ok) return p
        faultPoint('verifier:after-retest-planned')
      }
      const r = await advanceRetest(featureId, holder, a, retestKey)
      if (r.ok && r.data.concluded) observe(ledger.view(featureId).attempts[attemptKey], KINDS.retest, 'sv-rt-' + sha256(retestKey).slice(0, 24), { schema: 'nexus.sentry-retest-outcome/1', featureId, retestKey, revisionId: r.data.revisionId, runId: r.data.runId, accepted: r.data.accepted, outcome: r.data.outcome, verdicts: r.data.verdicts.map((x) => ({ findingId: x.findingId, verdict: x.verdict })) })
      return r
    } catch (error) {
      if (error && error.name === 'LedgerError') return fail('LEDGER_REFUSED', clip(error.message, 200), { code: error.code })
      if (error && error.name === 'JournalRefusal') return fail('TASK_STATE_REFUSES_SENTRY', clip(error.message, 200), {})
      throw error
    } finally { release(featureId, holder) }
  }
  async function resumeRetest(featureId, retestKey) {
    const v = ledger.view(featureId); const t = v.retests[retestKey]; const a = v.attempts[t.attemptKey]
    const lease = acquire(featureId, a.key, 'retest-resume'); if (!lease.ok) return lease.result
    try { const pf = await preflight(a); if (!pf.ok) return pf; return await advanceRetest(featureId, lease.holder, a, retestKey) } finally { release(featureId, lease.holder) }
  }

  // ── repair accounting (the Controller's repair lifecycle writes its decisions here; the ledger enforces the limits) ───────────
  const repairLimits = () => ({ ...triageNorm.config.repair })
  function startRepairCycle({ featureId, findingKeys, baseAttemptKey, allowanceDigest, briefDigest, limits }) {
    const v = ledger.view(featureId)
    return safeAppend(featureId, 'repair_cycle_started', { cycle: v.repair.cycles.length + 1, findingKeys, baseAttemptKey, allowanceDigest, briefDigest, limits: limits || v.repair.limits || repairLimits() }, undefined, 'REPAIR_REFUSED')
  }
  const bindRepairTask = ({ featureId, cycle, taskId, workspaceDigest }) => safeAppend(featureId, 'repair_task_bound', { cycle, taskId, workspaceDigest }, 'rtb-' + cycle, 'REPAIR_REFUSED')
  const recordRepairCandidate = ({ featureId, cycle, candidate, changedPaths, diffDigest, violations }) => safeAppend(featureId, 'repair_candidate_recorded', { cycle, candidate, changedPaths, diffDigest, violations }, 'rcr-' + cycle, 'REPAIR_REFUSED')
  const endRepairCycle = ({ featureId, cycle, outcome, reason, attemptKey, usage, violations, changedPaths, diffDigest }) => safeAppend(featureId, 'repair_cycle_ended', { cycle, outcome, reason, attemptKey, usage, violations, changedPaths, diffDigest }, 'rce-' + cycle, 'REPAIR_REFUSED')
  const abandonRepairTask = ({ featureId, taskId, reason }) => safeAppend(featureId, 'task_abandoned', { taskId, cause: 'repair-cycle', reason }, 'abandon-' + taskId, 'ABANDON_REFUSED')
  // NX-01A (Controller only: the lifecycle calls these; the ledger reducer re-checks every rule)
  const linkRecovery = ({ featureId, failedTaskId, recoveryTaskId, cause }) => safeAppend(featureId, 'task_recovery_linked', { failedTaskId, recoveryTaskId, cause: clip(cause, 80) }, 'recovery-link-' + failedTaskId, 'RECOVERY_REFUSED')
  const supersedeByRecovery = ({ featureId, failedTaskId }) => { const link = (ledger.view(featureId).recoveries || {})[failedTaskId]; if (!link) return fail('RECOVERY_REFUSED', 'the failed task has no linked recovery task'); return safeAppend(featureId, 'task_abandoned', { taskId: failedTaskId, cause: 'superseded-by-recovery', by: link.recoveryTaskId, reason: 'resolved by its verified recovery task' }, 'abandon-' + failedTaskId, 'RECOVERY_REFUSED') }
  const escalate = ({ featureId, code, findingKeys, reason }) => safeAppend(featureId, 'escalation_recorded', { code, findingKeys, reason }, 'esc-' + sha256(code + '|' + findingKeys.join(',') + '|' + ledger.view(featureId).escalations.length).slice(0, 32), 'ESCALATE_REFUSED')
  function resolveEscalation({ featureId, index, principal, grantCycles = 0, reason }) {
    if (!principal || principal.kind !== 'operator' || !principal.operatorId) return fail('UNTRUSTED_PRINCIPAL', 'an escalation is resolved by an authenticated operator')
    return safeAppend(featureId, 'escalation_resolved', { index, by: { kind: 'operator', operatorId: clip(principal.operatorId, 80) }, grantCycles, reason: clip(reason, 300) }, 'esc-res-' + index, 'RESOLVE_REFUSED')
  }
  /** Accept minor findings left after the repair limits as known residuals (policy, never an operator acknowledgement): the ledger re-checks every rule. */
  function acceptResidual({ featureId, authority, upTo, findingKeys, escalationIndexes, reason }) {
    if (!authority || !['operator', 'controller'].includes(authority.kind)) return fail('UNTRUSTED_AUTHORITY', 'a residual is accepted by the Controller or an authenticated operator')
    const n = ledger.view(featureId).residuals.length
    return safeAppend(featureId, 'residual_accepted', { authority: authorityOf(authority), upTo, findingKeys: [...findingKeys], escalationIndexes: [...escalationIndexes], reason: clip(reason, 300) }, 'residual-accepted-' + (n + 1), 'RESIDUAL_REFUSED')
  }

  // ── feature-level completion semantics ────────────────────────────────────────────────────────────────────────────────────────
  const trusted = (authority) => authority && ['operator', 'controller'].includes(authority.kind) && (authority.kind !== 'operator' || (typeof authority.operatorId === 'string' && authority.operatorId))
  const authorityOf = (authority) => ({ kind: authority.kind, ...(authority.operatorId ? { operatorId: clip(authority.operatorId, 80) } : {}) })
  /** The feature owner: the N01 task that carries the feature-level (final QA) effects and is driven to completion on the exact final candidate. */
  function bindOwner({ featureId, taskId, attemptId, authority }) {
    if (!trusted(authority)) return fail('UNTRUSTED_AUTHORITY', 'the owner task is bound by the Controller or an authenticated operator')
    return safeAppend(featureId, 'owner_bound', { taskId, attemptId, authority: authorityOf(authority) }, 'owner-bound', 'OWNER_REFUSED')
  }
  function reopenFeature({ featureId, authority, reason }) {
    if (!trusted(authority)) return fail('UNTRUSTED_AUTHORITY', 'a feature is reopened by the Controller or an authenticated operator')
    return safeAppend(featureId, 'feature_reopened', { authority: authorityOf(authority), reason: clip(reason, 200) }, 'feature-reopened-' + (ledger.view(featureId).reopened + 1), 'REOPEN_REFUSED')
  }
  function rejectFeature({ featureId, authority, reason }) {
    if (!trusted(authority)) return fail('UNTRUSTED_AUTHORITY', 'a feature is rejected by the Controller or an authenticated operator')
    return safeAppend(featureId, 'feature_rejected', { authority: authorityOf(authority), reason: clip(reason, 300) }, 'feature-rejected', 'REJECT_REFUSED')
  }
  /**
   * Accept the feature: the owner task is COMPLETE in its own journal, the final Full-depth verification of the exact final candidate has accepted evidence,
   * the owner's candidate content is that candidate's content, nothing is unresolved, held or escalated, and every finding is resolved by a retest or acknowledged
   * by an operator. A retest never substitutes for any of it.
   */
  function acceptFeature({ featureId, authority, ownerCandidate }) {
    if (!trusted(authority)) return fail('UNTRUSTED_AUTHORITY', 'a feature is accepted by the Controller or an authenticated operator, never by a claim')
    if (!journal || typeof journal.taskState !== 'function') return fail('NO_TASK_AUTHORITY', 'acceptance needs the task journal to confirm the owner task')
    const v = ledger.view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    if (!v.owner) return fail('NO_OWNER_TASK', 'the feature has no owner task')
    if (!v.completed) return fail('FEATURE_NOT_COMPLETED', 'the feature is not completed')
    const final = Object.values(v.attempts).filter((x) => x.positionKind === 'feature-final' && x.conclusion && x.conclusion.disposition === 'evidence-accepted' && Ledger.sameCandidate(x.candidate, v.completed.headCandidate)).pop()
    if (!final) return fail('FINAL_QA_NOT_ACCEPTED', 'the final Full-depth verification of the final candidate has no accepted evidence')
    const gate = typeof options.completionGate === 'function' ? options.completionGate(featureId, 'accept') : null
    if (gate && !gate.ok) return fail(gate.code, gate.message, gate.details)
    let ownerTree
    try { ownerTree = materialOf(candidateOf(ownerCandidate)).treeDigest } catch (error) { return fail('OWNER_CANDIDATE_UNREADABLE', 'the owner task\'s candidate cannot be opened: ' + clip(error && error.message, 120)) }
    return safeAppend(featureId, 'feature_accepted', { authority: authorityOf(authority), owner: { taskId: v.owner.taskId, state: journal.taskState(v.owner.taskId) }, finalAttemptKey: final.key, finalTreeDigest: final.treeDigest, ownerTreeDigest: ownerTree, ...(gate ? { gate: gate.data } : {}) }, 'feature-accepted', 'ACCEPTANCE_REFUSED')
  }
  const openHoldsOf = (v) => v.holds.filter((h) => !h.cleared && !(h.reason.startsWith('uncertain-sentry-effect:') && v.unresolvedEffects.length === 0))
  /** Everything that stands between the feature and acceptance (read-only): the same facts the ledger enforces, listed so a caller checks BEFORE it completes the owner task. */
  function acceptanceBlockers(featureId) {
    const v = ledger.view(featureId); const b = []
    if (!v.exists) return ['unknown-feature']
    if (v.health !== 'ok') b.push('ledger-' + v.health)
    if (v.featureAccepted) b.push('already-accepted'); if (v.featureRejected) b.push('rejected')
    if (!v.completed) b.push('feature-not-completed'); if (!v.owner) b.push('no-owner-task'); if (v.completed && !v.finalDone) b.push('final-qa-not-accepted')
    if (v.unresolvedEffects.length) b.push('unresolved-sentry-effect'); if (openHoldsOf(v).length) b.push('open-hold'); if (v.escalations.some((e) => !e.resolved)) b.push('open-escalation'); if (v.repair.cycles.some((c) => c.status === 'open')) b.push('repair-cycle-open')
    if (v.blockingFindings.length) b.push('findings-not-resolved-or-acknowledged:' + v.blockingFindings.length)
    return b
  }
  /** The feature's state as separate facts (never one merged verdict): implementation, final QA, repair, hold, acceptance, plus each task's own N01 state. */
  function featureStatus(featureId) {
    const v = ledger.view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    const tasks = v.tasks.map((t) => ({ taskId: t.taskId, accepted: t.accepted, abandoned: Boolean(v.abandoned[t.taskId]), taskState: journal ? journal.taskState(t.taskId) : null }))
    const reasons = []
    const openHolds = openHoldsOf(v)
    const openEscalations = v.escalations.filter((e) => !e.resolved)
    const openCycle = v.repair.cycles.find((c) => c.status === 'open')
    const finalStarted = Boolean(v.completed) && Object.values(v.attempts).some((x) => x.positionKind === 'feature-final' && Ledger.sameCandidate(x.candidate, v.completed.headCandidate))
    let state
    if (v.health !== 'ok') { state = 'held'; reasons.push('ledger-' + v.health) }
    else if (v.featureRejected) { state = 'rejected'; reasons.push('rejected-by-' + v.featureRejected.authority.kind) }
    else if (v.unresolvedEffects.length || openHolds.length || openEscalations.length) { state = 'held'; if (v.unresolvedEffects.length) reasons.push('unresolved-sentry-effect:' + v.unresolvedEffects[0].kind); if (openHolds.length) reasons.push('open-hold:' + openHolds[0].reason.slice(0, 60)); if (openEscalations.length) reasons.push('escalation:' + openEscalations[0].code) }
    else if (v.featureAccepted) { state = 'accepted' }
    else if (openCycle || v.actionableFindings.length) { state = 'needs-repair'; if (openCycle) reasons.push('repair-cycle-open:' + openCycle.cycle); if (v.actionableFindings.length) reasons.push('actionable-findings:' + v.actionableFindings.length) }
    else if (!v.completed) { state = 'tasks-in-progress'; reasons.push('tasks-not-all-accepted') }
    else if (!finalStarted) { state = 'implementation-completed'; reasons.push('final-qa-required') }
    else if (!v.finalDone) { state = 'final-qa-pending'; reasons.push('final-qa-has-no-accepted-evidence') }
    else { state = 'final-qa-passed'; if (v.blockingFindings.length) reasons.push('findings-neither-resolved-nor-acknowledged:' + v.blockingFindings.length); if (!v.owner) reasons.push('no-owner-task'); else reasons.push('awaiting-feature-acceptance') }
    return ok({ featureId, state, reasons, tasks, finalRequired: v.finalRequired, findings: { total: Object.keys(v.findings).length, blocking: v.blockingFindings.length, actionable: v.actionableFindings.length }, repair: { cycles: v.repair.cycles.length, scans: v.repair.scans, limits: v.repair.limits }, retests: v.retestOrder.length, owner: v.owner, acceptedFeature: Boolean(v.featureAccepted) })
  }

  /** Read-only view of a candidate for the repair controller: its tree, import-dependency graph, digests and blob reader (never writes anything). */
  function inspectCandidate(candidate) {
    const m = materialOf(candidateOf(candidate))
    return { tree: m.tree, graph: m.graph, treeDigest: m.treeDigest, modeDigest: m.modeDigest, expectedHash: m.expectedHash, readBlob: m.opened.readBlob }
  }
  return Object.freeze({ acceptResidual, linkRecovery, supersedeByRecovery, isStandalone: (featureId) => featureStandalone(featureId), registerFeature, registerTask, plan, verify, accept, reject, completeFeature, verifyFinal, recover, inspectCandidate, acceptanceBlockers, retest, resumeRetest, triageRun, acknowledge, clearHold, startRepairCycle, bindRepairTask, recordRepairCandidate, endRepairCycle, abandonRepairTask, escalate, resolveEscalation, bindOwner, reopenFeature, rejectFeature, acceptFeature, featureStatus, retestSummary, repairLimits, triagePolicy: { version: triageNorm.config.version, digest: triageNorm.digest, config: triageNorm.config }, classifyHeldEffect, observeEffect, operatorResolve, view: (id) => ledger.view(id), summary, stats: () => ({ ...stats, ...(toolchains ? { toolchains: toolchains.stats() } : {}) }), policyVersion: policyNorm.config.version, policyDigest: policyNorm.digest })
}

module.exports = { createSentryVerifier, KINDS, DEFAULT_TIMING }

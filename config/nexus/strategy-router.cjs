'use strict'

/**
 * nexus/strategy-router — the Controller-owned Nova STRATEGY ROUTER. It selects exactly one of `simple`, `complex`, `parallel` BEFORE any
 * execution starts, records the decision durably, and hands the task to the existing strategy. It is not a task authority, a budget system, a
 * model provider layer or an agent engine: it reads the N01 task view, asks the pure policy for a decision, makes at most ONE N02-admitted
 * classification call when the deterministic stage cannot settle the question, and writes trusted Controller observations and budget scopes
 * through the Foundation's own N01/N02 surface.
 *
 * Sequence (each step durable and idempotent, so a repeated `run` or a restart never reaches a different strategy or buys a second answer):
 *   0 guards      the task must be executing, healthy, unrouted, with no held/in-flight effect and no execution yet (a held task is never
 *                 routed to "escape" its hold: it is resolved first, through the authenticated held-task resolution)
 *   1 Stage A     grounded signals -> profile -> policy; a CLEAR deterministic rule decides with NO model call
 *   2 Stage B     otherwise, one bounded classification: its scope is carved from the parent budget and RESERVED before the call; at most one
 *                 chargeable classifier call per attempt, ever (a restart, a hold release or a repeated run reuses the recorded answer or falls
 *                 back deterministically; it never buys another). A malformed, truncated, refused or failed answer falls back to the documented
 *                 conservative choice (never Parallel, which needs a confirmed structure) and the fallback is recorded
 *   3 resources   the policy still checks that the strategy's minimum fits what the parent has left; the scopes then SHARE the task's requests
 *                 and tokens (pooled, owner decision 2026-12-03; the reviewer keeps its own small cap); the router can never increase the budget
 *   4 record      the `strategy-decision` observation (trusted, bound to the attempt and the task revision), THEN the scopes (so a crash between the
 *                 two re-allocates the SAME scopes from the recorded plan)
 *   5 dispatch    done by the Foundation: the decided strategy's existing driver receives the task, the attempt, the workspace, the budgets
 * The router cannot complete a task, verify a candidate or approve anything: it contains no verdict, attestation, check, review or completion call.
 */

const N03Repair = require('./n03-repair.cjs')
const crypto = require('node:crypto')
const C = require('./contracts.cjs')
const signalsModule = require('./strategy-signals.cjs')
const policyModule = require('./strategy-policy.cjs')
const classifierModule = require('./strategy-classifier.cjs')
const { recordObservation, evidenceOf } = require('./nova-orchestrator.cjs')

const INTERNAL = { kind: 'internal' }
const DECISION_KIND = 'strategy-decision'
const CLASSIFICATION_KIND = 'strategy-classification'
const REFUSAL_KIND = 'strategy-refusal'
const DECISION_SCHEMA = 'nexus.strategy-decision/1'
/** ROLE PINS: the complete role targets a decision fixes for its task. A later task of the same execution (a repair) inherits them instead of re-reading the configuration. */
const ROLE_PIN_KIND = 'strategy-role-pin'
const ROLE_PIN_SCHEMA = 'nexus.nova-role-pins/1'
const PIN_ROLES = require('./model-roles.cjs').ROLES
const REQUIRED_ROLES = require('./model-roles.cjs').REQUIRED_ROLES
const PIN_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort', 'maxOutputTokens'])
const pinOf = (route) => Object.fromEntries(PIN_FIELDS.filter((k) => route[k] !== undefined).map((k) => [k, route[k]]))
const STRATEGIES = policyModule.STRATEGIES
const EXECUTOR_KIND = Object.freeze({ simple: 'emv2-muse', complex: 'nova-complex', parallel: 'nova-parallel' })

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)

/** The recorded decision of the CURRENT attempt, or null. Only a trusted Controller observation of that attempt counts: a claim or a decision of another attempt satisfies nothing. */
function hasDecision(view, attemptId) { return evidenceOf(view, DECISION_KIND, attemptId).some((e) => e.payload && e.payload.schema === DECISION_SCHEMA && e.payload.attemptId === attemptId) }
function decisionOf(view) {
  let attemptId = view.currentAttemptId || (view.attempts[view.attempts.length - 1] || {}).attemptId
  // an N03 repair attempt (R3) keeps the strategy, role pins and budget scopes of the attempt it repairs: follow the Controller's brief chain back to the
  // attempt that holds the decision (a repair is never re-classified onto another strategy)
  for (let hops = 0; hops < 16 && !hasDecision(view, attemptId); hops += 1) { const b = N03Repair.briefOf(view, attemptId); if (!b || !b.fromAttemptId) break; attemptId = b.fromAttemptId }
  const found = evidenceOf(view, DECISION_KIND, attemptId).filter((e) => e.payload && e.payload.schema === DECISION_SCHEMA && e.payload.taskId === view.taskId && e.payload.attemptId === attemptId && STRATEGIES.includes(e.payload.strategy))
  return found.length ? found[found.length - 1].payload : null
}

/** The pins this task's current attempt INHERITED (recorded by the Controller before routing), or null. */
function inheritedPinsOf(view) {
  const attemptId = view.currentAttemptId
  const found = evidenceOf(view, ROLE_PIN_KIND, attemptId).filter((e) => e.payload && e.payload.schema === ROLE_PIN_SCHEMA && e.payload.taskId === view.taskId && e.payload.pins && typeof e.payload.pins === 'object')
  return found.length ? found[found.length - 1].payload : null
}

const classificationOf = (view, attemptId) => { const found = evidenceOf(view, CLASSIFICATION_KIND, attemptId); return found.length ? found[found.length - 1].payload : null }

/**
 * @param {object} options
 * @param {Record<string,{ok:boolean,problems:readonly string[],route:Function}>} options.registries per-strategy registry validation (loadModelRoles(doc,{strategy}))
 * @param {{route:Function,supports?:Function,reasoningEffort?:Function,classifierPolicy?:Function}} options.roles registry used for the classifier role
 * @param {{call:Function}} [options.transport] provider transport for the classifier; absent = Stage B unavailable (no classifier is ever called)
 * @param {(host:object, view:object) => ({registries:object, roles:object}|null)} [options.configFor] the configuration PINNED to this task (its settings
 *   snapshot): classifier, per-strategy routes and pins come from it. null/absent: the composition's own registries.
 * @param {object} [options.policy] overrides of the policy defaults (unknown keys refused)
 * @param {'simple'|'complex'|'parallel'|null} [options.force] TRUSTED-COMPOSITION evaluation seam (never a request field): bypass the choice,
 *        keep every hard constraint, record `forced: true`. Used to run the baseline strategies through the identical harness.
 */
function createStrategyRouter(options) {
  const normalized = policyModule.normalizeConfig(options.policy)
  if (!normalized.ok) throw new Error('invalid router policy: ' + normalized.problems.join('; '))
  const cfg = normalized.config
  const { registries, roles } = options
  if (!registries || STRATEGIES.some((s) => !registries[s])) throw new Error('the router needs a validated registry per strategy')
  const force = options.force === undefined || options.force === null ? null : options.force
  if (force !== null && !STRATEGIES.includes(force)) throw new Error('invalid forced strategy')
  const policyOf = (r) => (typeof r.classifierPolicy === 'function' ? r.classifierPolicy() : { maxOutputTokens: 4096, timeoutMs: 90000, responseFormat: null, reasoningEffort: null })
  const classifierPolicy = policyOf(roles)
  const clientFor = (r, policy) => (options.transport ? classifierModule.createClassifierClient({ roles: r, transport: options.transport, policy }) : null)
  const staticClient = clientFor(roles, classifierPolicy)
  const stats = { routes: 0, decisions: 0, stageA: 0, stageB: 0, classifierCalls: 0, fallbacks: 0, refusals: 0, replays: 0 }

  const registryProblems = (strategy, reg = registries) => (reg[strategy].ok ? [] : reg[strategy].problems.map((p) => 'registry: ' + p))
  function routesFor(strategy, reg = registries) {
    const out = {}
    for (const role of ({ simple: ['primaryWorker', 'reviewer'], complex: ['orchestrator', 'primaryWorker', 'reviewer'], parallel: ['orchestrator', 'primaryWorker', 'secondaryWorker', 'reviewer'] })[strategy]) {
      try { const r = reg[strategy].route(role); out[role] = r.provider + '/' + r.model } catch (error) { out[role] = null }
    }
    return out
  }
  /** Every role's resolved target as configured NOW, validated by the chosen strategy's registry (the classifier's own registry as fallback). */
  function configuredPins(strategy, reg = registries, base = roles) {
    const out = {}
    for (const role of PIN_ROLES) {
      let found = null
      for (const registry of [reg[strategy], base]) { try { found = registry.route(role); break } catch { /* try the next source */ } }
      if (found) out[role] = pinOf(found)
    }
    return out
  }
  /** Why inherited pins may no longer serve `strategy` (a model withdrawn or de-authorized since), or []. Never repaired by substituting another model. */
  function pinProblems(strategy, pins, reg = registries) {
    const registry = reg[strategy]
    return REQUIRED_ROLES[strategy].map((role) => (!pins[role] ? role + ': the inherited execution pinned no target for this role' : (typeof registry.routeProblem === 'function' ? registry.routeProblem(role, pins[role], strategy) : null))).filter(Boolean)
  }
  function classifierRoute(base = roles) { try { const r = base.route('classifier'); return { provider: r.provider, model: r.model } } catch { return null } }

  const rootBudgetOf = (view) => view.budgets.find((b) => b.parentBudgetId === null) || null
  const remainingOf = (host, view, root) => { const s = host.parts().admission.status(INTERNAL, view.taskId); const r = s.budgets[root.budgetId]; return { requests: r.remaining.requests, tokens: r.remaining.tokens } }
  const classifierOps = (host, view) => host.parts().admission.status(INTERNAL, view.taskId).operations.filter((o) => o.agentId === host.agents.classifier.agentId)

  /** The scopes of a decided strategy, carved from the root by the SAME opKeys the single-strategy compositions use (idempotent). */
  function ensureScopes(host, view, decision) {
    const root = rootBudgetOf(view)
    if (!root) throw new C.NovaError('BUDGET_INVALID', 'the task has no parent budget')
    const a = decision.budget.allocation
    const strategyRoles = { simple: ['worker', 'reviewer'], complex: ['orchestrator', 'worker', 'reviewer'], parallel: ['orchestrator', 'worker', 'reviewer'] }[decision.strategy]
    const agentOf = { worker: host.agents.engineer.agentId, reviewer: host.agents.reviewer.agentId, orchestrator: host.agents.orchestrator.agentId }
    const opKeyOf = { worker: 'n04-budget-engineer', reviewer: 'n04-budget-reviewer', orchestrator: 'nc-budget-orchestrator' }
    // owner decision 2026-12-03: the orchestrator and the workers draw on the task's whole pool (requests and tokens are pooled, budget.cjs); a reviewer
    // makes one call per review by design and keeps its allocation
    const pooled = { requests: root.limits.requests, tokens: root.limits.tokens }
    for (const role of strategyRoles) host.ensureScope(opKeyOf[role], root.budgetId, agentOf[role], role === 'reviewer' ? { requests: a[role].requests, tokens: a[role].tokens } : pooled)
  }

  function summarize(d) {
    if (!d) return null
    return { strategy: d.strategy, executorKind: d.executorKind, policyVersion: d.policyVersion, stage: d.stage, forced: d.forced === true, classifierUsed: Boolean(d.classifier && d.classifier.used), classifierOutcome: d.classifier ? d.classifier.outcome : 'skipped', fallback: d.fallback || null, rationale: d.rationale.slice(0, 5), rejected: d.rejected, budget: { total: d.budget.total, classifierReserve: d.budget.classifierReserve, allocation: d.budget.allocation }, routes: d.routes, taskRevision: d.taskRevision, decidedAt: d.decidedAtRevision, requestDigest: d.requestDigest }
  }

  /** Consistency of the journal's execution effects with the decision: an effect of another strategy's executor is a defect, never silently accepted. */
  function consistent(view, decision) {
    if (!decision) return true
    const kinds = new Set(view.effects.filter((e) => ['agent-session', 'workspace-publish'].includes(e.kind)).map((e) => e.params && e.params.executorKind).filter(Boolean))
    return [...kinds].every((k) => k === decision.executorKind)
  }

  function routingView(view) {
    const attemptId = view.currentAttemptId || (view.attempts[view.attempts.length - 1] || {}).attemptId
    const d = decisionOf(view)
    const refusals = evidenceOf(view, REFUSAL_KIND, attemptId)
    const cls = classificationOf(view, attemptId)
    return { state: d ? 'routed' : refusals.length ? 'refused' : 'unrouted', decision: summarize(d), consistent: consistent(view, d), refusal: !d && refusals.length ? { code: refusals[refusals.length - 1].payload.code, reasons: refusals[refusals.length - 1].payload.reasons } : null, classification: cls ? { outcome: cls.outcome, reason: cls.reason || null, reasonDetail: cls.reasonDetail || null, pathNotes: cls.classification && cls.classification.pathNotes ? cls.classification.pathNotes : [], permitId: cls.permitId || null, model: cls.model || null, usage: cls.usage || null, recommendedStrategy: cls.classification ? cls.classification.recommendedStrategy : null } : null, policyVersion: cfg.version }
  }

  /**
   * Route the task: decide, record, carve scopes. Idempotent. Returns `{ok:true,data:{decision,replayed}}` or `fail(...)`.
   * `host` is the Foundation's trusted facade (parts, viewOf, attemptOf, agents, ensureScope, availability, parallelLimits, faultPoint, ok, fail).
   */
  async function route(host, taskId) {
    const { ok, fail } = host
    stats.routes += 1
    let view = host.viewOf(taskId)
    const attempt = host.attemptOf(view)
    const existing = decisionOf(view)
    if (existing) {
      if (!consistent(view, existing)) return fail('ROUTING_MISMATCH', 'A recorded execution of this task does not belong to its decided strategy.', { decided: existing.strategy })
      try { ensureScopes(host, view, existing) } catch (error) { return fail('BUDGET_INVALID', 'The decided strategy\'s budget scopes could not be allocated: ' + clip(error && error.message, 160)) }
      stats.replays += 1
      return ok({ decision: existing, replayed: true })
    }
    // ── 0. guards ──
    if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
    if (view.state === 'held') return fail('TASK_HELD', 'The task is held: resolve or abandon the hold first. A held task is never routed to escape its hold.', { reason: view.hold && view.hold.reason })
    if (view.state !== 'executing' || !attempt || !attempt.open) return fail('TASK_NOT_ROUTABLE', 'routing needs an executing task with an open attempt, not ' + view.state + '.', { state: view.state })
    if (view.effects.some((e) => ['agent-session', 'workspace-publish', 'workspace-execution'].includes(e.kind))) return fail('TASK_NOT_ROUTABLE', 'The task already started executing without a recorded strategy.', { reason: 'execution-without-decision' })
    if (view.effects.some((e) => e.state === 'held' || e.state === 'intended')) return fail('TASK_NOT_ROUTABLE', 'The task has unresolved operations; they are resolved before routing.', { reason: 'unresolved-operations' })
    const root = rootBudgetOf(view)
    if (!root) return fail('BUDGET_INVALID', 'The task has no parent budget.')
    const prompt = String(view.request && view.request.prompt || '')
    // the configuration pinned to THIS task: read (and, where the composition records it now, written) before anything is decided
    let pinned = null
    try { pinned = typeof options.configFor === 'function' ? options.configFor(host, view) : null } catch (error) { return fail('MODEL_SETTINGS_INVALID', 'The model settings of this task cannot be used: ' + clip(error && error.message, 200)) }
    if (pinned) view = host.viewOf(taskId)
    const reg = pinned ? pinned.registries : registries
    const base = pinned ? pinned.roles : roles
    const policyNow = pinned ? policyOf(base) : classifierPolicy
    const client = pinned ? clientFor(base, policyNow) : staticClient

    // ── 1. Stage A: grounded signals, profile, deterministic policy ──
    let signals
    try { signals = signalsModule.collectSignals({ root: view.workspace.root, prompt }) } catch (error) { return fail('WORKSPACE_INVALID', 'The workspace cannot be assessed: ' + clip(error && error.message, 120)) }
    const profileA = policyModule.profileFromSignals(signals)
    const availability = host.availability(reg)
    const parallelLimits = host.parallelLimits()
    const remainingNow = remainingOf(host, view, root)
    const classifierScopeExists = view.budgets.some((b) => b.ownerAgentId === host.agents.classifier.agentId)
    const shapes = cfg.shapes
    const reserve = classifierScopeExists ? { requests: 0, tokens: 0 } : { requests: shapes.classifier.requests, tokens: shapes.classifier.tokens }
    // resources available to a STRATEGY if a classification is bought (its scope is carved first) or not
    const afterClassifier = { requests: Math.max(0, remainingNow.requests - reserve.requests), tokens: Math.max(0, remainingNow.tokens - reserve.tokens) }
    stats.stageA += 1
    host.faultPoint('router:after-signals')
    const evalA = policyModule.evaluate({ profile: profileA, availability, remaining: remainingNow, confirmed: false, config: cfg, parallelLimits })
    const clar = policyModule.clarity(profileA, cfg)

    let stage = 'A'; let profile = profileA; let confirmed = false
    let classifier = { used: false, outcome: 'skipped', reason: null }
    const fallbacks = []
    let chosenEval = evalA
    let forcedBy = null

    if (force) {
      forcedBy = force; stage = 'forced'
    } else if (clar.clear && evalA.choice === clar.choice) {
      stage = 'A'
    } else {
      // ── 2. Stage B ──
      const ledger = classifierOps(host, view).filter((o) => o.state !== 'cancelled')
      const prior = classificationOf(view, attempt.attemptId)
      const route = classifierRoute(base)
      const cheapest = STRATEGIES.filter((s) => availability[s] && availability[s].available).map((s) => policyModule.fitResources(s, afterClassifier, profileA, cfg)).filter((f) => f.ok)
      const canBuy = client && route && cheapest.length > 0 && availability && (remainingNow.requests >= reserve.requests && remainingNow.tokens >= reserve.tokens) && host.classifierAdmissible(route, policyNow)
      if (prior && prior.outcome === 'valid') {
        classifier = { used: true, outcome: 'valid', reason: 'reused-recorded-classification', permitId: prior.permitId, model: prior.model, usage: prior.usage, classificationDigest: prior.classificationDigest, recommendedStrategy: prior.classification.recommendedStrategy, selfReportedConfidence: prior.classification.selfReportedConfidence, agreement: null }
        profile = policyModule.profileFromClassification(prior.classification, profileA, cfg); confirmed = true; stage = 'B'
      } else if (ledger.length > 0 || prior) {
        // a chargeable classification already happened for this attempt and left no usable answer: NEVER buy a second one
        classifier = { used: true, outcome: prior ? prior.outcome : 'lost', reason: prior ? (prior.reason || 'previous-classification-unusable') : 'classification-result-not-recorded', permitId: prior ? prior.permitId : ledger[0].opId }
        fallbacks.push({ kind: 'classifier', reason: 'a classification was already attempted for this attempt and is not usable; no second call is made' }); stage = 'A-fallback'
      } else if (!canBuy) {
        classifier = { used: false, outcome: 'unavailable', reason: !client ? 'no-classifier-transport' : !route ? 'classifier-route-invalid' : !cheapest.length ? 'no-available-strategy-fits-after-a-classification' : !host.classifierAdmissible(route, policyNow) ? 'classifier-role-not-admissible' : 'budget-insufficient' }
        fallbacks.push({ kind: 'classifier', reason: 'a model-assisted assessment is needed and unavailable: ' + classifier.reason }); stage = 'A-fallback'
      } else {
        // reserve first: the classifier's scope is carved out of the parent BEFORE the call (idempotent opKey)
        if (!classifierScopeExists) { try { host.ensureScope('ns-budget-classifier', root.budgetId, host.agents.classifier.agentId, { requests: shapes.classifier.requests, tokens: shapes.classifier.tokens }) } catch (error) { return fail('BUDGET_INVALID', 'The classifier reservation could not be carved from the parent budget: ' + clip(error && error.message, 160)) } }
        host.faultPoint('router:after-reserve')
        view = host.viewOf(taskId)
        const readme = signalsModule.readmeExcerpt ? signalsModule.readmeExcerpt(view.workspace.root, classifierModule.LIMITS.readmeChars) : ''
        const input = classifierModule.classifierPrompt({ prompt, signals, readme })
        stats.stageB += 1
        const call = await client.call(host, view, host.attemptOf(view), input)
        host.faultPoint('router:after-classifier-call')
        if (!call.ok && call.code === 'OUTCOME_UNCERTAIN') return fail('OUTCOME_UNCERTAIN', call.message, { ...call.details, permitId: call.permitId })
        if (!call.ok && call.code === 'CLASSIFIER_REFUSED') {
          classifier = { used: false, outcome: 'refused', reason: call.details.reason }; fallbacks.push({ kind: 'classifier', reason: 'admission refused the classifier call (' + call.details.reason + '); no provider contact' }); stage = 'A-fallback'
        } else {
          stats.classifierCalls += 1
          let outcome; let reason = null; let reasonDetail = null; let classification = null
          if (!call.ok) { outcome = call.code === 'CLASSIFIER_INVALID' ? 'invalid' : 'unavailable'; reason = call.code === 'CLASSIFIER_INVALID' ? call.details.reason : (call.details && call.details.code) || call.code }
          else { const parsed = classifierModule.parseClassification(call.text); if (parsed.ok) { outcome = 'valid'; classification = parsed.classification } else { outcome = 'invalid'; reason = parsed.reason; reasonDetail = parsed.detail || null } }
          const cview = host.viewOf(taskId)
          // what the call cost, from the N02 projection (the same ledger every other call is charged in): provider-reported tokens when it settled, otherwise the reservation charged in full
          const op = call.permitId ? host.parts().admission.status(INTERNAL, taskId).operations.find((o) => o.opId === call.permitId) : null
          const usage = op ? { state: op.state, chargedRequests: op.charge.requests, chargedTokens: op.charge.tokens, tokensSource: op.charge.tokensKnown ? 'provider-reported' : 'reservation-charged-in-full' } : null
          const payload = { schema: 'nexus.strategy-classification/1', taskId, attemptId: attempt.attemptId, outcome, ...(reason ? { reason } : {}), ...(reasonDetail ? { reasonDetail } : {}), permitId: call.permitId || null, model: call.route ? call.route.provider + '/' + call.route.model : null, usage, policy: { maxOutputTokens: classifierPolicy.maxOutputTokens, timeoutMs: classifierPolicy.timeoutMs, responseFormat: classifierPolicy.responseFormat, reasoningEffort: classifierPolicy.reasoningEffort }, inputChars: input.length, ...(classification ? { classification, classificationDigest: sha256(C.canonicalize(classification)) } : {}) }
          recordObservation(host, cview, host.attemptOf(cview), CLASSIFICATION_KIND, 'ns-classification-' + attempt.attemptId, payload)
          host.faultPoint('router:after-classification')
          classifier = { used: true, outcome, reason, permitId: payload.permitId, model: payload.model, usage: payload.usage, classificationDigest: payload.classificationDigest, recommendedStrategy: classification ? classification.recommendedStrategy : null, selfReportedConfidence: classification ? classification.selfReportedConfidence : null }
          if (classification) { profile = policyModule.profileFromClassification(classification, profileA, cfg); confirmed = true; stage = 'B' }
          else { fallbacks.push({ kind: 'classifier', reason: 'the classification was ' + outcome + (reason ? ' (' + reason + ')' : '') + '; the conservative choice applies' }); stage = 'A-fallback' }
        }
      }
      view = host.viewOf(taskId)
      const remainingAfter = remainingOf(host, view, root)
      chosenEval = policyModule.evaluate({ profile, availability, remaining: remainingAfter, confirmed, config: cfg, parallelLimits })
    }

    view = host.viewOf(taskId)
    const remainingFinal = remainingOf(host, view, root)

    // ── 3. resource admission of the chosen strategy ──
    let choice
    if (forcedBy) {
      const fe = policyModule.evaluate({ profile, availability, remaining: remainingFinal, confirmed: true, config: cfg, parallelLimits })
      chosenEval = fe
      const f = fe.evaluated[forcedBy]
      const hard = [...(f.available ? [] : f.rejectedBecause.filter((r) => r.startsWith('unavailable'))), ...(f.budgetOk ? [] : f.rejectedBecause.filter((r) => r.startsWith('budget')))]
      choice = hard.length ? null : forcedBy
    } else choice = chosenEval.choice
    const ideal = forcedBy ? forcedBy : policyModule.idealChoice({ profile, config: cfg, confirmed, parallelLimits })
    const rejected = Object.fromEntries(STRATEGIES.filter((s) => s !== choice).map((s) => [s, chosenEval.evaluated[s].rejectedBecause.map((r) => clip(r, 240))]))
    if (choice === null) {
      stats.refusals += 1
      const reasons = STRATEGIES.map((s) => s + ': ' + (chosenEval.evaluated[s].rejectedBecause[0] || 'not chosen'))
      const rview = host.viewOf(taskId)
      recordObservation(host, rview, host.attemptOf(rview), REFUSAL_KIND, 'ns-refusal-' + attempt.attemptId + '-' + sha256(reasons.join('|')).slice(0, 12), { schema: 'nexus.strategy-refusal/1', taskId, attemptId: attempt.attemptId, policyVersion: cfg.version, code: 'NO_ADMISSIBLE_STRATEGY', reasons, classifier: { used: classifier.used, outcome: classifier.outcome } })
      return fail('STRATEGY_REFUSED', 'No strategy can safely run this task within the authorized resources and capabilities; nothing was started.', { reasons, classifierCalled: classifier.used, rejected })
    }
    if (ideal && choice !== ideal && !forcedBy) fallbacks.push({ kind: 'strategy', from: ideal, to: choice, reason: (chosenEval.evaluated[ideal] ? chosenEval.evaluated[ideal].rejectedBecause.join('; ') : 'preferred strategy not admissible').slice(0, 400) })
    if (fallbacks.length) stats.fallbacks += 1
    const fallback = fallbacks.length ? fallbacks : null
    const ev = chosenEval.evaluated[choice]
    const rationale = []
    if (forcedBy) rationale.push('FORCED by the trusted composition (evaluation baseline): ' + forcedBy)
    rationale.push(stage === 'A' ? 'Deterministic rule: ' + clar.reason + '; no model call was needed.' : stage === 'B' ? 'Model-assisted structure assessment evaluated by the policy: ' + profile.components.length + ' components, width ' + profile.width + ', coupling ' + profile.coupling + ', difficulty ' + profile.difficulty + ', planning ' + profile.planningNeed + '.' : stage === 'forced' ? 'Hard constraints checked for the forced strategy.' : 'Conservative fallback (Parallel excluded without a confirmed structure): ' + (fallbacks.length ? fallbacks[0].reason : 'no assessment'))
    rationale.push(choice + ' is the cheapest admissible strategy: ~' + ev.estimate.tokens + ' tokens, ~' + ev.estimate.seconds + ' s, cost ' + ev.estimate.cost + ' (' + cfg.exchange.secondsPerKiloToken + ' s per 1,000 tokens' + (ev.quality.level === 'risky' ? ', x' + cfg.riskyMultiplier + ' risky' : '') + ').')
    for (const s of chosenEval.ranking.filter((x) => x !== choice)) rationale.push(s + ' was admissible but costlier (' + chosenEval.evaluated[s].estimate.cost + ').')
    if (choice !== 'parallel' && profile.width >= 2) rationale.push('Parallel was considered (width ' + profile.width + '): ' + clip((chosenEval.evaluated.parallel.rejectedBecause || [])[0] || 'not cheaper', 200))
    for (const f of fallbacks.filter((x) => x.kind === 'strategy')) rationale.push('Fallback from ' + f.from + ': ' + f.reason)

    // ── 4. record the decision, then the scopes ──
    const dview = host.viewOf(taskId)
    const inherited = inheritedPinsOf(dview)
    if (inherited) {
      const problems = pinProblems(choice, inherited.pins, reg)
      if (problems.length) return fail('PINNED_ROUTE_NOT_ELIGIBLE', 'This execution is pinned to the models of its original task, and the configuration no longer allows one of them. Nothing was substituted.', { fromTaskId: inherited.fromTaskId, problems: problems.slice(0, 5) })
    }
    const rolePins = inherited ? inherited.pins : configuredPins(choice, reg, base)
    const selected = Object.fromEntries(Object.keys(routesFor(choice, reg)).map((role) => [role, rolePins[role] ? rolePins[role].provider + '/' + rolePins[role].model : null]))
    const classifierNow = classifierRoute(base)
    const routes = { classifier: classifierNow ? classifierNow.provider + '/' + classifierNow.model : null, selected, available: Object.fromEntries(STRATEGIES.map((s) => [s, { available: availability[s].available, reasons: availability[s].reasons.slice(0, 4).map((r) => clip(r, 160)) }])) }
    const decision = {
      schema: DECISION_SCHEMA, policyVersion: cfg.version, policyConfigDigest: normalized.digest, taskId, attemptId: attempt.attemptId, taskRevision: dview.revision, decidedAtRevision: dview.revision,
      requestDigest: sha256(prompt), strategy: choice, executorKind: EXECUTOR_KIND[choice], stage, ...(forcedBy ? { forced: true } : {}),
      routes, rolePins, ...(inherited ? { rolePinsFrom: inherited.fromTaskId } : {}), budget: { total: { requests: root.limits.requests, tokens: root.limits.tokens }, remainingAtDecision: remainingFinal, classifierReserve: classifierScopeExists || classifier.used || (classifier.outcome === 'refused') ? { requests: shapes.classifier.requests, tokens: shapes.classifier.tokens } : null, allocation: ev.resources.allocation, parallelNodes: ev.resources.nodes, assumptions: { secondsPerKiloToken: cfg.exchange.secondsPerKiloToken, riskyMultiplier: cfg.riskyMultiplier, sizes: cfg.sizes, preferredResources: ev.resources.usesPreferred } },
      signals: { digest: signals.digest, workspace: { files: signals.workspace.files, sourceFiles: signals.workspace.sourceFiles, testFiles: signals.workspace.testFiles, units: signals.workspace.units.length, edges: signals.workspace.edges.length, couplingComponents: signals.workspace.couplingComponents, empty: signals.workspace.empty, truncated: signals.workspace.truncated }, task: { chars: signals.task.chars, items: signals.task.items, cues: signals.task.cues, referencedUnits: signals.task.referencedUnits.slice(0, 12), declaredDeliverables: signals.task.declaredDeliverables.slice(0, 12) }, structure: { source: signals.structure.source, depsKnown: signals.structure.depsKnown, components: signals.structure.components.length } },
      stageA: { clear: clar.clear, clearChoice: clar.choice || null, reason: clar.reason, profile: { components: profileA.components.map((c) => ({ id: c.id, size: c.size, deps: c.deps })), width: profileA.width, coupling: profileA.coupling, difficulty: profileA.difficulty, planningNeed: profileA.planningNeed, size: profileA.size, unknowns: profileA.unknowns }, deterministicChoice: evalA.choice },
      assessment: { source: profile.source, ...(profile.groundedOverrides && profile.groundedOverrides.length ? { groundedOverrides: profile.groundedOverrides } : {}), components: profile.components.map((c) => ({ id: c.id, size: c.size, deps: c.deps })), width: profile.width, depth: profile.depth, coupling: profile.coupling, difficulty: profile.difficulty, planningNeed: profile.planningNeed, size: profile.size, depsKnown: profile.depsKnown },
      classifier: { ...classifier, agreement: classifier.recommendedStrategy ? classifier.recommendedStrategy === choice : null },
      evaluated: Object.fromEntries(STRATEGIES.map((s) => { const e = chosenEval.evaluated[s]; return [s, { admissible: e.admissible, quality: e.quality.level, estimate: e.estimate, ...(e.marginVsSequential !== undefined ? { marginVsSequential: e.marginVsSequential } : {}), ...(s === choice ? {} : { rejectedBecause: e.rejectedBecause.map((r) => clip(r, 240)) }) }] })),
      rejected, rationale: rationale.map((r) => clip(r, 400)), fallback: fallback || null,
    }
    if (JSON.stringify(decision).length > 28000) { decision.evaluated = Object.fromEntries(Object.entries(decision.evaluated).map(([k, v]) => [k, { admissible: v.admissible, quality: v.quality, estimate: v.estimate }])); decision.rejected = {} }
    recordObservation(host, dview, host.attemptOf(dview), DECISION_KIND, 'ns-decision-' + attempt.attemptId, decision)
    stats.decisions += 1
    host.faultPoint('router:after-decision')
    view = host.viewOf(taskId)
    try { ensureScopes(host, view, decision) } catch (error) { return fail('BUDGET_INVALID', 'The decided strategy\'s budget scopes could not be allocated: ' + clip(error && error.message, 160), { decided: choice }) }
    host.faultPoint('router:after-allocation')
    return ok({ decision, replayed: false })
  }

  return Object.freeze({ route, decisionOf, routingView, consistent, summarize, registryProblems, routesFor, classifierRoute, policyVersion: cfg.version, policyConfig: cfg, policyConfigDigest: normalized.digest, forced: force, hasClassifier: Boolean(staticClient), classifierPolicy, stats: () => ({ ...stats, classifier: stats.classifierCalls }), reserveFor: staticClient ? staticClient.reserveFor : null })
}

module.exports = { createStrategyRouter, decisionOf, classificationOf, inheritedPinsOf, ROLE_PIN_KIND, ROLE_PIN_SCHEMA, DECISION_KIND, CLASSIFICATION_KIND, REFUSAL_KIND, DECISION_SCHEMA, EXECUTOR_KIND }

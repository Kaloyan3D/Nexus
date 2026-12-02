'use strict'

/**
 * nexus/admission — Nova (P3/N02) Controller-owned admission and budget engine.
 *
 * It answers, for one operation of one task attempt: authorized? eligible
 * model and tools? capacity left? and, if all yes, issues a durable scoped
 * permit. It owns NO state of its own. Every durable fact is a record in the
 * N01 journal (`task-store.cjs`):
 *   budget scope           `budget_allocated`
 *   reservation + permit   `effect_intent`  kind `model-permit`  (before the call)
 *   start (point of no return)   Controller observation `permit-start`
 *   settlement             `effect_outcome` (disposition + normalized usage)
 * so host ownership, generation fencing, revision CAS, idempotent receipts,
 * replay and corruption handling are N01's, unchanged. Remaining capacity is
 * re-derived from the journal (`budget.project`) on every decision.
 *
 * ATOMICITY. The capacity check and the reservation are one step: the check
 * reads the task at revision R and the reservation is committed with
 * expectedRevision = R. Two workers reserving the same parent budget race on
 * that CAS; the loser gets `stale-revision` and must re-read. The sum of
 * in-flight reservations therefore never exceeds a limit, even across
 * processes (the single writer is the host lock holder).
 *
 * UNCERTAINTY NEVER REFUNDS. A started operation without a settlement is
 * `uncertain/held` and stays charged in full; unknown or inconsistent usage is
 * charged at the reservation upper bound; only an operation that provably never
 * started (no durable `permit-start`) is released.
 *
 * NOT WIRED. Nothing in the running Controller constructs this engine; Nova
 * admission stays disabled until N04. The engine is the policy, plus the
 * minimal trusted-adapter surface (`validate`/`begin`/`settle`/`cancel`) that
 * the future execution boundary must call.
 */

const crypto = require('node:crypto')
const C = require('./contracts.cjs')
const B = require('./budget.cjs')

const { NovaError } = C
const INTERNAL = { kind: 'internal' }
const ADMITTING_STATES = new Set(['executing', 'candidate_frozen', 'verifying', 'reviewing_or_exempt'])
const AGENT_ID = /^[A-Za-z0-9._:-]{1,128}$/
const NAME = /^[A-Za-z0-9._:/@+-]{1,128}$/
const KEY = /^[A-Za-z0-9._:-]{1,100}$/
const OPERATIONS = Object.freeze(['model-call'])
const MAX_TTL_MS = 3600 * 1000

const DECISIONS = Object.freeze([
  'admitted', 'unauthorized', 'model-unavailable', 'capability-denied', 'budget-exhausted', 'budget-unenforceable', 'concurrency-limit',
  'stale-revision', 'stale-attempt', 'task-held', 'task-state-refused', 'unknown-task', 'idempotency-conflict', 'duplicate', 'invalid-request', 'admission-unavailable',
])

function decide(decision, reason, extra) { return Object.freeze({ decision, reason, ...(extra || {}) }) }
const isCount = B.isCount

function mapStoreError(error) {
  const code = error && error.code
  if (code === 'STALE_REVISION') return decide('stale-revision', 'task-revision-changed', { details: error.details })
  if (code === 'STALE_ATTEMPT' || code === 'STALE_ATTEMPT_REVISION' || code === 'UNKNOWN_ATTEMPT') return decide('stale-attempt', String(code).toLowerCase().replace(/_/g, '-'))
  if (code === 'STATE_REFUSES_EFFECT') return decide('task-state-refused', 'state-admits-no-effect')
  if (code === 'IDEMPOTENCY_CONFLICT') return decide('idempotency-conflict', 'key-reused-for-different-request')
  if (code === 'NOT_FOUND') return decide('unknown-task', 'no-such-task')
  if (['TASK_UNHEALTHY', 'NOT_OWNER', 'STALE_GENERATION', 'STORE_CLOSED', 'STORE_CRASHED', 'IO_ERROR', 'USAGE'].includes(code)) return decide('admission-unavailable', 'store-' + String(code).toLowerCase().replace(/_/g, '-'))
  return decide('admission-unavailable', 'internal-' + String(code || 'error').toLowerCase().replace(/_/g, '-'))
}

/**
 * @param {object} options
 * @param {object} options.store N01 task store (opened)
 * @param {{held:()=>boolean, generation:()=>string|null}} options.fence the same fence the store uses
 * @param {object} options.models model eligibility policy (`createModelPolicy`)
 * @param {{roles: Object<string,{operations:string[], tools?:string[]|'*', capabilities?:string[]}>}} options.policy trusted role policy
 * @param {() => number} [options.now] epoch ms
 * @param {number} [options.ttlMs] permit lifetime (default 120 s, max 1 h)
 */
function createAdmission(options) {
  const store = options.store
  const fence = options.fence
  const models = options.models
  const rolePolicy = options.policy && options.policy.roles
  if (!store || !fence || !models || !rolePolicy) throw new NovaError('USAGE', 'admission needs a store, a fence, a model policy and a role policy')
  for (const [role, entry] of Object.entries(rolePolicy)) {
    if (!AGENT_ID.test(role) || !Array.isArray(entry.operations) || !entry.operations.every((op) => OPERATIONS.includes(op))) throw new NovaError('USAGE', 'invalid role policy for ' + role)
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const ttlMs = Math.min(options.ttlMs === undefined ? 120000 : options.ttlMs, MAX_TTL_MS)
  const log = typeof options.log === 'function' ? options.log : () => {}
  // The permit MAC key exists only in this process: a permit cannot be forged
  // by an agent that lacks it, and cannot outlive the host process.
  const macKey = crypto.randomBytes(32)
  const metrics = { admitted: 0, denied: 0, byDecision: Object.create(null), settled: 0, cancelled: 0 }

  const trusted = (principal) => principal && principal.kind === 'internal'
  const view = (taskId) => store.getTask(INTERNAL, taskId)
  const macOf = (permit) => crypto.createHmac('sha256', macKey).update(C.canonicalize(permit)).digest('hex')
  const generation = () => fence.generation()

  function record(result) {
    if (result.decision === 'admitted') metrics.admitted += 1
    else { metrics.denied += 1; metrics.byDecision[result.decision] = (metrics.byDecision[result.decision] || 0) + 1 }
    return result
  }

  function mint(task, opId, params) {
    const body = {
      v: 1, permitId: opId, taskId: task.taskId, taskInstanceId: task.taskInstanceId, attemptId: params.attemptId, agentId: params.agentId, role: params.role,
      operation: params.operation, provider: params.provider, model: params.model, workspaceId: params.workspaceId, budgetId: params.budgetId,
      reserve: params.reserve, maxOutputTokens: params.maxOutputTokens, tools: params.tools, generation: params.generation, issuedAt: params.issuedAt, expiresAt: params.expiresAt, issuedRevision: params.issuedRevision,
    }
    return Object.freeze({ ...body, mac: macOf(body) })
  }

  function validateRequest(req) {
    const bad = (reason) => decide('invalid-request', reason)
    if (!req || typeof req !== 'object') return bad('request-missing')
    if (typeof req.taskId !== 'string' || !C.ID_PATTERNS.task.test(req.taskId)) return bad('task-id-invalid')
    if (typeof req.attemptId !== 'string' || !C.ID_PATTERNS.attempt.test(req.attemptId)) return bad('attempt-id-invalid')
    if (!Number.isSafeInteger(req.expectedRevision) || req.expectedRevision < 1) return bad('expected-revision-invalid')
    if (typeof req.idempotencyKey !== 'string' || !KEY.test(req.idempotencyKey)) return bad('idempotency-key-invalid')
    if (typeof req.principalId !== 'string' || req.principalId === '') return bad('principal-id-missing')
    if (!req.agent || !AGENT_ID.test(String(req.agent.agentId)) || !AGENT_ID.test(String(req.agent.role))) return bad('agent-invalid')
    if (typeof req.budgetId !== 'string' || !C.ID_PATTERNS.budget.test(req.budgetId)) return bad('budget-id-invalid')
    if (!OPERATIONS.includes(req.operation)) return bad('operation-unknown')
    if (!NAME.test(String(req.provider)) || !NAME.test(String(req.model))) return bad('route-invalid')
    if (typeof req.workspaceId !== 'string' || req.workspaceId === '') return bad('workspace-id-missing')
    const e = req.expected
    if (!e || !isCount(e.inputTokensUpperBound) || !isCount(e.maxOutputTokens) || e.maxOutputTokens < 1) return bad('expected-consumption-invalid')
    for (const key of ['tools', 'requiredCapabilities']) if (req[key] !== undefined && !(Array.isArray(req[key]) && req[key].every((x) => typeof x === 'string' && x.length <= 64) && req[key].length <= 64)) return bad(key + '-invalid')
    if (req.attempt !== undefined && !isCount(req.attempt)) return bad('attempt-counter-invalid')
    if (req.logicalOp !== undefined && !KEY.test(String(req.logicalOp))) return bad('logical-op-invalid')
    return null
  }

  function requestDigest(req) {
    return C.digest({ taskId: req.taskId, attemptId: req.attemptId, principalId: req.principalId, agent: req.agent, budgetId: req.budgetId, operation: req.operation, provider: req.provider, model: req.model, workspaceId: req.workspaceId, expected: req.expected, tools: req.tools || [], requiredCapabilities: req.requiredCapabilities || [], logicalOp: req.logicalOp || null, attempt: req.attempt || 0 })
  }

  function find(task, opId) { return task.effects.find((e) => e.opId === opId) || null }

  /** The decision for an operation key that was already admitted (idempotent replay). */
  function replay(task, receipt, req) {
    const effect = find(task, receipt.opId)
    if (!effect || effect.kind !== B.PERMIT_KIND) return decide('idempotency-conflict', 'key-belongs-to-another-operation')
    if (effect.params.requestDigest !== requestDigest(req)) return decide('idempotency-conflict', 'key-reused-for-different-request')
    const state = B.project(task).operations.find((o) => o.opId === effect.opId)
    if (!state || (state.state !== 'reserved' && state.state !== 'running')) return decide('duplicate', 'operation-already-' + (state ? state.state : 'unknown'), { permitId: effect.opId })
    if (effect.params.generation !== generation()) return decide('duplicate', 'permit-generation-superseded', { permitId: effect.opId })
    if (state.state === 'running') return decide('duplicate', 'operation-already-running', { permitId: effect.opId })
    return decide('admitted', 'replayed', { permit: mint(task, effect.opId, effect.params), replayed: true })
  }

  /**
   * Admit one operation. Never throws for a policy outcome and never has an
   * external effect: a refusal leaves the journal untouched.
   */
  function admit(principal, req) {
    try { return record(admitUnchecked(principal, req)) } catch (error) { return record(mapStoreError(error)) }
  }

  function admitUnchecked(principal, req) {
    if (!trusted(principal)) return decide('unauthorized', 'principal-not-trusted')
    const invalid = validateRequest(req)
    if (invalid) return invalid
    const task = view(req.taskId)
    if (task.health !== 'ok') return decide('admission-unavailable', 'task-journal-' + task.health)
    const receipt = store.receiptFor(INTERNAL, req.taskId, 'permit:' + req.idempotencyKey)
    if (receipt) return replay(task, receipt, req)
    // Host ownership and generation: the store enforces them on write; check up
    // front so a denied request never reaches a half-valid state.
    if (!store.health().writable || !fence.held() || !generation()) return decide('admission-unavailable', 'host-not-owner')
    if (req.principalId !== task.principalId) return decide('unauthorized', 'principal-not-task-owner')
    if (req.workspaceId !== task.workspace.id) return decide('unauthorized', 'workspace-mismatch')
    if (task.currentAttemptId !== req.attemptId) return decide('stale-attempt', 'not-the-current-attempt')
    const attempt = task.attempts.find((a) => a.attemptId === req.attemptId)
    if (!attempt || !attempt.open) return decide('stale-attempt', 'attempt-closed')
    if (task.state === 'held') return decide('task-held', task.hold ? task.hold.reason.split(':')[0] : 'held')
    if (!ADMITTING_STATES.has(task.state)) return decide('task-state-refused', 'state-' + task.state)
    if (req.expectedRevision !== task.revision) return decide('stale-revision', 'task-revision-changed', { details: { expected: req.expectedRevision, actual: task.revision } })

    const role = rolePolicy[req.agent.role]
    if (!role) return decide('capability-denied', 'role-unknown')
    if (!role.operations.includes(req.operation)) return decide('capability-denied', 'operation-not-permitted-for-role')
    const tools = req.tools || []
    if (role.tools !== '*' && tools.some((tool) => !(role.tools || []).includes(tool))) return decide('capability-denied', 'tool-not-permitted-for-role')
    const required = new Set([...(req.requiredCapabilities || []), ...(tools.length ? ['tool-calling'] : [])])
    for (const capability of required) if (role.capabilities && !role.capabilities.includes(capability)) return decide('capability-denied', 'capability-not-permitted-for-role:' + capability)
    const eligibility = models.check({ provider: req.provider, model: req.model, role: req.agent.role, requiredCapabilities: [...required], maxOutputTokens: req.expected.maxOutputTokens, inputTokensUpperBound: req.expected.inputTokensUpperBound })
    if (!eligibility.ok) return decide(eligibility.decision, eligibility.reason)
    const entry = eligibility.entry

    const state = B.project(task)
    if (state.problems.length) return decide('admission-unavailable', 'budget-state-inconsistent', { details: state.problems.slice(0, 5) })
    const scope = state.budgets[req.budgetId]
    if (!scope) return decide('budget-exhausted', 'budget-unknown')
    if (scope.ownerAgentId !== req.agent.agentId) return decide('unauthorized', 'budget-not-owned-by-agent')

    const reserve = {
      requests: 1,
      tokens: req.expected.inputTokensUpperBound + req.expected.maxOutputTokens,
      costMicros: entry.pricing ? Math.ceil((req.expected.inputTokensUpperBound * entry.pricing.inputMicrosPerMTok + req.expected.maxOutputTokens * entry.pricing.outputMicrosPerMTok) / 1e6) : null,
      // D5: the upper bound in every physical token class (any input token may be uncached, read from cache or written to it)
      uncachedInputTokens: req.expected.inputTokensUpperBound, cachedInputTokens: req.expected.inputTokensUpperBound, cacheWriteTokens: req.expected.inputTokensUpperBound, outputTokens: req.expected.maxOutputTokens,
    }
    if (scope.limits.costMicros !== null && reserve.costMicros === null) return decide('budget-unenforceable', 'monetary-bound-unavailable', { details: { provider: entry.provider, model: entry.model, billing: entry.billing } })
    for (const dim of B.CARVED) {
      const remaining = scope.remaining[dim]
      if (remaining === null || remaining === undefined) continue
      if (dim === 'costMicros' && reserve.costMicros === null) continue
      if (reserve[dim] > remaining) return decide('budget-exhausted', dim + '-exhausted', { details: { dim, requested: reserve[dim], remaining } })
    }
    const attemptNo = req.attempt || 0
    // D5: every pooled class limit on the way to the root must hold the request's upper bound (the task's class limits are one pool)
    for (const ancestor of B.chain(state, req.budgetId)) {
      for (const dim of B.POOLED) {
        const remaining = ancestor.remaining[dim]
        if (remaining !== undefined && remaining !== null && reserve[dim] > remaining) return decide('budget-exhausted', dim + '-exhausted', { details: { dim, budgetId: ancestor.budgetId, requested: reserve[dim], remaining } })
      }
    }
    for (const ancestor of B.chain(state, req.budgetId)) {
      if (ancestor.limits.concurrent !== null && ancestor.remaining.concurrent < 1) return decide('concurrency-limit', 'concurrent-limit-reached', { details: { budgetId: ancestor.budgetId, limit: ancestor.limits.concurrent } })
      if (attemptNo > 0 && ancestor.limits.retries !== null && ancestor.remaining.retries < 1) return decide('budget-exhausted', 'retries-exhausted', { details: { budgetId: ancestor.budgetId } })
    }

    const issuedAt = now()
    const params = {
      v: 1, requestDigest: requestDigest(req), attemptId: req.attemptId, budgetId: req.budgetId, agentId: req.agent.agentId, role: req.agent.role, operation: req.operation,
      provider: entry.provider, model: entry.model, workspaceId: req.workspaceId, tools, reserve, maxOutputTokens: req.expected.maxOutputTokens,
      maxTotalTokens: entry.limits.contextTokens, logicalOp: req.logicalOp || null, attempt: attemptNo, generation: generation(), issuedAt, expiresAt: issuedAt + ttlMs, issuedRevision: task.revision,
      billing: entry.billing, usageReporting: entry.usageReporting, pricingReliable: entry.pricing !== null,
    }
    const reservation = store.beginEffect(INTERNAL, {
      taskId: req.taskId, expectedRevision: task.revision, attemptId: req.attemptId, expectedAttemptRevision: attempt.revision,
      kind: B.PERMIT_KIND, params, replay: { policy: 'never' }, opKey: 'permit:' + req.idempotencyKey,
    })
    log({ event: 'nova-admitted', taskId: req.taskId, permitId: reservation.opId })
    return decide('admitted', 'reserved', { permit: mint(task, reservation.opId, params), receipt: reservation })
  }

  // ── budget allocation (Controller act) ─────────────────────────────────────
  function allocate(principal, input) {
    try {
      if (!trusted(principal)) return decide('unauthorized', 'principal-not-trusted')
      if (!input || typeof input.taskId !== 'string' || !C.ID_PATTERNS.task.test(input.taskId) || !KEY.test(String(input.opKey))) return decide('invalid-request', 'allocation-invalid')
      const task = view(input.taskId)
      if (task.health !== 'ok') return decide('admission-unavailable', 'task-journal-' + task.health)
      let limits
      try { limits = B.validateLimits(input.limits) } catch (error) { return decide('invalid-request', 'limits-invalid') }
      if (input.expectedRevision !== task.revision) {
        const known = store.receiptFor(INTERNAL, input.taskId, input.opKey)
        if (!known) return decide('stale-revision', 'task-revision-changed')
      }
      const parentId = input.parentBudgetId === undefined ? null : input.parentBudgetId
      if (parentId !== null) {
        const state = B.project(task)
        // D5 token classes are pooled, not carved: a child draws on its ancestors' class limits at request time (B.POOLED)
        if (state.problems.length) return decide('admission-unavailable', 'budget-state-inconsistent')
        const parent = state.budgets[parentId]
        if (!parent) return decide('budget-exhausted', 'parent-budget-unknown')
        for (const dim of B.CARVED) {
          if (parent.remaining[dim] === null || parent.remaining[dim] === undefined) continue
          if (limits[dim] === null || limits[dim] === undefined || limits[dim] > parent.remaining[dim]) return decide('budget-exhausted', 'parent-' + dim + '-insufficient', { details: { dim, requested: limits[dim], remaining: parent.remaining[dim] } })
        }
      }
      const receipt = store.allocateBudget(INTERNAL, { taskId: input.taskId, expectedRevision: input.expectedRevision, opKey: input.opKey, parentBudgetId: parentId, ownerAgentId: input.ownerAgentId, limits, label: input.label })
      return decide('admitted', receipt.replayed ? 'replayed' : 'allocated', { budgetId: receipt.budgetId, receipt })
    } catch (error) {
      if (error && (error.code === 'BUDGET_INVALID' || error.code === 'BUDGET_EXCEEDS_PARENT')) return decide('budget-exhausted', 'allocation-exceeds-parent')
      return mapStoreError(error)
    }
  }

  // ── trusted execution adapter surface ──────────────────────────────────────
  function macOk(permit) {
    if (!permit || typeof permit !== 'object' || typeof permit.mac !== 'string') return false
    const { mac, ...body } = permit
    let expected
    try { expected = macOf(body) } catch { return false }
    const a = Buffer.from(expected, 'hex'); const b = Buffer.from(mac, 'hex')
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  /**
   * Validate a permit against the context the executor is about to act in.
   * @returns {{ok:true, effect, task, state}|{ok:false, code:string}}
   */
  function validate(permit, ctx = {}) {
    const fail = (code, field) => ({ ok: false, code, ...(field ? { field } : {}) })
    if (!macOk(permit)) return fail('permit-forged')
    if (permit.generation !== generation() || !fence.held()) return fail('permit-stale-generation')
    for (const field of ['taskId', 'attemptId', 'agentId', 'role', 'operation', 'provider', 'model', 'workspaceId', 'budgetId']) {
      if (ctx[field] !== undefined && ctx[field] !== permit[field]) return fail('permit-binding-mismatch', field)
    }
    let task
    try { task = view(permit.taskId) } catch { return fail('permit-unknown-task') }
    if (task.health !== 'ok') return fail('journal-' + task.health)
    if (task.taskInstanceId !== permit.taskInstanceId) return fail('permit-binding-mismatch', 'taskInstanceId')
    const effect = find(task, permit.permitId)
    if (!effect || effect.kind !== B.PERMIT_KIND) return fail('permit-unknown')
    const p = effect.params
    for (const field of ['agentId', 'role', 'operation', 'provider', 'model', 'workspaceId', 'budgetId', 'attemptId', 'generation']) if (p[field] !== permit[field]) return fail('permit-binding-mismatch', field)
    if (now() >= permit.expiresAt) return fail('permit-expired')
    if (task.state === 'held') return fail('task-held')
    if (task.currentAttemptId !== permit.attemptId || !task.attempts.find((a) => a.attemptId === permit.attemptId && a.open)) return fail('permit-attempt-stale')
    const op = B.project(task).operations.find((o) => o.opId === permit.permitId)
    if (!op) return fail('permit-unknown')
    if (op.state !== 'reserved') return fail(op.state === 'running' ? 'permit-spent' : 'permit-' + op.state)
    return { ok: true, effect, task, state: op.state }
  }

  /**
   * Called by the trusted adapter immediately BEFORE it contacts the provider.
   * Records the durable point of no return. A permit starts at most once; if
   * the adapter dies after this record, the operation is uncertain, never
   * released and never retried automatically.
   */
  function begin(principal, permit, ctx = {}) {
    if (!trusted(principal)) return { ok: false, code: 'principal-not-trusted' }
    try {
      const checked = validate(permit, ctx)
      if (!checked.ok) return checked
      store.recordObservation(INTERNAL, { taskId: permit.taskId, attemptId: permit.attemptId, kind: B.START_KIND, operationId: permit.permitId, verdict: 'pass', payload: { provider: permit.provider, model: permit.model, agentId: permit.agentId }, opKey: 'start:' + permit.permitId })
      return { ok: true, maxOutputTokens: permit.maxOutputTokens }
    } catch (error) {
      const d = mapStoreError(error)
      return { ok: false, code: d.reason }
    }
  }

  function permitContext(permit) {
    if (!macOk(permit)) return { error: 'permit-forged' }
    if (permit.generation !== generation() || !fence.held()) return { error: 'permit-stale-generation' }
    let task
    try { task = view(permit.taskId) } catch { return { error: 'permit-unknown-task' } }
    const effect = find(task, permit.permitId)
    if (!effect || effect.kind !== B.PERMIT_KIND) return { error: 'permit-unknown' }
    for (const field of ['agentId', 'model', 'provider', 'budgetId', 'attemptId']) if (effect.params[field] !== permit[field]) return { error: 'permit-binding-mismatch' }
    return { task, effect }
  }

  /**
   * Settle a started operation. `outcome` is what the executor observed:
   * `completed`, `provider-error` or `interrupted`. Usage is normalized and
   * classified; anything not provider-reported and self-consistent is charged
   * at the reservation upper bound.
   */
  function settle(principal, permit, report) {
    if (!trusted(principal)) return { ok: false, code: 'principal-not-trusted' }
    try {
      const ctx = permitContext(permit)
      if (ctx.error) return { ok: false, code: ctx.error }
      const op = B.project(ctx.task).operations.find((o) => o.opId === permit.permitId)
      if (op && op.state === 'reserved') return { ok: false, code: 'permit-not-started' }
      const outcome = report && report.outcome
      if (!['completed', 'provider-error', 'interrupted'].includes(outcome)) return { ok: false, code: 'outcome-invalid' }
      const usage = B.normalizeUsage(report.usage, { maxTotalTokens: ctx.effect.params.maxTotalTokens === null ? undefined : ctx.effect.params.maxTotalTokens })
      const issues = [...usage.issues]
      let disposition = outcome === 'completed' ? (usage.tokens.source === 'provider' ? 'settled-trusted' : 'settled-incomplete') : outcome
      if (outcome === 'completed' && report.reportedModel !== undefined && report.reportedModel !== permit.model) { issues.push('model-identity-mismatch'); disposition = 'settled-incomplete'; usage.tokens = { input: null, output: null, total: null, source: 'unknown' }; usage.cost = { micros: null, source: 'unknown' } }
      if (outcome === 'completed' && usage.tokens.source === 'provider' && ctx.effect.params.usageReporting === 'none') issues.push('usage-reported-by-model-declared-none')
      const result = {
        disposition, usage: { tokens: usage.tokens, cost: usage.cost }, issues,
        providerRequestId: typeof report.providerRequestId === 'string' ? report.providerRequestId.slice(0, 128) : null,
        reportedModel: typeof report.reportedModel === 'string' ? report.reportedModel.slice(0, 128) : null,
        error: outcome === 'provider-error' && report.error ? String(report.error).slice(0, 200) : null,
      }
      const receipt = store.settleEffect(INTERNAL, {
        taskId: permit.taskId, attemptId: permit.attemptId, opId: permit.permitId, opKey: 'settle:' + permit.permitId,
        outcome: outcome === 'completed' ? 'succeeded' : 'failed', result,
      })
      metrics.settled += 1
      return { ok: true, disposition, issues, receipt }
    } catch (error) {
      if (error && error.code === 'EFFECT_CONFLICT') return { ok: false, code: 'settlement-conflict' }
      return { ok: false, code: mapStoreError(error).reason }
    }
  }

  /** The adapter could not tell whether the provider acted (e.g. a connection died after sending): hold, never refund. */
  function settleUncertain(principal, permit, reason) {
    if (!trusted(principal)) return { ok: false, code: 'principal-not-trusted' }
    try {
      const ctx = permitContext(permit)
      if (ctx.error) return { ok: false, code: ctx.error }
      const receipt = store.settleEffect(INTERNAL, { taskId: permit.taskId, attemptId: permit.attemptId, opId: permit.permitId, opKey: 'settle:' + permit.permitId, outcome: 'uncertain', result: { disposition: 'interrupted' }, reason: String(reason || 'outcome-unknown').slice(0, 200) })
      return { ok: true, receipt }
    } catch (error) { return { ok: false, code: mapStoreError(error).reason } }
  }

  /** Release a reservation whose operation provably never started. */
  function cancel(principal, permit, reason) {
    if (!trusted(principal)) return { ok: false, code: 'principal-not-trusted' }
    try {
      const ctx = permitContext(permit)
      if (ctx.error) return { ok: false, code: ctx.error }
      const op = B.project(ctx.task).operations.find((o) => o.opId === permit.permitId)
      if (!op || op.state !== 'reserved') return { ok: false, code: 'permit-not-cancellable:' + (op ? op.state : 'unknown') }
      const receipt = store.settleEffect(INTERNAL, { taskId: permit.taskId, attemptId: permit.attemptId, opId: permit.permitId, opKey: 'settle:' + permit.permitId, outcome: 'failed', result: { disposition: 'cancelled-before-execution', reason: String(reason || 'cancelled').slice(0, 120) } })
      metrics.cancelled += 1
      return { ok: true, receipt }
    } catch (error) { return { ok: false, code: mapStoreError(error).reason } }
  }

  /** Cancel every reservation of an attempt that never started (call before closing the attempt). */
  function releaseUnstarted(principal, taskId, attemptId) {
    if (!trusted(principal)) return { ok: false, code: 'principal-not-trusted', released: [] }
    const task = view(taskId)
    const released = []
    for (const op of B.project(task).operations) {
      const effect = find(task, op.opId)
      if (op.state !== 'reserved' || effect.attemptId !== attemptId) continue
      const permit = mint(task, op.opId, effect.params)
      const result = cancel(principal, permit, 'attempt-closing')
      if (result.ok) released.push(op.opId)
    }
    return { ok: true, released }
  }

  /**
   * Restart recovery for permits. Classifies by durable evidence only:
   *   no `permit-start` record  -> provably never started -> released;
   *   started, no settlement    -> may have run -> uncertain/held, stays charged.
   * Never re-dispatches. Runs the store's torn-tail repair first, then hands
   * every other intent to the store's own recovery.
   */
  function recover(principal) {
    if (!trusted(principal)) throw new NovaError('UNAUTHORIZED', 'only the trusted Controller recovers')
    const report = { store: null, released: [], heldUncertain: [] }
    const first = store.recover(INTERNAL, { effects: false })
    for (const row of store.list(INTERNAL)) {
      if (row.health !== 'ok' || C.TERMINAL.includes(row.state)) continue
      const task = view(row.taskId)
      for (const op of B.project(task).operations) {
        const effect = find(task, op.opId)
        if (effect.state !== 'intended') continue
        const attemptOpen = task.attempts.find((a) => a.attemptId === effect.attemptId && a.open)
        if (!attemptOpen) continue
        if (op.state === 'reserved') {
          store.settleEffect(INTERNAL, { taskId: row.taskId, attemptId: effect.attemptId, opId: op.opId, opKey: 'settle:' + op.opId, outcome: 'failed', result: { disposition: 'cancelled-before-execution', reason: 'recovered-never-started' } })
          report.released.push(op.opId)
        } else if (op.state === 'running') {
          store.settleEffect(INTERNAL, { taskId: row.taskId, attemptId: effect.attemptId, opId: op.opId, opKey: 'settle:' + op.opId, outcome: 'uncertain', result: { disposition: 'interrupted' }, reason: 'recovered-after-start' })
          report.heldUncertain.push(op.opId)
        }
      }
    }
    report.store = { first, second: store.recover(INTERNAL) }
    return report
  }

  /** Remaining-capacity projection and structural audit for one task. */
  function status(principal, taskId) {
    if (!trusted(principal)) throw new NovaError('UNAUTHORIZED', 'only the trusted Controller reads budget state')
    const task = view(taskId)
    const state = B.project(task)
    return { budgets: state.budgets, operations: state.operations, problems: state.problems }
  }

  return Object.freeze({ admit, allocate, validate, begin, settle, settleUncertain, cancel, releaseUnstarted, recover, status, metrics: () => ({ ...metrics, byDecision: { ...metrics.byDecision } }), DECISIONS })
}

module.exports = { createAdmission, DECISIONS, ADMITTING_STATES, OPERATIONS }

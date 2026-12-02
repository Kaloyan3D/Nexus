'use strict'

/**
 * nexus/nova-simple — the Nova worker-session adapter (post-P3, roadmap P4/S02).
 *
 * A Nova worker is an ordinary DSH agent on the Nova preset (`aih-nova-worker`), coordinated by the Nova Foundation. This module is the
 * smallest adapter between the two, shared by Simple, Complex and Parallel. It adds NO agent loop, NO tool execution, NO session store,
 * NO task store and NO budget ledger:
 *
 *   agent loop / tools / sessions / context ... DSH (unchanged)
 *   model, reasoning effort, output cap ....... the Nova Controller's role target, bound to the session here; config/Nova-WorkerPlane.cjs
 *                                               applies it and this adapter admits and re-checks it. No Engineering profile is involved.
 *   task identity, journal, evidence .......... N01 (the session is bound to ONE nv_ task + attempt)
 *   admission, budgets, permits ............... N02 (one reservation per MODEL REQUEST, every retry too)
 *   candidate, verification, review ........... N03 (the Foundation captures the workspace; the agent
 *                                               cannot approve its own candidate)
 *   completion ................................ N04 policy (the agent cannot complete a task)
 *
 * WHERE IT RUNS. In the one host process that already hosts the DSH agent loop,
 * the Nexus Controller core and the Foundation. It is attached to DSH's own
 * agent events through trusted Cordis listeners (no second Controller, nothing
 * relocated):
 *   `agent/request`        (outermost) after the route is finalized and BEFORE the provider is
 *                          contacted: N02 admit + begin for the exact route. A refusal throws, so the
 *                          request is never sent. The loop re-fires this event for every retry, so
 *                          every retry is admitted (and counted as an attempt) separately.
 *   `agent/request-error`  the request failed: a definite provider answer settles `provider-error`;
 *                          anything ambiguous settles `uncertain/held` and is NEVER retried.
 *   `session/event`        `assistant/message` carries the provider-reported usage: the permit settles
 *                          from it. `turn/end` closes anything left open as uncertain.
 *
 * Fail closed everywhere: a bound session whose task is not executing, is held, is cancelling, whose
 * host lost the lock or whose fence/generation moved, makes no further model request.
 */

const Brief = require('./nova-conversation-brief.cjs')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const B = require('./budget.cjs')
const C = require('./contracts.cjs')

const INTERNAL = { kind: 'internal' }
/** The agent preset every Nova worker session is created on (config/Nova-WorkerPlane.cjs). It belongs to Nova alone. */
const NOVA_WORKER_PRESET = 'aih-nova-worker'
const TARGET_EVENT = 'nova/worker-target'
const STRATEGY_ID = 'nexus.nova-simple'
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/
// Failure codes that mean the provider answered definitively without consuming a request. Anything else
// (timeouts, resets, aborts, unknown) is ambiguous: the request may have been processed.
// endings that say the provider processed the request: what the reply is worth is a separate question
const COMPLETED_INFERENCE = new Set(['stop', 'max-tokens', 'tool-calls'])
const isToolCallChunk = (chunk) => Boolean(chunk) && (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call') || (chunk.type === 'block-end' && Boolean(chunk.block) && chunk.block.type === 'tool-call'))
const DEFINITE_FAILURES = new Set(['RATE_LIMITED', 'AUTH', 'AUTHENTICATION', 'INVALID_REQUEST', 'BAD_REQUEST', 'CONTEXT_OVERFLOW', 'MODEL_NOT_FOUND', 'QUOTA_EXCEEDED'])

/**
 * Map a DSH `turn/end` reason kind to what the Foundation needs: did the agent STOP (confirmed), and how.
 * Only a recognised kind proves a stop; anything else is 'unknown' (outcome unconfirmed -> held).
 * Real kinds observed on the pinned DSH 0.2.2 loop include 'completed' (the turn finished its work).
 */
function classifyTurnEnd(kind) {
  const k = String(kind || '').toLowerCase()
  if (k === 'completed' || k === 'end' || k === 'done') return 'end'
  if (['aborted', 'cancelled', 'canceled', 'interrupted'].includes(k)) return 'aborted'
  if (['error', 'failed', 'blocked', 'refused', 'rejected'].includes(k)) return 'error'
  return 'unknown'
}

// The tool surface of a bound Nova session. DEFAULT DENY: only these tools may run, and every path they
// touch must stay inside the task workspace (never the Controller's data root, never VCS or Nexus state).
// Shell, terminal, web, MCP, sub-agent, workflow, scheduling and run-code tools are refused: a shell cannot be
// confined by inspecting its arguments, so it stays unavailable until a verified sandbox is attested.
const FILE_TOOLS = new Set(['read', 'write', 'edit', 'str_replace_editor', 'read_image', 'grep', 'glob', 'working_directory', 'todo_write'])
// Glob-valued arguments are paths in disguise: they must be relative and must not climb out of the workspace.
const GLOB_KEYS = { glob: ['pattern'], grep: ['include'] }
const PATH_KEYS = ['file_path', 'path', 'paths', 'cd', 'directory', 'dir', 'cwd', 'root', 'workdir']
const DENIED_SEGMENTS = new Set(['.git', '.ai-harness', '.ssh', '.gnupg'])

function realpathLoose(p) {
  let current = path.resolve(p)
  const tail = []
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...tail.reverse()) } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      tail.push(path.basename(current)); current = parent
    }
  }
}
const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

/** null when the call is allowed, else a stable refusal reason. Pure over (binding, tool, args). */
// NX-08: DSH's own job tools, scoped by DSH to the calling agent's jobs; available only with the confined shell and jobs enabled
const JOB_TOOLS = new Set(['job_list', 'job_output', 'job_kill'])
function toolVerdict(binding, name, args, protectedRoots = [], shellEnabled = false, jobsEnabled = false) {
  const isShell = String(name) === 'bash'
  if (JOB_TOOLS.has(String(name))) {
    if (!(shellEnabled && jobsEnabled)) return 'tool-not-available-in-nova-simple:' + String(name)
    let a = args; if (typeof a === 'string') { try { a = JSON.parse(a) } catch { return 'tool-arguments-unreadable' } }
    if (a !== undefined && a !== null && (typeof a !== 'object' || Array.isArray(a))) return 'tool-arguments-unreadable'
    if (a && PATH_KEYS.some((k) => a[k] !== undefined)) return 'tool-path-argument-invalid:job'
    return null
  }
  // recall reads only the calling session's own log, through Continuum; it exists only for bindings made with it
  if (String(name) === 'recall' && binding && binding.recall === true) return null
  if (!FILE_TOOLS.has(String(name)) && !(isShell && shellEnabled)) return 'tool-not-available-in-nova-simple:' + String(name)
  let parsed = args
  if (typeof args === 'string') { try { parsed = JSON.parse(args) } catch { return 'tool-arguments-unreadable' } }
  if (parsed === undefined || parsed === null) parsed = {}
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return 'tool-arguments-unreadable'
  const targets = []
  for (const key of PATH_KEYS) {
    const value = parsed[key]
    if (value === undefined) continue
    if (typeof value === 'string') targets.push(value)
    else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) targets.push(...value)
    else return 'tool-path-argument-invalid:' + key
  }
  if (isShell) {
    // The OS confinement (nova-shell) is the boundary; these checks only refuse the calls that would route AROUND it.
    if (parsed.sandbox_permissions !== undefined || parsed.justification !== undefined) return 'shell-escalation-denied'
    if (parsed.run_in_background === true && !jobsEnabled) return 'shell-background-denied'
    if (parsed.timeoutMs !== undefined && !(Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0 && parsed.timeoutMs <= 600000)) return 'shell-timeout-out-of-range'
    if (typeof parsed.command !== 'string' || parsed.command === '') return 'shell-command-invalid'
  }
  for (const key of GLOB_KEYS[String(name)] || []) {
    const g = parsed[key]
    if (g === undefined) continue
    if (typeof g !== 'string') return 'tool-glob-argument-invalid:' + key
    if (path.isAbsolute(g) || g.startsWith('~') || g.split(/[\\/]/).includes('..')) return 'path-outside-task-workspace'
  }
  const root = binding.workspaceRoot
  for (const target of targets) {
    let resolved
    try { resolved = realpathLoose(path.isAbsolute(target) ? target : path.join(root, target)) } catch { return 'tool-path-unresolvable' }
    if (!inside(resolved, root)) return 'path-outside-task-workspace'
    for (const protectedRoot of protectedRoots) if (inside(resolved, protectedRoot) || inside(protectedRoot, resolved)) return 'path-is-controller-state'
    if (path.relative(root, resolved).split(path.sep).some((segment) => DENIED_SEGMENTS.has(segment))) return 'path-is-protected-workspace-state'
  }
  return null
}

/** The target fields of a role route, as recorded with a worker session's durable intent. */
const sessionRoute = (route) => ({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}), ...(route.maxOutputTokens ? { maxOutputTokens: route.maxOutputTokens } : {}) })

class NovaSimpleError extends Error {
  constructor(code, message, details) { super(code + ': ' + message); this.name = 'NovaSimpleError'; this.code = code; this.details = details }
}

/**
 * @param {object} options
 * @param {object} options.foundation the Nova Foundation service (`ensure()`, `parts()`)
 * @param {object} options.route { provider, model, reasoningEffort?, maxOutputTokens? } the N02-eligible worker target used when `bindSession` names none
 * @param {number} [options.perRequestInputTokens] N02 reservation upper bound for one request's input
 * @param {number} [options.perRequestOutputTokens] N02 reservation / output cap for one request
 */
function createNovaSimple(options) {
  const { foundation } = options
  const log = typeof options.log === 'function' ? options.log : () => {}
  const inputBound = options.perRequestInputTokens || 12000
  const outputBound = options.perRequestOutputTokens || 4096
  const protectedRoots = (options.protectedRoots || []).map((r) => { try { return fs.realpathSync(r) } catch { return path.resolve(r) } })
  // Roots under which a trusted strategy (Nova Parallel) may allocate ISOLATED worker workspaces. Empty by default: without it no
  // session can be bound anywhere but the task workspace, so Nova Simple/Complex behavior is exactly what it was.
  const isolatedRootsConfigured = (options.isolatedRoots || []).map((r) => path.resolve(r))
  // resolved at use: the strategy creates the root lazily, and a symlinked parent (macOS /var -> /private/var) must not make a real child look foreign
  const resolveRoot = (r) => { try { return fs.realpathSync(r) } catch { return r } }
  const currentIsolatedRoots = () => isolatedRootsConfigured.map(resolveRoot)
  let attachedCount = 0
  const shell = options.shell || null
  // NX-08: background jobs (DSH's job controller) only with the OS-confined shell; bounded by the task's live process groups
  const jobs = options.jobs && options.jobs.enabled === true && shell ? { maxProcesses: Number.isSafeInteger(options.jobs.maxProcesses) && options.jobs.maxProcesses > 0 && options.jobs.maxProcesses <= 16 ? options.jobs.maxProcesses : 4 } : null
  const taskKeys = new Map()   // sessionId -> the shell's task key (kept after unbinding, for the confirmation of the end)
  const keyOfBinding = (b) => (b ? b.tempKey || b.taskId : null)
  const continuum = options.continuum || null
  const shellOps = new Map()    // `${sessionId}:${callId}` -> { opId, taskId, attemptId, sessionId }
  const bindings = new Map()    // sessionId -> binding
  const byTask = new Map()      // taskId -> Set<sessionId> (one for Simple/Complex; one per worker identity for Parallel)
  const open = new Map()        // `${sessionId}:${turn}:${step}` or `${sessionId}:compaction:<id>` -> { permit, attempt }
  const measuredPrompt = new Map()  // sessionId -> provider-measured input + output of its last answered step (sizes a compaction's reservation)
  const attempts = new Map()    // `${sessionId}:${turn}:${step}` -> count
  const metrics = { compactionsAdmitted: 0, compactionSummariesRejected: 0, requestsAdmitted: 0, requestsRefused: 0, settled: 0, uncertain: 0, retriesRefused: 0, turnEnds: 0, toolsAllowed: 0, toolsRefused: 0, auxiliaryRefused: 0, shellCommands: 0, shellSettled: 0, shellUncertain: 0 }

  const ready = () => { const r = foundation.ensure(); if (!r.ok) throw new NovaSimpleError('HOST_NOT_READY', 'the Nova Foundation is not ready: ' + (r.message || r.code)); return r.data }
  const taskView = (parts, taskId) => parts.store.getTask(INTERNAL, taskId)

  /**
   * Bind one DSH session to ONE authoritative Nova task + attempt. A session
   * cannot be re-bound to another task, a task cannot own a second live session
   * in the same attempt, and the session must run in the task's own workspace.
   */
  function bindSession(input) {
    const parts = ready()
    if (!input || !SESSION_ID.test(String(input.sessionId))) throw new NovaSimpleError('SESSION_INVALID', 'a valid DSH session id is required')
    const view = taskView(parts, input.taskId)
    if (view.mode !== 'nova-foundation') throw new NovaSimpleError('NOT_A_NOVA_TASK', 'the task is not a Nova task')
    if (view.state !== 'executing' || view.health !== 'ok' || view.hold) throw new NovaSimpleError('TASK_NOT_EXECUTING', 'the task is ' + view.state + (view.hold ? ' (held)' : ''))
    const attempt = view.attempts.find((a) => a.attemptId === view.currentAttemptId)
    if (!attempt || !attempt.open) throw new NovaSimpleError('STALE_ATTEMPT', 'the task has no open attempt')
    const existing = bindings.get(input.sessionId)
    if (existing) {
      if (existing.taskId === input.taskId && existing.attemptId === attempt.attemptId) return existing
      throw new NovaSimpleError('SESSION_BOUND_ELSEWHERE', 'the session is already bound to another task or attempt')
    }
    const live = [...(byTask.get(input.taskId) || [])].map((id) => bindings.get(id)).filter((b) => b && b.attemptId === attempt.attemptId)
    const isolated = input.isolated !== undefined
    let root = view.workspace.root
    if (!isolated) {
      if (live.length) throw new NovaSimpleError('TASK_HAS_SESSION', 'the attempt already has a live session')
      if (input.workspaceRoot !== undefined && fs.realpathSync(input.workspaceRoot) !== view.workspace.root) throw new NovaSimpleError('WORKSPACE_MISMATCH', 'the session does not run in the task workspace')
    } else {
      // ISOLATED WORKER WORKSPACE (Nova Parallel): a directory the Controller allocated under a trusted isolated root. It must be a real
      // directory strictly inside such a root, unrelated to the task workspace and to every protected root, and one worker identity has at
      // most one live session. The N02 binding (workspaceId, budget scope, route) is still the task's: only the files the tools may touch differ.
      const isolatedRoots = currentIsolatedRoots()
      if (!isolatedRoots.length) throw new NovaSimpleError('ISOLATION_NOT_CONFIGURED', 'this adapter has no isolated workspace roots')
      if (live.some((b) => !b.isolated)) throw new NovaSimpleError('TASK_HAS_SESSION', 'the attempt already has a session in the task workspace')
      if (live.some((b) => b.agentId === input.agentId)) throw new NovaSimpleError('AGENT_HAS_SESSION', 'the worker already has a live session')
      let real
      try { const st = fs.lstatSync(input.isolated.root); if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('not a real directory'); real = fs.realpathSync(input.isolated.root) } catch { throw new NovaSimpleError('ISOLATION_INVALID', 'the isolated workspace is not a real directory') }
      if (!isolatedRoots.some((r) => real !== r && inside(real, r))) throw new NovaSimpleError('ISOLATION_INVALID', 'the isolated workspace is not under a trusted isolated root')
      if (inside(real, view.workspace.root) || inside(view.workspace.root, real)) throw new NovaSimpleError('ISOLATION_INVALID', 'the isolated workspace overlaps the task workspace')
      if (protectedRoots.some((p) => inside(real, p) || inside(p, real))) throw new NovaSimpleError('ISOLATION_INVALID', 'the isolated workspace overlaps Controller state')
      if (live.some((b) => inside(real, b.workspaceRoot) || inside(b.workspaceRoot, real))) throw new NovaSimpleError('ISOLATION_INVALID', 'the isolated workspace overlaps another worker\'s workspace')
      root = real
    }
    const budget = view.budgets.find((b) => b.ownerAgentId === input.agentId)
    if (!budget) throw new NovaSimpleError('NO_BUDGET', 'the agent has no budget scope on this task')
    const route = input.route || options.route
    const binding = Object.freeze({ sessionId: input.sessionId, taskId: input.taskId, attemptId: attempt.attemptId, workspaceId: view.workspace.id, workspaceRoot: root, principalId: view.principalId, agentId: input.agentId, budgetId: budget.budgetId, provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort || null, maxOutputTokens: route.maxOutputTokens || null, isolated, tempKey: isolated ? input.sessionId : input.taskId, recall: Boolean(continuum) })
    // Nexus Continuum (only when the installation enables it) serves exactly the sessions bound here, each in its own workspace
    if (continuum) continuum.bind({ sessionId: binding.sessionId, taskId: binding.taskId, attemptId: binding.attemptId, agentId: binding.agentId, workspaceRoot: root })
    bindings.set(input.sessionId, binding); taskKeys.set(input.sessionId, keyOfBinding(binding)); endings.delete(input.sessionId)
    if (!byTask.has(input.taskId)) byTask.set(input.taskId, new Set())
    byTask.get(input.taskId).add(input.sessionId)
    return binding
  }
  function unbindSession(sessionId) {
    const b = bindings.get(sessionId)
    if (!b) return
    bindings.delete(sessionId); measuredPrompt.delete(sessionId)
    if (continuum) continuum.unbind(sessionId)
    const set = byTask.get(b.taskId); if (set) { set.delete(sessionId); if (set.size === 0) byTask.delete(b.taskId) }
    for (const key of [...open.keys()]) if (key.startsWith(sessionId + ':')) open.delete(key)
  }
  const isBound = (sessionId) => bindings.has(sessionId)
  const bindingOf = (sessionId) => bindings.get(sessionId) || null
  /** THE authoritative request target of a bound worker session: what the Nova worker plane applies and every request is checked against. */
  const targetOf = (sessionId) => { const b = bindings.get(sessionId); return b ? Object.freeze({ provider: b.provider, model: b.model, reasoningEffort: b.reasoningEffort, maxOutputTokens: b.maxOutputTokens }) : null }

  const keyOf = (sessionId, turn, step) => sessionId + ':' + turn + ':' + step

  const refuseRequest = (code, message, details) => { metrics.requestsRefused += 1; metrics.lastRefusal = { code, message: String(message).slice(0, 200), at: new Date().toISOString() }; throw new NovaSimpleError(code, message, { providerContacted: false, ...(details || {}) }) }

  /** The task must still be the one that bound the session, and executing, and the request must use the admitted provider and model. */
  const briefReserves = new Map()
  /** Upper bound (2 bytes per token, as the reviewer's admission) of the conversation brief the task's worker received; 0 without one. */
  function briefReserve(view) {
    const brief = view && view.request && view.request.context
    if (!brief) return 0
    if (!briefReserves.has(brief.digest)) briefReserves.set(brief.digest, Math.ceil(Buffer.byteLength(Brief.composeTaskText(view.request)) / 2) + 64)
    return briefReserves.get(brief.digest)
  }
  function requestableView(parts, binding, request) {
    const view = taskView(parts, binding.taskId)
    if (view.health !== 'ok') refuseRequest('TASK_UNHEALTHY', 'the task journal is ' + view.health)
    if (view.currentAttemptId !== binding.attemptId) refuseRequest('STALE_ATTEMPT', 'the session belongs to a closed attempt')
    if (view.state !== 'executing') refuseRequest('TASK_NOT_EXECUTING', 'the task is ' + view.state)
    if (view.hold) refuseRequest('TASK_HELD', 'the task is held: ' + view.hold.reason)
    if (request.provider !== binding.provider || request.model !== binding.model) refuseRequest('ROUTE_NOT_AUTHORIZED', 'the request route is not the route admitted for this agent', { route: request.provider + '/' + request.model })
    return view
  }

  /** N02 admission and start of one model call. Throws (request never sent) unless both succeed. */
  function admitCall(parts, binding, view, call) {
    const decision = parts.admission.admit(INTERNAL, {
      taskId: binding.taskId, attemptId: binding.attemptId, expectedRevision: view.revision,
      idempotencyKey: call.idempotencyKey, logicalOp: call.logicalOp, attempt: call.attempt,
      principalId: binding.principalId, agent: { agentId: binding.agentId, role: 'engineer' }, budgetId: binding.budgetId, operation: 'model-call',
      provider: binding.provider, model: binding.model, workspaceId: binding.workspaceId, expected: call.expected,
    })
    if (decision.decision !== 'admitted') refuseRequest('ADMISSION_REFUSED', 'N02 refused the model request: ' + decision.decision + ':' + decision.reason, { decision: decision.decision, reason: decision.reason })
    const started = parts.admission.begin(INTERNAL, decision.permit, { taskId: binding.taskId, agentId: binding.agentId })
    if (!started.ok) { parts.admission.cancel(INTERNAL, decision.permit, 'begin-refused:' + started.code); refuseRequest('PERMIT_START_REFUSED', 'the permit could not be started: ' + started.code) }
    return decision.permit
  }
  const digest = (text, chars) => crypto.createHash('sha256').update(text).digest('hex').slice(0, chars)

  /**
   * One model request, one N02 admission. Called with the FINAL route of the
   * request (after the Nova worker plane applied the authorized route and
   * effort). Throws (request never sent) unless admitted AND started.
   */
  function admitRequest(request) {
    const binding = bindings.get(request.sessionId)
    if (!binding) return null
    const parts = ready()
    const view = requestableView(parts, binding, request)
    if (binding.reasoningEffort && request.reasoningEffort !== binding.reasoningEffort) refuseRequest('ROUTE_NOT_AUTHORIZED', 'the request reasoning effort is not the effort authorized for this agent', { reasoningEffort: String(request.reasoningEffort || 'provider-default') })
    const key = keyOf(request.sessionId, request.turn, request.step)
    if (open.has(key)) refuseRequest('REQUEST_ALREADY_OPEN', 'a request for this step is still unsettled')
    const attemptNo = attempts.get(key) || 0
    const permit = admitCall(parts, binding, view, {
      idempotencyKey: 'ns-' + digest(binding.sessionId + ':' + request.turn + ':' + request.step + ':' + attemptNo, 40),
      logicalOp: 'ns-step-' + digest(binding.sessionId + ':' + request.turn + ':' + request.step, 24), attempt: attemptNo,
      // a task that carries a conversation brief reserves its size on every request too (the brief is in the worker's context): admission accounts for it
      expected: { inputTokensUpperBound: inputBound + briefReserve(view), maxOutputTokens: Math.min(outputBound, request.maxOutputTokens || outputBound) },
    })
    attempts.set(key, attemptNo + 1); open.set(key, { permit, attempt: attemptNo })
    metrics.requestsAdmitted += 1
    return { permitId: permit.permitId, attempt: attemptNo }
  }

  /**
   * DSH's compaction summary is a model call of its own: it is admitted and settled like a step, against the same budget. Its prompt is the
   * conversation it summarizes, so the reservation is sized from what the provider measured for the session's last step, or from the
   * request's own size where that is larger. DSH chooses its effort and output cap; the route must still be the admitted one.
   */
  function admitCompaction(request) {
    const binding = bindings.get(request.sessionId)
    if (!binding) refuseRequest('SESSION_NOT_BOUND', 'a compaction request of a session Nova does not hold')
    const parts = ready()
    const view = requestableView(parts, binding, request)
    const estimate = Math.ceil(Buffer.byteLength(JSON.stringify([request.system || '', request.messages || [], request.tools || []])) / 4)
    const id = crypto.randomUUID()
    const permit = admitCall(parts, binding, view, {
      idempotencyKey: 'nc-' + digest(binding.sessionId + ':' + id, 40), logicalOp: 'ns-compact-' + digest(binding.sessionId + ':' + id, 24), attempt: 0,
      expected: { inputTokensUpperBound: Math.max(estimate, measuredPrompt.get(request.sessionId) || 0) + 2048, maxOutputTokens: request.maxTokens || binding.maxOutputTokens || outputBound },
    })
    const key = request.sessionId + ':compaction:' + id
    open.set(key, { permit, attempt: 0 })
    metrics.compactionsAdmitted += 1
    return { key, permit }
  }

  /** One line per model request of a worker session: the provider's own token classes (null: not reported), never zeros for unknown. */
  function recordUsage(binding, entry) {
    const t = entry.reported ? entry.reported.tokens : null
    // what Continuum added since the previous step (estimated): the step's own provider-reported usage already includes it
    const added = continuum && entry.kind === 'step' ? continuum.takeOverhead(binding.sessionId) : null
    log({ event: 'nova-request-usage', kind: entry.kind, taskId: binding.taskId, agentId: binding.agentId, session: binding.sessionId.slice(-8), turn: entry.turn === undefined ? null : entry.turn, step: entry.step === undefined ? null : entry.step,
      provider: binding.provider, model: entry.model || binding.model, finish: entry.finish, budgeted: entry.budgeted, usage: t ? { ...t.detail, output: t.output } : null, ...(entry.summaryRejected ? { summaryRejected: entry.summaryRejected } : {}),
      ...(added ? { continuum: { recallRelated: added.recalls > 0, recalls: added.recalls, estimatedAddedTokens: { record: added.recordTokens, recovered: added.recoveredTokens, recallReplies: added.recallTokens } } } : {}) })
  }

  /**
   * A compaction or other auxiliary request as it streams: the compaction is admitted before anything is sent and settled by how the stream
   * ends; an end that does not say whether the provider processed it settles uncertain (held), as for a step.
   *
   * Four separate questions about a compaction reply:
   *   - was the inference completed? Any of the provider's own endings (stop, max-tokens, tool-calls) says it was;
   *   - its usage: a completed inference is settled and charged, whatever it contains;
   *   - is it a valid summary? A reply that attempts a tool call is NOT (DSH would otherwise keep only its text as the whole history it
   *     replaces). DSH is handed a definite failure instead, so the history stays as it was;
   *   - tools: nothing in a compaction reply is ever executed (DSH's summarizer runs no tool, and the reply is refused anyway).
   */
  function metered(binding, request, next) {
    const compaction = request.purpose === 'compaction'
    return (async function* auxiliary() {
      const admitted = compaction ? admitCompaction(request) : null
      let usage = null; let finish = null; let sent = false; let toolCall = false; let rejected = null
      try {
        for await (const chunk of await next()) {
          sent = true
          if (chunk && chunk.type === 'usage') usage = chunk.usage
          if (isToolCallChunk(chunk)) toolCall = true
          if (chunk && chunk.type === 'finish') {
            finish = chunk.reason
            if (compaction && finish && COMPLETED_INFERENCE.has(finish.kind) && (toolCall || finish.kind === 'tool-calls')) {
              rejected = 'tool-call'
              yield { ...chunk, reason: { kind: 'error', failure: { message: 'Nexus: the compaction reply attempted a tool call; it is not accepted as a summary and no tool is run', code: 'NEXUS_INVALID_SUMMARY' } } }
              continue
            }
          }
          yield chunk
        }
      } finally {
        const reported = B.usageFromDsh(usage)
        const kind = finish ? finish.kind : 'none'
        if (admitted && open.delete(admitted.key)) {
          const parts = ready()
          const code = String(finish && finish.failure && finish.failure.code || '').toUpperCase()
          if (rejected) { metrics.compactionSummariesRejected += 1; log({ event: 'nova-compaction-summary-rejected', taskId: binding.taskId, reason: rejected, providerFinish: kind }) }
          if (COMPLETED_INFERENCE.has(kind)) { parts.admission.settle(INTERNAL, admitted.permit, { outcome: 'completed', usage: reported }); metrics.settled += 1 } else if (kind === 'error' && DEFINITE_FAILURES.has(code)) { parts.admission.settle(INTERNAL, admitted.permit, { outcome: 'provider-error', error: code }); metrics.settled += 1 } else { parts.admission.settleUncertain(INTERNAL, admitted.permit, 'compaction-ended-without-result:' + (code || kind)); metrics.uncertain += 1 }
        }
        if (sent || admitted) recordUsage(binding, { kind: compaction ? 'compaction' : 'auxiliary:' + String(request.purpose).slice(0, 40), reported, finish: kind, budgeted: compaction, ...(rejected ? { summaryRejected: rejected } : {}) })
      }
    })()
  }

  /** The assistant message of a step carries the provider's usage. */
  function settleMessage(event) {
    const entry = open.get(keyOf(event.sessionId, event.turn, event.step))
    if (!entry) return { ok: false, code: 'no-open-request' }
    const parts = ready()
    // every input class the provider processed: DSH's inputTokens alone leaves cache reads and writes out
    const usage = B.usageFromDsh(event.usage)
    if (usage) measuredPrompt.set(event.sessionId, usage.tokens.input + usage.tokens.output)
    const settled = event.interrupted && !usage
      ? parts.admission.settleUncertain(INTERNAL, entry.permit, 'interrupted-without-usage')
      : parts.admission.settle(INTERNAL, entry.permit, { outcome: 'completed', usage, reportedModel: event.model })
    open.delete(keyOf(event.sessionId, event.turn, event.step))
    if (event.interrupted && !usage) metrics.uncertain += 1; else metrics.settled += 1
    const binding = bindings.get(event.sessionId)
    if (binding) recordUsage(binding, { kind: 'step', turn: event.turn, step: event.step, model: event.model, reported: usage, finish: event.interrupted ? 'interrupted' : 'message', budgeted: true })
    return settled
  }

  /**
   * `agent/request-error`. Returns 'stop' (the loop must not retry) or 'defer'
   * (the retry plugin may decide; the next request is admitted again). Ambiguous
   * failures settle uncertain/held and are NEVER retried.
   */
  function requestFailed(event) {
    const key = keyOf(event.sessionId, event.turn, event.step)
    const entry = open.get(key)
    if (!entry) return 'defer'
    const parts = ready()
    const code = String(event.failure && event.failure.code || 'UNKNOWN').toUpperCase()
    // sanitized diagnostic (no long opaque tokens, bounded): never the request, never headers
    metrics.lastFailure = { code, message: String(event.failure && event.failure.message || '').replace(/sk-[A-Za-z0-9]{12,}|[A-Za-z0-9]{40,}/g, '<redacted>').slice(0, 200), at: new Date().toISOString() }
    open.delete(key)
    const failed = bindings.get(event.sessionId)
    if (failed) recordUsage(failed, { kind: 'step', turn: event.turn, step: event.step, reported: undefined, finish: 'error:' + code.slice(0, 40), budgeted: true })
    if (DEFINITE_FAILURES.has(code)) {
      parts.admission.settle(INTERNAL, entry.permit, { outcome: 'provider-error', error: code })
      metrics.settled += 1
      return 'defer'
    }
    parts.admission.settleUncertain(INTERNAL, entry.permit, 'ambiguous-request-failure:' + code)
    metrics.uncertain += 1; metrics.retriesRefused += 1
    return 'stop'
  }

  /**
   * NX-08: end every process group of the session's task key (its background jobs and their descendants) and CONFIRM it. Skipped while
   * another bound session still uses the same key. Returns { confirmed, killed, survivors }.
   */
  async function endProcesses(sessionId) {
    const key = taskKeys.get(sessionId); if (!shell || !key || typeof shell.killTask !== 'function') return { confirmed: true, killed: 0, survivors: [] }
    if ([...bindings.values()].some((b) => b.sessionId !== sessionId && keyOfBinding(b) === key)) return { confirmed: true, killed: 0, survivors: [], shared: true }
    const r = await shell.killTask(key)
    metrics.processGroupsEnded = (metrics.processGroupsEnded || 0) + r.killed
    if (!r.confirmed) { metrics.processGroupsUnconfirmed = (metrics.processGroupsUnconfirmed || 0) + r.survivors.length; log({ event: 'nova-processes-not-confirmed-ended', sessionId, survivors: r.survivors.length }) }
    return r
  }
  /** Live process groups of the session's task key (0 when no shell): nothing is captured while it is above 0. */
  const liveJobs = (sessionId) => { const key = taskKeys.get(sessionId); return shell && key && typeof shell.processesOf === 'function' ? shell.processesOf(key).length : 0 }
  /** Anything still open when the turn ends had no recorded response: uncertain, charged, held. Then its processes are ended (awaitable). */
  const endings = new Map()   // sessionId -> the in-flight (or finished) end of its processes, shared by every caller of this turn end
  function turnEnded(sessionId) {
    if (!endings.has(sessionId)) endings.set(sessionId, endProcesses(sessionId))
    const ending = endings.get(sessionId)
    metrics.turnEnds += 1
    const parts = ready()
    for (const [opKey, op] of [...shellOps.entries()]) {
      // only THIS session's unsettled commands: with concurrent workers in one task, another worker's turn end must not touch them
      if (op.sessionId === sessionId) { shellOps.delete(opKey); try { parts.store.settleEffect(INTERNAL, { taskId: op.taskId, attemptId: op.attemptId, opId: op.opId, opKey: 'ns-shell-out-' + op.opId, outcome: 'uncertain', reason: 'turn-ended-with-command-unsettled' }); metrics.shellUncertain += 1 } catch { /* held on restart */ } }
    }
    for (const [key, entry] of [...open.entries()]) {
      if (!key.startsWith(sessionId + ':')) continue
      parts.admission.settleUncertain(INTERNAL, entry.permit, 'turn-ended-without-response'); open.delete(key); metrics.uncertain += 1
    }
    return ending
  }

  function assertTransportTarget(target, request) {
    // EXACT, absent values included: a target without an effort must leave without one. Otherwise DSH would fill in the provider route's own
    // default (its `reasoning:` setting) and the Controller would not have chosen what is sent. The same holds for the output cap.
    const effort = request.reasoningEffort === undefined ? null : request.reasoningEffort
    const withinCap = !target.maxOutputTokens || request.maxTokens <= target.maxOutputTokens
    if (request.provider === target.provider && request.model === target.model && effort === (target.reasoningEffort || null) && withinCap) return
    metrics.requestsRefused += 1
    metrics.lastRefusal = { code: 'ROUTE_NOT_AUTHORIZED', message: 'the outgoing request is not the authorized target', at: new Date().toISOString() }
    throw new NovaSimpleError('ROUTE_NOT_AUTHORIZED', 'the outgoing request (' + request.provider + '/' + request.model + ', effort ' + String(effort) + ', output cap ' + String(request.maxTokens) + ') is not the target the Nova Controller authorized; nothing was sent', { providerContacted: false })
  }

  function assertAuxiliaryRoute(target, request) {
    if (request.provider === target.provider && request.model === target.model) return
    metrics.auxiliaryRefused += 1
    metrics.lastRefusal = { code: 'ROUTE_NOT_AUTHORIZED', message: 'an auxiliary request named another route', at: new Date().toISOString() }
    log({ event: 'nova-auxiliary-route-refused', sessionId: request.sessionId, purpose: String(request.purpose).slice(0, 40), route: String(request.provider + '/' + request.model).slice(0, 120) })
    throw new NovaSimpleError('ROUTE_NOT_AUTHORIZED', 'the auxiliary ' + String(request.purpose).slice(0, 40) + ' request (' + request.provider + '/' + request.model + ') does not use the provider and model the Nova Controller authorized for this session; nothing was sent', { providerContacted: false })
  }

  /** N01: a shell command is an external effect. Durable intent BEFORE dispatch; it is never replayed. */
  function beginShell(binding, exec, args) {
    const parts = ready()
    const view = taskView(parts, binding.taskId)
    if (view.currentAttemptId !== binding.attemptId || view.state !== 'executing' || view.hold) throw Object.assign(new Error('task not executing'), { code: 'TASK_NOT_EXECUTING' })
    const parsed = typeof args === 'string' ? JSON.parse(args) : (args || {})
    const attempt = view.attempts.find((a) => a.attemptId === binding.attemptId)
    const receipt = parts.store.beginEffect(INTERNAL, { taskId: binding.taskId, expectedRevision: view.revision, attemptId: binding.attemptId, expectedAttemptRevision: attempt.revision, opKey: 'ns-shell-' + crypto.createHash('sha256').update(binding.sessionId + ':' + exec.callId).digest('hex').slice(0, 40), kind: 'shell-command', params: { callId: String(exec.callId), agentId: binding.agentId, commandDigest: crypto.createHash('sha256').update(String(parsed.command)).digest('hex'), commandChars: String(parsed.command).length, workdir: parsed.workdir ? String(parsed.workdir).slice(0, 200) : null, confinement: 'nova-seatbelt-v1' }, replay: { policy: 'never' } })
    shellOps.set(binding.sessionId + ':' + String(exec.callId), { opId: receipt.opId, taskId: binding.taskId, attemptId: binding.attemptId, sessionId: binding.sessionId })
    metrics.shellCommands += 1
  }
  /**
   * The command's result is known. In the Nova preset DSH's bash tool is foreground-only: its executor kills a command that
   * outlives its timeout and returns after the process ended, which its structured result says (never its output text);
   * that operation FAILED. Where a job controller serves the session, DSH instead PROMOTES such a command to a background
   * job: the Controller ends it itself (the job registry's `kill`, then `wait`) and records FAILED only when the job is
   * confirmed settled. Anything unconfirmed (kill not observed, abort/cancel, unknown termination) is UNCERTAIN (held).
   */
  async function settleShell(exec, result, ctx, sessionId) {
    const op = shellOps.get(sessionId + ':' + String(exec.callId))
    if (!op) return
    shellOps.delete(sessionId + ':' + String(exec.callId))
    const parts = ready()
    const text = JSON.stringify((result && result.content) || '').slice(0, 4000)
    const promoted = /moved to background job ([A-Za-z0-9_-]+)\]/.exec(text)
    let outcome = 'succeeded'; let reason
    let detail = { isError: Boolean(result && result.isError), outputDigest: crypto.createHash('sha256').update(text).digest('hex'), outputChars: text.length }
    if (promoted) {
      let confirmed = false
      try {
        const jobs = ctx.get('jobs')
        jobs.kill(promoted[1], sessionId, 'nova-simple: command exceeded its timeout')
        const view = await jobs.wait(promoted[1], 8000, sessionId)
        confirmed = Boolean(view && ['killed', 'completed', 'failed'].includes(view.status))
      } catch { confirmed = false }
      detail = { ...detail, timedOut: true, terminatedByController: confirmed }
      if (confirmed) outcome = 'failed'; else { outcome = 'uncertain'; reason = 'command-outlived-timeout-termination-unconfirmed' }
    } else if (result && result.value && result.value.kind === 'foreground' && result.value.timedOut === true) {
      outcome = 'failed'; detail = { ...detail, timedOut: true, terminatedBy: 'shell-executor' }
    } else if (result && result.isError && /aborted|cancel|stopped|killed|signal/i.test(text)) { outcome = 'uncertain'; reason = 'shell-command-termination-unconfirmed' }
    parts.store.settleEffect(INTERNAL, { taskId: op.taskId, attemptId: op.attemptId, opId: op.opId, opKey: 'ns-shell-out-' + op.opId, outcome, ...(reason ? { reason } : {}), result: detail })
    if (outcome === 'uncertain') metrics.shellUncertain += 1; else metrics.shellSettled += 1
  }

  /**
   * Attach to the DSH agent events (trusted Cordis listeners). Sessions that are
   * not bound are passed through untouched, so ordinary Engineering sessions are
   * unaffected whether or not Nova is enabled.
   */
  function attach(ctx) {
    if (continuum && typeof options.createUserMessage !== 'function') throw new NovaSimpleError('CONTINUUM_UNAVAILABLE', 'Nexus Continuum needs DSH’s createUserMessage')
    const disposers = []
    disposers.push(ctx.on('agent/request', async (payload, next) => {
      const sessionId = payload && payload.agent && payload.agent.session && payload.agent.session.id
      if (!sessionId || !isBound(sessionId)) return next()
      const proposed = await next()                       // the preset's request boundary has applied the Controller's target by now
      admitRequest({ sessionId, turn: payload.turn, step: payload.step, provider: proposed.provider, model: proposed.model, reasoningEffort: proposed.reasoningEffort, maxOutputTokens: proposed.maxOutputTokens })
      return proposed
    }, { prepend: true }))
    // The worker plane (a preset scope) asks for the authorized target of a session; only the adapter that bound it answers.
    disposers.push(ctx.on(TARGET_EVENT, (sessionId, next) => targetOf(sessionId) || next(), { global: true, prepend: true }))
    // LAST CHECK, at the transport: what is about to leave for a provider must be the authorized target. A task request must match it exactly.
    // DSH's own auxiliary calls of the session (session title, compaction: they carry a `purpose`) run no task step. DSH chooses their effort
    // and output cap, but they may use ONLY the authorized provider and model, so neither a plugin's configured summarization/title route nor
    // the host's default model can substitute another one. A compaction is admitted and budgeted; every auxiliary request is recorded.
    disposers.push(ctx.on('llm/stream', (request, next) => {
      const sessionId = request && typeof request.sessionId === 'string' ? request.sessionId : null
      const target = sessionId ? targetOf(sessionId) : null
      if (target && request.purpose) { assertAuxiliaryRoute(target, request); return metered(bindings.get(sessionId), request, next) }
      if (target) assertTransportTarget(target, request)
      return next()
    }, { global: true, prepend: true }))
    disposers.push(ctx.on('agent/request-error', async (payload, next) => {
      const sessionId = payload && payload.agent && payload.agent.session && payload.agent.session.id
      if (!sessionId || !isBound(sessionId)) return next()
      const verdict = requestFailed({ sessionId, turn: payload.turn, step: payload.step, failure: payload.failure })
      return verdict === 'stop' ? { kind: 'stop' } : next()
    }, { prepend: true }))
    // The worker's tool surface: default deny, files confined to the task workspace (see toolVerdict).
    let shellActive = false
    if (shell && shell.available() && typeof ctx.get === 'function') {
      let sandbox = null
      try { sandbox = ctx.get('sandbox') } catch { sandbox = null }
      const uninstall = shell.install(sandbox, (sessionId) => bindings.get(sessionId))
      if (uninstall) { disposers.push(uninstall); shellActive = true }
    }
    const shellReady = () => shellActive
    disposers.push(ctx.on('tools/pre-execute', (exec, next) => {
      const sessionId = exec && exec.agent && exec.agent.session && exec.agent.session.id
      const binding = sessionId ? bindings.get(sessionId) : null
      if (!binding) return next()
      const args = exec.args !== undefined ? exec.args : exec.arguments
      let reason = toolVerdict(binding, exec.name, args, protectedRoots, shellReady(), Boolean(jobs))
      if (reason === null && jobs && exec.name === 'bash') {
        let a = args; if (typeof a === 'string') { try { a = JSON.parse(a) } catch { a = {} } }
        if (a && a.run_in_background === true && shell.processesOf(keyOfBinding(binding)).length >= jobs.maxProcesses) reason = 'shell-background-limit:' + jobs.maxProcesses
      }
      // Continuum's edit guard applies only to calls Nova's own gate already allows
      if (reason === null && continuum) reason = continuum.editVerdict(exec.agent.session, exec.name, args)
      if (reason === null && exec.name === 'bash') {
        // `danger-full-access` makes DSH skip confinement altogether: a bound session must never run in that mode.
        let mode = null
        try { mode = ctx.get('sandboxPolicy').resolve({ session: exec.agent.session }).mode } catch { mode = null }
        if (mode === null || mode === 'danger-full-access') reason = 'shell-requires-confined-session-mode'
        else {
          try { beginShell(binding, exec, args) } catch (error) { reason = 'shell-intent-not-recorded:' + String(error && error.code || 'error') }
        }
      }
      if (reason !== null) { metrics.toolsRefused += 1; return { kind: 'deny', reason: 'Nova Simple: ' + reason, info: { novaSimple: reason } } }
      metrics.toolsAllowed += 1
      return next()
    }, { prepend: true }))
    disposers.push(ctx.on('tools/post-execute', async (exec, result, next) => {
      const sessionId = exec && exec.agent && exec.agent.session && exec.agent.session.id
      if (exec && exec.name === 'bash' && sessionId && bindings.has(sessionId)) {
        try { await settleShell(exec, result, ctx, sessionId) } catch (error) { log({ event: 'nova-shell-settle-failed', error: String(error && error.message || error) }) }
      }
      return next()
    }, { prepend: true }))
    if (continuum) disposers.push(continuum.attach(ctx, { createUserMessage: options.createUserMessage }))
    attachedCount += 1
    disposers.push(ctx.on('session/event', (session, event) => {
      if (!session || !isBound(session.id) || !event) return
      const data = event.data || {}
      // A session left bound after an unconfirmed outcome can still emit events after this host closed (or lost the store): that must never throw into the loop.
      try {
      if (event.type === 'assistant/message') settleMessage({ sessionId: session.id, turn: data.turn, step: data.step, usage: data.usage, interrupted: data.interrupted === true, model: data.message && data.message.source && data.message.source.model })
      else if (event.type === 'turn/end') turnEnded(session.id)
      } catch (error) { log({ event: 'nova-session-event-failed', type: event.type, error: String(error && error.code || error && error.message || error).slice(0, 120) }) }
    }))
    return () => { for (const d of disposers) { try { d() } catch { /* already disposed */ } } attachedCount = Math.max(0, attachedCount - 1) }
  }

  return Object.freeze({ id: STRATEGY_ID, liveJobs, jobsEnabled: () => Boolean(jobs), bindSession, unbindSession, isBound, bindingOf, targetOf, defaultRoute: () => options.route || null, liveSessions: (taskId) => [...(byTask.get(taskId) || [])].map((id) => bindings.get(id)).filter(Boolean), admitRequest, settleMessage, requestFailed, turnEnded, attach, toolBoundaryActive: () => attachedCount > 0, isolationAvailable: () => isolatedRootsConfigured.length > 0, shellAvailable: () => Boolean(shell && shell.available()), openRequests: () => open.size, metrics: () => ({ ...metrics }) })
}

module.exports = { createNovaSimple, classifyTurnEnd, toolVerdict, NovaSimpleError, STRATEGY_ID, DEFINITE_FAILURES, NOVA_WORKER_PRESET, TARGET_EVENT, sessionRoute }

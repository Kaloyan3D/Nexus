'use strict'

/**
 * nexus/nova-parallel — Nova Parallel: ONE orchestrator, SEVERAL concurrent workers, ONE integration owner (roadmap P6).
 *
 * Nova Parallel reuses everything Nova Complex and Nova Simple already proved and adds only the coordination of many workers:
 *   orchestrator .... the Complex orchestrator client (nova-orchestrator): a Controller-side planner, N02-admitted, event-driven,
 *                     no tools. Two decision points per run: PLAN (an explicit task DAG) and ASSESS (one look at the integrated
 *                     result, before anything touches the task workspace).
 *   workers ......... the existing EMv2 Muse session, one per DAG node, each bound by the Nova Simple adapter to ITS OWN isolated
 *                     directory copy (worktrees.cjs): stable identity `worker-<node>`, its own N02 budget scope carved from the
 *                     worker pool, the route of its registry role, and a durable per-node execution history in the N01 journal
 *                     (intent -> outcome, node result, integration record). Not a second agent engine.
 *   integration ..... ONE owner (integration.cjs): workers produce change sets, the Controller imports them into an in-memory
 *                     integrated tree, all-or-nothing per change set, with conflict detection. A conflict is never overwritten:
 *                     the conflicting node is re-run ONCE from the current integrated tree (its own budget), or the run stops.
 *   publish ......... only the accepted integrated tree is written to the task workspace, after proving the workspace is still
 *                     exactly the baseline the run started from. N03 then captures and verifies THAT candidate; no worker's
 *                     success, and no orchestrator "ready", is a completion.
 *
 * SCHEDULING (parallel-dag.cjs, pure): a node runs when every dependency is INTEGRATED; ready nodes go in (depth, id) order up to
 * `maxConcurrent` live sessions; nodes with overlapping declared paths never run together. The workers really run at the same time:
 * each node is an independent async session on the shared DSH host, and the run records the measured overlap.
 *
 * RECOVERY. The journal is the authority and every step has a deterministic op key. A run that is interrupted before a worker
 * started (plan, baseline, budgets) simply continues; settled nodes are never restarted (their change sets are durable artifacts
 * named by trusted evidence and the integrated tree is REBUILT from them, digest-checked against the recorded integration
 * records); a node whose session outcome is unconfirmed is held by N01 and never re-run; a failed or rolled-back step is retried
 * only within its attempt bound. A worker that FINISHED is never restarted because an orchestrator answer was malformed: the
 * assessment is a separate, resumable stage that can be asked again within the orchestrator's own budget.
 *
 * FAIL CLOSED. Invalid plans, unsupported workspaces, unusable change sets, conflicts, a changed destination and any ambiguity end
 * the run with a typed error and leave the task workspace exactly as it was.
 */

const N03Repair = require('./n03-repair.cjs')
const Brief = require('./nova-conversation-brief.cjs')
/** Journal keys of an attempt after the first (an N03 repair attempt) carry its id (n03-repair.cjs attemptOpKey); the first attempt's keys are unchanged. */
const opk = (host, taskId, attemptId, key) => N03Repair.attemptOpKey(host.viewOf(taskId), key, attemptId)
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const C = require('./contracts.cjs')
const snapshots = require('./snapshot.cjs')
const O = require('./nova-orchestrator.cjs')
const D = require('./parallel-dag.cjs')
const W = require('./worktrees.cjs')
const IN = require('./integration.cjs')
const { workspaceSummary, shellFacts } = require('./nova-complex.cjs')
const { NOVA_WORKER_PRESET, sessionRoute } = require('./nova-simple.cjs')

const { INTERNAL, extractJson, sha256, evidenceOf } = O
const STRATEGY = 'parallel'
const PLAN_KIND = 'orchestration-plan'
const DECISION_KIND = 'orchestration-decision'
const BASELINE_KIND = 'parallel-baseline'
const NODE_RESULT_KIND = 'parallel-node-result'
const INTEGRATION_KIND = 'parallel-integration'
const LIMITS = Object.freeze({ reason: 300, objective: 4000, deps: 900, rebase: 700, digestChars: 9000, fileExcerpt: 1200, files: 6, listed: 40 })

const text = (v, max) => String(v === undefined || v === null ? '' : v).slice(0, max)
const clampInt = (v, min, max, dflt) => (Number.isInteger(v) && v >= min && v <= max ? v : dflt)
const inside = W.inside
const record = (host, taskId, attemptId, kind, opKey, payload) => O.recordObservation(host, { taskId }, { attemptId }, kind, opKey, payload)

// ── strict assessment schema (pure) ─────────────────────────────────────────────────────────────────────────────────
/** The orchestrator's verdict on the integrated result. Only `ready` and `abort` exist: there is no repair loop in this version. */
function parseAssessment(reply) {
  const { doc, error } = extractJson(reply); if (error) return { ok: false, reason: error }
  if (!['ready', 'abort'].includes(doc.decision)) return { ok: false, reason: 'decision-missing-or-unknown' }
  return { ok: true, decision: { decision: doc.decision, reason: text(doc.reason, LIMITS.reason) } }
}

// ── prompts (pure) ──────────────────────────────────────────────────────────────────────────────────────────────────
function planPrompt({ objective, summary, maxNodes, maxConcurrent, context }) {
  return [
    'You are the ORCHESTRATOR of a parallel coding team. Several WORKER agents (each with file and shell tools, each in its OWN separate copy of the repository) will implement parts of the task at the same time; you plan and supervise, you do not write code.',
    'Decompose the task into a small graph of nodes (at most ' + maxNodes + '; at most ' + maxConcurrent + ' workers run at once). Reply with ONE JSON object and nothing else:',
    '{"summary":"<one paragraph>","nodes":[{"id":"api","title":"<short>","brief":"<complete instruction for this worker>","dependsOn":["<id of a node whose RESULT this node needs>"],"paths":["<files or directories this node will touch, e.g. src/api.js or src/ui/>"],"weight":1}],"acceptance":["<observable criterion>"],"risks":["<risk>"]}',
    'Rules: node ids are lowercase letters, digits and dashes. A node starts only after every node in its dependsOn has finished and been integrated, and then works on a copy that already contains their results. Nodes with no dependency between them run CONCURRENTLY in separate copies: give independent nodes DISJOINT paths, and make a node depend on another whenever it needs that node\'s files or edits the same files. Use a single node when the task cannot be split. weight (1-3) is the relative effort and sets the share of the worker budget. Every brief must be self-contained: what to inspect, what to change, how to test, how to know it is done. Do not ask a worker to touch another node\'s part. The Controller merges the results and an independent verifier tests the merged result.',
    'OBJECTIVE:\n' + objective, ...(context ? [context] : []),
    'WORKSPACE (' + summary.fileCount + ' files):\n' + summary.files.join('\n') + (summary.readme ? '\nREADME:\n' + summary.readme : ''),
  ].join('\n\n')
}
function nodePrompt({ objective, plan, node, deps, rebase, context }) {
  const depLines = deps.map((d) => '- ' + d.id + ' (' + d.title + '): ' + (d.changed.length ? d.changed.slice(0, 12).join(', ') : 'no file changes')).join('\n')
  return [
    'OBJECTIVE (the whole task):\n' + text(objective, LIMITS.objective), context || '',
    'You are worker "' + node.id + '" of a PARALLEL team. Your part: ' + node.title + '\nOther workers are changing OTHER parts of the project at the same time, each in a separate copy of it. Do only your part; do not implement, rewrite or undo parts that belong to other workers. Your results are merged by the Controller.',
    'PLAN SUMMARY:\n' + plan.summary,
    deps.length ? text('WHAT YOU BUILD ON (already integrated into your copy):\n' + depLines, LIMITS.deps) : '',
    node.paths.length ? 'EXPECTED TO TOUCH: ' + node.paths.join(', ') : '',
    rebase ? text('REBASE NOTICE: your earlier attempt could not be merged because other workers changed the same files (' + rebase.conflicts.map((c) => c.path + ': ' + c.kind).join('; ') + '). This copy already contains their changes. Redo your part ON TOP of it and keep their work.', LIMITS.rebase) : '',
    'YOUR TASK:\n' + node.brief,
    'Before you finish, run the project\'s tests that cover your part and fix failures.',
  ].filter(Boolean).join('\n\n')
}
function assessPrompt({ objective, plan, digest, context }) {
  const body = JSON.stringify(digest, null, 1).slice(0, LIMITS.digestChars)
  return [
    'You are the ORCHESTRATOR of a parallel coding team. All worker nodes have finished and their results were integrated by the Controller into ONE candidate (not yet written to the workspace). Decide whether it is ready for INDEPENDENT verification (deterministic checks and an independent reviewer judge it; you are not the judge).',
    'Reply with ONE JSON object and nothing else: {"decision":"ready"|"abort","reason":"<one sentence>"}',
    'Use "ready" if the objective appears implemented by the integrated result and the workers ran their tests (the controller-observed shell commands show whether they ran any). Use "abort" only if the objective cannot be met. There is no other decision.',
    'OBJECTIVE:\n' + objective, ...(context ? [context] : []), 'PLAN SUMMARY:\n' + plan.summary,
    'INTEGRATED RESULT (bounded). `controllerObserved` is built by the Controller from its journal and the integrated tree and is reliable (per node: files changed, shell commands run and whether they ended in error; which files the Controller had to merge or re-run after a conflict).\n' + body,
  ].join('\n\n')
}

/**
 * @param {object} options
 * @param {object} options.roles provider-neutral role registry (loaded for strategy `parallel`)
 * @param {{call:Function}} options.transport provider transport for the orchestrator (same trusted transport as the reviewer)
 * @param {number} [options.maxConcurrent] live worker sessions at once (default 2, hard cap 4)
 * @param {number} [options.maxNodes] DAG nodes per plan (default 4, hard cap 6)
 * @param {number} [options.maxNodeAttempts] sessions per node: 1 + rebase/retry (default 2, cap 3)
 * @param {number} [options.planOutputTokens] output cap of the PLAN call (default 24576: a reasoning model spent a 12288 cap on reasoning alone, live, and returned a truncated plan)
 * @param {'low'|'medium'|'high'|null} [options.orchestratorReasoningEffort] reasoning effort asked of the orchestrator (default 'low'; only sent to a routed model the registry verified accepts it; null = never)
 * @param {number} [options.assessOutputTokens] output cap of the ASSESS call (default 8192: a verdict is short, reasoning still needs room)
 * @param {boolean} [options.keepWorkspaces] keep integrated nodes' workspaces (default false: they are removed once their change set is integrated)
 */
function createNovaParallel(options) {
  const { roles, transport } = options
  if (!roles || typeof roles.route !== 'function') throw new Error('Nova Parallel needs a role registry')
  if (!transport || typeof transport.call !== 'function') throw new Error('Nova Parallel needs a provider transport for the orchestrator')
  const maxConcurrent = clampInt(options.maxConcurrent, 1, D.LIMITS.concurrent, 2)
  const maxNodes = clampInt(options.maxNodes, 1, D.LIMITS.nodes, 4)
  const maxNodeAttempts = clampInt(options.maxNodeAttempts, 1, 3, 2)
  const planCap = clampInt(options.planOutputTokens || options.callOutputTokens, 1024, 65536, 24576)
  const assessCap = clampInt(options.assessOutputTokens || options.callOutputTokens, 1024, 65536, 8192)
  const client = createOrchestratorClientFor(options)
  const stats = { plans: 0, assessments: 0, nodesStarted: 0, nodesIntegrated: 0, conflicts: 0, rebases: 0, merged: 0, publishes: 0, peakConcurrent: 0 }

  function createOrchestratorClientFor(o) { return O.createOrchestratorClient({ roles: o.roles, transport: o.transport, callOutputTokens: assessCap, reasoningEffort: o.orchestratorReasoningEffort === undefined ? 'low' : o.orchestratorReasoningEffort }) }

  // The worker role of a node: a node others depend on, or a heaviest node, is a PRIMARY worker; leaf nodes are SECONDARY.
  function workerRole(plan, node) {
    const maxWeight = Math.max(...plan.nodes.map((n) => n.weight))
    return plan.nodes.some((n) => n.dependsOn.includes(node.id)) || node.weight === maxWeight ? 'primaryWorker' : 'secondaryWorker'
  }
  const agentOf = (node) => 'worker-' + node.id
  const sessionIdOf = (taskId, attemptId, nodeId, n) => 'nova_' + sha256(taskId + ':' + attemptId + ':' + nodeId + ':' + n).slice(0, 32)

  // ── journal-derived facts ─────────────────────────────────────────────────────────────────────────────────────────
  const sessionsOf = (view, attemptId, nodeId) => view.effects.filter((e) => e.kind === 'agent-session' && e.attemptId === attemptId && e.params && e.params.nodeId === nodeId).sort((a, b) => a.params.nodeAttempt - b.params.nodeAttempt)
  const resultOf = (view, attemptId, nodeId, n) => evidenceOf(view, NODE_RESULT_KIND, attemptId).filter((e) => e.payload.nodeId === nodeId && e.payload.nodeAttempt === n).pop()   // the LAST record wins (a result later found unusable supersedes the usable one)
  const integrationOf = (view, attemptId, nodeId, n) => evidenceOf(view, INTEGRATION_KIND, attemptId).find((e) => e.payload.nodeId === nodeId && e.payload.nodeAttempt === n)

  /**
   * The state of one node, derived ONLY from the journal. `pending` includes a node that failed or conflicted with attempts left
   * (a later run may start it again) and one that never started. `running` is an unsettled session (live in this process, or
   * stale after a crash: N01 recovery turns the latter into `held`).
   */
  function nodeFacts(view, attemptId, node) {
    const sessions = sessionsOf(view, attemptId, node.id)
    const last = sessions[sessions.length - 1]
    if (!last) return { state: 'pending', attempts: 0, last: null }
    const n = last.params.nodeAttempt
    const integ = integrationOf(view, attemptId, node.id, n)
    if (integ) {
      if (integ.payload.outcome === 'integrated') return { state: 'integrated', attempts: n, last, integration: integ.payload }
      return n < maxNodeAttempts ? { state: 'pending', attempts: n, last, rebase: { conflicts: integ.payload.conflicts } } : { state: 'conflict', attempts: n, last, integration: integ.payload }
    }
    if (last.state === 'intended') return { state: 'running', attempts: n, last }
    if (last.state === 'held') return { state: 'held', attempts: n, last }
    if (last.state === 'failed') return n < maxNodeAttempts ? { state: 'pending', attempts: n, last, retry: true } : { state: 'failed', attempts: n, last }
    const result = resultOf(view, attemptId, node.id, n)
    if (!result) return { state: 'needs-capture', attempts: n, last }
    return result.payload.usable ? { state: 'completed', attempts: n, last, result: result.payload } : (n < maxNodeAttempts ? { state: 'pending', attempts: n, last, retry: true } : { state: 'failed', attempts: n, last, result: result.payload })
  }

  function readiness(view) {
    const attemptId = view.currentAttemptId
    const last = evidenceOf(view, DECISION_KIND, attemptId).slice(-1)[0]
    const publish = view.effects.find((e) => e.kind === 'workspace-publish' && e.attemptId === attemptId && e.state === 'succeeded')
    if (!last) return { ready: false, decision: null, round: 0 }
    // Ready only for an accepted decision whose exact integrated tree is the tree that was PUBLISHED (a decision never covers any other candidate).
    const ready = last.payload.decision === 'ready' && Boolean(publish) && publish.params.integratedTreeDigest === last.payload.treeDigest
    return { ready, decision: last.payload.decision, round: last.payload.round }
  }

  function orchestrationView(view) {
    const attemptId = view.currentAttemptId || (view.attempts[view.attempts.length - 1] || {}).attemptId
    const planEv = evidenceOf(view, PLAN_KIND, attemptId).slice(-1)[0]
    const decisions = evidenceOf(view, DECISION_KIND, attemptId).map((e) => ({ round: e.payload.round, decision: e.payload.decision, reason: e.payload.reason, model: e.payload.model, treeDigest: e.payload.treeDigest }))
    const publish = view.effects.filter((e) => e.kind === 'workspace-publish' && e.attemptId === attemptId).slice(-1)[0]
    const plan = planEv && planEv.payload.plan
    const nodes = plan ? plan.nodes.map((n) => {
      const f = nodeFacts(view, attemptId, n)
      const results = evidenceOf(view, NODE_RESULT_KIND, attemptId).filter((e) => e.payload.nodeId === n.id)
      const integrations = evidenceOf(view, INTEGRATION_KIND, attemptId).filter((e) => e.payload.nodeId === n.id)
      // `pending` after a failed or conflicted attempt means "a later run may start it again": show what happened, and that it is retryable
      const state = f.retry ? 'failed' : f.rebase ? 'conflict' : f.state
      return { id: n.id, title: n.title, dependsOn: n.dependsOn, paths: n.paths, weight: n.weight, agentId: agentOf(n), workerRole: f.last ? f.last.params.workerRole : null, route: f.last ? f.last.params.route : null, state, retryable: Boolean(f.retry || f.rebase), attempts: f.attempts, changedFiles: results.length ? results[results.length - 1].payload.changes : 0, conflicts: integrations.filter((e) => e.payload.outcome === 'conflict').length, merged: integrations.reduce((k, e) => k + (e.payload.results || []).filter((r) => r.how === 'merged').length, 0) }
    }) : []
    return { strategy: STRATEGY, plan: plan ? { summary: plan.summary, nodes: plan.nodes.map((n) => ({ id: n.id, title: n.title, dependsOn: n.dependsOn, paths: n.paths, weight: n.weight })), acceptance: plan.acceptance, planDigest: planEv.payload.planDigest, topology: planEv.payload.topology, model: planEv.payload.model } : null, nodes, rounds: decisions.length, decisions, publish: publish ? { state: publish.state, writes: publish.outcome && publish.outcome.result ? publish.outcome.result.writes : null, deletes: publish.outcome && publish.outcome.result ? publish.outcome.result.deletes : null } : null }
  }

  // ── the run ───────────────────────────────────────────────────────────────────────────────────────────────────────
  async function run(host, actor, input) {
    // The live entry exists for the whole run (planning included) so a stop request is always honoured: before a worker starts it
    // prevents any from starting; once sessions exist it stops them ALL; while integrating or assessing it prevents anything further.
    const entry = { sessionId: null, sessions: new Set(), cancelRequested: false, cancelOutcome: null }
    host.live.set(input.taskId, entry)
    try { return await execute(host, actor, input, entry) } finally { host.live.delete(input.taskId) }
  }

  async function execute(host, actor, input, entry) {
    const { fail, ok } = host
    const jstore = host.parts().store
    const cfg = host.config.parallel
    let view = host.viewOf(input.taskId)
    const stale = host.revisionOk(view, input.expectedRevision); if (stale) return stale
    if (view.health !== 'ok') return fail('TASK_UNHEALTHY', 'The task journal is ' + view.health + '.')
    if (view.state !== 'executing') return fail('TASK_NOT_RUNNABLE', 'run needs an executing task, not ' + view.state + '.', { state: view.state })
    const taskId = view.taskId
    const attemptId = host.attemptOf(view).attemptId
    const pool = view.budgets.find((b) => b.ownerAgentId === host.agents.engineer.agentId)
    if (!pool) return fail('BUDGET_INVALID', 'The task has no worker pool budget scope.')
    const unsettled = view.effects.filter((e) => e.attemptId === attemptId && (e.kind === 'agent-session' || e.kind === 'workspace-publish') && (e.state === 'intended' || e.state === 'held'))
    if (unsettled.length) return fail('OUTCOME_UNCERTAIN', 'A worker session or publish of an earlier run was never settled; the task is held and nothing is retried.', { unsettled: unsettled.map((e) => ({ kind: e.kind, state: e.state })) })
    host.metrics.runs += 1
    const objective = N03Repair.taskTextOf(view)   // the request, plus the Controller's N03 repair brief of this attempt when there is one
    const context = Brief.renderBrief(view.request && view.request.context)   // the conversation brief (if any): the same carried context for every role of the task
    const destRoot = view.workspace.root

    // Isolated workspaces live under a trusted root that is unrelated to the task workspace and to Controller state.
    let wsRoot
    try { fs.mkdirSync(cfg.workspacesRoot, { recursive: true, mode: 0o700 }); wsRoot = fs.realpathSync(cfg.workspacesRoot) } catch { return fail('WORKSPACE_INVALID', 'The isolated workspaces root cannot be created.') }
    const stateRoot = jstore.root
    const protectedRoots = [stateRoot, host.dataRoot].filter(Boolean).map((r) => { try { return fs.realpathSync(r) } catch { return path.resolve(r) } })
    if (inside(wsRoot, destRoot) || inside(destRoot, wsRoot) || protectedRoots.some((r) => inside(wsRoot, r) || inside(r, wsRoot))) return fail('WORKSPACE_INVALID', 'The isolated workspaces root overlaps the task workspace or Controller state.')
    const artifacts = W.createArtifactStore(path.join(stateRoot, 'parallel', taskId))
    const rc = { host, input, entry, cfg, taskId, attemptId, objective, context, artifacts, wsRoot, destRoot, tree: null, baselineTree: null, baselineDigest: null, plan: null, planDigest: null, topo: null, nodes: new Map(), active: 0, peak: 0, timeline: [], crashed: null, t0: Date.now(), integrated: [], failures: new Map(), dead: new Set() }
    const fp = (name) => { if (rc.crashed) throw rc.crashed; try { host.faultPoint(name) } catch (error) { if (error && error.name === 'SimulatedCrash') rc.crashed = error; throw error } }
    rc.fp = fp

    // 1. BASELINE: the exact tree the task workspace has now (typed refusal for anything a copy cannot carry), durable before any model call.
    // After a publish that SUCCEEDED the workspace legitimately differs from the baseline; after a refused or rolled-back one it must still equal it.
    const published = view.effects.some((e) => e.kind === 'workspace-publish' && e.attemptId === attemptId && e.state === 'succeeded')
    let destTree
    try { destTree = W.scanTree(destRoot) } catch (error) { if (error instanceof W.ParallelError) return fail('WORKSPACE_UNSUPPORTED', 'The task workspace cannot be run by Nova Parallel: ' + error.message, { reason: error.details && error.details.reason, path: error.details && error.details.path }); throw error }
    let baseEv = evidenceOf(view, BASELINE_KIND, attemptId).slice(-1)[0]
    if (baseEv && !published && W.treeDigest(destTree) !== baseEv.payload.treeDigest) return fail('DESTINATION_CHANGED', 'The task workspace changed since the run started; nothing was run or published.', { changed: IN.diffTrees(destTree, W.treeOfManifest(rc.artifacts.getJson('manifests', baseEv.payload.manifestDigest))).slice(0, 20) })
    if (!baseEv) {
      let snapshotDigest
      try { snapshotDigest = typeof host.baselineOf === 'function' ? host.baselineOf(destRoot) : snapshots.workspaceDigest(destRoot, { git: false }) } catch (error) { const f = snapshots.captureFailure(error); return fail('WORKSPACE_INVALID', f.message, f.details) }   // NX-05: stored and bound
      rc.artifacts.ingestTree(destRoot, destTree)
      const manifestDigest = rc.artifacts.putJson('manifests', W.manifestOf(destTree))
      record(host, taskId, attemptId, BASELINE_KIND, 'np-baseline-' + attemptId, { treeDigest: W.treeDigest(destTree), manifestDigest, snapshotDigest, files: destTree.size })
      fp('parallel:after-baseline')
      view = host.viewOf(taskId); baseEv = evidenceOf(view, BASELINE_KIND, attemptId).slice(-1)[0]
    }
    rc.baselineTree = W.treeOfManifest(rc.artifacts.getJson('manifests', baseEv.payload.manifestDigest))
    rc.baselineDigest = baseEv.payload.snapshotDigest

    // 2. PLAN: one orchestrator call, an explicit DAG; reused if one is already persisted for this attempt (never bought twice).
    let planEv = evidenceOf(view, PLAN_KIND, attemptId).slice(-1)[0]
    if (!planEv) {
      const call = await O.parsedCall(client, host, view, host.attemptOf(view), 'plan', planPrompt({ objective, summary: workspaceSummary(destRoot), maxNodes, maxConcurrent, context }), { maxOutputTokens: planCap }, (t) => D.parseParallelPlan(t, { maxNodes }))
      fp('parallel:after-plan-call')
      if (!call.ok) return fail(call.code, call.message, call.details)
      const parsed = call.parsed
      if (!parsed.ok) return fail('ORCHESTRATOR_INVALID', 'The orchestrator plan is not valid: ' + parsed.reason + '; no worker was started.', { reason: parsed.reason, permitId: call.permitId })
      stats.plans += 1
      record(host, taskId, host.attemptOf(view).attemptId, PLAN_KIND, 'np-plan-' + attemptId, { strategy: STRATEGY, plan: parsed.plan, planDigest: sha256(C.canonicalize(parsed.plan)), topology: parsed.topology, limits: { maxConcurrent, maxNodes, maxNodeAttempts }, model: { provider: call.route.provider, model: call.route.model }, permitId: call.permitId })
      fp('parallel:after-plan-record')
      view = host.viewOf(taskId); planEv = evidenceOf(view, PLAN_KIND, attemptId).slice(-1)[0]
    }
    rc.plan = planEv.payload.plan; rc.planDigest = planEv.payload.planDigest
    const topo = D.topology(rc.plan.nodes); rc.topo = topo
    if (entry.cancelRequested) return fail('RUN_CANCELLED', 'The run was stopped before any worker started: nothing was started and the task remains runnable.', { workerStarted: false, cancel: 'stopped-before-worker' })

    // 3. NODE BUDGETS: one child scope per node carved from the worker pool (child <= parent, enforced by N02), split by weight.
    const budgetFail = ensureNodeBudgets(rc, view, pool)
    if (budgetFail) return fail('BUDGET_INVALID', budgetFail)
    fp('parallel:after-budgets')
    view = host.viewOf(taskId)

    // 4. INTEGRATED STATE: rebuilt deterministically from the baseline and the recorded integrations (digest-checked), never trusted from disk.
    let rebuilt
    try { rebuilt = rebuildTree(rc, view) } catch (error) { if (error instanceof W.ParallelError) return fail('INTEGRATION_DIVERGED', 'The integrated state cannot be rebuilt from its records: ' + error.message, { reason: error.code }); throw error }
    rc.tree = rebuilt

    // 5. SCHEDULE: concurrent workers over the DAG until every node is terminal (or the run is stopped, held or crashed).
    const scheduled = await schedule(rc)
    if (scheduled.crashed) throw scheduled.crashed
    view = host.viewOf(taskId)
    const nodeReport = () => rc.plan.nodes.map((n) => {
      const f = nodeFacts(view, attemptId, n)
      const reason = rc.failures.get(n.id)
      // `pending` in the journal can mean "failed or blocked in THIS run, retryable by a later one": report what this run saw
      const state = rc.dead.has(n.id) ? 'failed' : reason === 'blocked-by-failed-dependency' && f.state === 'pending' ? 'blocked' : f.state
      return { id: n.id, state, attempts: f.attempts, ...(reason ? { reason } : {}) }
    })
    const usage = () => { const o = host.parts().admission.status(INTERNAL, taskId).operations; return { workerRequests: o.filter((x) => String(x.agentId).startsWith('worker-')).length, orchestratorRequests: o.filter((x) => x.agentId === host.agents.orchestrator.agentId).length } }
    entry.cancelOutcome = entry.cancelRequested ? (scheduled.unconfirmed ? 'outcome-unknown' : 'confirmed-stopped') : null
    const timeline = rc.timeline.map((t) => ({ nodeId: t.nodeId, nodeAttempt: t.nodeAttempt, startMs: t.start - rc.t0, endMs: (t.end || Date.now()) - rc.t0 }))
    const concurrency = { peak: rc.peak, maxConcurrent, timeline }
    if (scheduled.held || view.hold) return fail('OUTCOME_UNCERTAIN', 'A worker session outcome is unconfirmed; the task is held and nothing is retried.', { nodes: nodeReport(), cancel: entry.cancelOutcome, concurrency })
    if (entry.cancelRequested) return fail('RUN_CANCELLED', 'The run was stopped: no integrated candidate was published and the task remains runnable.', { nodes: nodeReport(), cancel: entry.cancelOutcome, concurrency, workerStarted: rc.peak > 0 })
    const facts = rc.plan.nodes.map((n) => nodeFacts(view, attemptId, n))
    if (!facts.every((f) => f.state === 'integrated')) {
      const conflicts = rc.plan.nodes.flatMap((n, i) => (facts[i].state === 'conflict' ? [{ nodeId: n.id, conflicts: facts[i].integration.conflicts }] : []))
      return fail(conflicts.length ? 'INTEGRATION_CONFLICT' : 'PARALLEL_INCOMPLETE', conflicts.length ? 'Workers\' results conflict and could not be merged; nothing was published.' : 'Not every node completed and integrated; nothing was published.', { nodes: nodeReport(), conflicts, concurrency, ...usage() })
    }

    // 6. ASSESS the integrated result (resumable: a decision already recorded for this exact tree is never bought again).
    const treeDigest = W.treeDigest(rc.tree)
    let decisions = evidenceOf(view, DECISION_KIND, attemptId)
    let last = decisions[decisions.length - 1]
    if (last && last.payload.decision === 'abort') return fail('ORCHESTRATOR_ABORTED', 'The orchestrator judged the objective unachievable: ' + last.payload.reason, { nodes: nodeReport(), ...usage() })
    if (!(last && last.payload.decision === 'ready' && last.payload.treeDigest === treeDigest)) {
      fp('parallel:before-assess')
      const digest = integratedDigest(rc, view)
      const call = await O.parsedCall(client, host, view, host.attemptOf(view), 'assess-' + (decisions.length + 1), assessPrompt({ objective, plan: rc.plan, digest, context }), { maxOutputTokens: assessCap }, parseAssessment)
      fp('parallel:after-assess-call')
      if (!call.ok) return fail(call.code, call.message, { ...(call.details || {}), workerFinished: true, nodes: nodeReport(), ...usage() })
      const parsed = call.parsed
      if (!parsed.ok) return fail('ORCHESTRATOR_INVALID', 'The orchestrator assessment is not valid: ' + parsed.reason + '; the candidate is not marked ready. The workers are not re-run: ask again.', { reason: parsed.reason, permitId: call.permitId, workerFinished: true, nodes: nodeReport(), ...usage() })
      stats.assessments += 1
      record(host, taskId, attemptId, DECISION_KIND, 'np-decision-' + attemptId + '-' + (decisions.length + 1), { round: decisions.length + 1, decision: parsed.decision.decision, reason: parsed.decision.reason, treeDigest, model: { provider: call.route.provider, model: call.route.model }, permitId: call.permitId, digestHash: sha256(C.canonicalize(digest)) })
      fp('parallel:after-assessment')
      view = host.viewOf(taskId); decisions = evidenceOf(view, DECISION_KIND, attemptId); last = decisions[decisions.length - 1]
      if (parsed.decision.decision === 'abort') return fail('ORCHESTRATOR_ABORTED', 'The orchestrator judged the objective unachievable: ' + parsed.decision.reason, { nodes: nodeReport(), ...usage() })
    }
    if (entry.cancelRequested) return fail('RUN_CANCELLED', 'The run was stopped before publishing: the task workspace is untouched and the task remains runnable.', { nodes: nodeReport(), cancel: 'stopped-before-publish', concurrency })

    // 7. PUBLISH the accepted integrated tree to the task workspace (guarded, verified, journaled).
    const pub = publish(rc, view, treeDigest)
    if (!pub.ok) return fail(pub.code, pub.message, { ...(pub.details || {}), nodes: nodeReport(), ...usage() })
    cleanupWorkspaces(rc, view)
    view = host.viewOf(taskId)
    return ok({ taskId, revision: String(view.revision), state: view.state, strategy: STRATEGY, nodes: nodeReport(), decision: last.payload.decision, rounds: decisions.length, concurrency, ...usage(), published: pub.result, integratedTreeDigest: treeDigest })
  }

  // ── node budgets ──────────────────────────────────────────────────────────────────────────────────────────────────
  function ensureNodeBudgets(rc, view, pool) {
    const { host } = rc
    const weights = rc.plan.nodes.map((n) => n.weight); const total = weights.reduce((a, b) => a + b, 0)
    const share = (limit, w) => Math.floor((limit * w) / total)
    for (const n of rc.plan.nodes) {
      const v = host.viewOf(rc.taskId)
      if (v.budgets.some((b) => b.ownerAgentId === agentOf(n) && b.parentBudgetId === pool.budgetId)) continue
      const limits = { requests: share(pool.limits.requests, n.weight), tokens: share(pool.limits.tokens, n.weight) }
      if (limits.requests < 1) return 'The worker pool (' + pool.limits.requests + ' requests) cannot give each of the ' + rc.plan.nodes.length + ' nodes at least one request.'
      const d = host.parts().admission.allocate(INTERNAL, { taskId: rc.taskId, expectedRevision: v.revision, opKey: 'np-budget-' + n.id, parentBudgetId: pool.budgetId, ownerAgentId: agentOf(n), limits })
      if (d.decision !== 'admitted' && !d.budgetId) return 'The worker budget for node ' + n.id + ' was refused: ' + d.reason
    }
    return null
  }

  // ── integrated tree ───────────────────────────────────────────────────────────────────────────────────────────────
  function rebuildTree(rc, view) {
    let tree = rc.baselineTree
    for (const ev of evidenceOf(view, INTEGRATION_KIND, rc.attemptId)) {
      if (ev.payload.outcome !== 'integrated') continue
      const cs = W.loadChangeSet(rc.artifacts, ev.payload.changeSetDigest, { taskId: rc.taskId, nodeId: ev.payload.nodeId, nodeAttempt: ev.payload.nodeAttempt })
      const r = IN.integrate({ tree, changeSet: cs, store: rc.artifacts })
      if (!r.ok || W.treeDigest(r.tree) !== ev.payload.treeDigestAfter) throw new W.ParallelError('INTEGRATION_DIVERGED', 'replaying the integration of ' + ev.payload.nodeId + ' does not reproduce its recorded digest')
      tree = r.tree
    }
    return tree
  }

  // ── the scheduler: genuinely concurrent workers over the DAG ──────────────────────────────────────────────────────
  async function schedule(rc) {
    const { host, entry, taskId, attemptId } = rc
    const running = new Map()   // nodeId -> Promise<{ id, outcome }>
    let held = false; let unconfirmed = false
    const factsOf = (view, node) => nodeFacts(view, attemptId, node)
    // A node that failed (or was held) in THIS run is final for this run even when the journal would let a LATER run retry it;
    // a node that conflicted is different: it is re-run at once from the current integrated tree (its rebase), within its attempt bound.
    const stateMap = (view) => Object.fromEntries(rc.plan.nodes.map((n) => [n.id, running.has(n.id) ? 'running' : rc.dead.has(n.id) ? 'failed' : factsOf(view, n).state]))
    const settleOutcome = (id, outcome) => {
      running.delete(id)
      if (outcome.state === 'held') { held = true; unconfirmed = true }
      if (outcome.unconfirmed) unconfirmed = true
      if (outcome.state === 'failed' || outcome.state === 'held') rc.dead.add(id)
      if (outcome.reason) rc.failures.set(id, outcome.reason)
    }

    for (;;) {
      if (rc.crashed) { await Promise.allSettled([...running.values()]); return { crashed: rc.crashed } }
      let view = host.viewOf(taskId)
      if (view.hold || view.state !== 'executing') held = true
      // (a) finish what a previous run left: a settled node whose result was never captured, or captured but never integrated
      if (!held && !entry.cancelRequested) {
        for (const node of rc.plan.nodes) {
          if (running.has(node.id)) continue
          const f = factsOf(view, node)
          if (f.state === 'needs-capture') { const r = await recaptureNode(rc, node, f); if (r && r.crashed) return { crashed: rc.crashed } ; view = host.viewOf(taskId) }
        }
        view = host.viewOf(taskId)
        for (const node of rc.plan.nodes) {
          if (running.has(node.id)) continue
          const f = factsOf(view, node)
          if (f.state === 'completed') {
            try { integrateNode(rc, node, f.attempts, f.result.changeSetDigest) } catch (error) {
              if (error && error.name === 'SimulatedCrash') { rc.crashed = error; return { crashed: rc.crashed } }
              if (!(error instanceof W.ParallelError)) throw error
              markResultLost(rc, node, f.attempts, error)   // an unusable artifact fails the node (retryable within its attempt bound), never the whole process
            }
            view = host.viewOf(taskId)
          }
        }
      }
      // (b) which nodes can never run, which can start now
      const states = stateMap(view)
      const stoppedSomething = held || entry.cancelRequested
      if (!stoppedSomething) {
        const blocked = D.blockedByFailure({ nodes: rc.plan.nodes, states, order: rc.topo.order })
        for (const id of blocked) { states[id] = 'blocked'; rc.failures.set(id, 'blocked-by-failed-dependency') }
        const plan = D.nextToStart({ nodes: rc.plan.nodes, states, running: new Set(running.keys()), maxConcurrent, order: rc.topo.order })
        for (const id of plan.start) {
          const node = rc.plan.nodes.find((n) => n.id === id)
          const f = factsOf(view, node)
          const n = f.attempts + 1
          const promise = runNode(rc, node, n, f.rebase || null).then((outcome) => ({ id, outcome }), (error) => ({ id, error }))
          running.set(id, promise)
        }
      }
      if (running.size === 0) break
      const done = await Promise.race([...running.values()])
      if (done.error) {
        if (done.error && done.error.name === 'SimulatedCrash') { rc.crashed = done.error; await Promise.allSettled([...running.values()]); return { crashed: rc.crashed } }
        running.delete(done.id); rc.dead.add(done.id); rc.failures.set(done.id, 'internal-error:' + text(done.error && done.error.message || done.error, 120)); continue
      }
      settleOutcome(done.id, done.outcome)
      if (done.outcome.state === 'completed') {
        const node = rc.plan.nodes.find((n) => n.id === done.id)
        // a node that finished before a stop request still has a valid result: it is integrated (cheap, local) so a later run keeps it
        try { integrateNode(rc, node, done.outcome.nodeAttempt, done.outcome.changeSetDigest) } catch (error) {
          if (error && error.name === 'SimulatedCrash') { rc.crashed = error; await Promise.allSettled([...running.values()]); return { crashed: rc.crashed } }
          if (error instanceof W.ParallelError) markResultLost(rc, node, done.outcome.nodeAttempt, error)
          else { rc.dead.add(done.id); rc.failures.set(done.id, 'integration-error:' + text(error && error.code || error && error.message, 80)) }
        }
      }
    }
    return { held, unconfirmed }
  }

  // ── one worker node ───────────────────────────────────────────────────────────────────────────────────────────────
  async function runNode(rc, node, n, rebase) {
    const { host, entry, taskId, attemptId, fp } = rc
    const jstore = host.parts().store
    const e = rc.cfg
    if (entry.cancelRequested) return { state: 'cancelled', reason: 'stopped-before-start' }   // no intent, no session, no attempt consumed
    const role = workerRole(rc.plan, node)
    // the target this task is pinned to; the configured route serves only a task without a recorded decision (or must still equal a pre-pin one)
    let configured = null; try { configured = roles.route(role) } catch (error) { if (!(host.taskTarget(host.viewOf(taskId), role, null))) throw error }
    const route = host.taskTarget(host.viewOf(taskId), role, configured)
    const agentId = agentOf(node)
    const sessionId = sessionIdOf(taskId, attemptId, node.id, n)
    const base = rc.tree
    const baseDigest = W.treeDigest(base)
    const wsDir = path.join(rc.wsRoot, taskId, node.id + '-a' + n)
    let real
    // A directory already at this path can only be an orphan of an interrupted run: this (node, attempt) has no durable intent yet (attempt numbers
    // only advance past an intent), so no session was ever created in it. It is Controller-allocated and under the trusted root: remove it.
    try { if (fs.existsSync(wsDir) && sessionsOf(host.viewOf(taskId), attemptId, node.id).every((x) => x.params.nodeAttempt !== n)) { const stale = fs.realpathSync(wsDir); if (stale !== rc.wsRoot && inside(stale, rc.wsRoot)) fs.rmSync(stale, { recursive: true, force: true }) } } catch { /* materialize reports it */ }
    try { fs.mkdirSync(path.join(rc.wsRoot, taskId), { recursive: true, mode: 0o700 }); real = W.materialize(base, rc.artifacts, wsDir) } catch (error) { return { state: 'failed', reason: 'workspace-allocation-failed:' + text(error && error.code, 40) } }
    const manifestDigest = rc.artifacts.putJson('manifests', W.manifestOf(base))
    const view0 = host.viewOf(taskId)
    const deps = node.dependsOn.map((id) => { const dn = rc.plan.nodes.find((x) => x.id === id); const r = evidenceOf(view0, NODE_RESULT_KIND, attemptId).filter((x) => x.payload.nodeId === id).slice(-1)[0]; return { id, title: dn.title, changed: r ? r.payload.changed : [] } })
    const prompt = nodePrompt({ objective: rc.objective, plan: rc.plan, node, deps, rebase, context: rc.context })
    if (rebase) stats.rebases += 1
    fp('parallel:node-before-intent')
    const view = host.viewOf(taskId)
    const intent = jstore.beginEffect(INTERNAL, { taskId, expectedRevision: view.revision, attemptId, expectedAttemptRevision: host.attemptOf(view).revision, opKey: opk(host, taskId, attemptId, 'np-intent-' + node.id + '-' + n), kind: 'agent-session', params: { nodeId: node.id, nodeAttempt: n, sessionId, preset: NOVA_WORKER_PRESET, target: sessionRoute(route), promptDigest: sha256(prompt), baseTreeDigest: baseDigest, baseManifestDigest: manifestDigest, workspaceRoot: real, workerRole: role, route: route.provider + '/' + route.model, planDigest: rc.planDigest, executorKind: 'nova-parallel' }, replay: { policy: 'never' } })
    fp('parallel:node-after-intent')
    stats.nodesStarted += 1
    entry.sessions.add(sessionId)
    const slot = { nodeId: node.id, nodeAttempt: n, start: Date.now(), end: null }; rc.timeline.push(slot)
    rc.active += 1; rc.peak = Math.max(rc.peak, rc.active); stats.peakConcurrent = Math.max(stats.peakConcurrent, rc.active)
    let end = null; let bound = false; let prompted = false
    try {
      if (entry.cancelRequested) end = { reason: 'aborted' }   // stopped before a turn ever started: a confirmed, harmless stop
      else {
        await e.ports.createSession({ sessionId, workspaceId: view.workspace.id, workspaceRoot: real, agentPreset: NOVA_WORKER_PRESET, nodeId: node.id })
        await e.ports.prepare({ sessionId, cwd: real, preset: NOVA_WORKER_PRESET })
        e.simple.bindSession({ sessionId, taskId, agentId, workspaceRoot: real, isolated: { root: real }, route }); bound = true
        fp('parallel:node-after-bind')
        prompted = true   // from here a model request may exist: any ambiguity below is an UNCERTAIN outcome
        await e.ports.prompt({ sessionId, requestId: 'nova-' + sha256(sessionId + ':0').slice(0, 24), text: prompt })
        end = await e.ports.awaitTurnEnd(sessionId, { timeoutMs: host.config.sessionTimeoutMs || 15 * 60 * 1000 })
        fp('parallel:node-after-turn')
      }
    } catch (error) {
      if (error && error.name === 'SimulatedCrash') throw error
      // Setup that failed BEFORE the prompt (session creation, preparation, a refused binding) never started a turn and an unbound session
      // can make no admitted request: that is a confirmed non-start (failed), not an uncertain effect that would hold the whole task.
      end = prompted ? { reason: 'unknown', error: text(error && error.message ? error.message : error, 200) } : { reason: 'aborted', error: 'setup-failed:' + text(error && error.message ? error.message : error, 160) }
    }
    const confirmed = end && ['end', 'error', 'aborted'].includes(end.reason)
    // An UNCONFIRMED session is stopped (best effort) and stays BOUND: it keeps passing through the Nova gates (no request is admitted while the task is
    // held, tools stay default-deny and confined) instead of continuing unmanaged. Held-task resolution stops, observes and unbinds it.
    if (!confirmed) { try { await e.ports.cancelTurn(sessionId) } catch { /* outcome decided below */ } }
    if (bound) { try { await e.simple.turnEnded(sessionId) } catch { /* settled below */ } if (confirmed) e.simple.unbindSession(sessionId) }
    entry.sessions.delete(sessionId); rc.active -= 1; slot.end = Date.now()
    fp('parallel:node-before-settle')
    const outcome = !confirmed ? 'uncertain' : end.reason === 'end' ? 'succeeded' : 'failed'
    jstore.settleEffect(INTERNAL, { taskId, attemptId, opId: intent.opId, opKey: opk(host, taskId, attemptId, 'np-outcome-' + node.id + '-' + n), outcome, result: { nodeId: node.id, nodeAttempt: n, turnEnd: end && end.reason, cancelRequested: entry.cancelRequested }, ...(outcome === 'uncertain' ? { reason: 'session-outcome-unconfirmed' } : {}) })
    fp('parallel:node-after-settle')
    if (outcome === 'uncertain') return { state: 'held', unconfirmed: true, reason: 'session-outcome-unconfirmed' + (end && end.error ? ':' + text(end.error, 160) : '') }
    if (outcome === 'failed') return { state: 'failed', reason: end.error ? text(end.error, 200) : 'session-' + end.reason }
    return captureNode(rc, node, n, base, real)
  }

  /** The Controller computes what the worker changed against the exact base it was given; the worker's claims are not an input. */
  function captureNode(rc, node, n, base, real) {
    const { host, taskId, attemptId, fp } = rc
    let cap
    try { cap = W.captureChangeSet({ baseTree: base, root: real, store: rc.artifacts, taskId, nodeId: node.id, nodeAttempt: n }) } catch (error) {
      if (!(error instanceof W.ParallelError)) throw error
      record(host, taskId, attemptId, NODE_RESULT_KIND, opk(host, taskId, attemptId, 'np-result-' + node.id + '-' + n), { nodeId: node.id, nodeAttempt: n, usable: false, reason: error.code + (error.details && error.details.reason ? ':' + error.details.reason : '') })
      return { state: 'failed', reason: 'result-unusable:' + error.code }
    }
    fp('parallel:node-after-capture')
    const cs = cap.changeSet
    record(host, taskId, attemptId, NODE_RESULT_KIND, 'np-result-' + node.id + '-' + n, { nodeId: node.id, nodeAttempt: n, usable: true, changeSetDigest: cap.digest, changes: cs.changes.length, changed: cs.changes.slice(0, LIMITS.listed).map((c) => c.status + ' ' + c.path), resultTreeDigest: cs.resultTreeDigest })
    fp('parallel:node-after-result')
    return { state: 'completed', nodeAttempt: n, changeSetDigest: cap.digest }
  }

  /** A node whose session settled `succeeded` but whose result was never captured (interrupted between the two): capture it from its retained workspace. */
  async function recaptureNode(rc, node, f) {
    const { host, taskId } = rc
    const p = f.last.params
    try {
      const baseTree = W.treeOfManifest(rc.artifacts.getJson('manifests', p.baseManifestDigest))
      if (W.treeDigest(baseTree) !== p.baseTreeDigest || !inside(fs.realpathSync(p.workspaceRoot), rc.wsRoot)) throw new W.ParallelError('ARTIFACT_ORIGIN_MISMATCH', 'the retained workspace or its base is not what the intent recorded')
      captureNode(rc, node, p.nodeAttempt, baseTree, fs.realpathSync(p.workspaceRoot))
    } catch (error) {
      if (error && error.name === 'SimulatedCrash') { rc.crashed = error; return { crashed: true } }
      record(host, taskId, rc.attemptId, NODE_RESULT_KIND, opk(host, taskId, rc.attemptId, 'np-result-' + node.id + '-' + p.nodeAttempt), { nodeId: node.id, nodeAttempt: p.nodeAttempt, usable: false, reason: 'recapture-failed:' + text(error && error.code || error && error.message, 60) })
    }
    return null
  }

  /**
   * A node's change set artifact is missing, corrupt or not from the expected origin: nothing can be imported from it. The node's result is
   * superseded by an UNUSABLE record (so the journal says so and a later run may re-run the node within its attempt bound); the run goes on.
   */
  function markResultLost(rc, node, n, error) {
    record(rc.host, rc.taskId, rc.attemptId, NODE_RESULT_KIND, opk(rc.host, rc.taskId, rc.attemptId, 'np-result-lost-' + node.id + '-' + n), { nodeId: node.id, nodeAttempt: n, usable: false, reason: 'artifact-unusable:' + error.code })
    rc.dead.add(node.id); rc.failures.set(node.id, 'artifact-unusable:' + error.code)
  }

  /** Import a node's change set into the integrated tree (ONE owner, all-or-nothing) and record the outcome as trusted evidence. */
  function integrateNode(rc, node, n, changeSetDigest) {
    const { host, taskId, attemptId, fp } = rc
    const view = host.viewOf(taskId)
    const sessions = sessionsOf(view, attemptId, node.id).find((s) => s.params.nodeAttempt === n)
    const cs = W.loadChangeSet(rc.artifacts, changeSetDigest, { taskId, nodeId: node.id, nodeAttempt: n, baseTreeDigest: sessions && sessions.params.baseTreeDigest })
    const r = IN.integrate({ tree: rc.tree, changeSet: cs, store: rc.artifacts })
    fp('parallel:before-integration-record')
    const results = r.results.slice(0, 60)
    record(host, taskId, attemptId, INTEGRATION_KIND, opk(host, taskId, attemptId, 'np-integ-' + node.id + '-' + n), { nodeId: node.id, nodeAttempt: n, changeSetDigest, outcome: r.ok ? 'integrated' : 'conflict', results, resultsTruncated: r.results.length - results.length, conflicts: r.conflicts.slice(0, 20), treeDigestBefore: W.treeDigest(rc.tree), treeDigestAfter: r.ok ? W.treeDigest(r.tree) : W.treeDigest(rc.tree) })
    if (r.ok) { rc.tree = r.tree; stats.nodesIntegrated += 1; stats.merged += r.results.filter((x) => x.how === 'merged').length; rc.integrated.push(node.id); removeWorkspace(rc, sessions && sessions.params.workspaceRoot) } else stats.conflicts += 1
    fp('parallel:after-integration')
    return r
  }

  function removeWorkspace(rc, dir) {
    if (rc.cfg.keepWorkspaces === true || options.keepWorkspaces === true || !dir) return
    try { const real = fs.realpathSync(dir); if (real !== rc.wsRoot && inside(real, rc.wsRoot) && fs.lstatSync(real).isDirectory()) fs.rmSync(real, { recursive: true, force: true }) } catch { /* already gone */ }
  }
  /** After a successful publish every integrated node's workspace is gone; failed, conflicted and uncertain ones stay for inspection. */
  function cleanupWorkspaces(rc, view) {
    for (const n of rc.plan.nodes) for (const s of sessionsOf(view, rc.attemptId, n.id)) { const integ = integrationOf(view, rc.attemptId, n.id, s.params.nodeAttempt); if (integ && integ.payload.outcome === 'integrated') removeWorkspace(rc, s.params.workspaceRoot) }
    try { const parent = path.join(rc.wsRoot, rc.taskId); if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent) } catch { /* not empty or gone */ }
  }

  // ── what the orchestrator may see of the integrated result (Controller-built, bounded) ────────────────────────────
  function integratedDigest(rc, view) {
    const attemptId = rc.attemptId
    const ops = rc.host.parts().admission.status(INTERNAL, rc.taskId).operations
    const nodes = rc.plan.nodes.map((n) => {
      const f = nodeFacts(view, attemptId, n)
      const results = evidenceOf(view, NODE_RESULT_KIND, attemptId).filter((e) => e.payload.nodeId === n.id).slice(-1)[0]
      const integrations = evidenceOf(view, INTEGRATION_KIND, attemptId).filter((e) => e.payload.nodeId === n.id)
      const shell = shellFacts({ effects: view.effects.filter((e) => e.kind === 'shell-command' && e.params && e.params.agentId === agentOf(n)) })
      return { id: n.id, title: n.title, state: f.state, sessions: f.attempts, changedFiles: results ? results.payload.changed.slice(0, 15) : [], shellCommands: shell, modelRequests: ops.filter((o) => o.agentId === agentOf(n)).length, conflictsBeforeRebase: integrations.filter((e) => e.payload.outcome === 'conflict').length }
    })
    const changed = []
    for (const [p, v] of rc.tree) { const b = rc.baselineTree.get(p); if (!b) changed.push({ path: p, status: 'added' }); else if (b.hash !== v.hash || b.exec !== v.exec) changed.push({ path: p, status: 'modified' }) }
    for (const p of rc.baselineTree.keys()) if (!rc.tree.has(p)) changed.push({ path: p, status: 'deleted' })
    changed.sort((a, b) => (a.path < b.path ? -1 : 1))
    const mergedFiles = evidenceOf(view, INTEGRATION_KIND, attemptId).flatMap((e) => (e.payload.results || []).filter((r) => r.how === 'merged').map((r) => r.path))
    const excerpts = changed.filter((c) => c.status !== 'deleted').slice(0, LIMITS.files).map((c) => { let body = ''; try { body = rc.artifacts.getBlob(rc.tree.get(c.path).hash).toString('utf8').slice(0, LIMITS.fileExcerpt) } catch { body = '(unreadable)' } return { path: c.path, status: c.status, excerpt: body } })
    // key order matters: the prompt clips the serialized digest, so the small decisive facts come first and the bulky excerpts last
    return { controllerObserved: { nodes, integratedChangedFiles: changed.slice(0, LIMITS.listed).map((c) => c.status + ' ' + c.path), filesMergedByTheController: mergedFiles, conflictsDetected: stats.conflicts }, fileExcerpts: { note: 'read by the Controller from the integrated tree (reliable), clipped', files: excerpts } }
  }

  // ── publish ──────────────────────────────────────────────────────────────────────────────────────────────────────
  function publish(rc, view0, integratedTreeDigest) {
    const { host, taskId, attemptId, fp } = rc
    const jstore = host.parts().store
    const prior = view0.effects.filter((e) => e.kind === 'workspace-publish' && e.attemptId === attemptId)
    const done = prior.find((e) => e.state === 'succeeded')
    if (done) return { ok: true, result: done.outcome && done.outcome.result, replayed: true }
    if (prior.some((e) => e.state === 'intended' || e.state === 'held')) return { ok: false, code: 'OUTCOME_UNCERTAIN', message: 'An earlier publish was never settled; the task is held and nothing is retried.' }
    if (prior.length >= 2) return { ok: false, code: 'PUBLISH_FAILED', message: 'Publishing failed twice; nothing more is attempted.', details: { attempts: prior.length } }
    let snapshotDigest
    try { snapshotDigest = snapshots.workspaceDigest(rc.destRoot, typeof host.captureOptions === 'function' ? host.captureOptions(rc.baselineDigest) : { git: false }) } catch (error) { const f = snapshots.captureFailure(error); return { ok: false, code: 'WORKSPACE_INVALID', message: f.message, details: f.details } }
    const view = host.viewOf(taskId)
    const k = prior.length + 1
    fp('parallel:before-publish')
    const intent = jstore.beginEffect(INTERNAL, { taskId, expectedRevision: view.revision, attemptId, expectedAttemptRevision: host.attemptOf(view).revision, opKey: opk(host, taskId, attemptId, 'np-publish-intent-' + k), kind: 'workspace-publish', params: { baselineTreeDigest: W.treeDigest(rc.baselineTree), baselineDigest: snapshotDigest, integratedTreeDigest, planDigest: rc.planDigest, nodes: rc.plan.nodes.length, executorKind: 'nova-parallel' }, replay: { policy: 'never' } })
    fp('parallel:publish-after-intent')
    let result
    try {
      result = IN.publishTree({ destRoot: rc.destRoot, baselineTree: rc.baselineTree, finalTree: rc.tree, store: rc.artifacts, hooks: { beforeOp: (i, total) => fp('parallel:publish-op-' + (i === 0 ? 'first' : i === total - 1 ? 'last' : 'mid')) } })
    } catch (error) {
      if (error && error.name === 'SimulatedCrash') throw error
      const d = (error && error.details) || {}
      const clean = d.rollback === 'complete' || d.rollback === 'not-started'
      jstore.settleEffect(INTERNAL, { taskId, attemptId, opId: intent.opId, opKey: opk(host, taskId, attemptId, 'np-publish-outcome-' + k), outcome: clean ? 'failed' : 'uncertain', result: { code: error && error.code, rollback: d.rollback || null, applied: d.applied || 0 }, ...(clean ? {} : { reason: 'publish-rollback-incomplete' }) })
      return { ok: false, code: clean ? (error.code === 'DESTINATION_CHANGED' ? 'DESTINATION_CHANGED' : 'PUBLISH_FAILED') : 'OUTCOME_UNCERTAIN', message: clean ? 'Publishing was refused or failed and the task workspace was left as it was: ' + text(error && error.message, 160) : 'Publishing failed part-way and could not be fully rolled back; the task is held.', details: { reason: error && error.code, ...d } }
    }
    fp('parallel:publish-before-settle')
    jstore.settleEffect(INTERNAL, { taskId, attemptId, opId: intent.opId, opKey: opk(host, taskId, attemptId, 'np-publish-outcome-' + k), outcome: 'succeeded', result: { writes: result.writes, deletes: result.deletes, digest: result.digest } })
    stats.publishes += 1
    fp('parallel:after-publish')
    return { ok: true, result: { writes: result.writes, deletes: result.deletes, digest: result.digest } }
  }

  // ── held-task resolution hooks (hold-resolution.cjs) ──────────────────────────────────────────────────────────────
  /** What the Controller can observe about a held `workspace-publish`: where the destination is relative to the baseline and the integrated tree. */
  async function classifyHeldEffect(host, view, effect) {
    if (effect.kind !== 'workspace-publish') return null
    try {
      const attemptId = effect.attemptId; const jstore = host.parts().store
      const baseEv = evidenceOf(view, BASELINE_KIND, attemptId).slice(-1)[0]
      if (!baseEv) return { outcome: 'unknown', reason: 'there is no recorded baseline for this attempt', facts: {} }
      const artifacts = W.createArtifactStore(path.join(jstore.root, 'parallel', view.taskId))
      const baselineTree = W.treeOfManifest(artifacts.getJson('manifests', baseEv.payload.manifestDigest))
      const tree = rebuildTree({ baselineTree, artifacts, attemptId, taskId: view.taskId }, view)
      if (W.treeDigest(tree) !== effect.params.integratedTreeDigest) return { outcome: 'unknown', reason: 'the integrated tree rebuilt from the records is not the one this publish named', facts: {} }
      const state = IN.classifyDestination(view.workspace.root, baselineTree, tree)
      const facts = { destination: state, baselineTreeDigest: effect.params.baselineTreeDigest, integratedTreeDigest: effect.params.integratedTreeDigest }
      if (state === 'integrated') return { outcome: 'confirmed-completed', basis: 'destination-equals-integrated-tree', reason: 'the task workspace is exactly the integrated tree: the publish took effect', facts }
      if (state === 'baseline') return { outcome: 'confirmed-failed', basis: 'destination-equals-baseline', reason: 'the task workspace is exactly the baseline: nothing was published', facts }
      let differing = []
      try { differing = IN.diffTrees(W.scanTree(view.workspace.root), tree).slice(0, 20) } catch { differing = [] }
      return { outcome: 'unknown', reason: 'the task workspace is neither the baseline nor the integrated tree (a partial publish, or edited since): restore or inspect it by hand, then abandon the task', facts: { ...facts, differsFromIntegrated: differing } }
    } catch (error) { return { outcome: 'unknown', reason: 'the destination could not be classified: ' + text(error && error.code || error && error.message, 80), facts: {} } }
  }
  /** Every worker node must be accounted for before a Parallel hold is released: no node may still have an unresolved session. */
  function releaseGuard(view) {
    const planEv = evidenceOf(view, PLAN_KIND, view.currentAttemptId).slice(-1)[0]
    if (!planEv) return []
    const blockers = []
    for (const n of planEv.payload.plan.nodes) { const last = sessionsOf(view, view.currentAttemptId, n.id).slice(-1)[0]; if (last && (last.state === 'held' || last.state === 'intended')) blockers.push('worker node ' + n.id + ' still has an unresolved session (' + last.state + ')') }
    return blockers
  }

  return Object.freeze({ strategy: STRATEGY, run, readiness, orchestrationView, classifyHeldEffect, releaseGuard, stats: () => ({ orchestratorCalls: client.stats.orchestratorCalls, ...stats }), maxConcurrent, maxNodes, maxNodeAttempts })
}

module.exports = { createNovaParallel, parseAssessment, planPrompt, nodePrompt, assessPrompt, STRATEGY, PLAN_KIND, DECISION_KIND, BASELINE_KIND, NODE_RESULT_KIND, INTEGRATION_KIND, LIMITS }

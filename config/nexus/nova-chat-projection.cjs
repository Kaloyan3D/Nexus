'use strict'

/**
 * Pure projection of the Controller's own read models (novaTimeline, novaLifecycleStatus, novaGate) into the small set of lifecycle nodes the native DSH conversation
 * shows. It decides nothing: every field is copied from a Controller record, clipped and bounded. This projection NEVER copies worker reasoning, tool calls or messages; a
 * node only links to the worker's own DSH session, which DSH renders natively. (The adapter adds one thing: the closing text of a worker that changed nothing.)
 *
 * One node per timeline stage (execution, Sentry QA, repair handoff, retest) plus `strategy`, the operator `gate`(s) and the final `result`. Keys are stable, so the mirror
 * appends a node once and afterwards only when its content changed.
 */

const NODE_SCHEMA = 'nexus.nova.chat-node/1'
const NODE_TYPE = 'plugin:nexus-nova/node'
/** Node types whose disappearance from the projection means they no longer describe the present (a gate that moved, a failure that was resumed). */
const TRANSIENT = Object.freeze(['gate', 'result'])

const MAX_LIST = 40
const clip = (value, max = 300) => (value === undefined || value === null ? null : (String(value).length > max ? String(value).slice(0, max - 1) + '…' : String(value)))
const short = (value, n = 16) => (value ? String(value).slice(0, n) : null)
const list = (value, max = MAX_LIST) => (Array.isArray(value) ? value.slice(0, max) : [])
const byTime = (a, b) => ((a.firstAt || '~') < (b.firstAt || '~') ? -1 : (a.firstAt || '~') > (b.firstAt || '~') ? 1 : String(a.id).localeCompare(String(b.id)))

const location = (value) => {
  const first = Array.isArray(value) ? value[0] : null
  if (!first) return null
  if (typeof first === 'string') return clip(first, 160)
  const line = first.startLine || first.line
  return clip(String(first.path || first.file || '') + (line ? ':' + line : ''), 160) || null
}
const findingLine = (f, extra = {}) => ({ key: clip(f.key || f.findingKey, 120), title: clip(f.title, 200), severity: f.severity || null, location: location(f.locations), ...extra })

function strategyNode(summary, featureId) {
  const s = summary && summary.strategy
  return {
    key: 'strategy', type: 'strategy',
    body: s
      ? { state: 'selected', featureId, strategy: s.strategy, stage: s.stage || null, forced: Boolean(s.forced), rationale: list(s.rationale, 4).map((r) => clip(r, 320)), rejected: list(s.rejected, 4).map((r) => clip(typeof r === 'string' ? r : r && r.strategy, 60)), policyVersion: s.policyVersion || null }
      : { state: 'routing', featureId },
  }
}

/** The worker sessions of one execution, from the Controller's OWN journal: each `worker-started` record names the DSH session it opened; its outcome record closes it. */
function workersOf(mine) {
  const finished = new Map(mine.filter((e) => e.kind === 'worker-finished' && e.detail).map((e) => [e.detail.opId, e.detail.outcome]))
  const sessions = new Map()
  for (const e of mine) {
    if (e.kind !== 'worker-started' || !e.detail || !e.detail.sessionId) continue
    const named = e.worker && e.worker !== 'engineer' ? 'Worker ' + e.worker : (e.detail.executorKind === 'nova-complex' ? 'Complex worker' : 'Engineer')
    const outcome = finished.get(e.detail.opId)
    // one row per session: a later round of the same session replaces its state
    // the target the Controller authorized for this session, as its durable intent recorded it (records from before it was recorded show none)
    sessions.set(e.detail.sessionId, { sessionId: e.detail.sessionId, label: clip(named, 80), status: outcome === undefined ? 'running' : (outcome === 'succeeded' ? 'finished' : clip(outcome, 40)), ...(e.detail.model ? { model: e.detail.model, reasoningEffort: e.detail.reasoningEffort } : {}) })
  }
  return [...sessions.values()].slice(0, MAX_LIST)
}

function executionNode(stage, events) {
  const mine = events.filter((e) => e.stage === stage.id)
  const sessions = workersOf(mine)
  // the final-QA owner task runs no agent of its own: nothing to show
  if (stage.role === 'owner' && !sessions.length) return null
  const plan = mine.filter((e) => e.detail && Array.isArray(e.detail.structure) && e.detail.structure.length).pop()
  const verdict = mine.filter((e) => e.kind === 'verification-verdict').pop()
  const candidate = mine.filter((e) => e.kind === 'candidate-registered').pop()
  return {
    key: stage.id, type: 'execution',
    body: {
      label: clip(stage.label, 120), role: stage.role, cycle: stage.cycle, status: stage.status, taskId: stage.taskId, sessions,
      plan: plan ? list(plan.detail.structure, 12).map((n) => ({ id: clip(n.id, 48), title: clip(n.title, 120), deps: list(n.deps, 8).map((d) => clip(d, 48)) })) : [],
      checks: list(mine.filter((e) => e.kind === 'check-result'), 12).map((e) => ({ checkId: clip(e.detail.checkId, 48), verdict: e.detail.verdict })),
      verification: verdict ? clip(verdict.detail && (verdict.detail.outcome || verdict.detail.verdict), 40) : null,
      candidate: candidate ? short(candidate.detail.manifestDigest) : null,
    },
  }
}

function sentryRunFacts(mine) {
  const last = (kind) => mine.filter((e) => e.kind === kind).pop()
  const started = last('qa-run-started'); const observed = last('qa-run-status')
  return {
    runId: started ? started.detail.runId : null,
    runStatus: observed ? observed.detail.status : (started ? started.detail.status : null),
    agents: list(mine.filter((e) => e.kind === 'qa-agent'), 12).map((e) => ({ agent: clip(e.agent, 80), status: e.detail.status, model: clip(e.detail.modelId, 80), failure: e.detail.failure ? clip(typeof e.detail.failure === 'string' ? e.detail.failure : e.detail.failure.code || JSON.stringify(e.detail.failure), 160) : null })),
  }
}

function scanNode(stage, events, summary) {
  const mine = events.filter((e) => e.stage === stage.id)
  const last = (kind) => mine.filter((e) => e.kind === kind).pop()
  const planned = last('qa-planned'); const run = sentryRunFacts(mine)
  if (stage.status === 'superseded' && !run.runId) return null
  const result = last('qa-result'); const concluded = last('qa-concluded'); const bound = last('qa-revision-bound') || last('qa-revision-reused')
  const current = new Map(list(summary.findings, 400).map((f) => [f.key, f]))
  const findings = list(mine.filter((e) => e.kind === 'finding-published')).map((e) => {
    const d = e.detail || {}; const now = current.get(d.key) || d
    return findingLine(d, { state: now.state || null, triage: now.triage ? now.triage.class : null })
  })
  return {
    key: stage.id, type: 'scan',
    body: {
      label: clip(stage.label, 120), status: stage.status, final: Boolean(planned && planned.detail.positionKind === 'feature-final'),
      profile: planned ? clip(planned.detail.profile, 80) : null, mode: planned ? planned.detail.mode || null : null, depth: planned ? planned.detail.depth || null : null,
      configuredAgents: planned ? list(planned.detail.agents, 12).map((a) => clip(typeof a === 'string' ? a : a && (a.agentStackId || a.id), 80)) : [],
      ...run,
      result: result ? { outcome: result.detail.outcome, accepted: Boolean(result.detail.accepted), findingCount: result.detail.findingCount } : null,
      disposition: concluded ? concluded.detail.disposition : null, dispositionReason: concluded ? clip(concluded.detail.reason, 240) : null,
      revision: bound ? { revisionId: clip(bound.detail.revisionId, 80), contentHash: short(bound.detail.contentHash), reused: bound.kind === 'qa-revision-reused' } : null,
      findings,
    },
  }
}

function repairNode(stage, events, summary) {
  const mine = events.filter((e) => e.stage === stage.id)
  const handoff = mine.find((e) => e.kind === 'repair-handoff'); const ended = mine.filter((e) => e.kind === 'repair-ended').pop()
  const iteration = list(summary.repairIterations).find((r) => r.cycle === stage.cycle) || {}
  return {
    key: stage.id, type: 'repair',
    body: {
      cycle: stage.cycle, status: stage.status, taskId: iteration.taskId || null, outcome: iteration.outcome || null,
      findings: list(handoff && handoff.detail.findings).map((f) => findingLine(f)),
      changedPaths: list(iteration.changedPaths).map((p) => clip(p, 160)),
      reason: ended ? clip(ended.detail.reason, 240) : null,
    },
  }
}

function retestNode(stage, events, summary) {
  const mine = events.filter((e) => e.stage === stage.id)
  const last = (kind) => mine.filter((e) => e.kind === kind).pop()
  const concluded = last('retest-concluded'); const abandoned = last('retest-abandoned'); const revalidation = last('revalidation-summary')
  const record = list(summary.retests, 200).find((r) => r.retestKey === stage.retestKey) || {}
  const planned = last('retest-planned')
  const purpose = record.purpose || (planned && planned.detail.purpose) || (revalidation ? 'revalidation' : 'retest')
  return {
    key: stage.id, type: 'retest',
    body: {
      // a revalidation asks Sentry about open findings on an unchanged candidate (the timeline's own "evidence-only"); `carrier` says whether the final QA attempt carried it
      label: clip(stage.label, 120), status: stage.status, purpose, evidenceOnly: purpose === 'revalidation', carriedByFinalQa: Boolean(planned && planned.detail.carrier === 'feature-final'),
      ...sentryRunFacts(mine),
      revisionId: concluded ? clip(concluded.detail.revisionId, 80) : null,
      outcome: concluded ? concluded.detail.outcome : null, accepted: concluded ? Boolean(concluded.detail.accepted) : null,
      verdicts: list(mine.filter((e) => e.kind === 'retest-verdict')).map((e) => ({ title: clip(e.detail.title, 200), verdict: e.detail.verdict, findingKey: clip(e.detail.findingKey, 120) })),
      resolved: revalidation ? list(revalidation.detail.resolved).map((r) => clip(r.title, 200)) : [],
      unresolved: revalidation ? list(revalidation.detail.unresolved).map((r) => ({ title: clip(r.title, 200), state: r.state })) : [],
      abandoned: abandoned ? clip(abandoned.detail.reason, 240) : null,
    },
  }
}

function gateNodes(events, gate) {
  const nodes = []
  const decided = new Map()
  for (const e of events) {
    if (e.kind !== 'operator-decision' || !e.detail || !e.detail.gateId) continue
    const d = e.detail
    decided.set(d.gateId, { key: 'gate:' + d.gateId, type: 'gate', body: { gateId: d.gateId, state: 'decided', at: e.at, by: clip(d.actor && d.actor.operatorId, 80), presence: clip(d.actor && d.actor.presence && (d.actor.presence.method || d.actor.presence.provider), 60), title: clip(e.title, 200), results: list(d.results || (d.receipt && d.receipt.results), 8).map((r) => ({ decision: r.decision, ok: Boolean(r.ok), code: r.code || null, grantCycles: r.grantCycles === undefined ? null : r.grantCycles })) } })
  }
  nodes.push(...decided.values())
  if (gate && gate.pending && !decided.has(gate.gateId)) {
    nodes.push({
      key: 'gate:' + gate.gateId, type: 'gate',
      body: {
        gateId: gate.gateId, state: 'pending', kind: gate.kind, expiresAt: gate.expiresAt, expired: Boolean(gate.expired),
        escalations: list(gate.escalations, 8).map((x) => ({ index: x.index, code: x.code, reason: clip(x.reason, 300) })),
        // each blocking record is listed on its own, labelled with the QA run that reported it (two runs may report the same defect)
        findings: list(gate.findings, 20).filter(Boolean).map((f) => findingLine(f, { state: f.state || null, run: f.runId ? String(f.runId).slice(-6) : null })),
      },
    })
  }
  return nodes
}

/** Owner decision 2026-12-03: a feature finished without further repairs ends with what was done and what is still to do (its open findings stay open). */
function finishedNode(summary, status, events) {
  const fin = summary.finishedOpen || (status && status.decision && status.decision.outcome === 'finished-open' ? status.decision : null) || {}
  const plans = events.filter((e) => e.detail && Array.isArray(e.detail.structure) && e.detail.structure.length)
  const built = plans.length ? list(plans[plans.length - 1].detail.structure, 12).map((n) => clip(n.title, 160)).filter(Boolean) : []
  const passed = [...new Set(list(summary.checks, 200).filter((c) => c.verdict === 'pass' || c.verdict === 'passed').map((c) => clip(c.checkId, 48)))]
  const fixed = list(summary.findings, 400).filter((f) => f.state === 'resolved-by-retest').map((f) => findingLine(f))
  const repaired = [...new Set(list(summary.repairIterations, 20).flatMap((r) => list(r.changedPaths, 60)))].slice(0, MAX_LIST).map((p) => clip(p, 160))
  const open = list(summary.unresolvedFindings, 20).map((f) => findingLine(f, { state: f.state || null }))
  // what the Controller could not get done (N03 repairs used up or without progress, budget ran out): reported as skipped, with the cause
  const skipped = list(fin.skipped, 32).map((x, i) => ({ key: 'skipped-' + (i + 1), title: clip(x.title, 300), severity: x.severity || null, location: x.location ? clip(x.location, 200) : null, source: x.source === 'check' ? 'check' : 'review' }))
  const all = [...skipped, ...open]
  const nextPrompt = all.length
    ? clip('Continue the previous work in this workspace. Still to fix:\n' + all.map((f, i) => (i + 1) + '. ' + (f.title || f.key) + (f.location ? ' (' + f.location + ')' : '') + (f.severity ? ' [' + f.severity + ']' : '')).join('\n'), 2000)
    : null
  return {
    key: 'result', type: 'result',
    body: {
      state: 'finished-open', by: clip(fin.by || (fin.authority && (fin.authority.operatorId || fin.authority.kind)), 80), at: fin.at || null, reason: clip(fin.reason, 300), cause: fin.cause ? clip(fin.cause, 60) : null, planVerified: fin.planVerified === true, skipped,
      done: { built, checksPassed: passed, fixed, repairIterations: list(summary.repairIterations, 20).length, repairedPaths: repaired },
      stillToDo: open, nextPrompt,
    },
  }
}

function resultNode(summary, status, events = []) {
  if (summary.finishedOpen || (status && status.phase === 'finished-open')) return finishedNode(summary, status, events)
  const decision = summary.decision
  if (decision) {
    return {
      key: 'result', type: 'result',
      body: {
        state: decision.outcome === 'accepted' ? 'accepted' : 'refused', authority: clip(decision.authority && (decision.authority.kind || decision.authority), 60), at: decision.at || null,
        reason: clip(decision.reason, 300), cleanAcceptance: Boolean(summary.cleanAcceptance), finalTreeDigest: short(decision.finalTreeDigest),
        unresolved: list(summary.unresolvedFindings, 20).map((f) => findingLine(f, { state: f.state || null })), acceptance: summary.acceptance || null, residual: list(summary.residualFindings, 20).map((f) => findingLine(f, { state: f.state || null })), acknowledged: list(summary.operatorAcknowledgements, 20).length, repairIterations: list(summary.repairIterations, 20).length,
      },
    }
  }
  const phase = status && status.phase
  if (!['failed', 'held', 'blocked', 'integrity-error'].includes(phase) && summary.outcome !== 'cancelled') return null
  const reason = (status && status.reason) || summary.driver || null
  return { key: 'result', type: 'result', body: { state: summary.outcome === 'cancelled' ? 'cancelled' : phase, code: reason ? clip(reason.code, 80) : null, message: reason ? clip(reason.message, 400) : null } }
}

/** @returns the ordered nodes for one lifecycle: strategy first, then every stage in order of first record, then gates and the result. */
function projectChatNodes({ featureId, timeline, status = null, gate = null }) {
  const summary = (timeline && timeline.summary) || {}
  const events = list(timeline && timeline.events, Number.MAX_SAFE_INTEGER)
  const nodes = [strategyNode(summary, featureId)]
  for (const stage of [...list(timeline && timeline.stages, 200)].sort(byTime)) {
    let node = null
    if (stage.kind === 'nexus') node = executionNode(stage, events)
    else if (stage.kind === 'repair') node = repairNode(stage, events, summary)
    else if (stage.kind === 'sentry' && stage.retestKey) node = retestNode(stage, events, summary)
    else if (stage.kind === 'sentry') node = scanNode(stage, events, summary)
    if (node) nodes.push(node)
  }
  nodes.push(...gateNodes(events, gate))
  const result = resultNode(summary, status, events)
  if (result) nodes.push(result)
  return nodes
}

module.exports = { projectChatNodes, NODE_SCHEMA, NODE_TYPE, TRANSIENT }

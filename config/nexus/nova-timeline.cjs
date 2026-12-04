'use strict'

/**
 * nexus/nova-timeline — PURE projection of the durable execution histories into the model the execution dashboard renders.
 *
 * Input: validated records of Nova task journals and (optionally) one Sentry feature ledger (see execution-records.cjs). No I/O, no clock, no model.
 * Output: { events, stages, summary } where
 *   - every event is derived from exactly ONE durable record (`id` = `<source>#<seq>`, plus a `:<part>` suffix for the agents/findings/verdicts a single
 *     record carries), so nothing is invented: no thoughts, no progress percentages, no file action that is not in a record;
 *   - events carry their journal/ledger `source` and `seq`, so a client can de-duplicate by `id` and resume by per-source `seq`;
 *   - stages group events into the lifecycle the user follows (Nexus execution, Sentry baseline QA, repair handoff/iteration, retest, final QA, Controller
 *     decisions) and are derived from record identities (attempt key, retest key, repair cycle, owner binding), never guessed;
 *   - the summary is the authoritative end state: the Controller's acceptance decision (only a recorded `feature_accepted`/`feature_rejected` counts),
 *     the exact final revision, completed checks, unresolved findings and operator acknowledgements.
 * Free-form model text (finding descriptions) is carried as plain strings clipped here; the renderer must treat it as text, never as markup.
 */

const SCHEMA = 'nexus.execution-timeline/1'
const short = (v, n = 16) => clip(v, n)
const clip = (v, n = 400) => { const s = v === undefined || v === null ? '' : String(v); return s.length > n ? s.slice(0, n) + '…' : s }
const SEVERITY_OF_FINDING = Object.freeze({ critical: 'error', high: 'error', medium: 'warn', low: 'info', info: 'info' })
const VERDICT_SEVERITY = Object.freeze({ no_longer_reproduces: 'ok', still_reproduces: 'error', cannot_tell: 'warn', inconclusive: 'warn' })

/** Trust class of a Controller-side source: all three are hash-chained append-only records the Controller writes and replays through its own integrity checks. */
const trustOf = (source) => (source.startsWith('journal:') ? 'controller-journal-hash-chained' : source.startsWith('ledger:') ? 'controller-ledger-hash-chained' : 'controller-lifecycle-log-hash-chained')

const cmp = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.source < b.source ? -1 : a.source > b.source ? 1 : a.seq - b.seq || String(a.id).localeCompare(String(b.id)))

function project({ journals = {}, ledgers = {}, lifecycles = {} } = {}) {
  const events = []
  const problems = []
  const stageMeta = new Map()          // stageId -> { id, kind, label, lane, taskId?, attemptKey?, retestKey?, cycle? }
  const taskRole = new Map()           // taskId -> { role, label, cycle? }
  const findings = new Map()           // key -> summary
  const runStage = new Map()           // runId -> stageId
  const runInfo = new Map()
  const attemptInfo = new Map()        // attemptKey -> { positionKind, profile, label }
  const stageStatus = new Map()
  const retests = []; const repairs = []; const acks = []; const holds = []; const escalations = []; const attemptKind = new Map()   // attemptKey -> position kind (a retest carried by a feature-final attempt is an evidence-only revalidation)
  let decision = null; let strategy = null; let finalAttemptKey = null
  const taskState = new Map()

  const stage = (meta) => { if (!stageMeta.has(meta.id)) stageMeta.set(meta.id, meta); return meta.id }
  const push = (source, rec, e) => { events.push({ id: source + '#' + rec.seq + (e.part ? ':' + e.part : ''), source, seq: rec.seq, at: rec.at, recordType: rec.type, trust: trustOf(source), lane: 'nexus', severity: 'info', technical: false, ...e }) }

  // ── pre-pass over the ledger: roles of tasks, attempts, runs ──
  for (const [featureId, l] of Object.entries(ledgers)) {
    if (!l || !l.ok) { problems.push({ source: 'ledger:' + featureId, problem: l ? l.problem : 'missing', detail: l && l.detail || null }); continue }
    for (const r of l.records) {
      if (r.type === 'task_registered' && !taskRole.has(r.taskId)) taskRole.set(r.taskId, { role: 'initial', label: 'Nexus execution' })
      if (r.type === 'repair_task_bound') taskRole.set(r.taskId, { role: 'repair', label: 'Nexus repair — iteration ' + r.cycle, cycle: r.cycle })
      if (r.type === 'owner_bound') taskRole.set(r.taskId, { role: 'owner', label: 'Final QA owner task' })
      if (r.type === 'plan_recorded') attemptInfo.set(r.attemptKey, { positionKind: r.positionKind, profile: r.profile, taskId: r.taskId })
      if (r.type === 'run_registered') runStage.set(r.runId, 'qa:' + r.attemptKey)
      if (r.type === 'retest_run_registered') runStage.set(r.runId, 'retest:' + r.retestKey)
    }
  }
  const qaLabel = (attemptKey) => { const a = attemptInfo.get(attemptKey) || {}; const p = a.profile ? ' (' + a.profile + ')' : ''; return a.positionKind === 'feature-final' ? 'Sentry final QA' + p : a.positionKind === 'feature-first' ? 'Sentry QA — baseline' + p : 'Sentry QA — repaired candidate' + p }

  // ── Nova task journals ──
  for (const [taskId, j] of Object.entries(journals)) {
    if (!j || !j.ok) { problems.push({ source: 'journal:' + taskId, problem: j ? j.problem : 'missing', detail: j && j.detail || null }); continue }
    const source = 'journal:' + taskId; const role = taskRole.get(taskId) || { role: 'initial', label: 'Nexus execution' }
    const stageId = stage({ id: 'task:' + taskId, kind: 'nexus', label: role.label, lane: role.role === 'repair' ? 'repair' : 'nexus', taskId, role: role.role, cycle: role.cycle })
    const intents = new Map()
    taskState.set(taskId, { state: j.state, hold: j.hold, health: j.health, createdAt: (j.records[0] && j.records[0].at) || '' })
    for (const r of j.records) {
      const base = { stage: stageId, taskId }
      switch (r.type) {
        case 'task_created': push(source, r, { ...base, kind: 'task-submitted', title: 'Task submitted', detail: { prompt: clip(r.request && r.request.prompt, 700), mode: r.mode, taskId } }); break
        case 'attempt_opened': push(source, r, { ...base, kind: 'attempt-opened', title: 'Attempt ' + r.ordinal + ' opened', technical: true, detail: { attemptId: r.attemptId } }); break
        case 'budget_allocated': push(source, r, { ...base, kind: 'budget-allocated', title: 'Budget allocated', technical: true, detail: { owner: r.ownerAgentId, limits: r.limits } }); break
        case 'effect_intent': {
          const p = r.params || {}
          const worker = r.kind === 'agent-session' ? (/^np-intent-(.+?)-\d+$/.exec(r.opKey || '') || [])[1] || 'engineer' : null
          intents.set(r.opId, { kind: r.kind, worker })
          if (r.kind === 'agent-session') push(source, r, { ...base, kind: 'worker-started', worker, title: 'Worker started' + (worker && worker !== 'engineer' ? ': ' + worker : ''), detail: { opId: r.opId, executorKind: p.executorKind, sessionId: p.sessionId, preset: p.preset, ...(p.target ? { model: clip(p.target.provider + '/' + p.target.model, 120), reasoningEffort: p.target.reasoningEffort ? clip(p.target.reasoningEffort, 20) : null } : {}) } })
          else if (/^sentry-/.test(r.kind)) push(source, r, { ...base, lane: 'sentry', kind: 'sentry-effect-intent', technical: true, title: 'Controller issues ' + r.kind, detail: { opId: r.opId } })
          else if (r.kind === 'model-permit') push(source, r, { ...base, kind: 'model-request-admitted', technical: true, title: 'Model request admitted', detail: { opId: r.opId, role: p.role, operation: p.operation } })
          else if (r.kind === 'shell-command') push(source, r, { ...base, kind: 'tool-started', title: 'Command run by agent ' + (p.agentId || '?') + ' (' + (p.commandChars || '?') + ' characters)', detail: { opId: r.opId, callId: p.callId, agent: p.agentId, workdir: p.workdir, confinement: p.confinement, commandDigest: short(p.commandDigest, 24), note: 'The Controller records the command by digest and length, never its text.' } })
          else push(source, r, { ...base, kind: 'tool-started', title: 'Tool execution: ' + r.kind, detail: { opId: r.opId, params: Object.keys(p) } })
          break
        }
        case 'effect_outcome': {
          const i = intents.get(r.opId) || { kind: 'effect', worker: null }
          const sev = r.outcome === 'succeeded' ? 'ok' : r.outcome === 'failed' ? 'error' : 'warn'
          const tech = i.kind === 'model-permit' || /^sentry-/.test(i.kind)
          push(source, r, { ...base, lane: /^sentry-/.test(i.kind) ? 'sentry' : 'nexus', kind: i.kind === 'agent-session' ? 'worker-finished' : 'tool-finished', worker: i.worker || undefined, technical: tech, severity: sev, title: (i.kind === 'agent-session' ? 'Worker' : i.kind) + ' ' + r.outcome, detail: { opId: r.opId, outcome: r.outcome, usage: r.result && r.result.usage ? { tokens: r.result.usage.tokens, source: r.result.usage.tokens && r.result.usage.tokens.source } : undefined, issues: r.result && r.result.issues && r.result.issues.length ? r.result.issues.slice(0, 5) : undefined } })
          break
        }
        case 'candidate_registered': push(source, r, { ...base, kind: 'candidate-registered', title: 'Candidate revision registered', detail: { candidateId: r.candidateId, manifestDigest: r.manifestDigest, snapshotDigest: r.identity && r.identity.snapshotDigest } }); break
        case 'state_transition': push(source, r, { ...base, lane: 'controller', kind: 'state', severity: r.to === 'held' ? 'warn' : (r.to === 'interrupted' ? 'error' : 'info'), title: 'Controller state: ' + r.from + ' → ' + r.to, detail: { from: r.from, to: r.to, reason: r.reason || null } }); break
        case 'verification_planned': push(source, r, { ...base, kind: 'verification-planned', title: 'Verification planned', detail: { planId: r.planId, candidateId: r.candidateId, checks: (r.checks || []).map((c) => (typeof c === 'string' ? c : c.checkId || c.id)) } }); break
        case 'verification_verdict': push(source, r, { ...base, lane: 'controller', kind: 'verification-verdict', severity: r.outcome === 'passed' ? 'ok' : 'error', title: 'Verification verdict: ' + r.outcome, detail: { planId: r.planId, outcome: r.outcome, reviewDisposition: r.reviewDisposition, reasons: r.reasons || [], results: (r.results || []).map((x) => ({ checkId: x.checkId, outcome: x.outcome, required: x.required })) } }); break
        case 'completion_decided': push(source, r, { ...base, lane: 'controller', kind: 'completion', severity: r.stage === 'complete' ? 'ok' : 'info', title: 'Completion ' + r.stage + (r.to ? ' (' + r.to + ')' : ''), detail: { stage: r.stage, from: r.from, to: r.to, candidateId: r.candidateId, snapshotDigest: r.snapshotDigest } }); break
        case 'hold_released': push(source, r, { ...base, lane: 'controller', kind: 'hold-released', severity: 'warn', title: 'Hold released', detail: { by: r.by, reason: clip(r.reason, 300) } }); break
        case 'effect_conflict': case 'effect_resolution': push(source, r, { ...base, lane: 'controller', kind: r.type === 'effect_conflict' ? 'effect-conflict' : 'effect-resolution', severity: 'warn', title: r.type === 'effect_conflict' ? 'Effect conflict recorded' : 'Uncertain effect resolved', detail: { opId: r.opId, resolution: r.resolution, reason: clip(r.reason, 300) } }); break
        case 'integrity_event': push(source, r, { ...base, lane: 'controller', kind: 'integrity-event', severity: 'warn', title: 'Integrity event: ' + (r.kind || 'recorded'), detail: { kind: r.kind, details: r.details } }); break
        case 'evidence_recorded': {
          const ev = r.evidence || {}; const p = ev.payload || {}; const k = ev.kind
          if (k === 'strategy-decision') {
            push(source, r, { ...base, lane: 'controller', kind: 'strategy-decision', severity: 'info', title: 'Strategy selected: ' + p.strategy, detail: { strategy: p.strategy, executorKind: p.executorKind, stage: p.stage, forced: Boolean(p.forced), rationale: (p.rationale || []).slice(0, 12).map((x) => clip(x, 500)), rejected: Object.keys(p.rejected || {}), policyVersion: p.policyVersion, selectedRoutes: p.routes && p.routes.selected, classifier: p.classifier ? { recommendedStrategy: p.classifier.recommendedStrategy || null, agreement: p.classifier.agreement } : null } })
          } else if (k === 'strategy-classification') push(source, r, { ...base, lane: 'controller', kind: 'strategy-classification', severity: p.outcome === 'valid' ? 'info' : 'warn', title: p.outcome === 'valid' || !p.outcome ? 'Task classified' : 'Task classification ' + p.outcome + (p.reason ? ' (' + clip(p.reason, 60) + '): the conservative choice applies' : ''), detail: { recommendedStrategy: p.recommendedStrategy || null, outcome: p.outcome || null, model: p.model || null, reason: p.reason || null, reasonDetail: p.reasonDetail ? { rejected: (p.reasonDetail.rejected || []).slice(0, 3).map((x) => ({ kind: clip(x && x.kind, 60), sample: clip(x && x.sample, 60) })) } : null, usage: p.usage || null } })
          else if (k === 'strategy-refusal') push(source, r, { ...base, lane: 'controller', kind: 'strategy-refusal', severity: 'error', title: 'Strategy selection refused', detail: { reasons: (p.reasons || []).slice(0, 8).map((x) => clip(x, 300)) } })
          else if (k === 'orchestration-plan' || k === 'orchestration-decision' || /^parallel-/.test(k || '')) {
            // only what the driver RECORDED is shown: a Complex plan is an ordered list of steps (no dependencies recorded), a Parallel plan a node graph with dependencies, an assessment a round with its decision
            const plan = p.plan && typeof p.plan === 'object' ? p.plan : null
            const nodes = p.nodes || p.units || p.stages || (plan && (plan.nodes || plan.stages)) || (plan && plan.steps) || null
            const node = p.nodeId || p.node || (p.result && p.result.nodeId) || null
            const isPlan = k === 'orchestration-plan'; const isAssess = k === 'orchestration-decision'
            const strs = (a, n, m) => (Array.isArray(a) ? a.slice(0, n).map((x) => clip(typeof x === 'string' ? x : x && (x.title || x.text || x.criterion) || '', m)).filter(Boolean) : undefined)
            push(source, r, { ...base, kind: k, worker: typeof node === 'string' ? node : undefined, severity: isAssess && p.forcedByLimit ? 'warn' : 'info', title: isPlan ? 'Orchestrator plan' + (Array.isArray(nodes) ? ': ' + nodes.length + (plan && plan.steps && !plan.nodes ? ' ordered step(s)' : ' node(s)') : '') : isAssess ? 'Orchestrator assessment, round ' + (p.round === undefined ? '?' : p.round) + ': ' + clip(p.decision, 40) + (p.forcedByLimit ? ' (forced by the round limit)' : '') : k.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()),
              detail: { structure: Array.isArray(nodes) ? nodes.slice(0, 40).map((n) => ({ id: n.id || n.nodeId || n.name || null, deps: n.deps || n.dependsOn || n.after || [], title: clip(n.title || n.goal || n.description || '', 160), detail: n.detail ? clip(n.detail, 300) : undefined, paths: Array.isArray(n.paths) ? n.paths.slice(0, 8).map((x) => clip(x, 120)) : undefined, role: n.role ? clip(n.role, 32) : undefined })) : undefined, dependenciesRecorded: Array.isArray(nodes) ? nodes.some((n) => (n.deps || n.dependsOn || n.after || []).length > 0) : undefined,
                summary: plan && plan.summary ? clip(plan.summary, 600) : undefined, acceptance: plan ? strs(plan.acceptance, 8, 200) : undefined, risks: plan ? strs(plan.risks, 8, 200) : undefined,
                round: isAssess ? p.round : undefined, decision: isAssess ? clip(p.decision, 40) : undefined, reason: isAssess ? clip(p.reason, 500) : undefined, guidance: isAssess && p.guidance ? clip(p.guidance, 500) : undefined, forcedByLimit: isAssess ? Boolean(p.forcedByLimit) : undefined, model: p.model ? clip((p.model.provider || '') + '/' + (p.model.model || ''), 80) : undefined, payloadKeys: Object.keys(p).slice(0, 24) } })
          } else if (k === 'check-started' || k === 'check-result') push(source, r, { ...base, kind: k, severity: k === 'check-result' ? (ev.verdict === 'pass' ? 'ok' : 'error') : 'info', title: (k === 'check-started' ? 'Check started: ' : 'Check ' + (ev.verdict || 'result') + ': ') + (p.checkId || ''), detail: { checkId: p.checkId, checkKind: p.kind, verdict: ev.verdict || null, planId: p.planId, candidateId: ev.candidateId } })
          else if (/^sentry-/.test(k || '')) push(source, r, { ...base, lane: 'sentry', kind: k, technical: true, title: 'Controller records ' + k, detail: { disposition: p.disposition, profile: p.profile, reason: clip(p.reason, 200) } })
          else push(source, r, { ...base, kind: 'evidence', technical: true, title: 'Evidence: ' + (k || 'unknown'), detail: { evidenceKind: k, class: ev.class, verdict: ev.verdict || null } })
          break
        }
        default: push(source, r, { ...base, kind: r.type, technical: true, title: r.type, detail: {} })
      }
    }
  }

  // ── Sentry feature ledger(s) ──
  for (const [featureId, l] of Object.entries(ledgers)) {
    if (!l || !l.ok) continue
    const source = 'ledger:' + featureId
    const featureStage = stage({ id: 'controller:' + featureId, kind: 'controller', label: 'Controller decisions', lane: 'controller' })
    const qa = (attemptKey) => stage({ id: 'qa:' + attemptKey, kind: 'sentry', label: qaLabel(attemptKey), lane: 'sentry', attemptKey })
    for (const r of l.records) {
      switch (r.type) {
        case 'feature_created': push(source, r, { stage: featureStage, lane: 'controller', kind: 'feature-created', title: 'Feature verification ledger opened', detail: { featureId } }); break
        case 'task_registered': push(source, r, { stage: featureStage, lane: 'controller', kind: 'task-registered', technical: true, title: 'Task registered in the feature', detail: { taskId: r.taskId } }); break
        case 'lease_acquired': case 'lease_released': case 'lease_taken_over': push(source, r, { stage: featureStage, lane: 'sentry', kind: r.type.replace('_', '-'), technical: true, title: r.type.replace(/_/g, ' '), detail: { holder: r.holder, purpose: r.purpose } }); break
        case 'plan_recorded': { attemptKind.set(r.attemptKey, r.positionKind); const sid = qa(r.attemptKey); push(source, r, { stage: sid, lane: 'sentry', kind: 'qa-planned', title: 'Sentry QA planned: ' + r.profile + (r.positionKind === 'feature-final' ? ' (final)' : ''), detail: { profile: r.profile, positionKind: r.positionKind, candidate: r.candidate, taskId: r.taskId, agents: r.plan && r.plan.agents || undefined, mode: r.plan && r.plan.mode, depth: r.plan && r.plan.depth, paths: r.plan && r.plan.paths } }); break }
        case 'effect_intent': { const sid = r.attemptKey ? qa(r.attemptKey) : featureStage; push(source, r, { stage: r.retestKey ? 'retest:' + r.retestKey : sid, lane: 'sentry', kind: 'qa-command-intent', technical: !/^run-/.test(r.kind), title: 'Controller → Sentry: ' + r.kind, detail: { kind: r.kind, retestKey: r.retestKey } }); break }
        case 'effect_outcome': push(source, r, { stage: featureStage, lane: 'sentry', kind: 'qa-command-outcome', technical: true, severity: r.outcome === 'succeeded' ? 'ok' : r.outcome === 'failed' ? 'error' : 'warn', title: 'Sentry command ' + r.outcome, detail: { outcome: r.outcome, reason: clip(r.reason, 200) } }); break
        case 'revision_bound': { const sid = qa(r.attemptKey); push(source, r, { stage: sid, lane: 'sentry', kind: 'qa-revision-bound', title: 'Candidate imported as Sentry revision', severity: r.hashMatches === false ? 'error' : 'info', detail: { revisionId: r.revisionId, projectId: r.projectId, contentHash: r.contentHash, expectedHash: r.expectedHash, hashMatches: r.hashMatches } }); break }
        case 'revision_reused': push(source, r, { stage: qa(r.attemptKey), lane: 'sentry', kind: 'qa-revision-reused', technical: true, title: 'Sentry revision reused', detail: { revisionId: r.revisionId } }); break
        case 'project_bound': push(source, r, { stage: featureStage, lane: 'sentry', kind: 'project-bound', technical: true, title: 'Sentry project bound', detail: { projectId: r.projectId } }); break
        case 'run_registered': { const sid = qa(r.attemptKey); runInfo.set(r.runId, { attemptKey: r.attemptKey }); push(source, r, { stage: sid, lane: 'sentry', kind: 'qa-run-started', title: 'Sentry QA run started (' + r.mode + '/' + r.depth + ')', detail: { runId: r.runId, revisionId: r.revisionId, mode: r.mode, depth: r.depth, status: r.status } }); break }
        case 'retest_run_registered': push(source, r, { stage: 'retest:' + r.retestKey, lane: 'sentry', kind: 'qa-run-started', title: 'Sentry retest run started', detail: { runId: r.runId, status: r.status, retestKey: r.retestKey } }); break
        case 'run_observed': push(source, r, { stage: runStage.get(r.runId) || featureStage, lane: 'sentry', kind: 'qa-run-status', severity: r.status === 'failed' ? 'error' : r.status === 'completed' ? 'ok' : 'info', title: 'Sentry run status: ' + r.status, detail: { runId: r.runId, status: r.status } }); break
        case 'evidence_ingested': {
          const sid = qa(r.attemptKey); const agents = r.agents || []
          for (const f of r.findings || []) findings.set(r.runId + ':' + f.findingId, { key: r.runId + ':' + f.findingId, runId: r.runId, title: clip(f.title, 200), severity: f.severity, confidence: f.confidence, category: f.category, agent: f.sourceAgentStackId, locations: (f.locations || []).slice(0, 6), evidenceIds: (f.evidenceIds || []).slice(0, 12), description: clip(f.description, 600), expectedBehavior: clip(f.expectedBehavior, 300), actualBehavior: clip(f.actualBehavior, 300), reproductionSteps: (f.reproductionSteps || []).slice(0, 8).map((x) => clip(x, 200)), rootCause: f.rootCause ? clip(f.rootCause, 300) : null, recommendedFix: f.recommendedFix ? clip(f.recommendedFix, 300) : null, state: 'outstanding', triage: null, attemptKey: r.attemptKey, revisionId: null })
          push(source, r, { stage: sid, lane: 'sentry', kind: 'qa-result', severity: r.accepted ? 'ok' : 'warn', title: 'Sentry QA result: ' + r.outcome + (r.accepted ? ' (evidence accepted)' : ' (evidence NOT accepted)'), detail: { runId: r.runId, outcome: r.outcome, accepted: r.accepted, evidenceClass: r.evidenceClass, digest: r.digest, findingCount: (r.findings || []).length, agentRunCount: agents.length, reasons: r.reasons || [], facts: r.facts } })
          for (const a of agents) push(source, r, { part: 'agent:' + a.agentRunId, stage: sid, lane: 'sentry', kind: 'qa-agent', agent: a.agentStackId, severity: a.status === 'completed' ? 'ok' : a.failure ? 'error' : 'warn', title: 'QA agent ' + a.agentStackId + ': ' + a.status, detail: { agentRunId: a.agentRunId, status: a.status, adapterId: a.adapterId, provider: a.provider, modelId: a.modelId, evidenceClass: a.class, failure: a.failure, usage: a.usage } })
          for (const f of r.findings || []) push(source, r, { part: 'finding:' + f.findingId, stage: sid, lane: 'sentry', kind: 'finding-published', agent: f.sourceAgentStackId, severity: SEVERITY_OF_FINDING[f.severity] || 'info', title: 'Finding (' + f.severity + '): ' + clip(f.title, 160), detail: findings.get(r.runId + ':' + f.findingId) })
          break
        }
        case 'findings_triaged': for (const en of r.entries || []) { const f = findings.get(en.key); if (f) f.triage = { class: en.class, reasons: en.reasons, duplicateOf: en.duplicateOf }; push(source, r, { part: 'triage:' + en.key, stage: (f && 'qa:' + f.attemptKey) || featureStage, lane: 'controller', kind: 'finding-triaged', title: 'Finding triaged: ' + en.class, detail: { findingKey: en.key, title: f && f.title, class: en.class, reasons: en.reasons, duplicateOf: en.duplicateOf, policyVersion: r.policyVersion } }) } break
        case 'verification_concluded': push(source, r, { stage: qa(r.attemptKey), lane: 'controller', kind: 'qa-concluded', severity: ['evidence-accepted', 'not-required'].includes(r.disposition) ? 'ok' : 'warn', title: 'QA verification concluded: ' + r.disposition, detail: { disposition: r.disposition, reason: clip(r.reason, 300) } }); break
        case 'candidate_accepted': push(source, r, { stage: qa(r.attemptKey), lane: 'controller', kind: 'candidate-accepted', severity: 'ok', title: 'Candidate accepted into the feature baseline', detail: { n03: r.n03 && r.n03.outcome } }); break
        case 'candidate_rejected': push(source, r, { stage: qa(r.attemptKey), lane: 'controller', kind: 'candidate-rejected', severity: 'error', title: 'Candidate rejected', detail: { reason: clip(r.reason, 300) } }); break
        case 'hold_marked': holds.push({ index: holds.length, reason: r.reason, seq: r.seq, cleared: null }); push(source, r, { stage: qa(r.attemptKey), lane: 'controller', kind: 'hold-marked', severity: 'warn', title: 'Verification held', detail: { reason: clip(r.reason, 300) } }); break
        case 'hold_cleared': { const h = holds[r.index]; if (h) h.cleared = { by: r.by, reason: r.reason }; push(source, r, { stage: featureStage, lane: 'controller', kind: 'hold-cleared', severity: 'warn', title: 'Hold cleared by operator ' + (r.by && r.by.operatorId), detail: { by: r.by, reason: clip(r.reason, 300) } }); break }
        case 'repair_cycle_started': {
          const sid = stage({ id: 'repair:' + r.cycle, kind: 'repair', label: 'Repair iteration ' + r.cycle, lane: 'repair', cycle: r.cycle })
          const assigned = (r.findingKeys || []).map((k) => { const f = findings.get(k); return { findingKey: k, title: f && f.title, severity: f && f.severity, locations: f && f.locations } })
          repairs.push({ cycle: r.cycle, findingKeys: r.findingKeys || [], status: 'started', taskId: null, outcome: null, changedPaths: [] })
          push(source, r, { stage: sid, lane: 'repair', kind: 'repair-handoff', severity: 'warn', title: 'Handoff to Nexus: ' + assigned.length + ' finding(s) assigned for repair (iteration ' + r.cycle + ')', detail: { cycle: r.cycle, findings: assigned, baseAttemptKey: r.baseAttemptKey, allowanceDigest: r.allowanceDigest, briefDigest: r.briefDigest, limits: r.limits } })
          break
        }
        case 'repair_task_bound': { const x = repairs.find((c) => c.cycle === r.cycle); if (x) x.taskId = r.taskId; push(source, r, { stage: 'repair:' + r.cycle, lane: 'repair', kind: 'repair-nexus-resumed', title: 'Nexus resumed: repair task for iteration ' + r.cycle, detail: { cycle: r.cycle, taskId: r.taskId, workspaceDigest: r.workspaceDigest } }); break }
        case 'repair_candidate_recorded': { const x = repairs.find((c) => c.cycle === r.cycle); if (x) x.changedPaths = r.changedPaths || []; push(source, r, { stage: 'repair:' + r.cycle, lane: 'repair', kind: 'repair-candidate', severity: (r.violations || []).length ? 'error' : 'info', title: 'Repair candidate recorded: ' + (r.changedPaths || []).length + ' file(s) changed', detail: { cycle: r.cycle, changedPaths: r.changedPaths, diffDigest: r.diffDigest, violations: r.violations, candidate: r.candidate } }); break }
        case 'repair_cycle_ended': { const x = repairs.find((c) => c.cycle === r.cycle); if (x) { x.status = 'ended'; x.outcome = r.outcome; x.changedPaths = r.changedPaths || x.changedPaths; x.attemptKey = r.attemptKey || null }; push(source, r, { stage: 'repair:' + r.cycle, lane: 'repair', kind: 'repair-ended', severity: r.outcome === 'verified' ? 'ok' : 'error', title: 'Repair iteration ' + r.cycle + ': ' + r.outcome, detail: { cycle: r.cycle, outcome: r.outcome, reason: clip(r.reason, 300), changedPaths: r.changedPaths, attemptKey: r.attemptKey, usage: r.usage } }); break }
        case 'retest_planned': { const own = repairs.find((c) => c.attemptKey && c.attemptKey === r.attemptKey); const itemKeys = (r.items || []).map((i) => i.runId + ':' + i.findingId); const reval = (Boolean(own) && !itemKeys.some((k) => (own.findingKeys || []).includes(k))) || attemptKind.get(r.attemptKey) === 'feature-final'; const sid = stage({ id: 'retest:' + r.retestKey, kind: 'sentry', label: reval ? 'Sentry revalidation' : 'Sentry retest', lane: 'sentry', retestKey: r.retestKey }); retests.push({ retestKey: r.retestKey, revisionId: r.revisionId, items: r.items, who: r.who, agents: r.agents, outcome: null, verdicts: [], purpose: reval ? 'revalidation' : 'retest' }); push(source, r, { stage: sid, lane: 'sentry', kind: 'retest-planned', title: (reval ? 'Revalidation (evidence-only) planned for ' : 'Retest planned for ') + (r.items || []).length + ' finding(s)', detail: { retestKey: r.retestKey, purpose: reval ? 'revalidation' : 'retest', carrier: attemptKind.get(r.attemptKey) || null, attemptKey: r.attemptKey, revisionId: r.revisionId, contentHash: r.contentHash, items: r.items, findings: itemKeys.map((k) => { const f = findings.get(k); return { findingKey: k, title: f && f.title, severity: f && f.severity, state: f && f.state } }), who: r.who, agents: r.agents } }); break }
        case 'retest_concluded': {
          const x = retests.find((t) => t.retestKey === r.retestKey); if (x) { x.outcome = r.outcome; x.accepted = r.accepted; x.verdicts = (r.verdicts || []).map((v) => ({ findingId: v.findingId, sourceRunId: v.sourceRunId, verdict: v.verdict })) }
          const sid = 'retest:' + r.retestKey
          push(source, r, { stage: sid, lane: 'sentry', kind: 'retest-concluded', severity: r.accepted ? 'ok' : 'warn', title: 'Retest concluded: ' + r.outcome + (r.accepted ? '' : ' (evidence NOT accepted)'), detail: { retestKey: r.retestKey, runId: r.runId, revisionId: r.revisionId, outcome: r.outcome, accepted: r.accepted, evidenceClass: r.evidenceClass, reasons: r.reasons } })
          for (const a of r.agents || []) push(source, r, { part: 'agent:' + a.agentRunId, stage: sid, lane: 'sentry', kind: 'qa-agent', agent: a.agentStackId, severity: a.status === 'completed' ? 'ok' : 'warn', title: 'Retest agent ' + a.agentStackId + ': ' + a.status, detail: { agentRunId: a.agentRunId, status: a.status, modelId: a.modelId, failure: a.failure } })
          for (const v of r.verdicts || []) { const key = v.sourceRunId + ':' + v.findingId; const f = findings.get(key); if (f && r.accepted) f.state = v.verdict === 'no_longer_reproduces' ? 'resolved-by-retest' : v.verdict === 'still_reproduces' ? 'still-reproduces' : 'retest-inconclusive'; push(source, r, { part: 'verdict:' + v.findingId, stage: sid, lane: 'sentry', kind: 'retest-verdict', severity: VERDICT_SEVERITY[v.verdict] || 'warn', title: 'Retest verdict: ' + v.verdict, detail: { findingKey: key, title: f && f.title, verdict: v.verdict, perAgent: v.perAgent } }) }
          if (x && x.purpose === 'revalidation') {
            // an unaccepted retest leaves every asked finding open as inconclusive (the ledger's own rule): mirror it so the summary is right
            if (!r.accepted) for (const it of x.items || []) { const f0 = findings.get(it.runId + ':' + it.findingId); if (f0 && !['resolved-by-retest', 'acknowledged'].includes(f0.state)) f0.state = 'retest-inconclusive' }
            const OPEN = ['outstanding', 'still-reproduces', 'retest-inconclusive']
            const asked = (x.items || []).map((it) => ({ key: it.runId + ':' + it.findingId, f: findings.get(it.runId + ':' + it.findingId) })).filter((a) => a.f)
            const resolved = asked.filter((a) => a.f.state === 'resolved-by-retest'); const stillOpen = asked.filter((a) => OPEN.includes(a.f.state))
            const allOpen = [...findings.values()].filter((f0) => OPEN.includes(f0.state)); const actionableOpen = allOpen.filter((f0) => ['outstanding', 'still-reproduces'].includes(f0.state) && f0.triage && f0.triage.class === 'actionable')
            push(source, r, { stage: sid, lane: 'sentry', kind: 'revalidation-summary', severity: stillOpen.length ? 'warn' : 'ok', title: 'Revalidation result: ' + resolved.length + ' resolved, ' + stillOpen.length + ' still unresolved', detail: { retestKey: r.retestKey, runId: r.runId, candidateRevisionId: r.revisionId, evidenceAccepted: Boolean(r.accepted), resolved: resolved.map((a) => ({ findingKey: a.key, title: a.f.title })), unresolved: stillOpen.map((a) => ({ findingKey: a.key, title: a.f.title, state: a.f.state })), otherOpenFindings: allOpen.length - stillOpen.length, finalQaRequired: actionableOpen.length > 0, nextStep: actionableOpen.length > 0 ? 'repair: a finding still reproduces, so a bounded repair and a NEW final QA of the new candidate are required' : stillOpen.length ? 'operator: findings the retest could not settle stay unresolved and block acceptance until an authenticated operator decides' : 'the Controller re-checks every acceptance gate; this candidate\'s final QA is already accepted' } })
          }
          break
        }
        case 'retest_abandoned': push(source, r, { stage: 'retest:' + r.retestKey, lane: 'sentry', kind: 'retest-abandoned', severity: 'warn', title: 'Retest abandoned', detail: { reason: clip(r.reason, 300) } }); break
        case 'finding_acknowledged': { const f = findings.get(r.findingKey); if (f) f.state = 'acknowledged'; acks.push({ findingKey: r.findingKey, title: f && f.title, operatorId: r.by && r.by.operatorId, reason: clip(r.reason, 500), seq: r.seq, at: r.at }); push(source, r, { stage: featureStage, lane: 'controller', kind: 'operator-acknowledgement', severity: 'warn', title: 'Operator acknowledged a finding', detail: { findingKey: r.findingKey, title: f && f.title, operatorId: r.by && r.by.operatorId, reason: clip(r.reason, 500) } }); break }
        case 'escalation_recorded': escalations.push({ index: escalations.length, code: r.code, findingKeys: r.findingKeys, reason: clip(r.reason, 300), resolved: null }); push(source, r, { stage: featureStage, lane: 'controller', kind: 'operator-decision-required', severity: 'warn', title: 'Operator decision required: ' + r.code, detail: { code: r.code, findingKeys: r.findingKeys, reason: clip(r.reason, 300) } }); break
        case 'residual_accepted': { for (const k of r.findingKeys || []) { const f = findings.get(k); if (f) f.residual = { upTo: r.upTo, seq: r.seq } } for (const i of r.escalationIndexes || []) { const e = escalations[i]; if (e) e.resolved = { by: { kind: 'controller', policy: 'accept-residual' }, reason: r.reason } } push(source, r, { stage: featureStage, lane: 'controller', kind: 'residual-accepted', severity: 'warn', title: 'Minor findings accepted as known residuals (policy, up to ' + clip(r.upTo, 10) + ')', detail: { upTo: r.upTo, findingKeys: (r.findingKeys || []).slice(0, 20), reason: clip(r.reason, 300) } }); break }
        case 'escalation_resolved': { const e = escalations[r.index]; if (e) e.resolved = { by: r.by, reason: r.reason }; push(source, r, { stage: featureStage, lane: 'controller', kind: 'escalation-resolved', severity: 'info', title: 'Escalation resolved', detail: { by: r.by, reason: clip(r.reason, 300) } }); break }
        case 'task_abandoned': push(source, r, { stage: featureStage, lane: 'controller', kind: 'task-abandoned', severity: 'warn', title: 'Task abandoned', detail: { taskId: r.taskId, reason: clip(r.reason, 300) } }); break
        case 'feature_completed': push(source, r, { stage: featureStage, lane: 'controller', kind: 'feature-completed', severity: 'ok', title: 'Implementation completed by the task journals', detail: { authority: r.authority, taskStates: r.taskStates } }); break
        case 'owner_bound': push(source, r, { stage: featureStage, lane: 'controller', kind: 'owner-bound', title: 'Final QA owner task bound', detail: { taskId: r.taskId } }); break
        case 'feature_reopened': push(source, r, { stage: featureStage, lane: 'controller', kind: 'feature-reopened', severity: 'warn', title: 'Feature reopened', detail: { reason: clip(r.reason, 300) } }); break
        case 'feature_accepted': decision = { outcome: 'accepted', authority: r.authority, at: r.at, seq: r.seq, finalAttemptKey: r.finalAttemptKey, finalTreeDigest: r.finalTreeDigest, ownerTreeDigest: r.ownerTreeDigest, owner: r.owner }; finalAttemptKey = r.finalAttemptKey; push(source, r, { stage: featureStage, lane: 'controller', kind: 'feature-accepted', severity: 'ok', title: 'Controller accepted the exact final candidate', detail: decision }); break
        case 'feature_rejected': decision = { outcome: 'refused', authority: r.authority, at: r.at, seq: r.seq, reason: clip(r.reason, 400) }; push(source, r, { stage: featureStage, lane: 'controller', kind: 'feature-rejected', severity: 'error', title: 'Controller refused the feature', detail: decision }); break
        default: push(source, r, { stage: featureStage, lane: 'sentry', kind: r.type, technical: true, title: r.type, detail: {} })
      }
    }
  }

  // ── the Controller's own durable observations and operator receipts (the lifecycle log) ──
  const driverNotes = []
  let finishedOpen = null
  for (const [featureId, l] of Object.entries(lifecycles)) {
    if (!l || !l.ok) { problems.push({ source: 'lifecycle:' + featureId, problem: l ? l.problem : 'missing', detail: l && l.detail || null }); continue }
    const source = 'lifecycle:' + featureId
    const sid = stage({ id: 'controller:' + featureId, kind: 'controller', label: 'Controller decisions', lane: 'controller' })
    for (const r of l.records) {
      const base = { stage: sid, lane: 'controller' }
      if (r.type === 'lifecycle_started') push(source, r, { ...base, kind: 'lifecycle-started', title: 'Controller accepted the task and owns its lifecycle', detail: { workspace: r.workspace, promptDigest: short(r.promptDigest) } })
      else if (r.type === 'driver_note') {
        driverNotes.push({ source, seq: r.seq, at: r.at, step: r.step, outcome: r.outcome, code: r.code, message: r.message })
        const label = { 'waiting-operator': 'waiting for an operator decision', held: 'held', blocked: 'blocked', refused: 'refused', failed: 'failed' }[r.outcome] || r.outcome
        push(source, r, { ...base, kind: 'driver-note', severity: r.outcome === 'failed' || r.outcome === 'refused' ? 'error' : 'warn', title: 'Controller ' + label + (r.code ? ' (' + r.code + ')' : ''), detail: { step: r.step, outcome: r.outcome, code: r.code, message: clip(r.message, 400) } })
      } else if (r.type === 'driver_resumed') push(source, r, { ...base, kind: 'driver-resumed', title: 'Controller resumed this lifecycle (' + clip(r.reason, 40) + ')', detail: { reason: r.reason } })
      else if (r.type === 'operator_decision') push(source, r, { ...base, kind: 'operator-decision', severity: 'warn', title: 'Operator decision recorded by ' + (r.actor && r.actor.operatorId) + ' (' + ((r.receipt && r.receipt.results) || []).length + ' decision(s))', detail: { receiptId: r.receipt && r.receipt.receiptId, gateId: r.gateId, revisionAtGate: r.receipt && r.receipt.revisionAtGate, actor: r.actor, results: r.receipt && r.receipt.results, appliedAll: r.receipt && r.receipt.appliedAll } })
      else if (r.type === 'feature_finished_open') { finishedOpen = { at: r.at, by: r.actor && r.actor.operatorId, reason: clip(r.reason, 300), openFindings: r.openFindings || [], cause: r.cause || null, planVerified: r.planVerified === true, skipped: Array.isArray(r.skipped) ? r.skipped.slice(0, 32) : [] }; push(source, r, { ...base, kind: 'feature-finished-open', severity: 'warn', title: r.cause === 'SENTRY_REPAIR_LIMITS' ? 'Finished at the QA repair limits (open findings stay open, listed as still to do)' : 'Finished without further repairs by ' + (r.actor && r.actor.operatorId) + ' (open findings stay open)', detail: { gateId: r.gateId, reason: clip(r.reason, 300), openFindings: (r.openFindings || []).length } }) }
      else push(source, r, { ...base, kind: r.type, technical: true, title: r.type, detail: {} })
    }
  }
  events.sort(cmp)
  // the strategy shown at the top is the EARLIEST decision on the timeline (independent of the order the histories were handed in)
  { const sd = events.find((e) => e.kind === 'strategy-decision'); if (sd) strategy = { taskId: sd.taskId, strategy: sd.detail.strategy, executorKind: sd.detail.executorKind, stage: sd.detail.stage, forced: sd.detail.forced, rationale: sd.detail.rationale, rejected: sd.detail.rejected, policyVersion: sd.detail.policyVersion, classifierAgreement: sd.detail.classifier ? sd.detail.classifier.agreement : null } }
  const orderedTasks = [...taskState.entries()].map(([taskId, t]) => ({ taskId, ...t })).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.taskId < b.taskId ? -1 : 1))

  // ── stages ──
  const byStage = new Map()
  for (const e of events) { if (!byStage.has(e.stage)) byStage.set(e.stage, []); byStage.get(e.stage).push(e) }
  // an attempt that was planned but never started a run, while a later attempt of the same position did (e.g. a first drive that found Sentry unavailable), is superseded, not 'running'
  const ranAttempts = new Set([...runInfo.values()].map((x) => x.attemptKey))
  const stages = [...stageMeta.values()].map((m) => {
    const evs = byStage.get(m.id) || []
    const last = (k) => [...evs].reverse().find((e) => e.kind === k)
    let status = evs.length ? 'running' : 'pending'
    if (m.kind === 'nexus') { const t = taskState.get(m.taskId); status = !t ? 'unknown' : t.state === 'complete' ? 'completed' : t.state === 'interrupted' ? 'failed' : t.state === 'held' ? 'held' : t.state === 'repair_pending' ? 'needs-repair' : 'running' }
    else if (m.kind === 'sentry' && m.retestKey) { const c = last('retest-concluded'); status = c ? (c.detail.accepted ? 'completed' : 'unavailable') : (last('retest-abandoned') ? 'failed' : 'running') }
    else if (m.kind === 'sentry') { const c = last('qa-concluded'); const rs = last('qa-run-status'); const kind0 = attemptKind.get(m.attemptKey); const superseded = !c && m.attemptKey && !ranAttempts.has(m.attemptKey) && [...attemptKind].some(([k, p]) => p === kind0 && k !== m.attemptKey && ranAttempts.has(k)); status = c ? (['evidence-accepted', 'not-required'].includes(c.detail.disposition) ? 'completed' : 'unavailable') : superseded ? 'superseded' : (rs && rs.detail.status === 'failed' ? 'failed' : 'running') }
    else if (m.kind === 'repair') { const x = repairs.find((c) => c.cycle === m.cycle); status = x && x.status === 'ended' ? (x.outcome === 'verified' ? 'completed' : 'failed') : 'running' }
    else if (m.kind === 'controller') status = decision ? (decision.outcome === 'accepted' ? 'completed' : 'failed') : finishedOpen ? 'completed' : 'running'
    return { id: m.id, kind: m.kind, lane: m.lane, label: m.label, taskId: m.taskId || null, role: m.role || null, attemptKey: m.attemptKey || null, retestKey: m.retestKey || null, cycle: m.cycle || null, status, firstAt: evs.length ? evs[0].at : null, lastAt: evs.length ? evs[evs.length - 1].at : null, eventCount: evs.length, technicalEventCount: evs.filter((e) => e.technical).length }
  }).sort((a, b) => (a.firstAt || '~') < (b.firstAt || '~') ? -1 : (a.firstAt || '~') > (b.firstAt || '~') ? 1 : a.id.localeCompare(b.id))

  // ── summary ──
  const residual = [...findings.values()].filter((f) => f.residual)
  const open = [...findings.values()].filter((f) => !f.residual && ['outstanding', 'still-reproduces', 'retest-inconclusive'].includes(f.state) && !(f.triage && f.triage.duplicateOf && findings.get(f.triage.duplicateOf) && findings.get(f.triage.duplicateOf).state !== 'outstanding'))
  const checks = events.filter((e) => e.kind === 'check-result').map((e) => ({ taskId: e.taskId, checkId: e.detail.checkId, verdict: e.detail.verdict, candidateId: e.detail.candidateId, at: e.at }))
  const retestVerdicts = retests.flatMap((t) => t.verdicts)
  const openHolds = holds.filter((h) => !h.cleared); const openEsc = escalations.filter((e) => !e.resolved)
  const taskHeld = orderedTasks.filter((t) => t.state === 'held').map((t) => ({ taskId: t.taskId, reason: t.hold && t.hold.reason }))
  const interrupted = orderedTasks.filter((t) => t.state === 'interrupted').map((t) => t.taskId)
  // the Nova journal has no dedicated cancelled state: an owner stop that ends the task is an `interrupted` transition whose reason names the stop; anything else interrupted is a failure
  const interruptedByCancel = interrupted.length > 0 && interrupted.every((t) => events.some((e) => e.taskId === t && e.kind === 'state' && e.detail.to === 'interrupted' && /cancel|stop/i.test(String(e.detail.reason || ''))))
  // the Controller's latest observation counts only until anything else happened after it (a stale "waiting" note is not shown as the present state)
  const lastNote = driverNotes.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq)).at(-1)
  const driverNow = lastNote && !events.some((e) => !e.technical && e.kind !== 'driver-resumed' && e.at > lastNote.at && !(e.source === lastNote.source && e.seq === lastNote.seq)) ? lastNote : null   // a host-start/operator RESUME is not progress: a failed lifecycle that was merely re-evaluated is still failed
  // a final QA conclusion counts only until the feature is reopened for a repair (a later `feature-reopened`): the lifecycle is then working again, not waiting for an operator
  const lastFinalAt = events.reduce((a, e, i) => (e.kind === 'qa-concluded' && /^qa:final\//.test(e.stage) && ['evidence-accepted', 'not-required'].includes(e.detail.disposition) ? i : a), -1)
  const lastReopenAt = events.reduce((a, e, i) => (e.kind === 'feature-reopened' ? i : a), -1)
  const finalConcluded = lastFinalAt >= 0 && lastFinalAt > lastReopenAt
  let outcome = 'in-progress'
  if (problems.some((p) => /corrupt|unreadable/.test(p.problem))) outcome = 'integrity-error'
  else if (decision) outcome = decision.outcome
  else if (finishedOpen) outcome = 'finished-open'
  else if (interrupted.length) outcome = interruptedByCancel ? 'cancelled' : 'failed'
  else if (driverNow && ['failed', 'refused'].includes(driverNow.outcome)) outcome = 'failed'
  else if (openHolds.length || taskHeld.length || (driverNow && driverNow.outcome === 'held')) outcome = 'held'
  else if (openEsc.length || (driverNow && driverNow.outcome === 'waiting-operator') || (finalConcluded && open.length)) outcome = 'operator-decision-required'
  else if (retestVerdicts.some((v) => v.verdict === 'cannot_tell' || v.verdict === 'inconclusive')) outcome = 'retest-inconclusive'
  const finalInfo = finalAttemptKey ? attemptInfo.get(finalAttemptKey) : null
  const finalStage = events.filter((e) => e.kind === 'qa-planned' && e.detail.positionKind === 'feature-final').pop()
  const revs = events.filter((e) => e.kind === 'qa-revision-bound' || e.kind === 'qa-revision-reused').map((e) => ({ stage: e.stage, revisionId: e.detail.revisionId, contentHash: e.detail.contentHash, hashMatches: e.detail.hashMatches }))
  const lastTrueTask = orderedTasks
  const summary = {
    outcome,
    driver: driverNow ? { step: driverNow.step, outcome: driverNow.outcome, code: driverNow.code, message: driverNow.message, at: driverNow.at } : null,
    pendingDecision: outcome === 'operator-decision-required',
    decision,
    finishedOpen,
    /** accepted with NOTHING left to adjudicate: no operator acknowledgement and no unresolved finding (an adjudicated acceptance is `accepted` with cleanAcceptance false) */
    cleanAcceptance: Boolean(decision && decision.outcome === 'accepted' && acks.length === 0 && open.length === 0 && residual.length === 0),
    /** accepted by policy with minor findings left open (repair.acceptResidualUpTo): they are known findings, never resolved or acknowledged */
    acceptance: decision && decision.outcome === 'accepted' ? (residual.length ? 'accepted-with-residual-findings' : 'accepted') : null,
    residualFindings: residual,
    strategy,
    tasks: lastTrueTask.map((t) => ({ taskId: t.taskId, role: (taskRole.get(t.taskId) || {}).role || 'initial', state: t.state, health: t.health, hold: t.hold })),
    findings: [...findings.values()],
    unresolvedFindings: open,
    operatorAcknowledgements: acks,
    retests, repairIterations: repairs, escalations: openEsc, holds: openHolds,
    checks,
    sourceRevision: decision && decision.outcome === 'accepted' ? { finalTreeDigest: decision.finalTreeDigest, ownerTreeDigest: decision.ownerTreeDigest, treeDigestsMatch: decision.finalTreeDigest === decision.ownerTreeDigest, finalAttemptKey, finalQaProfile: finalInfo && finalInfo.profile, sentryRevisionIds: revs.filter((r) => r.stage === 'qa:' + finalAttemptKey).map((r) => r.revisionId) } : { finalQaPlanned: Boolean(finalStage), sentryRevisionIds: revs.map((r) => r.revisionId) },
    problems,
    note: decision ? null : 'No Controller acceptance decision is recorded for this execution: the state shown is derived from the durable records, not a Controller decision.',
  }
  return { schema: SCHEMA, events, stages, summary }
}

/**
 * Attach DSH session activity (session-activity.cjs) to a projected model WITHOUT touching its Controller events, stages' status or summary. Activity is
 * returned in its own `activity` array (trust `dsh-session-record`), the verified session links in `activitySessions`, and each Nexus stage gains the
 * sessions it owns. Execution-origin truth is propagated: every activity event carries its session's origin, model-response usage is labelled synthetic /
 * measured / unknown, and the Controller's own worker-finished usage (which Nova must report as `provider` because it cannot know better) is annotated
 * with the origin of the session it belongs to. Pure; returns a NEW object.
 */
function mergeActivity(model, activity, links = [], shellEffects = new Map()) {
  if (!activity) return model
  const originBySession = new Map(activity.sessions.map((s) => [s.sessionId, s.origin]))
  const linkByOp = new Map(links.map((l) => [l.opId, l]))
  const basisOf = (o) => (o && o.state === 'classified' ? (o.usageMeasured ? 'measured' : 'synthetic') : 'unknown')
  const events = activity.events.map((e) => {
    const o = originBySession.get(e.sessionId)
    const tagged = { ...e, origin: o ? (o.origin || o.state) : 'unknown' }
    if (e.kind === 'model-response' && e.detail && e.detail.usage) tagged.detail = { ...e.detail, usage: { ...e.detail.usage, basis: basisOf(o) } }
    return tagged
  })
  const controllerEvents = model.events.map((e) => {
    if (e.kind !== 'worker-finished' || !e.detail || !e.detail.usage) return e
    const link = linkByOp.get(e.detail.opId); const o = link ? originBySession.get(link.sessionId) : null
    if (!o) return e
    return { ...e, detail: { ...e.detail, executionOrigin: o.origin || o.state, usage: { ...e.detail.usage, basis: basisOf(o) } } }
  })
  const stages = model.stages.map((s) => {
    const owned = activity.sessions.filter((x) => x.stage === s.id)
    return owned.length ? { ...s, sessions: owned.map((x) => ({ sessionId: x.sessionId, workerId: x.worker.id, status: x.status, origin: x.origin.state === 'classified' ? x.origin.origin : x.origin.state })) } : s
  })
  // the Controller's own (hash-chained) record of each shell command, by recorded call id: sent WHOLE with every response (the journal is replayed in full anyway) and joined by the
  // client at draw time, so a command whose outcome was written after its call was delivered is never shown as unsettled
  const activityShell = {}; for (const [callId, rec] of shellEffects) { if (Object.keys(activityShell).length >= 500) break; activityShell[callId] = rec }
  return { ...model, events: controllerEvents, stages, activityShell, activity: events, activitySessions: activity.sessions, activityCursor: activity.cursor, activityTruncated: activity.truncated, activityTrust: activity.trust, activityIntegrity: activity.integrity }
}

/** Per-source cursor of a projected event list: the highest seq seen for each source. */
function cursorOf(events) { const c = {}; for (const e of events) if (!(e.source in c) || e.seq > c[e.source]) c[e.source] = e.seq; return c }

/** Events newer than a cursor `{ source: seq }` (an unknown source is entirely new). Duplicates are harmless: a client de-duplicates by `id`. */
function eventsAfter(events, cursor) { if (!cursor || typeof cursor !== 'object') return events; return events.filter((e) => !(e.source in cursor) || e.seq > cursor[e.source]) }

module.exports = { project, cursorOf, eventsAfter, mergeActivity, trustOf, SCHEMA }

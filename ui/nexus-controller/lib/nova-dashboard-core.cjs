/* Nexus Nova execution dashboard — pure rendering and state-merge core.
 *
 * UMD: `require()`-able in node (tests) and loaded as a plain script in the browser (`window.NovaDashboard`). No DOM access, no I/O, no clock: every function maps data to
 * a string or to new data. Every dynamic string goes through `esc()`; model-produced text (findings, prompts, reasons) is only ever rendered as escaped text. Nothing here
 * invents execution: it draws exactly the events, stages and summary of the read-only `novaTimeline` operation. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.NovaDashboard = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  const esc = (v) => String(v === undefined || v === null ? '' : v).replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]))
  const clip = (v, n) => { const s = String(v === undefined || v === null ? '' : v); return s.length > n ? s.slice(0, n) + '…' : s }
  const short = (v, n = 12) => clip(v, n)
  const timeOf = (at) => (typeof at === 'string' && at.length >= 23 ? at.slice(11, 23) : '')
  const dateOf = (at) => (typeof at === 'string' ? at.slice(0, 10) : '')
  const LANES = { nexus: 'Nexus', sentry: 'Sentry', repair: 'Repair', controller: 'Controller' }
  const OUTCOME = {
    accepted: ['Accepted', 'ok'], refused: ['Refused', 'error'], failed: ['Failed', 'error'], cancelled: ['Cancelled', 'warn'], held: ['Held — recovery required', 'warn'],
    'operator-decision-required': ['Operator decision required', 'warn'], 'retest-inconclusive': ['Retest inconclusive', 'warn'], 'in-progress': ['In progress', 'info'], 'integrity-error': ['History integrity error', 'error'],
  }
  const STATUS = { completed: 'ok', running: 'info', pending: 'muted', failed: 'error', held: 'warn', unavailable: 'warn', 'needs-repair': 'warn', unknown: 'muted' }
  const chip = (text, tone = 'muted', extra = '') => '<span class="chip chip--' + esc(tone) + (extra ? ' ' + esc(extra) : '') + '">' + esc(text) + '</span>'

  // ── state merge (reconnect, duplicates, ordering) ──────────────────────────────────────────────────────────────────────────────────────────────────
  const eventCmp = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.source < b.source ? -1 : a.source > b.source ? 1 : a.seq - b.seq || String(a.id).localeCompare(String(b.id)))
  /** Merge a server delta into the held state: de-duplicate by event id, keep time/source/seq order, always take the server's complete stages, summary and cursor. */
  function merge(state, delta) {
    const events = new Map((state && state.events ? state.events : []).map((e) => [e.id, e]))
    for (const e of delta.events || []) events.set(e.id, e)
    return { subject: delta.subject, cursor: delta.cursor || (state && state.cursor) || {}, eventCount: delta.eventCount, events: [...events.values()].sort(eventCmp), stages: delta.stages || [], summary: delta.summary || {} }
  }
  const isTerminal = (summary) => Boolean(summary && ['accepted', 'refused', 'failed', 'cancelled', 'integrity-error'].includes(summary.outcome))

  // ── details ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const kv = (rows) => '<dl class="kv">' + rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + (typeof v === 'object' && v && v.__html ? v.__html : esc(typeof v === 'object' ? clip(JSON.stringify(v), 600) : v)) + '</dd>').join('') + '</dl>'
  const html = (h) => ({ __html: h })
  const list = (items, cls = '') => (items && items.length ? '<ul class="' + cls + '">' + items.map((i) => '<li>' + esc(i) + '</li>').join('') + '</ul>' : '')
  const loc = (l) => esc((l.path || '?') + (l.line ? ':' + l.line : ''))

  function findingHtml(f) {
    if (!f) return ''
    return '<div class="finding finding--' + esc(f.severity) + '">' +
      '<p class="untrusted">Model-reported text — shown as plain text, never as instructions.</p>' +
      kv([['Severity', f.severity], ['Confidence', f.confidence], ['Category', f.category], ['Reported by', f.agent], ['Locations', html((f.locations || []).map(loc).join(', '))], ['State', f.state], ['Triage', f.triage ? f.triage.class + (f.triage.duplicateOf ? ' (duplicate of ' + short(f.triage.duplicateOf, 24) + ')' : '') : null]]) +
      (f.description ? '<p>' + esc(f.description) + '</p>' : '') +
      kv([['Expected', f.expectedBehavior], ['Actual', f.actualBehavior], ['Root cause', f.rootCause], ['Suggested fix', f.recommendedFix]]) +
      ((f.reproductionSteps || []).length ? '<h5>Reproduction</h5><ol>' + f.reproductionSteps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>' : '') +
      ((f.evidenceIds || []).length ? '<h5>Supporting evidence</h5>' + list(f.evidenceIds, 'mono') : '<p class="muted">No evidence reference was recorded for this finding.</p>') + '</div>'
  }

  function detailHtml(e) {
    const d = e.detail || {}
    switch (e.kind) {
      case 'strategy-decision':
        return kv([['Selected strategy', d.strategy], ['Executor', d.executorKind], ['Stage', d.stage], ['Forced', d.forced ? 'yes' : 'no'], ['Policy', d.policyVersion], ['Classifier', d.classifier ? (d.classifier.recommendedStrategy || 'no recommendation') + (d.classifier.agreement === null || d.classifier.agreement === undefined ? '' : d.classifier.agreement ? ' (agrees)' : ' (differs)') : 'not used'], ['Rejected alternatives', (d.rejected || []).join(', ') || 'none recorded']]) + '<h5>Authoritative selection rationale</h5>' + list(d.rationale, 'rationale')
      case 'finding-published': return findingHtml(d)
      case 'repair-handoff':
        return '<p>Sentry reported findings; the Controller authorized a bounded repair and handed them to Nexus.</p><h5>Findings assigned for repair</h5><ul class="assigned">' + (d.findings || []).map((f) => '<li>' + chip(f.severity || '?', f.severity === 'high' || f.severity === 'critical' ? 'error' : 'warn') + ' ' + esc(f.title || f.findingKey) + (f.locations && f.locations.length ? ' <span class="mono">' + f.locations.map(loc).join(', ') + '</span>' : '') + '</li>').join('') + '</ul>' + kv([['Iteration', d.cycle], ['Allowance digest', short(d.allowanceDigest, 16)], ['Brief digest', short(d.briefDigest, 16)], ['Limits', d.limits]])
      case 'repair-candidate': case 'repair-ended':
        return kv([['Iteration', d.cycle], ['Outcome', d.outcome], ['Reason', d.reason], ['Diff digest', short(d.diffDigest, 16)], ['Violations', (d.violations || []).length ? d.violations : null], ['Usage', d.usage]]) + '<h5>Files changed by the repair</h5>' + (d.changedPaths && d.changedPaths.length ? list(d.changedPaths, 'mono') : '<p class="muted">No changed path recorded.</p>')
      case 'orchestration-plan': case 'parallel-baseline': case 'orchestration-decision': case 'parallel-node-result': case 'parallel-integration':
        return (d.structure && d.structure.length ? '<h5>Subtasks and dependencies (as the Controller recorded them)</h5><table class="tbl"><thead><tr><th>Subtask</th><th>Depends on</th><th>Goal</th></tr></thead><tbody>' + d.structure.map((n) => '<tr><td class="mono">' + esc(n.id) + '</td><td class="mono">' + esc((n.deps || []).join(', ') || '—') + '</td><td>' + esc(n.title) + '</td></tr>').join('') + '</tbody></table>' : '<p class="muted">The record carries no subtask list.</p>') + kv([['Recorded fields', (d.payloadKeys || []).join(', ')]])
      case 'qa-agent': return kv([['Agent', e.agent], ['Status', d.status], ['Adapter', d.adapterId], ['Provider', d.provider], ['Model', d.modelId], ['Evidence class', d.evidenceClass], ['Failure', d.failure], ['Usage (after completion)', d.usage]])
      case 'qa-planned': return kv([['Profile', d.profile], ['Position', d.positionKind], ['Mode / depth', d.mode ? d.mode + ' / ' + d.depth : null], ['Agents', (d.agents || []).join(', ') || null], ['Paths', (d.paths || []).join(', ') || null], ['Candidate', d.candidate && short(d.candidate.candidateId, 24)], ['Snapshot', d.candidate && short(d.candidate.snapshotDigest, 24)]])
      case 'qa-revision-bound': return kv([['Sentry revision', d.revisionId], ['Content hash', short(d.contentHash, 24)], ['Expected hash', short(d.expectedHash, 24)], ['Hashes match', d.hashMatches === undefined ? null : d.hashMatches ? 'yes' : 'NO']])
      case 'qa-result': return kv([['Run', d.runId], ['Outcome', d.outcome], ['Evidence accepted', d.accepted ? 'yes' : 'no'], ['Evidence class', d.evidenceClass], ['Findings', d.findingCount], ['Agent runs', d.agentRunCount], ['Reasons', (d.reasons || []).join('; ') || null], ['Digest', short(d.digest, 24)]])
      case 'retest-verdict': return kv([['Finding', d.title || d.findingKey], ['Verdict', d.verdict]]) + ((d.perAgent || []).length ? '<h5>Per agent</h5>' + list(d.perAgent.map((a) => a.agentStackId + ': ' + a.verdict + (a.counted ? '' : ' (not counted)')), '') : '')
      case 'check-result': case 'check-started': return kv([['Check', d.checkId], ['Kind', d.checkKind], ['Verdict', d.verdict], ['Plan', short(d.planId, 24)], ['Candidate', short(d.candidateId, 28)]])
      case 'verification-verdict': return kv([['Outcome', d.outcome], ['Review', d.reviewDisposition], ['Reasons', (d.reasons || []).join('; ') || null]]) + '<h5>Checks</h5>' + list((d.results || []).map((x) => x.checkId + ': ' + x.outcome + (x.required ? ' (required)' : '')))
      case 'operator-acknowledgement': return kv([['Operator', d.operatorId], ['Finding', d.title || d.findingKey], ['Reason', d.reason]]) + '<p class="muted">A finding changes state only through a retest or an authenticated operator acknowledgement.</p>'
      case 'feature-accepted': return kv([['Authority', d.authority && d.authority.kind], ['Final tree digest', short(d.finalTreeDigest, 40)], ['Owner tree digest', short(d.ownerTreeDigest, 40)], ['Final attempt', d.finalAttemptKey]])
      default: return Object.keys(d).length ? kv(Object.entries(d).map(([k, v]) => [k, v])) : '<p class="muted">No further detail was recorded.</p>'
    }
  }

  function renderEvent(e) {
    const handoff = e.kind === 'repair-handoff'; const decisive = e.kind === 'feature-accepted' || e.kind === 'feature-rejected'
    return '<li class="ev ev--' + esc(e.lane) + ' sev--' + esc(e.severity) + (handoff ? ' ev--handoff' : '') + (decisive ? ' ev--decision' : '') + (e.technical ? ' ev--tech' : '') + '" data-lane="' + esc(e.lane) + '" data-id="' + esc(e.id) + '"' + (e.technical ? ' data-technical="1"' : '') + '>' +
      '<details data-key="ev:' + esc(e.id) + '"><summary>' + (handoff ? '<span class="handoff-mark" aria-hidden="true">⇄</span>' : '') +
      '<time class="ev__time" datetime="' + esc(e.at) + '" title="' + esc(e.at) + '">' + esc(timeOf(e.at)) + '</time>' + chip(LANES[e.lane] || e.lane, 'lane-' + e.lane, 'lane') + (e.worker && e.worker !== 'engineer' ? chip('worker ' + e.worker, 'muted') : '') +
      '<span class="ev__title">' + esc(e.title) + '</span>' + (e.severity === 'error' || e.severity === 'warn' ? chip(e.severity, e.severity) : '') + '</summary>' +
      '<div class="ev__body">' + detailHtml(e) + '<p class="rec">Durable record: <code>' + esc(e.source) + '</code> #' + esc(e.seq) + ' · ' + esc(e.recordType) + '</p></div></details></li>'
  }

  function agentStrip(events) {
    const agents = events.filter((e) => e.kind === 'qa-agent'); if (!agents.length) return ''
    return '<div class="agents" role="list" aria-label="QA agents">' + agents.map((a) => '<div class="agent agent--' + esc(a.severity) + '" role="listitem"><strong>' + esc(a.agent || 'agent') + '</strong>' + chip(a.detail.status || '?', a.severity === 'ok' ? 'ok' : a.severity === 'error' ? 'error' : 'warn') + '<span class="muted">' + esc(a.detail.modelId || a.detail.provider || 'model not reported') + '</span></div>').join('') + '</div>'
  }

  function renderStage(stage, events, opts) {
    const evs = events.filter((e) => e.stage === stage.id)
    const workers = [...new Set(evs.map((e) => e.worker).filter((w) => w && w !== 'engineer'))]
    const lanes = workers.length > 1
    const mainEvents = lanes ? evs.filter((e) => !e.worker || e.worker === 'engineer') : evs
    const workerHtml = lanes ? '<div class="workers" aria-label="Worker activity streams">' + workers.map((w) => '<section class="worker"><h4>Worker ' + esc(w) + '</h4><ol class="events">' + evs.filter((e) => e.worker === w).map(renderEvent).join('') + '</ol></section>').join('') + '</div>' : ''
    const tech = stage.technicalEventCount
    return '<section class="stage stage--' + esc(stage.lane) + ' status--' + esc(stage.status) + '" data-stage="' + esc(stage.id) + '"><details data-key="stage:' + esc(stage.id) + '"' + (opts && opts.openAll ? ' open' : stage.status === 'completed' ? '' : ' open') + '>' +
      '<summary><span class="stage__lane">' + esc(LANES[stage.lane] || stage.lane) + '</span><span class="stage__label">' + esc(stage.label) + '</span>' + chip(stage.status, STATUS[stage.status] || 'muted') +
      '<span class="stage__meta">' + esc(stage.eventCount - tech) + ' events' + (tech ? ' + ' + esc(tech) + ' technical' : '') + (stage.firstAt ? ' · ' + esc(timeOf(stage.firstAt)) + '–' + esc(timeOf(stage.lastAt)) : '') + '</span></summary>' +
      '<div class="stage__body">' + agentStrip(evs) + '<ol class="events">' + mainEvents.map(renderEvent).join('') + '</ol>' + workerHtml + '</div></details></section>'
  }

  function renderSummary(model) {
    const s = model.summary || {}; const d = s.decision
    const [label, tone] = OUTCOME[s.outcome] || [s.outcome, 'muted']
    const clean = s.cleanAcceptance
    const decisionHtml = d
      ? '<div class="decision decision--' + esc(d.outcome) + '"><h3>Controller decision: ' + esc(d.outcome === 'accepted' ? 'Accepted' : 'Refused') + '</h3>' + (d.outcome === 'accepted' ? '<p>' + chip(clean ? 'Clean acceptance' : 'Accepted with operator adjudication', clean ? 'ok' : 'warn') + '</p>' : '') + kv([['Authority', d.authority && d.authority.kind], ['Decided at', d.at], ['Reason', d.reason], ['Final candidate tree', d.finalTreeDigest], ['Owner task tree', d.ownerTreeDigest], ['Trees identical', s.sourceRevision && s.sourceRevision.treeDigestsMatch !== undefined ? (s.sourceRevision.treeDigestsMatch ? 'yes' : 'NO') : null], ['Final QA profile', s.sourceRevision && s.sourceRevision.finalQaProfile], ['Sentry revision(s) of the final QA', (s.sourceRevision && s.sourceRevision.sentryRevisionIds || []).join(', ') || null]]) + '</div>'
      : '<div class="decision decision--none"><h3>No Controller acceptance decision is recorded</h3><p class="muted">' + esc(s.note || '') + '</p>' + (s.sourceRevision && s.sourceRevision.sentryRevisionIds && s.sourceRevision.sentryRevisionIds.length ? kv([['Sentry revision(s) seen', s.sourceRevision.sentryRevisionIds.join(', ')]]) : '') + '</div>'
    const checks = (s.checks || []).length ? '<h4>Completed checks</h4><table class="tbl"><thead><tr><th>Task</th><th>Check</th><th>Verdict</th><th>Time</th></tr></thead><tbody>' + s.checks.map((c) => '<tr><td class="mono">' + esc(short(c.taskId, 14)) + '</td><td>' + esc(c.checkId) + '</td><td>' + chip(c.verdict || '?', c.verdict === 'pass' ? 'ok' : 'error') + '</td><td>' + esc(timeOf(c.at)) + '</td></tr>').join('') + '</tbody></table>' : ''
    // four DISTINCT groups: a finding the retest verified as fixed, one reproduced and still open, one an authorized operator accepted, one the retest could not decide
    const all = s.findings || []; const sevTone = (f) => (f.severity === 'high' || f.severity === 'critical' ? 'error' : 'warn')
    const group = (title, tone, items, render) => '<h4>' + esc(title) + ' ' + chip(items.length, items.length ? tone : 'muted') + '</h4>' + (items.length ? '<ul class="fgroup">' + items.map(render).join('') + '</ul>' : '<p class="muted">None.</p>')
    const unresolvedKeys = new Set((s.unresolvedFindings || []).map((f) => f.key))
    const fixed = all.filter((f) => f.state === 'resolved-by-retest'); const unresolved = all.filter((f) => unresolvedKeys.has(f.key) && f.state !== 'retest-inconclusive'); const inconclusive = all.filter((f) => f.state === 'retest-inconclusive'); const accepted = all.filter((f) => f.state === 'acknowledged')
    const line = (f) => '<li>' + chip(f.severity, sevTone(f)) + ' ' + esc(f.title) + ' <span class="muted mono">' + esc((f.locations || []).map(loc).join(', ')) + '</span></li>'
    const unresolvedHtml = group('Verified fixed by a retest', 'ok', fixed, line) + group('Unresolved findings (reproduced, still open)', 'error', unresolved, line) + group('Accepted by an authorized operator', 'warn', accepted, (f) => '<li>' + chip(f.severity, 'muted') + ' ' + esc(f.title) + (f.acknowledged ? ' <span class="muted">— ' + esc(f.acknowledged.operatorId) + '</span>' : '') + '</li>') + group('Inconclusive (the retest could not tell)', 'warn', inconclusive, line)
    const unresolved_ = unresolvedHtml
    const acks = (s.operatorAcknowledgements || []).length ? '<h4>Operator acknowledgements</h4><ul class="acks">' + s.operatorAcknowledgements.map((a) => '<li><strong>' + esc(a.operatorId) + '</strong> acknowledged “' + esc(a.title || a.findingKey) + '” — ' + esc(a.reason) + '</li>').join('') + '</ul>' : '<h4>Operator acknowledgements</h4><p class="muted">None.</p>'
    const repairs = (s.repairIterations || []).length ? '<h4>Repair iterations</h4><table class="tbl"><thead><tr><th>#</th><th>Findings</th><th>Nexus task</th><th>Outcome</th><th>Files changed</th></tr></thead><tbody>' + s.repairIterations.map((r) => '<tr><td>' + esc(r.cycle) + '</td><td>' + esc(r.findingKeys.length) + '</td><td class="mono">' + esc(short(r.taskId, 14)) + '</td><td>' + chip(r.outcome || r.status, r.outcome === 'verified' ? 'ok' : r.outcome ? 'error' : 'info') + '</td><td class="mono">' + esc((r.changedPaths || []).join(', ')) + '</td></tr>').join('') + '</tbody></table>' : ''
    const retests = (s.retests || []).length ? '<h4>Retests</h4><table class="tbl"><thead><tr><th>Retest</th><th>Outcome</th><th>Verdicts</th></tr></thead><tbody>' + s.retests.map((t) => '<tr><td class="mono">' + esc(short(t.retestKey, 20)) + '</td><td>' + esc(t.outcome || 'pending') + '</td><td>' + esc((t.verdicts || []).map((v) => v.verdict).join(', ') || '—') + '</td></tr>').join('') + '</tbody></table>' : ''
    const attention = [...(s.driver && ['held', 'blocked', 'failed', 'refused'].includes(s.driver.outcome) ? ['Controller ' + s.driver.outcome + (s.driver.code ? ' (' + s.driver.code + ')' : '') + ': ' + s.driver.message] : []), ...(s.escalations || []).map((e) => 'Operator decision required: ' + e.code + (e.reason ? ' — ' + e.reason : '')), ...(s.holds || []).map((h) => 'Verification held: ' + h.reason), ...(s.tasks || []).filter((t) => t.state === 'held').map((t) => 'Task ' + short(t.taskId, 14) + ' is held' + (t.hold && t.hold.reason ? ': ' + t.hold.reason : ''))]
    const problems = (s.problems || []).length ? '<div class="alert alert--error"><strong>History problems</strong>' + list(s.problems.map((p) => p.source + ': ' + p.problem + (p.detail ? ' — ' + p.detail : ''))) + '</div>' : ''
    return '<section class="summary" aria-label="Final summary"><h2>Final summary ' + chip(label, tone) + '</h2>' + problems + decisionHtml + (attention.length ? '<div class="alert alert--warn"><strong>Needs attention</strong>' + list(attention) + '</div>' : '') + '<div class="grid2"><div>' + checks + repairs + retests + '</div><div>' + unresolved_ + acks + '</div></div></section>'
  }

  function renderHeader(model) {
    const s = model.summary || {}; const first = (model.events || []).find((e) => e.kind === 'task-submitted')
    const [label, tone] = OUTCOME[s.outcome] || [s.outcome || 'unknown', 'muted']
    const st = s.strategy
    return '<header class="runhead"><div class="runhead__title"><p class="eyebrow">Nexus Nova · ' + esc(model.subject && model.subject.kind === 'feature' ? 'feature ' + short(model.subject.featureId, 22) : 'task ' + short(model.subject && model.subject.taskId, 22)) + '</p><h1>' + esc(first ? clip(first.detail.prompt, 160) : 'Execution') + '</h1></div>' +
      '<div class="runhead__chips">' + (s.driver && ['held', 'blocked'].includes(s.driver.outcome) && model.subject && model.subject.kind === 'feature' ? '<button type="button" class="btn" data-resume title="Re-evaluate this lifecycle from its authoritative state (never a new execution)">Resume lifecycle</button>' : '') + (st ? '<details class="strategy" data-key="strategy"><summary>' + chip('Strategy: ' + st.strategy + (st.forced ? ' (forced)' : ' (automatic)'), 'lane-nexus') + '</summary><div class="popover"><h5>Authoritative rationale</h5>' + list(st.rationale, 'rationale') + '<p class="muted">Policy ' + esc(st.policyVersion) + ' · executor ' + esc(st.executorKind) + '</p></div></details>' : chip('Strategy: not recorded', 'muted')) + chip('Controller: ' + label, tone, 'big') + '</div></header>'
  }

  function renderRun(model, opts) {
    opts = opts || {}
    const evs = model.events || []; const stages = model.stages || []
    const order = [...stages.filter((x) => x.kind !== 'controller'), ...stages.filter((x) => x.kind === 'controller')]
    const nTech = evs.filter((e) => e.technical).length
    return renderHeader(model) +
      '<div class="toolbar" role="toolbar" aria-label="Timeline filters"><span class="muted">Show</span>' + ['nexus', 'sentry', 'repair', 'controller'].map((l) => '<label class="filter filter--' + l + '"><input type="checkbox" data-filter-lane="' + l + '" checked> ' + LANES[l] + '</label>').join('') + '<label class="filter"><input type="checkbox" data-filter-technical> Technical records (' + nTech + ')</label><button type="button" data-expand-all>Expand all</button><button type="button" data-collapse-all>Collapse all</button></div>' +
      '<div class="legend" aria-hidden="true">' + Object.entries(LANES).map(([k, v]) => chip(v, 'lane-' + k, 'lane')).join('') + '<span class="muted">⇄ handoff between Sentry and Nexus</span></div>' +
      '<main class="timeline" aria-label="Execution timeline">' + (order.length ? order.map((s) => renderStage(s, evs, opts)).join('') : '<p class="muted">No execution has been recorded yet.</p>') + '</main>' + renderSummary(model)
  }

  /**
   * The operator gate: ONLY what the Controller's gate offers. Every finding is shown in full (evidence, exact source lines, the affected revision and candidate); the
   * decisions are the gate's closed list; nothing here accepts a feature: the Controller re-checks every gate after a decision and accepts only when nothing blocks.
   */
  function renderGate(g) {
    if (!g || !g.pending) return ''
    const verdictLabel = { 'reproduced-by-design': 'Reproduced — the documented/intended behavior', 'reproduced-outside-contract': 'Reproduced — on input outside the documented contract', 'not-reproduced': 'Could not be reproduced' }
    const findings = (g.findings || []).map((f, i) => '<fieldset class="gfinding" data-finding-key="' + esc(f.key) + '"><legend>' + chip(f.severity, f.severity === 'high' || f.severity === 'critical' ? 'error' : 'warn') + ' ' + esc(f.title) + '</legend>' + findingHtml(f) +
      '<h5>Affected revision</h5>' + kv([['Sentry revision', f.revisionId], ['Candidate', f.candidate && short(f.candidate.candidateId, 28)], ['Snapshot', f.candidate && short(f.candidate.snapshotDigest, 28)], ['Attempt', f.attemptKey]]) +
      '<h5>Exact source</h5>' + ((f.source || []).length ? f.source.map((x) => x.available ? '<pre class="src" aria-label="' + esc(x.path) + '"><span class="src__path">' + esc(x.path) + (x.line ? ':' + esc(x.line) : '') + '</span>' + x.lines.map((l) => '<span class="src__ln' + (l.hit ? ' src__ln--hit' : '') + '"><b>' + esc(l.n) + '</b> ' + esc(l.text) + '</span>').join('\n') + '</pre>' : '<p class="muted">Source of ' + esc(x.path) + ' is not available in the candidate.</p>').join('') : '<p class="muted">No source location was reported.</p>') +
      '<div class="gchoice"><label><input type="radio" name="d' + i + '" value="keep-open" checked> Keep open (no decision)</label><label><input type="radio" name="d' + i + '" value="acknowledge"> Accept as: </label>' +
      '<select name="v' + i + '" aria-label="Verdict">' + (g.verdicts || []).map((v) => '<option value="' + esc(v) + '">' + esc(verdictLabel[v] || v) + '</option>').join('') + '</select>' +
      '<textarea name="r' + i + '" rows="3" maxlength="' + esc(g.maxReason) + '" placeholder="Justification (' + esc(g.minReason) + '–' + esc(g.maxReason) + ' characters): what you verified and why it is acceptable" aria-label="Justification"></textarea></div></fieldset>').join('')
    const esc2 = (g.escalations || []).map((e, i) => '<fieldset class="gesc" data-escalation="' + esc(e.index) + '"><legend>' + chip('escalation', 'warn') + ' ' + esc(e.code) + '</legend><p>' + esc(e.reason) + '</p><div class="gchoice"><label><input type="radio" name="e' + i + '" value="none" checked> No decision</label><label><input type="radio" name="e' + i + '" value="0"> Resolve without more repair cycles</label><label><input type="radio" name="e' + i + '" value="1"> Resolve and grant one more repair cycle</label><textarea name="er' + i + '" rows="2" maxlength="' + esc(g.maxReason) + '" placeholder="Justification (20–' + esc(g.maxReason) + ' characters)" aria-label="Escalation justification"></textarea></div></fieldset>').join('')
    return '<section class="gate" aria-label="Operator decision required" data-gate-id="' + esc(g.gateId) + '"><h2>' + chip('Operator decision required', 'warn', 'big') + ' ' + esc(g.kind === 'findings' ? 'Blocking findings' : 'Escalation') + '</h2>' +
      '<p class="muted">Gate <code>' + esc(g.gateId) + '</code> · ledger revision ' + esc(g.revision) + ' · expires <time datetime="' + esc(g.expiresAt) + '">' + esc(g.expiresAt) + '</time>' + (g.expired ? ' ' + chip('expired — review again', 'error') : '') + '</p>' +
      '<p>Your decision is recorded under your own identity with the finding ids and your justification. It does <strong>not</strong> accept the feature: the Controller re-checks every gate afterwards and accepts only when nothing blocks.</p>' +
      '<form data-gate-form>' + findings + esc2 + '<fieldset class="gfeature"><legend>Feature</legend><label><input type="checkbox" name="reject"> Reject this feature (terminal)</label><textarea name="rejectReason" rows="2" maxlength="' + esc(g.maxReason) + '" placeholder="Justification (20–' + esc(g.maxReason) + ' characters)" aria-label="Rejection justification"></textarea></fieldset>' +
      '<button type="submit" ' + (g.expired ? 'disabled' : '') + '>Record decision</button> <output data-gate-out role="status"></output></form></section>'
  }

  function renderIndex(index, opts) {
    opts = opts || {}
    const features = (index.features || []).slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    const loose = (index.tasks || []).filter((t) => !t.featureId).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    const card = (href, title, outcome, meta) => '<a class="runcard" href="' + esc(href) + '"><strong>' + esc(title) + '</strong>' + chip((OUTCOME[outcome] || [outcome, 'muted'])[0], (OUTCOME[outcome] || [0, 'muted'])[1]) + '<span class="muted">' + esc(meta) + '</span></a>'
    return '<header class="runhead"><div class="runhead__title"><p class="eyebrow">Nexus Nova</p><h1>Executions</h1></div></header>' + renderNewTask(opts.nova) +
      '<section><h2>Verified features (Nova ↔ Sentry)</h2>' + (features.length ? features.map((f) => f.problem ? '<div class="runcard">' + esc(f.featureId) + ' ' + chip('unreadable: ' + f.problem, 'error') + '</div>' : card('#/feature/' + f.featureId, 'Feature ' + short(f.featureId, 20), f.outcome, f.taskIds.length + ' task(s) · ' + f.records + ' records · ' + dateOf(f.updatedAt) + ' ' + timeOf(f.updatedAt))).join('') : '<p class="muted">No Sentry-verified feature has been recorded.</p>') + '</section>' +
      '<section><h2>Tasks without a Sentry feature</h2>' + (loose.length ? loose.map((t) => t.problem ? '<div class="runcard">' + esc(t.taskId) + ' ' + chip('unreadable: ' + t.problem, 'error') + '</div>' : card('#/task/' + t.taskId, t.prompt || t.taskId, t.state === 'complete' ? 'accepted' : t.state === 'held' ? 'held' : t.state === 'interrupted' ? 'failed' : 'in-progress', (t.strategy ? 'strategy ' + t.strategy + ' · ' : '') + 'state ' + t.state + ' · ' + t.records + ' records')).join('') : '<p class="muted">None.</p>') + '</section>'
  }

  /** The notice every Nova page carries when the host reports a development activation (hello.novaActivation): scripted model, not for production; or why a requested one was refused. */
  function renderActivation(a) {
    if (!a || typeof a !== 'object') return ''
    if (a.active === true) return '<div class="alert alert--warn" data-activation="active"><strong>Development activation.</strong> This host runs Nexus Nova in <strong>' + esc(a.mode) + '</strong> mode (scenario <strong>' + esc(a.scenario) + '</strong>): the model is scripted and the QA runtime is a deterministic test double. No provider is called. Not for production' + (a.expiresAt ? ' · expires ' + esc(a.expiresAt) : '') + '.</div>'
    return '<div class="alert alert--error" data-activation="refused"><strong>Development activation refused.</strong> Reason: ' + esc(a.reason) + '. Nothing was enabled.</div>'
  }

  function renderNewTask(nova) {
    const enabled = nova && nova.enabled && nova.lifecycle !== false
    return '<section class="newtask" aria-label="New Nexus Nova task"><h2>New task</h2><p>' + chip('Engine: Nexus Nova', 'lane-nexus', 'lane') + ' <span class="muted">one unified mode — Nexus picks the strategy automatically and records why.</span></p>' +
      (enabled ? '<p class="muted">Nova is enabled on this host' + (nova.ready === false ? ' but not ready' : '') + (nova.executor ? ' (executor: ' + esc(nova.executor) + ')' : '') + '.</p><form data-newtask><label>Workspace path<input name="workspace" required autocomplete="off" placeholder="/path/to/registered/workspace"></label><label>Task<textarea name="prompt" required rows="3" maxlength="4000" placeholder="Describe the engineering task"></textarea></label><button type="submit">Submit to the Controller</button><output data-newtask-out role="status"></output></form>'
        : '<div class="alert alert--warn"><strong>Nexus Nova is not enabled on this host.</strong> ' + esc(nova && nova.reason ? nova.reason : nova && nova.enabled ? 'The Nova Foundation is enabled but the trusted host has not attached the Controller-owned lifecycle, so a task cannot be submitted from here. Existing executions below stay readable.' : 'The trusted host has not enabled the Nova Foundation, so submission is unavailable. Enabling it is a trusted-host composition (options.nova.enabled and the lifecycle manager), never a UI setting; a development activation exists only in the dev harness (ui/nexus-controller/tools/nova-dashboard-dev.cjs). Existing executions below stay readable.') + '</div>') + '</section>'
  }

  return { esc, merge, isTerminal, renderRun, renderGate, renderActivation, renderIndex, renderEvent, renderStage, renderSummary, renderHeader, renderNewTask, detailHtml, OUTCOME, LANES }
})

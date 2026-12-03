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
    // DSH session activity: de-duplicated by event id (a seq is emitted once), kept per session in seq order; sessions and the cursor are the server's latest.
    const act = new Map((state && state.activity ? state.activity : []).map((e) => [e.id, e]))
    for (const e of delta.activity || []) act.set(e.id, e)
    const activityCursor = Object.assign({}, state && state.activityCursor, delta.activityCursor)
    return { subject: delta.subject, cursor: delta.cursor || (state && state.cursor) || {}, eventCount: delta.eventCount, events: [...events.values()].sort(eventCmp), stages: delta.stages || [], summary: delta.summary || {},
      activityShell: delta.activityShell || (state && state.activityShell) || {}, activity: [...act.values()].sort(activityCmp), activitySessions: delta.activitySessions || (state && state.activitySessions) || [], activityCursor, activityTruncated: Boolean(delta.activityTruncated), activityIntegrity: delta.activityIntegrity || (state && state.activityIntegrity) || null, activityUnavailable: delta.activityUnavailable || null }
  }
  // within one session the record's seq is the only order; across sessions the (clock) time orders whole sessions' rows without ever reordering a session's own
  const activityCmp = (a, b) => (a.sessionId === b.sessionId ? a.seq - b.seq : ((a.at || '~') < (b.at || '~') ? -1 : (a.at || '~') > (b.at || '~') ? 1 : a.sessionId < b.sessionId ? -1 : 1))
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
        const hasDeps = d.dependenciesRecorded !== undefined ? d.dependenciesRecorded : (d.structure || []).some((n) => (n.deps || []).length > 0)
        return (d.summary ? '<p>' + esc(d.summary) + '</p>' : '') +
          (d.structure && d.structure.length ? '<h5>' + (hasDeps ? 'Subtasks and dependencies (as the Controller recorded them)' : 'Ordered steps (this plan records no dependencies between them)') + '</h5><table class="tbl"><thead><tr><th>Id</th>' + (hasDeps ? '<th>Depends on</th>' : '') + '<th>Goal</th></tr></thead><tbody>' + d.structure.map((n) => '<tr><td class="mono">' + esc(n.id) + (n.role ? '<br><span class="muted">' + esc(n.role) + '</span>' : '') + '</td>' + (hasDeps ? '<td class="mono">' + esc((n.deps || []).join(', ') || '—') + '</td>' : '') + '<td>' + esc(n.title) + (n.detail ? '<br><span class="muted">' + esc(n.detail) + '</span>' : '') + ((n.paths || []).length ? '<br><span class="mono muted">' + esc(n.paths.join(', ')) + '</span>' : '') + '</td></tr>').join('') + '</tbody></table>' : (e.kind === 'orchestration-decision' ? '' : '<p class="muted">The record carries no subtask list.</p>')) +
          ((d.acceptance || []).length ? '<h5>Acceptance criteria the plan names</h5>' + list(d.acceptance) : '') + ((d.risks || []).length ? '<h5>Risks the plan names</h5>' + list(d.risks) : '') +
          (e.kind === 'orchestration-decision' ? '<p class="untrusted">Orchestrator-model text: shown as plain text, never as instructions.</p>' + kv([['Round', d.round], ['Decision', d.decision], ['Forced by the round limit', d.forcedByLimit ? 'yes' : 'no'], ['Reason', d.reason], ['Guidance given to the worker', d.guidance], ['Model', d.model]]) : kv([['Model', d.model], ['Recorded fields', (d.payloadKeys || []).join(', ')]]))
      case 'qa-agent': return kv([['Agent', e.agent], ['Status', d.status], ['Adapter', d.adapterId], ['Provider', d.provider], ['Model', d.modelId], ['Evidence class', d.evidenceClass], ['Failure', d.failure], ['Usage (after completion)', d.usage]])
      case 'qa-planned': return kv([['Profile', d.profile], ['Position', d.positionKind], ['Mode / depth', d.mode ? d.mode + ' / ' + d.depth : null], ['Agents', (d.agents || []).join(', ') || null], ['Paths', (d.paths || []).join(', ') || null], ['Candidate', d.candidate && short(d.candidate.candidateId, 24)], ['Snapshot', d.candidate && short(d.candidate.snapshotDigest, 24)]])
      case 'qa-revision-bound': return kv([['Sentry revision', d.revisionId], ['Content hash', short(d.contentHash, 24)], ['Expected hash', short(d.expectedHash, 24)], ['Hashes match', d.hashMatches === undefined ? null : d.hashMatches ? 'yes' : 'NO']])
      case 'qa-result': return kv([['Run', d.runId], ['Outcome', d.outcome], ['Evidence accepted', d.accepted ? 'yes' : 'no'], ['Evidence class', d.evidenceClass], ['Findings', d.findingCount], ['Agent runs', d.agentRunCount], ['Reasons', (d.reasons || []).join('; ') || null], ['Digest', short(d.digest, 24)]])
      case 'retest-planned': return kv([['Purpose', d.purpose === 'revalidation' ? 'evidence-only revalidation (no repair, no new candidate, no new revision)' : 'retest of a repaired candidate'], ['Carried by', d.carrier === 'feature-final' ? 'the accepted final QA attempt of the feature owner (the head candidate is unchanged)' : d.purpose === 'revalidation' ? 'the verified repair cycle\'s own attempt (revalidation inside the cycle, before its task completes)' : 'the repaired candidate\'s own attempt'], ['Candidate revision (Sentry)', d.revisionId], ['Content hash', short(d.contentHash, 24)], ['Agents', (d.agents || []).join(', ') || d.who || null]]) + ((d.findings || []).length ? '<h5>Findings asked</h5>' + list(d.findings.map((f) => (f.severity ? '[' + f.severity + '] ' : '') + (f.title || f.findingKey) + (f.state ? ' (was ' + f.state + ')' : '')), '') : '')
      case 'revalidation-summary': return kv([['Candidate revision (Sentry)', d.candidateRevisionId], ['Responsible Sentry run', d.runId], ['Evidence accepted', d.evidenceAccepted ? 'yes' : 'NO'], ['Other open findings (not asked)', d.otherOpenFindings], ['Final QA still required', d.finalQaRequired ? 'yes: a repair changes the candidate' : 'no: this candidate\'s final QA is accepted'], ['Next', d.nextStep]]) + ((d.resolved || []).length ? '<h5>Resolved by an authoritative verdict</h5>' + list(d.resolved.map((f) => f.title || f.findingKey), '') : '') + ((d.unresolved || []).length ? '<h5>Still unresolved</h5>' + list(d.unresolved.map((f) => (f.title || f.findingKey) + ' (' + f.state + ')'), '') : '')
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


  // ── DSH session activity (supplementary, observational: trust "dsh-session-record") ─────────────────────────────────────────────────────────────
  const ORIGIN_CHIP = { 'scripted-test-double': ['Scripted test double', 'warn'], provider: ['Provider execution', 'ok'], unclassified: ['Origin not recorded', 'muted'], invalid: ['Origin record invalid', 'error'], unknown: ['Origin unknown', 'muted'] }
  const CLASS_LABEL = { 'file-read': 'file read', 'file-write': 'file change', shell: 'shell', search: 'search', other: 'tool' }
  const SESSION_STATUS = { 'not-recorded': ['No session record yet', 'info'], unreadable: ['Record unreadable', 'error'], degraded: ['Record degraded', 'warn'], 'workspace-mismatch': ['Refused: workspace mismatch', 'error'], 'workspace-not-authorized': ['Refused: workspace not authorized', 'error'], 'unverified-link': ['Refused: unverified session link', 'error'], 'ambiguous-ownership': ['Refused: ambiguous ownership', 'error'], unavailable: ['Session records unavailable', 'warn'] }
  const originOf = (s) => { const o = s && s.origin; return o && o.state === 'classified' ? o.origin : (o && o.state) || 'unknown' }
  const originChipOf = (o) => { const c = ORIGIN_CHIP[o] || ORIGIN_CHIP.unknown; return chip(c[0], c[1], 'origin') }
  /** A tool call and its result are ONE row when both were recorded (joined by the recorded call id only); everything else stays its own row. */
  function pairActivity(events) {
    const rows = []; const byCall = new Map()
    for (const e of events) {
      const k = e.sessionId + ':' + e.callId
      if (e.kind === 'tool-call' && e.callId) { const row = { type: 'tool', call: e, result: null, key: e.id, technical: Boolean(e.technical) }; byCall.set(k, row); rows.push(row) }
      else if (e.kind === 'tool-result' && e.callId && byCall.has(k) && !byCall.get(k).result) byCall.get(k).result = e
      else if (e.kind === 'shell-job-settled' && e.callId && byCall.has(k) && !byCall.get(k).job) byCall.get(k).job = e
      else if (e.kind === 'shell-job-registered' && e.callId && byCall.has(k) && !byCall.get(k).jobStart) byCall.get(k).jobStart = e
      else rows.push({ type: 'single', event: e, key: e.id, technical: Boolean(e.technical) })
    }
    return rows
  }
  const filesLine = (f) => (f && f.entries ? f.entries.map((x) => (x.path || '(' + x.status + ')') + (x.newChars !== null && x.newChars !== undefined ? ' · ' + x.oldChars + '→' + x.newChars + ' chars, ' + x.oldLines + '→' + x.newLines + ' lines' : '')).join('; ') + (f.truncated ? ' …(+' + (f.total - f.entries.length) + ' more)' : '') : null)
  const targetText = (t) => (t ? (t.path ? t.path : t.status === 'outside-workspace' ? '(outside the task workspace — path withheld)' : t.status) : null)
  function toolRowHtml(row, origin, ended, shellMap) {
    const c = row.call; const r = row.result; const d = c.detail || {}; const rd = (r && r.detail) || {}
    const job = row.job; const jd = (job && job.detail) || null
    const failed = Boolean((r && (r.failed || r.isError)) || (job && job.failed)); const klass = CLASS_LABEL[c.toolClass] || 'tool'
    const sh0 = rd.shell
    // the exit status DSH's own job record observed outranks the text marker (a command can print a marker-looking line; it cannot write the job record)
    const sh = sh0 || jd ? Object.assign({}, sh0 || {}, jd ? { exitCode: jd.exitCode !== null ? jd.exitCode : (sh0 && sh0.exitCode), signal: jd.signal || (sh0 && sh0.signal), timedOut: jd.endedByHost ? true : null, backgrounded: jd.endedByHost ? true : null, durationMs: jd.durationMs, jobStatus: jd.status, endedByHost: jd.endedByHost, basis: jd.basis } : {}) : null
    const pathText = targetText(rd.files && rd.files.entries && rd.files.entries[0] ? rd.files.entries[0] : (rd.target || d.target))
    const outcome = !r ? chip(ended ? 'no result recorded' : 'awaiting result', ended ? 'warn' : 'info') : failed ? chip('failed', 'error') : chip('completed', 'ok')
    const cr = (shellMap && c.callId && shellMap[c.callId]) || null
    const extra = (sh && sh.timedOut ? chip(sh.backgrounded ? 'outlived its timeout' : 'timed out', 'error') : (cr && cr.timedOut ? chip('timed out (Controller record)', 'error') : '')) + (sh && sh.exitCode !== null && sh.exitCode !== undefined ? chip('exit ' + sh.exitCode, failed ? 'error' : 'muted') : '') + (sh && sh.signal ? chip('signal ' + sh.signal, 'error') : '')
    const rows = [['Tool', c.tool], ['Kind', klass], ['Path (workspace-relative)', pathText], ['Operation', rd.operation], ['Result', r ? (failed ? 'failed' : 'completed') : 'no result recorded'], ['Failure recorded by DSH', rd.failure ? (rd.failure.name || '?') + (rd.failure.code ? ' / ' + rd.failure.code : '') : null],
      ['Files changed', filesLine(rd.files)], ['Read', rd.read ? 'lines from ' + rd.read.offset + ' (' + rd.read.lineCount + ' of ' + rd.read.totalLines + ' lines)' : null],
      ['Command', d.shell ? d.shell.commandChars + ' characters · digest ' + d.shell.commandDigest : null], ['Working directory', d.shell && d.shell.workdir ? targetText(d.shell.workdir) : sh && sh.cwd ? targetText(sh.cwd) : null],
      ['Exit status', sh ? (sh.exitCode !== null && sh.exitCode !== undefined ? sh.exitCode : failed ? 'failed (code not recorded)' : 'no failure marker recorded') : null], ['Timed out', sh && sh.timedOut ? 'yes' : null], ['Signal', sh && sh.signal],
      ['Exit-status basis', sh ? sh.basis : null], ['Internal tool', c.internalTool ? 'Muse bookkeeping tool: arguments are never shown' : null], ['Process status', sh && sh.jobStatus ? sh.jobStatus + (sh.durationMs !== null && sh.durationMs !== undefined ? ' after ' + sh.durationMs + ' ms' : '') + (sh.endedByHost ? ' (ended by the host after its timeout)' : '') : null], ['Controller record (hash-chained)', cr ? 'shell effect ' + cr.outcome + (cr.isError ? ' · error flag' : '') + (cr.timedOut ? ' · timed out' : '') + (cr.terminatedByController ? ' · ended by the Controller' : '') + ' — ' + cr.source : (d.shell ? 'none joined for this call' : null)], ['Command timeout', sh && sh.timeoutMs ? sh.timeoutMs + ' ms' + (sh.backgrounded ? ' (the command was moved to the background)' : '') : null], ['Output size', rd.outputChars !== undefined ? rd.outputChars + ' characters (text not shown)' : null], ['Argument names', (d.argumentKeys || []).join(', ') || null],
      ['Turn / step', c.turn !== null && c.turn !== undefined ? 'turn ' + c.turn + ', step ' + c.step : null], ['Execution origin', ORIGIN_CHIP[origin] ? ORIGIN_CHIP[origin][0] : origin]]
    return '<li class="ev act act--' + (failed ? 'error' : r ? 'ok' : 'pending') + ' ev--nexus sev--' + (failed ? 'error' : r ? 'ok' : 'info') + (c.technical ? ' ev--tech' : '') + '" data-lane="nexus" data-id="' + esc(c.id) + '"' + (c.technical ? ' data-technical="1"' : '') + '><details data-key="act:' + esc(c.id) + '"><summary><time class="ev__time" datetime="' + esc(c.at || '') + '" title="' + esc(c.at || '') + '">' + esc(timeOf(c.at)) + '</time>' + chip(klass, 'lane-nexus', 'lane') + '<span class="ev__title">' + esc(c.tool || 'unrecognized tool') + (pathText ? ' — <span class="mono">' + esc(pathText) + '</span>' : '') + '</span>' + extra + outcome + '</summary><div class="ev__body">' + kv(rows) +
      (sh && sh.basis ? '<p class="muted">The exit status comes only from the process record DSH wrote for the command (never from the output text, which a command can fake). It is DSH’s own observation, not a Controller record. The command text is never shown.</p>' : '') +
      '<p class="rec">' + chip('DSH session record · not tamper-evident', 'muted') + ' <code>' + esc(c.id) + '</code>' + (r ? ' → <code>' + esc(r.id) + '</code>' : '') + '</p></div></details></li>'
  }
  function singleRowHtml(e, origin) {
    const d = e.detail || {}
    let body
    if (e.kind === 'model-response') { const u = d.usage; body = kv([['Provider route named by the record', (d.provider || '?') + '/' + (d.model || '?')], ['Execution origin', (ORIGIN_CHIP[origin] || ORIGIN_CHIP.unknown)[0]], ['Tool calls requested', d.toolCallCount], ['Usage', u ? 'input ' + u.inputTokens + ' · output ' + u.outputTokens + (u.reasoningTokens ? ' · reasoning ' + u.reasoningTokens : '') + ' — ' + (u.basis === 'synthetic' ? 'SYNTHETIC (test-double counts: not provider usage, not billable)' : u.basis === 'measured' ? 'measured (as the provider reported it)' : 'origin not recorded: not established as provider usage') : null], ['Assistant text', 'not shown']]) }
    else if (e.kind === 'model-selection') body = kv([['Route named by the record', (d.provider || '?') + '/' + (d.model || '?')], ['Reasoning effort', d.reasoningEffort], ['Execution origin', (ORIGIN_CHIP[origin] || ORIGIN_CHIP.unknown)[0]], ['Note', origin === 'scripted-test-double' ? 'The route is the identity DSH recorded; the answers came from a development test double.' : null]])
    else body = kv(Object.entries(d).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object').map(([k, v]) => [k, v]))
    return '<li class="ev act act--' + esc(e.kind) + ' ev--nexus sev--' + esc(e.severity) + (e.technical ? ' ev--tech' : '') + '" data-lane="nexus" data-id="' + esc(e.id) + '"' + (e.technical ? ' data-technical="1"' : '') + '><details data-key="act:' + esc(e.id) + '"><summary><time class="ev__time" datetime="' + esc(e.at || '') + '">' + esc(timeOf(e.at)) + '</time>' + (e.kind === 'gap' ? chip('gap', 'warn') : e.kind === 'model-response' || e.kind === 'model-selection' ? originChipOf(origin) : '') + '<span class="ev__title">' + esc(e.title) + '</span>' + (e.severity === 'error' ? chip('error', 'error') : '') + '</summary><div class="ev__body">' + body + '<p class="rec">' + chip('DSH session record · not tamper-evident', 'muted') + ' <code>' + esc(e.id) + '</code></p></div></details></li>'
  }
  function sessionHtml(s, events, opts, shellMap) {
    const evs = events.filter((e) => e.sessionId === s.sessionId); const o = originOf(s)
    const rows = pairActivity(evs); const calls = rows.filter((r) => r.type === 'tool')
    const failed = calls.filter((r) => r.result && (r.result.failed || r.result.isError)).length; const changed = calls.filter((r) => r.result && r.result.detail && r.result.detail.files).length
    const ended = evs.some((e) => e.kind === 'turn-end') || s.controllerOutcome === 'succeeded' || s.controllerOutcome === 'failed'
    const limit = (opts && opts.activityLimit && opts.activityLimit[s.sessionId]) || 200
    const visible = rows.length > limit ? rows.slice(rows.length - limit) : rows; const hidden = rows.length - visible.length
    const st = SESSION_STATUS[s.status]
    const note = s.executorKind === 'nova-complex' ? '<p class="muted">Complex task: one worker session executed the recorded plan. The record does not say which subtask a call served, so activity is not split per subtask.</p>' : ''
    return '<section class="session" data-session="' + esc(s.sessionId) + '"><header class="session__head"><strong>' + esc(s.worker.label) + '</strong>' + originChipOf(o) + (st ? chip(st[0], st[1]) : '') + (s.controllerOutcome ? chip('Controller: worker ' + s.controllerOutcome, s.controllerOutcome === 'succeeded' ? 'ok' : s.controllerOutcome === 'failed' ? 'error' : 'warn') : '') +
      '<span class="muted">' + esc(calls.length) + ' tool call(s)' + (failed ? ', ' + failed + ' failed' : '') + (changed ? ', ' + changed + ' with file changes' : '') + ' · session <code>' + esc(short(s.sessionId, 18)) + '</code></span></header>' +
      '<p class="muted session__origin">' + esc(s.origin && s.origin.summary ? s.origin.summary : '') + ' · ' + esc(s.integrity) + '</p>' + (st && s.reason ? '<p class="session__reason">' + esc(s.reason) + '</p>' : '') + (s.status === 'ok' && s.reason ? '<p class="muted">' + esc(s.reason) + '</p>' : '') + note +
      (hidden > 0 ? '<button type="button" class="btn" data-activity-more="' + esc(s.sessionId) + '">Show ' + Math.min(200, hidden) + ' earlier of ' + hidden + ' hidden rows</button>' : '') +
      (visible.length ? '<ol class="events activity">' + visible.map((r) => (r.type === 'tool' ? toolRowHtml(r, o, ended, shellMap) : singleRowHtml(r.event, o))).join('') + '</ol>' : (s.status === 'ok' ? '<p class="muted">No activity has been recorded for this session yet.</p>' : '')) + '</section>'
  }
  function renderActivity(stage, model, opts) {
    const sessions = (model.activitySessions || []).filter((s) => s.stage === stage.id)
    if (!sessions.length) return ''
    const parallel = sessions.length > 1
    return '<div class="activity-block" data-activity-stage="' + esc(stage.id) + '"><h4 class="activity-title">Agent activity <span class="muted">— reported by the DSH session record; supplementary to the Controller records above, which stay authoritative</span></h4>' +
      (parallel ? '<div class="workers" aria-label="Worker activity streams">' + sessions.map((s) => sessionHtml(s, model.activity || [], opts, model.activityShell)).join('') + '</div>' : sessions.map((s) => sessionHtml(s, model.activity || [], opts, model.activityShell)).join('')) + '</div>'
  }
  /** Token usage by execution origin, from the recorded model responses only: synthetic (test double), measured (provider) or unestablished. */
  function renderUsage(model) {
    const rows = (model.activity || []).filter((e) => e.kind === 'model-response' && e.detail && e.detail.usage); if (!rows.length) return ''
    const by = {}; for (const e of rows) { const b = e.detail.usage.basis || 'unknown'; const x = by[b] || (by[b] = { responses: 0, input: 0, output: 0 }); x.responses += 1; x.input += e.detail.usage.inputTokens || 0; x.output += e.detail.usage.outputTokens || 0 }
    const label = { synthetic: ['Synthetic (scripted test double)', 'warn', 'Artificial counts: not provider usage and not billable.'], measured: ['Measured (provider)', 'ok', 'As the provider reported it through DSH.'], unknown: ['Not established (origin not recorded)', 'muted', 'Not shown as provider usage.'] }
    return '<h4>Usage by execution origin</h4><table class="tbl"><thead><tr><th>Origin</th><th>Responses</th><th>Input</th><th>Output</th><th></th></tr></thead><tbody>' + Object.keys(by).sort().map((b) => '<tr><td>' + chip((label[b] || label.unknown)[0], (label[b] || label.unknown)[1]) + '</td><td>' + esc(by[b].responses) + '</td><td>' + esc(by[b].input) + '</td><td>' + esc(by[b].output) + '</td><td class="muted">' + esc((label[b] || label.unknown)[2]) + '</td></tr>').join('') + '</tbody></table>'
  }
  /** The evidence a user can export: the Controller timeline and the DSH activity, each with its trust class, plus the execution origin of every session. Pure; the caller adds the time. */
  function exportEvidence(model, exportedAt) {
    return { schema: 'nexus.timeline-evidence/1', exportedAt: exportedAt || null, subject: model.subject, note: 'Controller records are hash-chained and authoritative. DSH session activity is supplementary, not tamper-evident, and carries each session\'s execution origin.',
      controller: { events: model.events, stages: model.stages, summary: model.summary },
      activity: { trust: 'dsh-session-record', integrity: model.activityIntegrity, controllerShellRecords: model.activityShell || {}, sessions: model.activitySessions, events: model.activity, cursor: model.activityCursor, complete: !model.activityTruncated } }
  }

  function renderStage(stage, events, opts, model) {
    const evs = events.filter((e) => e.stage === stage.id)
    const workers = [...new Set(evs.map((e) => e.worker).filter((w) => w && w !== 'engineer'))]
    const lanes = workers.length > 1
    const mainEvents = lanes ? evs.filter((e) => !e.worker || e.worker === 'engineer') : evs
    const workerHtml = lanes ? '<div class="workers" aria-label="Worker activity streams">' + workers.map((w) => '<section class="worker"><h4>Worker ' + esc(w) + '</h4><ol class="events">' + evs.filter((e) => e.worker === w).map(renderEvent).join('') + '</ol></section>').join('') + '</div>' : ''
    const tech = stage.technicalEventCount
    return '<section class="stage stage--' + esc(stage.lane) + ' status--' + esc(stage.status) + '" data-stage="' + esc(stage.id) + '"><details data-key="stage:' + esc(stage.id) + '"' + (opts && opts.openAll ? ' open' : stage.status === 'completed' ? '' : ' open') + '>' +
      '<summary><span class="stage__lane">' + esc(LANES[stage.lane] || stage.lane) + '</span><span class="stage__label">' + esc(stage.label) + '</span>' + chip(stage.status, STATUS[stage.status] || 'muted') +
      '<span class="stage__meta">' + esc(stage.eventCount - tech) + ' events' + (tech ? ' + ' + esc(tech) + ' technical' : '') + (stage.firstAt ? ' · ' + esc(timeOf(stage.firstAt)) + '–' + esc(timeOf(stage.lastAt)) : '') + '</span></summary>' +
      '<div class="stage__body">' + agentStrip(evs) + '<ol class="events">' + mainEvents.map(renderEvent).join('') + '</ol>' + workerHtml + (model ? renderActivity(stage, model, opts) : '') + '</div></details></section>'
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
    const retests = (s.retests || []).length ? '<h4>Retests</h4><table class="tbl"><thead><tr><th>Retest</th><th>Kind</th><th>Outcome</th><th>Verdicts</th></tr></thead><tbody>' + s.retests.map((t) => '<tr><td class="mono">' + esc(short(t.retestKey, 20)) + '</td><td>' + esc(t.purpose === 'revalidation' ? 'revalidation (evidence-only)' : 'repair retest') + '</td><td>' + esc(t.outcome || 'pending') + '</td><td>' + esc((t.verdicts || []).map((v) => v.verdict).join(', ') || '—') + '</td></tr>').join('') + '</tbody></table>' : ''
    const attention = [...(s.driver && ['held', 'blocked', 'failed', 'refused'].includes(s.driver.outcome) ? ['Controller ' + s.driver.outcome + (s.driver.code ? ' (' + s.driver.code + ')' : '') + ': ' + s.driver.message] : []), ...(s.escalations || []).map((e) => 'Operator decision required: ' + e.code + (e.reason ? ' — ' + e.reason : '')), ...(s.holds || []).map((h) => 'Verification held: ' + h.reason), ...(s.tasks || []).filter((t) => t.state === 'held').map((t) => 'Task ' + short(t.taskId, 14) + ' is held' + (t.hold && t.hold.reason ? ': ' + t.hold.reason : ''))]
    const problems = (s.problems || []).length ? '<div class="alert alert--error"><strong>History problems</strong>' + list(s.problems.map((p) => p.source + ': ' + p.problem + (p.detail ? ' — ' + p.detail : ''))) + '</div>' : ''
    return '<section class="summary" aria-label="Final summary"><h2>Final summary ' + chip(label, tone) + '</h2>' + problems + decisionHtml + (attention.length ? '<div class="alert alert--warn"><strong>Needs attention</strong>' + list(attention) + '</div>' : '') + '<div class="grid2"><div>' + checks + repairs + retests + renderUsage(model) + '</div><div>' + unresolved_ + acks + '</div></div></section>'
  }

  function originSummaryChip(model) {
    const set = [...new Set((model.activitySessions || []).map(originOf))]
    if (!set.length) return ''
    if (set.length === 1) { const c = ORIGIN_CHIP[set[0]] || ORIGIN_CHIP.unknown; return chip('Execution: ' + c[0], c[1], 'big') }
    return chip('Execution: mixed origins (' + set.map((o) => (ORIGIN_CHIP[o] || ORIGIN_CHIP.unknown)[0]).join(', ') + ')', 'warn', 'big')
  }

  function renderHeader(model) {
    const s = model.summary || {}; const first = (model.events || []).find((e) => e.kind === 'task-submitted')
    const [label, tone] = OUTCOME[s.outcome] || [s.outcome || 'unknown', 'muted']
    const st = s.strategy
    return '<header class="runhead"><div class="runhead__title"><p class="eyebrow">Nexus Nova · ' + esc(model.subject && model.subject.kind === 'feature' ? 'feature ' + short(model.subject.featureId, 22) : 'task ' + short(model.subject && model.subject.taskId, 22)) + '</p><h1>' + esc(first ? clip(first.detail.prompt, 160) : 'Execution') + '</h1></div>' +
      '<div class="runhead__chips">' + (s.driver && ['held', 'blocked'].includes(s.driver.outcome) && model.subject && model.subject.kind === 'feature' ? '<button type="button" class="btn" data-resume title="Re-evaluate this lifecycle from its authoritative state (never a new execution)">Resume lifecycle</button>' : '') + (st ? '<details class="strategy" data-key="strategy"><summary>' + chip('Strategy: ' + st.strategy + (st.forced ? ' (forced)' : ' (automatic)'), 'lane-nexus') + '</summary><div class="popover"><h5>Authoritative rationale</h5>' + list(st.rationale, 'rationale') + '<p class="muted">Policy ' + esc(st.policyVersion) + ' · executor ' + esc(st.executorKind) + '</p></div></details>' : chip('Strategy: not recorded', 'muted')) + originSummaryChip(model) + chip('Controller: ' + label, tone, 'big') + '</div></header>'
  }

  function renderRun(model, opts) {
    opts = opts || {}
    const evs = model.events || []; const stages = model.stages || []
    const order = [...stages.filter((x) => x.kind !== 'controller'), ...stages.filter((x) => x.kind === 'controller')]
    const nTech = evs.filter((e) => e.technical).length
    return renderHeader(model) +
      '<div class="toolbar" role="toolbar" aria-label="Timeline filters"><span class="muted">Show</span>' + ['nexus', 'sentry', 'repair', 'controller'].map((l) => '<label class="filter filter--' + l + '"><input type="checkbox" data-filter-lane="' + l + '" checked> ' + LANES[l] + '</label>').join('') + '<label class="filter"><input type="checkbox" data-filter-technical> Technical records (' + nTech + ')</label><button type="button" data-expand-all>Expand all</button><button type="button" data-collapse-all>Collapse all</button><button type="button" data-export-evidence title="Download the Controller timeline and the DSH activity, each with its trust class and execution origin">Export evidence (JSON)</button></div>' +
      '<div class="legend" aria-hidden="true">' + Object.entries(LANES).map(([k, v]) => chip(v, 'lane-' + k, 'lane')).join('') + '<span class="muted">⇄ handoff between Sentry and Nexus</span></div>' +
      '<main class="timeline" aria-label="Execution timeline">' + (order.length ? order.map((s) => renderStage(s, evs, opts, model)).join('') : '<p class="muted">No execution has been recorded yet.</p>') + '</main>' + renderSummary(model)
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
    // production (NX-03): no warning banner for the activation itself, only a plain statement; a refused production record says why
    if (a.kind === 'production-activation') return a.active === true
      ? '<div class="alert alert--info" data-activation="production"><strong>Production.</strong> Nexus Nova runs on this host with the owner\u2019s production configuration (' + esc(a.configDigest) + '), enabled ' + esc(a.enabledAt) + '. Strategies: ' + esc((a.strategies || []).join(', ')) + '.</div>'
      : '<div class="alert alert--error" data-activation="refused"><strong>Production activation refused.</strong> Reason: ' + esc(a.reason) + '. Nothing was enabled.</div>'
    if (a.active === true && a.mode === 'real') return '<div class="alert alert--warn" data-activation="active"><strong>Development activation (real mode).</strong> The strategy router’s classifier, the orchestrators, the workers and the independent reviewer run on the <strong>real provider route</strong>, and quality assurance runs on the <strong>real Sentry runtime in a Lima VM</strong> with exactly one QA agent (paid inference, authorized by the owner). All three strategies (Simple, Complex, Parallel) are composed behind the one automatic router' + (/^force-/.test(String(a.scenario || '')) ? '; <strong>while this activation is current it FORCES the ' + esc(String(a.scenario).slice(6)) + ' strategy</strong> for NEW tasks through the router’s documented development seam (every hard constraint still applies; decisions are labelled forced; each execution below shows its own strategy decision)' : '; the router chooses and no strategy is forced') + '. Privileged operator actions need a human confirmation at the host. Not for production' + (a.expiresAt ? ' · expires ' + esc(a.expiresAt) : '') + '.</div>'
    if (a.active === true && a.mode === 'provider') return '<div class="alert alert--warn" data-activation="active"><strong>Development activation (provider mode).</strong> The worker and the independent reviewer run on the <strong>real provider route</strong> (paid inference, authorized by the owner); the strategy classifier is a scripted double (always Simple) and the QA runtime is a deterministic test double. Not for production' + (a.expiresAt ? ' · expires ' + esc(a.expiresAt) : '') + '.</div>'
    if (a.active === true) return '<div class="alert alert--warn" data-activation="active"><strong>Development activation.</strong> This host runs Nexus Nova in <strong>' + esc(a.mode) + '</strong> mode (scenario <strong>' + esc(a.scenario) + '</strong>): the model is scripted and the QA runtime is a deterministic test double. No provider is called. Not for production' + (a.expiresAt ? ' · expires ' + esc(a.expiresAt) : '') + '.</div>'
    return '<div class="alert alert--error" data-activation="refused"><strong>Development activation refused.</strong> Reason: ' + esc(a.reason) + '. Nothing was enabled.</div>'
  }

  function renderNewTask(nova) {
    const enabled = nova && nova.enabled && nova.lifecycle !== false
    return '<section class="newtask" aria-label="New Nexus Nova task"><h2>New task</h2><p>' + chip('Engine: Nexus Nova', 'lane-nexus', 'lane') + ' <span class="muted">one unified mode — Nexus picks the strategy automatically and records why.</span></p>' +
      (enabled ? '<p class="muted">Nova is enabled on this host' + (nova.ready === false ? ' but not ready' : '') + (nova.executor ? ' (executor: ' + esc(nova.executor) + ')' : '') + '.</p><form data-newtask><label>Workspace path<input name="workspace" required autocomplete="off" placeholder="/path/to/registered/workspace"></label><label>Task<textarea name="prompt" required rows="3" maxlength="4000" placeholder="Describe the engineering task"></textarea></label><button type="submit">Submit to the Controller</button><output data-newtask-out role="status"></output></form>'
        : '<div class="alert alert--warn"><strong>Nexus Nova is not enabled on this host.</strong> ' + esc(nova && nova.reason ? nova.reason : nova && nova.enabled ? 'The Nova Foundation is enabled but the trusted host has not attached the Controller-owned lifecycle, so a task cannot be submitted from here. Existing executions below stay readable.' : 'The trusted host has not enabled the Nova Foundation, so submission is unavailable. Enabling it is a trusted-host composition (options.nova.enabled and the lifecycle manager), never a UI setting; a development activation exists only in the dev harness (ui/nexus-controller/tools/nova-dashboard-dev.cjs). Existing executions below stay readable.') + '</div>') + '</section>'
  }

  return { esc, merge, isTerminal, renderRun, renderGate, renderActivation, renderIndex, renderEvent, renderStage, renderActivity, renderUsage, pairActivity, exportEvidence, originOf, renderSummary, renderHeader, renderNewTask, detailHtml, OUTCOME, LANES }
})

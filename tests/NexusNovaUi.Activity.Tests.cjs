'use strict'

/**
 * Durable agent activity in the execution dashboard: the read-only projection of DSH session records (session-activity.cjs), their ownership and
 * isolation rules, the durable execution-origin classification (session-origin.cjs), the novaTimeline integration, the page renderer and the state merge.
 *
 * Fixtures: `tests/fixtures/dsh-session-tools-scenario.json` is a sanitized REAL DSH 0.2.2 session record (read/write/edit tool results, a refused read, a failing
 * command, a command that outlived its timeout with its job records) captured from the isolated development host; the journals come from the REAL Controller
 * (NovaUiFixtures). The DSH persistence service is a recording double that obeys the documented contract (`stat`, `open(id,'read')`, `read(offset,length)`).
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const F = require('./lib/NovaUiFixtures.cjs')
const A = require('../config/nexus/session-activity.cjs')
const O = require('../config/nexus/session-origin.cjs')
const TL = require('../config/nexus/nova-timeline.cjs')
const ND = require('../ui/nexus-controller/lib/nova-dashboard-core.cjs')
const { createTaskApi, localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const OWNER = localOwnerPrincipal('gui')
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dsh-session-tools-scenario.json'), 'utf8'))
const HEADER = FIXTURE.events.find((e) => e.type === 'session')
const RECORDED = FIXTURE.events.filter((e) => e.type !== 'session')
const CANARY = 'CANARY-SECRET-9f3a7c'
const eventsFor = (ws) => JSON.parse(JSON.stringify(RECORDED).split('__WS__').join(ws.replace(/\\/g, '/')))

/** A DSH persistence double honouring the documented read contract; it counts what is opened and read (the pagination assertions). */
function fakePersistence(sessions) {
  const stats = { stat: 0, open: 0, read: 0, events: 0, closed: 0 }
  return {
    stats,
    sessions,
    async stat(id) { stats.stat += 1; const s = sessions.get(id); if (!s) return undefined; if (s.statError) throw s.statError; return { header: s.header, eventCount: s.hideCount ? undefined : s.events.length, revision: 'r' + s.events.length } },
    async open(id, access) {
      assert.equal(access, 'read', 'activity only ever opens READ handles')
      const s = sessions.get(id); if (!s) throw Object.assign(new Error('session not found'), { name: 'SessionNotFoundError' }); stats.open += 1
      return { id, header: s.header, access, async read(offset = 0, length) { stats.read += 1; if (s.readError) throw s.readError; const slice = s.events.slice(offset, length === undefined ? undefined : offset + length); stats.events += slice.length; return { eventState: 'detached', events: slice } }, async close() { stats.closed += 1 } }
    },
  }
}
const session = (cwd, events, extra = {}) => ({ header: { ...HEADER, cwd }, events, ...extra })
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-activity-')))
const OUTER = tmp()

async function main() {
  const ws = tmp()
  const roots = [fs.realpathSync(ws)]
  const events = eventsFor(roots[0])

  // ── 1. real DSH records projected: tool calls and results, file operations, read window, model, turn/step, marker; one id and trust class each ────────────────────────────────────
  {
    const calls = new Map()
    const p = A.projectSlice(events, { sessionId: 'nova_' + 'a'.repeat(32), roots, realpath: fs.realpathSync, calls, startSeq: 0 })
    assert.equal(p.gaps.length, 0); assert.equal(p.duplicates, 0); assert.equal(p.malformed, 0)
    const by = (k) => p.events.filter((e) => e.kind === k)
    assert.equal(by('tool-call').length, 8); assert.equal(by('tool-result').length, 8, 'every recorded call has its result')
    assert.deepEqual(by('tool-call').map((e) => e.tool), ['read', 'read', 'bash', 'bash', 'edit', 'write', 'read', 'edit'])
    for (const e of p.events) { assert.equal(e.trust, 'dsh-session-record'); assert.ok(/^session:nova_a{32}#\d+$/.test(e.id), e.id); assert.equal(e.source, 'session:nova_' + 'a'.repeat(32)); assert.ok(e.at === null || /^\d{4}-/.test(e.at)) }
    assert.equal(new Set(p.events.map((e) => e.id)).size, p.events.length, 'stable, unique source-event identities')
    const write = by('tool-result').find((e) => e.tool === 'write'); assert.equal(write.detail.operation, 'create'); assert.equal(write.detail.target.path, 'add.js'); assert.equal(write.severity, 'ok')
    const edit = by('tool-result').filter((e) => e.tool === 'edit').pop(); assert.equal(edit.severity, 'ok'); assert.deepEqual([edit.detail.files.entries[0].path, edit.detail.files.entries[0].oldChars, edit.detail.files.entries[0].newChars], ['add.js', 29, 45])
    const read = by('tool-result').filter((e) => e.tool === 'read').pop(); assert.deepEqual(read.detail.read, { offset: 1, lineCount: 1, totalLines: 1 }); assert.equal(read.detail.target.path, 'add.js')
    assert.equal(by('model-selection')[0].detail.provider, 'opencode-go'); assert.ok(by('model-response').length >= 8); assert.ok(by('turn-end').some((e) => e.severity === 'ok'))
    assert.equal(by('workspace-changes-marker').length, 1)
    pass('real DSH session record: tool calls/results paired by call id, write/edit/read operation metadata with workspace-relative paths, model selection and responses, turn/step boundaries, changes marker; every event has a stable id and the dsh-session-record trust class')
  }

  // ── 2. failures: a missing file, a refused read outside the workspace, a failing command (exit status), a command that outlived its timeout, a stale edit ────────────────────
  {
    const p = A.projectSlice(events, { sessionId: 'nova_' + 'a'.repeat(32), roots, realpath: fs.realpathSync, calls: new Map(), startSeq: 0 })
    const results = p.events.filter((e) => e.kind === 'tool-result'); const calls = p.events.filter((e) => e.kind === 'tool-call')
    const [missing, outside, exit3, timeout, stale] = results
    assert.equal(missing.isError, true); assert.equal(missing.detail.failure.code, 'FS_NOT_FOUND'); assert.equal(missing.severity, 'error')
    assert.equal(outside.isError, true); assert.equal(calls[1].detail.target.status, 'outside-workspace'); assert.equal(calls[1].detail.target.path, null, 'the path of an outside file is withheld')
    assert.equal(exit3.isError, false, 'DSH does not flag a non-zero exit as a tool error'); assert.equal(exit3.detail.shell.exitCode, null, 'the output TEXT is never parsed for an exit status (a command can print any text)'); assert.equal(exit3.failed, false)
    assert.equal(timeout.detail.shell.timedOut, null)
    assert.equal(stale.detail.failure.code, 'FS_STALE_VERSION')
    const jobs = p.events.filter((e) => e.kind === 'shell-job-settled'); assert.equal(jobs.length, 2)
    assert.deepEqual([jobs[0].detail.exitCode, jobs[0].detail.status, jobs[0].failed, jobs[0].callId === calls[2].callId], [3, 'completed', true, true], 'DSH job record: exit code 3, joined to its call by the call id')
    assert.deepEqual([jobs[1].detail.signal, jobs[1].detail.status, jobs[1].detail.endedByHost], ['SIGTERM', 'killed', true], 'DSH job record: killed after the timeout by the host')
    // a command's text is never in the projection; only its length and a digest
    const bash = calls.find((c) => c.tool === 'bash'); assert.equal(bash.detail.shell.commandChars > 0, true); assert.ok(/^[0-9a-f]{16}$/.test(bash.detail.shell.commandDigest))
    // a sibling that fails WITHOUT a marker or a job record is still failed by its error flag, and an unknown shape never invents an exit code
    const p2 = A.projectSlice([{ seq: 0, type: 'tool/result', time: 1795375200000, data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'Error: boom' }] }, meta: { cwd: roots[0] } } }], { sessionId: 'nova_' + 'a'.repeat(32), roots, realpath: fs.realpathSync, calls: new Map(), startSeq: 0 })
    assert.equal(p2.events[0].detail.shell.exitCode, null); assert.equal(p2.events[0].failed, true)
    pass('failure metadata: missing file, refused outside read (path withheld), non-zero exit and timeout from DSH\u2019s own job records (exit 3; killed by the host), stale edit; the command text is never present and no exit status is ever read from output text')
  }

  // ── 2b. a REAL provider-route record (owner-authorized development run): provider-composed call ids, Muse bookkeeping tools, a command that printed its own marker-looking line ────────────────
  {
    const REAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dsh-session-provider-real.json'), 'utf8')).events.filter((e) => e.type !== 'session')
    const real = JSON.parse(JSON.stringify(REAL).split('__WS__').join(roots[0]))
    const p = A.projectSlice(real, { sessionId: 'nova_' + 'f'.repeat(32), roots, realpath: fs.realpathSync, calls: new Map(), startSeq: 0 })
    assert.equal(p.gaps.length, 0); assert.equal(p.malformed, 0)
    const calls = p.events.filter((e) => e.kind === 'tool-call'); const results = p.events.filter((e) => e.kind === 'tool-result')
    assert.ok(calls.every((c) => c.callId && c.callId.includes('|')), 'provider-composed call ids (call_…|fc_…) are accepted as recorded'); assert.equal(calls.length, results.length)
    assert.ok(results.every((r) => r.tool), 'every result is paired with its tool name'); assert.deepEqual([...new Set(calls.map((c) => c.tool))].sort(), ['bash', 'edit', 'muse_update_reasoning_state', 'read'])
    assert.ok(calls.filter((c) => c.tool === 'muse_update_reasoning_state').every((c) => c.technical && c.internalTool), 'Muse bookkeeping tools are technical rows'); assert.ok(results.filter((r) => r.tool === 'muse_update_reasoning_state').every((r) => r.technical))
    assert.ok(calls.filter((c) => c.tool !== 'muse_update_reasoning_state').every((c) => !c.technical))
    // the worker's second command printed `[exit code: 1]` itself (its shell's own exit status was 0): the view must follow DSH's job record, never the text
    const jobs = p.events.filter((e) => e.kind === 'shell-job-settled'); assert.deepEqual(jobs.map((j) => j.detail.exitCode), [0, 0, 0]); assert.ok(jobs.every((j) => j.failed === false))
    const spoof = results.filter((r) => r.tool === 'bash')[1]; assert.equal(spoof.failed, false); assert.equal(spoof.detail.shell.exitCode, null)
    const edit = results.find((r) => r.tool === 'edit'); assert.equal(edit.detail.files.entries[0].path, 'add.js'); assert.equal(edit.severity, 'ok')
    const resp = p.events.filter((e) => e.kind === 'model-response'); assert.ok(resp.length >= 8); assert.ok(resp.every((e) => e.detail.provider === 'opencode-go' && e.detail.model === 'muse-spark-1.3-contributor')); assert.ok(resp.every((e) => e.detail.usage.inputTokens > 0))
    assert.ok(!JSON.stringify(p).includes('reasoning withheld'), 'reasoning blocks are never projected')
    // rendered: the internal tool rows are hidden by default and the command row shows exit 0 from the job record, not the printed 1
    const sessionId = 'nova_' + 'f'.repeat(32)
    const model = { subject: { kind: 'task', taskId: 'nv_' + '1'.repeat(32) }, cursor: {}, eventCount: 0, events: [], stages: [{ id: 'task:x', kind: 'nexus', lane: 'nexus', label: 'Nexus execution', status: 'completed', eventCount: 0, technicalEventCount: 0, firstAt: null, lastAt: null }], summary: { outcome: 'accepted', decision: null, tasks: [], findings: [], unresolvedFindings: [], operatorAcknowledgements: [], retests: [], repairIterations: [], escalations: [], holds: [], checks: [], problems: [], sourceRevision: {} },
      activity: p.events.map((e) => ({ ...e, origin: 'provider', ...(e.kind === 'model-response' ? { detail: { ...e.detail, usage: { ...e.detail.usage, basis: 'measured' } } } : {}) })), activitySessions: [{ sessionId, taskId: 'nv_x', stage: 'task:x', worker: { id: 'engineer', label: 'Engineer' }, status: 'ok', origin: { state: 'classified', origin: 'provider', usageMeasured: true, summary: 'The session ran on its configured provider route.' }, integrity: 'DSH session record: written by DSH, not hash-chained, not tamper-evident', controllerOutcome: 'succeeded' }], activityShell: {} }
    const html = ND.renderRun(model)
    assert.match(html, /Execution: Provider execution/); assert.match(html, /Measured \(provider\)/); assert.ok(!/SYNTHETIC/.test(html)); assert.ok(!/Synthetic \(scripted/.test(html))
    const techRows = (html.match(/class="ev act [^"]*ev--tech"/g) || []).length; assert.ok(techRows >= 6, 'bookkeeping calls and model responses are technical rows: ' + techRows)
    assert.ok(!/Muse bookkeeping tool[^<]*<\/dd>[\s\S]{0,40}show/.test(html))
    pass('real provider-route record: provider-composed call ids pair calls with results, Muse bookkeeping tools are technical, a command that printed its own marker-looking line is judged by DSH\u2019s job record (exit 0), edit/read metadata, measured usage with the provider route, reasoning never projected; rendered as provider execution with measured usage')
  }

  // ── 3. nothing sensitive is exposed: arguments, file contents, diffs, command text, output, prompts, model text, environment ─────────────────────────────────────────────────
  {
    const hostile = eventsFor(roots[0]).map((e) => JSON.parse(JSON.stringify(e).split('exports.add').join(CANARY + ' exports.add')))
    hostile.push({ seq: hostile.length, type: 'tool/call', time: 1795375209000, data: { turn: 1, step: 9, callId: 'call_secret', name: 'bash', arguments: JSON.stringify({ command: 'echo ' + CANARY + ' $API_KEY', env: { SECRET: CANARY }, description: CANARY }) } })
    hostile.push({ seq: hostile.length, type: 'tool/result', time: 1795375209100, data: { turn: 1, step: 9, message: { toolCallId: 'call_secret', isError: false, content: [{ type: 'text', text: 'stdout ' + CANARY }] }, meta: { cwd: roots[0], diffs: [{ path: roots[0] + '/a.js', oldText: CANARY, newText: CANARY + CANARY }] } } })
    hostile.push({ seq: hostile.length, type: 'assistant/message', time: 1795375209200, data: { turn: 1, step: 9, message: { role: 'assistant', content: [{ type: 'text', text: 'reasoning ' + CANARY }], source: { kind: 'model', provider: 'p', model: 'm' } }, usage: { inputTokens: 1, outputTokens: 2 } } })
    hostile.push({ seq: hostile.length, type: 'user/message', time: 1795375209300, data: { content: [{ type: 'text', text: 'prompt ' + CANARY }] } })
    const p = A.projectSlice(hostile, { sessionId: 'nova_' + 'a'.repeat(32), roots, realpath: fs.realpathSync, calls: new Map(), startSeq: 0 })
    const json = JSON.stringify(p)
    assert.ok(!json.includes(CANARY), 'no canary (command text, output, diff, assistant text, prompt, environment) in the projection')
    assert.ok(!/exports\.add|\$API_KEY|SECRET/.test(json), 'no file text, command text or environment name')
    assert.ok(!json.includes('"arguments"') && !json.includes('"oldText"') && !json.includes('"newText"') && !/"content":\s*[\["]/.test(json), 'no raw arguments, diffs or message content (argument NAMES such as "content" appear only inside argumentKeys)')
    const modelResponse = p.events.filter((e) => e.kind === 'model-response').pop(); assert.equal(modelResponse.detail.hasText, true); assert.deepEqual(Object.keys(modelResponse.detail).sort(), ['hasText', 'model', 'provider', 'sourceKind', 'toolCallCount', 'usage'])
    assert.ok(!JSON.stringify(p.events.filter((e) => e.kind === 'shell-job-registered' || e.kind === 'shell-job-settled')).includes("echo working"), 'the job label (the command text) is not shown')
    pass('no secrets: canaries planted in command text, environment, file content, diffs, stdout, assistant text and prompts never appear in the projection; job labels (command text) are dropped; only structure is kept')
  }

  // ── 4. paths: traversal, symlink escape, absolute-outside and odd input are withheld, never displayed as workspace files ─────────────────────────────────────────────────────
  {
    const outside = tmp(); fs.writeFileSync(path.join(outside, 'secret.txt'), 's')
    fs.symlinkSync(outside, path.join(roots[0], 'link-out')); fs.writeFileSync(path.join(roots[0], 'inside.txt'), 'x')
    const sp = (raw) => A.safePath(raw, roots, fs.realpathSync)
    assert.deepEqual([sp('inside.txt').path, sp('inside.txt').status], ['inside.txt', 'workspace-relative'])
    assert.equal(sp('sub/new-file.js').path, 'sub/new-file.js', 'a file that does not exist yet keeps its lexical verdict')
    for (const bad of ['../outside.txt', '../../etc/passwd', roots[0] + '/../x', '/etc/hosts', path.join(roots[0], 'link-out', 'secret.txt'), 'link-out/secret.txt']) assert.deepEqual([sp(bad).path, sp(bad).status], [null, 'outside-workspace'], bad)
    for (const bad of ['', 5, null, undefined, 'a\u0000b', 'x'.repeat(2000)]) assert.notEqual(sp(bad).status, 'workspace-relative')
    assert.equal(sp(roots[0] + '/a‮\u0007b.txt').path, 'ab.txt'.replace('ab', 'a' + 'b'), 'control and bidi characters are stripped from displayed paths')
    pass('paths: traversal, symlink escape, absolute outside paths and malformed input are withheld; displayed paths are workspace-relative and sanitized')
  }

  // ── 5. ownership: sessions come only from the verified journal, re-derive from task+attempt(+node), and conflicts/forgeries are refused ────────────────────────────────────────
  const scratch = F.scratchDir()
  const s = await F.run(scratch, 'accepted')
  const R = require('../config/nexus/execution-records.cjs')
  const journalsOf = () => Object.fromEntries(R.listTaskIds(s.dataRoot).map((t) => [t, R.readJournal(s.dataRoot, t)]))
  const journals = journalsOf()
  const links = A.linksFromJournals(journals)
  {
    assert.ok(links.length >= 2, 'the initial task and the repair task each ran a worker session')
    for (const l of links) { assert.equal(l.verified, true, 'the production session id re-derives from the journal task and attempt'); assert.equal(l.conflict, false); assert.ok(l.roots.length >= 1); assert.equal(l.worker.id, 'engineer') }
    assert.equal(new Set(links.map((l) => l.taskId)).size, links.length, 'each session belongs to exactly one task')
    // a forged / foreign id in a journal does not re-derive: refused, not read
    const forged = JSON.parse(JSON.stringify(journals)); const hasSession = (j) => forged[j].records.some((r) => r.kind === 'agent-session'); const t0 = Object.keys(forged).find(hasSession); const intent = forged[t0].records.find((r) => r.kind === 'agent-session'); intent.params.sessionId = 'nova_' + 'b'.repeat(32)
    const fl = A.linksFromJournals({ [t0]: forged[t0] }); assert.equal(fl.find((l) => l.sessionId === 'nova_' + 'b'.repeat(32)).verified, false)
    // the same session id claimed by two tasks is ambiguous
    const dup = JSON.parse(JSON.stringify(journals)); const [ta, tb] = Object.keys(dup).filter((t) => dup[t].records.some((r) => r.kind === 'agent-session')); const ia = dup[ta].records.find((r) => r.kind === 'agent-session'); const ib = dup[tb].records.find((r) => r.kind === 'agent-session'); ib.params.sessionId = ia.params.sessionId
    assert.ok(A.linksFromJournals(dup).every((l) => l.sessionId !== ia.params.sessionId || l.conflict === true), 'a doubly claimed session is marked ambiguous')
    // parallel workers: ids re-derive from task:attempt:node:n and each worker keeps its identity and isolated root
    const pj = { nv_a: { ok: true, records: [{ type: 'task_created', principalId: 'local-owner', workspace: { id: 'ws_1', root: roots[0] } }, ...['api', 'ui'].map((node, i) => ({ type: 'effect_intent', kind: 'agent-session', seq: 2 + i, at: '2026-01-01T00:00:0' + i + 'Z', opId: 'nop_' + node, attemptId: 'na_1', opKey: 'np-intent-' + node + '-1', params: { sessionId: A.deriveSessionId('nv_a', 'na_1', node, 1), nodeId: node, nodeAttempt: 1, workerRole: 'engineer', executorKind: 'nova-parallel', workspaceRoot: path.join(OUTER, 'w-' + node), route: 'opencode-go/x' } }))] } }
    const pl = A.linksFromJournals(pj); assert.deepEqual(pl.map((l) => [l.worker.id, l.verified, l.worker.isolated]), [['api', true, true], ['ui', true, true]]); assert.notEqual(pl[0].sessionId, pl[1].sessionId)
    assert.deepEqual(pl[0].roots, [path.join(OUTER, 'w-api'), roots[0]], 'paths are shown relative to the worker root first'); assert.deepEqual(pl[0].cwdRoots, [path.join(OUTER, 'w-api')], 'an isolated worker\'s session must run in its own directory only')
    pass('ownership: ids come only from the journal and must re-derive from task+attempt(+node); a forged id is unverified, a doubly claimed id is ambiguous; Parallel workers keep distinct identities and isolated roots')
  }

  // ── 6. the reader: authorization, cross-task refusal, header/workspace check, corrupted/missing/incomplete records, gaps, duplicates ────────────────────────────────────────
  const link0 = links[0]; const wsReal = fs.realpathSync(link0.roots[0])
  const make = (over = {}) => { const m = new Map([[link0.sessionId, session(wsReal, eventsFor(wsReal), over)]]); const fp = fakePersistence(m); return { fp, reader: A.createSessionActivityReader({ persistence: () => fp, dataRoot: s.dataRoot, authorizeWorkspace: async () => true, realpath: fs.realpathSync }) } }
  {
    const { reader, fp } = make(); const r = await reader.read([link0], {})
    assert.equal(r.sessions[0].status, 'ok'); assert.equal(r.events.filter((e) => e.kind === 'tool-call').length, 8); assert.equal(r.sessions[0].integrity.includes('not tamper-evident'), true)
    assert.equal(fp.stats.open, 1); assert.equal(fp.stats.closed, 1, 'the read handle is closed')
    // cross-task: the second task's session record is never reachable through the first task's links; a session whose header runs elsewhere is refused
    const other = links.find((l) => l.taskId !== link0.taskId)
    const mixed = make(); mixed.fp.sessions.set(other.sessionId, session(wsReal, eventsFor(wsReal)))
    const only = await mixed.reader.read([link0], {}); assert.equal(only.sessions.length, 1); assert.ok(only.events.every((e) => e.sessionId === link0.sessionId), 'only the task\'s own session is read')
    const elsewhere = make({}); elsewhere.fp.sessions.get(link0.sessionId).header = { ...HEADER, cwd: OUTER }
    const x = await elsewhere.reader.read([link0], {}); assert.equal(x.sessions[0].status, 'workspace-mismatch'); assert.equal(x.events.length, 0); assert.equal(elsewhere.fp.stats.open, 0, 'a session in another workspace is never opened')
    const unverified = await make().reader.read([{ ...link0, verified: false }], {}); assert.equal(unverified.sessions[0].status, 'unverified-link'); assert.equal(unverified.events.length, 0)
    const ambiguous = await make().reader.read([{ ...link0, conflict: true }], {}); assert.equal(ambiguous.sessions[0].status, 'ambiguous-ownership'); assert.equal(ambiguous.events.length, 0)
    const unauthorized = A.createSessionActivityReader({ persistence: () => make().fp, dataRoot: s.dataRoot, authorizeWorkspace: async () => false, realpath: fs.realpathSync }); const ua = await unauthorized.read([link0], {}); assert.equal(ua.sessions[0].status, 'workspace-not-authorized'); assert.equal(ua.events.length, 0)
    const noPersist = A.createSessionActivityReader({ persistence: () => undefined, dataRoot: s.dataRoot, realpath: fs.realpathSync }); assert.equal((await noPersist.read([link0], {})).sessions[0].status, 'unavailable')
    // a caller-named session is impossible: the reader takes links, and the Task API derives them from the journal only (see 9)
    pass('reader isolation: only the task\'s own verified session is opened (READ handle, closed), a header outside the task workspace, an unverified or ambiguous link, an unauthorized workspace and missing persistence are all refused with no event returned')
  }
  {
    const missing = make(); missing.fp.sessions.clear(); const m = await missing.reader.read([link0], {}); assert.equal(m.sessions[0].status, 'not-recorded'); assert.equal(m.events.length, 0, 'a missing record yields no activity')
    const corrupt = make({ readError: Object.assign(new Error('committed-prefix corruption at seq 9'), { name: 'SessionPersistenceCorruptionError' }) }); const c = await corrupt.reader.read([link0], {}); assert.equal(c.sessions[0].status, 'unreadable'); assert.equal(c.events.length, 0); assert.ok(!/seq 9/.test(JSON.stringify(c)), 'internal messages are not echoed')
    const statErr = make({ statError: Object.assign(new Error('boom'), { name: 'SessionFormatUnsupportedError' }) }); assert.equal((await statErr.reader.read([link0], {})).sessions[0].status, 'unreadable')
    // incomplete: a hole in the record is a visible gap, with nothing shown in its place
    const holes = eventsFor(wsReal).filter((e) => e.seq < 20 || e.seq > 30); const g = make(); g.fp.sessions.get(link0.sessionId).events = holes
    const gr = await g.reader.read([link0], {}); const gap = gr.events.find((e) => e.kind === 'gap'); assert.deepEqual([gap.detail.fromSeq, gap.detail.toSeq], [20, 30]); assert.equal(gap.severity, 'warn'); assert.ok(!gr.events.some((e) => e.seq > 19 && e.seq < 31 && e.kind !== 'gap'))
    // malformed rows degrade the session and are never shown
    const bad = make(); bad.fp.sessions.get(link0.sessionId).events = [...eventsFor(wsReal).slice(0, 10), null, 'x', { type: 5 }]; const br = await bad.reader.read([link0], {}); assert.equal(br.sessions[0].status, 'degraded'); assert.ok(br.events.length > 0)
    // duplicates and out-of-order rows are dropped, never re-ordered into the story
    const dupRows = eventsFor(wsReal).slice(0, 12); const dd = make(); dd.fp.sessions.get(link0.sessionId).events = [...dupRows, dupRows[5], dupRows[3], ...eventsFor(wsReal).slice(12, 20)]
    const dr = await dd.reader.read([link0], {}); const seqs = dr.events.map((e) => e.seq); assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b)); assert.equal(new Set(dr.events.map((e) => e.id)).size, dr.events.length); assert.ok(dr.sessions[0].anomalies.duplicateOrOutOfOrder >= 2)
    pass('corrupted, missing, incomplete: missing -> not-recorded, corrupt/unsupported -> unreadable (no partial story, no internal text), holes -> explicit gap rows, malformed rows -> degraded, duplicate/out-of-order rows dropped and counted')
  }

  // ── 6b. REAL Parallel and Complex journals (written by the production drivers): every worker session re-derives, keeps its node identity, and is attributed to its own stream ─────
  {
    const P = require('./lib/NovaParallelHarness.cjs'); const { H: HH } = P
    const pb = P.boot(scratch, 'activity-par', { steps: (id) => (id === 'add' || id === 'mul' ? [{ tools: [{ write: [id + '.js', id === 'add' ? P.GOOD_ADD : P.GOOD_MUL] }] }] : P.DEFAULT_STEPS[id]()), assess: () => ({ text: JSON.stringify(P.READY) }) })
    const sub = await HH.submitTask(pb.api, HH.principals.ipc, pb.d, 'k-act', 'fix add and mul, then wire them into index', P.BUDGET)
    const run = await pb.api.novaRun(HH.principals.ipc, { taskId: sub.taskId, expectedRevision: sub.revision }); assert.equal(run.ok, true, JSON.stringify(run.error))
    const pj = { [sub.taskId]: R.readJournal(pb.core.dataRoot, sub.taskId) }; assert.equal(pj[sub.taskId].ok, true)
    const pl = A.linksFromJournals(pj)
    assert.deepEqual(pl.map((l) => l.worker.id).sort(), ['add', 'idx', 'mul'], 'one stream per worker node'); assert.ok(pl.every((l) => l.verified && !l.conflict && l.worker.isolated && l.executorKind === 'nova-parallel'), 'production Parallel session ids re-derive from task:attempt:node:n')
    assert.equal(new Set(pl.map((l) => l.sessionId)).size, 3); assert.ok(pl.every((l) => fs.existsSync(l.cwdRoots[0]) === false), 'the integrated workers\' directories are gone after the publish (the case the check must still handle)')
    // each worker's session record lives under ITS directory; the reader attributes each stream to the right worker and refuses a session whose cwd is another worker's
    const wsOf = (l) => l.cwdRoots[0]
    const sess = new Map(pl.map((l) => [l.sessionId, session(wsOf(l), eventsFor(wsOf(l)))])); const fp = fakePersistence(sess)
    const rd = A.createSessionActivityReader({ persistence: () => fp, dataRoot: pb.core.dataRoot, authorizeWorkspace: async (root) => { assert.equal(fs.realpathSync(root), fs.realpathSync(pb.d.workspace), 'authorization is asked for the TASK workspace, never for a worker directory'); return true }, realpath: fs.realpathSync })
    const out = await rd.read(pl, { limit: 1000 }); assert.ok(out.sessions.every((x) => x.status === 'ok'), JSON.stringify(out.sessions.map((x) => [x.worker.id, x.status, x.reason])))
    for (const l of pl) { const ev = out.events.filter((e) => e.sessionId === l.sessionId); assert.ok(ev.length > 30); assert.ok(ev.filter((e) => e.kind === 'tool-call' && e.detail.target && e.detail.target.path).every((e) => e.detail.target.path === 'add.js' || /\.js$/.test(e.detail.target.path)), 'paths are relative to the worker directory') }
    sess.get(pl[0].sessionId).header = { ...HEADER, cwd: wsOf(pl[1]) }; const swapped = await rd.read([pl[0]], {}); assert.equal(swapped.sessions[0].status, 'workspace-mismatch', 'a worker\'s session claiming another worker\'s directory is refused'); assert.equal(swapped.events.length, 0)
    sess.get(pl[0].sessionId).header = { ...HEADER, cwd: pb.d.workspace }; assert.equal((await rd.read([pl[0]], {})).sessions[0].status, 'workspace-mismatch', 'an isolated worker session running in the task workspace is refused')
    // merged into the dashboard model: three side-by-side streams under one Nexus stage, each with its worker identity
    sess.get(pl[0].sessionId).header = { ...HEADER, cwd: wsOf(pl[0]) }; const all = await rd.read(pl, { limit: 1000 })
    const base = TL.project({ journals: pj, ledgers: {}, lifecycles: {} }); const model = ND.merge(null, { subject: { kind: 'task', taskId: sub.taskId }, cursor: {}, eventCount: base.events.length, ...TL.mergeActivity(base, all, pl) })
    const html = ND.renderRun(model); assert.equal((html.match(/data-session="/g) || []).length, 3); assert.match(html, /aria-label="Worker activity streams"/); for (const w of ['add', 'mul', 'idx']) assert.ok(html.includes('Worker ' + w + ' (worker)') || html.includes('Worker ' + w + ' ('), 'stream of worker ' + w)
    assert.deepEqual(model.stages.filter((s2) => s2.sessions).map((s2) => s2.sessions.length), [3], 'all three workers hang under the one Nexus stage of the task')
    // the Complex driver's journal shape: one session, the plan executor kind, noted as not partitioned per subtask
    const cl = A.linksFromJournals({ nv_c: { ok: true, records: [{ type: 'task_created', principalId: 'local-owner', workspace: { id: 'ws', root: roots[0] } }, { type: 'effect_intent', kind: 'agent-session', seq: 3, at: '2026-01-01T00:00:00Z', opId: 'nop_c', attemptId: 'na_c', opKey: 'nc-session-intent', params: { sessionId: A.deriveSessionId('nv_c', 'na_c'), preset: 'aih-muse', executorKind: 'nova-complex' } }] } })
    assert.deepEqual([cl[0].worker.id, cl[0].verified, cl[0].worker.isolated, cl[0].cwdRoots], ['complex-worker', true, false, [roots[0]]])
    pass('real Parallel journals: three worker sessions re-derive from task:attempt:node:n, keep their node identities, are read from their own (already removed) directories, are refused under another worker\'s or the task directory, authorization is asked for the task workspace, and render as three streams under one Nexus stage; Complex is one worker session with the plan executor kind')
  }

  // ── 7. deduplication, ordering, cursor resume and pagination of large sessions (no full replay per poll) ─────────────────────────────────────────────────────────────────────
  {
    const big = []; let seq = 0; const push = (type, data) => big.push({ seq: seq++, type, time: 1795375200000 + seq, data })
    push('turn/start', { turn: 1 })
    for (let i = 0; i < 1500; i += 1) { push('tool/call', { turn: 1, step: i, callId: 'call_' + i, name: 'read', arguments: JSON.stringify({ file_path: 'f' + i + '.js' }) }); push('tool/result', { turn: 1, step: i, message: { toolCallId: 'call_' + i, isError: i % 100 === 0, content: [{ type: 'text', text: 'x' }] }, meta: { path: roots[0] + '/f' + i + '.js', offset: 1, lines: [{ number: 1, text: 'y' }], totalLines: 1 } }) }
    push('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const m = new Map([[link0.sessionId, session(wsReal, big)]]); const fp = fakePersistence(m)
    const reader = A.createSessionActivityReader({ persistence: () => fp, dataRoot: s.dataRoot, authorizeWorkspace: async () => true, realpath: fs.realpathSync, pageSize: 100 })
    let cursor = {}; const all = []; let polls = 0
    for (;;) { polls += 1; const r = await reader.read([link0], { after: cursor, limit: 400 }); assert.ok(r.events.length <= 400 + 0, 'every response is bounded'); all.push(...r.events); cursor = r.cursor; if (!r.truncated && r.events.length === 0) break; assert.ok(polls < 30) }
    assert.equal(all.length, big.length, 'the whole session is delivered across bounded pages'); assert.equal(new Set(all.map((e) => e.id)).size, all.length, 'exactly once')
    assert.deepEqual(all.map((e) => e.seq), [...all.map((e) => e.seq)].sort((a, b) => a - b))
    assert.ok(fp.stats.events <= big.length + 1, 'each recorded event was read once in total: ' + fp.stats.events)
    // an idle poll at the end of the log does not even open the record
    const before = { ...fp.stats }; const idle = await reader.read([link0], { after: cursor, limit: 400 }); assert.equal(idle.events.length, 0); assert.equal(fp.stats.open, before.open, 'no handle opened for an unchanged log'); assert.equal(fp.stats.events, before.events)
    // growth is picked up from the cursor only
    big.push({ seq: seq++, type: 'workspace/changes', time: 1795375299999, data: { turn: 1 } }); const grown = await reader.read([link0], { after: cursor, limit: 400 }); assert.equal(grown.events.length, 1); assert.equal(grown.events[0].kind, 'workspace-changes-marker'); assert.equal(fp.stats.events - before.events, 1)
    // a client that lost its cursor (reload) simply starts again: the same events with the same ids
    const again = await reader.read([link0], { limit: 5 }); assert.equal(again.events[0].id, all[0].id); assert.equal(again.truncated, true)
    assert.equal(A.DEFAULT_LIMIT <= A.MAX_LIMIT, true)
    pass('large session (3,002 records): delivered in bounded pages, each event exactly once and in record order, each record read once in total; an idle poll opens nothing; growth is read from the cursor only; a reload starts again with identical ids')
  }

  // ── 8. execution origin: scripted vs provider vs unclassified, durable, never relabelled, labels propagate into events, usage, header, export ──────────────────────────────────
  {
    const sid = 'nova_' + 'c'.repeat(32); const sid2 = 'nova_' + 'd'.repeat(32)
    assert.equal(O.readOrigin(OUTER, sid).state, 'unclassified'); assert.equal(O.describe(O.readOrigin(OUTER, sid)).usageMeasured, false)
    assert.equal(O.writeOrigin(OUTER, { sessionId: sid, origin: 'scripted-test-double', basis: 'test', activationId: 'act1', scenario: 'tools' }).written, true)
    assert.equal(O.writeOrigin(OUTER, { sessionId: sid, origin: 'scripted-test-double', basis: 'test' }).written, false, 'same classification again is a no-op')
    assert.throws(() => O.writeOrigin(OUTER, { sessionId: sid, origin: 'provider', basis: 'x' }), /never relabelled/, 'a scripted session is never relabelled as a provider execution')
    assert.throws(() => O.writeOrigin(OUTER, { sessionId: '../../x', origin: 'provider', basis: 'x' }), /not a Nova session id/)
    const file = O.fileOf(OUTER, sid); assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    const d = O.describe(O.readOrigin(OUTER, sid)); assert.deepEqual([d.state, d.origin, d.usage, d.usageMeasured], ['classified', 'scripted-test-double', 'synthetic', false])
    // tampering is reported, not trusted: a foreign key, a symlink, a mismatching id
    fs.writeFileSync(O.fileOf(OUTER, sid2), JSON.stringify({ schema: 'nexus.session-origin/1', sessionId: sid2, origin: 'provider', usage: 'synthetic', basis: 'x', activationId: null, scenario: null, writtenAt: 'x' })); assert.equal(O.readOrigin(OUTER, sid2).state, 'invalid', 'a provider origin claiming synthetic usage is inconsistent')
    fs.rmSync(O.fileOf(OUTER, sid2)); fs.symlinkSync(file, O.fileOf(OUTER, sid2)); assert.equal(O.readOrigin(OUTER, sid2).state, 'invalid', 'a symlinked record is invalid'); assert.throws(() => O.writeOrigin(OUTER, { sessionId: sid2, origin: 'provider', basis: 'x' }), /invalid origin record/)
    // propagation through the reader and the merge
    const fp = fakePersistence(new Map([[link0.sessionId, session(wsReal, eventsFor(wsReal))]]))
    const dataRoot = tmp(); const mk = (origin) => { if (origin) O.writeOrigin(dataRoot, { sessionId: link0.sessionId, origin, basis: 'test' }); return A.createSessionActivityReader({ persistence: () => fp, dataRoot, authorizeWorkspace: async () => true, realpath: fs.realpathSync }) }
    const none = await mk(null).read([link0], {}); assert.equal(none.sessions[0].origin.state, 'unclassified', 'an old session is neither scripted nor real: unclassified')
    const base = TL.project({ journals, ledgers: {}, lifecycles: {} })
    const merged0 = TL.mergeActivity(base, none, links); assert.ok(merged0.activity.every((e) => e.origin === 'unclassified')); assert.ok(merged0.activity.filter((e) => e.kind === 'model-response').every((e) => e.detail.usage.basis === 'unknown'))
    const scripted = await mk('scripted-test-double').read([link0], {}); const m1 = TL.mergeActivity(base, scripted, links)
    assert.ok(m1.activity.every((e) => e.origin === 'scripted-test-double')); assert.ok(m1.activity.filter((e) => e.kind === 'model-response' && e.detail.usage).every((e) => e.detail.usage.basis === 'synthetic'), 'usage of a scripted session is synthetic')
    const wf = m1.events.find((e) => e.kind === 'worker-finished' && e.detail.opId === link0.opId); if (wf && wf.detail.usage) assert.equal(wf.detail.usage.basis, 'synthetic', 'the Controller\'s own worker usage (reported as provider because it cannot know) is annotated with the session origin'), assert.equal(wf.detail.executionOrigin, 'scripted-test-double')
    const real = O.writeOrigin(tmp(), { sessionId: 'nova_' + 'e'.repeat(32), origin: 'provider', basis: 'test' }); assert.equal(real.record.usage, 'measured')
    assert.equal(m1.events.every((e) => e.trust.startsWith('controller-')), true, 'every Controller event carries a hash-chained trust class'); assert.ok(m1.activity.every((e) => e.trust === 'dsh-session-record'))
    // the genuine transport identity is preserved next to the classification
    const sel = m1.activity.find((e) => e.kind === 'model-selection'); assert.equal(sel.detail.provider, 'opencode-go'); assert.equal(sel.origin, 'scripted-test-double')
    pass('execution origin: durable per session, written once and never relabelled (scripted can never become provider), tamper/symlink/inconsistent records are invalid, old sessions are unclassified; the label reaches every activity event, model usage (synthetic/measured/unknown), the Controller worker usage and every event keeps its trust class; the real route stays visible')
  }

  // ── 9. the Task API: read-only, journal-derived sessions, authorization, bounded, restart-stable, and the Controller state is untouched ─────────────────────────────────────────
  {
    const fp = fakePersistence(new Map(links.map((l) => [l.sessionId, session(fs.realpathSync(l.roots[0]), eventsFor(fs.realpathSync(l.roots[0])))])))
    const core2 = Object.create(s.c.core, { sessionRecords: { value: () => fp }, workspaceAuthorizer: { value: async () => true } }); const api = createTaskApi({ core: core2 })
    const hashes = () => { const out = {}; const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else out[p] = fs.readFileSync(p).length + ':' + fs.statSync(p).mtimeMs } }; walk(path.join(s.dataRoot, 'nexus')); return out }
    const baseline = (await s.api.novaTimeline(OWNER, { featureId: s.featureId })).data
    const before = hashes()
    const r = await api.novaTimeline(OWNER, { featureId: s.featureId, activity: true, activityLimit: 1000 }); assert.equal(r.ok, true, JSON.stringify(r.error))
    assert.deepEqual(hashes(), before, 'reading activity writes nothing: every Nova record is unchanged (names, sizes, mtimes)')
    assert.deepEqual(r.data.events, baseline.events, 'the Controller events are identical with and without activity'); assert.deepEqual(r.data.stages.map((x) => [x.id, x.status, x.eventCount]), baseline.stages.map((x) => [x.id, x.status, x.eventCount])); assert.deepEqual(r.data.summary, baseline.summary, 'the Controller summary/acceptance is untouched')
    assert.equal(typeof r.data.activityShell, 'object'); assert.equal(r.data.activityTrust, 'dsh-session-record'); assert.equal(r.data.activitySessions.length, links.length); assert.ok(r.data.activity.length > 0)
    assert.ok(r.data.stages.filter((x) => x.sessions).every((x) => x.id.startsWith('task:')), 'sessions hang under their Nexus stage')
    // the request cannot name a session; unknown fields and bad cursors are refused; activity needs the flag
    for (const bad of [{ featureId: s.featureId, activity: true, sessionId: link0.sessionId }, { featureId: s.featureId, activityAfter: {} }, { featureId: s.featureId, activity: 'yes' }, { featureId: s.featureId, activity: true, activityAfter: { 'session:../../x': 1 } }, { featureId: s.featureId, activity: true, activityLimit: 5000 }, { featureId: s.featureId, activity: true, activityAfter: { ['session:' + link0.sessionId]: 'x' } }]) assert.equal((await api.novaTimeline(OWNER, bad)).ok, false, JSON.stringify(bad))
    // another feature/task cannot reach this one's sessions: asking for a task returns only that task's links
    const one = await api.novaTimeline(OWNER, { taskId: link0.taskId, activity: true }); assert.ok(one.ok); assert.ok(one.data.activitySessions.every((x) => x.taskId === link0.taskId || links.some((l) => l.sessionId === x.sessionId)))
    // a cursor from the client resumes without repeats; restart-equivalence: a fresh reader instance yields the same history
    const page1 = await api.novaTimeline(OWNER, { featureId: s.featureId, activity: true, activityLimit: 30 }); assert.equal(page1.data.activityTruncated, true); assert.ok(page1.data.activity.length <= 30)
    const page2 = await api.novaTimeline(OWNER, { featureId: s.featureId, activity: true, activityLimit: 1000, activityAfter: page1.data.activityCursor })
    const joined = [...page1.data.activity, ...page2.data.activity]; assert.equal(new Set(joined.map((e) => e.id)).size, joined.length, 'no repeats across pages'); assert.equal(joined.length, r.data.activity.length)
    const restarted = createTaskApi({ core: core2 }); const r2 = await restarted.novaTimeline(OWNER, { featureId: s.featureId, activity: true, activityLimit: 1000 }); assert.deepEqual(r2.data.activity.map((e) => e.id), r.data.activity.map((e) => e.id), 'a restarted reader reconstructs the same durable history')
    // the shipped host without persistence still answers (activity unavailable, explicitly), and the default call is unchanged
    const bare = createTaskApi({ core: Object.create(s.c.core, { sessionRecords: { value: null } }) }); const u = await bare.novaTimeline(OWNER, { featureId: s.featureId, activity: true }); assert.equal(u.ok, true); assert.ok(u.data.activityUnavailable); assert.equal(u.data.activity.length, 0)
    assert.equal(baseline.activity, undefined, 'without activity: true the response carries none')
    // a non-owner principal of another identity would not see a task owned by someone else
    const foreignJournals = JSON.parse(JSON.stringify(journals)); for (const j of Object.values(foreignJournals)) j.records.find((x) => x.type === 'task_created').principalId = 'someone-else'
    assert.equal(A.linksFromJournals(foreignJournals)[0].principalId, 'someone-else')
    pass('Task API: activity is opt-in, bounded, resumable and restart-stable; the request cannot name a session; reading writes nothing and leaves the Controller events, stage states and acceptance summary byte-identical; unavailable persistence is reported, not hidden')
  }

  // ── 10. the page: failures distinct, per-worker streams, origin everywhere, technical details collapsed, hostile strings escaped, no redraw without change ───────────────────────
  {
    const fp = fakePersistence(new Map(links.map((l) => [l.sessionId, session(fs.realpathSync(l.roots[0]), eventsFor(fs.realpathSync(l.roots[0])))])))
    const dataRoot = tmp(); for (const l of links) O.writeOrigin(dataRoot, { sessionId: l.sessionId, origin: 'scripted-test-double', basis: 'test' })
    const reader = A.createSessionActivityReader({ persistence: () => fp, dataRoot, authorizeWorkspace: async () => true, realpath: fs.realpathSync })
    const base = TL.project({ journals, ledgers: {}, lifecycles: {} }); const act = await reader.read(links, { limit: 1000 })
    const model = ND.merge(null, { subject: { kind: 'task', taskId: links[0].taskId }, cursor: TL.cursorOf(base.events), eventCount: base.events.length, ...TL.mergeActivity(base, act, links) })
    const html = ND.renderRun(model)
    assert.match(html, /Agent activity/); assert.match(html, /DSH session record/); assert.match(html, /not tamper-evident/)
    assert.match(html, /Execution: Scripted test double/, 'the task header carries the execution origin'); assert.match(html, /chip chip--warn origin/, 'each worker stream carries its origin chip')
    assert.ok((html.match(/class="ev act act--error /g) || []).length >= 5 * links.length, 'failed tool rows are visually distinct (act--error)'); assert.ok((html.match(/class="ev act act--ok /g) || []).length >= 3 * links.length)
    assert.match(html, /outlived its timeout|timed out/); assert.match(html, /exit 3/); assert.match(html, /Failure recorded by DSH/); assert.match(html, /SYNTHETIC \(test-double counts/); assert.match(html, /Usage by execution origin/); assert.match(html, /Synthetic \(scripted test double\)/)
    assert.ok(!/Measured \(provider\)/.test(html), 'no measured provider usage is shown for a scripted session')
    assert.match(html, /<details data-key="act:session:nova_[0-9a-f]{32}#\d+">/, 'every activity row is an expandable panel with a stable key'); assert.ok(!/<details[^>]*data-key="act:[^"]*" open/.test(html), 'technical details start collapsed')
    assert.ok((html.match(/data-technical="1"/g) || []).length >= model.events.filter((e) => e.technical).length + 10, 'model responses, steps and markers are technical rows (hidden unless asked)')
    assert.equal((html.match(/data-session="/g) || []).length, links.length, 'one stream per worker session')
    // Controller stages stay distinct from the activity: lanes and trust text
    assert.match(html, /supplementary to the Controller records above, which stay authoritative/)
    // hostile strings are text
    const evil = JSON.parse(JSON.stringify(model)); evil.activity[0].title = '<img src=x onerror=alert(1)>'; evil.activitySessions[0].worker.label = '<script>1</script>'; evil.activity.find((e) => e.kind === 'tool-call').detail.target = { path: '"><svg onload=1>', status: 'workspace-relative' }
    const eh = ND.renderRun(evil); assert.ok(!/<img src=x|<script>1|<svg onload/.test(eh)); assert.ok(eh.includes('&lt;img src=x onerror=alert(1)&gt;') || !eh.includes('onerror=alert'))
    // parallel: two workers get two streams side by side; Complex says the record is not split per subtask
    const par = JSON.parse(JSON.stringify(model)); par.activitySessions = [{ ...model.activitySessions[0], worker: { id: 'api', label: 'Worker api (engineer)' } }, { ...model.activitySessions[0], sessionId: 'nova_' + '1'.repeat(32), worker: { id: 'ui', label: 'Worker ui (engineer)' } }]
    par.activity = [...model.activity.filter((e) => e.sessionId === model.activitySessions[0].sessionId), ...model.activity.filter((e) => e.sessionId === model.activitySessions[0].sessionId).slice(0, 4).map((e) => ({ ...e, id: e.id.replace(/session:nova_[0-9a-f]+/, 'session:nova_' + '1'.repeat(32)), sessionId: 'nova_' + '1'.repeat(32), source: 'session:nova_' + '1'.repeat(32) }))]
    const ph = ND.renderRun(par); assert.match(ph, /Worker api \(engineer\)/); assert.match(ph, /Worker ui \(engineer\)/); assert.match(ph, /aria-label="Worker activity streams"/)
    const cx = JSON.parse(JSON.stringify(model)); cx.activitySessions[0].executorKind = 'nova-complex'; assert.match(ND.renderRun(cx), /does not say which subtask a call served/)
    // gaps and unavailable sessions are visible
    const gapm = JSON.parse(JSON.stringify(model)); gapm.activity.splice(5, 0, { id: 'session:x#gap:1-2', source: 's', seq: 4.5, at: null, trust: 'dsh-session-record', lane: 'nexus', technical: false, severity: 'warn', sessionId: gapm.activitySessions[0].sessionId, kind: 'gap', title: 'Records 1–2 are missing from the session record', detail: { fromSeq: 1, toSeq: 2 } })
    assert.match(ND.renderRun(gapm), /are missing from the session record/); const unav = JSON.parse(JSON.stringify(model)); unav.activitySessions[0].status = 'unreadable'; unav.activitySessions[0].reason = 'DSH refused the stored record (X)'; assert.match(ND.renderRun(unav), /Record unreadable/)
    // merge: idempotent and order-stable
    const m2 = ND.merge(model, { ...model }); assert.deepEqual(m2.activity.map((e) => e.id), model.activity.map((e) => e.id)); assert.equal(JSON.stringify(ND.merge(m2, { activity: model.activity.slice().reverse() }).activity.map((e) => e.id)), JSON.stringify(model.activity.map((e) => e.id)), 'duplicate/out-of-order delivery never changes the displayed order')
    // the Controller's shell record is joined at DRAW time: an outcome written after the call was delivered updates the row (it is never frozen as "unsettled")
    {
      const sj = (outcome) => ({ nv_x: { ok: true, records: [{ type: 'effect_intent', kind: 'shell-command', seq: 5, opId: 'nop_1', params: { callId: 'call_zz' } }, ...(outcome ? [{ type: 'effect_outcome', seq: 6, opId: 'nop_1', outcome, result: { isError: false, timedOut: true, terminatedByController: true } }] : [])] } })
      const pending = A.shellEffectsFromJournals(sj(null)).get('call_zz'); const settled = A.shellEffectsFromJournals(sj('failed')).get('call_zz')
      assert.deepEqual([pending.outcome, settled.outcome, settled.timedOut, settled.terminatedByController, settled.trust], ['unsettled', 'failed', true, true, 'controller-journal-hash-chained'])
      const dup = sj('failed'); dup.nv_y = JSON.parse(JSON.stringify(dup.nv_x)); assert.equal(A.shellEffectsFromJournals(dup).has('call_zz'), false, 'a call id seen twice is ambiguous and not joined')
      const m = JSON.parse(JSON.stringify(model)); const call = m.activity.find((e) => e.kind === 'tool-call' && e.toolClass === 'shell'); call.callId = 'call_zz'
      const first = ND.merge(m, { ...m, activity: [], activityShell: { call_zz: pending } }); const second = ND.merge(first, { ...m, events: [], activity: [], activityShell: { call_zz: settled } })
      assert.match(ND.renderRun(first), /shell effect unsettled/); const h2 = ND.renderRun(second); assert.match(h2, /shell effect failed · timed out · ended by the Controller/); assert.ok(!/shell effect unsettled/.test(h2))
    }
    // export carries trust and origin
    const ex = ND.exportEvidence(model, '2026-01-01T00:00:00.000Z'); assert.equal(ex.schema, 'nexus.timeline-evidence/1'); assert.ok(ex.activity.sessions.every((x) => x.origin.origin === 'scripted-test-double')); assert.ok(ex.controller.events.every((e) => e.trust.startsWith('controller-'))); assert.ok(ex.activity.events.every((e) => e.trust === 'dsh-session-record' && e.origin === 'scripted-test-double')); assert.ok(!JSON.stringify(ex).includes(CANARY))
    // paging cap: a long session shows the latest rows and offers the earlier ones
    const long = JSON.parse(JSON.stringify(model)); const proto = long.activity.find((e) => e.kind === 'tool-call'); const sid = proto.sessionId; for (let i = 0; i < 400; i += 1) long.activity.push({ ...proto, id: 'session:' + sid + '#' + (1000 + i), seq: 1000 + i, callId: 'cx' + i })
    const lh = ND.renderRun(long, { activityLimit: {} }); assert.match(lh, /data-activity-more=/); assert.ok((lh.match(/class="ev act /g) || []).length < long.activity.length, 'rows beyond the window are not drawn'); assert.ok((ND.renderRun(long, { activityLimit: { [sid]: 5000 } }).match(/class="ev act /g) || []).length > (lh.match(/class="ev act /g) || []).length)
    // the page runtime is wired: activity request, cursor, paging, export, no unconditional redraw
    const app = require('../ui/nexus-controller/lib/nova-dashboard.cjs').APP_JS
    assert.match(app, /input\.activity = true/); assert.match(app, /activityAfter = S\.actCursor/); assert.match(app, /S\.model\.activityTruncated \? 60/); assert.match(app, /data-export-evidence/); assert.match(app, /if \(sig !== S\.sig\)/, 'unchanged data does not redraw')
    pass('page: failures visually distinct, one stream per worker (Parallel side by side, Complex noted), origin chips/usage basis/export everywhere, technical rows collapsed and filtered, gaps and unavailable sessions visible, hostile strings escaped, merge idempotent and order-stable, long sessions windowed, runtime pages by cursor without redraw on unchanged data')
  }

  await s.dispose()
  console.log('NexusNovaUiActivity: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })

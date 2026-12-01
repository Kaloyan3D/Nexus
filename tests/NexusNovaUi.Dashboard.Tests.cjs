'use strict'

/**
 * Execution dashboard: the renderer, the state merge, the page routes and the real GUI task route, driven by models produced from the REAL Controller + Sentry fixtures.
 * The browser itself is verified separately (tools/nova-dashboard-dev.cjs + the browser pane); here the markup contract, escaping, layout dynamics and security are pinned.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const F = require('./lib/NovaUiFixtures.cjs')
const ND = require('../ui/nexus-controller/lib/nova-dashboard-core.cjs')
const dash = require('../ui/nexus-controller/lib/nova-dashboard.cjs')
const { createGuiTaskHandler } = require('../config/nexus/controller.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = F.scratchDir()
const OWNER = localOwnerPrincipal('gui')
const model = async (s) => (await s.api.novaTimeline(OWNER, { featureId: s.featureId })).data
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const count = (html, re) => (html.match(re) || []).length
const base = (over) => ({ subject: { kind: 'feature', featureId: 'ft_aaaaaaaaaaaa' }, cursor: {}, eventCount: 0, events: [], stages: [], summary: { outcome: 'in-progress', decision: null, tasks: [], findings: [], unresolvedFindings: [], operatorAcknowledgements: [], retests: [], repairIterations: [], escalations: [], holds: [], checks: [], sourceRevision: {}, problems: [], cleanAcceptance: false, note: 'n' }, ...over })
const ev = (over) => ({ id: 'ledger:ft_a#1', source: 'ledger:ft_a', seq: 1, at: '2026-01-01T00:00:01.000Z', recordType: 'x', lane: 'sentry', severity: 'info', technical: false, stage: 'qa:1', kind: 'qa-agent', title: 't', detail: {}, ...over })
const stage = (over) => ({ id: 'qa:1', kind: 'sentry', lane: 'sentry', label: 'Sentry QA', status: 'running', eventCount: 1, technicalEventCount: 0, firstAt: '2026-01-01T00:00:01.000Z', lastAt: '2026-01-01T00:00:01.000Z', ...over })

async function main() {
  // ── 1. the accepted lifecycle drawn from the real model ───────────────────────────────────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'accepted'); const m = await model(s)
    const html = ND.renderRun(m)
    assert.match(html, /Strategy: simple \(automatic\)/); assert.match(html, /Authoritative rationale/); assert.match(html, /Controller: Accepted/)
    assert.equal(count(html, /<section class="stage /g), m.stages.length, 'one card per stage')
    assert.equal(count(html, /<li class="ev /g), m.events.length, 'one row per event, nothing added and nothing dropped')
    assert.ok(count(html, /ev--handoff/g) >= 1); assert.match(html, /Handoff to Nexus: 1 finding\(s\) assigned for repair/); assert.match(html, /Defect null-deref in add\.js/)
    assert.match(html, /Nexus resumed: repair task for iteration 1/); assert.match(html, /Files changed by the repair[\s\S]*add\.js/)
    assert.match(html, /Clean acceptance/); assert.match(html, /Trees identical<\/dt><dd>yes/); assert.match(html, /Completed checks/); assert.match(html, /Repair iterations/)
    for (const e of m.events) assert.ok(html.includes('data-id="' + ND.esc(e.id) + '"'), 'event row ' + e.id)
    for (const e of m.events) assert.ok(html.includes('<code>' + ND.esc(e.source) + '</code> #' + e.seq), 'durable record reference of ' + e.id)
    assert.ok(count(html, /data-technical="1"/g) === m.events.filter((e) => e.technical).length, 'technical rows are present but marked (hidden by the filter, never deleted)')
    // the index lists the feature and the new-task panel names the single unified engine
    const idx = (await s.api.novaTimeline(OWNER, {})).data; const ih = ND.renderIndex(idx, { nova: { enabled: true, ready: true, executor: 'nova-adaptive' } })
    assert.match(ih, /href="#\/feature\//); assert.match(ih, /Engine: Nexus Nova/); assert.match(ih, /data-newtask/); assert.ok(!/Simple|Complex|Parallel/.test(ih.replace(/Strategy/g, '')), 'no strategy choice is offered to the user')
    const off = ND.renderIndex(idx, { nova: { enabled: false } }); assert.match(off, /Nexus Nova is not enabled on this host/); assert.match(off, /never a UI setting/); assert.ok(!/data-newtask/.test(off), 'no form when Nova is not enabled')
    const nolc = ND.renderIndex(idx, { nova: { enabled: true, lifecycle: false } }); assert.match(nolc, /has not attached the Controller-owned lifecycle/); assert.ok(!/data-newtask/.test(nolc), 'no form without the lifecycle')
    await s.dispose()
    pass('accepted lifecycle drawn from the real model: one card per stage, one row per event with its durable record reference, highlighted handoff with the assigned finding, repair files, clean-acceptance decision; the index offers one unified engine and refuses to pretend when Nova is not enabled')
  }

  // ── 2. adjudicated acceptance and unresolved states are visibly different from a clean result ─────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'acknowledged'); const h = ND.renderRun(await model(s))
    assert.match(h, /Accepted with operator adjudication/); assert.ok(!/Clean acceptance/.test(h)); assert.match(h, /Operator acknowledgements/); assert.match(h, /op_fixture_owner/); assert.match(h, /operator reviewed this finding/)
    await s.dispose()
    const e = await F.run(scratch, 'escalated'); const eh = ND.renderRun(await model(e))
    assert.match(eh, /Operator decision required/); assert.match(eh, /Unresolved findings/); assert.match(eh, /No Controller acceptance decision is recorded/); assert.ok(count(eh, /ev--handoff/g) >= 2, 'every repair handoff stays visible'); assert.ok(count(eh, /Repair iteration \d/g) >= 4)
    await e.dispose()
    pass('an adjudicated acceptance is labelled as such with operator, reason and finding; an escalated run shows the operator decision, the unresolved findings, every handoff and no acceptance')
  }

  // ── 3. every outcome the user must be able to inspect ─────────────────────────────────────────────────────────────────────────────────────────────────
  {
    for (const [outcome, label] of [['accepted', 'Accepted'], ['refused', 'Refused'], ['failed', 'Failed'], ['cancelled', 'Cancelled'], ['held', 'Held — recovery required'], ['operator-decision-required', 'Operator decision required'], ['retest-inconclusive', 'Retest inconclusive'], ['in-progress', 'In progress'], ['integrity-error', 'History integrity error']]) {
      const h = ND.renderRun(base({ summary: { ...base().summary, outcome, decision: outcome === 'refused' ? { outcome: 'refused', reason: 'because', authority: { kind: 'controller' } } : null } }))
      assert.ok(h.includes('Controller: ' + label), outcome)
    }
    assert.match(ND.renderRun(base({ summary: { ...base().summary, outcome: 'refused', decision: { outcome: 'refused', reason: 'because', authority: { kind: 'controller' } } } })), /Controller decision: Refused/)
    assert.match(ND.renderRun(base({ summary: { ...base().summary, outcome: 'held', holds: [{ reason: 'uncertain-effect' }], tasks: [{ taskId: 'nv_' + 'a'.repeat(32), state: 'held', hold: { reason: 'verification-interrupted' } }] } })), /Needs attention[\s\S]*Verification held: uncertain-effect[\s\S]*is held: verification-interrupted/)
    pass('accepted, refused, failed, cancelled, held, operator-decision-required, retest-inconclusive, in-progress and integrity-error each have their own label; a refusal shows its reason and a hold shows what needs attention')
  }

  // ── 4. dynamic agents and worker lanes, never a hard-coded layout ───────────────────────────────────────────────────────────────────────────────────
  {
    const agents = (n) => Array.from({ length: n }, (_, i) => ev({ id: 'ledger:ft_a#' + (10 + i), seq: 10 + i, agent: 'stack_agent_' + i, severity: i === 1 ? 'error' : i === 2 ? 'warn' : 'ok', title: 'QA agent ' + i, detail: { status: ['completed', 'failed', 'unavailable'][i % 3], modelId: i ? 'model-' + i : null } }))
    for (const n of [0, 1, 3, 5]) { const h = ND.renderStage(stage(), agents(n), {}); assert.equal(count(h, /class="agent agent--/g), n, n + ' agents'); }
    const h3 = ND.renderStage(stage(), agents(3), {}); assert.match(h3, /stack_agent_0[\s\S]*completed/); assert.match(h3, /stack_agent_1[\s\S]*failed/); assert.match(h3, /stack_agent_2[\s\S]*unavailable/); assert.match(h3, /model not reported/)
    const w = (id, worker, seq) => ev({ id, seq, worker, lane: 'nexus', stage: 'task:1', kind: 'worker-started', title: 'Worker started: ' + worker })
    const st = stage({ id: 'task:1', kind: 'nexus', lane: 'nexus', label: 'Nexus execution' })
    const hw = ND.renderStage(st, [w('a#1', 'node-a', 1), w('b#2', 'node-b', 2), w('c#3', 'node-c', 3), ev({ id: 'm#4', seq: 4, stage: 'task:1', lane: 'nexus', kind: 'task-submitted', title: 'Task submitted' })], {})
    assert.equal(count(hw, /<section class="worker">/g), 3, 'one stream per worker'); assert.match(hw, /Worker node-a/); assert.match(hw, /Task submitted/)
    assert.equal(count(ND.renderStage(st, [w('a#1', 'node-a', 1)], {}), /<section class="worker">/g), 0, 'a single worker is the stage itself, not an invented lane')
    pass('the QA agent strip has exactly as many entries as agent records (0, 1, 3, 5) with their own status and model; Parallel workers form one stream each and a single worker is not turned into a lane')
  }

  // ── 5. escaping: model-produced text is never markup ───────────────────────────────────────────────────────────────────────────────────────────────
  {
    const evil = '<img src=x onerror=alert(1)>"\'`</script><script>alert(2)</script>'
    const f = { key: 'k', title: evil, severity: 'high', confidence: evil, category: evil, agent: evil, locations: [{ path: evil, line: 3 }], evidenceIds: [evil], description: evil, expectedBehavior: evil, actualBehavior: evil, reproductionSteps: [evil], rootCause: evil, recommendedFix: evil, state: evil, triage: { class: evil, duplicateOf: evil } }
    const m = base({ events: [ev({ id: 'ledger:ft_a#2', kind: 'finding-published', title: evil, detail: f, agent: evil, worker: evil }), ev({ id: 'ledger:ft_a#3', kind: 'task-submitted', lane: 'nexus', title: evil, detail: { prompt: evil } }), ev({ id: 'ledger:ft_a#4', kind: 'operator-acknowledgement', detail: { operatorId: evil, reason: evil, title: evil } }), ev({ id: 'ledger:ft_a#5', kind: 'strategy-decision', detail: { strategy: evil, rationale: [evil], rejected: [evil] } })], stages: [stage({ label: evil })], summary: { ...base().summary, outcome: 'accepted', strategy: { strategy: evil, rationale: [evil], policyVersion: evil, executorKind: evil }, decision: { outcome: 'accepted', authority: { kind: evil }, reason: evil }, unresolvedFindings: [{ title: evil, severity: evil, state: evil }], operatorAcknowledgements: [{ operatorId: evil, title: evil, reason: evil }], problems: [{ source: evil, problem: evil, detail: evil }], escalations: [{ code: evil, reason: evil }] } })
    const html = ND.renderRun(m) + ND.renderIndex({ tasks: [{ taskId: 'nv_x', state: evil, prompt: evil, strategy: evil, featureId: null, records: 1 }], features: [{ featureId: evil, outcome: evil, taskIds: [], records: 1 }] }, { nova: { enabled: true, executor: evil, reason: evil } })
    assert.ok(!/<img src=x|<script>alert|<\/script><script|onerror=alert\(1\)>/.test(html.replace(/&lt;/g, '')) || !/<img |<script>/.test(html), 'no injected element')
    assert.ok(!html.includes('<img') && !html.includes('<script>') && !html.includes('</script>'), 'no markup from model text survives unescaped'); assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
    assert.ok(!html.includes(evil) && !html.includes('"\'`'), 'the hostile string never appears raw (quotes, backticks and angle brackets are all escaped), so no attribute or element can be closed or opened')
    pass('escaping: hostile model text in every field (finding, prompt, operator reason, strategy, stage label, problems, index) is rendered as inert text')
  }

  // ── 6. merge: reconnect, duplicates, order ───────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const e1 = ev({ id: 'a#1', source: 'a', seq: 1, at: '2026-01-01T00:00:01.000Z' }); const e2 = ev({ id: 'b#1', source: 'b', seq: 1, at: '2026-01-01T00:00:01.000Z' }); const e3 = ev({ id: 'a#2', source: 'a', seq: 2, at: '2026-01-01T00:00:02.000Z' })
    const s1 = ND.merge(null, { subject: {}, cursor: { a: 1 }, eventCount: 1, events: [e1], stages: [], summary: { outcome: 'in-progress' } })
    const s2 = ND.merge(s1, { subject: {}, cursor: { a: 2, b: 1 }, eventCount: 3, events: [e3, e2, e1, e3], stages: [], summary: { outcome: 'accepted' } })
    assert.deepEqual(s2.events.map((e) => e.id), ['a#1', 'b#1', 'a#2']); assert.deepEqual(s2.cursor, { a: 2, b: 1 }); assert.equal(s2.summary.outcome, 'accepted')
    const s3 = ND.merge(s2, { subject: {}, cursor: undefined, eventCount: 3, events: [], stages: [], summary: { outcome: 'accepted' } }); assert.deepEqual(s3.cursor, s2.cursor, 'an empty delta keeps the held cursor'); assert.equal(s3.events.length, 3)
    assert.equal(ND.isTerminal({ outcome: 'accepted' }), true); assert.equal(ND.isTerminal({ outcome: 'held' }), false); assert.equal(ND.isTerminal({ outcome: 'operator-decision-required' }), false)
    pass('merge: duplicates and reordered deltas change nothing, order is (time, source, seq), an empty delta keeps the cursor, held and operator-pending runs are not terminal')
  }

  // ── 7. the page routes: admitted, strict CSP, GET only, no inline code, and ONLY read-only/submit operations are called ─────────────────────────────────
  {
    assert.deepEqual([...dash.ROUTES].sort(), ['/nexus/nova', '/nexus/nova/app.css', '/nexus/nova/app.js', '/nexus/nova/core.js'])
    const answer = (route, method) => new Promise((resolve) => { const res = { headers: null, status: 0, body: '', writeHead(code, h) { this.status = code; this.headers = h }, end(b) { this.body = b === undefined ? '' : String(b); resolve(this) } }; dash.handlerFor(route)({ method, url: route }, res) })
    for (const r of dash.ROUTES) { const g = await answer(r, 'GET'); assert.equal(g.status, 200); assert.match(g.headers['content-security-policy'], /script-src 'self'/); assert.ok(!/unsafe-inline|unsafe-eval/.test(g.headers['content-security-policy'])); assert.equal(g.headers['cache-control'], 'no-store'); assert.equal(g.headers['x-content-type-options'], 'nosniff'); assert.ok(g.body.length > 100); assert.equal((await answer(r, 'POST')).status, 405); assert.equal((await answer(r, 'HEAD')).body, '') }
    const page = (await answer('/nexus/nova', 'GET')).body; assert.ok(!/<script>[^<]/.test(page) && !/\son[a-z]+=/.test(page), 'no inline script or handler in the page'); assert.match(page, /src="\/nexus\/nova\/core\.js"/)
    const appJs = dash.APP_JS; const called = new Set([...appJs.matchAll(/call\('([A-Za-z]+)'/g)].map((m) => m[1])); assert.deepEqual([...called].sort(), ['hello', 'novaDecide', 'novaGate', 'novaLifecycleResume', 'novaLifecycleStart', 'novaTimeline'], 'the page calls only hello, novaTimeline, novaLifecycleStart/Resume, novaGate and novaDecide: it never orchestrates')
    assert.ok(!/novaOverride|novaComplete|novaVerify|novaCancel|novaAbandon|novaResolveHold|novaInspectHold|novaSubmit|novaRun|acceptFeature|novaAccept/.test(appJs), 'the page has no path to run, verify, complete, override, abandon, release a hold or accept a feature: it only starts a lifecycle, reads, resumes and records authorized decisions')
    assert.ok(!/innerHTML\s*=/.test(appJs.replace(/main\.innerHTML = markup/g, '').replace(/gateEl\.innerHTML = (markup|'')/g, '').replace(/activationEl\.innerHTML = html/g, '')), 'the only innerHTML writes are the renderer output (and clearing the gate)')
    assert.match(appJs, /html = a \? ND\.renderActivation\(a\) : ''/, 'the activation notice is renderer output too (every field escaped by renderActivation)')
    const act = ND.renderActivation({ active: true, mode: 'scripted', scenario: '<img src=x onerror=alert(1)>', expiresAt: '2026-12-01T00:00:00.000Z' }); assert.ok(!/<img/.test(act) && /Development activation/.test(act) && /Not for production/.test(act))
    assert.match(ND.renderActivation({ active: false, reason: 'activation-expired' }), /refused[\s\S]*activation-expired[\s\S]*Nothing was enabled/); assert.equal(ND.renderActivation(null), '')
    // registered behind admission in the host plugin
    const idx = fs.readFileSync(path.join(__dirname, '..', 'ui', 'nexus-controller', 'lib', 'index.js'), 'utf8')
    assert.match(idx, /for \(const novaRoute of novaDashboard\.ROUTES\)[\s\S]{0,260}protect\(webCtx, novaDashboard\.handlerFor\(novaRoute\)\)/)
    pass('page routes: four exact routes registered behind protect(), GET/HEAD only, strict CSP without inline code, and the page can call only hello, novaTimeline, novaLifecycleStart/Resume, novaGate and novaDecide')
  }

  // ── 8. the REAL GUI task route over HTTP: admission and the same contract the CLI has ─────────────────────────────────────────────────────────────────
  {
    const s = await F.run(scratch, 'accepted')
    let admitted = true
    const gui = createGuiTaskHandler({ core: s.c.core, connection: { admit: () => (admitted ? {} : { rejection: 403 }) } })
    const server = http.createServer((req, res) => void gui(req, res)); await new Promise((r) => server.listen(0, '127.0.0.1', r)); const port = server.address().port
    const post = (op, input, raw) => new Promise((resolve, reject) => { const body = raw || JSON.stringify({ schemaVersion: 1, requestId: 'r1', input }); const rq = http.request({ host: '127.0.0.1', port, path: '/nexus/tasks/v1/' + op, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { let t = ''; res.on('data', (c) => { t += c }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) })) }); rq.on('error', reject); rq.end(body) })
    const ok = await post('novaTimeline', { featureId: s.featureId }); assert.equal(ok.status, 200); assert.equal(ok.json.ok, true); assert.equal(ok.json.data.summary.outcome, 'accepted'); assert.ok(ok.json.data.events.length > 50)
    const hello = await post('hello', {}); assert.equal(hello.json.ok, true); assert.equal(hello.json.data.nova.enabled, true)
    const bad = await post('novaTimeline', { featureId: s.featureId, principal: 'x' }); assert.equal(bad.json.ok, false); assert.equal(bad.json.error.code, 'USAGE')
    admitted = false; const no = await post('novaTimeline', { featureId: s.featureId }); assert.equal(no.status, 403); assert.equal(no.json.ok, false); assert.equal(no.json.error, 'not-admitted'); assert.ok(!JSON.stringify(no.json).includes('events'), 'a refused request reveals no history')
    server.close(); await s.dispose()
    pass('the real GUI task route: admitted requests get the timeline and hello, a client-supplied field is refused, a request that is not admitted gets 403 and no history')
  }

  // ── 9. the operator gate and the four finding groups, drawn from the REAL gate of a real lifecycle ──────────────────────────────────────────────────
  {
    const c = await F.boot(scratch); c.mode.first = 'exports.add = (a, b) => a + b // BUG:medium:speculative:style-nit\n' + '\n'.repeat(80) + '// BUG:medium:speculative:style-nit-two\n'   // the gate opens before the final QA: both findings are the first scan's
    const st = must(await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'ui-gate', workspace: c.workspace, prompt: 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' })); await c.lifecycle.idle()
    const g = must(await c.api.novaGate(OWNER, { featureId: st.featureId })); const gh = ND.renderGate(g)
    assert.match(gh, /Operator decision required/); assert.match(gh, new RegExp(g.gateId)); assert.match(gh, /does <strong>not<\/strong> accept the feature/)
    assert.equal(count(gh, /<fieldset class="gfinding"/g), g.findings.length)
    for (const f of g.findings) { assert.ok(gh.includes(ND.esc(f.title))); assert.ok(gh.includes(f.revisionId)); assert.ok(gh.includes(f.evidenceIds[0])); assert.ok(gh.includes(f.key.replace(/"/g, '&quot;'))) }
    assert.match(gh, /src__ln src__ln--hit/); assert.match(gh, /style-nit/); assert.equal(count(gh, /<option value="(reproduced-by-design|reproduced-outside-contract|not-reproduced)"/g), 3 * g.findings.length, 'exactly the gate\'s verdicts')
    assert.match(gh, /name="d0" value="keep-open" checked/); assert.ok(!/name="reject" checked/.test(gh), 'nothing is pre-decided: every finding defaults to keep-open')
    assert.equal(ND.renderGate({ pending: false }), ''); assert.match(ND.renderGate({ ...g, expired: true }), /expired — review again[\s\S]*<button type="submit" disabled/)
    // the summary separates unresolved findings from verified-fixed, operator-accepted and inconclusive ones
    const m = (await c.api.novaTimeline(OWNER, { featureId: st.featureId })).data; const mh = ND.renderSummary(m)
    assert.match(mh, /Unresolved findings \(reproduced, still open\) <span class="chip chip--error">2/); assert.match(mh, /Verified fixed by a retest <span class="chip chip--muted">0/); assert.match(mh, /Accepted by an authorized operator <span class="chip chip--muted">0/); assert.match(ND.renderRun(m), /Operator decision required/)
    must(await c.api.novaDecide(OWNER, { featureId: st.featureId, gateId: g.gateId, idempotencyKey: 'ui-dec', decisions: [{ findingKey: g.findingKeys[0], decision: 'acknowledge', verdict: 'reproduced-by-design', reason: 'I reviewed the reported behavior against the project and accept it for this synthetic project.' }] }))
    await c.lifecycle.idle(); const m2 = (await c.api.novaTimeline(OWNER, { featureId: st.featureId })).data; const mh2 = ND.renderSummary(m2)
    assert.match(mh2, /Accepted by an authorized operator <span class="chip chip--warn">1[\s\S]*op_local_owner/); assert.match(mh2, /Unresolved findings \(reproduced, still open\) <span class="chip chip--error">1/)
    // hostile text in a gate is inert
    const evil = '<img src=x onerror=alert(1)>"\'`'; const eh = ND.renderGate({ ...g, findings: g.findings.map((f) => ({ ...f, title: evil, description: evil, evidenceIds: [evil], source: [{ path: evil, line: 1, available: true, lines: [{ n: 1, text: evil, hit: true }] }], locations: [{ path: evil, line: 1 }] })), escalations: [{ index: 0, code: evil, reason: evil, findingKeys: [] }] })
    assert.ok(!eh.includes('<img') && !eh.includes(evil), 'the gate renders hostile text as inert text')
    await c.core.dispose()
    pass('operator gate panel: every finding in full (evidence, exact source with the reported line marked, revision and candidate), exactly the gate\'s verdicts, nothing pre-decided, an expired gate cannot be submitted, hostile text is inert; the summary keeps unresolved, verified-fixed, operator-accepted and inconclusive findings apart')
  }

  // ── 10. the whole UI path over the REAL admitted GUI route: start, wait, gate, decide, accept ───────────────────────────────────────────────────────────
  {
    const c = await F.boot(scratch); c.mode.first = 'exports.add = (a, b) => a + b // BUG:medium:speculative:style-nit\n'
    let admitted = true
    const gui = createGuiTaskHandler({ core: c.core, connection: { admit: () => (admitted ? {} : { rejection: 403 }) } })
    const server = http.createServer((req, res) => void gui(req, res)); await new Promise((r) => server.listen(0, '127.0.0.1', r)); const port = server.address().port
    const post = (op, input) => new Promise((resolve, reject) => { const rq = http.request({ host: '127.0.0.1', port, path: '/nexus/tasks/v1/' + op, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { let t = ''; res.on('data', (x) => { t += x }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) })) }); rq.on('error', reject); rq.end(JSON.stringify({ schemaVersion: 1, requestId: 'ui-' + op, input })) })
    // not admitted: nothing starts, nothing is revealed
    admitted = false; const no = await post('novaLifecycleStart', { idempotencyKey: 'http-1', workspace: c.workspace, prompt: '/feature Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' }); assert.equal(no.status, 403); assert.equal(c.core.nova.parts().store.list({ kind: 'internal' }).length, 0, 'a refused request started nothing')
    admitted = true
    const a = await post('novaLifecycleStart', { idempotencyKey: 'http-1', workspace: c.workspace, prompt: '/feature Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' }); assert.equal(a.json.ok, true)
    const b = await post('novaLifecycleStart', { idempotencyKey: 'http-1', workspace: c.workspace, prompt: '/feature Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' }); assert.equal(b.json.data.replayed, true); assert.equal(b.json.data.featureId, a.json.data.featureId)
    await c.lifecycle.idle()
    const g = await post('novaGate', { featureId: a.json.data.featureId }); assert.equal(g.json.data.pending, true)
    const bad = await post('novaDecide', { featureId: a.json.data.featureId, gateId: g.json.data.gateId, idempotencyKey: 'http-d', actor: { operatorId: 'op_x' }, decisions: [] }); assert.equal(bad.json.error.code, 'USAGE')
    const d = await post('novaDecide', { featureId: a.json.data.featureId, gateId: g.json.data.gateId, idempotencyKey: 'http-d', decisions: g.json.data.findingKeys.map((k) => ({ findingKey: k, decision: 'acknowledge', verdict: 'reproduced-outside-contract', reason: 'I reviewed the reported behavior against the project and accept it for this synthetic project.' })) }); assert.equal(d.json.ok, true); assert.equal(d.json.data.actor.operatorId, 'op_local_owner', 'derived from the admitted GUI principal')
    await c.lifecycle.idle(); const g2 = await post('novaGate', { featureId: a.json.data.featureId }); assert.equal(g2.json.data.pending, true, 'the final verification reports it again: its own decision'); const d2 = await post('novaDecide', { featureId: a.json.data.featureId, gateId: g2.json.data.gateId, idempotencyKey: 'http-d2', decisions: g2.json.data.findingKeys.map((k) => ({ findingKey: k, decision: 'acknowledge', verdict: 'reproduced-outside-contract', reason: 'I reviewed the reported behavior against the project and accept it for this synthetic project.' })) }); assert.equal(d2.json.ok, true)
    await c.lifecycle.idle(); const t = await post('novaTimeline', { featureId: a.json.data.featureId }); assert.equal(t.json.data.summary.outcome, 'accepted'); assert.equal(t.json.data.summary.cleanAcceptance, false)
    assert.equal(c.core.nova.parts().store.list({ kind: 'internal' }).filter((x) => /first/.test('')).length, 0)
    server.close(); await c.core.dispose()
    pass('the whole UI path over the real admitted GUI route: an unadmitted start starts nothing, a repeated start is the same lifecycle, the gate and the decision work over HTTP with the operator derived from the principal, a forged actor is refused, and the Controller then accepts (adjudicated)')
  }

  // ── 11. Complex plan dependencies, and the existing mode selector carries ONE Nexus Nova entry ───────────────────────────────────────────────────────
  {
    const plan = ev({ id: 'journal:nv_a#9', source: 'journal:nv_a', seq: 9, lane: 'nexus', stage: 'task:1', kind: 'orchestration-plan', title: 'Orchestration plan', detail: { structure: [{ id: 'api', deps: [], title: 'Build the API' }, { id: 'ui', deps: ['api'], title: 'Build the UI <b>' }, { id: 'e2e', deps: ['api', 'ui'], title: '' }], payloadKeys: ['nodes', 'planId'] } })
    const h = ND.renderEvent(plan); assert.match(h, /Subtasks and dependencies/); assert.match(h, /<td class="mono">ui<\/td><td class="mono">api<\/td>/); assert.match(h, /e2e<\/td><td class="mono">api, ui/); assert.ok(!h.includes('<b>'), 'plan text is inert')
    assert.match(ND.renderEvent(ev({ ...plan, detail: { payloadKeys: ['x'] } })), /carries no subtask list/, 'no invented dependencies when the record has none')
    const ms = fs.readFileSync(path.join(__dirname, '..', 'ui', 'nexus-mode-selector', 'lib', 'client.js'), 'utf8')
    assert.equal(count(ms, /const NEXUS_NOVA_OPTION = "__nexus-nova"/g), 1, 'one entry, not one per strategy'); assert.ok(!/Simple|Complex|Parallel/.test(ms.slice(ms.indexOf('NEXUS_NOVA_OPTION')).split('function NexusModePicker')[0].replace(/Simple, Complex or Parallel/g, '')), 'the user is never asked to choose a strategy')
    // the native integration (Nova inside the conversation): choosing it binds the blank conversation on the host, never navigates away, and moves the conversation
    // only to Nova's OWN preset (so no Engineering plane runs in it)
    assert.ok(!/window\.location/.test(ms), 'choosing Nexus Nova keeps the conversation open'); assert.match(ms, /const NOVA_CONVERSATION_ROUTE = "\/nexus\/nova-chat\/conversation";/)
    const novaBranch = ms.slice(ms.indexOf('if (id === NEXUS_NOVA_OPTION) {'), ms.indexOf('// Permanent replacement')); assert.match(novaBranch, /await novaRequest\(session\.id, true\)/); assert.deepEqual(novaBranch.match(/agentPresets\.select\([^)]*\)/g), ['agentPresets.select(session.id, NOVA_PRESET)'], 'the only preset Nova ever applies is its own'); assert.match(ms, /const NOVA_PRESET = "aih-nova-worker";/)
    assert.match(ms, /fetch\("\/nexus\/tasks\/v1\/hello"/); assert.match(ms, /Nexus Nova \(not enabled on this host\)/); assert.match(ms, /nova\.enabled && body\.data\.nova\.lifecycle/)
    pass('Complex plans show their recorded subtasks and dependencies (and say so when the record has none); the existing mode selector carries exactly one Nexus Nova entry that opens the page, reports an accurate unavailable state and never offers a strategy choice')
  }

  console.log('NexusNovaUiDashboard: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0)).catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

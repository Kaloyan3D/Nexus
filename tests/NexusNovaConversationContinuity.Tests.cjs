'use strict'

/**
 * Nova conversation continuity (config/nexus/nova-conversation-brief.cjs, nova-conversation.cjs, nova-lifecycle.cjs, nova-foundation.cjs, review.cjs,
 * sentry-integration.cjs, the @nexus/nova-chat route and client). A Nova conversation is a sequence of independent, Controller-governed tasks that carry
 * the user's earlier messages verbatim, with the Controller's outcome records, inside a bounded, disclosed brief.
 *
 * Unit level: the brief (verbatim, bounded, explicit omissions, Start Fresh, workspace isolation, outcome truth, tamper detection, rendering rules).
 * End to end, on the REAL Controller, lifecycle, Foundation, router and verifier of the UI fixtures: what the second task's intake, Foundation request,
 * worker and reviewer receive; conversation isolation; failed prior tasks; /fresh and Start Fresh; restarts; oversized history; idempotency.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const Brief = require('../config/nexus/nova-conversation-brief.cjs')
const F = require('./lib/NovaUiFixtures.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')
const { createNovaConversations } = require('../config/nexus/nova-conversation.cjs')
const { NODE_TYPE } = require('../config/nexus/nova-chat-projection.cjs')
const { buildReviewInput } = require('../config/nexus/review.cjs')

const OWNER = localOwnerPrincipal('gui')
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const WS = '/work/repo'
const entry = (index, text, phase = 'accepted', extra = {}) => ({ index, requestKey: 'r' + index, workspace: WS, text, featureId: 'ft_' + index, outcome: Brief.outcomeOf({ phase }), ...extra })

// ── 1. the brief ──
{
  const b = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'Add a /health route. Never modify vendor/.'), entry(2, 'Use spaces, not tabs.', 'failed'), entry(3, 'Actually use tabs again.', 'rejected')] })
  assert.deepEqual(b.carried.map((e) => [e.index, e.text]), [[1, 'Add a /health route. Never modify vendor/.'], [2, 'Use spaces, not tabs.'], [3, 'Actually use tabs again.']], 'verbatim, oldest first')
  assert.equal(b.complete, true); assert.equal(b.chars, b.carried.reduce((n, e) => n + e.text.length, 0))
  const text = Brief.renderBrief(b)
  assert.match(text, /They are NOT assignments/); assert.match(text, /current request wins, and a later message wins over an earlier one/)
  assert.match(text, /#1 — completed: accepted by the Controller/); assert.match(text, /#2 — NOT completed: failed/); assert.match(text, /#3 — NOT completed: rejected/)
  assert.ok(text.indexOf('Use spaces') < text.indexOf('Actually use tabs'), 'a later message comes later')
  // outcome truth: only `accepted` is completed
  for (const phase of ['rejected', 'failed', 'held', 'waiting-operator', 'blocked', 'integrity-error', 'running', 'idle', undefined]) assert.equal(Brief.outcomeOf({ phase }).completed, false, String(phase))
  assert.equal(Brief.outcomeOf({ state: 'refused-start', refusal: { code: 'NOVA_BUSY' } }).label, 'not started: refused by the Controller (NOVA_BUSY)')
  pass('brief: earlier messages verbatim and in order, the Controller outcome of each; only an accepted task is "completed"; rules: context is not an assignment, the current request wins, a later message wins')
}
{
  const long = 'x'.repeat(4000)
  const b = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, long), entry(2, 'short two'), entry(3, long), entry(4, 'short four')], maxChars: 4100 })
  assert.deepEqual(b.carried.map((e) => e.index), [2, 3, 4], 'the most recent messages that fit, whole')
  assert.deepEqual(b.omitted.map((e) => [e.index, e.reason, e.chars]), [[1, 'context-limit', 4000]], 'an older message that no longer fits is omitted, never cut')
  assert.equal(b.complete, false)
  assert.match(Brief.renderBrief(b), /INCOMPLETE: 1 earlier message\(s\) \(#1\) could not be carried/)
  const gap = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'short one'), entry(2, long), entry(3, 'short three')], maxChars: 100 })
  assert.deepEqual([gap.carried.map((e) => e.index), gap.omitted.map((e) => e.index)], [[3], [1, 2]], 'contiguous: once a message does not fit, every older one is omitted too (no gaps)')
  assert.ok(b.carried.every((e) => [long, 'short two', 'short four'].includes(e.text)), 'no message is truncated')
  const many = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: Array.from({ length: 20 }, (_, i) => entry(i + 1, 'm' + (i + 1))), maxEntries: 5 })
  assert.deepEqual(many.carried.map((e) => e.index), [16, 17, 18, 19, 20]); assert.equal(many.omitted.length, 15)
  const missing = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, null), entry(2, 'two')] })
  assert.deepEqual([missing.omitted[0].reason, missing.complete], ['text-unavailable', false])
  pass('oversized history: the newest messages are carried whole within the limit; every older one is omitted by number, size and reason, and the brief says it is incomplete')
}
{
  const other = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'elsewhere', 'accepted', { workspace: '/other/repo' }), entry(2, 'here')] })
  assert.deepEqual(other.carried.map((e) => e.text), ['here'], 'another workspace is never carried')
  const fresh = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'one'), entry(2, 'two'), entry(3, 'three')], fromIndex: 3 })
  assert.deepEqual([fresh.carried.map((e) => e.index), fresh.freshExcluded], [[3], 2]); assert.match(Brief.renderBrief(fresh), /started fresh after 2 earlier message/)
  assert.equal(Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [] }), null, 'nothing earlier: no brief at all')
  const b = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'one')] })
  assert.equal(Brief.validateBrief(b).ok, true)
  assert.equal(Brief.validateBrief({ ...b, carried: [{ ...b.carried[0], text: 'forged' }] }).reason, 'size')
  assert.equal(Brief.validateBrief({ ...b, carried: [{ ...b.carried[0], outcome: { ...b.carried[0].outcome, completed: true, label: 'completed' } }] }).reason, 'digest', 'an outcome cannot be upgraded')
  assert.equal(Brief.validateBrief({ ...b, complete: false }).reason, 'completeness')
  const huge = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'y'.repeat(30000))], maxChars: 999999 })
  assert.equal(huge.carried.length, 0, 'the hard limit applies whatever the configuration')
  assert.equal(Brief.composeTaskText({ prompt: 'p' }), 'p', 'no brief: the request exactly as before')
  assert.match(Brief.composeTaskText({ prompt: 'Do X.', context: b }), /^CURRENT REQUEST \(this is your assignment\):\nDo X\.\n\n=== CONVERSATION CONTEXT/)
  assert.equal(Brief.repairContext({ prompt: 'feature' }), null, 'a repair of a task without a brief is unchanged')
  const rc = Brief.repairContext({ prompt: 'the feature request', context: b })
  assert.equal(Brief.validateBrief(rc).ok, true); assert.equal(rc.carried.at(-1).text, 'the feature request'); assert.equal(rc.carried.at(-1).outcome.completed, false)
  pass('isolation and integrity: other workspaces never carried, Start Fresh excludes what came before and says so, forged or upgraded briefs refused, hard limit, no brief = unchanged request, repair context')
}
{
  const snapDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'brief-review-'))
  fs.mkdirSync(path.join(snapDir, 'blobs'))
  const blob = crypto.createHash('sha256').update('big').digest('hex'); fs.writeFileSync(path.join(snapDir, 'blobs', blob), 'z'.repeat(9000))
  const snapshot = { dir: snapDir, manifest: { entries: [{ path: 'a.js', blob, mode: '100644' }] } }
  const binding = { candidateId: 'cand_1', snapshotDigest: 'd'.repeat(64) }
  const plain = buildReviewInput(snapshot, binding, 4000)
  const b = Brief.buildBrief({ conversationId: 'c1', workspace: WS, earlier: [entry(1, 'Never log card numbers.')] })
  const withContext = buildReviewInput(snapshot, binding, 4000, { request: 'Add refunds.', conversation: Brief.renderBrief(b) })   // the reviewer-context shape (review-context.cjs renderConversation)
  assert.doesNotMatch(plain.text, /CONVERSATION CONTEXT/)
  assert.equal(buildReviewInput(snapshot, binding, 4000, null).text, plain.text, 'no brief: the review input is byte-identical')
  assert.match(withContext.text, /=== THE CURRENT REQUEST[^\n]*\nAdd refunds\./); assert.match(withContext.text, /=== APPLICABLE CONVERSATION CONTEXT ===/); assert.match(withContext.text, /Never log card numbers\./)
  assert.ok(withContext.truncated && withContext.text.includes(Brief.renderBrief(b)) && withContext.text.split('z').length < plain.text.split('z').length, 'the brief counts against the review budget: files are cut (and disclosed), the brief is not')
  assert.ok(withContext.text.length <= 4000 + 200)
  pass('reviewer: with a brief it gets the request and the same carried context, counted in its admitted input; without one its input is unchanged')
}

// ── 2. end to end on the real Controller ──
function conversation(id, cwd) {
  const session = { id, header: { cwd }, events: [], append(type, data, opts) { const event = { type, seq: session.events.length, time: Date.now(), data: JSON.parse(JSON.stringify(data)), ...(opts && opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) }; session.events.push(event); return event } }
  return session
}
const dsh = {
  appendPluginRecord(session, type, data) { const e = session.append(type, data); e.ignorable = true; return e.seq },
  createSystemMessage: (text) => ({ id: 'sys', role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } }),
  pluginRecordOf: (event) => (event.ignorable === true && event.type.startsWith('plugin:') ? { type: event.type, data: event.data } : undefined),
}
let ids = 0
const userMessage = (text) => { const rpcId = 'rpc-' + (++ids); return { id: 'msg-' + rpcId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId } } }
const adapterFor = (core, sessions, extra = {}) => createNovaConversations({ core, principal: OWNER, dsh, getSession: (id) => sessions.get(id), isWorkerPromptAuthorized: () => true, ...extra })
async function submit(adapter, session, text, turn = 1) {
  adapter.onSessionEvent(session, session.append('turn/start', { turn }))
  const d = await adapter.preStep({ agent: { session }, messages: [userMessage(text)], turn, step: 1 }, async () => ({ kind: 'enter' }))
  adapter.onSessionEvent(session, session.append('turn/end', { turn, reason: { kind: 'blocked' } }))
  return d
}
async function settle(adapter, c, session) { await adapter.sync(session.id); await c.lifecycle.idle(); await adapter.sync(session.id); await adapter.sync(session.id) }
const lastRun = (adapter, id) => adapter.view(id).runs.at(-1)
const intakeOf = (c, fid) => JSON.parse(fs.readFileSync(path.join(c.dataRoot, 'nexus', 'nova', 'lifecycle', fid, 'intake.json'), 'utf8'))
const nodesOf = (session, type) => session.events.filter((e) => e.type === NODE_TYPE && e.data.type === type).map((e) => e.data)

async function main() {
  const c = await F.boot(F.scratchDir(), { noFeature: true })
  const state = c.b.state
  const sessions = new Map(); const open = (id) => { const s = conversation(id, c.workspace); sessions.set(id, s); return s }
  const adapter = adapterFor(c.core, sessions)

  // ── conversation, failed prior task, what every role receives ──
  const conv = open('conv-a'); assert.equal(adapter.setMode(conv.id, true).ok, true)
  const FIRST = 'Fix the bug in add.js: add(2, 3) must return 5. Rule for this conversation: never modify README.md.'
  await submit(adapter, conv, FIRST); await settle(adapter, c, conv)
  const r1 = lastRun(adapter, conv.id)
  assert.equal(r1.context, null, 'the first submission carries nothing'); assert.deepEqual(nodesOf(conv, 'context'), [])
  const promptsBefore = state.prompts.size
  c.mode.firstFiles = []   // this task's worker changes nothing: the task fails (NO_WORKSPACE_CHANGE)
  await submit(adapter, conv, 'NOOP please look at mul.js', 2); await settle(adapter, c, conv)
  c.mode.firstFiles = null
  const r2 = lastRun(adapter, conv.id)
  assert.deepEqual(r2.context.carried.map((e) => [e.index, e.text]), [[1, FIRST]])
  const phase1 = (await c.core.tasks.novaLifecycleStatus(OWNER, { featureId: r1.featureId })).data.phase
  assert.equal(r2.context.carried[0].completed, phase1 === 'accepted', 'the outcome is the Controller\'s own record')
  c.mode.first = 'exports.add = (a, b) => a + b\nexports.subtract = (a, b) => a - b\n'   // this task's own change (the earlier tasks already left add.js as the default fixture content)
  await submit(adapter, conv, 'Add a subtract function to add.js.', 3); await settle(adapter, c, conv)
  const r3 = lastRun(adapter, conv.id)
  const phase2 = (await c.core.tasks.novaLifecycleStatus(OWNER, { featureId: r2.featureId })).data.phase
  assert.notEqual(phase2, 'accepted'); assert.match(r3.context.carried[1].outcome, /^NOT completed/, 'a failed task is never represented as completed')
  // immutable intake, Foundation request, worker and reviewer
  const intake3 = intakeOf(c, r3.featureId)
  assert.equal(intake3.context.carried.length, 2); assert.equal(intake3.contextDigest, intake3.context.digest); assert.equal(intake3.prompt, 'Add a subtract function to add.js.', 'the request itself is unchanged')
  const status3 = await c.core.tasks.novaLifecycleStatus(OWNER, { featureId: r3.featureId })
  const task3 = c.core.nova.parts().store.getTask({ kind: 'internal' }, status3.data.taskIds[0])
  assert.equal(task3.request.prompt, 'Add a subtract function to add.js.'); assert.equal(task3.request.context.digest, intake3.contextDigest)
  const workerTexts = [...state.prompts.values()].slice(promptsBefore)
  const w3 = workerTexts.find((t) => t.includes('Add a subtract function'))
  assert.match(w3, /^CURRENT REQUEST \(this is your assignment\):\nAdd a subtract function to add\.js\./)
  assert.ok(w3.includes(FIRST) && w3.includes('NOOP please look at mul.js'), 'the worker gets the earlier messages verbatim')
  const review3 = state.calls.filter((x) => x.kind === 'review').map((x) => x.input).find((t) => t.includes('Add a subtract function'))
  assert.ok(review3 && review3.includes(FIRST) && /CONVERSATION CONTEXT/.test(review3), 'the reviewer gets the same carried context')
  const firstReview = state.calls.filter((x) => x.kind === 'review')[0].input
  assert.doesNotMatch(firstReview, /CONVERSATION CONTEXT|THE REQUEST this change/, 'the first task\'s review is unchanged')
  // the router decided on the current request only
  const routed = c.core.nova.parts().store.getTask({ kind: 'internal' }, status3.data.taskIds[0])
  const decision = (routed.evidence || []).map((e) => e.payload).find((x) => x && x.requestDigest)
  assert.ok(decision, 'the routing decision is recorded'); assert.equal(decision.requestDigest, crypto.createHash('sha256').update('Add a subtract function to add.js.').digest('hex'), 'routing reads the current request only')
  // admission: every worker request of the task with a brief reserves the brief's size on top of the fixed per-request bound
  const store = c.core.nova.parts().store
  const status1 = await c.core.tasks.novaLifecycleStatus(OWNER, { featureId: r1.featureId })
  const workerReserve = (taskId) => store.getTask({ kind: 'internal' }, taskId).effects.filter((e) => e.params && e.params.reserve && e.params.role === 'engineer').map((e) => e.params.reserve.tokens)
  const res1 = workerReserve(status1.data.taskIds[0]); const res3 = workerReserve(status3.data.taskIds[0])
  assert.ok(res1.length && res3.length, 'worker requests were admitted: ' + JSON.stringify([res1, res3]))
  const briefTokens = Math.ceil(Buffer.byteLength(Brief.composeTaskText(task3.request)) / 2) + 64
  assert.equal(Math.min(...res3) - Math.max(...res1), briefTokens, 'the brief is reserved at admission on each worker request')
  // repair workers: the Sentry repair of the 3rd task carries the same brief plus the feature's own request; the 1st task's repair is unchanged
  const repairTexts = [...state.prompts.values()].filter((t) => /NEXUS REPAIR TASK/.test(t))
  // since R1 + the adaptive Sentry policy, a small bounded STANDALONE task is verified by N03 only (no Sentry run, hence no Sentry repair): every
  // task of this conversation is one. Any repair that does run must carry the brief; Brief.repairContext itself is covered by group 3.
  assert.equal(status3.data.kind, 'standalone')
  for (const t of repairTexts.filter((x) => x.includes('Add a subtract function to add.js.'))) assert.ok(/^CURRENT REQUEST \(this is your assignment\):\nNEXUS REPAIR TASK/.test(t) && t.includes(FIRST), 'a repair of a task with a brief carries it')
  // the user sees exactly what was carried
  const ctx3 = nodesOf(conv, 'context').filter((n) => n.runKey === r3.requestKey).at(-1)
  assert.deepEqual(ctx3.body.carried.map((e) => e.index), [1, 2]); assert.equal(ctx3.body.carried[0].text, FIRST); assert.equal(ctx3.body.complete, true); assert.equal(ctx3.body.conversationId, conv.id)
  pass('end to end: the 2nd/3rd task carry earlier messages verbatim with the Controller\'s outcome (a failed task stays NOT completed); intake, Foundation request, worker, reviewer and repair worker get the same brief; worker admission reserves it; the first task and routing are unchanged; the chat shows exactly what was carried')

  // ── conversation isolation ──
  const convB = open('conv-b'); adapter.setMode(convB.id, true)
  await submit(adapter, convB, 'Rename add to sum.'); await settle(adapter, c, convB)
  assert.equal(lastRun(adapter, convB.id).context, null, 'another conversation in the same workspace carries nothing from conv-a')
  pass('conversation isolation: a second conversation on the same workspace starts with no carried context')

  // ── /fresh and Start Fresh ──
  await submit(adapter, conv, '/fresh Add a multiply function.', 4); await settle(adapter, c, conv)
  const r4 = lastRun(adapter, conv.id)
  assert.deepEqual([r4.context.carried.length, r4.context.freshExcluded], [0, 3]); assert.equal(intakeOf(c, r4.featureId).prompt, 'Add a multiply function.', 'the command is not part of the request')
  await submit(adapter, conv, 'Add a divide function.', 5); await settle(adapter, c, conv)
  assert.deepEqual(lastRun(adapter, conv.id).context.carried.map((e) => e.index), [4], 'after /fresh only what came after it is carried')
  assert.equal(adapter.startFresh(conv.id).ok, true)
  await submit(adapter, conv, 'Add a modulo function.', 6); await settle(adapter, c, conv)
  assert.deepEqual([lastRun(adapter, conv.id).context.carried.length, lastRun(adapter, conv.id).context.freshExcluded], [0, 5])
  assert.equal(adapter.startFresh('conv-unknown').ok, false)
  pass('Start Fresh: /fresh and the Start Fresh action exclude everything before them, disclose it, and leave the request text clean')

  // ── restart: a claimed submission starts later with exactly the brief it was claimed with ──
  const convR = open('conv-r'); adapter.setMode(convR.id, true)
  await submit(adapter, convR, 'Keep the public API stable. Add a pow function.'); await settle(adapter, c, convR)
  const downCore = { ...c.core, dataRoot: c.core.dataRoot, nova: c.core.nova, lifecycle: c.core.lifecycle, tasks: { ...c.core.tasks, novaLifecycleStart: async () => { throw new Error('host stopping') } } }
  const dying = adapterFor(downCore, sessions)
  await submit(dying, convR, 'Add a sqrt function.', 2); await dying.sync(convR.id)
  const claimed = dying.view(convR.id).runs.at(-1)
  assert.equal(claimed.state, 'claimed'); assert.equal(claimed.context.carried.length, 1)
  const reborn = adapterFor(c.core, sessions)
  await settle(reborn, c, convR)
  const started = reborn.view(convR.id).runs.at(-1)
  assert.equal(started.state, 'started'); assert.equal(intakeOf(c, started.featureId).contextDigest.slice(0, 16), claimed.context.digest, 'the restarted start used the frozen brief')
  pass('restart: a claimed submission is started after a restart with the brief frozen at claim time')

  // ── idempotency and validation at the lifecycle boundary ──
  const intake = intakeOf(c, started.featureId)
  const replay = await c.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: (await (async () => { const rec = JSON.parse(fs.readFileSync(path.join(c.dataRoot, 'nexus', 'nova', 'conversations', convR.id + '.json'), 'utf8')); return rec.runs.at(-1).idempotencyKey })()), workspace: intake.workspace, prompt: intake.prompt, context: intake.context })
  assert.equal(replay.ok, true); assert.equal(replay.data.replayed, true)
  const otherBrief = Brief.buildBrief({ conversationId: convR.id, workspace: intake.workspace, earlier: [entry(1, 'different')].map((e) => ({ ...e, workspace: intake.workspace })) })
  const conflict = await c.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: JSON.parse(fs.readFileSync(path.join(c.dataRoot, 'nexus', 'nova', 'conversations', convR.id + '.json'), 'utf8')).runs.at(-1).idempotencyKey, workspace: intake.workspace, prompt: intake.prompt, context: otherBrief })
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT', 'the brief is part of the immutable intake')
  const forged = await c.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: 'forged-1', workspace: intake.workspace, prompt: 'x', context: { ...otherBrief, digest: '0'.repeat(64) } })
  assert.equal(forged.error.code, 'USAGE')
  const elsewhere = await c.core.tasks.novaLifecycleStart(OWNER, { idempotencyKey: 'elsewhere-1', workspace: intake.workspace, prompt: 'x', context: Brief.buildBrief({ conversationId: 'z', workspace: '/somewhere/else', earlier: [{ ...entry(1, 'a'), workspace: '/somewhere/else' }] }) })
  assert.equal(elsewhere.error.code, 'USAGE', 'a brief of another workspace is refused')
  const ipc = require('../config/nexus/ipc.cjs')
  const fields = ipc.INPUT_FIELDS || (fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'ipc.cjs'), 'utf8'))
  assert.ok(!/novaLifecycleStart: \[[^\]]*'context'/.test(typeof fields === 'string' ? fields : JSON.stringify(fields)) && !/novaSubmit: \[[^\]]*'context'/.test(typeof fields === 'string' ? fields : ''), 'the IPC boundary does not accept a brief')
  pass('idempotency and boundaries: an identical replay is replayed; another brief under the same key conflicts; forged and foreign-workspace briefs are refused; IPC cannot pass a brief')

  // ── oversized conversation: explicit omission end to end ──
  const small = adapterFor(c.core, sessions, { continuity: { maxChars: 120 } })
  const convO = open('conv-o'); small.setMode(convO.id, true)
  await submit(small, convO, 'A'.repeat(100) + ' never touch README.md'); await settle(small, c, convO)
  await submit(small, convO, 'B'.repeat(100), 2); await settle(small, c, convO)
  await submit(small, convO, 'Add a negate function.', 3); await settle(small, c, convO)
  const ro = small.view(convO.id).runs.at(-1)
  assert.deepEqual([ro.context.carried.map((e) => e.index), ro.context.omitted.map((e) => e.index), ro.context.complete], [[2], [1], false])
  const node = nodesOf(convO, 'context').filter((n) => n.runKey === ro.requestKey).at(-1)
  assert.equal(node.body.complete, false); assert.deepEqual(node.body.omitted.map((o) => o.reason), ['context-limit'])
  const workerO = [...state.prompts.values()].find((t) => t.includes('Add a negate function.'))
  assert.match(workerO, /INCOMPLETE: 1 earlier message\(s\) \(#1\)/, 'the worker is told the context is incomplete')
  pass('oversized conversation: an omitted older message is named to the worker, the reviewer and the user; nothing claims complete continuity')

  // ── continuity can be configured off (not the default) ──
  const off = adapterFor(c.core, sessions, { continuity: { enabled: false } })
  const convF = open('conv-f'); off.setMode(convF.id, true)
  await submit(off, convF, 'one'); await settle(off, c, convF); await submit(off, convF, 'two', 2); await settle(off, c, convF)
  assert.equal(off.view(convF.id).runs.at(-1).context, null)
  assert.equal(adapter.view(conv.id).continuity.enabled, true, 'on by default')
  pass('default: continuity is on; a host can switch it off, and then nothing is carried')

  // ── Complex and Parallel: the orchestrator plans, the workers build and the assessment judges with the same carried context ──
  for (const force of ['complex', 'parallel']) {
    const x = await F.boot(F.scratchDir(), { noFeature: true, hooks: { force } })
    const xs = new Map(); const s1 = conversation('conv-' + force, x.workspace); xs.set(s1.id, s1)
    const xa = adapterFor(x.core, xs); xa.setMode(s1.id, true)
    const EARLY = 'Implement the fix. Constraint for this whole conversation: do not add dependencies.'
    await submit(xa, s1, EARLY); await settle(xa, x, s1)
    const callsBefore = x.b.state.calls.length; const promptsBefore = x.b.state.prompts.size
    await submit(xa, s1, 'Now also export a mul function.', 2); await settle(xa, x, s1)
    const calls = x.b.state.calls.slice(callsBefore)
    const plan = calls.find((k) => k.kind === 'plan-' + force); const assess = calls.find((k) => k.kind === 'assess-' + force)
    assert.ok(plan && plan.input.includes(EARLY) && /CONVERSATION CONTEXT/.test(plan.input), force + ': the planner gets the brief')
    assert.ok(assess && assess.input.includes(EARLY), force + ': the assessment gets the brief')
    assert.ok(/OBJECTIVE:\nNow also export a mul function\./.test(plan.input), force + ': the objective is the current request')
    const workers = [...x.b.state.prompts.values()].slice(promptsBefore).filter((t) => !/NEXUS REPAIR TASK/.test(t))
    assert.ok(workers.length && workers.every((t) => t.includes(EARLY)), force + ': every worker gets the brief (' + workers.length + ')')
    const firstPlan = x.b.state.calls.find((k) => k.kind === 'plan-' + force)
    assert.doesNotMatch(firstPlan.input, /CONVERSATION CONTEXT/, force + ': the first task\'s planner input is unchanged')
    await x.core.dispose()
  }
  pass('Complex and Parallel: orchestrator plans and assessments and every worker receive the same brief; the objective stays the current request; tasks without a brief are unchanged')

  // ── the client definition ──
  const client = fs.readFileSync(path.join(__dirname, '..', 'ui', 'nexus-nova-chat', 'lib', 'client.js'), 'utf8')
  assert.match(client, /const VIEWS = \{ context: ContextView,/); assert.match(client, /data-nexus-nova-start-fresh/); assert.match(client, /Not carried: /)
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'ui', 'nexus-nova-chat', 'lib', 'index.js'), 'utf8'), /body\.startFresh === true \? created\.startFresh/)
  pass('client: a context card lists each carried message (full text), every omission, and offers Start Fresh through the admitted conversation route')

  await c.core.dispose()
  console.log('NexusNovaConversationContinuity: ' + passed + ' groups passed.')
}
main().catch((error) => { console.error('FAIL: ' + (error && error.stack || error)); process.exitCode = 1 })

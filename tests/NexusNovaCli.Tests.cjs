'use strict'

/**
 * NX-04: the public Nova CLI contract `nexus.nova-cli/1` (scripts/nexus-nova-cli.cjs through scripts/nexus-cli.cjs) and the safe shutdown
 * (`nexus host stop` -> Task API hostDrain -> Controller drain).
 *   1–8: the command surface against a recording IPC double: argument validation (nothing is sent on bad input), the request each command sends,
 *        the envelope, the exit-code table, idempotency keys, cursors, cancellation, operator decisions, local enable/disable/config, host stop.
 *   9:   end to end over the REAL authenticated Unix-socket IPC to a REAL Controller with the Nova Foundation and the Controller-owned lifecycle
 *        (deterministic doubles for the model and the Sentry runtime, as in NexusNovaLifecycle): submit -> follow events -> result accepted ->
 *        drain -> new work refused while draining.
 * No provider, no real Sentry, no network.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourceRoot = path.resolve(__dirname, '..')
const cli = require('../scripts/nexus-cli.cjs')
const { CONTRACT } = require('../scripts/nexus-nova-cli.cjs')
const P = require('../config/nexus/nova-production-activation.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-cli-')))
const FT = 'ft_' + '1'.repeat(24)
const NV = 'nv_' + 'a'.repeat(32)
const NV2 = 'nv_' + 'b'.repeat(32)
const ws = path.join(scratch, 'ws'); fs.mkdirSync(ws)
const ok = (data) => ({ schemaVersion: 1, ok: true, data })
const fail = (code, message = code) => ({ schemaVersion: 1, ok: false, error: { code, message, retryable: false } })

/** A recording IPC double: `handler(op, input)` answers; every request is kept. */
function stubIo(handler, extra = {}) {
  const sent = []; const out = []; const err = []
  const io = {
    installRoot: sourceRoot, dataRoot: extra.dataRoot || path.join(scratch, 'data-stub'), cwd: scratch, isTTY: false, pollMs: 5,
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), readStdin: () => Buffer.from('from stdin'),
    ipc: { async connectIpc() { if (extra.down) { const e = new Error('no host'); e.code = 'HOST_UNAVAILABLE'; throw e } return { async request(op, input) { sent.push({ op, input }); return handler(op, input, sent) }, close() {} } } },
    ...extra.io,
  }
  const docs = () => out.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { io, sent, out, err, docs }
}
const run = async (argv, s) => cli.run(argv, s.io)

;(async () => {
  // ───────────── 1. submit ─────────────
  {
    const s = stubIo((op, input) => ok({ featureId: FT, submissionId: 'sub_1', taskId: NV, replayed: false }))
    const promptFile = path.join(scratch, 'task.md'); fs.writeFileSync(promptFile, '# Fix\nadd(2, 3) must be 5.\n')
    assert.equal(await run(['nova', 'submit', '--workspace', ws, '--prompt-file', promptFile, '--kind', 'feature', '--conversation', 'conv-1', '--json'], s), 0)
    assert.deepEqual(s.sent.map((x) => x.op), ['novaLifecycleStart'])
    const input = s.sent[0].input
    assert.equal(input.workspace, ws); assert.equal(input.prompt, '# Fix\nadd(2, 3) must be 5.\n'); assert.equal(input.workKind, 'feature'); assert.equal(input.conversationId, 'conv-1')
    assert.match(input.idempotencyKey, /^cli-[0-9a-f]{40}$/)
    const d = s.docs()[0]; assert.equal(d.contract, CONTRACT); assert.equal(d.ok, true); assert.equal(d.data.featureId, FT); assert.equal(d.data.idempotencyKey, input.idempotencyKey); assert.match(d.data.promptDigest, /^sha256:/); assert.ok(d.requestId)
    // the same request gives the same key (a repeat is the same submission); a different prompt a different one
    const s2 = stubIo(() => ok({ featureId: FT })); await run(['nova', 'submit', '--workspace', ws, '--prompt-file', promptFile, '--kind', 'feature', '--conversation', 'conv-1'], s2)
    assert.equal(s2.sent[0].input.idempotencyKey, input.idempotencyKey)
    const s3 = stubIo(() => ok({ featureId: FT })); await run(['nova', 'submit', '--workspace', ws, '--prompt', 'something else'], s3)
    assert.notEqual(s3.sent[0].input.idempotencyKey, input.idempotencyKey); assert.equal(s3.sent[0].input.workKind, undefined)
    const s4 = stubIo(() => ok({ featureId: FT })); await run(['nova', 'submit', '--workspace', ws, '--stdin', '--idempotency-key', 'mine-1'], s4)
    assert.equal(s4.sent[0].input.prompt, 'from stdin'); assert.equal(s4.sent[0].input.idempotencyKey, 'mine-1')
    // usage errors: nothing is sent
    for (const argv of [
      ['nova', 'submit', '--prompt', 'x'], ['nova', 'submit', '--workspace', ws], ['nova', 'submit', '--workspace', ws, '--prompt', 'x', '--stdin'],
      ['nova', 'submit', '--workspace', ws, '--prompt', 'x', '--kind', 'swarm'], ['nova', 'submit', '--workspace', ws, '--prompt', 'x', '--conversation', 'bad id!'],
      ['nova', 'submit', '--workspace', ws, '--prompt', 'x', '--idempotency-key', 'has space'], ['nova', 'submit', '--workspace', path.join(scratch, 'missing'), '--prompt', 'x'],
      ['nova', 'submit', '--workspace', ws, '--prompt', 'x', '--gate', 'g1'], ['nova', 'submit', 'extra', '--workspace', ws, '--prompt', 'x'],
    ]) { const u = stubIo(() => ok({})); assert.equal(await run([...argv, '--json'], u), 2, argv.join(' ')); assert.equal(u.sent.length, 0, argv.join(' ')); assert.equal(u.docs()[0].contract, CONTRACT) }
    pass('1. submit sends exactly one novaLifecycleStart (realpath workspace, prompt from text/file/stdin, kind, conversation, deterministic idempotency key); invalid input exits 2 and sends nothing')
  }

  // ───────────── 2. status, gate, resume and the error table ─────────────
  {
    const s = stubIo((op) => ok({ featureId: FT, phase: 'running', featurePhase: 'open', submissions: [] }))
    assert.equal(await run(['nova', 'status', FT, '--json'], s), 0); assert.deepEqual(s.sent, [{ op: 'novaLifecycleStatus', input: { featureId: FT } }])
    const g = stubIo(() => ok({ gateId: 'g1', findings: [] }), { io: { isTTY: true } }); assert.equal(await run(['nova', 'gate', FT], g), 0); assert.equal(g.sent[0].op, 'novaGate'); assert.match(g.out.join(''), /gate g1/)
    const nj = stubIo(() => ok({ featureId: FT, phase: 'idle' })); assert.equal(await run(['nova', 'status', FT], nj), 0); assert.equal(nj.docs()[0].contract, CONTRACT, 'without a terminal the output is the JSON document even without --json')
    const r = stubIo(() => ok({ featureId: FT })); assert.equal(await run(['nova', 'resume', FT, '--json'], r), 0); assert.equal(r.sent[0].op, 'novaLifecycleResume')
    for (const [code, exit] of [['NOT_FOUND', 4], ['REQUIRED_CAPABILITY_UNAVAILABLE', 4], ['AUTH_REQUIRED', 4], ['HOST_NOT_READY', 3], ['HOST_DRAINING', 3], ['USAGE', 2], ['STORAGE_UNAVAILABLE', 8], ['SOMETHING_NEW', 4]]) {
      const e = stubIo(() => fail(code)); assert.equal(await run(['nova', 'status', FT, '--json'], e), exit, code); const d = e.docs()[0]; assert.equal(d.ok, false); assert.equal(d.error.code, code); assert.equal(d.contract, CONTRACT)
    }
    const down = stubIo(() => ok({}), { down: true }); assert.equal(await run(['nova', 'status', FT, '--json'], down), 3, 'no host: exit 3')
    for (const argv of [['nova', 'status'], ['nova', 'status', 'feature-1'], ['nova', 'status', FT, FT], ['nova', 'status', FT, '--follow'], ['nova', 'frobnicate', FT]]) { const u = stubIo(() => ok({})); assert.equal(await run(argv, u), 2, argv.join(' ')); assert.equal(u.sent.length, 0) }
    pass('2. status/gate/resume call their one operation; refusals map to the exit-code table (2 usage, 3 host, 4 refused, 8 internal); bad ids send nothing')
  }

  // ───────────── 3. result: the exit code is the lifecycle outcome ─────────────
  {
    for (const [phase, exit] of [['accepted', 0], ['rejected', 5], ['failed', 5], ['integrity-error', 8], ['running', 6], ['held', 6], ['waiting-operator', 6]]) {
      const s = stubIo((op) => (op === 'novaLifecycleStatus' ? ok({ featureId: FT, phase, featurePhase: 'open', completion: { complete: phase === 'accepted' }, submissions: [{ submissionId: 's1', taskId: NV, taskPhase: 'accepted', phase }] }) : ok({ findings: [{ key: 'r:f1', state: 'resolved' }] })))
      assert.equal(await run(['nova', 'result', FT, '--json'], s), exit, phase)
      const d = s.docs()[0]; assert.equal(d.data.phase, phase); assert.equal(d.data.findings.length, 1); assert.deepEqual(s.sent.map((x) => x.op), ['novaLifecycleStatus', 'novaFindings'])
    }
    pass('3. result reports phase, completion, submissions and findings; exit 0 accepted, 5 rejected/failed, 6 incomplete/held/waiting, 8 integrity error')
  }

  // ───────────── 4. events: cursors and follow ─────────────
  {
    const cursor = { 'journal:nv_a': 3, 'ledger:ft_1': 7 }
    const s = stubIo((op, input) => ok({ events: [{ seq: 1, kind: 'task-submitted' }], cursor, stages: [], summary: {} }))
    assert.equal(await run(['nova', 'events', FT, '--json'], s), 0)
    const token = s.docs()[0].data.cursor
    assert.deepEqual(JSON.parse(Buffer.from(token, 'base64url').toString()), cursor, 'the cursor token is the Controller cursor')
    const s2 = stubIo(() => ok({ events: [], cursor }))
    await run(['nova', 'events', FT, '--since', token, '--json'], s2); assert.deepEqual(s2.sent[0].input, { featureId: FT, after: cursor })
    for (const bad of ['nope', Buffer.from('{"a":-1}').toString('base64url'), Buffer.from('[1]').toString('base64url')]) { const u = stubIo(() => ok({})); assert.equal(await run(['nova', 'events', FT, '--since', bad], u), 2); assert.equal(u.sent.length, 0) }
    const u = stubIo(() => ok({})); assert.equal(await run(['nova', 'events', FT, '--timeout', '5s'], u), 2, '--timeout needs --follow')
    // follow: batches until the lifecycle reaches an outcome, then a final document
    let polls = 0
    const f = stubIo((op) => {
      if (op === 'novaTimeline') { polls += 1; return ok({ events: polls < 3 ? [{ seq: polls, kind: 'k' + polls }] : [], cursor: { 'ledger:ft_1': polls } }) }
      return ok({ phase: polls >= 3 ? 'accepted' : 'running' })
    })
    assert.equal(await run(['nova', 'events', FT, '--follow', '--timeout', '30s', '--json'], f), 0)
    const docs = f.docs(); assert.equal(docs.length, 3, 'two batches with events and a final document'); assert.equal(docs[2].data.final, true); assert.equal(docs[2].data.phase, 'accepted'); assert.equal(docs[2].data.timedOut, false)
    assert.deepEqual(f.sent.filter((x) => x.op === 'novaTimeline').map((x) => x.input.after || null), [null, { 'ledger:ft_1': 1 }, { 'ledger:ft_1': 2 }], 'each poll continues from the previous cursor')
    // a follow that times out says so and exits 6
    const ta = stubIo((op) => (op === 'novaTimeline' ? ok({ events: [], cursor: {} }) : ok({ phase: 'task-accepted' })))
    assert.equal(await run(['nova', 'events', FT, '--follow', '--timeout', '30s', '--json'], ta), 6, 'an accepted task of an open feature ends the follow (incomplete feature)'); assert.equal(ta.docs().pop().data.timedOut, false)
    const t = stubIo((op) => (op === 'novaTimeline' ? ok({ events: [], cursor: {} }) : ok({ phase: 'running' })))
    assert.equal(await run(['nova', 'events', FT, '--follow', '--timeout', '50ms', '--json'], t), 6); assert.equal(t.docs().pop().data.timedOut, true)
    pass('4. events: opaque cursor tokens round-trip (invalid ones refused), --follow streams batches from the last cursor and ends with a final document (0 at an outcome, 6 on timeout)')
  }

  // ───────────── 5. cancel: confirmed or held, never assumed ─────────────
  {
    const subs = [{ submissionId: 's1', taskId: NV2, taskPhase: 'accepted' }, { submissionId: 's2', taskId: NV, taskPhase: 'executing' }]
    const handler = (state) => (op, input) => (op === 'novaLifecycleStatus' ? ok({ phase: 'running', submissions: subs }) : op === 'getStatus' ? ok({ taskId: input.taskId, revision: 41 }) : ok({ taskId: input.taskId, requested: true, ...(state ? { state } : {}) }))
    const s = stubIo(handler())
    assert.equal(await run(['nova', 'cancel', FT, '--json'], s), 0)
    assert.deepEqual(s.sent.map((x) => x.op), ['novaLifecycleStatus', 'getStatus', 'novaCancel']); assert.deepEqual(s.sent[2].input, { taskId: NV, expectedRevision: '41' }, 'the open task, at its current revision')
    const h = stubIo(handler('held')); assert.equal(await run(['nova', 'cancel', FT], h), 6, 'a held cancellation is incomplete, not success')
    const foreign = stubIo(handler()); assert.equal(await run(['nova', 'cancel', FT, '--task', 'nv_' + 'c'.repeat(32), '--json'], foreign), 4); assert.ok(!foreign.sent.some((x) => x.op === 'novaCancel'), 'a task of another feature is never cancelled')
    const none = stubIo((op) => ok({ phase: 'accepted', submissions: [subs[0]] })); assert.equal(await run(['nova', 'cancel', FT], none), 4)
    const bad = stubIo(handler()); assert.equal(await run(['nova', 'cancel', FT, '--task', 'nt_123'], bad), 2); assert.equal(bad.sent.length, 0)
    pass('5. cancel stops the feature\'s open task at its current revision (a held stop exits 6); a foreign or malformed task id is refused before anything is sent')
  }

  // ───────────── 6. decide: the operator decision file ─────────────
  {
    const file = path.join(scratch, 'decision.json'); const decisions = [{ findingKey: 'run_1:f1', decision: 'acknowledge', verdict: 'reproduced-by-design', reason: 'reviewed by the operator in person' }]
    fs.writeFileSync(file, JSON.stringify({ decisions }))
    const s = stubIo(() => ok({ applied: 1 }))
    assert.equal(await run(['nova', 'decide', FT, '--gate', 'g1', '--decision-file', file, '--json'], s), 0)
    assert.deepEqual(s.sent[0], { op: 'novaDecide', input: { featureId: FT, gateId: 'g1', idempotencyKey: s.sent[0].input.idempotencyKey, decisions } }); assert.match(s.sent[0].input.idempotencyKey, /^cli-[0-9a-f]{40}$/)
    const again = stubIo(() => ok({})); await run(['nova', 'decide', FT, '--gate', 'g1', '--decision-file', file], again); assert.equal(again.sent[0].input.idempotencyKey, s.sent[0].input.idempotencyKey, 'a repeated decision is the same decision')
    const presence = stubIo(() => fail('OPERATOR_PRESENCE_REFUSED', 'the operator did not confirm')); assert.equal(await run(['nova', 'decide', FT, '--gate', 'g1', '--decision-file', file], presence), 4, 'the host\'s operator-presence refusal is a refusal')
    const link = path.join(scratch, 'decision-link.json'); fs.symlinkSync(file, link)
    fs.writeFileSync(path.join(scratch, 'not-json.json'), '{nope'); fs.writeFileSync(path.join(scratch, 'empty.json'), '[]')
    for (const argv of [['--gate', 'g1', '--decision-file', link], ['--gate', 'g1', '--decision-file', path.join(scratch, 'not-json.json')], ['--gate', 'g1', '--decision-file', path.join(scratch, 'empty.json')], ['--decision-file', file], ['--gate', 'g1']]) {
      const u = stubIo(() => ok({})); assert.equal(await run(['nova', 'decide', FT, ...argv], u), 2, argv.join(' ')); assert.equal(u.sent.length, 0)
    }
    pass('6. decide sends the decision file\'s decisions with a deterministic idempotency key; symlinked, malformed or empty files and missing flags are refused locally; presence refusal exits 4')
  }

  // ───────────── 7. enable / disable / config check (local owner actions) ─────────────
  {
    const d = path.join(scratch, 'data-local'); fs.mkdirSync(path.join(d, 'nexus', 'nova'), { recursive: true, mode: 0o700 })
    const sentryDir = path.join(scratch, 'sentry-cli'); fs.mkdirSync(sentryDir, { recursive: true }); fs.writeFileSync(path.join(sentryDir, 'BUILD.json'), '{}')
    const config = { schema: P.CONFIG_SCHEMA, checks: { unit: { kind: 'test', version: '1', argv: [process.execPath, 't.js'] } }, lifecycleChecks: ['unit'], budget: { task: { requests: 100, tokens: 2000000 }, limits: { maxRequests: 200, maxTokens: 4000000 }, sessionTimeoutMs: 600000, approvedBy: 'owner', approvedAt: '2026-12-02T00:00:00Z' }, repair: { maxCycles: 2, maxPerFinding: 2, maxScans: 10, maxRequests: 40, maxTokens: 500000, timeMs: 1800000, findingsPerCycle: 1 }, strategies: ['simple'], sentry: { connector: 'desktop', home: scratch, launcher: path.join(sentryDir, 'sentry') } }
    const local = (extra) => stubIo(() => { throw new Error('no IPC for local commands') }, { dataRoot: d, io: extra })
    let s = local(); assert.equal(await run(['nova', 'config', 'check', '--json'], s), 4, 'no configuration yet'); assert.equal(s.docs()[0].error.code, 'CONFIG_INVALID')
    fs.writeFileSync(P.configFile(d), JSON.stringify(config), { mode: 0o600 })
    s = local(); assert.equal(await run(['nova', 'config', 'check', '--json'], s), 0); assert.equal(s.docs()[0].data.valid, true); assert.deepEqual(s.docs()[0].data.strategies, ['simple'])
    s = local(); assert.equal(await run(['nova', 'enable', '--json'], s), 4); assert.equal(s.docs()[0].error.code, 'NOT_INTERACTIVE'); assert.equal(fs.existsSync(P.recordFile(d)), false)
    s = local({ isTTY: true, ask: async () => 'yes' }); assert.equal(await run(['nova', 'enable'], s), 4, 'anything but the exact confirmation changes nothing'); assert.equal(fs.existsSync(P.recordFile(d)), false)
    s = local({ isTTY: true, ask: async () => 'enable production' }); assert.equal(await run(['nova', 'enable'], s), 0, s.err.join(''))
    assert.match(s.err.join(''), /Real inference will run/); assert.equal(fs.lstatSync(P.recordFile(d)).mode & 0o777, 0o600)
    assert.equal(P.resolveProductionActivation({ installRoot: sourceRoot, dataRoot: d, env: {} }).active, true, 'the record enables production for this installation (at the next host start)')
    s = local(); assert.equal(await run(['nova', 'disable', '--json'], s), 0); assert.equal(s.docs()[0].data.wasEnabled, true); assert.equal(fs.existsSync(P.recordFile(d)), false)
    s = local(); assert.equal(await run(['nova', 'enable', '--gate', 'x'], s), 2)
    pass('7. enable is interactive (refused without a terminal, refused without the exact typed confirmation) and writes the owner-only record; disable removes it; config check validates without changing anything')
  }

  // ───────────── 8. host stop: drain, verified identity, then SIGTERM ─────────────
  {
    const d = path.join(scratch, 'data-stop'); fs.mkdirSync(path.join(d, 'routing'), { recursive: true })
    const desc = (pid) => fs.writeFileSync(path.join(d, 'routing', 'nexus-ipc.json'), JSON.stringify({ schemaVersion: 1, pid }))
    const kills = []; let alive = true
    const kill = (pid, sig) => { kills.push([pid, sig]); if (sig === 'SIGTERM') alive = false; else if (!alive) { const e = new Error('gone'); e.code = 'ESRCH'; throw e } }
    desc(4242)
    let s = stubIo((op, input) => ok({ drained: true, lifecycleIdle: true, stopRequested: [], stillLive: [], pid: 4242 }), { dataRoot: d, io: { kill } })
    assert.equal(await run(['host', 'stop', '--timeout', '10s', '--json'], s), 0)
    assert.deepEqual(s.sent, [{ op: 'hostDrain', input: { waitMs: 10000 } }]); assert.deepEqual(kills.slice(0, 2), [[4242, 'SIGTERM'], [4242, 0]]); assert.equal(s.docs()[0].data.stopped, true)
    // the drained process is not the one in the discovery record: nothing is signalled
    kills.length = 0; alive = true
    s = stubIo(() => ok({ drained: true, stillLive: [], stopRequested: [], pid: 999 }), { dataRoot: d, io: { kill } })
    assert.equal(await run(['host', 'stop', '--json'], s), 3); assert.equal(s.docs()[0].error.code, 'HOST_IDENTITY_MISMATCH'); assert.deepEqual(kills, [])
    // tasks left for restart recovery: stopped, but exit 6
    kills.length = 0; alive = true
    s = stubIo(() => ok({ drained: false, lifecycleIdle: false, stopRequested: [NV], stillLive: [NV], recovery: 'restart recovers', pid: 4242 }), { dataRoot: d, io: { kill } })
    assert.equal(await run(['host', 'stop', '--json'], s), 6); assert.deepEqual(s.docs()[0].data.stillLive, [NV])
    s = stubIo(() => ok({}), { dataRoot: d, io: { kill } }); assert.equal(await run(['host', 'stop', '--timeout', '9m'], s), 2)
    pass('8. host stop drains first, signals only the process that drained and is named by the discovery record, waits for it to exit; tasks left for recovery exit 6')
  }

  // ───────────── 9. end to end over the real IPC and a real Controller lifecycle ─────────────
  {
    const F = require('./lib/NovaUiFixtures.cjs')
    const ipc = require('../config/nexus/ipc.cjs')
    const c = await F.boot(fs.mkdtempSync(path.join(scratch, 'e2e-')))
    const server = await ipc.startIpcServer({ core: c.core, dataRoot: c.dataRoot, generation: 'cli-e2e' })
    const out = []; const err = []
    const io = { installRoot: sourceRoot, dataRoot: c.dataRoot, cwd: scratch, isTTY: false, pollMs: 50, stdout: (t) => out.push(t), stderr: (t) => err.push(t), kill: (pid, sig) => { if (sig === 0) { const e = new Error('gone'); e.code = 'ESRCH'; throw e } } }
    const take = () => { const docs = out.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l)); out.length = 0; return docs }
    try {
      assert.equal(await cli.run(['nova', 'submit', '--workspace', c.workspace, '--kind', 'feature', '--prompt', 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.', '--json'], io), 0, err.join(''))
      const sub = take()[0]; assert.equal(sub.contract, CONTRACT); assert.match(sub.data.featureId, /^ft_[0-9a-f]+$/); assert.match(sub.data.taskId, /^nv_[0-9a-f]{32}$/)
      const fid = sub.data.featureId
      // the same submission again is the same feature (idempotent over the wire)
      assert.equal(await cli.run(['nova', 'submit', '--workspace', c.workspace, '--kind', 'feature', '--prompt', 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.', '--json'], io), 0)
      const again = take()[0]; assert.equal(again.data.featureId, fid); assert.equal(again.data.replayed, true)
      assert.equal(await cli.run(['nova', 'events', fid, '--follow', '--timeout', '120s', '--json'], io), 0, err.join(''))
      const evs = take(); const final = evs.pop(); assert.equal(final.data.final, true); assert.equal(final.data.phase, 'accepted')
      const kinds = evs.flatMap((d) => d.data.events.map((e) => e.kind)); assert.ok(kinds.includes('task-submitted') && kinds.includes('strategy-decision'), 'the Controller timeline streamed: ' + [...new Set(kinds)].join(','))
      assert.equal(await cli.run(['nova', 'result', fid, '--json'], io), 0); const res = take()[0]; assert.equal(res.data.phase, 'accepted'); assert.ok(Array.isArray(res.data.findings))
      assert.equal(await cli.run(['nova', 'status', fid, '--json'], io), 0); assert.equal(take()[0].data.phase, 'accepted')
      assert.equal(await cli.run(['nova', 'gate', fid, '--json'], io), 0); assert.equal(take()[0].ok, true)
      assert.equal(await cli.run(['nova', 'status', 'ft_' + 'f'.repeat(24), '--json'], io), 4, 'an unknown feature is NOT_FOUND over the wire'); assert.equal(take()[0].error.code, 'NOT_FOUND')
      // safe shutdown: drain over the wire (the descriptor names this process), then new work is refused
      assert.equal(await cli.run(['host', 'stop', '--timeout', '5s', '--json'], io), 0, err.join(''))
      const stop = take()[0]; assert.equal(stop.data.drained, true); assert.equal(stop.data.pid, process.pid); assert.equal(c.core.draining, true)
      assert.equal(await cli.run(['nova', 'submit', '--workspace', c.workspace, '--prompt', 'another task', '--json'], io), 3); assert.equal(take()[0].error.code, 'HOST_DRAINING')
      assert.equal(await cli.run(['nova', 'status', fid, '--json'], io), 0, 'reads still answer while draining'); take()
    } finally { await server.close(); await c.core.dispose() }
    pass('9. end to end over the real authenticated IPC: submit (idempotent), follow the Controller timeline to an accepted feature, result/status/gate, unknown feature refused; host stop drains and new work is refused while draining')
  }

  // ───────────── 10. drain with live worker sessions: stop requested, confirmed or reported for recovery ─────────────
  {
    const F = require('./lib/NovaUiFixtures.cjs')
    const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')
    const OWNER = localOwnerPrincipal('gui')
    const waitFor = async (pred, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise((r) => setTimeout(r, 20)) } return false }
    for (const endsOnCancel of [true, false]) {
      const pending = new Map(); const cancelled = []
      const hooks = {
        awaitTurnEnd: (sid) => new Promise((resolve) => pending.set(sid, resolve)),   // a worker turn that runs until it is stopped
        onCancel: (sid) => { cancelled.push(sid); if (endsOnCancel && pending.get(sid)) pending.get(sid)({ reason: 'cancelled' }) },
      }
      const c = await F.boot(fs.mkdtempSync(path.join(scratch, 'drain-')), { hooks })
      try {
        const st = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'drain-' + endsOnCancel, workspace: c.workspace, prompt: 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' })
        assert.equal(st.ok, true, JSON.stringify(st.error))
        assert.equal(await waitFor(() => c.core.nova.liveTaskIds().length === 1 && pending.size === 1), true, 'a worker session is live')
        const r = await c.api.hostDrain(OWNER, { waitMs: 1500 })
        assert.equal(r.ok, true, JSON.stringify(r.error)); assert.deepEqual(r.data.stopRequested, [st.data.taskId], 'the live task was asked to stop'); assert.ok(cancelled.length >= 1 && cancelled.every((sid) => sid === cancelled[0]), 'its session (and only it) was cancelled: ' + cancelled.join(','))
        if (endsOnCancel) { assert.deepEqual(r.data.stillLive, [], 'the stop was confirmed'); assert.equal(r.data.drained, true) }
        else { assert.deepEqual(r.data.stillLive, [st.data.taskId], 'an unconfirmed stop is reported, never assumed'); assert.equal(r.data.drained, false); assert.match(r.data.recovery, /recovers/) }
        // admission is closed: new work is refused before anything is recorded, a second drain is the same drain
        const lifecycleRoot = path.join(c.core.nova.parts().store.root, 'lifecycle')
        const recorded = () => { try { return fs.readdirSync(lifecycleRoot).length } catch { return 0 } }
        const before = recorded(); assert.ok(before >= 1, 'the first lifecycle is recorded under ' + lifecycleRoot)
        const again = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'drain-late', workspace: c.workspace, prompt: 'Another change.' })
        assert.equal(again.ok, false); assert.equal(again.error.code, 'HOST_DRAINING'); assert.equal(recorded(), before, 'a refused start records no lifecycle')
        const submit = await c.api.novaSubmit(OWNER, { idempotencyKey: 'drain-submit', workspace: c.workspace, prompt: 'Another change.' }); assert.equal(submit.error.code, 'HOST_DRAINING')
        assert.deepEqual((await c.api.hostDrain(OWNER, {})).data.stopRequested, r.data.stopRequested, 'idempotent')
        assert.equal((await c.api.hostDrain({ kind: 'local-owner', via: 'x', capabilities: ['tasks:read'] }, {})).error.code, 'AUTH_REQUIRED', 'host:control is required')
      } finally { for (const resolve of pending.values()) resolve({ reason: 'cancelled' }); await c.core.dispose() }
    }
    pass('10. drain with a live worker session: the stop is requested for that task only; a confirmed stop drains, an unconfirmed one is reported for restart recovery (never assumed); admission refuses new work; host:control is required')
  }

  console.log('\n' + passed + ' passed')
  fs.rmSync(scratch, { recursive: true, force: true })
})().catch((error) => { console.error(error); process.exit(1) })

'use strict'

/**
 * P3/N01: Nova task journal, lifecycle, effect, evidence and ownership
 * contracts. Deterministic, in-process, synthetic data roots, no model, no
 * network, no listener.
 *
 * Crash coverage in THIS file is SIMULATED (a fault point throws at a named
 * place in the commit path and the store latches, like a dead process; torn
 * files are produced by writing partial bytes). Real process-kill and real
 * kernel-lock coverage is in NexusNovaDurability.RealProcess.Tests.cjs.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const C = require('../config/nexus/contracts.cjs')
const { createEvidencePolicy } = require('../config/nexus/evidence.cjs')
const { createTaskStore, fenceFromCore, SimulatedCrash } = require('../config/nexus/task-store.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-journal-'))
let passed = 0
let sequence = 0
function pass(name) { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }
const fresh = (label) => { const dir = path.join(scratch, label + '-' + (sequence += 1)); fs.mkdirSync(dir, { recursive: true }); return dir }

function makeFence(generation = 'gen-' + crypto.randomBytes(4).toString('hex')) {
  const state = { held: true, generation }
  return { held: () => state.held, generation: () => state.generation, lose() { state.held = false } }
}
const keypair = crypto.generateKeyPairSync('ed25519')
const otherKeypair = crypto.generateKeyPairSync('ed25519')
const publicPem = keypair.publicKey.export({ type: 'spki', format: 'pem' })
const verifiers = { 'key-1': { verifierId: 'sentry-test', publicKey: publicPem, purposes: ['verification', 'review'] }, 'key-revoked': { verifierId: 'sentry-test', publicKey: otherKeypair.publicKey.export({ type: 'spki', format: 'pem' }), purposes: ['verification'], revoked: true } }

function boot(label, extra = {}) {
  const base = fresh(label)
  const dataRoot = path.join(base, 'data')
  const workspace = path.join(base, 'ws')
  fs.mkdirSync(dataRoot, { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
  const fence = extra.fence || makeFence()
  const store = createTaskStore({ dataRoot, fence, evidence: createEvidencePolicy({ verifiers }), ...(extra.options || {}) })
  store.open()
  return { base, dataRoot, workspace, fence, store }
}
function reopen(env, options = {}) {
  const fence = options.fence || makeFence()
  const store = createTaskStore({ dataRoot: env.dataRoot, fence, evidence: createEvidencePolicy({ verifiers }), ...(options.options || {}) })
  store.open()
  return { ...env, fence, store }
}
const createInput = (env, key = 'key-1', extra = {}) => ({ principalId: 'owner', idempotencyKey: key, mode: 'nova-simple', workspace: { id: 'ws-1', root: env.workspace }, request: { prompt: 'p' }, ...extra })
const ctx = (store, taskId) => { const v = store.getTask(P, taskId); const a = v.attempts.find((x) => x.attemptId === v.currentAttemptId); return { v, rev: v.revision, attemptId: v.currentAttemptId, arev: a ? a.revision : null } }
const manifest = (extra = []) => ({ schema: 'nexus.snapshot-manifest/1', base: { kind: 'empty', digest: null }, entries: [{ path: 'a.txt', mode: '100644', blob: 'a'.repeat(64), deleted: false }, ...extra] })
let opCounter = 0
const op = () => 'op-' + (opCounter += 1)

/** task in `executing` with a registered candidate (state candidate_frozen). */
function startTask(env, key) {
  const created = env.store.createTask(P, createInput(env, key))
  const opened = env.store.openAttempt(P, { taskId: created.taskId, expectedRevision: 1, opKey: op() })
  return { taskId: created.taskId, created, opened }
}
function freeze(env, taskId, m = manifest()) {
  const c = ctx(env.store, taskId)
  return env.store.registerCandidate(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, workspaceId: 'ws-1', manifest: m, baseDigest: null, opKey: op() })
}
function attest(view, options = {}) {
  const attempt = view.attempts.find((a) => a.attemptId === (options.attemptId || view.currentAttemptId))
  const binding = {
    schema: 'nexus.attestation/1', verifierId: 'sentry-test', keyId: 'key-1', taskId: view.taskId, taskInstanceId: view.taskInstanceId, attemptId: attempt.attemptId,
    workspaceId: view.workspace.id, candidateId: attempt.candidate.candidateId, operationId: null, kind: 'verification', subjectDigest: attempt.candidate.identity.snapshotDigest,
    verdict: 'pass', nonce: crypto.randomBytes(16).toString('hex'), issuedAt: new Date().toISOString(), ...(options.overrides || {}),
  }
  const signature = crypto.sign(null, C.attestationSigningInput(binding), options.privateKey || keypair.privateKey).toString('base64')
  return { binding, signature }
}
const throwsCode = (fn, code, message) => assert.throws(fn, (error) => { assert.equal(error.code, code, (message || '') + ' (got ' + (error && error.code) + ': ' + (error && error.message) + ')'); return true })
const journalLines = (env, taskId) => fs.readFileSync(env.store.journalPath(taskId), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
const journalSize = (env, taskId) => fs.statSync(env.store.journalPath(taskId)).size
function rewriteJournal(env, taskId, mutate) {
  const records = journalLines(env, taskId)
  let prev = C.ZERO_HASH
  const out = records.map((record, index) => {
    const next = mutate({ ...record }, index) || record
    next.prev = prev
    delete next.hash
    next.hash = C.sha256Hex(C.canonicalize(next))
    prev = next.hash
    return JSON.stringify(next)
  })
  fs.writeFileSync(env.store.journalPath(taskId), out.join('\n') + '\n')
}
const stripVolatile = (view) => JSON.parse(JSON.stringify(view))

async function main() {
  // ───────────────────────────── contracts ─────────────────────────────
  {
    for (const legacy of ['TASK-0001', 'task_' + 'a'.repeat(32), 'nt_' + 'a'.repeat(32), 'session-1']) assert.equal(C.isNovaIdentity(legacy), false, legacy)
    for (const id of [C.newTaskId(), C.newTaskInstanceId(), C.newAttemptId(), C.newOperationId(), C.newEvidenceId(), 'cand_' + 'b'.repeat(64)]) assert.equal(C.isNovaIdentity(id), true, id)
    assert.equal(C.canonicalize({ b: 1, a: [2, { d: 1, c: undefined }] }), '{"a":[2,{"d":1}],"b":1}')
    assert.equal(C.digest({ x: 1, y: 2 }), C.digest({ y: 2, x: 1 }))
    assert.throws(() => C.canonicalize({ n: NaN }), (e) => e.code === 'CONTRACT_INVALID')
    assert.throws(() => C.canonicalize({ d: new Date() }), (e) => e.code === 'CONTRACT_INVALID')
    pass('Nova identities are disjoint from legacy TASK-/task_/nt_ shapes; canonical JSON is order-independent and rejects non-plain values')
  }
  {
    const good = manifest([{ path: 'b/c.txt', mode: '100755', blob: 'c'.repeat(64), deleted: false }, { path: 'z-link', mode: '120000', blob: 'd'.repeat(64), target: 'b/c.txt', deleted: false }, { path: 'zz-gone', mode: null, blob: null, deleted: true }])
    const digestA = C.snapshotDigest(good)
    assert.match(digestA, /^[0-9a-f]{64}$/)
    assert.equal(C.snapshotDigest(JSON.parse(JSON.stringify(good))), digestA, 'deterministic')
    const bad = (entries, label) => throwsCode(() => C.validateManifest({ ...manifest(), entries }), 'MANIFEST_INVALID', label)
    const e = (p, extra = {}) => ({ path: p, mode: '100644', blob: 'a'.repeat(64), deleted: false, ...extra })
    bad([e('../x')], 'dotdot'); bad([e('/abs')], 'absolute'); bad([e('a//b')], 'empty segment'); bad([e('a\\b')], 'backslash'); bad([e('C:/x')], 'drive')
    bad([e('a.txt'), e('A.TXT')], 'case collision'); bad([e('b'), e('a')], 'unsorted'); bad([e('a'), e('a')], 'duplicate')
    bad([e('mod', { mode: '160000' })], 'submodule'); bad([e('l', { mode: '120000', target: '../../out' })], 'link escape'); bad([e('l', { mode: '120000', target: '/etc/passwd' })], 'absolute link')
    bad([e('d', { deleted: true })], 'deletion with blob'); bad([e('f', { mode: '100666' })], 'mode')
    const tid = C.newTaskId(); const iid = C.newTaskInstanceId(); const aid = C.newAttemptId()
    const base = { taskId: tid, taskInstanceId: iid, attemptId: aid, workspaceId: 'ws', baseDigest: null, snapshotDigest: digestA }
    const id1 = C.candidateId(C.candidateIdentity(base))
    assert.equal(id1, C.candidateId(C.candidateIdentity({ ...base })), 'deterministic')
    assert.notEqual(id1, C.candidateId(C.candidateIdentity({ ...base, attemptId: C.newAttemptId() })), 'attempt is part of identity')
    assert.notEqual(id1, C.candidateId(C.candidateIdentity({ ...base, workspaceId: 'other' })), 'workspace is part of identity')
    assert.notEqual(id1, C.candidateId(C.candidateIdentity({ ...base, snapshotDigest: 'e'.repeat(64) })), 'snapshot is part of identity')
    throwsCode(() => C.candidateIdentity({ ...base, taskId: 'nt_' + 'a'.repeat(32) }), 'CANDIDATE_INVALID', 'legacy ids are not candidates')
    pass('snapshot manifest and candidate identity contracts: strict path/mode/link rules, deterministic digest, identity binds task, attempt, workspace and snapshot')
  }

  // ───────────────────────────── journal ─────────────────────────────
  {
    const env = boot('replay')
    const { taskId } = startTask(env, 'replay-1')
    freeze(env, taskId)
    let c = ctx(env.store, taskId)
    const intent = env.store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'verification-run', params: { argv: ['t'] }, opKey: op() })
    env.store.settleEffect(P, { taskId, attemptId: c.attemptId, opId: intent.opId, opKey: op(), outcome: 'succeeded', result: { exit: 0 } })
    c = ctx(env.store, taskId)
    env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'agent-report', payload: { said: 'all green' }, opKey: op() })
    c = ctx(env.store, taskId)
    env.store.transition(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'verifying', opKey: op() })
    const before = stripVolatile(env.store.getTask(P, taskId))
    env.store.close()
    const again = reopen(env)
    assert.deepEqual(stripVolatile(again.store.getTask(P, taskId)), before, 'replay reproduces the exact task view')
    assert.equal(again.store.health().state, 'ok')
    assert.equal(again.store.verifyIntegrity(P).every((row) => row.ok), true)
    // The chain is independently verifiable from the file alone.
    let prev = C.ZERO_HASH
    for (const record of journalLines(env, taskId)) {
      const { hash, ...rest } = record
      assert.equal(record.prev, prev); assert.equal(C.sha256Hex(C.canonicalize(rest)), hash); prev = hash
    }
    assert.equal(prev, before.headHash)
    const mode = fs.statSync(again.store.journalPath(taskId)).mode & 0o777
    if (process.platform !== 'win32') assert.equal(mode, 0o600, 'journal is private')
    pass('journal append and replay: restart reproduces the exact state; hash chain verifies from the file alone; files are private')
  }
  {
    const env = boot('state-outside-workspace')
    const nested = path.join(env.dataRoot, 'nexus', 'nova', 'inside')
    fs.mkdirSync(nested, { recursive: true })
    throwsCode(() => env.store.createTask(P, createInput(env, 'k', { workspace: { id: 'ws-1', root: path.join(env.dataRoot, 'nexus') } })), 'STATE_INSIDE_WORKSPACE', 'workspace containing the authority root')
    throwsCode(() => env.store.createTask(P, createInput(env, 'k', { workspace: { id: 'ws-1', root: nested } })), 'STATE_INSIDE_WORKSPACE', 'workspace inside the authority root')
    throwsCode(() => env.store.createTask(P, createInput(env, 'k', { workspace: { id: 'ws-1', root: path.join(env.base, 'missing') } })), 'WORKSPACE_INVALID')
    assert.equal(env.store.list(P).length, 0)
    assert.equal(fs.existsSync(path.join(env.workspace, '.ai-harness')), false)
    pass('authoritative state is refused inside (or containing) a workspace and never writes under the workspace')
  }
  {
    const env = boot('idempotent-create')
    const a = env.store.createTask(P, createInput(env, 'same'))
    const b = env.store.createTask(P, createInput(env, 'same'))
    assert.equal(b.replayed, true); assert.equal(b.taskId, a.taskId); assert.equal(b.receiptId, a.receiptId)
    throwsCode(() => env.store.createTask(P, createInput(env, 'same', { request: { prompt: 'different' } })), 'IDEMPOTENCY_CONFLICT')
    const other = env.store.createTask(P, createInput(env, 'other'))
    assert.notEqual(other.taskId, a.taskId)
    const differentPrincipal = env.store.createTask(P, createInput(env, 'same', { principalId: 'someone-else' }))
    assert.notEqual(differentPrincipal.taskId, a.taskId, 'keys are scoped per principal')
    assert.equal(env.store.list(P).length, 3)
    env.store.close()
    const again = reopen(env)
    assert.equal(again.store.createTask(P, createInput(env, 'same')).taskId, a.taskId, 'idempotency survives restart')
    assert.equal(again.store.list(P).length, 3)
    pass('duplicate idempotency keys: identical retry returns the original receipt (also after restart), a different payload conflicts, keys are principal-scoped')
  }
  {
    const env = boot('opkeys')
    const { taskId, opened } = startTask(env, 'opk')
    const opKey = op()
    const c = ctx(env.store, taskId)
    freeze(env, taskId)
    const first = env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', payload: { n: 1 }, opKey })
    const size = journalSize(env, taskId)
    const second = env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', payload: { n: 1 }, opKey })
    assert.equal(second.replayed, true); assert.equal(second.receiptId, first.receiptId); assert.equal(journalSize(env, taskId), size, 'a replay appends nothing')
    throwsCode(() => env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', payload: { n: 2 }, opKey }), 'IDEMPOTENCY_CONFLICT')
    assert.equal(opened.replayed, undefined)
    const openedAgain = env.store.openAttempt(P, { taskId, expectedRevision: 1, opKey: opened.opKey })
    assert.equal(openedAgain.replayed, true, 'a committed operation replays even with a now-stale expected revision')
    env.store.close()
    const again = reopen(env)
    assert.equal(again.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', payload: { n: 1 }, opKey }).replayed, true, 'receipts survive restart')
    assert.equal(again.store.receiptFor(P, taskId, opKey).receiptId, first.receiptId)
    pass('operation keys give idempotent receipts that survive restart; reuse with a different payload is IDEMPOTENCY_CONFLICT')
  }

  // ───────────────────────────── CAS ─────────────────────────────
  {
    const env = boot('cas')
    const { taskId } = startTask(env, 'cas')
    freeze(env, taskId)
    const c = ctx(env.store, taskId)
    const racers = [0, 1, 2].map((i) => Promise.resolve().then(() => env.store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'k' + i, opKey: op() })))
    const results = (await Promise.allSettled(racers)).map((r) => (r.status === 'fulfilled' ? { ok: true, value: r.value } : { ok: false, error: r.reason }))
    assert.equal(results.filter((r) => r.ok).length, 1, 'exactly one concurrent caller wins the revision')
    assert.equal(results.filter((r) => !r.ok && r.error.code === 'STALE_REVISION').length, 2)
    const c2 = ctx(env.store, taskId)
    throwsCode(() => env.store.beginEffect(P, { taskId, expectedRevision: c2.rev, attemptId: c2.attemptId, expectedAttemptRevision: c2.arev - 1, kind: 'k', opKey: op() }), 'STALE_ATTEMPT_REVISION')
    throwsCode(() => env.store.transition(P, { taskId, expectedRevision: c2.rev - 1, attemptId: c2.attemptId, expectedAttemptRevision: c2.arev, to: 'verifying', opKey: op() }), 'STALE_REVISION')
    throwsCode(() => env.store.transition(P, { taskId, expectedRevision: 'x', attemptId: c2.attemptId, expectedAttemptRevision: c2.arev, to: 'verifying', opKey: op() }), 'USAGE')
    pass('revision CAS: concurrent callers with one expected revision yield exactly one winner; stale revision and stale attempt revision are refused')
  }
  {
    const env = boot('stale-attempt')
    const { taskId } = startTask(env, 'sa')
    freeze(env, taskId)
    const first = ctx(env.store, taskId)
    const intent = env.store.beginEffect(P, { taskId, expectedRevision: first.rev, attemptId: first.attemptId, expectedAttemptRevision: first.arev, kind: 'verification-run', opKey: op() })
    let c = ctx(env.store, taskId)
    env.store.transition(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'verifying', opKey: op() })
    c = ctx(env.store, taskId)
    env.store.transition(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'repair_pending', reason: 'verification failed', opKey: op() })
    let view = env.store.getTask(P, taskId)
    assert.equal(view.attempts[0].open, false); assert.equal(view.attempts[0].closedReason, 'repair_pending')
    assert.equal(view.effects[0].state, 'held', 'an op without an outcome is held when its attempt closes')
    const second = env.store.openAttempt(P, { taskId, expectedRevision: view.revision, opKey: op() })
    view = env.store.getTask(P, taskId)
    assert.equal(view.attempts.length, 2); assert.equal(view.currentAttemptId, second.attemptId); assert.equal(view.state, 'executing')
    assert.equal(view.attempts[1].candidate, null, 'a repair attempt resets candidate authority')
    const stale = { taskId, attemptId: first.attemptId, expectedAttemptRevision: 99 }
    throwsCode(() => env.store.beginEffect(P, { ...stale, expectedRevision: view.revision, kind: 'k', opKey: op() }), 'STALE_ATTEMPT')
    throwsCode(() => env.store.recordClaim(P, { taskId, attemptId: first.attemptId, kind: 'note', opKey: op() }), 'STALE_ATTEMPT')
    throwsCode(() => env.store.transition(P, { taskId, expectedRevision: view.revision, attemptId: first.attemptId, expectedAttemptRevision: 1, to: 'held', reason: 'x', opKey: op() }), 'STALE_ATTEMPT')
    throwsCode(() => env.store.settleEffect(P, { taskId, attemptId: first.attemptId, opId: intent.opId, opKey: op(), outcome: 'succeeded' }), 'STALE_ATTEMPT', 'a late result of a superseded attempt is not admitted')
    throwsCode(() => env.store.settleEffect(P, { taskId, attemptId: second.attemptId, opId: intent.opId, opKey: op(), outcome: 'succeeded' }), 'UNKNOWN_ATTEMPT', 'an op cannot be settled under another attempt')
    pass('stale attempt mutation: a superseded attempt cannot take effects, evidence, transitions or results; its dangling op is held; a repair attempt starts with no candidate')
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  {
    const env = boot('lifecycle')
    const { taskId } = startTask(env, 'lc')
    let c = ctx(env.store, taskId)
    assert.equal(c.v.state, 'executing')
    const t = (to, extra = {}) => { const k = ctx(env.store, taskId); return env.store.transition(P, { taskId, expectedRevision: k.rev, attemptId: k.attemptId, expectedAttemptRevision: k.arev, to, opKey: op(), ...extra }) }
    throwsCode(() => t('verifying'), 'ILLEGAL_TRANSITION', 'executing -> verifying skips the candidate')
    throwsCode(() => t('candidate_frozen'), 'ILLEGAL_TRANSITION', 'candidate_frozen only through registerCandidate')
    throwsCode(() => t('executing'), 'ILLEGAL_TRANSITION', 'executing only through openAttempt')
    throwsCode(() => t('held'), 'USAGE', 'a hold needs a reason')
    throwsCode(() => t('nonsense'), 'USAGE')
    freeze(env, taskId)
    t('verifying')
    t('reviewing_or_exempt')
    throwsCode(() => t('ready_to_complete'), 'RESERVED_FOR_N03')
    throwsCode(() => t('complete'), 'RESERVED_FOR_N03')
    throwsCode(() => t('interrupted'), 'ILLEGAL_TRANSITION')
    t('held', { reason: 'operator hold' })
    assert.equal(env.store.getTask(P, taskId).hold.reason, 'operator hold')
    throwsCode(() => t('verifying'), 'ILLEGAL_TRANSITION', 'held leaves only through cancelling')
    t('cancelling')
    assert.equal(env.store.getTask(P, taskId).hold, null)
    t('interrupted')
    const view = env.store.getTask(P, taskId)
    assert.equal(view.state, 'interrupted'); assert.equal(view.attempts[0].open, false)
    throwsCode(() => t('cancelling'), 'ILLEGAL_TRANSITION', 'terminal tasks take no transition')
    throwsCode(() => env.store.openAttempt(P, { taskId, expectedRevision: view.revision, opKey: op() }), 'ILLEGAL_TRANSITION')
    // The reducer enforces the same rules on replay: a hand-forged reserved transition is corrupt.
    env.store.close()
    const forgedEnv = boot('lifecycle-forged')
    const f = startTask(forgedEnv, 'f'); freeze(forgedEnv, f.taskId)
    forgedEnv.store.close()
    rewriteJournal(forgedEnv, f.taskId, (record) => (record.seq === 3 ? { ...record, type: 'state_transition', from: 'executing', to: 'complete', reason: 'forged', attemptId: record.attemptId } : record))
    const reopened = reopen(forgedEnv)
    assert.equal(reopened.store.getTask(P, f.taskId).health, 'corrupt')
    pass('lifecycle: legal transitions only, dedicated entries enforced, held leaves only through cancelling, ready_to_complete/complete are N03-reserved (also when forged into a journal)')
  }

  // ───────────────────────────── effects ─────────────────────────────
  {
    const env = boot('effects')
    const { taskId } = startTask(env, 'ef'); freeze(env, taskId)
    let c = ctx(env.store, taskId)
    const intent = env.store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'verification-run', params: { cmd: 'test' }, opKey: op() })
    assert.match(intent.opId, C.ID_PATTERNS.operation)
    assert.equal(env.store.getTask(P, taskId).effects[0].state, 'intended')
    const settleKey = op()
    const settled = env.store.settleEffect(P, { taskId, attemptId: c.attemptId, opId: intent.opId, opKey: settleKey, outcome: 'succeeded', result: { exit: 0 } })
    assert.equal(env.store.getTask(P, taskId).effects[0].state, 'succeeded')
    // identical response again (different key): duplicate delivery, idempotent
    const size = journalSize(env, taskId)
    const dup = env.store.settleEffect(P, { taskId, attemptId: c.attemptId, opId: intent.opId, opKey: op(), outcome: 'succeeded', result: { exit: 0 } })
    assert.equal(dup.replayed, true); assert.equal(dup.receiptId, settled.receiptId); assert.equal(journalSize(env, taskId), size)
    // conflicting response: hold
    let error
    try { env.store.settleEffect(P, { taskId, attemptId: c.attemptId, opId: intent.opId, opKey: op(), outcome: 'failed', result: { exit: 1 } }) } catch (e) { error = e }
    assert.equal(error.code, 'EFFECT_CONFLICT'); assert.ok(error.details.receipt.receiptId)
    const view = env.store.getTask(P, taskId)
    assert.equal(view.effects[0].state, 'held'); assert.equal(view.effects[0].conflict, true); assert.equal(view.state, 'held'); assert.match(view.hold.reason, /^effect-conflict:/)
    throwsCode(() => env.store.beginEffect(P, { taskId, expectedRevision: view.revision, attemptId: c.attemptId, expectedAttemptRevision: ctx(env.store, taskId).arev, kind: 'x', opKey: op() }), 'STATE_REFUSES_EFFECT')
    pass('effects: durable intent, outcome, idempotent duplicate delivery, and a conflicting response on the same op id enters a hold')
  }
  {
    // Ambiguous external effect: the executor must never be re-invoked by recovery.
    const env = boot('ambiguous')
    const { taskId } = startTask(env, 'amb'); freeze(env, taskId)
    const c = ctx(env.store, taskId)
    const risky = env.store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'publish', params: { to: 'x' }, opKey: op() })
    const idem = env.store.beginEffect(P, { taskId, expectedRevision: ctx(env.store, taskId).rev, attemptId: c.attemptId, expectedAttemptRevision: ctx(env.store, taskId).arev, kind: 'upload', replay: { policy: 'safe-by-contract', contractRef: 'vendor/idempotency-key-v1' }, opKey: op() })
    throwsCode(() => env.store.beginEffect(P, { taskId, expectedRevision: ctx(env.store, taskId).rev, attemptId: c.attemptId, expectedAttemptRevision: ctx(env.store, taskId).arev, kind: 'upload', replay: { policy: 'safe-by-contract' }, opKey: op() }), 'USAGE', 'replay safety needs a named external contract')
    env.store.close()   // process "dies" with both intents unresolved
    let dispatches = 0
    const again = reopen(env)
    assert.equal(again.store.getTask(P, taskId).effects.every((e) => e.state === 'intended'), true, 'replay alone never invents an outcome')
    const report = again.store.recover(P)
    assert.deepEqual(report.effectsHeld.map((e) => e.opId), [risky.opId])
    assert.deepEqual(report.replayEligible.map((e) => e.opId), [idem.opId])
    for (const entry of report.effectsHeld) { void entry }   // an executor would only ever be handed replayEligible entries
    for (const entry of report.replayEligible) { dispatches += 1; void entry }
    let view = again.store.getTask(P, taskId)
    const byId = Object.fromEntries(view.effects.map((e) => [e.opId, e]))
    assert.equal(byId[risky.opId].state, 'held'); assert.equal(byId[risky.opId].uncertain, true)
    assert.equal(byId[idem.opId].state, 'intended', 'the contract-backed op is only reported, not changed')
    assert.equal(view.state, 'held'); assert.match(view.hold.reason, /^uncertain-effect:/)
    assert.equal(dispatches, 1)
    const size = journalSize(env, taskId)
    const second = again.store.recover(P)
    assert.deepEqual(second.effectsHeld, [], 'recovery is idempotent'); assert.equal(journalSize(env, taskId), size, 'a second recovery appends nothing')
    // a late claim of success cannot resolve the hold
    const claim = again.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'agent-report', operationId: risky.opId, payload: { done: true }, opKey: op() })
    throwsCode(() => again.store.resolveEffect(P, { taskId, opId: risky.opId, resolution: 'succeeded', evidenceId: claim.evidenceId, opKey: op() }), 'EVIDENCE_UNTRUSTED')
    // trusted controller observation bound to the op can
    const observed = again.store.recordObservation(P, { taskId, attemptId: c.attemptId, kind: 'external-state-check', operationId: risky.opId, verdict: 'pass', payload: { remote: 'present' }, opKey: op() })
    again.store.resolveEffect(P, { taskId, opId: risky.opId, resolution: 'succeeded', evidenceId: observed.evidenceId, opKey: op() })
    view = again.store.getTask(P, taskId)
    assert.equal(view.effects.find((e) => e.opId === risky.opId).state, 'succeeded')
    assert.equal(view.state, 'held', 'resolving an op does not release the task; that is a later, explicit decision')
    throwsCode(() => again.store.resolveEffect(P, { taskId, opId: risky.opId, resolution: 'failed', evidenceId: observed.evidenceId, opKey: op() }), 'NOT_HELD')
    pass('ambiguous external effects: recovery holds (never repeats) an intent without outcome, only reports contract-backed ops, claims cannot resolve a hold, trusted observation can')
  }
  {
    // Resolution evidence for a held op whose attempt was closed.
    const env = boot('resolve-closed')
    const { taskId } = startTask(env, 'rc'); freeze(env, taskId)
    let c = ctx(env.store, taskId)
    const intent = env.store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'publish', opKey: op() })
    const attemptId = c.attemptId
    c = ctx(env.store, taskId)
    env.store.transition(P, { taskId, expectedRevision: c.rev, attemptId, expectedAttemptRevision: c.arev, to: 'cancelling', opKey: op() })
    c = ctx(env.store, taskId)
    env.store.transition(P, { taskId, expectedRevision: c.rev, attemptId, expectedAttemptRevision: c.arev, to: 'interrupted', opKey: op() })
    assert.equal(env.store.getTask(P, taskId).effects[0].state, 'held')
    throwsCode(() => env.store.recordClaim(P, { taskId, attemptId, kind: 'note', opKey: op() }), 'STALE_ATTEMPT')
    const observed = env.store.recordObservation(P, { taskId, attemptId, kind: 'external-state-check', operationId: intent.opId, verdict: 'fail', opKey: op() })
    env.store.resolveEffect(P, { taskId, opId: intent.opId, resolution: 'failed', evidenceId: observed.evidenceId, opKey: op() })
    assert.equal(env.store.getTask(P, taskId).effects[0].state, 'failed')
    pass('a held op of a closed attempt can still be resolved by Controller observation bound to that op, and by nothing else')
  }

  {
    // The contract an executor relies on: the intent is on disk before the effect runs.
    const env = boot('intent-first')
    const { taskId } = startTask(env, 'if'); freeze(env, taskId)
    let c = ctx(env.store, taskId)
    let ran = 0
    const run = (kind) => {
      c = ctx(env.store, taskId)
      const intent = env.store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind, opKey: op() })
      const onDisk = journalLines(env, taskId).find((record) => record.type === 'effect_intent' && record.opId === intent.opId)
      assert.ok(onDisk, 'the intent is durable before the external effect starts')
      ran += 1
      return intent
    }
    const first = run('one'); const second = run('two')
    assert.equal(ran, 2)
    env.store.close()
    const again = reopen(env)
    const report = again.store.recover(P)
    assert.deepEqual(report.effectsHeld.map((e) => e.opId).sort(), [first.opId, second.opId].sort(), 'every dangling intent is held, not just the first')
    const view = again.store.getTask(P, taskId)
    assert.equal(view.effects.every((e) => e.state === 'held' && e.uncertain), true); assert.equal(view.state, 'held')
    pass('the intent is on disk before the effect runs, and recovery holds every dangling intent of a task')
  }

  // ───────────────────────────── simulated crashes ─────────────────────────────
  {
    const points = ['before-append', 'mid-write', 'before-fsync', 'after-fsync', 'after-index']
    const durable = new Set(['before-fsync', 'after-fsync', 'after-index'])
    for (const point of points) {
      let armed = false
      const faultPoint = (name, context) => { if (armed && name === point && context.type === 'effect_intent') throw new SimulatedCrash(name) }
      const env = boot('crash-' + point, { options: { faultPoint } })
      const { taskId } = startTask(env, 'cr'); freeze(env, taskId)
      const c = ctx(env.store, taskId)
      const request = { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'publish', params: { n: 1 }, opKey: 'crash-op' }
      armed = true
      assert.throws(() => env.store.beginEffect(P, request), (e) => e instanceof SimulatedCrash)
      throwsCode(() => env.store.beginEffect(P, request), 'STORE_CRASHED', 'a crashed store latches')
      const again = reopen(env)
      let view = again.store.getTask(P, taskId)
      if (point === 'mid-write') {
        assert.equal(view.health, 'torn-tail'); assert.equal(view.effects.length, 0, 'the valid prefix is readable')
        throwsCode(() => again.store.beginEffect(P, request), 'TASK_UNHEALTHY', 'mutation refused until the tail is repaired')
        const report = again.store.recover(P)
        assert.equal(report.tailsRepaired.length, 1); assert.ok(report.tailsRepaired[0].truncatedBytes > 0)
        view = again.store.getTask(P, taskId)
        assert.equal(view.health, 'ok'); assert.equal(view.integrity[0].kind, 'tail-repaired')
      }
      const retried = again.store.beginEffect(P, { ...request, expectedRevision: durable.has(point) ? request.expectedRevision : again.store.getTask(P, taskId).revision, expectedAttemptRevision: durable.has(point) ? request.expectedAttemptRevision : ctx(again.store, taskId).arev })
      assert.equal(Boolean(retried.replayed), durable.has(point), point + ': the retry replays iff the record was durable')
      view = again.store.getTask(P, taskId)
      assert.equal(view.effects.length, 1, point + ': exactly one intent exists after the retry')
      const report = again.store.recover(P)
      assert.equal(report.effectsHeld.length, 1, point + ': the unsettled intent becomes uncertain/held on recovery')
    }
    pass('SIMULATED crash matrix (before-append, mid-write, before-fsync, after-fsync, after-index): never a duplicate or lost acknowledged intent; torn tail detected and repaired; retry is replayed iff durable')
  }
  {
    // Crash while creating a task.
    for (const point of ['before-append', 'after-mkdir', 'mid-write', 'before-fsync', 'after-fsync']) {
      let armed = false
      const faultPoint = (name, context) => { if (armed && name === point && context.type === 'task_created') throw new SimulatedCrash(name) }
      const env = boot('crash-create-' + point, { options: { faultPoint } })
      armed = true
      assert.throws(() => env.store.createTask(P, createInput(env, 'cc')), (e) => e instanceof SimulatedCrash)
      const again = reopen(env)
      const report = again.store.recover(P)
      const durableCreate = ['before-fsync', 'after-fsync'].includes(point)
      const retried = again.store.createTask(P, createInput(env, 'cc'))
      assert.equal(Boolean(retried.replayed), durableCreate, point)
      assert.equal(again.store.list(P).length, 1, point + ': exactly one task for the key')
      if (point === 'mid-write') assert.equal(report.tailsRepaired[0].discardedUnacknowledgedCreation, true)
      if (point === 'after-mkdir') assert.ok(again.store.health().problems.some((p) => p.startsWith('orphan-empty:')) || again.store.list(P).length === 1)
    }
    pass('SIMULATED crash during task creation: an unacknowledged creation is discarded, an acknowledged one replays; one task per key either way')
  }

  // ───────────────────────────── torn / corrupt ─────────────────────────────
  {
    const env = boot('torn')
    const { taskId } = startTask(env, 'torn'); freeze(env, taskId)
    const good = journalSize(env, taskId)
    env.store.close()
    fs.appendFileSync(env.store.journalPath(taskId), '{"v":1,"seq":4,"prev":"abc","type":"effect_in')   // torn final record
    const again = reopen(env)
    assert.equal(again.store.getTask(P, taskId).health, 'torn-tail')
    assert.equal(again.store.getTask(P, taskId).state, 'candidate_frozen', 'the valid prefix is readable')
    assert.equal(again.store.health().state, 'degraded')
    const c = ctx(again.store, taskId)
    throwsCode(() => again.store.transition(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'verifying', opKey: op() }), 'TASK_UNHEALTHY')
    const readOnly = reopen(env, { fence: { held: () => false, generation: () => null } })
    assert.equal(readOnly.store.health().writable, false)
    throwsCode(() => readOnly.store.recover(P), 'NOT_OWNER', 'a non-owner never repairs')
    assert.ok(journalSize(env, taskId) > good, 'the tail is untouched without the writer')
    again.store.recover(P)
    assert.equal(again.store.getTask(P, taskId).health, 'ok')
    assert.equal(journalLines(env, taskId).length, 4, 'three records plus the integrity event')
    const c2 = ctx(again.store, taskId)
    again.store.transition(P, { taskId, expectedRevision: c2.rev, attemptId: c2.attemptId, expectedAttemptRevision: c2.arev, to: 'verifying', opKey: op() })
    pass('torn write: valid prefix readable, mutation refused, non-owner cannot repair, owner recovery truncates and journals the repair')
  }
  {
    const make = (label) => { const env = boot(label); const t = startTask(env, label); freeze(env, t.taskId); const c = ctx(env.store, t.taskId); env.store.recordClaim(P, { taskId: t.taskId, attemptId: c.attemptId, kind: 'note', opKey: op() }); env.store.close(); return { env, taskId: t.taskId } }
    const damaged = (label, damage) => {
      const { env, taskId } = make(label)
      const healthy = (() => { const e = boot(label + '-healthy'); const t = startTask(e, 'h'); return { e, t } })()
      const file = env.store.journalPath(taskId)
      damage(file, env, taskId)
      const again = reopen(env)
      const view = again.store.getTask(P, taskId)
      assert.equal(view.health, 'corrupt', label + ': ' + view.healthDetail)
      assert.equal(again.store.health().state, 'degraded')
      const c = view.currentAttemptId
      throwsCode(() => again.store.openAttempt(P, { taskId, expectedRevision: view.revision, opKey: op() }), 'TASK_UNHEALTHY', label)
      throwsCode(() => again.store.recordClaim(P, { taskId, attemptId: c, kind: 'note', opKey: op() }), 'TASK_UNHEALTHY', label)
      const report = again.store.recover(P)
      assert.equal(report.corrupt.length, 1, label + ': recovery reports corruption and repairs nothing')
      assert.equal(again.store.getTask(P, taskId).health, 'corrupt')
      assert.equal(healthy.e.store.getTask(P, healthy.t.taskId).health, 'ok', 'another task is unaffected')
    }
    damaged('flipped-byte', (file) => { const text = fs.readFileSync(file, 'utf8'); fs.writeFileSync(file, text.replace('"kind":"nova', '"kind":"novb').replace('"mode":"nova-simple"', '"mode":"nova-simplx"')) })
    damaged('deleted-middle-line', (file) => { const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); lines.splice(1, 1); fs.writeFileSync(file, lines.join('\n') + '\n') })
    damaged('garbage-mid-file', (file) => { const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); lines.splice(2, 0, 'not json'); fs.writeFileSync(file, lines.join('\n') + '\n') })
    damaged('swapped-records', (file) => { const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); [lines[1], lines[2]] = [lines[2], lines[1]]; fs.writeFileSync(file, lines.join('\n') + '\n') })
    damaged('foreign-task-record', (file, env, taskId) => { const other = startTask(boot('foreign'), 'x'); void other; const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); const rec = JSON.parse(lines[1]); rec.taskId = C.newTaskId(); lines[1] = JSON.stringify(rec); fs.writeFileSync(file, lines.join('\n') + '\n') })
    damaged('zero-filled-tail-with-newline', (file) => { fs.appendFileSync(file, Buffer.alloc(32)); fs.appendFileSync(file, '\n') })
    damaged('forged-valid-hash-illegal-state', (file, env, taskId) => rewriteJournal(env, taskId, (record) => (record.seq === 2 ? { ...record, ordinal: 7 } : record)))
    pass('corruption (flipped byte, deleted/garbage/swapped/foreign records, zero-filled tail, re-hashed illegal history): task refused for every mutation, nothing auto-repaired, other tasks unaffected')
  }
  {
    // external writer appends to a live journal
    const env = boot('external-write')
    const { taskId } = startTask(env, 'ew'); freeze(env, taskId)
    fs.appendFileSync(env.store.journalPath(taskId), '\n')
    const c = ctx(env.store, taskId)
    throwsCode(() => env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', opKey: op() }), 'TASK_UNHEALTHY')
    assert.equal(env.store.getTask(P, taskId).health, 'corrupt')
    pass('an out-of-band append to a live journal is detected before the next write and the task is quarantined')
  }

  // ───────────────────────────── derived index ─────────────────────────────
  {
    const env = boot('index')
    const a = startTask(env, 'ia'); freeze(env, a.taskId)
    const b = startTask(env, 'ib')
    const original = JSON.parse(fs.readFileSync(env.store.indexPath, 'utf8')).tasks
    env.store.close()
    fs.rmSync(env.store.indexPath)
    let again = reopen(env)
    assert.equal(again.store.health().indexStatus, 'absent'); assert.equal(again.store.getTask(P, a.taskId).state, 'candidate_frozen')
    again.store.rebuildIndex(P)
    assert.deepEqual(JSON.parse(fs.readFileSync(again.store.indexPath, 'utf8')).tasks, original, 'a rebuilt index equals the incrementally maintained one')
    again.store.close()
    fs.writeFileSync(again.store.indexPath, '{ nope')
    again = reopen(env)
    assert.equal(again.store.health().indexStatus, 'unreadable'); assert.equal(again.store.list(P).length, 2)
    again.store.recover(P)
    assert.equal(again.store.health().indexStatus, 'ok')
    // A lying index never drives a decision.
    const lie = JSON.parse(fs.readFileSync(again.store.indexPath, 'utf8')); lie.tasks[a.taskId].state = 'complete'; lie.tasks[b.taskId].seq = 1
    fs.writeFileSync(again.store.indexPath, JSON.stringify(lie))
    again.store.close()
    const lied = reopen(env)
    assert.equal(lied.store.getTask(P, a.taskId).state, 'candidate_frozen')
    assert.equal(lied.store.getTask(P, a.taskId).health, 'ok')
    pass('derived index: absent, corrupt or lying index never changes decisions; it is rebuilt deterministically from the journals')
  }
  {
    const env = boot('rollback')
    const { taskId } = startTask(env, 'rb'); freeze(env, taskId)
    const file = env.store.journalPath(taskId)
    const sizeAfterFreeze = journalSize(env, taskId)
    const c = ctx(env.store, taskId)
    env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', opKey: op() })
    env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note2', opKey: op() })
    env.store.close()
    fs.truncateSync(file, sizeAfterFreeze)   // whole acknowledged records vanish
    const again = reopen(env)
    assert.equal(again.store.getTask(P, taskId).health, 'rolled-back')
    const view = again.store.getTask(P, taskId)
    throwsCode(() => again.store.openAttempt(P, { taskId, expectedRevision: view.revision, opKey: op() }), 'TASK_UNHEALTHY')
    assert.equal(again.store.recover(P).rolledBack.length, 1)
    again.store.acknowledgeRollback(P, { taskId, reason: 'restored from backup', opKey: op() })
    assert.equal(again.store.getTask(P, taskId).health, 'ok'); assert.equal(again.store.getTask(P, taskId).integrity[0].kind, 'rollback-acknowledged')
    // rewritten (not shorter) history diverges from the index too
    const env2 = boot('divergence')
    const t2 = startTask(env2, 'dv'); freeze(env2, t2.taskId)
    env2.store.close()
    rewriteJournal(env2, t2.taskId, (record) => (record.seq === 2 ? { ...record, at: '2001-01-01T00:00:00.000Z' } : record))
    assert.equal(reopen(env2).store.getTask(P, t2.taskId).health, 'rolled-back')
    // a deleted journal keeps its identity key retired
    const env3 = boot('journal-missing')
    const t3 = startTask(env3, 'jm')
    env3.store.close()
    fs.rmSync(path.dirname(env3.store.journalPath(t3.taskId)), { recursive: true })
    const gone = reopen(env3)
    assert.ok(gone.store.health().problems.some((p) => p.startsWith('journal-missing:')))
    throwsCode(() => gone.store.createTask(P, createInput(env3, 'jm')), 'IDEMPOTENCY_RETIRED')
    throwsCode(() => gone.store.getTask(P, t3.taskId), 'NOT_FOUND')
    pass('tail loss, rewritten history and a deleted journal are detected against the derived index; acknowledgement is explicit and journaled; a lost identity keeps its key retired')
  }

  // ───────────────────────────── ownership ─────────────────────────────
  {
    const env = boot('ownership')
    const { taskId } = startTask(env, 'own'); freeze(env, taskId)
    const c = ctx(env.store, taskId)
    const req = (extra = {}) => ({ taskId, attemptId: c.attemptId, kind: 'note', opKey: op(), ...extra })
    // no lock at open: read-only
    const readOnly = reopen(env, { fence: { held: () => false, generation: () => null } })
    assert.equal(readOnly.store.getTask(P, taskId).state, 'candidate_frozen')
    for (const call of [() => readOnly.store.recordClaim(P, req()), () => readOnly.store.createTask(P, createInput(env, 'new')), () => readOnly.store.recover(P)]) throwsCode(call, 'NOT_OWNER')
    // lock lost while running
    const lost = reopen(env)
    lost.fence.lose()
    throwsCode(() => lost.store.recordClaim(P, req()), 'NOT_OWNER')
    // a newer host generation supersedes an older writer even if its own fence claims to hold
    const older = reopen(env, { fence: makeFence('gen-old') })
    const newer = reopen(env, { fence: makeFence('gen-new') })
    throwsCode(() => older.store.recordClaim(P, req()), 'STALE_GENERATION', 'older generation refused')
    throwsCode(() => older.store.recordClaim(P, req()), 'STALE_GENERATION', 'and stays refused')
    assert.equal(older.store.health().writable, false)
    newer.store.recordClaim(P, req())
    // the fence's own generation changing after open
    const changing = createTaskStore({ dataRoot: env.dataRoot, fence: { held: () => true, generation: (() => { let n = 0; return () => ((n += 1) === 1 ? 'gen-q' : 'gen-r') })() } })
    changing.open()
    throwsCode(() => changing.recordClaim(P, req()), 'STALE_GENERATION', 'a fence whose generation changed after open')
    // the P2 Controller core adapter: ownershipHeld + generation, nothing new
    const core = { ownershipHeld: true, closed: false, ownership: { state: 'held', generation: 'core-gen-1' } }
    const viaCore = reopen(env, { fence: fenceFromCore(core) })
    viaCore.store.recordClaim(P, req())
    core.ownership = { state: 'held', generation: 'core-gen-2' }
    throwsCode(() => viaCore.store.recordClaim(P, req()), 'STALE_GENERATION', 'core generation changed')
    const core2 = { ownershipHeld: true, closed: false, ownership: { state: 'held', generation: 'core-gen-3' } }
    const viaCore2 = reopen(env, { fence: fenceFromCore(core2) })
    core2.ownershipHeld = false
    throwsCode(() => viaCore2.store.recordClaim(P, req()), 'NOT_OWNER', 'core lost ownership')
    const unenforced = reopen(env, { fence: fenceFromCore({ ownershipHeld: true, closed: false, ownership: { state: 'not-acquired' } }) })
    assert.equal(unenforced.store.health().writable, false, 'a core without a lock generation yields a read-only store')
    // closed store
    newer.store.close()
    throwsCode(() => newer.store.recordClaim(P, req()), 'STORE_CLOSED')
    pass('ownership: no lock => read-only, lost lock => refused, an older host generation is refused (and latched) once a newer one owns the epoch, closed store refuses')
  }
  {
    const env = boot('authz')
    const { taskId } = startTask(env, 'az'); freeze(env, taskId)
    const c = ctx(env.store, taskId)
    const forged = [undefined, null, 'internal', {}, { kind: 'owner' }, { kind: 'local-owner', capabilities: ['tasks:read', 'tasks:write'] }, { kind: 'Internal' }]
    for (const principal of forged) {
      throwsCode(() => env.store.createTask(principal, createInput(env, 'z')), 'UNAUTHORIZED')
      throwsCode(() => env.store.recordClaim(principal, { taskId, attemptId: c.attemptId, kind: 'note', opKey: op() }), 'UNAUTHORIZED')
      throwsCode(() => env.store.recordObservation(principal, { taskId, attemptId: c.attemptId, kind: 'note', opKey: op() }), 'UNAUTHORIZED')
      throwsCode(() => env.store.recordAttestation(principal, { taskId, attestation: attest(c.v), opKey: op() }), 'UNAUTHORIZED')
      throwsCode(() => env.store.transition(principal, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'held', reason: 'x', opKey: op() }), 'UNAUTHORIZED')
      throwsCode(() => env.store.beginEffect(principal, { taskId, kind: 'k', opKey: op() }), 'UNAUTHORIZED')
      throwsCode(() => env.store.recover(principal), 'UNAUTHORIZED')
    }
    const reader = { kind: 'local-owner', capabilities: ['tasks:read'] }
    assert.equal(env.store.getTask(reader, taskId).taskId, taskId)
    throwsCode(() => env.store.getTask({ kind: 'local-owner', capabilities: [] }, taskId), 'UNAUTHORIZED')
    throwsCode(() => env.store.getTask(undefined, taskId), 'UNAUTHORIZED')
    throwsCode(() => env.store.recordClaim(reader, { taskId, attemptId: c.attemptId, kind: 'note', opKey: op() }), 'UNAUTHORIZED', 'tasks:read never writes')
    assert.equal(ctx(env.store, taskId).rev, c.rev, 'unauthorized calls change nothing')
    pass('unauthorized mutation: only the host-constructed internal principal writes; reads need tasks:read; refused calls append nothing')
  }

  // ───────────────────────────── evidence ─────────────────────────────
  {
    const env = boot('evidence')
    const { taskId } = startTask(env, 'ev'); freeze(env, taskId)
    let c = ctx(env.store, taskId)
    const view = c.v
    const candidate = view.attempts[0].candidate
    // claims are recorded and untrusted, whatever they say
    const claim = env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'verification', subjectDigest: candidate.identity.snapshotDigest, candidateId: candidate.candidateId, payload: { verdict: 'pass', note: 'trust me' }, opKey: op() })
    let summary = env.store.evidenceSummary(P, taskId, { attemptId: c.attemptId })
    assert.equal(summary.claims, 1); assert.deepEqual(summary.satisfied, {}); assert.equal(env.store.getTask(P, taskId).evidence[0].trusted, false)
    assert.equal(env.store.getTask(P, taskId).evidence[0].class, 'agent_claim')
    // a claim carrying a "class" or attestation field gains nothing
    const sneaky = env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'verification', class: 'verifier_attestation', trusted: true, attestation: attest(view), opKey: op() })
    const sneakyRecord = env.store.getTask(P, taskId).evidence.find((e) => e.evidenceId === sneaky.evidenceId)
    assert.equal(sneakyRecord.class, 'agent_claim'); assert.equal(sneakyRecord.trusted, false); assert.equal(sneakyRecord.attestation, null)
    // correct digest, no signature authority: unsigned / unknown key / wrong key / revoked key
    const reject = (att, code, label) => throwsCode(() => env.store.recordAttestation(P, { taskId, attestation: att, opKey: op() }), code, label)
    reject({ binding: attest(view).binding, signature: Buffer.alloc(64).toString('base64') }, 'ATTESTATION_FORGED', 'zero signature over a correct digest')
    reject({ binding: attest(view).binding }, 'ATTESTATION_INVALID', 'no signature')
    reject(attest(view, { overrides: { keyId: 'unknown-key' } }), 'ATTESTATION_UNTRUSTED', 'unknown key')
    reject(attest(view, { privateKey: otherKeypair.privateKey }), 'ATTESTATION_FORGED', 'signed by a key that is not the registered one')
    reject(attest(view, { overrides: { keyId: 'key-revoked' }, privateKey: otherKeypair.privateKey }), 'ATTESTATION_UNTRUSTED', 'revoked key')
    reject(attest(view, { overrides: { verifierId: 'someone-else' } }), 'ATTESTATION_UNTRUSTED', 'key registered to a different verifier')
    reject(attest(view, { overrides: { kind: 'deploy' } }), 'ATTESTATION_UNTRUSTED', 'key not scoped to the kind')
    const tampered = attest(view); tampered.binding.verdict = 'pass'; tampered.binding.nonce = crypto.randomBytes(16).toString('hex')
    reject(tampered, 'ATTESTATION_FORGED', 'binding edited after signing')
    // bindings: task, workspace, attempt, candidate, operation, subject
    const wrong = (overrides, code, label) => reject(attest(view, { overrides }), code, label)
    wrong({ taskId: C.newTaskId() }, 'BINDING_MISMATCH', 'other task')
    wrong({ taskInstanceId: C.newTaskInstanceId() }, 'BINDING_MISMATCH', 'other task instance')
    wrong({ workspaceId: 'ws-other' }, 'BINDING_MISMATCH', 'other workspace')
    wrong({ attemptId: C.newAttemptId() }, 'UNKNOWN_ATTEMPT', 'other attempt')
    wrong({ candidateId: 'cand_' + 'f'.repeat(64) }, 'CANDIDATE_MISMATCH', 'other candidate')
    wrong({ subjectDigest: 'f'.repeat(64) }, 'CANDIDATE_MISMATCH', 'subject is not the candidate snapshot')
    wrong({ operationId: C.newOperationId() }, 'OPERATION_MISMATCH', 'unknown operation')
    wrong({ verdict: 'maybe' }, 'ATTESTATION_INVALID', 'verdict')
    wrong({ nonce: 'short' }, 'ATTESTATION_INVALID', 'nonce')
    assert.equal(env.store.getTask(P, taskId).evidence.filter((e) => e.trusted).length, 0, 'nothing forged was recorded')
    // a genuine attestation
    const genuine = attest(view)
    const receipt = env.store.recordAttestation(P, { taskId, attestation: genuine, opKey: op() })
    const dup = env.store.recordAttestation(P, { taskId, attestation: genuine, opKey: op() })
    assert.equal(dup.replayed, true); assert.equal(dup.evidenceId, receipt.evidenceId, 'a duplicate delivery of the same statement is idempotent')
    reject({ binding: { ...genuine.binding, verdict: 'fail' }, signature: crypto.sign(null, C.attestationSigningInput({ ...genuine.binding, verdict: 'fail' }), keypair.privateKey).toString('base64') }, 'ATTESTATION_NONCE_REUSE', 'same nonce, different statement')
    summary = env.store.evidenceSummary(P, taskId, { attemptId: c.attemptId })
    assert.deepEqual(summary.satisfied, { verification: 'pass' }); assert.equal(summary.attestations.length, 1)
    // observation: controller only, bound to the candidate
    throwsCode(() => env.store.recordObservation(P, { taskId, attemptId: c.attemptId, kind: 'run', candidateId: 'cand_' + 'f'.repeat(64), opKey: op() }), 'CANDIDATE_MISMATCH')
    const obs = env.store.recordObservation(P, { taskId, attemptId: c.attemptId, kind: 'workspace-digest', candidateId: candidate.candidateId, subjectDigest: candidate.identity.snapshotDigest, verdict: 'pass', opKey: op() })
    assert.equal(env.store.getTask(P, taskId).evidence.find((e) => e.evidenceId === obs.evidenceId).class, 'controller_observation')
    throwsCode(() => env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'x'.repeat(65), opKey: op() }), 'EVIDENCE_INVALID')
    throwsCode(() => env.store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'big', payload: { blob: 'x'.repeat(40000) }, opKey: op() }), 'EVIDENCE_INVALID')
    pass('evidence: claims are untrusted; a digest without a registered-key signature proves nothing; forged, unknown, revoked, mis-scoped and edited attestations are refused; every binding (task, instance, workspace, attempt, candidate, subject, operation) is checked')
  }
  {
    // Replay of a genuine attestation against another attempt / task / workspace.
    const env = boot('evidence-replay')
    const a = startTask(env, 'ra'); freeze(env, a.taskId)
    const att = attest(ctx(env.store, a.taskId).v)
    const first = ctx(env.store, a.taskId)
    env.store.recordAttestation(P, { taskId: a.taskId, attestation: att, opKey: op() })
    // repair: new attempt, same workspace
    let c = ctx(env.store, a.taskId)
    env.store.transition(P, { taskId: a.taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'verifying', opKey: op() })
    c = ctx(env.store, a.taskId)
    env.store.transition(P, { taskId: a.taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'repair_pending', reason: 'fix', opKey: op() })
    env.store.openAttempt(P, { taskId: a.taskId, expectedRevision: ctx(env.store, a.taskId).rev, opKey: op() })
    freeze(env, a.taskId, manifest())   // identical content, new attempt => different candidate
    const second = ctx(env.store, a.taskId)
    assert.notEqual(second.v.attempts[1].candidate.candidateId, first.v.attempts[0].candidate.candidateId, 'same bytes, new attempt: a new candidate identity')
    throwsCode(() => env.store.recordAttestation(P, { taskId: a.taskId, attestation: att, opKey: op() }), 'STALE_ATTEMPT', 'the old attempt\'s attestation is not valid once that attempt is closed')
    const b = startTask(env, 'rb2'); freeze(env, b.taskId)
    throwsCode(() => env.store.recordAttestation(P, { taskId: b.taskId, attestation: att, opKey: op() }), 'BINDING_MISMATCH', 'attestation replayed against another task')
    assert.equal(env.store.getTask(P, a.taskId).evidence.filter((e) => e.attemptId === second.attemptId).length, 0, 'nothing was admitted for the new attempt')
    pass('a genuine attestation cannot be replayed against a later attempt, an identical-content candidate of another attempt, or another task')
  }
  {
    // Evidence never advances the lifecycle by itself.
    const env = boot('no-completion')
    const { taskId } = startTask(env, 'nc'); freeze(env, taskId)
    let c = ctx(env.store, taskId)
    env.store.transition(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, to: 'verifying', opKey: op() })
    c = ctx(env.store, taskId)
    for (const kind of ['verification', 'review']) env.store.recordAttestation(P, { taskId, attestation: attest(c.v, { overrides: { kind } }), opKey: op() })
    env.store.recordObservation(P, { taskId, attemptId: c.attemptId, kind: 'scope-check', candidateId: c.v.attempts[0].candidate.candidateId, verdict: 'pass', opKey: op() })
    const after = ctx(env.store, taskId)
    assert.equal(after.v.state, 'verifying', 'all-pass evidence leaves the state exactly where it was')
    assert.deepEqual(env.store.evidenceSummary(P, taskId, { attemptId: c.attemptId }).satisfied, { verification: 'pass', review: 'pass' })
    for (const to of ['ready_to_complete', 'complete', 'reviewing_or_exempt']) {
      if (to === 'reviewing_or_exempt') continue
      throwsCode(() => env.store.transition(P, { taskId, expectedRevision: after.rev, attemptId: after.attemptId, expectedAttemptRevision: after.arev, to, opKey: op() }), 'RESERVED_FOR_N03')
    }
    assert.equal(Object.keys(env.store).some((name) => /complete|verified|markVerified/i.test(name)), false, 'the store exposes no completion or verification entry point')
    pass('evidence never marks a task verified or completed: complete evidence leaves state unchanged, reserved transitions are refused, and no such entry point exists')
  }

  console.log('NexusNovaJournal: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => {
  console.error('FAIL:', error && error.stack ? error.stack : error)
  process.exitCode = 1
})

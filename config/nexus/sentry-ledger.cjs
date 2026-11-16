'use strict'

/**
 * nexus/sentry-ledger — the Controller-owned, durable FEATURE VERIFICATION LEDGER.
 *
 * A feature spans several Nova tasks (A1, A2, …), and a task journal is per task; the cross-task facts a Sentry integration needs —
 * which candidate is the accepted feature baseline, which Sentry revision holds which candidate, what is in flight, which findings are
 * outstanding, whether the final Full-depth QA is still required — therefore live here, in one append-only, hash-chained journal per
 * feature (`<data>/nexus/nova/sentry/features/<ft_…>/ledger.jsonl`). It reuses the N01 discipline and the N01 ownership fence:
 *   - one JSON record per line `{v,seq,prev,type,featureId,gen,at,…,hash}`; hash = sha256(canonical record without `hash`); every
 *     mutation is acknowledged only after the line is written and fsynced; a torn tail is `torn-tail` (valid prefix readable, writes
 *     refused until `recover()`); any other damage is `corrupt` and refuses every mutation; a mutation under an operation key replays
 *     idempotently;
 *   - writable only while the host holds the installation lock under the generation it opened under and `epoch.json` still names it;
 *   - the REDUCER enforces the rules, on every append AND every replay, so a hand-edited ledger that breaks them is `corrupt`, never
 *     believed: effects are intended before they are dispatched; an outcome is `succeeded|failed|uncertain` and an uncertain effect
 *     blocks every further effect until resolved from evidence; a project update never overlaps a non-terminal run; one holder owns the
 *     project lease; a run is registered only for a succeeded run-start; a candidate is accepted only after its verification concluded
 *     with a usable disposition; the feature is completed only by a trusted authority from accepted tasks; the final QA is planned only
 *     after that completion.
 * It is not Sentry's database (never read) and not the task authority (N01 still owns every task); it records what Nexus decided,
 * issued and observed, and it is the memory the verifier recovers from after a crash.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const SCHEMA = 'nexus.sentry-ledger/1'
const FEATURE_ID = /^ft_[0-9a-f]{12,40}$/
const TASK_ID = require('./contracts.cjs').ID_PATTERNS.task
const OP_KEY = /^[A-Za-z0-9._:-]{1,128}$/
const SHA = /^[0-9a-f]{64}$/
const EFFECT_KINDS = Object.freeze(['project-add', 'project-update', 'run-start', 'run-cancel'])
const TERMINAL = Object.freeze(['completed', 'partial', 'failed', 'cancelled'])
const DISPOSITIONS = Object.freeze(['not-required', 'evidence-accepted', 'evidence-rejected', 'evidence-unavailable', 'unavailable', 'held', 'abandoned'])
const ACCEPTABLE = Object.freeze(['not-required', 'evidence-accepted'])
const TRUSTED_AUTHORITY = Object.freeze(['operator', 'controller'])

class LedgerError extends Error { constructor(code, message, details) { super(message); this.name = 'LedgerError'; this.code = code; if (details) this.details = details } }
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))
const recordHash = (r) => { const { hash, ...rest } = r; return sha256(canonical(rest)) }
const newFeatureId = () => 'ft_' + crypto.randomBytes(12).toString('hex')

function fsyncDir(dir) { if (process.platform === 'win32') return; const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }

function blank(featureId) {
  return { featureId, seq: 0, headHash: null, created: null, tasks: {}, taskOrder: [], attempts: {}, accepted: [], revisions: {}, currentRevisionId: null, projectId: null, runs: {}, effects: {}, lease: null, findings: {}, completed: null, finalAttempts: 0, opKeys: {}, holds: [] }
}
const bad = (m) => { throw new LedgerError('ILLEGAL_RECORD', m) }
const need = (cond, m) => { if (!cond) bad(m) }
const unresolved = (s) => Object.values(s.effects).filter((e) => e.state === 'intended' || e.state === 'uncertain')

/** The reducer: applies one record to the reduced feature state, enforcing the ledger's rules. Throws ILLEGAL_RECORD. */
function reduce(s, r) {
  switch (r.type) {
    case 'feature_created':
      need(s.seq === 0 && !s.created, 'feature already created')
      s.created = { seq: r.seq, by: r.by }
      break
    case 'task_registered':
      need(s.created, 'no feature'); need(TASK_ID.test(r.taskId), 'bad task id'); need(!s.tasks[r.taskId], 'task already registered')
      s.tasks[r.taskId] = { order: s.taskOrder.length, registeredSeq: r.seq }; s.taskOrder.push(r.taskId)
      break
    case 'lease_acquired':
      need(typeof r.holder === 'string' && r.holder, 'lease needs a holder'); need(!s.lease || s.lease.holder === r.holder, 'the project lease is held by another holder')
      s.lease = { holder: r.holder, gen: r.gen, seq: r.seq, purpose: String(r.purpose || '') }
      break
    case 'lease_released':
      need(s.lease && s.lease.holder === r.holder, 'the lease is not held by this holder'); need(unresolved(s).length === 0, 'the lease cannot be released with an unresolved effect')
      s.lease = null
      break
    case 'lease_taken_over':
      need(s.lease && s.lease.gen !== r.gen, 'only a lease of a previous host generation can be taken over'); need(unresolved(s).length === 0, 'a lease with an unresolved effect cannot be taken over: reconcile first')
      s.lease = { holder: r.holder, gen: r.gen, seq: r.seq, purpose: 'takeover' }
      break
    case 'plan_recorded': {
      need(s.created, 'no feature'); const key = r.attemptKey
      need(typeof key === 'string' && OP_KEY.test(key.replace(/\//g, ':')), 'bad attempt key'); need(!s.attempts[key], 'attempt already planned')
      need(['standalone', 'feature-first', 'feature-subsequent', 'feature-final'].includes(r.positionKind), 'bad position')
      need(['deterministic-only', 'full-fast', 'targeted-fast', 'full-full'].includes(r.profile), 'bad profile')
      if (r.positionKind !== 'feature-final') need(s.tasks[r.taskId], 'task is not registered in this feature')
      if (r.positionKind === 'feature-final') { need(s.completed, 'the final QA needs the feature to be completed first'); need(r.profile === 'full-full', 'the final QA profile is full-full') } else need(r.profile !== 'full-full', 'only the final QA uses full-full')
      if (r.positionKind === 'feature-subsequent') need(s.accepted.length > 0, 'a subsequent task needs an accepted baseline')
      if (r.positionKind === 'feature-first') need(s.accepted.filter((a) => a.sentry).length === 0, 'the first Sentry task of a feature has no accepted Sentry baseline')
      if (r.positionKind === 'feature-final') s.finalAttempts += 1
      s.attempts[key] = { key, taskId: r.taskId || null, attemptId: r.attemptId, candidate: r.candidate, expectedHash: r.expectedHash || null, positionKind: r.positionKind, profile: r.profile, policyVersion: r.policyVersion, policyDigest: r.policyDigest, baseline: r.baseline || null, plan: r.plan, planSeq: r.seq, revisionId: null, runs: [], evidence: null, conclusion: null, accepted: false }
      break
    }
    case 'effect_intent': {
      need(EFFECT_KINDS.includes(r.kind), 'bad effect kind'); need(OP_KEY.test(r.opKey), 'bad op key'); need(!s.effects[r.opKey], 'effect already intended')
      need(s.lease && s.lease.holder === r.holder, 'an effect needs the project lease'); need(s.attempts[r.attemptKey], 'unknown attempt')
      const open = unresolved(s)
      if (r.kind !== 'run-cancel') need(open.length === 0, 'an unresolved effect blocks every further effect: ' + (open[0] && open[0].kind))
      else need(!open.some((e) => e.kind === 'run-cancel') && !open.some((e) => e.state === 'uncertain'), 'an unresolved effect blocks cancellation')
      if (r.kind === 'project-add' || r.kind === 'project-update') need(!Object.values(s.runs).some((x) => !TERMINAL.includes(x.status)), 'a project update never overlaps an active Sentry run')
      if (r.kind === 'project-update') need(s.projectId, 'there is no Sentry project to update')
      if (r.kind === 'project-add') need(!s.projectId, 'the feature already has a Sentry project')
      s.effects[r.opKey] = { opKey: r.opKey, kind: r.kind, attemptKey: r.attemptKey, state: 'intended', intentSeq: r.seq, params: r.params || {}, pre: r.pre || {}, nonce: r.nonce || null, gen: r.gen }
      break
    }
    case 'effect_outcome': {
      const e = s.effects[r.opKey]; need(e, 'unknown effect'); need(e.state === 'intended', 'the effect is not awaiting an outcome'); need(['succeeded', 'failed', 'uncertain'].includes(r.outcome), 'bad outcome')
      e.state = r.outcome; e.outcomeSeq = r.seq; e.result = r.result || {}; e.reason = r.reason || null
      break
    }
    case 'effect_resolved': {
      const e = s.effects[r.opKey]; need(e, 'unknown effect'); need(e.state === 'uncertain', 'only an uncertain effect is resolved'); need(['succeeded', 'failed'].includes(r.resolution), 'bad resolution')
      need(r.by && ['reconciliation', 'operator'].includes(r.by.kind), 'a resolution needs its basis'); if (r.by.kind === 'operator') need(typeof r.by.operatorId === 'string' && r.by.operatorId, 'an operator resolution names the operator')
      e.state = r.resolution; e.resolved = { by: r.by, observed: r.observed || {}, seq: r.seq }
      break
    }
    case 'project_bound':
      need(!s.projectId || s.projectId === r.projectId, 'the feature is bound to another Sentry project'); s.projectId = r.projectId
      break
    case 'revision_bound': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(/^rev_[0-9A-HJKMNP-TV-Z]{26}$/.test(r.revisionId), 'bad revision id'); need(SHA.test(r.contentHash), 'bad content hash')
      need(!s.revisions[r.revisionId], 'revision already bound'); need(r.projectId === s.projectId, 'revision of another project')
      const matches = r.hashMatches !== false && (!r.expectedHash || r.expectedHash === r.contentHash)
      need(matches || r.hashMatches === false, 'hashMatches must be recorded as false when the hashes differ')
      s.revisions[r.revisionId] = { revisionId: r.revisionId, projectId: r.projectId, contentHash: r.contentHash, expectedHash: r.expectedHash || null, hashMatches: matches, candidate: a.candidate, attemptKey: a.key, source: r.source, seq: r.seq }
      // Sentry's current revision is what it is; the attempt is bound to it only when the hash is the candidate's
      if (matches) a.revisionId = r.revisionId
      s.currentRevisionId = r.revisionId
      break
    }
    case 'revision_reused': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(s.revisions[r.revisionId] && s.revisions[r.revisionId].hashMatches !== false, 'unknown or hash-mismatched revision'); need(s.currentRevisionId === r.revisionId, 'only the revision Sentry currently holds can be reused')
      a.revisionId = r.revisionId
      break
    }
    case 'run_registered': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); const e = s.effects[r.opKey]
      need(e && e.kind === 'run-start' && e.attemptKey === a.key && (e.state === 'succeeded'), 'a run is registered only for a succeeded run-start of this attempt')
      need(a.revisionId === r.revisionId, 'the run names another revision than the attempt'); need(!s.runs[r.runId], 'run already registered')
      s.runs[r.runId] = { runId: r.runId, attemptKey: a.key, revisionId: r.revisionId, mode: r.mode, depth: r.depth, nonce: e.nonce, status: r.status || 'agents_running', seq: r.seq, opKey: r.opKey }; a.runs.push(r.runId)
      break
    }
    case 'run_observed': {
      const x = s.runs[r.runId]; need(x, 'unknown run'); need(!TERMINAL.includes(x.status), 'a terminal run does not change'); x.status = r.status; x.observedSeq = r.seq
      break
    }
    case 'evidence_ingested': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); const x = s.runs[r.runId]; need(x && x.attemptKey === a.key, 'unknown run for this attempt'); need(TERMINAL.includes(x.status), 'evidence needs a terminal run')
      a.evidence = { runId: r.runId, outcome: r.outcome, accepted: r.accepted === true, evidenceClass: r.evidenceClass, digest: r.digest, rawBytes: r.rawBytes, facts: r.facts, agents: r.agents, reasons: r.reasons, seq: r.seq }
      for (const f of r.findings || []) s.findings[r.runId + ':' + f.findingId] = { ...f, runId: r.runId, attemptKey: a.key, revisionId: x.revisionId, state: 'outstanding' }
      break
    }
    case 'verification_concluded': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(!a.conclusion, 'the verification already concluded'); need(DISPOSITIONS.includes(r.disposition), 'bad disposition')
      if (r.disposition === 'evidence-accepted') need(a.evidence && a.evidence.accepted === true, 'accepted disposition needs accepted evidence')
      if (r.disposition === 'not-required') need(a.profile === 'deterministic-only', 'only the deterministic profile is not-required')
      if (a.profile !== 'deterministic-only' && r.disposition === 'evidence-rejected') need(a.evidence && a.evidence.accepted !== true, 'rejected disposition needs rejected evidence')
      a.conclusion = { disposition: r.disposition, reason: r.reason || null, seq: r.seq }
      break
    }
    case 'candidate_accepted': {
      const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(a.positionKind !== 'feature-final', 'the final QA does not accept a candidate'); need(a.conclusion && ACCEPTABLE.includes(a.conclusion.disposition), 'a candidate is accepted only after a usable verification'); need(!a.accepted, 'already accepted')
      need(r.n03 && r.n03.outcome === 'passed', 'acceptance needs the N03 verdict')
      a.accepted = true
      s.accepted.push({ taskId: a.taskId, attemptKey: a.key, attemptId: a.attemptId, candidate: a.candidate, expectedHash: a.expectedHash, sentry: a.profile !== 'deterministic-only', revisionId: a.revisionId, profile: a.profile, evidenceClass: a.evidence ? a.evidence.evidenceClass : null, acceptedSeq: r.seq, n03: r.n03 })
      break
    }
    case 'candidate_rejected': { const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); need(!a.accepted, 'an accepted candidate is not rejected'); a.rejected = { reason: String(r.reason || ''), seq: r.seq }; break }
    case 'hold_marked': { const a = s.attempts[r.attemptKey]; need(a, 'unknown attempt'); s.holds.push({ attemptKey: a.key, reason: String(r.reason || ''), seq: r.seq }); break }
    case 'feature_completed': {
      need(!s.completed, 'the feature is already completed'); need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'the feature is completed only by a trusted authority, never by a claim')
      if (r.authority.kind === 'operator') need(typeof r.authority.operatorId === 'string' && r.authority.operatorId, 'an operator completion names the operator')
      need(s.taskOrder.length > 0, 'a feature without tasks cannot be completed')
      for (const t of s.taskOrder) need(s.accepted.some((x) => x.taskId === t), 'task ' + t + ' has no accepted candidate')
      need(Array.isArray(r.taskStates) && r.taskStates.length === s.taskOrder.length && r.taskStates.every((x) => ['ready_to_complete', 'complete'].includes(x.state)), 'every task must be authoritatively ready or complete in its own journal')
      s.completed = { seq: r.seq, authority: r.authority, taskStates: r.taskStates, headCandidate: s.accepted[s.accepted.length - 1].candidate }
      break
    }
    default: bad('unknown record type ' + r.type)
  }
  s.seq = r.seq; s.headHash = r.hash
  return s
}

function replayText(featureId, text) {
  const state = blank(featureId)
  if (text === '') return { state, health: 'ok', validBytes: 0 }
  const lines = text.split('\n'); const endsClean = text.endsWith('\n'); if (endsClean) lines.pop()
  let valid = 0; let prev = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]; const last = i === lines.length - 1
    let r
    try { r = JSON.parse(line) } catch { if (last && !endsClean) return { state, health: 'torn-tail', validBytes: valid }; return { state, health: 'corrupt', reason: 'record ' + (i + 1) + ' is not JSON', validBytes: valid } }
    if (!r || r.v !== 1 || r.featureId !== featureId || r.seq !== i + 1 || r.prev !== prev || r.hash !== recordHash(r)) return { state, health: 'corrupt', reason: 'record ' + (i + 1) + ' breaks the hash chain', validBytes: valid }
    try { reduce(state, r) } catch (error) { return { state, health: 'corrupt', reason: 'record ' + (i + 1) + ': ' + error.message, validBytes: valid } }
    prev = r.hash; valid += Buffer.byteLength(line, 'utf8') + 1
    if (r.opKey) state.opKeys[r.opKey] = { fp: r.fp, receipt: { seq: r.seq, hash: r.hash, type: r.type } }
  }
  if (!endsClean) return { state, health: 'torn-tail', validBytes: valid }
  return { state, health: 'ok', validBytes: valid }
}

/** @param {{root:string, fence:{held:Function,generation:Function}, epochPath:string, faultPoint?:Function, now?:Function}} options */
function createLedger(options) {
  const root = path.join(options.root, 'features'); const fence = options.fence; const faultPoint = options.faultPoint || (() => {}); const now = options.now || (() => new Date().toISOString())
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  let ownGeneration = null; let closed = false
  const cache = new Map()
  const fileOf = (id) => { if (!FEATURE_ID.test(id)) throw new LedgerError('USAGE', 'invalid feature id'); return path.join(root, id, 'ledger.jsonl') }
  const readEpoch = () => { try { return JSON.parse(fs.readFileSync(options.epochPath, 'utf8')) } catch { return null } }

  function open() { if (!fence.held()) throw new LedgerError('NOT_OWNER', 'the host does not hold the installation lock'); ownGeneration = fence.generation(); if (ownGeneration === null) throw new LedgerError('NOT_OWNER', 'no host generation'); return { generation: ownGeneration } }
  function assertWritable() {
    if (closed) throw new LedgerError('STORE_CLOSED', 'the ledger is closed')
    if (ownGeneration === null) throw new LedgerError('NOT_OWNER', 'the ledger was not opened')
    if (!fence.held()) throw new LedgerError('NOT_OWNER', 'the host no longer holds the installation lock')
    if (fence.generation() !== ownGeneration) throw new LedgerError('STALE_GENERATION', 'the host generation changed')
    const epoch = readEpoch(); if (!epoch || epoch.generation !== ownGeneration) throw new LedgerError('STALE_GENERATION', 'the writer epoch names another generation')
  }
  function load(id) {
    const file = fileOf(id)
    let st = null; try { st = fs.statSync(file) } catch { /* absent */ }
    if (!st) { cache.delete(id); return { state: blank(id), health: 'ok', exists: false, validBytes: 0 } }
    const c = cache.get(id)
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.value
    const value = { ...replayText(id, fs.readFileSync(file, 'utf8')), exists: true }
    cache.set(id, { size: st.size, mtimeMs: st.mtimeMs, value })
    return value
  }
  function commit(id, type, body, { opKey, fp } = {}) {
    assertWritable()
    const loaded = load(id)
    if (loaded.health !== 'ok') throw new LedgerError(loaded.health === 'torn-tail' ? 'TORN_TAIL' : 'CORRUPT', 'the ledger is ' + loaded.health + (loaded.reason ? ': ' + loaded.reason : ''))
    const state = structuredClone(loaded.state)
    const record = { v: 1, seq: state.seq + 1, prev: state.headHash, type, featureId: id, gen: ownGeneration, at: now(), ...body, ...(opKey ? { opKey, fp } : {}) }
    record.hash = recordHash(record)
    try { reduce(state, record) } catch (error) { if (error instanceof LedgerError && error.code === 'ILLEGAL_RECORD') throw new LedgerError('RULE_VIOLATION', error.message); throw error }
    const file = fileOf(id); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const fd = fs.openSync(file, 'a', 0o600)
    try { fs.writeSync(fd, JSON.stringify(record) + '\n'); faultPoint('ledger:before-fsync'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    if (state.seq === 1) fsyncDir(path.dirname(file))
    faultPoint('ledger:after-write')
    if (opKey) state.opKeys[opKey] = { fp, receipt: { seq: record.seq, hash: record.hash, type } }
    const st = fs.statSync(file); cache.set(id, { size: st.size, mtimeMs: st.mtimeMs, value: { state, health: 'ok', exists: true, validBytes: st.size } })
    return { seq: record.seq, hash: record.hash, type }
  }
  /** Idempotent append under an operation key: an identical retry returns the original receipt, a different payload is a conflict. */
  function append(id, type, body, opKey) {
    if (opKey !== undefined && !OP_KEY.test(opKey)) throw new LedgerError('USAGE', 'invalid operation key')
    const fp = opKey ? sha256(canonical({ type, body })) : undefined
    if (opKey) { const prior = load(id).state.opKeys[opKey]; if (prior) { if (prior.fp !== fp) throw new LedgerError('IDEMPOTENCY_CONFLICT', 'the operation key was used for a different request'); return { ...prior.receipt, replayed: true } } }
    return commit(id, type, body, { opKey, fp })
  }
  function view(id) {
    const l = load(id)
    const s = l.state
    const head = s.accepted.length ? s.accepted[s.accepted.length - 1] : null
    const sentryBaseline = [...s.accepted].reverse().find((a) => a.sentry) || null
    const outstanding = Object.values(s.findings).filter((f) => f.state === 'outstanding')
    const finalDone = Object.values(s.attempts).some((a) => a.positionKind === 'feature-final' && a.conclusion && a.conclusion.disposition === 'evidence-accepted')
    return structuredClone({ featureId: id, exists: l.exists, health: l.health, reason: l.reason || null, seq: s.seq, headHash: s.headHash, projectId: s.projectId, currentRevisionId: s.currentRevisionId, tasks: s.taskOrder.map((t) => ({ taskId: t, ...s.tasks[t], accepted: s.accepted.some((a) => a.taskId === t) })), attempts: s.attempts, accepted: s.accepted, baseline: head, sentryBaseline, revisions: s.revisions, runs: s.runs, effects: s.effects, unresolvedEffects: unresolved(s), lease: s.lease, findings: s.findings, outstandingFindings: outstanding, completed: s.completed, finalRequired: Boolean(s.completed) && !finalDone, finalDone, holds: s.holds })
  }
  function recover(id) {
    assertWritable(); const l = load(id)
    if (l.health === 'ok') return { recovered: false, health: 'ok' }
    if (l.health !== 'torn-tail') throw new LedgerError('CORRUPT', 'a corrupt ledger is never repaired')
    const file = fileOf(id); fs.truncateSync(file, l.validBytes); const fd = fs.openSync(file, 'r+'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    cache.delete(id)
    return { recovered: true, truncatedTo: l.validBytes }
  }
  const listFeatures = () => { try { return fs.readdirSync(root).filter((d) => FEATURE_ID.test(d)).sort() } catch { return [] } }
  /** Which feature a Sentry project is bound to (a project is never shared between features). */
  function projectOwner(projectId) { for (const id of listFeatures()) { const v = load(id); if (v.state.projectId === projectId) return id } return null }

  return Object.freeze({ root, open, close() { closed = true }, append, view, recover, listFeatures, projectOwner, fileOf, health: (id) => load(id).health, generation: () => ownGeneration })
}

module.exports = { createLedger, replayText, reduce, blank, newFeatureId, LedgerError, SCHEMA, FEATURE_ID, TASK_ID, EFFECT_KINDS, DISPOSITIONS, ACCEPTABLE, TERMINAL }

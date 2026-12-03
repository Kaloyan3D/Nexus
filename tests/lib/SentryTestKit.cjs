'use strict'

/** Shared fixtures for the Nexus ↔ Sentry tests: candidate manifests, a fenced ledger, the fake `sentry` executable, a journal stub. */

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const NX = path.resolve(__dirname, '..', '..', 'config', 'nexus')
const Ledger = require(path.join(NX, 'sentry-ledger.cjs'))
const Verifier = require(path.join(NX, 'sentry-verifier.cjs'))
const SentryCli = require(path.join(NX, 'sentry-cli.cjs'))
const Fake = require('./FakeSentryCli.cjs')

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const byteCompare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))
let counter = 0
const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), 'nx-sentry-' + label + '-'))
const taskId = () => 'nv_' + crypto.randomBytes(16).toString('hex')
const attemptId = () => 'na_' + crypto.randomBytes(16).toString('hex')

/** A candidate source: an in-memory content-addressed store of snapshots. `candidate(files)` registers one and returns its identity. */
function createCandidateStore() {
  const snapshots = new Map(); const blobs = new Map()
  const faults = { unreadable: new Set() }
  function candidate(files, { links = {}, exec = [] } = {}) {
    const entries = []
    for (const [p, content] of Object.entries(files)) { const buf = Buffer.from(content); const blob = sha256(buf); blobs.set(blob, buf); entries.push({ path: p, deleted: false, blob, mode: exec.includes(p) ? '100755' : '100644', target: undefined }) }
    for (const [p, target] of Object.entries(links)) { const blob = sha256(Buffer.from(target)); blobs.set(blob, Buffer.from(target)); entries.push({ path: p, deleted: false, blob, mode: '120000', target }) }
    entries.sort((a, b) => byteCompare(a.path, b.path))
    const manifest = { schema: 'nexus.snapshot-manifest/1', base: { kind: 'empty', digest: null }, entries: entries.map((e) => (e.target === undefined ? { path: e.path, deleted: e.deleted, blob: e.blob, mode: e.mode } : e)) }
    const snapshotDigest = sha256(JSON.stringify(manifest))
    snapshots.set(snapshotDigest, manifest)
    return { candidateId: 'cand_' + sha256('c' + snapshotDigest), snapshotDigest, manifestDigest: sha256('m' + snapshotDigest) }
  }
  return {
    candidate, faults,
    open(c) {
      if (faults.unreadable.has(c.snapshotDigest)) throw new Error('snapshot corrupt')
      const manifest = snapshots.get(c.snapshotDigest)
      if (!manifest) throw new Error('unknown snapshot')
      return {
        manifest, sizeOf: (blob) => blobs.get(blob).length, readBlob: (blob) => blobs.get(blob),
        materialize(dest) {
          for (const e of manifest.entries) {
            const full = path.join(dest, e.path); fs.mkdirSync(path.dirname(full), { recursive: true })
            if (e.mode === '120000') fs.symlinkSync(e.target, full); else fs.writeFileSync(full, blobs.get(e.blob), { mode: e.mode === '100755' ? 0o755 : 0o644 })
          }
          fs.mkdirSync(dest, { recursive: true })
        },
      }
    },
  }
}

/** A journal facade stub: records effects and observations like the N01 task journal would, and holds the task on an uncertain effect. */
function createJournalStub() {
  const log = { effects: [], observations: [], held: new Set() }
  const states = new Map()
  const ADMIT = ['executing', 'candidate_frozen', 'verifying', 'reviewing_or_exempt']
  const stateOf = (id) => (states.has(id) ? states.get(id) : 'reviewing_or_exempt')
  let n = 0
  return {
    log, states,
    beginEffect(i) {
      if (!ADMIT.includes(stateOf(i.taskId))) throw new Error('state ' + stateOf(i.taskId) + ' admits no external effect')
      const opId = 'nop_' + (++n); log.effects.push({ ...i, opId, state: 'intended', preState: stateOf(i.taskId) }); return { opId }
    },
    settleEffect(i) { const e = log.effects.find((x) => x.opId === i.opId); e.state = i.outcome; e.result = i.result; if (i.outcome === 'uncertain') { log.held.add(i.taskId); states.set(i.taskId, 'held') } },
    observe(i) { log.observations.push(i) },
    taskState: stateOf,
    /** N01 recovery: an intent without an outcome becomes an uncertain, held effect and the task is held. */
    recoverAfterCrash() { for (const e of log.effects) if (e.state === 'intended') { e.state = 'uncertain'; log.held.add(e.taskId); states.set(e.taskId, 'held') } },
    /** The authenticated operator resolved every held effect and released the task back to the state it was held from. */
    releaseAll() { for (const id of [...log.held]) { for (const e of log.effects) if (e.taskId === id && e.state === 'uncertain') e.state = 'resolved'; states.set(id, 'reviewing_or_exempt'); log.held.delete(id) } },
  }
}

function createKit(options = {}) {
  const dir = tmp(options.label || 'kit')
  const epochPath = path.join(dir, 'epoch.json')
  let generation = options.generation || 'gen-1'
  let held = true
  let crashed = false
  const writeEpoch = () => fs.writeFileSync(epochPath, JSON.stringify({ v: 1, generation }))
  writeEpoch()
  const fence = { held: () => held && !crashed, generation: () => generation }
  const store = createCandidateStore()
  const fake = Fake.install(path.join(dir, 'fake'), options.fake || {})
  const journal = options.noJournal ? null : createJournalStub()
  const importRoot = path.join(dir, 'import')
  function openLedger() { const l = Ledger.createLedger({ root: path.join(dir, 'sentry'), fence, epochPath, faultPoint: (p) => kit.fault(p) }); l.open(); return l }
  let ledger = openLedger()
  function makeCli(o = {}) { return SentryCli.createSentryCli({ executable: fake.executable, baseEnv: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, ...o }) }
  function makeVerifier(o = {}) {
    return Verifier.createSentryVerifier({
      cli: o.cli || makeCli(), ledger: o.ledger || ledger, candidates: store, importRoot, journal,
      runtimeProbe: o.noProbe ? null : (o.runtimeProbe || (async () => ({ includeAllImport: 'unset' }))),
      allowFakeEvidence: o.allowFakeEvidence !== false, agents: o.agents || ['opencode'],
      timing: { pollMs: 1, monitorDeadlineMs: 5, settleMs: 1, settleAttempts: 2, readRetries: 2, cancelWaitMs: 20, maxStatusErrors: 3, runTimeoutMs: 120000, ...(o.timing || {}) },
      sleep: async () => {}, faultPoint: (p) => kit.fault(p), ...o.extra,
    })
  }
  const kit = {
    dir, store, fake, journal, fence, get ledger() { return ledger }, importRoot, makeCli, makeVerifier, tmp,
    faultAt: null,
    /** The process dies here: no later write of this process can reach the ledger (the fence goes dead), and the caller sees the crash. */
    crash(point) { crashed = true; const e = new Error('simulated crash at ' + point); e.simulatedCrash = true; throw e },
    fault(point) { if (kit.faultAt && kit.faultAt === point) { kit.faultAt = null; kit.crash(point) } },
    /** A new host generation: the old process is gone; the ledger is re-opened under the new fence generation. */
    restartHost() { crashed = false; generation = 'gen-' + (++counter + 1); writeEpoch(); ledger = openLedger(); if (journal) journal.recoverAfterCrash(); return ledger },
    loseOwnership() { held = false },
    regainOwnership() { held = true },
  }
  return kit
}

module.exports = { createKit, createCandidateStore, createJournalStub, taskId, attemptId, tmp, sha256 }

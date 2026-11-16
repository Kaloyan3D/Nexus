'use strict'

/**
 * nexus/sentry-integration — the TRUSTED-COMPOSITION adapters that connect the Sentry verifier to the real Nova Controller: the N03 candidate
 * snapshot store, the N01 task journal (effects and trusted observations) and the Foundation's hold resolution. Shadow/development only:
 *
 *   - nothing here is reachable through the Task API or IPC, no request field selects it, and it is not wired into the Foundation's
 *     verify/complete path. A caller with trusted authority invokes `verifyTask` for a task whose N03 verification PASSED and whose
 *     candidate is frozen; the result is evidence in the feature ledger and trusted observations in the task journal.
 *   - it never records a verdict, an attestation or a completion decision: the Sentry result cannot make a task complete, fail or repair
 *     (no mandatory gate, no auto-repair), and N03/N04 behave exactly as before whether or not it runs.
 *   - Sentry's external effects are recorded as N01 effects (`sentry-project-add|update`, `sentry-run-start|cancel`): an uncertain outcome
 *     holds the task through N01's own hold, and the authenticated hold resolution classifies it from the verifier's read-only observation.
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const C = require('./contracts.cjs')
const Snapshot = require('./snapshot.cjs')
const Ledger = require('./sentry-ledger.cjs')
const Verifier = require('./sentry-verifier.cjs')
const Cli = require('./sentry-cli.cjs')
const { fenceFromCore } = require('./task-store.cjs')

const INTERNAL = { kind: 'internal' }
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const ok = (data) => ({ ok: true, data })
const fail = (code, message, details) => ({ ok: false, code, message, ...(details ? { details } : {}) })

/** Candidate material from the N03 snapshot store (verified on open: manifest digest and every blob). */
function createSnapshotCandidateSource({ snapshotsDir }) {
  return {
    open(candidate) {
      const snap = Snapshot.openSnapshot(snapshotsDir, candidate.snapshotDigest)
      return {
        manifest: snap.manifest,
        sizeOf: (blob) => fs.statSync(path.join(snap.dir, 'blobs', blob)).size,
        readBlob: (blob) => fs.readFileSync(path.join(snap.dir, 'blobs', blob)),
        materialize(dest) {
          Snapshot.materialize(snap, dest)
          // the Sentry runtime (in a Lima guest) reads this directory through a read-only mount: make the copy readable
          const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) { fs.chmodSync(full, 0o755); walk(full) } else fs.chmodSync(full, (fs.statSync(full).mode & 0o111) ? 0o755 : 0o644) } }
          fs.chmodSync(dest, 0o755); walk(dest)
        },
      }
    },
  }
}

/** The N01 task journal as seen by the verifier: effects before/after the external call, trusted observations, and the task state. */
function createTaskJournalFacade({ parts }) {
  const store = parts.store
  const taskOf = (taskId) => store.getTask(INTERNAL, taskId)
  const attemptOf = (task, attemptId) => task.attempts.find((a) => a.attemptId === attemptId)
  return {
    beginEffect({ taskId, attemptId, opKey, kind, params, candidateId }) {
      const task = taskOf(taskId); const attempt = attemptOf(task, attemptId)
      const receipt = store.beginEffect(INTERNAL, { taskId, expectedRevision: task.revision, attemptId, expectedAttemptRevision: attempt.revision, opKey, kind, params, ...(candidateId ? { candidateId } : {}), replay: { policy: 'never' } })
      return { opId: receipt.opId }
    },
    settleEffect({ taskId, attemptId, opId, opKey, outcome, result, reason }) {
      store.settleEffect(INTERNAL, { taskId, attemptId, opId, opKey, outcome, ...(result === undefined ? {} : { result }), ...(reason ? { reason } : {}) })
    },
    observe({ taskId, attemptId, kind, opKey, payload, candidateId }) {
      store.recordObservation(INTERNAL, { taskId, attemptId, kind, opKey, subjectDigest: sha256(C.canonicalize(payload)), payload, ...(candidateId ? { candidateId } : {}) })
    },
    taskState(taskId) { try { return taskOf(taskId).state } catch { return null } },
  }
}

/** Bridge handed to the Foundation (`config.sentryHold`) before the verifier exists; bound once the shadow is created. */
function createSentryHoldBridge() {
  let target = null
  return { bind(verifier) { target = verifier }, async classifyHeldEffect(host, view, effect) { return target ? target.classifyHeldEffect(host, view, effect) : { outcome: 'unknown', basis: null, reason: 'the Sentry verifier is not bound in this host', facts: {} } } }
}

/**
 * @param {object} options
 * @param {object} options.core the real Controller core (enforced ownership, Nova Foundation enabled)
 * @param {object} [options.cli] a ready adapter, or { executable, ... } to create one
 * @param {string} options.importRoot absolute directory the Sentry runtime can read (candidates are materialized under it)
 * @param {Function} options.runtimeProbe async () => ({ includeAllImport })
 * @param {object} [options.holdBridge] the bridge given to the Foundation
 */
function createSentryShadow(options) {
  const { core } = options
  const parts = core.nova.parts()
  const store = parts.store
  const ledger = Ledger.createLedger({ root: path.join(store.root, 'sentry'), fence: fenceFromCore(core), epochPath: store.epochPath, faultPoint: options.faultPoint })
  ledger.open()
  const cli = options.cli && typeof options.cli.capabilities === 'function' ? options.cli : Cli.createSentryCli(options.cli)
  const journal = createTaskJournalFacade({ parts })
  const verifier = Verifier.createSentryVerifier({ cli, ledger, candidates: createSnapshotCandidateSource({ snapshotsDir: parts.snapshotsDir }), journal, importRoot: options.importRoot, runtimeProbe: options.runtimeProbe, policy: options.policy, agents: options.agents, allowFakeEvidence: options.allowFakeEvidence, timing: options.timing, sleep: options.sleep, faultPoint: options.faultPoint, holder: options.holder, runNote: options.runNote })
  if (options.holdBridge) options.holdBridge.bind(verifier)

  const featureOf = (taskId) => { for (const id of ledger.listFeatures()) if (ledger.view(id).tasks.some((t) => t.taskId === taskId)) return id; return null }
  function taskFacts(taskId) {
    let task; try { task = store.getTask(INTERNAL, taskId) } catch (error) { return { error: fail('UNKNOWN_TASK', 'no such Nova task') } }
    if (task.health !== 'ok') return { error: fail('TASK_UNHEALTHY', 'the task journal is ' + task.health) }
    const attempt = task.attempts.find((a) => a.attemptId === task.currentAttemptId)
    if (!attempt || !attempt.open || !attempt.candidate) return { error: fail('NO_FROZEN_CANDIDATE', 'the task has no open attempt with a frozen candidate') }
    const plan = [...task.verifications].reverse().find((v) => v.candidateId === attempt.candidate.candidateId)
    if (!plan || !plan.verdict || plan.verdict.outcome !== 'passed' || plan.snapshotDigest !== attempt.candidate.identity.snapshotDigest) return { error: fail('N03_NOT_PASSED', 'Sentry verification follows a passed N03 verification of the frozen candidate') }
    return { task, attempt, plan }
  }

  return Object.freeze({
    verifier, ledger, cli,
    /** Register a feature (the Controller or an authenticated operator, never a request field). */
    registerFeature(args) { return verifier.registerFeature(args) },
    registerTask(featureId, taskId) { return verifier.registerTask(featureId, taskId) },
    featureOf,
    /** Sentry verification of one task's frozen candidate: plan (policy), bind a revision, run, ingest, conclude, and accept into the feature baseline. Evidence only. */
    async verifyTask({ taskId, featureId }) {
      const f = taskFacts(taskId); if (f.error) return f.error
      let fid = featureId || featureOf(taskId)
      if (!fid) { const r = verifier.registerFeature({ multiTask: false, principal: { kind: 'controller' } }); if (!r.ok) return r; fid = r.data.featureId; const t = verifier.registerTask(fid, taskId); if (!t.ok) return t }
      else if (!ledger.view(fid).tasks.some((t) => t.taskId === taskId)) { const t = verifier.registerTask(fid, taskId); if (!t.ok) return t }
      const candidate = { candidateId: f.attempt.candidate.candidateId, snapshotDigest: f.attempt.candidate.identity.snapshotDigest, manifestDigest: f.attempt.candidate.identity.baseDigest || null }
      const r = await verifier.verify({ featureId: fid, taskId, attemptId: f.attempt.attemptId, candidate, prompt: String(f.task.request && f.task.request.prompt || '') })
      if (!r.ok) return { ...r, featureId: fid }
      let accepted = null
      if (r.data.usable) { const a = verifier.accept({ featureId: fid, taskId, attemptId: f.attempt.attemptId, n03: { outcome: 'passed', verdictDigest: f.plan.verdict.verdictDigest } }); accepted = a.ok ? true : a.code }
      return ok({ ...r.data, featureId: fid, acceptedIntoFeature: accepted })
    },
    completeFeature(args) { return verifier.completeFeature(args) },
    verifyFinal(args) { return verifier.verifyFinal(args) },
    recover(featureId) { return verifier.recover(featureId) },
    view(featureId) { return ledger.view(featureId) },
  })
}

/**
 * The runtime-side import configuration. Scrubbing the host environment proves nothing: the Sentry runtime lives in a Lima guest and `limactl
 * shell` forwards no host variable. The probe reads the GUEST's environment (read-only, one fixed command) and reports `unset`, `0`, `1` or
 * `unknown`. The verifier accepts only `unset`/`0` AND requires `hashVersion 2` in every result.
 */
function createLimaRuntimeProbe({ instance, limactl = 'limactl', run, timeoutMs = 20000 }) {
  if (typeof instance !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(instance)) throw new Error('invalid Lima instance name')
  const argv = ['shell', '--workdir', '/tmp', instance, 'sh', '-c', 'if [ -n "${SENTRY_IMPORT_INCLUDE_ALL+x}" ]; then printf "set:%s" "$SENTRY_IMPORT_INCLUDE_ALL"; else printf unset; fi']
  const exec = run || ((cmd, args) => new Promise((resolve) => {
    let child; try { child = require('node:child_process').spawn(cmd, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME, LIMA_HOME: process.env.LIMA_HOME } }) } catch { resolve({ code: null, out: '' }); return }
    let out = ''; const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, timeoutMs)
    child.stdout.on('data', (d) => { if (out.length < 200) out += d })
    child.on('error', () => { clearTimeout(timer); resolve({ code: null, out: '' }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }) })
  }))
  return async function probe() {
    const r = await exec(limactl, argv)
    if (!r || r.code !== 0) return { includeAllImport: 'unknown', via: 'limactl' }
    const text = String(r.out).trim()
    if (text === 'unset') return { includeAllImport: 'unset', via: 'limactl' }
    const m = /^set:(.*)$/.exec(text)
    return { includeAllImport: m ? (m[1] === '' ? 'unknown' : m[1].slice(0, 12)) : 'unknown', via: 'limactl' }
  }
}

module.exports = { createSnapshotCandidateSource, createTaskJournalFacade, createSentryHoldBridge, createSentryShadow, createLimaRuntimeProbe }

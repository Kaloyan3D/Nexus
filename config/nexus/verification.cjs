'use strict'

/**
 * nexus/verification — Nova (P3/N03) candidate verification.
 *
 * A candidate is verified only by evidence the Controller itself produced or
 * observed about the EXACT captured bytes, never by what the implementing agent
 * says. The module owns no state: every durable fact is an N01 journal record
 * (`registerCandidate`, `verification_planned`, Controller observations
 * `check-started` / `check-result` / `operator-override` / `snapshot-capture`,
 * `verification_verdict`), so ownership, generation fencing, CAS, idempotent
 * receipts, replay and corruption handling are N01's. It does NOT change the
 * task lifecycle and cannot complete a task: a verdict is data for the future
 * Controller completion policy (N04).
 *
 * TRUST. Which commands may run comes from a trusted host CATALOG (check id →
 * fixed argv, version, timeout, proof rules). A plan only names catalog ids; a
 * workspace file or an agent can never contribute a command. Deterministic
 * checks run in a fresh, hash-verified materialization of the captured
 * snapshot (see snapshot.cjs), never in the live workspace.
 *
 * CONFINEMENT (D7). A check runs code the WORKER wrote (tests, scripts, builds), so it runs inside the same OS confinement as the worker, or not
 * at all: the materialized candidate lives in the check's own private temp directory (outside the Controller's data root, which the profile
 * denies), the command and every descendant run under the sandbox profile (no network, no user data, no Nexus data or credentials, no
 * privileged IPC or other local service socket, no leaving the process group), the process count is bounded while it runs, and its result is
 * accepted only after every process of the check is CONFIRMED ended. No sandbox => the check is `unavailable` (never run unconfined).
 *
 * AN EXIT CODE IS NOT PROOF. A command passes only if it exits as expected AND
 * its output proves the work happened: a completion marker seen exactly once,
 * required lines present, forbidden lines absent, and (for tests) no
 * "no tests ran" shape. An exit-0 run that fails that proof is `masked`, which
 * is a failure, never a pass. A check that could not run at all is
 * `unavailable`, never a pass and never a fail.
 *
 * NO REPLAY. A check is started at most once per plan (durable
 * `check-started` before execution). A start without a result after a crash is
 * `interrupted` and is never re-run automatically; re-verification is a new,
 * explicit plan.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const childProcess = require('node:child_process')
const C = require('./contracts.cjs')
const snapshots = require('./snapshot.cjs')

const { NovaError } = C
const INTERNAL = { kind: 'internal' }
const EXECUTOR_ID = 'nexus-controller/verify-runner@1'
const INTEGRITY_CHECK = Object.freeze({ checkId: 'candidate-integrity', kind: 'evidence-validation', version: '1', required: true })
const OUTPUT_CAP = 1024 * 1024
const MAX_CHECK_PROCESSES = 128   // live processes of one check (all its groups); above it the check is ended and fails
const TAIL = 1500
const DEFAULT_EMPTY_TEST = [/no tests? (found|ran|were run|executed)/i, /\b0 tests? (ran|run|executed|passed|found)\b/i, /collected 0 items/i, /ran 0 tests/i]
const UNVERIFIABLE_REASONS = new Set(['snapshot-unavailable', 'check-not-supported', 'snapshot-corrupt'])

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const trusted = (principal) => principal && principal.kind === 'internal'
const res = (ok, code, extra) => ({ ok, ...(code ? { code } : {}), ...(extra || {}) })

/** Trusted check catalog validation (host config; fail closed at startup). */
function loadCatalog(catalog) {
  const out = new Map()
  for (const [checkId, entry] of Object.entries(catalog || {})) {
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(checkId) || !C.CHECK_KINDS.includes(entry.kind) || entry.kind === 'review' || entry.kind === 'evidence-validation') throw new NovaError('CATALOG_INVALID', 'invalid catalog check ' + checkId)
    if (!Array.isArray(entry.argv) || entry.argv.length === 0 || !entry.argv.every((a) => typeof a === 'string') || typeof entry.version !== 'string' || entry.version === '') throw new NovaError('CATALOG_INVALID', 'check ' + checkId + ' needs a fixed argv and a version')
    const expect = entry.expect || {}
    const compile = (list) => (list || []).map((p) => (p instanceof RegExp ? p : new RegExp(String(p), 'm')))
    out.set(checkId, Object.freeze({
      checkId, kind: entry.kind, version: entry.version, argv: Object.freeze([...entry.argv]), timeoutMs: Number.isSafeInteger(entry.timeoutMs) ? entry.timeoutMs : 120000,
      expect: Object.freeze({ exitCode: Number.isSafeInteger(expect.exitCode) ? expect.exitCode : 0, completionMarker: expect.completionMarker ? new RegExp(String(expect.completionMarker instanceof RegExp ? expect.completionMarker.source : expect.completionMarker), 'gm') : null, requireStdout: compile(expect.requireStdout), forbidStdout: compile(expect.forbidStdout), forbidStderr: compile(expect.forbidStderr), allowEmpty: expect.allowEmpty === true }),
    }))
  }
  return out
}

/** Decide a pass/fail/masked/... outcome from a finished process. Pure. */
function evaluate(entry, run) {
  if (run.spawnError) return { outcome: 'unavailable', reason: run.spawnError === 'ENOENT' ? 'executable-not-found' : 'spawn-failed:' + run.spawnError }
  if (run.timedOut) return { outcome: 'error', reason: 'timeout' }
  if (run.signal) return { outcome: 'error', reason: 'killed-by-signal:' + run.signal }
  if (run.truncated) return { outcome: 'error', reason: 'output-too-large-to-prove' }
  if (run.exitCode !== entry.expect.exitCode) return { outcome: 'fail', reason: 'exit-code:' + run.exitCode }
  const { expect } = entry
  if (expect.completionMarker) {
    const count = (run.stdout.match(expect.completionMarker) || []).length
    expect.completionMarker.lastIndex = 0
    if (count !== 1) return { outcome: 'masked', reason: count === 0 ? 'completion-marker-missing' : 'completion-marker-duplicated' }
  }
  for (const pattern of expect.requireStdout) if (!pattern.test(run.stdout)) return { outcome: 'masked', reason: 'required-output-missing' }
  for (const pattern of expect.forbidStdout) if (pattern.test(run.stdout)) return { outcome: 'masked', reason: 'forbidden-output' }
  for (const pattern of expect.forbidStderr) if (pattern.test(run.stderr)) return { outcome: 'masked', reason: 'forbidden-error-output' }
  if (entry.kind === 'test' && !expect.allowEmpty && DEFAULT_EMPTY_TEST.some((p) => p.test(run.stdout) || p.test(run.stderr))) return { outcome: 'masked', reason: 'no-tests-executed' }
  return { outcome: 'pass', reason: null }
}

function executableExists(cmd) {
  const ok = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile() } catch { return false } }
  if (path.isAbsolute(cmd)) return ok(cmd)
  if (cmd.includes('/')) return false
  return [...String(process.env.PATH || '').split(path.delimiter), '/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'].some((d) => d && ok(path.join(d, cmd)))
}
function spawnBounded(entry, cwd, env, watch) {
  return new Promise((resolve) => {
    let child
    const startedAt = Date.now()
    const chunks = { stdout: [], stderr: [] }
    const sizes = { stdout: 0, stderr: 0 }
    let truncated = false
    let timedOut = false
    try { child = childProcess.spawn(entry.argv[0], entry.argv.slice(1), { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }) } catch (error) { resolve({ spawnError: error.code || 'EXCEPTION', stdout: '', stderr: '' }); return }
    const kill = () => { try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ } }
    const timer = setTimeout(() => { timedOut = true; kill() }, entry.timeoutMs)
    let overLimit = false
    const watcher = watch ? setInterval(() => { try { if (watch() > MAX_CHECK_PROCESSES) { overLimit = true; kill() } } catch { /* the next tick */ } }, 250) : null
    for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => { sizes[name] += chunk.length; if (sizes[name] > OUTPUT_CAP) { truncated = true; kill() } else chunks[name].push(chunk) })
    child.on('error', (error) => { clearTimeout(timer); if (watcher) clearInterval(watcher); resolve({ spawnError: error.code || 'EXCEPTION', stdout: '', stderr: '' }) })
    child.on('close', (code, signal) => { clearTimeout(timer); if (watcher) clearInterval(watcher); resolve({ overLimit, exitCode: code, signal: signal && !timedOut && !truncated ? signal : (timedOut || truncated ? null : signal), timedOut, truncated, stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8'), durationMs: Date.now() - startedAt }) })
  })
}

/**
 * @param {object} options
 * @param {object} options.store N01 task store
 * @param {{held:()=>boolean, generation:()=>string|null}} options.fence
 * @param {string} options.snapshotsDir content-addressed snapshot store (outside workspaces)
 * @param {object} [options.catalog] trusted check catalog
 * @param {string} [options.scratchRoot] where per-check materializations live (default os tmpdir)
 * @param {(name:string, ctx:object)=>void} [options.faultPoint] in-process crash injection (code only)
 */
function createVerifier(options) {
  const { store, fence, snapshotsDir } = options
  if (!store || !fence || !snapshotsDir) throw new NovaError('USAGE', 'the verifier needs a store, a fence and a snapshot directory')
  const catalog = loadCatalog(options.catalog)
  const fault = typeof options.faultPoint === 'function' ? options.faultPoint : () => {}
  const scratchRoot = options.scratchRoot || os.tmpdir()
  // D7: the platform sandbox every candidate-executing check runs in (nova-shell on macOS); absent or unavailable => checks are unavailable
  const sandbox = options.sandbox || null
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const view = (taskId) => store.getTask(INTERNAL, taskId)
  const evidenceOf = (task, kind, planId, checkId) => task.evidence.filter((e) => e.trusted === true && e.kind === kind && e.payload && e.payload.planId === planId && e.payload.checkId === checkId)

  // ── candidate capture ──────────────────────────────────────────────────────
  /**
   * Capture the workspace of a task (root from the N01 task, never from the
   * caller), register the result as the attempt's candidate, and record the
   * capture provenance. Refuses (typed) rather than registering a partial,
   * mixed or unsafe snapshot.
   */
  function captureCandidate(principal, input) {
    if (!trusted(principal)) return res(false, 'principal-not-trusted')
    try {
      // Host ownership first: a non-owner must not even write blobs into the snapshot store.
      if (!store.health().writable || !fence.held() || !fence.generation()) return res(false, 'host-not-owner')
      const task = view(input.taskId)
      if (task.state !== 'executing') return res(false, 'task-state-refused', { state: task.state })
      const attempt = task.attempts.find((a) => a.attemptId === input.attemptId)
      if (!attempt || task.currentAttemptId !== input.attemptId || !attempt.open) return res(false, 'stale-attempt')
      let captured
      try { captured = snapshots.captureSnapshot({ root: task.workspace.root, storeDir: snapshotsDir, git: input.git, baseline: input.baseline, limits: input.limits, faultPoint: (n, c) => fault('snapshot:' + n, c) }) } catch (error) {
        if (error instanceof NovaError) return res(false, String(error.code).toLowerCase().replace(/_/g, '-'), { message: error.message, ...(error.paths ? { paths: error.paths } : {}) })
        throw error
      }
      fault('after-capture', { snapshotDigest: captured.snapshotDigest })
      const fresh = view(input.taskId)
      const reg = store.registerCandidate(INTERNAL, { taskId: input.taskId, expectedRevision: fresh.revision, attemptId: input.attemptId, expectedAttemptRevision: fresh.attempts.find((a) => a.attemptId === input.attemptId).revision, workspaceId: fresh.workspace.id, manifest: captured.manifest, baseDigest: captured.manifest.base.digest, opKey: 'cand:' + captured.snapshotDigest.slice(0, 40) })
      store.recordObservation(INTERNAL, { taskId: input.taskId, attemptId: input.attemptId, kind: C.EVIDENCE_KINDS.capture, candidateId: reg.candidateId, subjectDigest: captured.snapshotDigest, verdict: 'pass', payload: { provenance: captured.provenance, policy: 'nexus.snapshot-policy/1', executor: EXECUTOR_ID }, opKey: 'cap:' + captured.snapshotDigest.slice(0, 40) })
      return res(true, null, { candidateId: reg.candidateId, snapshotDigest: captured.snapshotDigest, provenance: captured.provenance, replayed: Boolean(reg.replayed) })
    } catch (error) {
      if (error && error.code && error.name === 'NovaError') return res(false, String(error.code).toLowerCase().replace(/_/g, '-'), { message: error.message })
      throw error
    }
  }

  // ── plan ───────────────────────────────────────────────────────────────────
  /**
   * Plan verification of the attempt's registered candidate. Checks are named
   * by catalog id (kind/version come from the catalog); a check the catalog
   * does not know is still planned, as UNSUPPORTED, and will resolve to
   * `unavailable` -> `unverifiable` — it is never silently dropped or passed.
   * `candidate-integrity` is always planned and required.
   */
  function plan(principal, input) {
    if (!trusted(principal)) return res(false, 'principal-not-trusted')
    try {
      const task = view(input.taskId)
      const attempt = task.attempts.find((a) => a.attemptId === input.attemptId)
      if (!attempt || !attempt.candidate) return res(false, 'no-candidate')
      const checks = [INTEGRITY_CHECK]
      for (const request of input.checks || []) {
        if (request.checkId === INTEGRITY_CHECK.checkId) continue
        const known = catalog.get(request.checkId)
        if (request.kind === 'review') { checks.push({ checkId: request.checkId, kind: 'review', version: String(request.version || '1'), required: request.required !== false, ...(request.overridable ? { overridable: true } : {}) }); continue }
        if (known) checks.push({ checkId: known.checkId, kind: known.kind, version: known.version, required: request.required !== false })
        else checks.push({ checkId: String(request.checkId), kind: C.CHECK_KINDS.includes(request.kind) ? request.kind : 'static', version: String(request.version || 'unsupported'), required: request.required !== false })
      }
      const receipt = store.planVerification(INTERNAL, { taskId: input.taskId, expectedRevision: input.expectedRevision === undefined ? task.revision : input.expectedRevision, attemptId: input.attemptId, expectedAttemptRevision: attempt.revision, opKey: 'plan:' + input.idempotencyKey, plan: { candidateId: attempt.candidate.candidateId, implementerAgentId: input.implementerAgentId, checks } })
      return res(true, null, { planId: receipt.planId, replayed: Boolean(receipt.replayed) })
    } catch (error) {
      if (error && error.name === 'NovaError') return res(false, String(error.code).toLowerCase().replace(/_/g, '-'), { message: error.message })
      throw error
    }
  }

  function planOf(task, planId) {
    const p = task.verifications.find((v) => v.planId === planId)
    return p || null
  }

  /** Record the durable start of a check. A check starts at most once per plan. */
  function startCheck(task, p, check, extra = {}) {
    if (evidenceOf(task, C.EVIDENCE_KINDS.started, p.planId, check.checkId).length) return res(false, 'check-already-started')
    const runId = crypto.randomBytes(8).toString('hex')
    store.recordObservation(INTERNAL, { taskId: task.taskId, attemptId: p.attemptId, kind: C.EVIDENCE_KINDS.started, candidateId: p.candidateId, subjectDigest: p.snapshotDigest, payload: { planId: p.planId, checkId: check.checkId, version: check.version, runId, startedAt: now(), executor: EXECUTOR_ID, ...extra }, opKey: 'chk-start:' + p.planId + ':' + check.checkId })
    return res(true, null, { runId })
  }

  /** Publish a check result as Controller-observed evidence bound to the candidate. */
  function publishResult(task, p, check, runId, body) {
    const payload = { planId: p.planId, checkId: check.checkId, kind: check.kind, version: check.version, runId, candidateId: p.candidateId, snapshotDigest: p.snapshotDigest, executor: { id: EXECUTOR_ID, generation: fence.generation() }, independent: false, ...body }
    payload.evidenceDigest = C.digest(payload)
    fault('before-publish', { checkId: check.checkId })
    return store.recordObservation(INTERNAL, { taskId: task.taskId, attemptId: p.attemptId, kind: C.EVIDENCE_KINDS.result, candidateId: p.candidateId, subjectDigest: p.snapshotDigest, verdict: body.outcome === 'pass' ? 'pass' : body.outcome === 'fail' || body.outcome === 'masked' ? 'fail' : 'inconclusive', payload, opKey: 'chk-res:' + p.planId + ':' + check.checkId })
  }

  function guardRun(taskId, planId, checkId) {
    const task = view(taskId)
    if (task.health !== 'ok') return { error: res(false, 'task-journal-' + task.health) }
    const p = planOf(task, planId)
    if (!p) return { error: res(false, 'unknown-plan') }
    if (p.verdict) return { error: res(false, 'plan-finalized') }
    const attempt = task.attempts.find((a) => a.attemptId === p.attemptId)
    if (!attempt.open || task.currentAttemptId !== p.attemptId || !attempt.candidate || attempt.candidate.candidateId !== p.candidateId) return { error: res(false, 'stale') }
    const check = p.checks.find((c) => c.checkId === checkId)
    if (!check) return { error: res(false, 'unknown-check') }
    return { task, p, check }
  }

  /** Run one planned check (deterministic kinds and the integrity check). Reviews use review.cjs. */
  async function runCheck(principal, input) {
    if (!trusted(principal)) return res(false, 'principal-not-trusted')
    try {
      const g = guardRun(input.taskId, input.planId, input.checkId)
      if (g.error) return g.error
      const { task, p, check } = g
      if (check.kind === 'review') return res(false, 'review-check-runs-through-the-reviewer')
      const started = startCheck(task, p, check)
      if (!started.ok) return started
      fault('after-start', { checkId: check.checkId })
      const startedAt = now()
      let body
      if (check.kind === 'evidence-validation') body = integrityBody(task, p)
      else body = await executeCommand(task, p, check)
      fault('after-execution', { checkId: check.checkId })
      publishResult(task, p, check, started.runId, { startedAt, completedAt: now(), ...body })
      return res(true, null, { outcome: body.outcome, reason: body.reason || null })
    } catch (error) {
      if (error && error.name === 'NovaError') return res(false, String(error.code).toLowerCase().replace(/_/g, '-'), { message: error.message })
      throw error
    }
  }

  /** candidate-integrity: the stored bytes still are the registered candidate, and the journal agrees with itself. */
  function integrityBody(task, p) {
    try {
      const snap = snapshots.openSnapshot(snapshotsDir, p.snapshotDigest)
      const attempt = task.attempts.find((a) => a.attemptId === p.attemptId)
      if (attempt.candidate.identity.snapshotDigest !== snap.snapshotDigest) return { outcome: 'fail', reason: 'candidate-digest-mismatch' }
      const row = store.verifyIntegrity(INTERNAL).find((r) => r.taskId === task.taskId)
      if (!row || !row.ok) return { outcome: 'fail', reason: 'journal-inconsistent' }
      return { outcome: 'pass', reason: null, artifacts: [{ name: 'snapshot-manifest', digest: snap.snapshotDigest, entries: snap.manifest.entries.length }] }
    } catch (error) {
      if (error && error.code === 'SNAPSHOT_CORRUPT') return { outcome: 'unavailable', reason: 'snapshot-corrupt' }
      throw error
    }
  }

  async function executeCommand(task, p, check) {
    const entry = catalog.get(check.checkId)
    if (!entry || entry.version !== check.version) return { outcome: 'unavailable', reason: 'check-not-supported' }
    if (!sandbox || typeof sandbox.available !== 'function' || !sandbox.available()) return { outcome: 'unavailable', reason: 'sandbox-unavailable' }
    // a command that does not exist is `unavailable` (as before confinement), not a failing run of the sandbox's wrapper (exit 127)
    if (!executableExists(entry.argv[0])) return { outcome: 'unavailable', reason: 'executable-not-found' }
    // one disposable verification workspace per (plan, check), in the check's private temp directory: bound to the exact candidate digest
    const key = 'verify-' + sha256(p.planId + ':' + check.checkId).slice(0, 24)
    const ended0 = await sandbox.killTask(key); if (!ended0.confirmed) return { outcome: 'unavailable', reason: 'check-processes-not-confirmed-ended' }
    const workdir = path.join(sandbox.privateTemp(key), 'candidate')
    let snap
    try {
      fs.rmSync(workdir, { recursive: true, force: true })
      try { snap = snapshots.openSnapshot(snapshotsDir, p.snapshotDigest); snapshots.materialize(snap, workdir) } catch (error) {
        if (error && (error.code === 'SNAPSHOT_CORRUPT')) return { outcome: 'unavailable', reason: 'snapshot-unavailable' }
        throw error
      }
      let argv
      try { argv = sandbox.confineArgv(entry.argv, { workspaceRoot: workdir, taskKey: key, mode: 'workspace-write', extraEnv: { CI: '1', NEXUS_CANDIDATE_ID: p.candidateId, NEXUS_SNAPSHOT_DIGEST: p.snapshotDigest, NEXUS_VERIFY_CHECK: check.checkId } }) } catch { return { outcome: 'unavailable', reason: 'sandbox-unavailable' } }
      const run = await spawnBounded({ ...entry, argv }, workdir, { PATH: '/usr/bin:/bin' }, () => sandbox.membersOf(key))
      // the result counts only once every process of the check (descendants, background children) is confirmed ended
      const ended = await sandbox.killTask(key)
      if (!ended.confirmed) return { outcome: 'unavailable', reason: 'check-processes-not-confirmed-ended', survivors: ended.survivors.length }
      const verdict = run.overLimit ? { outcome: 'fail', reason: 'check-process-limit-exceeded' } : evaluate(entry, run)
      return {
        outcome: verdict.outcome, reason: verdict.reason, exitCode: run.exitCode === undefined ? null : run.exitCode, signal: run.signal || null, timedOut: Boolean(run.timedOut),
        argvDigest: C.digest(entry.argv), durationMs: run.durationMs || 0,
        stdoutDigest: sha256(run.stdout || ''), stderrDigest: sha256(run.stderr || ''), stdoutBytes: Buffer.byteLength(run.stdout || ''), stderrBytes: Buffer.byteLength(run.stderr || ''),
        stdoutTail: (run.stdout || '').slice(-TAIL), stderrTail: (run.stderr || '').slice(-TAIL),
        confinement: { kind: typeof sandbox.kind === 'function' ? sandbox.kind() : 'sandbox', profileDigest: typeof sandbox.profileDigest === 'function' ? sandbox.profileDigest() : null, processesEnded: ended.killed },
      }
    } finally { try { await sandbox.removeTask(key) } catch { /* the next start of this check ends and removes it */ } }
  }

  // ── decision ───────────────────────────────────────────────────────────────
  /** Per-check state derived from the journal. Pure over the N01 view. */
  function checkStates(task, p) {
    return p.checks.map((check) => {
      const started = evidenceOf(task, C.EVIDENCE_KINDS.started, p.planId, check.checkId)
      const results = evidenceOf(task, C.EVIDENCE_KINDS.result, p.planId, check.checkId)
      const override = task.evidence.find((e) => e.kind === C.EVIDENCE_KINDS.override && e.trusted && e.payload && e.payload.planId === p.planId && e.payload.checkId === check.checkId)
      let state = 'missing'
      let reason = null
      let evidenceId = null
      if (results.length > 1) { state = 'invalid'; reason = 'duplicate-results' }
      else if (results.length === 1) {
        const r = results[0]; const pl = r.payload
        evidenceId = r.evidenceId
        const bound = r.trusted && r.candidateId === p.candidateId && r.attemptId === p.attemptId && pl.candidateId === p.candidateId && pl.snapshotDigest === p.snapshotDigest && started.length === 1 && started[0].payload.runId === pl.runId
        if (!bound) { state = 'invalid'; reason = 'result-not-bound-to-this-candidate-or-run' }
        else if (check.kind === 'review' && pl.outcome === 'pass' && !(pl.independent === true && pl.reviewer && pl.reviewer.agentId !== p.implementerAgentId)) { state = 'invalid'; reason = 'review-not-independent' }
        else { state = pl.outcome; reason = pl.reason || null }
      } else if (started.length) { state = 'running' }
      return { checkId: check.checkId, kind: check.kind, required: check.required, overridable: Boolean(check.overridable), state, reason, evidenceId, overridden: Boolean(override) }
    })
  }

  /** The verdict the evidence supports right now (does not write). */
  function decide(task, p) {
    const states = checkStates(task, p)
    if (states.some((s) => s.state === 'running')) return { ready: false, code: 'checks-running', states }
    const required = states.filter((s) => s.required)
    const reasons = []
    let outcome
    const failing = required.filter((s) => s.state === 'fail' || s.state === 'masked')
    const unverifiable = required.filter((s) => s.state === 'unavailable' && UNVERIFIABLE_REASONS.has(s.reason))
    const interrupted = required.filter((s) => s.state === 'interrupted')
    const lacking = required.filter((s) => !['pass', 'fail', 'masked', 'interrupted'].includes(s.state) && !(s.kind === 'review' && s.overridable && s.overridden))
    if (failing.length) { outcome = 'failed'; reasons.push(...failing.map((s) => s.checkId + ':' + (s.reason || s.state))) }
    else if (unverifiable.length) { outcome = 'unverifiable'; reasons.push(...unverifiable.map((s) => s.checkId + ':' + s.reason)) }
    else if (interrupted.length) { outcome = 'interrupted'; reasons.push(...interrupted.map((s) => s.checkId + ':interrupted')) }
    else if (lacking.length) { outcome = 'incomplete'; reasons.push(...lacking.map((s) => s.checkId + ':' + s.state + (s.reason ? ':' + s.reason : ''))) }
    else outcome = 'passed'
    const reviews = required.filter((s) => s.kind === 'review')
    const reviewDisposition = outcome !== 'passed' ? 'not-required' : reviews.some((s) => s.state !== 'pass') ? 'operator-override' : reviews.length ? 'independent-pass' : 'not-required'
    return { ready: true, outcome, reasons, reviewDisposition, states, results: states.map((s) => ({ checkId: s.checkId, required: s.required, outcome: s.state, evidenceId: s.evidenceId })) }
  }

  /** Record the verdict of a plan. Idempotent; refuses while checks run or the candidate is stale. */
  function finalize(principal, input) {
    if (!trusted(principal)) return res(false, 'principal-not-trusted')
    try {
      const task = view(input.taskId)
      const p = planOf(task, input.planId)
      if (!p) return res(false, 'unknown-plan')
      if (p.verdict) return res(true, null, { outcome: p.verdict.outcome, reviewDisposition: p.verdict.reviewDisposition, replayed: true })
      const attempt = task.attempts.find((a) => a.attemptId === p.attemptId)
      if (!attempt.open || task.currentAttemptId !== p.attemptId) return res(false, 'stale')
      const d = decide(task, p)
      if (!d.ready) return res(false, d.code)
      const receipt = store.recordVerdict(INTERNAL, { taskId: input.taskId, planId: input.planId, opKey: 'verdict:' + input.planId, verdict: { outcome: d.outcome, reviewDisposition: d.reviewDisposition, reasons: d.reasons, results: d.results } })
      return res(true, null, { outcome: d.outcome, reviewDisposition: d.reviewDisposition, reasons: d.reasons, receipt })
    } catch (error) {
      if (error && error.name === 'NovaError') return res(false, String(error.code).toLowerCase().replace(/_/g, '-'), { message: error.message })
      throw error
    }
  }

  /**
   * The derived verification state of a candidate. `stale` is derived, never
   * stored: a verdict (or pending plan) of a candidate that is no longer the
   * current attempt's candidate certifies nothing about the live task.
   */
  function stateOf(task, candidateId) {
    const plans = task.verifications.filter((v) => v.candidateId === candidateId)
    const attempt = task.attempts.find((a) => a.candidate && a.candidate.candidateId === candidateId)
    if (!attempt) return { state: 'unverifiable', reason: 'unknown-candidate' }
    const current = task.currentAttemptId === attempt.attemptId && attempt.open
    const latest = plans[plans.length - 1]
    if (!latest) return { state: current ? 'pending' : 'stale', reason: 'no-plan' }
    if (!current) return { state: 'stale', reason: 'candidate-superseded', planId: latest.planId, verdict: latest.verdict ? latest.verdict.outcome : null }
    if (latest.verdict) return { state: latest.verdict.outcome, planId: latest.planId, reasons: latest.verdict.reasons, reviewDisposition: latest.verdict.reviewDisposition }
    const states = checkStates(task, latest)
    return { state: states.some((s) => s.state !== 'missing') ? 'running' : 'pending', planId: latest.planId, checks: states.map((s) => ({ checkId: s.checkId, state: s.state })) }
  }

  /** The only way a review requirement is waived. Never fabricates a review result. */
  function overrideReview(principal, input) {
    if (!trusted(principal)) return res(false, 'principal-not-trusted')
    try {
      const task = view(input.taskId)
      const p = planOf(task, input.planId)
      if (!p) return res(false, 'unknown-plan')
      const check = p.checks.find((c) => c.checkId === input.checkId)
      if (!check || check.kind !== 'review') return res(false, 'not-a-review-check')
      if (!check.overridable) return res(false, 'check-not-overridable')
      if (typeof input.operatorId !== 'string' || !input.operatorId || typeof input.reason !== 'string' || !input.reason) return res(false, 'override-needs-operator-and-reason')
      store.recordObservation(INTERNAL, { taskId: input.taskId, attemptId: p.attemptId, kind: C.EVIDENCE_KINDS.override, candidateId: p.candidateId, subjectDigest: p.snapshotDigest, verdict: 'inconclusive', payload: { planId: p.planId, checkId: check.checkId, operatorId: input.operatorId.slice(0, 128), reason: input.reason.slice(0, 300), independentReview: false }, opKey: 'ovr:' + p.planId + ':' + check.checkId })
      return res(true)
    } catch (error) {
      if (error && error.name === 'NovaError') return res(false, String(error.code).toLowerCase().replace(/_/g, '-'), { message: error.message })
      throw error
    }
  }

  /**
   * Restart recovery. A check with a durable start and no result may have run
   * partway: it becomes `interrupted` (evidence), its plan gets an
   * `interrupted` verdict, and nothing is re-run. Unstarted checks stay
   * pending (they never had an effect). Partial snapshot directories left by a
   * dead capture are removed. Run N02 `recover` first so reviewer permits are
   * classified from their own durable evidence.
   */
  function recover(principal) {
    if (!trusted(principal)) throw new NovaError('UNAUTHORIZED', 'only the trusted Controller recovers')
    const report = { interrupted: [], verdicts: [], partialSnapshotsRemoved: 0 }
    for (const row of store.list(INTERNAL)) {
      if (row.health !== 'ok' || C.TERMINAL.includes(row.state)) continue
      const task = view(row.taskId)
      for (const p of task.verifications) {
        if (p.verdict) continue
        const attempt = task.attempts.find((a) => a.attemptId === p.attemptId)
        if (!attempt.open) continue
        let touched = false
        for (const check of p.checks) {
          const started = evidenceOf(task, C.EVIDENCE_KINDS.started, p.planId, check.checkId)
          if (!started.length || evidenceOf(task, C.EVIDENCE_KINDS.result, p.planId, check.checkId).length) continue
          publishResult(task, p, check, started[0].payload.runId, { startedAt: started[0].payload.startedAt, completedAt: now(), outcome: 'interrupted', reason: 'recovered-after-start' })
          report.interrupted.push({ planId: p.planId, checkId: check.checkId }); touched = true
        }
        if (touched) {
          const fresh = view(row.taskId)
          const fp = planOf(fresh, p.planId)
          const d = decide(fresh, fp)
          if (d.ready && d.outcome !== 'passed') { const f = finalize(INTERNAL, { taskId: row.taskId, planId: p.planId }); if (f.ok) report.verdicts.push({ planId: p.planId, outcome: f.outcome }) }
        }
      }
    }
    try {
      for (const name of fs.readdirSync(snapshotsDir)) if (name.startsWith('.tmp-')) { fs.rmSync(path.join(snapshotsDir, name), { recursive: true, force: true }); report.partialSnapshotsRemoved += 1 }
    } catch { /* no store yet */ }
    return report
  }

  return Object.freeze({ captureCandidate, plan, runCheck, finalize, stateOf: (principal, taskId, candidateId) => { if (!trusted(principal)) throw new NovaError('UNAUTHORIZED', 'trusted only'); return stateOf(view(taskId), candidateId) }, checkStates: (principal, taskId, planId) => { if (!trusted(principal)) throw new NovaError('UNAUTHORIZED', 'trusted only'); const t = view(taskId); return checkStates(t, planOf(t, planId)) }, overrideReview, recover, internals: Object.freeze({ guardRun, startCheck, publishResult, decide, planOf, evidenceOf, view, EXECUTOR_ID }) })
}

module.exports = { createVerifier, evaluate, loadCatalog, EXECUTOR_ID, INTEGRITY_CHECK, DEFAULT_EMPTY_TEST }

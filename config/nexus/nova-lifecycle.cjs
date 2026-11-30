'use strict'

/**
 * nexus/nova-lifecycle — the Controller-owned Nexus ↔ Sentry LIFECYCLE STEPPER (see docs/architecture/NEXUS-NOVA-LIFECYCLE-ADR.md).
 *
 * This is NOT an orchestrator with state of its own. The authoritative lifecycle state is, and stays, the Nova task journals (N01) and the feature ledger;
 * `verifier.featureStatus()` is the state machine and `verifier.acceptanceBlockers()` says what still blocks acceptance. `advance(featureId)` reads that state and
 * performs exactly the next EXISTING trusted call (Nova submit/run/verify/complete through the Task API, `shadow.verifyTask` under the adaptive policy, the bounded
 * repair controller, `completeFeature`, the owner task, the final Full QA, `acceptFeature`). It never chooses a QA profile, never reads finding text for a decision,
 * never acknowledges a finding and never accepts anything the verifier does not accept.
 *
 * Durability. Per lifecycle `<data>/nexus/nova/lifecycle/<ft_…>/`: `intake.json` (identity, workspace and prompt, written once, atomically, BEFORE any effect) and
 * `log.jsonl` (hash-chained, fsynced: the stepper's own observations — refusals, waits, restarts — and the receipts of operator decisions). A restart resumes every
 * non-terminal lifecycle through `verifier.recover` and the same stepper; a repeated start with the same idempotency key is the same lifecycle.
 *
 * Operator gate. The pending decisions are DERIVED from the ledger (blocking findings after the final QA, open escalations). A decision names the gate (hash of the
 * feature, attempt, finding keys, escalations and ledger revision), expires, goes stale when the ledger moves, comes from a closed list and applies only through the
 * verifier's own operator operations, with the actor derived from the authenticated principal. There is no operation that accepts a feature.
 */

const Brief = require('./nova-conversation-brief.cjs')
const crypto = require('node:crypto')
const LifecycleLog = require('./lifecycle-log.cjs')
const fs = require('node:fs')
const path = require('node:path')
const taskApiModule = require('./task-api.cjs')
const { createFoundationNovaFacade, createSnapshotCandidateSource } = require('./sentry-integration.cjs')
const { FEATURE_ID, OPEN_FINDING } = require('./sentry-ledger.cjs')

const INTERNAL = { kind: 'internal' }
const SCHEMA = 'nexus.nova-lifecycle/1'
const KEY = /^[A-Za-z0-9._:-]{1,100}$/
const MAX_PROMPT = 4000
const ACK_VERDICTS = Object.freeze(['reproduced-by-design', 'reproduced-outside-contract', 'not-reproduced'])
const MIN_ACK_REASON = 60
const MAX_REASON = 300
const { sha256, canonical, recordHash, GENESIS } = LifecycleLog
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const ok = (data) => ({ ok: true, data })
const fail = (code, message, details) => ({ ok: false, code, message, ...(details ? { details } : {}) })

function createLifecycleManager(options) {
  const { core, shadow } = options
  if (!core || !core.nova || !shadow || !shadow.verifier) throw new Error('the lifecycle manager needs a Controller core with Nova and the feature verifier')
  const verifier = shadow.verifier; const ledger = shadow.ledger
  const parts = core.nova.parts(); const store = parts.store
  const root = path.join(store.root, 'lifecycle')
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const gateTtlMs = options.gateTtlMs || 24 * 3600 * 1000
  const checks = options.checks || ['unit']
  const maxSteps = options.maxSteps || 40
  const logFn = typeof options.log === 'function' ? options.log : () => {}
  const principal = taskApiModule.localOwnerPrincipal('lifecycle')
  const api = () => core.tasks
  const candidates = createSnapshotCandidateSource({ snapshotsDir: parts.snapshotsDir })
  const flights = new Map(); const again = new Set(); const repairs = new Map()
  let closed = false

  // ── durable files ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const dirOf = (fid) => path.join(root, fid)
  function fsyncFile(file) { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
  function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } } catch { /* best effort on platforms without directory fsync */ } }
  function readIntake(fid) { try { const r = JSON.parse(fs.readFileSync(path.join(dirOf(fid), 'intake.json'), 'utf8')); return r && r.schema === SCHEMA && r.featureId === fid ? r : null } catch { return null } }
  function writeIntake(rec) {
    const dir = dirOf(rec.featureId); fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error && error.code === 'EEXIST') return false; throw error }
    const tmp = path.join(dir, 'intake.json.tmp'); fs.writeFileSync(tmp, JSON.stringify(rec, null, 1), { mode: 0o600 }); fsyncFile(tmp); fs.renameSync(tmp, path.join(dir, 'intake.json')); fsyncDir(dir)
    return true
  }
  function readLog(fid) {
    let text; try { text = fs.readFileSync(path.join(dirOf(fid), 'log.jsonl'), 'utf8') } catch (error) { return error && error.code === 'ENOENT' ? { ok: true, health: 'ok', records: [], valid: 0, head: GENESIS } : { ok: false, health: 'unreadable', records: [] } }
    return LifecycleLog.replayText(fid, text)
  }
  function appendLog(fid, type, body) {
    const l = readLog(fid); if (!l.ok) return fail('LIFECYCLE_LOG_' + String(l.health).toUpperCase(), 'the lifecycle log is ' + l.health)
    const file = path.join(dirOf(fid), 'log.jsonl')
    if (l.health === 'torn-tail') { fs.truncateSync(file, l.valid) }
    const rec = { v: 1, seq: l.records.length + 1, prev: l.records.length ? l.records.at(-1).hash : GENESIS, type, featureId: fid, at: now(), ...body }
    rec.hash = recordHash(rec)
    const fd = fs.openSync(file, 'a', 0o600); try { fs.writeSync(fd, JSON.stringify(rec) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    return ok(rec)
  }
  /** One note per distinct (step, outcome, code): the stepper reports a wait or a refusal once, not on every attempt. */
  function note(fid, step, outcome, code, message) {
    const l = readLog(fid); if (!l.ok) return
    const last = [...l.records].reverse().find((r) => r.type === 'driver_note')
    if (last && last.step === step && last.outcome === outcome && last.code === (code || null)) return
    appendLog(fid, 'driver_note', { step, outcome, code: code || null, message: clip(message, 300) })
  }

  // ── authoritative reads ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const taskOf = (taskId) => { try { return store.getTask(INTERNAL, taskId) } catch { return null } }
  const featureTasks = (fid) => ledger.view(fid).tasks.map((t) => t.taskId)
  const statusOf = (fid) => { const s = verifier.featureStatus(fid); return s.ok ? s.data : null }
  const lastAt = (fid) => { try { const text = fs.readFileSync(ledger.fileOf(fid), 'utf8').trim().split('\n'); return JSON.parse(text.at(-1)).at } catch { return now() } }

  // ── the stepper ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const repairFor = (fid, rec) => {
    if (repairs.has(fid)) return repairs.get(fid)
    const facade = createFoundationNovaFacade({ core, api: api(), principal, workspace: rec.workspace, checks: rec.checks || checks, scratchDir: options.scratchDir || path.join(root, '.scratch') })
    const r = shadow.createRepair(facade, options.repairConfig, options.repairOptions); repairs.set(fid, r); return r
  }
  // progress = a change of the authoritative STATUS (state, reasons, counts) or of a task's state; appending diagnostic records to the ledger is not progress
  const signature = (fid) => { const v = ledger.view(fid); return JSON.stringify([v.exists ? statusOf(fid) : null, v.exists ? [Boolean(v.completed), v.reopened, Boolean(v.owner), Boolean(v.finalDone), Object.values(v.retests || {}).filter((t) => t.conclusion).length] : null, v.tasks.map((t) => { const x = taskOf(t.taskId); return x ? [x.state, x.revision] : null })]) }

  /** The settings the lifecycle took at its start, pinned to a task before it is routed (idempotent; repeated after a restart). */
  const pinSettings = (taskId, rec) => (rec.settings && typeof core.nova.pinSettings === 'function' ? core.nova.pinSettings(taskId, rec.settings) : { ok: true })

  /** The first task of the lifecycle, driven through the existing Task API and the Sentry verification of the adaptive policy. Returns { progress } or { stop }. */
  /** A verification that ended HELD (an uncertain Sentry effect) is a wait for the authenticated hold resolution, not a block. */
  const stopFor = (r) => ({ stop: /HELD/.test(String(r.code)) ? 'held' : 'blocked', code: r.code || 'FAILED', message: r.message })
  async function firstTask(fid, rec) {
    const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-first-' + fid.slice(3), workspace: rec.workspace, prompt: rec.prompt, ...(rec.budget ? { budget: rec.budget } : {}), ...(rec.context ? { context: rec.context } : {}) })
    if (!s.ok) return { stop: 'refused', code: s.error.code, message: s.error.message }
    const taskId = s.data.taskId; shadow.registerTask(fid, taskId)
    const pinned = pinSettings(taskId, rec)
    if (!pinned.ok) return { stop: 'blocked', code: pinned.error.code, message: pinned.error.message }
    const t = taskOf(taskId); if (!t) return { stop: 'blocked', code: 'UNKNOWN_TASK', message: 'the first task has no journal' }
    const rev = String(t.revision)
    switch (t.state) {
      case 'prepared': case 'executing': {
        // a run leaves the task `executing` with a SETTLED executor session; the capture and the N03 verification (novaVerify) freeze the candidate
        const sessions = t.effects.filter((e) => ['agent-session', 'workspace-execution'].includes(e.kind))
        if (sessions.some((e) => e.state !== 'succeeded' && e.state !== 'failed')) return { stop: 'held', code: 'RUN_INTERRUPTED', message: 'an executor session of the task has no recorded outcome: it is never run a second time automatically; inspect the hold' }
        if (sessions.length && sessions.every((e) => e.state === 'failed')) return { stop: 'failed', code: 'EXECUTION_FAILED', message: 'the executor session of the task failed' }
        if (!sessions.length) { const r = await api().novaRun(principal, { taskId, expectedRevision: rev }); return r.ok ? { progress: true } : { stop: 'refused', code: r.error.code, message: r.error.message } }
        const r = await api().novaVerify(principal, { taskId, expectedRevision: rev, checks: rec.checks || checks, ...(rec.review ? { review: rec.review } : {}) })
        return r.ok ? { progress: true } : { stop: r.error.code === 'NO_WORKSPACE_CHANGE' ? 'failed' : 'blocked', code: r.error.code, message: r.error.message }
      }
      case 'candidate_frozen': {
        const r = await api().novaVerify(principal, { taskId, expectedRevision: rev, checks: rec.checks || checks, ...(rec.review ? { review: rec.review } : {}) })
        return r.ok ? { progress: true } : { stop: 'blocked', code: r.error.code, message: r.error.message }
      }
      case 'reviewing_or_exempt': case 'ready_to_complete': {
        const accepted = ledger.view(fid).tasks.find((x) => x.taskId === taskId).accepted
        if (!accepted) {
          const v = await shadow.verifyTask({ taskId, featureId: fid })
          if (!v.ok) return stopFor(v)
          if (!v.data.usable || v.data.acceptedIntoFeature !== true) return { stop: 'blocked', code: 'EVIDENCE_NOT_USABLE', message: 'the verification of the candidate concluded without usable evidence (' + clip(v.data.disposition, 60) + ')' }
          return { progress: true }
        }
        const c = await api().novaComplete(principal, { taskId, expectedRevision: rev })
        return c.ok ? { progress: true } : { stop: 'blocked', code: c.error.code, message: c.error.message }
      }
      case 'complete': return { done: true, taskId }
      case 'verifying': return { stop: 'held', code: 'VERIFICATION_INTERRUPTED', message: 'the N03 verification was interrupted; the task is held for inspection' }
      case 'repair_pending': return { stop: 'failed', code: 'TASK_VERIFICATION_FAILED', message: 'the deterministic verification of the task failed: no candidate can be accepted' }
      case 'held': return { stop: 'held', code: 'TASK_HELD', message: 'the task is held: ' + clip(t.hold && t.hold.reason, 120) }
      default: return { stop: 'failed', code: 'TASK_' + String(t.state).toUpperCase(), message: 'the task ended ' + t.state }
    }
  }

  /** A repair call can succeed as a call and still report that the cycle is HELD (Sentry unavailable, an uncertain effect): that is a wait for the existing recovery, not progress. */
  function repairResult(out) {
    if (!out.ok) return { stop: 'blocked', code: out.code, message: out.message }
    const held = out.data && out.data.outcome === 'held' ? out.data : (out.data && Array.isArray(out.data.steps) ? out.data.steps.find((x) => x && x.outcome === 'held') : null)
    if (held) return { stop: 'held', code: held.code || 'REPAIR_HELD', message: clip(held.message || 'the repair cycle is held: its verification could not be completed', 300) }
    return { progress: true }
  }

  async function step(fid, rec) {
    if (!ledger.view(fid).exists) { const r = verifier.registerFeature({ multiTask: true, principal: { kind: 'controller' }, featureId: fid }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message } }
    const v = ledger.view(fid)
    if (v.featureAccepted || v.featureRejected) return { stop: 'terminal' }
    const ft = await firstTask(fid, rec)
    if (!ft.done) return ft
    const st = statusOf(fid); if (!st) return { stop: 'blocked', code: 'NO_FEATURE_STATUS', message: 'the feature has no status' }
    if (gateOf(fid)) return { stop: 'waiting-operator' }
    switch (st.state) {
      case 'needs-repair': {
        const repair = repairFor(fid, rec); const open = ledger.view(fid).repair.cycles.find((c) => c.status === 'open')
        if (open) {
          const rt = open.taskId ? taskOf(open.taskId) : null
          // a held task is released only by an authenticated operator through the existing hold resolution; the lifecycle then resumes (novaLifecycleResume)
          if (rt && rt.state === 'held') return { stop: 'held', code: 'REPAIR_TASK_HELD', message: 'the repair task of iteration ' + open.cycle + ' is held (' + clip(rt.hold && rt.hold.reason, 100) + '): inspect and resolve the hold (novaInspectHold / novaResolveHold), then resume' }
          // a cycle that already produced its candidate finishes its verification (no executor run, no second scan); otherwise settle recovers it (abandoned, never replayed)
          if (open.taskId && open.candidate && !(open.violations && open.violations.length)) { const out = await repair.resumeCycle({ featureId: fid }); return repairResult(out) }
        }
        // every actionable finding is STALE (a later revision may have fixed it): the feature goes to its final QA, whose accepted attempt carries an independent EVIDENCE-ONLY retest on the unchanged
        // head candidate; nothing is repaired, accepted or acknowledged by this step (a finding that still reproduces then follows the normal reopen-for-repair path, within its limits)
        if (!open && ledger.view(fid).completed) {
          const rp = repair.revalidationPlan({ featureId: fid })
          if (rp.ok && rp.wanted) {
            const vv = ledger.view(fid)
            if (!vv.owner) { const o = await shadow.createOwner({ featureId: fid, workspace: rec.workspace, api: api(), principal }); if (!o.ok) return { stop: 'blocked', code: o.code, message: o.message } }
            if (!vv.finalDone) { const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f) }
            const rv = await repair.revalidateEvidenceOnly({ featureId: fid })
            return rv.ok ? { progress: true } : stopFor(rv)
          }
          // an actionable finding of the FINAL QA arrives in a completed feature: reopen it (bounded by the repair limits; at a limit an operator decides) before any repair cycle
          const r = repair.reopenForRepair({ featureId: fid }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message }
        }
        const settled = await repair.settle({ featureId: fid })
        if (settled.ok && settled.data.steps.some((x) => x && x.stopped === 'revalidate')) { const c = shadow.completeFeature({ featureId: fid, authority: { kind: 'controller' } }); return c.ok ? { progress: true } : { stop: 'blocked', code: c.code, message: c.message } }
        return repairResult(settled)
      }
      case 'tasks-in-progress': {
        const all = ledger.view(fid).tasks.filter((t) => !ledger.view(fid).abandoned[t.taskId])
        if (all.every((t) => t.accepted && (taskOf(t.taskId) || {}).state === 'complete')) { const r = shadow.completeFeature({ featureId: fid, authority: { kind: 'controller' } }); return r.ok ? { progress: true } : { stop: 'blocked', code: r.code, message: r.message } }
        return { stop: 'blocked', code: 'TASKS_NOT_ACCEPTED', message: 'a task of the feature is neither accepted nor complete' }
      }
      case 'implementation-completed': {
        const o = await shadow.createOwner({ featureId: fid, workspace: rec.workspace, api: api(), principal }); if (!o.ok) return { stop: 'blocked', code: o.code, message: o.message }
        const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f)
      }
      case 'final-qa-pending': { const f = await shadow.verifyFinal({ featureId: fid }); return f.ok ? { progress: true } : stopFor(f) }
      case 'final-qa-passed': {
        const blockers = verifier.acceptanceBlockers(fid)
        if (blockers.length && blockers.every((b) => /^findings-not-resolved-or-acknowledged/.test(b))) return { stop: 'waiting-operator' }
        const a = await shadow.acceptFeature({ featureId: fid, api: api(), principal })
        return a.ok ? { progress: true } : { stop: 'blocked', code: a.code, message: a.message }
      }
      case 'held': { const r = await shadow.recover(fid); return signature(fid) !== lastSig.get(fid) ? { progress: true } : { stop: 'held', code: 'FEATURE_HELD', message: (st.reasons || []).join(', ') } }
      case 'accepted': case 'rejected': return { stop: 'terminal' }
      default: return { stop: 'blocked', code: 'UNHANDLED_STATE', message: String(st.state) }
    }
  }
  const lastSig = new Map()

  async function advance(fid) {
    const rec = readIntake(fid); if (!rec) return
    for (let i = 0; i < maxSteps && !closed; i += 1) {
      if (typeof options.beforeStep === 'function') await options.beforeStep(fid, i)   // composition hook (the development demo paces the steps so a person can watch them)
      const before = signature(fid); lastSig.set(fid, before)
      let r; try { r = await step(fid, rec) } catch (error) { note(fid, 'driver', 'failed', 'DRIVER_EXCEPTION', String(error && error.message || error)); logFn({ event: 'nova-lifecycle-error', featureId: fid, error: String(error && error.message || error) }); return }
      if (r.stop) { if (r.stop !== 'terminal') note(fid, 'driver', r.stop, r.code, r.message); return }
      if (!r.progress) return
      if (signature(fid) === before && ledger.view(fid).exists && i > 0) { note(fid, 'driver', 'blocked', 'NO_PROGRESS', 'a step completed without changing any authoritative state'); return }
    }
  }
  function kick(fid) {
    if (closed) return Promise.resolve()
    if (flights.has(fid)) { again.add(fid); return flights.get(fid) }
    const p = advance(fid).catch(() => {}).finally(() => { flights.delete(fid); if (again.delete(fid) && !closed) void kick(fid) })
    flights.set(fid, p); return p
  }

  // ── operator gate ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function gateOf(fid) {
    const v = ledger.view(fid); if (!v.exists || v.featureAccepted || v.featureRejected) return null
    const st = statusOf(fid); if (!st) return null
    const escalations = v.escalations.filter((e) => !e.resolved)
    const finalQa = st.state === 'final-qa-passed'
    const findings = finalQa ? v.blockingFindings.map((k) => (typeof k === 'string' ? k : k.key)).sort() : []
    if (!findings.length && !escalations.length) return null
    const finalAttempt = Object.values(v.attempts).find((a) => a.positionKind === 'feature-final')
    const gateId = 'gate_' + sha256(canonical({ f: fid, seq: v.seq, a: finalAttempt && finalAttempt.key, findings, esc: escalations.map((e) => e.index) })).slice(0, 32)
    const createdAt = lastAt(fid)
    return { featureId: fid, gateId, revision: String(v.seq), createdAt, expiresAt: new Date(Date.parse(createdAt) + gateTtlMs).toISOString(), attemptKey: finalAttempt ? finalAttempt.key : null, kind: findings.length ? 'findings' : 'escalation', findingKeys: findings, escalations: escalations.map((e) => ({ index: e.index, code: e.code, reason: e.reason, findingKeys: e.findingKeys })), allowed: { finding: ['acknowledge', 'keep-open'], escalation: ['resolve-escalation'], feature: ['reject-feature'] }, verdicts: ACK_VERDICTS, minReason: MIN_ACK_REASON, maxReason: MAX_REASON }
  }
  const actorOf = (p) => ({ operatorId: 'op_' + String(p && (p.principalId || p.kind) || 'owner').replace(/[^A-Za-z0-9]+/g, '_').slice(0, 30), via: p && p.via || 'unknown' })

  function excerptsOf(fid, f) {
    const v = ledger.view(fid); const attempt = v.attempts[f.attemptKey]; const out = []
    if (!attempt || !attempt.candidate) return out
    let open; try { open = candidates.open(attempt.candidate) } catch { return out }
    for (const l of (f.locations || []).slice(0, 4)) {
      const rel = String(l.path || '').replace(/^\.\//, ''); const e = (open.manifest.entries || []).find((x) => !x.deleted && x.path === rel && x.blob)
      if (!e) { out.push({ path: rel, line: l.line || null, available: false }); continue }
      let text; try { text = open.readBlob(e.blob).toString('utf8') } catch { out.push({ path: rel, line: l.line || null, available: false }); continue }
      const lines = text.split('\n'); const at = Number.isInteger(l.line) && l.line >= 1 ? l.line : 1; const from = Math.max(1, at - 4); const to = Math.min(lines.length, at + 4)
      out.push({ path: rel, line: l.line || null, from, to, available: true, lines: lines.slice(from - 1, to).map((t, i) => ({ n: from + i, text: clip(t, 240), hit: from + i === l.line })) })
    }
    return out
  }
  function findingView(fid, key, withSource) {
    const v = ledger.view(fid); const f = v.findings[key]; if (!f) return null
    const attempt = v.attempts[f.attemptKey]
    return { key, findingId: f.findingId, runId: f.runId, title: clip(f.title, 200), severity: f.severity, confidence: f.confidence, category: f.category, agent: f.sourceAgentStackId, locations: (f.locations || []).slice(0, 6), evidenceIds: (f.evidenceIds || []).slice(0, 12), description: clip(f.description, 800), expectedBehavior: clip(f.expectedBehavior, 400), actualBehavior: clip(f.actualBehavior, 400), reproductionSteps: (f.reproductionSteps || []).slice(0, 8).map((x) => clip(x, 240)), rootCause: f.rootCause ? clip(f.rootCause, 400) : null, recommendedFix: f.recommendedFix ? clip(f.recommendedFix, 400) : null, state: f.state, triage: f.triage ? { class: f.triage.class, reasons: f.triage.reasons, duplicateOf: f.triage.duplicateOf } : null, retest: f.retest ? { verdict: f.retest.verdict, revisionId: f.retest.revisionId } : null, acknowledged: f.acknowledged ? { operatorId: f.acknowledged.operatorId, reason: f.acknowledged.reason } : null, revisionId: f.revisionId || (attempt && attempt.revisionId) || null, attemptKey: f.attemptKey, candidate: attempt && attempt.candidate ? { candidateId: attempt.candidate.candidateId, snapshotDigest: attempt.candidate.snapshotDigest } : null, ...(withSource ? { source: excerptsOf(fid, f) } : {}) }
  }

  // ── public commands ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const featureIdFor = (p, key) => 'ft_' + sha256('nova-lifecycle|' + (p && p.principalId || p && p.kind || 'owner') + '|' + key).slice(0, 24)

  async function start({ idempotencyKey, workspace, prompt, budget, context, actor }) {
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) return fail('USAGE', 'idempotencyKey must be 1-100 characters of [A-Za-z0-9._:-].')
    if (typeof workspace !== 'string' || !workspace.trim() || workspace.length > 1024) return fail('USAGE', 'workspace is required.')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return fail('USAGE', 'prompt is required (at most ' + MAX_PROMPT + ' characters).')
    const checked = Brief.validateBrief(context); if (!checked.ok) return fail('USAGE', 'context is not a valid conversation brief (' + checked.reason + ').')
    if (checked.brief && checked.brief.workspace !== workspace) return fail('USAGE', 'the conversation brief belongs to another workspace.')
    const contextDigest = checked.brief ? checked.brief.digest : null
    const fid = featureIdFor(actor, idempotencyKey); const promptDigest = sha256(prompt)
    const existing = readIntake(fid)
    if (existing) {
      // the brief is part of the immutable intake: a replay with another brief is another task
      if (existing.promptDigest !== promptDigest || existing.workspace !== workspace || (existing.contextDigest || null) !== contextDigest) return fail('IDEMPOTENCY_CONFLICT', 'this idempotency key was used for a different task.')
      if (!flights.has(fid)) void kick(fid)
      return ok({ featureId: fid, replayed: true, ...status(fid).data })
    }
    // THE settings snapshot: taken once, before anything is routed. An assignment or Sentry agent that cannot run now refuses the start with its
    // reason; nothing is substituted and no agent is dropped.
    let settings = null
    if (options.settings) {
      let problems
      try { settings = await options.settings.snapshot(); problems = await options.settings.problems(settings) } catch (error) { problems = [clip(error && error.message, 200) || 'the model settings cannot be read'] }
      if (problems.length) return fail('MODEL_SETTINGS_INVALID', 'Nexus Nova cannot start with the current settings (Settings, Model Registry): ' + problems.slice(0, 3).join('; ') + (problems.length > 3 ? ' (and ' + (problems.length - 3) + ' more)' : ''), { problems: problems.slice(0, 12) })
    }
    const rec = { schema: SCHEMA, featureId: fid, principalId: actor && actor.principalId || 'local-owner', keyHash: sha256(idempotencyKey), workspace, prompt, promptDigest, ...(checked.brief ? { context: checked.brief, contextDigest } : {}), checks, ...(budget ? { budget } : {}), ...(settings ? { settings } : {}), createdAt: now() }
    let wrote; try { wrote = writeIntake(rec) } catch (error) { return fail('LIFECYCLE_STORE_FAILED', 'the lifecycle intake could not be written: ' + clip(error && error.message, 120)) }
    if (!wrote) return start({ idempotencyKey, workspace, prompt, budget, actor })
    appendLog(fid, 'lifecycle_started', { keyHash: rec.keyHash, promptDigest, workspace: path.basename(workspace), ...(contextDigest ? { context: { digest: contextDigest, carried: checked.brief.carried.length, omitted: checked.brief.omitted.length, chars: checked.brief.chars } } : {}) })
    // register the feature and submit the first task NOW (admission is cheap and its refusal is the answer); the run itself is never inside this call
    const reg = verifier.registerFeature({ multiTask: true, principal: { kind: 'controller' }, featureId: fid }); if (!reg.ok) { note(fid, 'start', 'blocked', reg.code, reg.message); return fail(reg.code, reg.message) }
    const s = await api().novaSubmit(principal, { idempotencyKey: 'lc-first-' + fid.slice(3), workspace, prompt, ...(budget ? { budget } : {}), ...(checked.brief ? { context: checked.brief } : {}) })
    if (!s.ok) { note(fid, 'start', 'refused', s.error.code, s.error.message); return fail(s.error.code, s.error.message, { featureId: fid }) }
    shadow.registerTask(fid, s.data.taskId)
    const pinned = pinSettings(s.data.taskId, rec)
    if (!pinned.ok) { note(fid, 'start', 'refused', pinned.error.code, pinned.error.message); return fail(pinned.error.code, pinned.error.message, { featureId: fid }) }
    void kick(fid)
    return ok({ featureId: fid, taskId: s.data.taskId, replayed: false })
  }

  function status(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    const rec = readIntake(fid); if (!rec) return fail('NOT_FOUND', 'no such lifecycle.')
    const v = ledger.view(fid); const st = v.exists ? statusOf(fid) : null; const log = readLog(fid)
    const lastNote = log.ok ? [...log.records].reverse().find((r) => r.type === 'driver_note') : null
    const gate = v.exists ? gateOf(fid) : null
    const taskIds = v.exists ? featureTasks(fid) : []
    let phase
    if (v.featureAccepted) phase = 'accepted'; else if (v.featureRejected) phase = 'rejected'
    else if (!log.ok || (v.exists && v.health !== 'ok')) phase = 'integrity-error'
    else if (gate) phase = 'waiting-operator'
    else if (flights.has(fid)) phase = 'running'
    else if (lastNote && ['failed', 'refused'].includes(lastNote.outcome)) phase = 'failed'
    else if (lastNote && lastNote.outcome === 'held') phase = 'held'
    else if (lastNote && lastNote.outcome === 'blocked') phase = 'blocked'
    else if (st && st.state === 'held') phase = 'held'
    else phase = 'idle'
    return ok({ featureId: fid, phase, driverActive: flights.has(fid), reason: lastNote ? { step: lastNote.step, outcome: lastNote.outcome, code: lastNote.code, message: lastNote.message, at: lastNote.at } : null, feature: st ? { state: st.state, reasons: st.reasons, findings: st.findings, repair: st.repair, retests: st.retests, acceptedFeature: st.acceptedFeature } : null, taskIds, gate: gate ? { gateId: gate.gateId, kind: gate.kind, expiresAt: gate.expiresAt } : null, decision: v.featureAccepted ? { outcome: 'accepted', authority: v.featureAccepted.authority, finalTreeDigest: v.featureAccepted.finalTreeDigest } : v.featureRejected ? { outcome: 'refused', authority: v.featureRejected.authority, reason: v.featureRejected.reason } : null })
  }

  function gate(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const g = gateOf(fid); if (!g) return ok({ featureId: fid, pending: false })
    return ok({ pending: true, ...g, expired: Date.parse(g.expiresAt) < Date.parse(now()), findings: g.findingKeys.map((k) => findingView(fid, k, true)) })
  }

  function findings(fid, key) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid) || !ledger.view(fid).exists) return fail('NOT_FOUND', 'no such lifecycle.')
    if (key !== undefined) { if (typeof key !== 'string') return fail('USAGE', 'findingKey must be a string.'); const f = findingView(fid, key, true); return f ? ok({ featureId: fid, findings: [f] }) : fail('NOT_FOUND', 'no such finding.') }
    return ok({ featureId: fid, findings: Object.keys(ledger.view(fid).findings).sort().map((k) => findingView(fid, k, false)) })
  }

  function decide({ featureId: fid, gateId, idempotencyKey, decisions, actor }) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) return fail('USAGE', 'idempotencyKey must be 1-100 characters of [A-Za-z0-9._:-].')
    if (typeof gateId !== 'string' || !/^gate_[0-9a-f]{32}$/.test(gateId)) return fail('USAGE', 'gateId is required.')
    if (!Array.isArray(decisions) || decisions.length < 1 || decisions.length > 64) return fail('USAGE', 'decisions must list 1-64 decisions.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const log = readLog(fid); if (!log.ok) return fail('LIFECYCLE_LOG_' + String(log.health).toUpperCase(), 'the lifecycle log is ' + log.health)
    const payloadDigest = sha256(canonical({ gateId, decisions }))
    const prior = log.records.find((r) => r.type === 'operator_decision' && r.idempotencyKey === idempotencyKey && r.actor.operatorId === actor.operatorId)
    if (prior) return prior.payloadDigest === payloadDigest ? ok({ ...prior.receipt, replayed: true }) : fail('IDEMPOTENCY_CONFLICT', 'this idempotency key was used for a different decision.')
    const g = gateOf(fid)
    if (!g) return fail('NO_PENDING_GATE', 'there is no pending operator decision for this feature.')
    if (g.gateId !== gateId) return fail('GATE_STALE', 'the gate changed since it was shown; reload it and decide again.', { current: g.gateId })
    if (Date.parse(g.expiresAt) < Date.parse(now())) return fail('GATE_EXPIRED', 'the gate expired at ' + g.expiresAt + '; it must be reviewed again before any decision.')
    // strict validation of EVERYTHING before anything is applied
    const seenF = new Set(); const seenE = new Set(); const plan = { ack: [], keep: [], esc: [], reject: null }
    for (const d of decisions) {
      if (!d || typeof d !== 'object' || Array.isArray(d)) return fail('USAGE', 'a decision must be an object.')
      const reason = typeof d.reason === 'string' ? d.reason.trim() : ''
      if (d.decision === 'acknowledge' || d.decision === 'keep-open') {
        if (typeof d.findingKey !== 'string' || !g.findingKeys.includes(d.findingKey)) return fail('FINDING_NOT_IN_GATE', 'finding ' + clip(d.findingKey, 80) + ' is not blocking in the current gate.')
        if (seenF.has(d.findingKey)) return fail('DUPLICATE_DECISION', 'finding ' + clip(d.findingKey, 80) + ' is decided twice.'); seenF.add(d.findingKey)
        if (d.decision === 'acknowledge') {
          if (!ACK_VERDICTS.includes(d.verdict)) return fail('USAGE', 'an acknowledgement needs a verdict from: ' + ACK_VERDICTS.join(', ') + '.')
          if (reason.length < MIN_ACK_REASON || reason.length > MAX_REASON) return fail('USAGE', 'the justification must be ' + MIN_ACK_REASON + '-' + MAX_REASON + ' characters.')
          plan.ack.push({ findingKey: d.findingKey, verdict: d.verdict, reason })
        } else plan.keep.push({ findingKey: d.findingKey, reason: clip(reason, MAX_REASON) })
      } else if (d.decision === 'resolve-escalation') {
        const e = g.escalations.find((x) => x.index === d.escalationIndex); if (!e) return fail('ESCALATION_NOT_IN_GATE', 'escalation ' + clip(d.escalationIndex, 20) + ' is not open in the current gate.')
        if (seenE.has(e.index)) return fail('DUPLICATE_DECISION', 'escalation ' + e.index + ' is decided twice.'); seenE.add(e.index)
        if (![0, 1].includes(d.grantCycles)) return fail('USAGE', 'grantCycles must be 0 or 1.')
        if (reason.length < 20 || reason.length > MAX_REASON) return fail('USAGE', 'the justification must be 20-' + MAX_REASON + ' characters.')
        plan.esc.push({ index: e.index, grantCycles: d.grantCycles, reason })
      } else if (d.decision === 'reject-feature') {
        if (plan.reject) return fail('DUPLICATE_DECISION', 'the feature is rejected twice.')
        if (reason.length < 20 || reason.length > MAX_REASON) return fail('USAGE', 'the justification must be 20-' + MAX_REASON + ' characters.')
        plan.reject = { reason }
      } else return fail('USAGE', 'unknown decision ' + clip(d.decision, 40) + '.')
    }
    const principalOp = { kind: 'operator', operatorId: actor.operatorId }; const results = []
    for (const a of plan.ack) { const r = verifier.acknowledge({ featureId: fid, findingKey: a.findingKey, principal: principalOp, reason: ('[' + a.verdict + '] ' + a.reason + ' | gate:' + gateId).slice(0, MAX_REASON) }); results.push({ decision: 'acknowledge', findingKey: a.findingKey, verdict: a.verdict, ok: r.ok, code: r.ok ? null : r.code }) }
    for (const k of plan.keep) results.push({ decision: 'keep-open', findingKey: k.findingKey, ok: true })
    for (const e of plan.esc) { const r = verifier.resolveEscalation({ featureId: fid, index: e.index, principal: principalOp, grantCycles: e.grantCycles, reason: e.reason + ' | gate:' + gateId }); results.push({ decision: 'resolve-escalation', escalationIndex: e.index, grantCycles: e.grantCycles, ok: r.ok, code: r.ok ? null : r.code }) }
    if (plan.reject) { const r = verifier.rejectFeature({ featureId: fid, authority: principalOp, reason: plan.reject.reason + ' | gate:' + gateId }); results.push({ decision: 'reject-feature', ok: r.ok, code: r.ok ? null : r.code }) }
    const receipt = { receiptId: 'rcpt_' + sha256(canonical({ fid, idempotencyKey, payloadDigest })).slice(0, 24), featureId: fid, gateId, revisionAtGate: g.revision, actor, at: now(), results, appliedAll: results.every((r) => r.ok) }
    const logged = appendLog(fid, 'operator_decision', { idempotencyKey, payloadDigest, gateId, actor, receipt })
    if (!logged.ok) return fail(logged.code, logged.message)
    void kick(fid)
    return ok(receipt)
  }

  // ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Re-evaluate a non-terminal lifecycle (after an operator released a hold, or a repeated request): the same idempotent stepper, never a new execution. */
  function resume(fid) {
    if (!FEATURE_ID.test(String(fid))) return fail('USAGE', 'featureId must be a feature id.')
    if (!readIntake(fid)) return fail('NOT_FOUND', 'no such lifecycle.')
    const v = ledger.view(fid); if (v.exists && (v.featureAccepted || v.featureRejected)) return status(fid)
    const l = appendLog(fid, 'driver_resumed', { reason: 'requested' }); if (!l.ok) return fail(l.code, l.message)
    void kick(fid); return status(fid)
  }

  function recoverAll() {
    let ids = []; try { ids = fs.readdirSync(root).filter((n) => FEATURE_ID.test(n)) } catch { return [] }
    const resumed = []
    for (const fid of ids) {
      if (!readIntake(fid)) continue
      const v = ledger.view(fid); if (v.exists && (v.featureAccepted || v.featureRejected)) continue
      const l = readLog(fid); if (!l.ok) continue
      appendLog(fid, 'driver_resumed', { reason: 'host-start' }); resumed.push(fid); void kick(fid)
    }
    return resumed
  }

  const api2 = {
    start, status, gate, findings, decide, resume, recoverAll, kick,
    featureIdFor, readLog, readIntake, gateOf, findingView,
    /** The Sentry agents this feature was started with, or null for a feature without a settings snapshot. */
    sentryAgentsOf: (fid) => { const rec = FEATURE_ID.test(String(fid)) ? readIntake(fid) : null; return rec && rec.settings ? [...rec.settings.sentryAgents] : null },
    /** Wait until no driver is active (tests, shutdown). */
    async idle() { while (flights.size) await Promise.allSettled([...flights.values()]) },
    close() { closed = true },
    actorOf,
    constants: Object.freeze({ ACK_VERDICTS, MIN_ACK_REASON, MAX_REASON }),
  }
  return Object.freeze(api2)
}

module.exports = { createLifecycleManager, ACK_VERDICTS, MIN_ACK_REASON }

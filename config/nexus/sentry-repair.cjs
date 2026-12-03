'use strict'

/**
 * nexus/sentry-repair — the Controller-owned BOUNDED REPAIR LIFECYCLE: actionable Sentry findings → one sanitized, evidence-backed repair task given to the
 * EXISTING authorized Nova execution (Simple/Complex/Parallel decided by the router, N02 admission, N03 verification) → a new candidate → the fresh verification
 * of that candidate by the Sentry verifier (a new revision when the imported content changed) → a revision-bound retest of the findings.
 *
 * There is no repair agent engine here. This module only (1) chooses findings by the versioned triage policy, (2) writes the task, (3) bounds it (cycles, per-finding
 * attempts, external scans, request/token budget through N02, time, allowed files), (4) checks the produced candidate against the allowance BEFORE any Sentry scan,
 * (5) records every decision in the feature ledger, which independently enforces the limits, and (6) escalates to an operator instead of looping.
 *
 * Trust: the Sentry finding text is untrusted evidence; it is quoted, defanged and bounded inside the task, and nothing here reads it for a decision. An implementing
 * task cannot dismiss a finding: findings change state only through a trustworthy retest or an authenticated operator acknowledgement.
 *
 * The Nova side is a facade (`nova`): `runRepairTask` (submit → run → N03 verify, returning the frozen candidate or why not), `complete`, `restore`, `cancel`. The
 * Foundation implementation lives in sentry-integration.cjs; the tests use both it and a scripted facade.
 */

const crypto = require('node:crypto')
const Scope = require('./sentry-scope.cjs')
const Triage = require('./sentry-triage.cjs')
const Revalidation = require('./sentry-revalidation.cjs')

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const ok = (data) => ({ ok: true, data })
const fail = (code, message, details) => ({ ok: false, code, message, ...(details ? { details } : {}) })
const SEV = { critical: 5, high: 4, medium: 3, low: 2, info: 1 }

function createRepairController({ shadow, nova, config, clock, inCycleRevalidation = true }) {
  if (!shadow || !shadow.verifier || !nova) throw new Error('the repair controller needs the Sentry shadow and a Nova facade')
  const verifier = shadow.verifier
  const norm = Triage.normalizeConfig(config || (verifier.triagePolicy && verifier.triagePolicy.config))
  if (!norm.ok) throw new Error('invalid repair policy: ' + norm.problems.join('; '))
  const lim0 = norm.config.repair
  const now = clock || (() => Date.now())
  const view = (id) => verifier.view(id)

  function escalate(featureId, code, keys, reason) {
    const v = view(featureId)
    if (v.escalations.some((e) => !e.resolved)) return
    verifier.escalate({ featureId, code, findingKeys: keys, reason })
  }
  /**
   * Worst-case external scans, counted by the ledger against `maxScans` from the first repair cycle on (EVERY run counts, the final Full QA too; an operator grant raises the cycle
   * count but never this budget): one repair cycle = its verification run + its own retest (CYCLE_SCANS); the feature's final Full QA = FINAL_SCANS (mandatory, one per completed head);
   * an optional evidence-only revalidation = one retest on the final attempt (REVALIDATION_SCANS). A step is ADMITTED only if its scans fit AND the mandatory final QA still fits after it.
   */
  const CYCLE_SCANS = 2; const FINAL_SCANS = 1; const REVALIDATION_SCANS = 1
  /** The first limit that is already reached (a refusal the ledger would also enforce) or that the step cannot be funded under (admission), or null. `needScans` = the step's own scans + the final QA it must leave room for. */
  function limitReached(v, lim, needScans = CYCLE_SCANS + FINAL_SCANS) {
    if (v.repair.cycles.length >= lim.maxCycles) return { code: 'cycle-limit', reason: 'the repair cycle limit (' + lim.maxCycles + ') is reached' }
    if (v.repair.scans >= lim.maxScans) return { code: 'scan-budget', reason: 'the external Sentry scan budget (' + lim.maxScans + ') is exhausted' }
    if (v.repair.scans + needScans > lim.maxScans) return { code: 'scan-budget', reason: 'the external Sentry scan budget (' + lim.maxScans + ') cannot fund this step and still leave the mandatory final Full QA: ' + v.repair.scans + ' used, ' + needScans + ' needed (an operator grant raises the cycle count, never the scan budget)' }
    const first = v.repair.cycles[0]
    if (first && first.startedAt && now() - Date.parse(first.startedAt) > lim.timeMs) return { code: 'time-limit', reason: 'the repair time limit is exceeded' }
    return null
  }
  const attemptsOf = (v, fp) => v.repair.cycles.filter((c) => c.fingerprints.includes(fp)).length
  const rank = (f) => (SEV[f.severity] || 0)

  /** Restore the workspace to the head candidate after a repair that must not stand (violation, failure, unverified). Best effort, reported. */
  async function restore(headCandidate) {
    try { return await nova.restore({ headCandidate }) } catch (error) { return { ok: false, reason: String(error && error.message || error).slice(0, 160) } }
  }

  /** One bounded repair cycle (and the retest that follows a verified one). */
  async function runCycle({ featureId, findingKeys, retest = true }) {
    const v = view(featureId)
    if (!v.exists) return fail('UNKNOWN_FEATURE', 'no such feature')
    if (v.health !== 'ok') return fail('LEDGER_UNHEALTHY', 'the feature ledger is ' + v.health)
    if (v.completed) return fail('FEATURE_COMPLETED', 'the feature is completed: reopen it (an authenticated authority) before repairing')
    if (v.featureAccepted || v.featureRejected) return fail('FEATURE_CLOSED', 'the feature is accepted or rejected')
    if (v.repair.cycles.some((c) => c.status === 'open')) return fail('CYCLE_OPEN', 'a repair cycle is already open (recover it first)')
    if (v.unresolvedEffects.length || v.escalations.some((e) => !e.resolved)) return fail('HELD', 'an unresolved Sentry effect or an escalation awaits an operator')
    const head = v.baseline
    if (!head) return fail('NO_BASELINE', 'there is no accepted candidate to repair')
    const lim = v.repair.limits || lim0
    const reached = limitReached(v, lim)
    let pool = (findingKeys ? findingKeys.map((k) => v.findings[k]).filter(Boolean) : v.actionableFindings).filter((f) => f.triage && f.triage.class === 'actionable' && ['outstanding', 'still-reproduces'].includes(f.state))
    if (!pool.length) return ok({ outcome: 'nothing-to-repair' })
    pool = pool.sort((a, b) => rank(b) - rank(a) || (a.key < b.key ? -1 : 1))
    if (reached) { escalate(featureId, reached.code, pool.map((f) => f.key).slice(0, 20), reached.reason); return fail('LIMIT_REACHED', reached.reason, { escalated: reached.code }) }
    const exhausted = pool.filter((f) => attemptsOf(v, f.triage.fingerprint) >= lim.maxPerFinding)
    if (exhausted.length) { escalate(featureId, 'recurring-finding', exhausted.map((f) => f.key), 'a finding recurs after ' + lim.maxPerFinding + ' repair attempt(s)'); return fail('LIMIT_REACHED', 'a recurring finding exceeded its repair attempts', { escalated: 'recurring-finding' }) }
    const chosen = pool.slice(0, lim.findingsPerCycle)
    const headInfo = verifier.inspectCandidate(head.candidate)
    const allowance = Triage.repairAllowance({ findings: chosen, graph: headInfo.graph, tree: headInfo.tree, config: norm.config })
    const cycle = v.repair.cycles.length + 1
    const brief = Triage.repairBrief({ findings: chosen, cycle, allowance, config: norm.config })
    const started = verifier.startRepairCycle({ featureId, findingKeys: brief.findingKeys, baseAttemptKey: head.attemptKey, allowanceDigest: sha256([...allowance.allowed].sort().join('\n')), briefDigest: brief.digest })
    if (!started.ok) return started
    const base = { cycle, findingKeys: brief.findingKeys, omittedKeys: brief.omittedKeys }
    let taskId = null
    const end = (outcome, reason, extra = {}) => { const r = verifier.endRepairCycle({ featureId, cycle, outcome, reason, ...extra }); return r.ok ? null : r }
    const abandon = (reason) => { if (taskId) verifier.abandonRepairTask({ featureId, taskId, reason }) }

    // the execution being repaired: the LATEST task of the feature's own work (not a repair task, not the owner) — for a one-task feature that is its
    // first task, as before; for a feature that spans submissions (R2) it is the submission whose request the head candidate last implemented
    const registered = verifier.featureStatus(featureId)
    const cycleTasks = new Set(v.repair.cycles.map((c) => c.taskId).filter(Boolean)); const ownerId = v.owner && v.owner.taskId
    const own = registered && registered.ok ? registered.data.tasks.map((x) => x.taskId).filter((id) => !cycleTasks.has(id) && id !== ownerId) : []
    const originTaskId = own.length ? own[own.length - 1] : (registered && registered.ok && registered.data.tasks.length ? registered.data.tasks[0].taskId : null)
    let res
    try {
      res = await nova.runRepairTask({
        featureId, cycle, brief, originTaskId, headCandidate: head.candidate, budget: { totalRequests: lim.maxRequests, totalTokens: lim.maxTokens }, timeMs: lim.timeMs, key: 'sentry-repair-' + featureId.slice(3, 23) + '-' + cycle,
        onTask: (t) => { taskId = t.taskId; const r = verifier.registerTask(featureId, taskId); if (!r.ok) throw new Error('the repair task could not be registered: ' + r.code); const b = verifier.bindRepairTask({ featureId, cycle, taskId, workspaceDigest: headInfo.treeDigest }); if (!b.ok) throw new Error('the repair task could not be bound: ' + b.code) },
      })
    } catch (error) { res = { status: 'failed', reason: 'facade-error:' + String(error && error.message || error).slice(0, 120) } }
    if (res.status !== 'ready') {
      const outcome = res.status === 'budget-exceeded' ? 'budget-exceeded' : res.status === 'no-change' ? 'no-change' : 'failed'
      const rest = await restore(head.candidate)
      const e = end(outcome, (res.reason || res.status) + (rest.ok === false ? ' (restore failed: ' + rest.reason + ')' : ''), { usage: res.usage }); if (e) return e
      abandon(outcome)
      if (outcome === 'budget-exceeded') escalate(featureId, 'repair-budget-exceeded', brief.findingKeys, 'the repair exceeded its authorized request/token budget')
      return ok({ ...base, outcome, reason: res.reason || res.status, taskId, restored: rest.ok !== false })
    }
    // the produced candidate against the allowance BEFORE any Sentry scan or acceptance
    const candInfo = verifier.inspectCandidate(res.candidate)
    const diff = Scope.diffTrees(headInfo.tree, candInfo.tree)
    const violations = Triage.checkRepairDiff({ diff, allowance, curTree: candInfo.tree })
    const changedPaths = [...diff.added, ...diff.modified, ...diff.renamed.map((r) => r.to)].sort()
    const rc = verifier.recordRepairCandidate({ featureId, cycle, candidate: res.candidate, changedPaths, diffDigest: sha256(JSON.stringify(diff)), violations }); if (!rc.ok) return rc
    if (violations.length) {
      const rest = await restore(head.candidate)
      const onlyNoChange = violations.every((x) => x.code === 'no-change')
      const e = end(onlyNoChange ? 'no-change' : 'allowance-violation', violations.map((x) => x.code).join(','), { violations, changedPaths }); if (e) return e
      abandon('allowance')
      return ok({ ...base, outcome: onlyNoChange ? 'no-change' : 'allowance-violation', violations, taskId, restored: rest.ok !== false })
    }
    return finish({ featureId, cycle, taskId, head, base, usage: res.usage, changedPaths })
  }

  /** The common tail of a cycle: fresh Sentry verification of the new candidate, cycle end, retest, then N04 completion. Re-entrant (a held cycle resumes here). */
  async function finish({ featureId, cycle, taskId, head, base, usage, changedPaths }) {
    const end = (outcome, reason, extra = {}) => { const r = verifier.endRepairCycle({ featureId, cycle, outcome, reason, ...extra }); return r.ok ? null : r }
    const abandon = (reason) => { if (taskId) verifier.abandonRepairTask({ featureId, taskId, reason }) }
    // fresh verification of the NEW candidate: a prior scan can never approve it
    const sv = await shadow.verifyTask({ taskId, featureId })
    // an uncertain/held/unavailable verification is NOT a verdict on the repair: the cycle stays open (workspace and task untouched) and resumes after the operator or Sentry
    if (!sv.ok && ['TASK_HELD', 'HELD_FOR_OPERATOR', 'LEASE_HELD_UNRESOLVED', 'LEASE_HELD', 'SENTRY_UNAVAILABLE', 'SENTRY_BUSY', 'TASK_STATE_REFUSES_SENTRY'].includes(sv.code)) return ok({ ...base, outcome: 'held', code: sv.code, message: sv.message, taskId })
    if (!sv.ok || !sv.data.usable || sv.data.acceptedIntoFeature !== true) {
      const rest = await restore(head.candidate)
      const att = Object.values(view(featureId).attempts).find((x) => x.taskId === taskId)
      const e = end(att ? 'unverified' : 'failed', sv.ok ? 'sentry verification not usable: ' + (sv.data.disposition || '') : 'sentry verification failed: ' + sv.code, { changedPaths, ...(att ? { attemptKey: att.key } : {}) }); if (e) return e
      abandon('unverified')
      return ok({ ...base, outcome: 'unverified', reason: sv.ok ? sv.data.disposition : sv.code, taskId, restored: rest.ok !== false, verification: sv.ok ? null : { code: sv.code, message: sv.message } })
    }
    const attemptKey = sv.data.attemptKey
    const e = end('verified', 'candidate accepted into the feature baseline', { attemptKey, changedPaths, usage }); if (e) return e
    const out = { ...base, outcome: 'verified', taskId, attemptKey, revisionId: sv.data.revisionId, profile: sv.data.profile, changedPaths, completion: null, retest: null }
    // the retest is an effect of the repair task and N01 admits no effect once the task is complete: retest FIRST (once more if the answer was only cannot_tell), complete after
    const open = () => base.findingKeys.filter((k) => ['outstanding', 'still-reproduces', 'retest-inconclusive'].includes(view(featureId).findings[k].state))
    let rt = await verifier.retest({ featureId, attemptKey, findingKeys: open() })
    for (let again = 0; again < 1 && rt.ok; again += 1) {
      const left = open().filter((k) => view(featureId).findings[k].state === 'retest-inconclusive'); if (!left.length) break
      rt = await verifier.retest({ featureId, attemptKey, findingKeys: left })
    }
    out.retest = rt.ok ? { retestKey: rt.data.retestKey, accepted: rt.data.accepted, verdicts: rt.data.verdicts.map((x) => ({ findingKey: x.findingKey, verdict: x.verdict, state: view(featureId).findings[x.findingKey].state })) } : { ok: false, code: rt.code, message: rt.message }
    // revision-aware revalidation: OTHER open findings this revision may have fixed incidentally are offered to ONE more independent retest on the same exact revision, before the task completes
    out.revalidation = inCycleRevalidation === false ? { skipped: 'disabled' } : await revalidate({ featureId, attemptKey, ownKeys: base.findingKeys, changedPaths, primaryAccepted: rt.ok && rt.data.accepted === true && !base.findingKeys.some((k) => view(featureId).findings[k].state === 'retest-inconclusive') })
    const comp = nova.complete ? await nova.complete({ taskId }) : { ok: true }
    out.completion = comp.ok === false ? { ok: false, code: comp.code } : { ok: true }
    return ok(out)
  }

  /**
   * Evidence-only revalidation of open findings that a newly published repair revision may have affected (selection: sentry-revalidation.cjs; signals are reasons to ASK, never proof).
   * It runs inside the already-counted, already-verified cycle and BEFORE the repair task completes (N01 admits no Sentry effect afterwards), as a SEPARATE retest so that a missing
   * verdict for one of these findings can never turn the cycle target's own resolution into an inconclusive one. It never raises a limit (an exhausted scan budget skips it, recorded),
   * never counts as a repair cycle, never acknowledges or suppresses a finding, and never fails the cycle: its outcome is reported, and an inconclusive finding simply stays open.
   */
  async function revalidate({ featureId, attemptKey, ownKeys, changedPaths, primaryAccepted }) {
    try {
      if (!primaryAccepted) return { skipped: 'primary-retest-not-conclusive' }
      const v = view(featureId); const att = v.attempts[attemptKey]
      if (!att) return { skipped: 'unknown-attempt' }
      let graph = null; try { graph = verifier.inspectCandidate(att.candidate).graph } catch { graph = null }
      const sel = Revalidation.selectRevalidation({ findings: Object.values(v.findings), runs: v.runs, changedPaths, graph, headRevisionId: att.revisionId || v.currentRevisionId, exclude: ownKeys })
      const selected = sel.selected.map((x) => ({ findingKey: x.key, reasons: x.reasons }))
      if (!selected.length) return { selected: [], omitted: sel.omitted, skipped: 'nothing-affected' }
      const lim = v.repair.limits || lim0
      // the budget counts EVERY run after a repair began, including the final Full QA, and a grant never raises it: revalidation may spend a scan only if the work that is still
      // unavoidable afterwards (one cycle's verification run + retest per remaining actionable finding that is not being revalidated, then the final QA) still fits
      const asked = new Set(selected.map((x) => x.findingKey))
      const rest = v.actionableFindings.filter((f) => !asked.has(f.key))
      const needCycles = Math.max(0, Math.min(lim.maxCycles - v.repair.cycles.length, Math.ceil(rest.length / Math.max(1, lim.findingsPerCycle))))
      if (v.repair.scans + 1 + 2 * needCycles + 1 > lim.maxScans) return { selected, omitted: sel.omitted, skipped: 'scan-budget' }
      const rt = await verifier.retest({ featureId, attemptKey, findingKeys: selected.map((x) => x.findingKey) })
      if (!rt.ok) return { selected, omitted: sel.omitted, retest: { ok: false, code: rt.code, message: rt.message } }
      return { selected, omitted: sel.omitted, retest: { retestKey: rt.data.retestKey, accepted: rt.data.accepted, verdicts: rt.data.verdicts.map((x) => ({ findingKey: x.findingKey, verdict: x.verdict, state: view(featureId).findings[x.findingKey].state })) } }
    } catch (error) { return { skipped: 'error', message: String(error && error.message || error).slice(0, 160) } }
  }

  // ── evidence-only revalidation (no repair cycle, no new candidate, no new revision) ──────────────────────────────────────────────────────────────────────────────────
  const headOf = (v) => {
    const base = v.baseline && v.attempts[v.baseline.attemptKey] || null
    const same = (x, c) => x && c && x.candidate && x.candidate.candidateId === c.candidateId && x.candidate.snapshotDigest === c.snapshotDigest
    const final = v.completed ? Object.values(v.attempts).filter((x) => x.positionKind === 'feature-final' && same(x, v.completed.headCandidate)).pop() || null : null
    return { base, final, candidate: v.completed ? v.completed.headCandidate : (v.baseline && v.baseline.candidate) || null, revisionId: (final && final.revisionId) || (base && base.revisionId) || v.currentRevisionId || null }
  }
  /** The paths changed by VERIFIED repair cycles after this finding's own evidence (its retest, else its source run): cumulative over several revisions. */
  const changedSinceOf = (v) => (f) => {
    const evidenceSeq = (f.retest && f.retest.seq) || (v.runs[f.runId] && v.runs[f.runId].seq) || 0
    const out = new Set(); for (const c of v.repair.cycles) if (c.outcome === 'verified' && (c.startedSeq || 0) > evidenceSeq) for (const p of c.changedPaths || []) out.add(p)
    return [...out]
  }
  /**
   * READ-ONLY. Which open findings could have been fixed by a revision published after their evidence, and may the Controller ask Sentry about them WITHOUT a repair?
   * `wanted` only when every actionable finding is such a stale one (otherwise something known-current still needs a repair, and the in-cycle revalidation covers the stale ones).
   * The signals (a changed location, a changed transitive import) are reasons to ASK, never proof that anything is fixed.
   */
  function revalidationPlan({ featureId }) {
    const v = view(featureId)
    if (!v.exists || v.health !== 'ok') return { ok: false, wanted: false, reason: 'ledger-not-readable' }
    const none = (reason, extra = {}) => ({ ok: true, wanted: false, reason, stale: [], omitted: [], ...extra })
    if (v.featureAccepted || v.featureRejected) return none('feature-closed')
    if (v.repair.cycles.some((c) => c.status === 'open')) return none('cycle-open')
    if (v.escalations.some((e) => !e.resolved) || v.unresolvedEffects.length) return none('held')
    const head = headOf(v); if (!head.revisionId) return none('no-head-revision')
    const open = (v.blockingFindings || []).filter((f) => ['outstanding', 'still-reproduces', 'retest-inconclusive'].includes(f.state))
    let graph = null; try { if (head.candidate) graph = verifier.inspectCandidate(head.candidate).graph } catch { graph = null }
    const sel = Revalidation.selectRevalidation({ findings: open, runs: v.runs, headRevisionId: head.revisionId, graph, changedSince: changedSinceOf(v), exclude: [] })
    const staleKeys = new Set(sel.selected.map((x) => x.key))
    const needsRepair = (v.actionableFindings || []).filter((f) => !staleKeys.has(f.key))
    const lim = v.repair.limits || lim0
    const needScans = REVALIDATION_SCANS + (v.finalDone ? 0 : FINAL_SCANS)
    const fits = !v.repair.limits || v.repair.scans + needScans <= lim.maxScans
    const wanted = sel.selected.length > 0 && (v.actionableFindings || []).length > 0 && needsRepair.length === 0
    return { ok: true, wanted, reason: wanted ? 'stale-actionable-findings-only' : sel.selected.length ? 'a-known-current-finding-needs-repair' : 'nothing-affected', stale: sel.selected.map((x) => ({ findingKey: x.key, reasons: x.reasons })), omitted: sel.omitted, headRevisionId: head.revisionId, completed: Boolean(v.completed), finalDone: Boolean(v.finalDone), needScans, scansUsed: v.repair.scans, maxScans: lim.maxScans, fits }
  }
  /**
   * Independent retest of stale findings on the CURRENT, UNCHANGED head candidate, carried by the accepted FINAL QA attempt of the feature owner (the only open N01 task that may carry a
   * Sentry effect on the head candidate: a repair task is complete by then). No repair task, no new candidate, no new revision, no cycle count. The ledger's existing retest contracts
   * apply unchanged: revision- and content-bound, exactly-once (retest_planned -> run-retest effect -> retest_concluded; an interrupted one is resumed, an ambiguous start reconciled, never
   * replayed), only an accepted `no_longer_reproduces` closes a finding, anything else stays open. Nothing is acknowledged.
   */
  async function revalidateEvidenceOnly({ featureId }) {
    const plan = revalidationPlan({ featureId })
    if (!plan.ok) return fail('LEDGER_UNHEALTHY', 'the feature ledger is not readable')
    if (!plan.wanted) return ok({ outcome: 'not-wanted', reason: plan.reason })
    const v = view(featureId); const head = headOf(v)
    if (!head.final || !head.final.conclusion || head.final.conclusion.disposition !== 'evidence-accepted') return fail('FINAL_QA_NOT_ACCEPTED', 'the evidence-only revalidation is carried by the accepted final QA attempt of the head candidate')
    if (!plan.fits) { escalate(featureId, 'scan-budget', plan.stale.map((x) => x.findingKey).slice(0, 20), 'an evidence-only revalidation needs ' + plan.needScans + ' scan(s) but only ' + (plan.maxScans - plan.scansUsed) + ' remain'); return ok({ outcome: 'skipped', code: 'scan-budget', stale: plan.stale }) }
    const keys = plan.stale.map((x) => x.findingKey).slice(0, Revalidation.RETEST_MAX)
    const rt = await verifier.retest({ featureId, attemptKey: head.final.key, findingKeys: keys })
    if (!rt.ok) {
      if (!['TASK_STATE_REFUSES_SENTRY', 'SCAN_BUDGET_EXHAUSTED', 'STALE_CANDIDATE', 'NO_FINDINGS_TO_RETEST'].includes(rt.code)) return rt   // held / unavailable: the caller waits, nothing is decided
      escalate(featureId, 'retest-inconclusive', keys, 'an evidence-only revalidation could not be completed: ' + rt.code)
      return ok({ outcome: 'refused', code: rt.code, message: rt.message, stale: plan.stale })
    }
    return ok({ outcome: 'revalidated', retestKey: rt.data.retestKey, accepted: rt.data.accepted, revisionId: rt.data.revisionId, stale: plan.stale, verdicts: rt.data.verdicts.map((x) => ({ findingKey: x.findingKey, verdict: x.verdict, state: view(featureId).findings[x.findingKey].state })) })
  }

  /** Resume a cycle left open by a held/unavailable verification (after the operator released the hold or Sentry is back). Never re-runs the executor. */
  async function resumeCycle({ featureId }) {
    const v = view(featureId); const c = v.repair.cycles.find((x) => x.status === 'open')
    if (!c) return fail('NO_OPEN_CYCLE', 'there is no open repair cycle')
    if (!c.taskId || !c.candidate) return fail('CYCLE_NOT_RESUMABLE', 'the cycle never produced a candidate: recover it (it is abandoned, never replayed)')
    if (c.violations && c.violations.length) return fail('CYCLE_NOT_RESUMABLE', 'the cycle\'s candidate violated the allowance')
    return finish({ featureId, cycle: c.cycle, taskId: c.taskId, head: v.baseline, base: { cycle: c.cycle, findingKeys: c.findingKeys, omittedKeys: [] }, usage: null, changedPaths: c.changedPaths || [] })
  }

  /** Repair until no actionable finding is left, or a limit/escalation stops it. Never loops past the ledger's own bounds. */
  async function settle({ featureId, maxIterations }) {
    const steps = []
    const cap = maxIterations || (lim0.maxCycles + 2)
    for (let i = 0; i < cap; i += 1) {
      const v = view(featureId)
      if (v.escalations.some((e) => !e.resolved)) { steps.push({ stopped: 'escalation' }); break }
      const head = v.baseline
      // every actionable finding is a STALE one (a later revision may have fixed it): ask Sentry on the unchanged head candidate (evidence-only) BEFORE spending a repair cycle on code that may already be correct
      if (!v.completed) {
        const rp = revalidationPlan({ featureId })
        if (rp.ok && rp.wanted && rp.fits) { steps.push({ stopped: 'revalidate', stale: rp.stale.length }); break }
        if (rp.ok && rp.wanted && !rp.fits) steps.push({ note: 'revalidation-skipped', code: 'scan-budget', stale: rp.stale.length })
      }
      // an inconclusive retest of a finding that is still actionable is asked again (bounded by the scan budget), not "repaired"
      const inconclusive = Object.values(v.findings).filter((f) => f.state === 'retest-inconclusive' && f.triage && f.triage.class === 'actionable' && head && f.retest && f.retest.revisionId === (v.attempts[head.attemptKey] || {}).revisionId)
      if (inconclusive.length && !v.actionableFindings.length) {
        const lim = v.repair.limits || lim0
        const reached = limitReached(v, lim, REVALIDATION_SCANS + FINAL_SCANS)
        if (reached) { escalate(featureId, reached.code, inconclusive.map((f) => f.key), reached.reason); steps.push({ stopped: reached.code }); break }
        const rt = await verifier.retest({ featureId, attemptKey: head.attemptKey, findingKeys: inconclusive.map((f) => f.key).slice(0, 12) })
        steps.push({ retest: rt.ok ? { accepted: rt.data.accepted } : { code: rt.code } })
        if (!rt.ok) { if (['TASK_STATE_REFUSES_SENTRY', 'SCAN_BUDGET_EXHAUSTED'].includes(rt.code)) escalate(featureId, 'retest-inconclusive', inconclusive.map((f) => f.key), 'a retest could not be completed: ' + rt.code); break }
        continue
      }
      if (!v.actionableFindings.length) { steps.push({ stopped: 'settled' }); break }
      const r = await runCycle({ featureId })
      steps.push(r.ok ? { cycle: r.data.cycle, outcome: r.data.outcome } : { code: r.code })
      if (!r.ok) break
      if (r.data.outcome === 'nothing-to-repair') break
    }
    return ok({ steps, status: verifier.featureStatus(featureId).data })
  }

  /** After a crash: an open cycle is closed as abandoned (never replayed), its task abandoned, the workspace restored. */
  async function recoverOpenCycle(featureId) {
    const v = view(featureId); const c = v.repair.cycles.find((x) => x.status === 'open')
    if (!c) return ok({ recovered: false })
    const head = v.baseline
    if (head) await restore(head.candidate)
    const e = verifier.endRepairCycle({ featureId, cycle: c.cycle, outcome: 'abandoned', reason: 'the Controller restarted during the cycle' }); if (!e.ok) return e
    if (c.taskId && !v.accepted.some((x) => x.taskId === c.taskId)) { try { if (nova.cancel) await nova.cancel({ taskId: c.taskId }) } catch { /* the task may be terminal */ } verifier.abandonRepairTask({ featureId, taskId: c.taskId, reason: 'cycle abandoned after a restart' }) }
    return ok({ recovered: true, cycle: c.cycle })
  }

  /**
   * An actionable finding reported AFTER the feature was completed (the final Full QA's) can only be repaired in a REOPENED feature. The Controller (a trusted authority) reopens it, but only
   * while the SAME repair limits allow another cycle; at a limit the finding is escalated to an operator instead (the authenticated gate decides: grant a cycle, or reject). It repairs
   * nothing by itself: the next settle runs the bounded cycle, and the completed->final QA path then repeats on the new final candidate (the existing, tested reopen path).
   */
  function reopenForRepair({ featureId }) {
    const v = view(featureId)
    if (!v.exists || v.health !== 'ok') return fail('LEDGER_UNHEALTHY', 'the feature ledger is not readable')
    if (!v.completed || v.featureAccepted || v.featureRejected) return ok({ outcome: 'not-completed' })
    if (v.repair.cycles.some((c) => c.status === 'open')) return ok({ outcome: 'cycle-open' })
    if (v.escalations.some((e) => !e.resolved)) return ok({ outcome: 'escalated' })
    const pool = v.actionableFindings.filter((f) => f.triage && f.triage.class === 'actionable' && ['outstanding', 'still-reproduces'].includes(f.state))
    if (!pool.length) return ok({ outcome: 'nothing-to-repair' })
    const reached = limitReached(v, v.repair.limits || lim0)
    if (reached) { escalate(featureId, reached.code, pool.map((f) => f.key).slice(0, 20), reached.reason); return ok({ outcome: 'escalated', code: reached.code }) }
    const r = verifier.reopenFeature({ featureId, authority: { kind: 'controller' }, reason: 'the final QA reported ' + pool.length + ' actionable finding(s): reopened for a bounded repair' })
    return r.ok ? ok({ outcome: 'reopened', findings: pool.length }) : r
  }

  return Object.freeze({ runCycle, resumeCycle, settle, recoverOpenCycle, reopenForRepair, revalidationPlan, revalidateEvidenceOnly, policy: norm.config })
}

module.exports = { createRepairController }

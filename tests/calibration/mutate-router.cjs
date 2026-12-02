'use strict'
// Mutation check of the router's invariants (reproducible: node tests/calibration/mutate-router.cjs [name-regexp]): each mutation must be CAUGHT (at least one suite fails); the file is always restored.
const fs = require('fs'); const cp = require('child_process'); const path = require('path')
const root = require('path').join(__dirname, '..', '..')
const SUITES = ['tests/NexusNovaRouter.Core.Tests.cjs', 'tests/NexusNovaRouter.Tests.cjs', 'tests/NexusNovaRouter.Recovery.Tests.cjs']
const RS = 'tests/NexusNovaRealStrategies.Tests.cjs'; const R = 'config/nexus/strategy-router.cjs'; const PO = 'config/nexus/strategy-policy.cjs'; const F = 'config/nexus/nova-foundation.cjs'; const CL = 'config/nexus/strategy-classifier.cjs'
const M = [
  ['M1 router: a held task is routed (escapes its hold)', R, "if (view.state === 'held') return fail('TASK_HELD'", "if (false) return fail('TASK_HELD'"],
  ['M2 router: unresolved operations do not block routing', R, "if (view.effects.some((e) => e.state === 'held' || e.state === 'intended')) return fail('TASK_NOT_ROUTABLE'", "if (false) return fail('TASK_NOT_ROUTABLE'"],
  ['M3 router: a second classification may be bought after one was paid for', R, "} else if (ledger.length > 0 || prior) {", "} else if (false) {"],
  ['M4 router: the classifier scope is not reserved before the call', R, "if (!classifierScopeExists) { try { host.ensureScope('ns-budget-classifier'", "if (false) { try { host.ensureScope('ns-budget-classifier'"],
  ['M5 router: scopes are not allocated from the recorded decision on replay', R, "try { ensureScopes(host, view, existing) } catch (error) { return fail('BUDGET_INVALID', 'The decided strategy\\'s budget scopes could not be allocated: ' + clip(error && error.message, 160)) }\n      stats.replays += 1", "stats.replays += 1"],
  ['M6 router: a decision of another task counts as the decision', R, "e.payload.taskId === view.taskId && e.payload.attemptId === attemptId", "true"],
  ['M7 router: Stage B affordability ignores availability', R, "STRATEGIES.filter((s) => availability[s] && availability[s].available).map((s) => policyModule.fitResources", "STRATEGIES.map((s) => policyModule.fitResources"],
  ['M8 policy: an inadequate strategy is admissible', PO, "if (q.level === 'inadequate') reasons.push('inadequate: ' + q.reasons.join('; '))", ""],
  ['M9 policy: Parallel without a confirmed structure', PO, "if (strategy === 'parallel' && cfg.parallel.requiresConfirmation && !input.confirmed)", "if (false)"],
  ['M10 policy: no required saving for Parallel', PO, "if (p > best * (1 - cfg.parallel.minSavingFraction))", "if (false)"],
  ['M11 policy: a strategy may exceed the remaining budget', PO, "if (minTotal[dim] > remaining[dim]) return { ok: false", "if (false) return { ok: false"],
  ['M12 policy: the reviewer is not reserved', PO, "roles.push({ role: 'reviewer', min: s.reviewer, preferred: s.reviewer })", ""],
  ['M13 foundation: verify ignores a routing mismatch', F, "if (!router.consistent(view, router.decisionOf(view))) return fail('ROUTING_MISMATCH'", "if (false) return fail('ROUTING_MISMATCH'"],
  ['M14 foundation: the adaptive run skips the caller revision check', F, "let view = viewOf(input.taskId)\n    const stale = revisionOk(view, input.expectedRevision); if (stale) return stale\n    const routed", "let view = viewOf(input.taskId)\n    const routed"],
  ['M15 foundation: the adaptive host accepts a per-role budget', F, "if (Object.keys(b).some((k) => !['totalRequests', 'totalTokens'].includes(k))) return fail('USAGE'", "if (false) return fail('USAGE'"],
  ['M16 classifier: a dependency cycle is accepted', CL, "if (reaches(deps, d, c.id)) return { ok: false, reason: 'dependency-cycle' }", ""],
  ['M17 classifier: an unsafe path is accepted', CL, "if (normalized.some((n) => n === null)) return { ok: false, reason: 'component-path-unsafe'", "if (false) return { ok: false, reason: 'component-path-unsafe'", [RS]],
  ['M24 classifier: a home-relative path is a normal relative path', CL, "  if (s.startsWith('~')) return null\n", "", [RS]],
  ['M25 classifier: a .. is accepted after the ./ prefix is removed', CL, "  if (!safeRelPath(s)) return null\n", "  if (!safeRelPath(s.replace(/\\.\\.\\//g, ''))) return null\n", [RS]],
  ['M26 classifier: a directory path is still refused', CL, "while (s.length > 1 && s.endsWith('/')) { s = s.slice(0, -1); dir = true }", "", [RS]],
  ['M27 router: the refusal detail is not shown in the routing view', R, "reasonDetail: cls.reasonDetail || null, ", "", [RS]],
  ['M18 foundation: the decided kind is not used for verification readiness (always the host kind)', F, "if (view.state === 'executing' && STRATEGY_KINDS.has(kind)) {", "if (false) {"],
  ['M19 policy: the grounded-risk override is always on (the 1.2.0 default ignored)', PO, "const keepGroundedRisk = Boolean(cfg && cfg.classification && cfg.classification.groundedRiskOverride === true)", "const keepGroundedRisk = true"],
  ['M20 policy: the default configuration turns the override back on', PO, "classification: Object.freeze({ groundedRiskOverride: false })", "classification: Object.freeze({ groundedRiskOverride: true })"],
  ['M21 router: the policy configuration is not passed to the classification profile', R, "policyModule.profileFromClassification(classification, profileA, cfg)", "policyModule.profileFromClassification(classification, profileA)"],
  ['M22 policy: the override (when on) keeps difficulty but not the planning need', PO, "if (keepGroundedRisk && base && base.planningNeed === 'required' && planningNeed !== 'required') { planningNeed = 'required'; overrides.push('planningNeed') }", ""],
  ['M23 policy: the previous configuration is not replayable (override flag ignored)', PO, "const PREVIOUS = Object.freeze({ '1.1.1': Object.freeze({ version: 'nexus.strategy-policy/1.1.1', classification: Object.freeze({ groundedRiskOverride: true }) }) })", "const PREVIOUS = Object.freeze({ '1.1.1': Object.freeze({ version: 'nexus.strategy-policy/1.1.1', classification: Object.freeze({ groundedRiskOverride: false }) }) })"],
]
// a mutation must never outlive the process; a red suite would "catch" everything; a timeout is not a kill
let applied = null
const restore = () => { if (applied) { try { fs.writeFileSync(applied.path, applied.original) } catch { /* nothing more to do */ } applied = null } }
process.on('exit', restore); for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restore(); process.exit(130) }); process.on('uncaughtException', (e) => { restore(); console.error(e); process.exit(1) })
const runSuite = (s) => cp.spawnSync(process.execPath, [path.join(root, s)], { cwd: root, encoding: 'utf8', timeout: 300000 })
let escaped = 0; let inconclusive = 0; let missing = 0
const only = process.argv[2] ? new RegExp(process.argv[2]) : null
const selected = M.filter(([name]) => !only || only.test(name))
if (process.env.NEXUS_MUTATION_DRY === '1') { for (const [name, file, from] of selected) console.log((fs.readFileSync(path.join(root, file), 'utf8').includes(from) ? 'anchor ok  ' : 'ANCHOR MISSING: ') + name); process.exit(0) }
const used = new Set(); for (const [, , , , so] of selected) for (const s of so || SUITES) used.add(s)
const red = [...used].filter((s) => runSuite(s).status !== 0)
if (red.length) { console.log('BASELINE RED (nothing was mutated): ' + red.join(', ')); process.exit(2) }
console.log('baseline green: ' + used.size + ' suites')
for (const [name, file, from, to, suitesOnly] of selected) {
  const p = path.join(root, file); const original = fs.readFileSync(p, 'utf8')
  if (!original.includes(from)) { console.log('ANCHOR MISSING: ' + name); missing += 1; continue }
  applied = { path: p, original }; fs.writeFileSync(p, original.replace(from, to))
  const caught = []; let timedOut = null
  try { for (const s of (suitesOnly || SUITES)) { const r = runSuite(s); if (r.error || r.status === null) { timedOut = [path.basename(s), r.signal, r.error && r.error.code].join('/'); break } if (r.status !== 0) { caught.push(path.basename(s)); break } } } finally { restore() }
  if (timedOut) { inconclusive += 1; console.log('INCONCLUSIVE ' + name + ' (no exit code: ' + timedOut + ')') }
  else if (caught.length) console.log('CAUGHT  ' + name + '  by ' + caught.join(', ')); else { escaped += 1; console.log('ESCAPED ' + name) }
}
console.log('escaped: ' + escaped + ', stale anchors: ' + missing + ', inconclusive: ' + inconclusive)
process.exit(escaped || missing || inconclusive ? 1 : 0)

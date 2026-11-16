'use strict'
// Mutation check of the router's invariants (reproducible: node tests/calibration/mutate-router.cjs [name-regexp]): each mutation must be CAUGHT (at least one suite fails); the file is always restored.
const fs = require('fs'); const cp = require('child_process'); const path = require('path')
const root = require('path').join(__dirname, '..', '..')
const SUITES = ['tests/NexusNovaRouter.Core.Tests.cjs', 'tests/NexusNovaRouter.Tests.cjs', 'tests/NexusNovaRouter.Recovery.Tests.cjs']
const R = 'config/nexus/strategy-router.cjs'; const PO = 'config/nexus/strategy-policy.cjs'; const F = 'config/nexus/nova-foundation.cjs'; const CL = 'config/nexus/strategy-classifier.cjs'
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
  ['M17 classifier: an unsafe path is accepted', CL, "return { ok: false, reason: 'component-path-unsafe' }", "void 0"],
  ['M18 foundation: the decided kind is not used for verification readiness (always the host kind)', F, "if (view.state === 'executing' && STRATEGY_KINDS.has(kind)) {", "if (false) {"],
  ['M19 policy: the grounded-risk override is always on (the 1.2.0 default ignored)', PO, "const keepGroundedRisk = Boolean(cfg && cfg.classification && cfg.classification.groundedRiskOverride === true)", "const keepGroundedRisk = true"],
  ['M20 policy: the default configuration turns the override back on', PO, "classification: Object.freeze({ groundedRiskOverride: false })", "classification: Object.freeze({ groundedRiskOverride: true })"],
  ['M21 router: the policy configuration is not passed to the classification profile', R, "policyModule.profileFromClassification(classification, profileA, cfg)", "policyModule.profileFromClassification(classification, profileA)"],
  ['M22 policy: the override (when on) keeps difficulty but not the planning need', PO, "if (keepGroundedRisk && base && base.planningNeed === 'required' && planningNeed !== 'required') { planningNeed = 'required'; overrides.push('planningNeed') }", ""],
  ['M23 policy: the previous configuration is not replayable (override flag ignored)', PO, "const PREVIOUS = Object.freeze({ '1.1.1': Object.freeze({ version: 'nexus.strategy-policy/1.1.1', classification: Object.freeze({ groundedRiskOverride: true }) }) })", "const PREVIOUS = Object.freeze({ '1.1.1': Object.freeze({ version: 'nexus.strategy-policy/1.1.1', classification: Object.freeze({ groundedRiskOverride: false }) }) })"],
]
let escaped = 0
const only = process.argv[2] ? new RegExp(process.argv[2]) : null
for (const [name, file, from, to] of M) {
  if (only && !only.test(name)) continue
  const p = path.join(root, file); const original = fs.readFileSync(p, 'utf8')
  if (!original.includes(from)) { console.log('ANCHOR MISSING: ' + name); escaped += 1; continue }
  fs.writeFileSync(p, original.replace(from, to))
  const caught = []
  try { for (const s of SUITES) { const r = cp.spawnSync(process.execPath, [path.join(root, s)], { cwd: root, encoding: 'utf8', timeout: 300000 }); if (r.status !== 0) { caught.push(path.basename(s)); break } } } finally { fs.writeFileSync(p, original) }
  console.log((caught.length ? 'CAUGHT  ' : 'ESCAPED ') + name + (caught.length ? '  by ' + caught.join(', ') : ''))
  if (!caught.length) escaped += 1
}
console.log('escaped mutants: ' + escaped)
process.exit(escaped ? 1 : 0)

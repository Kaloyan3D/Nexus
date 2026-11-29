'use strict'

/**
 * nexus/strategy-policy — the explicit, explainable, configurable decision policy of the Nova strategy router. PURE: no IO, no clock,
 * no model call, no process state. Same inputs, same decision.
 *
 * ORDER OF REASONING (each step is recorded in the decision so it can be audited):
 *   1. HARD CONSTRAINTS. A strategy is removed (with its reasons) if it is not AVAILABLE (route/role eligibility, composition gates,
 *      platform capability, attested protection) or its minimum resources cannot be carved from the task's authorized budget after the
 *      classifier's reservation. Verification (N03 deterministic checks + the independent reviewer) is required for EVERY strategy, so its
 *      reviewer scope is part of every strategy's minimum. Correctness and verification are constraints, never trade-offs.
 *   2. QUALITY ADMISSIBILITY. Among the available strategies, those expected to be able to do the task: `inadequate` strategies are removed
 *      (Parallel without at least two genuinely concurrent, decoupled components; Simple for a task that REQUIRES planning and is not small),
 *      `risky` ones stay but are penalised (`riskyMultiplier`). These are ordinal judgments on the assessed profile, not probabilities.
 *   3. COST. For the admissible ones: expected tokens and seconds from a small table built from previous benchmark measurements (preliminary
 *      evidence, labelled as such, configurable) folded into ONE cost with a stated exchange rate (`secondsPerKiloToken`). Provider-reported
 *      tokens are tokens, not money: subscription pricing is unknown and stays unknown. The cheapest wins; ties go to the simpler strategy.
 *   4. PARALLEL MARGIN. Parallel is chosen only when it beats the best sequential strategy by `parallel.minSavingFraction` after planner
 *      latency, worker start-up, integration and verification overhead (the earlier empirical evidence showed Parallel slower and costlier on
 *      small tasks), and only when `parallel.requiresConfirmation` is satisfied (a model-assisted assessment confirmed the structure).
 *
 * "Clear" means a deterministic rule on GROUNDED signals decides without any model call (see `clarity`). Anything else is ambiguous and the
 * router may buy ONE bounded classification (Stage B); its structured answer becomes a better `profile` that goes through the same steps.
 * The classifier's recommendation is an input; its self-reported confidence is recorded and never used as a probability.
 */

const crypto = require('node:crypto')
const C = require('./contracts.cjs')

const POLICY_VERSION = 'nexus.strategy-policy/1.2.0'
const STRATEGIES = Object.freeze(['simple', 'complex', 'parallel'])   // tie-break order: the simplest sufficient strategy wins
const SIZES = Object.freeze(['xs', 's', 'm', 'l', 'xl'])
const sizeRank = (s) => SIZES.indexOf(s)

const DEFAULTS = Object.freeze({
  version: POLICY_VERSION,
  // PRELIMINARY EVIDENCE, not universal constants. Sources: docs/architecture/NEXUS-NOVA-COMPLEX-REPORT.md §8 (orchestrator 2 calls, 3K-10K tokens, 20-40 s;
  // bug fix worker 11K tokens / 6 requests) and NEXUS-NOVA-PARALLEL-REPORT.md §10 (heavy three-module task: Complex 100 s / 32K worker tokens; Parallel
  // 64-123 s / 74K-96K; each extra worker pays its own fixed session cost; planner 10 s / 3K tokens). Work per component, not per task.
  sizes: Object.freeze({ xs: { tokens: 4000, seconds: 12 }, s: { tokens: 7000, seconds: 22 }, m: { tokens: 11000, seconds: 33 }, l: { tokens: 20000, seconds: 60 }, xl: { tokens: 40000, seconds: 120 } }),
  overhead: Object.freeze({
    review: { tokens: 3000, seconds: 20 },
    complexOrchestrator: { tokens: 6000, seconds: 20 },
    parallelOrchestrator: { tokens: 6000, seconds: 15 },
    workerFixed: { tokens: 10000, seconds: 20 },
    integration: { tokens: 1500, seconds: 8 },
    startupSeconds: 5,
  }),
  // One tunable exchange rate between the two things the user feels: wall-clock time and quota. 0.5 s per 1,000 tokens means 100K tokens are
  // weighed like 50 s. It is a judgment, recorded in every decision; it is NOT a price (subscription pricing is unknown).
  exchange: Object.freeze({ secondsPerKiloToken: 0.5 }),
  riskyMultiplier: 1.5,
  parallel: Object.freeze({ minSavingFraction: 0.2, maxConcurrent: 3, maxComponents: 6, requiresConfirmation: true }),
  // resources each strategy needs, carved out of the parent budget (requests are admitted model calls; tokens are N02 upper-bound units)
  shapes: Object.freeze({
    classifier: { requests: 1, tokens: 18000 },
    reviewer: { requests: 1, tokens: 40000 },
    simple: { worker: { min: { requests: 12, tokens: 200000 }, preferred: { requests: 24, tokens: 400000 } } },
    complex: { orchestrator: { min: { requests: 3, tokens: 40000 }, preferred: { requests: 4, tokens: 80000 } }, worker: { min: { requests: 12, tokens: 200000 }, preferred: { requests: 24, tokens: 400000 } } },
    // perNode: the first live Parallel baselines died on `requests-exhausted` in node scopes with 12 requests per node; the earlier heavy-module campaign needed ~14 per node (57 requests / 4 nodes), so the PREFERRED allowance is 24 (the minimum is unchanged)
    parallel: { orchestrator: { min: { requests: 4, tokens: 60000 }, preferred: { requests: 4, tokens: 120000 } }, perNode: { min: { requests: 8, tokens: 120000 }, preferred: { requests: 24, tokens: 400000 } }, minNodes: 2 },
  }),
  // A cheaper strategy may stand in for the preferred one only if it is still ADMISSIBLE (never `inadequate`): that rule is structural (quality()).
  // When a decision needs a model-assisted assessment and none is available, the deterministic ranking applies with Parallel excluded (it needs a confirmed structure).
  // How a classification may change the grounded assessment. `groundedRiskOverride: false` (1.2.0): the classifier's difficulty / planning assessment is used as given. `true` (1.1.x, see PREVIOUS):
  // a risk the task text itself states (architectural wording over >=3 components) is kept and the classifier may only RAISE it. Changed in 1.2.0 on calibration evidence (router calibration report).
  classification: Object.freeze({ groundedRiskOverride: false }),
  clarity: Object.freeze({ simpleMaxComponents: 2, simpleMaxItems: 3, simpleMaxSize: 'm', complexMinComponents: 3, complexMinSize: 'm' }),
})

const POSITIVE = (n) => Number.isFinite(n) && n > 0
/** Merge overrides over the defaults. Unknown keys and invalid values are refused (a typo must not silently change the policy). */
function normalizeConfig(overrides) {
  const cfg = JSON.parse(JSON.stringify(DEFAULTS))
  const problems = []
  const merge = (target, source, at) => {
    for (const [key, value] of Object.entries(source || {})) {
      if (!(key in target)) { problems.push('unknown policy key ' + at + key); continue }
      if (value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object') merge(target[key], value, at + key + '.')
      else if (typeof value !== typeof target[key]) problems.push('invalid type for ' + at + key)
      else target[key] = value
    }
  }
  // `ceiling` (the most one worker scope may be given) is optional: absent, the allocation and the policy digest are what they always were
  const { ceiling, ...rest } = overrides || {}
  merge(cfg, rest, '')
  if (ceiling !== undefined) { if (ceiling && Number.isSafeInteger(ceiling.requests) && ceiling.requests > 0 && Number.isSafeInteger(ceiling.tokens) && ceiling.tokens > 0) cfg.ceiling = { requests: ceiling.requests, tokens: ceiling.tokens }; else problems.push('ceiling needs positive integer requests and tokens') }
  if (!POSITIVE(cfg.exchange.secondsPerKiloToken)) problems.push('exchange.secondsPerKiloToken must be positive')
  if (!(cfg.riskyMultiplier >= 1)) problems.push('riskyMultiplier must be >= 1')
  if (!(cfg.parallel.minSavingFraction >= 0 && cfg.parallel.minSavingFraction < 1)) problems.push('parallel.minSavingFraction must be in [0,1)')
  if (!Number.isInteger(cfg.parallel.maxConcurrent) || cfg.parallel.maxConcurrent < 2 || cfg.parallel.maxConcurrent > 4) problems.push('parallel.maxConcurrent must be 2..4')
  if (!Number.isInteger(cfg.parallel.maxComponents) || cfg.parallel.maxComponents < 2 || cfg.parallel.maxComponents > 8) problems.push('parallel.maxComponents must be 2..8')
  for (const [name, s] of Object.entries(cfg.sizes)) if (!SIZES.includes(name) || !POSITIVE(s.tokens) || !POSITIVE(s.seconds)) problems.push('invalid size entry ' + name)
  return { ok: problems.length === 0, problems, config: Object.freeze(cfg), digest: C.digest(cfg) }
}

// ── profile ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function sizeOfComponent(component, signals) {
  if (component.existing) { const loc = component.loc; return loc <= 150 ? 's' : loc <= 600 ? 'm' : loc <= 2000 ? 'l' : 'xl' }
  // a deliverable that does not exist yet: the specification text per named deliverable is the only evidence of its size
  const per = signals.task.specChars / Math.max(1, signals.structure.components.length)
  return per < 250 ? 's' : per < 700 ? 'm' : per < 1600 ? 'l' : 'xl'
}

/** Topological levels of the component graph (edge = depends on). A cycle is collapsed into its members' common level so it counts as ONE chain. */
function levelsOf(components) {
  const byId = new Map(components.map((c) => [c.id, c]))
  const level = new Map(); const visiting = new Set(); let cyclic = false
  const visit = (id) => {
    if (level.has(id)) return level.get(id)
    if (visiting.has(id)) { cyclic = true; return 0 }
    visiting.add(id)
    let l = 0
    for (const d of byId.get(id).deps) if (byId.has(d)) l = Math.max(l, visit(d) + 1)
    visiting.delete(id); level.set(id, l); return l
  }
  for (const c of components) visit(c.id)
  const population = new Map()
  for (const l of level.values()) population.set(l, (population.get(l) || 0) + 1)
  return { level, width: components.length ? Math.max(...population.values()) : 0, depth: population.size, cyclic }
}

/** The assessed task profile from GROUNDED signals only (Stage A). Unknowns are listed, never guessed away. */
function profileFromSignals(signals) {
  const unknowns = []
  let comps = signals.structure.components.map((c) => ({ id: c.id, size: sizeOfComponent(c, signals), existing: c.existing, deps: signals.structure.edges.filter((e) => e.from === c.id).map((e) => e.to) }))
  const cues = signals.task.cues
  if (cues.singleFix > 0 && comps.length <= 1) comps = comps.map((c) => ({ ...c, size: sizeRank(c.size) > 1 ? 's' : c.size }))
  if (comps.length === 0) comps = [{ id: 'task', size: signals.task.specChars < 400 ? 's' : signals.task.specChars < 1200 ? 'm' : 'l', existing: false, deps: [], synthetic: true }]
  const { width, depth, cyclic } = levelsOf(comps)
  const depsKnown = signals.structure.depsKnown || comps.length <= 1
  if (!depsKnown) unknowns.push('dependencies-between-components-unknown')
  if (signals.workspace.truncated) unknowns.push('workspace-larger-than-the-scan-bound')
  const edges = signals.structure.edges
  // coupling = how likely concurrent work is to collide. A dependency edge alone is NOT coupling (Parallel orders dependent nodes after their inputs);
  // what is: cycles, nothing left to run side by side, long branching chains, or more edges than components.
  const coupling = !depsKnown ? 'unknown' : (cyclic || (comps.length >= 2 && width < 2)) ? 'high' : (depth >= 3 || edges.length > comps.length) ? 'medium' : 'low'
  const difficulty = cues.architecture > 0 ? 'high' : cues.singleFix > 0 && comps.length <= 1 ? 'low' : 'unknown'
  const planningNeed = cues.architecture > 0 && comps.length >= 3 ? 'required' : comps.length <= 1 && cues.architecture === 0 && cues.design === 0 ? 'none' : (cues.design > 0 || comps.length >= 3) ? 'helpful' : 'unknown'
  return { source: 'signals', components: comps, width, depth, coupling, difficulty, planningNeed, size: totalSize(comps), depsKnown, unknowns, declaredDeliverables: signals.task.declaredUnits.length, items: signals.task.items }
}

function totalSize(components) {
  const t = components.reduce((n, c) => n + DEFAULTS.sizes[c.size].tokens, 0)
  return t <= 5500 ? 'xs' : t <= 9000 ? 's' : t <= 16000 ? 'm' : t <= 32000 ? 'l' : 'xl'
}

/** A classifier answer (already schema-validated by strategy-classifier) turned into the same profile shape. */
function profileFromClassification(c, base, cfg) {
  const comps = c.components.map((x) => ({ id: x.id, size: x.size, existing: null, deps: x.dependsOn.slice() }))
  const { width, depth, cyclic } = levelsOf(comps)
  // the classifier cannot widen what the workspace GROUNDS: where the import graph shows coupling the profile keeps it
  const groundedCoupled = base && base.depsKnown && base.coupling === 'high'
  // Correctness is a hard constraint, so an unsupported answer cannot talk the policy OUT of a risk the task itself states: where the grounded signals
  // already say the task is architectural ('high' difficulty, planning 'required': the task text asks to refactor/migrate/restructure across several
  // components) the profile keeps that, and a classifier may only RAISE the assessment. It never lowers it. This is a CONSERVATIVE DESIGN CHOICE (correctness is a
  // constraint, cost is a trade-off), not a measured improvement: it was added in 1.1.0 after a live run seemed to show a single worker failing the coupled-refactor
  // task, and that evidence was later voided (the hidden acceptance asserted something its README did not state). What it costs is reported with the corrected rerun.
  const overrides = []
  let difficulty = c.difficulty; let planningNeed = c.planningNeed
  const keepGroundedRisk = Boolean(cfg && cfg.classification && cfg.classification.groundedRiskOverride === true)
  if (keepGroundedRisk && base && base.difficulty === 'high' && difficulty !== 'high') { difficulty = 'high'; overrides.push('difficulty') }
  if (keepGroundedRisk && base && base.planningNeed === 'required' && planningNeed !== 'required') { planningNeed = 'required'; overrides.push('planningNeed') }
  return { source: 'classification', components: comps, width: groundedCoupled ? Math.min(width, base.width) : width, depth, coupling: groundedCoupled ? 'high' : cyclic ? 'high' : c.couplingRisk, difficulty, planningNeed, groundedOverrides: overrides, size: totalSize(comps), depsKnown: true, unknowns: [], declaredDeliverables: base ? base.declaredDeliverables : 0, items: base ? base.items : 0 }
}

// ── quality admissibility ────────────────────────────────────────────────────────────────────────────────────────────

/** Ordinal expectation that `strategy` can do the assessed task. `inadequate` removes it, `risky` penalises it. Reasons are recorded. */
function quality(strategy, profile, cfg, limits) {
  const reasons = []
  const small = sizeRank(profile.size) < sizeRank('m')
  if (strategy === 'simple') {
    if (profile.planningNeed === 'required' && !small) return { level: 'inadequate', reasons: ['the task needs planning and supervision and is not small'] }
    // a SMALL hard task is not penalised for lacking a planner (its worker reasons harder where a step is hard); a non-small hard one is
    if ((profile.planningNeed === 'required') || (profile.planningNeed === 'helpful' && profile.difficulty === 'high' && !small) || (profile.difficulty === 'high' && sizeRank(profile.size) >= sizeRank('l'))) return { level: 'risky', reasons: ['one worker without planning on a hard or large task'] }
    return { level: 'adequate', reasons }
  }
  if (strategy === 'complex') return { level: 'adequate', reasons }
  // parallel
  if (profile.width < 2) return { level: 'inadequate', reasons: ['fewer than two genuinely concurrent components (width ' + profile.width + ')'] }
  const nodeLimit = Math.min(cfg.parallel.maxComponents, limits && limits.nodes ? limits.nodes : cfg.parallel.maxComponents)
  if (profile.components.length > nodeLimit) return { level: 'inadequate', reasons: ['more components (' + profile.components.length + ') than the Parallel plan can hold (' + nodeLimit + ')'] }
  if (profile.coupling === 'high') return { level: 'inadequate', reasons: ['components are tightly coupled; concurrent edits would conflict'] }
  if (profile.coupling === 'medium' || profile.coupling === 'unknown' || !profile.depsKnown) return { level: 'risky', reasons: ['dependencies between components are partly unknown or present (merge-conflict and duplicated-work risk)'] }
  return { level: 'adequate', reasons }
}

// ── cost estimates ───────────────────────────────────────────────────────────────────────────────────────────────────

/** List-schedule the component graph on `slots` workers; returns the makespan in seconds. */
function makespan(profile, cfg, slots) {
  const dur = new Map(profile.components.map((c) => [c.id, cfg.sizes[c.size].seconds + cfg.overhead.workerFixed.seconds]))
  const done = new Map(); const running = []; let now = 0; const pending = new Set(profile.components.map((c) => c.id))
  const depsOf = new Map(profile.components.map((c) => [c.id, c.deps.filter((d) => dur.has(d))]))
  let guard = 0
  while ((pending.size || running.length) && guard++ < 1000) {
    for (const id of [...pending].sort()) {
      if (running.length >= slots) break
      if (depsOf.get(id).every((d) => done.has(d))) { running.push({ id, end: now + dur.get(id) }); pending.delete(id) }
    }
    if (!running.length) { for (const id of pending) { running.push({ id, end: now + dur.get(id) }) } pending.clear() }   // a cycle: run it as a chain, never deadlock
    running.sort((a, b) => a.end - b.end)
    const next = running.shift(); now = next.end; done.set(next.id, now)
  }
  return now
}

function estimate(strategy, profile, cfg, limits) {
  const work = profile.components.reduce((a, c) => ({ tokens: a.tokens + cfg.sizes[c.size].tokens, seconds: a.seconds + cfg.sizes[c.size].seconds }), { tokens: 0, seconds: 0 })
  const o = cfg.overhead
  let tokens; let seconds
  if (strategy === 'simple') { tokens = work.tokens + o.review.tokens; seconds = o.startupSeconds + work.seconds + o.review.seconds }
  else if (strategy === 'complex') { tokens = work.tokens + o.complexOrchestrator.tokens + o.review.tokens; seconds = o.startupSeconds + work.seconds + o.complexOrchestrator.seconds + o.review.seconds }
  else {
    const n = profile.components.length
    tokens = work.tokens + n * o.workerFixed.tokens + o.parallelOrchestrator.tokens + o.integration.tokens + o.review.tokens
    seconds = o.parallelOrchestrator.seconds + o.startupSeconds + makespan(profile, cfg, limits && limits.slots ? limits.slots : cfg.parallel.maxConcurrent) + o.integration.seconds + o.review.seconds
  }
  return { tokens: Math.round(tokens), seconds: Math.round(seconds) }
}

const costOf = (est, level, cfg) => (est.seconds + (est.tokens / 1000) * cfg.exchange.secondsPerKiloToken) * (level === 'risky' ? cfg.riskyMultiplier : 1)

// ── resources ────────────────────────────────────────────────────────────────────────────────────────────────────────

const add = (a, b) => ({ requests: a.requests + b.requests, tokens: a.tokens + b.tokens })
const ZERO = Object.freeze({ requests: 0, tokens: 0 })

/**
 * The scopes a strategy needs, carved from `remaining` (what is left of the parent after the classifier's reservation). Preferred sizes when
 * they fit, otherwise the worker (pool) shrinks to what is left but never below its minimum; if even the minimums do not fit, infeasible.
 * NEVER exceeds `remaining`: the router cannot create capacity.
 */
function fitResources(strategy, remaining, profile, cfg) {
  const s = cfg.shapes
  const roles = []   // { role, min, preferred, flex }
  // a single worker's request allowance grows with the work it is assessed to carry (the first live run: 24 requests were not enough for three substantial modules)
  const comps = Math.max(1, profile ? profile.components.length : 1)
  const cap = cfg.ceiling || { requests: 120, tokens: 1200000 }
  const scaled = (w) => ({ min: w.min, preferred: { requests: Math.min(cap.requests, w.preferred.requests + 12 * (comps - 1)), tokens: Math.min(cap.tokens, w.preferred.tokens + 150000 * (comps - 1)) } })
  if (strategy === 'simple') roles.push({ role: 'worker', ...scaled(s.simple.worker), flex: true })
  else if (strategy === 'complex') roles.push({ role: 'orchestrator', ...s.complex.orchestrator }, { role: 'worker', ...scaled(s.complex.worker), flex: true })
  else {
    const nodes = Math.max(s.parallel.minNodes, Math.min(cfg.parallel.maxComponents + 1, profile ? profile.components.length + (profile.components.some((c) => c.deps.length) ? 0 : 1) : s.parallel.minNodes))
    const scale = (r) => ({ requests: r.requests * nodes, tokens: r.tokens * nodes })
    roles.push({ role: 'orchestrator', ...s.parallel.orchestrator }, { role: 'worker', min: scale(s.parallel.perNode.min), preferred: scale(s.parallel.perNode.preferred), flex: true, nodes })
  }
  roles.push({ role: 'reviewer', min: s.reviewer, preferred: s.reviewer })
  const minTotal = roles.reduce((a, r) => add(a, r.min), ZERO)
  const prefTotal = roles.reduce((a, r) => add(a, r.preferred), ZERO)
  for (const dim of ['requests', 'tokens']) if (minTotal[dim] > remaining[dim]) return { ok: false, reason: 'budget-insufficient: ' + strategy + ' needs at least ' + minTotal[dim] + ' ' + dim + ' (incl. the reviewer), ' + remaining[dim] + ' remain', need: minTotal, have: { requests: remaining.requests, tokens: remaining.tokens } }
  const allocation = {}
  if (prefTotal.requests <= remaining.requests && prefTotal.tokens <= remaining.tokens) for (const r of roles) allocation[r.role] = { ...r.preferred }
  else {
    const spare = { requests: remaining.requests - minTotal.requests, tokens: remaining.tokens - minTotal.tokens }
    for (const r of roles) allocation[r.role] = { ...r.min }
    const flex = roles.find((r) => r.flex)
    for (const dim of ['requests', 'tokens']) allocation[flex.role][dim] += Math.min(spare[dim], flex.preferred[dim] - flex.min[dim])
  }
  const total = Object.values(allocation).reduce((a, r) => add(a, r), ZERO)
  return { ok: true, allocation, total, nodes: roles.find((r) => r.nodes) ? roles.find((r) => r.nodes).nodes : null, usesPreferred: total.requests === prefTotal.requests && total.tokens === prefTotal.tokens }
}

// ── the decision ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * @param {object} input
 * @param {object} input.profile  assessed profile (profileFromSignals or profileFromClassification)
 * @param {Record<string,{available:boolean, reasons:string[]}>} input.availability per strategy: composition/route/platform gates
 * @param {{requests:number,tokens:number}} input.remaining parent budget left after the classifier's reservation
 * @param {boolean} input.confirmed whether a model-assisted assessment produced `profile` (satisfies parallel.requiresConfirmation)
 * @param {object} input.config normalized policy config
 * @param {{slots?:number,nodes?:number}} [input.parallelLimits] what the composed Parallel driver really allows (concurrent workers, DAG nodes)
 */
function evaluate(input) {
  const cfg = input.config
  const evaluated = {}
  const budget = input.remaining
  for (const strategy of STRATEGIES) {
    const available = input.availability[strategy] || { available: false, reasons: ['strategy-not-composed'] }
    const fit = fitResources(strategy, budget, input.profile, cfg)
    const q = quality(strategy, input.profile, cfg, input.parallelLimits)
    const est = estimate(strategy, input.profile, cfg, input.parallelLimits)
    const reasons = []
    if (!available.available) reasons.push(...available.reasons.map((r) => 'unavailable: ' + r))
    if (!fit.ok) reasons.push(fit.reason)
    if (q.level === 'inadequate') reasons.push('inadequate: ' + q.reasons.join('; '))
    if (strategy === 'parallel' && cfg.parallel.requiresConfirmation && !input.confirmed) reasons.push('parallel needs a model-assisted confirmation of the structure and none was obtained')
    evaluated[strategy] = { available: available.available, resources: fit.ok ? { allocation: fit.allocation, total: fit.total, nodes: fit.nodes, usesPreferred: fit.usesPreferred } : null, budgetOk: fit.ok, quality: q, estimate: { ...est, cost: Math.round(costOf(est, q.level, cfg) * 10) / 10 }, admissible: reasons.length === 0, rejectedBecause: reasons }
  }
  // parallel margin against the best admissible sequential strategy
  const seq = STRATEGIES.filter((s) => s !== 'parallel' && evaluated[s].admissible).sort((a, b) => evaluated[a].estimate.cost - evaluated[b].estimate.cost || STRATEGIES.indexOf(a) - STRATEGIES.indexOf(b))
  if (evaluated.parallel.admissible && seq.length) {
    const best = evaluated[seq[0]].estimate.cost; const p = evaluated.parallel.estimate.cost
    evaluated.parallel.marginVsSequential = Math.round(((best - p) / best) * 1000) / 1000
    if (p > best * (1 - cfg.parallel.minSavingFraction)) { evaluated.parallel.admissible = false; evaluated.parallel.rejectedBecause.push('expected saving ' + Math.round(((best - p) / best) * 100) + '% of the best sequential strategy is below the required ' + Math.round(cfg.parallel.minSavingFraction * 100) + '% after orchestration, start-up, integration and verification overhead') }
  }
  const order = STRATEGIES.filter((s) => evaluated[s].admissible).sort((a, b) => evaluated[a].estimate.cost - evaluated[b].estimate.cost || STRATEGIES.indexOf(a) - STRATEGIES.indexOf(b))
  return { evaluated, choice: order[0] || null, ranking: order }
}

/** What the policy would choose if every strategy were available and the budget were unlimited (to record fallbacks against). */
function idealChoice(input) {
  const open = Object.fromEntries(STRATEGIES.map((s) => [s, { available: true, reasons: [] }]))
  const r = evaluate({ ...input, availability: open, remaining: { requests: Number.MAX_SAFE_INTEGER / 4, tokens: Number.MAX_SAFE_INTEGER / 4 } })
  return r.choice
}

/**
 * Is a deterministic answer justified WITHOUT a model call? Rules on grounded signals only. `choice` is what the rule says; the caller accepts it
 * only if the cost model (evaluate) agrees and the strategy is admissible.
 */
function clarity(profile, cfg) {
  const k = cfg.clarity
  if (profile.unknowns.length) return { clear: false, reason: 'unresolved unknowns: ' + profile.unknowns.join(', ') }
  const comps = profile.components.length; const archCue = profile.difficulty === 'high'
  if (comps <= k.simpleMaxComponents && profile.items <= k.simpleMaxItems && !archCue && sizeRank(profile.size) <= sizeRank(k.simpleMaxSize) && profile.declaredDeliverables <= 1 && (comps <= 1 || profile.width === 1 || profile.depsKnown)) return { clear: true, choice: 'simple', reason: 'at most ' + k.simpleMaxComponents + ' components, ' + profile.items + ' requirement items, no architectural cue, size ' + profile.size }
  if (archCue && comps >= k.complexMinComponents && profile.width === 1 && profile.depsKnown && sizeRank(profile.size) >= sizeRank(k.complexMinSize)) return { clear: true, choice: 'complex', reason: 'an architectural change across ' + comps + ' coupled components (width 1, size ' + profile.size + ')' }
  return { clear: false, reason: comps + ' components, width ' + profile.width + ', difficulty ' + profile.difficulty + ', planning need ' + profile.planningNeed + ': a deterministic rule does not settle it' }
}

/**
 * PREVIOUS policy configurations, kept so a decision made under an earlier version can be replayed and compared (router calibration). Nothing selects them by default: a trusted composition
 * must pass one explicitly as the router's `policy`.
 *   1.1.1  the grounded-risk override is on (a risk the task text states cannot be lowered by the classifier): the baseline preserved at commit 305bb1ec
 */
const PREVIOUS = Object.freeze({ '1.1.1': Object.freeze({ version: 'nexus.strategy-policy/1.1.1', classification: Object.freeze({ groundedRiskOverride: true }) }) })
function previousConfig(name) { if (!Object.prototype.hasOwnProperty.call(PREVIOUS, name)) throw new Error('unknown previous policy ' + name); return JSON.parse(JSON.stringify(PREVIOUS[name])) }

module.exports = { PREVIOUS, previousConfig, POLICY_VERSION, STRATEGIES, SIZES, DEFAULTS, normalizeConfig, profileFromSignals, profileFromClassification, quality, estimate, costOf, fitResources, evaluate, idealChoice, clarity, levelsOf, makespan, totalSize, sizeRank }

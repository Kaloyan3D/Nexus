#!/usr/bin/env node
'use strict'
/**
 * NX-12 / D5: the consequences of a PROPOSED production budget (docs/architecture/evidence/d5-defaults/proposal.json), computed with the
 * production code itself — never a re-implementation of it:
 *   - per-role allocations: strategy-policy.fitResources with the proposal's router policy (normalizeConfig), and each role's token-class share
 *     with budget.withClassShares (what admission gives a child scope);
 *   - the B1 replay (21 recorded Nova trials, per request) against the TASK scope and against the Simple WORKER scope the router would carve;
 *   - sensitivity: every trial's per-request usage scaled by 1.25, 1.5 and 2;
 *   - reserves left for an N03 repair attempt and the reviewer after a worker exhausts its scope;
 *   - worst-case exposure per task and per feature (initial task, linked recovery tasks, Sentry repair cycles), in requests and every token class.
 *
 *   node tools/d5-defaults.cjs <campaign-jobs-dir> <proposal.json>
 *
 * Read-only on the campaign directory. No pricing is assumed. Nothing here activates anything.
 */
const fs = require('node:fs'); const path = require('node:path')
const policyModule = require('../config/nexus/strategy-policy.cjs')
const { withClassShares } = require('../config/nexus/budget.cjs')

const [dir, proposalFile] = process.argv.slice(2)
if (!dir || !proposalFile) { console.error('usage: d5-defaults.cjs <campaign-jobs-dir> <proposal.json>'); process.exit(2) }
const P = JSON.parse(fs.readFileSync(proposalFile, 'utf8'))
const CLASSES = ['uncachedInputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens']

// ── the recorded trials (per request), as tools/d5-b1-replay.cjs reads them ──
const trials = []
for (const task of fs.readdirSync(dir).filter((t) => fs.statSync(path.join(dir, t)).isDirectory())) {
  for (const harness of fs.readdirSync(path.join(dir, task)).filter((h) => fs.statSync(path.join(dir, task, h)).isDirectory())) {
    for (const rep of fs.readdirSync(path.join(dir, task, harness)).filter((r) => /^rep_\d+$/.test(r))) {
      const f = path.join(dir, task, harness, rep, 'wire_audit.json'); if (!fs.existsSync(f)) continue
      const reqs = (JSON.parse(fs.readFileSync(f, 'utf8')).requests || []).filter((r) => r.is_inference_call && r.usage)
      // the same extraction as tools/d5-b1-replay.cjs (OpenCode's own token split when present)
      const per = reqs.map((r) => { const o = (r.usage.opencode && r.usage.opencode.tokens) || {}; const cached = r.usage.input_tokens_details ? r.usage.input_tokens_details.cached_tokens || 0 : (o.cache_read || 0); return { uncachedInputTokens: o.input !== undefined ? o.input : r.usage.input_tokens - cached, cachedInputTokens: o.cache_read !== undefined ? o.cache_read : cached, cacheWriteTokens: (o.cache_write_5m || 0) + (o.cache_write_1h || 0), outputTokens: r.usage.output_tokens, input: r.usage.input_tokens } })
      trials.push({ trial: task + '/' + rep, per })
    }
  }
}

/** Replay one trial against limits: every request reserves its upper bound in every class first (as admission does), then is charged. */
function replay(per, limits, reserveIn, reserveOut, scale = 1) {
  const used = { requests: 0, tokens: 0, ...Object.fromEntries(CLASSES.map((k) => [k, 0])) }
  for (let i = 0; i < per.length; i += 1) {
    const x = Object.fromEntries(CLASSES.map((k) => [k, Math.ceil(per[i][k] * scale)]))
    const reserve = { requests: 1, tokens: reserveIn + reserveOut, uncachedInputTokens: reserveIn, cachedInputTokens: reserveIn, cacheWriteTokens: reserveIn, outputTokens: reserveOut }
    for (const k of Object.keys(reserve)) if (limits[k] !== undefined && used[k] + reserve[k] > limits[k]) return { verdict: 'refused', atRequest: i + 1, of: per.length, dimension: k, used }
    used.requests += 1; for (const k of CLASSES) used[k] += x[k]; used.tokens += CLASSES.reduce((n, k) => n + x[k], 0)
    for (const k of [...CLASSES, 'tokens']) if (limits[k] !== undefined && used[k] > limits[k]) return { verdict: 'exhausted', atRequest: i + 1, of: per.length, dimension: k, used }
  }
  const headroom = Object.fromEntries(['requests', 'tokens', ...CLASSES].filter((k) => limits[k]).map((k) => [k, Number((1 - used[k] / limits[k]).toFixed(3))]))
  return { verdict: 'admitted', used, headroom }
}

// ── allocations: the real router carving, from the task budget minus the classifier's reservation ──
const norm = policyModule.normalizeConfig(P.routerPolicy)
if (!norm.ok) { console.error('invalid router policy: ' + norm.problems.join('; ')); process.exit(2) }
const cfg = norm.config
const task = P.task
const remaining = { requests: task.requests - cfg.shapes.classifier.requests, tokens: task.tokens - cfg.shapes.classifier.tokens }
const profile = (n) => ({ components: Array.from({ length: n }, (_, i) => ({ id: 'c' + i, size: 'm', deps: [] })), items: n, risk: 'normal' })
const share = (limits) => withClassShares(task, { requests: limits.requests, tokens: limits.tokens })
const allocations = {}
for (const [label, strategy, comps] of [['simple/1', 'simple', 1], ['simple/3', 'simple', 3], ['complex/3', 'complex', 3], ['parallel/3', 'parallel', 3]]) {
  const fit = policyModule.fitResources(strategy, remaining, profile(comps), cfg)
  allocations[label] = fit.ok ? { roles: Object.fromEntries(Object.entries(fit.allocation).map(([role, l]) => [role, share(l)])), total: fit.total, usesPreferred: fit.usesPreferred, nodes: fit.nodes } : { refused: fit.reason }
}
const worker = allocations['simple/1'].roles.worker
const reserveAfterWorker = { requests: task.requests - cfg.shapes.classifier.requests - worker.requests - cfg.shapes.reviewer.requests, tokens: task.tokens - cfg.shapes.classifier.tokens - worker.tokens - cfg.shapes.reviewer.tokens }

// ── replay and sensitivity ──
const rin = P.perRequestInputTokens; const rout = P.perRequestOutputTokens
const rows = trials.map((t) => ({ trial: t.trial, requests: t.per.length, task: replay(t.per, task, rin, rout), worker: replay(t.per, worker, rin, rout) }))
const count = (scale, scope) => trials.filter((t) => replay(t.per, scope, rin, rout, scale).verdict === 'admitted').length
const sensitivity = Object.fromEntries([1, 1.25, 1.5, 2].map((s) => [String(s), { task: count(s, task), worker: count(s, worker) }]))
const minHeadroom = Object.fromEntries(['requests', 'tokens', ...CLASSES].map((k) => [k, Math.min(...rows.filter((r) => r.worker.verdict === 'admitted' && r.worker.headroom[k] !== undefined).map((r) => r.worker.headroom[k]))]))

// ── worst-case exposure (everything admitted is used to its limit) ──
const taskExposure = { requests: task.requests, tokens: task.tokens, ...Object.fromEntries(CLASSES.map((k) => [k, Math.min(task[k], task.tokens)])) }
const rep = P.repair
const repairTask = { requests: rep.maxRequests, tokens: rep.maxTokens, ...Object.fromEntries(CLASSES.map((k) => [k, Math.min(task[k], rep.maxTokens)])) }
const cycles = rep.maxCycles + (P.feature.grantableCycles || 0)
const recoveries = P.feature.recoveryLimit
const add = (a, b, n = 1) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + n * b[k]]))
let featureExposure = { ...taskExposure }
featureExposure = add(featureExposure, taskExposure, recoveries)        // NX-01A: each linked recovery task gets the same envelope
featureExposure = add(featureExposure, repairTask, cycles)              // Sentry repair cycles (an operator grant adds cycles, never scans)
const exposure = { perTask: taskExposure, perRepairTask: repairTask, perFeature: featureExposure, basis: { recoveries, repairCycles: cycles, sentryScans: rep.maxScans, note: 'a feature also runs Sentry scans (their own budget, maxScans) and one reviewer request per verification inside each task scope' } }

console.log(JSON.stringify({ proposal: P, allocations, reserveAfterWorker, replay: rows, admitted: { task: rows.filter((r) => r.task.verdict === 'admitted').length, worker: rows.filter((r) => r.worker.verdict === 'admitted').length, of: rows.length }, sensitivity, minWorkerHeadroom: minHeadroom, exposure }, null, 1))

'use strict'

/**
 * nexus/parallel-dag — Nova Parallel (roadmap P6/P01): explicit task DAG, strict plan schema and the deterministic scheduling
 * rules. PURE: no IO, no clock, no model. Everything here is a function of the plan text and the node states the Controller
 * passes in, so the same plan and the same states always give the same decision.
 *
 *   plan schema ....... the orchestrator's reply is untrusted text. It becomes a plan only if it is ONE JSON object whose
 *                       nodes form a valid acyclic graph within hard limits. Anything else is refused, never repaired.
 *   ready order ....... a node is ready when it is pending and every dependency is INTEGRATED (not merely finished: a
 *                       dependent starts from the integrated state, so it can build on its dependencies' files). Ready nodes
 *                       are ordered by (dependency depth, id) so scheduling is reproducible.
 *   path locks ........ nodes may declare the files/directories they expect to touch. Two nodes whose declared paths overlap
 *                       are never ACTIVE at the same time (they run one after the other, the second on top of the first's
 *                       integrated result), which removes the predictable conflicts. A node that declares nothing claims no
 *                       lock; conflict detection at integration is the backstop for everything undeclared.
 *   failure ........... a node that failed, conflicted for good, or was blocked blocks its transitive dependents. Independent
 *                       nodes keep running.
 */

const { extractJson } = require('./nova-orchestrator.cjs')

const NODE_ID = /^[a-z][a-z0-9-]{0,23}$/
const LIMITS = Object.freeze({ nodes: 6, concurrent: 4, brief: 1800, title: 100, summary: 600, dependencies: 5, paths: 8, pathChars: 200, acceptance: 8, acceptanceItem: 200, risks: 5, riskItem: 200, weightMax: 3 })
const TERMINAL = Object.freeze(['integrated', 'failed', 'blocked', 'conflict'])

const text = (v, max) => String(v === undefined || v === null ? '' : v).slice(0, max)

/** A declared path: relative POSIX, no climbing, no VCS/Nexus state, bounded. A trailing slash means "this directory". */
function normalizeDeclaredPath(value) {
  if (typeof value !== 'string') return null
  let p = value.trim()
  if (p === '' || p.length > LIMITS.pathChars || /[\0\\]/.test(p) || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null
  const dir = p.endsWith('/')
  p = p.replace(/\/+$/, '')
  const segments = p.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s === '.git' || s === '.ai-harness')) return null
  return { path: segments.join('/'), dir }
}
/** Do two declared paths claim overlapping territory? (same path, or one is a directory prefix of the other) */
function pathsOverlap(a, b) {
  if (a.path === b.path) return true
  return (a.dir && b.path.startsWith(a.path + '/')) || (b.dir && a.path.startsWith(b.path + '/'))
}
const claimsOverlap = (claimsA, claimsB) => claimsA.some((a) => claimsB.some((b) => pathsOverlap(a, b)))

/**
 * Topology of a node list: depth (longest dependency chain below a node), deterministic order, level width. Returns
 * { ok:false, reason } for an unknown dependency, a self dependency or a cycle.
 */
function topology(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  for (const n of nodes) for (const d of n.dependsOn) { if (d === n.id) return { ok: false, reason: 'dependency-self' }; if (!byId.has(d)) return { ok: false, reason: 'dependency-unknown' } }
  const indegree = new Map(nodes.map((n) => [n.id, n.dependsOn.length]))
  const dependents = new Map(nodes.map((n) => [n.id, []]))
  for (const n of nodes) for (const d of n.dependsOn) dependents.get(d).push(n.id)
  const depth = new Map(); const queue = nodes.filter((n) => n.dependsOn.length === 0).map((n) => n.id).sort()
  for (const id of queue) depth.set(id, 0)
  let visited = 0
  while (queue.length) {
    const id = queue.shift(); visited += 1
    for (const next of dependents.get(id).sort()) {
      depth.set(next, Math.max(depth.get(next) || 0, depth.get(id) + 1))
      indegree.set(next, indegree.get(next) - 1)
      if (indegree.get(next) === 0) queue.push(next)
    }
  }
  if (visited !== nodes.length) return { ok: false, reason: 'dependency-cycle' }
  const order = [...nodes].sort((a, b) => depth.get(a.id) - depth.get(b.id) || (a.id < b.id ? -1 : 1)).map((n) => n.id)
  const levels = []
  for (const id of order) { const d = depth.get(id); (levels[d] = levels[d] || []).push(id) }
  return { ok: true, depth: Object.fromEntries(depth), order, levels, width: Math.max(...levels.map((l) => l.length)), criticalPath: levels.length, dependents: Object.fromEntries([...dependents].map(([k, v]) => [k, v.sort()])) }
}

/**
 * The orchestrator's plan: a graph of nodes. Strict: anything off-schema is refused, never coerced into a plan.
 * Node: { id, title, brief, dependsOn?, paths?, weight? }.
 */
function parseParallelPlan(reply, options = {}) {
  const maxNodes = Math.min(LIMITS.nodes, options.maxNodes || LIMITS.nodes)
  const { doc, error } = extractJson(reply); if (error) return { ok: false, reason: error }
  if (typeof doc.summary !== 'string' || doc.summary.trim() === '') return { ok: false, reason: 'summary-missing' }
  if (!Array.isArray(doc.nodes) || doc.nodes.length === 0 || doc.nodes.length > maxNodes) return { ok: false, reason: 'nodes-invalid' }
  const nodes = []; const seen = new Set()
  for (const raw of doc.nodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'nodes-invalid' }
    if (typeof raw.id !== 'string' || !NODE_ID.test(raw.id)) return { ok: false, reason: 'node-id-invalid' }
    if (seen.has(raw.id)) return { ok: false, reason: 'node-id-duplicate' }
    seen.add(raw.id)
    if (typeof raw.title !== 'string' || raw.title.trim() === '') return { ok: false, reason: 'node-title-missing' }
    if (typeof raw.brief !== 'string' || raw.brief.trim() === '') return { ok: false, reason: 'node-brief-missing' }
    const deps = raw.dependsOn === undefined ? [] : raw.dependsOn
    if (!Array.isArray(deps) || deps.length > LIMITS.dependencies || deps.some((d) => typeof d !== 'string') || new Set(deps).size !== deps.length) return { ok: false, reason: 'dependencies-invalid' }
    const claims = []
    if (raw.paths !== undefined) {
      if (!Array.isArray(raw.paths) || raw.paths.length > LIMITS.paths) return { ok: false, reason: 'paths-invalid' }
      for (const p of raw.paths) { const n = normalizeDeclaredPath(p); if (!n) return { ok: false, reason: 'paths-invalid' }; claims.push(n) }
    }
    const weight = raw.weight === undefined ? 1 : raw.weight
    if (!Number.isInteger(weight) || weight < 1 || weight > LIMITS.weightMax) return { ok: false, reason: 'weight-invalid' }
    nodes.push({ id: raw.id, title: text(raw.title, LIMITS.title), brief: text(raw.brief, LIMITS.brief), dependsOn: [...deps].sort(), paths: claims.map((c) => c.path + (c.dir ? '/' : '')), weight })
  }
  const topo = topology(nodes); if (!topo.ok) return { ok: false, reason: topo.reason }
  const list = (value, max, item) => (Array.isArray(value) ? value.slice(0, max).map((x) => text(x, item)) : [])
  return { ok: true, plan: { summary: text(doc.summary, LIMITS.summary), nodes, acceptance: list(doc.acceptance, LIMITS.acceptance, LIMITS.acceptanceItem), risks: list(doc.risks, LIMITS.risks, LIMITS.riskItem) }, topology: { order: topo.order, levels: topo.levels, width: topo.width, criticalPath: topo.criticalPath } }
}

const claimsOf = (node) => node.paths.map((p) => normalizeDeclaredPath(p)).filter(Boolean)

/**
 * Which pending nodes may START now. Pure: (nodes, states, running ids, maxConcurrent).
 *   a node is a candidate only if pending and all dependencies are integrated;
 *   candidates are taken in (depth, id) order up to the free concurrency slots;
 *   a candidate whose declared paths overlap an active (running or just chosen) node's is held back (path lock).
 */
function nextToStart({ nodes, states, running, maxConcurrent, order }) {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const free = Math.max(0, maxConcurrent - running.size)
  const chosen = []; const locked = []; const waiting = []
  const active = [...running].flatMap((id) => claimsOf(byId.get(id)))
  for (const id of order) {
    if (states[id] !== 'pending') continue
    const node = byId.get(id)
    if (!node.dependsOn.every((d) => states[d] === 'integrated')) { waiting.push(id); continue }
    if (chosen.length >= free) continue
    const claims = claimsOf(node)
    if (claims.length && claimsOverlap(claims, active)) { locked.push(id); continue }
    chosen.push(id); active.push(...claims)
  }
  return { start: chosen, locked, waiting }
}

/** Pending nodes that can never run because a dependency failed, conflicted for good or is itself blocked (transitive). */
function blockedByFailure({ nodes, states, order }) {
  const bad = (s) => s === 'failed' || s === 'blocked' || s === 'conflict'
  const blocked = []
  const now = { ...states }
  for (const id of order) {
    if (now[id] !== 'pending') continue
    const node = nodes.find((n) => n.id === id)
    if (node.dependsOn.some((d) => bad(now[d]))) { now[id] = 'blocked'; blocked.push(id) }
  }
  return blocked
}

const allTerminal = (nodes, states) => nodes.every((n) => TERMINAL.includes(states[n.id]))

module.exports = { parseParallelPlan, topology, nextToStart, blockedByFailure, allTerminal, normalizeDeclaredPath, pathsOverlap, claimsOverlap, claimsOf, NODE_ID, LIMITS, TERMINAL }

'use strict'

/**
 * nexus/sentry-cli-evidence — the durable record of every mutating Sentry CLI call and every run-status change (request summaries and response
 * envelopes; never the prompt text, never a credential: the CLI adapter never holds one), and the pinned-agent guard in front of every start and
 * retest. Shared by the production composition, the development composition and the qualification test kit (tests/lib/S3Evidence.cjs re-exports it).
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const clip = (v, n = 300) => (v === undefined || v === null ? null : String(v).slice(0, n))
const json = (v, n = 1800) => { try { return JSON.stringify(v).slice(0, n) } catch { return null } }

const RECORDED = ['runStart', 'runRetest', 'runResult', 'runShow', 'runCancel', 'projectAdd', 'projectUpdate', 'toolchainAssess', 'toolchainInstall']

/** Summarize a call's request without any prompt text or credential. */
function summarizeArgs(method, args) {
  const o = args && args[0]
  if (method === 'runRetest' && o) return { projectId: clip(o.projectId, 60), items: (o.findings || []).map((f) => ({ runId: f.runId, findingId: f.findingId })), who: o.who, timeoutMs: o.timeoutMs, agents: o.agents || null }
  if (method === 'runStart' && o) return { projectId: clip(o.projectId, 60), mode: o.mode, depth: o.depth || null, revisionId: clip(o.revisionId, 60), paths: Array.isArray(o.paths) ? o.paths.length : null, agents: o.agents || null, timeoutMs: o.timeoutMs || null, instructionsDigest: o.instructions ? sha256(String(o.instructions)).slice(0, 16) : null }
  if (method === 'toolchainAssess') return { projectId: clip(o, 60), agents: Array.isArray(args[1]) ? args[1] : null }
  if (method === 'toolchainInstall') return { packId: clip(o, 40), version: clip(args[1], 40) }
  if (typeof o === 'string') return { id: clip(o, 80) }
  return {}
}
/** Operation and run identifiers found anywhere in a response, so they are explicit evidence and not buried in a clipped copy. */
function extractIds(data) { const t = json(data, 200000) || ''; return { operationIds: [...new Set(t.match(/dop_[0-9A-Za-z]{10,40}/g) || [])], runIds: [...new Set(t.match(/run_[0-9A-Z]{26}/g) || [])] } }
const summarizeResult = (r) => ({ kind: r && r.kind, code: clip(r && r.code, 60), cause: clip(r && r.cause, 80), message: clip(r && (r.message || (r.error && r.error.message)), 240), ...extractIds(r && (r.data !== undefined ? r.data : r.envelope)), dataClip: json(r && (r.data !== undefined ? r.data : r.envelope), 1800) })

/** Wrap the CLI adapter: mutating/identity calls and status CHANGES are logged in `log`; everything else (stats, capabilities, ...) passes through untouched. */
function recordingCli(cli, log, now = () => new Date().toISOString(), opts = {}) {
  const out = {}
  const lastStatus = new Map()
  for (const key of Object.keys(cli)) {
    const fn = cli[key]
    if (typeof fn !== 'function') { out[key] = fn; continue }
    if (RECORDED.includes(key)) {
      out[key] = async (...args) => {
        // a policy guard refuses BEFORE anything is sent: the call never reaches Sentry, and the refusal is recorded as such
        const why = opts.guard && (key === 'runStart' || key === 'runRetest') ? opts.guard(key, args) : null
        if (why) { const r0 = { kind: 'refused', code: 'NEXUS_POLICY_REFUSED', cause: 'policy', message: why }; log.push({ seq: log.length + 1, at: now(), method: key, request: summarizeArgs(key, args), ms: 0, policyRefused: true, response: summarizeResult(r0) }); return r0 }
        const t0 = Date.now(); const r = await fn(...args); log.push({ seq: log.length + 1, at: now(), method: key, request: summarizeArgs(key, args), ms: Date.now() - t0, response: summarizeResult(r) }); return r }
    } else if (key === 'runStatus') {
      out[key] = async (...args) => {
        const r = await fn(...args); const id = String(args[0]); const d = r && r.data; const st = d && (d.run && d.run.status || d.status); const sig = String(st) + '|' + Boolean(d && d.tokens)
        if (lastStatus.get(id) !== sig) { lastStatus.set(id, sig); log.push({ seq: log.length + 1, at: now(), method: 'runStatus', request: { id: clip(id, 80) }, response: { kind: r && r.kind, status: clip(st, 40), tokensPresent: Boolean(d && d.tokens), dataClip: json(d, 700) } }) }
        return r
      }
    } else out[key] = fn
  }
  return Object.freeze(out)
}

/**
 * The guard in front of every mutating Sentry call: a run or retest may name ONLY the agents pinned to the feature that owns the Sentry project,
 * all of them for a start, and only agents the connected runtime was set up to offer.
 */
function pinnedAgentGuard(offered, pinnedForProject) {
  const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && [...a].sort().join() === [...b].sort().join()
  return (method, args) => {
    if (method !== 'runStart' && method !== 'runRetest') return null
    const o = (args && args[0]) || {}
    const pinned = pinnedForProject(o.projectId)
    if (!pinned) return 'no pinned Sentry agent selection is known for project ' + String(o.projectId)
    const outside = pinned.filter((a) => !offered().includes(a))
    if (outside.length) return 'the pinned agent(s) ' + JSON.stringify(outside) + ' are not offered by the connected Sentry runtime'
    if (method === 'runStart' && !sameSet(o.agents, pinned)) return 'a Sentry start must name exactly the pinned agents ' + JSON.stringify(pinned) + ', not ' + JSON.stringify(o.agents === undefined ? null : o.agents)
    if (method === 'runRetest' && !(o.who === 'all' && sameSet(o.agents, pinned))) return 'a Sentry retest must use the explicit form (who all) naming exactly the pinned agents ' + JSON.stringify(pinned) + ', not who ' + JSON.stringify(o.who) + ' agents ' + JSON.stringify(o.agents === undefined ? null : o.agents)
    return null
  }
}

/** The CLI wrapped with the guard and an append-only, owner-only JSONL evidence log at `file`. */
function guardedCli(rawCli, { file, guard }) {
  const log = []
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  log.push = function (...entries) { fs.appendFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 }); return Array.prototype.push.apply(this, entries) }
  return recordingCli(rawCli, log, undefined, { guard })
}

module.exports = { RECORDED, summarizeArgs, extractIds, summarizeResult, recordingCli, pinnedAgentGuard, guardedCli }

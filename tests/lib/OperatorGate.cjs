'use strict'

/**
 * OperatorGate — the human-in-the-loop step between the final Full QA and the Controller's feature acceptance.
 *
 * The qualification runner NEVER decides about a finding. When blocking findings remain after the final scan it publishes them (with the exact final source and the spec
 * the project documents) and WAITS for an operator decision file. The operator reviews each finding with a deterministic probe and writes one decision per finding.
 * Only decisions that validate are applied, through the verifier's own authenticated-operator `acknowledge`; a finding without a valid decision stays blocking, so the
 * Controller refuses acceptance. Rules the validator enforces (they protect against suppressing a genuine defect and against a decision made for something else):
 *   - the decision file echoes this run's `gateNonce`, and names only findings that are blocking now (no unknown, no duplicate key);
 *   - `acknowledge` needs a reason (>= 60 characters), a probe record (the command, its output, and whether the claim reproduced) and a consistent verdict:
 *       not-reproduced             the probe could NOT reproduce the claim (probe.reproduced must be false)
 *       reproduced-by-design       reproduced, and it is the behavior the project's documentation or independent oracle intends
 *       reproduced-outside-contract  reproduced, on an input outside the documented contract (robustness hardening, not a contract defect)
 *   - `genuine-defect` (reproduced and contradicting the documented contract) can only be `leave-open`: it is never acknowledged.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const E = require('./S3Evidence.cjs')

const SCHEMA_BLOCKERS = 'nexus.operator-blockers/1'
const SCHEMA_DECISIONS = 'nexus.operator-decisions/1'
const ACK_VERDICTS = ['not-reproduced', 'reproduced-by-design', 'reproduced-outside-contract']
const VERDICTS = [...ACK_VERDICTS, 'genuine-defect']
const MIN_REASON = 60

const newNonce = () => crypto.randomBytes(12).toString('hex')

/** Publish the blockers atomically (verified write) plus a plain `source/` tree of the exact final files, so a probe can run against it. */
function publishBlockers(dir, payload) {
  fs.mkdirSync(dir, { recursive: true })
  const doc = { schema: SCHEMA_BLOCKERS, gateNonce: payload.gateNonce || newNonce(), createdAt: new Date().toISOString(), ...payload }
  for (const [rel, text] of Object.entries(payload.finalFiles || {})) { const f = path.join(dir, 'source', rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
  const res = E.persistVerified(path.join(dir, 'blockers.json'), JSON.stringify(doc, null, 1))
  return { ...res, gateNonce: doc.gateNonce, doc }
}

/** Wait (bounded) for the decision file. `sleep`/`now` are injectable for tests. Never throws; a timeout is a result. */
async function awaitDecisions({ dir, timeoutMs, pollMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() }) {
  const file = path.join(dir, 'decisions.json'); const t0 = now()
  for (;;) {
    if (fs.existsSync(file)) { try { const text = fs.readFileSync(file, 'utf8'); return { found: true, text, doc: JSON.parse(text), sha256: crypto.createHash('sha256').update(text).digest('hex') } } catch (e) { return { found: true, parseError: String(e && e.message || e).slice(0, 160) } } }
    if (now() - t0 >= timeoutMs) return { found: false, timedOut: true, waitedMs: now() - t0 }
    await sleep(pollMs)
  }
}

/** Pure validation: which decisions are applicable, which are rejected and why. */
function validateDecisions(blockers, decisions) {
  const problems = []; const accepted = []; const rejected = []
  if (!decisions || typeof decisions !== 'object') return { ok: false, problems: ['the decision file is not an object'], accepted, rejected }
  if (decisions.schema !== SCHEMA_DECISIONS) problems.push('wrong schema')
  if (decisions.gateNonce !== blockers.gateNonce) problems.push('the decision file does not echo this run\'s gateNonce: it was not made for these blockers')
  if (typeof decisions.operatorId !== 'string' || !/^op_[A-Za-z0-9_]{3,40}$/.test(decisions.operatorId)) problems.push('operatorId must be op_<name>')
  if (!Array.isArray(decisions.decisions)) problems.push('decisions must be a list')
  if (problems.length) return { ok: false, problems, accepted, rejected }
  const blocking = new Map((blockers.blockers || []).map((b) => [b.findingKey, b])); const seen = new Set()
  for (const d of decisions.decisions) {
    const bad = (why) => rejected.push({ findingKey: d && d.findingKey, why })
    if (!d || typeof d.findingKey !== 'string') { bad('no findingKey'); continue }
    if (!blocking.has(d.findingKey)) { bad('not a blocking finding of this run'); continue }
    if (seen.has(d.findingKey)) { bad('decided twice'); continue }
    seen.add(d.findingKey)
    if (!VERDICTS.includes(d.verdict)) { bad('unknown verdict'); continue }
    if (d.decision !== 'acknowledge' && d.decision !== 'leave-open') { bad('decision must be acknowledge or leave-open'); continue }
    if (typeof d.reason !== 'string' || d.reason.trim().length < MIN_REASON) { bad('the reason must be at least ' + MIN_REASON + ' characters'); continue }
    if (!d.probe || typeof d.probe.command !== 'string' || !d.probe.command || typeof d.probe.output !== 'string' || !d.probe.output || typeof d.probe.reproduced !== 'boolean') { bad('a probe record (command, output, reproduced) is required'); continue }
    if (d.verdict === 'not-reproduced' && d.probe.reproduced !== false) { bad('verdict not-reproduced contradicts a probe that reproduced it'); continue }
    if (d.verdict !== 'not-reproduced' && d.probe.reproduced !== true) { bad('a reproduced-* or genuine verdict needs a probe that reproduced it'); continue }
    if (d.decision === 'acknowledge' && !ACK_VERDICTS.includes(d.verdict)) { bad('a genuine defect is never acknowledged: leave it open'); continue }
    accepted.push({ findingKey: d.findingKey, decision: d.decision, verdict: d.verdict, reason: d.reason.trim(), probe: { command: d.probe.command.slice(0, 400), output: d.probe.output.slice(0, 1200), reproduced: d.probe.reproduced } })
  }
  return { ok: true, problems, accepted, rejected, undecided: [...blocking.keys()].filter((k) => !seen.has(k)) }
}

/** Apply the valid decisions through the verifier's authenticated-operator acknowledge. Only `acknowledge` decisions change anything; the rest stay blocking. */
function applyDecisions({ verifier, featureId, blockers, decisions }) {
  const v = validateDecisions(blockers, decisions)
  if (!v.ok) return { applied: false, validation: v, acknowledged: [], leftOpen: [], errors: [] }
  const acknowledged = []; const leftOpen = []; const errors = []
  for (const d of v.accepted) {
    if (d.decision !== 'acknowledge') { leftOpen.push(d); continue }
    const r = verifier.acknowledge({ featureId, findingKey: d.findingKey, principal: { kind: 'operator', operatorId: decisions.operatorId }, reason: ('[' + d.verdict + '] ' + d.reason + ' | probe: ' + d.probe.command).slice(0, 700) })
    if (r && r.ok) acknowledged.push(d); else errors.push({ findingKey: d.findingKey, code: r && r.code, message: String(r && r.message || '').slice(0, 160) })
  }
  return { applied: true, validation: v, acknowledged, leftOpen, errors }
}

/** The adjudication the A–E classifier needs, derived ONLY from validated operator decisions (a finding without one is `undecidable`). */
function adjudicationOf(blockers, validation) {
  const by = new Map((validation && validation.accepted || []).map((d) => [d.findingKey, d]))
  return (blockers.blockers || []).map((b) => { const d = by.get(b.findingKey); return { findingKey: b.findingKey, verdict: !d ? 'undecidable' : (d.verdict === 'genuine-defect' ? 'genuine' : 'unsupported'), operatorVerdict: d ? d.verdict : null } })
}

module.exports = { SCHEMA_BLOCKERS, SCHEMA_DECISIONS, ACK_VERDICTS, VERDICTS, MIN_REASON, newNonce, publishBlockers, awaitDecisions, validateDecisions, applyDecisions, adjudicationOf }

'use strict'

/**
 * nexus/sentry-contract — the pure `nexus-sentry-revision/1` contract between the Nova Controller and the local Sentry CLI.
 *
 * Everything here is a pure function of data: no process, no file, no clock. It encodes what the two Sentry audits established
 * (C-01 … C-16) so that the adapter, the verifier and the tests all judge Sentry's output with ONE definition:
 *   - what a compatible installation looks like (versions, capabilities, hash configuration);
 *   - what each command's envelope means (a successful CLI call is NOT a completed run, and a completed run is NOT clean evidence);
 *   - which failures are DEFINITE (the operation certainly did not happen) and which are UNCERTAIN (it may have happened);
 *   - whether a canonical `run result` is bound to the candidate it was requested for, and what class of agent produced it.
 * It never produces a merged "Sentry verdict": findings are preserved per agent, with severity, confidence and evidence references.
 */

const crypto = require('node:crypto')

const CONTRACT_ID = 'nexus-sentry-revision/1'
const REQUIRED = Object.freeze({
  cliContractVersion: 1,
  ipcProtocolVersion: 1,
  productVersions: Object.freeze(['2.0.1']),
  hashVersion: 2,
  // `features` as the real `capabilities` document lists them; `asyncRunStart` and `runResultExport` are TOP-LEVEL fields there (checked separately)
  features: Object.freeze(['projectLifecycle', 'targetedExecution', 'runDepth', 'runCancellation', 'realAgentExecution']),
})
const LIMITS = Object.freeze({
  maxPaths: 100, maxPathChars: 500, maxInstructionsChars: 5000, maxCliOutputBytes: 40 * 1024 * 1024, canonicalExportBytes: 6000000,
  nonceChars: 48, evidenceTextChars: 400, maxFindingsKept: 200,
})
const EXIT = Object.freeze({ success: 0, internal: 1, invalidArgument: 2, notFound: 3, conflict: 4, findings: 5, executionFailed: 6, partial: 7, cancelled: 8 })
const TERMINAL_RUN = Object.freeze(['completed', 'partial', 'failed', 'cancelled'])
const AGENTS = Object.freeze(['opencode', 'deepseek', 'glm', 'chatgpt'])
const stackIdOf = (agent) => 'stack_' + agent + '_main'
const MODES = Object.freeze(['full', 'targeted'])
const DEPTHS = Object.freeze(['fast', 'full'])
const ID = Object.freeze({ project: /^proj_[0-9A-HJKMNP-TV-Z]{26}$/, revision: /^rev_[0-9A-HJKMNP-TV-Z]{26}$/, run: /^run_[0-9A-HJKMNP-TV-Z]{26}$/ })
const HEX64 = /^[0-9a-f]{64}$/

/** Commands whose execution has an external effect: an error whose cause is not provably "refused" leaves their outcome UNCERTAIN. */
const MUTATING = Object.freeze(['project.add', 'project.update', 'run.start', 'run.cancel'])
/** Error codes after which the operation provably did not happen (Sentry refused or never connected). */
const DEFINITE_NOT_DONE = Object.freeze(['SENTRY_DESKTOP_NOT_RUNNING', 'ACTIVE_RUN_EXISTS', 'PROJECT_LOCKED', 'INVALID_ARGUMENT', 'CLI_COMMAND_FORBIDDEN', 'PROJECT_NOT_FOUND', 'RUN_NOT_FOUND', 'PROJECT_SOURCE_NOT_FOUND', 'PROVIDER_NOT_READY', 'PROTOCOL_VERSION_MISMATCH'])

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const clip = (v, n) => String(v === undefined || v === null ? '' : v).slice(0, n)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const uniq = (list) => [...new Set(list)]

/** Redact host paths and secret-looking text before anything is stored in Nexus. Project-relative paths are kept. */
function sanitizeText(text, max = LIMITS.evidenceTextChars) {
  return clip(String(text === undefined || text === null ? '' : text)
    .replace(/\b(Bearer)\s+\S+/gi, '$1 [REDACTED]')
    .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))\s*[:=]\s*([^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/(?:\/Users|\/home|\/private|\/var\/folders|\/tmp|\/Volumes|\/mnt)\/[^\s"'`)\]},;]*/g, '<host-path>')
    .replace(/\b[A-Za-z]:[\\/][^\s"'`)\]},;]*/g, '<host-path>')
    .replace(/[\r\n\t]+/g, ' '), max)
}

/** Validate `capabilities --json` (C-01). Returns every problem, never just the first. */
function validateCapabilities(envelope, required = REQUIRED) {
  const problems = []
  if (!isObj(envelope) || envelope.ok !== true || !isObj(envelope.data)) return { ok: false, problems: ['capabilities-not-ok'], facts: {} }
  const d = envelope.data
  if (d.cliContractVersion !== required.cliContractVersion) problems.push('cli-contract-version:' + String(d.cliContractVersion))
  if (d.ipcProtocolVersion !== required.ipcProtocolVersion) problems.push('ipc-protocol-version:' + String(d.ipcProtocolVersion))
  if (typeof d.productVersion !== 'string') problems.push('product-version-missing-not-from-broker')
  else if (!required.productVersions.includes(d.productVersion)) problems.push('product-version-not-approved:' + clip(d.productVersion, 20))
  const features = isObj(d.features) ? d.features : {}
  for (const f of required.features) if (features[f] !== true) problems.push('capability-missing:' + f)
  if (!isObj(d.productionCommands) || d.productionCommands.realRunExecution !== true) problems.push('capability-missing:realRunExecution')
  if (d.asyncRunStart !== true) problems.push('capability-missing:asyncRunStart-top-level')
  if (d.runResultExport !== true) problems.push('capability-missing:runResultExport-top-level')
  return { ok: problems.length === 0, problems, facts: { cliContractVersion: d.cliContractVersion, ipcProtocolVersion: d.ipcProtocolVersion, productVersion: typeof d.productVersion === 'string' ? d.productVersion : null } }
}

/** Parse one CLI stdout document. The CLI contract is one JSON document per command. */
function parseEnvelope(stdout) {
  if (typeof stdout !== 'string' || stdout.trim() === '') return { ok: false, reason: 'empty-output' }
  let json
  try { json = JSON.parse(stdout) } catch { return { ok: false, reason: 'not-json' } }
  if (!isObj(json) || json.schemaVersion !== 1 || typeof json.ok !== 'boolean') return { ok: false, reason: 'not-an-envelope' }
  if (json.ok === true && !isObj(json.data)) return { ok: false, reason: 'success-without-data' }
  if (json.ok === false && !(isObj(json.error) && typeof json.error.code === 'string')) return { ok: false, reason: 'failure-without-error' }
  return { ok: true, envelope: json }
}

/**
 * Interpret a finished CLI invocation. `kind`:
 *   ok                  an `ok:true` envelope (says NOTHING yet about run completion or verification);
 *   refused             Sentry definitely did not perform the operation (busy, invalid, not found, not running, provider not ready);
 *   too-large           canonical evidence exists but cannot be retrieved (EXPORT_TOO_LARGE / RESPONSE_TOO_LARGE): evidence NOT obtained;
 *   drift               PROJECT_COPY_DRIFT: Sentry's working copy no longer equals its recorded revision (stop, never retry);
 *   uncertain           a mutating command ended in a way that does not prove it did not happen (timeout, signal, cut connection,
 *                       INTERNAL_ERROR, RUN_MAY_HAVE_STARTED, unparsable output);
 *   failed              a read-only command failed (no effect to reason about).
 */
function interpret(command, run) {
  const mutating = MUTATING.includes(command)
  if (!run || run.spawnError) return { kind: mutating ? 'uncertain' : 'failed', cause: 'spawn-error' }
  // an over-limit output is why the child was killed: it takes precedence over the signal it caused
  if (run.truncated) return { kind: 'too-large', cause: 'cli-output-over-limit' }
  if (run.timedOut) return { kind: mutating ? 'uncertain' : 'failed', cause: 'timeout' }
  if (run.signal) return { kind: mutating ? 'uncertain' : 'failed', cause: 'signal:' + clip(run.signal, 16) }
  const parsed = parseEnvelope(run.stdout)
  if (!parsed.ok) return { kind: mutating ? 'uncertain' : 'failed', cause: 'malformed:' + parsed.reason, exitCode: run.exitCode }
  const env = parsed.envelope
  if (env.ok) return { kind: 'ok', envelope: env, exitCode: run.exitCode }
  const code = env.error.code
  const base = { code, message: sanitizeText(env.error.message, 240), retryable: env.error.retryable === true, exitCode: run.exitCode }
  if (code === 'EXPORT_TOO_LARGE' || code === 'RESPONSE_TOO_LARGE') return { kind: 'too-large', ...base }
  if (code === 'PROJECT_COPY_DRIFT') return { kind: 'drift', ...base }
  if (DEFINITE_NOT_DONE.includes(code)) return { kind: 'refused', ...base, busy: code === 'ACTIVE_RUN_EXISTS' || code === 'PROJECT_LOCKED', notRunning: code === 'SENTRY_DESKTOP_NOT_RUNNING' }
  return { kind: mutating ? 'uncertain' : 'failed', ...base, cause: 'error:' + code }
}

/** A correlation nonce: carried in `--instructions`, visible in `run show`, never a secret. */
function newNonce(seed) { return 'nx-' + sha256(String(seed) + ':' + crypto.randomBytes(8).toString('hex')).slice(0, 24) }
function instructionsWithNonce(nonce, note) { return clip('NEXUS-CORRELATION ' + nonce + (note ? ' ' + sanitizeText(note, 200) : ''), LIMITS.maxInstructionsChars) }

/** Provider usage the agent reported: numeric fields only (never text), bounded. */
function usageOf(u) { if (!isObj(u)) return null; const out = {}; for (const [k, v] of Object.entries(u).slice(0, 12)) if (typeof v === 'number' && Number.isFinite(v)) out[clip(k, 40)] = v; return Object.keys(out).length ? out : null }
function adapterClass(agentRun) {
  const id = agentRun && agentRun.runtimeIdentity
  if (!isObj(id) || typeof id.adapterId !== 'string' || id.adapterId === '') return 'unidentified'
  return /fake|simulat|mock|stub/i.test(id.adapterId + ' ' + String(id.modelId || '')) ? 'fake-agent' : 'real-provider-candidate'
}

/**
 * Judge a canonical `run result` against what Nexus asked for (C-14). `doc` is `data.result` of `run result`.
 * `exp`: { runId, projectId, revisionId, contentHash, mode, depth, paths?, agents[], nonce?, allowFakeEvidence, rawBytes? }.
 * Returns { accepted, outcome, reasons, facts, findings, agents, evidenceClass }. `accepted` means "bound to the right candidate, complete
 * and trustworthy as evidence of the kind it is" — NOT that the code is clean. `outcome` is one of completed|partial|failed|cancelled|
 * pre-execution-failure|evidence-invalid. There is deliberately no `clean` field.
 */
function validateRunResult(doc, exp) {
  const reasons = []
  const bad = (code) => reasons.push(code)
  const facts = {}
  if (!isObj(doc) || doc.schemaVersion !== 1) return { accepted: false, outcome: 'evidence-invalid', reasons: ['result-not-canonical'], facts, findings: [], agents: [], evidenceClass: 'none' }
  const run = isObj(doc.qaRun) ? doc.qaRun : null
  const rev = isObj(doc.projectRevision) ? doc.projectRevision : null
  const snap = isObj(doc.projectSnapshot) ? doc.projectSnapshot : null
  if (!run) bad('qaRun-missing')
  if (!rev) bad('projectRevision-missing')
  if (!snap) bad('projectSnapshot-missing')
  if (reasons.length) return { accepted: false, outcome: 'evidence-invalid', reasons, facts, findings: [], agents: [], evidenceClass: 'none' }
  facts.exportKind = clip(doc.exportKind, 40); facts.qaRunStatus = run.status; facts.runId = run.id; facts.revisionId = rev.id; facts.snapshotId = snap.id
  facts.hashVersion = rev.hashVersion === undefined ? null : rev.hashVersion
  if (run.id !== exp.runId) bad('run-id-mismatch')
  if (run.projectId !== exp.projectId) bad('project-id-mismatch')
  if (rev.projectId !== exp.projectId) bad('revision-project-mismatch')
  if (rev.id !== exp.revisionId) bad('revision-id-mismatch')
  if (exp.contentHash && rev.contentHash !== exp.contentHash) bad('revision-content-hash-mismatch')
  if (rev.hashVersion !== REQUIRED.hashVersion) bad('hash-version-not-' + REQUIRED.hashVersion)
  if (snap.projectRevisionId !== exp.revisionId) bad('snapshot-revision-mismatch')
  if (snap.projectId !== exp.projectId) bad('snapshot-project-mismatch')
  if (run.snapshotId !== snap.id) bad('run-snapshot-mismatch')
  if (snap.contentHash !== rev.contentHash) bad('snapshot-hash-differs-from-revision')
  if (run.mode !== exp.mode) bad('mode-mismatch')
  const depth = run.configuration && run.configuration.executionSafeguards && run.configuration.executionSafeguards.depth
  if (exp.depth && depth !== exp.depth) bad('depth-mismatch:' + String(depth))
  const specs = Array.isArray(doc.targetSpecs) ? doc.targetSpecs : []
  // a run that failed before any agent started never persisted its TargetSpec (observed against the real runtime): its scope is not judged, its outcome is
  const failedBeforeAgents = run.status === 'failed' && (Array.isArray(doc.agentRuns) ? doc.agentRuns : []).length === 0
  if (exp.mode === 'targeted' && failedBeforeAgents) { if (specs.length > 1) bad('target-spec-count:' + specs.length) }
  else if (exp.mode === 'targeted') {
    if (specs.length !== 1) bad('target-spec-count:' + specs.length)
    else {
      const s = specs[0]
      if (s.snapshotId !== snap.id) bad('target-spec-snapshot-mismatch')
      if (s.qaRunId !== run.id) bad('target-spec-run-mismatch')
      const got = uniq((s.includePaths || []).map((p) => String(p).replace(/\/+$/, ''))).sort()
      const want = uniq((exp.paths || []).map((p) => String(p).replace(/\/+$/, ''))).sort()
      if (JSON.stringify(got) !== JSON.stringify(want)) bad('target-spec-paths-mismatch')
    }
  } else if (specs.length !== 0) bad('full-run-has-target-spec')
  if (exp.nonce) {
    const message = run.configuration && run.configuration.instructions && run.configuration.instructions.message
    if (typeof message !== 'string' || !message.includes(exp.nonce)) bad('correlation-nonce-missing')
  }
  const agentRuns = Array.isArray(doc.agentRuns) ? doc.agentRuns : []
  const wanted = (exp.agents || []).map(stackIdOf)
  const agents = agentRuns.map((a) => ({ agentRunId: a.id, agentStackId: a.agentStackId, status: a.status, adapterId: a.runtimeIdentity && a.runtimeIdentity.adapterId ? clip(a.runtimeIdentity.adapterId, 80) : null, provider: a.runtimeIdentity && a.runtimeIdentity.provider ? clip(a.runtimeIdentity.provider, 60) : null, modelId: a.runtimeIdentity && a.runtimeIdentity.modelId ? clip(a.runtimeIdentity.modelId, 120) : null, class: adapterClass(a), failure: a.failure ? { code: clip(a.failure.code, 60), retryable: a.failure.retryable === true } : null, usage: usageOf(a.usage) }))
  // a run that failed before any agent started (typically an invalid target path) is a pre-execution failure, not an agent-coverage gap
  const preExecution = run.status === 'failed' && agentRuns.length === 0
  if (!preExecution) for (const w of wanted) if (!agents.some((a) => a.agentStackId === w)) bad('agent-not-run:' + w)
  const classes = uniq(agents.map((a) => a.class))
  const evidenceClass = classes.length === 0 ? 'none' : classes.length === 1 ? classes[0] : 'mixed'
  if (agents.length > 0 && evidenceClass === 'unidentified') bad('adapter-identity-missing')
  if (evidenceClass === 'mixed') bad('mixed-adapter-classes')
  if (evidenceClass === 'fake-agent' && exp.allowFakeEvidence !== true) bad('fake-agent-evidence-not-allowed')
  const findings = []
  for (const f of Array.isArray(doc.findings) ? doc.findings : []) {
    if (!isObj(f)) { bad('finding-malformed'); continue }
    if (f.qaRunId !== run.id) bad('finding-from-another-run')
    if (!agentRuns.some((a) => a.id === f.agentRunId)) bad('finding-agent-run-unknown')
    findings.push({ findingId: f.id, agentRunId: f.agentRunId, sourceAgentStackId: f.sourceAgentStackId, category: clip(f.category, 40), severity: f.severity, confidence: f.confidence, title: sanitizeText(f.title, 200), locations: (Array.isArray(f.locations) ? f.locations : []).slice(0, 10).map((l) => ({ path: sanitizeText(l && l.relativePath, 300), line: l && typeof l.startLine === 'number' ? l.startLine : null })), evidenceIds: (Array.isArray(f.evidenceIds) ? f.evidenceIds : []).slice(0, 20).map((e) => clip(e, 60)) })
  }
  facts.findingCount = findings.length; facts.agentRunCount = agents.length
  if (exp.rawBytes !== undefined && exp.rawBytes > LIMITS.canonicalExportBytes) bad('export-over-canonical-limit')

  let outcome
  const status = run.status
  if (reasons.length) outcome = 'evidence-invalid'
  else if (!TERMINAL_RUN.includes(status)) { bad('run-not-terminal:' + String(status)); outcome = 'evidence-invalid' }
  else if (status === 'failed' && agentRuns.length === 0) outcome = 'pre-execution-failure'
  else if (status === 'completed') {
    const unfinished = agents.filter((a) => a.status !== 'completed' && wanted.includes(a.agentStackId))
    if (unfinished.length || agents.length === 0) { bad('completed-run-with-unfinished-agents'); outcome = 'evidence-invalid' } else outcome = 'completed'
  } else outcome = status
  // an evidence-invalid result is never accepted; pre-execution failure, partial, failed and cancelled are terminal but never acceptable evidence
  const accepted = outcome === 'completed' && reasons.length === 0
  return { accepted, outcome, reasons, facts, findings: findings.slice(0, LIMITS.maxFindingsKept), agents, evidenceClass, findingsTruncated: findings.length > LIMITS.maxFindingsKept }
}

/** Validate the project/revision list read back from `project revisions` (the binding of a Nexus candidate to a Sentry revision). */
function readRevisions(envelope, projectId) {
  if (!isObj(envelope) || envelope.ok !== true || !isObj(envelope.data)) return { ok: false, reason: 'not-ok' }
  const d = envelope.data
  if (d.projectId !== projectId) return { ok: false, reason: 'project-mismatch' }
  if (!Array.isArray(d.revisions) || typeof d.currentRevisionId !== 'string') return { ok: false, reason: 'malformed' }
  const list = []
  for (const r of d.revisions) {
    if (!isObj(r) || !ID.revision.test(String(r.revisionId)) || !HEX64.test(String(r.contentHash))) return { ok: false, reason: 'malformed-revision' }
    list.push({ revisionId: r.revisionId, importedAt: String(r.importedAt), contentHash: r.contentHash, current: r.current === true, runIds: Array.isArray(r.runIds) ? r.runIds.filter((x) => typeof x === 'string') : [] })
  }
  const currents = list.filter((r) => r.current)
  if (currents.length !== 1 || currents[0].revisionId !== d.currentRevisionId) return { ok: false, reason: 'current-revision-inconsistent' }
  return { ok: true, currentRevisionId: d.currentRevisionId, revisions: list }
}

module.exports = {
  CONTRACT_ID, REQUIRED, LIMITS, EXIT, TERMINAL_RUN, AGENTS, MODES, DEPTHS, ID, HEX64, MUTATING, DEFINITE_NOT_DONE,
  stackIdOf, sanitizeText, validateCapabilities, parseEnvelope, interpret, newNonce, instructionsWithNonce, adapterClass, validateRunResult, readRevisions, sha256, clip,
}

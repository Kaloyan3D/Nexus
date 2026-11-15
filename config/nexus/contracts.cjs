'use strict'

/**
 * nexus/contracts — Nova (P3/N01) pure contracts. No filesystem, no clock
 * reads other than `new Date()` in id helpers' callers, no process state.
 *
 * Defines, for the Controller-owned Nova task journal (`task-store.cjs`) and
 * the evidence layer (`evidence.cjs`):
 *   - identity formats. Nova identities are DISJOINT from the legacy
 *     `TASK-NNNN` / `task_<32hex>` (TaskController) and `nt_<32hex>` (P2
 *     managed intake) namespaces, so every legacy entry point can refuse them
 *     by shape alone (`isNovaIdentity`);
 *   - canonical JSON and digests (the only serialization that is hashed);
 *   - the task lifecycle table, including the states N01 reserves for N03;
 *   - the effect, evidence and candidate/snapshot identity contracts.
 *
 * A digest in these contracts is an integrity binding, never proof of who
 * issued it. Issuer identity comes only from `evidence.cjs` signature
 * verification against a host-registered key, or from Controller origin.
 */

const crypto = require('node:crypto')

const SCHEMA = Object.freeze({ record: 1, snapshotManifest: 1, attestation: 1 })

class NovaError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'NovaError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

// ── identities ──────────────────────────────────────────────────────────────
const ID_PATTERNS = Object.freeze({
  task: /^nv_[0-9a-f]{32}$/,
  taskInstance: /^nova_[0-9a-f]{32}$/,
  attempt: /^na_[0-9a-f]{32}$/,
  operation: /^nop_[0-9a-f]{32}$/,
  evidence: /^ne_[0-9a-f]{32}$/,
  budget: /^nb_[0-9a-f]{32}$/,
  plan: /^nvp_[0-9a-f]{32}$/,
  candidate: /^cand_[0-9a-f]{64}$/,
})
// Any value that is shaped like a Nova identity. Used by legacy refusal guards.
const NOVA_IDENTITY = /^(nv|nova|na|nop|ne|nb|nvp)_[0-9a-f]{32}$|^cand_[0-9a-f]{64}$/
const OP_KEY = /^[A-Za-z0-9._:-]{1,128}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const ZERO_HASH = '0'.repeat(64)

const newId = (prefix) => prefix + '_' + crypto.randomBytes(16).toString('hex')
const newTaskId = () => newId('nv')
const newTaskInstanceId = () => newId('nova')
const newAttemptId = () => newId('na')
const newOperationId = () => newId('nop')
const newEvidenceId = () => newId('ne')
const newBudgetId = () => newId('nb')
const newPlanId = () => newId('nvp')
const isNovaIdentity = (value) => typeof value === 'string' && NOVA_IDENTITY.test(value)

// ── canonical JSON + digests ────────────────────────────────────────────────
function canonicalize(value, depth = 0) {
  if (depth > 32) throw new NovaError('CONTRACT_INVALID', 'value nests deeper than 32 levels')
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string': return JSON.stringify(value)
    case 'boolean': return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) throw new NovaError('CONTRACT_INVALID', 'non-finite number')
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) return '[' + value.map((item) => canonicalize(item === undefined ? null : item, depth + 1)).join(',') + ']'
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) throw new NovaError('CONTRACT_INVALID', 'only plain objects are canonicalizable')
      const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
      return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalize(value[key], depth + 1)).join(',') + '}'
    }
    default: throw new NovaError('CONTRACT_INVALID', 'unsupported value type: ' + typeof value)
  }
}
const sha256Hex = (input) => crypto.createHash('sha256').update(input).digest('hex')
const digest = (value) => sha256Hex(canonicalize(value))

// ── lifecycle ───────────────────────────────────────────────────────────────
const STATES = Object.freeze([
  'prepared', 'executing', 'candidate_frozen', 'verifying', 'reviewing_or_exempt',
  'ready_to_complete', 'complete', 'repair_pending', 'held', 'cancelling', 'interrupted',
])
const TRANSITIONS = Object.freeze({
  prepared: ['executing', 'held', 'cancelling'],
  executing: ['candidate_frozen', 'held', 'cancelling'],
  candidate_frozen: ['verifying', 'held', 'cancelling'],
  verifying: ['reviewing_or_exempt', 'repair_pending', 'held', 'cancelling'],
  reviewing_or_exempt: ['ready_to_complete', 'repair_pending', 'held', 'cancelling'],
  ready_to_complete: ['complete', 'repair_pending', 'held', 'cancelling'],
  repair_pending: ['executing', 'held', 'cancelling'],
  held: ['cancelling'],
  cancelling: ['interrupted', 'held'],
  interrupted: [],
  complete: [],
})
const TERMINAL = Object.freeze(['complete', 'interrupted'])
/**
 * States whose entry is decided by N03's completion gate (receipts, review,
 * policy). N01 defines them in the table so the lifecycle is one contract, but
 * the store refuses to enter them: evidence can never make a task ready or
 * complete, and N01 ships no code that could.
 */
const RESERVED_STATES = Object.freeze(['ready_to_complete', 'complete'])
/** Entered only through a dedicated API, never through the generic transition. */
const DEDICATED_ENTRY = Object.freeze({ executing: 'openAttempt', candidate_frozen: 'registerCandidate' })
const ATTEMPT_CLOSING_STATES = Object.freeze(['repair_pending', 'interrupted', 'complete'])
/**
 * A task held for an UNCERTAIN EFFECT may return to the state it was held from, but only through the dedicated `hold_released` record: every
 * unresolved operation must have been resolved from trusted evidence first and a trusted `hold-release` observation must name the release.
 * Holds for any other reason (a conflicting response, an interrupted verification, a test hold) are never released: they can only be abandoned.
 */
const HOLD_RELEASABLE_TO = Object.freeze(['executing', 'candidate_frozen', 'verifying', 'reviewing_or_exempt'])
const HOLD_RELEASE_EVIDENCE_KIND = 'hold-release'
const EFFECT_STATES = Object.freeze(['intended', 'succeeded', 'failed', 'held'])
const EFFECT_OUTCOMES = Object.freeze(['succeeded', 'failed', 'uncertain'])
const EFFECT_RESOLUTIONS = Object.freeze(['succeeded', 'failed'])
const REPLAY_POLICIES = Object.freeze(['never', 'safe-by-contract'])
const EVIDENCE_CLASSES = Object.freeze({
  claim: 'agent_claim',
  observation: 'controller_observation',
  attestation: 'verifier_attestation',
})
const TRUSTED_EVIDENCE_CLASSES = Object.freeze([EVIDENCE_CLASSES.observation, EVIDENCE_CLASSES.attestation])
const VERDICTS = Object.freeze(['pass', 'fail', 'inconclusive'])
const RECORD_TYPES = Object.freeze([
  'task_created', 'attempt_opened', 'candidate_registered', 'state_transition',
  'effect_intent', 'effect_outcome', 'effect_conflict', 'effect_resolution', 'hold_released',
  'evidence_recorded', 'budget_allocated', 'verification_planned', 'verification_verdict', 'completion_decided', 'integrity_event',
])

// ── limits ──────────────────────────────────────────────────────────────────
const LIMITS = Object.freeze({
  recordBytes: 256 * 1024,
  payloadBytes: 32 * 1024,
  paramsBytes: 8 * 1024,
  reasonChars: 300,
  kindChars: 64,
  manifestEntries: 20000,
  pathBytes: 1024,
})
const KIND = /^[a-z][a-z0-9._-]{0,63}$/

// ── snapshot manifest and candidate identity (contract only; capture is N03) ─
function normalizedPathKey(path) { return path.normalize('NFC').toLowerCase() }

function validateRelativePath(path) {
  if (typeof path !== 'string' || path === '') throw new NovaError('MANIFEST_INVALID', 'empty path')
  if (Buffer.byteLength(path, 'utf8') > LIMITS.pathBytes) throw new NovaError('MANIFEST_INVALID', 'path too long')
  if (path !== path.normalize('NFC')) throw new NovaError('MANIFEST_INVALID', 'path is not NFC-normalized: ' + JSON.stringify(path))
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw new NovaError('MANIFEST_INVALID', 'path is not a relative POSIX path: ' + JSON.stringify(path))
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw new NovaError('MANIFEST_INVALID', 'path has an empty, "." or ".." segment: ' + JSON.stringify(path))
  }
}

/** A relative link target must stay inside the snapshot root. */
function validateLinkTarget(entryPath, target) {
  validateRelativePathAllowingParents(target)
  const depth = entryPath.split('/').length - 1
  let level = depth
  for (const segment of target.split('/')) {
    if (segment === '..') level -= 1; else if (segment !== '.') level += 1
    if (level < 0) throw new NovaError('MANIFEST_INVALID', 'link escapes the snapshot root: ' + JSON.stringify(entryPath))
  }
}
function validateRelativePathAllowingParents(target) {
  if (typeof target !== 'string' || target === '' || target.includes('\0') || target.includes('\\') || target.startsWith('/') || /^[A-Za-z]:/.test(target)) {
    throw new NovaError('MANIFEST_INVALID', 'link target is not a relative POSIX path')
  }
}

/** Validate a manifest per the architecture's snapshot rules; returns it unchanged. */
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new NovaError('MANIFEST_INVALID', 'manifest must be an object')
  if (manifest.schema !== 'nexus.snapshot-manifest/' + SCHEMA.snapshotManifest) throw new NovaError('MANIFEST_INVALID', 'unsupported manifest schema')
  if (!manifest.base || typeof manifest.base !== 'object' || !['empty', 'git-tree', 'manifest'].includes(manifest.base.kind)) throw new NovaError('MANIFEST_INVALID', 'invalid base kind')
  if (manifest.base.kind === 'empty' ? manifest.base.digest !== null : !SHA256_HEX.test(String(manifest.base.digest))) throw new NovaError('MANIFEST_INVALID', 'invalid base digest')
  if (!Array.isArray(manifest.entries) || manifest.entries.length > LIMITS.manifestEntries) throw new NovaError('MANIFEST_INVALID', 'invalid entries')
  const seen = new Set()
  let previous = null
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object') throw new NovaError('MANIFEST_INVALID', 'entry must be an object')
    validateRelativePath(entry.path)
    const key = normalizedPathKey(entry.path)
    if (seen.has(key)) throw new NovaError('MANIFEST_INVALID', 'ambiguous path identity (case/normalization collision): ' + JSON.stringify(entry.path))
    seen.add(key)
    if (previous !== null && Buffer.compare(Buffer.from(previous), Buffer.from(entry.path)) >= 0) throw new NovaError('MANIFEST_INVALID', 'entries are not in strict bytewise path order')
    previous = entry.path
    if (entry.deleted === true) {
      if (entry.blob !== null || entry.mode !== null) throw new NovaError('MANIFEST_INVALID', 'a deletion carries no blob or mode: ' + JSON.stringify(entry.path))
      continue
    }
    if (entry.deleted !== false) throw new NovaError('MANIFEST_INVALID', 'deleted must be a boolean')
    if (entry.mode === '160000') throw new NovaError('MANIFEST_INVALID', 'submodule entries are not supported')
    if (!['100644', '100755', '120000'].includes(entry.mode)) throw new NovaError('MANIFEST_INVALID', 'unsupported mode: ' + String(entry.mode))
    if (!SHA256_HEX.test(String(entry.blob))) throw new NovaError('MANIFEST_INVALID', 'invalid blob digest: ' + JSON.stringify(entry.path))
    if (entry.mode === '120000') validateLinkTarget(entry.path, entry.target)
  }
  return manifest
}
const snapshotDigest = (manifest) => digest(validateManifest(manifest))

/**
 * The candidate identity binds one task attempt's frozen snapshot to its
 * workspace. `candidateId` is deterministic: the same inputs always name the
 * same candidate, a different attempt or workspace never does.
 */
function candidateIdentity(input) {
  for (const [field, pattern] of [['taskId', ID_PATTERNS.task], ['taskInstanceId', ID_PATTERNS.taskInstance], ['attemptId', ID_PATTERNS.attempt]]) {
    if (typeof input[field] !== 'string' || !pattern.test(input[field])) throw new NovaError('CANDIDATE_INVALID', field + ' is not a Nova identity')
  }
  if (typeof input.workspaceId !== 'string' || input.workspaceId === '') throw new NovaError('CANDIDATE_INVALID', 'workspaceId is required')
  for (const field of ['snapshotDigest']) if (!SHA256_HEX.test(String(input[field]))) throw new NovaError('CANDIDATE_INVALID', field + ' must be a sha256 hex digest')
  if (input.baseDigest !== null && input.baseDigest !== undefined && !SHA256_HEX.test(String(input.baseDigest))) throw new NovaError('CANDIDATE_INVALID', 'baseDigest must be null or a sha256 hex digest')
  return Object.freeze({
    schema: 'nexus.candidate/1',
    taskId: input.taskId,
    taskInstanceId: input.taskInstanceId,
    attemptId: input.attemptId,
    workspaceId: input.workspaceId,
    baseDigest: input.baseDigest === undefined ? null : input.baseDigest,
    snapshotDigest: input.snapshotDigest,
  })
}
const candidateId = (identity) => 'cand_' + digest(identity)

// ── attestation signing input ───────────────────────────────────────────────
const ATTESTATION_DOMAIN = 'nexus.evidence.attestation/1\n'
const ATTESTATION_FIELDS = Object.freeze([
  'schema', 'verifierId', 'keyId', 'taskId', 'taskInstanceId', 'attemptId', 'workspaceId',
  'candidateId', 'operationId', 'kind', 'subjectDigest', 'verdict', 'nonce', 'issuedAt',
])
/** Exactly the bytes a verifier signs: a domain tag plus the canonical binding. */
function attestationSigningInput(binding) {
  const extra = Object.keys(binding).filter((key) => !ATTESTATION_FIELDS.includes(key))
  if (extra.length) throw new NovaError('ATTESTATION_INVALID', 'unknown binding fields: ' + extra.join(','))
  return Buffer.from(ATTESTATION_DOMAIN + canonicalize(binding), 'utf8')
}

// ── N03 verification domain constants ───────────────────────────────────────
const CHECK_KINDS = Object.freeze(['test', 'build', 'static', 'review', 'evidence-validation'])
const CHECK_OUTCOMES = Object.freeze(['pass', 'fail', 'masked', 'error', 'unavailable', 'interrupted', 'invalid'])
const VERDICT_OUTCOMES = Object.freeze(['passed', 'failed', 'incomplete', 'interrupted', 'unverifiable'])
const REVIEW_DISPOSITIONS = Object.freeze(['independent-pass', 'not-required', 'operator-override'])
const EVIDENCE_KINDS = Object.freeze({ started: 'check-started', result: 'check-result', override: 'operator-override', capture: 'snapshot-capture' })

module.exports = {
  CHECK_KINDS, CHECK_OUTCOMES, VERDICT_OUTCOMES, REVIEW_DISPOSITIONS, EVIDENCE_KINDS,
  SCHEMA, NovaError, ID_PATTERNS, NOVA_IDENTITY, OP_KEY, SHA256_HEX, ZERO_HASH, KIND, LIMITS,
  newTaskId, newTaskInstanceId, newAttemptId, newOperationId, newEvidenceId, newBudgetId, newPlanId, isNovaIdentity,
  canonicalize, sha256Hex, digest,
  STATES, TRANSITIONS, TERMINAL, RESERVED_STATES, DEDICATED_ENTRY, ATTEMPT_CLOSING_STATES, HOLD_RELEASABLE_TO, HOLD_RELEASE_EVIDENCE_KIND,
  EFFECT_STATES, EFFECT_OUTCOMES, EFFECT_RESOLUTIONS, REPLAY_POLICIES,
  EVIDENCE_CLASSES, TRUSTED_EVIDENCE_CLASSES, VERDICTS, RECORD_TYPES,
  validateManifest, snapshotDigest, candidateIdentity, candidateId,
  ATTESTATION_DOMAIN, ATTESTATION_FIELDS, attestationSigningInput,
}

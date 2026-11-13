'use strict'

/**
 * nexus/evidence — Nova (P3/N01) evidence admission policy.
 *
 * Three classes, never conflated:
 *   agent_claim            untrusted. Whatever an agent, tool or transport said.
 *                          Stored for audit; satisfies nothing.
 *   controller_observation the trusted Controller recorded something it itself
 *                          observed (a process exit, a digest it computed).
 *                          Issuer identity is the in-process Controller
 *                          capability (see task-store `authorize`), not a
 *                          signature.
 *   verifier_attestation   an independent verifier signed a binding with an
 *                          Ed25519 key that TRUSTED HOST CONFIGURATION
 *                          registered (`verifiers`). Issuer identity is the
 *                          signature check against that registry — a matching
 *                          digest alone proves nothing about who produced it.
 *
 * Every trusted record is bound to the exact task, task instance, attempt,
 * workspace, candidate identity and (when given) operation it speaks about.
 * Admission fails closed on any mismatch. This module is pure policy: it never
 * writes, never changes lifecycle, and no evidence it admits can mark a task
 * verified or complete — N01 has no such transition (`RESERVED_STATES`).
 */

const crypto = require('node:crypto')
const C = require('./contracts.cjs')

const { NovaError } = C

function boundedPayload(payload) {
  if (payload === undefined) return { payload: null, payloadDigest: null }
  const text = C.canonicalize(payload)
  if (Buffer.byteLength(text, 'utf8') > C.LIMITS.payloadBytes) throw new NovaError('EVIDENCE_INVALID', 'payload exceeds ' + C.LIMITS.payloadBytes + ' bytes (store large artifacts by digest)')
  return { payload, payloadDigest: C.sha256Hex(text) }
}

function validateKind(kind) {
  if (typeof kind !== 'string' || !C.KIND.test(kind)) throw new NovaError('EVIDENCE_INVALID', 'kind must match ' + String(C.KIND))
}

/** Parse and validate the host-registered verifier keys (fail closed at startup). */
function loadVerifierRegistry(verifiers) {
  const registry = new Map()
  for (const [keyId, entry] of Object.entries(verifiers || {})) {
    if (!entry || typeof entry.verifierId !== 'string' || entry.verifierId === '') throw new NovaError('VERIFIER_REGISTRY_INVALID', 'key ' + keyId + ' has no verifierId')
    if (!Array.isArray(entry.purposes) || !entry.purposes.length || !entry.purposes.every((purpose) => typeof purpose === 'string' && C.KIND.test(purpose))) throw new NovaError('VERIFIER_REGISTRY_INVALID', 'key ' + keyId + ' needs purposes')
    let publicKey
    try { publicKey = typeof entry.publicKey === 'string' || Buffer.isBuffer(entry.publicKey) ? crypto.createPublicKey(entry.publicKey) : entry.publicKey } catch { publicKey = null }
    if (!publicKey || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new NovaError('VERIFIER_REGISTRY_INVALID', 'key ' + keyId + ' must be an Ed25519 public key')
    registry.set(keyId, Object.freeze({ keyId, verifierId: entry.verifierId, purposes: Object.freeze([...entry.purposes]), publicKey, revoked: entry.revoked === true }))
  }
  return registry
}

/**
 * @param {object} [options]
 * @param {Object<string,{verifierId:string,publicKey:string|KeyObject,purposes:string[],revoked?:boolean}>} [options.verifiers]
 *        keyId -> registered verifier key. Supplied by trusted host code only.
 */
function createEvidencePolicy(options = {}) {
  const registry = loadVerifierRegistry(options.verifiers)

  function attemptOf(task, attemptId, closedOk) {
    const attempt = task.attempts.get(attemptId)
    if (!attempt) throw new NovaError('UNKNOWN_ATTEMPT', 'the attempt does not belong to this task')
    if (attempt.open && task.currentAttemptId === attemptId) return attempt
    // The one exception: Controller-observed resolution evidence for an
    // operation that is held (its attempt closed while the outcome was unknown).
    if (closedOk) {
      const effect = task.effects.get(closedOk)
      if (effect && effect.attemptId === attemptId && effect.state === 'held') return attempt
    }
    throw new NovaError('STALE_ATTEMPT', 'evidence may only be recorded against the current open attempt')
  }

  function bindingChecks(task, attempt, fields) {
    if (fields.candidateId !== null && fields.candidateId !== undefined) {
      if (!attempt.candidate) throw new NovaError('CANDIDATE_MISMATCH', 'the attempt has no registered candidate')
      if (fields.candidateId !== attempt.candidate.candidateId) throw new NovaError('CANDIDATE_MISMATCH', 'the evidence names a different candidate than the attempt registered')
    }
    if (fields.operationId !== null && fields.operationId !== undefined) {
      const effect = task.effects.get(fields.operationId)
      if (!effect || effect.attemptId !== attempt.attemptId) throw new NovaError('OPERATION_MISMATCH', 'the operation does not belong to this attempt')
    }
  }

  function common(task, input, closedOk) {
    validateKind(input.kind)
    const attempt = attemptOf(task, input.attemptId, closedOk)
    const { payload, payloadDigest } = boundedPayload(input.payload)
    return { attempt, payload, payloadDigest }
  }

  /** An agent/tool statement: recorded, labelled untrusted, satisfies nothing. */
  function admitClaim(task, input) {
    const { attempt, payload, payloadDigest } = common(task, input)
    const candidate = input.candidateId === undefined ? null : input.candidateId
    const operation = input.operationId === undefined ? null : input.operationId
    bindingChecks(task, attempt, { candidateId: candidate, operationId: operation })
    if (input.subjectDigest !== undefined && input.subjectDigest !== null && !C.SHA256_HEX.test(String(input.subjectDigest))) throw new NovaError('EVIDENCE_INVALID', 'subjectDigest must be a sha256 hex digest')
    return {
      evidenceId: C.newEvidenceId(), class: C.EVIDENCE_CLASSES.claim, trusted: false, origin: 'claim', kind: input.kind,
      attemptId: attempt.attemptId, workspaceId: task.workspace.id, candidateId: candidate, operationId: operation,
      subjectDigest: input.subjectDigest || null, verdict: null, payload, payloadDigest, attestation: null,
    }
  }

  /** Something the trusted Controller itself observed. */
  function admitObservation(task, input) {
    const { attempt, payload, payloadDigest } = common(task, input, input.operationId || null)
    const candidate = input.candidateId === undefined ? null : input.candidateId
    const operation = input.operationId === undefined ? null : input.operationId
    bindingChecks(task, attempt, { candidateId: candidate, operationId: operation })
    if (input.verdict !== undefined && input.verdict !== null && !C.VERDICTS.includes(input.verdict)) throw new NovaError('EVIDENCE_INVALID', 'invalid verdict')
    if (input.subjectDigest !== undefined && input.subjectDigest !== null && !C.SHA256_HEX.test(String(input.subjectDigest))) throw new NovaError('EVIDENCE_INVALID', 'subjectDigest must be a sha256 hex digest')
    return {
      evidenceId: C.newEvidenceId(), class: C.EVIDENCE_CLASSES.observation, trusted: true, origin: 'controller', kind: input.kind,
      attemptId: attempt.attemptId, workspaceId: task.workspace.id, candidateId: candidate, operationId: operation,
      subjectDigest: input.subjectDigest || null, verdict: input.verdict || null, payload, payloadDigest, attestation: null,
    }
  }

  /** A signed verifier statement, verified against the host key registry. */
  function admitAttestation(task, input) {
    const supplied = input.attestation
    if (!supplied || typeof supplied !== 'object' || !supplied.binding || typeof supplied.binding !== 'object' || typeof supplied.signature !== 'string') throw new NovaError('ATTESTATION_INVALID', 'an attestation needs a binding and a signature')
    const binding = supplied.binding
    let signingInput
    try { signingInput = C.attestationSigningInput(binding) } catch (error) { throw error instanceof NovaError ? error : new NovaError('ATTESTATION_INVALID', String(error && error.message)) }
    if (binding.schema !== 'nexus.attestation/' + C.SCHEMA.attestation) throw new NovaError('ATTESTATION_INVALID', 'unsupported attestation schema')
    const key = registry.get(binding.keyId)
    // Unknown, revoked or unscoped keys are refused before any signature work.
    if (!key) throw new NovaError('ATTESTATION_UNTRUSTED', 'the attestation key is not registered')
    if (key.revoked) throw new NovaError('ATTESTATION_UNTRUSTED', 'the attestation key is revoked')
    if (key.verifierId !== binding.verifierId) throw new NovaError('ATTESTATION_UNTRUSTED', 'the key is registered to a different verifier')
    if (!key.purposes.includes(binding.kind)) throw new NovaError('ATTESTATION_UNTRUSTED', 'the key is not registered for this evidence kind')
    let signature
    try { signature = Buffer.from(supplied.signature, 'base64') } catch { signature = Buffer.alloc(0) }
    if (signature.length !== 64 || !crypto.verify(null, signingInput, key.publicKey, signature)) throw new NovaError('ATTESTATION_FORGED', 'the signature does not verify for the registered key')
    // Binding: the signed statement must describe exactly this task state.
    if (binding.taskId !== task.taskId || binding.taskInstanceId !== task.taskInstanceId) throw new NovaError('BINDING_MISMATCH', 'the attestation names a different task')
    if (binding.workspaceId !== task.workspace.id) throw new NovaError('BINDING_MISMATCH', 'the attestation names a different workspace')
    validateKind(binding.kind)
    const attempt = attemptOf(task, binding.attemptId)
    if (typeof binding.candidateId !== 'string' || !C.ID_PATTERNS.candidate.test(binding.candidateId)) throw new NovaError('ATTESTATION_INVALID', 'an attestation must name a candidate')
    bindingChecks(task, attempt, { candidateId: binding.candidateId, operationId: binding.operationId === undefined ? null : binding.operationId })
    if (!C.SHA256_HEX.test(String(binding.subjectDigest))) throw new NovaError('ATTESTATION_INVALID', 'subjectDigest must be a sha256 hex digest')
    if (attempt.candidate.identity.snapshotDigest !== binding.subjectDigest) throw new NovaError('CANDIDATE_MISMATCH', 'the attested subject is not the registered candidate snapshot')
    if (!C.VERDICTS.includes(binding.verdict)) throw new NovaError('ATTESTATION_INVALID', 'invalid verdict')
    if (typeof binding.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(binding.nonce)) throw new NovaError('ATTESTATION_INVALID', 'invalid nonce')
    if (typeof binding.issuedAt !== 'string' || Number.isNaN(Date.parse(binding.issuedAt))) throw new NovaError('ATTESTATION_INVALID', 'invalid issuedAt')
    const bindingDigest = C.digest(binding)
    const nonceKey = binding.verifierId + '\n' + binding.nonce
    const seen = task.attestationNonces.get(nonceKey)
    if (seen && seen.bindingDigest !== bindingDigest) throw new NovaError('ATTESTATION_NONCE_REUSE', 'the nonce was already used for a different statement')
    if (seen) return { duplicateOf: seen.evidenceId }
    const { payload, payloadDigest } = boundedPayload(input.payload)
    return {
      evidenceId: C.newEvidenceId(), class: C.EVIDENCE_CLASSES.attestation, trusted: true, origin: 'verifier:' + binding.verifierId, kind: binding.kind,
      attemptId: attempt.attemptId, workspaceId: task.workspace.id, candidateId: binding.candidateId,
      operationId: binding.operationId === undefined ? null : binding.operationId,
      subjectDigest: binding.subjectDigest, verdict: binding.verdict, payload, payloadDigest,
      attestation: { keyId: binding.keyId, verifierId: binding.verifierId, binding, bindingDigest, signature: supplied.signature },
    }
  }

  /**
   * What the trusted evidence says about one candidate. This is INPUT to N03's
   * completion gate; it changes nothing and `satisfied` is never a lifecycle
   * transition.
   */
  function summarize(task, query) {
    const attempt = task.attempts.get(query.attemptId)
    if (!attempt) throw new NovaError('UNKNOWN_ATTEMPT', 'the attempt does not belong to this task')
    const wanted = query.candidateId === undefined ? (attempt.candidate && attempt.candidate.candidateId) : query.candidateId
    const result = { attemptId: attempt.attemptId, candidateId: wanted || null, claims: 0, observations: [], attestations: [], satisfied: {} }
    for (const item of task.evidence.values()) {
      if (item.attemptId !== attempt.attemptId) continue
      if (item.class === C.EVIDENCE_CLASSES.claim) { result.claims += 1; continue }
      if (!wanted || item.candidateId !== wanted) continue
      const row = { evidenceId: item.evidenceId, kind: item.kind, verdict: item.verdict, operationId: item.operationId, origin: item.origin }
      if (item.class === C.EVIDENCE_CLASSES.attestation) {
        result.attestations.push(row)
        if (item.verdict === 'pass' && result.satisfied[item.kind] !== 'fail') result.satisfied[item.kind] = 'pass'
        else if (item.verdict === 'fail') result.satisfied[item.kind] = 'fail'
      } else result.observations.push(row)
    }
    return result
  }

  return Object.freeze({ admitClaim, admitObservation, admitAttestation, summarize, verifierIds: () => [...registry.values()].map((key) => ({ keyId: key.keyId, verifierId: key.verifierId, purposes: key.purposes, revoked: key.revoked })) })
}

module.exports = { createEvidencePolicy, loadVerifierRegistry }

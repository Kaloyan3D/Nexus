'use strict'

/**
 * nexus/nova-activation — the ONE explicit, development-only way a DSH-hosted Controller may turn on Nexus Nova.
 *
 * The shipped host never enables Nova on its own. A host enables it only when ALL of these hold; any other state is `inactive` with a named reason:
 *   1. the environment names an activation file (`NEXUS_NOVA_DEV_ACTIVATION=<absolute path>`): without it nothing is read, nothing is loaded;
 *   2. the file is a regular, non-symlink, owner-only (mode 0600) file owned by the user running the host, small, with EXACTLY the documented keys;
 *   3. it says `environment: "development"` and carries the literal acknowledgement that it is not for production;
 *   4. it is bound to THIS host: the realpath of the install root and of the data root must equal the host's own (a file copied to another
 *      install, or an environment variable leaked to the real install, activates nothing);
 *   5. it has not expired (the lifetime is bounded at 14 days) and is not dated in the future;
 *   6. it pins the SHA-256 of the development composition that will be loaded, and that file's bytes must match the pin.
 * `NODE_ENV=production` refuses unconditionally. The result carries only plain data; loading the composition and attaching the lifecycle are the
 * Controller host plugin's job and happen exactly once per core (see controller.cjs).
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const SCHEMA = 'nexus-nova-dev-activation/1'
const ENV_VAR = 'NEXUS_NOVA_DEV_ACTIVATION'
const ACKNOWLEDGEMENT = 'DEVELOPMENT-ONLY-NOT-FOR-PRODUCTION'
const COMPOSITION_REL = Object.freeze(['config', 'nexus', 'dev', 'nova-dev-composition.cjs'])
// scripted: everything doubled. provider: real worker + reviewer, doubled classifier and QA runtime. real: real worker, router/classifier, reviewer AND the real audited Sentry runtime (a broker the operator started) — the record then also names that broker's descriptor file.
const MODES = Object.freeze(['scripted', 'provider', 'real', 'intercepted', 'simulated-sentry', 'desktop'])
// force-complex / force-parallel: REAL mode only — the router's documented trusted-composition evaluation seam (`force`, recorded as `forced: true`, every hard constraint still enforced); never a request field
const SCENARIOS = Object.freeze(['clean', 'defect', 'speculative', 'tools', 'force-complex', 'force-parallel', 'bench-force-simple', 'bench-force-complex'])
const MAX_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000
const MAX_FILE_BYTES = 8 * 1024
const KEYS = Object.freeze(['schema', 'environment', 'acknowledgement', 'installRoot', 'dataRoot', 'issuedAt', 'expiresAt', 'mode', 'scenario', 'compositionSha256'])

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const inactive = (reason, detail) => Object.freeze({ active: false, requested: reason !== 'not-requested', reason, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) })
const real = (p) => { try { return fs.realpathSync(p) } catch { return null } }
const compositionPath = (installRoot) => path.join(installRoot, ...COMPOSITION_REL)

/** Decide whether this host is activated. Never throws; never reads anything unless the environment names a file. */
function resolveActivation({ env = process.env, installRoot, dataRoot, now = Date.now(), uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  const requested = env && env[ENV_VAR]
  if (requested === undefined || requested === '') return inactive('not-requested')
  if (env.NODE_ENV === 'production') return inactive('production-environment')
  const file = String(requested)
  if (!path.isAbsolute(file)) return inactive('activation-path-not-absolute')
  let stat
  try { stat = fs.lstatSync(file) } catch { return inactive('activation-file-missing') }
  if (!stat.isFile() || stat.isSymbolicLink()) return inactive('activation-file-not-a-regular-file')
  if (uid !== null && stat.uid !== uid) return inactive('activation-file-not-owned-by-host-user')
  if ((stat.mode & 0o077) !== 0) return inactive('activation-file-permissions-too-open', 'mode must be 0600')
  if (stat.size > MAX_FILE_BYTES) return inactive('activation-file-too-large')
  let text, record
  try { text = fs.readFileSync(file, 'utf8'); record = JSON.parse(text) } catch { return inactive('activation-file-unreadable') }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return inactive('activation-file-malformed')
  const keys = Object.keys(record)
  const expectedKeys = record.mode === 'real' ? [...KEYS, 'brokerDescriptor'] : KEYS
  if (keys.length !== expectedKeys.length || !expectedKeys.every((k) => keys.includes(k))) return inactive('activation-file-keys', 'expected exactly: ' + expectedKeys.join(', '))
  if (record.schema !== SCHEMA) return inactive('activation-schema-unsupported')
  if (record.environment !== 'development') return inactive('activation-not-development')
  if (record.acknowledgement !== ACKNOWLEDGEMENT) return inactive('activation-acknowledgement-missing')
  if (!MODES.includes(record.mode)) return inactive('activation-mode-unsupported', 'supported: ' + MODES.join(', '))
  if (!SCENARIOS.includes(record.scenario)) return inactive('activation-scenario-unsupported', 'supported: ' + SCENARIOS.join(', '))
  if (record.mode === 'real' && !(typeof record.brokerDescriptor === 'string' && path.isAbsolute(record.brokerDescriptor) && record.brokerDescriptor.length <= 512)) return inactive('activation-broker-descriptor-invalid')
  const issued = Date.parse(record.issuedAt); const expires = Date.parse(record.expiresAt)
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return inactive('activation-dates-invalid')
  if (issued > now + 5 * 60 * 1000) return inactive('activation-issued-in-the-future')
  if (expires <= issued || expires - issued > MAX_LIFETIME_MS) return inactive('activation-lifetime-invalid', 'at most 14 days')
  if (expires <= now) return inactive('activation-expired')
  const installReal = real(installRoot); const dataReal = real(dataRoot)
  if (!installReal || !dataReal) return inactive('host-roots-unresolvable')
  if (real(record.installRoot) !== installReal) return inactive('activation-bound-to-another-install-root')
  if (real(record.dataRoot) !== dataReal) return inactive('activation-bound-to-another-data-root')
  const composition = compositionPath(installReal)
  let bytes; try { bytes = fs.readFileSync(composition) } catch { return inactive('development-composition-not-installed') }
  if (!/^[0-9a-f]{64}$/.test(String(record.compositionSha256)) || sha256(bytes) !== record.compositionSha256) return inactive('development-composition-digest-mismatch')
  return Object.freeze({
    active: true, requested: true, reason: 'activated',
    activationId: sha256(text).slice(0, 16),
    composition, compositionSha256: record.compositionSha256,
    ...(record.mode === 'real' ? { brokerDescriptor: record.brokerDescriptor } : {}),
    summary: Object.freeze({ kind: 'development-activation', active: true, mode: record.mode, scenario: record.scenario, issuedAt: new Date(issued).toISOString(), expiresAt: new Date(expires).toISOString(), activationId: sha256(text).slice(0, 16), notForProduction: true }),
  })
}

/**
 * Load the development composition of an ACCEPTED activation. This is the single deliberate dynamic edge of the host Controller: the file is not part of
 * the shipped require graph (the closure walker forbids non-literal requires, and this file must stay out of the closure), so it is reached only through
 * an activation that was bound to this install and data root and pinned its digest. The path is never taken from the request or the file: it is the fixed
 * location under the verified install root that resolveActivation checked.
 */
function loadComposition(activation) {
  if (!activation || activation.active !== true || typeof activation.composition !== 'string') throw new Error('no accepted development activation')
  return require('node:module').createRequire(activation.composition)(activation.composition)
}

/** What the host reports about a refused activation (plain data; no paths). */
const describe = (result) => (result.active ? result.summary : Object.freeze({ kind: 'development-activation', active: false, requested: result.requested, reason: result.reason }))

/** Operator tooling: write an activation file for ONE install/data root pair. Owner-only, short-lived, pinned to the composition's digest. */
function writeActivation({ installRoot, dataRoot, scenario = 'defect', mode = 'scripted', brokerDescriptor, ttlHours = 24, now = Date.now(), outFile }) {
  if (!path.isAbsolute(String(outFile || ''))) throw new Error('the activation file path must be absolute')
  const installReal = real(installRoot); const dataReal = real(dataRoot)
  if (!installReal || !dataReal) throw new Error('install root and data root must exist')
  const ttl = Number(ttlHours)
  if (!(ttl > 0) || ttl * 3600000 > MAX_LIFETIME_MS) throw new Error('ttlHours must be between 0 and 336')
  if (!MODES.includes(mode)) throw new Error('unsupported mode')
  if (!SCENARIOS.includes(scenario)) throw new Error('unsupported scenario')
  if (mode === 'real' && !(typeof brokerDescriptor === 'string' && path.isAbsolute(brokerDescriptor))) throw new Error('real mode needs the absolute path of the Sentry broker descriptor')
  let bytes; try { bytes = fs.readFileSync(compositionPath(installReal)) } catch { throw new Error('the development composition is not installed under this install root') }
  const record = { schema: SCHEMA, environment: 'development', acknowledgement: ACKNOWLEDGEMENT, installRoot: installReal, dataRoot: dataReal, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl * 3600000).toISOString(), mode, scenario, compositionSha256: sha256(bytes), ...(mode === 'real' ? { brokerDescriptor } : {}) }
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  const fd = fs.openSync(outFile, 'w', 0o600)
  try { fs.writeSync(fd, JSON.stringify(record, null, 2) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.chmodSync(outFile, 0o600)
  return { file: outFile, record, env: ENV_VAR + '=' + outFile }
}

module.exports = { resolveActivation, loadComposition, describe, writeActivation, compositionPath, SCHEMA, ENV_VAR, ACKNOWLEDGEMENT, MODES, SCENARIOS, MAX_LIFETIME_MS, KEYS }

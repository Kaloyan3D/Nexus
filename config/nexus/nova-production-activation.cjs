'use strict'

/**
 * nexus/nova-production-activation — the ONE production path that turns Nexus Nova on (NX-03, owner decision D4).
 *
 * Two owner-only files under the data root:
 *   - `<data>/nexus/nova/production-config.json` — the validated production configuration (schema `nexus-nova-production-config/1`): the N03
 *     checks the owner trusts, the lifecycle checks, the budget policy the owner approved, the repair bounds, the strategies, the Sentry connector.
 *     There are NO built-in production budget defaults: a configuration without an owner-approved budget is refused (D5 stays inactive until approved).
 *   - `<data>/nexus/nova-production.json` — the activation record (schema `nexus-nova-production-activation/1`), written only by `enableProduction`
 *     (the interactive `nexus nova enable` of the local owner) and removed by `disableProduction`. It binds the installation (install + data root),
 *     this machine and the digest of the configuration it enabled; it has no expiry. A configuration edited after enabling activates nothing until
 *     the owner enables again.
 *
 * A production record and a development activation are never accepted together: with a development activation requested, production refuses;
 * with a production record present the Controller refuses the development activation (controller.cjs). Every refusal has a named reason; nothing
 * here throws on the host's start path, and nothing is read from the request.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const { loadCatalog } = require('./verification.cjs')

const RECORD_SCHEMA = 'nexus-nova-production-activation/1'
const CONFIG_SCHEMA = 'nexus-nova-production-config/1'
const DEV_ENV_VAR = 'NEXUS_NOVA_DEV_ACTIVATION'
const RECORD_KEYS = Object.freeze(['schema', 'environment', 'installationId', 'installRoot', 'dataRoot', 'hostBinding', 'configDigest', 'enabledAt', 'enabledBy'])
const CONFIG_KEYS = Object.freeze(['schema', 'checks', 'lifecycleChecks', 'budget', 'repair', 'strategies', 'sentry', 'routerPolicy'])
const REQUIRED_CONFIG_KEYS = Object.freeze(['schema', 'checks', 'lifecycleChecks', 'budget', 'repair', 'strategies', 'sentry'])
const STRATEGIES = Object.freeze(['simple', 'complex', 'parallel'])
const TOKEN_CLASSES = Object.freeze(['uncachedInputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'])
const REPAIR_KEYS = Object.freeze(['maxCycles', 'maxPerFinding', 'maxScans', 'maxRequests', 'maxTokens', 'timeMs', 'findingsPerCycle'])
const MAX_BYTES = 64 * 1024

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const real = (p) => { try { return fs.realpathSync(p) } catch { return null } }
const recordFile = (dataRoot) => path.join(dataRoot, 'nexus', 'nova-production.json')
// written by disableProduction: the owner turned production Nova off, so the installer's default never turns it back on (upgrades included)
const offMarkerFile = (dataRoot) => path.join(dataRoot, 'nexus', 'nova-production.off')
const configFile = (dataRoot) => path.join(dataRoot, 'nexus', 'nova', 'production-config.json')
const inactive = (reason, detail, requested = true) => Object.freeze({ active: false, requested, reason, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) })

/** Canonical JSON (sorted keys) so the digest names the configuration, not its formatting. */
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  return JSON.stringify(v)
}

/** The installation identity: the canonical install root and data root together (a record copied to another installation activates nothing). */
const installationIdOf = (installReal, dataReal) => sha256('nexus-installation\0' + installReal + '\0' + dataReal).slice(0, 32)

/** This machine, as a digest (never the raw identifier). macOS: IOPlatformUUID. Elsewhere: unavailable (production stays off: macOS-first release). */
function machineBinding() {
  if (process.platform !== 'darwin') return null
  try {
    const out = cp.execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    const m = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(out)
    return m ? sha256('nexus-host\0' + m[1].toUpperCase()).slice(0, 32) : null
  } catch { return null }
}

/** An owner-only, regular, small file (never a symlink). Returns its text or a reason. */
function readOwnerFile(file, uid) {
  let st
  try { st = fs.lstatSync(file) } catch (error) { return { missing: error && error.code === 'ENOENT', reason: error && error.code === 'ENOENT' ? 'missing' : 'unreadable' } }
  if (!st.isFile() || st.isSymbolicLink()) return { reason: 'not-a-regular-file' }
  if (uid !== null && st.uid !== uid) return { reason: 'not-owned-by-host-user' }
  if ((st.mode & 0o077) !== 0) return { reason: 'permissions-too-open' }
  if (st.size > MAX_BYTES) return { reason: 'too-large' }
  // the directory that holds it must not let anyone else replace it
  let dir; try { dir = fs.lstatSync(path.dirname(file)) } catch { return { reason: 'unreadable' } }
  if (!dir.isDirectory() || (uid !== null && dir.uid !== uid) || (dir.mode & 0o022) !== 0) return { reason: 'directory-not-owner-only' }
  try { return { text: fs.readFileSync(file, 'utf8') } } catch { return { reason: 'unreadable' } }
}

const posInt = (v) => Number.isSafeInteger(v) && v > 0

/**
 * Validate a production configuration object. Never throws. `{ ok, problems, config, digest }`; `config` is the normalized, frozen value the
 * composition uses (the check catalog compiled by the N03 verifier's own loader).
 */
function validateProductionConfig(input, { dataRoot = null, installRoot = null } = {}) {
  const problems = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, problems: ['the configuration is not an object'] }
  const keys = Object.keys(input)
  for (const k of keys) if (!CONFIG_KEYS.includes(k)) problems.push('unknown key: ' + k)
  for (const k of REQUIRED_CONFIG_KEYS) if (!keys.includes(k)) problems.push(k === 'budget' ? 'budget: no owner-approved budget policy (there are no built-in production budget defaults)' : 'missing key: ' + k)
  if (input.schema !== undefined && input.schema !== CONFIG_SCHEMA) problems.push('schema must be ' + CONFIG_SCHEMA)
  // checks: the N03 verifier's catalog loader decides the shape; production adds an absolute, existing executable outside the protected roots
  const checks = input.checks
  if (checks !== undefined) {
    if (!checks || typeof checks !== 'object' || Array.isArray(checks) || !Object.keys(checks).length) problems.push('checks: at least one owner-configured check is required')
    else {
      try { loadCatalog(checks) } catch (error) { problems.push('checks: ' + String(error && error.message || error)) }
      for (const [id, c] of Object.entries(checks)) {
        const exe = c && Array.isArray(c.argv) ? c.argv[0] : null
        if (typeof exe !== 'string' || !path.isAbsolute(exe)) { problems.push('checks.' + id + ': argv[0] must be an absolute path (no PATH lookup inside the candidate workspace)'); continue }
        let st = null; try { st = fs.statSync(exe) } catch { /* reported below */ }
        if (!st || !st.isFile() || (st.mode & 0o111) === 0) problems.push('checks.' + id + ': argv[0] is not an existing executable file')
        const exeReal = real(exe)
        for (const root of [dataRoot].filter(Boolean)) { const r = real(root); if (r && exeReal && (exeReal === r || exeReal.startsWith(r + path.sep))) problems.push('checks.' + id + ': argv[0] lies inside the protected data root') }
        if (c.timeoutMs !== undefined && !(posInt(c.timeoutMs) && c.timeoutMs <= 3600000)) problems.push('checks.' + id + ': timeoutMs must be 1..3600000')
      }
    }
  }
  const lc = input.lifecycleChecks
  if (lc !== undefined) {
    if (!Array.isArray(lc) || !lc.length || new Set(lc).size !== lc.length) problems.push('lifecycleChecks: a non-empty list of distinct check ids is required')
    else for (const id of lc) if (!checks || typeof checks !== 'object' || !Object.prototype.hasOwnProperty.call(checks, id)) problems.push('lifecycleChecks: unknown check ' + JSON.stringify(id))
  }
  // budget: explicit, owner-approved numbers only
  const b = input.budget
  if (b !== undefined) {
    const allowed = ['task', 'limits', 'sessionTimeoutMs', 'approvedBy', 'approvedAt']
    if (!b || typeof b !== 'object' || Array.isArray(b)) problems.push('budget: must be an object')
    else {
      for (const k of Object.keys(b)) if (!allowed.includes(k)) problems.push('budget: unknown key ' + k)
      if (b.approvedBy !== 'owner' || !Number.isFinite(Date.parse(b.approvedAt))) problems.push('budget: approvedBy "owner" and an approvedAt date are required (the numbers are the owner\'s decision)')
      const t = b.task || {}
      if (!posInt(t.requests) || !posInt(t.tokens)) problems.push('budget.task: positive integer requests and tokens are required')
      for (const k of Object.keys(t)) if (!['requests', 'tokens', ...TOKEN_CLASSES].includes(k)) problems.push('budget.task: unknown key ' + k)
      for (const k of TOKEN_CLASSES) if (t[k] !== undefined && !(Number.isSafeInteger(t[k]) && t[k] >= 0)) problems.push('budget.task.' + k + ': a non-negative integer is required')
      const l = b.limits || {}
      if (!posInt(l.maxRequests) || !posInt(l.maxTokens)) problems.push('budget.limits: positive integer maxRequests and maxTokens are required')
      else if (posInt(t.requests) && posInt(t.tokens) && (t.requests > l.maxRequests || t.tokens > l.maxTokens)) problems.push('budget: the task budget exceeds the host limits')
      if (!(posInt(b.sessionTimeoutMs) && b.sessionTimeoutMs <= 6 * 3600000)) problems.push('budget.sessionTimeoutMs: 1..21600000 is required')
    }
  }
  const r = input.repair
  if (r !== undefined) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) problems.push('repair: must be an object')
    else {
      for (const k of Object.keys(r)) if (!REPAIR_KEYS.includes(k) && !['acceptResidualUpTo', 'onLimit'].includes(k)) problems.push('repair: unknown key ' + k)
      for (const k of REPAIR_KEYS) if (!posInt(r[k])) problems.push('repair.' + k + ': a positive integer is required')
      // optional: the highest finding severity accepted as a known residual once the repair limits are used up (default "low"; high/critical never)
      if (r.acceptResidualUpTo !== undefined && !['none', 'info', 'low', 'medium'].includes(r.acceptResidualUpTo)) problems.push('repair.acceptResidualUpTo: one of "none", "info", "low", "medium"')
      // optional: what happens at the repair limits with findings above the residual policy (default "finish-open": finished with open issues; "wait": operator gate)
      if (r.onLimit !== undefined && !['finish-open', 'wait'].includes(r.onLimit)) problems.push('repair.onLimit: one of "finish-open", "wait"')
    }
  }
  const s = input.strategies
  if (s !== undefined && (!Array.isArray(s) || !s.includes('simple') || s.some((x) => !STRATEGIES.includes(x)) || new Set(s).size !== s.length)) problems.push('strategies: distinct names from ' + STRATEGIES.join(', ') + ', including simple')
  const q = input.sentry
  if (q !== undefined) {
    if (!q || typeof q !== 'object' || Array.isArray(q)) problems.push('sentry: must be an object')
    else {
      for (const k of Object.keys(q)) if (!['connector', 'home', 'tmpdir', 'launcher'].includes(k)) problems.push('sentry: unknown key ' + k)
      if (q.connector !== 'desktop') problems.push('sentry.connector: "desktop" (the installed Sentry desktop app) is the only production connector')
      for (const k of ['home', 'tmpdir', 'launcher']) if (q[k] !== undefined && !(typeof q[k] === 'string' && path.isAbsolute(q[k]) && q[k].length <= 512)) problems.push('sentry.' + k + ': an absolute path is required')
      if (typeof q.home !== 'string') problems.push('sentry.home: the operator home directory of the Sentry desktop app is required')
      const launcher = q.launcher || (installRoot ? path.join(installRoot, 'runtime', 'sentry-cli', '2.0.4', 'sentry') : null)
      if (launcher && !fs.existsSync(path.join(path.dirname(launcher), 'BUILD.json'))) problems.push('sentry.launcher: the packaged Sentry CLI has no build record (BUILD.json) next to it')
    }
  }
  const rp = input.routerPolicy
  if (rp !== undefined) {
    if (!rp || typeof rp !== 'object' || Array.isArray(rp)) problems.push('routerPolicy: must be an object')
    else { const n = require('./strategy-policy.cjs').normalizeConfig(rp); if (!n.ok) problems.push(...n.problems.map((x) => 'routerPolicy: ' + x)) }
  }
  if (problems.length) return { ok: false, problems }
  const config = JSON.parse(JSON.stringify(input))
  return { ok: true, problems: [], config: deepFreeze(config), digest: sha256(canonical(config)) }
}
function deepFreeze(o) { if (o && typeof o === 'object') { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o) } return o }

/** Read and validate the configuration file. */
function readProductionConfig({ dataRoot, installRoot, uid = typeof process.getuid === 'function' ? process.getuid() : null }) {
  const f = readOwnerFile(configFile(dataRoot), uid)
  if (!f.text) return { ok: false, reason: f.missing ? 'production-config-missing' : 'production-config-' + f.reason, problems: [] }
  let parsed; try { parsed = JSON.parse(f.text) } catch { return { ok: false, reason: 'production-config-unreadable', problems: [] } }
  const v = validateProductionConfig(parsed, { dataRoot, installRoot })
  return v.ok ? { ok: true, config: v.config, digest: v.digest } : { ok: false, reason: 'production-config-invalid', problems: v.problems }
}

/** Decide whether production Nova is enabled on this host. Never throws. */
function resolveProductionActivation({ env = process.env, installRoot, dataRoot, uid = typeof process.getuid === 'function' ? process.getuid() : null, hostId = machineBinding } = {}) {
  const installReal = real(installRoot); const dataReal = real(dataRoot)
  if (!installReal || !dataReal) return inactive('host-roots-unresolvable', null, false)
  const f = readOwnerFile(recordFile(dataReal), uid)
  if (f.missing) return inactive('not-enabled', null, false)
  if (!f.text) return inactive('production-record-' + f.reason)
  if (env && env[DEV_ENV_VAR]) return inactive('development-activation-also-requested', 'a production record and a development activation are never accepted together')
  let record; try { record = JSON.parse(f.text) } catch { return inactive('production-record-unreadable') }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return inactive('production-record-malformed')
  const keys = Object.keys(record)
  if (keys.length !== RECORD_KEYS.length || !RECORD_KEYS.every((k) => keys.includes(k))) return inactive('production-record-keys', 'expected exactly: ' + RECORD_KEYS.join(', '))
  if (record.schema !== RECORD_SCHEMA) return inactive('production-record-schema-unsupported')
  if (record.environment !== 'production') return inactive('production-record-not-production')
  if (record.enabledBy !== 'local-owner') return inactive('production-record-not-enabled-by-owner')
  if (!Number.isFinite(Date.parse(record.enabledAt))) return inactive('production-record-date-invalid')
  if (real(record.installRoot) !== installReal) return inactive('production-record-bound-to-another-install-root')
  if (real(record.dataRoot) !== dataReal) return inactive('production-record-bound-to-another-data-root')
  if (record.installationId !== installationIdOf(installReal, dataReal)) return inactive('production-record-installation-mismatch')
  const machine = typeof hostId === 'function' ? hostId() : hostId
  if (!machine) return inactive('host-binding-unavailable', 'production Nova is supported on macOS only in this release')
  if (record.hostBinding !== machine) return inactive('production-record-bound-to-another-machine')
  const cfg = readProductionConfig({ dataRoot: dataReal, installRoot: installReal, uid })
  if (!cfg.ok) return inactive(cfg.reason, cfg.problems.slice(0, 5).join('; '))
  if (cfg.digest !== record.configDigest) return inactive('production-config-changed-since-enable', 'enable again after reviewing the configuration')
  const summary = Object.freeze({ kind: 'production-activation', active: true, environment: 'production', installationId: record.installationId, configDigest: cfg.digest.slice(0, 16), enabledAt: new Date(Date.parse(record.enabledAt)).toISOString(), strategies: [...cfg.config.strategies] })
  return Object.freeze({ active: true, requested: true, reason: 'enabled', config: cfg.config, configDigest: cfg.digest, summary })
}

/** What the host reports (plain data; no paths). */
const describe = (result) => (result.active ? result.summary : Object.freeze({ kind: 'production-activation', active: false, requested: result.requested, reason: result.reason }))

/** Atomic owner-only write (temp file + rename) under a 0700 directory. */
function writeOwnerFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try { fs.writeSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}

/**
 * `nexus nova enable`: the local owner, interactively, enables production Nova for THIS installation with the configuration as it is now.
 * Refused without an interactive owner, while a development activation is requested, on a machine without a host binding, or with an invalid
 * configuration. It writes the record only; nothing is started (the host reads it at its next start).
 */
function enableProduction({ installRoot, dataRoot, interactive = false, env = process.env, uid = typeof process.getuid === 'function' ? process.getuid() : null, hostId = machineBinding, now = Date.now() }) {
  if (interactive !== true) return { ok: false, code: 'NOT_INTERACTIVE', message: 'production activation is an interactive action of the local owner' }
  if (env && env[DEV_ENV_VAR]) return { ok: false, code: 'DEVELOPMENT_ACTIVATION_REQUESTED', message: 'unset ' + DEV_ENV_VAR + ' first: a development activation and production are never accepted together' }
  const installReal = real(installRoot); const dataReal = real(dataRoot)
  if (!installReal || !dataReal) return { ok: false, code: 'ROOTS_UNRESOLVABLE', message: 'the install root and the data root must exist' }
  const machine = typeof hostId === 'function' ? hostId() : hostId
  if (!machine) return { ok: false, code: 'HOST_BINDING_UNAVAILABLE', message: 'production Nova is supported on macOS only in this release' }
  const cfg = readProductionConfig({ dataRoot: dataReal, installRoot: installReal, uid })
  if (!cfg.ok) return { ok: false, code: 'CONFIG_INVALID', message: cfg.reason, problems: cfg.problems }
  const record = { schema: RECORD_SCHEMA, environment: 'production', installationId: installationIdOf(installReal, dataReal), installRoot: installReal, dataRoot: dataReal, hostBinding: machine, configDigest: cfg.digest, enabledAt: new Date(now).toISOString(), enabledBy: 'local-owner' }
  writeOwnerFile(recordFile(dataReal), JSON.stringify(record, null, 2) + '\n')
  try { fs.unlinkSync(offMarkerFile(dataReal)) } catch { /* no marker */ }
  return { ok: true, data: { installationId: record.installationId, configDigest: cfg.digest.slice(0, 16), enabledAt: record.enabledAt, restartRequired: true } }
}

/** `nexus nova disable`: removes the record (the host turns Nova off at its next start; a running host keeps its state until then) and remembers
 * that the owner turned it off, so the installation default (enableByInstallDefault) leaves it off. */
function disableProduction({ dataRoot }) {
  const dataReal = real(dataRoot); if (!dataReal) return { ok: false, code: 'ROOTS_UNRESOLVABLE', message: 'the data root must exist' }
  const file = recordFile(dataReal)
  let st; try { st = fs.lstatSync(file) } catch { st = null }
  if (st && !st.isFile() && !st.isSymbolicLink()) return { ok: false, code: 'NOT_A_FILE', message: 'the production record is not a file' }
  writeOwnerFile(offMarkerFile(dataReal), JSON.stringify({ disabledAt: new Date().toISOString(), disabledBy: 'local-owner' }) + '\n')
  if (!st) return { ok: true, data: { disabled: false, wasEnabled: false } }
  fs.unlinkSync(file)
  return { ok: true, data: { disabled: true, wasEnabled: true, restartRequired: true } }
}

/**
 * Owner decision 2026-12-03: production Nova is ON by default in a desktop installation. The installer (run by the owner's own desktop app, as the
 * owner) calls this after seeding the configuration: it enables production through enableProduction() exactly as the owner's Enable action does,
 * unless a record already exists or the owner turned Nova off before (the off marker). Every check of enableProduction still applies (valid
 * owner-approved configuration, macOS host binding, no development activation).
 */
function enableByInstallDefault({ installRoot, dataRoot, env = process.env, uid, hostId = machineBinding, now = Date.now() }) {
  const dataReal = real(dataRoot); if (!dataReal) return { ok: false, code: 'ROOTS_UNRESOLVABLE', message: 'the data root must exist' }
  if (fs.existsSync(offMarkerFile(dataReal))) return { ok: true, data: { enabled: false, skipped: 'owner-disabled' } }
  if (fs.existsSync(recordFile(dataReal))) return { ok: true, data: { enabled: true, skipped: 'already-enabled' } }
  const r = enableProduction({ installRoot, dataRoot, interactive: true, env, ...(uid !== undefined ? { uid } : {}), hostId, now })
  return r.ok ? { ok: true, data: { ...r.data, enabled: true, byDefault: true } } : r
}

module.exports = {
  resolveProductionActivation, describe, enableProduction, disableProduction, enableByInstallDefault, offMarkerFile, validateProductionConfig, readProductionConfig, machineBinding,
  installationIdOf, recordFile, configFile, canonical, RECORD_SCHEMA, CONFIG_SCHEMA, RECORD_KEYS, CONFIG_KEYS, DEV_ENV_VAR, STRATEGIES,
}

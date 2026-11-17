'use strict'

/**
 * nexus/sentry-policy — the versioned, deterministic VERIFICATION-SELECTION policy: which verification a Nova candidate gets.
 * Pure: no model call, no clock, no I/O. It is deliberately independent of the Nova STRATEGY router: it never reads which strategy
 * (Simple, Complex, Parallel) produced the candidate and REFUSES an input that names one, so the two decisions can never be merged.
 *
 * Profiles (exact):
 *   deterministic-only   N03 deterministic verification only, no Sentry   (small, bounded, low-risk STANDALONE task)
 *   full-fast            Sentry --mode full --depth fast                  (larger/difficult standalone task, or the first task of a feature)
 *   targeted-fast        Sentry --mode targeted --depth fast              (later feature tasks, only while the derived scope is safe)
 *   full-full            Sentry --mode full --depth full                  (an authoritatively completed feature)
 *
 * Conservative by construction: risk may only raise the profile (never lower it); anything unknown (no accepted baseline, a graph that
 * could not be built, a change in an unanalyzed language, a changed shared interface) raises Targeted to Full; the deterministic
 * exemption is possible only for a standalone task with a KNOWN, small diff and no risk marker; a feature task is never exempt; and a
 * claim by the agent that a feature is complete is not an input — the final profile needs the Controller's authoritative completion.
 */

const crypto = require('node:crypto')
const C = require('./sentry-contract.cjs')

const POLICY_SCHEMA = 'nexus.sentry-verification-policy'
const DEFAULTS = Object.freeze({
  version: '1.0.0',
  small: Object.freeze({ maxFiles: 3, maxUnits: 1, maxPromptChars: 1500, maxChangedBytes: 24 * 1024 }),
  largeFiles: 12,
  crossModuleUnits: 3,
  highRiskAlwaysFull: Object.freeze(['security', 'database', 'concurrency']),
})
const PROFILES = Object.freeze({
  'deterministic-only': Object.freeze({ id: 'deterministic-only', sentry: false, mode: null, depth: null }),
  'full-fast': Object.freeze({ id: 'full-fast', sentry: true, mode: 'full', depth: 'fast' }),
  'targeted-fast': Object.freeze({ id: 'targeted-fast', sentry: true, mode: 'targeted', depth: 'fast' }),
  'full-full': Object.freeze({ id: 'full-full', sentry: true, mode: 'full', depth: 'full' }),
})
const ORDER = Object.freeze(['deterministic-only', 'targeted-fast', 'full-fast', 'full-full'])
const POSITIONS = Object.freeze(['standalone', 'feature-first', 'feature-subsequent', 'feature-final'])

// risk markers: paths (from the candidate diff) and task text. Deliberately broad: a false positive costs a scan, a false negative costs a defect.
const RISK_PATH = Object.freeze({
  security: /(^|\/)(auth\w*|security|crypto\w*|secrets?|tokens?|passwords?|permissions?|acl|sessions?|csrf|sanitiz\w*|sandbox|oauth\w*|jwt|keychain|credentials?)(\/|\.|-|_|$)/i,
  database: /(^|\/)(migrations?|schemas?|models?|db|database|prisma|sql|orm|repositories|dao)(\/|\.|-|_|$)|\.sql$/i,
  concurrency: /(^|\/)(locks?|mutex\w*|threads?|workers?|queues?|race|parallel|atomic\w*|semaphore\w*|scheduler|concurren\w*|async\w*|journal|store)(\/|\.|-|_|$)/i,
  network: /(^|\/)(routes?|controllers?|handlers?|api|server|endpoints?|http|ipc|rpc|webhooks?)(\/|\.|-|_|$)/i,
  config: /(^|\/)(package\.json|tsconfig[^/]*\.json|Dockerfile[^/]*|docker-compose[^/]*|\.github\/workflows\/[^/]+|[^/]*\.config\.[cm]?[jt]s)$/i,
})
const RISK_TEXT = Object.freeze({
  security: /\b(secur\w+|auth(?:entic|ori[sz])\w*|passwords?|secrets?|tokens?|encrypt\w*|crypto\w*|vulnerab\w+|inject\w*|sanitiz\w+|xss|csrf|permission\w*|privilege\w*|sandbox\w*|credential\w*)\b/i,
  database: /\b(database|sql|schema|migrat\w+|transaction\w*|query|queries|index(?:es)?|orm|persist\w+)\b/i,
  concurrency: /\b(concurren\w+|race condition\w*|thread\w*|lock\w*|mutex\w*|deadlock\w*|parallel\w*|atomic\w*|async\w*|queue\w*|debounce|retry|idempoten\w+)\b/i,
})

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))

function normalizeConfig(overrides) {
  const problems = []
  const cfg = { ...DEFAULTS, ...(overrides || {}) }
  for (const key of Object.keys(overrides || {})) if (!(key in DEFAULTS)) problems.push('unknown policy key: ' + key)
  if (typeof cfg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(cfg.version)) problems.push('version must be semver')
  cfg.small = { ...DEFAULTS.small, ...(overrides && overrides.small) }
  for (const [k, v] of Object.entries(cfg.small)) if (!Number.isInteger(v) || v < 0) problems.push('small.' + k + ' must be a non-negative integer')
  if (!Number.isInteger(cfg.largeFiles) || cfg.largeFiles < 1) problems.push('largeFiles must be a positive integer')
  if (!Number.isInteger(cfg.crossModuleUnits) || cfg.crossModuleUnits < 2) problems.push('crossModuleUnits must be >= 2')
  if (!Array.isArray(cfg.highRiskAlwaysFull) || cfg.highRiskAlwaysFull.some((r) => !(r in RISK_PATH))) problems.push('highRiskAlwaysFull names an unknown risk')
  const frozen = Object.freeze({ ...cfg, small: Object.freeze(cfg.small), highRiskAlwaysFull: Object.freeze([...cfg.highRiskAlwaysFull]) })
  return { ok: problems.length === 0, problems, config: frozen, digest: sha256(canonical(frozen)) }
}

const unitOf = (p) => { const parts = p.split('/'); return parts.length === 1 ? '(root)' : ['src', 'lib', 'app', 'packages', 'apps', 'modules', 'services'].includes(parts[0]) && parts.length > 2 ? parts[0] + '/' + parts[1] : parts[0] }

/** Risk markers from the paths a candidate touches and from the task text. Returns { markers[], byMarker, units[] }. */
function assessRisk({ paths, prompt }) {
  const byMarker = {}
  for (const [marker, re] of Object.entries(RISK_PATH)) { const hit = paths.filter((p) => re.test(p)); if (hit.length) byMarker[marker] = { paths: hit.slice(0, 5).map((p) => C.sanitizeText(p, 120)), source: 'path' } }
  const text = String(prompt || '')
  for (const [marker, re] of Object.entries(RISK_TEXT)) if (re.test(text)) byMarker[marker] = { ...(byMarker[marker] || {}), text: true, source: byMarker[marker] ? 'path+text' : 'text' }
  return { markers: Object.keys(byMarker).sort(), byMarker, units: [...new Set(paths.map(unitOf))].sort() }
}

const raise = (current, to) => (ORDER.indexOf(to) > ORDER.indexOf(current) ? to : current)

/**
 * Select the verification profile.
 * input: {
 *   position: { kind: 'standalone'|'feature-first'|'feature-subsequent'|'feature-final', completionAuthoritative?: boolean },
 *   prompt, diff: { known: boolean, paths: string[] (all paths the candidate changes vs its baseline), changedBytes?: number, deleted: number },
 *   scope: result of sentry-scope.deriveScope (feature-subsequent only)
 * }
 * Returns { profile, policyVersion, policyConfigDigest, rationale[], escalations[], risk, exempt:boolean, refused? }.
 */
function selectProfile(input, options) {
  const normalized = normalizeConfig(options && options.config)
  if (!normalized.ok) throw new Error('invalid sentry verification policy: ' + normalized.problems.join('; '))
  const cfg = normalized.config
  if (!input || typeof input !== 'object') throw new Error('input is required')
  // independence from the strategy router: such a field is a defect in the caller, never an input
  for (const key of Object.keys(input)) if (/strateg|executor|router/i.test(key)) throw new Error('the verification policy is independent of the Nova strategy and refuses the input field "' + key + '"')
  const kind = input.position && input.position.kind
  if (!POSITIONS.includes(kind)) throw new Error('position.kind must be one of ' + POSITIONS.join(', '))
  const diff = input.diff || { known: false, paths: [], deleted: 0 }
  const paths = Array.isArray(diff.paths) ? diff.paths : []
  const risk = assessRisk({ paths, prompt: input.prompt })
  const rationale = []; const escalations = []
  const done = (profile, extra) => ({ profile: PROFILES[profile], policyVersion: cfg.version, policyConfigDigest: normalized.digest, rationale, escalations, risk: { markers: risk.markers, byMarker: risk.byMarker, units: risk.units }, exempt: profile === 'deterministic-only', ...(extra || {}) })

  if (kind === 'feature-final') {
    if (!(input.position.completionAuthoritative === true)) {
      return { ...done('full-full'), profile: null, refused: 'final-qa-requires-authoritative-feature-completion', rationale: ['A feature is complete only when the Controller records it from trusted evidence; an agent\'s statement is not an input.'] }
    }
    rationale.push('The feature was authoritatively completed: Full QA at Full depth.')
    return done('full-full')
  }
  const highRisk = risk.markers.filter((m) => cfg.highRiskAlwaysFull.includes(m))
  const crossModule = risk.units.length >= cfg.crossModuleUnits
  const large = diff.known && paths.length >= cfg.largeFiles

  if (kind === 'feature-first') {
    rationale.push('First Sentry-verified task of the feature: Full QA at Fast depth establishes the feature baseline.')
    return done('full-fast')
  }
  if (kind === 'feature-subsequent') {
    let profile = 'targeted-fast'
    const scope = input.scope || null
    rationale.push('Later feature task: Targeted QA at Fast depth on the files it changed and the files that depend on them.')
    if (!scope || scope.baselineKnown !== true) { profile = raise(profile, 'full-fast'); escalations.push('no-accepted-baseline') }
    else for (const u of scope.unsafe || []) { profile = raise(profile, 'full-fast'); escalations.push(u) }
    if (scope && scope.baselineKnown === true && scope.paths.length === 0 && !(scope.unsafe || []).length) { profile = raise(profile, 'full-fast'); escalations.push('empty-scope') }
    if (highRisk.length) { profile = raise(profile, 'full-fast'); escalations.push('high-risk:' + highRisk.join(',')) }
    if (crossModule) { profile = raise(profile, 'full-fast'); escalations.push('cross-module:' + risk.units.length + '-units') }
    if (diff.known === false) { profile = raise(profile, 'full-fast'); escalations.push('diff-unknown') }
    if (profile === 'full-fast') rationale.push('Escalated to Full QA: ' + escalations.slice(0, 6).join('; ') + '.')
    return done(profile)
  }
  // standalone
  const reasonsNotSmall = []
  if (!diff.known) reasonsNotSmall.push('diff-unknown')
  else {
    if (paths.length > cfg.small.maxFiles) reasonsNotSmall.push('files:' + paths.length)
    if (risk.units.length > cfg.small.maxUnits) reasonsNotSmall.push('units:' + risk.units.length)
    if (typeof diff.changedBytes === 'number' && diff.changedBytes > cfg.small.maxChangedBytes) reasonsNotSmall.push('bytes:' + diff.changedBytes)
    if ((diff.deleted || 0) > 0) reasonsNotSmall.push('deletions')
    if ((diff.modeChanged || 0) > 0) reasonsNotSmall.push('executable-permission-change')
  }
  if (String(input.prompt || '').length > cfg.small.maxPromptChars) reasonsNotSmall.push('long-task-text')
  if (risk.markers.length) reasonsNotSmall.push('risk:' + risk.markers.join(','))
  if (large) reasonsNotSmall.push('large-change')
  if (crossModule) reasonsNotSmall.push('cross-module')
  if (reasonsNotSmall.length === 0) {
    rationale.push('Small, bounded, low-risk standalone task with a known diff and no risk marker: N03 deterministic verification only.')
    return done('deterministic-only')
  }
  escalations.push(...reasonsNotSmall)
  rationale.push('Not exempt from Sentry (' + reasonsNotSmall.slice(0, 6).join('; ') + '): Full QA at Fast depth.')
  return done('full-fast')
}

module.exports = { selectProfile, assessRisk, normalizeConfig, unitOf, PROFILES, ORDER, POSITIONS, DEFAULTS, POLICY_SCHEMA, RISK_PATH, RISK_TEXT }

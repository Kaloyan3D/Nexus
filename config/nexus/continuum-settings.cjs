'use strict'
/**
 * The two Nova settings of an installation (data/nexus-settings.yaml), read by BOTH the preset composer and the Nova host:
 *
 *   nova-compaction:            # DSH compaction-basic's own keys for the Nova worker preset, for controlled benchmarking. Independent of
 *     thresholdRatio: 0.1       # Continuum, so compared arms compact identically. Nothing here has a built-in "right" value.
 *     retainRatio: 0.04
 *   nova-continuum:
 *     enabled: false            # Nexus Continuum V3.1. Off unless true; changing it needs the presets composed again and a host restart.
 *     mode: full                # `full` (default), or `recall-only`: exact recall and pruner protection with nothing else added.
 */

const COMPACTION_KEYS = Object.freeze(['thresholdRatio', 'headroomTokens', 'retainRatio', 'retainTokens'])
const POLICY_KEYS = Object.freeze(['provider', 'model', ...COMPACTION_KEYS])
/** What each mode switches off in the runtime. */
const CONTINUUM_MODES = Object.freeze({ full: Object.freeze({}), 'recall-only': Object.freeze({ protect: false, checkpoint: false, toolRecovery: false, controllerRecovery: false, editGuard: false }) })

const fail = (message) => { throw Object.assign(new Error('nova settings: ' + message), { code: 'NOVA_SETTINGS_INVALID' }) }
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function checkNumbers(object, where) {
  for (const key of COMPACTION_KEYS) if (object[key] !== undefined && !(Number.isFinite(object[key]) && object[key] >= 0)) fail(where + '.' + key + ' must be a non-negative number')
}

/** @returns {{continuum:boolean, compaction:object|null}} DSH itself validates how the numbers relate to each model's window. */
function readNovaSettings(settings) {
  const all = isRecord(settings) ? settings : {}
  const continuum = all['nova-continuum']
  if (continuum !== undefined && continuum !== null && !(isRecord(continuum) && Object.keys(continuum).every((k) => k === 'enabled' || k === 'mode') && typeof continuum.enabled === 'boolean' && (continuum.mode === undefined || Object.hasOwn(CONTINUUM_MODES, continuum.mode)))) fail('nova-continuum takes "enabled: true|false" and optionally "mode: ' + Object.keys(CONTINUUM_MODES).join('|') + '"')
  const enabled = Boolean(continuum && continuum.enabled); const mode = enabled ? continuum.mode || 'full' : null
  const raw = all['nova-compaction']
  if (raw === undefined || raw === null) return { continuum: enabled, mode, compaction: null }
  if (!isRecord(raw)) fail('nova-compaction must be a mapping')
  // `alignEffort` is Nexus's own key (readCompactionAlignment); it never reaches DSH's compaction configuration
  const { alignEffort, ...compaction } = raw
  void alignEffort
  if (!Object.keys(compaction).length) return { continuum: enabled, mode, compaction: null }
  for (const key of Object.keys(compaction)) if (key !== 'modelPolicies' && !COMPACTION_KEYS.includes(key)) fail('nova-compaction does not take "' + key + '" (allowed: ' + COMPACTION_KEYS.join(', ') + ', modelPolicies)')
  checkNumbers(compaction, 'nova-compaction')
  if (compaction.modelPolicies !== undefined) {
    if (!Array.isArray(compaction.modelPolicies)) fail('nova-compaction.modelPolicies must be a list')
    for (const policy of compaction.modelPolicies) { if (!isRecord(policy) || !policy.provider || !policy.model || !Object.keys(policy).every((k) => POLICY_KEYS.includes(k))) fail('each model policy needs provider, model and only the compaction keys'); checkNumbers(policy, 'nova-compaction.modelPolicies') }
  }
  return { continuum: enabled, mode, compaction }
}

/**
 * Cache-aligned compaction (validated on OpenCode Go, 2026-11-29: the summary call read 99% of its input from the provider cache once it
 * carried the session's own reasoning effort, against 0.3% without). Off unless configured:
 *
 *   nova-compaction:
 *     alignEffort: true                     # every provider
 *     alignEffort: { providers: [opencode-go] }   # only these providers
 *
 * @returns {null | {providers: string[] | null}}  null: off; providers null: every provider
 */
function readCompactionAlignment(settings) {
  const raw = isRecord(settings) && isRecord(settings['nova-compaction']) ? settings['nova-compaction'].alignEffort : undefined
  if (raw === undefined || raw === null || raw === false) return null
  if (raw === true) return { providers: null }
  if (!isRecord(raw) || !Object.keys(raw).every((k) => k === 'providers') || !Array.isArray(raw.providers) || !raw.providers.length || !raw.providers.every((p) => typeof p === 'string' && /^[A-Za-z0-9._-]+$/.test(p))) fail('nova-compaction.alignEffort takes true, false, or { providers: [<provider id>, ...] }')
  return { providers: [...new Set(raw.providers)] }
}

module.exports = { readNovaSettings, readCompactionAlignment, COMPACTION_KEYS, CONTINUUM_MODES }

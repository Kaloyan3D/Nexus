'use strict'

/**
 * nexus/session-origin — the DURABLE execution-origin classification of a worker session.
 *
 * A DSH session record names the model route the session was configured with (`model/selection`, `assistant/message.source`). It cannot say whether a
 * provider actually produced the answers: the development activation answers worker turns with a scripted test double that still runs on a real session
 * whose record names a real route and carries the double's artificial token counts. The party that knows is the trusted host composition that created the
 * session, so IT writes one small origin record per session, once, before the first turn:
 *
 *   <data>/nexus/nova/session-origins/<sessionId>.json   (mode 0600, written atomically, never overwritten with a different classification)
 *
 *   { schema: 'nexus.session-origin/1', sessionId, origin: 'scripted-test-double' | 'provider', usage: 'synthetic' | 'measured',
 *     basis: <how the host knows>, activationId, scenario, writtenAt }
 *
 * The genuine transport/session identity is preserved (the session keeps its route and the DSH record is untouched); the classification is ADDED beside it.
 * A session without a valid origin record is `unclassified` (never assumed real, never assumed scripted): sessions recorded before this classification existed
 * stay `unclassified`. The record is host-written and NOT hash-chained: it has the same integrity class as the DSH session record and is labelled that way.
 * Readers never write; a malformed, foreign or symlinked record is reported as `invalid`, not guessed.
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const SCHEMA = 'nexus.session-origin/1'
const SESSION_ID = /^nova_[0-9a-f]{32}$/
const ORIGINS = Object.freeze({
  'scripted-test-double': Object.freeze({ usage: 'synthetic', label: 'Scripted test double', summary: 'The model answers of this session were produced by a development test double, not by a provider. Token counts are artificial and not billable.' }),
  provider: Object.freeze({ usage: 'measured', label: 'Provider execution', summary: 'The session ran on its configured provider route; usage is what the provider reported through DSH.' }),
})
const KEYS = Object.freeze(['schema', 'sessionId', 'origin', 'usage', 'basis', 'activationId', 'scenario', 'writtenAt'])
const MAX_BYTES = 4096

const dirOf = (dataRoot) => path.join(dataRoot, 'nexus', 'nova', 'session-origins')
const fileOf = (dataRoot, sessionId) => path.join(dirOf(dataRoot), sessionId + '.json')

/** Write the origin of a session ONCE. The same classification again is a no-op; a different one is refused (a session is never relabelled). */
function writeOrigin(dataRoot, { sessionId, origin, basis, activationId = null, scenario = null, now = () => new Date().toISOString() }) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error('session-origin: not a Nova session id')
  if (!ORIGINS[origin]) throw new Error('session-origin: unknown origin')
  const record = { schema: SCHEMA, sessionId, origin, usage: ORIGINS[origin].usage, basis: String(basis || '').slice(0, 160), activationId: activationId ? String(activationId).slice(0, 64) : null, scenario: scenario ? String(scenario).slice(0, 32) : null, writtenAt: now() }
  const existing = readOrigin(dataRoot, sessionId)
  if (existing.state === 'classified') {
    if (existing.origin === origin) return { written: false, record: existing.record }
    throw new Error('session-origin: the session is already classified as ' + existing.origin + '; it is never relabelled')
  }
  if (existing.state === 'invalid') throw new Error('session-origin: an invalid origin record exists for this session; refusing to replace it')
  fs.mkdirSync(dirOf(dataRoot), { recursive: true, mode: 0o700 })
  const file = fileOf(dataRoot, sessionId)
  const tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' })
  try { fs.linkSync(tmp, file) } catch (error) { fs.rmSync(tmp, { force: true }); if (error && error.code === 'EEXIST') return writeOrigin(dataRoot, { sessionId, origin, basis, activationId, scenario, now }); throw error } // create-only: never replaces a record
  fs.rmSync(tmp, { force: true })
  return { written: true, record }
}

/** Read-only. state: classified | unclassified (no record) | invalid. */
function readOrigin(dataRoot, sessionId) {
  if (!SESSION_ID.test(String(sessionId))) return { state: 'invalid', reason: 'bad-session-id' }
  const file = fileOf(dataRoot, sessionId)
  let st
  try { st = fs.lstatSync(file) } catch (error) { return error && error.code === 'ENOENT' ? { state: 'unclassified' } : { state: 'invalid', reason: 'unreadable' } }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BYTES) return { state: 'invalid', reason: 'not-a-regular-small-file' }
  let record
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return { state: 'invalid', reason: 'not-json' } }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { state: 'invalid', reason: 'not-an-object' }
  const keys = Object.keys(record)
  if (keys.length !== KEYS.length || !KEYS.every((k) => keys.includes(k))) return { state: 'invalid', reason: 'unexpected-keys' }
  if (record.schema !== SCHEMA || record.sessionId !== sessionId || !ORIGINS[record.origin] || record.usage !== ORIGINS[record.origin].usage) return { state: 'invalid', reason: 'inconsistent' }
  return { state: 'classified', origin: record.origin, usage: record.usage, record: Object.freeze({ ...record }) }
}

/** The plain-data classification shown next to a session: always carries a label and whether usage numbers are measured. */
function describe(classification) {
  if (classification && classification.state === 'classified') {
    const o = ORIGINS[classification.origin]
    return { state: 'classified', origin: classification.origin, label: o.label, summary: o.summary, usage: o.usage, usageMeasured: o.usage === 'measured', basis: classification.record.basis, activationId: classification.record.activationId, scenario: classification.record.scenario, recordedAt: classification.record.writtenAt, integrity: 'host-recorded-not-hash-chained' }
  }
  if (classification && classification.state === 'invalid') return { state: 'invalid', origin: null, label: 'Origin record invalid', summary: 'The recorded execution origin of this session is damaged (' + classification.reason + '); it is not guessed.', usage: 'unknown', usageMeasured: false, integrity: 'host-recorded-not-hash-chained' }
  return { state: 'unclassified', origin: null, label: 'Origin not recorded', summary: 'No execution origin was recorded for this session (it predates the classification or was created elsewhere). Whether a provider produced its answers is not established.', usage: 'unknown', usageMeasured: false, integrity: null }
}

module.exports = { SCHEMA, ORIGINS, SESSION_ID, writeOrigin, readOrigin, describe, fileOf, dirOf }

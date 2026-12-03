'use strict'

/**
 * nexus/execution-records — READ-ONLY access to the two durable, hash-chained execution histories the UI visualizes:
 *   - the Nova task journal   <data>/nexus/nova/tasks/<nv_…>/journal.jsonl            (task-store, N01)
 *   - the Sentry feature ledger <data>/nexus/nova/sentry/features/<ft_…>/ledger.jsonl (sentry-ledger, P2)
 * It never writes, never takes a lock and never repairs. Integrity is NOT re-implemented: every file is replayed through the stores' OWN
 * replay (hash chain, sequence, illegal-transition checks), and only a history whose replay is `ok` (or a valid prefix of a `torn-tail`)
 * yields records. A corrupt history yields NO records and a named problem: damaged evidence is reported, never displayed as truth.
 */

const fs = require('node:fs')
const path = require('node:path')
const { replay: replayJournal } = require('./task-store.cjs')
const { replayText: replayLedger, FEATURE_ID } = require('./sentry-ledger.cjs')
const { ID_PATTERNS } = require('./contracts.cjs')
const { replayText: replayLifecycleLog } = require('./lifecycle-log.cjs')

const NOVA_TASK = /^nv_[0-9a-f]{32}$/
const TASK_ID = ID_PATTERNS && ID_PATTERNS.task ? ID_PATTERNS.task : NOVA_TASK

const dirs = (dataRoot) => ({ tasks: path.join(dataRoot, 'nexus', 'nova', 'tasks'), features: path.join(dataRoot, 'nexus', 'nova', 'sentry', 'features') })
const readText = (file) => { try { return fs.readFileSync(file, 'utf8') } catch (error) { return error && error.code === 'ENOENT' ? null : undefined } }
const listDir = (dir) => { try { return fs.readdirSync(dir) } catch { return [] } }

/** The complete lines of a text (the validated prefix when the tail is torn). */
function parseLines(text) {
  const parts = text.split('\n'); parts.pop()   // the fragment after the last newline (empty when the file ends cleanly)
  const records = []
  for (const line of parts) { try { records.push(JSON.parse(line)) } catch { break } }
  return records
}

function readJournal(dataRoot, taskId) {
  if (!NOVA_TASK.test(String(taskId))) return { ok: false, problem: 'bad-task-id', records: [] }
  const text = readText(path.join(dirs(dataRoot).tasks, taskId, 'journal.jsonl'))
  if (text === null) return { ok: false, problem: 'not-found', records: [] }
  if (text === undefined) return { ok: false, problem: 'unreadable', records: [] }
  const task = replayJournal(taskId, Buffer.from(text, 'utf8'))
  if (task.health !== 'ok' && task.health !== 'torn-tail') return { ok: false, problem: 'journal-' + task.health, detail: String(task.healthDetail || '').slice(0, 200), records: [] }
  return { ok: true, health: task.health, records: parseLines(text), state: task.state, hold: task.hold || null }
}

function readLedger(dataRoot, featureId) {
  if (!FEATURE_ID.test(String(featureId))) return { ok: false, problem: 'bad-feature-id', records: [] }
  const text = readText(path.join(dirs(dataRoot).features, featureId, 'ledger.jsonl'))
  if (text === null) return { ok: false, problem: 'not-found', records: [] }
  if (text === undefined) return { ok: false, problem: 'unreadable', records: [] }
  const out = replayLedger(featureId, text)
  if (out.health !== 'ok' && out.health !== 'torn-tail') return { ok: false, problem: 'ledger-' + out.health, detail: String(out.reason || '').slice(0, 200), records: [] }
  return { ok: true, health: out.health, records: parseLines(text) }
}

/** The lifecycle log (Controller observations and operator receipts) of one feature, verified with the chain rule it was written under. */
function readLifecycle(dataRoot, featureId) {
  if (!FEATURE_ID.test(String(featureId))) return { ok: false, problem: 'bad-feature-id', records: [] }
  const text = readText(path.join(dataRoot, 'nexus', 'nova', 'lifecycle', featureId, 'log.jsonl'))
  if (text === null) return { ok: true, health: 'ok', records: [], absent: true }
  if (text === undefined) return { ok: false, problem: 'unreadable', records: [] }
  const out = replayLifecycleLog(featureId, text)
  return out.ok ? { ok: true, health: out.health, records: out.records } : { ok: false, problem: 'lifecycle-' + out.health, detail: String(out.reason || '').slice(0, 200), records: [] }
}

const listTaskIds = (dataRoot) => listDir(dirs(dataRoot).tasks).filter((n) => NOVA_TASK.test(n)).sort()
const listFeatureIds = (dataRoot) => listDir(dirs(dataRoot).features).filter((n) => FEATURE_ID.test(n)).sort()

/** The feature whose ledger registered this task (as first task, repair task or owner task), or null. */
function featureOfTask(dataRoot, taskId) {
  for (const featureId of listFeatureIds(dataRoot)) {
    const l = readLedger(dataRoot, featureId); if (!l.ok) continue
    if (l.records.some((r) => r.taskId === taskId && (r.type === 'task_registered' || r.type === 'repair_task_bound' || r.type === 'owner_bound'))) return featureId
  }
  return null
}

module.exports = { readJournal, readLedger, readLifecycle, listTaskIds, listFeatureIds, featureOfTask, NOVA_TASK, TASK_ID }

'use strict'
/**
 * Execution-continuity measurements of ONE worker session, from DSH's saved events alone, the same for every arm.
 *
 *   repeatedUnchangedReadsAfterCompaction  a read of lines an earlier read of the same file already covered, with no change to the file in
 *       between and a successful compaction since. Reading a changed file again, or lines not seen before, is not counted.
 *   repeatedCommandsAfterCompaction        the same command again with NO file change at all in between and a successful compaction since
 *       (a test re-run after an edit is not counted).
 *   progress between successful compactions: files read for the first time, files changed, commands run for the first time. An interval with
 *       none of the three is a zero-progress interval.
 */
const path = require('node:path')
const P = require('../../../config/nexus/continuum-pages.cjs')

const RECORD = '[Nexus Controller record'
const argsOf = (raw) => { try { return JSON.parse(raw) || {} } catch { return {} } }
const textOf = (content) => (Array.isArray(content) ? content.map((b) => b.text || '').join('') : '')

function measure(events, { root = null } = {}) {
  const nameOf = (file) => { const f = String(file || ''); return root && f.startsWith(root + path.sep) ? f.slice(root.length + 1) : f.replace(/^\.\//, '') }
  const out = { compactionsSucceeded: 0, compactionsFailed: 0, compactionFailures: {}, summaryTokensShadowed: [], reads: 0, repeatedReads: 0, repeatedUnchangedReadsAfterCompaction: 0, commands: 0, repeatedCommandsAfterCompaction: 0, intervals: [], zeroProgressIntervals: 0, checkpointChars: [], recallCalls: 0 }
  const reads = new Map()      // file -> [{from, to, compaction}] since the file last changed
  const everRead = new Set(); const everRan = new Set(); const changedAt = new Map()
  const commands = new Map()   // command -> compaction count when last run, since any file last changed
  const calls = new Map()
  let interval = { newFilesRead: 0, filesChanged: 0, newCommands: 0 }
  const changed = (file) => { reads.delete(file); commands.clear(); interval.filesChanged += 1; changedAt.set(file, out.compactionsSucceeded) }
  for (const event of events) {
    const data = event.data || {}
    if (event.type === 'compaction/end') {
      if (!data.error) { out.compactionsSucceeded += 1; out.intervals.push(interval); interval = { newFilesRead: 0, filesChanged: 0, newCommands: 0 } } else {
        out.compactionsFailed += 1
        const kind = /not smaller/.test(data.error) ? 'summary-not-smaller' : /not accepted as a summary/.test(data.error) ? 'summary-rejected' : /truncated/.test(data.error) ? 'summary-truncated' : 'other'
        out.compactionFailures[kind] = (out.compactionFailures[kind] || 0) + 1
      }
    }
    if (event.type === 'compaction/summary' && Number.isFinite(data.shadowedTokenCount)) out.summaryTokensShadowed.push(data.shadowedTokenCount)
    if (event.type === 'user/message' && data.source && data.source.kind === 'nexus-continuum' && textOf(data.content).startsWith(RECORD)) out.checkpointChars.push(textOf(data.content).length)
    if (event.type === 'assistant/message') for (const block of (data.message && data.message.content) || []) if (block.type === 'tool-call') calls.set(block.id, { name: block.name, args: argsOf(block.arguments) })
    if (event.type !== 'tool/result' || (event.sourceEventSeqs && event.surfaceOp && event.surfaceOp.op === 'replace')) continue
    const message = data.message || {}; const call = calls.get(message.toolCallId)
    if (!call || call.answered) continue
    call.answered = true
    const failed = Boolean(message.isError)
    if (call.name === 'recall') out.recallCalls += 1
    if (call.name === 'read' && !failed) {
      out.reads += 1
      const file = nameOf(call.args.file_path)
      const from = Number(call.args.offset) || 1; const to = call.args.limit ? from + Number(call.args.limit) - 1 : Infinity
      const earlier = reads.get(file) || []
      const covering = earlier.filter((r) => r.from <= from && r.to >= to)
      if (covering.length) { out.repeatedReads += 1; if (covering.some((r) => r.compaction < out.compactionsSucceeded)) out.repeatedUnchangedReadsAfterCompaction += 1 }
      if (!everRead.has(file)) { everRead.add(file); interval.newFilesRead += 1 }
      reads.set(file, earlier.concat([{ from, to, compaction: out.compactionsSucceeded }]))
    }
    if ((call.name === 'edit' || call.name === 'write') && !failed) changed(nameOf(call.args.file_path))
    if (call.name === 'bash') {
      const command = String(call.args.command || '').trim()
      out.commands += 1
      if (commands.has(command) && commands.get(command) < out.compactionsSucceeded) out.repeatedCommandsAfterCompaction += 1
      if (!everRan.has(command)) { everRan.add(command); interval.newCommands += 1 }
      if (P.mayMutate(command)) { for (const f of P.filesNamed(command, 12)) reads.delete(nameOf(f)); commands.clear() }
      commands.set(command, out.compactionsSucceeded)
    }
  }
  // the intervals AFTER a compaction that ended in another compaction: the first (before any) and the last (to the end) are not between two
  const between = out.intervals.slice(1)
  out.zeroProgressIntervals = between.filter((i) => i.newFilesRead + i.filesChanged + i.newCommands === 0).length
  out.intervalsBetweenCompactions = between.length
  delete out.intervals
  out.checkpointCharsTotal = out.checkpointChars.reduce((a, b) => a + b, 0)
  out.checkpointCharsLargest = out.checkpointChars.length ? Math.max(...out.checkpointChars) : 0
  delete out.checkpointChars
  return out
}

/** Sum the measurements of several sessions of one run. */
function combine(list) {
  const total = {}
  for (const m of list) for (const [k, v] of Object.entries(m)) {
    if (typeof v === 'number') total[k] = k === 'checkpointCharsLargest' ? Math.max(total[k] || 0, v) : (total[k] || 0) + v
    else if (k === 'compactionFailures') { total[k] = total[k] || {}; for (const [f, n] of Object.entries(v)) total[k][f] = (total[k][f] || 0) + n } else if (k === 'summaryTokensShadowed') total[k] = (total[k] || []).concat(v)
  }
  return total
}

module.exports = { measure, combine }

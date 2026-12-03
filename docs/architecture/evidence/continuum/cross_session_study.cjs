'use strict'
/**
 * AGGREGATE: how much of what a later real worker session reads was already read by an earlier session on the SAME workspace (the opportunity
 * for memory shared across Nova's new sessions: repair, Complex, Parallel). Real-provider sessions only. No content is printed or stored.
 *   node docs/architecture/evidence/continuum/cross_session_study.cjs <session log directory> [...]
 */
const fs = require('node:fs'); const path = require('node:path'); const zlib = require('node:zlib'); const crypto = require('node:crypto')
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const events = (file) => { const b = fs.readFileSync(file); const at = []; for (let i = b.indexOf(MAGIC); i >= 0; i = b.indexOf(MAGIC, i + 4)) at.push(i); let t = ''; for (let k = 0; k < at.length; k += 1) { try { t += zlib.zstdDecompressSync(b.subarray(at[k], at[k + 1] || b.length)).toString() } catch { /* not a frame */ } } return t.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) }
const groups = new Map(); const done = new Set()
for (const dir of process.argv.slice(2)) {
  for (const file of walk(dir).filter((f) => f.endsWith('.zstd') && /nova_[0-9a-f]{32}/.test(f))) {
    const id = path.basename(path.dirname(file)); if (done.has(id)) continue; done.add(id)
    const ev = events(file)
    const replies = ev.filter((e) => e.type === 'assistant/message' && e.data.usage)
    if (!replies.some((e) => (e.data.usage.inputTokens || 0) + (e.data.usage.cacheReadTokens || 0) > 1000)) continue
    const names = new Map(ev.filter((e) => e.type === 'tool/call').map((e) => [e.data.callId || (e.data.call && e.data.call.id), e.data.name || (e.data.call && e.data.call.name)]))
    // content lines of read/grep results, without line numbers, so the same file text matches across workspaces copies
    const lines = []
    for (const e of ev.filter((x) => x.type === 'tool/result')) {
      const name = names.get(e.data.message && e.data.message.toolCallId)
      if (!['read', 'grep', 'glob'].includes(name)) continue
      for (const raw of (e.data.message.content || []).map((c) => c.text || '').join('\n').split('\n')) { const s = raw.replace(/^\s*\d+(\t|→)/, '').trim(); if (s.length >= 30) lines.push(crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)) }
    }
    const at = ev.find((e) => typeof e.time === 'number'); const key = path.basename(path.dirname(path.dirname(file)))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ time: at ? at.time : 0, lines })
  }
}
let laterSessions = 0; let laterLines = 0; let repeated = 0; let withAny = 0
for (const list of groups.values()) {
  list.sort((a, b) => a.time - b.time); const seen = new Set()
  list.forEach((s, i) => { if (i > 0 && s.lines.length) { laterSessions += 1; const again = s.lines.filter((l) => seen.has(l)).length; laterLines += s.lines.length; repeated += again; if (again) withAny += 1 } for (const l of s.lines) seen.add(l) })
}
const out = { workspaces: groups.size, workspacesWithSeveralRealSessions: [...groups.values()].filter((l) => l.length > 1).length, laterSessionsThatRead: laterSessions, laterSessionsRepeatingEarlierContent: withAny, shareOfLaterReadLinesAlreadySeenByAnEarlierSessionPercent: laterLines ? Math.round((1000 * repeated) / laterLines) / 10 : null, laterReadLines: laterLines }
fs.writeFileSync(path.join(__dirname, 'cross-session-study.json'), JSON.stringify(out, null, 2) + '\n'); console.log(JSON.stringify(out))

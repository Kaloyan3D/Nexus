'use strict'

/**
 * nexus/lifecycle-log — the hash-chained log of a Nova lifecycle (see nova-lifecycle.cjs). One implementation shared by the writer (the lifecycle manager) and the
 * read-only readers (the timeline), so what is displayed was verified with exactly the rule it was written under.
 */

const crypto = require('node:crypto')

const GENESIS = '0'.repeat(64)
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))
const recordHash = (r) => { const { hash, ...rest } = r; return sha256(canonical(rest)) }

/** Replay a log text for one feature. Returns { ok, health: 'ok'|'torn-tail'|'corrupt', records, valid (bytes), head }. */
function replayText(featureId, text) {
  const lines = text.split('\n'); const fragment = lines.pop(); const records = []; let prev = GENESIS; let valid = 0
  for (let i = 0; i < lines.length; i += 1) {
    let r; try { r = JSON.parse(lines[i]) } catch { return { ok: false, health: 'corrupt', reason: 'record ' + (i + 1) + ' is not JSON', records: [] } }
    if (!r || r.v !== 1 || r.featureId !== featureId || r.seq !== i + 1 || r.prev !== prev || r.hash !== recordHash(r)) return { ok: false, health: 'corrupt', reason: 'record ' + (i + 1) + ' breaks the chain', records: [] }
    prev = r.hash; records.push(r); valid += Buffer.byteLength(lines[i], 'utf8') + 1
  }
  return { ok: true, health: fragment === '' ? 'ok' : 'torn-tail', records, valid, head: prev }
}

module.exports = { GENESIS, sha256, canonical, recordHash, replayText }

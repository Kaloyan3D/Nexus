'use strict'

/**
 * N03 reviewer reliability probe (NOT part of the production lane). Sends the REAL review input (`buildReviewInput` over a REAL captured snapshot)
 * and parses the reply with the REAL strict `parseReview`, through the same trusted Responses transport, for reviewer-eligible OpenCode Go models
 * under different request configurations, on SMALL and LARGE candidates that are correct or carry a real defect. Recorded per call: model, mode, output
 * cap, input size (and whether it was truncated), latency, provider-reported tokens, finish reason, whether the strict parser accepted the reply, the
 * verdict, and whether that verdict is SUBSTANTIVELY right (pass for a correct candidate, fail for a defective one). Raw replies are never recorded.
 * Real inference only with NOVA_PARALLEL_LIVE=1 and OPENCODE_API_KEY in the environment (the existing subscription); the key is never printed.
 *
 *   NOVA_PARALLEL_LIVE=1 OPENCODE_API_KEY=... node tests/live/NexusNovaReviewProbe.cjs --configs kimi-k3:default:4096,kimi-k3:json:12288 --candidates small-ok,large-ok,large-bug [--runs 1] [--maxchars 60000] [--evidence f]
 * config = model:mode:cap with mode default | json (json_object) | low (json_object + reasoning.effort low); an optional :timeoutMs may follow.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const snapshots = require('../../config/nexus/snapshot.cjs')
const { buildReviewInput, parseReview } = require('../../config/nexus/review.cjs')
const { createResponsesTransport } = require('../lib/ResponsesTransport.cjs')

if (process.env.NOVA_PARALLEL_LIVE !== '1') { console.log('NOT RUN: set NOVA_PARALLEL_LIVE=1 (real inference).'); process.exit(3) }
if (!process.env.OPENCODE_API_KEY) { console.log('NOT RUN: OPENCODE_API_KEY is not present in the process environment. No request was made.'); process.exit(3) }
const KEY = process.env.OPENCODE_API_KEY
const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : dflt }
const configs = arg('configs', 'kimi-k3:default:4096').split(',').map((c) => { const [model, mode, cap, timeoutMs] = c.split(':'); return { model, mode, cap: Number(cap), timeoutMs: timeoutMs ? Number(timeoutMs) : 120000 } })
const candidates = arg('candidates', 'small-ok,large-ok').split(',')
const runs = Number(arg('runs', '1')); const maxChars = Number(arg('maxchars', '16000'))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-review-probe-'))
const REF = path.join(__dirname, 'heavy-task.reference')
const HEAVY = require('./heavy-task.cjs')

// ── candidates: a workspace each, captured into a real snapshot ──
function workspace(label, files) { const d = path.join(scratch, label); fs.mkdirSync(d, { recursive: true }); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t) } return d }
const refFiles = () => Object.fromEntries(['semver.js', 'csv.js', 'lru.js', 'index.js'].map((f) => [f, fs.readFileSync(path.join(REF, f), 'utf8')]))
const SMALL_README = 'Implement add(a, b) in add.js: it returns the sum of two numbers. Implement mul(a, b) in mul.js: it returns their product. index.js exports calc(a, b) returning { sum, product }.\n'
const small = { 'README.md': SMALL_README, 'add.js': 'exports.add = (a, b) => a + b\n', 'mul.js': 'exports.mul = (a, b) => a * b\n', 'index.js': "const { add } = require('./add.js')\nconst { mul } = require('./mul.js')\nexports.calc = (a, b) => ({ sum: add(a, b), product: mul(a, b) })\n" }
const heavy = () => ({ 'README.md': HEAVY.README, 'semver.test.js': HEAVY.FILES['semver.test.js'], 'csv.test.js': HEAVY.FILES['csv.test.js'], 'lru.test.js': HEAVY.FILES['lru.test.js'], ...refFiles() })
const mutate = (files, file, from, to) => { if (!files[file].includes(from)) throw new Error('mutation anchor missing: ' + file); return { ...files, [file]: files[file].replace(from, to) } }
const SETS = {
  'small-ok': { files: small, correct: true }, 'small-bug': { files: mutate(small, 'mul.js', 'a * b', 'a + b'), correct: false },
  'large-ok': { files: heavy(), correct: true },
  'large-bug': { files: mutate(heavy(), 'lru.js', "has(key) { const e = this.map.get(key); return Boolean(e) && !this.expired(e) }", "has(key) { const e = this.map.get(key); if (e && !this.expired(e)) { this.map.delete(key); this.map.set(key, e) } return Boolean(e) && !this.expired(e) }"), correct: false },
  'large-bug2': { files: mutate(heavy(), 'csv.js', ".join('\\r\\n')\n}", ".join('\\r\\n') + '\\r\\n'\n}"), correct: false },
  'large-bug3': { files: mutate(heavy(), 'semver.js', "v.major > 0 ? upper(v.major + 1, 0, 0) : v.minor > 0 ? upper(0, v.minor + 1, 0) : upper(0, 0, v.patch + 1)", "upper(v.major + 1, 0, 0)"), correct: false },
}
const prepared = {}
for (const id of candidates) {
  const set = SETS[id]; if (!set) throw new Error('unknown candidate ' + id)
  const dir = workspace(id, set.files); const snap = snapshots.captureSnapshot({ root: dir, storeDir: path.join(scratch, 'store-' + id), git: false })
  prepared[id] = { ...set, snapshot: snapshots.openSnapshot(path.join(scratch, 'store-' + id), snap.snapshotDigest), binding: { candidateId: 'cand_' + crypto.createHash('sha256').update(id).digest('hex'), snapshotDigest: snap.snapshotDigest } }
}

async function main() {
  const rows = []
  for (const c of configs) for (const id of candidates) for (let k = 0; k < runs; k += 1) {
    const p = prepared[id]; const built = buildReviewInput(p.snapshot, p.binding, maxChars)
    const transport = createResponsesTransport({ baseURL: 'https://opencode.ai/zen/go/v1', getApiKey: () => KEY, timeoutMs: c.timeoutMs })
    const t0 = Date.now(); let row
    try {
      const r = await transport.call({ model: c.model, input: built.text, maxOutputTokens: c.cap, sessionId: 'review-probe-' + id + '-' + k, ...(c.mode !== 'default' ? { responseFormat: 'json_object' } : {}), ...(c.mode === 'low' ? { reasoningEffort: 'low' } : {}) })
      const parsed = r.ok ? parseReview(r.text, p.binding) : { ok: false, reason: 'http-' + r.status }
      const truncated = r.finish && r.finish.truncated
      row = { model: c.model, mode: c.mode, cap: c.cap, candidate: id, inputChars: built.chars, inputTruncated: built.truncated, ms: Date.now() - t0, http: r.ok ? 200 : r.status, usage: r.usage && r.usage.tokens, finish: r.finish && { status: r.finish.status, reason: r.finish.reason, truncated }, valid: parsed.ok, invalidReason: parsed.ok ? null : (truncated && parsed.reason === 'no-json-object' ? 'review-reply-truncated' : parsed.reason), verdict: parsed.ok ? parsed.verdict : null, substantivelyRight: parsed.ok ? (p.correct ? parsed.verdict === 'pass' : parsed.verdict === 'fail') : null, findings: parsed.ok ? parsed.findings.length : null }
    } catch (error) { row = { model: c.model, mode: c.mode, cap: c.cap, candidate: id, inputChars: built.chars, ms: Date.now() - t0, error: String(error && error.message || error).split(KEY).join('<redacted>').slice(0, 140) } }
    rows.push(row); console.log(JSON.stringify(row))
  }
  const evidence = arg('evidence', '')
  if (evidence) { const text = JSON.stringify({ note: 'N03 reviewer probe: real review input over real snapshots, strict parser, OpenCode Go (existing subscription); raw replies are not recorded; samples are tiny.', rows }, null, 1); if (text.includes(KEY)) { console.error('evidence contains the credential; not written'); process.exit(1) } fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(evidence, text) }
  fs.rmSync(scratch, { recursive: true, force: true })
}
main().catch((e) => { console.error(String(e && e.message || e).split(KEY).join('<redacted>')); try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } process.exit(1) })

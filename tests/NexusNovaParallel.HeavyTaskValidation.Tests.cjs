'use strict'

/**
 * Validates the HEAVY live task of the Nova Parallel comparison (tests/live/heavy-task.cjs) WITHOUT any model: its hidden acceptance suite
 * accepts a reference implementation, the visible per-module basic tests pass on it too, and the suite rejects realistic wrong
 * implementations (so a live result of "acceptance passed" means something). No network, no credential.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { FILES, ACCEPT, FIXED_PLAN } = require('./live/heavy-task.cjs')
const { parseParallelPlan } = require('../config/nexus/parallel-dag.cjs')

const REF = path.join(__dirname, 'live', 'heavy-task.reference')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-heavy-task-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const copy = (label) => { const d = path.join(scratch, label); fs.cpSync(REF, d, { recursive: true }); return d }
const run = (dir, script) => spawnSync(process.execPath, ['-e', script], { cwd: dir, encoding: 'utf8', timeout: 60000 })

try {
  const ok = run(copy('ref'), ACCEPT); assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /^TESTS DONE: (\d+) passed$/m); assert.ok(Number(/passed/.exec(ok.stdout) && /(\d+) passed/.exec(ok.stdout)[1]) >= 100, 'the hidden suite is substantial')
  const visible = copy('visible'); for (const f of ['semver.test.js', 'csv.test.js', 'lru.test.js']) { fs.writeFileSync(path.join(visible, f), FILES[f]); const r = spawnSync(process.execPath, [f], { cwd: visible, encoding: 'utf8' }); assert.equal(r.status, 0, f + ': ' + r.stderr) }
  assert.doesNotMatch(Object.values(FILES).join('\n'), /1\.0\.0-beta\.11|ttl expired|TESTS DONE/, 'the hidden cases are not leaked through the visible files')
  pass('the hidden acceptance suite accepts the reference implementation (>=100 assertions) and the visible basic tests pass on it; the hidden cases are not in any file a worker sees')

  const mutants = [
    ['semver: prerelease ignored in compare', 'semver.js', "if (x.pre === null && y.pre === null) return 0", "return 0; if (x.pre === null && y.pre === null) return 0"],
    ['semver: numeric prerelease identifiers compared as strings', 'semver.js', "const c = cmp(Number(p), Number(q))", "const c = cmp(p, q)"],
    ['semver: caret on 0.x treated like 1.x', 'semver.js', "v.major > 0 ? upper(v.major + 1, 0, 0) : v.minor > 0 ? upper(0, v.minor + 1, 0) : upper(0, 0, v.patch + 1)", "upper(v.major + 1, 0, 0)"],
    ['semver: leading zeros accepted', 'semver.js', "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-", "(\\d+)\\.(\\d+)\\.(\\d+)(?:-"],
    ['semver: || treated as AND', 'semver.js', "return sets.some((set)", "return sets.every((set)"],
    ['csv: escaped quotes not handled', 'csv.js', "if (text[i + 1] === '\"') { field += '\"'; i += 1 } else inQuotes = false", "inQuotes = false"],
    ['csv: trailing terminator creates an empty record', 'csv.js', "if (open) endRecord()", "endRecord()"],
    ['csv: unterminated quote tolerated', 'csv.js', "if (inQuotes) throw new SyntaxError('unterminated quoted field')", ""],
    ['csv: stringify adds a trailing terminator', 'csv.js', ".join('\\r\\n')\n}", ".join('\\r\\n') + '\\r\\n'\n}"],
    ['csv: stringify does not quote newlines', 'csv.js', "/[\",\\r\\n]/", "/[\",]/"],
    ['lru: has() refreshes recency', 'lru.js', "has(key) { const e = this.map.get(key); return Boolean(e) && !this.expired(e) }", "has(key) { const e = this.map.get(key); if (e && !this.expired(e)) { this.map.delete(key); this.map.set(key, e) } return Boolean(e) && !this.expired(e) }"],
    ['lru: ttl boundary is exclusive', 'lru.js', "this.now() - entry.at >= this.ttlMs", "this.now() - entry.at > this.ttlMs"],
    ['lru: expired entries count as evictions', 'lru.js', "if (this.expired(e)) { this.map.delete(key); this.counts.misses += 1; return undefined }", "if (this.expired(e)) { this.map.delete(key); this.counts.misses += 1; this.counts.evictions += 1; return undefined }"],
    ['lru: size counts expired entries', 'lru.js', "get size() { let n = 0; for (const e of this.map.values()) if (!this.expired(e)) n += 1; return n }", "get size() { return this.map.size }"],
    ['lru: stats returns the live object', 'lru.js', "stats() { return { ...this.counts } }", "stats() { return this.counts }"],
    ['index: exports copies, not the modules', 'index.js', "semver: require('./semver.js')", "semver: { ...require('./semver.js') }"],
  ]
  for (const [label, file, from, to] of mutants) {
    const dir = copy('mutant-' + label.replace(/\W+/g, '-')); const p = path.join(dir, file); const src = fs.readFileSync(p, 'utf8'); assert.ok(src.includes(from), 'mutation anchor present: ' + label)
    fs.writeFileSync(p, src.replace(from, to)); const r = run(dir, ACCEPT); assert.notEqual(r.status, 0, 'the hidden suite must reject: ' + label)
  }
  pass('the hidden acceptance suite rejects ' + mutants.length + ' realistic wrong implementations (prerelease ordering, numeric identifiers, caret on 0.x, leading zeros, ||, quote escaping, trailing terminator, unterminated quotes, stringify quoting, recency, ttl boundary, eviction/expiry accounting, size, stats copy, index exports)')

  const plan = parseParallelPlan(FIXED_PLAN(), { maxNodes: 5 }); assert.equal(plan.ok, true); assert.deepEqual(plan.topology.levels, [['csv', 'lru', 'semver'], ['entry']], 'three independent heavy nodes, then the entry node that needs all of them')
  pass('the fixed control plan of the heavy task is a valid DAG: three independent modules then one dependent entry node')
} finally { fs.rmSync(scratch, { recursive: true, force: true }) }
console.log('NexusNovaParallelHeavyTask: ' + passed + ' assertion groups passed.')

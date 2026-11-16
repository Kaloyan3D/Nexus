'use strict'

/**
 * The router-calibration corpus (tests/calibration/corpus): 12 tasks, 6 families, split into a development set and a HELD-OUT set. Validates what makes the corpus usable as evidence:
 *   - every hidden acceptance FAILS on the starting repository and PASSES on the reference solution; single-line mutants of the reference FAIL it;
 *   - every hidden assertion is traceable to a numbered README claim ("§n") and every README claim has an assertion (nothing is asserted that the task does not state);
 *   - nothing a worker, planner, classifier or reviewer sees contains the hidden acceptance, the family name or an expected strategy;
 *   - the held-out criteria are FROZEN: their digests are pinned in heldout.manifest.json, written before any policy change or any run of that set.
 */
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const corpus = require('./calibration/corpus/index.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-calibration-corpus-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
let counter = 0
const make = (files, extra = {}) => { const d = path.join(scratch, 'w' + (++counter)); fs.mkdirSync(d, { recursive: true }); corpus.materialize(d, files); corpus.materialize(d, extra); return fs.realpathSync(d) }
const accept = (dir, script) => { try { return { ok: true, out: execFileSync(process.execPath, ['-e', script], { cwd: dir, stdio: 'pipe', timeout: 60000 }).toString().trim() } } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim().split('\n')[0] } } }

function main() {
  // ───────────── 1. coverage ─────────────
  {
    assert.equal(corpus.tasks.length, 12); assert.equal(new Set(corpus.tasks.map((t) => t.id)).size, 12)
    assert.equal(corpus.dev.length, 6); assert.equal(corpus.heldout.length, 6)
    const fam = {}; for (const t of corpus.tasks) (fam[t.family] = fam[t.family] || []).push(t.set)
    assert.equal(Object.keys(fam).length, 6, 'six task families')
    for (const [f, sets] of Object.entries(fam)) assert.deepEqual(sets.sort(), ['dev', 'heldout'], f + ': one development and one held-out task')
    for (const t of corpus.tasks) { assert.ok(t.budget && t.budget.totalRequests > 0 && t.budget.totalTokens > 0, t.id + ' declares its budget'); assert.ok(t.constraints && t.title && t.prompt, t.id); assert.ok(t.mutants.length >= 2, t.id + ' has mutants') }
    assert.ok(corpus.byId.T11.budget.totalRequests < corpus.byId.T01.budget.totalRequests, 'T11 is the declared resource-constrained task')
    pass('12 tasks in 6 families, one development and one held-out task per family, each with a declared budget and constraints')
  }

  // ───────────── 2. the hidden acceptance fails at the start, passes on the reference, fails on mutants ─────────────
  for (const t of corpus.tasks) {
    const start = accept(make(t.files), t.accept); assert.equal(start.ok, false, t.id + ': the starting repository must not pass (' + start.out + ')')
    const done = accept(make(t.files, t.reference), t.accept); assert.equal(done.ok, true, t.id + ': the reference must pass: ' + done.out); assert.match(done.out, /^TESTS DONE: \d+ passed$/, t.id)
    t.assertions = Number(/(\d+) passed/.exec(done.out)[1])
    for (const m of t.mutants) {
      const files = { ...t.reference }; const src = files[m.file] !== undefined ? files[m.file] : t.files[m.file]
      assert.ok(src && src.includes(m.from), t.id + ': mutation anchor missing in ' + m.file + ': ' + m.from.slice(0, 40))
      files[m.file] = src.replace(m.from, m.to)
      const r = accept(make(t.files, files), t.accept); assert.equal(r.ok, false, t.id + ': mutant of ' + m.file + ' must fail: ' + m.from.slice(0, 40))
    }
    // the visible tests of the starting repository must not already pass everything either way: a visible test exists and fails or is trivially passable
  }
  pass('every hidden acceptance fails on its starting repository, passes on its reference solution (' + corpus.tasks.map((t) => t.id + ':' + t.assertions).join(' ') + ') and fails on ' + corpus.tasks.reduce((n, t) => n + t.mutants.length, 0) + ' single-line mutants')

  // ───────────── 3. every assertion is traceable to a README claim and every claim is asserted ─────────────
  for (const t of corpus.tasks) {
    const claims = new Set([...t.files['README.md'].matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1])))
    const labels = new Set([...t.accept.matchAll(/§(\d+)/g)].map((m) => Number(m[1])))
    assert.ok(claims.size >= 3, t.id + ' has numbered claims')
    for (const l of labels) assert.ok(claims.has(l), t.id + ': an assertion names README claim §' + l + ' which does not exist')
    for (const c of claims) assert.ok(labels.has(c), t.id + ': README claim ' + c + ' has no assertion')
  }
  pass('every hidden assertion names a numbered README claim that exists, and every README claim is asserted')

  // ───────────── 4. nothing visible leaks the criteria, the family or an expected strategy ─────────────
  for (const t of corpus.tasks) {
    const visible = JSON.stringify(t.files) + t.prompt
    assert.ok(!visible.includes('TESTS DONE') && !visible.includes('§') && !/hidden acceptance|accept-/i.test(visible), t.id + ': visible material mentions the acceptance')
    assert.ok(!/\b(simple|complex|parallel)\b/i.test(t.prompt), t.id + ': the prompt names a strategy')
    assert.ok(!visible.includes(t.family) && !/F[1-6]-/.test(visible), t.id + ': the family label is not visible')
    for (const f of Object.keys(t.reference)) if (t.files[f] === undefined) assert.ok(!/^\s*$/.test(t.reference[f]), t.id)
    assert.ok(!Object.keys(t.files).some((f) => /accept|hidden|reference|solution/i.test(f)), t.id + ': no suspicious file names')
  }
  pass('the hidden acceptance, the family and any expected strategy are absent from everything a worker, planner, classifier or reviewer sees')

  // ───────────── 5. the held-out criteria are frozen ─────────────
  {
    const manifestFile = path.join(__dirname, 'calibration', 'corpus', 'heldout.manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    assert.equal(manifest.schema, 'nexus.router-calibration-heldout-manifest/1')
    assert.deepEqual(Object.keys(manifest.tasks).sort(), corpus.heldout.map((t) => t.id).sort())
    for (const t of corpus.heldout) assert.equal(manifest.tasks[t.id].digest, corpus.digestOf(t), t.id + ': the frozen held-out criteria changed (' + manifest.frozenAt + ')')
    assert.ok(manifest.frozenBeforePolicyChange === true && manifest.frozenBeforeAnyRun === true)
    pass('the six held-out tasks match the digests frozen in heldout.manifest.json (frozen before any policy change and before any run of the set)')
  }
}

try { main(); console.log(`NexusNovaCalibrationCorpus: ${passed} assertion groups passed.`) } catch (error) { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exitCode = 1 } finally { fs.rmSync(scratch, { recursive: true, force: true }) }

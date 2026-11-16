'use strict'

/**
 * Validation of the live-campaign tasks (tests/live/router-tasks.cjs): each hidden acceptance script must FAIL on the starting repository and PASS on the reference
 * solution, so a green acceptance in the campaign means real work. Also: the hidden acceptance never appears in anything a worker, planner, classifier or reviewer is
 * shown, and Stage A of the router sees each task the way the campaign hypothesis assumes (a hypothesis to test live, not an outcome).
 */

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { TASKS, CHECKS, referenceFiles } = require('./live/router-tasks.cjs')
const S = require('../config/nexus/strategy-signals.cjs')
const P = require('../config/nexus/strategy-policy.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-router-fixtures-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const write = (dir, files) => { for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) } return dir }
const workspace = (id, extra = {}) => { const d = fs.mkdtempSync(path.join(scratch, id + '-')); write(d, TASKS[id].files); write(d, extra); return fs.realpathSync(d) }
const accept = (dir, script) => { try { return { ok: true, out: execFileSync(process.execPath, ['-e', script], { cwd: dir, stdio: 'pipe' }).toString().trim() } } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim().split('\n')[0] } } }

function main() {
  // ───────────── 1. the hidden acceptance fails on the starting repository and passes on the reference ─────────────
  for (const id of Object.keys(TASKS)) {
    const start = accept(workspace(id), TASKS[id].accept)
    assert.equal(start.ok, false, id + ': the starting repository must NOT pass its acceptance (' + start.out + ')')
    const done = accept(workspace(id, referenceFiles(id)), TASKS[id].accept)
    assert.equal(done.ok, true, id + ': the reference solution must pass: ' + done.out)
    assert.match(done.out, /^TESTS DONE: \d+ passed$/, id)
    TASKS[id].assertions = Number(/(\d+) passed/.exec(done.out)[1])
  }
  assert.ok(TASKS.A.assertions >= 25 && TASKS.B.assertions >= 50 && TASKS.C1.assertions >= 100 && TASKS.C2.assertions >= 200, 'the acceptance suites are substantial: ' + JSON.stringify(Object.fromEntries(Object.values(TASKS).map((t) => [t.id, t.assertions]))))
  pass('every hidden acceptance fails on its starting repository and passes on its reference solution (' + Object.values(TASKS).map((t) => t.id + ':' + t.assertions).join(' ') + ' assertions)')

  // ───────────── 2. partial work is not accepted: a one-module fix of a multi-module task, and a mutation of each reference ─────────────
  {
    const mutate = (id, file, from, to) => { const files = referenceFiles(id); assert.ok(files[file].includes(from), id + ' mutation anchor ' + file); return { ...files, [file]: files[file].replace(from, to) } }
    const cases = [
      ['A', mutate('A', 'discount.js', 'Math.round(price * (100 - percent)) / 100', 'price * (100 - percent) / 100')],
      ['B', mutate('B', 'src/rules/index.js', 'roundDiv(subtotalCents * discountPercent, 100)', 'Math.floor(subtotalCents * discountPercent / 100)')],
      ['B', mutate('B', 'src/parse/index.js', "Number(whole) * 100 + Number((frac + '00').slice(0, 2))", 'Math.round(parseFloat(t) * 100) + 1')],
      ['C2', mutate('C2', 'glob.js', "'(?:[^/]+/)*'", "'(?:[^/]+/)+'")],
      ['C2', mutate('C2', 'ini.js', "if (/^true$/i.test(v)) return true", "if (v === 'true') return true")],
    ]
    for (const [id, files] of cases) assert.equal(accept(workspace(id, files), TASKS[id].accept).ok, false, id + ': a subtly wrong solution must fail')
    // a B solution that only converts parse (the other three modules untouched) fails: the task is genuinely coupled
    assert.equal(accept(workspace('B', { 'src/parse/index.js': referenceFiles('B')['src/parse/index.js'] }), TASKS.B.accept).ok, false, 'B: refactoring one module of four is not enough')
    pass('a subtly wrong or partial solution fails the hidden acceptance (5 single-line mutants and a one-module-of-four B refactor)')
  }

  // ───────────── 3. nothing a worker, planner, classifier or reviewer sees contains the hidden acceptance ─────────────
  {
    for (const id of Object.keys(TASKS)) {
      const visible = JSON.stringify(TASKS[id].files) + TASKS[id].prompt
      for (const fragment of [TASKS[id].accept.slice(0, 80), 'TESTS DONE', 'process.exit(1)}}', "eq(", "throws("]) assert.ok(!visible.includes(fragment) || fragment === 'process.exit(1)}}' && false, id + ' shows ' + fragment)
      assert.ok(!/accept-|hidden acceptance/i.test(visible), id + ': the visible material never mentions the acceptance')
    }
    assert.deepEqual(Object.keys(CHECKS).sort(), ['accept-a', 'accept-b', 'accept-c1', 'accept-c2'])
    pass('the hidden acceptance is not in the visible repository, README or prompt of any task; the checks are N03 catalog entries only')
  }

  // ───────────── 4. what Stage A sees (the campaign hypotheses) ─────────────
  {
    const cfg = P.normalizeConfig({}).config; const open = Object.fromEntries(P.STRATEGIES.map((s) => [s, { available: true, reasons: [] }]))
    const view = (id) => { const sig = S.collectSignals({ root: workspace(id), prompt: TASKS[id].prompt }); const profile = P.profileFromSignals(sig); return { sig, profile, clarity: P.clarity(profile, cfg), unconfirmed: P.evaluate({ profile, availability: open, remaining: { requests: 150, tokens: 3000000 }, confirmed: false, config: cfg }) } }
    const a = view('A'); assert.equal(a.clarity.clear, true); assert.equal(a.clarity.choice, 'simple'); assert.equal(a.unconfirmed.choice, 'simple', 'A: deterministic Simple, no classification')
    const b = view('B'); assert.equal(b.sig.workspace.edges.length >= 3, true, 'B: the import graph shows the coupling (' + JSON.stringify(b.sig.workspace.edges) + ')'); assert.equal(b.profile.planningNeed, 'required'); assert.equal(b.profile.difficulty, 'high'); assert.equal(b.unconfirmed.evaluated.simple.admissible, false, 'B: Simple is inadequate for a planning-required, non-small task')
    const c1 = view('C1'); const c2 = view('C2')
    for (const [id, v] of [['C1', c1], ['C2', c2]]) { assert.equal(v.clarity.clear, false, id + ': a greenfield multi-deliverable task is ambiguous for Stage A'); assert.ok(v.sig.task.declaredUnits.length >= 3, id + ': deliverables declared'); assert.equal(v.sig.structure.depsKnown, true, id + ': the entry point depends on the modules (a text cue)') }
    assert.ok(c2.profile.components.length > c1.profile.components.length && P.sizeRank(c2.profile.size) >= P.sizeRank(c1.profile.size), 'C2 is the larger task')
    assert.equal(c1.unconfirmed.evaluated.parallel.admissible, false); assert.equal(c2.unconfirmed.evaluated.parallel.admissible, false, 'without a confirmed structure Parallel is never chosen')
    pass('Stage A: A is deterministic Simple; B shows import coupling and needs planning; C1/C2 are ambiguous greenfield tasks that need a model-assisted structure assessment')
  }
}

try { main(); console.log(`NexusNovaRouterCampaignFixtures: ${passed} assertion groups passed.`) } catch (error) { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exitCode = 1 } finally { fs.rmSync(scratch, { recursive: true, force: true }) }

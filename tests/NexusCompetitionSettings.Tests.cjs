'use strict'
/**
 * The competition build's Nova compaction settings (config/competition/nexus-settings.competition.yaml, owner-approved 2026-11-30) and the
 * script that applies them (scripts/Apply-NexusCompetitionSettings.cjs): exactly the approved values, applied only on request, never over an
 * owner's own section, never with a memory mechanism, and composing only DSH's compaction keys plus the cache-alignment plugin.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
if (!ROOT) { console.log('SKIP: NexusCompetitionSettings needs NEXUS_RUNTIME_ROOT'); process.exit(0) }
const repo = path.join(__dirname, '..')
const competition = require('../scripts/Apply-NexusCompetitionSettings.cjs')
const builder = require('../scripts/Build-NexusHomePatch.cjs')
const yaml = require(require.resolve('js-yaml', { paths: [path.join(ROOT, 'app')] }))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-competition-'))

function install(extra = '') {
  const dir = fs.mkdtempSync(path.join(scratch, 'install-')); fs.mkdirSync(path.join(dir, 'config')); fs.mkdirSync(path.join(dir, 'data'))
  fs.symlinkSync(path.join(ROOT, 'app'), path.join(dir, 'app'))
  for (const f of ['home.cordis.patch.yml', 'settings.yaml', 'delegation-block.yml', 'preset.yml', 'preset-muse.yml', 'preset-nova.yml']) fs.copyFileSync(path.join(repo, 'config', f), path.join(dir, 'config', f))
  fs.writeFileSync(path.join(dir, 'data', 'nexus-settings.yaml'), fs.readFileSync(path.join(repo, 'config', 'settings.yaml'), 'utf8') + extra)
  return dir
}
const preset = (text, id) => { const at = text.indexOf('    - id: preset-' + id + '\n'); const next = text.indexOf('\n    - id: preset-', at + 10); return text.slice(at, next < 0 ? text.indexOf(builder.END, at) : next).trimEnd() }

try {
  // ── the approved values, exactly ──
  const overlay = yaml.load(fs.readFileSync(competition.OVERLAY, 'utf8'))
  assert.deepEqual(overlay, { 'nova-compaction': { thresholdRatio: 0.05, retainRatio: 0.01, alignEffort: { providers: ['opencode-go'] } } })
  assert.equal(fs.readFileSync(path.join(repo, 'config', 'settings.yaml'), 'utf8').includes('nova-compaction'), false, 'the shipped template does not carry them: applied only on request')
  pass('overlay: exactly the owner-approved configuration; the shipped settings template is unchanged')

  // ── check, apply, idempotent ──
  {
    const dir = install(); const settingsPath = path.join(dir, 'data', 'nexus-settings.yaml'); const before = fs.readFileSync(settingsPath, 'utf8')
    assert.equal(competition.apply(dir, { check: true }).state, 'would-apply')
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), before); assert.ok(!fs.existsSync(path.join(dir, 'data', 'cordis.patch.yml')), 'check writes nothing')
    const plain = builder.build(dir, { check: true }).output
    const r = competition.apply(dir)
    assert.equal(r.state, 'applied'); assert.deepEqual(r.compaction, { thresholdRatio: 0.05, retainRatio: 0.01 }); assert.deepEqual(r.alignment, { providers: ['opencode-go'] })
    const after = fs.readFileSync(settingsPath, 'utf8')
    assert.ok(after.startsWith(before.replace(/\s*$/, '')), 'the owner’s settings are kept, the section is appended'); assert.ok(after.includes(competition.MARKER))
    const patch = fs.readFileSync(path.join(dir, 'data', 'cordis.patch.yml'), 'utf8')
    const nova = preset(patch, 'aih-nova-worker')
    assert.match(nova, /- id: compaction-basic\n +name: .*\n +config:\n +maxTokens: 8192\n +thresholdRatio: 0\.05\n +retainRatio: 0\.01\n/)
    assert.match(nova, /- id: aih-nova-compaction-align\n +name: 'file:.*aih-nova-worker\/Nova-CompactionAlign\.cjs'\n +config:\n +providers: '\["opencode-go"\]'/)
    assert.ok(!/continuum|notes|remember|nova-memory|eoq/i.test(nova.replace(/'file:[^']*'/g, '')), 'no memory mechanism row')
    for (const id of ['aih-engineering', 'aih-muse']) assert.equal(preset(patch, id), preset(plain, id), id + ' untouched')
    assert.equal(competition.apply(dir).state, 'already-applied'); assert.equal(fs.readFileSync(settingsPath, 'utf8'), after, 'a second apply changes nothing')
    pass('apply: check writes nothing; apply appends the section, keeps every owner setting, composes compaction-basic keys and the alignment plugin on the Nova preset only, and is idempotent')
  }

  // ── refusals ──
  {
    const own = install('\nnova-compaction:\n  thresholdRatio: 0.1\n'); const t = fs.readFileSync(path.join(own, 'data', 'nexus-settings.yaml'), 'utf8')
    assert.throws(() => competition.apply(own), (e) => e.code === 'conflicting-section' && e.exit === 3)
    assert.equal(fs.readFileSync(path.join(own, 'data', 'nexus-settings.yaml'), 'utf8'), t, 'an owner’s own section is never overwritten')
    const memory = install('\nnova-continuum:\n  enabled: true\n')
    assert.throws(() => competition.apply(memory), (e) => e.code === 'memory-mechanism-enabled' && e.exit === 4)
    assert.ok(!fs.readFileSync(path.join(memory, 'data', 'nexus-settings.yaml'), 'utf8').includes(competition.MARKER))
    const empty = fs.mkdtempSync(path.join(scratch, 'empty-')); fs.symlinkSync(path.join(ROOT, 'app'), path.join(empty, 'app'))
    assert.throws(() => competition.apply(empty), (e) => e.code === 'no-settings')
    pass('refusals: a different existing nova-compaction section, an enabled memory mechanism, or a missing settings document change nothing')
  }
  console.log('NexusCompetitionSettings: ' + passed + ' groups passed.')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}

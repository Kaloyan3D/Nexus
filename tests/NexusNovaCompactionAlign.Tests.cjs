'use strict'
/**
 * Cache-aligned compaction (nova-compaction.alignEffort): a Nova compaction request without a reasoning effort carries the session's
 * Controller-authorized effort, so it stays a provider-cache hit (validated on OpenCode Go: 99.1% vs 0.3% of compaction input read from
 * cache; docs/architecture/NEXUS-CACHE-ALIGNED-COMPACTION.md). Off unless configured.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const align = require('../config/Nova-CompactionAlign.cjs')
const { readCompactionAlignment, readNovaSettings } = require('../config/nexus/continuum-settings.cjs')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
if (!ROOT) { console.log('SKIP: NexusNovaCompactionAlign needs NEXUS_RUNTIME_ROOT'); process.exit(0) }
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-align-'))
const repo = path.join(__dirname, '..')

// ── settings ──
assert.equal(readCompactionAlignment({}), null)
assert.equal(readCompactionAlignment({ 'nova-compaction': { thresholdRatio: 0.05 } }), null)
assert.equal(readCompactionAlignment({ 'nova-compaction': { alignEffort: false } }), null)
assert.deepEqual(readCompactionAlignment({ 'nova-compaction': { alignEffort: true } }), { providers: null })
assert.deepEqual(readCompactionAlignment({ 'nova-compaction': { alignEffort: { providers: ['opencode-go', 'opencode-go'] } } }), { providers: ['opencode-go'] })
for (const bad of ['yes', 1, { providers: [] }, { providers: ['a b'] }, { providers: 'opencode-go' }, { other: 1 }]) assert.throws(() => readCompactionAlignment({ 'nova-compaction': { alignEffort: bad } }), /alignEffort/, JSON.stringify(bad))
assert.equal(readNovaSettings({ 'nova-compaction': { alignEffort: true } }).compaction, null, 'alignEffort alone configures no DSH compaction')
assert.deepEqual(readNovaSettings({ 'nova-compaction': { alignEffort: true, thresholdRatio: 0.05, retainRatio: 0.01 } }).compaction, { thresholdRatio: 0.05, retainRatio: 0.01 })
pass('settings: off unless configured; true or a list of provider ids; the key never reaches DSH’s compaction configuration')

// ── composer ──
{
  const compose = (builder, extra) => {
    const install = fs.mkdtempSync(path.join(scratch, 'compose-')); fs.mkdirSync(path.join(install, 'config')); fs.mkdirSync(path.join(install, 'data'))
    fs.symlinkSync(path.join(ROOT, 'app'), path.join(install, 'app'))
    for (const f of ['home.cordis.patch.yml', 'settings.yaml', 'delegation-block.yml', 'preset.yml', 'preset-muse.yml', 'preset-nova.yml']) fs.copyFileSync(path.join(repo, 'config', f), path.join(install, 'config', f))
    fs.writeFileSync(path.join(install, 'data', 'nexus-settings.yaml'), fs.readFileSync(path.join(repo, 'config', 'settings.yaml'), 'utf8') + (extra || ''))
    return builder.build(install, { check: true }).output.split(install).join('<install>')
  }
  const builder = require('../scripts/Build-NexusHomePatch.cjs')
  const preset = (text, id) => { const at = text.indexOf('    - id: preset-' + id + '\n'); const next = text.indexOf('\n    - id: preset-', at + 10); return text.slice(at, next < 0 ? text.indexOf(builder.END, at) : next).trimEnd() }
  const oldDir = fs.mkdtempSync(path.join(scratch, 'baseline-')); fs.mkdirSync(path.join(oldDir, 'scripts')); fs.mkdirSync(path.join(oldDir, 'config', 'nexus'), { recursive: true })
  fs.writeFileSync(path.join(oldDir, 'scripts', 'Build-NexusHomePatch.cjs'), execFileSync('git', ['-C', repo, 'show', '5f01f09d:scripts/Build-NexusHomePatch.cjs'], { encoding: 'utf8' }))
  fs.writeFileSync(path.join(oldDir, 'config', 'nexus', 'continuum-settings.cjs'), execFileSync('git', ['-C', repo, 'show', '5f01f09d:config/nexus/continuum-settings.cjs'], { encoding: 'utf8' }))
  const old = require(path.join(oldDir, 'scripts', 'Build-NexusHomePatch.cjs'))
  const tuned = '\nnova-compaction:\n  thresholdRatio: 0.05\n  retainRatio: 0.01\n'
  assert.equal(compose(builder, ''), compose(old, ''), 'without the key: the baseline composition, byte for byte')
  assert.equal(compose(builder, tuned), compose(old, tuned), 'with the benchmark compaction keys too')
  const listed = compose(builder, tuned + '  alignEffort:\n    providers: [opencode-go]\n')
  assert.match(preset(listed, 'aih-nova-worker'), /- id: aih-nova-compaction-align\n +name: 'file:.*aih-nova-worker\/Nova-CompactionAlign\.cjs'\n +config:\n +providers: '\["opencode-go"\]'/)
  assert.match(preset(listed, 'aih-nova-worker'), /- id: compaction-basic\n +name: .*\n +config:\n +maxTokens: 8192\n +thresholdRatio: 0\.05\n +retainRatio: 0\.01\n(?! +alignEffort)/)
  assert.ok(!/alignEffort/.test(listed))
  const every = compose(builder, tuned + '  alignEffort: true\n')
  assert.match(preset(every, 'aih-nova-worker'), /- id: aih-nova-compaction-align\n +name: '[^']*'(\n(?! +config:)|$)/)
  // only the Nova preset changes, and only by the plugin row
  const strip = (t) => t.replace(/\n +- id: aih-nova-compaction-align\n +name: '[^']*'(\n +config:\n +providers: '[^']*')?/, '')
  assert.equal(strip(preset(listed, 'aih-nova-worker')), preset(compose(builder, tuned), 'aih-nova-worker'), 'the Nova preset differs only by the plugin row')
  for (const id of ['aih-engineering', 'aih-muse']) assert.equal(preset(listed, id), preset(compose(builder, tuned), id), id + ' untouched')
  const closure = require('../scripts/MusePresetDependencyClosure.cjs').closure(repo, { profile: 'nova', requireTracked: false })
  assert.ok(closure.includes('Nova-CompactionAlign.cjs') && closure.includes('Dsh-SessionEvents.cjs'), closure.join())
  assert.deepEqual(closure.filter((f) => /^nexus\//.test(f)), [], 'no Controller module travels in the worker closure')
  pass('composer: byte-identical to the baseline without the key; with it, one plugin row (optionally with a provider list) and nothing else changes; the closure carries the plugin and no Controller module')
}

// ── the decision and the plugin ──
{
  const target = { provider: 'opencode-go', model: 'muse', reasoningEffort: 'medium' }
  const req = (over) => ({ purpose: 'compaction', provider: 'opencode-go', model: 'muse', sessionId: 's1', ...over })
  assert.deepEqual(align.alignment(req(), target), { effort: 'medium', reason: 'aligned' })
  assert.equal(align.alignment(req({ purpose: 'title' }), target).effort, null)
  assert.equal(align.alignment(req({ purpose: undefined }), target).effort, null, 'a step is never touched')
  assert.equal(align.alignment(req({ reasoningEffort: 'high' }), target).reason, 'already-set', 'a set effort is never overridden')
  assert.equal(align.alignment(req({ provider: 'other' }), target).reason, 'route-differs')
  assert.equal(align.alignment(req(), null).reason, 'no-authorized-effort')
  assert.equal(align.alignment(req(), target, ['other']).reason, 'provider-not-configured')
  const listeners = []; const emitted = []
  const session = { id: 's1', header: { agentPreset: 'aih-nova-worker' } }
  const ctx = { on: (name, fn) => listeners.push({ name, fn }), get: (k) => (k === 'sessions' ? { get: (id) => (id === 's1' ? session : id === 's2' ? { id: 's2', header: { agentPreset: 'aih-engineering' } } : null) } : null), waterfall: (name, id) => (name === 'nova/worker-target' && id === 's1' ? target : null), emit: (n, p) => emitted.push(p), logger: { warn: () => {} } }
  align.apply(ctx, { providers: '["opencode-go"]' })
  const stream = listeners.find((l) => l.name === 'llm/stream').fn
  const r1 = req(); assert.equal(stream(r1, () => 'next'), 'next'); assert.equal(r1.reasoningEffort, 'medium')
  const step = req({ purpose: undefined }); stream(step, () => 'next'); assert.equal(step.reasoningEffort, undefined)
  const eng = req({ sessionId: 's2' }); stream(eng, () => 'next'); assert.equal(eng.reasoningEffort, undefined, 'an Engineering session is left alone')
  const frozen = Object.freeze(req()); stream(frozen, () => 'next'); assert.equal(emitted.at(-1).reason, 'request-frozen', 'a request that cannot be changed is reported')
  const listeners2 = []; align.apply({ ...ctx, on: (n, f) => listeners2.push({ n, f }) }, { providers: ['other'] })
  const r2 = req(); listeners2[0].f(r2, () => 'next'); assert.equal(r2.reasoningEffort, undefined)
  assert.throws(() => align.apply(ctx, { providers: '{"a":1}' }), /providers/)
  pass('plugin: only a Nova compaction request without an effort, on a configured provider and the authorized route, gets the session’s authorized effort; steps, titles, set efforts, other sessions and other providers are untouched; a frozen request is reported')
}
console.log('NexusNovaCompactionAlign: ' + passed + ' groups passed.')

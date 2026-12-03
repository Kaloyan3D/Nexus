#!/usr/bin/env node
'use strict'
/**
 * Apply the competition build's Nova compaction settings (config/competition/nexus-settings.competition.yaml) to an installation.
 *
 *   node scripts/Apply-NexusCompetitionSettings.cjs <installRoot> [--check]
 *
 * - Adds the `nova-compaction` section to data/nexus-settings.yaml when it is absent, then regenerates data/cordis.patch.yml
 *   (Build-NexusHomePatch). `--check` validates and reports without writing anything.
 * - Never overwrites: an existing `nova-compaction` section that differs is refused (exit 3) and left as it is. An identical one is a no-op.
 * - Refuses while an experimental memory mechanism is enabled (`nova-continuum.enabled: true`, exit 4): the competition build has none.
 * - Activates nothing else: Nova itself stays as the installation has it.
 */
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { readNovaSettings, readCompactionAlignment } = require('../config/nexus/continuum-settings.cjs')

const OVERLAY = path.join(__dirname, '..', 'config', 'competition', 'nexus-settings.competition.yaml')
const MARKER = '# --- Nexus competition build: Nova worker compaction (scripts/Apply-NexusCompetitionSettings.cjs) ---'

class ApplyError extends Error { constructor(code, exit, message) { super(message); this.code = code; this.exit = exit } }

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]))
  return value
}

/** @returns {{ state: 'applied'|'already-applied'|'would-apply', settingsPath: string, compaction: object, alignment: object }} */
function apply(installRoot, { check = false, builder = require('./Build-NexusHomePatch.cjs') } = {}) {
  const root = path.resolve(installRoot)
  const yaml = createRequire(path.join(root, 'app', 'package.json'))('js-yaml')
  const settingsPath = path.join(root, 'data', 'nexus-settings.yaml')
  if (!fs.existsSync(settingsPath)) throw new ApplyError('no-settings', 2, 'data/nexus-settings.yaml does not exist: complete the installation first')
  const text = fs.readFileSync(settingsPath, 'utf8')
  const settings = yaml.load(text) || {}
  const overlayText = fs.readFileSync(OVERLAY, 'utf8')
  const wanted = yaml.load(overlayText)['nova-compaction']
  const continuum = settings['nova-continuum']
  if (continuum && continuum.enabled === true) throw new ApplyError('memory-mechanism-enabled', 4, 'nova-continuum is enabled; the competition build runs with no memory mechanism. Nothing was changed.')
  const existing = settings['nova-compaction']
  let state
  if (existing !== undefined && existing !== null) {
    if (JSON.stringify(canonical(existing)) !== JSON.stringify(canonical(wanted))) throw new ApplyError('conflicting-section', 3, 'data/nexus-settings.yaml already has a different nova-compaction section; it was left as it is:\n' + yaml.dump({ 'nova-compaction': existing }))
    state = 'already-applied'
  } else state = check ? 'would-apply' : 'applied'
  const next = state !== 'already-applied' ? text.replace(/\s*$/, '\n') + '\n' + MARKER + '\n' + overlayText.split('\n').filter((l) => !l.startsWith('#')).join('\n').replace(/\s*$/, '\n') : text
  const merged = yaml.load(next) || {}
  // the same validation the home-patch builder applies
  const nova = readNovaSettings(merged); const alignment = readCompactionAlignment(merged)
  if (!nova.compaction || nova.continuum || !alignment) throw new ApplyError('invalid-result', 5, 'the merged settings do not validate as the competition configuration')
  if (state === 'applied') {
    const temporary = settingsPath + '.tmp-' + process.pid
    fs.writeFileSync(temporary, next, 'utf8'); fs.renameSync(temporary, settingsPath)
  }
  if (!check) builder.build(root)
  return { state, settingsPath, compaction: nova.compaction, alignment }
}

module.exports = { apply, ApplyError, OVERLAY, MARKER }
if (require.main === module) {
  const args = process.argv.slice(2); const check = args.includes('--check'); const root = args.find((a) => !a.startsWith('--'))
  if (!root) { console.error('usage: Apply-NexusCompetitionSettings.cjs <installRoot> [--check]'); process.exit(2) }
  try {
    const r = apply(root, { check })
    console.log(r.state + ': ' + r.settingsPath + ' nova-compaction ' + JSON.stringify(r.compaction) + ', alignEffort providers ' + JSON.stringify(r.alignment.providers) + (check ? ' (check only: nothing written)' : '; data/cordis.patch.yml regenerated'))
  } catch (error) {
    console.error((error.code ? error.code + ': ' : '') + error.message)
    process.exit(error.exit || 1)
  }
}

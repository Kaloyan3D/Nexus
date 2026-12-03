'use strict'

// Build-NexusHomePatch.cjs — composes the Nexus product layer for DSH 0.2.x.
//
//   node scripts/Build-NexusHomePatch.cjs <InstallRoot> [--check]
//
// DSH 0.2.x no longer scans `$DSH_HOME/.agent-presets/<name>/agent.cordis.yml`
// and no longer ships `dsh/config/agent-presets`. Agent presets are ordinary
// plugin rows (`@deepseek-ai/dsh-agent-preset`) in the composed profile tree,
// and `$DSH_HOME/cordis.patch.yml` is the supported home-level patch layer
// (applied after the profile layer, before `--patch` overlays).
//
// This script regenerates that home patch (data/cordis.patch.yml) from:
//   1. config/home.cordis.patch.yml     static Nexus plugin rows
//   2. data/nexus-settings.yaml         Nexus-owned settings document
//                                        (DSH 0.2.x imports and RENAMES any
//                                        `$DSH_HOME/settings.yaml`, so the
//                                        Nexus document must not use that name)
//   3. the installed Code-mode equivalent: `@deepseek-ai/dsh-web-app`
//      `presets/standard.patch.yml`, transformed per Nexus plane with strict
//      structural checks (a changed upstream shape fails closed, never a
//      silent partial preset).
//
// Generated content:
//   - agent-preset-registry default (from nexus-settings `agent-presets.default`)
//   - the shipped stock presets (standard/ptc/minimal/cordis) DISABLED: only the
//     Nexus controller planes may be selected, so no session can run outside the
//     deterministic controller
//   - agent-default-model and llm-pi-ai provider routes (from nexus-settings)
//   - two Engineering presets (aih-engineering, aih-muse) and the independent Nexus Nova preset (aih-nova-worker)
//   - one trusted host row, nexus-controller-host (P1): the `nexusController`
//     service (strategy dispatch, single legacy CLI runner, transition lanes,
//     session-event claims, readiness). The per-plane aih-controller rows are
//     compatibility bridges that resolve it and fail closed without it.
//
// The output is deterministic; running it twice yields identical bytes.

const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const { readNovaSettings, readCompactionAlignment } = require('../config/nexus/continuum-settings.cjs')
const { readNovaJobs } = require('../config/nexus/nova-jobs-settings.cjs')

const NOVA_OMITTED_ROWS = Object.freeze(['tool-jobs', 'tool-schedule', 'tool-skill', 'tool-goal', 'tool-ask-user', 'tool-web', 'present', 'tool-plugin-manager', 'tool-plugin-market'])
// Without the tool-jobs row no job controller serves a worker, so DSH's bash tool must say so: foreground only, and a timeout kills the
// command (left on, it advertises background jobs that cannot start).
// DSH's compaction asks for as many output tokens as its threshold headroom (65,536) unless told otherwise. Nova admits that request like any
// other, so it must fit a worker's own output budget and the model's limit; the headroom, and so the compaction threshold, is unchanged.
const NOVA_ROW_CONFIG = Object.freeze({ 'tool-bash': Object.freeze({ enableRunInBackground: false }), 'compaction-basic': Object.freeze({ maxTokens: 8192 }) })

const PLANES = Object.freeze({
  'aih-engineering': {
    metadata: 'preset.yml',
    personaEnv: 'AIH_PERSONA',
    persona: 'You are the DeepSeek implementation agent. Complete the supplied bounded task using repository-local instructions and relevant context. Use targeted verification and return structured evidence. The deterministic controller owns routing, retries, budgets, escalation, completion, and automatic Visual Review. Never discover or invoke Visual Review through the skill catalog. If blocked, return one scoped escalation with a stable failure signature.',
    delegation: 'nexus',
    codexSubagent: true,
    tail: [['aih-engineering-isolation', 'aih-engineering/Engineering-Isolation.cjs'], ['aih-controller', 'aih-engineering/AihController.cjs']],
  },
  'aih-muse': {
    metadata: 'preset-muse.yml',
    personaEnv: 'AIH_PERSONA_MUSE',
    persona: 'You are the Muse engineering agent. Complete the supplied bounded task. Inspect the repository evidence first, follow repository-local instructions, use the available tools as required, and verify with a targeted check before reporting. Return concrete evidence for what you changed and verified. The deterministic controller owns routing, attempts, verification results, and task completion; you never declare completion or re-route yourself. You are a single engineering agent. There are no subagents, reviewers, or fallback engineers on this plane. Report meaningful trajectory phase changes and established findings through the muse_update_reasoning_state tool; you never choose reasoning effort yourself.',
    delegation: 'none',
    codexSubagent: false,
    tail: [['aih-muse-isolation', 'aih-muse/Muse-Isolation.cjs'], ['aih-muse-reasoning-signals', 'aih-muse/Muse-ReasoningSignals.cjs'], ['aih-controller', 'aih-muse/AihController.cjs']],
  },
  // Nexus Nova: conversations and Controller-owned worker sessions. One boundary plugin and nothing of the Engineering planes (no Engineering
  // controller bridge, isolation, reasoning governor or delegation); the Nova Controller chooses model and effort per role.
  'aih-nova-worker': {
    metadata: 'preset-nova.yml',
    personaEnv: 'AIH_PERSONA_NOVA',
    persona: 'You are a Nexus Nova worker agent. Complete the task you are given in this workspace. Inspect the repository evidence first, follow repository-local instructions, use the available tools as required, and verify with a targeted check before reporting. Return concrete evidence for what you changed and verified. The Nexus Nova Controller selects your model, authorizes every request and tool call, verifies your work and decides completion; you never declare completion yourself. You work alone. There are no subagents or reviewers inside this session.',
    delegation: 'none',
    codexSubagent: false,
    engineering: false,
    // Standard rows whose only effect on a worker would be tools Nova's gate always refuses (nova-simple.cjs toolVerdict): every request
    // would pay for their schemas. The services they use (jobs, skills, goals) are provided elsewhere and stay.
    omit: NOVA_OMITTED_ROWS,
    rowConfig: NOVA_ROW_CONFIG,
    tail: [['aih-nova-worker', 'aih-nova-worker/Nova-WorkerPlane.cjs']],
  },
})
// Only an Engineering plane can be the saved default of a new session: Nova is entered per conversation through the mode selector.
const DEFAULT_PLANES = Object.freeze(Object.keys(PLANES).filter((id) => PLANES[id].engineering !== false))
// A removed preset an existing install may still have saved as the default of new sessions: it is read as its replacement.
const RETIRED_DEFAULTS = Object.freeze({ 'aih-deepseek': 'aih-engineering' })
const STOCK_PRESET_ROWS = Object.freeze(['preset-standard', 'preset-ptc', 'preset-minimal', 'preset-cordis'])
// P1 host Controller: one allowlisted host row, closure published by
// Install-NexusPresets.ps1 (MusePresetDependencyClosure profile `host`).
const HOST_CONTROLLER_ROW = Object.freeze({ id: 'nexus-controller-host', closure: '.nexus-host', entry: 'nexus/controller.cjs' })
const BEGIN = '# ---- BEGIN NEXUS GENERATED (scripts/Build-NexusHomePatch.cjs; do not edit) ----'
const END = '# ---- END NEXUS GENERATED ----'

const STREAM_IDLE_TIMEOUT_BOUNDS = Object.freeze({ minMs: 30000, maxMs: 1800000 })
function fail(code, detail) { throw new Error(`nexus-home-patch-${code}: ${detail}`) }

function readMetadata(file) {
  const out = {}
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^(name|description|order):\s*(.*)$/.exec(line)
    if (match) out[match[1]] = match[2].trim()
  }
  if (!out.name || !out.description || out.order === undefined || !/^\d+$/.test(out.order)) fail('metadata', file)
  return out
}

/** Split the standard preset's `plugins:` list into top-level item text blocks. */
function standardPluginItems(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => line === '        plugins:')
  if (start < 0) fail('standard-shape', 'plugins list not found')
  const items = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^ {10}- id: /.test(line)) { items.push({ id: line.slice(15).trim(), lines: [line] }); continue }
    if (line.trim() !== '' && !/^ {10}/.test(line) && !/^\s*#/.test(line)) fail('standard-shape', 'unexpected line after plugins: ' + line)
    if (items.length === 0) { if (line.trim() === '' || /^\s*#/.test(line)) continue; fail('standard-shape', 'text before first plugin item') }
    items[items.length - 1].lines.push(line)
  }
  if (items.length === 0) fail('standard-shape', 'empty plugins list')
  for (const item of items) while (item.lines.length && item.lines[item.lines.length - 1].trim() === '') item.lines.pop()
  return items
}

function dedent(item, by) {
  return item.lines.map((line) => (line.startsWith(' '.repeat(by)) ? line.slice(by) : line))
}

function indentBlock(text, spaces) {
  const pad = ' '.repeat(spaces)
  return text.replace(/\r\n/g, '\n').split('\n').map((line) => (line === '' ? line : pad + line)).join('\n')
}

function quote(text) { return "'" + String(text).replace(/'/g, "''") + "'" }

function personaItem(plane) {
  // the persona is written as a plain `!!js` scalar: `: ` or ` #` inside it would silently turn the value into a mapping or truncate it
  if (/: | #/.test(plane.persona)) fail('persona-shape', 'a plane persona must not contain ": " or " #"')
  return [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    `    prefix: !!js process.env.${plane.personaEnv} ?? ${quote(plane.persona)}`,
  ]
}

/**
 * The Nexus delegation group, read from config/delegation-block.yml (the single
 * source). The disabled codex row is removed structurally for planes without it.
 */
function delegationItem(plane, configDir) {
  const text = fs.readFileSync(path.join(configDir, 'delegation-block.yml'), 'utf8').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === '- id: delegation')
  if (start < 0) fail('delegation-shape', 'config/delegation-block.yml has no top-level delegation item')
  const body = lines.slice(start).filter((line) => !/^\s*#/.test(line))
  while (body.length && body[body.length - 1].trim() === '') body.pop()
  const out = []
  let skipping = false
  for (const line of body) {
    if (/^ {4}- id: /.test(line)) skipping = !plane.codexSubagent && line === '    - id: tool-subagent-codex'
    if (skipping) continue
    out.push(line)
  }
  const joined = out.filter((line, index) => !(line.trim() === '' && (out[index + 1] === undefined || out[index + 1].trim() === '')))
  if (plane.codexSubagent && !joined.includes('    - id: tool-subagent-codex')) fail('delegation-shape', 'the engineering plane needs the disabled codex row')
  if (!plane.codexSubagent && joined.includes('    - id: tool-subagent-codex')) fail('delegation-shape', 'the codex row must be absent outside the engineering plane')
  return joined
}

/**
 * Give one row (top-level or inside a group) a `config:` the standard preset leaves unset. A row that is gone, or that DSH starts to
 * configure itself, stops the composing: either way the setting needs a new look.
 */
function addRowConfig(lines, presetId, id, settings) {
  const at = lines.findIndex((line) => line.trim() === '- id: ' + id)
  if (at < 0) fail('configured-row-missing', presetId + ': ' + id)
  const pad = ' '.repeat(lines[at].indexOf('-') + 2)
  let end = at + 1
  while (end < lines.length && lines[end].startsWith(pad)) {
    if (lines[end].startsWith(pad + 'config:')) fail('configured-row-shape', presetId + ': ' + id + ' already has a config')
    end += 1
  }
  lines.splice(end, 0, pad + 'config:', ...Object.entries(settings).map(([key, value]) => pad + '  ' + key + ': ' + value))
}

/** Add a closure plugin as the next row after `after`, inside the same group (so it sees the services that group isolates). */
function addGroupRow(lines, presetId, after, id, url) {
  const at = lines.findIndex((line) => line.trim() === '- id: ' + after)
  if (at < 0) fail('configured-row-missing', presetId + ': ' + after)
  const dash = lines[at].indexOf('-')
  let end = at + 1
  while (end < lines.length && lines[end].startsWith(' '.repeat(dash + 2))) end += 1
  lines.splice(end, 0, ' '.repeat(dash) + '- id: ' + id, ' '.repeat(dash + 2) + 'name: ' + quote(url))
}

/**
 * The Nova worker preset as this installation's settings want it: DSH compaction keys for benchmarking, and, only when Nexus Continuum is
 * enabled, its recall tool and its pruner guard. With neither setting the preset is exactly the committed one.
 */
/** NX-08: with `nova-jobs.enabled`, the Nova worker keeps DSH's job tools and its bash tool may start background jobs (Nova's gate bounds them). */
function withJobs(plane, jobs) {
  if (!jobs || !jobs.enabled) return plane
  return { ...plane, omit: (plane.omit || []).filter((row) => row !== 'tool-jobs'), rowConfig: { ...plane.rowConfig, 'tool-bash': { ...(plane.rowConfig || {})['tool-bash'], enableRunInBackground: true } } }
}
function novaPlane(plane, nova, alignment = null) {
  const compaction = nova.compaction ? { ...plane.rowConfig, 'compaction-basic': { ...plane.rowConfig['compaction-basic'], ...Object.fromEntries(Object.entries(nova.compaction).map(([k, v]) => [k, Array.isArray(v) ? JSON.stringify(v) : v])) } } : plane.rowConfig
  const base = !nova.continuum ? { ...plane, rowConfig: compaction }
    : { ...plane, rowConfig: compaction, groupRows: [['tool-result-pruner', 'nova-continuum-pruner-guard', 'aih-nova-worker/Nova-ContinuumPrunerGuard.cjs']], tail: [...plane.tail, ['aih-nova-continuum', 'aih-nova-worker/Nova-ContinuumPlane.cjs']] }
  if (!alignment) return base
  // cache-aligned compaction (nova-compaction.alignEffort): the compaction request carries the session's Controller-authorized effort
  const config = alignment.providers ? { providers: quote(JSON.stringify(alignment.providers)) } : null
  return { ...base, tail: [...base.tail, ['aih-nova-compaction-align', 'aih-nova-worker/Nova-CompactionAlign.cjs', config]] }
}

function presetRow(presetId, plane, items, metadata, closureRoot, configDir) {
  const out = []
  const omitted = new Set(plane.omit || [])
  // a row to leave out must exist: if DSH renames or regroups one, composing stops rather than silently offering its tools again
  for (const id of omitted) if (!items.some((item) => item.id === id)) fail('omitted-row-missing', presetId + ': ' + id)
  for (const item of items) {
    if (omitted.has(item.id)) continue
    if (item.id === 'persona') out.push(...personaItem(plane))
    else if (item.id === 'delegation') { if (plane.delegation === 'nexus') out.push(...delegationItem(plane, configDir)) }
    else out.push(...dedent(item, 10))
  }
  for (const [id, settings] of Object.entries(plane.rowConfig || {})) addRowConfig(out, presetId, id, settings)
  for (const [after, id, relative] of plane.groupRows || []) addGroupRow(out, presetId, after, id, pathToFileURL(path.join(closureRoot, relative)).href)
  // Relative plugin names do not start inside an in-memory preset tree (DSH 0.2.x
  // registry mounts have no file base and report "never started"), so closure
  // modules are addressed by absolute file URL.
  for (const [id, relative, config] of plane.tail) {
    out.push(`- id: ${id}`, `  name: ${quote(pathToFileURL(path.join(closureRoot, relative)).href)}`)
    if (config) out.push('  config:', ...Object.entries(config).map(([k, v]) => '    ' + k + ': ' + v))
  }
  const body = out.map((line) => (line === '' ? line : '          ' + line)).join('\n')
  return [
    `    - id: preset-${presetId}`,
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    `        id: ${presetId}`,
    `        name: ${quote(metadata.name)}`,
    `        description: ${quote(metadata.description)}`,
    `        order: ${metadata.order}`,
    '        plugins:',
    body,
  ].join('\n')
}

function build(installRoot, options = {}) {
  const root = path.resolve(installRoot)
  const requireFromApp = createRequire(path.join(root, 'app', 'package.json'))
  const yaml = requireFromApp('js-yaml')
  const configDir = path.join(root, 'config')
  const staticPatch = fs.readFileSync(path.join(configDir, 'home.cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n').trimEnd()

  const settingsPath = fs.existsSync(path.join(root, 'data', 'nexus-settings.yaml'))
    ? path.join(root, 'data', 'nexus-settings.yaml')
    : path.join(configDir, 'settings.yaml')
  const settings = yaml.load(fs.readFileSync(settingsPath, 'utf8')) || {}
  const savedPreset = settings['agent-presets'] && settings['agent-presets'].default
  const defaultPreset = Object.hasOwn(RETIRED_DEFAULTS, savedPreset) ? RETIRED_DEFAULTS[savedPreset] : savedPreset
  if (!DEFAULT_PLANES.includes(defaultPreset)) fail('default-preset', `agent-presets.default must be one of ${DEFAULT_PLANES.join(', ')} (got ${defaultPreset})`)
  const defaultModel = settings['agent-default-model']
  if (!defaultModel || !defaultModel.provider || !defaultModel.model) fail('default-model', 'agent-default-model needs provider and model')
  const piAi = settings['llm-pi-ai']
  if (!piAi || typeof piAi.providers !== 'object') fail('providers', 'llm-pi-ai.providers is required')
  // NX-09: a per-provider stream idle timeout is optional (absent = DSH's own default, 300 s); when set it must be a whole number of
  // milliseconds within the Nexus bounds, so one slow provider can be given more room without raising every provider's timeout
  for (const [id, p] of Object.entries(piAi.providers)) {
    if (!p || p.streamIdleTimeoutMs === undefined) continue
    const v = p.streamIdleTimeoutMs
    if (!Number.isInteger(v) || v < STREAM_IDLE_TIMEOUT_BOUNDS.minMs || v > STREAM_IDLE_TIMEOUT_BOUNDS.maxMs) fail('stream-idle-timeout', `llm-pi-ai.providers.${id}.streamIdleTimeoutMs must be an integer between ${STREAM_IDLE_TIMEOUT_BOUNDS.minMs} and ${STREAM_IDLE_TIMEOUT_BOUNDS.maxMs} (got ${JSON.stringify(v)})`)
  }

  const standardFile = path.join(path.dirname(requireFromApp.resolve('@deepseek-ai/dsh-web-app/package.json')), 'presets', 'standard.patch.yml')
  if (!fs.existsSync(standardFile)) fail('standard-preset-missing', standardFile)
  const items = standardPluginItems(fs.readFileSync(standardFile, 'utf8'))
  if (items.filter((item) => item.id === 'persona').length !== 1) fail('standard-shape', 'expected exactly one persona item')
  if (items.filter((item) => item.id === 'delegation').length !== 1) fail('standard-shape', 'expected exactly one delegation group')

  const rows = []
  rows.push(BEGIN)
  rows.push('- id: agent-preset-registry', '  config:', `    default: ${defaultPreset}`)
  for (const id of STOCK_PRESET_ROWS) rows.push(`- id: ${id}`, '  disabled: true')
  rows.push('- id: agent-default-model', '  config:', indentBlock(yaml.dump(defaultModel, { lineWidth: -1, noRefs: true }).trimEnd(), 4))
  rows.push('- id: llm-pi-ai', '  config:', indentBlock(yaml.dump({ providers: piAi.providers }, { lineWidth: -1, noRefs: true }).trimEnd(), 4))
  rows.push('- insert:')
  const closureRoot = path.join(root, 'data', '.agent-presets')
  rows.push(`    - id: ${HOST_CONTROLLER_ROW.id}`, `      name: ${quote(pathToFileURL(path.join(closureRoot, HOST_CONTROLLER_ROW.closure, HOST_CONTROLLER_ROW.entry)).href)}`)
  const nova = readNovaSettings(settings)
  for (const presetId of Object.keys(PLANES)) {
    const plane = presetId === 'aih-nova-worker' ? withJobs(novaPlane(PLANES[presetId], nova, readCompactionAlignment(settings)), readNovaJobs(settings)) : PLANES[presetId]
    rows.push(presetRow(presetId, plane, items, readMetadata(path.join(configDir, PLANES[presetId].metadata)), path.join(root, 'data', '.agent-presets'), configDir))
  }
  rows.push(END)
  const output = staticPatch + '\n\n' + rows.join('\n') + '\n'
  // Round-trip with the real YAML parser (tag-tolerant) as a syntax gate.
  const jsType = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data) => String(data) })
  yaml.load(output, { schema: yaml.DEFAULT_SCHEMA.extend([jsType]) })
  if (!options.check) {
    const target = path.join(root, 'data', 'cordis.patch.yml')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const temporary = target + '.tmp-' + process.pid
    fs.writeFileSync(temporary, output, 'utf8')
    fs.renameSync(temporary, target)
  }
  return { output, planes: Object.keys(PLANES), defaultPreset, settingsPath }
}

module.exports = { STREAM_IDLE_TIMEOUT_BOUNDS, build, standardPluginItems, NOVA_OMITTED_ROWS, NOVA_ROW_CONFIG, PLANES, DEFAULT_PLANES, RETIRED_DEFAULTS, STOCK_PRESET_ROWS, HOST_CONTROLLER_ROW, BEGIN, END }

if (require.main === module) {
  try {
    const installRoot = process.argv[2]
    if (!installRoot) fail('usage', 'InstallRoot argument is required')
    const result = build(installRoot, { check: process.argv.includes('--check') })
    console.log(`Nexus home patch ${process.argv.includes('--check') ? 'verified' : 'written'}: planes=${result.planes.join(',')} default=${result.defaultPreset}`)
  } catch (error) {
    console.error(String(error && error.message ? error.message : error))
    process.exit(1)
  }
}

'use strict'
/**
 * Offline: what three accounting paths count for the same provider usage record, how far two token estimates are apart, and local latency.
 * Run:  NEXUS_RUNTIME_ROOT=<install> node docs/architecture/evidence/context-audit/accounting-experiment.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const REPO = path.resolve(__dirname, '../../../..')
const compaction = require(path.join(REPO, 'config/ContextCompaction.cjs'))
const time = (fn) => { const t = process.hrtime.bigint(); const value = fn(); return { value, ms: Number(process.hrtime.bigint() - t) / 1e6 } }

// DSH's normalised usage: inputTokens is the UNCACHED input; cache reads and writes are separate (dsh-llm TokenUsage)
const CASES = {
  'first request, cache being written': { inputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 90000, outputTokens: 500 },
  'warm cache': { inputTokens: 1200, cacheReadTokens: 118000, cacheWriteTokens: 4000, outputTokens: 700 },
  'no caching reported': { inputTokens: 121000, outputTokens: 900 },
}
const view = { engine: 'muse', role: 'muse_main', executionClass: 'engineering', isWorker: false }
console.log('usage record -> input counted by: DSH token meter (input+cacheRead+cacheWrite) | Nexus compaction trigger (rootUsageCandidateOf) | Nova N02 settlement (inputTokens)')
const THRESHOLD = Number(/\$AihContextCompactionThresholdTokens = (\d+)/.exec(fs.readFileSync(path.join(REPO, 'scripts/ContextLifecycle.ps1'), 'utf8'))[1])
for (const [name, usage] of Object.entries(CASES)) {
  const dsh = usage.inputTokens + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
  // the only event shape the function reads (DSH before 0.2; the pinned 0.2.2 loop never records or publishes 'assistant/chunk')
  const candidate = compaction.rootUsageCandidateOf({ type: 'assistant/chunk', data: { chunk: { type: 'usage', usage } } }, view)
  const onPinned = compaction.rootUsageCandidateOf({ type: 'assistant/message', data: { usage } }, view)
  if (onPinned !== null) throw new Error('unexpected: the pinned event shape is read')
  const nexus = candidate ? candidate.effectiveInputTokens : 'n/a'
  console.log('  ' + name.padEnd(36) + ' DSH ' + String(dsh).padStart(6) + ' | Nexus trigger ' + String(nexus).padStart(6) + (typeof nexus === 'number' ? (nexus >= THRESHOLD ? ' (>= ' : ' (< ') + THRESHOLD + ')' : '') + ' | N02 ' + String(usage.inputTokens).padStart(6))
}

const load = time(() => require(path.join(REPO, 'config/ContextTokenizerRegistryV2.cjs')).createDeepseekV4CounterV2())
const counter = load.value
const first = time(() => counter.countText('warm up'))
const SAMPLES = {
  'source code (ContextCompaction.cjs)': fs.readFileSync(path.join(REPO, 'config/ContextCompaction.cjs'), 'utf8'),
  'prose (architecture doc, first 60k)': fs.readFileSync(path.join(REPO, 'docs/architecture/context-compaction-v2.md'), 'utf8').slice(0, 60000),
  'JSON (routing-policy.json)': fs.readFileSync(path.join(REPO, 'config/routing-policy.json'), 'utf8'),
  'repetitive test log': Array.from({ length: 900 }, (_, i) => 'test case ' + i + ': const value_' + i + ' = compute(' + i + ')').join('\n'),
}
console.log('  on the pinned DSH event shape (assistant/message) the Nexus function returns nothing for every record above')
console.log('\ntoken estimate: DeepSeek V4 tokenizer vs the DSH characters/4 heuristic (exactness holds for DeepSeek models only)')
for (const [name, text] of Object.entries(SAMPLES)) {
  const t = time(() => counter.countText(text))
  const heuristic = Math.ceil(text.length / 4)
  console.log('  ' + name.padEnd(38) + ' chars ' + String(text.length).padStart(6) + ' | tokenizer ' + String(t.value).padStart(6) + ' | chars/4 ' + String(heuristic).padStart(6) + ' | chars/4 is ' + (((heuristic - t.value) / t.value) * 100).toFixed(0).padStart(4) + ' % | count ' + t.ms.toFixed(0) + ' ms')
}
console.log('\nlatency: tokenizer load ' + load.ms.toFixed(0) + ' ms, first count ' + first.ms.toFixed(0) + ' ms')

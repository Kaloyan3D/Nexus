#!/usr/bin/env node
'use strict'
/**
 * D5 offline replay: the per-request provider usage of a recorded campaign (wire audits) replayed against a candidate production budget policy.
 *
 *   node tools/d5-b1-replay.cjs <campaign-jobs-dir> [policy.json]
 *
 * Read-only: it reads `<task>/<harness>/rep_<n>/wire_audit.json` and prints, per trial, the physical token classes (uncached input, cache read,
 * cache write, output, reasoning) and requests, and whether the policy would have ADMITTED the whole trial, refused a request (its upper-bound
 * reservation did not fit what was left) or EXHAUSTED a class. Nothing is changed in the campaign directory. No pricing is assumed.
 */
const fs = require('node:fs'); const path = require('node:path')
const dir = process.argv[2]; if (!dir) { console.error('usage: d5-b1-replay.cjs <campaign-jobs-dir> [policy.json]'); process.exit(2) }
const policy = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : null
const CLASSES = ['uncachedInputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens']
const trials = []
for (const task of fs.readdirSync(dir).filter((t) => fs.statSync(path.join(dir, t)).isDirectory())) {
  for (const harness of fs.readdirSync(path.join(dir, task)).filter((h) => fs.statSync(path.join(dir, task, h)).isDirectory())) {
    for (const rep of fs.readdirSync(path.join(dir, task, harness)).filter((r) => /^rep_\d+$/.test(r))) {
      const f = path.join(dir, task, harness, rep, 'wire_audit.json'); if (!fs.existsSync(f)) continue
      const reqs = (JSON.parse(fs.readFileSync(f, 'utf8')).requests || []).filter((r) => r.is_inference_call && r.usage)
      const per = reqs.map((r) => { const o = (r.usage.opencode && r.usage.opencode.tokens) || {}; const cached = r.usage.input_tokens_details ? r.usage.input_tokens_details.cached_tokens || 0 : (o.cache_read || 0); return { model: r.requested_model, uncachedInputTokens: o.input !== undefined ? o.input : r.usage.input_tokens - cached, cachedInputTokens: o.cache_read !== undefined ? o.cache_read : cached, cacheWriteTokens: (o.cache_write_5m || 0) + (o.cache_write_1h || 0), outputTokens: r.usage.output_tokens, reasoning: (r.usage.output_tokens_details && r.usage.output_tokens_details.reasoning_tokens) || o.reasoning || 0, input: r.usage.input_tokens } })
      const sum = Object.fromEntries([...CLASSES, 'reasoning'].map((k) => [k, per.reduce((n, x) => n + (x[k] || 0), 0)]))
      trials.push({ trial: task + '/' + harness + '/' + rep, requests: per.length, ...sum, maxInputPerRequest: Math.max(0, ...per.map((x) => x.input)), maxOutputPerRequest: Math.max(0, ...per.map((x) => x.outputTokens)), per })
    }
  }
}
function replay(t, p) {
  const used = { requests: 0, ...Object.fromEntries(CLASSES.map((k) => [k, 0])) }
  for (let i = 0; i < t.per.length; i += 1) {
    const x = t.per[i]
    const reserve = { requests: 1, uncachedInputTokens: p.perRequestInputTokens, cachedInputTokens: p.perRequestInputTokens, cacheWriteTokens: p.perRequestInputTokens, outputTokens: p.perRequestOutputTokens }
    for (const k of Object.keys(reserve)) if (p.task[k] !== undefined && used[k] + reserve[k] > p.task[k]) return { verdict: 'refused', atRequest: i + 1, dimension: k }
    used.requests += 1; for (const k of CLASSES) used[k] += x[k]
    for (const k of CLASSES) if (p.task[k] !== undefined && used[k] > p.task[k]) return { verdict: 'exhausted', atRequest: i + 1, dimension: k }
  }
  return { verdict: 'admitted' }
}
const out = trials.map(({ per, ...t }) => (policy ? { ...t, policy: replay({ per }, policy) } : t))
console.log(JSON.stringify({ trials: out, policy }, null, 1))

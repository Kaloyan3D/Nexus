'use strict'
/**
 * What counting cached input does to Nova's token budgets, replayed on tasks recorded earlier with a real provider. AGGREGATES only.
 * A journal's worker model call holds the reservation and the settled UNCACHED input and output; the worker's session log holds the same two
 * numbers plus cache reads and writes. The two are matched call by call; every budget on the call's chain is then charged the full input, in
 * journal order, and a call whose reservation would no longer fit is counted as one the new accounting refuses.
 *
 *   node budget-impact.cjs <directory holding Nova development hosts, one per sub-directory Nexus-Nova-DevHost*>
 */
const fs = require('node:fs'); const path = require('node:path'); const zlib = require('node:zlib')
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function events(file) { const b = fs.readFileSync(file); const at = []; for (let i = b.indexOf(MAGIC); i >= 0; i = b.indexOf(MAGIC, i + 4)) at.push(i); let t = ''; for (let k = 0; k < at.length; k += 1) { try { t += zlib.zstdDecompressSync(b.subarray(at[k], at[k + 1] || b.length)).toString() } catch { /* a magic number inside a frame */ } } return t.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) }
const base = process.argv[2]
const replies = new Map()   // "uncached:output" -> [{cacheRead, cacheWrite}]
const seenSession = new Set(); const tasks = []; const seenTask = new Set()
for (const host of fs.readdirSync(base).filter((n) => n.startsWith('Nexus-Nova-DevHost')).sort()) {
  const data = path.join(base, host, 'root', 'data'); if (!fs.existsSync(data)) continue
  for (const file of walk(data).filter((f) => f.endsWith('.zstd'))) {
    const id = path.basename(path.dirname(file)); if (!/^nova_/.test(id) || seenSession.has(id)) continue; seenSession.add(id)
    for (const e of events(file)) {
      const u = e.type === 'assistant/message' && e.data && e.data.usage; if (!u) continue
      const key = u.inputTokens + ':' + u.outputTokens; if (!replies.has(key)) replies.set(key, [])
      replies.get(key).push({ cacheRead: u.cacheReadTokens || 0, cacheWrite: u.cacheWriteTokens || 0 })
    }
  }
  const dir = path.join(data, 'nexus', 'nova', 'tasks'); if (!fs.existsSync(dir)) continue
  for (const t of fs.readdirSync(dir)) {
    const f = path.join(dir, t, 'journal.jsonl'); if (!fs.existsSync(f) || seenTask.has(t)) continue; seenTask.add(t)
    tasks.push(fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  }
}
const out = { schema: 'nexus.phase0-budget-impact/1', realTasks: 0, workerCalls: 0, matched: 0, unmatched: 0, ambiguousMatches: 0, oldChargedTokens: 0, newChargedTokens: 0, tasksWithARefusedCall: 0, refusedAtBudget: {}, rootLimits: {}, perTask: [] }
for (const lines of tasks) {
  const budgets = new Map(lines.filter((l) => l.type === 'budget_allocated').map((l) => [l.budgetId, { parent: l.parentBudgetId, limit: l.limits.tokens, owner: l.parentBudgetId ? 'agent' : 'task', charged: 0, old: 0 }]))
  const outcomes = new Map(lines.filter((l) => l.type === 'effect_outcome').map((l) => [l.opId, l]))
  const permits = lines.filter((l) => l.type === 'effect_intent' && l.kind === 'model-permit')
  const worker = (p) => /^ns-/.test(p.params.logicalOp || '')
  const real = permits.some((p) => { const o = outcomes.get(p.opId); const t = o && o.result && o.result.usage && o.result.usage.tokens; return worker(p) && t && t.input > 1000 })
  if (!real) continue
  out.realTasks += 1
  let refused = null; let calls = 0
  for (const p of permits) {
    const o = outcomes.get(p.opId); const t = o && o.result && o.result.usage && o.result.usage.tokens
    const reserve = (p.params.reserve && p.params.reserve.tokens) || 0
    let extra = 0
    if (worker(p)) {
      out.workerCalls += 1; calls += 1
      const found = t && replies.get(t.input + ':' + t.output)
      if (found && found.length) { if (new Set(found.map((x) => x.cacheRead + x.cacheWrite)).size > 1) out.ambiguousMatches += 1; const m = found.shift(); extra = m.cacheRead + m.cacheWrite; out.matched += 1 } else out.unmatched += 1
    }
    const chain = []; for (let id = p.params.budgetId; id && budgets.has(id); id = budgets.get(id).parent) chain.push(budgets.get(id))
    const blocker = chain.find((b) => Number.isFinite(b.limit) && b.charged + reserve > b.limit)
    if (blocker && !refused) refused = blocker.owner
    const old = t ? t.input + t.output : 0
    for (const b of chain) { b.old += old; b.charged += old + extra }
  }
  const root = [...budgets.values()].find((b) => !b.parent)
  if (!root) continue
  out.oldChargedTokens += root.old; out.newChargedTokens += root.charged
  out.rootLimits[root.limit] = (out.rootLimits[root.limit] || 0) + 1
  if (refused) { out.tasksWithARefusedCall += 1; out.refusedAtBudget[refused] = (out.refusedAtBudget[refused] || 0) + 1 }
  const tightest = (k) => Math.max(...[...budgets.values()].filter((b) => Number.isFinite(b.limit) && b.limit > 0).map((b) => b[k] / b.limit))
  out.perTask.push({ workerCalls: calls, rootLimit: root.limit, old: root.old, new: root.charged, tightestBudgetUsedPercentOld: Math.round(1000 * tightest('old')) / 10, tightestBudgetUsedPercentNew: Math.round(1000 * tightest('charged')) / 10, refused })
}
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null }
out.summary = {
  newOverOld: Math.round((100 * out.newChargedTokens) / Math.max(1, out.oldChargedTokens)) / 100,
  medianTightestBudgetUsedPercent: { old: med(out.perTask.map((t) => t.tightestBudgetUsedPercentOld)), new: med(out.perTask.map((t) => t.tightestBudgetUsedPercentNew)) },
  maxTightestBudgetUsedPercent: { old: Math.max(...out.perTask.map((t) => t.tightestBudgetUsedPercentOld)), new: Math.max(...out.perTask.map((t) => t.tightestBudgetUsedPercentNew)) },
  maxRootTokensNew: Math.max(...out.perTask.map((t) => t.new)),
}
fs.writeFileSync(path.join(__dirname, 'budget-impact.json'), JSON.stringify(out, null, 2) + '\n')
const { perTask, ...shown } = out; console.log(JSON.stringify(shown, null, 1))
console.log('tasks over 50% of their tightest budget (new):', perTask.filter((t) => t.tightestBudgetUsedPercentNew > 50).length)
for (const t of perTask.filter((t) => t.refused)) console.log('refused:', JSON.stringify(t))

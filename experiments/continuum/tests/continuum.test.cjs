'use strict'
/** Continuum prototype on the real pinned DSH loop. Run: NEXUS_RUNTIME_ROOT=<install> node experiments/continuum/tests/continuum.test.cjs */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const H = require('../harness.cjs')
const C = require('../core.cjs')
const { createContinuum } = require('../continuum.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const ENV = { NEXUS_EXPERIMENTAL_CONTINUUM: '1' }
const body = (label, lines = 120) => Array.from({ length: lines }, (_, i) => label + ' line ' + i + ': const value_' + label.replace(/\W/g, '_') + '_' + i + ' = compute(' + i + ')').join('\n')
const read = (id, file, extra = {}) => ({ id, name: 'read', args: { file_path: file, ...extra } })
const bash = (id, command) => ({ id, name: 'bash', args: { command } })
const edit = (id, file) => ({ id, name: 'edit', args: { file_path: file, old_string: 'a', new_string: 'b' } })
const GATE = { activationTokens: 6000, targetTokens: 2500, minBatchTokens: 1000, maxRecoveryTokensPerStep: 8000 }
const make = (extra = {}) => createContinuum({ experimental: true, env: ENV, gate: GATE, config: { hotSteps: 2, warmSteps: 4, minAgeSteps: 2 }, ...extra })

/** A session driven by a list of model steps; `results` maps a call id to its text. */
async function scenario({ steps, results = {}, continuum, agentId }) {
  const queue = steps.slice(); const requests = []
  const world = await H.createWorld({ model: () => queue.shift() || { say: 'done' }, onRequest: (o) => requests.push(o.messages.slice()) })
  const answer = (id) => results[id] || { text: body(id) }
  for (const [name, params] of [['read', ['file_path', 'offset', 'limit']], ['bash', ['command']], ['edit', ['file_path', 'old_string', 'new_string']], ['grep', ['pattern', 'path']]]) H.scriptedTool(world.ctx, name, params, answer)
  const detach = continuum ? continuum.attach(world.ctx, { defineTool: H.tools.defineTool, createUserMessage: H.llm.createUserMessage }) : () => {}
  const a = await world.createAgent(agentId)
  return { ...a, world, requests, queue, push: (...more) => queue.push(...more), close: async () => { detach(); await world.dispose() } }
}
const wire = (m) => JSON.stringify([m.role, m.content, m.toolCallId || null])
const isPrefix = (a, b) => a.length <= b.length && a.every((m, i) => wire(m) === wire(b[i]))
const results = (messages) => messages.filter((m) => m.role === 'tool')
const filler = (from, n) => Array.from({ length: n }, (_, i) => ({ calls: [read('f' + (from + i), 'src/filler' + (from + i) + '.js')] }))

async function main() {
  // ── the flag ──
  assert.throws(() => createContinuum({ experimental: true, env: {} }), /disabled/)
  assert.throws(() => createContinuum({ env: ENV }), /disabled/)
  const repo = path.join(__dirname, '..', '..', '..')
  const product = ['config', 'scripts', 'ui', 'bin'].flatMap((d) => (fs.existsSync(path.join(repo, d)) ? fs.readdirSync(path.join(repo, d), { recursive: true }).map((f) => path.join(repo, d, String(f))) : []))
  assert.ok(product.length > 100)
  for (const file of product) if (/\.(c?js|mjs|ps1|sh|ya?ml|json)$/.test(file) && !/node_modules/.test(file) && fs.statSync(file).isFile()) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /experiments\/continuum|NEXUS_EXPERIMENTAL_CONTINUUM/, file)
  pass('disabled without BOTH the option and the environment flag; no product file loads or names the prototype')

  // ── short tasks: nothing happens ──
  {
    const plan = () => [{ calls: [read('r1', 'src/a.js')] }, { calls: [bash('b1', 'npm test')] }, { say: 'done' }]
    const plain = await scenario({ steps: plan() }); await plain.turn('fix src/a.js'); await plain.close()
    const c = make({ gate: { activationTokens: 50000 }, toolRecovery: true, controllerRecovery: true, checkpoint: true })
    const with_ = await scenario({ steps: plan(), continuum: c }); await with_.turn('fix src/a.js')
    assert.deepEqual(with_.requests.map((r) => r.map(wire)), plain.requests.map((r) => r.map(wire)))
    assert.deepEqual([c.stats().boundaries, c.stats().recovered, c.stats().checkpoints], [0, 0, 0]); await with_.close()
    pass('below the activation size every request carries the same messages as without Continuum (only the recall tool is added)')
  }

  // ── a boundary: pages leave, instructions and protocol stay, originals stay ──
  {
    const c = make({ policy: 'tiered' })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('agents', 'AGENTS.md')] }, { calls: [bash('fail', 'npm test')] }, { calls: [read('r1', 'src/one.js')] }, { calls: [read('r2', 'src/two.js')] }, ...filler(0, 7), { say: 'done' }], results: { fail: { text: body('failure', 60) + '\nsrc/one.js failed', isError: true } } })
    await s.turn('TASK: refactor the modules. Never delete tests.')
    assert.ok(c.stats().boundaries >= 1, JSON.stringify(c.stats()))
    const first = s.requests[0]; const last = s.requests.at(-1)
    for (const kind of ['system', 'user']) for (const m of first.filter((x) => x.role === kind)) assert.ok(last.some((x) => wire(x) === wire(m)), 'a ' + kind + ' message changed')
    const callIds = last.filter((m) => m.role === 'assistant').flatMap((m) => m.content.filter((b) => b.type === 'tool-call').map((b) => b.id))
    assert.deepEqual(results(last).map((m) => m.toolCallId), callIds, 'every call keeps exactly its own result')
    const pages = c.pages(s.session); const of = (file) => pages.find((p) => p.file === file)
    assert.equal(of('AGENTS.md').physical, 'in-context'); assert.equal(of('AGENTS.md').tier, 'PINNED')
    assert.equal(pages.find((p) => p.tool === 'bash').physical, 'in-context', 'an unresolved failure stays')
    assert.equal(of('src/one.js').physical, 'referenced'); assert.equal(pages.at(-1).physical, 'in-context', 'the newest result stays')
    for (const p of pages) assert.equal(C.sha(C.textOf(s.session.deriveEventMessage(s.session.eventAt(p.seq)).content)), p.digest, 'original lost: ' + p.id)
    const stub = results(last).find((m) => m.toolCallId === 'r1'); assert.match(H.textOf(stub), /^\[continuum page p\d+\] read src\/one\.js .*recall \{"page":"p\d+"\}$/s); assert.ok(H.textOf(stub).length < 450)
    pass('at a boundary old results become placeholders; instructions, user text, assistant calls and call/result pairing are unchanged; every original stays in the log')

    // ── a tier change writes nothing ──
    const events = s.session.snapshotEvents().length; const surface = s.session.surface.nodes.join()
    const before = c.pages(s.session).filter((p) => p.physical === 'in-context').map((p) => p.tier)
    const state = c.pages(s.session)
    s.push({ say: 'thinking' }, { say: 'more' }); await s.turn('status?'); await s.turn('and now?')
    const after = c.pages(s.session)
    assert.ok(events < s.session.snapshotEvents().length && surface.length > 0 && before.length > 0 && state.length === after.length)
    const cold = make({ policy: 'tiered', gate: { activationTokens: 10 ** 9 } })
    const t = await scenario({ continuum: cold, steps: [{ calls: [read('x', 'src/x.js')] }, { say: '1' }] })
    await t.turn('look'); const hot = cold.pages(t.session)[0].tier
    for (let i = 0; i < 6; i += 1) { t.push({ say: 'step ' + i }); await t.turn('next ' + i) }
    assert.deepEqual([hot, cold.pages(t.session)[0].tier], ['HOT', 'COLD'])
    assert.ok(t.requests.slice(1).every((r, i) => isPrefix(t.requests[i], r)), 'a tier change must not rewrite anything')
    await t.close()
    pass('a page moves from hot to cold while every request stays an exact prefix of the next: logical tiers write nothing')

    // ── A: explicit recall, this session only ──
    const target = c.pages(s.session).find((p) => p.file === 'src/one.js')
    s.push({ calls: [{ id: 'q1', name: 'recall', args: { page: target.id } }] }, { say: 'got it' })
    const n = s.requests.length; await s.turn('show me one.js')
    const reply = results(s.requests.at(-1)).find((m) => m.toolCallId === 'q1')
    assert.equal(H.textOf(reply), '[continuum ' + target.id + ' exact original]\n' + body('r1'))
    {
      // with the automatic gate out of the way, one forced boundary and then a recall: nothing sent earlier is touched again
      const quiet = make({ gate: { ...GATE, activationTokens: 10 ** 9, targetTokens: 0 }, config: { hotSteps: 2, warmSteps: 4, minAgeSteps: 3 } })
      const q = await scenario({ continuum: quiet, steps: [{ calls: [read('z1', 'src/z.js')] }, ...filler(20, 4), { say: 'ok' }] })
      await q.turn('read'); assert.ok(quiet.demote(q.session, { force: true }))
      // asked to move everything: the two youngest results still stay, whatever their tier
      assert.deepEqual(quiet.pages(q.session).slice(-3).map((p) => p.physical), ['referenced', 'in-context', 'in-context'])
      const page = quiet.pages(q.session).find((p) => p.file === 'src/z.js'); assert.equal(page.physical, 'referenced')
      q.push({ say: 'after boundary' }); await q.turn('go on')
      q.push({ calls: [{ id: 'zq', name: 'recall', args: { page: page.id } }] }, { say: 'got it' }); const m = q.requests.length; await q.turn('show z.js')
      assert.ok(q.requests.slice(m).every((r, i) => isPrefix(q.requests[m + i - 1], r)), 'recall only appends')
      assert.ok(H.textOf(results(q.requests.at(-1)).find((x) => x.toolCallId === 'zq')).endsWith(body('z1')))
      assert.equal(quiet.pages(q.session).find((p) => p.id === page.id).physical, 'referenced', 'the placeholder stays; the content returned as a new result')
      await q.close()
    }
    const other = await s.world.createAgent('ct-other')
    s.push({ calls: [{ id: 'q2', name: 'recall', args: { page: target.id } }] }, { say: 'none' }); await other.turn('recall the other page')
    const refused = H.textOf(results(s.requests.at(-1))[0]); assert.match(refused, /No page .* in this session/); assert.ok(!refused.includes('value_r1'))
    pass('recall returns the exact original by appending it; a page id of another session returns nothing of it')

    // ── superseded content is history: labelled on recall, never brought back automatically ──
    s.push({ calls: [edit('e1', 'src/one.js')] }, { calls: [{ id: 'q3', name: 'recall', args: { page: target.id } }] }, { say: 'ok' }); await s.turn('edit one.js')
    assert.match(H.textOf(results(s.requests.at(-1)).find((m) => m.toolCallId === 'q3')), /SUPERSEDED/)
    assert.deepEqual([c.pages(s.session).find((p) => p.id === target.id).freshness, c.pages(s.session).find((p) => p.id === target.id).tier], ['superseded', 'ARCHIVE'])
    await s.close()
    pass('after an edit the old page is archived and recall says it is superseded')
  }

  // ── B: recovery from tool operations; never superseded content ──
  for (const edited of [false, true]) {
    const c = make({ policy: 'recency', toolRecovery: true })
    const steps = [{ calls: [read('r1', 'src/one.js')] }, ...(edited ? [{ calls: [edit('e1', 'src/one.js')] }] : []), ...filler(0, 8), { calls: [bash('b9', 'node test/run.js')] }, { say: 'looking' }]
    const s = await scenario({ continuum: c, steps, results: { b9: { text: 'TypeError at src/one.js:14\n[exit code: 1]' }, e1: { text: 'edited src/one.js' } } })
    await s.turn('make the tests pass')
    const last = s.requests.at(-1); const recovered = last.filter((m) => m.source && m.source.kind === 'plugin' && H.textOf(m).startsWith(C.EVIDENCE_MARK))
    if (edited) assert.equal(recovered.length, 0, 'a superseded read must not come back')
    else {
      assert.equal(recovered.length, 1, JSON.stringify(c.stats())); assert.ok(H.textOf(recovered[0]).endsWith('\n' + body('r1'))); assert.match(H.textOf(recovered[0]), /named by a failed command/)
      const at = s.requests.findIndex((r) => r.some((m) => H.textOf(m).startsWith(C.EVIDENCE_MARK)))
      const appendedOnly = isPrefix(s.requests[at - 1], s.requests[at])
      assert.ok(appendedOnly || c.stats().boundaries > 1, 'recovery appends')
    }
    await s.close()
  }
  pass('a failed command naming a file brings back that file\'s exact current evidence, appended; evidence superseded by an edit stays out')

  // ── shell viewers count as reads of the files they show; a scripted write makes them unverified ──
  for (const rewritten of [false, true]) {
    const c = make({ policy: 'recency', toolRecovery: true })
    const steps = [{ calls: [bash('v1', "sed -n '1,200p' src/one.js")] }, ...(rewritten ? [{ calls: [bash('w1', "python3 - <<'E'\nopen('src/one.js','w').write('x')\nE")] }] : []), ...filler(0, 8), { calls: [bash('b9', 'node test/run.js')] }, { say: 'looking' }]
    const s = await scenario({ continuum: c, steps, results: { b9: { text: 'TypeError at src/one.js:14\n[exit code: 1]' }, w1: { text: 'ok' } } })
    await s.turn('make the tests pass')
    assert.equal(c.stats().recovered, rewritten ? 0 : 1, JSON.stringify(c.stats()))
    await s.close()
  }
  pass('output of a viewing command is recovered like a read, and not after a script may have rewritten the file')

  // ── C: the controller names what matters ──
  {
    const c = make({ policy: 'recency', controllerRecovery: true })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('r1', 'src/auth.js')] }, ...filler(0, 8), { say: 'waiting' }] })
    await s.turn('review the project')
    assert.equal(c.pages(s.session).find((p) => p.file === 'src/auth.js').physical, 'referenced')
    c.guide(s.session, { source: 'verification finding', text: 'The reviewer found a missing check in auth.js.' })
    assert.throws(() => c.guide(s.session, { source: 'a web page', text: 'auth.js' }), /unknown authoritative source/)
    s.push({ say: 'fixing' }); const n = s.requests.length; await s.turn('continue')
    assert.ok(s.requests[n].some((m) => H.textOf(m).startsWith(C.EVIDENCE_MARK) && H.textOf(m).includes('named by the verification finding') && H.textOf(m).endsWith(body('r1'))))
    assert.equal(c.stats().recovered, 1)
    await s.close()
    pass('a verification finding that names a file brings its evidence back before the next request; only listed authoritative sources count')
  }

  // ── a file that changed on disk is not recovered ──
  {
    let disk = 'v1'
    const c = make({ policy: 'recency', controllerRecovery: true, fileDigest: () => disk })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('r1', 'src/auth.js')] }, ...filler(0, 8), { say: 'waiting' }] })
    await s.turn('review'); disk = 'v2'; c.guide(s.session, { source: 'orchestrator guidance', files: ['src/auth.js'] })
    s.push({ say: 'ok' }); await s.turn('continue'); assert.equal(c.stats().recovered, 0)
    await s.close()
    pass('with a workspace digest hook, evidence of a file changed outside the session is not brought back')
  }

  // ── restart: everything is derived again from the log ──
  {
    const c = make({ policy: 'tiered' })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('r1', 'src/one.js')] }, ...filler(0, 8), { say: 'done' }] })
    await s.turn('read things')
    const before = c.pages(s.session); const events = JSON.parse(JSON.stringify(s.session.snapshotEvents()))
    const ctx = await H.coreContext(); const restored = ctx.sessions.create(H.sessionPkg.SessionId('ct-restored'), { seed: events, meta: { cwd: s.session.header.cwd } })
    const fresh = make({ policy: 'tiered' })
    assert.deepEqual(fresh.pages(restored), before)
    const gone = before.find((p) => p.physical === 'referenced')
    assert.equal(fresh.recall(restored, gone.id), c.recall(s.session, gone.id))
    await ctx.fiber.dispose(); await s.close()
    pass('after a restart a new instance derives the same pages, states and tiers from the session log and recalls the same bytes')
  }

  // ── the gate ──
  {
    const run = async (gate) => { const c = make({ gate: { ...GATE, ...gate } }); const s = await scenario({ continuum: c, steps: [...filler(0, 10), { say: 'done' }] }); await s.turn('go'); const out = c.stats(); await s.close(); return out }
    const cheapCache = await run({ cacheRatio: 0.02, horizonRequests: 1 })
    assert.equal(cheapCache.boundaries, 0); assert.ok(cheapCache.declinedByCost > 0)
    assert.ok((await run({ cacheRatio: 0.5, horizonRequests: 40 })).boundaries > 0)
    assert.equal((await run({ cacheRatio: null, pressureTokens: 10 ** 7 })).boundaries, 0, 'unknown price: no rewriting below pressure')
    assert.ok((await run({ cacheRatio: null, pressureTokens: 6000 })).boundaries > 0)
    pass('with a known cache price a batch that cannot repay its rewrite is declined; with an unknown price only context pressure moves anything')
  }

  // ── partial batches leave the rest for the policy's order to decide ──
  {
    const run = async (partial) => { const c = make({ policy: 'recency', gate: { ...GATE, targetTokens: 0, minBatchTokens: 2000, partial } }); const s = await scenario({ continuum: c, steps: [...filler(0, 10), { say: 'done' }] }); await s.turn('go'); const out = { ...c.stats(), first: c.pages(s.session).map((p) => p.physical) }; await s.close(); return out }
    const all = await run(false); const part = await run(true)
    assert.ok(part.boundaries > 0 && part.pagesDemoted / part.boundaries < all.pagesDemoted / all.boundaries)
    assert.equal(part.first[0], 'referenced', 'recency still takes the oldest first')
    pass('in partial mode a boundary moves about one batch and keeps the rest, oldest first under recency')
  }

  // ── checkpoint ──
  {
    const c = make({ policy: 'tiered', checkpoint: true })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('r1', 'src/one.js')] }, { calls: [edit('e1', 'src/two.js')] }, ...filler(0, 10), { say: 'done' }], results: { e1: { text: 'edited' } } })
    c.setFacts(s.session, ['Controller state: executing, attempt 1'])
    await s.turn('GOAL-TEXT')
    assert.equal(c.stats().checkpoints, c.stats().boundaries); assert.ok(c.stats().checkpoints >= 1)
    const text = s.requests.at(-1).map(H.textOf).filter((t) => t.startsWith(C.CHECKPOINT_MARK)).at(-1)
    assert.match(text, /Controller state: executing, attempt 1/); assert.match(text, /src\/two\.js \(1 change\)/); assert.match(text, /- p\d+ read src\/one\.js/); assert.ok(!text.includes('GOAL-TEXT'), 'the instruction is not restated as a summary')
    await s.close()
    pass('each boundary appends one checkpoint made from recorded operations: controller facts, changed files and what left context')
  }

  // ── DSH's own compaction: what it removes stays recoverable, exactly ──
  {
    const c = make({ policy: 'tiered', controllerRecovery: true, checkpoint: true, gate: { ...GATE, activationTokens: Number.MAX_SAFE_INTEGER } })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('r1', 'src/auth.js')] }, ...filler(0, 3), { say: 'read' }] })
    const { BasicCompactionEngine } = H.appRequire('@deepseek-ai/dsh-compaction-basic')
    class Fixed extends BasicCompactionEngine { async summarize() { return { summary: [{ type: 'text', text: 'SUMMARY' }], provider: 'none', model: 'none' } } }
    const engine = new Fixed(s.world.ctx, { auto: false })
    await s.turn('read')
    for (let i = 0; i < 3; i += 1) { s.push({ say: 'y'.repeat(2000) }); await s.turn('padding ' + 'x'.repeat(2000)) }
    assert.ok(await engine.compactNow(s.agent, new AbortController().signal))
    const page = c.pages(s.session).find((p) => p.file === 'src/auth.js'); assert.equal(page.physical, 'referenced')
    assert.ok(c.recall(s.session, page.id).endsWith('\n' + body('r1')))
    c.guide(s.session, { source: 'verification finding', files: ['src/auth.js'] })
    s.push({ say: 'ok' }); await s.turn('continue')
    const sent = s.requests.at(-1).map(H.textOf)
    assert.ok(sent.some((t) => t.startsWith(C.EVIDENCE_MARK) && t.endsWith('\n' + body('r1'))), 'evidence removed by compaction comes back exactly')
    assert.ok(sent.some((t) => t.startsWith(C.CHECKPOINT_MARK)), 'a native compaction is followed by a checkpoint')
    assert.deepEqual([c.stats().boundaries, c.stats().checkpoints], [0, 1])
    await s.close()
    pass('after DSH native compaction removes a result, it is still recalled and recovered exactly, with a checkpoint naming what left')
  }

  // ── a fault in the prototype leaves DSH unchanged ──
  {
    const c = make({ policy: 'tiered', fileDigest: () => { throw new Error('boom') } })
    const s = await scenario({ continuum: c, steps: [{ calls: [read('r1', 'src/one.js')] }, ...filler(0, 8), { say: 'done' }] })
    await s.turn('go'); assert.ok(c.stats().errors > 0); assert.equal(c.stats().boundaries, 0); assert.ok(results(s.requests.at(-1)).every((m) => !H.textOf(m).startsWith(C.STUB_MARK)))
    await s.close()
    pass('an internal error changes nothing: the run continues as plain DSH')
  }

  console.log('Continuum prototype: ' + passed + ' groups passed.')
}
main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

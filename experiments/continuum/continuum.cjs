'use strict'
/**
 * Nexus Continuum, EXPERIMENTAL offline prototype: the wiring into pinned DSH 0.2.2. NOT product code, not loaded by Nova or any preset.
 * It uses only supported operations: a tool-result surface replacement, messages added in `agent/pre-step`, and an ordinary tool.
 * It stores nothing: after a restart the index is derived again from the session log.
 */
const C = require('./core.cjs')

const FLAG = 'NEXUS_EXPERIMENTAL_CONTINUUM'

/**
 * @param {object} options
 * @param {true}   options.experimental must be true, AND the environment variable NEXUS_EXPERIMENTAL_CONTINUUM must be '1'
 * @param {'recency'|'tiered'|'tiered-merged'|'hot-only'|'archive-first'} [options.policy]
 * @param {object} [options.gate] when a batch leaves context:
 *   { activationTokens, targetTokens, minBatchTokens }  below activation nothing happens at all
 *   { partial: true }                                   move only minBatchTokens at a time, once twice that could leave
 *   { cacheRatio, horizonRequests }                     with a KNOWN cached-input price ratio, a batch must also repay its cache rewrite
 *   { cacheRatio: null, pressureTokens }                unknown price: only context pressure moves anything (no speculative rewriting)
 * @param {boolean} [options.toolRecovery] B   @param {boolean} [options.controllerRecovery] C   @param {boolean} [options.checkpoint]
 */
function createContinuum(options = {}) {
  const env = options.env || process.env
  if (options.experimental !== true || env[FLAG] !== '1') throw Object.assign(new Error('Nexus Continuum is experimental and disabled: pass experimental: true and set ' + FLAG + '=1'), { code: 'CONTINUUM_DISABLED' })
  const config = { ...C.DEFAULTS, ...(options.config || {}) }
  const gate = { activationTokens: 50000, targetTokens: 30000, minBatchTokens: 10000, maxRecoveryTokensPerStep: 6000, ...(options.gate || {}) }
  // 'hot-only' (protected or eligible, oldest first) is the default: in the replays no further tier distinction changed the results
  const policy = options.policy || 'hot-only'
  if (!Object.hasOwn(C.POLICIES, policy)) throw new Error('unknown policy ' + policy)
  const sessions = new WeakMap()
  const stats = { boundaries: 0, pagesDemoted: 0, tokensDemoted: 0, recalls: 0, recallRefusals: 0, recovered: 0, recoveredTokens: 0, checkpoints: 0, checkpointTokens: 0, declinedByCost: 0, errors: 0 }
  const log = options.log || (() => {})

  function stateOf(session) {
    let state = sessions.get(session)
    if (!state) { state = { index: C.createIndex(), sizes: new Map(), pinned: new Set(), guidance: [], facts: [], read: 0, restored: false }; sessions.set(session, state) }
    return state
  }
  /** Fold in what the session recorded since last time. The first call reads the whole log, which is how a restart rebuilds everything. */
  function sync(session) {
    const state = stateOf(session)
    const events = session.snapshotEvents()
    C.ingest(state.index, events.slice(state.read), options)
    state.read = events.length
    if (!state.restored) { state.restored = true; if (options.restart !== false && events.length) state.index.fresh = { pages: [], calls: [], guidance: [] } }
    return state
  }
  const messageOf = (session, seq) => { const event = session.eventAt(seq); return event ? session.deriveEventMessage(event) : null }
  function sizeOf(state, session, seq) {
    let n = state.sizes.get(seq)
    if (n === undefined) { const m = messageOf(session, seq); n = m ? C.tokensOf(C.textOf(m.content).length) : 0; state.sizes.set(seq, n) }
    return n
  }
  const surfaceSet = (session) => new Set(session.surface.nodes)
  const surfaceTokens = (state, session) => session.surface.nodes.reduce((n, seq) => n + sizeOf(state, session, seq), 0)
  /** A page is out of context only when its exact content is nowhere in it: not itself, a recovered copy, a recall reply or an identical later result. */
  function referencedIn(state, surface) {
    const back = new Set(); const digests = new Set()
    for (const c of state.index.copies.values()) if (c.present && surface.has(c.node)) back.add(c.of)
    for (const p of state.index.pages.values()) {
      if (!surface.has(p.seq)) continue
      digests.add(p.digest)
      if (p.refersTo) { const target = C.pageById(state.index, p.refersTo); if (target) back.add(target.seq) }
    }
    return (page) => !surface.has(page.seq) && !back.has(page.seq) && !digests.has(page.digest)
  }

  function replaceNode(session, victim, text) {
    const event = session.eventAt(victim.node)
    const intent = { surfaceOp: { op: 'replace', startSeq: victim.node, endSeq: victim.node }, sourceEventSeqs: [victim.node] }
    if (event.type === 'tool/result') session.append('tool/result', { ...event.data, message: { ...messageOf(session, victim.node), content: [{ type: 'text', text }] } }, intent)
    else session.append('user/message', { ...event.data, content: [{ type: 'text', text }] }, intent)
  }

  /** One batched boundary: choose, check that it is worth rewriting, replace. Returns what was moved. */
  function demote(session, { force = false } = {}) {
    const state = sync(session)
    const total = surfaceTokens(state, session)
    const unknownPrice = gate.cacheRatio === null
    const activation = unknownPrice && gate.pressureTokens ? gate.pressureTokens : gate.activationTokens
    if (!force && total < activation) return null
    const surface = surfaceSet(session)
    const choose = (need) => C.selectVictims(state.index, (seq) => surface.has(seq), need, policy, config, state.pinned)
    // partial batches: wait until twice a batch could leave, then move one batch, so that the ORDER of the policy decides which half stays
    if (gate.partial && choose(Infinity).freed < 2 * gate.minBatchTokens) return null
    const { victims, freed } = choose(gate.partial ? gate.minBatchTokens : total - gate.targetTokens)
    if (!victims.length || (!force && freed < gate.minBatchTokens)) return null
    if (!force && typeof gate.cacheRatio === 'number') {
      // everything after the first replaced node loses its cache once; every later request is smaller by what left
      const first = Math.min(...victims.map((v) => session.surface.nodes.indexOf(v.node)))
      const suffix = session.surface.nodes.slice(first).reduce((n, seq) => n + sizeOf(state, session, seq), 0) - freed
      if (gate.cacheRatio * freed * (gate.horizonRequests || 20) < (1 - gate.cacheRatio) * suffix) { stats.declinedByCost += 1; return null }
    }
    for (const victim of victims) {
      const original = C.textOf(messageOf(session, victim.page.seq).content)
      replaceNode(session, victim, victim.type === 'page' ? C.stubFor(state.index, victim.page, original) : C.STUB_MARK + victim.page.id + '] recovered copy moved out of context again\nExact original: recall {"page":"' + victim.page.id + '"}')
    }
    sync(session)
    stats.boundaries += 1; stats.pagesDemoted += victims.length; stats.tokensDemoted += freed
    log({ event: 'continuum-demoted', policy, pages: victims.length, tokens: freed, tiers: victims.reduce((t, v) => ({ ...t, [v.tier]: (t[v.tier] || 0) + 1 }), {}) })
    return { victims, freed }
  }

  const evidence = (state, session, page, reason) => C.EVIDENCE_MARK + page.id + '] ' + reason + '. Exact earlier output of ' + page.tool + ' ' + (page.file || page.files[0] || '') + '; unchanged as far as this session recorded.\n' + C.textOf(messageOf(session, page.seq).content)

  /** Messages to add before the next request: recovered evidence, and a checkpoint when a boundary just happened. All appended, never rewritten. */
  function prepare(session, createUserMessage) {
    const state = sync(session)
    for (const g of state.guidance.splice(0)) state.index.fresh.guidance.push(g)
    const surface = surfaceSet(session)
    const referenced = referencedIn(state, surface)
    // candidates come from what happened BEFORE this boundary, so a page that is leaving now is not brought straight back
    const candidates = C.recoveryCandidates(state.index, referenced, { toolOperations: options.toolRecovery === true, controller: options.controllerRecovery === true }, options)
    const compacted = state.index.fresh.compacted === true
    state.index.fresh = { pages: [], calls: [], guidance: [] }
    const boundary = demote(session)
    const out = []
    let room = gate.maxRecoveryTokensPerStep
    for (const c of candidates) {
      if (c.page.tokens > room) continue
      const text = evidence(state, session, c.page, 'Recovered because it was ' + c.reason)
      out.push(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', name: 'continuum' } }))
      room -= c.page.tokens; stats.recovered += 1; stats.recoveredTokens += C.tokensOf(text.length)
      log({ event: 'continuum-recovered', page: c.page.id, reason: c.reason })
    }
    if ((boundary || compacted) && options.checkpoint) {
      const current = surfaceSet(session)
      const text = C.checkpointText(state.index, referencedIn(state, current), state.facts)
      // an earlier checkpoint is replaced at this boundary only when the rewrite already reaches back that far
      const first = boundary ? Math.min(...boundary.victims.map((v) => v.node)) : Infinity
      for (const node of [...state.index.checkpoints]) if (current.has(node) && node > first) replaceNode(session, { node }, C.CHECKPOINT_MARK + ' superseded by a later checkpoint')
      out.push(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', name: 'continuum' } }))
      stats.checkpoints += 1; stats.checkpointTokens += C.tokensOf(text.length)
    }
    return out
  }

  /** A: the model asks. Only pages of the asking session exist for it; the original is returned byte for byte, with what is known about it now. */
  function recall(session, id) {
    const state = sync(session)
    const page = C.pageById(state.index, id)
    if (!page) { stats.recallRefusals += 1; return 'No page ' + String(id).slice(0, 20) + ' in this session. Pages of other sessions are not available.' }
    const original = C.textOf(messageOf(session, page.seq).content)
    if (C.sha(original) !== page.digest) { stats.recallRefusals += 1; return 'Page ' + page.id + ' does not match its recorded digest; it is not returned.' }
    stats.recalls += 1
    const state_ = C.freshness(state.index, page, options)
    return '[continuum ' + page.id + ' exact original' + (state_ === 'current' ? '' : state_ === 'superseded' ? ' · SUPERSEDED: this is history; the file or result has changed since' : ' · UNVERIFIED: a later command may have changed what it describes') + ']\n' + original
  }

  function attach(ctx, { defineTool, createUserMessage, appliesTo = () => true }) {
    const disposers = []
    disposers.push(ctx.tools.register(defineTool({
      name: 'recall', description: 'Return the exact original of an earlier tool result of this session that was moved out of context. Use the page id shown in its placeholder.',
      parameters: { page: { type: 'string', required: true, description: 'page id such as p42' } },
      output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] },
      execute: async (args, exec) => (exec && exec.agent && appliesTo(exec.agent.session) ? recall(exec.agent.session, args.page) : 'recall is not available in this session'),
    })))
    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      // after the others, so that a native compaction of this step has already happened; nothing is changed for a rejected step
      const decision = await next()
      const session = payload && payload.agent && payload.agent.session
      if (!decision || decision.kind !== 'enter' || !session || !appliesTo(session)) return decision
      let added = []
      // a failure here must leave the run exactly as plain DSH would have it
      try { added = prepare(session, createUserMessage) } catch (error) { stats.errors += 1; log({ event: 'continuum-failed', error: String(error && error.message).slice(0, 200) }) }
      return added.length ? { ...decision, messages: [...decision.messages, ...added] } : decision
    }, { prepend: true }))
    return () => { for (const d of disposers) { try { if (typeof d === 'function') d() } catch { /* already disposed */ } } }
  }

  /** C: the Controller names what the next step is about (an orchestrator's guidance or a verification finding). Same session only. */
  function guide(session, { source, text = '', files }) {
    if (!['orchestrator guidance', 'verification finding', 'assignment'].includes(source)) throw new Error('unknown authoritative source ' + source)
    stateOf(session).guidance.push({ source, text, files })
  }
  const pin = (session, file) => { stateOf(session).pinned.add(file) }
  const setFacts = (session, lines) => { stateOf(session).facts = lines.slice(0, 12) }
  /** Read-only view for tests and reports: every page with its physical state and its logical tier. */
  function pages(session) {
    const state = sync(session); const surface = surfaceSet(session)
    return [...state.index.pages.values()].map((p) => ({ id: p.id, seq: p.seq, callId: p.callId, tool: p.tool, file: p.file, tokens: p.tokens, digest: p.digest, physical: surface.has(p.seq) ? 'in-context' : 'referenced', tier: C.tierOf(state.index, p, config, state.pinned), freshness: C.freshness(state.index, p, options) }))
  }
  return Object.freeze({ attach, demote, prepare, recall, guide, pin, setFacts, pages, stats: () => ({ ...stats }) })
}

module.exports = { createContinuum, FLAG }

'use strict'

/**
 * R1 + R2 — the Controller classifies each submission (standalone / feature / subsequent), a feature spans submissions of the same authorized
 * conversation and workspace, and the EXISTING adaptive Sentry policy alone chooses every profile. Real Controller (Nova Foundation, router,
 * N01–N04, the corrected reviewer, feature verifier, ledger, repair controller, lifecycle) with the deterministic doubles (model, `sentry`).
 *
 * Scenarios (validation list): 1 small standalone → deterministic-only; 2 risky standalone → risk-escalated; 3 new feature → full-fast;
 * 4 subsequent → targeted-fast on the SAME Sentry project; 5 unsafe targeted scope → full fallback; 7 finding → repair → revision-bound retest;
 * 8 authoritative completion → full-full on the final revision; 9 unrelated submission → its own unit; 10 restart across submissions of an open
 * feature. (6, the N03 repair, is NexusNovaN03Repair.)
 */
const assert = require('node:assert/strict')
const F = require('./lib/NovaUiFixtures.cjs')
const H = require('./lib/NovaControllerHarness.cjs')
const Classification = require('../config/nexus/nova-work-classification.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const OWNER = localOwnerPrincipal('gui')
const CONV = 'session-conv-1'
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
const runsOf = (c) => Object.values(c.fake.state().projects).flatMap((p) => Object.values(p.runs))
const plansOf = (c, fid) => Object.values(c.shadow.view(fid).attempts).sort((a, b) => a.planSeq - b.planSeq)
const profilesOf = (c, fid) => plansOf(c, fid).map((a) => a.positionKind + '/' + a.profile)
const MARK = ' // BUG:high:strong:null-deref'

/** The deterministic worker: what each request writes (the repair task rewrites the marked file without the marker). */
function worker(c) {
  c.mode.simple = (r) => {
    const t = r.text
    if (process.env.WU_DEBUG) console.log('WORKER', JSON.stringify(t.slice(0, 120)))
    if (/NEXUS REPAIR TASK/.test(t)) return [{ tools: [{ write: ['div.js', 'exports.div = (a, b) => a / b\n'] }] }]
    const w = []
    if (/add\(2, 3\)/.test(t)) w.push(['add.js', H.GOOD])
    if (/auth\.js/.test(t)) w.push(['auth.js', 'exports.check = (token) => typeof token === \'string\' && token.length > 0\n'])
    if (/mul\.js/.test(t)) w.push(['mul.js', 'exports.mul = (a, b) => a * b\n'], ['README.md', 'A tiny library.\n\nmul(a, b) multiplies.\n'])
    if (/util\.js/.test(t)) w.push(['util.js', 'exports.formatNumber = (n) => String(n)\n'])
    if (/sub\.js/.test(t)) w.push(['sub.js', 'exports.sub = (x, y) => x - y\n'])
    if (/package\.json/.test(t)) w.push(['package.json', '{ "name": "tiny", "scripts": { "test": "node add.test.js" } }\n'])
    if (/div\.js/.test(t)) w.push(['div.js', 'exports.div = (a, b) => a / b' + MARK + '\n'])
    if (/pow\.js/.test(t)) w.push(['pow.js', 'exports.pow = (a, b) => a ** b\n'])
    return [{ tools: w.map((x) => ({ write: x })) }]
  }
}
async function submit(c, key, prompt, extra) {
  const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: key, workspace: c.workspace, prompt, conversationId: CONV, ...(extra || {}) }))
  await c.lifecycle.idle()
  return { s, st: must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId })) }
}
const mineOf = (st, taskId) => st.submissions.find((x) => x.taskId === taskId)

async function main() {
  // ── one conversation, end to end ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    worker(c)
    // 1. a small, bounded, low-risk change → standalone → deterministic-only (no Sentry call at all)
    const s1 = await submit(c, 's1', 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.')
    assert.equal(s1.s.kind, 'standalone'); assert.equal(s1.st.kind, 'standalone'); assert.equal(s1.st.featurePhase, 'none')
    assert.equal(s1.st.phase, 'accepted', JSON.stringify(s1.st.reason)); assert.equal(mineOf(s1.st, s1.s.taskId).taskPhase, 'accepted')
    assert.deepEqual(profilesOf(c, s1.s.featureId), ['standalone/deterministic-only'])
    assert.equal(runsOf(c).length, 0, 'deterministic-only: Sentry is never called')
    assert.equal(Object.keys(c.fake.state().projects).length, 0, 'not even a Sentry project for a deterministic-only task')
    pass('1. small standalone task: classified standalone by the Controller; the policy (sole authority) chose deterministic-only; no Sentry call, no Sentry project; task accepted, no feature phase')

    // 2. a risky standalone task → the policy's risk escalation (a standalone classification never bypasses it)
    const s2 = await submit(c, 's2', 'Make the token check in auth.js reject an empty token.')
    assert.equal(s2.s.kind, 'standalone')
    const p2 = plansOf(c, s2.s.featureId)
    assert.deepEqual(profilesOf(c, s2.s.featureId), ['standalone/full-fast'])
    assert.ok(p2[0].plan.risk.markers.includes('security'), JSON.stringify(p2[0].plan.risk))
    assert.equal(s2.st.phase, 'accepted', JSON.stringify(s2.st.reason)); assert.equal(runsOf(c).length, 1)
    pass('2. risky standalone task: the policy escalated it to Full Fast on the security marker (standalone never bypasses risk escalation); accepted without a feature QA')

    // 3. a new feature (an open-ended plan) → Full Fast; the task is accepted, the feature stays OPEN
    const s3 = await submit(c, 's3', 'We are going to build a small math library over several requests in this conversation. First request: create mul.js exporting mul(a, b) and add a short section about it to README.md.')
    const fid = s3.s.featureId
    assert.equal(s3.s.kind, 'feature'); assert.equal(s3.st.plan.openEnded, true)
    assert.deepEqual(profilesOf(c, fid), ['feature-first/full-fast'])
    assert.equal(s3.st.phase, 'task-accepted', JSON.stringify(s3.st)); assert.equal(s3.st.featurePhase, 'open'); assert.equal(mineOf(s3.st, s3.s.taskId).phase, 'task-accepted')
    const project = c.shadow.view(fid).projectId; assert.ok(project)
    pass('3. new feature (open-ended plan): Full Fast; task completion (accepted) and feature completion (open) are distinct states')

    // 9. an UNRELATED request in the same conversation does not join the open feature
    const s9 = await submit(c, 's9', 'Rename the helper in util.js to formatNumber.')
    assert.notEqual(s9.s.featureId, fid); assert.equal(s9.s.kind, 'standalone')
    assert.equal(must(await c.api.novaLifecycleStatus(OWNER, { featureId: fid })).submissions.length, 1, 'the open feature is untouched')
    assert.equal(s9.st.classification.reasons.includes('open-feature-in-conversation-but-no-evidence-of-relation'), true)
    pass('9. unrelated submission in the same conversation: its own unit (no evidence of relation), the open feature unchanged')

    // 4. a related request joins the open feature → Targeted Fast against the accepted baseline, SAME Sentry project
    const s4 = await submit(c, 's4', 'Next: create sub.js exporting sub(a, b).')
    assert.equal(s4.s.featureId, fid); assert.equal(s4.s.kind, 'subsequent')
    const p4 = plansOf(c, fid).filter((a) => a.taskId === s4.s.taskId)
    assert.deepEqual(p4.map((a) => a.positionKind + '/' + a.profile), ['feature-subsequent/targeted-fast'])
    assert.ok(p4[0].plan.scope.changed.added.includes('sub.js'), JSON.stringify(p4[0].plan.scope.changed))
    assert.equal(c.shadow.view(fid).projectId, project, 'stable Sentry project identity')
    assert.equal(s4.st.phase, 'task-accepted'); assert.equal(s4.st.featurePhase, 'open')
    pass('4. subsequent task: joined the open feature (continuation), Targeted Fast on the changed paths against the accepted baseline, the same Sentry project')

    // 5. unsafe targeted scope (build configuration) → the existing Full fallback
    const s5 = await submit(c, 's5', 'Next: add a test script to package.json.')
    const p5 = plansOf(c, fid).filter((a) => a.taskId === s5.s.taskId)
    assert.deepEqual(p5.map((a) => a.positionKind + '/' + a.profile), ['feature-subsequent/full-fast'])
    assert.ok(p5[0].plan.scope.unsafe.length >= 1, JSON.stringify(p5[0].plan.scope))
    pass('5. unsafe targeted scope (' + p5[0].plan.scope.unsafe.join(',') + '): the existing Full fallback for a subsequent task')

    // 7. a Sentry finding in a subsequent task → bounded repair → revision-bound retest → resolved; the feature stays open
    const s7 = await submit(c, 's7', 'Next: create div.js exporting div(a, b).')
    const v7 = c.shadow.view(fid)
    assert.equal(v7.repair.cycles.length, 1, JSON.stringify(s7.st.reason)); const cyc = v7.repair.cycles[0]
    const rt = v7.retests[v7.retestOrder[0]]
    const repaired = Object.values(v7.attempts).find((a) => a.taskId === cyc.taskId)
    assert.equal(rt.revisionId, repaired.revisionId, 'the retest is bound to the repaired revision')
    assert.equal(Object.values(v7.findings)[0].state, 'resolved-by-retest')
    assert.equal(v7.projectId, project)
    assert.equal(s7.st.featurePhase, 'open')
    pass('7. Sentry finding in a subsequent task: bounded repair task, fresh verification, retest bound to the repaired revision, finding resolved; same project; feature still open')

    // 8. explicit finalization → authoritative completion → Full Full on the final (existing) revision → Controller acceptance
    const revisionsBefore = Object.keys(c.fake.state().projects[project].revisions || {}).length
    const s8 = await submit(c, 's8', 'Finalize the feature.')
    assert.equal(s8.s.featureId, fid); assert.equal(s8.s.finalizeOnly, true)
    assert.equal(s8.st.phase, 'accepted', JSON.stringify(s8.st.reason)); assert.equal(s8.st.featurePhase, 'accepted')
    const final = plansOf(c, fid).filter((a) => a.positionKind === 'feature-final')
    assert.equal(final.length, 1); assert.equal(final[0].profile, 'full-full')
    assert.equal(final[0].revisionId, c.shadow.view(fid).currentRevisionId)
    assert.equal(Object.keys(c.fake.state().projects[project].revisions || {}).length, revisionsBefore, 'the final QA reused the existing final revision')
    const lc = c.lifecycle.readLog(fid).records.find((r) => r.type === 'feature_completion_decided'); assert.equal(lc.reason, 'plan-verified')
    assert.deepEqual(s8.st.submissions.map((x) => x.phase), ['accepted', 'accepted', 'accepted', 'accepted', 'accepted'])
    pass('8. explicit finalization: the Controller completed the feature (every task accepted), Full Full on the existing final revision, feature accepted')

    // a completed feature is never silently reopened by a later request
    const s10 = await submit(c, 's10', 'Next: create pow.js exporting pow(a, b).')
    assert.notEqual(s10.s.featureId, fid, 'no open feature to join: a new unit')
    assert.equal(c.shadow.view(fid).featureAccepted !== null, true)
    pass('a completed feature is not reopened by a later request of the same conversation')
    await c.core.dispose()
  }

  // ── a risky standalone task with an actionable Sentry finding: repaired and retested inside its own unit; nothing else can enter the unit ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    const auth = (m) => ({ tools: [{ write: ['auth.js', 'exports.check = (t) => Boolean(t)' + m + '\n'] }, { write: ['add.js', H.GOOD] }] })
    c.mode.simple = (r) => [auth(/NEXUS REPAIR TASK/.test(r.text) ? '' : MARK)]
    const s = await submit(c, 'sa-find', 'Make the token check in auth.js reject an empty token.')
    assert.equal(s.s.kind, 'standalone'); assert.equal(s.st.phase, 'accepted', JSON.stringify(s.st.reason)); assert.equal(s.st.featurePhase, 'none')
    const v = c.shadow.view(s.s.featureId); assert.equal(v.repair.cycles.length, 1); assert.equal(v.tasks.length, 2, 'its task and its own repair task')
    const f = Object.values(v.findings); assert.equal(f.length, 1); assert.equal(f[0].state, 'resolved-by-retest')
    assert.equal(v.retests[v.retestOrder[0]].revisionId, Object.values(v.attempts).find((a) => a.taskId === v.repair.cycles[0].taskId).revisionId, 'retest bound to the repaired revision')
    assert.deepEqual(profilesOf(c, s.s.featureId), ['standalone/full-fast', 'standalone/full-fast'])
    const extra = c.shadow.registerTask(s.s.featureId, 'task_' + 'a'.repeat(32)); assert.equal(extra.ok, false); assert.equal(extra.code, 'STANDALONE_FEATURE')
    await c.core.dispose()
    pass('risky standalone task with an actionable finding: one bounded repair cycle in its own unit, retest bound to the repaired revision, accepted; any other task is refused')
  }

  // ── a standalone task with an uncertain finding: never accepted by itself, never a dead end (the existing authenticated operator gate) ──
  {
    let early = 0; let seen = 0; let c = null
    const scratch = F.scratchDir(); c = await F.boot(scratch, { noFeature: true, label: 'sg-a', beforeStep: (fid) => { seen += 1; const g = c.lifecycle.gate(fid); if (!g.ok || !g.data.pending) return; const all = c.shadow.view(fid).tasks; if (!all.every((t) => t.accepted && c.core.nova.parts().store.getTask({ kind: 'internal' }, t.taskId).state === 'complete')) early += 1 } })
    c.mode.simple = () => [{ tools: [{ write: ['auth.js', 'exports.check = (t) => Boolean(t) // BUG:high:speculative:null-deref\n'] }, { write: ['add.js', H.GOOD] }] }]
    const s = await submit(c, 'sg', 'Make the token check in auth.js reject an empty token.'); const fid = s.s.featureId
    assert.equal(s.s.kind, 'standalone'); assert.equal(s.st.phase, 'waiting-operator', JSON.stringify(s.st.reason)); assert.equal(mineOf(s.st, s.s.taskId).phase, 'waiting-operator')
    assert.ok(seen > 2, 'the step hook really ran')
    assert.equal(early, 0, 'the gate is never published before the task is accepted and complete')
    assert.ok(!c.lifecycle.readLog(fid).records.some((r) => r.type === 'standalone_completed'), 'not completed while a finding is open')
    await c.core.dispose()
    const d = await F.boot(scratch, { noFeature: true, dirs: c.d, fakeDir: c.fakeDir, label: 'sg-b' }); d.lifecycle.recoverAll(); await d.lifecycle.idle()
    const g = d.lifecycle.gate(fid).data; assert.equal(g.pending, true, 'the gate survives a restart'); assert.equal(g.kind, 'findings'); assert.equal(g.findingKeys.length, 1)
    const decide = (key, decision, extra) => d.lifecycle.decide({ featureId: fid, gateId: d.lifecycle.gate(fid).data.gateId, idempotencyKey: key, actor: { operatorId: 'op_test', via: 'gui' }, decisions: [{ decision, findingKey: g.findingKeys[0], reason: 'checked against the source: the value can never be null here', ...extra }] })
    assert.equal(decide('keep', 'keep-open').ok, true); await d.lifecycle.idle()
    assert.equal(must(d.lifecycle.status(fid)).phase, 'waiting-operator', 'keep-open does not end the unit')
    const ack = decide('ack', 'acknowledge', { verdict: g.verdicts[0] }); assert.equal(ack.ok, true, JSON.stringify(ack)); assert.equal(ack.data.appliedAll, true); await d.lifecycle.idle()
    const st = must(await d.api.novaLifecycleStatus(OWNER, { featureId: fid })); assert.equal(st.phase, 'accepted', JSON.stringify(st.reason)); assert.equal(mineOf(st, s.s.taskId).phase, 'accepted'); assert.equal(st.featurePhase, 'none')
    assert.equal(d.lifecycle.gate(fid).data.pending, false, 'an ended unit has no gate')
    await d.core.dispose()
    pass('standalone task with an uncertain finding: waits at the existing operator gate (across a restart); keep-open does not end it; only an operator acknowledgement does')
  }

  // ── an autonomous feature: a complete plan delivered within one submission completes on its own (Full Fast, then Full Full) ──
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true }); worker(c)
    const s = await submit(c, 'auto', 'Implement the library pieces:\n- fix add.js so add(2, 3) returns 5\n- create mul.js exporting mul(a, b)')
    assert.equal(s.s.kind, 'feature'); assert.equal(s.st.plan.openEnded, false)
    assert.equal(s.st.phase, 'accepted', JSON.stringify(s.st.reason)); assert.deepEqual(profilesOf(c, s.s.featureId), ['feature-first/full-fast', 'feature-final/full-full'])
    const decided = c.lifecycle.readLog(s.s.featureId).records.find((r) => r.type === 'feature_completion_decided'); assert.equal(decided.reason, 'plan-verified'); assert.equal(decided.requested, false); assert.equal(decided.verified, decided.required); assert.deepEqual(s.st.completion.items.map((i) => i.state), ['verified', 'verified'])
    // an idle open-ended feature is completed after its TTL (never kept open indefinitely)
    await c.core.dispose()
    pass('autonomous completion: a feature whose plan is delivered within one submission completes on its own (Full Fast, then Full Full)')
  }
  {
    let skew = 0
    const c = await F.boot(F.scratchDir(), { noFeature: true, now: () => new Date(Date.now() + skew).toISOString(), lifecycleOptions: { featureIdleTtlMs: 60 * 60 * 1000, timers: false } }); worker(c)
    const s = await submit(c, 'idle', 'We are going to build a small math library over several requests in this conversation. First request: fix add.js so add(2, 3) returns 5, create mul.js exporting mul(a, b) and add a short section about it to README.md.')
    assert.equal(s.st.featurePhase, 'open')
    skew = 2 * 60 * 60 * 1000; c.lifecycle.recoverAll(); await c.lifecycle.idle()
    const st = must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.s.featureId }))
    assert.equal(st.featurePhase, 'open', 'time alone never completes a feature'); assert.equal(st.completion.dormant, true); assert.equal(st.completion.code, 'FEATURE_SCOPE_OPEN')
    assert.ok(!c.lifecycle.readLog(s.s.featureId).records.some((r) => r.type === 'feature_completion_decided')); assert.ok(!profilesOf(c, s.s.featureId).includes('feature-final/full-full'))
    const again = await submit(c, 'idle-2', 'Next: create sub.js exporting sub(a, b).'); assert.equal(again.s.featureId, s.s.featureId, 'a dormant feature is still joinable'); assert.equal(again.st.completion.dormant, false)
    const fin = await submit(c, 'idle-3', 'Finalize the feature.'); assert.equal(fin.st.featurePhase, 'accepted', JSON.stringify(fin.st.reason))
    await c.core.dispose()
    pass('an idle open-ended feature becomes dormant: it is never completed by time, stays joinable, and completes only through the gate when it is finalized')
  }

  // ── 10. restart recovery across submissions of an open feature ──
  {
    const scratch = F.scratchDir()
    const a = await F.boot(scratch, { noFeature: true, label: 'wu-a' }); worker(a)
    const s3 = await submit(a, 'r-s3', 'We are going to build a small math library over several requests in this conversation. First request: fix add.js so add(2, 3) returns 5, create mul.js exporting mul(a, b) and add a short section about it to README.md.')
    const fid = s3.s.featureId; const project = a.shadow.view(fid).projectId
    await a.core.dispose()
    const b = await F.boot(scratch, { noFeature: true, dirs: a.d, fakeDir: a.fakeDir, label: 'wu-b', maxSteps: 2 }); worker(b)
    const s4 = must(await b.api.novaLifecycleStart(OWNER, { idempotencyKey: 'r-s4', workspace: b.workspace, prompt: 'Next: create sub.js exporting sub(a, b).', conversationId: CONV }))
    await b.lifecycle.idle()
    assert.equal(s4.featureId, fid, 'joined after a restart: the open feature is found from durable records')
    const mid = must(await b.api.novaLifecycleStatus(OWNER, { featureId: fid }))
    assert.notEqual(mineOf(mid, s4.taskId).taskPhase, 'accepted', 'the driver was cut before the subsequent task finished')
    await b.core.dispose()
    const c2 = await F.boot(scratch, { noFeature: true, dirs: a.d, fakeDir: a.fakeDir, label: 'wu-c' }); worker(c2)
    assert.ok(c2.lifecycle.recoverAll().includes(fid)); await c2.lifecycle.idle()
    const st = must(await c2.api.novaLifecycleStatus(OWNER, { featureId: fid }))
    assert.equal(mineOf(st, s4.taskId).taskPhase, 'accepted', JSON.stringify(st.reason)); assert.equal(st.featurePhase, 'open')
    assert.deepEqual(profilesOf(c2, fid), ['feature-first/full-fast', 'feature-subsequent/targeted-fast'])
    assert.equal(c2.shadow.view(fid).projectId, project); assert.equal(st.submissions.length, 2)
    const again = must(await c2.api.novaLifecycleStart(OWNER, { idempotencyKey: 'r-s4', workspace: c2.workspace, prompt: 'Next: create sub.js exporting sub(a, b).', conversationId: CONV }))
    assert.equal(again.replayed, true); assert.equal(again.taskId, s4.taskId, 'a repeated submission is the same submission')
    const fin = await submit(c2, 'r-s8', 'Finalize the feature.')
    assert.equal(fin.st.featurePhase, 'accepted', JSON.stringify(fin.st.reason))
    await c2.core.dispose()
    pass('10. restart across submissions: a subsequent task cut mid-way resumes on a restarted Controller (no second task, Targeted Fast, same project), replays stay idempotent, finalization completes the feature')
  }

  // ── classification rules (pure) ──
  {
    const open = [{ featureId: 'ft_' + 'a'.repeat(24), conversationId: 'c1', workspace: '/w', open: true }]
    const k = (prompt, extra) => Classification.classify({ prompt, conversationId: 'c1', workspace: '/w', openFeatures: open, ...(extra || {}) })
    assert.equal(k('Next: add sub.js.').kind, 'subsequent')
    assert.equal(k('Add sub.js.').kind, 'standalone', 'sharing a conversation is not evidence of relation')
    assert.equal(k('Next, as an unrelated change: rename x in y.js.').kind, 'standalone', 'an explicit unrelated marker never joins')
    assert.equal(k('Next: add sub.js.', { conversationId: 'c2' }).kind, 'standalone', 'another conversation never joins')
    assert.equal(k('Next: add sub.js.', { workspace: '/other' }).kind, 'standalone', 'another workspace never joins')
    assert.equal(k('/standalone Next: add sub.js.').kind, 'standalone', 'an explicit standalone directive')
    const unsure = Classification.classify({ prompt: 'Look at the importer module and the exporter module. It should handle large files better. Consider streaming. Keep the API. The tests may need changes.', conversationId: null, workspace: '/w', openFeatures: [] })
    assert.equal(unsure.kind, 'feature'); assert.equal(unsure.certainty, 'uncertain', 'uncertain → the conservative path (a feature)')
    assert.equal(k('Finalize the feature.').finalizeOnly, true)
    assert.equal(Classification.classify({ prompt: 'Finalize the feature.', conversationId: 'c1', workspace: '/w', openFeatures: [] }).kind, 'feature', 'finalization without an open feature never completes anything')
    const strat = Classification.classify({ prompt: 'Refactor the parser, the lexer and the printer modules for speed.', conversationId: null, workspace: '/w', openFeatures: [] })
    assert.ok(['standalone', 'feature'].includes(strat.kind) && !('strategy' in strat), 'classification carries no strategy (an independent dimension)')
    const of = (open) => [{ featureId: 'ft_x', conversationId: 'k', workspace: '/w', open }]
    const cl = (prompt, openFeatures = [], explicit) => Classification.classify({ prompt, conversationId: 'k', workspace: '/w', openFeatures, explicit })
    assert.equal(cl('Next: create a.js.', of(true)).kind, 'subsequent'); assert.notEqual(cl('Next: create a.js.', of(false)).kind, 'subsequent', 'a closed feature is never joined')
    assert.equal(cl('/standalone Do this:\n- create a.js\n- create b.js').kind, 'feature', '/standalone never turns a plan into a standalone task'); assert.equal(cl('- create a.js\n- create b.js', [], 'standalone').kind, 'feature')
    pass('classification rules: positive evidence to join; conversation, workspace and "unrelated" boundaries; directives; uncertain → conservative feature; finalization needs an open feature; no strategy field')
  }
  console.log('NexusNovaWorkUnits: ' + passed + ' groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exitCode = 1 })

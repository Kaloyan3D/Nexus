'use strict'

/**
 * Human-presence confirmation for privileged operator actions (operator-presence.cjs): the oversight-boundary defect found by audit — an AI agent driving the owner's
 * authenticated browser session recorded a gate decision under the owner's operator identity — is closed by requiring an OS-level confirmation at the host.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const P = require('../config/nexus/operator-presence.cjs')
const F = require('./lib/NovaUiFixtures.cjs')
const { createTaskApi, localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const OWNER = localOwnerPrincipal('gui')

async function main() {
  // ── 1. the module: the text a person sees, the dialog contract, fail-closed outcomes, one dialog at a time ──
  {
    const d = P.describeRequest({ operation: 'Gate decision', subject: 'ft_x', lines: ['resolve an escalation and GRANT 1 more repair cycle: ' + 'x'.repeat(500), '<img src=x onerror=1> "quoted" \\ back\nline\u0007'] })
    assert.ok(d.text.length < 1200 && /Approve ONLY if you asked for this yourself/.test(d.text) && /An AI agent must not approve it for you/.test(d.text)); assert.ok(!/[\u0000-\u0008]/.test(d.text.replace(/\n/g, ''))); assert.ok(!d.text.includes('"')); assert.equal(d.digest.length, 32)
    // the native dialog: default and cancel button DENY, only an explicit Approve click passes
    const calls = []; const run = (out, code = 0, err = '') => async (cmd, args) => { calls.push({ cmd, args }); return { code, out, err } }
    const dlg = (r, platform = 'darwin') => P.osDialogProvider({ platform, run: r })
    assert.deepEqual(await dlg(run('button returned:Approve, gave up:false'))({ text: 't' }), { approved: true })
    assert.equal((await dlg(run('button returned:Deny, gave up:false'))({ text: 't' })).approved, false)
    assert.equal((await dlg(run('button returned:Approve, gave up:true'))({ text: 't' })).reason, 'timeout', 'a dialog that gave up is not an approval')
    assert.equal((await dlg(run('', 1, 'execution error: User canceled. (-128)'))({ text: 't' })).reason, 'denied')
    assert.equal((await dlg(run('', 1, 'no display'))({ text: 't' })).reason, 'unavailable')
    assert.equal((await dlg(run('button returned:Approve'), 'linux')({ text: 't' })).reason, 'unavailable', 'no GUI dialog on this platform: refused, not approved')
    const script = calls.find((c) => c.cmd === '/usr/bin/osascript').args[1]; assert.match(script, /default button "Deny" cancel button "Deny"/); assert.match(script, /giving up after 120/)
    // fail closed on a provider that throws; requests are queued, never shown together
    const gate = P.createOperatorPresence({ provider: async () => { throw new Error('boom') } }); const r = await gate.confirm({ operation: 'x' }); assert.equal(r.ok, false); assert.equal(r.code, 'OPERATOR_PRESENCE_REQUIRED'); assert.equal(r.retryable, true)
    let live = 0; let peak = 0; const q = P.createOperatorPresence({ provider: async () => { live += 1; peak = Math.max(peak, live); await new Promise((res) => setTimeout(res, 15)); live -= 1; return { approved: true } }, now: () => '2026-01-01T00:00:00.000Z' })
    const all = await Promise.all([q.confirm({ operation: 'a' }), q.confirm({ operation: 'b' }), q.confirm({ operation: 'c' })]); assert.equal(peak, 1); assert.ok(all.every((x) => x.ok && x.presence.method === 'os-dialog' && x.presence.at === '2026-01-01T00:00:00.000Z' && /^[0-9a-f]{32}$/.test(x.presence.shownDigest)))
    assert.throws(() => P.createOperatorPresence({}), /provider/)
    pass('operator presence: the person sees a bounded, sanitized description; only an explicit Approve click passes (default/cancel = Deny, timeout, dismissal, no GUI, a throwing provider are all refusals); dialogs are queued one at a time; the approval carries method, time and the digest of what was shown')
  }

  // ── 2. the Task API: a gate decision is executed ONLY with the confirmation; the receipt records it; a denied request changes nothing ──
  const scratch = F.scratchDir()
  // a real lifecycle that ends at an escalation gate (the repair limit is reached by a finding of the final QA), driven only by the Controller-owned manager
  const A = require('./lib/NovaAdaptiveHarness.cjs')
  const c = await F.boot(scratch, { triage: { repair: { maxCycles: 1 } } })
  c.fake.setState({ hideFromTargeted: true }); let n = 0
  c.mode.steps = () => [{ tools: [{ write: ['add.js', ++n === 1 ? 'exports.add = (a, b) => a + b\n// BUG:high:strong:hidden-until-the-final-scan\n' : A.H.GOOD] }] }]
  const started = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'presence-1', workspace: c.workspace, prompt: 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' }); assert.equal(started.ok, true)
  await c.lifecycle.idle()
  const s = { c, featureId: started.data.featureId, dataRoot: c.dataRoot, dispose: () => c.core.dispose() }
  const asked = []
  const presenceOf = (verdicts) => ({ confirm: async (req) => { asked.push(req); const v = verdicts.shift(); return v ? { ok: true, presence: { method: 'os-dialog', at: 'T', shownDigest: P.describeRequest(req).digest } } : { ok: false, code: 'OPERATOR_PRESENCE_REQUIRED', message: 'denied at the host', retryable: true } } })
  {
    const core2 = (verdicts) => Object.create(s.c.core, { operatorPresence: { value: presenceOf(verdicts) } })
    const g0 = await createTaskApi({ core: core2([]) }).novaGate(OWNER, { featureId: s.featureId }); assert.equal(g0.ok, true, JSON.stringify(g0.error)); const g = g0.data; assert.equal(g.pending, true); assert.ok(g.escalations.length >= 1)
    const decide = (api, key) => api.novaDecide(OWNER, { featureId: s.featureId, gateId: g.gateId, idempotencyKey: key, decisions: [{ decision: 'resolve-escalation', escalationIndex: g.escalations[0].index, grantCycles: 1, reason: 'granting one more bounded cycle after reviewing the escalation myself' }] })
    const logBefore = fs.readFileSync(path.join(s.dataRoot, 'nexus', 'nova', 'lifecycle', s.featureId, 'log.jsonl'), 'utf8')
    const denied = await decide(createTaskApi({ core: core2([false]) }), 'k-denied')
    assert.equal(denied.ok, false); assert.equal(denied.error.code, 'OPERATOR_PRESENCE_REQUIRED'); assert.equal(asked.at(-1).operation, 'Gate decision'); assert.ok(asked.at(-1).lines.some((l) => /GRANT 1 more repair cycle/.test(l)), 'the person is told what the decision would grant')
    assert.equal(fs.readFileSync(path.join(s.dataRoot, 'nexus', 'nova', 'lifecycle', s.featureId, 'log.jsonl'), 'utf8'), logBefore, 'a denied confirmation changes nothing: no record, no gate change')
    assert.equal((await createTaskApi({ core: core2([]) }).novaGate(OWNER, { featureId: s.featureId })).data.pending, true, 'the gate is still pending')
    const approved = await decide(createTaskApi({ core: core2([true]) }), 'k-approved')
    assert.equal(approved.ok, true, JSON.stringify(approved.error)); assert.deepEqual(Object.keys(approved.data.actor).sort(), ['operatorId', 'presence', 'principalId', 'via'].sort()); assert.equal(approved.data.actor.presence.method, 'os-dialog')
    const rec = fs.readFileSync(path.join(s.dataRoot, 'nexus', 'nova', 'lifecycle', s.featureId, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)).find((r) => r.type === 'operator_decision'); assert.equal(rec.actor.presence.method, 'os-dialog', 'the durable receipt carries the human confirmation'); assert.equal(rec.actor.presence.shownDigest.length, 32)
    // a host WITHOUT the control keeps the old behaviour (nothing is asked), e.g. the scripted development host and every existing suite
    assert.equal(createTaskApi({ core: s.c.core }).novaGate !== undefined, true); assert.equal(s.c.core.operatorPresence, null)
    pass('Task API: a gate decision runs only after the human confirmation; a denial leaves the lifecycle log byte-identical and the gate pending; an approval is executed and the durable receipt records the confirmation; hosts without the control behave as before')
  }

  // ── 3. every privileged operator operation is guarded, nothing else asks a person ──
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'task-api.cjs'), 'utf8')
    for (const op of ['Gate decision', 'Resolve a held task', 'Abandon a held task', 'Override a failed verification check', 'Waive the independent review']) assert.ok(src.includes("presenceFor('" + op + "'"), 'guarded: ' + op)
    assert.equal((src.match(/presenceFor\('/g) || []).length, 5, 'exactly the five privileged operations ask a person')
    assert.ok(!/sentry/i.test(src), 'the Task API stays free of the word that names the QA product')
    const comp = fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'dev', 'nova-dev-composition.cjs'), 'utf8')
    assert.ok(/const operatorPresence = providerMode \? createOperatorPresence\(\{ provider: osDialogProvider\(\), log \}\) : null/.test(comp), 'provider and real modes make the confirmation mandatory')
    // a verification WITH the independent review (the default and the lifecycle's choice) never asks
    assert.ok(/input\.review === 'none'/.test(src))
    // the capability table: every operation that needs the resolve capability is among the guarded ones
    const caps = require('../config/nexus/task-api.cjs').CAPABILITY_OF; const resolveOps = Object.entries(caps).filter(([, c]) => c === 'nova:resolve').map(([k]) => k).sort()
    assert.deepEqual(resolveOps, ['novaAbandon', 'novaDecide', 'novaResolveHold'], 'no new nova:resolve operation can appear without being added here')
    pass('coverage: gate decisions, hold resolution, abandon, check override and the review waiver are guarded and nothing else asks a person; provider/real dev modes make it mandatory; every nova:resolve operation is covered')
  }

  await s.dispose()
  console.log('NexusOperatorPresence: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

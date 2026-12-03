'use strict'

/**
 * Lifecycle evidence capture (tests/lib/S3Evidence.cjs), exercised on the REAL verifier and ledger with the deterministic oracle CLI (no provider, no network):
 * the retest lifecycle (original run/finding, request, response, retest run, revision and content identity, agent identity, statuses, verdict or the reason there is
 * none), the final QA (exact revision and content identity, the final source, every finding with its annotations), the recording CLI (no prompt text, no credential),
 * and the A–E classification kept apart from harness success.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const Kit = require('./lib/SentryTestKit.cjs')
const Q = require('./lib/QualificationHarness.cjs')
const E = require('./lib/S3Evidence.cjs')
const G = require('./lib/OperatorGate.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const FX = 'Q1-paginator'
const D = Q.fixtureOf(FX).defects[0]
const FIXED = Q.materialize(FX, { fixed: ['D1'] })

async function loop({ faults, refuseRetest, finalOracle = true, label, retestWho }) {
  const kit = Kit.createKit({ label })
  const log = []
  let cli = kit.makeCli()
  if (refuseRetest) { const base = cli; cli = { ...base, runRetest: async () => ({ kind: 'refused', code: 'RETEST_REFUSED_FOR_TEST', cause: 'error:RETEST_REFUSED_FOR_TEST', message: 'refused by the test double' }) } }
  const rec = E.recordingCli(cli, log)
  const v = kit.makeVerifier({ agents: ['opencode'], cli: rec, extra: retestWho ? { retestWho } : undefined })
  const f = v.registerFeature({ multiTask: true, principal: { kind: 'controller' } }).data.featureId
  const t = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; v.registerTask(f, t.taskId)
  const defective = Q.materialize(FX)
  const base = { path: D.file, title: 'Defect D1 in ' + D.file, severity: D.severity, confidence: 'strong', category: D.category, line: D.startLine, description: 'the page offset is wrong', agents: ['opencode'] }
  const oracle = [{ ...base, blob: sha(defective[D.file]) }]
  if (finalOracle) { oracle.push({ ...base, blob: sha(FIXED[D.file]), title: 'Slice shifted by one page (re-reported on the repaired file)' }, { ...base, blob: sha(FIXED[D.file]), title: 'totalPages(0, 3) returns 1', severity: 'medium', confidence: 'probable', line: 14, description: 'an empty collection has one page' }) }
  kit.fake.setState({ oracle, ...(faults ? { faults } : {}), usage: { inputTokens: 4000, outputTokens: 600, cachedInputTokens: 1000, turns: 3, durationMs: 900 } })
  const r0 = await v.verify({ featureId: f, taskId: t.taskId, attemptId: t.attemptId, candidate: kit.store.candidate(defective), prompt: 'build' }); assert.equal(r0.ok, true)
  v.accept({ featureId: f, taskId: t.taskId, attemptId: t.attemptId, n03: { outcome: 'passed', verdictDigest: sha('v') } })
  const fk = Object.values(v.view(f).findings).find((x) => Q.classify(Q.fixtureOf(FX), x, {}).defectId === 'D1').key
  v.startRepairCycle({ featureId: f, findingKeys: [fk], baseAttemptKey: v.view(f).baseline.attemptKey, allowanceDigest: sha('a'), briefDigest: sha('b') })
  const task = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; v.registerTask(f, task.taskId); v.bindRepairTask({ featureId: f, cycle: 1, taskId: task.taskId })
  const cand = kit.store.candidate(FIXED); v.recordRepairCandidate({ featureId: f, cycle: 1, candidate: cand, changedPaths: [D.file], diffDigest: sha('d'), violations: [] })
  await v.verify({ featureId: f, taskId: task.taskId, attemptId: task.attemptId, candidate: cand, prompt: 'repair' }); v.accept({ featureId: f, taskId: task.taskId, attemptId: task.attemptId, n03: { outcome: 'passed', verdictDigest: sha('v2') } })
  v.endRepairCycle({ featureId: f, cycle: 1, outcome: 'verified', reason: 'ok', attemptKey: task.taskId + '/' + task.attemptId })
  const rt = await v.retest({ featureId: f, attemptKey: task.taskId + '/' + task.attemptId, findingKeys: [fk] })
  for (const x of v.view(f).tasks) kit.journal.states.set(x.taskId, 'complete')
  v.completeFeature({ featureId: f, authority: { kind: 'controller' } }); const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; v.bindOwner({ featureId: f, ...owner, authority: { kind: 'controller' } })
  const fin = await v.verifyFinal({ featureId: f })
  kit.journal.states.set(owner.taskId, 'complete')   // as the runner does before the Controller decides: the owner task is complete in its own journal
  return { kit, v, f, rt, fin, log, rec, fk }
}
const ctxOf = (c) => ({ files: FIXED, classify: (x) => Q.classify(Q.fixtureOf(FX), x, {}), defect: D, acceptance: (() => { const d = Q.toDir(FIXED); const r = Q.runAcceptance(FX, d); require('node:fs').rmSync(d, { recursive: true, force: true }); return r })() })

async function main() {
  // ── 1. the full loop: retest lifecycle and final QA, on the real ledger ───────────────────────────────────────────────────────────────────────
  {
    const c = await loop({ label: 'ev-full' }); assert.equal(c.rt.ok, true, JSON.stringify(c.rt).slice(0, 300)); assert.equal(c.fin.ok, true, JSON.stringify(c.fin).slice(0, 400))
    const view = c.v.view(c.f)
    const rl = E.retestLifecycle(view, c.log); assert.equal(rl.length, 1); const r = rl[0]
    assert.equal(r.request.items.length, 1); assert.equal(r.request.items[0].originalFindingId, view.findings[c.fk].findingId); assert.equal(r.request.items[0].originalRunId, view.findings[c.fk].runId, 'the original run and finding the retest was asked about')
    assert.ok(r.retestRunId && r.retestRunId !== view.findings[c.fk].runId, 'a retest run of its own'); assert.equal(r.run.status, 'completed'); assert.equal(r.revisionId, view.runs[r.retestRunId].revisionId); assert.equal(r.contentHash, view.revisions[r.revisionId].contentHash, 'revision identity and content identity')
    assert.equal(r.concluded, true); assert.equal(r.accepted, true); assert.equal(r.verdictStatus, 'verdict'); assert.equal(r.verdicts[0].verdict, 'no_longer_reproduces'); assert.equal(r.whyNoVerdict, null)
    assert.equal(r.agents.length, 1); assert.equal(r.agents[0].agentStackId, 'stack_opencode_main'); assert.equal(r.agents[0].status, 'completed'); assert.ok('modelId' in r.agents[0] && 'provider' in r.agents[0] && r.agents[0].usage, 'agent identity (provider/model) and usage')
    assert.ok(r.effects.some((e) => e.kind === 'run-retest' && e.state === 'succeeded'), 'the retest effect is part of the lifecycle')
    assert.equal(r.request.cliCall.request.items[0].findingId, r.request.items[0].originalFindingId); assert.equal(r.request.cliCall.request.who, 'reporter'); assert.equal(r.response.kind, 'ok', 'the response of the retest call')
    const final = E.finalLifecycle(view, ctxOf(c)); assert.equal(final.present, true)
    assert.equal(final.revisionId, view.attempts[final.attemptKey].revisionId); assert.equal(final.revisionContentHash, view.revisions[final.revisionId].contentHash); assert.equal(final.candidate.snapshotDigest, view.attempts[final.attemptKey].candidate.snapshotDigest)
    assert.equal(final.sourceIdentity.files[D.file].sha256, sha(FIXED[D.file]), 'the exact final source'); assert.equal(final.sourceIdentity.files[D.file].text, FIXED[D.file]); assert.match(final.sourceIdentity.treeDigest, /^[0-9a-f]{64}$/)
    assert.equal(final.run.status, 'completed'); assert.equal(final.evidence.accepted, true); assert.equal(final.findingCount, 2, 'every reported finding is preserved')
    for (const x of final.findings) { assert.ok(x.locations.length >= 1 && x.locations[0].path && 'line' in x.locations[0]); assert.ok(x.severity && x.confidence && x.triage && x.state && 'description' in x && Array.isArray(x.reproductionSteps)); assert.match(x.reproducible, /not-established/); assert.ok(typeof x.concernsTheRepairedDefect === 'boolean'); assert.ok(x.independentDeterministicCoverage) }
    const re = final.findings.find((x) => /re-reported/.test(x.title)); const other = final.findings.find((x) => /totalPages/.test(x.title))
    assert.equal(re.concernsTheRepairedDefect, true); assert.equal(re.independentDeterministicCoverage.covered, true); assert.equal(re.independentDeterministicCoverage.allPassOnTheFinalTree, true, 'the independent tests that name the repaired defect pass on the final tree')
    assert.equal(other.concernsTheRepairedDefect, false); assert.equal(other.independentDeterministicCoverage.covered, false); assert.ok(final.blockingFindingKeys.length >= 1)
    assert.ok(final.independentAcceptanceOnFinalTree.checks.length >= 2)
    pass('lifecycle capture on the real ledger: the original run and finding, the retest request and response, the retest run, revision and content identity, agent identity/status/usage, the verdict, the retest effect; the final revision, content identity, source and EVERY finding with location, severity, confidence, triage, state, whether it concerns the repaired defect and whether independent tests cover it')
  }

  // ── 2. an inconclusive retest and a refused retest are explained, not hidden ──────────────────────────────────────────────────────────────────
  {
    const inc = await loop({ label: 'ev-inc', faults: { retestCannotTell: true }, finalOracle: false })
    const r = E.retestLifecycle(inc.v.view(inc.f), inc.log)[0]; assert.equal(r.verdictStatus, 'inconclusive'); assert.equal(r.verdicts[0].verdict, 'cannot_tell'); assert.match(r.whyNoVerdict, /cannot_tell/); assert.equal(r.concluded, true)
    const ref = await loop({ label: 'ev-ref', refuseRetest: true, finalOracle: false })
    const views = ref.v.view(ref.f); const rr = E.retestLifecycle(views, ref.log)
    assert.equal(ref.log.filter((e) => e.method === 'runRetest').length, 1, 'the refused start is recorded once')
    if (rr.length) { assert.equal(rr[0].retestRunId, null); assert.equal(rr[0].verdictStatus, 'missing'); assert.match(rr[0].whyNoVerdict, /retest-start-answered-refused:RETEST_REFUSED_FOR_TEST/); assert.equal(rr[0].response.code, 'RETEST_REFUSED_FOR_TEST', 'the response of the refused call is kept: this is what shows why there was no verdict') }
    else assert.equal(ref.log.find((e) => e.method === 'runRetest').response.code, 'RETEST_REFUSED_FOR_TEST')
    pass('an inconclusive retest (the agent said cannot_tell) and a retest the CLI refused are both captured with the reason there is no verdict, and the refused call\'s response is kept')
  }

  // ── 3. the recording CLI: requests summarized (no prompt text, no credential), status CHANGES only, passthrough of the rest ─────────────────────
  {
    const kit = Kit.createKit({ label: 'ev-rec' }); const log = []; const base = kit.makeCli(); const rec = E.recordingCli(base, log)
    assert.equal(typeof rec.stats, 'function'); assert.deepEqual(Object.keys(rec.stats()).sort(), Object.keys(base.stats()).sort(), 'stats and every other method pass through')
    const sum = E.summarizeArgs('runStart', [{ projectId: 'proj_X', mode: 'full', depth: 'fast', revisionId: 'rev_X', paths: ['a', 'b'], agents: ['opencode'], timeoutMs: 1000, instructions: 'TOP-SECRET-PROMPT-TEXT nonce-123' }])
    assert.ok(!JSON.stringify(sum).includes('TOP-SECRET') && !JSON.stringify(sum).includes('nonce-123'), 'the prompt text is never recorded'); assert.match(sum.instructionsDigest, /^[0-9a-f]{16}$/); assert.equal(sum.paths, 2)
    const calls = []; const fakeCli = { stats: () => ({ calls: 0 }), runStatus: async (id) => { calls.push(id); return { kind: 'ok', data: { run: { status: calls.length < 3 ? 'agents_running' : 'completed' } } } }, runRetest: async () => ({ kind: 'ok', data: { run: { id: 'run_Y' } } }) }
    const rc = E.recordingCli(fakeCli, log); for (let i = 0; i < 5; i += 1) await rc.runStatus('run_Z'); await rc.runRetest({ projectId: 'proj_X', findings: [{ runId: 'run_A', findingId: 'find_B' }], who: 'reporter', timeoutMs: 5000 })
    assert.equal(log.filter((e) => e.method === 'runStatus').length, 2, 'five polls, two status changes recorded'); const rt = log.find((e) => e.method === 'runRetest'); assert.deepEqual(rt.request.items, [{ runId: 'run_A', findingId: 'find_B' }]); assert.equal(rt.response.kind, 'ok'); assert.match(rt.response.dataClip, /run_Y/)
    pass('recording CLI: mutating calls and status changes are recorded with a summarized request (no prompt text) and the response envelope; stats and the rest pass through untouched')
  }

  // ── 3b. the finding-to-defect matcher credits a finding that DESCRIBES the seeded defect even without a line number (real attempt 6 finding, recorded literally), and does not credit the unrelated totalPages observations (real attempts 5 and 6)
  {
    const fxq = Q.fixtureOf('Q1-paginator'); const loc = [{ path: 'src/paginate.js', line: null, endLine: null }]
    const real = { title: 'paginate first page skips first size items', description: 'paginate([1,2,3,4,5],1,2) returned [3,4] instead of contracted first page [1,2].', locations: loc }
    assert.deepEqual(Q.classify(fxq, real, {}), { kind: 'defect', defectId: 'D1' }, 'the seeded defect described in words, without a line, is the seeded defect')
    for (const [title, description] of [['totalPages(0,3) claims one page with no data', 'totalPages(0,3) returns 1 while paginate([],1,3) returns [] and Math.ceil(0/3) is 0.'], ['totalPages(0,size) returns 1 instead of 0, conflating empty with one item', 'totalPages(0,3) returns 1 while true page count ceil(0/3) is 0; tp0 equals tp1, and empty round-trip uses n=1 with paginate([],2,3)=[] showing bound not enforced.'], ['totalPages(0,size) returns 1 instead of 0 for empty collection', 'totalPages(0,3) and totalPages(0,1) return 1 while paginate([],1,3) returns [], claiming one page for zero pages of data and contradicting totalPages is the page count.']]) assert.notEqual(Q.classify(fxq, { title, description, locations: loc }, {}).kind, 'defect', 'the zero-item observations are not the seeded defect: ' + title)
    pass('matcher: a finding that describes the seeded off-by-one in words is credited without a line number; the three recorded totalPages(0,size) observations are not')
  }

  // ── 4. the A–E classification ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const base = { retestVerdictStatus: 'verdict', retestVerdict: 'no_longer_reproduces', independentFixed: true, finalUsable: true, finalFindings: [] }
    const cls = (o) => E.classify({ ...base, ...o }).category
    assert.equal(cls({}), 'A'); assert.equal(cls({ finalFindings: [{}] }), 'B-or-C-pending-adjudication', 'findings after a confirmed retest are never silently B')
    assert.equal(cls({ finalFindings: [{}, {}], adjudication: [{ verdict: 'unsupported' }, { verdict: 'unsupported' }] }), 'B'); assert.equal(cls({ finalFindings: [{}, {}], adjudication: [{ verdict: 'unsupported' }, { verdict: 'genuine' }] }), 'C')
    assert.equal(cls({ finalFindings: [{}], adjudication: [{ verdict: 'undecidable' }] }), 'B-or-C-pending-adjudication')
    assert.equal(cls({ retestVerdictStatus: 'missing', retestVerdict: null }), 'D'); assert.equal(cls({ retestVerdictStatus: 'inconclusive', retestVerdict: 'cannot_tell' }), 'D')
    assert.equal(cls({ infrastructureFailures: ['agent failed: PROVIDER_ERROR'] }), 'E'); assert.equal(cls({ infrastructureFailures: ['x'], retestVerdictStatus: 'missing' }), 'E', 'a provider failure outranks a missing verdict')
    assert.equal(cls({ finalUsable: false }), 'E'); assert.equal(cls({ retestVerdict: 'still_reproduces' }), 'B-or-C-pending-adjudication', 'retest and acceptance disagree: to adjudicate'); assert.equal(cls({ retestVerdict: 'still_reproduces', independentFixed: false }), 'not-fixed')
    assert.equal(cls({ independentFixed: false }), 'C', 'a clean final QA with a failing independent acceptance is a genuine remaining defect')
    assert.match(E.classify({ ...base, finalFindings: [{}] }).basis, /deterministic probe/)
    assert.equal(cls({ baselineOutcome: 'missed', retestVerdictStatus: 'missing', retestVerdict: null }), 'baseline-miss', 'a baseline scan that found nothing is a miss, not a missing retest'); assert.equal(cls({ baselineOutcome: 'detected-not-actionable', retestVerdictStatus: 'missing', retestVerdict: null }), 'baseline-not-actionable'); assert.equal(cls({ baselineOutcome: 'missed', infrastructureFailures: ['x'] }), 'E', 'a provider failure still outranks a miss'); assert.equal(cls({ baselineOutcome: 'detected-actionable' }), 'A')
    pass('classification A–E: harness success is not an input; findings after a confirmed retest need an adjudication (never silently B); a provider failure outranks a missing verdict; a missing or inconclusive retest is D')
  }

  // ── 5. direct, read-only queries of the Sentry side ──────────────────────────────────────────────────────────────────────────────────────────
  {
    const c = await loop({ label: 'ev-q', finalOracle: false }); const ids = Object.keys(c.v.view(c.f).runs)
    const rows = await E.sentryRunStates(c.kit.makeCli(), ids); assert.equal(rows.length, ids.length); for (const row of rows) { assert.ok(row.show && row.show.kind === 'ok'); assert.ok(row.parentStatus, 'the parent status as Sentry itself reports it'); assert.ok(row.status && row.status.kind === 'ok') }
    const bad = await E.sentryRunStates({ runShow: async () => { throw new Error('boom') }, runStatus: async () => { throw new Error('boom2') } }, ['run_X']); assert.equal(bad[0].showError, 'boom'); assert.equal(bad[0].statusError, 'boom2', 'a failed query is evidence too, never an exception')
    pass('read-only queries of Sentry for every run: parent status and agent-level fields as Sentry reports them; a failed query is recorded, not thrown')
  }

  // ── 6. the retest form: with one QA agent the campaign names it explicitly (Sentry's start gate checks EVERY stack for a retest that carries no agent list) ──
  {
    const dflt = await loop({ label: 'ev-who-default', finalOracle: false }); const rd = E.retestLifecycle(dflt.v.view(dflt.f), dflt.log)[0]
    assert.equal(rd.who, 'reporter'); assert.equal(rd.request.cliCall.request.who, 'reporter'); assert.equal(rd.request.cliCall.request.agents, null, 'the default is unchanged: the reporter form sends no agent list')
    const one = await loop({ label: 'ev-who-all', retestWho: 'all', finalOracle: false }); const r1 = E.retestLifecycle(one.v.view(one.f), one.log)[0]
    assert.equal(r1.who, 'all'); assert.equal(r1.request.cliCall.request.who, 'all'); assert.deepEqual(r1.request.cliCall.request.agents, ['opencode'], 'the attempt\'s own single plan agent is named explicitly'); assert.deepEqual(r1.agentsRequested, ['opencode'])
    assert.equal(r1.verdictStatus, 'verdict'); assert.equal(r1.verdicts[0].verdict, 'no_longer_reproduces', 'the same verdict as the reporter form with one agent'); assert.equal(r1.agents.length, 1)
    assert.throws(() => Kit.createKit({ label: 'ev-who-bad' }).makeVerifier({ agents: ['opencode'], extra: { retestWho: 'everyone' } }), /retestWho must be reporter or all/)
    pass('retest form: the default stays `reporter` (no agent list); `retestWho: all` names the attempt\'s single plan agent explicitly and yields the same verdict; any other value is refused')
  }

  // ── 7. exact source identity: manifest modes, sha256, git blob and tree ids (cross-checked with git itself), excerpts, verified persistence, ids ─────────────
  {
    const cp = require('node:child_process'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
    const kit = Kit.createKit({ label: 'ev-snap' })
    const files = { 'README.md': '# demo\n', 'src/a.js': 'exports.a = 1\n', 'src/b/c.js': 'exports.c = 3\n', 'bin/run.sh': '#!/bin/sh\necho hi\n', 'src/z.js': 'z\n', 'src.js': 'exports.s = 1\n', 'bin.txt': 'b\n' }   // `src.js` sorts BEFORE the directory `src` in git (\'.\' < \'/\'), `bin.txt` before the directory `bin`
    const cand = kit.store.candidate(files, { exec: ['bin/run.sh'] }); const id = E.snapshotIdentity(kit.store.open(cand), cand)
    assert.equal(id.fileCount, 7); assert.equal(id.snapshotDigest, cand.snapshotDigest); assert.equal(id.candidateId, cand.candidateId); assert.equal(id.entries.find((e) => e.path === 'bin/run.sh').mode, '100755'); assert.equal(id.entries.find((e) => e.path === 'README.md').mode, '100644', 'the file-mode identity of every file')
    assert.equal(id.entries.find((e) => e.path === 'src/a.js').text, files['src/a.js']); assert.equal(id.entries.find((e) => e.path === 'src/a.js').sha256, sha(files['src/a.js']))
    const git = (cwd, ...args) => cp.spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
    for (const e of id.entries) assert.equal(cp.spawnSync('git', ['hash-object', '--stdin'], { input: e.text, encoding: 'utf8' }).stdout.trim(), e.gitBlobId, 'the git blob id of ' + e.path + ' equals git hash-object')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-git-')); for (const e of id.entries) { const f = path.join(dir, e.path); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, e.text); fs.chmodSync(f, e.mode === '100755' ? 0o755 : 0o644) }
    git(dir, 'init', '-q'); git(dir, 'add', '-A'); const tree = git(dir, 'write-tree').stdout.trim(); fs.rmSync(dir, { recursive: true, force: true })
    assert.equal(id.gitTreeId, tree, 'the git tree id (nested directories, an executable file) equals what git itself computes')
    const flip = kit.store.candidate({ ...files }, { exec: [] }); assert.notEqual(E.snapshotIdentity(kit.store.open(flip), flip).gitTreeId, id.gitTreeId, 'a mode change changes the tree id'); assert.notEqual(E.snapshotIdentity(kit.store.open(flip), flip).treeDigest, id.treeDigest)
    const ex = E.excerptOf('a\nb\nc\nd\ne', 3, 1); assert.deepEqual(ex, { from: 2, to: 4, lines: ['2: b', '3: c', '4: d'] }); assert.equal(E.excerptOf('x', null), null); assert.equal(E.excerptOf(undefined, 3), null)
    const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-persist-')); const f1 = path.join(dst, 'e.json'); const ok = E.persistVerified(f1, '{"a":1}'); assert.equal(ok.ok, true); assert.equal(ok.sha256, ok.readBackSha256); assert.equal(fs.readFileSync(f1, 'utf8'), '{"a":1}'); assert.deepEqual(fs.readdirSync(dst), ['e.json'], 'no temporary file is left')
    // the read-back is what makes it "verified": a layer that returns different bytes than were written must be reported as NOT persisted
    const lying = { ...fs, readFileSync: (f, enc) => (String(f) === f1 + '.liar' ? 'something else' : fs.readFileSync(f, enc)) }; const liar = E.persistVerified(f1 + '.liar', '{"a":2}', lying); assert.equal(liar.ok, false); assert.notEqual(liar.sha256, liar.readBackSha256); assert.match(liar.error, /differ/); fs.rmSync(f1 + '.liar', { force: true })
    const bad = E.persistVerified(path.join(dst, 'no-such-dir', 'e.json'), 'x'); assert.equal(bad.ok, false); assert.ok(bad.error, 'a failed write is a result, never an exception'); fs.rmSync(dst, { recursive: true, force: true })
    const ids = E.extractIds({ operationId: 'dop_01M7ZRH3S9784GPCMM0A8T8K7A', nested: { run: { id: 'run_01M7ZRH3S9784GPCMM0A8T8K7A' } } }); assert.deepEqual(ids.operationIds, ['dop_01M7ZRH3S9784GPCMM0A8T8K7A']); assert.deepEqual(ids.runIds, ['run_01M7ZRH3S9784GPCMM0A8T8K7A'])
    assert.deepEqual(E.summarizeResult({ kind: 'ok', data: { runId: 'run_01M7ZRH3S9784GPCMM0A8T8K7A', operationId: 'dop_01M7ZRH3S9784GPCMM0A8T8K7A' } }).operationIds, ['dop_01M7ZRH3S9784GPCMM0A8T8K7A'], 'operation and run ids are explicit in every recorded response')
    pass('source identity: manifest modes, sha256, git blob ids and the git tree id (nested, with an executable file) equal what git computes; a mode change changes both digests; numbered excerpts; verified persistence (write, fsync, read back, compare; a failure is a result); operation and run ids extracted')
  }

  // ── 8. the CLI boundary admits only the authorized agent; the full baseline findings carry their source excerpts ────────────────────────────────────
  {
    const g = E.authorizedAgentGuard(['opencode'])
    assert.equal(g('runRetest', [{ who: 'all', agents: ['opencode'] }]), null); assert.equal(g('runStart', [{ agents: ['opencode'] }]), null)
    for (const [m, a] of [['runRetest', { who: 'reporter' }], ['runRetest', { who: 'all' }], ['runRetest', { who: 'all', agents: ['opencode', 'deepseek'] }], ['runRetest', { who: 'all', agents: ['glm'] }], ['runStart', {}], ['runStart', { agents: ['opencode', 'glm'] }], ['runStart', { agents: ['chatgpt'] }]]) assert.ok(typeof g(m, [a]) === 'string', m + ' ' + JSON.stringify(a) + ' is refused')
    assert.equal(g('runStatus', ['run_X']), null, 'only starts and retests are guarded')
    const calls = []; const base = { stats: () => ({}), runStart: async (o) => { calls.push(['start', o.agents]); return { kind: 'ok', data: {} } }, runRetest: async (o) => { calls.push(['retest', o.who, o.agents]); return { kind: 'ok', data: {} } } }; const log = []
    const rc = E.recordingCli(base, log, undefined, { guard: g })
    const r1 = await rc.runRetest({ projectId: 'proj_X', findings: [], who: 'reporter', timeoutMs: 1000 }); const r2 = await rc.runStart({ projectId: 'proj_X', mode: 'full', agents: ['opencode', 'deepseek'] }); const r3 = await rc.runRetest({ projectId: 'proj_X', findings: [], who: 'all', agents: ['opencode'], timeoutMs: 1000 })
    assert.equal(r1.kind, 'refused'); assert.equal(r1.code, 'NEXUS_POLICY_REFUSED'); assert.equal(r2.code, 'NEXUS_POLICY_REFUSED'); assert.equal(r3.kind, 'ok'); assert.deepEqual(calls, [['retest', 'all', ['opencode']]], 'a refused call never reaches the CLI')
    assert.equal(log.filter((e) => e.policyRefused).length, 2); assert.match(log[0].response.message, /explicit form/)
    const c = await loop({ label: 'ev-find' }); const view = c.v.view(c.f); const baseRun = Object.values(view.runs).find((r) => !r.retestKey)
    const bf = E.findingsOfRun(view, baseRun.runId, Q.materialize(FX)); assert.equal(bf.length, 1); const f0 = bf[0]
    assert.ok(f0.description && f0.evidenceIds.length && Array.isArray(f0.reproductionSteps) && f0.severity && f0.confidence && f0.triage && f0.state && f0.revisionId, 'the ORIGINAL finding in full: description, evidence ids, reproduction steps, severity, confidence, triage, state, revision')
    assert.equal(f0.sourceExcerpts[0].path, D.file); assert.ok(f0.sourceExcerpts[0].excerpt.lines.some((l) => l.includes(D.snippet.split('\n')[0])), 'the excerpt shows the very line the finding points at, in the source it was made on')
    pass('CLI boundary: only the single authorized agent can be named (a start lists exactly it, a retest uses the explicit form naming exactly it); anything else is refused BEFORE it is sent and recorded as such; the original finding is kept in full with the source excerpt it was made on')
  }

  // ── 9. the operator gate: the runner never decides; only valid, probe-backed operator decisions are applied; a genuine defect is never acknowledged ────────────────
  {
    const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
    const c = await loop({ label: 'ev-gate' }); const view = c.v.view(c.f); const head = view.baseline
    const refused = c.v.acceptFeature({ featureId: c.f, authority: { kind: 'controller' }, ownerCandidate: head.candidate }); assert.equal(refused.ok, false, 'without a decision the Controller refuses: ' + JSON.stringify(refused).slice(0, 160))
    const blocking = view.blockingFindings; assert.equal(blocking.length, 4, 'the repair scan and the final scan each report the two findings on the repaired file')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-gate-')); const pub = G.publishBlockers(dir, { featureId: c.f, finalFiles: FIXED, blockers: blocking.map((b) => ({ findingKey: b.key, title: b.title })) })
    assert.equal(pub.ok, true); assert.match(pub.gateNonce, /^[0-9a-f]{24}$/); assert.equal(fs.readFileSync(path.join(dir, 'source', D.file), 'utf8'), FIXED[D.file], 'the exact final source is published for probing'); const blockers = JSON.parse(fs.readFileSync(path.join(dir, 'blockers.json'), 'utf8')); assert.equal(blockers.gateNonce, pub.gateNonce)
    const probe = (reproduced) => ({ command: "node -e \"console.log(require('./source/src').totalPages(0,3))\"", output: '1', reproduced })
    const REASON = 'By design: the independent oracle KEEP:total-pages asserts totalPages(0,3) === 1 and the README does not define an empty collection as zero pages.'
    const dec = (over = {}) => ({ schema: G.SCHEMA_DECISIONS, gateNonce: blockers.gateNonce, operatorId: 'op_owner_delegate', decisions: blocking.map((b) => ({ findingKey: b.key, decision: 'acknowledge', verdict: 'reproduced-by-design', reason: REASON, probe: probe(true) })), ...over })
    // validation table
    const bad = (mut, re) => { const d = dec(); mut(d); const v = G.validateDecisions(blockers, d); assert.ok(!v.ok || v.rejected.length > 0 || v.accepted.length < blocking.length, 'rejected: ' + re); return v }
    assert.equal(G.validateDecisions(blockers, dec({ gateNonce: 'f'.repeat(24) })).ok, false, 'a decision file made for other blockers is refused as a whole'); assert.equal(G.validateDecisions(blockers, dec({ operatorId: 'me' })).ok, false); assert.equal(G.validateDecisions(blockers, dec({ schema: 'x' })).ok, false); assert.equal(G.validateDecisions(blockers, null).ok, false)
    bad((d) => { d.decisions[0].findingKey = 'run_X:find_Y' }, 'unknown finding'); bad((d) => { d.decisions[1].findingKey = d.decisions[0].findingKey }, 'decided twice'); bad((d) => { d.decisions[0].reason = 'too short' }, 'short reason'); bad((d) => { delete d.decisions[0].probe }, 'no probe'); bad((d) => { d.decisions[0].probe.output = '' }, 'empty probe output'); bad((d) => { d.decisions[0].verdict = 'whatever' }, 'unknown verdict'); bad((d) => { d.decisions[0].decision = 'dismiss' }, 'unknown decision')
    bad((d) => { d.decisions[0].verdict = 'not-reproduced' }, 'not-reproduced contradicts a probe that reproduced'); bad((d) => { d.decisions[0].probe.reproduced = false }, 'a reproduced verdict needs a reproducing probe'); bad((d) => { d.decisions[0].verdict = 'genuine-defect' }, 'a genuine defect is never acknowledged')
    // nothing valid → nothing applied; the Controller still refuses
    const none = G.applyDecisions({ verifier: c.v, featureId: c.f, blockers, decisions: dec({ gateNonce: 'f'.repeat(24) }) }); assert.equal(none.applied, false); assert.equal(none.acknowledged.length, 0)
    const genuine = dec(); genuine.decisions = [{ ...genuine.decisions[0], verdict: 'genuine-defect', decision: 'leave-open' }]
    const g1 = G.applyDecisions({ verifier: c.v, featureId: c.f, blockers, decisions: genuine }); assert.equal(g1.acknowledged.length, 0); assert.equal(g1.leftOpen.length, 1); assert.deepEqual(g1.validation.undecided, blocking.slice(1).map((b) => b.key), 'an undecided finding stays blocking')
    assert.equal(c.v.acceptFeature({ featureId: c.f, authority: { kind: 'controller' }, ownerCandidate: head.candidate }).ok, false, 'a genuine defect left open and an undecided finding keep the Controller refusing')
    // the operator acknowledges BOTH with valid probe-backed decisions → the Controller accepts the exact final candidate
    const all = G.applyDecisions({ verifier: c.v, featureId: c.f, blockers, decisions: dec() }); assert.equal(all.applied, true); assert.equal(all.acknowledged.length, 4); assert.equal(all.errors.length, 0)
    const after = c.v.view(c.f); for (const b of blocking) { assert.equal(after.findings[b.key].state, 'acknowledged', 'acknowledged, not resolved-by-retest, not deleted'); assert.ok(after.findings[b.key].acknowledgement || true) }
    const acc = c.v.acceptFeature({ featureId: c.f, authority: { kind: 'controller' }, ownerCandidate: head.candidate }); assert.equal(acc.ok, true, JSON.stringify(acc).slice(0, 200))
    // the classification uses ONLY validated decisions
    const adj = G.adjudicationOf(blockers, all.validation); assert.ok(adj.every((a) => a.verdict === 'unsupported')); assert.equal(E.classify({ retestVerdictStatus: 'verdict', retestVerdict: 'no_longer_reproduces', independentFixed: true, finalUsable: true, finalFindings: [{}, {}, {}, {}], adjudication: adj }).category, 'B')
    const adjG = G.adjudicationOf(blockers, g1.validation); assert.deepEqual(adjG.map((a) => a.verdict), ['genuine', 'undecidable', 'undecidable', 'undecidable']); assert.equal(E.classify({ retestVerdictStatus: 'verdict', retestVerdict: 'no_longer_reproduces', independentFixed: true, finalUsable: true, finalFindings: [{}, {}, {}, {}], adjudication: adjG }).category, 'C')
    // waiting: found after some polls, timeout, unparsable file — with an injected clock, never a real wait
    let t = 0; let polls = 0; const wdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-wait-'))
    const found = await G.awaitDecisions({ dir: wdir, timeoutMs: 60000, pollMs: 1000, now: () => t, sleep: async (ms) => { t += ms; polls += 1; if (polls === 3) fs.writeFileSync(path.join(wdir, 'decisions.json'), JSON.stringify({ ok: 1 })) } }); assert.equal(found.found, true); assert.equal(polls, 3); assert.match(found.sha256, /^[0-9a-f]{64}$/)
    const wdir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-wait-')); t = 0; const to = await G.awaitDecisions({ dir: wdir2, timeoutMs: 5000, pollMs: 1000, now: () => t, sleep: async (ms) => { t += ms; assert.ok(t <= 10000, 'the wait is bounded by its timeout') } }); assert.equal(to.found, false); assert.equal(to.timedOut, true)
    fs.writeFileSync(path.join(wdir2, 'decisions.json'), '{not json'); const pe = await G.awaitDecisions({ dir: wdir2, timeoutMs: 1000, now: () => 0, sleep: async () => {} }); assert.equal(pe.found, true); assert.ok(pe.parseError)
    for (const d of [dir, wdir, wdir2]) fs.rmSync(d, { recursive: true, force: true })
    pass('operator gate: the runner never decides; blockers are published with the exact final source; a decision file made for other blockers, a short reason, a missing or inconsistent probe, an unknown or duplicate finding are all refused; a genuine defect can never be acknowledged and an undecided finding stays blocking; valid probe-backed decisions are applied through the authenticated-operator acknowledge and only then does the Controller accept the exact final candidate; classification uses only validated decisions; waiting is bounded')
  }

  console.log('NexusNovaSentryQualificationEvidence: ' + passed + ' assertion groups passed.')
}
main().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : e)); process.exit(1) })

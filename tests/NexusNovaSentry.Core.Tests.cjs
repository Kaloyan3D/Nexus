'use strict'

/**
 * Nova ↔ Sentry integration — the pure and local layers: the nexus-sentry-revision/1 contract, Sentry's import view and revision diffs,
 * the verification-selection policy, the trusted CLI adapter (argv, environment, bounds) and the durable feature ledger.
 * No Sentry process runs except the deterministic fake executable used once to prove the spawn path. The verifier is tested in
 * NexusNovaSentry.Tests.cjs and its recovery in NexusNovaSentry.Recovery.Tests.cjs.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const NX = path.join(__dirname, '..', 'config', 'nexus')
const C = require(path.join(NX, 'sentry-contract.cjs'))
const S = require(path.join(NX, 'sentry-scope.cjs'))
const P = require(path.join(NX, 'sentry-policy.cjs'))
const K = require(path.join(NX, 'sentry-cli.cjs'))
const L = require(path.join(NX, 'sentry-ledger.cjs'))
const Kit = require('./lib/SentryTestKit.cjs')
const Fake = require('./lib/FakeSentryCli.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex')
const ULID = (p, c) => p + '_' + c.repeat(26)
const throwsCode = (fn, code) => { try { fn() } catch (error) { assert.equal(error.code, code, 'expected ' + code + ', got ' + error.code + ': ' + error.message); return } assert.fail('expected ' + code) }
const tree = (files, links = {}) => { const m = new Map(); for (const [p, c] of Object.entries(files)) m.set(p, { type: 'file', blob: sha(c), size: Buffer.byteLength(c), mode: '100644' }); for (const [p, t] of Object.entries(links)) m.set(p, { type: 'symlink', blob: sha(t), size: 0, mode: '120000', target: t }); return { files: m } }
const graphOf = (files, links) => { const t = tree(files, links); const g = S.buildGraph(t, (blob) => Buffer.from(Object.values(files).find((c) => sha(c) === blob))); return { t, g } }

async function main() {
  // ═══ 1. contract ═══
  {
    const goodCaps = { schemaVersion: 1, ok: true, command: 'capabilities', data: { cliContractVersion: 1, ipcProtocolVersion: 1, productVersion: '2.0.1', asyncRunStart: true, runResultExport: true, features: { projectLifecycle: true, runInspection: true, realAgentExecution: true, targetedExecution: true, runDepth: true, runCancellation: true, retest: true }, productionCommands: { realRunExecution: true } } }
    assert.equal(C.validateCapabilities(goodCaps).ok, true)
    const mutate = (fn) => { const c = structuredClone(goodCaps); fn(c.data); return C.validateCapabilities(c) }
    assert.ok(mutate((d) => { d.cliContractVersion = 2 }).problems.includes('cli-contract-version:2'))
    assert.ok(mutate((d) => { d.ipcProtocolVersion = 2 }).problems.includes('ipc-protocol-version:2'))
    assert.ok(mutate((d) => { d.productVersion = '2.0.2' }).problems.some((p) => p.startsWith('product-version-not-approved')))
    assert.ok(mutate((d) => { delete d.productVersion }).problems.includes('product-version-missing-not-from-broker'), 'a missing productVersion means the CLI did not talk to the broker (direct transport)')
    assert.ok(mutate((d) => { d.features.targetedExecution = false }).problems.includes('capability-missing:targetedExecution'))
    assert.ok(mutate((d) => { d.features.runCancellation = false }).problems.includes('capability-missing:runCancellation'))
    assert.ok(mutate((d) => { d.asyncRunStart = false }).problems.includes('capability-missing:asyncRunStart-top-level')); assert.ok(mutate((d) => { delete d.runResultExport }).problems.includes('capability-missing:runResultExport-top-level'))
    assert.ok(mutate((d) => { d.features.realAgentExecution = false }).problems.includes('capability-missing:realAgentExecution'))
    // the audited real document validates (its shape, not the shape the fake first assumed)
    assert.equal(C.validateCapabilities(JSON.parse(JSON.stringify({ schemaVersion: 1, command: 'capabilities', ok: true, data: { cliContractVersion: 1, features: { projectLifecycle: true, runInspection: true, fakeRunSimulation: true, realAgentExecution: true, runCancellation: true, targetedExecution: true, retest: true, findingsByRevision: true, runDepth: true, settings: true, projectProfile: true, toolchains: true }, agentStacks: [], runResultExport: true, asyncRunStart: true, ipcProtocolVersion: 1, productVersion: '2.0.1', productionCommands: { runSimulation: false, realRunExecution: true, runResult: true, runExport: true } } }))).ok, true)
    assert.ok(mutate((d) => { d.productionCommands.realRunExecution = false }).problems.includes('capability-missing:realRunExecution'))
    assert.equal(C.validateCapabilities({ ok: false }).ok, false)
    pass('contract: capabilities need contract/IPC version 1, an approved broker-reported product version and every required feature (each gap reported)')

    const env = (o) => JSON.stringify({ schemaVersion: 1, ...o })
    assert.equal(C.parseEnvelope('').ok, false); assert.equal(C.parseEnvelope('not json').ok, false); assert.equal(C.parseEnvelope('{"ok":true}').ok, false)
    assert.equal(C.parseEnvelope(env({ ok: true })).ok, false, 'a success without data is malformed')
    assert.equal(C.parseEnvelope(env({ ok: false })).ok, false, 'a failure without an error is malformed')
    assert.equal(C.parseEnvelope(env({ ok: true, data: {} })).ok, true)
    const run = (o) => ({ exitCode: 0, signal: null, stdout: '', ...o })
    // read-only command failures are not "uncertain"; mutating ones are, unless Sentry provably refused
    assert.equal(C.interpret('run.status', run({ timedOut: true })).kind, 'failed')
    assert.equal(C.interpret('run.start', run({ timedOut: true })).kind, 'uncertain')
    assert.equal(C.interpret('project.update', run({ signal: 'SIGKILL' })).kind, 'uncertain')
    assert.equal(C.interpret('project.add', run({ spawnError: 'EACCES' })).kind, 'uncertain')
    assert.equal(C.interpret('run.start', run({ stdout: 'garbage' })).kind, 'uncertain')
    assert.equal(C.interpret('run.start', run({ exitCode: 1, stdout: env({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'x' } }) })).kind, 'uncertain', 'INTERNAL_ERROR on a mutating command proves nothing')
    assert.equal(C.interpret('run.start', run({ exitCode: 1, stdout: env({ ok: false, error: { code: 'RUN_MAY_HAVE_STARTED', message: 'x' } }) })).kind, 'uncertain')
    for (const code of ['ACTIVE_RUN_EXISTS', 'PROJECT_LOCKED', 'INVALID_ARGUMENT', 'PROJECT_NOT_FOUND', 'SENTRY_DESKTOP_NOT_RUNNING', 'PROVIDER_NOT_READY']) assert.equal(C.interpret('run.start', run({ exitCode: 4, stdout: env({ ok: false, error: { code, message: 'x' } }) })).kind, 'refused', code + ' is a definite refusal')
    assert.equal(C.interpret('run.result', run({ stdout: env({ ok: false, error: { code: 'EXPORT_TOO_LARGE', message: 'x' } }) })).kind, 'too-large')
    assert.equal(C.interpret('run.result', run({ stdout: env({ ok: false, error: { code: 'RESPONSE_TOO_LARGE', message: 'x' } }) })).kind, 'too-large')
    assert.equal(C.interpret('run.start', run({ stdout: env({ ok: false, error: { code: 'PROJECT_COPY_DRIFT', message: 'x' } }) })).kind, 'drift')
    assert.equal(C.interpret('run.result', run({ truncated: true })).kind, 'too-large', 'output over the adapter bound is evidence that could not be retrieved')
    assert.equal(C.interpret('run.status', run({ exitCode: 5, stdout: env({ ok: true, data: { status: 'completed' } }) })).kind, 'ok', 'exit 5 (findings) is not a failure')
    pass('contract: a mutating call is uncertain unless Sentry provably refused; too-large and drift are distinct; exit code 5 is not a failure')

    const san = C.sanitizeText('boom in /Users/someone/secret/app.js and C:\\Users\\x\\y plus Bearer abc123 token=hunter2 at /private/var/x')
    assert.ok(!/someone|secret\/app|hunter2|abc123|C:\\|\/private/.test(san) && san.includes('<host-path>'), san)
    assert.equal(C.sanitizeText('src/lib/a.js'), 'src/lib/a.js', 'project-relative paths are kept')
    pass('contract: stored text loses host paths and secrets but keeps project-relative paths')
  }

  // ═══ 2. result validation (C-14) ═══
  {
    const R = ULID('rev', 'A'); const PR = ULID('proj', 'B'); const RUN = ULID('run', 'C'); const SNAP = ULID('snap', 'D'); const H = sha('tree')
    const mk = (over = {}) => {
      const d = {
        schemaVersion: 1, exportKind: 'sentry.agent-run',
        qaRun: { id: RUN, projectId: PR, snapshotId: SNAP, status: 'completed', mode: 'full', configuration: { instructions: { message: 'NEXUS-CORRELATION nx-abc' }, executionSafeguards: { depth: 'fast' } } },
        projectRevision: { id: R, projectId: PR, contentHash: H, hashVersion: 2, sourcePath: '/Users/x/private' },
        projectSnapshot: { id: SNAP, projectId: PR, projectRevisionId: R, contentHash: H },
        targetSpecs: [], agentRuns: [{ id: ULID('arun', 'E'), agentStackId: 'stack_opencode_main', status: 'completed', runtimeIdentity: { adapterId: 'opencode', modelId: 'm', provider: 'p' }, usage: { inputTokens: 10, outputTokens: 5, note: 'text' } }], findings: [],
      }
      return Object.assign(d, over)
    }
    const exp = { runId: RUN, projectId: PR, revisionId: R, contentHash: H, mode: 'full', depth: 'fast', agents: ['opencode'], nonce: 'nx-abc', allowFakeEvidence: false }
    let v = C.validateRunResult(mk(), exp)
    assert.equal(v.accepted, true, v.reasons.join()); assert.equal(v.outcome, 'completed'); assert.equal(v.evidenceClass, 'real-provider-candidate'); assert.deepEqual(v.agents[0].usage, { inputTokens: 10, outputTokens: 5 }, 'provider usage keeps numeric fields only')
    assert.ok(!('clean' in v) && !('verdict' in v), 'there is no merged "clean" or verdict field')
    const bad = (mutator, expected, e = exp) => { const d = mk(); mutator(d); const r = C.validateRunResult(d, e); assert.equal(r.accepted, false); assert.ok(r.reasons.includes(expected), expected + ' not in ' + r.reasons.join()); return r }
    bad((d) => { d.projectRevision.id = ULID('rev', 'Z') }, 'revision-id-mismatch')
    bad((d) => { d.projectSnapshot.projectRevisionId = ULID('rev', 'Z') }, 'snapshot-revision-mismatch')
    bad((d) => { d.projectRevision.contentHash = sha('other') }, 'revision-content-hash-mismatch')
    bad((d) => { d.projectSnapshot.contentHash = sha('other') }, 'snapshot-hash-differs-from-revision')
    bad((d) => { d.projectRevision.hashVersion = 1 }, 'hash-version-not-2')
    bad((d) => { delete d.projectRevision.hashVersion }, 'hash-version-not-2')
    bad((d) => { d.qaRun.id = ULID('run', 'Z') }, 'run-id-mismatch')
    bad((d) => { d.qaRun.projectId = ULID('proj', 'Z') }, 'project-id-mismatch')
    bad((d) => { d.qaRun.snapshotId = ULID('snap', 'Z') }, 'run-snapshot-mismatch')
    bad((d) => { d.qaRun.mode = 'targeted' }, 'mode-mismatch')
    bad((d) => { d.qaRun.configuration.executionSafeguards.depth = 'full' }, 'depth-mismatch:full')
    bad((d) => { d.qaRun.configuration.instructions.message = 'no nonce here' }, 'correlation-nonce-missing')
    bad((d) => { d.agentRuns = [] }, 'agent-not-run:stack_opencode_main')
    bad((d) => { d.agentRuns[0].runtimeIdentity = undefined }, 'adapter-identity-missing')
    bad((d) => { d.agentRuns[0].runtimeIdentity.adapterId = 'fake-harness' }, 'fake-agent-evidence-not-allowed')
    bad((d) => { d.targetSpecs = [{ snapshotId: SNAP, qaRunId: RUN, includePaths: ['a'] }] }, 'full-run-has-target-spec')
    bad((d) => { d.findings = [{ id: ULID('find', 'F'), qaRunId: ULID('run', 'Q'), agentRunId: d.agentRuns[0].id, category: 'logic', severity: 'low', confidence: 'probable', title: 't', locations: [] }] }, 'finding-from-another-run')
    bad((d) => { d.findings = [{ id: ULID('find', 'F'), qaRunId: RUN, agentRunId: ULID('arun', 'X'), category: 'logic', severity: 'low', confidence: 'probable', title: 't', locations: [] }] }, 'finding-agent-run-unknown')
    assert.equal(C.validateRunResult(mk(), { ...exp, rawBytes: 6000001 }).accepted, false)
    assert.ok(C.validateRunResult(mk(), { ...exp, rawBytes: 6000001 }).reasons.includes('export-over-canonical-limit'))
    // fake agents: detectable and never real-provider evidence; allowed only for development
    const fake = mk(); fake.agentRuns[0].runtimeIdentity.adapterId = 'fake-harness'
    v = C.validateRunResult(fake, { ...exp, allowFakeEvidence: true }); assert.equal(v.accepted, true); assert.equal(v.evidenceClass, 'fake-agent')
    // outcomes: only a completed, fully bound run is acceptable; everything else is a distinct non-clean outcome
    for (const [status, outcome] of [['partial', 'partial'], ['failed', 'failed'], ['cancelled', 'cancelled']]) { const d = mk(); d.qaRun.status = status; if (status !== 'completed') d.agentRuns[0].status = 'failed'; const r = C.validateRunResult(d, exp); assert.equal(r.accepted, false); assert.equal(r.outcome, outcome) }
    { const d = mk(); d.qaRun.status = 'failed'; d.agentRuns = []; const r = C.validateRunResult(d, { ...exp, agents: [] }); assert.equal(r.outcome, 'pre-execution-failure'); assert.equal(r.accepted, false) }
    { const d = mk(); d.qaRun.mode = 'targeted'; d.qaRun.status = 'failed'; d.agentRuns = []; d.targetSpecs = []; const r = C.validateRunResult(d, { ...exp, mode: 'targeted', paths: ['src/gone.js'], agents: ['opencode'] }); assert.equal(r.outcome, 'pre-execution-failure', r.reasons.join()); assert.equal(r.accepted, false) /* observed against the real runtime: no TargetSpec was persisted */ }
    { const d = mk(); d.qaRun.mode = 'targeted'; d.qaRun.status = 'failed'; d.agentRuns = []; d.projectRevision.id = ULID('rev', 'Z'); const r = C.validateRunResult(d, { ...exp, mode: 'targeted', paths: ['src/gone.js'], agents: ['opencode'] }); assert.equal(r.outcome, 'evidence-invalid', 'a pre-execution failure is still bound to the right revision') }
    { const d = mk(); d.qaRun.status = 'agents_running'; assert.equal(C.validateRunResult(d, exp).accepted, false) }
    { const d = mk(); d.agentRuns[0].status = 'failed'; const r = C.validateRunResult(d, exp); assert.equal(r.accepted, false); assert.ok(r.reasons.includes('completed-run-with-unfinished-agents')) }
    { const d = mk(); d.agentRuns.push({ id: ULID('arun', 'G'), agentStackId: 'stack_glm_main', status: 'completed', runtimeIdentity: { adapterId: 'fake-harness' } }); const r = C.validateRunResult(d, { ...exp, agents: ['opencode', 'glm'], allowFakeEvidence: true }); assert.equal(r.accepted, false); assert.ok(r.reasons.includes('mixed-adapter-classes')) }
    // targeted binding
    const tgt = (paths, specPaths, snap = SNAP) => { const d = mk(); d.qaRun.mode = 'targeted'; d.targetSpecs = [{ snapshotId: snap, qaRunId: RUN, includePaths: specPaths }]; return C.validateRunResult(d, { ...exp, mode: 'targeted', paths }) }
    assert.equal(tgt(['src/a.js', 'src/b'], ['src/b/', 'src/a.js']).accepted, true, 'order and trailing slashes are normalized')
    assert.ok(tgt(['src/a.js'], ['src/other.js']).reasons.includes('target-spec-paths-mismatch'))
    assert.ok(tgt(['src/a.js'], ['src/a.js'], ULID('snap', 'Z')).reasons.includes('target-spec-snapshot-mismatch'))
    { const d = mk(); d.qaRun.mode = 'targeted'; assert.ok(C.validateRunResult(d, { ...exp, mode: 'targeted', paths: ['a'] }).reasons.includes('target-spec-count:0')) }
    // findings are preserved per agent with severity, confidence and evidence references; text is sanitized
    { const d = mk(); d.findings = [{ id: ULID('find', 'F'), qaRunId: RUN, agentRunId: d.agentRuns[0].id, sourceAgentStackId: 'stack_opencode_main', category: 'security', severity: 'high', confidence: 'strong', title: 'leak in /Users/me/x.js', locations: [{ relativePath: 'src/a.js', startLine: 7 }], evidenceIds: [ULID('evid', 'H')] }]; const r = C.validateRunResult(d, exp); assert.equal(r.accepted, true, 'a completed scan may carry findings'); assert.equal(r.findings[0].severity, 'high'); assert.equal(r.findings[0].confidence, 'strong'); assert.equal(r.findings[0].evidenceIds.length, 1); assert.ok(!/\/Users\/me/.test(r.findings[0].title)); assert.equal(r.findings[0].sourceAgentStackId, 'stack_opencode_main') }
    assert.equal(C.validateRunResult(null, exp).accepted, false); assert.equal(C.validateRunResult({ schemaVersion: 2 }, exp).accepted, false)
    pass('contract: a result is accepted only when bound to the requested run, revision, snapshot, mode, depth, paths, agents and nonce (every mismatch rejected); no merged verdict; fake evidence detected')
    const rv = C.readRevisions({ ok: true, data: { projectId: PR, currentRevisionId: R, revisions: [{ revisionId: R, importedAt: 't', contentHash: H, current: true, runIds: [] }] } }, PR)
    assert.equal(rv.ok, true)
    assert.equal(C.readRevisions({ ok: true, data: { projectId: ULID('proj', 'Z'), currentRevisionId: R, revisions: [] } }, PR).ok, false)
    assert.equal(C.readRevisions({ ok: true, data: { projectId: PR, currentRevisionId: R, revisions: [{ revisionId: R, importedAt: 't', contentHash: H, current: false, runIds: [] }] } }, PR).ok, false, 'no current revision')
    pass('contract: the revision list read back must be well-formed with exactly one current revision')
  }

  // ═══ 3. Sentry import view and content hash ═══
  {
    for (const [p, t, expected] of [['node_modules/x/i.js', 'file', true], ['a/node_modules', 'directory', true], ['build', 'file', false], ['build', 'directory', true], ['src/build/x.js', 'file', true], ['dist/o.js', 'file', true], ['x.log', 'file', true], ['a/Trace.LOG', 'file', true], ['.DS_Store', 'file', true], ['.git/config', 'file', true], ['.superharness/a', 'file', true], ['src/a.js', 'file', false], ['coverage', 'directory', true], ['NODE_MODULES/x', 'file', true]]) assert.equal(S.matchImportExclusion(p, t), expected, p + ' ' + t)
    for (const [p, t, expected] of [['__pycache__/c.pyc', 'file', true], ['.venv/bin/x', 'file', true], ['x.tsbuildinfo', 'file', true], ['.pytest-tmp-1/x', 'file', true], ['venv', 'file', false], ['venv', 'directory', true], ['.cache/z', 'file', true], ['src/a.py', 'file', false]]) assert.equal(S.excludedFromImport(p, t), expected, p + ' ' + t)
    pass('scope: Sentry 2.0.1 import filters (hash exclusions and generated-source selection) are reproduced, including the file-named-like-a-folder rule')

    const files = { 'README.md': '# x', 'src/index.js': "require('./lib')", 'src/lib.js': '1', 'a/x.js': '2', 'a.b': 'dot', 'a-b/y.txt': 'y', 'docs/only.log': 'l', 'node_modules/p/i.js': 'i', 'dist/o.js': 'o', '__pycache__/c.pyc': 'c', '.DS_Store': 'd', build: 'file', 'empty-after/keep.log': 'z', 'Zeta.txt': 'z' }
    const links = { 'link-internal': 'src/lib.js', 'link-broken': 'missing-target', 'link-dir': 'a', 'link-excluded': 'node_modules/p/i.js' }
    const imp = S.importedTree(tree(files, links))
    assert.ok(imp.files.has('build') && imp.files.has('link-internal') && !imp.files.has('dist/o.js') && !imp.files.has('docs/only.log'))
    assert.ok(imp.dirs.has('docs') && imp.dirs.has('empty-after') && !imp.dirs.has('node_modules') && !imp.dirs.has('dist'), 'a folder whose only content was excluded is still copied by Sentry')
    const h1 = S.expectedContentHash(imp)
    assert.match(h1, /^[0-9a-f]{64}$/)
    assert.equal(S.expectedContentHash(S.importedTree(tree(files, links))), h1, 'deterministic')
    const changedExcluded = S.expectedContentHash(S.importedTree(tree({ ...files, 'node_modules/p/i.js': 'CHANGED', 'dist/o.js': 'CHANGED', 'x.log': 'new' }, links)))
    assert.equal(changedExcluded, h1, 'a change confined to excluded content does not change the hash (Sentry would still make a new revision on update)')
    assert.notEqual(S.expectedContentHash(S.importedTree(tree({ ...files, 'src/lib.js': '2' }, links))), h1)
    const modeOnly = { files: new Map([...tree(files, links).files].map(([k, v]) => [k, { ...v, mode: v.type === 'file' ? '100755' : v.mode }])) }
    assert.equal(S.expectedContentHash(S.importedTree(modeOnly)), h1, 'file mode is not part of the hash')
    assert.notEqual(S.expectedContentHash(S.importedTree(tree(files, { ...links, 'link-internal': 'src/index.js' }))), h1, 'a link target is part of the hash')
    // ordering: a directory entry precedes its children and names sort bytewise per directory ('a' < 'a-b' < 'a.b'), not by global path
    assert.equal(S.expectedContentHash(S.importedTree(tree({ 'a/x': '1', 'a.b': '2' }))), S.expectedContentHash(S.importedTree(tree({ 'a.b': '2', 'a/x': '1' }))))
    pass('scope: the contentHash Sentry will record is computed from the manifest (exclusions, empty dirs, internal/broken links, per-directory order, no file mode)')

    const prev = tree({ 'src/a.js': 'a1', 'src/b.js': 'b1', 'src/c.js': 'c1', 'README.md': 'r', 'old.txt': 'same-content' })
    const cur = tree({ 'src/a.js': 'a2', 'src/b.js': 'b1', 'src/c.js': 'c1', 'src/new.js': 'n', 'README.md': 'r', 'renamed.txt': 'same-content', 'node_modules/p.js': 'x' })
    const d = S.diffTrees(prev, cur)
    assert.deepEqual(d.modified, ['src/a.js']); assert.deepEqual(d.added.sort(), ['node_modules/p.js', 'src/new.js']); assert.deepEqual(d.renamed, [{ from: 'old.txt', to: 'renamed.txt' }]); assert.deepEqual(d.deleted, [])
    const dd = S.diffTrees(prev, tree({ 'src/a.js': 'a1', 'src/b.js': 'b1', 'README.md': 'r', 'old.txt': 'same-content' }))
    assert.deepEqual(dd.deleted, ['src/c.js'])
    // two equal blobs deleted and added: ambiguous, so not a rename
    const amb = S.diffTrees(tree({ 'x1': 'same', 'x2': 'same' }), tree({ 'y1': 'same', 'y2': 'same' }))
    assert.deepEqual(amb.renamed, []); assert.equal(amb.deleted.length, 2); assert.equal(amb.added.length, 2)
    pass('scope: revision diff derives added/modified/deleted/renamed from trusted manifests (ambiguous renames stay add+delete)')
  }

  // ═══ 4. scope derivation and path safety ═══
  {
    const base = { 'src/app.js': "const u = require('./util'); const t = require('./types')", 'src/util.js': '1', 'src/types.js': 'T', 'src/feature/a.js': "require('../util')", 'src/feature/b.js': "require('../util')", 'src/other.js': "require('./util')", 'README.md': 'r' }
    const prevG = graphOf(base)
    const derive = (next, links) => { const c = graphOf(next, links); return S.deriveScope({ prev: prevG.t, cur: c.t, prevGraph: prevG.g, curGraph: c.g }) }
    let sc = derive({ ...base, 'src/feature/b.js': "require('../util'); // changed" })
    assert.equal(sc.baselineKnown, true); assert.deepEqual(sc.unsafe, [], sc.unsafe.join()); assert.deepEqual(sc.paths, ['src/feature/b.js'])
    sc = derive({ ...base, 'src/util.js': '2' })
    assert.ok(sc.unsafe.includes('shared-interface-changed'), 'a file imported by 3 files is a shared interface'); assert.deepEqual(sc.impacted.sort(), ['src/app.js', 'src/feature/a.js', 'src/feature/b.js', 'src/other.js'])
    sc = derive({ ...base, 'src/types.js': 'T2' })
    assert.ok(sc.unsafe.includes('shared-interface-changed'), 'a conventionally named shared file with importers is a shared interface (types)')
    sc = derive({ ...base, 'src/feature/a.js': "require('../util'); // x", 'package.json': '{}' })
    assert.ok(sc.unsafe.includes('build-or-dependency-config-changed'))
    // deleted files can never be targeted; their dependents are
    const noB = { ...base }; delete noB['src/feature/b.js']; noB['src/app.js'] = "const u = require('./util')"
    sc = derive(noB)
    assert.ok(!sc.paths.includes('src/feature/b.js') && sc.changed.deleted.includes('src/feature/b.js'))
    // a deleted file that someone imported
    const base2 = { 'src/x.js': "require('./gone')", 'src/gone.js': '1', 'src/z.js': '2' }
    const p2 = graphOf(base2); const c2 = graphOf({ 'src/x.js': "require('./gone')", 'src/z.js': '2' })
    sc = S.deriveScope({ prev: p2.t, cur: c2.t, prevGraph: p2.g, curGraph: c2.g })
    assert.ok(sc.unsafe.includes('deleted-file-with-importers')); assert.ok(!sc.paths.includes('src/gone.js')); assert.ok(sc.impacted.includes('src/x.js') || sc.paths.includes('src/x.js'))
    // renames: the new path is targeted, the old one never; importers of the old path are impacted
    const p3 = graphOf({ 'src/a.js': "require('./old')", 'src/old.js': 'unique-content-1' }); const c3 = graphOf({ 'src/a.js': "require('./old')", 'src/new.js': 'unique-content-1' })
    sc = S.deriveScope({ prev: p3.t, cur: c3.t, prevGraph: p3.g, curGraph: c3.g })
    assert.deepEqual(sc.changed.renamed, [{ from: 'src/old.js', to: 'src/new.js' }]); assert.ok(sc.paths.includes('src/new.js') && !sc.paths.includes('src/old.js') && sc.paths.includes('src/a.js')); assert.ok(sc.unsafe.includes('renamed-file-with-importers'))
    // excluded-only change: nothing relevant to Sentry changed (no import needed)
    sc = derive({ ...base, 'node_modules/p/x.js': 'n', 'dist/o.js': 'o', 'run.log': 'l' })
    assert.equal(sc.noRelevantChange, true); assert.equal(sc.excludedOnly, true); assert.deepEqual(sc.paths, [])
    // identical candidate
    sc = derive({ ...base }); assert.equal(sc.noRelevantChange, true); assert.equal(sc.excludedOnly, false)
    // unanalyzed language
    const p4 = graphOf({ 'a.go': 'package a', 'README.md': 'r' }); const c4 = graphOf({ 'a.go': 'package a // 2', 'README.md': 'r' })
    sc = S.deriveScope({ prev: p4.t, cur: c4.t, prevGraph: p4.g, curGraph: c4.g }); assert.ok(sc.unsafe.includes('change-in-unanalyzed-language'))
    // no baseline
    sc = S.deriveScope({ prev: null, cur: c4.t, prevGraph: null, curGraph: c4.g }); assert.equal(sc.baselineKnown, false); assert.ok(sc.unsafe.includes('no-accepted-baseline'))
    // symlink changes are targeted like files
    sc = derive({ ...base }, { 'link-new': 'src/util.js' }); assert.ok(sc.paths.includes('link-new'))
    pass('scope: changed/impacted/deleted/renamed/excluded/shared-interface/config/unanalyzed changes derive a safe scope or an explicit unsafe reason; deleted paths are never targeted')

    // path limit: files over 100 broaden to directories, otherwise unsafe
    const many = {}; for (let i = 0; i < 130; i += 1) many['pkg' + (i % 20) + '/f' + i + '.js'] = 'v' + i
    const pm = graphOf(many); const manyNext = {}; for (const k of Object.keys(many)) manyNext[k] = many[k] + '!'
    const cm = graphOf(manyNext)
    sc = S.deriveScope({ prev: pm.t, cur: cm.t, prevGraph: pm.g, curGraph: cm.g })
    assert.equal(sc.broadened, true); assert.ok(sc.paths.length <= 100 && sc.paths.every((p) => /^pkg\d+$/.test(p)), sc.paths.slice(0, 3).join())
    const root = {}; for (let i = 0; i < 130; i += 1) root['f' + i + '.js'] = 'v' + i
    const pr = graphOf(root); const nr = {}; for (const k of Object.keys(root)) nr[k] = root[k] + '!'
    const cr = graphOf(nr)
    sc = S.deriveScope({ prev: pr.t, cur: cr.t, prevGraph: pr.g, curGraph: cr.g }); assert.ok(sc.unsafe.includes('scope-over-path-limit')); assert.deepEqual(sc.paths, [])
    pass('scope: more than 100 paths broaden to directories when that fits, otherwise the scope is unsafe (Full QA)')

    // more than 100 paths in more than 100 distinct directories can neither be listed nor broadened: unsafe
    const wide = {}; for (let i = 0; i < 130; i += 1) wide['d' + i + '/f.js'] = 'v' + i
    const pw = graphOf(wide); const nw = {}; for (const k of Object.keys(wide)) nw[k] = wide[k] + '!'
    const cw = graphOf(nw)
    sc = S.deriveScope({ prev: pw.t, cur: cw.t, prevGraph: pw.g, curGraph: cw.g }); assert.ok(sc.unsafe.includes('scope-over-path-limit'), 'neither files nor directories fit in 100 paths'); assert.deepEqual(sc.paths, []); assert.equal(sc.broadened, false)
    // golden vector: the contentHash REAL Sentry 2.0.1 recorded for exactly this tree (import of a materialized copy, checked against its own scanner)
    {
      const g = { 'README.md': '# x\n', 'a/x.js': 'module.exports=1', 'a.b': 'dot', 'a-b/y.txt': 'y', 'src/index.js': "require('./lib')", 'src/lib.js': '1', 'docs/only.log': 'log', 'node_modules/p/i.js': 'i', 'dist/o.js': 'o', '__pycache__/c.pyc': 'c', '.DS_Store': 'd', build: 'a-file-named-build', 'empty-after/keep.tmp.log': 'z', '.cache/z': 'z', 'Zeta.txt': 'z', 'é.txt': 'e' }
      const gl = { 'link-internal': 'src/lib.js', 'link-broken': 'missing-target', 'link-dir': 'a', 'link-to-excluded': 'node_modules/p/i.js' }
      assert.equal(S.expectedContentHash(S.importedTree(tree(g, gl))), '1d956bc2a3a02886bd9f292486e10604ce97e631a5ffda02cf4d998800f3e6ba', 'the hash must equal the one real Sentry computed (verified live against its own import)')
      const iv = S.importedTree(tree(g, gl)); assert.equal(S.resolveLink('link-broken', 'missing-target', iv), null); assert.equal(S.resolveLink('link-to-excluded', 'node_modules/p/i.js', iv), null, 'a link into an excluded folder is broken in the managed copy'); assert.deepEqual(S.resolveLink('link-internal', 'src/lib.js', iv), { kind: 'file', path: 'src/lib.js' }); assert.deepEqual(S.resolveLink('link-dir', 'a', iv), { kind: 'dir', path: 'a' })
    }
    const imp = S.importedTree(tree({ 'src/a.js': '1', 'src/b/c.js': '2', 'node_modules/x/i.js': 'x', 'a\\b.js': 'w' }))
    for (const [p, reason] of [['', 'empty'], ['/abs', 'absolute'], ['C:/x', 'absolute'], ['src/', 'trailing-slash'], ['src/../x', 'non-canonical-segment'], ['./src', 'non-canonical-segment'], ['src//a.js', 'non-canonical-segment'], ['src/missing.js', 'not-in-snapshot'], ['node_modules/x/i.js', 'excluded-from-import'], ['a\\b.js', 'illegal-character'], ['x'.repeat(501), 'too-long']]) assert.equal(S.pathProblem(p, imp), reason, JSON.stringify(p.slice(0, 20)))
    assert.equal(S.pathProblem('src/a.js', imp), null); assert.equal(S.pathProblem('src/b', imp), null, 'a directory is a valid target'); assert.equal(S.pathProblem('src', imp), null)
    assert.equal(S.validateScopePaths(['src/a.js', 'src/a.js'], imp)[0].reason, 'duplicate')
    pass('scope: a target path must be a clean project-relative path that exists in the imported snapshot (deleted, excluded, absolute, traversal, duplicate refused)')
  }

  // ═══ 5. verification policy ═══
  {
    const sel = (input, config) => P.selectProfile(input, { config })
    const small = { known: true, paths: ['src/util.js'], deleted: 0, changedBytes: 300 }
    let r = sel({ position: { kind: 'standalone' }, prompt: 'fix the off-by-one in util', diff: small })
    assert.equal(r.profile.id, 'deterministic-only'); assert.equal(r.exempt, true)
    r = sel({ position: { kind: 'standalone' }, prompt: 'x', diff: { known: true, paths: Array.from({ length: 20 }, (_, i) => 'src/m' + i + '.js'), deleted: 0 } }); assert.equal(r.profile.id, 'full-fast'); assert.deepEqual([r.profile.mode, r.profile.depth], ['full', 'fast'])
    r = sel({ position: { kind: 'standalone' }, prompt: 'x', diff: { known: false, paths: [], deleted: 0 } }); assert.equal(r.profile.id, 'full-fast'); assert.ok(r.escalations.includes('diff-unknown'), 'an unknown diff is never exempt')
    r = sel({ position: { kind: 'feature-first' }, prompt: 'x', diff: small }); assert.equal(r.profile.id, 'full-fast', 'the first task of a feature is Full Fast even when small')
    r = sel({ position: { kind: 'feature-subsequent' }, prompt: 'x', diff: small, scope: { baselineKnown: true, unsafe: [], paths: ['src/util.js'] } }); assert.deepEqual([r.profile.id, r.profile.mode, r.profile.depth], ['targeted-fast', 'targeted', 'fast'])
    r = sel({ position: { kind: 'feature-final', completionAuthoritative: true }, prompt: '', diff: { known: false, paths: [], deleted: 0 } }); assert.deepEqual([r.profile.id, r.profile.mode, r.profile.depth], ['full-full', 'full', 'full'])
    r = sel({ position: { kind: 'feature-final', completionAuthoritative: false }, prompt: '', diff: { known: false, paths: [], deleted: 0 } }); assert.equal(r.profile, null); assert.equal(r.refused, 'final-qa-requires-authoritative-feature-completion')
    r = sel({ position: { kind: 'feature-final' }, prompt: 'the feature is complete', diff: small }); assert.equal(r.profile, null, 'a claim in the task text is not completion')
    pass('policy: the five conditions map to the exact profiles; the final Full QA needs authoritative completion, never a claim')

    // risk can only raise; small tasks that touch security, database or concurrency are not exempt
    for (const [paths, prompt, marker] of [[['src/auth/login.js'], 'x', 'security'], [['db/migrations/001.sql'], 'x', 'database'], [['src/queue/worker.js'], 'x', 'concurrency'], [['src/a.js'], 'fix a race condition', 'concurrency'], [['src/a.js'], 'rotate the password hashing', 'security'], [['src/a.js'], 'add a database index', 'database']]) {
      r = sel({ position: { kind: 'standalone' }, prompt, diff: { known: true, paths, deleted: 0, changedBytes: 10 } })
      assert.equal(r.profile.id, 'full-fast', marker + ': ' + paths[0]); assert.ok(r.risk.markers.includes(marker), JSON.stringify(r.risk.markers)); assert.equal(r.exempt, false)
    }
    // a risky later feature task is raised from targeted to full
    r = sel({ position: { kind: 'feature-subsequent' }, prompt: 'x', diff: { known: true, paths: ['src/auth/session.js'], deleted: 0 }, scope: { baselineKnown: true, unsafe: [], paths: ['src/auth/session.js'] } }); assert.equal(r.profile.id, 'full-fast'); assert.ok(r.escalations.some((e) => e.startsWith('high-risk:security')))
    r = sel({ position: { kind: 'feature-subsequent' }, prompt: 'x', diff: { known: true, paths: ['a/1.js', 'b/2.js', 'c/3.js'], deleted: 0 }, scope: { baselineKnown: true, unsafe: [], paths: ['a/1.js', 'b/2.js', 'c/3.js'] } }); assert.equal(r.profile.id, 'full-fast'); assert.ok(r.escalations.some((e) => e.startsWith('cross-module')))
    // unsafe scope reasons escalate
    for (const reason of ['shared-interface-changed', 'deleted-file-with-importers', 'scope-over-path-limit', 'build-or-dependency-config-changed', 'change-in-unanalyzed-language', 'no-existing-path-to-target']) { r = sel({ position: { kind: 'feature-subsequent' }, prompt: 'x', diff: small, scope: { baselineKnown: true, unsafe: [reason], paths: [] } }); assert.equal(r.profile.id, 'full-fast', reason); assert.ok(r.escalations.includes(reason)) }
    r = sel({ position: { kind: 'feature-subsequent' }, prompt: 'x', diff: small, scope: { baselineKnown: false, unsafe: [], paths: [] } }); assert.equal(r.profile.id, 'full-fast'); assert.ok(r.escalations.includes('no-accepted-baseline'))
    r = sel({ position: { kind: 'feature-subsequent' }, prompt: 'x', diff: small, scope: { baselineKnown: true, unsafe: [], paths: [] } }); assert.equal(r.profile.id, 'full-fast'); assert.ok(r.escalations.includes('empty-scope'))
    pass('policy: security, database, concurrency and cross-module changes cannot be exempted or kept Targeted; every unsafe scope reason and a missing baseline escalate to Full')

    // independence from the strategy router and versioned configuration
    for (const key of ['strategy', 'executorKind', 'router', 'routerDecision']) assert.throws(() => sel({ position: { kind: 'standalone' }, prompt: 'x', diff: small, [key]: 'complex' }), /independent of the Nova strategy/, key)
    const a = sel({ position: { kind: 'standalone' }, prompt: 'p', diff: small }); const b = sel({ position: { kind: 'standalone' }, prompt: 'p', diff: small })
    assert.deepEqual(a, b, 'deterministic')
    assert.equal(a.policyVersion, '1.0.0'); assert.match(a.policyConfigDigest, /^[0-9a-f]{64}$/)
    assert.notEqual(sel({ position: { kind: 'standalone' }, prompt: 'p', diff: small }, { version: '1.0.1' }).policyConfigDigest, a.policyConfigDigest, 'a changed configuration changes the recorded digest')
    assert.throws(() => sel({ position: { kind: 'standalone' }, prompt: 'p', diff: small }, { surprise: 1 }), /unknown policy key/)
    assert.throws(() => sel({ position: { kind: 'bogus' }, prompt: 'p', diff: small }), /position.kind/)
    // a conservative configuration cannot be loosened into exempting a risky task
    r = sel({ position: { kind: 'standalone' }, prompt: 'x', diff: { known: true, paths: ['src/auth/a.js'], deleted: 0 } }, { small: { maxFiles: 50 } }); assert.equal(r.profile.id, 'full-fast')
    pass('policy: versioned, deterministic, digest-recorded, independent of the strategy (a strategy field is refused), unknown configuration refused')
  }

  // ═══ 6. CLI adapter ═══
  {
    const kit = Kit.createKit({ label: 'cli' })
    // the allowlisted executable
    assert.throws(() => K.createSentryCli({ executable: 'sentry' }), (e) => e.code === 'EXECUTABLE_NOT_ABSOLUTE')
    assert.throws(() => K.createSentryCli({ executable: path.join(kit.dir, 'nope') }), (e) => e.code === 'EXECUTABLE_MISSING')
    const wrong = path.join(kit.dir, 'not-sentry'); fs.writeFileSync(wrong, '#!/bin/sh\n', { mode: 0o755 })
    assert.throws(() => K.createSentryCli({ executable: wrong }), (e) => e.code === 'EXECUTABLE_NOT_ALLOWLISTED')
    const noexec = path.join(kit.dir, 'x', 'sentry'); fs.mkdirSync(path.dirname(noexec)); fs.writeFileSync(noexec, '#!/bin/sh\n', { mode: 0o644 })
    assert.throws(() => K.createSentryCli({ executable: noexec }), (e) => e.code === 'EXECUTABLE_NOT_EXECUTABLE')
    assert.throws(() => K.createSentryCli({ executable: path.dirname(noexec) }), (e) => ['EXECUTABLE_NOT_ALLOWLISTED', 'EXECUTABLE_NOT_A_FILE'].includes(e.code))
    assert.throws(() => K.createSentryCli({ executable: kit.fake.executable, allowedSha256: [sha('other')] }), (e) => e.code === 'EXECUTABLE_DIGEST_NOT_ALLOWED')
    const pinned = K.createSentryCli({ executable: kit.fake.executable, allowedSha256: [sha(fs.readFileSync(kit.fake.executable))], baseEnv: {} })
    assert.equal(pinned.executable.sha256, sha(fs.readFileSync(kit.fake.executable)))
    pass('cli: only one absolute, allowlisted, executable (optionally digest-pinned) `sentry` launcher can be run')

    // environment: allowlist only; development transport and pipe overrides can never reach the child
    const captured = []
    const runner = async (o) => { captured.push(o); return { exitCode: 0, signal: null, stdout: JSON.stringify({ schemaVersion: 1, command: 'x', ok: true, data: { status: 'completed' } }) } }
    const base = { PATH: '/usr/bin', HOME: '/h', TMPDIR: '/t', LANG: 'C', SENTRY_CLI_TRANSPORT: 'direct', SENTRY_CLI_PIPE_PATH: '/tmp/evil.sock', SENTRY_DATA_ROOT: '/data', SENTRY_LIMA_INSTANCE: 'x', SENTRY_IMPORT_INCLUDE_ALL: '1', SENTRY_RUNTIME_ENTRY: '/e', SENTRY_ANYTHING: 'y', OPENCODE_API_KEY: 'sk-secret', NODE_OPTIONS: '--require /evil.js', AWS_SECRET: 'z' }
    const cli = K.createSentryCli({ executable: kit.fake.executable, baseEnv: base, runner, clientName: 'a-client-name' })
    await cli.runStatus(ULID('run', 'A'))
    const env = captured[0].env
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'PATH', 'SENTRY_CLI_CLIENT_NAME', 'SENTRY_CLI_CLIENT_VERSION', 'TMPDIR'])
    for (const dangerous of ['SENTRY_CLI_TRANSPORT', 'SENTRY_CLI_PIPE_PATH', 'SENTRY_DATA_ROOT', 'SENTRY_LIMA_INSTANCE', 'SENTRY_IMPORT_INCLUDE_ALL', 'SENTRY_RUNTIME_ENTRY', 'SENTRY_ANYTHING', 'OPENCODE_API_KEY', 'NODE_OPTIONS', 'AWS_SECRET']) assert.ok(!(dangerous in env), dangerous + ' reached the child')
    assert.ok(cli.scrubbedEnvironment.includes('SENTRY_CLI_TRANSPORT') && cli.scrubbedEnvironment.includes('SENTRY_ANYTHING'), 'the scrubbed names are recorded (never the values)')
    assert.ok(!JSON.stringify(cli.scrubbedEnvironment).includes('sk-secret'))
    assert.equal(env.SENTRY_CLI_CLIENT_NAME, 'a-client-name', 'the client name is informational')
    assert.throws(() => K.createSentryCli({ executable: kit.fake.executable, baseEnv: base, env: { SENTRY_CLI_TRANSPORT: 'direct' } }), (e) => e.code === 'ENV_NOT_ALLOWED')
    assert.deepEqual(captured[0].argv, ['cli', 'run', 'status', ULID('run', 'A'), '--json']); assert.equal(captured[0].executable, cli.executable.path)
    pass('cli: the child environment is an allowlist (no development transport/pipe override, no data root, no Lima setting, no secret); argv is an array ending in --json')

    // argument validation: nothing outside the allowlisted shape is expressible
    const mutating = K.createSentryCli({ executable: kit.fake.executable, baseEnv: {}, runner })
    const ok = { projectId: ULID('proj', 'A'), mode: 'full', depth: 'fast', revisionId: ULID('rev', 'B'), agents: ['opencode'], nonce: 'nx-' + 'a'.repeat(24), timeoutMs: 60000 }
    const args = mutating._runStartArgs(ok)
    assert.deepEqual(args.slice(0, 5), ['run', 'start', ok.projectId, '--mode', 'full']); assert.ok(args.includes('--revision') && args.includes('--depth') && args.includes('--agents') && args.includes('--timeout-ms'))
    assert.ok(!args.includes('--wait') && !args.includes('--web') && !args.includes('--tools') && !args.includes('--profile') && !args.includes('--retest') && !args.includes('--paths'))
    const refuse = (patch, code) => assert.throws(() => mutating._runStartArgs({ ...ok, ...patch }), (e) => e.code === code, JSON.stringify(patch).slice(0, 80))
    refuse({ mode: 'both' }, 'ARG_MODE'); refuse({ depth: 'slow' }, 'ARG_DEPTH'); refuse({ agents: [] }, 'ARG_AGENTS'); refuse({ agents: ['evil'] }, 'ARG_AGENTS'); refuse({ agents: ['glm', 'glm'] }, 'ARG_AGENTS'); refuse({ nonce: 'bad' }, 'ARG_NONCE'); refuse({ timeoutMs: 5 }, 'ARG_TIMEOUT'); refuse({ projectId: 'proj_x' }, 'ARG_PROJECT'); refuse({ revisionId: undefined }, 'ARG_REVISION'); refuse({ revisionId: 'rev_x' }, 'ARG_REVISION')
    refuse({ retest: [`${ULID('run', 'A')}:${ULID('find', 'B')}`] }, 'ARG_FORBIDDEN_OPTION'); refuse({ web: true }, 'ARG_FORBIDDEN_OPTION'); refuse({ wait: true }, 'ARG_FORBIDDEN_OPTION'); refuse({ tools: true }, 'ARG_FORBIDDEN_OPTION')
    refuse({ mode: 'full', paths: ['a'] }, 'ARG_PATHS_FULL')
    const t = { ...ok, mode: 'targeted' }
    refuse({ ...t, paths: undefined }, 'ARG_PATHS'); refuse({ ...t, paths: [] }, 'ARG_PATHS'); refuse({ ...t, paths: Array.from({ length: 101 }, (_, i) => 'f' + i) }, 'ARG_PATHS')
    for (const bad of ['a,b', '../x', '/abs', 'a\\b', 'a//b', './a', 'x'.repeat(501), 'a\nb']) refuse({ ...t, paths: [bad] }, 'ARG_PATH_ITEM')
    refuse({ ...t, paths: ['a', 'a'] }, 'ARG_PATHS_DUPLICATE')
    const targeted = mutating._runStartArgs({ ...t, paths: ['src/a.js', 'src/b'] }); assert.equal(targeted[targeted.indexOf('--paths') + 1], 'src/a.js,src/b')
    assert.throws(() => mutating.projectAdd('relative/dir'), (e) => e.code === 'ARG_PATH'); assert.throws(() => mutating.projectUpdate('proj_x', '/abs'), (e) => e.code === 'ARG_PROJECT'); assert.throws(() => mutating.runShow('nope'), (e) => e.code === 'ARG_RUN')
    assert.deepEqual(Object.keys(mutating).filter((k) => /wait|export|delete|settings|remove|custom/i.test(k)), [], 'no wait, export, delete, settings, toolchain removal or custom add-on call exists')
    // Project Setup (owner request 2026-12-03): exactly the five Setup calls, with validated arguments
    assert.deepEqual(Object.keys(mutating).filter((k) => /toolchain/i.test(k)).sort(), ['toolchainAssess', 'toolchainInstall', 'toolchainNeeds', 'toolchainSelection', 'toolchainStatus'])
    assert.throws(() => mutating.toolchainAssess(ok.projectId, ['evil']), (e) => e.code === 'ARG_AGENTS'); assert.throws(() => mutating.toolchainAssess(ok.projectId, []), (e) => e.code === 'ARG_AGENTS'); assert.throws(() => mutating.toolchainNeeds('proj_x'), (e) => e.code === 'ARG_PROJECT')
    for (const [p, v] of [['go;rm', '1.22'], ['--tools', '1'], ['go', ''], ['go', '1 2'], ['', '1']]) assert.throws(() => mutating.toolchainInstall(p, v), (e) => e.code === 'ARG_TOOLCHAIN', p + ' ' + v)
    pass('cli: run start is expressible only as allowlisted, validated arguments (explicit revision, depth, agents, nonce; no retest/web/tools/wait; commas and traversal in paths refused)')

    // an output over the adapter's bound is evidence that could not be retrieved: the child is killed and the answer is `too-large`
    const flood = path.join(kit.dir, 'flood', 'sentry'); fs.mkdirSync(path.dirname(flood)); fs.writeFileSync(flood, '#!/bin/sh\nyes xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx | head -c 100000\n', { mode: 0o755 })
    const fl = await K.createSentryCli({ executable: flood, baseEnv: { PATH: process.env.PATH }, maxOutputBytes: 1000 }).runResult(ULID('run', 'A'))
    assert.equal(fl.kind, 'too-large'); assert.equal(fl.cause, 'cli-output-over-limit')
    assert.equal((await K.createSentryCli({ executable: flood, baseEnv: { PATH: process.env.PATH }, maxOutputBytes: 1000000 }).runResult(ULID('run', 'A'))).kind, 'failed', 'below the bound the (non-JSON) output is simply malformed for a read-only command')
    // bounds: timeout kills, over-limit output is "too large", a spawn failure on a mutating call is uncertain — exercised with the real spawn runner
    const real = K.createSentryCli({ executable: kit.fake.executable, baseEnv: { PATH: process.env.PATH } })
    const caps = await real.capabilities()
    assert.equal(caps.kind, 'ok'); assert.equal(C.validateCapabilities(caps.envelope).ok, true)
    const refused = await real.runStatus(ULID('run', 'Z')); assert.equal(refused.kind, 'refused'); assert.equal(refused.code, 'RUN_NOT_FOUND')
    kit.fake.fault('desktopDown'); const down = await real.projectList(); assert.equal(down.kind, 'refused'); assert.equal(down.notRunning, true)
    const slow = path.join(kit.dir, 'slow', 'sentry'); fs.mkdirSync(path.dirname(slow)); fs.writeFileSync(slow, '#!/bin/sh\nsleep 5\n', { mode: 0o755 })
    const sl = K.createSentryCli({ executable: slow, baseEnv: { PATH: process.env.PATH }, timeouts: { read: 150, mutate: 150, grace: 100 } })
    const t0 = Date.now(); const timedOut = await sl.projectUpdate(ULID('proj', 'A'), '/tmp'); assert.ok(Date.now() - t0 < 3000, 'the deadline kills the child'); assert.equal(timedOut.kind, 'uncertain'); assert.equal(timedOut.cause, 'timeout')
    assert.equal((await sl.runStatus(ULID('run', 'A'))).kind, 'failed')
    pass('cli: the real spawn path returns the audited envelopes; a deadline kills a stuck child and makes a mutating call uncertain; a read-only call that times out is a plain failure')
  }

  // ═══ 7. ledger ═══
  {
    const kit = Kit.createKit({ label: 'ledger' })
    const ledger = kit.ledger
    const fid = L.newFeatureId()
    const cand = (n) => ({ candidateId: 'cand_' + sha('c' + n), snapshotDigest: sha('s' + n), manifestDigest: sha('m' + n) })
    ledger.append(fid, 'feature_created', { by: { kind: 'controller' } }, 'k0')
    const t1 = Kit.taskId(); const t2 = Kit.taskId()
    ledger.append(fid, 'task_registered', { taskId: t1 }); ledger.append(fid, 'task_registered', { taskId: t2 })
    throwsCode(() => ledger.append(fid, 'task_registered', { taskId: t1 }), 'RULE_VIOLATION')
    assert.deepEqual(ledger.view(fid).tasks.map((t) => t.taskId), [t1, t2], 'task order is the registration order recorded by the Controller, not a label')
    const plan = (taskId, n, extra = {}) => ({ attemptKey: taskId + '/na_' + n, taskId, attemptId: 'na_' + n, candidate: cand(n), expectedHash: sha('e' + n), positionKind: 'feature-first', profile: 'full-fast', policyVersion: '1.0.0', policyDigest: sha('p'), baseline: null, plan: { mode: 'full', depth: 'fast' }, ...extra })
    ledger.append(fid, 'plan_recorded', plan(t1, 1))
    throwsCode(() => ledger.append(fid, 'plan_recorded', plan(t1, 1)), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'plan_recorded', plan(Kit.taskId(), 2)), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'plan_recorded', plan(t2, 3, { positionKind: 'feature-subsequent', profile: 'targeted-fast' })), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'plan_recorded', plan(t2, 4, { profile: 'full-full' })), 'RULE_VIOLATION')
    pass('ledger: the reducer refuses duplicate tasks/attempts, unregistered tasks, a subsequent task without an accepted baseline and full-full outside the final QA')

    // lease and effects
    const k1 = t1 + '/na_1'
    throwsCode(() => ledger.append(fid, 'effect_intent', { opKey: 'e1', kind: 'project-add', attemptKey: k1, holder: 'h1', params: {}, pre: {} }), 'RULE_VIOLATION')
    ledger.append(fid, 'lease_acquired', { holder: 'h1', purpose: 't' })
    throwsCode(() => ledger.append(fid, 'lease_acquired', { holder: 'h2', purpose: 't' }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'effect_intent', { opKey: 'e1', kind: 'project-add', attemptKey: k1, holder: 'h2', params: {}, pre: {} }), 'RULE_VIOLATION')
    ledger.append(fid, 'effect_intent', { opKey: 'e1', kind: 'project-add', attemptKey: k1, holder: 'h1', params: {}, pre: {} })
    throwsCode(() => ledger.append(fid, 'effect_intent', { opKey: 'e2', kind: 'project-add', attemptKey: k1, holder: 'h1', params: {}, pre: {} }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'lease_released', { holder: 'h1' }), 'RULE_VIOLATION')
    ledger.append(fid, 'effect_outcome', { opKey: 'e1', outcome: 'uncertain', result: {}, reason: 'x' })
    throwsCode(() => ledger.append(fid, 'effect_outcome', { opKey: 'e1', outcome: 'succeeded' }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'effect_intent', { opKey: 'e3', kind: 'run-start', attemptKey: k1, holder: 'h1', params: {}, pre: {} }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'effect_resolved', { opKey: 'e1', resolution: 'failed', by: { kind: 'operator' } }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(fid, 'effect_resolved', { opKey: 'e1', resolution: 'failed', by: { kind: 'agent', operatorId: 'x' } }), 'RULE_VIOLATION')
    ledger.append(fid, 'effect_resolved', { opKey: 'e1', resolution: 'failed', by: { kind: 'operator', operatorId: 'op-1', reason: 'checked in Sentry Desktop' } })
    assert.equal(ledger.view(fid).effects.e1.state, 'failed'); assert.equal(ledger.view(fid).unresolvedEffects.length, 0)
    ledger.append(fid, 'lease_released', { holder: 'h1' })
    pass('ledger: one lease holder; an effect needs the lease; an unresolved effect blocks every later effect and the lease release; only an uncertain effect is resolved, by reconciliation or a named operator')

    // overlap rule and run registration
    const f2 = L.newFeatureId(); ledger.append(f2, 'feature_created', { by: { kind: 'controller' } }); const tt = Kit.taskId(); ledger.append(f2, 'task_registered', { taskId: tt })
    const kk = tt + '/na_9'; ledger.append(f2, 'plan_recorded', plan(tt, 9)); ledger.append(f2, 'lease_acquired', { holder: 'h', purpose: 'x' })
    throwsCode(() => ledger.append(f2, 'effect_intent', { opKey: 'u0', kind: 'project-update', attemptKey: kk, holder: 'h', params: {}, pre: {} }), 'RULE_VIOLATION')
    ledger.append(f2, 'effect_intent', { opKey: 'a0', kind: 'project-add', attemptKey: kk, holder: 'h', params: {}, pre: {} }); ledger.append(f2, 'effect_outcome', { opKey: 'a0', outcome: 'succeeded', result: {} })
    ledger.append(f2, 'project_bound', { projectId: ULID('proj', 'P') })
    throwsCode(() => ledger.append(f2, 'effect_intent', { opKey: 'a1', kind: 'project-add', attemptKey: kk, holder: 'h', params: {}, pre: {} }), 'RULE_VIOLATION')
    ledger.append(f2, 'revision_bound', { attemptKey: kk, projectId: ULID('proj', 'P'), revisionId: ULID('rev', 'R'), contentHash: sha('e9'), expectedHash: sha('e9'), hashMatches: true, source: 'project-add' })
    ledger.append(f2, 'effect_intent', { opKey: 'r0', kind: 'run-start', attemptKey: kk, holder: 'h', params: {}, pre: {}, nonce: 'nx-' + 'a'.repeat(24) })
    throwsCode(() => ledger.append(f2, 'run_registered', { attemptKey: kk, runId: ULID('run', 'Q'), revisionId: ULID('rev', 'R'), mode: 'full', depth: 'fast', opKey: 'r0' }), 'RULE_VIOLATION')
    ledger.append(f2, 'effect_outcome', { opKey: 'r0', outcome: 'succeeded', result: {} })
    throwsCode(() => ledger.append(f2, 'run_registered', { attemptKey: kk, runId: ULID('run', 'Q'), revisionId: ULID('rev', 'X'), mode: 'full', depth: 'fast', opKey: 'r0' }), 'RULE_VIOLATION')
    ledger.append(f2, 'run_registered', { attemptKey: kk, runId: ULID('run', 'Q'), revisionId: ULID('rev', 'R'), mode: 'full', depth: 'fast', opKey: 'r0' })
    ledger.append(f2, 'effect_intent', { opKey: 'c0', kind: 'run-cancel', attemptKey: kk, holder: 'h', params: {}, pre: {} })
    ledger.append(f2, 'effect_outcome', { opKey: 'c0', outcome: 'succeeded', result: {} })
    throwsCode(() => ledger.append(f2, 'effect_intent', { opKey: 'u1', kind: 'project-update', attemptKey: kk, holder: 'h', params: {}, pre: {} }), 'RULE_VIOLATION')
    ledger.append(f2, 'run_observed', { runId: ULID('run', 'Q'), status: 'cancelled' })
    throwsCode(() => ledger.append(f2, 'run_observed', { runId: ULID('run', 'Q'), status: 'completed' }), 'RULE_VIOLATION')
    ledger.append(f2, 'effect_intent', { opKey: 'u2', kind: 'project-update', attemptKey: kk, holder: 'h', params: {}, pre: {} })
    pass('ledger: a project update never overlaps a non-terminal run; a run is registered only for a succeeded run-start of the same attempt and revision; a terminal run never changes')

    // a revision whose hash differs from the candidate is recorded but never binds the attempt
    const f3 = L.newFeatureId(); ledger.append(f3, 'feature_created', { by: { kind: 'controller' } }); const t3 = Kit.taskId(); ledger.append(f3, 'task_registered', { taskId: t3 }); ledger.append(f3, 'plan_recorded', plan(t3, 33)); ledger.append(f3, 'project_bound', { projectId: ULID('proj', 'M') })
    ledger.append(f3, 'revision_bound', { attemptKey: t3 + '/na_33', projectId: ULID('proj', 'M'), revisionId: ULID('rev', 'M'), contentHash: sha('different'), expectedHash: sha('e33'), hashMatches: false, source: 'project-add' })
    assert.equal(ledger.view(f3).attempts[t3 + '/na_33'].revisionId, null); assert.equal(ledger.view(f3).currentRevisionId, ULID('rev', 'M'), 'Sentry\'s current revision is recorded as it is'); assert.equal(ledger.view(f3).revisions[ULID('rev', 'M')].hashMatches, false)
    throwsCode(() => ledger.append(f3, 'revision_reused', { attemptKey: t3 + '/na_33', revisionId: ULID('rev', 'M') }), 'RULE_VIOLATION')
    pass('ledger: a hash-mismatched revision is recorded as Sentry\'s current revision but never binds an attempt and can never be reused')

    // the final QA is planned only after the feature was completed; acceptance needs the N03 verdict
    {
      const f7 = L.newFeatureId(); ledger.append(f7, 'feature_created', { by: { kind: 'controller' } }); const t7 = Kit.taskId(); ledger.append(f7, 'task_registered', { taskId: t7 })
      throwsCode(() => ledger.append(f7, 'plan_recorded', plan(t7, 71, { taskId: null, positionKind: 'feature-final', profile: 'full-full', attemptKey: 'final/0' })), 'RULE_VIOLATION')
      ledger.append(f7, 'plan_recorded', plan(t7, 72, { positionKind: 'standalone', profile: 'deterministic-only' })); const k7 = t7 + '/na_72'
      ledger.append(f7, 'verification_concluded', { attemptKey: k7, disposition: 'not-required', reason: 'deterministic' })
      throwsCode(() => ledger.append(f7, 'candidate_accepted', { attemptKey: k7 }), 'RULE_VIOLATION')
      throwsCode(() => ledger.append(f7, 'candidate_accepted', { attemptKey: k7, n03: { outcome: 'failed' } }), 'RULE_VIOLATION')
      ledger.append(f7, 'candidate_accepted', { attemptKey: k7, n03: { outcome: 'passed', verdictDigest: sha('d') } })
      assert.equal(ledger.view(f7).accepted.length, 1)
    }
    // acceptance, baseline, completion authority
    const f4 = L.newFeatureId(); ledger.append(f4, 'feature_created', { by: { kind: 'controller' } }); const ta = Kit.taskId(); const tb = Kit.taskId(); ledger.append(f4, 'task_registered', { taskId: ta }); ledger.append(f4, 'task_registered', { taskId: tb })
    ledger.append(f4, 'plan_recorded', plan(ta, 41)); const ka = ta + '/na_41'
    throwsCode(() => ledger.append(f4, 'candidate_accepted', { attemptKey: ka, n03: { outcome: 'passed' } }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(f4, 'verification_concluded', { attemptKey: ka, disposition: 'evidence-accepted' }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(f4, 'verification_concluded', { attemptKey: ka, disposition: 'evidence-rejected', reason: 'x' }), 'RULE_VIOLATION') // a rejection needs rejected evidence
    ledger.append(f4, 'verification_concluded', { attemptKey: ka, disposition: 'unavailable', reason: 'sentry down' })
    throwsCode(() => ledger.append(f4, 'candidate_accepted', { attemptKey: ka, n03: { outcome: 'passed' } }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(f4, 'feature_completed', { authority: { kind: 'controller' }, taskStates: [] }), 'RULE_VIOLATION')
    pass('ledger: a candidate is accepted only after a usable verification conclusion and the N03 verdict; a rejected verification is never baseline progress')
    throwsCode(() => ledger.append(f4, 'feature_completed', { authority: { kind: 'agent' }, taskStates: [] }), 'RULE_VIOLATION')
    throwsCode(() => ledger.append(f4, 'feature_completed', { authority: { kind: 'operator' }, taskStates: [] }), 'RULE_VIOLATION')
    pass('ledger: a feature is completed only by a trusted authority from accepted tasks; an agent claim or an unnamed operator is refused by the reducer')

    // idempotency, tamper evidence, torn tail, fence
    const f5 = L.newFeatureId(); const r1 = ledger.append(f5, 'feature_created', { by: { kind: 'controller' } }, 'same-key'); const r2 = ledger.append(f5, 'feature_created', { by: { kind: 'controller' } }, 'same-key')
    assert.equal(r2.replayed, true); assert.equal(r2.seq, r1.seq)
    throwsCode(() => ledger.append(f5, 'feature_created', { by: { kind: 'operator', operatorId: 'o' } }, 'same-key'), 'IDEMPOTENCY_CONFLICT')
    const file = ledger.fileOf(f2)
    const original = fs.readFileSync(file, 'utf8')
    // tamper: change a recorded value without fixing the chain
    fs.writeFileSync(file, original.replace(sha('e9'), sha('e8'))); assert.equal(ledger.view(f2).health, 'corrupt'); throwsCode(() => ledger.append(f2, 'lease_released', { holder: 'h' }), 'CORRUPT')
    // tamper with a correct chain but an illegal sequence of records (hand-built journal that breaks a rule)
    const lines = original.trim().split('\n').map((l) => JSON.parse(l)); const cheat = lines.filter((r) => r.type !== 'effect_outcome' || r.opKey !== undefined)
    fs.writeFileSync(file, original); assert.equal(ledger.view(f2).health, 'ok'); void cheat
    // torn tail
    fs.writeFileSync(file, original + '{"v":1,"seq":99,"prev":"x","ty'); assert.equal(ledger.view(f2).health, 'torn-tail'); throwsCode(() => ledger.append(f2, 'lease_released', { holder: 'h' }), 'TORN_TAIL')
    assert.equal(ledger.recover(f2).recovered, true); assert.equal(fs.readFileSync(file, 'utf8'), original); assert.equal(ledger.view(f2).health, 'ok')
    pass('ledger: idempotent operation keys, tamper detected by the hash chain, torn tail refused until recovered and then truncated to the valid prefix')
    // a reducer-breaking but chain-valid journal is corrupt: rebuild a journal whose hashes are right and whose rule is broken
    {
      const f6 = L.newFeatureId(); ledger.append(f6, 'feature_created', { by: { kind: 'controller' } })
      const fileX = ledger.fileOf(f6); const first = JSON.parse(fs.readFileSync(fileX, 'utf8').trim())
      const crypto2 = require('node:crypto'); const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x))
      const forged = { v: 1, seq: 2, prev: first.hash, type: 'feature_completed', featureId: f6, gen: first.gen, at: first.at, authority: { kind: 'agent' }, taskStates: [] }; forged.hash = crypto2.createHash('sha256').update(canon(forged)).digest('hex')
      fs.appendFileSync(fileX, JSON.stringify(forged) + '\n'); assert.equal(ledger.view(f6).health, 'corrupt'); assert.match(ledger.view(f6).reason, /trusted authority/)
    }
    pass('ledger: a forged record with a valid chain that breaks a ledger rule is corrupt on replay, never believed')
    kit.loseOwnership(); throwsCode(() => ledger.append(f5, 'task_registered', { taskId: Kit.taskId() }), 'NOT_OWNER'); kit.regainOwnership()
    const gen = kit.restartHost(); void gen; throwsCode(() => ledger.append(f5, 'task_registered', { taskId: Kit.taskId() }), 'STALE_GENERATION')
    assert.doesNotThrow(() => kit.ledger.append(f5, 'task_registered', { taskId: Kit.taskId() }))
    pass('ledger: writable only while the host holds the installation lock under the generation it opened with (lost lock and superseded generation refuse writes)')
  }

  // ═══ 7b. the runtime-side import configuration probe ═══
  {
    const I = require(path.join(NX, 'sentry-integration.cjs'))
    const probeOf = (r) => I.createLimaRuntimeProbe({ instance: 'nexus-a1-linux', run: async () => r })
    assert.deepEqual(await probeOf({ code: 0, out: 'unset' })(), { includeAllImport: 'unset', via: 'limactl' })
    assert.equal((await probeOf({ code: 0, out: 'set:1' })()).includeAllImport, '1'); assert.equal((await probeOf({ code: 0, out: 'set:0' })()).includeAllImport, '0')
    assert.equal((await probeOf({ code: 0, out: 'set:' })()).includeAllImport, 'unknown', 'an empty value is not "unset"'); assert.equal((await probeOf({ code: 255, out: '' })()).includeAllImport, 'unknown'); assert.equal((await probeOf({ code: 0, out: 'garbage' })()).includeAllImport, 'unknown')
    assert.throws(() => I.createLimaRuntimeProbe({ instance: 'x; rm -rf /' }), /invalid Lima instance/)
    const seen = []; await I.createLimaRuntimeProbe({ instance: 'inst', run: async (cmd, args) => { seen.push([cmd, args]); return { code: 0, out: 'unset' } } })()
    assert.equal(seen[0][0], 'limactl'); assert.deepEqual(seen[0][1].slice(0, 5), ['shell', '--workdir', '/tmp', 'inst', 'sh']); assert.ok(!/rm |>|curl/.test(seen[0][1][6]), 'one fixed read-only command')
    pass('runtime probe: the Lima guest environment (not the host) is read with one fixed read-only command; empty, failing or unparsable answers are unknown (never "unset")')
  }

  // ═══ 8. source guards ═══
  {
    for (const file of ['sentry-contract.cjs', 'sentry-scope.cjs', 'sentry-policy.cjs']) {
      const src = fs.readFileSync(path.join(NX, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      assert.ok(!/child_process|require\('node:(fs|net|http|https|dgram|tls)'\)|process\.env|fetch\(|Date\.now|Math\.random/.test(src.replace(/require\('node:crypto'\)/g, '')), file + ' is pure: no process, filesystem, network, environment, clock or randomness')
    }
    const cliSrc = fs.readFileSync(path.join(NX, 'sentry-cli.cjs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.ok(!/shell:\s*true|\bexec\(|execSync|spawnSync|execFile\(/.test(cliSrc), 'the adapter never uses a shell or a synchronous spawn (an in-process broker must keep serving)')
    assert.ok(/shell:\s*false/.test(cliSrc))
    for (const file of ['sentry-contract.cjs', 'sentry-scope.cjs', 'sentry-policy.cjs', 'sentry-cli.cjs', 'sentry-ledger.cjs', 'sentry-verifier.cjs']) {
      const src = fs.readFileSync(path.join(NX, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      for (const forbidden of [/sqlite/i, /sentry\.db/, /demo-data/, /\.local\/share\/sentry/, /\.decideCompletion\(/, /\.recordVerdict\(/, /\.recordAttestation\(/, /\.recordClaim\(/]) assert.ok(!forbidden.test(src), file + ' must not reference ' + forbidden)
      assert.ok(file === 'sentry-cli.cjs' || !/--retest|retest-with/.test(src), file + ': the --retest argument exists only in the adapter (no direct broker access, no free-form retest)')
    }
    const verifierSrc = fs.readFileSync(path.join(NX, 'sentry-verifier.cjs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.ok(!/policy\.selectProfile\([^)]*strateg/i.test(verifierSrc), 'the verifier does not feed a strategy into the verification policy')
    pass('source guards: pure layers have no process/fs/network/clock/randomness; the adapter has no shell; nothing reads Sentry\'s database or data root; nothing completes a task or records an N03 verdict; the retest argument exists only in the adapter')
  }
}

main().then(() => console.log(`NexusNovaSentryCore: ${passed} assertion groups passed.`)).catch((error) => { console.error('FAIL: ' + (error && error.stack ? error.stack : error)); process.exit(1) })

// Nexus Nova ↔ Sentry — DISPOSABLE macOS/Lima conformance run. NOT part of the production lane (needs a Lima VM and a built Sentry tree).
//
//   NEXUS_SENTRY_LIMA=1 SENTRY_B=<built Sentry source tree> node tests/live/NexusNovaSentry.Lima.mjs
//
// The Nexus verifier (config/nexus/sentry-*.cjs) drives the REAL macOS `sentry cli` launcher → a headless composition of the REAL Desktop broker
// (SentryCliServer, router, DesktopApplicationService, macOS Lima host platform, StdioRuntimeClient) → the REAL Sentry runtime in the Lima guest
// (ProjectManager, RunCoordinator, SQLite) on a DISPOSABLE data root. Not exercised: the Electron main process, renderer and Keychain.
// Test-only injection (a disposable guest file, never the installed runtime): DETERMINISTIC FAKE AGENTS, the provider-readiness gate, a one-shot fault
// after the project-update commit, and an EXPORT_TOO_LARGE answer for a marked run. No provider, no credential, no paid call, no operator project.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.NEXUS_SENTRY_LIMA !== '1') { console.log('SKIP: set NEXUS_SENTRY_LIMA=1 (needs a Lima VM and SENTRY_B)'); process.exit(0) }
const require = createRequire(import.meta.url)
const B = process.env.SENTRY_B
const OUT = process.env.LIMA_OUT || process.cwd()
const OPERATOR_SENTRY = process.env.OPERATOR_SENTRY
const INSTANCE = process.env.SENTRY_LIMA_INSTANCE_NAME || 'nexus-a1-linux'
if (!B || !existsSync(join(B, 'sentry'))) { console.error('SENTRY_B must point at a built Sentry source tree'); process.exit(2) }
const REAL_HOME = homedir()
process.env.LIMA_HOME = process.env.LIMA_HOME || join(REAL_HOME, '.lima')

const NX = new URL('../../config/nexus/', import.meta.url).pathname
const Kit = require('../lib/SentryTestKit.cjs')
const Ledger = require(NX + 'sentry-ledger.cjs')
const Verifier = require(NX + 'sentry-verifier.cjs')
const SentryCli = require(NX + 'sentry-cli.cjs')
const Integration = require(NX + 'sentry-integration.cjs')
const C = require(NX + 'sentry-contract.cjs')

const stamp = Date.now().toString(36)
const D = mkdtempSync('/tmp/nsl-')
const D_HOME = join(D, 'home'); const D_TMP = join(D, 'tmp'); mkdirSync(D_HOME, { recursive: true }); mkdirSync(D_TMP, { recursive: true })
const IMPORT_ROOT = join(REAL_HOME, `nexus-sentry-lima-${stamp}`, 'import') // under $HOME: the guest sees it through the read-only mount
const GUEST_DIR = `/tmp/nexus-sentry-lima-${stamp}`; const GUEST_DATA = `${GUEST_DIR}/data`; const GUEST_CTRL = `${GUEST_DIR}/ctrl`; const GUEST_ENTRY = `${GUEST_DIR}/fake-host.mjs`
const results = { stamp, checks: [], identity: {} }
const brokerLog = []
const rec = (id, ok, detail) => { results.checks.push({ id, ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + id + (detail === undefined ? '' : ' ' + JSON.stringify(detail).slice(0, 200))) }
const mask = (v) => JSON.parse(JSON.stringify(v).replace(/(rev|proj|run|find|ctx|snap|arun|dop|ft|nv|na|cand)_[0-9A-Za-z]{12,64}/g, '$1_<id>').split(REAL_HOME).join('<home>').split(GUEST_DIR).join('<guest-tmp>').split(D).join('<disposable-root>').replace(/\b[0-9a-f]{64}\b/g, '<sha256>'))
const sh = (script) => { const r = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-c', script], { encoding: 'utf8' }); if (r.status !== 0) throw new Error('guest sh failed: ' + (r.stderr || '').slice(0, 300)); return r.stdout }
const sha = (v) => createHash('sha256').update(v).digest('hex')

function operatorSnapshot() {
  // Primary isolation evidence (same probe as NexusNovaSentry.P2.Lima.mjs): a read-only digest of the operator's own Sentry runtime database inside the guest
  // and of its directory listing. The host CLI snapshot below is the fallback when OPERATOR_SENTRY names a host tree.
  try {
    const out = sh('d=$HOME/.local/share/sentry/demo-data; if [ -f "$d/sentry.db" ]; then sha256sum "$d/sentry.db"; ls -la --time-style=+%s "$d" | sed "s/^total.*//"; fi')
    if (out.trim()) return { count: out.trim().split('\n').length, digest: sha(out).slice(0, 16), via: 'guest-operator-db-and-listing' }
  } catch { /* fall through to the CLI snapshot */ }
  if (!OPERATOR_SENTRY) return undefined
  const run = (args) => { const r = spawnSync(join(OPERATOR_SENTRY, 'sentry'), ['cli', ...args, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); try { return JSON.parse(r.stdout) } catch { return undefined } }
  const list = run(['project', 'list']); if (!list?.ok) return undefined
  const rows = list.data.projects.map((p) => { const rv = run(['project', 'revisions', p.projectId]); const rl = run(['run', 'list', p.projectId]); return [p.projectId, p.currentRevisionId, rv?.data?.revisions?.length, rl?.data?.runs?.length, p.state] })
  return { count: rows.length, digest: sha(JSON.stringify(rows)).slice(0, 16) }
}

// ── test-only guest runtime entry ────────────────────────────────────────────────────────────────────────────────────────────
const GUEST_HOME = sh('printf %s "$HOME"').trim()
const SRC = `${GUEST_HOME}/.local/share/sentry/demo-source`
const entrySource = `
process.env.SENTRY_QA_DEPTH = '0'
process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = 'http://127.0.0.1:9'
import { readFileSync, unlinkSync } from 'node:fs'
const SRC = ${JSON.stringify(SRC)}; const CTRL = ${JSON.stringify(GUEST_CTRL)}
const rt = await import(SRC + '/apps/runtime/dist/runtime.js')
const eng = await import(SRC + '/packages/run-engine/dist/index.js')
const pm = await import(SRC + '/packages/project-manager/dist/index.js')
const origRun = eng.RunCoordinator.prototype.run
eng.RunCoordinator.prototype.run = function (projectId, options) {
  const m = /E2E-SCENARIO:([a-z-]+)/.exec((options && options.instructions) || '')
  const scenario = m ? m[1] : 'success'
  this.registry = eng.createFakeHarnessRegistry(scenario === 'hold' ? 'timeout' : scenario === 'findings' ? 'success' : scenario)
  return origRun.call(this, projectId, options)
}
rt.SentryRuntimeHost.prototype.preRunGate = async function () { return { ready: true, warnings: [], stacks: [] } }
pm.ProjectManager.prototype.fault = async function (stage) {
  let want; try { want = readFileSync(CTRL + '/fault', 'utf8').trim() } catch { return }
  if (want === stage) { try { unlinkSync(CTRL + '/fault') } catch {} throw new Error('E2E INJECTED FAULT ' + stage) }
}
const origExport = rt.SentryRuntimeHost.prototype.exportContent
rt.SentryRuntimeHost.prototype.exportContent = async function (runId, format) {
  const run = this.repository.getRun(runId)
  const message = run && run.configuration && run.configuration.instructions && run.configuration.instructions.message
  if (typeof message === 'string' && message.includes('E2E-EXPORT:toolarge')) throw Object.assign(new Error('Canonical export for ' + runId + ' is above the 6000000-byte runtime transport bound for single-response export.'), { code: 'EXPORT_TOO_LARGE' })
  return origExport.call(this, runId, format)
}
const args = process.argv.slice(2); const i = args.indexOf('--data-root')
await rt.serveStdio(i >= 0 ? { dataRoot: args[i + 1] } : {})
`
sh(`mkdir -p ${GUEST_DATA} ${GUEST_CTRL}`)
sh(`cat > ${GUEST_ENTRY} <<'EOF_E2E'\n${entrySource}\nEOF_E2E`)

// ── headless Desktop composition (real modules) ──────────────────────────────────────────────────────────────────────────────
const imp = (p) => import(pathToFileURL(join(B, p)).href)
const { SentryCliServer } = await imp('apps/desktop/dist/main/cli-server.js')
const { dispatchDesktopCommand } = await imp('apps/desktop/dist/main/desktop-command-router.js')
const { DesktopApplicationService } = await imp('apps/desktop/dist/main/services/desktop-service.js')
const { ProviderCredentialService } = await imp('apps/desktop/dist/main/services/provider-credentials.js')
const { createHostPlatform } = await imp('apps/desktop/dist/main/platform/create-host-platform.js')
const { cliPipePath } = await imp('packages/shared/dist/index.js')
const { AGENT_STACKS } = await imp('packages/domain/dist/index.js')
const realEnv = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }
process.env.HOME = D_HOME; process.env.TMPDIR = D_TMP
const PIPE = cliPipePath()
process.env.HOME = realEnv.HOME; process.env.TMPDIR = realEnv.TMPDIR
const credentials = new ProviderCredentialService({ filePath: join(D, 'providers.json'), safeStorage: { isEncryptionAvailable: () => true, encryptString: (v) => Buffer.from('enc:' + v), decryptString: (b) => b.toString('utf8').slice(4) } })
await credentials.load()
const host = await createHostPlatform({ platform: 'darwin', env: { SENTRY_LIMA_INSTANCE: INSTANCE, SENTRY_RUNTIME_ENTRY: GUEST_ENTRY }, runtimeEntry: GUEST_ENTRY, dataRoot: GUEST_DATA })
const client = await host.createRuntimeClient()
const hello = await client.start()
results.identity.runtime = mask({ runtimeVersion: hello.runtimeVersion, platform: hello.platform, nodeVersion: hello.nodeVersion, disposableDataRoot: hello.dataRoot === GUEST_DATA })
const service = new DesktopApplicationService({ runtime: client, host, credentials, agentStacks: [...AGENT_STACKS] })
await service.pushRuntimeConfiguration().catch(() => undefined)
let server; const drop = { mode: null }
const dispatch = async (command, payload) => {
  const entry = { command, keys: Object.keys(payload ?? {}) }; brokerLog.push(entry)
  const clientsNamed = () => [...server.clients.values()].filter((c) => c.name === 'nexus-nova')
  if (command === 'runs:start' && drop.mode === 'before') { drop.mode = null; entry.droppedBeforeDispatch = true; for (const c of clientsNamed()) c.socket.destroy(); throw Object.assign(new Error('connection dropped'), { code: 'DESKTOP_DISCONNECTED' }) }
  const result = await dispatchDesktopCommand(service, command, payload, { maintenanceActive: () => false, onRunCreated: () => undefined, cliStatus: () => server.status }, { external: true })
  if (command === 'runs:start' && drop.mode === 'after') { drop.mode = null; entry.droppedAfterDispatch = true; for (const c of clientsNamed()) c.socket.destroy() }
  return result
}
server = new SentryCliServer({ pipePath: PIPE, productVersion: '2.0.1', dispatch, redactErrorText: (t) => service.redactSecretsFromText(t) })
await server.start()

// ── Nexus side: kit pieces, ledger, verifier over the REAL CLI ───────────────────────────────────────────────────────────────
const store = Kit.createCandidateStore()
const journal = Kit.createJournalStub()
const epochPath = join(D, 'epoch.json'); let generation = 'gen-1'; let crashed = false
const writeEpoch = () => writeFileSync(epochPath, JSON.stringify({ v: 1, generation }))
writeEpoch()
const fence = { held: () => !crashed, generation: () => generation }
let faultAt = null
const crash = (point) => { crashed = true; const e = new Error('simulated crash at ' + point); e.simulatedCrash = true; throw e }
const faultPoint = (p) => { if (faultAt === p) { faultAt = null; crash(p) } }
const openLedger = () => { const l = Ledger.createLedger({ root: join(D, 'ledger'), fence, epochPath, faultPoint }); l.open(); return l }
let ledger = openLedger()
const mkCli = () => SentryCli.createSentryCli({ executable: join(B, 'sentry'), baseEnv: { PATH: process.env.PATH }, env: { HOME: D_HOME, TMPDIR: D_TMP + '/' } })
const cli = mkCli()
const probe = Integration.createLimaRuntimeProbe({ instance: INSTANCE })
const mkVerifier = (o = {}) => Verifier.createSentryVerifier({ cli, ledger, candidates: o.candidates || store, importRoot: IMPORT_ROOT, journal, runtimeProbe: probe, allowFakeEvidence: true, skipAgentReadiness: true, agents: ['opencode'], timing: { pollMs: 400, monitorDeadlineMs: 120000, settleMs: 800, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4, runTimeoutMs: 600000, ...(o.timing || {}) }, faultPoint, ...o.extra })
const modules = (n) => { const f = {}; for (let i = 0; i < n; i += 1) f['src/m' + i + '.js'] = 'module.exports = ' + i + '\n'; return f }
const BASE = () => ({ ...modules(12), 'src/app.js': "const u = require('./util')\nmodule.exports = u\n", 'src/util.js': 'module.exports = 1\n', 'src/types.js': 'module.exports = {}\n', 'src/svc/a.js': "require('../util')\n", 'src/svc/b.js': "require('../util')\n", 'README.md': '# f\n', 'package.json': '{"name":"f"}\n' })
function newFeature(v, tasks) { const f = v.registerFeature({ principal: { kind: 'controller' } }).data.featureId; const ts = []; for (let i = 0; i < tasks; i += 1) { const taskId = Kit.taskId(); v.registerTask(f, taskId); ts.push({ taskId, attemptId: Kit.attemptId() }) } return { f, ts } }
const verify = (v, ctx, i, cand, extra = {}) => v.verify({ featureId: ctx.f, taskId: ctx.ts[i].taskId, attemptId: ctx.ts[i].attemptId, candidate: cand, prompt: 'step ' + (i + 1), ...extra })
const accept = (v, ctx, i) => v.accept({ featureId: ctx.f, taskId: ctx.ts[i].taskId, attemptId: ctx.ts[i].attemptId, n03: { outcome: 'passed', verdictDigest: sha('v' + i) } })
const revisionsOf = async (projectId) => (await cli.projectRevisions(projectId)).data
const runsOf = async (projectId) => (await cli.runList(projectId)).data.runs
const attemptOf = (v, ctx, i) => v.view(ctx.f).attempts[ctx.ts[i].taskId + '/' + ctx.ts[i].attemptId]

try {
  const operatorBefore = operatorSnapshot(); results.operatorBefore = operatorBefore
  const v = mkVerifier()

  // ═══ L1. preflight against the real CLI/broker/runtime ═══
  const cap = await cli.capabilities()
  const capVerdict = C.validateCapabilities(cap.envelope)
  rec('L1.real-capabilities-satisfy-the-contract', cap.kind === 'ok' && capVerdict.ok, capVerdict.ok ? capVerdict.facts : capVerdict.problems)
  const pr = await probe(); rec('L1.guest-runtime-import-config-is-unset', pr.includeAllImport === 'unset', pr)
  results.identity.cli = { launcherSha: sha(readFileSync(join(B, 'sentry'))).slice(0, 16), executable: 'sentry cli (macOS launcher, broker transport)', scrubbedEnvironment: cli.scrubbedEnvironment, envNames: cli.envNames }
  const noBrokerCli = SentryCli.createSentryCli({ executable: join(B, 'sentry'), baseEnv: { PATH: process.env.PATH }, env: { HOME: join(D, 'home2'), TMPDIR: join(D, 'tmp2') + '/' } })
  const nb = await noBrokerCli.capabilities(); rec('L1.no-broker-means-refused-never-direct', nb.kind === 'refused' && nb.notRunning === true && !existsSync(join(D, 'home2', '.local')), { kind: nb.kind, code: nb.code })

  // ═══ L2. a three-task feature end to end: A1 Full Fast, A2/A3 Targeted Fast, final Full Full on the existing revision ═══
  {
    const ctx = newFeature(v, 3)
    const c1 = store.candidate(BASE())
    const r1 = await verify(v, ctx, 0, c1)
    rec('L2.A1-full-fast', r1.ok && r1.data.profile === 'full-fast' && r1.data.disposition === 'evidence-accepted', r1.ok ? { profile: r1.data.profile, disposition: r1.data.disposition, evidenceClass: r1.data.evidence.evidenceClass } : r1)
    const rv1 = v.view(ctx.f).revisions[r1.data.revisionId]
    rec('L2.nexus-computed-hash-equals-real-sentry-contentHash', rv1.hashMatches === true && rv1.contentHash === rv1.expectedHash, { hashMatches: rv1.hashMatches })
    const live = await revisionsOf(v.view(ctx.f).projectId)
    rec('L2.real-revision-list-matches-ledger', live.revisions.length === 1 && live.revisions[0].contentHash === rv1.contentHash && live.currentRevisionId === r1.data.revisionId, { count: live.revisions.length })
    accept(v, ctx, 0)
    const c2 = store.candidate({ ...BASE(), 'src/m3.js': 'module.exports = 33\n', 'src/new.js': 'module.exports = "n"\n' })
    const r2 = await verify(v, ctx, 1, c2)
    rec('L2.A2-targeted-fast-exact-diff', r2.ok && r2.data.profile === 'targeted-fast' && JSON.stringify(attemptOf(v, ctx, 1).plan.scope.paths) === JSON.stringify(['src/m3.js', 'src/new.js']) && r2.data.revisionId !== r1.data.revisionId, r2.ok ? { profile: r2.data.profile, disposition: r2.data.disposition, paths: attemptOf(v, ctx, 1).plan.scope.paths } : r2)
    rec('L2.A2-real-canonical-result-bound-to-A2-revision-and-scope', r2.ok && r2.data.usable === true && v.view(ctx.f).revisions[r2.data.revisionId].hashMatches === true, {})
    accept(v, ctx, 1)
    const c3 = store.candidate({ ...BASE(), 'src/m3.js': 'module.exports = 33\n', 'src/new.js': 'module.exports = "n"\n', 'src/m5.js': 'module.exports = 555\n' })
    const r3 = await verify(v, ctx, 2, c3)
    rec('L2.A3-next-revision-targeted-fast', r3.ok && r3.data.profile === 'targeted-fast' && attemptOf(v, ctx, 2).baseline.candidateId === c2.candidateId, r3.ok ? { profile: r3.data.profile } : r3)
    accept(v, ctx, 2)
    for (const t of ctx.ts) journal.states.set(t.taskId, 'complete')
    const comp = v.completeFeature({ featureId: ctx.f, authority: { kind: 'controller' } }); rec('L2.feature-completed-by-trusted-authority', comp.ok, {})
    const before = (await revisionsOf(v.view(ctx.f).projectId)).revisions.length
    const fin = await v.verifyFinal({ featureId: ctx.f })
    const after = (await revisionsOf(v.view(ctx.f).projectId)).revisions.length
    rec('L2.final-full-full-without-an-unnecessary-revision', fin.ok && fin.data.profile === 'full-full' && fin.data.disposition === 'evidence-accepted' && before === 3 && after === 3, { before, after, disposition: fin.ok && fin.data.disposition })
    const rs = await runsOf(v.view(ctx.f).projectId); const statuses = new Map(rs.map((x) => [x.runId, x]))
    rec('L2.four-runs-three-revisions-bound', rs.length === 4 && new Set(Object.values(v.view(ctx.f).runs).map((r) => r.revisionId)).size === 3, { runs: rs.length })
    const depthOf = (runId) => statuses.get(runId).depth
    rec('L2.real-run-depths-match-the-profiles', Object.values(v.view(ctx.f).runs).map((r) => depthOf(r.runId)).join(',') === 'fast,fast,fast,full', Object.values(v.view(ctx.f).runs).map((r) => depthOf(r.runId)))
  }

  // ═══ L3. escalation, deletion/rename/exclusion, reuse ═══
  {
    const ctx = newFeature(v, 5)
    const c1 = store.candidate(BASE()); await verify(v, ctx, 0, c1); accept(v, ctx, 0)
    const projectId = v.view(ctx.f).projectId
    const shared = await verify(v, ctx, 1, store.candidate({ ...BASE(), 'src/util.js': 'module.exports = 2\n' }))
    rec('L3.shared-interface-escalates-to-full', shared.ok && shared.data.profile === 'full-fast' && attemptOf(v, ctx, 1).plan.escalations.includes('shared-interface-changed'), shared.ok ? { profile: shared.data.profile } : shared); accept(v, ctx, 1)
    const afterShared = { ...BASE(), 'src/util.js': 'module.exports = 2\n' }
    const del = { ...afterShared }; delete del['src/m9.js']; del['src/m1.js'] = 'changed\n'
    const rd = await verify(v, ctx, 2, store.candidate(del))
    rec('L3.deleted-path-never-targeted', rd.ok && rd.data.profile === 'targeted-fast' && JSON.stringify(attemptOf(v, ctx, 2).plan.scope.paths) === '["src/m1.js"]' && rd.data.disposition === 'evidence-accepted', rd.ok ? { paths: attemptOf(v, ctx, 2).plan.scope.paths } : rd); accept(v, ctx, 2)
    const revsBefore = (await revisionsOf(projectId)).revisions.length
    const excl = await verify(v, ctx, 3, store.candidate({ ...del, 'node_modules/dep/x.js': 'x\n', 'dist/o.js': 'o\n', 'a.log': 'l\n' }))
    const revsAfter = (await revisionsOf(projectId)).revisions.length
    rec('L3.excluded-only-change-reuses-the-real-revision', excl.ok && revsAfter === revsBefore && attemptOf(v, ctx, 3).plan.scope.excludedOnly === true, { revsBefore, revsAfter }); accept(v, ctx, 3)
    const same = await verify(v, ctx, 4, store.candidate(del))
    const revsFinal = (await revisionsOf(projectId)).revisions.length
    rec('L3.unchanged-candidate-makes-no-redundant-update', same.ok && revsFinal === revsBefore, { revsFinal })
  }

  // ═══ L4. real Sentry's asynchronous invalid-path behaviour (the reason Nexus validates first) ═══
  {
    const ctx = newFeature(v, 1); await verify(v, ctx, 0, store.candidate(BASE()))
    const pid = v.view(ctx.f).projectId; const rev = v.view(ctx.f).currentRevisionId
    const nonce = C.newNonce('bad-path')
    const started = await cli.runStart({ projectId: pid, mode: 'targeted', depth: 'fast', revisionId: rev, paths: ['src/does-not-exist.js'], agents: ['opencode'], nonce, timeoutMs: 60000 })
    rec('L4.real-sentry-accepts-an-invalid-path-start', started.kind === 'ok' && started.data.status === 'agents_running', { kind: started.kind, status: started.data && started.data.status })
    let st; for (let i = 0; i < 40; i += 1) { st = await cli.runStatus(started.data.runId); if (C.TERMINAL_RUN.includes(st.data.status)) break; await new Promise((r) => setTimeout(r, 300)) }
    const res = await cli.runResult(started.data.runId)
    const verdict = C.validateRunResult(res.data.result, { runId: started.data.runId, projectId: pid, revisionId: rev, contentHash: v.view(ctx.f).revisions[rev].contentHash, mode: 'targeted', depth: 'fast', paths: ['src/does-not-exist.js'], agents: ['opencode'], nonce, allowFakeEvidence: true })
    rec('L4.it-then-fails-with-zero-agents-and-is-classified-pre-execution', st.data.status === 'failed' && verdict.outcome === 'pre-execution-failure' && verdict.accepted === false, { status: st.data.status, outcome: verdict.outcome, agents: res.data.result.agentRuns.length })
  }

  // ═══ L5. locking and cancellation against the real runtime ═══
  {
    const ctx = newFeature(v, 2); await verify(v, ctx, 0, store.candidate(BASE())); accept(v, ctx, 0)
    const pid = v.view(ctx.f).projectId; const rev = v.view(ctx.f).currentRevisionId
    const hold = await cli.runStart({ projectId: pid, mode: 'full', depth: 'fast', revisionId: rev, agents: ['opencode'], nonce: C.newNonce('hold'), timeoutMs: 120000, note: 'E2E-SCENARIO:hold' })
    rec('L5.external-hold-run-started', hold.kind === 'ok', {})
    const updatesBefore = (await revisionsOf(pid)).revisions.length
    const busy = await verify(v, ctx, 1, store.candidate({ ...BASE(), 'src/m1.js': 'x\n' }))
    rec('L5.update-never-overlaps-an-active-real-run', busy.ok === false && busy.code === 'SENTRY_BUSY' && (await revisionsOf(pid)).revisions.length === updatesBefore, { code: busy.code })
    const cancel = await cli.runCancel(hold.data.runId); rec('L5.cancel-is-asynchronous', cancel.kind === 'ok' && ['cancellation_requested', 'cancelled'].includes(cancel.data.status), { status: cancel.data && cancel.data.status })
    let t; for (let i = 0; i < 60; i += 1) { t = await cli.runStatus(hold.data.runId); if (t.data.status === 'cancelled') break; await new Promise((r) => setTimeout(r, 400)) }
    rec('L5.terminal-cancelled-then-lock-released', t.data.status === 'cancelled', { status: t.data.status })
    const ok = await verify(v, ctx, 1, store.candidate({ ...BASE(), 'src/m1.js': 'x\n' })); rec('L5.update-and-scan-proceed-after-release', ok.ok && ok.data.disposition === 'evidence-accepted', ok.ok ? {} : ok)
    // Nexus-initiated cancellation after the monitoring deadline
    const ctx2 = newFeature(mkVerifier(), 1); const vShort = mkVerifier({ timing: { monitorDeadlineMs: 1500 }, extra: { runNote: 'E2E-SCENARIO:hold' } })
    const rc = await vShort.verify({ featureId: ctx2.f, taskId: ctx2.ts[0].taskId, attemptId: ctx2.ts[0].attemptId, candidate: store.candidate(BASE()), prompt: 'p' })
    rec('L5.nexus-cancels-after-the-deadline-and-waits-for-the-terminal-state', rc.ok && rc.data.runStatus === 'cancelled' && rc.data.disposition === 'evidence-rejected', rc.ok ? { runStatus: rc.data.runStatus } : rc)
  }

  // ═══ L6. uncertain outcomes against the real broker/runtime ═══
  {
    // (a) the response is lost AFTER the runtime accepted the run: reconciled by the nonce, task held in the journal until released, one run
    const ctx = newFeature(v, 1); const cand = store.candidate(BASE())
    drop.mode = 'after'
    const a = await verify(v, ctx, 0, cand)
    const pid = v.view(ctx.f).projectId
    rec('L6a.lost-response-after-dispatch-is-reconciled-by-nonce', a.ok === false && a.code === 'TASK_HELD' && a.details.reconciled === 'done' && brokerLog.some((e) => e.droppedAfterDispatch), { code: a.code, reconciled: a.details && a.details.reconciled })
    journal.releaseAll()
    const a2 = await verify(v, ctx, 0, cand)
    rec('L6a.continues-with-exactly-one-real-run', a2.ok && a2.data.disposition === 'evidence-accepted' && (await runsOf(pid)).length === 1, { runs: (await runsOf(pid)).length })
    // (b) the request never reaches the runtime: no run exists, but absence is not proof
    const ctx3 = newFeature(v, 1); const cand3 = store.candidate({ ...BASE(), 'src/yet-another.js': 'y\n' })
    drop.mode = 'before'
    const b = await verify(v, ctx3, 0, cand3)
    const p3 = v.view(ctx3.f).projectId
    rec('L6b.request-that-never-arrived-is-held-for-the-operator', b.ok === false && b.code === 'HELD_FOR_OPERATOR' && (await runsOf(p3)).length === 0 && /absence-is-not-proof/.test(b.details.facts.reason), { code: b.code, runs: (await runsOf(p3)).length })
    // (c) project update committed in the runtime, response reported as an error (guest fault after the database commit)
    const ctx4 = newFeature(v, 2); await verify(v, ctx4, 0, store.candidate(BASE())); accept(v, ctx4, 0)
    const p4 = v.view(ctx4.f).projectId; const revs4 = (await revisionsOf(p4)).revisions.length
    sh(`printf after_database_committed > ${GUEST_CTRL}/fault`)
    const cand4 = store.candidate({ ...BASE(), 'src/m2.js': 'z\n' })
    const c = await verify(v, ctx4, 1, cand4)
    const revs4b = (await revisionsOf(p4)).revisions.length
    rec('L6c.update-committed-then-error-is-reconciled-by-set-difference', c.ok === false && c.code === 'TASK_HELD' && c.details.reconciled === 'done' && revs4b === revs4 + 1, { code: c.code, reconciled: c.details && c.details.reconciled, newRevisions: revs4b - revs4 })
    journal.releaseAll()
    const c2 = await verify(v, ctx4, 1, cand4)
    rec('L6c.continues-without-a-second-update', c2.ok && c2.data.disposition === 'evidence-accepted' && (await revisionsOf(p4)).revisions.length === revs4 + 1 && v.view(ctx4.f).revisions[c2.data.revisionId].hashMatches === true, { revisions: (await revisionsOf(p4)).revisions.length })
  }

  // ═══ L7. Nexus crashes after the real run start; recovery adopts the real run ═══
  {
    const ctx = newFeature(v, 1); const cand = store.candidate(BASE())
    faultAt = 'verifier:after-start-call'
    let crashedOk = false; try { await verify(v, ctx, 0, cand) } catch (e) { crashedOk = e.simulatedCrash === true }
    const pid = v.view(ctx.f).projectId
    rec('L7.nexus-crashed-after-the-start-call', crashedOk && (await runsOf(pid)).length === 1, { runs: (await runsOf(pid)).length })
    crashed = false; generation = 'gen-2'; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const v2 = mkVerifier({ })
    const rr = await v2.recover(ctx.f)
    rec('L7.recovery-adopts-the-existing-real-run-and-concludes', rr.ok && rr.data.reconciled.length === 1 && rr.data.resumed[0].disposition === 'evidence-accepted' && (await runsOf(pid)).length === 1, rr.ok ? { reconciled: rr.data.reconciled.length, disposition: rr.data.resumed[0].disposition } : rr)
  }

  // ═══ L8. export too large through the real broker: evidence NOT obtained ═══
  {
    const v3 = mkVerifier({ extra: { runNote: 'E2E-EXPORT:toolarge' } })
    const ctx = newFeature(v3, 1)
    const r = await v3.verify({ featureId: ctx.f, taskId: ctx.ts[0].taskId, attemptId: ctx.ts[0].attemptId, candidate: store.candidate({ ...BASE(), 'src/big.js': 'b\n' }), prompt: 'p' })
    rec('L8.real-EXPORT_TOO_LARGE-is-evidence-unavailable-never-success', r.ok && r.data.disposition === 'evidence-unavailable' && r.data.usable === false && r.data.evidence.reasons.some((x) => x.startsWith('canonical-result-not-retrievable')), r.ok ? { disposition: r.data.disposition, reasons: r.data.evidence.reasons } : r)
    rec('L8.candidate-cannot-be-accepted', v3.accept({ featureId: ctx.f, taskId: ctx.ts[0].taskId, attemptId: ctx.ts[0].attemptId, n03: { outcome: 'passed', verdictDigest: sha('x') } }).ok === false, {})
  }

  // ═══ L9. the Sentry runtime dies while a run is active (observed Sentry behaviour: recovery runs only at runtime BOOT and spares an owner whose lease is < 20 s old) ═══
  {
    const note = { runNote: 'E2E-SCENARIO:hold' }
    const ctx = newFeature(mkVerifier(), 1); const cand = store.candidate({ ...BASE(), 'src/restart.js': 'r\n' })
    let ticks = 0
    const vCrash = mkVerifier({ timing: { monitorDeadlineMs: 600000 }, extra: { ...note, faultPoint: (p) => { if (p === 'verifier:monitor-tick' && ++ticks === 2) crash(p) } } })
    let crashedOk = false; try { await vCrash.verify({ featureId: ctx.f, taskId: ctx.ts[0].taskId, attemptId: ctx.ts[0].attemptId, candidate: cand, prompt: 'p' }) } catch (e) { crashedOk = e.simulatedCrash === true }
    const pid = ledger.view(ctx.f).projectId
    const killRuntime = async () => { sh(`pkill -9 -f '[n]exus-sentry-lima-${stamp}/fake-host.mjs' || true`); await new Promise((r) => setTimeout(r, 1500)); await client.start(); await service.pushRuntimeConfiguration().catch(() => undefined) }
    // (a) killed and restarted within the 20 s staleness window: Sentry does not terminalize the orphaned run, and the project stays locked
    await killRuntime()
    crashed = false; generation = 'gen-3'; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const v4 = mkVerifier({ timing: { monitorDeadlineMs: 2500, cancelWaitMs: 3000, pollMs: 500 } })
    const r1 = await v4.recover(ctx.f)
    const stuck = (await runsOf(pid))[0]
    rec('L9a.orphaned-run-stays-non-terminal-after-a-fast-restart', crashedOk && r1.ok && !C.TERMINAL_RUN.includes(stuck.status) && r1.data.resumed[0].ok === false && r1.data.resumed[0].code === 'CANCEL_NOT_TERMINAL', { runStatus: stuck.status, resumed: r1.ok ? r1.data.resumed[0] : r1 })
    rec('L9a.nothing-is-accepted-and-the-attempt-stays-open-for-the-operator', v4.view(ctx.f).holds.length >= 1 && !Object.values(v4.view(ctx.f).attempts)[0].conclusion, { holds: v4.view(ctx.f).holds.length })
    // (b) after the lease went stale, the next runtime boot recovers the run as interrupted: terminal, non-clean evidence
    await new Promise((r) => setTimeout(r, 22000))
    await killRuntime()
    const after = (await runsOf(pid))[0]
    const v5 = mkVerifier({ timing: { monitorDeadlineMs: 20000, pollMs: 500 } })
    const r2 = await v5.recover(ctx.f)
    rec('L9b.after-the-stale-window-the-next-boot-terminalizes-the-run', C.TERMINAL_RUN.includes(after.status) && after.status !== 'completed', { status: after.status })
    rec('L9b.nexus-concludes-it-as-rejected-non-clean-evidence', r2.ok && r2.data.resumed[0].disposition === 'evidence-rejected' && (await runsOf(pid)).length === 1, r2.ok ? { disposition: r2.data.resumed[0].disposition } : r2)
  }

  // ═══ L10. the REAL N03 snapshot store and its materialization feed the real Sentry import (permissions across the read-only Lima mount, internal links, exclusions) ═══
  {
    const Snapshot = require(NX + 'snapshot.cjs')
    const ws = join(D, 'ws'); mkdirSync(join(ws, 'src'), { recursive: true })
    writeFileSync(join(ws, 'src/a.js'), 'module.exports = 1\n'); writeFileSync(join(ws, 'src/b.js'), "require('./a')\n"); writeFileSync(join(ws, 'README.md'), '# real snapshot\n'); writeFileSync(join(ws, 'run.log'), 'noise\n')
    mkdirSync(join(ws, 'node_modules/dep'), { recursive: true }); writeFileSync(join(ws, 'node_modules/dep/i.js'), 'x\n')
    require('node:fs').symlinkSync('src/a.js', join(ws, 'link-a'))
    const snapDir = join(D, 'snapshots'); const snap = Snapshot.captureSnapshot({ root: ws, storeDir: snapDir, git: false })
    const vReal = mkVerifier({ candidates: Integration.createSnapshotCandidateSource({ snapshotsDir: snapDir }) })
    const ctx = newFeature(vReal, 1)
    const cand = { candidateId: 'cand_' + sha(snap.snapshotDigest), snapshotDigest: snap.snapshotDigest, manifestDigest: null }
    const r = await vReal.verify({ featureId: ctx.f, taskId: ctx.ts[0].taskId, attemptId: ctx.ts[0].attemptId, candidate: cand, prompt: 'p' })
    const rv = r.ok ? ledger.view(ctx.f).revisions[r.data.revisionId] : null
    rec('L10.real-snapshot-materialization-is-imported-by-the-real-sentry', r.ok && r.data.disposition === 'evidence-accepted' && rv && rv.hashMatches === true, r.ok ? { disposition: r.data.disposition, hashMatches: rv && rv.hashMatches } : r)
  }

  const operatorAfter = operatorSnapshot(); results.operatorAfter = operatorAfter
  rec('isolation.operator-state-unchanged', operatorBefore !== undefined && operatorAfter !== undefined && operatorBefore.digest === operatorAfter.digest && operatorBefore.count === operatorAfter.count, { before: operatorBefore, after: operatorAfter })
  results.brokerCommandCounts = brokerLog.reduce((m, e) => ((m[e.command] = (m[e.command] ?? 0) + 1), m), {})
  results.cliStats = cli.stats()
} catch (e) {
  rec('harness.error', false, { message: String(e && e.stack ? e.stack : e).slice(0, 900) })
} finally {
  try { await server.stop() } catch {}
  try { await client.stop() } catch {}
  try { sh(`case "${GUEST_DIR}" in /tmp/nexus-sentry-lima-*) rm -rf "${GUEST_DIR}";; esac`); results.guestCleanedUp = true } catch (e) { results.guestCleanedUp = String(e.message) }
  try { rmSync(join(REAL_HOME, `nexus-sentry-lima-${stamp}`), { recursive: true, force: true }); rmSync(D, { recursive: true, force: true }); results.hostCleanedUp = true } catch (e) { results.hostCleanedUp = String(e.message) }
  results.passed = results.checks.filter((c) => c.ok).length; results.failed = results.checks.filter((c) => !c.ok).length
  writeFileSync(join(OUT, 'lima-results.json'), JSON.stringify(mask(results), null, 1))
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`)
  process.exit(results.failed === 0 ? 0 : 1)
}

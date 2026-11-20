// Nexus Nova ↔ Sentry P2 — DISPOSABLE macOS/Lima conformance run (findings, repair accounting, retest, final QA, feature acceptance). NOT part of the production lane (needs a Lima VM and a built Sentry tree).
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
  // Primary isolation evidence: a read-only digest of the operator's own Sentry runtime database inside the guest and of its directory listing (the Desktop may be
  // closed, in which case a CLI snapshot is impossible). The host CLI snapshot below is the fallback when a Desktop is running.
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

import { readdirSync, readFileSync as rf } from 'node:fs'
const shared = await import(SRC + '/packages/shared/dist/index.js')
const MARK = /BUG:(critical|high|medium|low|info):(confirmed|strong|probable|speculative):([a-z0-9-]+)/
function markers(root) {
  const out = []
  const walk = (rel) => { for (const e of readdirSync(rel ? root + '/' + rel : root, { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(r) } else if (e.isFile()) { let t; try { t = rf(root + '/' + r, 'utf8') } catch { continue } t.split('\\n').forEach((line, i) => { const m = MARK.exec(line); if (m) out.push({ path: r, line: i + 1, severity: m[1], confidence: m[2], name: m[3] }) }) } } }
  walk('')
  return out.sort((a, b) => (a.path + a.name < b.path + b.name ? -1 : 1))
}
const stamp = () => new Date().toISOString()
function wrap(base) {
  return new Proxy(base, { get(t, p) {
    if (p === 'run') return async function* (request) {
      const rt = request.task && request.task.context && request.task.context.retest
      const items = rt && Array.isArray(rt.items) ? rt.items : []
      const found = markers(request.workspace.runtimePath)
      for await (const ev of t.run(request)) {
        if (ev.type === 'finding.submitted') continue
        yield ev
        if (items.length && ev.type === 'tool.completed') {
          let mode = 'normal'; try { mode = rf(CTRL + '/retest-mode', 'utf8').trim() } catch {}
          if (mode !== 'silent') for (const it of items) {
            const m = /Defect ([a-z0-9-]+) in/.exec(it.title || ''); const still = Boolean(m && found.some((f) => f.name === m[1]))
            yield { schemaVersion: 1, eventId: shared.createHarnessEventId(), agentRunId: request.agentRunId, timestamp: stamp(), type: 'agent.message', message: '[' + (still ? 'failed' : 'passed') + '] Retest #' + it.n + ': ' + it.title + ' — marker check: ' + (still ? 'still present' : 'gone') }
          }
        }
        if (!items.length && ev.type === 'evidence.submitted') for (const f of found) yield { schemaVersion: 1, eventId: shared.createHarnessEventId(), agentRunId: request.agentRunId, timestamp: stamp(), type: 'finding.submitted', finding: { schemaVersion: 1, id: shared.createFindingId(), qaRunId: request.qaRunId, agentRunId: request.agentRunId, sourceAgentStackId: request.agentStackId, category: 'logic', title: 'Defect ' + f.name + ' in ' + f.path, severity: f.severity, confidence: f.confidence, description: 'The code at ' + f.path + ':' + f.line + ' misbehaves (' + f.name + ').', expectedBehavior: 'correct behavior', actualBehavior: 'defect ' + f.name, locations: [{ relativePath: f.path, startLine: f.line }], evidenceIds: [ev.evidence.id], reproductionSteps: ['run the module', 'observe ' + f.name], createdAt: stamp() } }
      }
    }
    const v = t[p]; return typeof v === 'function' ? v.bind(t) : v
  } })
}
const origRun = eng.RunCoordinator.prototype.run
eng.RunCoordinator.prototype.run = function (projectId, options) {
  const m = /E2E-SCENARIO:([a-z-]+)/.exec((options && options.instructions) || '')
  const scenario = m ? m[1] : 'success'
  this.registry = eng.createFakeHarnessRegistry(scenario === 'hold' ? 'timeout' : scenario === 'findings' ? 'success' : scenario)
  for (const reg of this.registry.list()) { const orig = reg.createAdapter; reg.createAdapter = async (c) => wrap(await orig(c)) }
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
const mkVerifier = (o = {}) => Verifier.createSentryVerifier({ cli, ledger, candidates: o.candidates || store, importRoot: IMPORT_ROOT, journal, runtimeProbe: probe, allowFakeEvidence: true, skipAgentReadiness: true, agents: o.agents || ['opencode'], timing: { pollMs: 400, monitorDeadlineMs: 120000, settleMs: 800, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4, runTimeoutMs: 600000, ...(o.timing || {}) }, faultPoint, ...o.extra })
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

  // ═════════════════════════════════════ P2: findings → bounded repair → retest, over the REAL CLI → broker → Lima runtime ═════════════════════════════════════
  const BUG = 'module.exports = 1 // BUG:high:strong:null-deref\n'
  const FIXED = 'module.exports = 1\n'
  const viewOf = (ctx) => ledger.view(ctx.f)
  const findingsBy = (ctx, name) => Object.values(viewOf(ctx).findings).filter((f) => f.title.includes(name))
  const keyOf = (t) => t.taskId + '/' + t.attemptId
  const retestRuns = async (projectId) => { const out = []; for (const r of await runsOf(projectId)) { const s = await cli.runShow(r.runId); if (s.kind === 'ok' && s.data.run.configuration && s.data.run.configuration.retest) out.push({ runId: r.runId, status: r.status, retest: s.data.run.configuration.retest }) } return out }
  const setRetestMode = (m) => sh(`mkdir -p ${GUEST_CTRL} && printf %s ${m} > ${GUEST_CTRL}/retest-mode`)
  async function defect(vv, files = {}) {
    const ctx = newFeature(vv, 1)
    const c0 = store.candidate({ ...BASE(), 'src/bug.js': BUG, ...files })
    const r = await verify(vv, ctx, 0, c0, { prompt: 'build the module' })
    if (!r.ok) throw new Error('defect scan failed: ' + JSON.stringify(r).slice(0, 300))
    accept(vv, ctx, 0)
    return { ctx, c0, files: { ...BASE(), 'src/bug.js': BUG, ...files } }
  }
  async function repair(vv, ctx, findingKeys, files, changedPaths = ['src/bug.js']) {
    const base = viewOf(ctx).baseline.attemptKey
    const st = vv.startRepairCycle({ featureId: ctx.f, findingKeys, baseAttemptKey: base, allowanceDigest: sha('allow'), briefDigest: sha('brief') }); if (!st.ok) throw new Error('cycle refused ' + JSON.stringify(st))
    const cycle = viewOf(ctx).repair.cycles.length
    const task = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; vv.registerTask(ctx.f, task.taskId); vv.bindRepairTask({ featureId: ctx.f, cycle, taskId: task.taskId, workspaceDigest: sha('ws') })
    const cand = store.candidate(files)
    vv.recordRepairCandidate({ featureId: ctx.f, cycle, candidate: cand, changedPaths, diffDigest: sha('d'), violations: [] })
    const r = await vv.verify({ featureId: ctx.f, taskId: task.taskId, attemptId: task.attemptId, candidate: cand, prompt: 'repair' })
    if (!r.ok) throw new Error('repair verify failed ' + JSON.stringify(r).slice(0, 300))
    vv.accept({ featureId: ctx.f, taskId: task.taskId, attemptId: task.attemptId, n03: { outcome: 'passed', verdictDigest: sha('v' + task.taskId) } })
    vv.endRepairCycle({ featureId: ctx.f, cycle, outcome: 'verified', reason: 'accepted', attemptKey: keyOf(task) })
    return { task, cand, key: keyOf(task), verify: r }
  }
  setRetestMode('normal')
  const vp = mkVerifier()

  // LP1. a clean, finding-free scan with complete agent coverage
  {
    const ctx = newFeature(vp, 1)
    const r = await verify(vp, ctx, 0, store.candidate(BASE()), { prompt: 'a clean build' })
    const a = attemptOf(vp, ctx, 0)
    rec('LP1.clean-scan-accepted-with-no-findings-and-complete-agent-coverage', r.ok && r.data.disposition === 'evidence-accepted' && viewOf(ctx).outstandingFindings.length === 0 && a.evidence.agents.length === a.plan.agents.length && a.evidence.agents.every((x) => x.status === 'completed'), r.ok ? { findings: viewOf(ctx).outstandingFindings.length, agents: a.evidence.agents.map((x) => x.status) } : r)
  }

  // LP2. a reproducible defect reported by the real Sentry runtime: stored per agent with every field, triaged by the policy
  const D1 = await defect(vp)
  {
    const f = findingsBy(D1.ctx, 'null-deref')
    rec('LP2.defect-reported-and-stored-with-agent-ids-severity-confidence-location-steps', f.length === 1 && f[0].sourceAgentStackId && /^find_/.test(f[0].findingId) && /^run_/.test(f[0].runId) && f[0].severity === 'high' && f[0].confidence === 'strong' && f[0].locations[0].path === 'src/bug.js' && f[0].locations[0].line === 1 && f[0].evidenceIds.length === 1 && f[0].reproductionSteps.length >= 1, f[0] && { agent: f[0].sourceAgentStackId, severity: f[0].severity, confidence: f[0].confidence, class: f[0].triage && f[0].triage.class })
    rec('LP2.triage-substantiated-actionable-and-no-merged-verdict', f[0].triage.class === 'actionable' && viewOf(D1.ctx).featureAccepted === null && vp.featureStatus(D1.ctx.f).data.state === 'needs-repair', { state: vp.featureStatus(D1.ctx.f).data.state })
  }

  // LP3. bounded repair → NEW revision → real retest on the repaired revision resolves the finding
  {
    const f0 = findingsBy(D1.ctx, 'null-deref')[0]; const rev0 = viewOf(D1.ctx).currentRevisionId
    const rp = await repair(vp, D1.ctx, [f0.key], { ...D1.files, 'src/bug.js': FIXED })
    const v1 = viewOf(D1.ctx)
    rec('LP3.repaired-candidate-imported-as-a-new-real-revision', v1.currentRevisionId !== rev0 && v1.attempts[rp.key].revisionId === v1.currentRevisionId && v1.revisions[v1.currentRevisionId].hashMatches === true, { revisions: Object.keys(v1.revisions).length })
    const t = await vp.retest({ featureId: D1.ctx.f, attemptKey: rp.key })
    rec('LP3.real-retest-resolves-the-finding', t.ok && t.data.accepted === true && t.data.verdicts[0].verdict === 'no_longer_reproduces' && viewOf(D1.ctx).findings[f0.key].state === 'resolved-by-retest', t.ok ? t.data.verdicts : t)
    const rr = await retestRuns(v1.projectId)
    rec('LP3.retest-ran-through-the-real-cli-on-the-current-revision-with-exact-items', rr.length === 1 && rr[0].retest.who === 'reporter' && rr[0].retest.items.length === 1 && rr[0].retest.items[0].findingId === f0.findingId && rr[0].retest.items[0].sourceRunId === f0.runId, rr.length && { who: rr[0].retest.who, items: rr[0].retest.items.length })
    const fb = viewOf(D1.ctx).findings[f0.key].retest
    rec('LP3.verdict-bound-to-run-revision-content-hash-and-finding-identity', fb && fb.revisionId === v1.currentRevisionId && fb.contentHash === v1.revisions[v1.currentRevisionId].contentHash && fb.runId === rr[0].runId, fb && { verdict: fb.verdict })
    const revs = await revisionsOf(v1.projectId)
    rec('LP3.retest-did-not-create-a-revision', revs.revisions.length === Object.keys(v1.revisions).length, { real: revs.revisions.length, ledger: Object.keys(v1.revisions).length })
    rec('LP3.a-resolved-finding-is-not-retested-again', (await vp.retest({ featureId: D1.ctx.f, attemptKey: rp.key })).code === 'NO_FINDINGS_TO_RETEST', {})
  }

  // LP4. still reproduces; LP5. cannot_tell; LP6. regression introduced by the repair
  {
    const E = await defect(vp); const f0 = findingsBy(E.ctx, 'null-deref')[0]
    const rp = await repair(vp, E.ctx, [f0.key], { ...E.files, 'src/bug.js': 'module.exports = 2 // BUG:high:strong:null-deref\n' })
    const t = await vp.retest({ featureId: E.ctx.f, attemptKey: rp.key })
    rec('LP4.retest-still-reproduces-keeps-the-finding-open', t.ok && t.data.verdicts[0].verdict === 'still_reproduces' && viewOf(E.ctx).findings[f0.key].state === 'still-reproduces', t.ok ? t.data.verdicts : t)
    const recurring = Object.values(viewOf(E.ctx).findings).filter((f) => f.title.includes('null-deref') && f.key !== f0.key)
    rec('LP4.the-repaired-candidates-own-scan-reports-it-again-as-recurring', recurring.length >= 1 && recurring[0].triage.recurrence.kind === 'recurring', recurring.length && { kind: recurring[0].triage.recurrence.kind })

    const G = await defect(vp); const g0 = findingsBy(G.ctx, 'null-deref')[0]
    const rg = await repair(vp, G.ctx, [g0.key], { ...G.files, 'src/bug.js': FIXED })
    setRetestMode('silent')
    const tg = await vp.retest({ featureId: G.ctx.f, attemptKey: rg.key })
    setRetestMode('normal')
    rec('LP5.retest-cannot-tell-resolves-nothing', tg.ok && tg.data.verdicts[0].verdict === 'cannot_tell' && viewOf(G.ctx).findings[g0.key].state === 'retest-inconclusive', tg.ok ? tg.data.verdicts : tg)
    const tg2 = await vp.retest({ featureId: G.ctx.f, attemptKey: rg.key })
    rec('LP5.an-inconclusive-retest-can-be-asked-again-as-a-new-recorded-retest', tg2.ok && tg2.data.retestKey !== tg.data.retestKey && viewOf(G.ctx).findings[g0.key].state === 'resolved-by-retest', tg2.ok ? tg2.data.verdicts : tg2)

    const H = await defect(vp); const h0 = findingsBy(H.ctx, 'null-deref')[0]
    const rh = await repair(vp, H.ctx, [h0.key], { ...H.files, 'src/bug.js': FIXED, 'src/util.js': 'module.exports = 1 // BUG:critical:confirmed:off-by-one\n' }, ['src/bug.js', 'src/util.js'])
    const reg = findingsBy(H.ctx, 'off-by-one')[0]
    rec('LP6.regression-found-by-the-fresh-scan-of-the-repaired-candidate', reg && reg.triage.class === 'actionable' && reg.triage.recurrence.kind === 'introduced-by-repair', reg && { kind: reg.triage.recurrence.kind })
    const th = await vp.retest({ featureId: H.ctx.f, attemptKey: rh.key })
    rec('LP6.original-resolved-but-the-regression-stays-open', th.ok && viewOf(H.ctx).findings[h0.key].state === 'resolved-by-retest' && viewOf(H.ctx).findings[reg.key].state === 'outstanding' && vp.featureStatus(H.ctx.f).data.state === 'needs-repair', {})
  }

  // LP7. partial and failed scans; LP8. an oversized canonical result
  {
    for (const [label, note, want] of [['partial', 'E2E-SCENARIO:partial', 'evidence-rejected'], ['failed', 'E2E-SCENARIO:all-fail', 'evidence-rejected'], ['toolarge', 'E2E-EXPORT:toolarge', 'evidence-unavailable']]) {
      const vq = mkVerifier({ agents: label === 'partial' ? ['opencode', 'glm'] : ['opencode'], extra: { runNote: note } }); const ctx = newFeature(vq, 1)
      const r = await verify(vq, ctx, 0, store.candidate({ ...BASE(), 'src/bug.js': BUG }), { prompt: 'p' })
      rec('LP7.' + label + '-scan-is-not-usable-evidence-and-accepts-nothing', r.ok && r.data.disposition === want && r.data.usable === false && accept(vq, ctx, 0).ok === false && viewOf(ctx).featureAccepted === null, r.ok ? { disposition: r.data.disposition } : r)
    }
  }

  // LP9. stale evidence and ownership: a prior candidate is never retested; a revision moved behind Nexus's back stops everything before any retest
  {
    const S = await defect(vp); const s0 = findingsBy(S.ctx, 'null-deref')[0]; const oldKey = viewOf(S.ctx).baseline.attemptKey
    const rs = await repair(vp, S.ctx, [s0.key], { ...S.files, 'src/bug.js': FIXED })
    rec('LP9.a-prior-candidate-is-never-retested-against-later-code', (await vp.retest({ featureId: S.ctx.f, attemptKey: oldKey, findingKeys: [s0.key] })).code === 'STALE_CANDIDATE', {})
    const pid = viewOf(S.ctx).projectId; const ext = join(IMPORT_ROOT, 'external-' + stamp); mkdirSync(ext, { recursive: true }); writeFileSync(join(ext, 'x.js'), 'module.exports = "elsewhere"\n')
    const upd = await cli.projectUpdate(pid, ext)
    const before = (await retestRuns(pid)).length
    const t = await vp.retest({ featureId: S.ctx.f, attemptKey: rs.key })
    rec('LP9.a-revision-moved-outside-nexus-is-detected-and-no-retest-starts', upd.kind === 'ok' && !t.ok && t.code === 'SENTRY_PROJECT_CHANGED' && (await retestRuns(pid)).length === before && vp.featureStatus(S.ctx.f).data.state === 'held', { update: upd.kind, code: t.code })
  }

  // LP10. an ambiguous retest start after a lost connection: adopted by the exact item set when the run exists, held when nothing is visible, never replayed
  {
    const A1 = await defect(vp); const a0 = findingsBy(A1.ctx, 'null-deref')[0]
    const ra = await repair(vp, A1.ctx, [a0.key], { ...A1.files, 'src/bug.js': FIXED })
    drop.mode = 'after'
    const t1 = await vp.retest({ featureId: A1.ctx.f, attemptKey: ra.key })
    const pid = viewOf(A1.ctx).projectId
    rec('LP10a.response-lost-after-the-start-is-adopted-held-in-the-journal-until-released', !t1.ok && t1.code === 'TASK_HELD' && (await retestRuns(pid)).length === 1, { code: t1.code })
    journal.releaseAll()
    const t2 = await vp.retest({ featureId: A1.ctx.f, attemptKey: ra.key })
    rec('LP10a.continuing-completes-the-same-retest-without-a-second-start', t2.ok && t2.data.verdicts[0].verdict === 'no_longer_reproduces' && (await retestRuns(pid)).length === 1, t2.ok ? { runs: (await retestRuns(pid)).length } : t2)
    const B1 = await defect(vp); const b0 = findingsBy(B1.ctx, 'null-deref')[0]
    const rb = await repair(vp, B1.ctx, [b0.key], { ...B1.files, 'src/bug.js': FIXED })
    drop.mode = 'before'
    const u1 = await vp.retest({ featureId: B1.ctx.f, attemptKey: rb.key })
    const pidB = viewOf(B1.ctx).projectId
    const startsBefore = brokerLog.filter((e) => e.command === 'runs:start').length
    const u2 = await vp.retest({ featureId: B1.ctx.f, attemptKey: rb.key })
    rec('LP10b.nothing-visible-after-the-lost-start-is-held-and-never-replayed', !u1.ok && u1.code === 'HELD_FOR_OPERATOR' && !u2.ok && brokerLog.filter((e) => e.command === 'runs:start').length === startsBefore && (await retestRuns(pidB)).length === 0, { first: u1.code, second: u2.code })
    const eff = Object.values(viewOf(B1.ctx).effects).find((x) => x.kind === 'run-retest')
    vp.operatorResolve({ featureId: B1.ctx.f, opKey: eff.opKey, resolution: 'failed', operatorId: 'op_live', reason: 'verified in Sentry: no retest run exists' })
    journal.releaseAll()
    const u3 = await vp.retest({ featureId: B1.ctx.f, attemptKey: rb.key })
    rec('LP10b.after-the-operator-resolution-one-new-recorded-retest-completes', u3.ok && (await retestRuns(pidB)).length === 1 && Object.values(viewOf(B1.ctx).effects).filter((x) => x.kind === 'run-retest').length === 2, u3.ok ? {} : u3)
  }

  // LP11. the Controller crashes and restarts during a retest: the in-flight retest is adopted or held, one retest in Sentry, nothing stale
  {
    const K = await defect(vp); const k0 = findingsBy(K.ctx, 'null-deref')[0]
    const rk = await repair(vp, K.ctx, [k0.key], { ...K.files, 'src/bug.js': FIXED })
    faultAt = 'verifier:after-retest-call'
    let crashedOk = false; try { await vp.retest({ featureId: K.ctx.f, attemptKey: rk.key }) } catch (e) { crashedOk = Boolean(e.simulatedCrash) }
    crashed = false; generation = 'gen-' + (stamp + 'k'); writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const v2 = mkVerifier()
    const rc = await v2.recover(K.ctx.f)
    const pid = ledger.view(K.ctx.f).projectId
    rec('LP11.crash-after-the-start-call-is-reconciled-by-the-exact-item-set-and-resumed', crashedOk && rc.ok && (await retestRuns(pid)).length === 1 && ledger.view(K.ctx.f).findings[k0.key].state === 'resolved-by-retest', rc.ok ? { reconciled: rc.data.reconciled.length, resumed: rc.data.resumed.length } : rc)
    rec('LP11.no-lease-no-unresolved-effect-and-every-finding-triaged', ledger.view(K.ctx.f).lease === null && ledger.view(K.ctx.f).unresolvedEffects.length === 0 && Object.values(ledger.view(K.ctx.f).findings).every((f) => f.triage), {})
  }

  // the host generation changed in LP11: a verifier over the re-opened ledger
  const vq2 = mkVerifier()
  // LP12. a permission-only change: the same Sentry content hash, a different executable bit → not reused, imported as its own revision
  {
    const ctx = newFeature(vq2, 2); const files = { ...BASE(), 'scripts/run.sh': 'echo hi\n' }
    const m0 = await verify(vq2, ctx, 0, store.candidate(files), { prompt: 'add script' }); accept(vq2, ctx, 0)
    const m1 = await verify(vq2, ctx, 1, store.candidate(files, { exec: ['scripts/run.sh'] }), { prompt: 'make it executable' })
    const a0 = attemptOf(vq2, ctx, 0); const a1 = attemptOf(vq2, ctx, 1)
    rec('LP12.mode-only-change-is-not-a-reuse-of-the-revision-and-is-not-exempt', m0.ok && m1.ok && a1.expectedHash === a0.expectedHash && a1.modeDigest !== a0.modeDigest && a1.revisionId !== a0.revisionId && a1.profile !== 'deterministic-only' && viewOf(ctx).revisions[a1.revisionId].contentHash === viewOf(ctx).revisions[a0.revisionId].contentHash, m1.ok ? { profile: a1.profile } : m1)
  }

  // LP13. the final Full-depth verification of the feature, owner-backed, then acceptance (the N01 owner is stubbed here; the real owner is proven in the Foundation suite)
  {
    const F = await defect(vq2); const f0 = findingsBy(F.ctx, 'null-deref')[0]
    const fixed = { ...F.files, 'src/bug.js': FIXED }
    const rf = await repair(vq2, F.ctx, [f0.key], fixed)
    const t = await vq2.retest({ featureId: F.ctx.f, attemptKey: rf.key })
    for (const tk of [F.ctx.ts[0], rf.task]) journal.states.set(tk.taskId, 'complete')
    const comp = vq2.completeFeature({ featureId: F.ctx.f, authority: { kind: 'controller' } })
    const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }
    const bound = vq2.bindOwner({ featureId: F.ctx.f, ...owner, authority: { kind: 'controller' } })
    const early = vq2.acceptFeature({ featureId: F.ctx.f, authority: { kind: 'controller' }, ownerCandidate: store.candidate(fixed) })
    const revsBefore = (await revisionsOf(viewOf(F.ctx).projectId)).revisions.length
    const fin = await vq2.verifyFinal({ featureId: F.ctx.f })
    const revsAfter = (await revisionsOf(viewOf(F.ctx).projectId)).revisions.length
    const finRun = Object.values(viewOf(F.ctx).runs).find((x) => x.attemptKey === 'final/0')
    const finStatus = finRun && (await runsOf(viewOf(F.ctx).projectId)).find((x) => x.runId === finRun.runId)
    rec('LP13.retest-is-not-the-final-verification', t.ok && comp.ok && bound.ok && !early.ok && early.code === 'FINAL_QA_NOT_ACCEPTED', { early: early.code })
    rec('LP13.final-full-depth-scan-on-the-exact-final-candidate-without-an-unnecessary-revision', fin.ok && fin.data.profile === 'full-full' && fin.data.disposition === 'evidence-accepted' && finStatus && finStatus.depth === 'full' && revsBefore === revsAfter, fin.ok ? { depth: finStatus && finStatus.depth, revisions: [revsBefore, revsAfter] } : fin)
    rec('LP13.final-qa-effects-are-effects-of-the-owner-task', journal.log.effects.some((e) => e.taskId === owner.taskId && e.kind === 'sentry-run-start' && e.state === 'succeeded'), {})
    const refused = vq2.acceptFeature({ featureId: F.ctx.f, authority: { kind: 'controller' }, ownerCandidate: store.candidate(fixed) })
    journal.states.set(owner.taskId, 'complete')
    const accepted = vq2.acceptFeature({ featureId: F.ctx.f, authority: { kind: 'controller' }, ownerCandidate: store.candidate(fixed) })
    rec('LP13.feature-accepted-only-after-the-owner-task-completed-on-the-final-content', !refused.ok && accepted.ok && vq2.featureStatus(F.ctx.f).data.state === 'accepted', { refused: refused.code, status: vq2.featureStatus(F.ctx.f).data.state })
  }


  // ═════ LP14-LP16: a REAL Controller (Nova Foundation, real N01-N04, real router/executor wiring with the scripted DSH agent) driving the REAL Sentry runtime ═════
  {
    const A = require('../lib/NovaAdaptiveHarness.cjs'); const { H } = A
    const PRN = H.principals.ipc
    const BUGGYC = 'exports.add = (a, b) => a + b // BUG:high:strong:null-deref\n'; const FIXEDC = H.GOOD
    const scratchN = mkdtempSync(join(D, 'nova-')); let nn = 0
    const task = (c, taskId) => c.b.core.nova.parts().store.getTask({ kind: 'internal' }, taskId)
    const status = async (c, taskId) => H.must(c.b.api, 'getStatus', PRN, { taskId })
    async function bootLive(opts = {}) {
      const label = 'lp' + (++nn); const bridge = Integration.createSentryHoldBridge()
      const mode = { fix: FIXEDC, first: BUGGYC }
      const b = A.boot(scratchN, label, { novaExtra: { sentryHold: bridge }, simpleSteps: (r) => (/NEXUS REPAIR TASK/.test(r.text) ? [{ tools: [{ write: ['add.js', mode.fix] }] }] : [{ tools: [{ write: ['add.js', mode.first] }] }]) })
      const shadow = Integration.createSentryShadow({ core: b.core, holdBridge: bridge, cli, importRoot: join(IMPORT_ROOT, label), runtimeProbe: probe, allowFakeEvidence: true, skipAgentReadiness: true, triage: opts.triage, timing: { pollMs: 400, monitorDeadlineMs: 120000, settleMs: 800, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4, runTimeoutMs: 600000 } })
      const facade = Integration.createFoundationNovaFacade({ core: b.core, api: b.api, principal: PRN, workspace: b.d.workspace, scratchDir: scratchN })
      const featureId = shadow.registerFeature({ multiTask: true, principal: { kind: 'controller' } }).data.featureId
      return { b, shadow, facade, repair: shadow.createRepair(facade, opts.triage), mode, featureId }
    }
    async function firstTaskLive(c) {
      const s = await H.must(c.b.api, 'novaSubmit', PRN, { idempotencyKey: 'first-' + nn, workspace: c.b.d.workspace, prompt: A.FIX_PROMPT })
      const r = await c.b.api.novaRun(PRN, { taskId: s.taskId, expectedRevision: s.revision }); if (!r.ok) throw new Error('run: ' + JSON.stringify(r.error))
      const v = await c.b.api.novaVerify(PRN, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit'] }); if (v.data.verdict !== 'passed') throw new Error('verify: ' + JSON.stringify(v))
      const sv = await c.shadow.verifyTask({ taskId: s.taskId, featureId: c.featureId }); if (!sv.ok) throw new Error('sentry: ' + JSON.stringify(sv).slice(0, 300))
      const done = await c.b.api.novaComplete(PRN, { taskId: s.taskId, expectedRevision: (await status(c, s.taskId)).revision }); if (!done.ok) throw new Error('complete: ' + JSON.stringify(done.error))
      return s.taskId
    }
    const pidOf = (c) => c.shadow.view(c.featureId).projectId
    const allRuns = async (c) => (await runsOf(pidOf(c)))
    const retestsOf = async (c) => retestRuns(pidOf(c))

    // LP14. finding → bounded repair as a real Nova task (N02 budget, N03 verification, N04 completion) → fresh scan on a new revision → retest → final Full QA on the owner task → acceptance
    {
      const c = await bootLive(); await firstTaskLive(c)
      const f0 = Object.values(c.shadow.view(c.featureId).findings).find((f) => f.title.includes('null-deref'))
      const rev0 = c.shadow.view(c.featureId).currentRevisionId
      const out = await c.repair.settle({ featureId: c.featureId })
      const v1 = c.shadow.view(c.featureId); const cyc = v1.repair.cycles[0]
      rec('LP14.real-controller-repair-cycle-verified-and-settled', out.ok && JSON.stringify(out.data.steps.map((x) => x.outcome || x.stopped)) === '["verified","settled"]' && cyc && cyc.outcome === 'verified', out.ok ? out.data.steps : out)
      const rt = cyc && task(c, cyc.taskId)
      rec('LP14.repair-is-a-real-nova-task-n03-passed-n04-complete-with-its-own-n02-budget', rt && rt.state === 'complete' && rt.verifications.at(-1).verdict.outcome === 'passed' && rt.budgets.some((x) => x.parentBudgetId === null), rt && { state: rt.state })
      rec('LP14.repaired-candidate-got-a-new-real-revision-and-the-retest-resolved-the-finding', v1.currentRevisionId !== rev0 && v1.findings[f0.key].state === 'resolved-by-retest' && v1.findings[f0.key].retest.revisionId === v1.currentRevisionId, { state: v1.findings[f0.key].state })
      rec('LP14.retest-and-scans-are-n01-effects-and-sentry-ran-exactly-one-retest', rt && rt.effects.some((e) => e.kind === 'sentry-run-retest' && e.state === 'succeeded' && e.replay.policy === 'never') && (await retestsOf(c)).length === 1 && (await allRuns(c)).length === 3, { runs: (await allRuns(c)).length })
      const comp = c.shadow.completeFeature({ featureId: c.featureId, authority: { kind: 'controller' } })
      const owner = await c.shadow.createOwner({ featureId: c.featureId, workspace: c.b.d.workspace, api: c.b.api, principal: PRN })
      const early = await c.shadow.acceptFeature({ featureId: c.featureId, api: c.b.api, principal: PRN })
      const fin = await c.shadow.verifyFinal({ featureId: c.featureId })
      const finRun = Object.values(c.shadow.view(c.featureId).runs).find((x) => x.attemptKey === 'final/0'); const finLive = finRun && (await allRuns(c)).find((x) => x.runId === finRun.runId)
      rec('LP14.final-full-depth-scan-on-the-owner-task-and-a-retest-does-not-substitute-for-it', comp.ok && owner.ok && !early.ok && early.code === 'FINAL_QA_NOT_ACCEPTED' && fin.ok && fin.data.profile === 'full-full' && finLive && finLive.depth === 'full', { early: early.code, depth: finLive && finLive.depth })
      const acc = await c.shadow.acceptFeature({ featureId: c.featureId, api: c.b.api, principal: PRN })
      rec('LP14.feature-accepted-only-after-the-real-owner-task-completed-on-the-final-candidate', acc.ok && task(c, owner.data.taskId).state === 'complete' && c.shadow.verifier.featureStatus(c.featureId).data.state === 'accepted', acc.ok ? {} : acc)
      await c.b.core.dispose()
    }

    // LP15. a repair that exceeds its authorized N02 budget: recorded, escalated, never scanned
    {
      const c = await bootLive({ triage: { repair: { maxRequests: 1, maxTokens: 5 } } }); await firstTaskLive(c)
      const before = (await allRuns(c)).length
      const out = await c.repair.runCycle({ featureId: c.featureId })
      const v = c.shadow.view(c.featureId)
      rec('LP15.repair-over-its-authorized-budget-is-recorded-and-escalated', out.ok && out.data.outcome === 'budget-exceeded' && v.escalations.some((e) => e.code === 'repair-budget-exceeded' && !e.resolved) && c.shadow.verifier.featureStatus(c.featureId).data.state === 'held', out.ok ? { outcome: out.data.outcome } : out)
      rec('LP15.no-sentry-run-was-started-for-the-refused-repair-and-nothing-entered-the-baseline', (await allRuns(c)).length === before && v.accepted.length === 1, { before, after: (await allRuns(c)).length })
      await c.b.core.dispose()
    }

    // LP16. the Controller restarts during a repair: an open cycle that never produced a candidate is abandoned (never replayed); an uncertain scan start holds the real task, the cycle stays open, resumes once, no second scan
    {
      const c = await bootLive(); await firstTaskLive(c)
      const f0 = Object.values(c.shadow.view(c.featureId).findings).find((x) => x.title.includes('null-deref'))
      const base = c.shadow.view(c.featureId).baseline.attemptKey
      c.shadow.verifier.startRepairCycle({ featureId: c.featureId, findingKeys: [f0.key], baseAttemptKey: base })
      const blocked = await c.repair.runCycle({ featureId: c.featureId }); const nores = await c.repair.resumeCycle({ featureId: c.featureId }); const rec1 = await c.repair.recoverOpenCycle(c.featureId)
      rec('LP16a.open-cycle-after-a-restart-is-not-resumed-or-replayed-and-is-abandoned', blocked.code === 'CYCLE_OPEN' && nores.code === 'CYCLE_NOT_RESUMABLE' && rec1.ok && rec1.data.recovered && c.shadow.view(c.featureId).repair.cycles[0].outcome === 'abandoned', { blocked: blocked.code, resume: nores.code })
      const runsBefore = (await allRuns(c)).length; const execs = c.b.state.starts.length
      drop.mode = 'after'
      const held = await c.repair.runCycle({ featureId: c.featureId })
      const cyc = c.shadow.view(c.featureId).repair.cycles[1]
      rec('LP16b.lost-scan-response-holds-the-real-repair-task-and-leaves-the-cycle-open', held.ok && held.data.outcome === 'held' && held.data.code === 'TASK_HELD' && cyc.status === 'open' && (await status(c, cyc.taskId)).status === 'held', held.ok ? { outcome: held.data.outcome, code: held.data.code } : held)
      const insp = await c.b.api.novaInspectHold(PRN, { taskId: cyc.taskId }); const eh = insp.ok && insp.data.heldOperations.find((x) => x.kind === 'sentry-run-start')
      const st = await status(c, cyc.taskId)
      const res = eh && await c.b.api.novaResolveHold(PRN, { taskId: cyc.taskId, expectedRevision: st.revision, decisions: [{ opId: eh.opId, decision: 'confirm' }], release: true, reason: 'the run exists in Sentry under the Nexus nonce' })
      const back = await c.repair.resumeCycle({ featureId: c.featureId })
      const runs = await allRuns(c)
      rec('LP16b.real-hold-resolution-releases-it-and-the-cycle-resumes-without-rerunning-the-executor', Boolean(eh && eh.outcome === 'confirmed-completed') && res && res.ok && back.ok && back.data.outcome === 'verified' && c.b.state.starts.length === execs + 1, back.ok ? { outcome: back.data.outcome } : back)
      rec('LP16b.exactly-one-scan-of-the-repair-candidate-and-one-retest-ever-ran', runs.length === runsBefore + 2 && (await retestsOf(c)).length === 1, { before: runsBefore, after: runs.length })
      await c.b.core.dispose()
    }
  }


  // ═════ LP17. the orphaned-run assessment on the existing Lima runtime (no Sentry change, no database access): does it still reproduce, does Nexus hold, does recovery after the stale window complete? ═════
  {
    const ctx = newFeature(mkVerifier(), 2); const cand = store.candidate({ ...BASE(), 'src/restart.js': 'r\n' })
    let ticks = 0
    const vCrash = mkVerifier({ timing: { monitorDeadlineMs: 600000 }, extra: { runNote: 'E2E-SCENARIO:hold', faultPoint: (p) => { if (p === 'verifier:monitor-tick' && ++ticks === 2) crash(p) } } })
    let crashedOk = false; try { await vCrash.verify({ featureId: ctx.f, taskId: ctx.ts[0].taskId, attemptId: ctx.ts[0].attemptId, candidate: cand, prompt: 'p' }) } catch (e) { crashedOk = e.simulatedCrash === true }
    const pid = ledger.view(ctx.f).projectId
    const projState = async () => ((await cli.projectList()).data.projects.find((p) => p.projectId === pid) || {}).state
    const runtimeKill = async () => { sh(`pkill -9 -f '[n]exus-sentry-lima-${stamp}/fake-host.mjs' || true`); await new Promise((r) => setTimeout(r, 1500)); await client.start(); await service.pushRuntimeConfiguration().catch(() => undefined) }
    const stateBefore = await projState()
    // (a) the owner is killed (no lease release) and the runtime restarts within the 20 s window
    await runtimeKill()
    crashed = false; generation = 'gen-orphan-a-' + stamp; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const va = mkVerifier({ timing: { monitorDeadlineMs: 2500, cancelWaitMs: 3000, pollMs: 500 } })
    const ra = await va.recover(ctx.f)
    const run0 = (await runsOf(pid))[0]; const st0 = await cli.runStatus(run0.runId)
    rec('LP17a.defect-still-reproduces-the-orphaned-run-is-non-terminal-after-a-fast-restart', crashedOk && !C.TERMINAL_RUN.includes(run0.status) && ['agents_running', 'cancellation_requested'].includes(st0.data.status), { runList: run0.status, runStatus: st0.data.status })
    rec('LP17a.the-project-stays-locked-for-the-dead-run', stateBefore !== undefined && (await projState()) === 'locked_for_run', { before: stateBefore, now: await projState() })
    rec('LP17a.nexus-holds-never-concludes-and-reports-the-cancellation-as-not-terminal', ra.ok && ra.data.resumed.length === 1 && ra.data.resumed[0].ok === false && ra.data.resumed[0].code === 'CANCEL_NOT_TERMINAL' && va.view(ctx.f).holds.some((h) => h.reason === 'cancellation-not-terminal') && !Object.values(va.view(ctx.f).attempts)[0].conclusion, ra.ok ? { resumed: ra.data.resumed[0] } : ra)
    const startsBefore = brokerLog.filter((e) => e.command === 'runs:start').length
    const second = await va.verify({ featureId: ctx.f, taskId: ctx.ts[1].taskId, attemptId: ctx.ts[1].attemptId, candidate: store.candidate({ ...BASE(), 'src/second.js': 's\n' }), prompt: 'second' })
    rec('LP17a.nexus-starts-nothing-on-the-locked-project', !second.ok && brokerLog.filter((e) => e.command === 'runs:start').length === startsBefore && (await runsOf(pid)).length === 1, second.ok ? { unexpected: 'ok' } : { code: second.code })
    // (b) after the lease went stale, the next runtime boot terminalizes the run as interrupted
    await new Promise((r) => setTimeout(r, 22000))
    await runtimeKill()
    const after = (await runsOf(pid))[0]
    crashed = false; generation = 'gen-orphan-b-' + stamp; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const vb = mkVerifier({ timing: { monitorDeadlineMs: 20000, pollMs: 500 } })
    const rb = await vb.recover(ctx.f)
    rec('LP17b.after-the-stale-window-the-next-boot-terminalizes-the-run-and-unlocks-the-project', C.TERMINAL_RUN.includes(after.status) && after.status !== 'completed' && (await projState()) === 'ready', { status: after.status, project: await projState() })
    rec('LP17b.nexus-concludes-the-orphaned-attempt-as-rejected-non-clean-evidence-and-accepts-nothing', rb.ok && rb.data.resumed.some((x) => x.disposition === 'evidence-rejected') && vb.view(ctx.f).accepted.length === 0, rb.ok ? { resumed: rb.data.resumed.map((x) => x.disposition) } : rb)
    const third = await vb.verify({ featureId: ctx.f, taskId: ctx.ts[1].taskId, attemptId: ctx.ts[1].attemptId, candidate: store.candidate({ ...BASE(), 'src/second.js': 's\n' }), prompt: 'second' })
    rec('LP17b.the-feature-can-continue-on-the-same-project-after-recovery', third.ok && third.data.disposition === 'evidence-accepted', third.ok ? {} : { code: third.code })
  }

  // ═════ LP18. (P1 L2 scenario, kept) a three-task feature on the real runtime: A1 Full Fast, A2/A3 Targeted Fast on the exact derived diff with revision binding, the final Full Full on the existing revision ═════
  //  a three-task feature end to end: A1 Full Fast, A2/A3 Targeted Fast, final Full Full on the existing revision ═══
  {
    const vL = mkVerifier()
    const ctx = newFeature(vL, 3)
    const c1 = store.candidate(BASE())
    const r1 = await verify(vL, ctx, 0, c1)
    rec('LP18.A1-full-fast', r1.ok && r1.data.profile === 'full-fast' && r1.data.disposition === 'evidence-accepted', r1.ok ? { profile: r1.data.profile, disposition: r1.data.disposition, evidenceClass: r1.data.evidence.evidenceClass } : r1)
    const rv1 = vL.view(ctx.f).revisions[r1.data.revisionId]
    rec('LP18.nexus-computed-hash-equals-real-sentry-contentHash', rv1.hashMatches === true && rv1.contentHash === rv1.expectedHash, { hashMatches: rv1.hashMatches })
    const live = await revisionsOf(vL.view(ctx.f).projectId)
    rec('LP18.real-revision-list-matches-ledger', live.revisions.length === 1 && live.revisions[0].contentHash === rv1.contentHash && live.currentRevisionId === r1.data.revisionId, { count: live.revisions.length })
    accept(vL, ctx, 0)
    const c2 = store.candidate({ ...BASE(), 'src/m3.js': 'module.exports = 33\n', 'src/new.js': 'module.exports = "n"\n' })
    const r2 = await verify(vL, ctx, 1, c2)
    rec('LP18.A2-targeted-fast-exact-diff', r2.ok && r2.data.profile === 'targeted-fast' && JSON.stringify(attemptOf(vL, ctx, 1).plan.scope.paths) === JSON.stringify(['src/m3.js', 'src/new.js']) && r2.data.revisionId !== r1.data.revisionId, r2.ok ? { profile: r2.data.profile, disposition: r2.data.disposition, paths: attemptOf(vL, ctx, 1).plan.scope.paths } : r2)
    rec('LP18.A2-real-canonical-result-bound-to-A2-revision-and-scope', r2.ok && r2.data.usable === true && vL.view(ctx.f).revisions[r2.data.revisionId].hashMatches === true, {})
    accept(vL, ctx, 1)
    const c3 = store.candidate({ ...BASE(), 'src/m3.js': 'module.exports = 33\n', 'src/new.js': 'module.exports = "n"\n', 'src/m5.js': 'module.exports = 555\n' })
    const r3 = await verify(vL, ctx, 2, c3)
    rec('LP18.A3-next-revision-targeted-fast', r3.ok && r3.data.profile === 'targeted-fast' && attemptOf(vL, ctx, 2).baseline.candidateId === c2.candidateId, r3.ok ? { profile: r3.data.profile } : r3)
    accept(vL, ctx, 2)
    for (const t of ctx.ts) journal.states.set(t.taskId, 'complete')
    const comp = vL.completeFeature({ featureId: ctx.f, authority: { kind: 'controller' } }); rec('LP18.feature-completed-by-trusted-authority', comp.ok, {})
    const before = (await revisionsOf(vL.view(ctx.f).projectId)).revisions.length
    const fin = await vL.verifyFinal({ featureId: ctx.f })
    const after = (await revisionsOf(vL.view(ctx.f).projectId)).revisions.length
    rec('LP18.final-full-full-without-an-unnecessary-revision', fin.ok && fin.data.profile === 'full-full' && fin.data.disposition === 'evidence-accepted' && before === 3 && after === 3, { before, after, disposition: fin.ok && fin.data.disposition })
    const rs = await runsOf(vL.view(ctx.f).projectId); const statuses = new Map(rs.map((x) => [x.runId, x]))
    rec('LP18.four-runs-three-revisions-bound', rs.length === 4 && new Set(Object.values(vL.view(ctx.f).runs).map((r) => r.revisionId)).size === 3, { runs: rs.length })
    const depthOf = (runId) => statuses.get(runId).depth
    rec('LP18.real-run-depths-match-the-profiles', Object.values(vL.view(ctx.f).runs).map((r) => depthOf(r.runId)).join(',') === 'fast,fast,fast,full', Object.values(vL.view(ctx.f).runs).map((r) => depthOf(r.runId)))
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
  writeFileSync(join(OUT, 'lima-results-p2.json'), JSON.stringify(mask(results), null, 1))
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`)
  process.exit(results.failed === 0 ? 0 : 1)
}

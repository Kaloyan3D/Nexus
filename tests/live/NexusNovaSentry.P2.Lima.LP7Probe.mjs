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
  sh(`mkdir -p ${GUEST_CTRL} && printf %s normal > ${GUEST_CTRL}/retest-mode`)
  const BUG = 'module.exports = 1 // BUG:high:strong:null-deref\n'
  results.lp7 = {}
  for (const [label, note, agents] of [['partial-2-agents', 'E2E-SCENARIO:partial', ['opencode', 'glm']], ['transport-loss-first-of-2', 'E2E-SCENARIO:transport-loss', ['opencode', 'glm']], ['partial-1-agent-control', 'E2E-SCENARIO:partial', ['opencode']], ['all-fail-2-agents', 'E2E-SCENARIO:all-fail', ['opencode', 'glm']], ['success-2-agents-control', 'E2E-SCENARIO:success', ['opencode', 'glm']]]) {
    const vq = mkVerifier({ agents, extra: { runNote: note } }); const ctx = newFeature(vq, 1)
    const r = await verify(vq, ctx, 0, store.candidate({ ...BASE(), 'src/bug.js': BUG }), { prompt: 'p' })
    const view = ledger.view(ctx.f); const pid = view.projectId
    const att = Object.values(view.attempts)[0]
    const runs = await runsOf(pid)
    const dump = { label, note, requestedAgents: agents, verify: r.ok ? { disposition: r.data.disposition, usable: r.data.usable, evidence: r.data.evidence } : r, plannedAgents: att.plan.agents, ledgerEvidence: att.evidence && { outcome: att.evidence.outcome, accepted: att.evidence.accepted, reasons: att.evidence.reasons, agents: att.evidence.agents, facts: att.evidence.facts }, sentryRuns: [] }
    for (const run of runs) {
      const st = await cli.runStatus(run.runId); const res = await cli.runResult(run.runId); const show = await cli.runShow(run.runId)
      const doc = res.kind === 'ok' ? res.data.result : null
      const verdict = doc ? C.validateRunResult(doc, { runId: run.runId, projectId: pid, revisionId: att.revisionId, contentHash: view.revisions[att.revisionId].contentHash, mode: att.plan.mode, depth: att.plan.depth, paths: undefined, agents: att.plan.agents, nonce: null, allowFakeEvidence: true }) : null
      dump.sentryRuns.push({ runStatusCommand: st.kind === 'ok' ? st.data.status : st.kind, runListStatus: run.status, qaRunStatusInResult: doc && doc.qaRun.status, agentRuns: doc && doc.agentRuns.map((a) => ({ stack: a.agentStackId, status: a.status, failure: a.failure && a.failure.code, adapter: a.runtimeIdentity && a.runtimeIdentity.adapterId })), configuredAgentStackIds: doc && doc.qaRun.configuration.agentStackIds, showAgentRunCount: show.kind === 'ok' ? show.data.agentRuns.length : null, validatorOutcome: verdict && { accepted: verdict.accepted, outcome: verdict.outcome, reasons: verdict.reasons } })
    }
    rec('lp7.' + label + '.fixture-precondition-planned-agents-equal-requested', JSON.stringify(att.plan.agents) === JSON.stringify(agents), { planned: att.plan.agents, requested: agents })
    results.lp7[label] = dump
    console.log('LP7PROBE ' + label + ' ' + JSON.stringify(dump))
  }
  rec('lp7.probe-complete', true, {})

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
  writeFileSync(join(OUT, 'lima-lp7-probe.json'), JSON.stringify(mask(results), null, 1))
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`)
  process.exit(results.failed === 0 ? 0 : 1)
}

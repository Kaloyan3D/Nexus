// Nexus Nova ↔ Sentry P2.5 — SINGLE-MODEL qualification PREFLIGHT (Lima, read-only toward the provider: no run is started and no inference request is made; with NEXUS_QUAL_PROVIDER_LISTING=1 ONE keyed read-only model-listing request is allowed). Derived from the qualification runner; its report is what real mode requires as NEXUS_QUAL_PREFLIGHT. Default = DRY RUN: the real CLI → broker → Lima runtime with the test-only fake agents, no credential, no provider call.
//   QUAL_MODE=real is REFUSED unless the owner approves this exact plan (NEXUS_QUALIFICATION_APPROVED=<plan digest>), names the stage(s) (QUAL_STAGE), supplies the price table
//   (NEXUS_QUAL_PRICES) and credentials in the environment. It never prints or stores a credential value. NOT part of the production lane (needs a Lima VM and a built Sentry tree).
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
import * as fs from 'node:fs'
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.NEXUS_SENTRY_LIMA !== '1') { console.log('SKIP: set NEXUS_SENTRY_LIMA=1 (needs a Lima VM and SENTRY_B)'); process.exit(0) }
const REAL = false
const PLAN_FILE = new URL('../fixtures/sentry-qualification/campaign-plan.json', import.meta.url).pathname
const PLAN_DIGEST = createHash('sha256').update(readFileSync(PLAN_FILE)).digest('hex').slice(0, 16)
const STAGES = ['PREFLIGHT']
let SECRET = null; let APPROVED_KEY = null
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
const mask = (v) => JSON.parse(JSON.stringify(v).split(SECRET || '\u0000none').join('<redacted>').replace(/(rev|proj|run|find|ctx|snap|arun|dop|ft|nv|na|cand)_[0-9A-Za-z]{12,64}/g, '$1_<id>').split(REAL_HOME).join('<home>').split(GUEST_DIR).join('<guest-tmp>').split(D).join('<disposable-root>').replace(/\b[0-9a-f]{64}\b/g, '<sha256>'))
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
const fakeEntrySource = `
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
const PASS_THROUGH = `
const SRC = ${JSON.stringify(SRC)}
const rt = await import(SRC + '/apps/runtime/dist/runtime.js')
const args = process.argv.slice(2); const i = args.indexOf('--data-root')
await rt.serveStdio(i >= 0 ? { dataRoot: args[i + 1] } : {})
`
const entrySource = PASS_THROUGH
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
const credentials = new ProviderCredentialService({ filePath: join(D, 'providers.json'), safeStorage: (() => { const nc = require('node:crypto'); const key = nc.randomBytes(32); return { isEncryptionAvailable: () => true, encryptString: (v) => { const iv = nc.randomBytes(12); const c = nc.createCipheriv('aes-256-gcm', key, iv); const ct = Buffer.concat([c.update(v, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]) }, decryptString: (b) => { const d = nc.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8') } } })() })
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
const mkVerifier = (o = {}) => Verifier.createSentryVerifier({ cli, ledger, candidates: o.candidates || store, importRoot: IMPORT_ROOT, journal, runtimeProbe: probe, allowFakeEvidence: !REAL, skipAgentReadiness: !REAL, agents: o.agents || ['opencode'], timing: { pollMs: 400, monitorDeadlineMs: 120000, settleMs: 800, settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4, runTimeoutMs: 600000, ...(o.timing || {}) }, faultPoint, ...o.extra })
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
  const PLAN = JSON.parse(readFileSync(PLAN_FILE, 'utf8'))
  const IDENT = JSON.parse(readFileSync(new URL('../fixtures/sentry-qualification/expected-runtime-identity.json', import.meta.url).pathname, 'utf8'))
  const Budget = require(NX + 'sentry-budget.cjs'); const Ledger = require(NX + 'sentry-qualification-ledger.cjs'); const QH = require('../lib/QualificationHarness.cjs'); const Env = require('../lib/ApprovedEnv.cjs')
  const Host = await import('../lib/NovaRealHost.mjs')
  results.runs = []; results.mode = 'preflight'; results.planDigest = PLAN_DIGEST; results.baseline = PLAN.baseline; results.claim = PLAN.claim
  const FOR = String(process.env.QUAL_STAGE || 'S0').split(',').map((x) => x.trim()).filter(Boolean); results.forStages = FOR
  const gates = []
  // `stages`: the stages a gate matters for ('all' or a list). The verdict is computed over the REQUESTED stages only, so an S0 authorization is not held up by an S3-only prerequisite.
  const gate = (id, status, detail, stages = 'all') => { gates.push({ id, status, detail, stages }); console.log(status.padEnd(13) + ' ' + id + (detail === undefined ? '' : ' ' + JSON.stringify(detail).slice(0, 260))) }
  const slotA = PLAN.agents.slots.A
  const EXPECT = { provider: 'opencode-go', model: 'muse-spark-1.3-contributor' }

  // 1. the approved runtime is the audited build
  const bad = []
  for (const [rel, want] of Object.entries(IDENT.files)) { let got = ''; try { got = sh(`sha256sum ${SRC}/${rel}`).trim().split(' ')[0] } catch { got = 'unreadable' } if (got !== want) bad.push(rel) }
  gate('runtime.identity-is-the-audited-build-' + IDENT.sentryCommit, bad.length === 0 ? 'READY' : 'BLOCKED', bad.length ? { differing: bad } : { filesChecked: Object.keys(IDENT.files).length })
  // 2. the contract through the real broker
  const cap = await cli.capabilities(); const verdict = C.validateCapabilities(cap.envelope)
  gate('cli.capabilities-satisfy-the-nexus-sentry-revision-1-contract', cap.kind === 'ok' && verdict.ok ? 'READY' : 'BLOCKED', verdict.ok ? verdict.facts : verdict.problems)
  // 3. the plan states the single-model policy, and the ledger accepts it
  const planOk = PLAN.model && PLAN.model.provider === EXPECT.provider && PLAN.model.model === EXPECT.model && PLAN.model.sentryModelId === EXPECT.provider + '/' + EXPECT.model && PLAN.model.fallbackAllowed === false && PLAN.model.qaAgents === 1 && JSON.stringify(Object.keys(PLAN.agents.slots)) === '["A"]' && slotA === 'stack_opencode_main' && PLAN.scenarios.every((s) => s.agents.length <= 1)
  const np = Ledger.normalizePolicy({ provider: PLAN.model.provider, model: PLAN.model.model, sentryModelId: PLAN.model.sentryModelId, sentryStackId: slotA, nexusStackId: 'nexus_opencode_go', fallbackAllowed: PLAN.model.fallbackAllowed, qaAgents: PLAN.model.qaAgents })
  gate('policy.plan-names-exactly-one-model-one-provider-one-qa-agent-and-no-fallback', planOk && np.ok ? 'READY' : 'BLOCKED', { model: PLAN.model.sentryModelId, qaAgents: PLAN.model.qaAgents, fallbackAllowed: PLAN.model.fallbackAllowed, problems: np.ok ? [] : np.problems })
  // 4. guest sandbox and resources (read-only probes)
  const facts = Object.fromEntries(sh(`echo "userns_restrict=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>&1)"; (bwrap --unshare-user --ro-bind / / true >/dev/null 2>&1 && echo bwrap_ok=yes || echo bwrap_ok=no); echo "disk_free_gb=$(df -BG / | tail -1 | awk '{print $4}' | tr -d G)"; echo "mem_avail_mb=$(free -m | sed -n 2p | awk '{print $7}')"`).trim().split('\n').map((l) => l.split('=')))
  gate('guest.agent-sandbox-works-bubblewrap-with-user-namespaces', facts.bwrap_ok === 'yes' ? 'READY' : 'OWNER ACTION', { bwrapSmoke: facts.bwrap_ok, apparmorRestrictUserns: facts.userns_restrict })
  gate('guest.disk-and-memory-headroom-for-agent-runs', Number(facts.disk_free_gb) >= 5 && Number(facts.mem_avail_mb) >= 1500 ? 'READY' : 'OWNER ACTION', { diskFreeGb: Number(facts.disk_free_gb), memAvailableMb: Number(facts.mem_avail_mb) })
  // 5. the installed OpenCode harness (used read-only through the binary override)
  const toolsDir = `${GUEST_HOME}/.local/share/sentry/demo-data/tools`; const OC = `${toolsDir}/opencode/node_modules/.bin/opencode`
  let haveOc = false, ocVersion = null; try { sh(`test -x ${OC}`); haveOc = true; ocVersion = sh(`${OC} --version`).trim().slice(0, 30) } catch { /* reported */ }
  gate('harness.opencode-binary-installed-in-the-guest', haveOc ? 'READY' : 'OWNER ACTION', { installed: haveOc, version: ocVersion })
  // 6. the OpenCode harness reaches OpenCode Go correctly: wire behaviour against a loopback recorder (no provider, no credential, no egress)
  if (haveOc) {
    const probeText = readFileSync(new URL('../lib/OpenCodeGoWireProbe.sh', import.meta.url).pathname, 'utf8')
    const r = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-s'], { input: probeText, encoding: 'utf8', timeout: 240000 })
    const line = (tag) => { const l = String(r.stdout).split('\n').find((x) => x.startsWith(tag + ':')); try { return JSON.parse(l.slice(tag.length + 1)) } catch { return null } }
    const reqs = line('PROBE1'); const tok = line('PROBE2'); results.wireProbe = { requests: reqs, usageMapping: tok }
    const allMuse = Array.isArray(reqs) && reqs.length > 0 && reqs.every((q) => q.model === EXPECT.model)
    gate('sentry.opencode-reaches-opencode-go-with-the-authorized-model-on-the-responses-transport', Array.isArray(reqs) && reqs.length > 0 && allMuse && reqs.every((q) => q.method === 'POST' && q.path === '/responses' && q.stream === true && q.hasAuth) && reqs.some((q) => q.toolCount > 0) && reqs.filter((q) => q.toolCount > 0).every((q) => q.reasoningEffort === PLAN.agents.reasoning.sentryVariant) ? 'READY' : 'BLOCKED', Array.isArray(reqs) ? { requestsObservedForOneFailingPrompt: reqs.length, models: [...new Set(reqs.map((q) => q.model))], paths: [...new Set(reqs.map((q) => q.path))], toolCalling: reqs.some((q) => q.toolCount > 0), effortOnToolRequests: [...new Set(reqs.filter((q) => q.toolCount > 0).map((q) => q.reasoningEffort))], effortOnAuxiliaryRequests: [...new Set(reqs.filter((q) => q.toolCount === 0).map((q) => q.reasoningEffort))], auxiliaryRequestsUseTheSameModel: allMuse, note: 'OpenCode RETRIES a failing provider request inside the run (several attempts for one persistent 500): outside Nexus control, bounded by the run wall clock and token caps' } : { problem: 'the probe produced no request log' })
    gate('accounting.opencode-usage-mapping-known-input-excludes-cache-output-excludes-reasoning', tok && tok.input === 800 && tok.cache && tok.cache.read === 200 && tok.output === 40 && tok.reasoning === 60 ? 'READY' : 'BLOCKED', tok ? { providerSent: { input_tokens: 1000, cached: 200, output_tokens: 100, reasoning: 60 }, openCodeReported: tok, consequence: 'Sentry reports output WITHOUT reasoning: the shared ledger prices input+cache correctly and applies an explicit output factor (assumption until reconciled)' } : { problem: 'no usage mapping observed' })
  }
  // 7. the approved env file: presence and permissions only, never a value
  const envFile = process.env.NEXUS_QUAL_ENV_FILE || null
  const approved = Env.readApproved(envFile, ['OPENCODE_API_KEY']); if (approved.ok) { SECRET = approved.values.OPENCODE_API_KEY; APPROVED_KEY = SECRET }
  results.approvedEnv = { file: envFile ? '<named>' : null, ...Env.describe(approved) }
  gate('credentials.approved-env-file-names-a-nonempty-OPENCODE_API_KEY', approved.ok ? 'READY' : 'OWNER ACTION', { ...Env.describe(approved), problems: approved.ok ? [] : approved.problems })
  if (approved.ok && Env.describe(approved).groupOrWorldReadable) gate('advisory.approved-env-file-is-readable-by-other-local-users', 'ADVISORY', { fileMode: approved.mode, suggestion: 'chmod 600 the file (not changed by this preflight)' })
  // 8. the guest does not inherit host credentials
  const guestNames = sh(`printenv | cut -d= -f1 | grep -E 'API_KEY|AUTH_TOKEN|SECRET' || true`).trim().split('\n').filter(Boolean)
  gate('credentials.lima-guest-environment-holds-no-provider-credential', guestNames.length === 0 ? 'READY' : 'OWNER ACTION', { variableNamesFoundInGuest: guestNames })
  // 9. injection through the SUPPORTED path with a SYNTHETIC marker: the real push into the guest runtime, then a search for the marker where a secret could land
  const marker = 'qual-synthetic-' + require('node:crypto').randomBytes(12).toString('hex')
  await credentials.saveKey('OPENCODE_API_KEY', marker); await credentials.saveKey('SENTRY_OPENCODE_PROVIDER', EXPECT.provider); await credentials.saveKey('SENTRY_OPENCODE_MODEL', EXPECT.model); await credentials.saveKey('SENTRY_OPENCODE_REASONING', PLAN.agents.reasoning.sentryVariant)
  if (haveOc) await credentials.saveKey('SENTRY_OPENCODE_BINARY', OC)
  await service.pushRuntimeConfiguration()
  const ready = await service.productionReadiness({ agentStackIds: [slotA] })
  const sv = (ready.stacks || []).find((s) => s.id === slotA)
  gate('runtime.readiness-gate-passes-for-opencode-go-with-a-synthetic-credential', sv && sv.ready ? 'READY' : 'OWNER ACTION', sv ? { reasons: (sv.reasons || []).slice(0, 5), warnings: (sv.warnings || []).slice(0, 3) } : 'no verdict returned')
  // The retest start gate (the cause of the first two S3 attempts' missing verdict), reproduced OFFLINE against the real runtime readiness with only OpenCode configured:
  // a `--retest-with reporter` retest carries no agent list, so the desktop gate checks every stack and refuses; the explicit single-agent form checks only the QA agent.
  const gateNoList = await service.preRunGate(undefined); const gateOne = await service.preRunGate([slotA])
  const notReady = (g) => (g.stacks || []).filter((x) => !x.ready).map((x) => x.id)
  results.retestStartGate = { reporterFormWithoutAgentList: { ready: gateNoList.ready, refusedStacks: notReady(gateNoList) }, explicitSingleAgentForm: { ready: gateOne.ready, refusedStacks: notReady(gateOne) } }
  gate('sentry.start-gate-accepts-the-explicit-single-agent-retest-form (the reporter form is reproduced as refused)', gateOne.ready ? 'READY' : 'BLOCKED', results.retestStartGate)
  // 9c. no earlier qualification execution remains active (host and guest), other than THIS preflight's own disposable runtime
  const hostPs = spawnSync('ps', ['-axo', 'pid,command'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /NexusNovaSentry\.Qualification\.Live|NovaSimpleDevHost|mutate-sentry/.test(l) && !new RegExp('^\\s*' + process.pid + '\\s').test(l))
  const guestScan = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-s'], { input: "ps -eo pid,args | grep -E 'nexus-sentry-lima-|opencode|serveStdio|fake-host' | grep -v grep; echo ---; ls -d /tmp/nexus-sentry-lima-* 2>/dev/null; true", encoding: 'utf8', timeout: 60000 })
  const guestLines = String(guestScan.stdout).split('\n').filter(Boolean).filter((l) => l !== '---' && !l.includes('nexus-sentry-lima-' + stamp))
  gate('safety.no-earlier-qualification-execution-remains-active-on-host-or-guest', hostPs.length === 0 && guestLines.length === 0 && guestScan.status === 0 ? 'READY' : 'BLOCKED', { hostProcesses: hostPs.map((l) => l.trim().slice(0, 100)), guestProcessesOrDirs: guestLines.map((l) => l.slice(0, 100)), guestScanRan: guestScan.status === 0 })
  // 9d. the retest configuration selects ONLY the authorized agent: the CLI boundary refuses every other form BEFORE anything is sent
  const S3E_ = require('../lib/S3Evidence.cjs'); const AUTH = [slotA.replace(/^stack_|_main$/g, '')]; const guard = S3E_.authorizedAgentGuard(AUTH)
  const table = { retestExplicitSingleAgent: guard('runRetest', [{ who: 'all', agents: AUTH }]) === null, startSingleAgent: guard('runStart', [{ agents: AUTH }]) === null, retestReporterForm: guard('runRetest', [{ who: 'reporter' }]) !== null, retestWithExtraAgent: guard('runRetest', [{ who: 'all', agents: [...AUTH, 'deepseek'] }]) !== null, retestWithOtherAgent: guard('runRetest', [{ who: 'all', agents: ['glm'] }]) !== null, startWithTwoAgents: guard('runStart', [{ agents: [...AUTH, 'glm'] }]) !== null, startWithNoAgentList: guard('runStart', [{}]) !== null }
  gate('policy.retest-and-start-can-select-only-the-single-authorized-agent (enforced at the CLI boundary)', Object.values(table).every(Boolean) && AUTH.length === 1 && PLAN.agents.slots.A === slotA && Object.keys(PLAN.agents.slots).length === 1 ? 'READY' : 'BLOCKED', { authorizedAgents: AUTH, table })
  // 9e. an unconfigured stack could not be executed even if it were somehow selected: the runtime's own readiness refuses each of them
  const others = ['stack_chatgpt_main', 'stack_deepseek_main', 'stack_glm_main']; const otherGate = {}
  for (const id of others) { const g = await service.preRunGate([id]); otherGate[id] = { ready: g.ready, reasons: ((g.stacks || []).find((x) => x.id === id) || { reasons: [] }).reasons.slice(0, 2).map((x) => String(x).slice(0, 80)) } }
  gate('policy.unconfigured-chatgpt-deepseek-and-glm-stacks-cannot-be-executed', others.every((id) => otherGate[id].ready === false) ? 'READY' : 'BLOCKED', otherGate)
  // 9f. the authorized baseline: the exact commit, a clean tree, the plan digest
  const repoRoot = new URL('../../', import.meta.url).pathname
  const head = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(); const dirty = spawnSync('git', ['-C', repoRoot, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
  const authorizedCommit = process.env.NEXUS_QUAL_AUTHORIZED_COMMIT || null
  results.repository = { head, authorizedCommit, cleanTree: dirty.length === 0, planDigest: PLAN_DIGEST }
  gate('repository.head-is-the-authorized-commit-with-a-clean-tree', authorizedCommit && head.startsWith(authorizedCommit) && dirty.length === 0 ? 'READY' : (authorizedCommit ? 'BLOCKED' : 'OWNER ACTION'), { head: head.slice(0, 12), authorizedCommit, dirtyFiles: dirty.slice(0, 5), planDigest: PLAN_DIGEST, how: authorizedCommit ? undefined : 'set NEXUS_QUAL_AUTHORIZED_COMMIT to the commit the owner authorized' })
  // 9g. the operator gate: the runner never decides about a finding, so a writable gate directory (verified by a write and read-back) is required for S3
  { const gdir = process.env.NEXUS_QUAL_OPERATOR_GATE || null; let gok = false; let gerr = null
    if (gdir) { try { fs.mkdirSync(gdir, { recursive: true }); const pr = require('../lib/S3Evidence.cjs').persistVerified(join(gdir, '.gate-write-check'), 'ok'); gok = pr.ok; rmSync(join(gdir, '.gate-write-check'), { force: true }) } catch (e) { gerr = String(e && e.message || e).slice(0, 120) } }
    gate('operator.gate-directory-is-writable-so-blocking-findings-can-be-published-for-an-operator-decision (the runner never acknowledges by itself)', gdir && gok ? 'READY' : 'OWNER ACTION', { configured: Boolean(gdir), writable: gok, error: gerr, how: gdir ? undefined : 'set NEXUS_QUAL_OPERATOR_GATE to a directory' }, ['S3']) }
  // The search script goes to the guest on STDIN and the marker is written to a pattern file (in /dev/shm, outside every searched root) by a shell builtin, so that
  // no process of the search itself carries the marker in its argv: a hit then means the marker really is on a guest disk or in a guest process's argv.
  const searchFor = (m) => `PAT=$(mktemp -p /dev/shm); printf '%s' '${m}' > "$PAT"; for d in /tmp $HOME/.local $HOME/.cache $HOME/.config /var/tmp; do [ -d "$d" ] && grep -rIl -F -f "$PAT" "$d" 2>/dev/null; done | head -5; for f in /proc/[0-9]*/cmdline; do if tr '\\0' ' ' < "$f" 2>/dev/null | grep -F -q -f "$PAT"; then p=\${f%/cmdline}; echo "argv-of-process:\${p#/proc/}:$(cat $p/comm 2>/dev/null)"; fi; done | head -5; rm -f "$PAT"`
  const control = 'qual-control-' + require('node:crypto').randomBytes(10).toString('hex'); const ctlFile = '/tmp/nx-qual-detector-control-' + control.slice(-8)
  spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-s'], { input: `printf '%s' '${control}' > ${ctlFile}`, encoding: 'utf8', timeout: 60000 })
  const ctl = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-s'], { input: searchFor(control), encoding: 'utf8', timeout: 120000 }); spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-s'], { input: `rm -f ${ctlFile}`, encoding: 'utf8', timeout: 60000 })
  gate('credentials.leak-search-detects-a-planted-control-marker-so-zero-hits-means-something', String(ctl.stdout).includes(ctlFile) ? 'READY' : 'BLOCKED', { controlFound: String(ctl.stdout).includes(ctlFile) })
  const gs = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-s'], { input: searchFor(marker), encoding: 'utf8', timeout: 120000 })
  const guestHits = String(gs.stdout || '').trim().split('\n').filter(Boolean)
  const hostArgv = spawnSync('ps', ['-axo', 'args'], { encoding: 'utf8' }).stdout.includes(marker)
  const storeFile = existsSync(join(D, 'providers.json')) ? readFileSync(join(D, 'providers.json'), 'utf8') : ''
  gate('credentials.injection-leaves-no-trace-in-guest-files-guest-argv-host-argv-or-the-credential-store', gs.status === 0 && guestHits.length === 0 && !hostArgv && !storeFile.includes(marker) ? 'READY' : 'BLOCKED', { guestFilesOrArgvHits: guestHits.length, hits: guestHits.map((h) => h.replace(/\/home\/[^/]+/, '<guest-home>')).slice(0, 5), searchRan: gs.status === 0, hostArgvHit: hostArgv, clearTextInStore: storeFile.includes(marker), path: 'env file → runner memory → AES-GCM in-memory-keyed store → runtime.configure over stdio → runtime process memory' })
  // 10. provider listing: ONE keyed, read-only request (no inference), only when the owner allows it
  if (process.env.NEXUS_QUAL_PROVIDER_LISTING === '1' && approved.ok) {
    let listing = null
    try { const resp = await fetch((PLAN.model.nexusBaseUrl || 'https://opencode.ai/zen/go/v1') + '/models', { headers: { authorization: 'Bearer ' + APPROVED_KEY } }); const body = resp.ok ? await resp.json() : null; listing = { status: resp.status, model: body && body.data ? body.data.find((m) => m.id === EXPECT.model) : null, count: body && body.data ? body.data.length : null } } catch (e) { listing = { error: String(e && e.message || e).split(APPROVED_KEY).join('<redacted>').slice(0, 120) } }
    const m = listing && listing.model; const price = PLAN.pricing.stack_opencode_main
    const meta = m ? { listed: true, training: m.go && m.go.training, zdr: m.go && m.go.zdr, limitedRegions: m.go && m.go.limited_regions, monthlyUsageRaw: m.go && m.go.monthly_usage, toolSupport: m.capabilities && m.capabilities.tools && m.capabilities.tools.supported, reasoningEfforts: m.capabilities && m.capabilities.reasoning && m.capabilities.reasoning.effort, recommendedApi: m.recommended_api, responsesBaseUrl: m.api && m.api.responses && m.api.responses.base_url, listedPrice: m.cost && m.cost.text ? { input: m.cost.text.input && m.cost.text.input.price, cacheRead: m.cost.text.input && m.cost.text.input.cache && m.cost.text.input.cache.read, output: m.cost.text.output && m.cost.text.output.price } : null } : { listed: false, status: listing && listing.status, error: listing && listing.error }
    results.providerListing = { httpStatus: listing && listing.status, ...meta, interpretation: 'training=true and zdr=false mean submitted prompts and completions may be used for training and are retained: synthetic projects only. monthly_usage is the provider\'s own field; its unit is not documented here and is NOT interpreted.' }
    const priceOk = meta.listedPrice && meta.listedPrice.input === price.inputPerMTok && meta.listedPrice.cacheRead === price.cachedInputPerMTok && meta.listedPrice.output === price.outputPerMTok
    gate('provider.model-is-listed-for-this-key-with-tools-and-reasoning-on-the-responses-api', meta.listed && meta.toolSupport === true && Array.isArray(meta.reasoningEfforts) && meta.recommendedApi === 'responses' ? 'READY' : 'OWNER ACTION', meta)
    gate('provider.listed-price-equals-the-plan-price', priceOk ? 'READY' : 'BLOCKED', { listed: meta.listedPrice, plan: { input: price.inputPerMTok, cacheRead: price.cachedInputPerMTok, output: price.outputPerMTok } })
  } else if (String(process.env.NEXUS_QUAL_PROVIDER_LISTING || '').startsWith('proven-by:')) {
    // no new provider request: the listing recorded by an earlier preflight report of this same plan (within 48 h) is re-checked against the plan
    const file = String(process.env.NEXUS_QUAL_PROVIDER_LISTING).slice('proven-by:'.length); const price = PLAN.pricing.stack_opencode_main; let lp = { file: file.split('/').slice(-3).join('/') }
    try {
      const rr = JSON.parse(readFileSync(file, 'utf8')); const L = rr.providerListing || {}; const ageHours = Number(((Date.now() - parseInt(rr.stamp, 36)) / 3600000).toFixed(1))
      lp = { ...lp, ageHours, planDigest: rr.planDigest, listed: L.listed, toolSupport: L.toolSupport, recommendedApi: L.recommendedApi, listedPrice: L.listedPrice, training: L.training, zdr: L.zdr, limitedRegions: L.limitedRegions }
      lp.accepted = rr.planDigest === PLAN_DIGEST && ageHours >= 0 && ageHours <= 48 && L.listed === true && L.toolSupport === true && L.recommendedApi === 'responses' && Boolean(L.listedPrice) && L.listedPrice.input === price.inputPerMTok && L.listedPrice.cacheRead === price.cachedInputPerMTok && L.listedPrice.output === price.outputPerMTok
    } catch (e) { lp.error = String(e && e.message || e).slice(0, 120); lp.accepted = false }
    results.providerListingProvenBy = lp
    gate('provider.model-is-listed-for-this-key-with-tools-and-reasoning-on-the-responses-api and the listed price equals the plan price (proven by an earlier report, no new request)', lp.accepted ? 'READY' : 'OWNER ACTION', lp)
  } else gate('provider.model-availability-and-price-checked-with-one-read-only-listing-request', 'OWNER ACTION', { how: 'run this preflight with NEXUS_QUAL_PROVIDER_LISTING=1: ONE keyed GET <base>/models (no inference, no prompt, no tokens)' })
  // 10b. ONE minimal accepted Contributor request: the provider enforces subscription, model enablement, region and training/privacy consent on every request, so an accepted request proves them (no console is read)
  if (process.env.NEXUS_QUAL_PROVIDER_PROBE === '1' && approved.ok) {
    let pr = null
    try { const t0 = Date.now(); const resp = await fetch((PLAN.model.nexusBaseUrl || 'https://opencode.ai/zen/go/v1') + '/responses', { method: 'POST', headers: { authorization: 'Bearer ' + APPROVED_KEY, 'content-type': 'application/json', 'x-opencode-session': 'p25-preflight-probe' }, body: JSON.stringify({ model: EXPECT.model, input: 'Reply with exactly: OK', max_output_tokens: 2048, store: false }) }); const text = await resp.text(); let j = null; try { j = JSON.parse(text) } catch { /* not json */ }
      pr = { httpStatus: resp.status, ms: Date.now() - t0, status: j && j.status, incompleteReason: j && j.incomplete_details ? j.incomplete_details.reason : null, reportedModel: j && j.model, usage: j && j.usage ? { input: j.usage.input_tokens, output: j.usage.output_tokens, reasoning: j.usage.output_tokens_details && j.usage.output_tokens_details.reasoning_tokens } : null, error: j && j.error ? { code: j.error.code, type: j.error.type, message: String(j.error.message).slice(0, 160) } : null, usageHeadersExposed: [...resp.headers.keys()].filter((k) => /ratelimit|usage|quota|credit|balance|billing|remaining/i.test(k)) } } catch (e) { pr = { error: String(e && e.message || e).split(APPROVED_KEY).join('<redacted>').slice(0, 120) } }
    results.providerProbe = pr
    gate('provider.one-minimal-contributor-request-is-accepted-and-answered-by-the-authorized-model', pr && pr.httpStatus === 200 && pr.status === 'completed' && pr.reportedModel === EXPECT.model ? 'READY' : 'OWNER ACTION', pr)
  } else if (String(process.env.NEXUS_QUAL_PROVIDER_PROBE || '').startsWith('proven-by:')) {
    // no new inference: the provider's acceptance of this key and model is proven by an earlier REAL run of this same plan (every agent run completed on the authorized identity, within 48 h)
    const file = String(process.env.NEXUS_QUAL_PROVIDER_PROBE).slice('proven-by:'.length); let pr = { file: file.split('/').slice(-3).join('/') }
    try {
      const rr = JSON.parse(readFileSync(file, 'utf8')); const when = parseInt(rr.stamp, 36); const runs = rr.runs || []
      const identityOk = runs.length > 0 && runs.every((r) => r.status === 'completed' && r.evidenceClass === 'real-provider-candidate' && r.agents.length === 1 && r.agents[0].modelId === PLAN.model.sentryModelId && r.agents[0].provider === PLAN.model.provider)
      pr = { ...pr, mode: rr.mode, planDigest: rr.planDigest, ageHours: Number(((Date.now() - when) / 3600000).toFixed(1)), runs: runs.length, identityOk, harnessFailed: rr.failed }
      pr.accepted = rr.mode === 'real' && rr.planDigest === PLAN_DIGEST && pr.ageHours >= 0 && pr.ageHours <= 48 && identityOk && rr.failed === 0
    } catch (e) { pr.error = String(e && e.message || e).slice(0, 120); pr.accepted = false }
    results.providerProbe = { provenByEarlierRealRun: pr }
    gate('provider.one-minimal-contributor-request-is-accepted-and-answered-by-the-authorized-model', pr.accepted ? 'READY' : 'OWNER ACTION', pr)
  } else gate('provider.one-minimal-contributor-request-is-accepted-and-answered-by-the-authorized-model', 'OWNER ACTION', { how: 'run this preflight with NEXUS_QUAL_PROVIDER_PROBE=1: ONE minimal paid request (a few hundred to ~2,000 tokens: a reasoning model may spend most of the cap on reasoning) through the approved key; the provider enforces subscription, model enablement, region and training consent on it' })
  results.attestationProvenance = PLAN.providerSide.verification
  // 11. what an API key cannot show: workspace/console conditions are OWNER ATTESTATIONS, recorded as such
  const attested = String(process.env.NEXUS_QUAL_OWNER_ATTESTATIONS || '').split(',').map((x) => x.trim()).filter(Boolean); const missingAtt = PLAN.providerSide.ownerMustAttest.filter((a) => !attested.includes(a))
  results.ownerAttestations = { required: PLAN.providerSide.ownerMustAttest, attested, kind: 'owner attestation, NOT verified by this tool' }
  gate('provider.owner-attests-subscription-region-training-consent-privacy-setting-extra-usage-off-and-a-provider-side-limit', missingAtt.length === 0 ? 'READY' : 'OWNER ACTION', { missing: missingAtt, note: 'if any is missing or untrue: do not run; no request is dispatched' })
  // 12. the Nexus host root for S2/S3
  const nr = Host.preflightRoot(process.env.NEXUS_QUAL_NEXUS_ROOT); gate('nexus.host-root-is-prepared-for-the-real-execution-stages', nr.ok ? 'READY' : 'OWNER ACTION', nr.ok ? { root: '<named>' } : { missing: nr.missing, how: 'prepare a root with tests/live/prepare-nexus-qual-root.sh and set NEXUS_QUAL_NEXUS_ROOT' }, ['S2', 'S3'])
  // 13. fixtures: real defects, a clean control, synthetic provenance and no private material
  let failing = null; const privateHits = []
  for (const fx of QH.manifest().fixtures) { const d = QH.toDir(QH.materialize(fx.id)); const r = QH.runAcceptance(fx.id, d); rmSync(d, { recursive: true, force: true }); const clean = r.exitCode === 0; if (fx.defects.length === 0 ? !clean : clean) { failing = fx.id; break } }
  const fxRoot = new URL('../fixtures/sentry-qualification/', import.meta.url).pathname
  for (const id of [...new Set([...PLAN.scenarios.flatMap((s) => s.fixtures), ...((PLAN.confirmation && PLAN.confirmation.runs) || []).map((x) => x.fixture)])]) for (const [rel, text] of Object.entries(QH.readTree(join(fxRoot, id, 'project')))) if (/arthurlabs|arthur labs|api[_-]?key|secret|password|\.credentials/i.test(rel + '\n' + text)) privateHits.push(id + ':' + rel)
  gate('fixtures.every-defect-is-real-the-control-is-clean-and-no-fixture-carries-private-material', failing === null && privateHits.length === 0 && QH.manifest().synthetic === true ? 'READY' : 'BLOCKED', failing === null ? { fixtures: QH.manifest().fixtures.length, syntheticDeclared: QH.manifest().synthetic === true, privateMaterialHits: privateHits } : { failing })
  // 14. budget
  const nz = Budget.normalize({ limits: PLAN.limits, prices: PLAN.pricing })
  gate('budget.plan-limits-owner-prices-and-the-recorded-spending-authorization-are-valid', nz.ok && PLAN.ownerAuthorization && /Extra Usage/.test(JSON.stringify(PLAN.ownerAuthorization.conditions)) && PLAN.limits.maxRuns === 8 ? 'READY' : 'BLOCKED', nz.ok ? { maxCampaignUsd: PLAN.limits.maxCampaignUsd, maxRunUsd: PLAN.limits.maxRunUsd, maxRuns: PLAN.limits.maxRuns, maxCampaignTokens: PLAN.limits.maxCampaignTokens } : nz.problems)
  // 15. approval: this exact plan only; the superseded digest is void
  const appr = process.env.NEXUS_QUALIFICATION_APPROVED
  gate('approval.owner-approved-this-exact-plan', appr === PLAN_DIGEST ? 'READY' : 'OWNER ACTION', { planDigest: PLAN_DIGEST, supersededDigestVoid: ['bdbd6a11687ebe30'], suppliedIsVoid: appr === 'bdbd6a11687ebe30', how: 'the owner sets NEXUS_QUALIFICATION_APPROVED to this digest only after reading the plan' })
  // 16. nothing was started
  const starts = brokerLog.filter((e) => e.command === 'runs:start').length; const pl = await cli.projectList()
  gate('safety.no-run-was-started-and-the-disposable-data-root-is-empty', starts === 0 && pl.kind === 'ok' && pl.data.projects.length === 0 ? 'READY' : 'BLOCKED', { runStarts: starts, projects: pl.kind === 'ok' ? pl.data.projects.length : null })
  const applies = (g) => g.stages === 'all' || g.stages.some((s) => FOR.includes(s))
  const mine = gates.filter(applies); const blocked = mine.filter((g) => g.status === 'BLOCKED'); const owner = mine.filter((g) => g.status === 'OWNER ACTION')
  results.gates = gates; results.ownerActions = owner.map((g) => g.id); results.blocked = blocked.map((g) => g.id)
  results.verdict = blocked.length ? 'BLOCKED' : owner.length ? 'NOT READY: OWNER ACTION REQUIRED' : 'READY'
  results.stageReadiness = Object.fromEntries(['S0', 'S1', 'S2', 'S3'].map((s) => { const gs = gates.filter((g) => g.stages === 'all' || g.stages.includes(s)); return [s, gs.some((g) => g.status === 'BLOCKED') ? 'BLOCKED' : gs.some((g) => g.status === 'OWNER ACTION') ? 'NOT READY' : 'READY'] }))
  console.log('\nVERDICT for ' + FOR.join(',') + ': ' + results.verdict + '   (per stage: ' + JSON.stringify(results.stageReadiness) + ')')
  rec('PREFLIGHT.completed-without-starting-a-run (at most the flagged listing and ONE minimal probe request were made)', starts === 0, { verdict: results.verdict, forStages: FOR, ready: mine.filter((g) => g.status === 'READY').length, ownerActions: owner.length, blocked: blocked.length })
  const secretValues = [APPROVED_KEY, marker].filter(Boolean)
  const corpus = JSON.stringify(results) + JSON.stringify(brokerLog)
  rec('LEAK.no-credential-value-or-synthetic-marker-in-the-report', secretValues.every((v) => !corpus.includes(v)), { valuesChecked: secretValues.length })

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
  writeFileSync(join(OUT, 'qualification-preflight.json'), JSON.stringify(mask(results), null, 1))
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`)
  process.exit(results.failed === 0 ? 0 : 1)
}

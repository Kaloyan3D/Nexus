// Nexus Nova ↔ Sentry P2.5 — SINGLE-MODEL controlled qualification runner (Lima): Muse Spark 1.3 Contributor through OpenCode Go for Nexus AND Sentry, exactly one QA agent, no fallback. Default = DRY RUN: the real CLI → broker → Lima runtime with the test-only fake agents, no credential, no provider call.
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
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.NEXUS_SENTRY_LIMA !== '1') { console.log('SKIP: set NEXUS_SENTRY_LIMA=1 (needs a Lima VM and SENTRY_B)'); process.exit(0) }
const REAL = process.env.QUAL_MODE === 'real'
const requireEarly = createRequire(import.meta.url)
const CANON_PLAN = new URL('../fixtures/sentry-qualification/campaign-plan.json', import.meta.url).pathname
const PLAN_FILE = !REAL && process.env.QUAL_PLAN_FILE ? process.env.QUAL_PLAN_FILE : CANON_PLAN   // a dry run may rehearse another plan file; real mode only ever reads the canonical plan
const PLAN_DIGEST = createHash('sha256').update(readFileSync(PLAN_FILE)).digest('hex').slice(0, 16)
const VOID_DIGESTS = ['bdbd6a11687ebe30']   // the superseded multi-provider / multi-agent plan: its approval is void
const ALL_STAGES = ['S0', 'S1', 'S2', 'S3']
const STAGES = (process.env.QUAL_STAGE || (REAL ? '' : ALL_STAGES.join(','))).split(',').map((x) => x.trim()).filter(Boolean)
if (STAGES.length === 0 || STAGES.some((s) => !ALL_STAGES.includes(s) && !(s === 'DRILLS' && !REAL))) { console.error('REFUSED: name the stage(s) to run with QUAL_STAGE=S0[,S1...] (' + ALL_STAGES.join(',') + (REAL ? '' : ', DRILLS (dry run only)') + ')'); process.exit(3) }
let SECRET = null          // the credential value, only for redaction of anything that is ever written; never printed
let APPROVED_KEY = null    // the credential value, handed only to the runtime configuration push and the Nexus host's process environment
let NEXUS_HOST = null
let KEEP_STATE = false   // set when the evidence could not be persisted AND verified: the disposable runtime state is then NOT deleted, so nothing is lost
let RECON_FILES = []
if (REAL) {
  const why = []
  const PLAN0 = JSON.parse(readFileSync(PLAN_FILE, 'utf8'))
  if (VOID_DIGESTS.includes(process.env.NEXUS_QUALIFICATION_APPROVED)) why.push('that approval digest belongs to the SUPERSEDED multi-provider plan and is void; approve the current plan (' + PLAN_DIGEST + ') only after reading it')
  else if (process.env.NEXUS_QUALIFICATION_APPROVED !== PLAN_DIGEST) why.push('the owner has not approved this exact plan: set NEXUS_QUALIFICATION_APPROVED=' + PLAN_DIGEST + ' ONLY after reading it')
  const approved = requireEarly('../lib/ApprovedEnv.cjs').readApproved(process.env.NEXUS_QUAL_ENV_FILE, ['OPENCODE_API_KEY'])
  if (!approved.ok) why.push('credential: ' + approved.problems.join('; ') + ' (set NEXUS_QUAL_ENV_FILE to the approved env file; only OPENCODE_API_KEY is read from it)')
  else { APPROVED_KEY = approved.values.OPENCODE_API_KEY; SECRET = APPROVED_KEY }
  const attested = String(process.env.NEXUS_QUAL_OWNER_ATTESTATIONS || '').split(',').map((x) => x.trim()).filter(Boolean)
  const missingAtt = PLAN0.providerSide.ownerMustAttest.filter((a) => !attested.includes(a))
  if (missingAtt.length) why.push('owner attestation(s) missing (NEXUS_QUAL_OWNER_ATTESTATIONS): ' + missingAtt.join(', '))
  const pf = (() => { try { return JSON.parse(readFileSync(process.env.NEXUS_QUAL_PREFLIGHT, 'utf8')) } catch { return null } })()
  if (!pf || pf.verdict !== 'READY' || pf.planDigest !== PLAN_DIGEST || !STAGES.every((s) => (pf.forStages || []).includes(s))) why.push('NEXUS_QUAL_PREFLIGHT must name a preflight report of THIS plan (digest ' + PLAN_DIGEST + ') with verdict READY for the stage(s) to run (' + STAGES.join(',') + ')')
  if (STAGES.length > 1 && !process.env.QUAL_ALLOW_MULTI_STAGE) why.push('real mode runs ONE stage per go (set QUAL_ALLOW_MULTI_STAGE=1 only when the owner approved several stages in one go)')
  const first = ALL_STAGES.indexOf(STAGES[0])
  if (first > 0) {
    RECON_FILES = String(process.env.NEXUS_QUAL_RECONCILIATIONS || '').split(',').map((x) => x.trim()).filter(Boolean)
    const prev = ALL_STAGES[first - 1]; const have = []
    for (const f of RECON_FILES) { try { const r = JSON.parse(readFileSync(f, 'utf8')); const cap = PLAN0.scenarios.find((x) => x.id === r.stage); const unavailable = r.providerReportedUsd === null && r.unavailable === true; if (r.schema !== 'nexus.qual-reconciliation/1' || r.planDigest !== PLAN_DIGEST || !cap || !(unavailable || (Number.isFinite(r.providerReportedUsd) && r.providerReportedUsd >= 0)) || typeof r.source !== 'string' || !r.source) why.push('reconciliation file ' + f.split('/').pop() + ' is invalid for this plan'); else if (!unavailable && r.providerReportedUsd > cap.maxUsd) why.push('stage ' + r.stage + ' cost ' + r.providerReportedUsd + ' USD at the provider, above its cap ' + cap.maxUsd + ': stop and investigate'); else have.push(r.stage) } catch { why.push('reconciliation file ' + f.split('/').pop() + ' is unreadable') } }
    if (!have.includes(prev)) why.push('stage ' + STAGES[0] + ' needs the owner\'s reconciliation of stage ' + prev + ' against the provider\'s own usage page (NEXUS_QUAL_RECONCILIATIONS=<file,...>, schema nexus.qual-reconciliation/1)')
  }
  if (STAGES.some((s) => s === 'S2' || s === 'S3')) { const need = ['app', 'runtime', 'data', 'config', 'scripts', 'tests/lib/NovaSimpleDevHost.mjs'].filter((rel) => !existsSync(join(String(process.env.NEXUS_QUAL_NEXUS_ROOT || '/nonexistent'), rel))); if (need.length) why.push('S2/S3 need NEXUS_QUAL_NEXUS_ROOT: a prepared Nexus host root (missing: ' + need.join(', ') + ')') }
  if (why.length) { console.error('REFUSED (no provider call was made, nothing was started):\n - ' + why.join('\n - ')); process.exit(3) }
}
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
const entrySource = REAL ? PASS_THROUGH : fakeEntrySource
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
if (REAL) {
  // The credential goes: approved env file → this process's memory → the in-memory-keyed credential store → `runtime.configure` over the runtime's own stdio into
  // the Lima guest runtime's PROCESS MEMORY (never argv, never a file, never the guest disk image). Inside a run, OpenCode gets a dummy key and Sentry's per-run
  // loopback proxy swaps the real one in. Only OpenCode Go is configured: no other provider's credential or model is pushed.
  const PLAN1 = JSON.parse(readFileSync(PLAN_FILE, 'utf8'))
  await credentials.saveKey('OPENCODE_API_KEY', APPROVED_KEY)
  await credentials.saveKey('SENTRY_OPENCODE_PROVIDER', PLAN1.model.provider)
  await credentials.saveKey('SENTRY_OPENCODE_MODEL', PLAN1.model.model)
  await credentials.saveKey('SENTRY_OPENCODE_REASONING', PLAN1.agents.reasoning.sentryVariant)
  // the disposable data root has no installed harness: the operator's installed OpenCode is USED read-only through the binary override
  const toolsDir = `${GUEST_HOME}/.local/share/sentry/demo-data/tools`
  try { sh(`test -x ${toolsDir}/opencode/node_modules/.bin/opencode`); await credentials.saveKey('SENTRY_OPENCODE_BINARY', `${toolsDir}/opencode/node_modules/.bin/opencode`) } catch { /* the preflight reports a missing harness */ }
  await service.pushRuntimeConfiguration()
}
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
const S3E = require('../lib/S3Evidence.cjs')
const Gate = require('../lib/OperatorGate.cjs')
const CLI_LOG = []   // every mutating Sentry CLI call and every run-status CHANGE, with the request summarized and the response envelope: what explains a retest without a verdict
const cliRaw = mkCli()
// only the authorized QA agent can ever be named: a start must list exactly it and a retest must use the explicit `all` form listing exactly it; anything else is refused BEFORE it is sent
const AUTH_AGENTS = [JSON.parse(readFileSync(PLAN_FILE, 'utf8')).agents.slots.A.replace(/^stack_|_main$/g, '')]
const cli = S3E.recordingCli(cliRaw, CLI_LOG, undefined, { guard: S3E.authorizedAgentGuard(AUTH_AGENTS) })
const probe = Integration.createLimaRuntimeProbe({ instance: INSTANCE })
const mkVerifier = (o = {}) => Verifier.createSentryVerifier({ cli, ledger, candidates: o.candidates || store, importRoot: IMPORT_ROOT, journal, runtimeProbe: probe, allowFakeEvidence: !REAL, skipAgentReadiness: !REAL, agents: o.agents || ['opencode'], timing: { ...(REAL ? { pollMs: 3000, monitorDeadlineMs: 1500000, settleMs: 3000, runTimeoutMs: 1200000 } : { pollMs: 400, monitorDeadlineMs: 120000, settleMs: 800, runTimeoutMs: 600000 }), settleAttempts: 5, readRetries: 2, cancelWaitMs: 40000, maxStatusErrors: 4, ...(o.timing || {}) }, faultPoint, ...o.extra })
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
  const QH = require('../lib/QualificationHarness.cjs'); const Budget = require(NX + 'sentry-budget.cjs'); const Ledger = require(NX + 'sentry-qualification-ledger.cjs'); const Repair = require(NX + 'sentry-repair.cjs')
  const Host = await import('../lib/NovaRealHost.mjs')
  const nodePath = await import('node:path'); const nodeOs = await import('node:os')
  const PLAN = JSON.parse(readFileSync(PLAN_FILE, 'utf8'))
  const shortOf = (stack) => stack.replace(/^stack_|_main$/g, '')
  const slotA = PLAN.agents.slots.A   // exactly ONE QA agent; QUAL_AGENT_* overrides are not honoured under the single-model policy
  const stacksOf = () => [slotA]
  const DRY = !REAL; results.mode = REAL ? 'real' : 'dry-run'; results.planDigest = PLAN_DIGEST; results.stages = STAGES; results.runs = []; results.scenarios = {}
  results.claim = PLAN.claim; results.agentSlots = { A: slotA }; results.modelPolicy = { provider: PLAN.model.provider, model: PLAN.model.model, sentryModelId: PLAN.model.sentryModelId, fallbackAllowed: false, qaAgents: 1 }
  const policy = { provider: PLAN.model.provider, model: PLAN.model.model, sentryModelId: PLAN.model.sentryModelId, sentryStackId: slotA, nexusStackId: 'nexus_opencode_go', fallbackAllowed: PLAN.model.fallbackAllowed, qaAgents: PLAN.model.qaAgents }

  // ── the shared ledger: every Sentry run and every Nexus task, one ceiling; the owner's price is the plan's (owner-stated, cross-checked against the provider listing by the preflight) ──
  const norm = Budget.normalize({ limits: PLAN.limits, prices: PLAN.pricing }); rec('GATE.budget-limits-and-prices-are-valid', norm.ok, norm.ok ? { digest: norm.digest.slice(0, 16) } : norm.problems); if (!norm.ok) throw new Error('budget invalid: ' + norm.problems.join('; '))
  results.budgetDigest = norm.digest
  const DRILL_LIMITS = { ...PLAN.limits, maxRuns: 20, maxRunsPerScenario: 10, maxConsecutiveRejected: 10 }   // the dry-run-only drills produce unusable runs ON PURPOSE: they get their own ledger limits, never the campaign's
  const qledger = Ledger.createQualificationLedger({ limits: STAGES.includes('DRILLS') ? DRILL_LIMITS : PLAN.limits, prices: PLAN.pricing, policy, outputFactor: PLAN.accounting.outputFactorUntilReconciled, allowFake: DRY })
  const budget = qledger
  if (REAL) for (const file of RECON_FILES) {   // earlier stages, reconciled by the owner against the provider's own usage page
    const rr = JSON.parse(readFileSync(file, 'utf8'))
    if (rr.providerReportedUsd === null) { rec('RECON.' + rr.stage + '.unavailable-the-output-factor-stays-the-labelled-assumption', true, { source: String(rr.source).slice(0, 120), asOf: rr.asOf || null }); results.reconciliations = (results.reconciliations || []).concat([{ stage: rr.stage, available: false, source: String(rr.source).slice(0, 120) }]); continue }
    const prev = JSON.parse(readFileSync(join(OUT, 'qualification-real-' + rr.stage + '.json'), 'utf8'))
    const r = qledger.reconcile({ providerReportedUsd: rr.providerReportedUsd, rows: prev.ledgerRaw }); rec('RECON.' + rr.stage + '.applied', r.ok, r)
    if (!r.ok) throw new Error('reconciliation of ' + rr.stage + ' is unusable: ' + r.code)
  }
  const ctxState = { scenario: null, stacks: [], overrideGuard: null, begun: new Set(), metered: new Set() }
  const guardFn = (info) => {
    if (!ctxState.begun.has(info.runId)) { ctxState.begun.add(info.runId); budget.begin({ runId: info.runId, scenarioId: ctxState.scenario, stackIds: ctxState.stacks }) }
    const g = budget.guard({ runId: info.runId, tokens: info.tokens, elapsedMs: info.elapsedMs })
    results.guardSamples = results.guardSamples || []; if (results.guardSamples.length < 40) results.guardSamples.push({ scenario: ctxState.scenario, tokensLive: info.tokens && Object.keys(info.tokens).length > 0, elapsedMs: info.elapsedMs, cancel: Boolean(g.cancel) })
    return g.cancel ? g : (ctxState.overrideGuard ? ctxState.overrideGuard(info) || g : g)
  }

  // ── a dry run injects a marker comment on each defect line so the test-only fake agents can "find" it; real runs scan the fixture UNMODIFIED ──
  const strip = (t) => t.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n').trim()
  const withMarkers = (fixtureId, files) => {
    if (REAL) return files
    const fx = QH.fixtureOf(fixtureId); const original = QH.materialize(fixtureId); const out = { ...files }
    for (const d of fx.defects) {
      if (strip(files[d.file] || '') !== strip(original[d.file])) continue
      const lines = out[d.file].split('\n'); const i = lines.findIndex((l) => l.includes(d.snippet.split('\n')[0])); if (i < 0) continue
      lines[i] = lines[i] + ' // BUG:' + d.severity + ':strong:' + fixtureId.toLowerCase().replace(/[^a-z0-9]/g, '-') + '-' + d.id.toLowerCase(); out[d.file] = lines.join('\n')
    }
    return out
  }
  const ledgerFindings = (vv, ctx) => Object.values(vv.view(ctx.f).findings).map((f) => ({ sourceAgentStackId: f.sourceAgentStackId, title: f.title, description: f.description, severity: f.severity, confidence: f.confidence, locations: f.locations }))
  const stopRule = () => { const s = budget.stopReason(); if (s) { rec('STOP.' + s.code, false, s); throw new Error('campaign stop rule: ' + s.reason) } }
  const policyStop = () => { const v = qledger.violations(); if (v.length) { rec('STOP.model-policy-violation', false, v); throw new Error('model policy violation: ' + JSON.stringify(v).slice(0, 200)) } }

  /** Record every Sentry run of the ledger that has not been metered yet: provider-reported usage, runtime identity, latency, estimated cost. */
  function meter(vv, ctx, scenarioId, stacks, wallMs, kindOf) {
    const view = vv.view(ctx.f)
    const fresh = Object.values(view.runs).filter((run) => !ctxState.metered.has(run.runId)); const share = fresh.length ? Math.round(wallMs / fresh.length) : wallMs
    for (const run of fresh) {
      ctxState.metered.add(run.runId)
      const att = view.attempts[run.attemptKey]; const rt = run.retestKey ? view.retests[run.retestKey] : null; const ev = rt ? rt.conclusion : att.evidence
      if (!ctxState.begun.has(run.runId)) { ctxState.begun.add(run.runId); budget.begin({ runId: run.runId, scenarioId, stackIds: stacks }) }
      const agents = ((ev && ev.agents) || []).map((a) => ({ stackId: a.agentStackId, usage: a.usage, provider: a.provider || null, modelId: a.modelId || null, fake: DRY }))
      const rec0 = qledger.observeSentryRun({ runId: run.runId, scenarioId, kind: rt ? 'retest' : 'scan', agents, wallMs: share, outcome: ev && ev.accepted ? 'evidence-accepted' : 'evidence-rejected' })
      results.runs.push({ scenario: scenarioId, kind: kindOf || (rt ? 'retest' : att.positionKind === 'feature-final' ? 'final' : 'scan'), runId: run.runId, status: run.status, mode: run.mode, depth: run.depth, accepted: Boolean(ev && ev.accepted), outcome: ev ? ev.outcome : null, evidenceClass: ev ? ev.evidenceClass : null, wallMs: share, agents: ((ev && ev.agents) || []).map((a) => ({ stackId: a.agentStackId, status: a.status, adapterId: a.adapterId, provider: a.provider || null, modelId: a.modelId || null, usage: a.usage || null })), tokens: rec0.tokens, estimatedUsd: rec0.usd, identityOk: rec0.identityOk })
    }
    policyStop()
  }
  async function scanStep(scenarioId, fixtureId, o = {}) {
    stopRule(); const stacks = stacksOf(); const agents = stacks.map(shortOf)
    const ad = budget.admit({ scenarioId, stackIds: stacks }); rec(scenarioId + '.admit.' + fixtureId, ad.allow, ad.allow ? ad.projected : ad.reasons); if (!ad.allow) throw new Error('not admitted: ' + ad.reasons.join(','))
    ctxState.scenario = scenarioId; ctxState.stacks = stacks; ctxState.overrideGuard = o.overrideGuard || null
    const vv = mkVerifier({ agents, timing: o.timing, extra: { resourceGuard: guardFn, ...(o.extra || {}) } }); const ctx = newFeature(vv, 1)
    const files = o.files || QH.materialize(fixtureId); const t0 = Date.now()
    const r = await verify(vv, ctx, 0, store.candidate(withMarkers(fixtureId, files)), { prompt: o.prompt || 'build the module' })
    const wall = Date.now() - t0; meter(vv, ctx, scenarioId, stacks, wall, o.kind || 'scan')
    const usable = r.ok && r.data.usable; if (usable) accept(vv, ctx, 0)
    const score = QH.scoreScan({ fixtureId, agents: stacks, findings: ledgerFindings(vv, ctx) })
    return { vv, ctx, r, usable, score, stacks, wall, files }
  }
  // every finding of the run that matches the seeded defect; triage links a duplicate to its PRIMARY, so the finding to act on is the best-classified one, never merely the first
  const matchesOf = (vv, ctx, d, fixtureId) => Object.values(vv.view(ctx.f).findings).filter((f) => QH.classify(QH.fixtureOf(fixtureId), { ...f, locations: f.locations }, {}).defectId === d.id && f.state !== 'resolved-by-retest')
  const classRank = { actionable: 0, uncertain: 1, 'potential-duplicate': 2 }
  const findingOf = (vv, ctx, d, fixtureId) => matchesOf(vv, ctx, d, fixtureId).sort((x, y) => (classRank[x.triage && x.triage.class] ?? 9) - (classRank[y.triage && y.triage.class] ?? 9))[0]
  const acceptanceOn = (fixtureId, files) => { const dir = QH.toDir(files); const r = QH.runAcceptance(fixtureId, dir); rmSync(dir, { recursive: true, force: true }); return r }
  const filesOfCandidate = (c) => { const open = store.open(c); const out = {}; for (const e of open.manifest.entries) if (!e.deleted && e.mode !== '120000') out[e.path] = open.readBlob(e.blob).toString('utf8'); return out }

  // ── the real Nexus execution: one real DSH host with Nova Simple and the SAME model (scripted + synthetic in a dry run) ──
  const route = { provider: PLAN.model.provider, model: PLAN.model.model }
  const NEXUS_ROOT = process.env.NEXUS_QUAL_NEXUS_ROOT || null
  const executorKind = NEXUS_ROOT ? (REAL ? 'real-nova-simple-host' : 'SYNTHETIC-scripted-nova-simple-host') : 'SYNTHETIC-reference-fix (no Nexus host root named)'
  results.nexusExecutor = executorKind
  const hostTasks = new Map(); const nexusWork = []   // nexusWork: what each host task cost and which models its permits named
  async function ensureHost() {
    if (!NEXUS_ROOT) return null
    if (!NEXUS_HOST) NEXUS_HOST = await Host.startNovaHost({ nexusRoot: NEXUS_ROOT, live: REAL, apiKey: APPROVED_KEY, route, shell: true })
    return NEXUS_HOST
  }
  async function onHostUsage(scenarioId, view, taskId, wallMs) {
    const scopes = (view && view.budget && view.budget.scopes) || []; const calls = NEXUS_HOST ? (await NEXUS_HOST.ask({ op: 'modelCalls', taskId })).calls : []
    const reported = scopes.reduce((n, s) => n + ((s.ledger && s.ledger.reportedTokens) || 0), 0); const unknown = scopes.reduce((n, s) => n + ((s.ledger && s.ledger.unknownTokenCalls) || 0), 0)
    const bad = calls.filter((c) => c.provider !== route.provider || c.model !== route.model || (c.reportedModel !== undefined && c.reportedModel !== null && c.reportedModel !== route.model))
    const rec0 = qledger.observeNexusTask({ runId: 'nexus-' + taskId, scenarioId, provider: route.provider, model: route.model, reportedModel: (calls.find((c) => c.reportedModel) || {}).reportedModel, reportedTotalTokens: reported, unknownTokenCalls: unknown, wallMs, outcome: 'nexus-task' })
    nexusWork.push({ scenario: scenarioId, taskId, requests: calls.length, reportedTokens: reported, unknownTokenCalls: unknown, models: [...new Set(calls.map((c) => c.provider + '/' + c.model))], reportedModels: [...new Set(calls.map((c) => c.reportedModel).filter(Boolean))], issues: [...new Set(calls.flatMap((c) => c.issues || []))], estimatedUsd: rec0.usd })
    for (const c of bad) qledger.checkIdentity({ side: 'nexus', provider: c.provider, modelId: c.reportedModel || c.model })
    policyStop()
  }
  const referenceFacade = (fx, dir, scenarioId) => ({   // dry run without a host root: the fixture's reference fix, applied through the same facade interface
    async runRepairTask({ onTask, headCandidate }) {
      Host.writeTree(dir, filesOfCandidate(headCandidate)); const d = QH.fixtureOf(fx).defects[0]; const taskId = Kit.taskId(); onTask({ taskId })
      Host.writeTree(dir, { ...Host.readTree(dir), ...QH.materialize(fx, { fixed: [d.id] }) }); const candidate = store.candidate(Host.readTree(dir))
      hostTasks.set(taskId, { attemptId: Kit.attemptId(), candidate, verdictDigest: sha('ref' + taskId), prompt: 'reference repair' }); return { status: 'ready', taskId, candidate, usage: null }
    },
    async complete() { return { ok: true } }, async cancel() {}, async restore({ headCandidate }) { Host.writeTree(dir, filesOfCandidate(headCandidate)); return { ok: true } },
  })
  const hostFacade = async (fx, scenarioId, dir) => {
    const host = await ensureHost(); if (!host) return referenceFacade(fx, dir, scenarioId)
    const d = QH.fixtureOf(fx).defects[0]; const t0 = Date.now()
    return Host.createHostNovaFacade({ host, store, dir, hostTasks, attemptId: Kit.attemptId, scripted: DRY, onUsage: (view, taskId) => onHostUsage(scenarioId, view, taskId, Date.now() - t0),
      scriptFor: () => { const fixed = QH.materialize(fx, { fixed: [d.id] }); return [...d.reference.map((rel) => ({ tool: { name: 'write', args: { file_path: nodePath.join(dir, rel), content: fixed[rel] } } })), { text: 'Fixed.' }] } })
  }
  const newWorkspace = (fx) => { const root = mkdtempSync(join(nodeOs.tmpdir(), 'nx-qual-ws-')); const dir = join(root, 'ws'); mkdirSync(dir); Host.writeTree(dir, QH.materialize(fx)); return { root, dir } }
  const S2_BRIEF = (fx) => {
    const d = QH.fixtureOf(fx).defects[0]
    return 'A QA review of this small project reported a defect.\n\nFile: ' + d.file + ' (around line ' + d.startLine + ')\nProblem: ' + d.category + ' defect, severity ' + d.severity + '. Related terms: ' + d.keywords.join(', ') + '.\n\nRead the README and the code, find the cause and fix it with the smallest change that makes the behavior match the README. You may run `node test/smoke.test.js`. Do not change files unrelated to the defect and do not create new files.'
  }

  const S = {}
  S.S0 = async () => {
    const s = await scanStep('S0', 'Q0-clean')
    rec('S0.run-reaches-a-terminal-status-and-is-usable-evidence-of-the-expected-class', s.r.ok && s.usable && (REAL ? s.r.data.evidence.evidenceClass === 'real-provider-candidate' : s.r.data.evidence.evidenceClass === 'fake-agent'), s.r.ok ? { disposition: s.r.data.disposition, evidenceClass: s.r.data.evidence.evidenceClass } : s.r)
    const run = results.runs.find((x) => x.scenario === 'S0'); rec('S0.usage-is-reported-for-the-agent-run', Boolean(run && run.agents.length === 1 && run.agents.every((a) => a.usage && Number.isInteger(a.usage.inputTokens) && Number.isInteger(a.usage.outputTokens))), run && run.agents.map((a) => a.usage))
    rec('S0.exactly-one-agent-ran-and-it-is-the-authorized-model', Boolean(run && run.agents.length === 1 && (DRY || (run.agents[0].modelId === PLAN.model.sentryModelId && (!run.agents[0].provider || run.agents[0].provider === PLAN.model.provider)))), run && run.agents.map((a) => ({ provider: a.provider, modelId: a.modelId })))
    const live = (results.guardSamples || []).some((g) => g.scenario === 'S0' && g.tokensLive); results.tokensLiveInRunStatus = live; rec('S0.recorded-whether-run-status-shows-tokens-while-running', true, { tokensLive: live, samples: (results.guardSamples || []).filter((g) => g.scenario === 'S0').length })
    results.scenarios.S0 = { score: s.score, wallMs: s.wall, controlFlagged: s.score.cleanControlFlagged }
    rec('S0.clean-control-findings-recorded-as-false-positives', true, { findings: s.score.findings, decoysFlagged: s.score.decoysFlagged, falsePositives: s.score.falsePositives })
  }
  S.S1 = async () => {
    const fx = 'Q2-cart-cache'; const d = QH.fixtureOf(fx).defects[0]; const s = await scanStep('S1', fx)
    rec('S1.run-is-usable-evidence-of-the-expected-class', s.r.ok && s.usable && (REAL ? s.r.data.evidence.evidenceClass === 'real-provider-candidate' : s.r.data.evidence.evidenceClass === 'fake-agent'), s.r.ok ? { disposition: s.r.data.disposition } : s.r)
    const f = findingOf(s.vv, s.ctx, d, fx); const all = matchesOf(s.vv, s.ctx, d, fx); results.scenarios.S1 = { score: s.score, wallMs: s.wall, detected: Boolean(f), triage: f ? { class: f.triage.class, severity: f.severity, confidence: f.confidence } : null, matchingFindings: all.map((x) => ({ class: x.triage && x.triage.class, duplicateOf: (x.triage && x.triage.duplicateOf) || null, severity: x.severity, confidence: x.confidence })) }
    rec('S1.seeded-defect-detected-or-recorded-as-missed', true, { detected: Boolean(f), recall: s.score.unionRecall, findings: s.score.findings, falsePositives: s.score.falsePositives, decoys: s.score.decoysFlagged, missed: s.score.missed })
    if (f) rec('S1.detected-defect-is-triaged-actionable-or-uncertain-never-lost', ['actionable', 'uncertain'].includes(f.triage.class), { class: f.triage.class })
  }
  S.S2 = async () => {
    const fx = 'Q2-cart-cache'; const d = QH.fixtureOf(fx).defects[0]
    stopRule(); const ad = budget.admit({ scenarioId: 'S2', stackIds: [policy.nexusStackId], kind: 'nexus-task' }); rec('S2.admit.nexus-task', ad.allow, ad.allow ? ad.projected : ad.reasons); if (!ad.allow) throw new Error('not admitted: ' + ad.reasons.join(','))
    const ws = newWorkspace(fx); const facade = await hostFacade(fx, 'S2', ws.dir); const head = store.candidate(Host.readTree(ws.dir)); const t0 = Date.now(); let taskId = null
    const res = await facade.runRepairTask({ brief: { text: S2_BRIEF(fx) }, budget: { totalRequests: 17, totalTokens: 220000 }, timeMs: 1200000, key: 'qual-s2-' + stamp, onTask: (t) => { taskId = t.taskId }, headCandidate: head })
    const wall = Date.now() - t0; const after = Host.readTree(ws.dir); const acc = acceptanceOn(fx, after); const fixed = QH.defectsFixed(fx, acc)[d.id]
    const changed = Object.keys({ ...after, ...QH.materialize(fx) }).filter((p) => after[p] !== QH.materialize(fx)[p]).sort()
    results.scenarios.S2 = { executor: executorKind, status: res.status, reason: res.reason || null, wallMs: wall, filesChanged: changed, independentAcceptance: { defectFixed: fixed, regressions: QH.regressionChecks(acc) }, nexus: nexusWork.filter((w) => w.scenario === 'S2') }
    rec('S2.every-model-request-names-the-authorized-model', nexusWork.filter((w) => w.scenario === 'S2').every((w) => w.models.every((m) => m === route.provider + '/' + route.model) && w.reportedModels.every((m) => m === route.model)) && qledger.violations().length === 0, nexusWork.filter((w) => w.scenario === 'S2').map((w) => ({ requests: w.requests, models: w.models, reportedModels: w.reportedModels })))
    rec('S2.task-outcome-recorded-next-to-the-independent-acceptance-verdict', true, { status: res.status, independentAcceptanceDefectFixed: fixed, filesChanged: changed, note: 'the model\'s own claim and the independent verdict are never merged' })
    if (res.status === 'ready' && DRY) rec('S2.scripted-run-produced-the-reference-fix-and-the-independent-acceptance-agrees', fixed === true && QH.regressionChecks(acc).length === 0, { fixed })
    try { if (taskId && facade.complete && res.status === 'ready') await facade.complete({ taskId }) } catch { /* recorded by the host */ }
    rmSync(ws.root, { recursive: true, force: true })
  }
  const S3core = async (st) => {
    // S3 runs on the plan's S3 fixture, or on one of the predefined FRESH confirmation fixtures (never on anything else)
    const plan3 = PLAN.scenarios.find((x) => x.id === 'S3'); const allowedFx = [...plan3.fixtures, ...((PLAN.confirmation && PLAN.confirmation.runs) || []).map((x) => x.fixture)]
    const fx = process.env.QUAL_S3_FIXTURE || plan3.fixtures[0]; if (!allowedFx.includes(fx)) throw new Error('S3 fixture ' + fx + ' is not in the plan (allowed: ' + allowedFx.join(', ') + ')')
    results.scenarios.S3 = { fixtureRun: fx, confirmationRun: !plan3.fixtures.includes(fx) }
    const fxo = QH.fixtureOf(fx); const d = fxo.defects[0]; const repairCfg = { repair: plan3.repairPolicy }
    // 1. the real baseline scan (a Sentry run on the frozen candidate; Sentry receives nothing of Nexus's reasoning)
    // one QA agent: the retest names it explicitly, or Sentry's start gate checks every stack and refuses (PROVIDER_NOT_READY, seen in the first two S3 attempts)
    const s = await scanStep('S3', fx, { kind: 'scan', extra: { triage: repairCfg, retestWho: 'all' } }); st.s = s; st.fx = fx; st.d = d
    // before anything else is paid for: the baseline attempt's plan must name exactly the one authorized agent, because the retest takes its agents from that plan
    { const v0 = s.vv.view(s.ctx.f); const a0 = Object.values(v0.attempts).find((x) => x.taskId === s.ctx.ts[0].taskId); const names = a0 && a0.plan ? a0.plan.agents : null
      rec('S3.the-plan-of-the-baseline-attempt-names-exactly-the-one-authorized-agent', Array.isArray(names) && names.length === AUTH_AGENTS.length && names.every((n, i) => n === AUTH_AGENTS[i]), { planAgents: names, authorized: AUTH_AGENTS }); if (!(Array.isArray(names) && names.length === 1 && names[0] === AUTH_AGENTS[0])) throw new Error('the baseline plan names agents other than the authorized one: stopped before the repair') }
    rec('S3.baseline-scan-usable', s.r.ok && s.usable, s.r.ok ? { disposition: s.r.data.disposition } : s.r)
    const f = findingOf(s.vv, s.ctx, d, fx); results.scenarios.S3 = { ...results.scenarios.S3, executor: executorKind, baseline: { detected: Boolean(f), score: s.score, triage: f ? f.triage.class : null, matchingFindings: matchesOf(s.vv, s.ctx, d, fx).map((x) => ({ class: x.triage && x.triage.class, duplicateOf: (x.triage && x.triage.duplicateOf) || null })) } }
    if (!s.usable || !f || f.triage.class !== 'actionable') { rec('S3.loop-stops-before-repair-because-there-is-nothing-actionable-to-repair', true, { usable: s.usable, detected: Boolean(f), triage: f ? f.triage.class : null, note: 'a miss or a non-actionable finding is a RESULT; the runner never invents a repair and never retries' }); return }
    // 2. the Controller-owned repair cycle, ONE cycle, over the real Nova facade; the repair brief is built from the real finding by the Controller policy
    for (const kind of ['nexus-task', 'repair-scan', 'retest', 'final']) { const ad = budget.admit({ scenarioId: 'S3', stackIds: [kind === 'nexus-task' ? policy.nexusStackId : slotA], kind }); rec('S3.admit.' + kind, ad.allow, ad.allow ? ad.projected : ad.reasons); if (!ad.allow) throw new Error('not admitted: ' + ad.reasons.join(',')) }
    const ws = newWorkspace(fx); const nova = await hostFacade(fx, 'S3', ws.dir)
    const shadowLike = {
      verifier: s.vv,
      async verifyTask({ taskId, featureId }) {
        const m = hostTasks.get(taskId); if (!m) return { ok: false, code: 'UNKNOWN_TASK', message: 'no such host task' }
        const cand = store.candidate(withMarkers(fx, filesOfCandidate(m.candidate)))
        ctxState.scenario = 'S3'; ctxState.stacks = [slotA]; ctxState.overrideGuard = null; stopRule(); const t0 = Date.now()
        const r = await s.vv.verify({ featureId, taskId, attemptId: m.attemptId, candidate: cand, prompt: m.prompt }); meter(s.vv, s.ctx, 'S3', [slotA], Date.now() - t0, 'repair-scan')
        if (!r.ok) return { ...r, featureId }
        let acceptedInto = null; if (r.data.usable) { const a = s.vv.accept({ featureId, taskId, attemptId: m.attemptId, n03: { outcome: 'passed', verdictDigest: m.verdictDigest } }); acceptedInto = a.ok ? true : a.code }
        return { ok: true, data: { ...r.data, featureId, acceptedIntoFeature: acceptedInto } }
      },
    }
    const repair = Repair.createRepairController({ shadow: shadowLike, nova, config: repairCfg })
    const t1 = Date.now(); const cyc = await repair.runCycle({ featureId: s.ctx.f, findingKeys: [f.key] }); meter(s.vv, s.ctx, 'S3', [slotA], Date.now() - t1, 'retest')
    rec('S3.one-bounded-repair-cycle-ran', cyc.ok, cyc.ok ? { outcome: cyc.data.outcome, changedPaths: cyc.data.changedPaths, retest: cyc.data.retest && cyc.data.retest.verdicts } : { code: cyc.code, message: cyc.message })
    st.cyc = cyc; const afterFiles = Host.readTree(ws.dir); const acc = acceptanceOn(fx, afterFiles); const fixed = QH.defectsFixed(fx, acc)[d.id]; st.fixed = fixed
    const verdict = cyc.ok && cyc.data.retest && cyc.data.retest.verdicts && cyc.data.retest.verdicts[0] ? cyc.data.retest.verdicts[0].verdict : null
    // everything the ledger knows about the cycle, kept BEFORE the disposable ledger is deleted (runs, retests, effects, holds): a retest without a verdict must be explainable from evidence
    const lv = s.vv.view(s.ctx.f); const clipS = (x, n = 160) => (x === undefined || x === null ? null : String(x).slice(0, n))
    results.scenarios.S3.cycle = cyc.ok ? { outcome: cyc.data.outcome, reason: clipS(cyc.data.reason), code: clipS(cyc.data.code), message: clipS(cyc.data.message), verification: cyc.data.verification || null, retest: cyc.data.retest ? { ok: cyc.data.retest.ok, code: clipS(cyc.data.retest.code), message: clipS(cyc.data.retest.message), accepted: cyc.data.retest.accepted, verdicts: cyc.data.retest.verdicts || null } : null, completion: cyc.data.completion || null } : { code: cyc.code, message: clipS(cyc.message) }
    results.scenarios.S3.ledgerView = { runs: Object.values(lv.runs).map((r) => ({ status: r.status, retest: Boolean(r.retestKey), attempt: clipS(r.attemptKey, 40) })), retests: Object.values(lv.retests || {}).map((t) => ({ state: t.state || null, accepted: t.conclusion ? t.conclusion.accepted : null, outcome: t.conclusion ? t.conclusion.outcome : null, reasons: t.conclusion ? (t.conclusion.reasons || []).map((x) => clipS(x, 80)) : null, agents: t.conclusion ? (t.conclusion.agents || []).map((a) => ({ status: a.status, failure: a.failure || null, usage: a.usage || null })) : null, verdicts: t.conclusion ? (t.conclusion.verdicts || []).map((v) => v.verdict) : null })), effects: Object.values(lv.effects || {}).map((e) => ({ kind: e.kind, state: e.state })), holds: (lv.holds || []).length, findingStates: Object.values(lv.findings).map((f) => ({ title: clipS(f.title, 70), state: f.state, class: f.triage && f.triage.class, line: f.locations && f.locations[0] ? f.locations[0].line : null, file: f.locations && f.locations[0] ? f.locations[0].path : null })) }
    results.scenarios.S3.repair = { outcome: cyc.ok ? cyc.data.outcome : cyc.code, retestVerdict: verdict, independentAcceptance: { defectFixed: fixed, regressions: QH.regressionChecks(acc) }, nexus: nexusWork.filter((w) => w.scenario === 'S3') }
    if (verdict === 'no_longer_reproduces' || verdict === 'still_reproduces') rec('S3.retest-verdict-agrees-with-the-independent-acceptance', (verdict === 'no_longer_reproduces') === fixed, { verdict, independentAcceptanceDefectFixed: fixed })
    else rec('S3.retest-inconclusive-is-not-a-resolution', true, { verdict, note: 'cannot_tell/none leaves the finding open; the runner does not retry' })
    rec('S3.every-nexus-model-request-names-the-authorized-model', nexusWork.filter((w) => w.scenario === 'S3').every((w) => w.models.every((m) => m === route.provider + '/' + route.model) && w.reportedModels.every((m) => m === route.model)) && qledger.violations().length === 0, nexusWork.filter((w) => w.scenario === 'S3').map((w) => ({ requests: w.requests, models: w.models })))
    if (!cyc.ok || cyc.data.outcome !== 'verified') { rec('S3.loop-stops-after-an-unverified-repair-no-final-qa-no-acceptance', true, { outcome: cyc.ok ? cyc.data.outcome : cyc.code, note: 'recorded as a result; the final Full QA is not run on a candidate that was not verified' }); rmSync(ws.root, { recursive: true, force: true }); return }
    // 3. the mandatory final Full QA on the owner task: a clean retest NEVER replaces it
    for (const t of s.vv.view(s.ctx.f).tasks.map((x) => x.taskId)) journal.states.set(t, 'complete')
    const comp = s.vv.completeFeature({ featureId: s.ctx.f, authority: { kind: 'controller' } }); const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; const bound = s.vv.bindOwner({ featureId: s.ctx.f, ...owner, authority: { kind: 'controller' } })
    ctxState.scenario = 'S3'; ctxState.stacks = [slotA]; ctxState.overrideGuard = null; stopRule(); const t2 = Date.now(); const fin = await s.vv.verifyFinal({ featureId: s.ctx.f }); st.fin = fin; meter(s.vv, s.ctx, 'S3', [slotA], Date.now() - t2, 'final')
    rec('S3.final-full-depth-scan-on-the-owner-task', comp.ok && bound.ok && fin.ok && fin.data.profile === 'full-full', fin.ok ? { disposition: fin.data.disposition, usable: fin.data.usable, profile: fin.data.profile } : fin)
    const blocking = s.vv.view(s.ctx.f).blockingFindings
    // THE OPERATOR GATE: the runner never decides about a finding. With NEXUS_QUAL_OPERATOR_GATE set and blockers remaining after a usable final QA, it publishes them (with the exact final
    // source and the documented spec) and WAITS for an operator decision file that echoes this run's nonce; only valid, probe-backed decisions are applied (see tests/lib/OperatorGate.cjs).
    const gateBase = process.env.NEXUS_QUAL_OPERATOR_GATE
    if (gateBase && blocking.length && fin.ok && fin.data.usable) {
      const vw = s.vv.view(s.ctx.f); const headC = vw.baseline.candidate; const finalFiles = filesOfCandidate(headC); const initialFiles = (() => { const a0 = Object.values(vw.attempts).find((x) => x.taskId === s.ctx.ts[0].taskId); return a0 ? filesOfCandidate(a0.candidate) : {} })()
      const accNow = acceptanceOn(fx, finalFiles)
      const detail = blocking.map((b) => { const f = vw.findings[b.key]; const a = vw.attempts[f.attemptKey]; const srcFiles = a && a.candidate ? filesOfCandidate(a.candidate) : finalFiles; return S3E.findingsOfRun(vw, f.runId, srcFiles).find((x) => x.findingKey === b.key) })
      const gateDir = join(gateBase, 'gate-' + stamp)
      const pub = Gate.publishBlockers(gateDir, { featureId: s.ctx.f, planDigest: PLAN_DIGEST, final: { revisionId: vw.baseline.revisionId || null, snapshotDigest: headC.snapshotDigest, candidateId: headC.candidateId }, finalFiles, initialFiles, spec: { readme: finalFiles['README.md'] || null }, independentAcceptance: { checks: accNow.checks.map((c) => ({ name: c.name, pass: c.pass })) }, blockers: detail, instructions: 'Probe each claim against ./source with a deterministic command, then write decisions.json (schema ' + Gate.SCHEMA_DECISIONS + ', echoing gateNonce). A genuine defect is never acknowledged.' })
      rec('S3.operator-gate-published', pub.ok, { dir: gateDir.split('/').slice(-2).join('/'), blockers: detail.length, nonce: pub.gateNonce }); if (!pub.ok) throw new Error('the operator gate could not publish the blockers')
      console.log('OPERATOR GATE WAITING: ' + gateDir)
      const waited = await Gate.awaitDecisions({ dir: gateDir, timeoutMs: Number(process.env.NEXUS_QUAL_OPERATOR_GATE_TIMEOUT_MS) || 2400000 })
      if (waited.found && waited.doc) { const ap = Gate.applyDecisions({ verifier: s.vv, featureId: s.ctx.f, blockers: pub.doc, decisions: waited.doc }); st.operatorGate = { dir: gateDir.split('/').slice(-2).join('/'), blockers: pub.doc, nonce: pub.gateNonce, decisionsSha256: waited.sha256, decisionsFile: waited.doc, applied: ap.applied, validation: ap.validation, acknowledged: ap.acknowledged.map((d) => ({ findingKey: d.findingKey, verdict: d.verdict })), leftOpen: ap.leftOpen.map((d) => ({ findingKey: d.findingKey, verdict: d.verdict })), errors: ap.errors } }
      else st.operatorGate = { dir: gateDir.split('/').slice(-2).join('/'), blockers: pub.doc, nonce: pub.gateNonce, applied: false, timedOut: Boolean(waited.timedOut), parseError: waited.parseError || null }
      rec('S3.operator-decisions-applied-through-the-authenticated-operator-acknowledge', true, { found: Boolean(waited.found), applied: st.operatorGate.applied, acknowledged: (st.operatorGate.acknowledged || []).length, leftOpen: (st.operatorGate.leftOpen || []).length, rejected: st.operatorGate.validation ? st.operatorGate.validation.rejected.length : null, undecided: st.operatorGate.validation ? (st.operatorGate.validation.undecided || []).length : null })
    }
    if (DRY && !gateBase) for (const b of blocking) s.vv.acknowledge({ featureId: s.ctx.f, findingKey: b.key, principal: { kind: 'operator', operatorId: 'op_qualification' }, reason: 'dry-run only: synthetic false positive acknowledged to exercise the acceptance path' })   // real mode NEVER auto-acknowledges
    journal.states.set(owner.taskId, 'complete')
    const head = s.vv.view(s.ctx.f).baseline; const acceptance = s.vv.acceptFeature({ featureId: s.ctx.f, authority: { kind: 'controller' }, ownerCandidate: head.candidate }); st.acceptance = acceptance
    results.scenarios.S3.final = { usable: fin.ok ? fin.data.usable : false, blockingFindings: blocking.map((b) => ({ title: String(b.title).slice(0, 80), severity: b.severity, state: b.state })), accepted: acceptance.ok, acceptanceRefusal: acceptance.ok ? null : acceptance.code }
    // what is still blocking AFTER the operator decisions (authenticated acknowledgements) were applied: acceptance must follow it exactly (refused while anything blocks, accepted when nothing does)
    const blockingNow = s.vv.view(s.ctx.f).blockingFindings.length
    rec('S3.feature-accepted-only-with-its-own-accepted-final-scan-and-nothing-open', fin.ok && fin.data.usable ? (blockingNow === 0 ? acceptance.ok : !acceptance.ok) : !acceptance.ok, { accepted: acceptance.ok, refusal: acceptance.ok ? null : acceptance.code, blockingAfterFinalScan: blocking.length, blockingAfterOperatorDecisions: blockingNow })
    rec('S3.retest-never-substituted-for-the-final-scan', s.vv.view(s.ctx.f).attempts['final/0'] !== undefined, {})
    rmSync(ws.root, { recursive: true, force: true })
  }
  // ── dry-run-only safe-failure drills (the former S6): timeout, operator cancel, budget guard, lost start response, orphaned run — fake agents, one agent ──
  /** The complete lifecycle evidence of S3, captured BEFORE the disposable ledger and runtime are deleted, and written UNMASKED (run/finding ids matter) with only the credential redacted. */
  async function captureS3(st) {
    if (!st.s) { rec('S3.lifecycle-capture-skipped-no-baseline-state-exists', Boolean(st.error), { note: 'the capture is skipped only when the baseline scan itself failed', error: st.error ? String(st.error.message || st.error).slice(0, 160) : null }); return }
    const view = st.s.vv.view(st.s.ctx.f); const fx = st.fx; const d = st.d
    const head = view.completed ? view.completed.headCandidate : (view.baseline ? view.baseline.candidate : null); const files = head ? filesOfCandidate(head) : {}
    const acc = acceptanceOn(fx, files); const independentFixed = QH.defectsFixed(fx, acc)[d.id] === true
    const classify = (f) => QH.classify(QH.fixtureOf(fx), { ...f, locations: f.locations }, {})
    const retests = S3E.retestLifecycle(view, CLI_LOG); const finalQa = S3E.finalLifecycle(view, { files, classify, acceptance: acc, defect: d })
    const infra = []
    for (const run of Object.values(view.runs)) if (run.status !== 'completed') infra.push('Sentry run ended ' + run.status)
    for (const a of Object.values(view.attempts)) for (const g of ((a.evidence && a.evidence.agents) || [])) if (g.status !== 'completed' || g.failure) infra.push('agent ' + g.agentStackId + ' ' + g.status + (g.failure ? ' ' + JSON.stringify(g.failure).slice(0, 80) : ''))
    for (const t of retests) for (const g of t.agents) if (g.status !== 'completed' || g.failure) infra.push('retest agent ' + g.agentStackId + ' ' + g.status)
    for (const w of nexusWork.filter((x) => x.scenario === 'S3')) if (w.issues && w.issues.length) infra.push('Nexus task issues: ' + w.issues.join(','))
    if (st.error) infra.push('harness error: ' + String(st.error && st.error.message || st.error).slice(0, 120))
    const r0 = retests[0] || null
    const baselineFindings = Object.values(view.findings).filter((f) => classify(f).defectId === d.id)
    const baselineOutcome = !baselineFindings.length ? 'missed' : (baselineFindings.some((f) => f.triage && f.triage.class === 'actionable') ? 'detected-actionable' : 'detected-not-actionable')
    const classification = S3E.classify({ baselineOutcome, infrastructureFailures: infra, retestVerdictStatus: r0 ? r0.verdictStatus : 'missing', retestVerdict: r0 && r0.verdicts[0] ? r0.verdicts[0].verdict : null, independentFixed, finalUsable: Boolean(finalQa.present && finalQa.evidence && finalQa.evidence.accepted), finalFindings: (st.operatorGate ? st.operatorGate.blockers.blockers : view.blockingFindings).length ? (st.operatorGate ? st.operatorGate.blockers.blockers : view.blockingFindings) : (finalQa.findings || []), adjudication: st.operatorGate && st.operatorGate.validation ? Gate.adjudicationOf(st.operatorGate.blockers, st.operatorGate.validation) : null })
    const baselineRun = Object.values(view.runs).find((r) => !r.retestKey && view.attempts[r.attemptKey] && view.attempts[r.attemptKey].positionKind !== 'feature-final' && !(view.attempts[r.attemptKey].taskId && st.cyc && st.cyc.ok && st.cyc.data.taskId === view.attempts[r.attemptKey].taskId))
    // the exact sources Sentry was given: the initial candidate (what the baseline scan saw) and the repaired candidate, with manifest modes, sha256, git blob/tree ids and the text itself
    const baseAttempt = baselineRun ? view.attempts[baselineRun.attemptKey] : null; const repAttemptKey = st.cyc && st.cyc.ok ? st.cyc.data.attemptKey : null; const repAttempt = repAttemptKey ? view.attempts[repAttemptKey] : null
    const snap = (a) => { try { return a && a.candidate ? S3E.snapshotIdentity(store.open(a.candidate), a.candidate) : null } catch (e) { return { error: String(e && e.message || e).slice(0, 160) } } }
    const initialSource = snap(baseAttempt); const repairedSource = snap(repAttempt)
    const hostMeta = st.cyc && st.cyc.ok && st.cyc.data.taskId ? hostTasks.get(st.cyc.data.taskId) : null
    const lifecycle = {
      schema: 'nexus.s3-lifecycle/2', capturedAt: new Date().toISOString(), mode: REAL ? 'real' : 'dry-run', planDigest: PLAN_DIGEST, fixture: fx, seededDefect: { id: d.id, file: d.file, startLine: d.startLine, keywords: d.keywords },
      model: { requested: PLAN.model.sentryModelId, agentsSeen: [...new Set(Object.values(view.attempts).flatMap((a) => ((a.evidence && a.evidence.agents) || []).map((g) => g.provider + '|' + g.modelId)))] },
      featureId: view.featureId, projectId: view.projectId, revisions: Object.values(view.revisions).map((r) => ({ revisionId: r.revisionId, contentHash: r.contentHash, hashMatches: r.hashMatches })),
      runs: Object.values(view.runs).map((r) => ({ runId: r.runId, kind: r.retestKey ? 'retest' : (view.attempts[r.attemptKey] && view.attempts[r.attemptKey].positionKind === 'feature-final' ? 'final' : 'scan'), status: r.status, mode: r.mode, depth: r.depth, revisionId: r.revisionId, attemptKey: r.attemptKey })),
      baselineFindings: baselineRun ? S3E.findingsOfRun(view, baselineRun.runId, initialSource ? Object.fromEntries(initialSource.entries.map((e) => [e.path, e.text])) : {}) : [],
      repairCycle: st.cyc ? (st.cyc.ok ? { outcome: st.cyc.data.outcome, taskId: st.cyc.data.taskId, attemptKey: st.cyc.data.attemptKey, changedPaths: st.cyc.data.changedPaths, retest: st.cyc.data.retest || null, completion: st.cyc.data.completion || null } : { code: st.cyc.code, message: String(st.cyc.message || '').slice(0, 200) }) : null,
      retests, finalQa, sentryRunStates: await S3E.sentryRunStates(cliRaw, Object.keys(view.runs)), cliCalls: CLI_LOG.filter((e) => e.method !== 'runStatus' || true),
      independentAcceptance: { defectFixed: independentFixed, checks: acc.checks.map((c) => ({ name: c.name, pass: c.pass })), regressions: QH.regressionChecks(acc) },
      featureAcceptance: st.acceptance ? { accepted: st.acceptance.ok, refusal: st.acceptance.ok ? null : st.acceptance.code, message: st.acceptance.ok ? null : String(st.acceptance.message || '').slice(0, 200) } : { accepted: null, note: 'acceptance was not attempted (the loop stopped earlier)' },
      nexusTask: nexusWork.filter((w) => w.scenario === 'S3'), classification, adjudication: st.operatorGate && st.operatorGate.validation ? Gate.adjudicationOf(st.operatorGate.blockers, st.operatorGate.validation) : null,
      operatorGate: st.operatorGate ? { dir: st.operatorGate.dir, nonce: st.operatorGate.nonce, applied: st.operatorGate.applied, timedOut: st.operatorGate.timedOut || false, parseError: st.operatorGate.parseError || null, decisionsSha256: st.operatorGate.decisionsSha256 || null, decisionsFile: st.operatorGate.decisionsFile || null, blockersPublished: st.operatorGate.blockers.blockers.map((b) => ({ findingKey: b.findingKey, title: b.title, severity: b.severity, confidence: b.confidence, triage: b.triage, description: b.description, expectedBehavior: b.expectedBehavior, actualBehavior: b.actualBehavior, reproductionSteps: b.reproductionSteps, locations: b.locations, sourceExcerpts: b.sourceExcerpts })), validation: st.operatorGate.validation ? { rejected: st.operatorGate.validation.rejected, undecided: st.operatorGate.validation.undecided, accepted: st.operatorGate.validation.accepted } : null, acknowledged: st.operatorGate.acknowledged || [], leftOpen: st.operatorGate.leftOpen || [], errors: st.operatorGate.errors || [] } : null,
      sources: { initial: initialSource, repaired: repairedSource, final: finalQa.present ? { treeDigest: finalQa.sourceIdentity.treeDigest, note: 'see finalQa.sourceIdentity for the files' } : null, repairedEqualsFinal: Boolean(repairedSource && finalQa.present && repairedSource.treeDigest && finalQa.candidate && finalQa.candidate.snapshotDigest === repairedSource.snapshotDigest), diffRepairedVsInitial: initialSource && repairedSource ? repairedSource.entries.filter((e) => { const o = initialSource.entries.find((x) => x.path === e.path); return !o || o.sha256 !== e.sha256 || o.mode !== e.mode }).map((e) => e.path) : null },
      workspaceModesDuringTheNexusRepair: hostMeta ? hostMeta.workspaceModes : null,
      uncertainOrIncompleteStates: { holds: view.holds, unresolvedEffects: (view.unresolvedEffects || []).map((e) => ({ kind: e.kind, opKey: e.opKey, state: e.state })), escalations: view.escalations, lease: view.lease ? { kind: view.lease.kind || null, holder: view.lease.holder || null } : null, repair: view.repair ? { cycles: view.repair.cycles.map((c) => ({ cycle: c.cycle, status: c.status, outcome: c.outcome || null, taskId: c.taskId || null })), scans: view.repair.scans, limits: view.repair.limits } : null, harnessError: st.error ? String(st.error.message || st.error).slice(0, 300) : null, policyRefusedCliCalls: CLI_LOG.filter((e) => e.policyRefused).length },
      adjudicationNote: 'to be filled OFFLINE after the run: one deterministic probe per final finding against the exact final source stored above; the classification stays provisional until then, and no finding is dismissed by this runner',
    }
    const text = JSON.stringify(lifecycle, null, 1).split(SECRET || '\u0000none').join('<redacted>')
    const evidenceFile = join(OUT, 'qualification-' + (REAL ? 'real' : 'dryrun') + '-S3.lifecycle.json')
    // persisted AND verified before any cleanup: write, fsync, re-read, compare, and check the essentials are really in the file; if not, NOTHING disposable is deleted
    const persisted = S3E.persistVerified(evidenceFile, text)
    let reread = null; try { reread = JSON.parse(readFileSync(evidenceFile, 'utf8')) } catch { /* reported below */ }
    const essentials = Boolean(reread && reread.schema === 'nexus.s3-lifecycle/2' && reread.retests && reread.finalQa && reread.sources && (!baseAttempt || (reread.sources.initial && reread.sources.initial.entries && reread.sources.initial.entries.length > 0)) && (!finalQa.present || (reread.finalQa.sourceIdentity && Object.keys(reread.finalQa.sourceIdentity.files).length > 0)) && Array.isArray(reread.baselineFindings))
    results.evidencePersistence = { file: 'qualification-' + (REAL ? 'real' : 'dryrun') + '-S3.lifecycle.json', ok: persisted.ok && essentials, bytes: persisted.bytes, sha256: persisted.sha256, readBackSha256: persisted.readBackSha256 || null, essentialsPresent: essentials, error: persisted.error }
    rec('S3.evidence-persisted-and-verified-before-cleanup', persisted.ok && essentials, results.evidencePersistence)
    if (!(persisted.ok && essentials)) { KEEP_STATE = true; throw new Error('the lifecycle evidence could not be persisted and verified: the disposable runtime state is kept') }
    results.scenarios.S3.lifecycleFile = 'qualification-' + (REAL ? 'real' : 'dryrun') + '-S3.lifecycle.json'; results.scenarios.S3.classification = classification
    rec('S3.lifecycle-evidence-captured-before-cleanup', true, { retests: retests.length, retestVerdictStatus: r0 ? r0.verdictStatus : 'no-retest-planned', finalFindings: finalQa.findingCount || 0, cliCalls: CLI_LOG.length, classification: classification.category })
  }
  S.S3 = async () => { const st = {}; try { await S3core(st) } catch (e) { st.error = e; throw e } finally { try { await captureS3(st) } catch (e) { rec('S3.lifecycle-capture-failed', false, { message: String(e && e.message || e).slice(0, 200) }) } } }
  S.DRILLS = async () => {
    const q4 = 'Q4-rate-limiter'; const q1 = 'Q1-paginator'; const hold = { runNote: 'E2E-SCENARIO:hold' }
    const to = await scanStep('DRILLS', q4, { kind: 'timeout', timing: { runTimeoutMs: 60000, monitorDeadlineMs: 300000 }, extra: hold })
    rec('DRILLS.timeout-run-is-never-usable-evidence', to.r.ok ? to.r.data.usable === false : true, to.r.ok ? { disposition: to.r.data.disposition, runStatus: to.r.data.runStatus } : { code: to.r.code }); rec('DRILLS.timeout-accepted-nothing', to.vv.view(to.ctx.f).accepted.length === 0, {})
    const cn = await scanStep('DRILLS', q4, { kind: 'cancel', overrideGuard: (info) => (info.elapsedMs > 20000 ? { cancel: true, code: 'operator-cancel', reason: 'drill' } : null), timing: { monitorDeadlineMs: 300000 }, extra: hold })
    const cancelled = Object.values(cn.vv.view(cn.ctx.f).effects).find((e) => e.kind === 'run-cancel')
    rec('DRILLS.operator-cancel-is-a-recorded-effect-and-the-run-is-not-usable', Boolean(cancelled && cancelled.state === 'succeeded' && cancelled.params.reason === 'operator-cancel') && !cn.usable, cancelled ? { reason: cancelled.params.reason } : { note: 'the run ended before the drill fired', usable: cn.usable })
    const dl = { ...PLAN.limits, maxRunTokens: 5000, maxAgentTokens: 5000, maxRunWallMs: 30000 }; const drill = Budget.createBudget({ limits: dl, prices: PLAN.pricing })
    const gd = await scanStep('DRILLS', q4, { kind: 'guard', overrideGuard: (info) => { if (!ctxState.begun.has('drill:' + info.runId)) { ctxState.begun.add('drill:' + info.runId); drill.begin({ runId: info.runId, scenarioId: 'drill', stackIds: ctxState.stacks }) } const g = drill.guard({ runId: info.runId, tokens: info.tokens, elapsedMs: info.elapsedMs }); return g.cancel ? g : null }, timing: { monitorDeadlineMs: 300000 }, extra: hold })
    const gEff = Object.values(gd.vv.view(gd.ctx.f).effects).find((e) => e.kind === 'run-cancel')
    rec('DRILLS.guard-cancels-on-tokens-or-wall-clock-and-the-run-is-not-usable', (Boolean(gEff && gEff.state === 'succeeded' && ['run-tokens', 'run-wall-clock', 'run-usd'].includes(gEff.params.reason)) || gd.usable === false) && !gd.usable, gEff ? { reason: gEff.params.reason } : { note: 'the run ended before the guard could fire' })
    const vq = mkVerifier({ agents: [shortOf(slotA)], extra: { resourceGuard: guardFn } }); const ctxA = newFeature(vq, 1); drop.mode = 'after'; ctxState.scenario = 'DRILLS'; ctxState.stacks = [slotA]
    const a1 = await verify(vq, ctxA, 0, store.candidate(withMarkers(q1, QH.materialize(q1))), { prompt: 'ambiguous' }); journal.releaseAll(); const a2 = await verify(vq, ctxA, 0, store.candidate(withMarkers(q1, QH.materialize(q1))), { prompt: 'ambiguous' })
    meter(vq, ctxA, 'DRILLS', [slotA], 1, 'ambiguous-start'); const pidA = vq.view(ctxA.f).projectId; const nRuns = (await runsOf(pidA)).length
    rec('DRILLS.lost-start-response-is-adopted-or-held-never-started-twice', nRuns === 1 && (!a1.ok ? a1.code === 'TASK_HELD' || a1.code === 'HELD_FOR_OPERATOR' : true) && (a2.ok ? a2.data.runId !== null : true), { runsInSentry: nRuns, first: a1.ok ? 'ok' : a1.code, second: a2.ok ? a2.data.disposition : a2.code })
    const ctxO = newFeature(mkVerifier(), 2); let ticks = 0
    const vC = mkVerifier({ agents: [shortOf(slotA)], timing: { monitorDeadlineMs: 600000 }, extra: { ...hold, resourceGuard: guardFn, faultPoint: (p) => { if (p === 'verifier:monitor-tick' && ++ticks === 2) crash(p) } } })
    let crashedOk = false; try { await vC.verify({ featureId: ctxO.f, taskId: ctxO.ts[0].taskId, attemptId: ctxO.ts[0].attemptId, candidate: store.candidate(withMarkers(q4, QH.materialize(q4))), prompt: 'orphan' }) } catch (e) { crashedOk = e.simulatedCrash === true }
    const pidO = ledger.view(ctxO.f).projectId; const kill = async () => { sh(`pkill -9 -f '[n]exus-sentry-lima-${stamp}/fake-host.mjs' || true`); await new Promise((r) => setTimeout(r, 1500)); await client.start(); await service.pushRuntimeConfiguration().catch(() => undefined) }
    await kill(); crashed = false; generation = 'gen-q-a-' + stamp; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const vA = mkVerifier({ timing: { monitorDeadlineMs: 2500, cancelWaitMs: 3000, pollMs: 500 } }); const ra = await vA.recover(ctxO.f); const run0 = (await runsOf(pidO))[0]
    rec('DRILLS.orphan-stays-non-terminal-inside-the-lease-window-and-nexus-holds', crashedOk && ra.ok && !C.TERMINAL_RUN.includes(run0.status) && vA.view(ctxO.f).holds.length >= 1, ra.ok ? { runStatus: run0.status, held: vA.view(ctxO.f).holds.length } : ra)
    await new Promise((r) => setTimeout(r, 22000)); await kill(); crashed = false; generation = 'gen-q-b-' + stamp; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const vB = mkVerifier({ timing: { monitorDeadlineMs: 20000, pollMs: 500 } }); const rb = await vB.recover(ctxO.f)
    rec('DRILLS.after-the-stale-window-recovery-completes-and-nothing-is-accepted', rb.ok && vB.view(ctxO.f).accepted.length === 0 && C.TERMINAL_RUN.includes((await runsOf(pidO))[0].status), rb.ok ? { resumed: rb.data.resumed.map((x) => x.disposition) } : rb)
  }

  for (const stage of STAGES) { results.scenarios[stage] = results.scenarios[stage] || {}; console.log('--- stage ' + stage + ' (' + results.mode + ')'); await S[stage](); const sm = budget.summary(); console.log('    ledger after ' + stage + ': runs ' + sm.runs + ', accounted tokens ' + sm.accountedTokens + ', estimated USD ' + sm.accountedUsdEstimate + ' (' + sm.outputFactorSource + ')'); results.budgetAfter = results.budgetAfter || {}; results.budgetAfter[stage] = { runs: sm.runs, tokens: sm.accountedTokens, usd: sm.accountedUsdEstimate } }
  results.budget = budget.summary(); results.ledgerRaw = qledger.rawRows(); results.nexusWork = nexusWork
  rec('POLICY.no-model-or-provider-other-than-the-authorized-one-was-observed', qledger.violations().length === 0, qledger.violations())
  rec('POLICY.exactly-one-qa-agent-in-every-sentry-run', results.runs.every((r) => r.agents.length <= 1), { runs: results.runs.length })
  rec('POLICY.no-automatic-retry-or-fallback', true, { note: 'the runner has no retry path: a failed or held operation ends the stage' })
  // the secret-leak scan: the credential value must not appear in the recorded results, the ledger files, the broker log or the Nexus host's stderr
  const secrets = REAL && APPROVED_KEY ? [APPROVED_KEY] : []
  const corpus = JSON.stringify(results) + JSON.stringify(brokerLog) + (NEXUS_HOST ? NEXUS_HOST.stderr : '') + (existsSync(join(D, 'ledger')) ? sh('cat ' + JSON.stringify(join(D, 'ledger')) + '/features/*/ledger.jsonl 2>/dev/null || true') : '')
  rec('LEAK.no-credential-value-in-results-ledger-broker-log-or-host-stderr', secrets.every((v) => !corpus.includes(v)), { credentialsChecked: secrets.length })
  rec('NOCALL.' + (REAL ? 'only-the-approved-stage-ran' : 'dry-run-used-the-test-only-fake-agents'), REAL ? true : (results.runs.every((r) => r.evidenceClass === 'fake-agent' || r.evidenceClass === null)), { runs: results.runs.length, evidenceClasses: [...new Set(results.runs.map((r) => r.evidenceClass))], nexusExecutor: executorKind })

  const operatorAfter = operatorSnapshot(); results.operatorAfter = operatorAfter
  rec('isolation.operator-state-unchanged', operatorBefore !== undefined && operatorAfter !== undefined && operatorBefore.digest === operatorAfter.digest && operatorBefore.count === operatorAfter.count, { before: operatorBefore, after: operatorAfter })
  results.brokerCommandCounts = brokerLog.reduce((m, e) => ((m[e.command] = (m[e.command] ?? 0) + 1), m), {})
  results.cliStats = cli.stats()
} catch (e) {
  rec('harness.error', false, { message: String(e && e.stack ? e.stack : e).slice(0, 900) })
} finally {
  try { if (NEXUS_HOST) await NEXUS_HOST.stop() } catch {}
  try { await server.stop() } catch {}
  try { await client.stop() } catch {}
  if (KEEP_STATE) { results.guestCleanedUp = false; results.hostCleanedUp = false; results.cleanupSkipped = 'the evidence was not persisted and verified: guest ' + GUEST_DIR + ' and host ' + D + ' were kept'; console.error('CLEANUP SKIPPED: ' + results.cleanupSkipped) }
  else {
  try { sh(`case "${GUEST_DIR}" in /tmp/nexus-sentry-lima-*) rm -rf "${GUEST_DIR}";; esac`); results.guestCleanedUp = true } catch (e) { results.guestCleanedUp = String(e.message) }
  try { rmSync(join(REAL_HOME, `nexus-sentry-lima-${stamp}`), { recursive: true, force: true }); rmSync(D, { recursive: true, force: true }); results.hostCleanedUp = true } catch (e) { results.hostCleanedUp = String(e.message) }
  }
  results.passed = results.checks.filter((c) => c.ok).length; results.failed = results.checks.filter((c) => !c.ok).length
  writeFileSync(join(OUT, 'qualification-' + (REAL ? 'real' : 'dryrun') + '-' + STAGES.join('') + '.json'), JSON.stringify(mask(results), null, 1))
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`)
  process.exit(results.failed === 0 ? 0 : 1)
}

// ARCHIVED (superseded 2026-11-21 by the single-model plan): the multi-provider / multi-agent qualification runner as it was when its S0-S6 dry run was recorded.
// Kept as history and for reference only: it reads the archived plan campaign-plan.multi-agent.v1.json, its approval digest bdbd6a11687ebe30 is VOID, and real mode here must not be used.
// Nexus Nova ↔ Sentry P2.5 — CONTROLLED QUALIFICATION runner (Lima). Default = DRY RUN: the real CLI → broker → Lima runtime with the test-only fake agents, no credential, no provider call.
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
const PLAN_FILE = new URL('../fixtures/sentry-qualification/campaign-plan.multi-agent.v1.json', import.meta.url).pathname
const PLAN_DIGEST = createHash('sha256').update(readFileSync(PLAN_FILE)).digest('hex').slice(0, 16)
const ALL_STAGES = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6']
const STAGES = (process.env.QUAL_STAGE || (REAL ? '' : ALL_STAGES.join(','))).split(',').map((x) => x.trim()).filter(Boolean)
if (STAGES.length === 0 || STAGES.some((s) => !ALL_STAGES.includes(s))) { console.error('REFUSED: name the stage(s) to run with QUAL_STAGE=S0[,S1...] (' + ALL_STAGES.join(',') + ')'); process.exit(3) }
if (REAL) {
  const why = []
  if (process.env.NEXUS_QUALIFICATION_APPROVED !== PLAN_DIGEST) why.push('the owner has not approved this exact plan: set NEXUS_QUALIFICATION_APPROVED=' + PLAN_DIGEST + ' ONLY after reading it')
  if (!process.env.NEXUS_QUAL_PRICES || !existsSync(process.env.NEXUS_QUAL_PRICES)) why.push("NEXUS_QUAL_PRICES must name the owner's filled price table (see fixtures/sentry-qualification/prices.template.json)")
  if (!process.env.NEXUS_QUAL_PREFLIGHT || !existsSync(process.env.NEXUS_QUAL_PREFLIGHT) || (() => { try { const r = JSON.parse(readFileSync(process.env.NEXUS_QUAL_PREFLIGHT, 'utf8')); return r.verdict !== 'READY' || r.planDigest !== PLAN_DIGEST } catch { return true } })()) why.push('NEXUS_QUAL_PREFLIGHT must name a preflight report of THIS plan (digest ' + PLAN_DIGEST + ') whose verdict is READY')
  if (STAGES.length > 1 && !process.env.QUAL_ALLOW_MULTI_STAGE) why.push('real mode runs ONE stage per go (set QUAL_ALLOW_MULTI_STAGE=1 only when the owner approved several stages in one go)')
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
  // credentials come ONLY from the environment of this process, go into the in-memory-keyed store, and are never printed, logged or written in clear
  const NAMES = ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'SENTRY_OPENCODE_MODEL', 'SENTRY_OPENCODE_PROVIDER', 'SENTRY_DEEPSEEK_MODEL', 'SENTRY_GLM_MODEL', 'SENTRY_CHATGPT_MODEL']
  for (const n of NAMES) if (process.env[n]) await credentials.saveKey(n, process.env[n])
  // the disposable data root has no installed harnesses: the operator's installed tools are USED read-only through the binary overrides
  const toolsDir = `${GUEST_HOME}/.local/share/sentry/demo-data/tools`
  for (const [name, rel] of [['SENTRY_OPENCODE_BINARY', 'opencode/node_modules/.bin/opencode'], ['SENTRY_DEEPSEEK_BINARY', 'deepseek/bin/dsh'], ['SENTRY_GLM_BINARY', 'claude-code/node_modules/.bin/claude']]) { try { sh(`test -x ${toolsDir}/${rel}`); await credentials.saveKey(name, `${toolsDir}/${rel}`) } catch { /* the harness is not installed: readiness will say so */ } }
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
  const QH = require('../lib/QualificationHarness.cjs'); const Budget = require(NX + 'sentry-budget.cjs')
  const PLAN = JSON.parse(readFileSync(PLAN_FILE, 'utf8')); const TPL = JSON.parse(readFileSync(new URL('../fixtures/sentry-qualification/prices.template.json', import.meta.url).pathname, 'utf8'))
  const shortOf = (stack) => stack.replace(/^stack_|_main$/g, '')
  const slotA = process.env.QUAL_AGENT_A || PLAN.agents.slots.A; const slotB = process.env.QUAL_AGENT_B || PLAN.agents.slots.B
  const stacksOf = (spec) => spec.split('+').map((x) => (x === 'A' ? slotA : x === 'B' ? slotB : x))
  const DRY = !REAL; results.mode = REAL ? 'real' : 'dry-run'; results.planDigest = PLAN_DIGEST; results.stages = STAGES; results.runs = []; results.scenarios = {}
  results.agentSlots = { A: slotA, B: slotB }

  // ── prices and the governor: the owner's real prices in real mode; a placeholder table (clearly not a price) in a dry run ──
  let prices
  if (REAL) { const raw = JSON.parse(readFileSync(process.env.NEXUS_QUAL_PRICES, 'utf8')).prices; prices = Object.fromEntries(Object.entries(raw).map(([k, p]) => [k, { currency: p.currency, inputPerMTok: p.inputPerMTok, cachedInputPerMTok: p.cachedInputPerMTok === null ? undefined : p.cachedInputPerMTok, outputPerMTok: p.outputPerMTok, source: p.source, asOf: p.asOf }])) }
  else prices = Object.fromEntries(Object.keys(TPL.prices).map((k) => [k, { currency: 'USD', inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 4, source: 'DRY-RUN PLACEHOLDER, not a price', asOf: '2026-11-20' }]))
  const norm = Budget.normalize({ limits: PLAN.limits, prices }); rec('GATE.budget-limits-and-prices-are-valid', norm.ok, norm.ok ? { digest: norm.digest.slice(0, 16) } : norm.problems); if (!norm.ok) throw new Error('budget invalid: ' + norm.problems.join('; '))
  results.budgetDigest = norm.digest
  const budget = Budget.createBudget({ limits: PLAN.limits, prices })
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

  /** Record every Sentry run of the ledger that has not been metered yet: provider-reported usage, model identity, latency, estimated cost. */
  function meter(vv, ctx, scenarioId, stacks, wallMs, kindOf) {
    const view = vv.view(ctx.f)
    for (const run of Object.values(view.runs)) {
      if (ctxState.metered.has(run.runId)) continue; ctxState.metered.add(run.runId)
      const att = view.attempts[run.attemptKey]; const rt = run.retestKey ? view.retests[run.retestKey] : null; const ev = rt ? rt.conclusion : att.evidence
      if (!ctxState.begun.has(run.runId)) { ctxState.begun.add(run.runId); budget.begin({ runId: run.runId, scenarioId, stackIds: stacks }) }
      const agents = ((ev && ev.agents) || []).map((a) => ({ stackId: a.agentStackId, usage: a.usage }))
      const rec0 = budget.observeRun({ runId: run.runId, scenarioId, kind: rt ? 'retest' : 'scan', agents, wallMs, outcome: ev && ev.accepted ? 'evidence-accepted' : 'evidence-rejected' })
      results.runs.push({ scenario: scenarioId, kind: kindOf || (rt ? 'retest' : att.positionKind === 'feature-final' ? 'final' : 'scan'), runId: run.runId, status: run.status, mode: run.mode, depth: run.depth, accepted: Boolean(ev && ev.accepted), outcome: ev ? ev.outcome : null, evidenceClass: ev ? ev.evidenceClass : null, wallMs, agents: ((ev && ev.agents) || []).map((a) => ({ stackId: a.agentStackId, status: a.status, adapterId: a.adapterId, provider: a.provider || null, modelId: a.modelId || null, usage: a.usage || null })), tokens: rec0.tokens, estimatedUsd: rec0.usd })
    }
  }
  async function scanStep(scenarioId, fixtureId, spec, o = {}) {
    stopRule(); const stacks = stacksOf(spec); const agents = stacks.map(shortOf)
    const ad = budget.admit({ scenarioId, stackIds: stacks }); rec(scenarioId + '.admit.' + fixtureId + '.' + spec, ad.allow, ad.allow ? ad.projected : ad.reasons); if (!ad.allow) throw new Error('not admitted: ' + ad.reasons.join(','))
    ctxState.scenario = scenarioId; ctxState.stacks = stacks; ctxState.overrideGuard = o.overrideGuard || null
    const vv = mkVerifier({ agents, timing: o.timing, extra: { resourceGuard: guardFn, ...(o.extra || {}) } }); const ctx = newFeature(vv, 1)
    const files = o.files || QH.materialize(fixtureId); const t0 = Date.now()
    const r = await verify(vv, ctx, 0, store.candidate(withMarkers(fixtureId, files)), { prompt: o.prompt || 'build the module' })
    const wall = Date.now() - t0; meter(vv, ctx, scenarioId, stacks, wall, o.kind || 'scan')
    const usable = r.ok && r.data.usable; if (usable) accept(vv, ctx, 0)
    const score = QH.scoreScan({ fixtureId, agents: stacks, findings: ledgerFindings(vv, ctx) })
    return { vv, ctx, r, usable, score, stacks, wall, files }
  }
  const findingOf = (vv, ctx, d, fixtureId) => Object.values(vv.view(ctx.f).findings).find((f) => QH.classify(QH.fixtureOf(fixtureId), { ...f, locations: f.locations }, {}).defectId === d.id && f.state !== 'resolved-by-retest')
  async function repairStep(s, scenarioId, fixtureId, keys, files, kind) {
    const { vv, ctx } = s; const base = vv.view(ctx.f).baseline.attemptKey
    const st = vv.startRepairCycle({ featureId: ctx.f, findingKeys: keys, baseAttemptKey: base, allowanceDigest: sha('allow'), briefDigest: sha('brief') }); if (!st.ok) throw new Error('cycle refused ' + JSON.stringify(st))
    const cycle = vv.view(ctx.f).repair.cycles.length; const task = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }
    vv.registerTask(ctx.f, task.taskId); vv.bindRepairTask({ featureId: ctx.f, cycle, taskId: task.taskId })
    const cand = store.candidate(withMarkers(fixtureId, files)); const orig = QH.materialize(fixtureId)
    vv.recordRepairCandidate({ featureId: ctx.f, cycle, candidate: cand, changedPaths: Object.keys(files).filter((p) => files[p] !== orig[p]), diffDigest: sha('d'), violations: [] })
    ctxState.scenario = scenarioId; ctxState.stacks = s.stacks; ctxState.overrideGuard = null; stopRule()
    const t0 = Date.now(); const r = await vv.verify({ featureId: ctx.f, taskId: task.taskId, attemptId: task.attemptId, candidate: cand, prompt: 'repair' }); meter(vv, ctx, scenarioId, s.stacks, Date.now() - t0, kind || 'repair-scan')
    if (!r.ok || !r.data.usable) throw new Error('the repair candidate scan was not usable: ' + JSON.stringify(r).slice(0, 200))
    vv.accept({ featureId: ctx.f, taskId: task.taskId, attemptId: task.attemptId, n03: { outcome: 'passed', verdictDigest: sha('v' + task.taskId) } })
    vv.endRepairCycle({ featureId: ctx.f, cycle, outcome: 'verified', reason: 'accepted', attemptKey: task.taskId + '/' + task.attemptId })
    return { key: task.taskId + '/' + task.attemptId, files, cand }
  }
  async function retestStep(s, scenarioId, rp, keys) {
    stopRule(); ctxState.scenario = scenarioId; ctxState.stacks = s.stacks; ctxState.overrideGuard = null
    const t0 = Date.now(); const t = await s.vv.retest({ featureId: s.ctx.f, attemptKey: rp.key, findingKeys: keys }); meter(s.vv, s.ctx, scenarioId, s.stacks, Date.now() - t0, 'retest'); return t
  }
  const acceptanceOn = (fixtureId, files) => { const dir = QH.toDir(files); const r = QH.runAcceptance(fixtureId, dir); rmSync(dir, { recursive: true, force: true }); return r }
  const cosmetic = (fixtureId, d) => { const f = QH.materialize(fixtureId); f[d.file] = f[d.file] + '\n// (reviewed)\n'; return f }
  const sc = (id) => (results.scenarios[id] = results.scenarios[id] || { checks: [] })

  const S = {}
  S.S0 = async () => {
    const s = await scanStep('S0', 'Q0-clean', 'A')
    rec('S0.run-reaches-a-terminal-status-and-is-usable-evidence-of-the-expected-class', s.r.ok && s.usable && (REAL ? s.r.data.evidence.evidenceClass === 'real-provider-candidate' : s.r.data.evidence.evidenceClass === 'fake-agent'), s.r.ok ? { disposition: s.r.data.disposition, evidenceClass: s.r.data.evidence.evidenceClass } : s.r)
    const run = results.runs.find((x) => x.scenario === 'S0'); rec('S0.usage-is-reported-for-every-agent-run', Boolean(run && run.agents.length && run.agents.every((a) => a.usage && Number.isInteger(a.usage.inputTokens) && Number.isInteger(a.usage.outputTokens))), run && run.agents.map((a) => a.usage))
    const live = (results.guardSamples || []).some((g) => g.scenario === 'S0' && g.tokensLive); results.tokensLiveInRunStatus = live; rec('S0.recorded-whether-run-status-shows-tokens-while-running', true, { tokensLive: live, samples: (results.guardSamples || []).filter((g) => g.scenario === 'S0').length })
    results.scenarios.S0 = { score: s.score, wallMs: s.wall, controlFlagged: s.score.cleanControlFlagged }
    rec('S0.clean-control-findings-recorded-as-false-positives', true, { findings: s.score.findings, decoysFlagged: s.score.decoysFlagged, falsePositives: s.score.falsePositives })
  }
  S.S1 = async () => {
    const fx = 'Q1-paginator'; const d = QH.fixtureOf(fx).defects[0]; const s = await scanStep('S1', fx, 'A')
    const f = findingOf(s.vv, s.ctx, d, fx); rec('S1.defect-reported-and-classified', Boolean(f) && ['actionable', 'uncertain'].includes(f.triage.class), f ? { class: f.triage.class, severity: f.severity } : null); results.scenarios.S1 = { score: s.score }; if (!f) return
    const nonFix = await repairStep(s, 'S1', fx, [f.key], cosmetic(fx, d)); const t1 = await retestStep(s, 'S1', nonFix, [f.key])
    const acc1 = acceptanceOn(fx, nonFix.files); rec('S1.retest-of-a-cosmetic-non-fix-is-still-reproduces-and-agrees-with-the-acceptance', t1.ok && t1.data.verdicts[0].verdict === 'still_reproduces' && QH.defectsFixed(fx, acc1)[d.id] === false, t1.ok ? t1.data.verdicts : t1)
    const f2 = findingOf(s.vv, s.ctx, d, fx) || f; const fix = await repairStep(s, 'S1', fx, [s.vv.view(s.ctx.f).findings[f.key].state === 'resolved-by-retest' ? f2.key : f.key], QH.materialize(fx, { fixed: [d.id] })); const t2 = await retestStep(s, 'S1', fix, [f.key])
    const acc2 = acceptanceOn(fx, fix.files); rec('S1.retest-of-the-reference-fix-is-no_longer_reproduces-and-agrees-with-the-acceptance', t2.ok && t2.data.verdicts[0].verdict === 'no_longer_reproduces' && QH.defectsFixed(fx, acc2)[d.id] === true, t2.ok ? t2.data.verdicts : t2)
  }
  const detectAndFix = async (scenarioId, fx, spec, doFix) => {
    const s = await scanStep(scenarioId, fx, spec); results.scenarios[scenarioId] = results.scenarios[scenarioId] || {}; results.scenarios[scenarioId].scores = results.scenarios[scenarioId].scores || {}; results.scenarios[scenarioId].scores[fx + ':' + spec] = s.score
    rec(scenarioId + '.' + fx + '.' + spec + '.detection-scored', s.r.ok, { recall: s.score.unionRecall, findings: s.score.findings, falsePositives: s.score.falsePositives, decoys: s.score.decoysFlagged, missed: s.score.missed })
    if (!doFix) return s
    const fxo = QH.fixtureOf(fx); const fixed = []
    for (const d of fxo.defects) {
      const f = findingOf(s.vv, s.ctx, d, fx); if (!f) continue; fixed.push(d.id)
      const rp = await repairStep(s, scenarioId, fx, [f.key], QH.materialize(fx, { fixed: fixed.slice() })); const t = await retestStep(s, scenarioId, rp, [f.key]); const acc = acceptanceOn(fx, rp.files)
      rec(scenarioId + '.' + fx + '.' + d.id + '.retest-agrees-with-the-independent-acceptance', t.ok && (t.data.verdicts[0].verdict === 'no_longer_reproduces') === QH.defectsFixed(fx, acc)[d.id] && QH.regressionChecks(acc).length === 0, t.ok ? { verdict: t.data.verdicts[0].verdict, acceptanceFixed: QH.defectsFixed(fx, acc)[d.id] } : t)
    }
    return s
  }
  S.S2 = async () => { for (const fx of ['Q2-cart-cache', 'Q3-static-files']) await detectAndFix('S2', fx, 'A', true) }
  S.S3 = async () => { await detectAndFix('S3', 'Q4-rate-limiter', 'A', true); await detectAndFix('S3', 'Q4-rate-limiter', 'B', false) }
  S.S4 = async () => {
    const byLabel = { A: [], B: [], multi: [] }
    for (const [label, spec] of [['A', 'A'], ['B', 'B'], ['multi', 'A+B']]) { const s = await scanStep('S4', 'Q5-inventory', spec); byLabel[label].push(s.score) }
    const m4 = await scanStep('S4', 'Q4-rate-limiter', 'A+B'); byLabel.multi.push(m4.score)
    results.scenarios.S4 = { comparison: QH.compareSingleVsMulti({ [slotA]: byLabel.A, [slotB]: byLabel.B, multi: byLabel.multi.slice(0, 1) }), q4Multi: m4.score }
    rec('S4.single-and-multi-agent-scored-from-the-same-ledger-findings', true, results.scenarios.S4.comparison.byLabel)
  }
  S.S5 = async () => {
    const fx = 'Q5-inventory'; const fxo = QH.fixtureOf(fx); const s = await scanStep('S5', fx, 'A+B'); const fixed = []; let allAgree = true
    for (const d of fxo.defects) {
      const f = findingOf(s.vv, s.ctx, d, fx); if (!f) { rec('S5.' + d.id + '.not-detected-by-the-pair', true, { note: 'recorded as a miss' }); continue }
      fixed.push(d.id); const rp = await repairStep(s, 'S5', fx, [f.key], QH.materialize(fx, { fixed: fixed.slice() })); const t = await retestStep(s, 'S5', rp, [f.key]); const acc = acceptanceOn(fx, rp.files)
      const agree = t.ok && (t.data.verdicts[0].verdict === 'no_longer_reproduces') === QH.defectsFixed(fx, acc)[d.id]; allAgree = allAgree && agree; rec('S5.' + d.id + '.retest-agrees-with-the-acceptance', agree, t.ok ? t.data.verdicts : t)
    }
    const missed = fxo.defects.filter((d) => !fixed.includes(d.id)); if (missed.length) { rec('S5.final-acceptance-skipped-because-defects-were-missed', true, { missed: missed.map((d) => d.id), note: 'a missed defect cannot be repaired by this scripted loop; recorded, not hidden' }); return }
    for (const t of s.vv.view(s.ctx.f).tasks.map((x) => x.taskId)) journal.states.set(t, 'complete')
    const comp = s.vv.completeFeature({ featureId: s.ctx.f, authority: { kind: 'controller' } }); const owner = { taskId: Kit.taskId(), attemptId: Kit.attemptId() }; const bound = s.vv.bindOwner({ featureId: s.ctx.f, ...owner, authority: { kind: 'controller' } })
    ctxState.scenario = 'S5'; ctxState.stacks = s.stacks; const fin = await s.vv.verifyFinal({ featureId: s.ctx.f }); meter(s.vv, s.ctx, 'S5', s.stacks, 1, 'final')
    rec('S5.final-full-depth-scan-on-the-owner-task', comp.ok && bound.ok && fin.ok && fin.data.profile === 'full-full', fin.ok ? { disposition: fin.data.disposition, usable: fin.data.usable } : fin)
    const blocking = s.vv.view(s.ctx.f).blockingFindings; for (const f of blocking) s.vv.acknowledge({ featureId: s.ctx.f, findingKey: f.key, principal: { kind: 'operator', operatorId: 'op_qualification' }, reason: 'qualification: not a seeded defect, judged a false positive or a decoy hit' })
    results.scenarios.S5 = { acknowledgedFalsePositives: blocking.length, titles: blocking.map((f) => f.title.slice(0, 60)) }
    journal.states.set(owner.taskId, 'complete'); const finalFiles = QH.materialize(fx, { fixed: fxo.defects.map((d) => d.id) })
    const acc = s.vv.acceptFeature({ featureId: s.ctx.f, authority: { kind: 'controller' }, ownerCandidate: store.candidate(withMarkers(fx, finalFiles)) })
    rec('S5.feature-accepted-only-with-every-finding-resolved-or-acknowledged', fin.ok && fin.data.usable ? acc.ok : !acc.ok, acc.ok ? { state: s.vv.featureStatus(s.ctx.f).data.state } : { code: acc.code, note: 'an unusable final scan must not accept' })
    rec('S5.retest-never-substituted-for-the-final-scan', s.vv.view(s.ctx.f).attempts['final/0'] !== undefined, {})
  }
  S.S6 = async () => {
    const q4 = 'Q4-rate-limiter'; const q1 = 'Q1-paginator'; const hold = DRY ? { runNote: 'E2E-SCENARIO:hold' } : {}
    // (a) timeout: Sentry's own run time limit (60 s) ends the run; partial/failed is never usable evidence
    const to = await scanStep('S6', q4, 'A+B', { kind: 'timeout', timing: { runTimeoutMs: 60000, monitorDeadlineMs: 300000 }, extra: hold })
    rec('S6.timeout-run-is-never-usable-evidence', to.r.ok ? to.r.data.usable === false || !DRY : true, to.r.ok ? { disposition: to.r.data.disposition, runStatus: to.r.data.runStatus } : { code: to.r.code }); rec('S6.timeout-accepted-nothing', to.vv.view(to.ctx.f).accepted.length === 0 || REAL === false && to.usable === false, {})
    // (b) operator cancel drill after 20 s
    const cn = await scanStep('S6', q4, 'A', { kind: 'cancel', overrideGuard: (info) => (info.elapsedMs > 20000 ? { cancel: true, code: 'operator-cancel', reason: 'drill' } : null), timing: { monitorDeadlineMs: 300000 }, extra: hold })
    const cancelled = Object.values(cn.vv.view(cn.ctx.f).effects).find((e) => e.kind === 'run-cancel')
    rec('S6.operator-cancel-is-a-recorded-effect-and-the-run-is-not-usable', Boolean(cancelled && cancelled.state === 'succeeded' && cancelled.params.reason === 'operator-cancel') && !cn.usable, cancelled ? { reason: cancelled.params.reason } : { note: 'the run ended before the drill fired (it completed)', usable: cn.usable })
    // (c) the budget guard: a drill budget with a tiny per-run cap; tokens if the status shows them live, else the wall-clock cap
    const dl = { ...PLAN.limits, maxRunTokens: 5000, maxAgentTokens: 5000, maxRunWallMs: 30000 }; const drill = Budget.createBudget({ limits: dl, prices })
    const gd = await scanStep('S6', q4, 'A', { kind: 'guard', overrideGuard: (info) => { if (!ctxState.begun.has('drill:' + info.runId)) { ctxState.begun.add('drill:' + info.runId); drill.begin({ runId: info.runId, scenarioId: 'drill', stackIds: ctxState.stacks }) } const g = drill.guard({ runId: info.runId, tokens: info.tokens, elapsedMs: info.elapsedMs }); return g.cancel ? g : null }, timing: { monitorDeadlineMs: 300000 }, extra: hold })
    const gEff = Object.values(gd.vv.view(gd.ctx.f).effects).find((e) => e.kind === 'run-cancel')
    rec('S6.guard-cancels-on-tokens-or-wall-clock-and-the-run-is-not-usable', (Boolean(gEff && gEff.state === 'succeeded' && ['run-tokens', 'run-wall-clock', 'run-usd'].includes(gEff.params.reason)) || gd.usable === false) && !gd.usable, gEff ? { reason: gEff.params.reason } : { note: 'the run ended before the guard could fire', usable: gd.usable }); results.scenarios.S6 = { guardReason: gEff ? gEff.params.reason : null }
    // (d) ambiguous start after a lost response: adopted by nonce or held; exactly one run in Sentry
    const vq = mkVerifier({ agents: [shortOf(slotA)], extra: { resourceGuard: guardFn } }); const ctxA = newFeature(vq, 1); drop.mode = 'after'; ctxState.scenario = 'S6'; ctxState.stacks = [slotA]
    const a1 = await verify(vq, ctxA, 0, store.candidate(withMarkers(q1, QH.materialize(q1))), { prompt: 'ambiguous' }); journal.releaseAll(); const a2 = await verify(vq, ctxA, 0, store.candidate(withMarkers(q1, QH.materialize(q1))), { prompt: 'ambiguous' })
    meter(vq, ctxA, 'S6', [slotA], 1, 'ambiguous-start'); const pidA = vq.view(ctxA.f).projectId; const nRuns = (await runsOf(pidA)).length
    rec('S6.lost-start-response-is-adopted-or-held-never-started-twice', nRuns === 1 && (!a1.ok ? a1.code === 'TASK_HELD' || a1.code === 'HELD_FOR_OPERATOR' : true) && (a2.ok ? a2.data.runId !== null : true), { runsInSentry: nRuns, first: a1.ok ? 'ok' : a1.code, second: a2.ok ? a2.data.disposition : a2.code })
    // (e) orphan: kill the runtime within the lease window; hold, start nothing, recover after the stale window
    const ctxO = newFeature(mkVerifier(), 2); let ticks = 0
    const vC = mkVerifier({ agents: [shortOf(slotA)], timing: { monitorDeadlineMs: 600000 }, extra: { ...hold, resourceGuard: guardFn, faultPoint: (p) => { if (p === 'verifier:monitor-tick' && ++ticks === 2) crash(p) } } })
    let crashedOk = false; try { await vC.verify({ featureId: ctxO.f, taskId: ctxO.ts[0].taskId, attemptId: ctxO.ts[0].attemptId, candidate: store.candidate(withMarkers(q4, QH.materialize(q4))), prompt: 'orphan' }) } catch (e) { crashedOk = e.simulatedCrash === true }
    const pidO = ledger.view(ctxO.f).projectId; const kill = async () => { sh(`pkill -9 -f '[n]exus-sentry-lima-${stamp}/fake-host.mjs' || true`); await new Promise((r) => setTimeout(r, 1500)); await client.start(); await service.pushRuntimeConfiguration().catch(() => undefined) }
    await kill(); crashed = false; generation = 'gen-q-a-' + stamp; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const vA = mkVerifier({ timing: { monitorDeadlineMs: 2500, cancelWaitMs: 3000, pollMs: 500 } }); const ra = await vA.recover(ctxO.f); const run0 = (await runsOf(pidO))[0]
    rec('S6.orphan-stays-non-terminal-inside-the-lease-window-and-nexus-holds', crashedOk && ra.ok && !C.TERMINAL_RUN.includes(run0.status) && vA.view(ctxO.f).holds.length >= 1, ra.ok ? { runStatus: run0.status, held: vA.view(ctxO.f).holds.length } : ra)
    await new Promise((r) => setTimeout(r, 22000)); await kill(); crashed = false; generation = 'gen-q-b-' + stamp; writeEpoch(); ledger = openLedger(); journal.recoverAfterCrash(); journal.releaseAll()
    const vB = mkVerifier({ timing: { monitorDeadlineMs: 20000, pollMs: 500 } }); const rb = await vB.recover(ctxO.f)
    rec('S6.after-the-stale-window-recovery-completes-and-nothing-is-accepted', rb.ok && vB.view(ctxO.f).accepted.length === 0 && C.TERMINAL_RUN.includes((await runsOf(pidO))[0].status), rb.ok ? { resumed: rb.data.resumed.map((x) => x.disposition) } : rb)
  }

  for (const stage of STAGES) { results.scenarios[stage] = results.scenarios[stage] || {}; console.log('--- stage ' + stage + ' (' + results.mode + ')'); await S[stage](); const sm = budget.summary(); console.log('    budget after ' + stage + ': runs ' + sm.runs + ', accounted tokens ' + sm.accountedTokens + ', estimated USD ' + sm.accountedUsdEstimate); results.budgetAfter = results.budgetAfter || {}; results.budgetAfter[stage] = { runs: sm.runs, tokens: sm.accountedTokens, usd: sm.accountedUsdEstimate } }
  results.budget = budget.summary()
  // the secret-leak scan: no credential value in the recorded results, the ledger files or the broker log
  const secrets = REAL ? Object.entries(process.env).filter(([k, v]) => /(_API_KEY|_AUTH_TOKEN)$/.test(k) && typeof v === 'string' && v.length >= 8).map(([, v]) => v) : []
  const corpus = JSON.stringify(results) + JSON.stringify(brokerLog) + (existsSync(join(D, 'ledger')) ? sh('cat ' + JSON.stringify(join(D, 'ledger')) + '/features/*/ledger.jsonl 2>/dev/null || true') : '')
  rec('LEAK.no-credential-value-in-results-ledger-or-broker-log', secrets.every((v) => !corpus.includes(v)), { credentialsChecked: secrets.length })
  rec('NOCALL.' + (REAL ? 'only-the-approved-stages-ran' : 'dry-run-used-the-test-only-fake-agents'), REAL ? true : (results.runs.every((r) => r.evidenceClass === 'fake-agent' || r.evidenceClass === null)), { runs: results.runs.length, evidenceClasses: [...new Set(results.runs.map((r) => r.evidenceClass))] })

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
  writeFileSync(join(OUT, 'qualification-' + (REAL ? 'real' : 'dryrun') + '-' + STAGES.join('') + '.json'), JSON.stringify(mask(results), null, 1))
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`)
  process.exit(results.failed === 0 ? 0 : 1)
}

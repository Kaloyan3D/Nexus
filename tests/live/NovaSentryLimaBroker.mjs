// Nexus Nova UI end-to-end: the REAL Sentry runtime in the Lima guest behind a headless Desktop broker, as a standalone INFRASTRUCTURE process.
//
// This is the bring-up code of the audited P2.5 qualification runner (tests/live/NexusNovaSentry.Qualification.Live.mjs, lines "headless Desktop composition"),
// extracted so a DSH-hosted Controller can reach the same real runtime through the same real `sentry cli` launcher. It contains NO Nexus logic: no verifier, no ledger,
// no repair, no orchestration. The Controller (config/nexus/nova-lifecycle.cjs) stays the only lifecycle authority and talks to this broker only through the Sentry CLI.
//
//   NEXUS_QUAL_ENV_FILE=<approved env file> SENTRY_B=<built Sentry tree> node tests/live/NovaSentryLimaBroker.mjs <descriptor-file>
//
// What it does: real Desktop modules (SentryCliServer, router, DesktopApplicationService, macOS Lima host platform) + the PASS-THROUGH guest runtime entry (no fake agents,
// no provider-readiness bypass) on a DISPOSABLE guest data root; the credential goes env file (by name, OPENCODE_API_KEY only) -> this process's memory -> an in-memory
// keyed credential store -> `runtime.configure` into the guest runtime's PROCESS MEMORY (never argv, never a file). Only OpenCode Go is configured (the single-agent
// P2.5 plan: provider, model and variant are read from the canonical campaign plan). It then writes a descriptor (mode 0600; paths and names, NO credential) and waits.
// On SIGINT/SIGTERM it stops the broker and the runtime and KEEPS the disposable state (the run exports are evidence); pass --clean to remove it.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, existsSync, renameSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const CLEAN = process.argv.includes('--clean')
const descriptorFile = process.argv.slice(2).find((a, i, arr) => !a.startsWith('--') && arr[i - 1] !== '--reuse-stamp')
const B = process.env.SENTRY_B
const INSTANCE = process.env.SENTRY_LIMA_INSTANCE_NAME || 'nexus-a1-linux'
if (!descriptorFile || !require('node:path').isAbsolute(descriptorFile)) { console.error('usage: NovaSentryLimaBroker.mjs <absolute descriptor file>'); process.exit(2) }
if (!B || !existsSync(join(B, 'sentry'))) { console.error('SENTRY_B must point at a built Sentry source tree'); process.exit(2) }
const approved = require('../lib/ApprovedEnv.cjs').readApproved(process.env.NEXUS_QUAL_ENV_FILE, ['OPENCODE_API_KEY'])
if (!approved.ok) { console.error('credential: ' + approved.problems.join('; ')); process.exit(2) }
const KEY = approved.values.OPENCODE_API_KEY
const PLAN = JSON.parse(readFileSync(new URL('../fixtures/sentry-qualification/campaign-plan.json', import.meta.url), 'utf8'))
const REAL_HOME = homedir()
process.env.LIMA_HOME = process.env.LIMA_HOME || join(REAL_HOME, '.lima')

// `--reuse-stamp <stamp>`: continue on the guest data root and import root of an EARLIER broker (the disposable state those runs left KEPT as evidence). Without it every start allocates a fresh guest
// data root, so a feature whose Sentry project lives in an earlier root can never continue after a broker restart (the Controller sees PROJECT_NOT_FOUND). Nothing else changes: credentials are
// configured again into the runtime's memory, the host-side scratch directory is new.
const reuseAt = process.argv.indexOf('--reuse-stamp'); const REUSE = reuseAt > 0 ? process.argv[reuseAt + 1] : null
if (REUSE && !/^[a-z0-9]{4,12}$/.test(REUSE)) { console.error('--reuse-stamp must be an earlier broker stamp'); process.exit(2) }
const stamp = REUSE || Date.now().toString(36)
const D = mkdtempSync('/tmp/nsb-')
const D_HOME = join(D, 'home'); const D_TMP = join(D, 'tmp'); mkdirSync(D_HOME, { recursive: true }); mkdirSync(D_TMP, { recursive: true })
const IMPORT_ROOT = join(REAL_HOME, `nexus-sentry-ui-${stamp}`, 'import')   // under $HOME: the guest sees it through the read-only mount
mkdirSync(IMPORT_ROOT, { recursive: true })
const GUEST_DIR = `/tmp/nexus-sentry-ui-${stamp}`; const GUEST_DATA = `${GUEST_DIR}/data`; const GUEST_ENTRY = `${GUEST_DIR}/runtime-entry.mjs`
const sh = (script) => { const r = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-c', script], { encoding: 'utf8' }); if (r.status !== 0) throw new Error('guest sh failed: ' + (r.stderr || '').slice(0, 300)); return r.stdout }
const GUEST_HOME = sh('printf %s "$HOME"').trim()
const SRC = `${GUEST_HOME}/.local/share/sentry/demo-source`
const PASS_THROUGH = `
const SRC = ${JSON.stringify(SRC)}
const rt = await import(SRC + '/apps/runtime/dist/runtime.js')
const args = process.argv.slice(2); const i = args.indexOf('--data-root')
await rt.serveStdio(i >= 0 ? { dataRoot: args[i + 1] } : {})
`
sh(`mkdir -p ${GUEST_DATA}`)
sh(`cat > ${GUEST_ENTRY} <<'EOF_ENTRY'\n${PASS_THROUGH}\nEOF_ENTRY`)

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
const nc = require('node:crypto'); const storeKey = nc.randomBytes(32)
const credentials = new ProviderCredentialService({ filePath: join(D, 'providers.json'), safeStorage: { isEncryptionAvailable: () => true,
  encryptString: (v) => { const iv = nc.randomBytes(12); const c = nc.createCipheriv('aes-256-gcm', storeKey, iv); const ct = Buffer.concat([c.update(v, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]) },
  decryptString: (b) => { const d = nc.createDecipheriv('aes-256-gcm', storeKey, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8') } } })
await credentials.load()
const host = await createHostPlatform({ platform: 'darwin', env: { SENTRY_LIMA_INSTANCE: INSTANCE, SENTRY_RUNTIME_ENTRY: GUEST_ENTRY }, runtimeEntry: GUEST_ENTRY, dataRoot: GUEST_DATA })
const client = await host.createRuntimeClient()
const hello = await client.start()
const service = new DesktopApplicationService({ runtime: client, host, credentials, agentStacks: [...AGENT_STACKS] })
await credentials.saveKey('OPENCODE_API_KEY', KEY)
await credentials.saveKey('SENTRY_OPENCODE_PROVIDER', PLAN.model.provider)
await credentials.saveKey('SENTRY_OPENCODE_MODEL', PLAN.model.model)
await credentials.saveKey('SENTRY_OPENCODE_REASONING', PLAN.agents.reasoning.sentryVariant)
const toolsDir = `${GUEST_HOME}/.local/share/sentry/demo-data/tools`
let harness = 'missing'
try { sh(`test -x ${toolsDir}/opencode/node_modules/.bin/opencode`); await credentials.saveKey('SENTRY_OPENCODE_BINARY', `${toolsDir}/opencode/node_modules/.bin/opencode`); harness = 'operator-opencode-read-only' } catch { /* the readiness gate of the verifier reports a missing harness */ }
await service.pushRuntimeConfiguration()
const server = new SentryCliServer({ pipePath: PIPE, productVersion: '2.0.1', redactErrorText: (t) => service.redactSecretsFromText(t),
  dispatch: (command, payload) => dispatchDesktopCommand(service, command, payload, { maintenanceActive: () => false, onRunCreated: () => undefined, cliStatus: () => server.status }, { external: true }) })
await server.start()

const descriptor = { schema: 'nexus.sentry-broker/1', pid: process.pid, startedAt: new Date().toISOString(), instance: INSTANCE, executable: join(B, 'sentry'), cliEnv: { HOME: D_HOME, TMPDIR: D_TMP + '/' }, importRoot: IMPORT_ROOT,
  provider: PLAN.model.provider, model: PLAN.model.model, variant: PLAN.agents.reasoning.sentryVariant, agents: ['opencode'], harness, runtimeVersion: hello.runtimeVersion, guestDir: GUEST_DIR, hostDir: D, hostImport: join(REAL_HOME, `nexus-sentry-ui-${stamp}`) }
const tmp = descriptorFile + '.tmp'; writeFileSync(tmp, JSON.stringify(descriptor, null, 1) + '\n', { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, descriptorFile)
console.log('broker ready: instance ' + INSTANCE + ', runtime ' + hello.runtimeVersion + ', harness ' + harness + ', descriptor ' + descriptorFile)

let stopping = false
const stop = async () => {
  if (stopping) return; stopping = true
  try { await server.stop() } catch { /* gone */ }
  try { await client.stop() } catch { /* gone */ }
  try { rmSync(descriptorFile, { force: true }) } catch { /* gone */ }
  if (CLEAN) {
    try { sh(`case "${GUEST_DIR}" in /tmp/nexus-sentry-ui-*) rm -rf "${GUEST_DIR}";; esac`) } catch { /* best effort */ }
    try { rmSync(join(REAL_HOME, `nexus-sentry-ui-${stamp}`), { recursive: true, force: true }); rmSync(D, { recursive: true, force: true }) } catch { /* best effort */ }
    console.log('broker stopped; disposable state removed')
  } else console.log('broker stopped; disposable state KEPT (evidence): guest ' + GUEST_DIR + ', host ' + D + ', import ' + join(REAL_HOME, `nexus-sentry-ui-${stamp}`))
  process.exit(0)
}
process.on('SIGINT', stop); process.on('SIGTERM', stop)
setInterval(() => {}, 60000)

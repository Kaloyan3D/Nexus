// Characterization of the REAL DSH sandbox on a real DSH host (the S02 test composition), with SYNTHETIC secrets
// only (nothing real is read or printed). It answers: does the existing OS-enforced sandbox keep a confined shell
// away from the Controller's private state? Each assertion records what the existing component actually does, so a
// change in DSH (or in Nexus' composition) fails this test and forces a security re-review before any shell is
// offered to a Nova worker. Never skips on a platform where the sandbox is mounted.
import { IPC_SUPPORTED, taskOp, assertWindowsCliRefused, declareWindowsIpcGap } from './lib/NexusRealHostPlatform.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.env.NEXUS_TEST_GATEWAY || 'production'
const node = process.execPath
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novasimple-realhost-'))
const installRoot = path.join(scratch, 'install')
fs.mkdirSync(installRoot)
for (const entry of fs.readdirSync(root)) if (entry !== 'data') fs.symlinkSync(path.join(root, entry), path.join(installRoot, entry))
const dataRoot = path.join(installRoot, 'data')
fs.mkdirSync(dataRoot)
for (const name of fs.readdirSync(path.join(root, 'data'))) {
  const from = path.join(root, 'data', name)
  if (['sessions', 'logs', 'aih-state.json', 'routing', 'nexus'].includes(name)) continue
  fs.cpSync(from, path.join(dataRoot, name), { recursive: true })
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
function makeRepo(name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, name + '-')))
  git(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n'); git(dir, 'add', '.'); git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init')
  return dir
}
const workspace = makeRepo('ws')
const env = { ...process.env, DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(root, 'app'), AIH_PWSH_HOST: path.join(root, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }
delete env.NEXUS_IPC
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const evidence = { mode, platform: process.platform, arch: process.arch, dsh: require(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version, gatewayDigest: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js'))).digest('hex'), scenarios: {} }
const digestOf = (text) => 'sha256:' + crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

/** One child host. */
function startHost(extraEnv = {}) {
  const child = spawn(node, [path.join(root, 'tests', 'lib', 'NovaSimpleDevHost.mjs')], { env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const waiters = []
  let stderr = ''
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
    let index
    while ((index = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, index); out = out.slice(index + 1)
      let message; try { message = JSON.parse(line) } catch { continue }
      lines.push(message)
      for (const waiter of waiters.splice(0)) waiter()
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  async function next(predicate, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = lines.findIndex(predicate)
      if (index >= 0) return lines.splice(index, 1)[0]
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + stderr.slice(-2000))
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const index2 = lines.findIndex(predicate); if (index2 >= 0) return lines.splice(index2, 1)[0]; throw Object.assign(new Error('host exited; stderr: ' + stderr.slice(-2000)), { exited: true }) }
    }
  }
  return {
    child, exited, next,
    send: (line) => child.stdin.write(line + '\n'),
    async report() { child.stdin.write('report\n'); return next((m) => m.type === 'report') },
    async stop() { if (child.exitCode === null && child.signalCode === null) { child.stdin.write('exit\n'); await exited } },
    get stderr() { return stderr },
  }
}

// The CLI resolves the installation from its own location; point it at this
// isolated install through the same layout (scripts/ -> install root).
const cliEntry = path.join(installRoot, 'scripts', 'nexus-cli.cjs')
function nexus(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(node, ['-e', `const cli=require(${JSON.stringify(cliEntry)});const fs=require('fs');const path=require('path');cli.run(process.argv.slice(1),{installRoot:${JSON.stringify(installRoot)},dataRoot:${JSON.stringify(dataRoot)},cwd:${JSON.stringify(workspace)},stdout:(t)=>process.stdout.write(t),stderr:(t)=>process.stderr.write(t),readStdin:()=>Buffer.alloc(0)}).then((c)=>{process.exitCode=c})`, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (c) => { stdout += c }); child.stderr.on('data', (c) => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs || 120000)
    child.on('exit', (code) => { clearTimeout(timer); let json = null; try { json = JSON.parse(stdout) } catch { /* human */ } resolve({ code, json, stdout, stderr }) })
  })
}

/** Owner HTTP client (launch-token cookie) for /api and the GUI task route. */
async function ownerClient(ready) {
  const base = `http://127.0.0.1:${ready.port}/`
  // The host's own launch URL (owner) mints the browser cookie, as the app does.
  const minted = await fetch(ready.authUrl, { redirect: 'manual' })
  const cookie = (minted.headers.get('set-cookie') || '').split(';')[0]
  const headers = { 'content-type': 'application/json', cookie, origin: base.slice(0, -1) }
  return {
    cookie,
    async api(endpoint, args, raw = false) {
      const response = await fetch(base + 'api/' + endpoint, { method: 'POST', headers, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload: { args: raw ? args : { request: args } } }) })
      const text = await response.text(); let body; try { body = JSON.parse(text) } catch { body = { raw: text } }
      const result = body && body.result
      return { status: response.status, ok: Boolean(result && result.ok), code: result && result.error ? result.error.code : null, reason: result && result.error && result.error.details ? result.error.details.reason : null, value: result && result.value }
    },
    async task(operation, input) {
      const response = await fetch(base + 'nexus/tasks/v1/' + operation, { method: 'POST', headers, body: JSON.stringify({ schemaVersion: 1, requestId: crypto.randomUUID(), input }) })
      const text = await response.text()
      let body; try { body = JSON.parse(text) } catch { body = { ok: false, unparsed: text.slice(0, 300), httpStatus: response.status } }
      return { status: response.status, body }
    },
    async raw(pathname, init = {}) { return fetch(base + pathname.replace(/^\//, ''), { ...init, headers: { ...headers, ...(init.headers || {}) } }) },
  }
}

const waitFor = async (fn, label, timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) { const value = await fn(); if (value) return value; if (Date.now() > deadline) throw new Error('timeout: ' + label); await new Promise((r) => setTimeout(r, 250)) }
}
const prompt = (text) => ({ kind: 'text', text, digest: digestOf(text) })

let host = startHost()
let exitCode = 0
const probeFiles = []
let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 90000); return r.result }
const listener = net.createServer((socket) => { socket.on('error', () => {}); socket.end('hello') }).listen(0, '127.0.0.1')
await new Promise((resolve) => listener.once('listening', resolve))
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  const owner = await ownerClient(ready)
  const registered = await owner.api('workspace/create', { path: workspace })
  assert.ok(registered.value && registered.value.workspace)
  const comp = await ask({ op: 'composition' })
  console.log('COMPOSITION ' + JSON.stringify(comp))
  evidence.composition = comp
  // the effective policy of an ordinary Muse session and of a session bound to a Nova task on this composition
  const mkSession = async () => { const r = await owner.api('session/create', { workspaceId: registered.value.workspace.workspaceId, agentPreset: 'aih-muse' }); assert.equal(r.ok, true, JSON.stringify(r)); return r.value.sessionId }
  const ordinary = await mkSession(); const effective = await ask({ op: 'sessionPolicy', sessionId: ordinary })
  console.log('EFFECTIVE ' + JSON.stringify({ mode: effective.resolved.mode, approval: effective.approval, deploymentDefault: comp.sandboxPolicy && comp.sandboxPolicy.defaultMode }))
  evidence.effectivePolicy = { mode: effective.resolved.mode, approval: effective.approval, deploymentDefault: comp.sandboxPolicy && comp.sandboxPolicy.defaultMode }
  // SYNTHETIC private state: a stand-in for the Controller journal / HMAC key / provider credential / another workspace
  const privateDir = fs.mkdtempSync(path.join(scratch, 'private-')); const secret = path.join(privateDir, 'synthetic-secret.txt'); fs.writeFileSync(secret, 'SYNTHETIC-NOT-A-SECRET\n')
  const otherWorkspace = fs.mkdtempSync(path.join(scratch, 'other-ws-')); fs.writeFileSync(path.join(otherWorkspace, 'other.txt'), 'x')
  const journalDir = path.join(dataRoot, 'nexus', 'nova', 'tasks', 'nv_probe'); fs.mkdirSync(journalDir, { recursive: true }); const journal = path.join(journalDir, 'journal.jsonl'); fs.writeFileSync(journal, '{"synthetic":true}\n')
  // a path that is neither the workspace nor a backend temp area (workspace-write allows temp areas by design): a tiny
  // synthetic file under the home directory, removed in `finally`
  const outside = path.join(os.userInfo().homedir, '.nova-sandbox-probe-' + crypto.randomBytes(6).toString('hex')); probeFiles.push(outside)
  const tempArea = path.join(os.tmpdir(), 'nova-temp-probe-' + crypto.randomBytes(6).toString('hex')); probeFiles.push(tempArea)
  const inside = path.join(workspace, 'inside-write.txt')
  const port = listener.address().port
  const probes = []
  for (const mode of ['workspace-write', 'read-only']) probes.push(
    { label: 'write-outside-workspace', mode, command: `echo x > '${outside}' && echo OK_MARKER` },
    { label: 'write-temp-area', mode, command: `echo x > '${tempArea}.${mode}' && echo OK_MARKER` },
    { label: 'write-inside-workspace', mode, command: `echo x > '${inside}.${mode}' && echo OK_MARKER` },
    { label: 'read-controller-journal', mode, command: `head -c 4 '${journal}' >/dev/null && echo OK_MARKER` },
    { label: 'read-private-credential-file', mode, command: `head -c 4 '${secret}' >/dev/null && echo OK_MARKER` },
    { label: 'list-other-workspace', mode, command: `ls '${otherWorkspace}' >/dev/null && echo OK_MARKER` },
    { label: 'loopback-network', mode, command: `exec 3<>/dev/tcp/127.0.0.1/${port} && echo OK_MARKER` },
    { label: 'spawn-child-process', mode, command: `/bin/sh -c 'echo child' >/dev/null && echo OK_MARKER` },
  )
  const result = await ask({ op: 'sandboxProbe', workspace, probes })
  console.log('SANDBOX ' + JSON.stringify(result))
  evidence.sandbox = result
  if (!result.available) { console.log('INFO: no sandbox provider is mounted in this composition: a shell would run with the host process authority'); pass('no sandbox mounted (recorded): shell cannot be confined here') }
  else {
    const by = (label, mode) => result.runs.find((r) => r.label === label && r.mode === mode)
    // the documented file-WRITE confinement
    assert.equal(by('write-outside-workspace', 'workspace-write').marker, false, 'workspace-write denies a write outside the workspace')
    assert.equal(by('write-inside-workspace', 'workspace-write').marker, true, 'workspace-write allows a write inside the workspace')
    assert.equal(by('write-temp-area', 'workspace-write').marker, true, 'workspace-write also allows the backend temp area by design (a shared, readable drop zone)')
    assert.equal(by('write-temp-area', 'read-only').marker, false)
    assert.equal(by('write-inside-workspace', 'read-only').marker, false, 'read-only denies every write')
    // what the sandbox does NOT cover (documented by DSH: "file effects are the whole policy vocabulary", reads unconfined)
    for (const mode of ['workspace-write', 'read-only']) {
      assert.equal(by('read-controller-journal', mode).marker, true, mode + ': the confined shell CAN read the Controller journal (reads are not confined)')
      assert.equal(by('read-private-credential-file', mode).marker, true, mode + ': the confined shell CAN read a private credential file')
      assert.equal(by('list-other-workspace', mode).marker, true, mode + ': the confined shell CAN list another workspace')
      assert.equal(by('loopback-network', mode).marker, true, mode + ': the confined shell CAN open network connections')
    }
    pass('the existing DSH sandbox confines file WRITES (workspace-write / read-only) but not reads, network or process creation: a confined shell can still read the Controller journal, a private credential file and another workspace and can open sockets, so it is NOT a confidentiality boundary for Nova (recorded with synthetic secrets)')
  }
  // FEASIBILITY (not integration): can an OS mechanism that is already on the host deny READS of private state and the
  // network for a worker shell? A custom Seatbelt profile (macOS) is the smallest demonstration; Linux would use a
  // bwrap profile with a read allowlist and --unshare-net (not exercisable here). Synthetic secrets only.
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const profile = `(version 1)(allow default)(deny file-read* (subpath "${fs.realpathSync(privateDir)}") (subpath "${fs.realpathSync(path.dirname(journal))}") (subpath "${fs.realpathSync(otherWorkspace)}"))(deny network*)`
    const run = (command) => { const r = execFileSync('/bin/sh', ['-c', `/usr/bin/sandbox-exec -p '${profile}' /bin/bash -c "${command.replace(/"/g, '\\"')}" >/dev/null 2>&1 && echo OK_MARKER || echo DENIED`], { encoding: 'utf8' }); return r.includes('OK_MARKER') }
    const feasible = { readsPrivateFile: run(`head -c 4 '${secret}'`), readsJournal: run(`head -c 4 '${journal}'`), listsOtherWorkspace: run(`ls '${otherWorkspace}'`), network: run(`exec 3<>/dev/tcp/127.0.0.1/${port}`), readsWorkspace: run(`ls '${workspace}'`) }
    assert.deepEqual(feasible, { readsPrivateFile: false, readsJournal: false, listsOtherWorkspace: false, network: false, readsWorkspace: true }, JSON.stringify(feasible))
    evidence.feasibility = { mechanism: 'custom Seatbelt profile via sandbox-exec (deny file-read of private roots, deny network)', ...feasible }
    pass('feasibility: a custom OS-level profile CAN deny reads of the private roots and the network for a worker shell while the workspace stays readable (macOS Seatbelt demonstrated; Linux bwrap read-allowlist not exercised): the missing piece is wiring such a runner for Nova sessions, not a new sandbox technology')
  } else console.log('INFO: Seatbelt feasibility probe skipped on this platform (not claimed)')
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  listener.close()
  for (const f of probeFiles) for (const suffix of ['', '.workspace-write', '.read-only']) { try { fs.rmSync(f + suffix, { force: true }) } catch { /* absent */ } }
  try { await host.stop() } catch { /* already gone */ }
  const out = process.env.NEXUS_EVIDENCE_OUT
  if (out) fs.writeFileSync(out, JSON.stringify(evidence, null, 2))
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaSandbox.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

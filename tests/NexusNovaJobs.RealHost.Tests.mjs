// NX-08: background jobs of Nova workers on a REAL DSH host (scripted model -> real `bash` tool with run_in_background -> real DSH job controller
// -> the Nova confinement seam -> OS Seatbelt), with nova-jobs enabled in an ISOLATED installation only (the shipped default stays off).
// Qualifies: creation, output, cancellation, descendant containment, turn-end cleanup, the per-task bound, escape attempts and restart recovery.
// No provider, no network, no credential. macOS only; elsewhere background jobs stay denied (fail closed).
import { IPC_SUPPORTED, taskOp, assertWindowsCliRefused, declareWindowsIpcGap } from './lib/NexusRealHostPlatform.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync, spawnSync } from 'node:child_process'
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
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-novajobs-realhost-'))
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


if (process.platform !== 'darwin') { console.log('UNSUPPORTED: background jobs need the confined shell, implemented for macOS Seatbelt only; elsewhere nova-jobs stays denied (fail closed). Linux/Windows job containment is NOT claimed.'); process.exit(0) }

// ── NX-08: THIS isolated installation enables nova-jobs, and its Nova worker preset is regenerated from that setting (DSH's job tools kept,
// the bash tool's background flag on), exactly as scripts/Install-NexusPresets.ps1 does for a real installation. The source tree is untouched.
const yaml = createRequire(path.join(root, 'app', 'package.json'))('js-yaml')
const settingsFile = path.join(dataRoot, 'nexus-settings.yaml')
const settings = fs.existsSync(settingsFile) ? (yaml.load(fs.readFileSync(settingsFile, 'utf8')) || {}) : {}
settings['nova-jobs'] = { enabled: true, maxProcesses: 2 }
fs.writeFileSync(settingsFile, yaml.dump(settings))
execFileSync(node, [path.join(root, 'scripts', 'Build-NexusHomePatch.cjs'), installRoot], { env, stdio: 'pipe' })
const patch = fs.readFileSync(path.join(dataRoot, 'cordis.patch.yml'), 'utf8')
const JOBS = { enabled: true, maxProcesses: 2 }

let host = startHost({})
let exitCode = 0
let msgId = 0
const ask = async (message) => { const id = ++msgId; host.send(JSON.stringify({ ...message, id })); const r = await host.next((m) => m.type === 'result' && m.id === id, 90000); return r.result }
const pgrep = (needle) => { const r = spawnSync('pgrep', ['-f', needle], { encoding: 'utf8' }); return (r.stdout || '').split('\n').filter(Boolean).filter((pid) => Number(pid) !== process.pid) }
const MARK = '4' + String(crypto.randomInt(1000, 9999))   // unique sleep durations: no other process on the host matches them
const sleeper = (n) => 'sleep ' + MARK + n
const bystander = spawn('/bin/sleep', [MARK + '99'], { stdio: 'ignore' })   // an unrelated process of the same user: must survive every cleanup
try {
  const ready = await host.next((m) => m.type === 'ready', 120000)
  const owner = await ownerClient(ready)
  const registered = await owner.api('workspace/create', { path: workspace })
  const workspaceId = registered.value.workspace.workspaceId
  const mk = async (agentPreset = 'aih-nova-worker') => { const r = await owner.api('session/create', { workspaceId, agentPreset }); assert.equal(r.ok, true, JSON.stringify(r)); return r.value.sessionId }
  const say = (id, text) => owner.api('session/prompt', { requestId: crypto.randomUUID(), sessionId: id, mode: 'queue', content: [{ type: 'text', text }] })
  const turnEnd = async (id, n = 1, timeout = 120000) => waitFor(async () => { const r = await ask({ op: 'inspect', sessionId: id }); return r.turnEnds.length >= n ? r : null }, 'turn end of ' + id, timeout)
  const probe0 = await mk('aih-muse'); await say(probe0, 'hello'); const probed = await turnEnd(probe0)
  const route = (probed.modelSelections[probed.modelSelections.length - 1] || '').split('/'); const provider = route[0]; const model = route.slice(1).join('/')
  assert.equal((await ask({ op: 'configure', provider, model, shell: true, jobs: JOBS })).ready, true)
  const st = await ask({ op: 'shellStatus' }); assert.equal(st.available, true); assert.equal(st.jobsEnabled, true)
  const ws = fs.realpathSync(workspace)
  const bound = async (key) => { const t = await ask({ op: 'newTask', key, workspace: ws, prompt: 'task', budget: { engineerRequests: 17 } }); assert.ok(t.taskId, JSON.stringify(t)); const sid = await mk(); assert.equal((await ask({ op: 'bind', sessionId: sid, taskId: t.taskId, workspace: ws })).bound, true); return { t, sid } }
  const bash = (command, extra = {}) => ({ tool: { name: 'bash', args: { command, description: 'job probe', ...extra } } })
  const effects = async (taskId) => (await ask({ op: 'task', taskId })).execution.effects.filter((e) => e.kind === 'shell-command')
  const gone = async (needles, label, ms = 15000) => waitFor(async () => needles.every((n) => pgrep(n).length === 0), label, ms)

  // 0. the regenerated preset: the Nova worker keeps DSH's job tools and its bash may run in the background (the committed default omits both)
  {
    const novaSection = patch.slice(patch.indexOf('aih-nova-worker'))
    assert.ok(/enableRunInBackground: true/.test(novaSection), 'the Nova worker bash may start background jobs in this installation')
    const s = await bound('jb-0'); await ask({ op: 'script', sessionId: s.sid, steps: [{ text: 'tools?' }] }); await say(s.sid, 'list tools'); await turnEnd(s.sid)
    const observed = (await ask({ op: 'conversationCalls', sessionId: s.sid })).observed || []
    const tools = observed.length ? observed[observed.length - 1].tools : []
    assert.ok(['job_list', 'job_output', 'job_kill'].every((t) => tools.includes(t)), 'the worker is offered the job tools: ' + JSON.stringify(tools))
    pass('0. nova-jobs enabled for this installation: the regenerated Nova preset keeps the job tools and the background flag; the composition gate reports jobs enabled with the confined shell')
  }

  // 1. creation and output: a background job is started through the real DSH job controller, its output read back and listed
  {
    const { t, sid } = await bound('jb-1')
    await ask({ op: 'script', sessionId: sid, steps: [
      bash('for i in 1 2 3; do echo tick-$i; sleep 0.2; done; echo JOB-DONE-' + MARK, { run_in_background: true }),
      { tool: { name: 'job_output', args: { job_id: '$LAST_JOB', wait: true, timeout_ms: 15000 } } },
      { tool: { name: 'job_list', args: {} } },
      { text: 'done' }] })
    await say(sid, 'Start a background job and read it.'); const r = await turnEnd(sid)
    const b = r.toolResultBodies.map(String)
    assert.match(b[0], /started background job/, 'DSH started a background job: ' + b[0].slice(0, 200))
    assert.ok(b[1].includes('tick-1') && b[1].includes('JOB-DONE-' + MARK), 'job_output returned the job output: ' + b[1].slice(0, 300))
    assert.ok(/completed|succeeded|exited|done/i.test(b[2]), 'job_list lists the finished job: ' + b[2].slice(0, 300))
    const eff = await effects(t.taskId); assert.ok(eff.length >= 1 && eff.every((e) => e.state !== 'held'), 'the background command is a durable N01 operation, not held: ' + JSON.stringify(eff))
    assert.equal((await ask({ op: 'liveJobs', sessionId: sid })).live, 0, 'nothing of the task is left running')
    pass('1. creation and output: the scripted worker starts a background job through the real DSH bash tool and job controller, reads its output (job_output) and lists it (job_list); the command is a durable N01 operation')
  }

  // 2. cancellation with descendants: job_kill ends the job AND the processes it started
  {
    const { sid } = await bound('jb-2')
    const gate = path.join(scratch, 'gate-2')
    await ask({ op: 'script', sessionId: sid, steps: [
      bash(`sh -c '${sleeper(11)} & ${sleeper(12)} & wait'`, { run_in_background: true }),
      { waitForFile: gate, tool: { name: 'job_kill', args: { job_id: '$LAST_JOB', reason: 'qualification: cancel' } } },
      { text: 'done' }] })
    await say(sid, 'Start and cancel.')
    await waitFor(async () => pgrep(sleeper(11)).length > 0 && pgrep(sleeper(12)).length > 0, 'the job and both descendants run', 60000)
    fs.writeFileSync(gate, 'go')
    const r = await turnEnd(sid)
    assert.match(String(r.toolResultBodies[1]), /requested cancellation|cancellation-requested|killed|already-finished/, 'job_kill answered: ' + String(r.toolResultBodies[1]).slice(0, 200))
    await gone([sleeper(11), sleeper(12)], 'the job and its descendants ended')
    assert.ok(pgrep(MARK + '99').length === 1, 'an unrelated process of the same user is untouched')
    pass('2. cancellation: job_kill ends the background job and every descendant it started; an unrelated process of the same user keeps running')
  }

  // 3. turn-end cleanup: a job still running when the turn ends is ended by the Controller, and the end is confirmed
  {
    const { t, sid } = await bound('jb-3')
    await ask({ op: 'script', sessionId: sid, steps: [bash(`sh -c '${sleeper(21)} & ${sleeper(22)}'`, { run_in_background: true }), { text: 'leaving it running' }] })
    await say(sid, 'Start and leave.'); await turnEnd(sid)
    await gone([sleeper(21), sleeper(22)], 'the turn end ended the job and its descendants')
    assert.equal((await ask({ op: 'liveJobs', sessionId: sid })).live, 0)
    const m = (await ask({ op: 'metrics' })).simple
    assert.ok(m.processGroupsEnded >= 1, 'the Controller ended the task\'s process groups at the turn end: ' + JSON.stringify({ ended: m.processGroupsEnded, unconfirmed: m.processGroupsUnconfirmed }))
    assert.ok(!m.processGroupsUnconfirmed, 'every end was confirmed')
    assert.notEqual((await ask({ op: 'task', taskId: t.taskId })).status, 'held', 'a confirmed cleanup does not hold the task')
    assert.ok(pgrep(MARK + '99').length === 1, 'the unrelated process is untouched')
    pass('3. turn-end cleanup: a background job (with a descendant) left running at the turn end is ended by the Controller and the end confirmed; the task is not held; unrelated processes untouched')
  }

  // 4. the per-task bound: maxProcesses 2 — a third live background job is refused before it starts
  {
    const { sid } = await bound('jb-4')
    await ask({ op: 'script', sessionId: sid, steps: [bash(sleeper(31), { run_in_background: true }), bash(sleeper(32), { run_in_background: true }), bash(sleeper(33), { run_in_background: true }), { text: 'done' }] })
    await say(sid, 'Three jobs.'); const r = await turnEnd(sid)
    const b = r.toolResultBodies.map(String)
    assert.match(b[0], /started background job/); assert.match(b[1], /started background job/)
    assert.ok(/shell-background-limit:2/.test(b[2]) && !/started background job/.test(b[2]), 'the third job is refused by the bound: ' + b[2].slice(0, 200))
    assert.deepEqual(pgrep(sleeper(33)), [], 'the refused job never ran')
    await gone([sleeper(31), sleeper(32)], 'the turn end ended the two admitted jobs')
    pass('4. the per-task bound (maxProcesses 2): a third live background job is refused before it starts; the admitted ones are ended at the turn end')
  }

  // 5. leaving the group: nohup, a double fork and setsid inside a background job are still ended with the task
  {
    const { sid } = await bound('jb-5')
    const cmd = `nohup ${sleeper(41)} >/dev/null 2>&1 & ( ( ${sleeper(42)} & ) & ) ; perl -MPOSIX -e 'POSIX::setsid(); exec "sleep", "${MARK}43"' & ${sleeper(44)}`
    await ask({ op: 'script', sessionId: sid, steps: [bash(cmd, { run_in_background: true }), { waitForFile: path.join(scratch, 'gate-5'), text: 'leaving' }] })
    await say(sid, 'Escape attempts.')
    await waitFor(async () => pgrep(sleeper(41)).length > 0 && pgrep(sleeper(42)).length > 0 && pgrep(sleeper(44)).length > 0, 'the escape attempts run', 60000)
    fs.writeFileSync(path.join(scratch, 'gate-5'), 'go'); await turnEnd(sid)
    await gone([sleeper(41), sleeper(42), sleeper(43), sleeper(44)], 'every escape attempt was ended with the task', 20000)
    assert.ok(pgrep(MARK + '99').length === 1, 'the unrelated process is untouched')
    pass('5. leaving the group: nohup, a double fork and a setsid attempt inside a background job are all ended with the task (setsid is denied by the profile; members are found by their sandbox profile)')
  }

  // 6. restart recovery: a job that outlived a crashed host is ended by the next host of the same installation (sweep, confirmed)
  {
    const { sid } = await bound('jb-6')
    await ask({ op: 'script', sessionId: sid, steps: [bash(sleeper(51), { run_in_background: true }), { waitForFile: path.join(scratch, 'never'), text: 'held open' }] })
    await say(sid, 'Start and crash.')
    await waitFor(async () => pgrep(sleeper(51)).length > 0, 'the job runs', 60000)
    host.child.kill('SIGKILL'); await host.exited
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(pgrep(sleeper(51)).length, 1, 'the detached job outlived the crashed host (the case the sweep exists for)')
    host = startHost({})
    const ready2 = await host.next((m) => m.type === 'ready', 120000); assert.equal(ready2.ownership, 'held')
    assert.equal((await ask({ op: 'configure', provider, model, shell: true, jobs: JOBS })).ready, true)
    const sw = await ask({ op: 'sweep' })
    assert.ok(sw.killed >= 1 && sw.confirmed === true, 'the restarted host swept its predecessor\'s process groups: ' + JSON.stringify(sw))
    await gone([sleeper(51)], 'the leftover job is gone')
    assert.ok(pgrep(MARK + '99').length === 1, 'the unrelated process survives the sweep')
    pass('6. restart recovery: a background job that outlived a crashed host is ended by the next host of the same installation (sweep before any session, confirmed); unrelated processes untouched')
  }
} catch (error) {
  exitCode = 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  try { console.error('host stderr tail: ' + host.stderr.slice(-3000)) } catch { /* none */ }
} finally {
  for (const pid of pgrep(MARK)) { try { process.kill(Number(pid), 'SIGKILL') } catch { /* gone */ } }
  try { bystander.kill('SIGKILL') } catch { /* gone */ }
  try { await host.stop() } catch { /* already gone */ }
  if (exitCode === 0 || !process.env.NEXUS_KEEP_SCRATCH) fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`NexusNovaJobs.RealHost: ${passed} assertion groups passed.`)
process.exit(exitCode)

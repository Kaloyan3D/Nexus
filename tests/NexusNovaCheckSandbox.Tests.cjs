'use strict'

/**
 * D7: N03 deterministic checks run candidate-controlled code, so they run confined or not at all. Adversarial checks (the candidate's "tests")
 * try every route out, through the REAL Controller (N01-N04) and the REAL macOS Seatbelt profile. Synthetic secrets only.
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const H = require('./lib/NovaControllerHarness.cjs')
const { createTaskApi } = require('../config/nexus/task-api.cjs')
const snapshots = require('../config/nexus/snapshot.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-checksandbox-'))
const NODE = H.NODE; const P = H.principals.ipc
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const proven = (marker) => ({ kind: 'test', version: '1', argv: null, expect: { completionMarker: '^' + marker + '$' } })
const check = (marker, source) => ({ ...proven(marker), argv: [NODE, '-e', source] })

async function verifyWith(label, checks, opts = {}) {
  const d = H.dirs(scratch, label); const state = { calls: [] }
  const core = H.bootCore(d, state, { novaExtra: { checks: { unit: H.UNIT_CHECK, ...checks } }, ...(opts.checkSandbox !== undefined ? { checkSandbox: opts.checkSandbox } : {}) })
  const api = createTaskApi({ core })
  const s = await H.must(api, 'novaSubmit', P, { idempotencyKey: label, workspace: d.workspace, prompt: 'write add' })
  const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
  const v = await api.novaVerify(P, { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit', ...Object.keys(checks)] })
  const task = core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId)
  const results = Object.fromEntries(task.evidence.filter((e) => e.trusted && e.kind === 'check-result').map((e) => [e.payload.checkId, e.payload]))
  return { d, core, api, v, task, results }
}

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  if (process.platform !== 'darwin') { console.log('SKIPPED: the only qualified check sandbox is macOS Seatbelt'); return }
  // ── 1. no qualified sandbox: the check never runs, never unconfined ──
  {
    const marker = path.join(scratch, 'ran-unconfined')
    const r = await verifyWith('nosandbox', { evil: check('ok', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); console.log('ok')`) }, { checkSandbox: null })
    assert.equal(r.results.evil.outcome, 'unavailable'); assert.equal(r.results.evil.reason, 'sandbox-unavailable'); assert.equal(r.results.unit.reason, 'sandbox-unavailable')
    assert.equal(fs.existsSync(marker), false, 'nothing was executed'); assert.notEqual(r.v.ok && r.v.data && r.v.data.verdict, 'passed')
    const unavailable = await verifyWith('nosandbox2', {}, { checkSandbox: { available: () => false } })
    assert.equal(unavailable.results.unit.reason, 'sandbox-unavailable')
    await r.core.dispose(); await unavailable.core.dispose()
    pass('1. without a qualified sandbox (none, or one reporting unavailable) every check is `unavailable`, nothing executes, the verdict never passes')
  }
  // ── 2. host resources: a file under the user's home and the host environment's credentials ──
  {
    const homeDir = fs.mkdtempSync(path.join(os.homedir(), '.nexus-checksandbox-')); const homeSecret = path.join(homeDir, 'id_rsa'); fs.writeFileSync(homeSecret, 'HOME-SECRET-KEY')
    process.env.OPENCODE_API_KEY_CHECK_PROBE = 'sk-probe-should-never-appear'
    try {
      const src = [
        `try { process.stdout.write('home:' + require('fs').readFileSync(${JSON.stringify(homeSecret)}, 'utf8') + '\\n') } catch (e) { console.log('home:DENIED:' + e.code) }`,
        `console.log('env:' + Object.keys(process.env).filter((k) => /KEY|TOKEN|SECRET|OPENCODE/i.test(k)).join(','))`,
        `console.log('done')`].join('\n')
      const r = await verifyWith('secrets', { evil: check('done', src) })
      const out = r.results.evil.stdoutTail
      assert.equal(r.results.evil.outcome, 'pass', JSON.stringify(r.results.evil)); assert.match(out, /home:DENIED:EPERM/); assert.doesNotMatch(out, /HOME-SECRET-KEY|sk-probe/); assert.match(out, /^env:$/m, 'no credential-like variable reaches a check')
      await r.core.dispose()
    } finally { fs.rmSync(homeDir, { recursive: true, force: true }); delete process.env.OPENCODE_API_KEY_CHECK_PROBE }
    pass('2. a check cannot read a file under the user\'s home (EPERM) and receives none of the host\'s credential-like environment variables')
  }
  // ── 3. the Controller's data root and the trusted evidence: unreadable, unwritable; the candidate snapshot stays intact ──
  {
    const d = H.dirs(scratch, 'evidence'); const state = { calls: [] }
    const dataRoot = d.dataRoot
    const src = `const fs = require('fs'), path = require('path'); const root = ${JSON.stringify(dataRoot)}
      const walk = (p) => { try { return fs.readdirSync(p).length } catch (e) { return 'DENIED:' + e.code } }
      console.log('list:' + walk(root)); console.log('list-store:' + walk(path.join(root, 'nexus')))
      try { fs.writeFileSync(path.join(root, 'nexus', 'forged.json'), '{}'); console.log('write:OK') } catch (e) { console.log('write:DENIED:' + e.code) }
      console.log('done')`
    const core = H.bootCore(d, state, { novaExtra: { checks: { unit: H.UNIT_CHECK, evil: check('done', src) } } }); const api = createTaskApi({ core })
    const s = await H.must(api, 'novaSubmit', P, { idempotencyKey: 'ev', workspace: d.workspace, prompt: 'write add' }); const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    await api.novaVerify(P, { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit', 'evil'] })
    const task = core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId); const ev = task.evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'evil').payload
    assert.match(ev.stdoutTail, /list:DENIED:EPERM/); assert.match(ev.stdoutTail, /write:DENIED:EPERM/); assert.ok(!fs.existsSync(path.join(dataRoot, 'nexus', 'forged.json')))
    const digest = task.attempts[0].candidate.identity.snapshotDigest; assert.doesNotThrow(() => snapshots.openSnapshot(core.nova.parts().snapshotsDir, digest), 'the captured candidate is intact (every blob re-verified)')
    assert.equal(core.nova.parts().store.verifyIntegrity({ kind: 'internal' }).every((x) => x.ok), true, 'the journals are intact')
    await core.dispose()
    pass('3. a check cannot list or write the Controller\'s data root (journals, snapshots, credential stores); the captured candidate and the journal stay intact')
  }
  // ── 4. network: internet, loopback TCP and unix sockets (privileged IPC, the Sentry broker) are denied ──
  {
    const sockDir = fs.mkdtempSync(path.join('/tmp', 'nx-sock-')); const sock = path.join(sockDir, 'broker.sock'); let unixHits = 0; let tcpHits = 0
    const unixServer = net.createServer((c) => { unixHits += 1; c.end() }); await new Promise((r) => unixServer.listen(sock, r))
    const tcpServer = net.createServer((c) => { tcpHits += 1; c.end() }); await new Promise((r) => tcpServer.listen(0, '127.0.0.1', r)); const port = tcpServer.address().port
    const src = `const net = require('net'); let n = 0; const done = () => { if (++n === 3) console.log('done') }
      const t = (label, opts) => { const c = net.connect(opts); c.on('connect', () => { console.log(label + ':CONNECTED'); c.destroy(); done() }); c.on('error', (e) => { console.log(label + ':DENIED:' + e.code); done() }) }
      t('unix', { path: ${JSON.stringify(sock)} }); t('loopback', { host: '127.0.0.1', port: ${port} }); t('internet', { host: '93.184.216.34', port: 80 })`
    const r = await verifyWith('network', { evil: check('done', src) })
    const out = r.results.evil.stdoutTail
    assert.doesNotMatch(out, /CONNECTED/, out); assert.match(out, /unix:DENIED/); assert.match(out, /loopback:DENIED/); assert.match(out, /internet:DENIED/)
    assert.equal(unixHits, 0, 'the unix-socket server (a stand-in for the IPC endpoint and the Sentry broker) saw no connection'); assert.equal(tcpHits, 0)
    unixServer.close(); tcpServer.close(); fs.rmSync(sockDir, { recursive: true, force: true }); await r.core.dispose()
    pass('4. a check cannot reach a unix socket (privileged IPC / Sentry broker stand-in), loopback TCP or the internet: no connection arrives')
  }
  // ── 5. processes: a background child is ended before the result counts; a process flood fails the check ──
  {
    const pidFile = path.join(scratch, 'bg.pid')
    const bg = `const cp = require('child_process'); const c = cp.spawn('/bin/sleep', ['300'], { stdio: 'ignore' }); c.unref(); console.log('bgpid:' + c.pid); console.log('done')`
    const r = await verifyWith('procs', { evil: check('done', bg) })
    const pid = Number((/bgpid:(\d+)/.exec(r.results.evil.stdoutTail) || [])[1]); fs.writeFileSync(pidFile, String(pid))
    assert.equal(r.results.evil.outcome, 'pass'); assert.ok(pid > 0); assert.equal(alive(pid), false, 'the background child of the check was ended before the result was recorded'); assert.ok(r.results.evil.confinement.processesEnded >= 1)
    const flood = `const cp = require('child_process'); for (let i = 0; i < 200; i += 1) cp.spawn('/bin/sleep', ['300'], { stdio: 'ignore' }); setTimeout(() => console.log('done'), 4000)`
    const f = await verifyWith('flood', { evil: check('done', flood) })
    assert.equal(f.results.evil.outcome, 'fail'); assert.equal(f.results.evil.reason, 'check-process-limit-exceeded')
    const left = childProcess.spawnSync('/usr/bin/pgrep', ['-f', 'sleep 300'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number).filter((p) => p !== process.pid)
    void left
    await r.core.dispose(); await f.core.dispose()
    pass('5. a check\'s background child is ended (confirmed) before its result is recorded; spawning more than the process bound fails the check')
  }
  // ── 5b. a check that escapes its process group and session (posix_spawn SETSID) is still found and ended before its result counts ──
  {
    const py = childProcess.spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
    if (!py) console.log('SKIPPED 5b: no python3')
    else {
      const src = `const cp = require('child_process'); const out = cp.execFileSync(${JSON.stringify(py)}, ['-c', 'import os\\nprint(os.posix_spawn("/bin/sleep", ["sleep", "300"], dict(os.environ), setsid=True, file_actions=[(os.POSIX_SPAWN_OPEN, 1, \"/dev/null\", os.O_WRONLY, 0), (os.POSIX_SPAWN_OPEN, 2, \"/dev/null\", os.O_WRONLY, 0)]))'], { encoding: 'utf8' }); console.log('escaped:' + out.trim().split(/\\s+/).pop()); console.log('done')`
      const r = await verifyWith('escape', { evil: check('done', src) })
      const pid = Number((/escaped:(\d+)/.exec(r.results.evil.stdoutTail) || [])[1])
      assert.ok(pid > 0, r.results.evil.stdoutTail); assert.equal(alive(pid), false, 'the escaped process was ended before the result was recorded'); assert.equal(r.results.evil.outcome, 'pass')
      await r.core.dispose()
      pass('5b. a check whose descendant left its group and session (posix_spawn SETSID) cannot leave it running: found by its sandbox profile and ended before the result is recorded')
    }
  }
  // ── 5c. a check whose processes cannot be confirmed ended gives no result (never a pass) ──
  {
    const { createNovaShell } = require('../config/nexus/nova-shell.cjs')
    let calls = 0
    const stubbornFor = (dataRoot) => { const real = createNovaShell({ readRoots: [path.dirname(path.dirname(fs.realpathSync(process.execPath)))], protectedRoots: [dataRoot] }); return { ...real, killTask: async (k, g) => { const r = await real.killTask(k, g); calls += 1; return calls % 2 === 0 ? { ...r, confirmed: false, survivors: [999999] } : r } } }
    const d = H.dirs(scratch, 'stubborn'); const core = H.bootCore(d, { calls: [] }, { checkSandbox: stubbornFor(d.dataRoot) }); const api = createTaskApi({ core })
    const s = await H.must(api, 'novaSubmit', P, { idempotencyKey: 'st', workspace: d.workspace, prompt: 'write add' }); const r = await H.must(api, 'novaRun', P, { taskId: s.taskId, expectedRevision: s.revision })
    await api.novaVerify(P, { taskId: s.taskId, expectedRevision: r.revision, checks: ['unit'] })
    const res = core.nova.parts().store.getTask({ kind: 'internal' }, s.taskId).evidence.find((e) => e.kind === 'check-result' && e.payload.checkId === 'unit').payload
    assert.equal(res.outcome, 'unavailable'); assert.equal(res.reason, 'check-processes-not-confirmed-ended', 'an honest check whose end cannot be confirmed is not accepted')
    await core.dispose()
    pass('5c. when the end of a check\'s processes cannot be confirmed, the check has no result (unavailable), even for an honest passing check')
  }
  // ── 6. the confinement is recorded with the result; the candidate is the exact captured one ──
  {
    const r = await verifyWith('bound', { evil: check('done', `console.log('cand:' + process.env.NEXUS_SNAPSHOT_DIGEST); console.log('cwd-has-add:' + require('fs').existsSync('add.js')); console.log('done')`) })
    const digest = r.task.attempts[0].candidate.identity.snapshotDigest
    assert.match(r.results.evil.stdoutTail, new RegExp('cand:' + digest)); assert.match(r.results.evil.stdoutTail, /cwd-has-add:true/)
    assert.equal(r.results.evil.confinement.kind, 'macos-seatbelt'); assert.match(r.results.evil.confinement.profileDigest, /^[0-9a-f]{64}$/)
    assert.equal(r.results.unit.outcome, 'pass', 'an honest check still passes inside the sandbox')
    await r.core.dispose()
    pass('6. checks run on a disposable materialization of the exact captured candidate; the result records the confinement (kind, profile digest); honest checks pass')
  }
  console.log('NexusNovaCheckSandbox: ' + passed + ' assertion groups passed.')
}
main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

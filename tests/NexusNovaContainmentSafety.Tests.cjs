'use strict'

/**
 * Process containment SAFETY (incident 2026-12-02: a too-loose membership test matched macOS system daemons and the shell signalled
 * same-user agents). This suite NEVER signals a host process: the shell's signal function is a recorder, and every signal it would send must
 * target the task's own processes. Unrelated same-user processes, system services, other sandbox instances, other tasks and installations,
 * reused PIDs, identity changes between discovery and termination, and missing or ambiguous ownership evidence are all covered. An ambiguous
 * process is never signalled, and it makes the cleanup unconfirmed (the Controller then holds the task and accepts nothing).
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createNovaShell } = require('../config/nexus/nova-shell.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-safety-'))
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-safety-data-'))
const nodeRoot = path.dirname(path.dirname(fs.realpathSync(process.execPath)))
const mine = []   // every process this test started: killed by the TEST at the end (by pid, never through the shell)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const spawnDetached = (argv) => { const c = childProcess.spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' }); c.unref(); mine.push(c.pid); return c.pid }
const recorder = () => { const sent = []; return { sent, fn: (pid, sig) => { sent.push({ pid, sig }) } } }
const pidsOf = (rec) => [...new Set(rec.sent.map((s) => Math.abs(s.pid)))]

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  const real = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch })
  if (!real.available()) { console.log('SKIPPED: the sandbox is unavailable here (' + real.problems().join(', ') + ')'); return }
  // ── 1. a mixed host: only the task's own processes are ever targeted ──
  {
    const rec = recorder()
    const shell = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, signal: rec.fn })
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-'))
    const target = spawnDetached(shell.confineArgv(['/bin/sleep', '120'], { workspaceRoot: ws, taskKey: 'target' }))
    const otherTask = spawnDetached(shell.confineArgv(['/bin/sleep', '120'], { workspaceRoot: ws, taskKey: 'other-task' }))
    const otherInstall = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [fs.mkdtempSync(path.join(os.tmpdir(), 'nova-safety-other-'))], tempBase: scratch })
    const foreignInstall = spawnDetached(otherInstall.confineArgv(['/bin/sleep', '120'], { workspaceRoot: ws, taskKey: 'target' }))
    const lenient = spawnDetached(['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny file-read-data (subpath "' + fs.realpathSync(os.homedir()) + '"))', '/bin/sleep', '120'])   // like a system service's profile
    const plain = spawnDetached(['/bin/sleep', '120'])
    await wait(800)
    const procs = shell.processesOf('target').map((p) => p.pid)
    assert.deepEqual(procs, [target], 'only the target task\'s process is listed (no other task, installation, lenient sandbox, plain process or system service)')
    const r = await shell.killTask('target', 200)
    const hit = pidsOf(rec); assert.ok(hit.length >= 1 && hit.every((p) => p === target), 'signals went only to the target task: ' + JSON.stringify(rec.sent))
    for (const p of [otherTask, foreignInstall, lenient, plain]) assert.ok(!hit.includes(p), 'never signalled: ' + p)
    assert.equal(r.confirmed, false, 'a recorder ends nothing, so the end is not confirmed (and is reported as such)')
    pass('1. on a mixed host (another task, another installation, a lenient system-style sandbox, a plain same-user process, every running system service) only the target task\'s process is listed and signalled')
  }
  // ── 2. identity change between discovery and termination: a process that is no longer a member is not signalled ──
  {
    const rec = recorder(); const plain = spawnDetached(['/bin/sleep', '120']); const seen = new Map()
    // a probe that calls `plain` a member the first time it is asked and not afterwards (its identity changed between scan and signal)
    const probe = { sandboxedRaw: (pid) => { if (pid !== plain) return 0; const n = (seen.get(pid) || 0) + 1; seen.set(pid, n); return n === 1 ? 1 : 0 }, readRaw: (pid, p) => (/\.nova-member-/.test(p) || p === fs.realpathSync(os.homedir()) ? 1 : 0) }
    const shell = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, signal: rec.fn, sandboxProbe: probe })
    await shell.killTask('identity', 100)
    assert.ok(!pidsOf(rec).includes(plain), 'the re-check before the signal found it is no longer the task\'s: not signalled'); assert.ok(seen.get(plain) >= 2, 'ownership was asked again right before signalling')
    pass('2. a process whose ownership changes between discovery and termination is re-checked right before the signal and not signalled')
  }
  // ── 3. ambiguous or missing ownership evidence: never signalled; cleanup unconfirmed (the task is held) ──
  {
    const rec = recorder(); const plain = spawnDetached(['/bin/sleep', '120'])
    const ambiguous = { sandboxedRaw: (pid) => (pid === plain ? 1 : 0), readRaw: (pid) => (pid === plain ? -1 : 0) }
    const shell = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, signal: rec.fn, sandboxProbe: ambiguous })
    const r = await shell.killTask('ambiguous', 100)
    assert.ok(!pidsOf(rec).includes(plain), 'an ambiguous process is never signalled'); assert.equal(r.confirmed, false, 'its existence makes the cleanup unconfirmed'); assert.ok(r.ambiguous.includes(plain))
    assert.ok(shell.processesOf('ambiguous').some((p) => p.pid === plain && p.ambiguous), 'and it blocks capture like a live process')
    const broken = { sandboxedRaw: () => { throw new Error('probe failure') }, readRaw: () => { throw new Error('probe failure') } }
    const rec2 = recorder(); const shell2 = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, signal: rec2.fn, sandboxProbe: broken })
    const r2 = await shell2.killTask('broken', 100)
    assert.deepEqual(rec2.sent, [], 'a failing probe signals nothing'); assert.equal(r2.confirmed, false, 'and confirms nothing: the task is held')
    pass('3. ambiguous ownership (no clear kernel answer) or a failing probe: nothing is signalled, the cleanup is unconfirmed (the Controller holds the task and accepts nothing), and capture is blocked')
  }
  // ── 4. PID reuse: a record whose process is not the recorded one is never signalled ──
  {
    const rec = recorder(); const shell = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, signal: rec.fn })
    const unrelated = spawnDetached(['/bin/sleep', '120']); await wait(1200)
    const dir = shell.privateTemp('reuse'); fs.writeFileSync(path.join(dir, 'pids', 'p' + unrelated), unrelated + ' ' + Math.floor(Date.now() / 1000 - 3600) + '\n')
    await shell.killTask('reuse', 100)
    assert.ok(!pidsOf(rec).includes(unrelated), 'a group whose leader started after its record is a reused PID: never signalled')
    pass('4. a recorded PID that now belongs to a process started after the record (PID reuse) is never signalled')
  }
  // ── 5. the shell refuses to run at all without the kernel ownership probe ──
  {
    const s = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, sandboxProbe: null })
    assert.equal(s.available(), false); assert.ok(s.problems().some((p) => /membership-probe/.test(p)))
    pass('5. without the ownership probe the shell is unavailable: no worker shell, no sandboxed checks (fail closed)')
  }
  // ── 6. host restart (incident 2026-12-03): the startup sweep of a previous host's records ends that host's leftover task process and
  //       nothing else: not another app's leaderless process group whose id an old record names, not a sandboxed service ──
  {
    const sha = (s) => require('node:crypto').createHash('sha256').update(s).digest('hex')
    const data6 = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-safety-restart-'))
    const opts = { readRoots: [nodeRoot], protectedRoots: [data6], tempBase: scratch }
    const base = path.join(fs.realpathSync(scratch), 'nova-' + sha(data6).slice(0, 12))
    const before = createNovaShell({ ...opts, signal: recorder().fn })
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-'))
    const leftover = spawnDetached(before.confineArgv(['/bin/sleep', '120'], { workspaceRoot: ws, taskKey: 'left-behind' }))
    const record = path.join(base, 'task-' + sha('left-behind').slice(0, 24), 'pids', 'p' + leftover)
    for (let i = 0; i < 150 && !fs.existsSync(record); i += 1) await wait(20)
    assert.ok(fs.existsSync(record), 'the confined command recorded its group')
    // another app's process group whose leader has exited (like an Electron helper group), named by a 3-day-old record of a previous task
    const shPid = spawnDetached(['/bin/sh', '-c', '/bin/sleep 120 & exit 0']); await wait(300)
    const staleDir = path.join(base, 'task-' + sha('stale-task').slice(0, 24))
    fs.mkdirSync(path.join(staleDir, 'pids'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(staleDir, 'pids', 'p' + shPid), shPid + ' ' + (Math.floor(Date.now() / 1000) - 3 * 86400) + '\n')
    const service = spawnDetached(['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny file-read-data (subpath "' + fs.realpathSync(os.homedir()) + '"))', '/bin/sleep', '120'])
    await wait(200)
    const rec = recorder()
    const after = createNovaShell({ ...opts, signal: rec.fn })   // a new host process of the same installation
    await after.sweep(100)
    assert.ok(rec.sent.some((s) => s.pid === -leftover), 'the previous host\'s leftover task process group is ended')
    assert.ok(!pidsOf(rec).includes(shPid), 'a leaderless foreign group named by an old record is never signalled')
    assert.ok(!pidsOf(rec).includes(service), 'a sandboxed service-like process is never taken for an escaped task process')
    assert.deepEqual(pidsOf(rec).filter((p) => p !== leftover), [], 'nothing else is signalled')
    fs.rmSync(data6, { recursive: true, force: true })
    pass('6. after a host restart the sweep ends only the previous host\'s own task processes (no foreign leaderless group, no sandboxed service)')
  }
  console.log('NexusNovaContainmentSafety: ' + passed + ' assertion groups passed.')
}
main().then(() => {}, (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 }).finally(() => {
  for (const pid of mine) { try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } } }
  fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(dataRoot, { recursive: true, force: true })
})

'use strict'

/**
 * NX-08 (D3): background processes of a Nova task are owned, bounded and ended by the Controller. REAL processes under the REAL macOS Seatbelt
 * profile (sandbox-exec), started the way DSH's bash tool starts a background job (detached: its own process group). Elsewhere the sandbox is
 * unavailable and the groups needing it are reported SKIPPED (never passed).
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createNovaShell } = require('../config/nexus/nova-shell.cjs')
const { toolVerdict } = require('../config/nexus/nova-simple.cjs')
const { readNovaJobs } = require('../config/nexus/nova-jobs-settings.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-jobs-'))
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-jobs-data-'))
const nodeRoot = path.dirname(path.dirname(fs.realpathSync(process.execPath)))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(f, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await wait(50) } return f() }
/** Start a confined command the way DSH starts a background job: detached (its own process group), not awaited. */
function background(shell, ws, key, cmd) { const argv = shell.confineArgv(['/bin/sh', '-c', cmd], { workspaceRoot: ws, taskKey: key }); const c = childProcess.spawn(argv[0], argv.slice(1), { cwd: ws, detached: true, stdio: 'ignore' }); c.unref(); return c }

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  // ── 0a. the gate: job tools and background starts only with jobs enabled and the confined shell ──
  {
    const b = { workspaceRoot: scratch, taskId: 't' }
    for (const name of ['job_list', 'job_output', 'job_kill']) {
      assert.match(toolVerdict(b, name, { id: 'j1' }, [], true, false), /^tool-not-available/, name + ' without jobs')
      assert.match(toolVerdict(b, name, { id: 'j1' }, [], false, true), /^tool-not-available/, name + ' without the confined shell')
      assert.equal(toolVerdict(b, name, { id: 'j1' }, [], true, true), null, name + ' with both')
      assert.equal(toolVerdict(b, name, { id: 'j1', path: '/etc' }, [], true, true), 'tool-path-argument-invalid:job')
    }
    assert.equal(toolVerdict(b, 'bash', { command: 'sleep 1', run_in_background: true }, [], true, false), 'shell-background-denied')
    assert.equal(toolVerdict(b, 'bash', { command: 'sleep 1', run_in_background: true }, [], true, true), null)
    assert.equal(toolVerdict(b, 'bash', { command: 'sleep 1', run_in_background: true, sandbox_permissions: 'x' }, [], true, true), 'shell-escalation-denied', 'no escalation through a background start')
    assert.equal(toolVerdict(b, 'process_list', {}, [], true, true), 'tool-not-available-in-nova-simple:process_list', 'no host process tools')
    pass('0a. gate: job_list/job_output/job_kill and run_in_background only with jobs enabled AND the confined shell; no path arguments, no escalation, no host process tools')
  }
  // ── 0b. the setting, shared by the preset composer and the composition ──
  {
    assert.deepEqual(readNovaJobs({}), { enabled: false, maxProcesses: 4 }, 'off by default')
    assert.deepEqual(readNovaJobs({ 'nova-jobs': { enabled: true, maxProcesses: 2 } }), { enabled: true, maxProcesses: 2 })
    for (const bad of [{ enabled: 'yes' }, { maxProcesses: 0 }, { maxProcesses: 17 }, { other: 1 }, []]) assert.throws(() => readNovaJobs({ 'nova-jobs': bad }), /nova-jobs/, JSON.stringify(bad))
    pass('0b. nova-jobs: off by default; enabled and maxProcesses (1..16) validated; unknown keys refused')
  }
  // ── 0c. the Controller: turn end ends the task's processes and needs the confirmation; nothing is captured while one is alive ──
  {
    const F = require('./lib/NovaUiFixtures.cjs'); const H = require('./lib/NovaControllerHarness.cjs')
    const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs'); const OWNER = localOwnerPrincipal('gui'); const I = { kind: 'internal' }
    const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }
    /** A shell double: `procs` live groups per key until killTask; `stubborn` groups survive it. */
    const fakeShell = (opt) => { const s = { kills: 0, live: opt.live || 0 }; return Object.assign(s, { available: () => true, problems: () => [], install: () => null, privateTemp: () => scratch, processesOf: () => Array.from({ length: s.live }, (_, i) => ({ pid: 1000 + i, recordedAt: 0 })), killTask: async () => { s.kills += 1; if (!opt.stubborn) s.live = 0; return { confirmed: !opt.stubborn, killed: 1, survivors: opt.stubborn ? [1000] : [] } } }) }
    const run = async (shell) => {
      const c = await F.boot(F.scratchDir(), { noFeature: true, hooks: { shell, jobs: { enabled: true, maxProcesses: 2 } } }); c.mode.simple = () => [{ tools: [{ write: ['add.js', H.GOOD] }] }]
      const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'j', workspace: c.workspace, prompt: 'Fix add.js so add(2, 3) returns 5.', workKind: 'standalone' })); await c.lifecycle.idle()
      const st = must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId })); return { c, st, task: c.core.nova.parts().store.getTask(I, st.taskIds[0]) }
    }
    const ended = fakeShell({ live: 1 }); const a = await run(ended)
    assert.equal(a.st.phase, 'accepted', JSON.stringify(a.st.reason)); assert.equal(ended.kills, 1, 'the turn end ended the task\'s processes once')
    await a.c.core.dispose()
    const stubborn = fakeShell({ live: 1, stubborn: true }); const b = await run(stubborn)
    assert.notEqual(b.st.phase, 'accepted'); const sess = b.task.effects.find((e) => e.kind === 'agent-session')
    assert.equal(sess.state, 'held', 'a session whose processes are not confirmed ended is uncertain (held), never verified'); assert.match(String(sess.heldReason || (sess.outcome && sess.outcome.reason) || ''), /background-processes-not-confirmed-ended/)
    assert.equal(b.task.attempts[0].candidate || null, null, 'nothing was captured')
    await b.c.core.dispose()
    pass('0c. Controller: the turn end ends the task\'s process groups and waits for the confirmation (then the task is verified and accepted); surviving groups make the session uncertain (held) and nothing is captured')
  }
  // ── 0d. the preset: with nova-jobs on, the Nova worker keeps DSH's job tools and may start background jobs; off, exactly as before ──
  {
    const R = process.env.NEXUS_RUNTIME_ROOT
    if (!R || !fs.existsSync(path.join(R, 'app', 'package.json'))) console.log('SKIPPED 0d: no installed runtime to build a patch with')
    else {
      const { build } = require('../scripts/Build-NexusHomePatch.cjs')
      const root = fs.mkdtempSync(path.join(scratch, 'patch-')); fs.symlinkSync(path.join(R, 'app'), path.join(root, 'app')); fs.cpSync(path.join(__dirname, '..', 'config'), path.join(root, 'config'), { recursive: true }); fs.mkdirSync(path.join(root, 'data'))
      const yaml = require(require.resolve('js-yaml', { paths: [path.join(R, 'app')] })); const base = yaml.load(fs.readFileSync(path.join(root, 'config', 'settings.yaml'), 'utf8'))
      const patchWith = (jobs) => { const s = structuredClone(base); if (jobs) s['nova-jobs'] = jobs; fs.writeFileSync(path.join(root, 'data', 'nexus-settings.yaml'), yaml.dump(s)); const out = build(root); return typeof out === 'string' ? out : JSON.stringify(out) }
      const novaRows = (text) => { const i = text.indexOf('aih-nova-worker'); return i < 0 ? '' : text.slice(i) }
      const off = novaRows(patchWith(null)); const on = novaRows(patchWith({ enabled: true }))
      assert.match(off, /enableRunInBackground: false/); assert.match(on, /enableRunInBackground: true/); assert.doesNotMatch(off, /id: tool-jobs/); assert.match(on, /id: tool-jobs/)
      assert.notEqual(off, on, 'the Nova rows differ only when jobs are enabled')
      assert.equal(patchWith(null), patchWith({ enabled: false }), 'enabled: false is byte-identical to no setting')
      pass('0d. preset: nova-jobs off (default) leaves the Nova worker foreground-only, byte-identical to before; on, its bash tool may start background jobs and the job tools row is kept')
    }
  }
  const mk = () => createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch })
  const shell = mk()
  assert.deepEqual(createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot], tempBase: scratch, sandboxProbe: null }).problems().filter((p) => /membership-probe/.test(p)).length, 1, 'without the kernel membership probe the shell is unavailable (fail closed)')
  if (!shell.available()) { console.log('SKIPPED: the sandbox is unavailable here (' + shell.problems().join(', ') + '); real-process groups not run'); console.log('NexusNovaJobs: 0 assertion groups passed, all SKIPPED.'); return }
  // ── 1. a background server with descendants: recorded, listed, ended and confirmed ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-')); const key = 'task-a'
    const c = background(shell, ws, key, 'sleep 300 & sleep 300 & echo started > started.txt; wait')
    assert.ok(await until(() => fs.existsSync(path.join(ws, 'started.txt'))), 'the job started inside the sandbox')
    const procs = shell.processesOf(key); assert.equal(procs.length, 1, 'one process group recorded for the task'); assert.equal(procs[0].pid, c.pid, 'the group leader is the started process')
    const kids = childProcess.spawnSync('/usr/bin/pgrep', ['-g', String(c.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number)
    assert.ok(kids.length >= 3, 'the leader and its descendants share the group: ' + kids)
    const r = await shell.killTask(key); assert.equal(r.confirmed, true); assert.equal(r.killed, 1)
    assert.ok(await until(() => kids.every((p) => !alive(p))), 'every descendant ended'); assert.deepEqual(shell.processesOf(key), [])
    pass('1. a background job with descendants is recorded as one process group of its task, listed, ended (TERM then KILL) and the end confirmed; every descendant is gone')
  }
  // ── 2. tasks are isolated: ending one task never touches another task or an unrelated host process ──
  {
    const ws1 = fs.mkdtempSync(path.join(scratch, 'ws-')); const ws2 = fs.mkdtempSync(path.join(scratch, 'ws-'))
    const a = background(shell, ws1, 'task-1', 'sleep 300'); const b = background(shell, ws2, 'task-2', 'sleep 300')
    const host = childProcess.spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' }); host.unref()
    assert.ok(await until(() => shell.processesOf('task-1').length === 1 && shell.processesOf('task-2').length === 1))
    assert.equal((await shell.killTask('task-1')).confirmed, true)
    assert.ok(await until(() => !alive(a.pid))); assert.ok(alive(b.pid), 'the other task keeps running'); assert.ok(alive(host.pid), 'an unrelated host process is never signalled')
    await shell.killTask('task-2'); process.kill(host.pid, 'SIGKILL')
    pass('2. ending one task ends only its own process groups: another task and an unrelated host process keep running')
  }
  // ── 3. a reused PID is never signalled ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-')); const dir = shell.privateTemp('task-reuse')
    const unrelated = childProcess.spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' }); unrelated.unref()
    await wait(1200)
    fs.writeFileSync(path.join(dir, 'pids', 'p' + unrelated.pid), unrelated.pid + ' ' + Math.floor(Date.now() / 1000 - 3600) + '\n')   // a record older than the process
    assert.deepEqual(shell.processesOf('task-reuse'), [], 'a group that started after its record is not the recorded process')
    const r = await shell.killTask('task-reuse'); assert.equal(r.killed, 0); assert.ok(alive(unrelated.pid), 'it was not signalled')
    process.kill(-unrelated.pid, 'SIGKILL'); void ws
    pass('3. a PID that started after its record (PID reuse) is never treated as the task\'s process and never signalled')
  }
  // ── 4. restart: a new host of the same installation ends what a crashed host left behind; another installation is untouched ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-'))
    const left = background(shell, ws, 'task-crash', 'sleep 300 & wait')
    const otherInstall = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [fs.mkdtempSync(path.join(os.tmpdir(), 'nova-jobs-other-'))], tempBase: scratch })
    const foreign = background(otherInstall, ws, 'task-x', 'sleep 300')
    assert.ok(await until(() => shell.processesOf('task-crash').length === 1 && otherInstall.processesOf('task-x').length === 1))
    const restarted = mk()   // a new host: no in-memory state, only the records
    const r = await restarted.sweep(); assert.equal(r.confirmed, true); assert.ok(r.killed >= 1)
    assert.ok(await until(() => !alive(left.pid)), 'the orphaned group ended'); assert.ok(alive(foreign.pid), 'another installation\'s task is not swept')
    await otherInstall.killTask('task-x')
    pass('4. after a host crash, the restarted host of the same installation sweeps the groups its predecessor left (confirmed); another installation is untouched')
  }
  // ── 5. the record cannot be skipped by the command, even read-only ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-'))
    const argv = shell.confineArgv(['/bin/sh', '-c', 'sleep 300'], { workspaceRoot: ws, taskKey: 'task-ro', mode: 'read-only' })
    const c = childProcess.spawn(argv[0], argv.slice(1), { cwd: ws, detached: true, stdio: 'ignore' }); c.unref()
    assert.ok(await until(() => shell.processesOf('task-ro').length === 1), 'a read-only command is recorded too')
    assert.equal((await shell.killTask('task-ro')).confirmed, true); assert.ok(await until(() => !alive(c.pid)))
    pass('5. a read-only command is recorded and ended like any other (the record is written before the command runs)')
  }
  // ── 6. leaving the group: setsid/setpgid are denied by the profile; the posix_spawn path is a measured residual gap ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-'))
    const py = childProcess.spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
    if (!py) console.log('SKIPPED 6: no python3 to call setsid')
    else {
      fs.writeFileSync(path.join(ws, 'escape.py'), [
        'import os, time',
        'def attempt(name, f):',
        '    try: f(); print(name, "ALLOWED", flush=True)',
        '    except OSError as e: print(name, "DENIED", e.errno, flush=True)',
        'if os.fork() == 0:',
        '    attempt("setsid", os.setsid); attempt("setpgid", lambda: os.setpgid(0, 0))',
        '    open("child.pid", "w").write(str(os.getpid())); time.sleep(300)',
        'pid = os.posix_spawn("/bin/sleep", ["sleep", "300"], dict(os.environ), setsid=True)',
        'open("spawned.pid", "w").write(str(pid))',
        'time.sleep(300)', ''].join('\n'))
      const out = path.join(ws, 'out.txt')
      background(shell, ws, 'task-esc', py + ' escape.py > out.txt 2>&1')
      assert.ok(await until(() => fs.existsSync(path.join(ws, 'child.pid')) && fs.existsSync(path.join(ws, 'spawned.pid')), 8000), fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : 'no output')
      const text = fs.readFileSync(out, 'utf8'); assert.match(text, /setsid DENIED 1/); assert.match(text, /setpgid DENIED 1/)
      const child = Number(fs.readFileSync(path.join(ws, 'child.pid'), 'utf8')); const spawned = Number(fs.readFileSync(path.join(ws, 'spawned.pid'), 'utf8'))
      assert.ok(shell.processesOf('task-esc').some((p) => p.pid === spawned && p.escaped), 'the escapee is listed as the task\'s process (escaped)')
      const ended = await shell.killTask('task-esc'); assert.equal(ended.confirmed, true); assert.ok(ended.escaped >= 1, 'the escapee was found outside the recorded groups')
      assert.ok(await until(() => !alive(child)), 'a forked child that tried to leave its group was denied and ended with the task')
      assert.ok(await until(() => !alive(spawned)), 'a posix_spawn(SETSID) child left its session but not its sandbox profile: found by the kernel and ended')
      assert.deepEqual(shell.processesOf('task-esc'), [], 'nothing of the task is left')
      pass('6. leaving the group: setsid(2)/setpgid(2) are denied; a posix_spawn(SETSID) child (new session, not a syscall Seatbelt filters) is found by its sandbox profile (sandbox_check) and ended with its task')
    }
  }
  console.log('NexusNovaJobs: ' + passed + ' assertion groups passed.')
}
main().then(() => { fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(dataRoot, { recursive: true, force: true }) }, (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

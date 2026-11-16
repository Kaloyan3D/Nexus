'use strict'
// Bounded diagnostic (NOT a test of the router): start the Controller's own legacy CLI call (NexusWorkspace.ps1 -Action resolve) many times at a given concurrency,
// with optional CPU burners, and count startup aborts (exit signal / FileLoadException on stderr) and new macOS crash reports for pwsh.
//   PWSH_ROOT=<install root with runtime/pwsh and scripts> node tests/calibration/pwsh-stress.cjs <concurrency> <total> [burners]
const { spawn, fork } = require('node:child_process'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path')
const root = process.env.PWSH_ROOT; if (!root) { console.error('PWSH_ROOT is required'); process.exit(2) }
const [concurrency, total, burners] = [Number(process.argv[2] || 6), Number(process.argv[3] || 60), Number(process.argv[4] || 0)]
const reports = () => { try { return fs.readdirSync(path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports')).filter((f) => f.startsWith('pwsh-')).length } catch { return 0 } }
const before = reports(); const burn = []; for (let i = 0; i < burners; i += 1) burn.push(spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore' }))
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pwsh-stress-')); let started = 0; let active = 0; const res = { ok: 0, aborted: 0, otherFailure: 0, durations: [] }
const run = () => {
  if (started >= total) { if (!active) finish(); return }
  started += 1; active += 1; const t0 = Date.now(); let err = ''
  const c = spawn(path.join(root, 'runtime', 'pwsh', 'pwsh'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'NexusWorkspace.ps1'), '-Action', 'resolve'], { cwd, env: { ...process.env, HOME: process.env.HOME }, stdio: ['ignore', 'ignore', 'pipe'] })
  c.stderr.on('data', (d) => { err += d })
  c.on('close', (code, signal) => { active -= 1; res.durations.push(Date.now() - t0); if (signal === 'SIGABRT' || /FileLoadException/.test(err)) res.aborted += 1; else if (code === 0 || code === 1) res.ok += 1; else res.otherFailure += 1; run() })
}
function finish() { for (const b of burn) b.kill(); setTimeout(() => { fs.rmSync(cwd, { recursive: true, force: true }); const d = res.durations.sort((a, b) => a - b); console.log(JSON.stringify({ concurrency, total, burners, ok: res.ok, aborted: res.aborted, otherFailure: res.otherFailure, newCrashReports: reports() - before, medianMs: d[d.length >> 1], maxMs: d[d.length - 1] })) }, 1500) }
for (let i = 0; i < concurrency; i += 1) run()

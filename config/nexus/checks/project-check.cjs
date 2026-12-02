#!/usr/bin/env node
'use strict'
/**
 * The default production N03 check (`kind: static`): runs inside the platform sandbox (D7) in the materialized candidate, network denied.
 *   1. the project's own test command when one is detectable AND runnable offline: npm test (package.json "test" script, node_modules present),
 *      pytest (tests + pytest installed), go test (go.mod + go), cargo test (Cargo.toml + cargo, --offline);
 *   2. always: syntax validity of the candidate's JavaScript (node --check), JSON (parse) and, when a real Python toolchain is installed, Python
 *      (py_compile). node_modules, .git, vendor and build output are skipped; at most 3000 files.
 * Exit 0 and exactly one completion marker line `NEXUS-CHECK DONE` when everything that ran passed; exit 1 otherwise. What was skipped and why
 * is printed (a project without tests is checked for syntax only and says so).
 */
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')

const root = process.cwd()
const SKIP = new Set(['node_modules', '.git', 'vendor', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', 'coverage'])
const MAX_FILES = 3000
const failures = []
const say = (line) => process.stdout.write(line + '\n')
const which = (cmd) => { for (const d of String(process.env.PATH || '').split(':').concat(['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'])) { const p = path.join(d, cmd); try { fs.accessSync(p, fs.constants.X_OK); return p } catch { /* next */ } } return null }
const run = (label, cmd, args, timeoutMs = 600000) => {
  say('--- ' + label + ': ' + [cmd, ...args].join(' '))
  const r = cp.spawnSync(cmd, args, { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CI: '1', NO_COLOR: '1' } })
  const out = String(r.stdout || '') + String(r.stderr || ''); say(out.length > 6000 ? out.slice(0, 2000) + '\n…\n' + out.slice(-3500) : out)
  if (r.status !== 0) failures.push(label + ' (exit ' + (r.status === null ? r.signal || 'timeout' : r.status) + ')')
}

// ── 1. the project's own tests ──
const exists = (p) => fs.existsSync(path.join(root, p))
let ranTests = false
if (exists('package.json')) {
  let pkg = {}; try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) } catch { failures.push('package.json is not valid JSON') }
  const t = pkg.scripts && pkg.scripts.test
  const npm = which('npm')
  if (t && !/no test specified/.test(t)) {
    if (!npm) say('skipped npm test: npm is not available on this host')
    else if (pkg.dependencies && Object.keys(pkg.dependencies).length && !exists('node_modules')) say('skipped npm test: dependencies are not installed (the check runs offline)')
    else { run('npm test', npm, ['test', '--silent']); ranTests = true }
  } else say('no npm test script')
}
if (!ranTests && (exists('pytest.ini') || exists('pyproject.toml') || exists('tests') || exists('setup.cfg')) && which('pytest')) { run('pytest', which('pytest'), ['-q']); ranTests = true }
if (!ranTests && exists('go.mod') && which('go')) { run('go test', which('go'), ['test', './...']); ranTests = true }
if (!ranTests && exists('Cargo.toml') && which('cargo')) { run('cargo test', which('cargo'), ['test', '--offline', '--quiet']); ranTests = true }
if (!ranTests) say('no runnable project test command: syntax checks only')

// ── 2. syntax of what the candidate contains ──
const files = []
;(function walk(dir) {
  if (files.length >= MAX_FILES) return
  let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (files.length >= MAX_FILES) return
    if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name)) } else if (e.isFile()) files.push(path.join(dir, e.name))
  }
})(root)
let js = 0; let json = 0; let py = 0
for (const f of files) {
  const rel = path.relative(root, f)
  if (/\.(c|m)?js$/.test(f)) {
    js += 1
    const r = cp.spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', timeout: 30000 })
    if (r.status !== 0) { failures.push('syntax: ' + rel); say(String(r.stderr || '').split('\n').slice(0, 6).join('\n')) }
  } else if (/\.json$/.test(f) && !/package-lock\.json$|tsconfig.*\.json$/.test(f)) {
    json += 1
    try { JSON.parse(fs.readFileSync(f, 'utf8')) } catch (error) { failures.push('json: ' + rel); say(rel + ': ' + String(error.message).slice(0, 200)) }
  }
}
// Python only with a real toolchain (/usr/bin/python3 is a stub that opens an installer dialog without the command line tools)
const xcodeTools = cp.spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).status === 0
const python = which('python3') && (xcodeTools || !/^\/usr\/bin\//.test(which('python3'))) ? which('python3') : null
const pyFiles = files.filter((f) => /\.py$/.test(f))
if (pyFiles.length && python) {
  py = pyFiles.length
  const r = cp.spawnSync(python, ['-m', 'py_compile', ...pyFiles], { encoding: 'utf8', timeout: 120000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: process.env.TMPDIR || '/tmp' } })
  if (r.status !== 0) { failures.push('python syntax'); say(String(r.stderr || '').split('\n').slice(0, 8).join('\n')) }
} else if (pyFiles.length) say('skipped python syntax: no Python toolchain')
say('checked syntax: ' + js + ' JavaScript, ' + json + ' JSON, ' + py + ' Python file(s)' + (files.length >= MAX_FILES ? ' (first ' + MAX_FILES + ' files)' : ''))

if (failures.length) { say('NEXUS-CHECK FAILED: ' + failures.join('; ')); process.exit(1) }
say('NEXUS-CHECK DONE')

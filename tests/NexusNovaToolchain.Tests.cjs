'use strict'

/**
 * NX-06: legitimate toolchain work inside Nova's shell sandbox, with the boundary intact. Runs REAL commands under the REAL macOS Seatbelt profile
 * (sandbox-exec), not a double. A part that needs a toolchain this machine does not have is reported as SKIPPED, never as passed.
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createNovaShell, offlineEnv } = require('../config/nexus/nova-shell.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toolchain-'))
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toolchain-data-'))
const run = (shell, ws, cmd, timeout = 120000) => { const argv = shell.confineArgv(['/bin/sh', '-c', cmd], { workspaceRoot: ws, taskKey: 'k-' + path.basename(ws) }); const t0 = Date.now(); const r = childProcess.spawnSync(argv[0], argv.slice(1), { cwd: ws, encoding: 'utf8', timeout }); return { ...r, ms: Date.now() - t0 } }
const which = (bin) => { const r = childProcess.spawnSync('/bin/sh', ['-c', 'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:/usr/bin:/bin command -v ' + bin], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null }

async function main() {
  let passed = 0; const skipped = []; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  const nodeRoot = path.dirname(path.dirname(fs.realpathSync(process.execPath)))
  // ── configuration: what may be widened, and what never ──
  {
    const home = fs.realpathSync(os.homedir())
    const bad = (toolchains) => createNovaShell({ platform: 'darwin', readRoots: [nodeRoot], protectedRoots: [dataRoot], toolchains }).problems()
    for (const root of [home, path.dirname(home), '/', '/Users', path.join(home, '.ssh'), path.join(home, '.aws', 'sdk'), path.join(home, 'Library', 'Caches', 'go'), path.join(home, '.config', 'x'), dataRoot, path.dirname(dataRoot)]) assert.ok(bad({ roots: [root] }).length > 0, 'refused: ' + root)
    assert.ok(bad({ caches: { go: path.join(home, '.ssh') } }).length > 0, 'a cache is a read root like any other')
    assert.ok(bad({ caches: { cargo: '/opt' } }).some((p) => p.startsWith('cache-kind-unknown')), 'only known cache kinds')
    assert.deepEqual(createNovaShell({ platform: 'darwin', readRoots: [nodeRoot], protectedRoots: [dataRoot], toolchains: { roots: ['/opt'] } }).problems(), [], 'an explicit system root is accepted')
    // discovery never adds a directory inside a denied user-data tree or around a protected root
    const sh = createNovaShell({ platform: 'darwin', readRoots: [nodeRoot], protectedRoots: [dataRoot], toolchains: { discoverable: ['/opt', path.join(home), dataRoot, '/nonexistent-dir'] } })
    assert.deepEqual(sh.toolchains().discovered, ['/opt'])
    assert.deepEqual(createNovaShell({ platform: 'darwin', readRoots: [nodeRoot], protectedRoots: [dataRoot], toolchains: { discover: false } }).toolchains().discovered, [])
    pass('configuration: home, its ancestors, credential locations (.ssh, .aws, .config, Library), protected roots and unknown cache kinds are refused; discovery adds only existing directories outside the denied trees')
  }
  const shell = createNovaShell({ readRoots: [nodeRoot], protectedRoots: [dataRoot] })
  if (!shell.available()) { console.log('SKIPPED: the sandbox is unavailable here (' + shell.problems().join(', ') + ')'); console.log('NexusNovaToolchain: ' + passed + ' assertion groups passed, real-sandbox groups SKIPPED.'); return }
  // ── the boundary still holds with toolchains enabled ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'ws-')); const secret = path.join(dataRoot, 'secret.txt'); fs.writeFileSync(secret, 'TOP-SECRET')
    const homeFile = fs.mkdtempSync(path.join(os.homedir(), '.nova-toolchain-probe-')); fs.writeFileSync(path.join(homeFile, 'x'), 'HOME-SECRET')
    try {
      const r = run(shell, ws, 'cat ' + JSON.stringify(secret) + '; cat ' + JSON.stringify(path.join(homeFile, 'x')) + '; env')
      assert.doesNotMatch(r.stdout, /TOP-SECRET|HOME-SECRET/, 'protected and home content stays unreadable')
      for (const e of offlineEnv('/x').map((x) => x.split('=')[0])) assert.match(r.stdout, new RegExp('^' + e + '=', 'm'), e + ' is set')
      assert.doesNotMatch(r.stdout, /OPENCODE|API_KEY|TOKEN=/i, 'no host credential variable')
      const net = run(shell, ws, 'node -e "require(\'https\').get(\'https://example.com\', () => console.log(\'NET-OPEN\')).on(\'error\', (e) => console.log(\'NET-BLOCKED\', e.code))"', 30000)
      assert.match(net.stdout, /NET-BLOCKED/); assert.ok(net.ms < 20000, 'a blocked request fails fast (' + net.ms + ' ms)')
    } finally { fs.rmSync(homeFile, { recursive: true, force: true }) }
    pass('boundary: protected data and home files stay unreadable, no credential variable, network blocked and failing fast; the offline toolchain environment is set')
  }
  // ── Go: compile and test offline (B1 flipt-metrics: "go: command not found", then a module download that could not happen) ──
  if (!which('go')) skipped.push('go (not installed)')
  else {
    const ws = fs.mkdtempSync(path.join(scratch, 'go-'))
    fs.writeFileSync(path.join(ws, 'go.mod'), 'module example.com/calc\n\ngo 1.21\n')
    fs.writeFileSync(path.join(ws, 'calc.go'), 'package calc\n\nfunc Add(a, b int) int { return a + b }\n')
    fs.writeFileSync(path.join(ws, 'calc_test.go'), 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { if Add(2, 3) != 5 { t.Fatal("add") } }\n')
    const ok = run(shell, ws, 'go version && go build ./... && go test ./... 2>&1')
    assert.equal(ok.status, 0, ok.stdout + ok.stderr); assert.match(ok.stdout, /^ok\s+example\.com\/calc/m)
    fs.writeFileSync(path.join(ws, 'go.mod'), 'module example.com/calc\n\ngo 1.21\n\nrequire github.com/example/notcached v1.0.0\n'); fs.writeFileSync(path.join(ws, 'dep.go'), 'package calc\n\nimport _ "github.com/example/notcached"\n')
    const miss = run(shell, ws, 'go mod download 2>&1', 60000)
    assert.notEqual(miss.status, 0); assert.ok(miss.ms < 30000, 'a missing module fails at once with GOPROXY=off (' + miss.ms + ' ms)'); assert.match(miss.stdout, /GOPROXY=off|module lookup disabled|cannot find module/i)
    assert.ok(!fs.existsSync(path.join(ws, 'go-build')), 'the build cache lives in the private temp directory, not in the workspace')
    pass('go: found by name through discovery, builds and runs its tests offline with the build cache in the private temp directory; a module that is not cached fails at once (no hang)')
  }
  // ── Node/TypeScript: a local package runs, npm stays offline (B1 tutanota: `npx tsc` hung 60 s on a blocked lookup) ──
  {
    const ws = fs.mkdtempSync(path.join(scratch, 'node-'))
    fs.mkdirSync(path.join(ws, 'node_modules', '.bin'), { recursive: true }); fs.mkdirSync(path.join(ws, 'node_modules', 'fake-tsc'), { recursive: true })
    fs.writeFileSync(path.join(ws, 'node_modules', 'fake-tsc', 'cli.js'), '#!/usr/bin/env node\nconsole.log("TYPECHECK-RAN")\n'); fs.chmodSync(path.join(ws, 'node_modules', 'fake-tsc', 'cli.js'), 0o755)
    fs.symlinkSync('../fake-tsc/cli.js', path.join(ws, 'node_modules', '.bin', 'tsc'))
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { typecheck: 'tsc' } }))
    const npm = path.join(nodeRoot, 'bin', 'npm')
    if (!fs.existsSync(npm)) skipped.push('npm (not in the Node runtime)')
    else {
      const local = run(shell, ws, 'npm run typecheck 2>&1', 60000); assert.equal(local.status, 0, local.stdout); assert.match(local.stdout, /TYPECHECK-RAN/)
      const remote = run(shell, ws, 'npm view left-pad version 2>&1', 60000); assert.notEqual(remote.status, 0); assert.ok(remote.ms < 30000, 'npm fails at once offline (' + remote.ms + ' ms)')
      pass('node: a workspace-local tool runs through npm; a registry request fails at once (offline), it does not hang')
    }
  }
  // ── TypeScript: a real `tsc` type check offline, from the workspace's own node_modules (B1 tutanota: `npx tsc --noEmit` hung 60 s) ──
  {
    const tsSource = process.env.NEXUS_TEST_TYPESCRIPT && fs.existsSync(path.join(process.env.NEXUS_TEST_TYPESCRIPT, 'bin', 'tsc')) ? process.env.NEXUS_TEST_TYPESCRIPT : null
    if (!tsSource) skipped.push('typescript (set NEXUS_TEST_TYPESCRIPT to a typescript package directory)')
    else {
      const ws = fs.mkdtempSync(path.join(scratch, 'ts-'))
      fs.cpSync(fs.realpathSync(tsSource), path.join(ws, 'node_modules', 'typescript'), { recursive: true, dereference: true })   // a real copy: a link into another tree would (rightly) be unreadable in the sandbox
      fs.mkdirSync(path.join(ws, 'node_modules', '.bin'), { recursive: true }); fs.symlinkSync('../typescript/bin/tsc', path.join(ws, 'node_modules', '.bin', 'tsc'))
      fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'ts-x', version: '1.0.0', private: true }))
      fs.writeFileSync(path.join(ws, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2020', module: 'commonjs' }, include: ['src'] }))
      fs.mkdirSync(path.join(ws, 'src'))
      fs.writeFileSync(path.join(ws, 'src', 'cache.ts'), 'export interface EntityRestCache { get(id: string): Promise<string> }\nexport class Dummy implements EntityRestCache { async get(id: string): Promise<string> { return id } }\n')
      const version = require(path.join(ws, 'node_modules', 'typescript', 'package.json')).version
      const ok = run(shell, ws, 'npx --offline tsc --noEmit -p . 2>&1; echo EXIT=$?', 120000)
      assert.match(ok.stdout, /EXIT=0/, ok.stdout); assert.ok(ok.ms < 60000, 'npx tsc finished without waiting on the network (' + ok.ms + ' ms)')
      // the B1 failure mode: an interface gains a method and an implementing class is not updated: tsc must report it (node --check would not)
      fs.writeFileSync(path.join(ws, 'src', 'cache.ts'), 'export interface EntityRestCache { get(id: string): Promise<string>; erase(id: string): Promise<void> }\nexport class Dummy implements EntityRestCache { async get(id: string): Promise<string> { return id } }\n')
      const bad = run(shell, ws, 'npx --offline tsc --noEmit -p . 2>&1; echo EXIT=$?', 120000)
      assert.match(bad.stdout, /error TS2420/, bad.stdout); assert.doesNotMatch(bad.stdout, /EXIT=0/)
      const check = run(shell, ws, 'node --check src/cache.ts 2>&1; echo EXIT=$?', 30000)
      pass('typescript ' + version + ': npx tsc --noEmit runs offline from the workspace in ' + ok.ms + ' ms; an implementing class missing a new interface method is reported (TS2420), which node --check ' + (/EXIT=0/.test(check.stdout) ? 'does not' : 'also') + ' catch')
    }
  }
  // ── Python: runs without writing outside its boundary (B1 kv-store-grpc: an xcrun cache write under /var/folders was denied) ──
  if (!which('python3')) skipped.push('python3 (not installed)')
  else {
    const ws = fs.mkdtempSync(path.join(scratch, 'py-'))
    fs.writeFileSync(path.join(ws, 'test_calc.py'), 'import unittest\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(2 + 3, 5)\nif __name__ == "__main__":\n    unittest.main()\n')
    const py = run(shell, ws, 'python3 -m unittest -q test_calc 2>&1; echo EXIT=$?', 60000)
    assert.match(py.stdout, /EXIT=0/, py.stdout)
    const pip = run(shell, ws, 'python3 -m pip install --quiet left-pad 2>&1; echo EXIT=$?', 60000)
    assert.doesNotMatch(pip.stdout, /EXIT=0\b/, 'pip cannot install from the network'); assert.ok(pip.ms < 30000, 'pip fails at once (' + pip.ms + ' ms)')
    if (/xcrun_db|couldn.t create cache file/.test(py.stdout)) console.log('NOTE: python3 printed an xcrun cache warning (system stub); it did not fail the run')
    pass('python: unittest runs; pip fails at once offline')
  }
  shell.cleanup()
  if (skipped.length) console.log('SKIPPED: ' + skipped.join('; '))
  console.log('NexusNovaToolchain: ' + passed + ' assertion groups passed' + (skipped.length ? ', ' + skipped.length + ' skipped' : '') + '.')
}
main().then(() => { fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(dataRoot, { recursive: true, force: true }) }, (error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

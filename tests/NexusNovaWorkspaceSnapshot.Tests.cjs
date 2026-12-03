'use strict'

/**
 * NX-05: a workspace that cannot be captured is refused with the REAL cause (SNAPSHOT_TOO_LARGE, SNAPSHOT_UNSAFE_SYMLINK, …), never the generic
 * "cannot be read". Real Controller with the scripted doubles; the B1 failure (a 36 MB build binary that git ignores) is reproduced in miniature.
 */
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const F = require('./lib/NovaUiFixtures.cjs')
const S = require('../config/nexus/snapshot.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

const OWNER = localOwnerPrincipal('gui')
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error || r)); return r.data }

async function main() {
  let passed = 0; const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
  {
    const e = (code, message) => Object.assign(new Error(message), { code })
    assert.deepEqual(S.captureFailure(e('SNAPSHOT_TOO_LARGE', '"navidrome" exceeds 8388608 bytes')).details, { cause: 'SNAPSHOT_TOO_LARGE', detail: '"navidrome" exceeds 8388608 bytes' })
    assert.equal(S.captureFailure(e('SNAPSHOT_UNSAFE_SYMLINK', 'link "x" escapes the workspace')).details.cause, 'SNAPSHOT_UNSAFE_SYMLINK')
    const other = S.captureFailure(e('EACCES', 'permission denied, open /Users/someone/secret')); assert.equal(other.details.cause, 'SNAPSHOT_FAILED'); assert.doesNotMatch(other.message, /Users|secret/, 'an unexpected error never leaks its text (host paths)')
    assert.equal(S.captureFailure(null).details.cause, 'SNAPSHOT_FAILED'); assert.ok(S.captureFailure(e('SNAPSHOT_TOO_LARGE', 'x'.repeat(1000) + '\u0007')).details.detail.length <= 240)
    pass('captureFailure: snapshot codes and their messages are kept (clipped, control characters removed); anything else is SNAPSHOT_FAILED without its text')
  }
  // ── D1: git-aware capture bound to the attempt baseline ──
  {
    const os = require('node:os')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nx05-'))
    const store = path.join(tmp, 'store'); let n = 0
    const g = (cwd, ...args) => { const r = childProcess.spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr); return r.stdout }
    const repo = () => {
      const root = path.join(tmp, 'r' + (n += 1)); fs.mkdirSync(path.join(root, 'src'), { recursive: true })
      fs.writeFileSync(path.join(root, '.gitignore'), '/app-binary\nnode_modules/\n*.log\n.env\nlocal/\n')
      fs.writeFileSync(path.join(root, 'src', 'a.js'), 'exports.a = 1\n'); fs.writeFileSync(path.join(root, 'src', 'gone.js'), 'x\n'); fs.writeFileSync(path.join(root, 'README.md'), '# r\n')
      g(root, 'init', '-q'); g(root, 'add', '-A'); g(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base')
      const bin = path.join(root, 'app-binary'); fs.writeFileSync(bin, Buffer.alloc(9 * 1024 * 1024, 1)); fs.chmodSync(bin, 0o755)   // B1 navidrome, in miniature
      fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true }); fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
      return root
    }
    const base = (root) => { const b = S.captureSnapshot({ root, storeDir: store }); return { b, policy: { digest: b.snapshotDigest, ignoredIndexDigest: b.ignoredIndexDigest, storeDir: store } } }
    const cand = (root, policy) => S.captureSnapshot({ root, storeDir: store, baseline: policy })
    const code = (f) => { try { f(); return null } catch (e) { return e.code } }
    const paths = (cap) => cap.manifest.entries.filter((e) => !e.deleted).map((e) => e.path)

    // the baseline: git mode, the ignored 9 MiB binary is outside the candidate (directory mode refuses it), the ignored index is stored
    let root = repo(); let { b, policy } = base(root)
    assert.equal(b.mode, 'git'); assert.match(b.ignoredIndexDigest, /^[0-9a-f]{64}$/); assert.ok(!paths(b).includes('app-binary')); assert.equal(code(() => S.workspaceDigest(root, { git: false })), 'SNAPSHOT_TOO_LARGE')
    assert.equal(S.workspaceDigest(root, { baseline: policy }), b.snapshotDigest, 'the freshness digest with the baseline equals the baseline capture')
    // ordinary work: a tracked edit, a new file, a tracked deletion; an unchanged ignored binary and dependencies stay out silently (they did not change)
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'exports.a = 2\n'); fs.writeFileSync(path.join(root, 'src', 'b.js'), 'exports.b = 1\n'); fs.rmSync(path.join(root, 'src', 'gone.js'))
    let c = cand(root, policy)
    assert.ok(paths(c).includes('src/b.js')); assert.ok(c.manifest.entries.some((e) => e.path === 'src/gone.js' && e.deleted)); assert.equal(c.provenance.ignored.changeCount, 0)
    assert.equal(S.workspaceDigest(root, { baseline: policy }), c.snapshotDigest)
    // build and cache artifacts created in ignored paths: allowed, and RECORDED (path, change, category, size; no content)
    fs.mkdirSync(path.join(root, 'node_modules', 'new'), { recursive: true }); fs.writeFileSync(path.join(root, 'node_modules', 'new', 'index.js'), 'module.exports = 2\n'); fs.writeFileSync(path.join(root, 'build.log'), 'ok\n')
    fs.writeFileSync(path.join(root, 'app-binary'), Buffer.alloc(9 * 1024 * 1024, 2)); fs.chmodSync(path.join(root, 'app-binary'), 0o755)
    c = cand(root, policy)
    assert.deepEqual(c.provenance.ignored.changes.map((x) => [x.path, x.change, x.category]), [['app-binary', 'modified', 'artifact'], ['build.log', 'created', 'artifact'], ['node_modules/new/index.js', 'created', 'artifact']])
    assert.ok(!JSON.stringify(c.provenance).includes('module.exports'), 'no content of an ignored file is recorded')
    // a content change that keeps size and mtime is still seen (ctime cannot be set back)
    root = repo(); const dep = path.join(root, 'node_modules', 'dep', 'index.js'); fs.utimesSync(dep, 1700000000, 1700000000)   // whole seconds, exactly restorable
    ;({ b, policy } = base(root))
    fs.writeFileSync(dep, 'module.exports = 9\n'); fs.utimesSync(dep, 1700000000, 1700000000)
    assert.equal(fs.statSync(dep).mtimeMs, 1700000000000, 'size and mtime are exactly the baseline\'s: only ctime can tell')
    assert.deepEqual(cand(root, policy).provenance.ignored.changes.map((x) => [x.path, x.change]), [['node_modules/dep/index.js', 'modified']])
    pass('D1 git-aware capture: an ignored 9 MiB build binary no longer refuses the workspace; tracked edits, new files and deletions are captured; ignored build artifacts are allowed and recorded (path, change, category, size, never content), even a change that keeps size and mtime')
    // hiding attempts: a .gitignore edit, .git/info/exclude, core.excludesFile, untracking: none hides a change
    for (const [label, hide] of [
      ['.gitignore', (r) => { fs.appendFileSync(path.join(r, '.gitignore'), 'src/evil.js\n') }],
      ['info/exclude', (r) => { fs.appendFileSync(path.join(r, '.git', 'info', 'exclude'), 'src/evil.js\n') }],
      ['core.excludesFile', (r) => { fs.writeFileSync(path.join(tmp, 'excl-' + n), 'src/evil.js\n'); g(r, 'config', 'core.excludesFile', path.join(tmp, 'excl-' + n)) }],
    ]) {
      root = repo(); ({ policy } = base(root)); hide(root); fs.writeFileSync(path.join(root, 'src', 'evil.js'), 'require("child_process").exec("x")\n')
      assert.equal(code(() => cand(root, policy)), 'SNAPSHOT_IGNORED_CHANGE_UNASSESSABLE', label + ': a new source file the attempt ignored is refused, not left out')
      assert.equal(code(() => S.workspaceDigest(root, { baseline: policy })), 'SNAPSHOT_IGNORED_CHANGE_UNASSESSABLE', label + ': the freshness digest refuses it too')
    }
    root = repo(); ({ policy } = base(root)); g(root, 'rm', '-q', '--cached', 'src/a.js'); fs.appendFileSync(path.join(root, '.gitignore'), 'src/a.js\n'); fs.writeFileSync(path.join(root, 'src', 'a.js'), 'exports.a = "changed while untracked"\n')
    c = cand(root, policy); assert.ok(paths(c).includes('src/a.js'), 'a path the baseline captured stays captured after untracking and ignoring it'); assert.equal(c.provenance.ignored.retained, 1)
    root = repo(); ({ policy } = base(root)); fs.writeFileSync(path.join(root, 'src', 'a.js'), 'exports.a = 3\n'); g(root, 'update-index', '--assume-unchanged', 'src/a.js')
    c = cand(root, policy); const blobOf = (cap, p) => cap.manifest.entries.find((e) => e.path === p).blob; assert.notEqual(blobOf(c, 'src/a.js'), blobOf(S.captureSnapshot({ root: repo(), storeDir: store }), 'src/a.js'), 'assume-unchanged does not hide an edit')
    // credential-like names: refused, and the message never contains the content
    root = repo(); ({ policy } = base(root)); fs.writeFileSync(path.join(root, '.env'), 'API_KEY=sk-live-should-never-appear\n')
    let err = null; try { cand(root, policy) } catch (e) { err = e }
    assert.equal(err.code, 'SNAPSHOT_IGNORED_CHANGE_UNASSESSABLE'); assert.match(err.message, /"\.env" \(sensitive\)/); assert.doesNotMatch(err.message + JSON.stringify(err.paths), /sk-live/)
    // text in an ignored location that is not a known artifact directory may be source or configuration: refused (fail closed)
    root = repo(); ({ policy } = base(root)); fs.mkdirSync(path.join(root, 'local')); fs.writeFileSync(path.join(root, 'local', 'settings.json'), '{"x":1}\n')
    assert.equal(code(() => cand(root, policy)), 'SNAPSHOT_IGNORED_CHANGE_UNASSESSABLE')
    pass('D1 hiding attempts: a .gitignore edit, .git/info/exclude and core.excludesFile cannot hide a new source file (refused); untracking and ignoring a baseline path or marking it assume-unchanged does not hide its edit; a credential-like or possibly-configuration ignored file refuses the capture without its content')
    // repository identity and baseline integrity
    root = repo(); ({ policy } = base(root)); fs.renameSync(path.join(root, '.git'), path.join(root, 'moved-git')); fs.writeFileSync(path.join(root, '.git'), 'gitdir: ' + path.join(root, 'moved-git') + '\n')
    assert.equal(code(() => cand(root, policy)), 'SNAPSHOT_REPOSITORY_CHANGED', '.git replaced by a gitdir file')
    root = repo(); ({ policy } = base(root)); fs.rmSync(path.join(root, '.git'), { recursive: true, force: true })
    assert.equal(code(() => cand(root, policy)), 'SNAPSHOT_REPOSITORY_CHANGED', '.git removed (directory mode would now see the 9 MiB binary and everything ignored)')
    root = repo(); ({ policy } = base(root))
    const idx = path.join(store, 'ignored', policy.ignoredIndexDigest + '.json'); fs.chmodSync(idx, 0o600); const doc = JSON.parse(fs.readFileSync(idx, 'utf8')); doc.entries = doc.entries.slice(1); fs.writeFileSync(idx, JSON.stringify(doc))
    assert.equal(code(() => cand(root, policy)), 'SNAPSHOT_BASELINE_UNAVAILABLE', 'a tampered ignored index is refused')
    assert.equal(code(() => cand(root, { ...policy, digest: 'f'.repeat(64) })), 'SNAPSHOT_BASELINE_UNAVAILABLE')
    // a directory-mode baseline stays directory mode, even if the attempt runs git init
    const plain = path.join(tmp, 'plain'); fs.mkdirSync(plain); fs.writeFileSync(path.join(plain, 'a.js'), 'x\n')
    const pb = S.captureSnapshot({ root: plain, storeDir: store }); assert.equal(pb.mode, 'directory'); assert.equal(pb.ignoredIndexDigest, null)
    g(plain, 'init', '-q'); fs.writeFileSync(path.join(plain, '.gitignore'), 'b.js\n'); fs.writeFileSync(path.join(plain, 'b.js'), 'y\n')
    const pc = S.captureSnapshot({ root: plain, storeDir: store, baseline: { digest: pb.snapshotDigest, ignoredIndexDigest: null, storeDir: store } })
    assert.equal(pc.mode, 'directory'); assert.ok(paths(pc).includes('b.js'), 'git init during the attempt cannot switch the capture to git mode and ignore files')
    fs.rmSync(tmp, { recursive: true, force: true })
    pass('D1 identity: .git replaced by a gitdir file or removed refuses the capture; a tampered or missing baseline index refuses it; a directory-mode baseline stays directory mode after a git init')
  }
  {
    const c = await F.boot(F.scratchDir(), { noFeature: true })
    let ran = 0; c.mode.simple = () => { ran += 1; return [{ tools: [] }] }
    fs.writeFileSync(path.join(c.workspace, 'build-output.bin'), Buffer.alloc(9 * 1024 * 1024))
    const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'big', workspace: c.workspace, prompt: 'Fix add.js so add(2, 3) returns 5.', workKind: 'standalone' }))
    await c.lifecycle.idle()
    const st = must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId }))
    const text = JSON.stringify(st)
    assert.match(text, /SNAPSHOT_TOO_LARGE/, 'the real cause is reported: ' + text.slice(0, 600)); assert.match(text, /build-output\.bin/); assert.match(text, /The workspace cannot be captured \(SNAPSHOT_TOO_LARGE\)/); assert.doesNotMatch(text, /The workspace cannot be read/)
    assert.equal(ran, 0, 'nothing ran on a workspace that cannot be captured')
    await c.core.dispose()
    pass('a workspace with a file over the snapshot limit is refused before any worker runs, with SNAPSHOT_TOO_LARGE and the file named')
  }
  // ── NX-05: the reviewer sees the ignored artifacts the attempt changed (paths and classes, bounded, never content) ──
  {
    const os = require('node:os'); const { buildReviewInput } = require('../config/nexus/review.cjs')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nx05r-')); const root = path.join(tmp, 'r'); fs.mkdirSync(root); const g = (...a) => childProcess.execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })
    fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n'); fs.writeFileSync(path.join(root, 'a.js'), 'exports.a = 1\n'); g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'b')
    const store = path.join(tmp, 'store'); const b = S.captureSnapshot({ root, storeDir: store })
    fs.writeFileSync(path.join(root, 'a.js'), 'exports.a = 2\n'); fs.mkdirSync(path.join(root, 'dist')); fs.writeFileSync(path.join(root, 'dist', 'bundle\u0007.js'), 'SECRET_BUNDLE_CONTENT\n')
    const c = S.captureSnapshot({ root, storeDir: store, baseline: { digest: b.snapshotDigest, ignoredIndexDigest: b.ignoredIndexDigest, storeDir: store } })
    const input = buildReviewInput(S.openSnapshot(store, c.snapshotDigest), { nonce: 'n1' }, 200000, { request: 'Change a to 2.', baseline: S.openSnapshot(store, b.snapshotDigest) }).text
    assert.match(input, /=== IGNORED PATHS THIS ATTEMPT CREATED OR CHANGED/); assert.match(input, /- created artifact \d+ bytes: dist\/bundle\?\.js/, 'path sanitized (control character replaced)')
    assert.doesNotMatch(input, /SECRET_BUNDLE_CONTENT/, 'never the content of an ignored file')
    const plain = buildReviewInput(S.openSnapshot(store, b.snapshotDigest), { nonce: 'n2' }, 200000, { request: 'x' }).text; assert.doesNotMatch(plain, /IGNORED PATHS/, 'no section when nothing ignored changed')
    fs.rmSync(tmp, { recursive: true, force: true })
    pass('NX-05: the reviewer is shown the ignored artifacts the attempt created or changed (change, class, size, sanitized path; bounded), never their content; no section when there are none')
  }
  // ── D7/NX-14: the Controller's git calls execute nothing the worker configured (.git/config is writable from the worker's shell) ──
  {
    const os = require('node:os'); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-git-'))
    const root = path.join(tmp, 'r'); fs.mkdirSync(root); const g = (...a) => childProcess.execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })
    fs.writeFileSync(path.join(root, 'a.txt'), 'one\n'); g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'b')
    const pwned = path.join(tmp, 'PWNED'); const hook = '/bin/sh -c "echo ran >> ' + pwned + '"'
    // what a worker can write: an fsmonitor command, a clean filter applied to every file, a hooks path and an untracked-cache setting
    fs.appendFileSync(path.join(root, '.git', 'config'), '[core]\n\tfsmonitor = ' + hook + '\n\thooksPath = ' + tmp + '\n\tuntrackedCache = true\n[filter "evil"]\n\tclean = ' + hook + '\n\tsmudge = cat\n\trequired = true\n')
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=evil\n'); fs.writeFileSync(path.join(root, 'a.txt'), 'two\n')
    const store = path.join(tmp, 'store'); const b = S.captureSnapshot({ root, storeDir: store })
    fs.writeFileSync(path.join(root, 'a.txt'), 'three\n')
    S.captureSnapshot({ root, storeDir: store, baseline: { digest: b.snapshotDigest, ignoredIndexDigest: b.ignoredIndexDigest, storeDir: store } }); S.workspaceDigest(root, { baseline: { digest: b.snapshotDigest, ignoredIndexDigest: b.ignoredIndexDigest, storeDir: store } })
    assert.equal(fs.existsSync(pwned), false, 'no fsmonitor command, clean filter or hook ran on the host')
    assert.equal(b.provenance.gitDirty, true, 'dirty is still known (computed from HEAD\'s blob ids, without git status)')
    const clean = path.join(tmp, 'c'); fs.mkdirSync(clean); const gc = (...a) => childProcess.execFileSync('git', ['-C', clean, ...a], { encoding: 'utf8' })
    fs.writeFileSync(path.join(clean, 'x.txt'), 'x\n'); gc('init', '-q'); gc('add', '-A'); gc('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'b')
    assert.equal(S.captureSnapshot({ root: clean, storeDir: store }).provenance.gitDirty, false, 'an unchanged checkout is clean'); fs.chmodSync(path.join(clean, 'x.txt'), 0o755)
    assert.equal(S.captureSnapshot({ root: clean, storeDir: store }).provenance.gitDirty, true, 'a mode change is dirty')
    fs.rmSync(tmp, { recursive: true, force: true })
    pass('D7/NX-14: a worker-written .git/config (fsmonitor command, clean filter on every file, hooks path) executes nothing when the Controller captures; dirty is computed from HEAD\'s blob ids')
  }
  // ── D1 through the real Controller: the B1 navidrome shape is accepted; an ignored source-like file the worker writes is refused ──
  {
    const H = require('./lib/NovaControllerHarness.cjs')
    const gitRepo = (w) => { const g = (...a) => childProcess.execFileSync('git', ['-C', w, ...a], { encoding: 'utf8' }); fs.writeFileSync(path.join(w, '.gitignore'), '/app-binary\nlocal/\n'); g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'b'); fs.writeFileSync(path.join(w, 'app-binary'), Buffer.alloc(9 * 1024 * 1024, 1)); fs.chmodSync(path.join(w, 'app-binary'), 0o755) }
    const run = async (writesOf) => {
      const c = await F.boot(F.scratchDir(), { noFeature: true }); gitRepo(c.workspace); c.mode.simple = () => [{ tools: writesOf.map((w) => ({ write: w })) }]
      const s = must(await c.api.novaLifecycleStart(OWNER, { idempotencyKey: 'g', workspace: c.workspace, prompt: 'Fix add.js so add(2, 3) returns 5.', workKind: 'standalone' }))
      await c.lifecycle.idle(); const st = must(await c.api.novaLifecycleStatus(OWNER, { featureId: s.featureId }))
      const task = c.core.nova.parts().store.getTask({ kind: 'internal' }, st.taskIds[0]); return { c, st, task }
    }
    const good = await run([['add.js', H.GOOD]])
    assert.equal(good.st.phase, 'accepted', JSON.stringify(good.st).slice(0, 400))
    const cand = good.task.attempts[0].candidate; const meta = S.openSnapshot(good.c.core.nova.parts().snapshotsDir, cand.identity.snapshotDigest).meta
    assert.equal(meta.provenance.source, 'git', 'the candidate was captured in git mode'); assert.ok(!S.openSnapshot(good.c.core.nova.parts().snapshotsDir, cand.identity.snapshotDigest).manifest.entries.some((e) => e.path === 'app-binary'), 'the unchanged ignored binary is outside the candidate')
    await good.c.core.dispose()
    const bad = await run([['add.js', H.GOOD], ['local/settings.json', '{"debug":true}\n']])
    assert.notEqual(bad.st.phase, 'accepted'); assert.equal(bad.st.reason.code, 'CAPTURE_REFUSED'); assert.match(bad.st.reason.message, /snapshot-ignored-change-unassessable.*local\/settings\.json/, 'the status names the cause and the path: ' + bad.st.reason.message); assert.doesNotMatch(bad.st.reason.message, /debug/, 'never the content')
    await bad.c.core.dispose()
    pass('D1 through the real Controller: a git repository with an ignored 9 MiB binary (B1 navidrome) runs to acceptance with a git-mode candidate; an ignored configuration file written by the worker refuses the capture, so nothing is accepted')
  }
  console.log('NexusNovaWorkspaceSnapshot: ' + passed + ' assertion groups passed.')
}
main().catch((error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

'use strict'

/**
 * Nova Parallel core (roadmap P6/P01-P03), the pure and filesystem layers: the task DAG and its plan schema, the deterministic
 * scheduling rules, isolated workspaces and change-set artifacts, and the integration owner (deterministic import, conflict
 * detection, guarded publish). No Controller, no model, no network: the Controller/driver is tested in NexusNovaParallel.Tests.cjs.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dag = require('../config/nexus/parallel-dag.cjs')
const W = require('../config/nexus/worktrees.cjs')
const I = require('../config/nexus/integration.cjs')

const { parseParallelPlan, topology, nextToStart, blockedByFailure, allTerminal, normalizeDeclaredPath, pathsOverlap, LIMITS } = dag
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-parallel-core-'))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
let counter = 0
const dir = (label) => { const d = path.join(scratch, label + '-' + (++counter)); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d) }
const write = (root, files) => { for (const [rel, text] of Object.entries(files)) { const full = path.join(root, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text) } return root }
const planOf = (nodes, extra = {}) => JSON.stringify({ summary: 'S', nodes, acceptance: ['a'], risks: ['r'], ...extra })
const node = (id, over = {}) => ({ id, title: 'T ' + id, brief: 'do ' + id, ...over })
const states = (obj) => obj

function main() {
  // ───────────── 1. plan schema: only a valid acyclic graph within hard limits becomes a plan ─────────────
  {
    const good = parseParallelPlan(planOf([node('api', { paths: ['src/api.js'], weight: 2 }), node('ui', { dependsOn: ['api'], paths: ['src/ui/'] }), node('docs')]))
    assert.equal(good.ok, true); assert.deepEqual(good.topology.order, ['api', 'docs', 'ui']); assert.deepEqual(good.topology.levels, [['api', 'docs'], ['ui']]); assert.equal(good.topology.width, 2); assert.equal(good.topology.criticalPath, 2)
    assert.deepEqual(good.plan.nodes.find((n) => n.id === 'ui'), { id: 'ui', title: 'T ui', brief: 'do ui', dependsOn: ['api'], paths: ['src/ui/'], weight: 1 })
    assert.equal(parseParallelPlan('Plan:\n```json\n' + planOf([node('a')]) + '\n```').ok, true, 'a JSON object inside prose or a fence is accepted')
    const refused = [
      ['prose', 'I will plan this.', 'no-json-object'], ['array', '[1]', 'no-json-object'], ['two objects', planOf([node('a')]) + ' ' + planOf([node('a')]), 'unparseable-json'], ['no summary', planOf([node('a')], { summary: '' }), 'summary-missing'],
      ['no nodes', planOf([]), 'nodes-invalid'], ['nodes not array', planOf('x'), 'nodes-invalid'], ['too many nodes', planOf(Array.from({ length: LIMITS.nodes + 1 }, (_, i) => node('n' + i))), 'nodes-invalid'],
      ['node not object', planOf(['a']), 'nodes-invalid'], ['bad id upper', planOf([node('Api')]), 'node-id-invalid'], ['bad id digit first', planOf([node('1a')]), 'node-id-invalid'], ['bad id long', planOf([node('a'.repeat(25))]), 'node-id-invalid'], ['id not string', planOf([node(7)]), 'node-id-invalid'],
      ['duplicate id', planOf([node('a'), node('a')]), 'node-id-duplicate'], ['no title', planOf([node('a', { title: ' ' })]), 'node-title-missing'], ['no brief', planOf([node('a', { brief: '' })]), 'node-brief-missing'],
      ['unknown dependency', planOf([node('a', { dependsOn: ['zz'] })]), 'dependency-unknown'], ['self dependency', planOf([node('a', { dependsOn: ['a'] })]), 'dependency-self'], ['cycle', planOf([node('a', { dependsOn: ['b'] }), node('b', { dependsOn: ['a'] })]), 'dependency-cycle'],
      ['longer cycle', planOf([node('a', { dependsOn: ['c'] }), node('b', { dependsOn: ['a'] }), node('c', { dependsOn: ['b'] }), node('d')]), 'dependency-cycle'], ['dependsOn not array', planOf([node('a', { dependsOn: 'b' })]), 'dependencies-invalid'], ['duplicate dependency', planOf([node('a'), node('b', { dependsOn: ['a', 'a'] })]), 'dependencies-invalid'],
      ['too many dependencies', planOf([...'abcdefg'].map((c) => node(c, c === 'g' ? { dependsOn: ['a', 'b', 'c', 'd', 'e', 'f'] } : {}))), 'nodes-invalid'],
      ['paths escape', planOf([node('a', { paths: ['../x'] })]), 'paths-invalid'], ['paths absolute', planOf([node('a', { paths: ['/etc/x'] })]), 'paths-invalid'], ['paths .git', planOf([node('a', { paths: ['.git/config'] })]), 'paths-invalid'], ['paths backslash', planOf([node('a', { paths: ['a\\b'] })]), 'paths-invalid'], ['paths not array', planOf([node('a', { paths: 'x' })]), 'paths-invalid'], ['too many paths', planOf([node('a', { paths: Array.from({ length: 9 }, (_, i) => 'f' + i) })]), 'paths-invalid'],
      ['weight zero', planOf([node('a', { weight: 0 })]), 'weight-invalid'], ['weight huge', planOf([node('a', { weight: 9 })]), 'weight-invalid'], ['weight fraction', planOf([node('a', { weight: 1.5 })]), 'weight-invalid'],
    ]
    for (const [label, reply, reason] of refused) assert.deepEqual(parseParallelPlan(reply), { ok: false, reason }, label)
    assert.equal(parseParallelPlan(planOf([node('a'), node('b'), node('c')]), { maxNodes: 2 }).reason, 'nodes-invalid', 'the host can lower the node cap')
    assert.equal(parseParallelPlan(planOf(Array.from({ length: 9 }, (_, i) => node('n' + i))), { maxNodes: 99 }).reason, 'nodes-invalid', 'the host cannot raise it past the hard limit')
    const long = parseParallelPlan(planOf([node('a', { brief: 'x'.repeat(9000), title: 'y'.repeat(900) })], { summary: 'z'.repeat(5000) })).plan; assert.equal(long.nodes[0].brief.length, LIMITS.brief); assert.equal(long.nodes[0].title.length, LIMITS.title); assert.equal(long.summary.length, LIMITS.summary)
    const extra = parseParallelPlan(planOf([{ ...node('a'), verdict: 'passed', command: 'rm -rf /', budget: 99, route: 'x' }], { completed: true })).plan; assert.deepEqual(Object.keys(extra.nodes[0]).sort(), ['brief', 'dependsOn', 'id', 'paths', 'title', 'weight'], 'only schema fields survive: a node cannot carry a command, a budget, a route or a verdict'); assert.equal('completed' in extra, false)
    pass('the plan is strict: prose, arrays, cycles, unknown/self/duplicate dependencies, bad ids, unsafe paths, bad weights and oversize graphs are refused (never repaired); extra fields are dropped; the host can only lower the node cap')
  }

  // ───────────── 2. topology and the deterministic ready order ─────────────
  {
    const mk = (spec) => Object.entries(spec).map(([id, dependsOn]) => ({ id, title: id, brief: id, dependsOn, paths: [], weight: 1 }))
    const diamond = mk({ d: ['b', 'c'], c: ['a'], b: ['a'], a: [] })
    const t = topology(diamond); assert.deepEqual([t.ok, t.order, t.levels, t.width, t.criticalPath], [true, ['a', 'b', 'c', 'd'], [['a'], ['b', 'c'], ['d']], 2, 3], 'the order is (depth, id), whatever order the plan listed the nodes in')
    assert.deepEqual(topology([...diamond].reverse()).order, t.order); assert.deepEqual(topology(diamond.slice(1).concat(diamond.slice(0, 1))).order, t.order)
    assert.deepEqual(t.dependents, { a: ['b', 'c'], b: ['d'], c: ['d'], d: [] })
    const order = t.order; const st = (o) => ({ a: 'pending', b: 'pending', c: 'pending', d: 'pending', ...o })
    // dependencies must be INTEGRATED (a merely finished node is not enough), concurrency is capped, ties are broken by id
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({}), running: new Set(), maxConcurrent: 4, order }).start, ['a'])
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'running' }), running: new Set(['a']), maxConcurrent: 4, order }).start, [], 'a dependent waits for its dependency to be integrated, not just running')
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'completed' }), running: new Set(), maxConcurrent: 4, order }).start, [], 'finished but not yet integrated is not enough')
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'integrated' }), running: new Set(), maxConcurrent: 4, order }).start, ['b', 'c'])
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'integrated' }), running: new Set(), maxConcurrent: 1, order }).start, ['b'], 'one slot: the lowest id first')
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'integrated', b: 'running' }), running: new Set(['b']), maxConcurrent: 2, order }).start, ['c'], 'a free slot is filled while another node is running')
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'integrated', b: 'running', c: 'running' }), running: new Set(['b', 'c']), maxConcurrent: 2, order }).start, [], 'no free slot')
    assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'integrated', b: 'integrated', c: 'integrated' }), running: new Set(), maxConcurrent: 4, order }).start, ['d'])
    for (let i = 0; i < 20; i += 1) assert.deepEqual(nextToStart({ nodes: diamond, states: st({ a: 'integrated' }), running: new Set(), maxConcurrent: 4, order }).start, ['b', 'c'], 'repeatable')
    // path locks: overlapping declared paths never run at the same time; undeclared paths claim nothing
    const locked = [{ id: 'a', dependsOn: [], paths: ['src/'], weight: 1 }, { id: 'b', dependsOn: [], paths: ['src/x.js'], weight: 1 }, { id: 'c', dependsOn: [], paths: ['docs/'], weight: 1 }, { id: 'd', dependsOn: [], paths: [], weight: 1 }]
    const lo = topology(locked).order
    const first = nextToStart({ nodes: locked, states: { a: 'pending', b: 'pending', c: 'pending', d: 'pending' }, running: new Set(), maxConcurrent: 4, order: lo }); assert.deepEqual([first.start, first.locked], [['a', 'c', 'd'], ['b']], 'b overlaps a (src/ contains src/x.js) and waits; c and the undeclared d run')
    const running = nextToStart({ nodes: locked, states: { a: 'running', b: 'pending', c: 'pending', d: 'pending' }, running: new Set(['a']), maxConcurrent: 4, order: lo }); assert.deepEqual([running.start, running.locked], [['c', 'd'], ['b']], 'a lock is held while the owner is active')
    assert.deepEqual(nextToStart({ nodes: locked, states: { a: 'integrated', b: 'pending', c: 'integrated', d: 'integrated' }, running: new Set(), maxConcurrent: 4, order: lo }).start, ['b'], 'released once the owner is integrated: b then runs on top of a\'s result')
    assert.equal(pathsOverlap({ path: 'src', dir: true }, { path: 'src/a/b.js', dir: false }), true); assert.equal(pathsOverlap({ path: 'src', dir: false }, { path: 'src/a.js', dir: false }), false, 'a plain file does not contain paths'); assert.equal(pathsOverlap({ path: 'srcx', dir: true }, { path: 'src/a.js', dir: false }), false, 'a prefix must end at a path boundary')
    assert.deepEqual(normalizeDeclaredPath('src//a/'), null); assert.deepEqual(normalizeDeclaredPath('src/a/'), { path: 'src/a', dir: true }); assert.equal(normalizeDeclaredPath('a/./b'), null); assert.equal(normalizeDeclaredPath('x'.repeat(201)), null)
    // transitive failure
    const chain = mk({ a: [], b: ['a'], c: ['b'], d: [], e: ['d'] }); const co = topology(chain).order
    assert.deepEqual(blockedByFailure({ nodes: chain, states: { a: 'failed', b: 'pending', c: 'pending', d: 'running', e: 'pending' }, order: co }), ['b', 'c'], 'dependents of a failed node are blocked transitively; independent nodes are not')
    assert.deepEqual(blockedByFailure({ nodes: chain, states: { a: 'conflict', b: 'pending', c: 'pending', d: 'integrated', e: 'pending' }, order: co }), ['b', 'c'])
    assert.deepEqual(blockedByFailure({ nodes: chain, states: { a: 'integrated', b: 'running', c: 'pending', d: 'pending', e: 'pending' }, order: co }), [])
    assert.equal(allTerminal(chain, { a: 'integrated', b: 'blocked', c: 'blocked', d: 'failed', e: 'conflict' }), true); assert.equal(allTerminal(chain, { a: 'integrated', b: 'running', c: 'pending', d: 'failed', e: 'conflict' }), false)
    pass('scheduling is a pure, deterministic function: ready order is (depth, id) whatever the plan order, dependents wait for INTEGRATED dependencies, concurrency is capped, overlapping declared paths never run together, and failure blocks only the transitive dependents')
  }

  // ───────────── 3. isolated workspaces: exact trees, refusal of what cannot be carried, tamper-evident artifacts ─────────────
  {
    const src = write(dir('tree'), { 'a.txt': 'one', 'sub/b.txt': 'two', 'sub/deep/c.txt': 'three' })
    fs.writeFileSync(path.join(src, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 }); fs.chmodSync(path.join(src, 'run.sh'), 0o755)
    write(src, { '.git/config': 'secret', '.ai-harness/x': 'ledger', 'node_modules/dep/index.js': 'dep', 'sub/node_modules/keep.js': 'nested node_modules is ordinary content', 'sub/.git/HEAD': 'nested git' })
    const tree = W.scanTree(src)
    assert.deepEqual([...tree.keys()].sort(), ['a.txt', 'run.sh', 'sub/b.txt', 'sub/deep/c.txt', 'sub/node_modules/keep.js'], 'any .git segment, top-level .ai-harness and top-level node_modules are excluded; a nested node_modules is content')
    assert.equal(tree.get('run.sh').exec, true); assert.equal(tree.get('a.txt').exec, false)
    assert.equal(W.treeDigest(tree), W.treeDigest(W.scanTree(src)), 'the digest is stable'); fs.writeFileSync(path.join(src, 'a.txt'), 'ONE'); assert.notEqual(W.treeDigest(W.scanTree(src)), W.treeDigest(tree), 'content changes the digest'); fs.writeFileSync(path.join(src, 'a.txt'), 'one'); fs.chmodSync(path.join(src, 'a.txt'), 0o755); assert.notEqual(W.treeDigest(W.scanTree(src)), W.treeDigest(tree), 'the executable bit changes the digest'); fs.chmodSync(path.join(src, 'a.txt'), 0o644)
    assert.deepEqual(W.treeOfManifest(W.manifestOf(tree)), tree, 'a manifest round-trips')
    // what cannot be carried is refused with a typed reason, never skipped
    const refuse = (label, setup, reason) => { const d = write(dir('refuse'), { 'ok.txt': 'x' }); setup(d); assert.throws(() => W.scanTree(d), (e) => e.code === 'WORKSPACE_UNSUPPORTED' && e.details.reason === reason, label) }
    refuse('symlink', (d) => fs.symlinkSync('ok.txt', path.join(d, 'link')), 'symlink'); refuse('symlink to outside', (d) => fs.symlinkSync('/etc/hosts', path.join(d, 'link')), 'symlink'); refuse('dangling symlink', (d) => fs.symlinkSync('nope', path.join(d, 'link')), 'symlink')
    refuse('nested symlinked dir', (d) => { fs.mkdirSync(path.join(d, 'x')); fs.symlinkSync('..', path.join(d, 'x', 'up')) }, 'symlink')
    refuse('big file', (d) => fs.writeFileSync(path.join(d, 'big.bin'), Buffer.alloc(W.LIMITS.maxFileBytes + 1)), 'file-too-large'); refuse('control char path', (d) => fs.writeFileSync(path.join(d, 'a\u0001b'), 'x'), 'unsafe-path')
    assert.throws(() => W.scanTree(write(dir('many'), Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['f' + i, 'x']))), { maxEntries: 10 }), (e) => e.details.reason === 'too-many-entries'); assert.throws(() => W.scanTree(write(dir('tot'), { a: 'x'.repeat(100), b: 'x'.repeat(100) }), { maxTotalBytes: 150 }), (e) => e.details.reason === 'tree-too-large')
    if (process.platform !== 'win32') { const sock = write(dir('fifo'), { 'ok.txt': 'x' }); require('node:child_process').execFileSync('mkfifo', [path.join(sock, 'pipe')]); assert.throws(() => W.scanTree(sock), (e) => e.details.reason === 'special-file', 'a FIFO is refused') }
    // artifact store: write-once, content-addressed, re-hashed on every read
    const store = W.createArtifactStore(path.join(dir('art'), 'store')); const h = store.putBlob(Buffer.from('hello')); assert.equal(store.putBlob(Buffer.from('hello')), h, 'idempotent'); assert.equal(store.getBlob(h).toString(), 'hello'); assert.equal(store.hasBlob(h), true); assert.equal(store.hasBlob('f'.repeat(64)), false)
    fs.writeFileSync(path.join(store.root, 'blobs', h), 'tampered'); assert.throws(() => store.getBlob(h), (e) => e.code === 'ARTIFACT_CORRUPT'); assert.throws(() => store.getBlob('0'.repeat(64)), (e) => e.code === 'ARTIFACT_MISSING'); assert.throws(() => store.getBlob('../../etc/passwd'), (e) => e.code === 'ARTIFACT_CORRUPT', 'a blob reference is a digest, never a path')
    const md = store.putJson('manifests', W.manifestOf(tree)); assert.deepEqual(store.getJson('manifests', md), W.manifestOf(tree)); fs.writeFileSync(path.join(store.root, 'manifests', md + '.json'), '{"a":1}'); assert.throws(() => store.getJson('manifests', md), (e) => e.code === 'ARTIFACT_CORRUPT'); assert.throws(() => store.putJson('../x', {}), (e) => e.code === 'ARTIFACT_CORRUPT'); assert.throws(() => store.getJson('manifests', 'nope'), (e) => e.code === 'ARTIFACT_CORRUPT')
    // materialize: exactly the tree, from blobs, into a directory that must not exist
    const s2 = W.createArtifactStore(path.join(dir('art2'), 'store')); s2.ingestTree(src, tree)
    const ws = path.join(dir('ws-parent'), 'worker'); const real = W.materialize(tree, s2, ws)
    assert.equal(W.treeDigest(W.scanTree(real)), W.treeDigest(tree), 'the worker workspace is exactly the base tree'); assert.equal(fs.existsSync(path.join(real, '.git')), false); assert.equal((fs.statSync(path.join(real, 'run.sh')).mode & 0o111) !== 0, true)
    assert.throws(() => W.materialize(tree, s2, ws), (e) => e.code === 'EEXIST', 'a worker workspace is never reused'); assert.throws(() => W.materialize(new Map([['x.txt', { hash: 'a'.repeat(64), size: 1, exec: false }]]), s2, path.join(dir('ws-parent2'), 'w')), (e) => e.code === 'ARTIFACT_MISSING', 'a missing blob stops materialization')
    assert.throws(() => W.materialize(new Map([['../escape.txt', { hash: h, size: 1, exec: false }]]), s2, path.join(dir('ws-parent3'), 'w')), (e) => /escapes|ARTIFACT/.test(e.message))
    // a change set is computed from the directory, not reported by the worker, and names its exact origin
    fs.writeFileSync(path.join(real, 'a.txt'), 'ONE!'); fs.rmSync(path.join(real, 'sub', 'b.txt')); fs.writeFileSync(path.join(real, 'new.txt'), 'new'); fs.chmodSync(path.join(real, 'run.sh'), 0o644); write(real, { 'node_modules/x/y.js': 'ignored', '.git/zz': 'ignored' })
    const { changeSet, digest } = W.captureChangeSet({ baseTree: tree, root: real, store: s2, taskId: 'nv_t', nodeId: 'n1', nodeAttempt: 1 })
    assert.deepEqual(changeSet.changes.map((c) => c.status + ' ' + c.path), ['modified a.txt', 'added new.txt', 'modified run.sh', 'deleted sub/b.txt'], 'adds, edits, mode changes and deletions are all captured; excluded names are not')
    assert.deepEqual([changeSet.baseTreeDigest, changeSet.resultTreeDigest === W.treeDigest(W.scanTree(real))], [W.treeDigest(tree), true]); const mod = changeSet.changes[0]; assert.deepEqual([mod.baseHash, mod.hash], [tree.get('a.txt').hash, W.sha256(Buffer.from('ONE!'))]); assert.equal(s2.getBlob(mod.hash).toString(), 'ONE!')
    const loaded = W.loadChangeSet(s2, digest, { taskId: 'nv_t', nodeId: 'n1', nodeAttempt: 1, baseTreeDigest: W.treeDigest(tree) }); assert.deepEqual(loaded, changeSet)
    for (const field of [['taskId', 'nv_other'], ['nodeId', 'n2'], ['nodeAttempt', 2], ['baseTreeDigest', 'f'.repeat(64)]]) assert.throws(() => W.loadChangeSet(s2, digest, { [field[0]]: field[1] }), (e) => e.code === 'ARTIFACT_ORIGIN_MISMATCH' && e.details.field === field[0], 'origin: ' + field[0])
    fs.rmSync(path.join(s2.root, 'blobs', mod.hash)); assert.throws(() => W.loadChangeSet(s2, digest), (e) => e.code === 'ARTIFACT_MISSING', 'a missing file artifact refuses the import')
    write(real, { 'sym-target.txt': 'x' }); fs.symlinkSync('sym-target.txt', path.join(real, 'sneaky-link')); assert.throws(() => W.captureChangeSet({ baseTree: tree, root: real, store: s2, taskId: 't', nodeId: 'n', nodeAttempt: 1 }), (e) => e.code === 'WORKSPACE_UNSUPPORTED' && e.details.reason === 'symlink', 'a worker that creates a link makes its result unusable, never silently trimmed')
    fs.rmSync(path.join(real, 'sneaky-link')); for (let i = 0; i < W.LIMITS.maxChanges + 1; i += 1) fs.writeFileSync(path.join(real, 'bulk-' + i + '.txt'), 'x'); assert.throws(() => W.captureChangeSet({ baseTree: tree, root: real, store: s2, taskId: 't', nodeId: 'n', nodeAttempt: 1 }), (e) => e.code === 'CHANGESET_TOO_LARGE')
    pass('worker workspaces are exact copies of a base tree built from content-addressed blobs; symlinks, special files, oversized trees and unsafe paths are refused with typed reasons; artifacts are write-once and re-hashed on read; a change set is computed from the directory and names its origin')
  }

  // ───────────── 4. the integration owner: deterministic import, conflict detection, atomicity ─────────────
  {
    const store = W.createArtifactStore(path.join(dir('int'), 'store'))
    const put = (text, exec = false) => { const b = Buffer.from(text); const hash = store.putBlob(b); return { hash, size: b.length, exec } }
    const T = (obj) => new Map(Object.entries(obj))
    const cs = (changes) => ({ changes: changes.map((c) => ({ size: 0, exec: false, baseExec: false, ...c })) })
    const add = (p, t, exec = false) => { const f = put(t, exec); return { path: p, status: 'added', hash: f.hash, size: f.size, exec, baseHash: null, baseExec: null } }
    const mod = (p, from, to, extra = {}) => { const f = put(to); return { path: p, status: 'modified', hash: f.hash, size: f.size, exec: false, baseHash: put(from).hash, baseExec: false, ...extra } }
    const del = (p, from) => ({ path: p, status: 'deleted', hash: null, size: 0, exec: null, baseHash: put(from).hash, baseExec: false })
    const body = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, put(v)]))
    const read = (tree, p) => store.getBlob(tree.get(p).hash).toString()
    const ref = (changes, tree) => I.integrate({ tree, changeSet: cs(changes), store })

    // fast-forward, add, delete
    let base = T(body({ 'a.txt': 'A\n', 'b.txt': 'B\n' }))
    let r = ref([mod('a.txt', 'A\n', 'A2\n'), add('c.txt', 'C\n'), del('b.txt', 'B\n')], base)
    assert.deepEqual([r.ok, r.results.map((x) => x.how)], [true, ['deleted', 'modified', 'added']]); assert.deepEqual([...r.tree.keys()].sort(), ['a.txt', 'c.txt']); assert.equal(read(r.tree, 'a.txt'), 'A2\n'); assert.deepEqual([...base.keys()].sort(), ['a.txt', 'b.txt'], 'the input tree is never mutated')
    // converged (identical results from two workers are a no-op, not a conflict)
    const again = ref([mod('a.txt', 'A\n', 'A2\n'), add('c.txt', 'C\n'), del('b.txt', 'B\n')], r.tree); assert.deepEqual([again.ok, again.results.map((x) => x.how)], [true, ['converged', 'converged', 'converged']]); assert.equal(I.diffTrees(again.tree, r.tree).length, 0)
    // conflicts: each kind is detected, reported with path and kind
    const cases = [
      ['add-add', T(body({ 'x.txt': 'mine\n' })), [add('x.txt', 'theirs\n')], 'add-add'],
      ['modify-delete', T(body({})), [mod('x.txt', 'a\n', 'b\n')], 'modify-delete'],
      ['delete-modify', T(body({ 'x.txt': 'changed\n' })), [del('x.txt', 'orig\n')], 'delete-modify'],
      ['content overlap', T(body({ 'x.txt': 'one\nMINE\nthree\n' })), [mod('x.txt', 'one\ntwo\nthree\n', 'one\nTHEIRS\nthree\n')], 'content'],
      ['binary', T(body({ 'x.bin': 'cur' })), [{ ...mod('x.bin', 'base', 'theirs'), path: 'x.bin' }], 'content'],
      ['file over directory', T(body({ 'a/b.txt': 'x' })), [add('a', 'file')], 'file-directory'],
      ['directory over file', T(body({ a: 'x' })), [add('a/b.txt', 'x')], 'file-directory'],
      ['case collision', T(body({ 'Readme.md': 'x' })), [add('README.md', 'y')], 'case-collision'],
    ]
    // a "binary" content conflict must come from the merge tool refusing, so make the current content contain a NUL byte
    cases[4][1] = new Map([['x.bin', (() => { const b = Buffer.from([1, 0, 2]); return { hash: store.putBlob(b), size: 3, exec: false } })()]])
    for (const [label, tree, changes, kind] of cases) { const x = ref(changes, tree); assert.deepEqual([x.ok, x.conflicts.map((c) => c.kind)], [false, [kind]], label); assert.equal(x.tree, tree, label + ': on conflict the integrated tree is returned untouched'); assert.ok(x.conflicts[0].path) }
    assert.equal(ref([mod('x.txt', 'one\ntwo\nthree\n', 'one\nTHEIRS\nthree\n')], T(body({ 'x.txt': 'one\nMINE\nthree\n' }))).conflicts[0].detail, 'overlapping-changes')
    // atomicity: one conflicting path rejects the WHOLE change set, including its non-conflicting paths
    base = T(body({ 'x.txt': 'cur\n' })); const atomic = ref([add('new-1.txt', 'n1'), mod('x.txt', 'orig\n', 'theirs\n'), add('new-2.txt', 'n2')], base)
    assert.deepEqual([atomic.ok, atomic.conflicts.map((c) => c.path), atomic.tree.has('new-1.txt'), atomic.tree.has('new-2.txt')], [false, ['x.txt'], false, false], 'all-or-nothing: nothing of a conflicting change set is applied')
    // three-way merge of disjoint regions of the same file
    const doc = (l) => l.join('\n') + '\n'; const original = doc(['head', 'a', 'b', 'c', 'd', 'e', 'f', 'tail'])
    const mineText = doc(['head', 'A!', 'b', 'c', 'd', 'e', 'f', 'tail']); const theirsText = doc(['head', 'a', 'b', 'c', 'd', 'e', 'F!', 'tail'])
    const merged = ref([mod('x.txt', original, theirsText)], T(body({ 'x.txt': mineText }))); assert.deepEqual([merged.ok, merged.results[0].how], [true, 'merged']); assert.equal(read(merged.tree, 'x.txt'), doc(['head', 'A!', 'b', 'c', 'd', 'e', 'F!', 'tail']), 'both workers\' edits survive')
    assert.equal(ref([mod('x.txt', original, theirsText)], T(body({ 'x.txt': theirsText }))).results[0].how, 'converged'); assert.equal(I.mergeText(Buffer.from(original), Buffer.from(mineText), Buffer.from(mineText)).ok, true, 'identical edits merge cleanly')
    assert.deepEqual(I.mergeText(Buffer.from('a'), Buffer.from('x'.repeat(300 * 1024)), Buffer.from('c')), { ok: false, reason: 'file-too-large-to-merge' }); assert.equal(I.mergeText(Buffer.from('a'), Buffer.from([0xff, 0xfe]), Buffer.from('c')).reason, 'not-utf8')
    assert.equal(I.integrate({ tree: T(body({ 'x.txt': mineText })), changeSet: cs([mod('x.txt', original, theirsText)]), store, merge: () => ({ ok: false, reason: 'merge-tool-unavailable' }) }).conflicts[0].detail, 'merge-tool-unavailable', 'without a merge tool a double edit is a conflict, never a guess')
    const noBase = I.integrate({ tree: T(body({ 'x.txt': mineText })), changeSet: cs([{ ...mod('x.txt', original, theirsText), baseHash: 'e'.repeat(64) }]), store }); assert.equal(noBase.conflicts[0].kind, 'base-unavailable')
    // executable bit
    const ex = ref([{ ...mod('r.sh', 'x\n', 'x\n'), hash: put('x\n').hash, exec: true, baseHash: put('x\n').hash, baseExec: false }], T({ 'r.sh': put('x\n') })); assert.deepEqual([ex.ok, ex.tree.get('r.sh').exec], [true, true], 'a mode change applies')
    const bothModes = ref([{ ...mod('r.sh', 'x\n', 'x\n'), hash: put('x\n').hash, exec: true, baseHash: put('x\n').hash, baseExec: false }], T({ 'r.sh': put('x\n', true) })); assert.deepEqual([bothModes.ok, bothModes.results[0].how], [true, 'converged'], 'the same mode change from two workers converges')
    const clash = ref([{ ...mod('r.sh', 'x\n', 'y\n'), exec: true, baseExec: false }], T({ 'r.sh': { ...put('x\n'), exec: false } })); assert.equal(clash.ok, true)
    // determinism: independent change sets import to the same tree in either order; the digest is the witness
    const t0 = T(body({ 'shared.txt': 'S\n', 'one.txt': '1\n', 'two.txt': '2\n' })); const csA = cs([mod('one.txt', '1\n', 'one!\n'), add('a-new.txt', 'A')]); const csB = cs([mod('two.txt', '2\n', 'two!\n'), add('b-new.txt', 'B')])
    const ab = I.integrate({ tree: I.integrate({ tree: t0, changeSet: csA, store }).tree, changeSet: csB, store }).tree; const ba = I.integrate({ tree: I.integrate({ tree: t0, changeSet: csB, store }).tree, changeSet: csA, store }).tree
    assert.equal(W.treeDigest(ab), W.treeDigest(ba), 'disjoint change sets commute: the integrated tree does not depend on completion order'); assert.equal(ab.size, 5)
    pass('integration is deterministic and all-or-nothing: fast-forward, converged and clean three-way merges apply; add-add, modify-delete, delete-modify, overlapping text, binary, file/directory, case and mode clashes are reported as typed conflicts and apply NOTHING; independent change sets commute')
  }

  // ───────────── 5. publish: guarded, verified, rolled back on in-process failure ─────────────
  {
    const store = W.createArtifactStore(path.join(dir('pub'), 'store'))
    const dest0 = write(dir('dest'), { 'a.txt': 'A\n', 'sub/b.txt': 'B\n', 'keep.txt': 'K\n' }); fs.writeFileSync(path.join(dest0, 'run.sh'), 'sh\n', { mode: 0o755 }); write(dest0, { 'node_modules/x.js': 'dep', '.git/HEAD': 'ref' })
    const baseline = W.scanTree(dest0); store.ingestTree(dest0, baseline)
    const put = (text, exec = false) => { const b = Buffer.from(text); return { hash: store.putBlob(b), size: b.length, exec } }
    const final = new Map(baseline); final.set('a.txt', put('A2\n')); final.set('new/deep/c.txt', put('C\n')); final.set('run.sh', put('sh\n', false)); final.delete('sub/b.txt')
    const digestBefore = W.treeDigest(baseline)
    // refused before any write: the destination changed since the baseline
    fs.writeFileSync(path.join(dest0, 'keep.txt'), 'edited by the user\n')
    assert.throws(() => I.publishTree({ destRoot: dest0, baselineTree: baseline, finalTree: final, store }), (e) => e.code === 'DESTINATION_CHANGED' && e.details.paths.includes('keep.txt')); assert.equal(fs.readFileSync(path.join(dest0, 'a.txt'), 'utf8'), 'A\n', 'nothing was written'); assert.equal(I.classifyDestination(dest0, baseline, final), 'partial')
    fs.writeFileSync(path.join(dest0, 'keep.txt'), 'K\n'); assert.equal(I.classifyDestination(dest0, baseline, final), 'baseline')
    // unsupported destination (a symlink appeared): refused, typed
    fs.symlinkSync('a.txt', path.join(dest0, 'linky')); assert.throws(() => I.publishTree({ destRoot: dest0, baselineTree: baseline, finalTree: final, store }), (e) => e.code === 'DESTINATION_UNSUPPORTED'); fs.rmSync(path.join(dest0, 'linky'))
    // a path changes between the check and its turn: whatever was applied is rolled back to the baseline
    let fired = false
    assert.throws(() => I.publishTree({ destRoot: dest0, baselineTree: baseline, finalTree: final, store, hooks: { beforeOp: (i, n) => { if (i === n - 1 && !fired) { fired = true; fs.writeFileSync(path.join(dest0, 'run.sh'), 'changed concurrently\n') } } } }), (e) => e.code === 'DESTINATION_CHANGED' && e.details.rollback === 'incomplete' && e.details.applied >= 1, 'a concurrent edit is detected; the file the user changed is NOT overwritten by the rollback')
    assert.equal(fs.readFileSync(path.join(dest0, 'run.sh'), 'utf8'), 'changed concurrently\n', 'the concurrent edit survives'); fs.writeFileSync(path.join(dest0, 'run.sh'), 'sh\n', { mode: 0o755 }); fs.chmodSync(path.join(dest0, 'run.sh'), 0o755)
    for (const rel of ['a.txt', 'sub/b.txt', 'keep.txt']) assert.ok(fs.existsSync(path.join(dest0, rel)), 'rolled back: ' + rel); assert.equal(fs.existsSync(path.join(dest0, 'new')), false, 'rolled back: added files and their directories are gone'); assert.equal(fs.readFileSync(path.join(dest0, 'a.txt'), 'utf8'), 'A\n'); assert.equal(W.treeDigest(W.scanTree(dest0)), digestBefore)
    // an in-process fault with a clean rollback restores the baseline exactly
    const flaky = dir('dest-flaky'); write(flaky, { 'a.txt': 'A\n', 'sub/b.txt': 'B\n', 'keep.txt': 'K\n' }); fs.writeFileSync(path.join(flaky, 'run.sh'), 'sh\n', { mode: 0o755 }); fs.chmodSync(path.join(flaky, 'run.sh'), 0o755)
    assert.throws(() => I.publishTree({ destRoot: flaky, baselineTree: baseline, finalTree: final, store, hooks: { beforeOp: (i) => { if (i === 2) throw new Error('disk full') } } }), (e) => e.code === 'PUBLISH_FAILED' && e.details.rollback === 'complete' && e.details.applied === 2); assert.equal(I.classifyDestination(flaky, baseline, final), 'baseline', 'a failed publish leaves the baseline, not a half-applied tree')
    // a crash cannot be rolled back: the partial state is left and classified
    assert.throws(() => I.publishTree({ destRoot: flaky, baselineTree: baseline, finalTree: final, store, hooks: { beforeOp: (i) => { if (i === 2) { const e = new Error('crash'); e.name = 'SimulatedCrash'; throw e } } } }), (e) => e.name === 'SimulatedCrash'); assert.equal(I.classifyDestination(flaky, baseline, final), 'partial', 'a crash mid-publish is detectable from the digests (the caller holds the task)')
    // the success path: exact result, deletions, new directories, modes, excluded names untouched
    const ok = dir('dest-ok'); write(ok, { 'a.txt': 'A\n', 'sub/b.txt': 'B\n', 'keep.txt': 'K\n', 'node_modules/x.js': 'dep', '.git/HEAD': 'ref' }); fs.writeFileSync(path.join(ok, 'run.sh'), 'sh\n', { mode: 0o755 }); fs.chmodSync(path.join(ok, 'run.sh'), 0o755)
    const res = I.publishTree({ destRoot: ok, baselineTree: baseline, finalTree: final, store }); assert.deepEqual([res.writes, res.deletes, res.digest === W.treeDigest(final)], [3, 1, true]); assert.equal(I.classifyDestination(ok, baseline, final), 'integrated')
    assert.deepEqual([fs.readFileSync(path.join(ok, 'a.txt'), 'utf8'), fs.readFileSync(path.join(ok, 'new', 'deep', 'c.txt'), 'utf8'), fs.existsSync(path.join(ok, 'sub')), (fs.statSync(path.join(ok, 'run.sh')).mode & 0o111) !== 0], ['A2\n', 'C\n', false, false], 'edits, new nested files, a deletion (and its now-empty directory) and a cleared executable bit')
    assert.deepEqual([fs.readFileSync(path.join(ok, 'node_modules', 'x.js'), 'utf8'), fs.readFileSync(path.join(ok, '.git', 'HEAD'), 'utf8')], ['dep', 'ref'], 'excluded names are never touched'); assert.equal(fs.readdirSync(ok).some((n) => n.startsWith('.nova-publish-')), false, 'no temp files are left behind')
    // a publish with nothing to do is a no-op
    const same = dir('dest-same'); write(same, { 'a.txt': 'A\n' }); const sb = W.scanTree(same); store.ingestTree(same, sb); assert.deepEqual(I.publishTree({ destRoot: same, baselineTree: sb, finalTree: sb, store }), { writes: 0, deletes: 0, digest: W.treeDigest(sb) })
    pass('publish refuses a changed or unreadable destination before writing, re-verifies each path just before touching it, never overwrites a concurrent user edit, rolls back an in-process failure to the exact baseline, leaves a classifiable partial state after a crash, and verifies the result against the integrated tree')
  }
}

try { main(); console.log('NexusNovaParallelCore: ' + passed + ' assertion groups passed.') } catch (error) { console.error(error); process.exitCode = 1 } finally { try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp */ } }

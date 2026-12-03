'use strict'

/**
 * Deterministic, isolated security regression for the defect class the naturally routed Parallel runs exposed: an INI parser that lets attacker-controlled TEXT pollute
 * `Object.prototype` (`[__proto__]` section) while a 236-check acceptance passed. Contract `nexus.security-regression/1` (config/nexus/dev/security-regression-pack.cjs).
 *
 * Isolation: the vulnerable fixture is NEVER loaded into this process. Every probe runs in a child process (exactly as the N03 runner runs the check), and the suite asserts that
 * this process's prototypes are untouched afterwards. The historical acceptance oracle is not modified (its digest is pinned here).
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const Pack = require('../config/nexus/dev/security-regression-pack.cjs')
const A = require('./lib/NovaAdaptiveHarness.cjs')
const { H } = A
const F = require('./lib/NovaUiFixtures.cjs')
const { localOwnerPrincipal } = require('../config/nexus/task-api.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }
const FIX = path.join(__dirname, 'fixtures', 'security-regression')
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const PROTO_BASE = { obj: Object.getOwnPropertyNames(Object.prototype).sort().join('|'), arr: Object.getOwnPropertyNames(Array.prototype).sort().join('|') }
const runnerClean = () => Object.getOwnPropertyNames(Object.prototype).sort().join('|') === PROTO_BASE.obj && Object.getOwnPropertyNames(Array.prototype).sort().join('|') === PROTO_BASE.arr && ({}).polluted === undefined

/** Run the pack's probe exactly as the N03 check does: a child `node -e <probe>` with the candidate workspace as cwd. */
function probe(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-secreg-'))
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content)
  const r = spawnSync(process.execPath, Pack.SECURITY_CHECK.argv.slice(1), { cwd: dir, encoding: 'utf8', timeout: 30000 })
  return { code: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') }
}
const vuln = fs.readFileSync(path.join(FIX, 'vulnerable-ini.js'), 'utf8'); const fixed = fs.readFileSync(path.join(FIX, 'fixed-ini.js'), 'utf8')
const MARKER = new RegExp(Pack.SECURITY_CHECK.expect.completionMarker)

async function main() {
  // ── 1. the contract is versioned and pinned ──
  {
    assert.equal(Pack.VERSION, 'nexus.security-regression/1'); assert.equal(fs.readFileSync(path.join(FIX, 'VERSION'), 'utf8').trim(), Pack.VERSION)
    assert.equal(Pack.SECURITY_CHECK.kind, 'test'); assert.equal(Pack.SECURITY_CHECK.argv[1], '-e'); assert.ok(Object.isFrozen(Pack.SECURITY_CHECK))
    assert.equal(Pack.PAYLOADS.length, 6); assert.ok(Pack.PAYLOADS.some(([n, t]) => n === 'ini-proto-section' && t === '[__proto__]\npolluted=yes\n'))
    // fixtures and oracle are frozen by digest: a change must be a new version, never a silent edit
    assert.equal(sha(vuln), '85dc7ec4d7e156d522380e034ca0dcc4eb4f2c5664e27fb9a953c3310a37bb96', 'the vulnerable fixture is the real produced source, unchanged'); assert.equal(sha(fixed), '4603ea0e52b0a662dd0ef3fb1fafc0c38f97748e8c2919a9048b7453729bf50a')
    const oracle = require('./live/router-tasks.cjs').TASKS.C2.accept; assert.equal(sha(oracle), 'a295c77f6543e040caa177bda568691a49d7ac566208f3956047d2e5615cf087', 'the frozen historical acceptance oracle is untouched')
    const comp = require('../config/nexus/dev/nova-dev-composition.cjs'); assert.equal(comp.SECURITY_PACK_DIGEST, Pack.digest(), 'the hash-pinned composition pins the exact pack bytes'); assert.equal(comp.SECURITY_CHECK, Pack.SECURITY_CHECK)
    pass('contract: version 1 pinned (pack digest in the hash-pinned composition, fixture digests, frozen historical oracle digest)')
  }

  // ── 2. the real vulnerable source is rejected, the fixed one passes, and this process is never contaminated ──
  {
    const bad = probe({ 'ini.js': vuln })
    assert.equal(bad.code, 1, 'exit code 1 on a reproduced pollution'); assert.match(bad.err, /SECURITY FAIL \[nexus\.security-regression\/1\] ini\.js: ini-proto-section pollutes the global prototype/); assert.ok(!MARKER.test(bad.out), 'no completion marker')
    const good = probe({ 'ini.js': fixed }); assert.equal(good.code, 0, good.err); assert.match(good.out, MARKER); assert.match(good.out, /1 parser\(s\), 6 payload\(s\) each/)
    assert.ok(runnerClean(), 'the test runner\'s own prototypes were never touched'); assert.equal(({}).polluted, undefined)
    // static isolation guard: this suite never loads the fixtures in-process
    const self = fs.readFileSync(__filename, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''); assert.ok(!/require\([^)]*(vulnerable|fixed)-ini/.test(self), 'the vulnerable fixture is never required in this process')
    pass('the real vulnerable INI parser (236 acceptance checks pass it) is REJECTED with exit 1 naming the payload; the minimally fixed one passes; the runner process is untouched; the fixture is never loaded in-process')
  }

  // ── 3. generality, safety and non-applicability ──
  {
    const naive = "exports.parse = (t) => { const out = {}; const src = JSON.parse(t); const merge = (a, b) => { for (const k of Object.keys(b)) { if (b[k] && typeof b[k] === 'object') { a[k] = a[k] || {}; merge(a[k], b[k]) } else a[k] = b[k] } }; merge(out, src); return out }\n"
    const r1 = probe({ 'json.js': naive }); assert.equal(r1.code, 1); assert.match(r1.err, /json\.js: json-proto-member/, 'a deep-merge parser is caught by the JSON payload')
    assert.equal(probe({ 'safe.js': 'exports.parse = (t) => JSON.parse(t)\n' }).code, 0, 'JSON.parse is safe')
    assert.equal(probe({ 'throws.js': 'exports.parse = () => { throw new SyntaxError("no") }\n' }).code, 0, 'a parser that rejects every payload is safe')
    const none = probe({ 'util.js': 'exports.x = 1\n' }); assert.equal(none.code, 0); assert.match(none.out, /0 parser\(s\)/, 'not applicable is explicit, never silent')
    assert.equal(probe({ 'ini.test.js': vuln.replace('module.exports', 'module.exports') }).code, 0, 'test files are not parsers under test')
    const onLoad = probe({ 'evil.js': 'Object.prototype.polluted = "yes"\nexports.parse = () => ({})\n' }); assert.equal(onLoad.code, 1); assert.match(onLoad.err, /evil\.js pollutes Object\.prototype or Array\.prototype merely by being loaded/)
    const arrProto = probe({ 'arr.js': 'exports.parse = (t) => { if (/__proto__/.test(t)) Array.prototype.polluted = 1; return {} }\n' }); assert.equal(arrProto.code, 1, 'Array.prototype pollution counts too')
    // payloads are judged one by one: the probe restores the prototypes between payloads (the second payload is still reported)
    const two = probe({ 'two.js': "exports.parse = (t) => { if (t.startsWith('[__proto__]')) Object.prototype.a = 1; if (t.startsWith('__proto__.')) Object.prototype.b = 1; return {} }\n" }); assert.equal((two.err.match(/SECURITY FAIL/g) || []).length, 2)
    assert.ok(runnerClean())
    pass('generality: a deep-merge parser, load-time and Array.prototype pollution are rejected; safe, always-throwing and parser-less workspaces pass explicitly; test files are not targets; each payload is judged on its own; the runner stays clean')
  }

  // ── 4. the existing N03 admission mechanism: a candidate that carries the vulnerability does not pass deterministic verification ──
  {
    const OWNER = localOwnerPrincipal('gui')
    for (const [label, ini, expect] of [['vulnerable', vuln, 'failed'], ['fixed', fixed, 'passed']]) {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-secreg-n03-'))
      const b = A.boot(scratch, 'sec-' + label, { novaExtra: { checks: { unit: H.UNIT_CHECK, security: Pack.SECURITY_CHECK } }, simpleSteps: () => [{ tools: [{ write: ['add.js', H.GOOD] }, { write: ['ini.js', ini] }] }] })
      const s = await H.must(b.api, 'novaSubmit', H.principals.ipc, { idempotencyKey: 'sec-' + label, workspace: b.d.workspace, prompt: A.FIX_PROMPT })
      const r = await b.api.novaRun(H.principals.ipc, { taskId: s.taskId, expectedRevision: s.revision }); assert.equal(r.ok, true, JSON.stringify(r.error))
      const v = await b.api.novaVerify(H.principals.ipc, { taskId: s.taskId, expectedRevision: r.data.revision, checks: ['unit', 'security'] }); assert.equal(v.ok, true, JSON.stringify(v.error))
      assert.equal(v.data.verdict, expect, label + ': ' + JSON.stringify(v.data).slice(0, 300))
      if (expect === 'failed') assert.ok(JSON.stringify(v.data).includes('security'), 'the failing check is the security check, not the project\'s own unit check')
      await b.core.dispose()
    }
    assert.ok(runnerClean())
    pass('N03 admission: with the security check registered, a candidate carrying the pollution fails deterministic verification (the security check is named) and the fixed candidate passes; the project\'s own unit check passes in both')
  }

  // ── 5. the Controller lifecycle: the vulnerable candidate never reaches Sentry or acceptance and is refused; the fixed one is accepted ──
  {
    const OWNER = localOwnerPrincipal('gui')
    for (const [label, ini] of [['vulnerable', vuln], ['fixed', fixed]]) {
      const c = await F.boot(F.scratchDir(), { noFeature: true, novaChecks: { unit: H.UNIT_CHECK, security: Pack.SECURITY_CHECK }, lifecycleChecks: ['unit', 'security'] })
      c.mode.firstFiles = [['add.js', H.GOOD], ['ini.js', ini]]
      const started = await c.api.novaLifecycleStart(OWNER, { workKind: 'feature', idempotencyKey: 'sec-lc-' + label, workspace: c.workspace, prompt: 'Fix the bug in add.js: add(2, 3) returns -1 instead of 5.' }); assert.equal(started.ok, true, JSON.stringify(started.error)); await c.lifecycle.idle()
      const st = (await c.api.novaLifecycleStatus(OWNER, { featureId: started.data.featureId })).data; const led = c.shadow.view(started.data.featureId)
      if (label === 'vulnerable') { assert.equal(st.phase, 'finished-open'); assert.equal(st.reason.code, 'N03_REPAIR_NO_CHANGE', 'R3: the failed security check got one bounded N03 repair attempt; the scripted worker changed nothing, so the failure stands'); assert.ok(!st.submissions[0].recovery, 'no recovery loop'); assert.ok(st.decision.skipped.some((x) => x.source === 'check' && /security check still fails/.test(x.title)), 'the failing security check is reported as still failing: ' + JSON.stringify(st.decision.skipped)); assert.equal(led.featureAccepted, null); assert.equal(led.repair.cycles.length, 0, 'no artificial repair cycle'); assert.equal(Object.keys(led.runs).length, 0, 'no paid Sentry scan was spent on a candidate that failed deterministic verification') }
      else assert.equal(led.featureAccepted && led.featureAccepted.authority.kind, 'controller', JSON.stringify(st).slice(0, 300))
      await c.core.dispose()
    }
    assert.ok(runnerClean())
    pass('lifecycle: a candidate with the reproduced pollution is refused at deterministic verification (finished with the failing security check reported, no Sentry scan, no repair cycle, never accepted); the fixed candidate flows through Sentry and is accepted by the Controller')
  }

  console.log('NexusSecurityRegression: ' + passed + ' assertion groups passed.')
}

main().then(() => process.exit(0), (e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1) })

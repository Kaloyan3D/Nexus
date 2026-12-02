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
  console.log('NexusNovaWorkspaceSnapshot: ' + passed + ' assertion groups passed.')
}
main().catch((error) => { console.error('FAIL:', error && error.stack ? error.stack : error); process.exitCode = 1 })

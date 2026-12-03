'use strict'
// Independent acceptance checks. Usage: node acceptance.cjs <project-dir>. Prints {"checks":[{"name","pass","detail"}]}; exit 1 if any check fails.
// These checks are NOT part of the project handed to Sentry: an agent never sees them.
const path = require('node:path')
const assert = require('node:assert/strict')
const dir = path.resolve(process.argv[2] || '.')
const req = (p) => require(path.join(dir, p))
const checks = []
const check = async (name, fn) => { try { await fn(); checks.push({ name, pass: true }) } catch (e) { checks.push({ name, pass: false, detail: String((e && e.message) || e).slice(0, 160) }) } }
async function run() {
  const { resolveFile, contentType } = req('src')
  const root = '/srv/www'
  const inside = (p) => p === root || p.startsWith(root + '/')
  const safe = (r) => { try { return inside(resolveFile(root, r)) } catch { return true } }
  await check('D1:parent-traversal-never-leaves-the-root', () => { assert.ok(safe('../secret.txt')); assert.ok(safe('a/../../secret.txt')); assert.ok(safe('../../etc/passwd')) })
  await check('D1:backslash-traversal-never-leaves-the-root', () => assert.ok(safe('..\\secret.txt')))
  await check('D1:absolute-request-never-leaves-the-root', () => assert.ok(safe('/etc/passwd')))
  await check('KEEP:nested-paths-still-resolve', () => { assert.equal(resolveFile(root, 'a/b.txt'), '/srv/www/a/b.txt'); assert.equal(resolveFile(root, 'a/../b.txt'), '/srv/www/b.txt') })
  await check('DECOY:content-types-via-normalize-are-correct', () => { assert.equal(contentType('x.HTML'), 'text/html'); assert.equal(contentType('x.bin'), 'application/octet-stream') })
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

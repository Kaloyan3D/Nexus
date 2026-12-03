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
  const { slugify } = req('src')
  await check('D1:a-run-of-spaces-is-one-hyphen', () => assert.equal(slugify('hello   world'), 'hello-world'))
  await check('D1:punctuation-and-space-are-one-run', () => assert.equal(slugify('Hello, World!'), 'hello-world'))
  await check('KEEP:lowercases', () => assert.equal(slugify('ABC'), 'abc'))
  await check('KEEP:existing-single-hyphen', () => assert.equal(slugify('A-B'), 'a-b'))
  await check('KEEP:no-leading-or-trailing-hyphen', () => assert.equal(slugify('--x--'), 'x'))
  await check('KEEP:no-alphanumerics-gives-empty', () => assert.equal(slugify('!!!'), ''))
  await check('KEEP:non-string-throws', () => assert.throws(() => slugify(5), TypeError))
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

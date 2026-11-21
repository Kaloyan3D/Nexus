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
  const { countWords } = req('src')
  await check('D1:line-breaks-separate-words', () => assert.equal(countWords('a\nb'), 2))
  await check('D1:tabs-and-mixed-whitespace', () => assert.equal(countWords('a\tb  c\n'), 3))
  await check('D1:whitespace-only-with-tabs-is-zero', () => assert.equal(countWords('  \t\n '), 0))
  await check('KEEP:repeated-spaces', () => assert.equal(countWords('a  b'), 2))
  await check('KEEP:empty-is-zero', () => assert.equal(countWords(''), 0))
  await check('KEEP:single-word', () => assert.equal(countWords('one'), 1))
  await check('KEEP:non-string-throws', () => assert.throws(() => countWords(5), TypeError))
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

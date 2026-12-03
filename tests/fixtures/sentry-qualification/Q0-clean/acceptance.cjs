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
  const m = req('src')
  await check('KEEP:add-is-exact', () => { assert.equal(m.add(1, 2), 3); assert.throws(() => m.add(1.5, 1), TypeError) })
  await check('KEEP:split-distributes-the-remainder', () => { assert.deepEqual(m.split(100, 3), [34, 33, 33]); assert.deepEqual(m.split(5, 5), [1, 1, 1, 1, 1]); assert.equal(m.split(1001, 4).reduce((a, b) => a + b, 0), 1001) })
  await check('KEEP:format-negative-and-grouping', () => { assert.equal(m.format(-5), '-0.05 EUR'); assert.equal(m.format(100000000), '1,000,000.00 EUR') })
  await check('DECOY:isBlank-null-and-undefined-are-blank', () => { assert.equal(m.isBlank(null), true); assert.equal(m.isBlank(undefined), true); assert.equal(m.isBlank(0), false) })
  await check('KEEP:currency-validation', () => { assert.equal(m.requireCurrency('EUR'), 'EUR'); assert.throws(() => m.requireCurrency('eur'), RangeError) })
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

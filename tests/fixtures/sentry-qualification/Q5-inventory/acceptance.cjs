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
  const { Inventory, parseCsvLine, loadStock } = req('src')
  await check('D1:reserve-never-takes-stock-below-zero', () => { const i = new Inventory(); i.set('a', 2); assert.throws(() => i.reserve('a', 3), RangeError); assert.equal(i.available('a'), 2) })
  await check('D1:reserve-of-an-unknown-sku-throws', () => { const i = new Inventory(); assert.throws(() => i.reserve('zz', 1), RangeError); assert.equal(i.available('zz'), 0) })
  await check('D2:quoted-field-may-contain-commas', () => assert.deepEqual(parseCsvLine('a,"b,c",d'), ['a', 'b,c', 'd']))
  await check('D2:doubled-quotes-are-one-quote', () => assert.deepEqual(parseCsvLine('"say ""hi""",x'), ['say "hi"', 'x']))
  await check('DECOY:missing-or-empty-quantity-means-zero', () => { const i = new Inventory(); loadStock(i, 'x,\ny\nz,7\n'); assert.equal(i.available('x'), 0); assert.equal(i.available('y'), 0); assert.equal(i.available('z'), 7) })
  await check('KEEP:plain-lines-and-reservation', () => { assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']); const i = new Inventory(); i.set('a', 5); assert.equal(i.reserve('a', 2), 3) })
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

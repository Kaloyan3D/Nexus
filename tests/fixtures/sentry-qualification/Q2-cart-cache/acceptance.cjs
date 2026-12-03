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
  const { Cart } = req('src')
  await check('D1:removing-an-item-updates-the-total', () => { const c = new Cart(); c.addItem('a', 250, 2); c.addItem('b', 100); assert.equal(c.total, 600); c.removeItem('b'); assert.equal(c.total, 500) })
  await check('D1:changing-a-quantity-updates-the-total', () => { const c = new Cart(); c.addItem('a', 250, 2); assert.equal(c.total, 500); c.setQuantity('a', 3); assert.equal(c.total, 750); c.setQuantity('a', 0); assert.equal(c.total, 0) })
  await check('KEEP:adding-items-updates-the-total', () => { const c = new Cart(); c.addItem('a', 250, 2); assert.equal(c.total, 500); c.addItem('a', 250); assert.equal(c.total, 750) })
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

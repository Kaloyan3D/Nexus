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
  const { paginate, totalPages } = req('src')
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  await check('D1:first-page-is-the-first-items', () => assert.deepEqual(paginate(items, 1, 3), [1, 2, 3]))
  await check('D1:last-partial-page', () => assert.deepEqual(paginate(items, 4, 3), [10]))
  await check('D1:page-past-the-end-is-empty', () => assert.deepEqual(paginate(items, 5, 3), []))
  await check('KEEP:total-pages', () => { assert.equal(totalPages(10, 3), 4); assert.equal(totalPages(0, 3), 1) })
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

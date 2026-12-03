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
  const { range } = req('src')
  await check('D1:end-is-excluded', () => assert.deepEqual(range(0, 3), [0, 1, 2]))
  await check('D1:end-is-excluded-with-a-step', () => assert.deepEqual(range(0, 10, 5), [0, 5]))
  await check('D1:equal-bounds-give-empty', () => assert.deepEqual(range(4, 4), []))
  await check('KEEP:start-after-end-is-empty', () => assert.deepEqual(range(5, 1), []))
  await check('KEEP:non-integer-bounds-throw', () => assert.throws(() => range(1.5, 3), RangeError))
  await check('KEEP:non-positive-step-throws', () => assert.throws(() => range(0, 3, 0), RangeError))
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

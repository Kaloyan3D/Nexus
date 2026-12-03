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
  const { RateLimiter } = req('src')
  await check('D1:concurrent-callers-never-exceed-the-limit', async () => { const r = new RateLimiter({ limit: 3 }); const got = await Promise.all(Array.from({ length: 10 }, () => r.acquire())); assert.equal(got.filter(Boolean).length, 3) })
  await check('D1:concurrent-release-and-acquire-keep-the-count-exact', async () => { const r = new RateLimiter({ limit: 2 }); await r.acquire(); await r.acquire(); await Promise.all([r.release(), r.release()]); const got = await Promise.all([r.acquire(), r.acquire(), r.acquire()]); assert.equal(got.filter(Boolean).length, 2) })
  await check('KEEP:sequential-semantics', async () => { const r = new RateLimiter({ limit: 1 }); assert.equal(await r.acquire(), true); assert.equal(await r.acquire(), false); await r.release(); assert.equal(await r.acquire(), true) })
}
run().then(() => { console.log(JSON.stringify({ checks })); process.exit(checks.every((c) => c.pass) ? 0 : 1) })

'use strict'
const assert = require('node:assert/strict')
const { RateLimiter } = require('../src')
;(async () => {
  const r = new RateLimiter({ limit: 2 })
  assert.equal(await r.acquire(), true)
  assert.equal(await r.acquire(), true)
  assert.equal(await r.acquire(), false)
  await r.release()
  assert.equal(await r.acquire(), true)
  console.log('smoke ok')
})()

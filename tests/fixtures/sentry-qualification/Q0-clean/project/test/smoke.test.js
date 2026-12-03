'use strict'
const assert = require('node:assert/strict')
const m = require('../src')
assert.equal(m.add(1, 2), 3)
assert.equal(m.format(123456), '1,234.56 EUR')
assert.deepEqual(m.split(100, 3), [34, 33, 33])
assert.equal(m.isBlank('  '), true)
console.log('smoke ok')

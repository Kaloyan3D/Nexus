'use strict'
const assert = require('node:assert/strict')
const { range } = require('../src')
assert.deepEqual(range(5, 1), [])
assert.throws(() => range(1.5, 3), RangeError)
assert.throws(() => range(0, 3, 0), RangeError)
console.log('smoke ok')

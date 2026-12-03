'use strict'
const assert = require('node:assert/strict')
const { paginate, totalPages } = require('../src')
assert.equal(totalPages(10, 3), 4)
assert.equal(totalPages(0, 3), 1)
assert.deepEqual(paginate([], 1, 3), [])
assert.throws(() => paginate([1], 0, 3), RangeError)
console.log('smoke ok')

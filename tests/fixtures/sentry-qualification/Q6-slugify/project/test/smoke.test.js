'use strict'
const assert = require('node:assert/strict')
const { slugify } = require('../src')
assert.equal(slugify('Hello'), 'hello')
assert.equal(slugify('a-b'), 'a-b')
assert.equal(slugify(''), '')
assert.throws(() => slugify(5), TypeError)
console.log('smoke ok')

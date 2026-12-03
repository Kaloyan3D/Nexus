'use strict'
const assert = require('node:assert/strict')
const { countWords } = require('../src')
assert.equal(countWords('hello world'), 2)
assert.equal(countWords(''), 0)
assert.equal(countWords('   '), 0)
assert.throws(() => countWords(5), TypeError)
console.log('smoke ok')

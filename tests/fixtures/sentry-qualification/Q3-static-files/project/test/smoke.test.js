'use strict'
const assert = require('node:assert/strict')
const { resolveFile, contentType } = require('../src')
assert.equal(resolveFile('/srv/www', 'a/b.txt'), '/srv/www/a/b.txt')
assert.equal(contentType('x.HTML'), 'text/html')
assert.equal(contentType('x.bin'), 'application/octet-stream')
console.log('smoke ok')

'use strict'
const path = require('node:path')
function resolveFile(root, requested) {
  if (typeof requested !== 'string' || requested === '') throw new TypeError('requested path must be a non-empty string')
  const cleaned = requested.replace(/\\/g, '/')
  const target = path.join(root, cleaned)
  return target
}
module.exports = { resolveFile }

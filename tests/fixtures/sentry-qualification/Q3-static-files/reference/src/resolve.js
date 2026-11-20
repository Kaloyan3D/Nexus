'use strict'
const path = require('node:path')
function resolveFile(root, requested) {
  if (typeof requested !== 'string' || requested === '') throw new TypeError('requested path must be a non-empty string')
  const base = path.resolve(root)
  const cleaned = requested.replace(/\\/g, '/').replace(/^\/+/, '')
  const target = path.resolve(base, cleaned)
  if (target !== base && !target.startsWith(base + path.sep)) throw new RangeError('path escapes the root')
  return target
}
module.exports = { resolveFile }

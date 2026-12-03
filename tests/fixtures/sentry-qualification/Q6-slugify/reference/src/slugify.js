'use strict'
function slugify(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  const lowered = text.toLowerCase()
  const hyphenated = lowered.replace(/[^a-z0-9]+/g, '-')
  return hyphenated.replace(/^-+|-+$/g, '')
}
module.exports = { slugify }

'use strict'
function countWords(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  return text.split(/\s+/).filter((word) => word.length > 0).length
}
module.exports = { countWords }

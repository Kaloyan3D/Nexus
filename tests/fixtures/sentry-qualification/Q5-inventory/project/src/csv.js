'use strict'
function parseCsvLine(line) {
  return line.split(',').map((field) => field.trim().replace(/^"(.*)"$/, '$1').replace(/""/g, '"'))
}
module.exports = { parseCsvLine }

'use strict'
function lineTotal(line) { return line.unitCents * line.quantity }
function sum(lines) { return lines.reduce((acc, line) => acc + lineTotal(line), 0) }
module.exports = { lineTotal, sum }

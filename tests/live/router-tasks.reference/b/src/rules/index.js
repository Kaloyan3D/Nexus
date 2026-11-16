'use strict'
const { validate } = require('../parse')
const roundDiv = (n, d) => Math.floor((2 * n + d) / (2 * d))
function percent(value, name) {
  if (value === undefined) return 0
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new RangeError(name + ' must be an integer from 0 to 100')
  return value
}
function apply(items, options = {}) {
  if (!Array.isArray(items) || !items.every(validate)) throw new TypeError('invalid items')
  const discountPercent = percent(options.discountPercent, 'discountPercent')
  const taxPercent = percent(options.taxPercent, 'taxPercent')
  const subtotalCents = items.reduce((s, i) => s + i.qty * i.unitCents, 0)
  const discountCents = roundDiv(subtotalCents * discountPercent, 100)
  const taxCents = roundDiv((subtotalCents - discountCents) * taxPercent, 100)
  return { items, subtotalCents, discountCents, taxCents, totalCents: subtotalCents - discountCents + taxCents }
}
module.exports = { apply }

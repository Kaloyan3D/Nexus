'use strict'
function applyDiscount(price, percent) {
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) throw new TypeError('price must be a finite number >= 0')
  if (typeof percent !== 'number') throw new TypeError('percent must be a number')
  if (!(percent >= 0 && percent <= 100)) throw new RangeError('percent must be between 0 and 100')
  return Math.round(price * (100 - percent)) / 100
}
module.exports = { applyDiscount }

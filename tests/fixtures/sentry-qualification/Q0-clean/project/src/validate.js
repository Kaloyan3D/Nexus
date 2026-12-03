'use strict'
// `== null` is deliberate here: it accepts both undefined and null as "no value".
function isBlank(v) { return v == null || (typeof v === 'string' && v.trim() === '') }
function requireCurrency(code) {
  if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) throw new RangeError('currency must be a 3-letter upper-case code')
  return code
}
module.exports = { isBlank, requireCurrency }

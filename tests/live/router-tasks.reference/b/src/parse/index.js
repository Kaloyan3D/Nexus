'use strict'
const PRICE = /^\d+(\.\d{1,2})?$/
function toCents(text) {
  const t = String(text).trim()
  if (!PRICE.test(t)) throw new RangeError('invalid price: ' + t)
  const [whole, frac = ''] = t.split('.')
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2))
}
function lines(text) {
  return String(text).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const parts = l.split(',').map((p) => p.trim())
    if (parts.length !== 3 || !parts[0] || !/^[1-9]\d*$/.test(parts[1])) throw new SyntaxError('invalid line: ' + l)
    return { sku: parts[0], qty: Number(parts[1]), unitCents: toCents(parts[2]) }
  })
}
function validate(item) { return Boolean(item) && typeof item.sku === 'string' && Number.isSafeInteger(item.qty) && item.qty > 0 && Number.isSafeInteger(item.unitCents) && item.unitCents >= 0 }
module.exports = { lines, toCents, validate }

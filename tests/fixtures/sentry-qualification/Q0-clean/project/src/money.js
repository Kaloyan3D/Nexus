'use strict'
// Amounts are integer cents. Adding is exact; splitting distributes the remainder one cent at a time.
function add(a, b) { assertCents(a); assertCents(b); return a + b }
function split(total, parts) {
  assertCents(total)
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError('parts must be a positive integer')
  const base = Math.floor(total / parts)
  const remainder = total - base * parts
  return Array.from({ length: parts }, (_, i) => base + (i < remainder ? 1 : 0))
}
function format(cents, currency = 'EUR') {
  assertCents(cents)
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  const units = Math.floor(abs / 100)
  const rest = String(abs % 100).padStart(2, '0')
  return sign + String(units).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + rest + ' ' + currency
}
function assertCents(n) { if (!Number.isInteger(n)) throw new TypeError('amount must be integer cents') }
module.exports = { add, split, format }

'use strict'
const money = (c) => {
  if (!Number.isSafeInteger(c) || c < 0) throw new TypeError('cents must be a non-negative integer')
  return '€' + Math.floor(c / 100) + '.' + String(c % 100).padStart(2, '0')
}
function render(result) {
  const out = result.items.map((i) => i.sku + ' x' + i.qty + ' @ ' + money(i.unitCents) + ' = ' + money(i.qty * i.unitCents))
  out.push('Subtotal: ' + money(result.subtotalCents), 'Discount: -' + money(result.discountCents), 'Tax: ' + money(result.taxCents), 'Total: ' + money(result.totalCents))
  return out.join('\n')
}
module.exports = { render, money }

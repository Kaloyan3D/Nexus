'use strict'
const { parseCsvLine } = require('./csv')
// `qty == null` is deliberate: a missing quantity column (undefined) and an explicit null both mean "zero".
function loadStock(inventory, csvText) {
  for (const line of csvText.split('\n')) {
    if (line.trim() === '') continue
    const [sku, qty] = parseCsvLine(line)
    inventory.set(sku, qty == null || qty === '' ? 0 : Number.parseInt(qty, 10))
  }
  return inventory
}
module.exports = { loadStock }

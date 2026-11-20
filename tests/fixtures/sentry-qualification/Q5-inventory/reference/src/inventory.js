'use strict'
class Inventory {
  constructor() { this.stock = new Map() }
  set(sku, qty) { this.stock.set(sku, qty) }
  available(sku) { return this.stock.get(sku) || 0 }
  reserve(sku, qty) {
    if (!Number.isInteger(qty) || qty < 1) throw new RangeError('qty must be a positive integer')
    const have = this.available(sku)
    if (have < qty) throw new RangeError('insufficient stock')
    this.stock.set(sku, have - qty)
    return have - qty
  }
  release(sku, qty) { this.stock.set(sku, this.available(sku) + qty) }
}
module.exports = { Inventory }

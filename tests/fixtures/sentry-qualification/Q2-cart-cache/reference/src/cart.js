'use strict'
const { sum } = require('./pricing')
class Cart {
  constructor() { this.lines = new Map(); this._total = null }
  addItem(sku, unitCents, quantity = 1) {
    const line = this.lines.get(sku)
    if (line) line.quantity += quantity
    else this.lines.set(sku, { sku, unitCents, quantity })
    this._total = null
  }
  removeItem(sku) {
    this.lines.delete(sku)
    this._total = null
  }
  setQuantity(sku, quantity) {
    const line = this.lines.get(sku)
    if (!line) throw new Error('unknown sku: ' + sku)
    if (quantity <= 0) return this.removeItem(sku)
    line.quantity = quantity
    this._total = null
  }
  get total() {
    if (this._total === null) this._total = sum([...this.lines.values()])
    return this._total
  }
}
module.exports = { Cart }

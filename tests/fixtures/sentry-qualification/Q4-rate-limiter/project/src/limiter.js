'use strict'
const { CounterStore } = require('./store')
class RateLimiter {
  constructor({ limit, store = new CounterStore() }) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer')
    this.limit = limit
    this.store = store
  }
  async acquire() {
    const used = await this.store.read()
    if (used >= this.limit) return false
    await this.store.write(used + 1)
    return true
  }
  async release() {
    const used = await this.store.read()
    if (used > 0) await this.store.write(used - 1)
  }
}
module.exports = { RateLimiter }

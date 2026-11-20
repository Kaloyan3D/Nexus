'use strict'
const { CounterStore } = require('./store')
class RateLimiter {
  constructor({ limit, store = new CounterStore() }) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer')
    this.limit = limit
    this.store = store
    this._lock = Promise.resolve()
  }
  // every read-modify-write runs one at a time
  _exclusive(fn) { const run = this._lock.then(fn); this._lock = run.then(() => undefined, () => undefined); return run }
  acquire() {
    return this._exclusive(async () => {
      const used = await this.store.read()
      if (used >= this.limit) return false
      await this.store.write(used + 1)
      return true
    })
  }
  release() {
    return this._exclusive(async () => {
      const used = await this.store.read()
      if (used > 0) await this.store.write(used - 1)
    })
  }
}
module.exports = { RateLimiter }

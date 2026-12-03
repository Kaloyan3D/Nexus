'use strict'
// A tiny async counter store (stands in for a remote store: every call yields to the event loop).
class CounterStore {
  constructor() { this.value = 0 }
  async read() { await Promise.resolve(); return this.value }
  async write(v) { await Promise.resolve(); this.value = v }
}
module.exports = { CounterStore }

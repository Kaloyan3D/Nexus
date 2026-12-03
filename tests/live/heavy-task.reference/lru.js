'use strict'
class LRU {
  constructor(maxSize, options = {}) {
    if (!Number.isInteger(maxSize) || maxSize < 1) throw new RangeError('maxSize must be a positive integer')
    this.maxSize = maxSize; this.ttlMs = options.ttlMs; this.now = options.now || Date.now; this.map = new Map(); this.counts = { hits: 0, misses: 0, evictions: 0 }
  }
  expired(entry) { return this.ttlMs !== undefined && this.now() - entry.at >= this.ttlMs }
  purge() { for (const [k, e] of [...this.map]) if (this.expired(e)) this.map.delete(k) }
  set(key, value) {
    this.purge(); this.map.delete(key)
    while (this.map.size >= this.maxSize) { this.map.delete(this.map.keys().next().value); this.counts.evictions += 1 }
    this.map.set(key, { value, at: this.now() })
  }
  get(key) {
    const e = this.map.get(key)
    if (!e) { this.counts.misses += 1; return undefined }
    if (this.expired(e)) { this.map.delete(key); this.counts.misses += 1; return undefined }
    this.counts.hits += 1; this.map.delete(key); this.map.set(key, e); return e.value
  }
  has(key) { const e = this.map.get(key); return Boolean(e) && !this.expired(e) }
  delete(key) { const e = this.map.get(key); if (!e) return false; this.map.delete(key); return !this.expired(e) }
  get size() { let n = 0; for (const e of this.map.values()) if (!this.expired(e)) n += 1; return n }
  stats() { return { ...this.counts } }
}
module.exports = { LRU }

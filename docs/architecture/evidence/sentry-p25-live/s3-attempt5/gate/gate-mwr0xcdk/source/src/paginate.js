'use strict'
function totalPages(count, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer')
  return Math.max(1, Math.ceil(count / size))
}
function paginate(items, page, size) {
  if (!Number.isInteger(page) || page < 1) throw new RangeError('page is 1-based')
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer')
  const start = (page - 1) * size
  return items.slice(start, start + size)
}
module.exports = { paginate, totalPages }

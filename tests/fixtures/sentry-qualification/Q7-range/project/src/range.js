'use strict'
function range(start, end, step = 1) {
  if (!Number.isInteger(start) || !Number.isInteger(end)) throw new RangeError('start and end must be integers')
  if (!Number.isInteger(step) || step < 1) throw new RangeError('step must be a positive integer')
  const out = []
  for (let i = start; i <= end; i += step) out.push(i)
  return out
}
module.exports = { range }

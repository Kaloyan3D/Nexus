'use strict'
// Exact two-sided permutation test by complete enumeration (difference of means).
function permutation(a, b) {
  const all = a.concat(b); const n = a.length; const obs = Math.abs(a.reduce((x, y) => x + y, 0) / a.length - b.reduce((x, y) => x + y, 0) / b.length)
  let count = 0; let total = 0
  const idx = (k, start, chosen) => { if (chosen.length === k) { const sa = chosen.map((i) => all[i]); const sb = all.filter((_, i) => !chosen.includes(i)); const d = Math.abs(sa.reduce((x, y) => x + y, 0) / sa.length - sb.reduce((x, y) => x + y, 0) / sb.length); total += 1; if (d >= obs - 1e-9) count += 1; return } for (let i = start; i < all.length; i += 1) idx(k, i + 1, chosen.concat(i)) }
  idx(n, 0, []); return { p: count / total, minPossibleP: 1 / total, combinations: total }
}

module.exports = { permutation }

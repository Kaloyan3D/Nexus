'use strict'
const RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/
function parse(v) {
  const m = typeof v === 'string' ? RE.exec(v) : null
  if (!m) throw new TypeError('invalid version: ' + String(v))
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] === undefined ? null : m[4].split('.') }
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
function compare(a, b) {
  const x = parse(a); const y = parse(b)
  for (const k of ['major', 'minor', 'patch']) { const c = cmp(x[k], y[k]); if (c) return c }
  if (x.pre === null && y.pre === null) return 0
  if (x.pre === null) return 1
  if (y.pre === null) return -1
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i += 1) {
    const p = x.pre[i]; const q = y.pre[i]; const pn = /^\d+$/.test(p); const qn = /^\d+$/.test(q)
    if (pn && qn) { const c = cmp(Number(p), Number(q)); if (c) return c } else if (pn) return -1; else if (qn) return 1; else { const c = cmp(p, q); if (c) return c }
  }
  return cmp(x.pre.length, y.pre.length)
}
function comparators(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)
  const op = m[1] || '='; const v = parse(m[2])
  const upper = (maj, min, pat) => maj + '.' + min + '.' + pat
  if (op === '^') return [['>=', m[2]], ['<', v.major > 0 ? upper(v.major + 1, 0, 0) : v.minor > 0 ? upper(0, v.minor + 1, 0) : upper(0, 0, v.patch + 1)]]
  if (op === '~') return [['>=', m[2]], ['<', upper(v.major, v.minor + 1, 0)]]
  return [[op, m[2]]]
}
function satisfies(version, range) {
  parse(version)
  if (typeof range !== 'string' || range.trim() === '') throw new TypeError('invalid range')
  const sets = range.split('||').map((set) => { const tokens = set.trim().split(/\s+/); if (tokens.length === 0 || tokens[0] === '') throw new TypeError('invalid range'); return tokens.flatMap(comparators) })
  return sets.some((set) => set.every(([op, v]) => { const c = compare(version, v); return op === '=' ? c === 0 : op === '>' ? c > 0 : op === '>=' ? c >= 0 : op === '<' ? c < 0 : c <= 0 }))
}
module.exports = { compare, satisfies }

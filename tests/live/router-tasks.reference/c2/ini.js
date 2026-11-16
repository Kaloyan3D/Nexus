'use strict'
const UNESC = { n: '\n', t: '\t', '"': '"', '\\': '\\' }
function scalar(raw) {
  const v = raw.trim()
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') return v.slice(1, -1).replace(/\\(.)/g, (m, c) => (c in UNESC ? UNESC[c] : m))
  if (/^true$/i.test(v)) return true
  if (/^false$/i.test(v)) return false
  if (v === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  return v
}
function parse(text) {
  const out = {}; let target = out
  String(text).split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim(); if (line === '' || line[0] === ';' || line[0] === '#') return
    if (line[0] === '[') {
      const m = /^\[([^\[\]]*)\]$/.exec(line)
      if (!m || m[1].trim() === '') throw new SyntaxError('invalid section at line ' + (idx + 1))
      const name = m[1].trim(); if (typeof out[name] !== 'object' || out[name] === null || Array.isArray(out[name])) out[name] = {}; target = out[name]; return
    }
    const eq = line.search(/[=:]/)
    if (eq < 0) { target[line] = true; return }
    let key = line.slice(0, eq).trim(); if (key === '') throw new SyntaxError('missing key at line ' + (idx + 1))
    const value = scalar(line.slice(eq + 1))
    if (key.endsWith('[]')) { key = key.slice(0, -2); if (!Array.isArray(target[key])) target[key] = []; target[key].push(value) } else target[key] = value
  })
  return out
}
function quote(s) { return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"' }
function value(v) {
  if (typeof v === 'string') return (v === '' || v !== v.trim() || /[;#=:"\\\n\t\[\]]/.test(v) || /^(true|false|null)$/i.test(v) || /^-?\d+(\.\d+)?$/.test(v)) ? quote(v) : v
  return String(v)
}
function stringify(obj) {
  const top = []; const sections = []
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) { const lines = ['[' + k + ']']; for (const [kk, vv] of Object.entries(v)) lines.push(...entry(kk, vv)); sections.push(lines.join('\n')) } else top.push(...entry(k, v))
  }
  return [...(top.length ? [top.join('\n')] : []), ...sections].join('\n\n')
}
function entry(k, v) { return Array.isArray(v) ? v.map((x) => k + '[]=' + value(x)) : [k + '=' + value(v)] }
module.exports = { parse, stringify }

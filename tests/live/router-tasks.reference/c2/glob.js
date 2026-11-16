'use strict'
const lit = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
function convert(src) {
  let out = ''
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]
    if (c === '\\') { if (i + 1 < src.length) { i += 1; out += lit(src[i]) } else out += '\\\\'; continue }
    if (c === '*') { while (src[i + 1] === '*') i += 1; out += '[^/]*'; continue }
    if (c === '?') { out += '[^/]'; continue }
    if (c === '[') {
      const end = src.indexOf(']', i + 2)
      if (end < 0) { out += '\\['; continue }
      let body = src.slice(i + 1, end); const neg = body[0] === '!'; if (neg) body = body.slice(1)
      out += '(?!/)[' + (neg ? '^' : '') + body.replace(/\\/g, '\\\\').replace(/\]/g, '\\]') + ']'; i = end; continue
    }
    if (c === '{') {
      const end = src.indexOf('}', i + 1)
      if (end < 0) { out += '\\{'; continue }
      out += '(?:' + src.slice(i + 1, end).split(',').map(convert).join('|') + ')'; i = end; continue
    }
    out += lit(c)
  }
  return out
}
function splitSegments(pattern) {
  const segs = []; let cur = ''
  for (let i = 0; i < pattern.length; i += 1) { if (pattern[i] === '\\' && i + 1 < pattern.length) { cur += pattern[i] + pattern[i + 1]; i += 1 } else if (pattern[i] === '/') { segs.push(cur); cur = '' } else cur += pattern[i] }
  segs.push(cur); return segs
}
function match(pattern, path) {
  if (typeof pattern !== 'string' || pattern === '' || typeof path !== 'string' || path === '') throw new TypeError('pattern and path must be non-empty strings')
  const segs = splitSegments(pattern); let re = ''
  const last = segs.length - 1
  const body = segs[last] === '**' ? segs.slice(0, last) : segs
  body.forEach((seg, i) => { re += (seg === '**' ? '(?:[^/]+/)*' : convert(seg) + (i < body.length - 1 ? '/' : '')) })
  if (segs[last] === '**') re = body.length ? re + '(?:/.*)?' : '.*'
  return new RegExp('^' + re + '$').test(path)
}
module.exports = { match }

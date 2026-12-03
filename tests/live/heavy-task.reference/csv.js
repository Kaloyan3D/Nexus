'use strict'
function parse(text) {
  text = String(text)
  const rows = []; let row = []; let field = ''; let inQuotes = false; let fieldStart = true; let open = false
  const endRecord = () => { row.push(field); rows.push(row); row = []; field = ''; fieldStart = true; open = false }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i += 1 } else inQuotes = false } else field += ch
      continue
    }
    if (ch === '"' && fieldStart) { inQuotes = true; fieldStart = false; open = true; continue }
    if (ch === ',') { row.push(field); field = ''; fieldStart = true; open = true; continue }
    if (ch === '\n') { endRecord(); continue }
    if (ch === '\r' && text[i + 1] === '\n') { i += 1; endRecord(); continue }
    field += ch; fieldStart = false; open = true
  }
  if (inQuotes) throw new SyntaxError('unterminated quoted field')
  if (open) endRecord()
  return rows
}
function stringify(rows) {
  return rows.map((r) => r.map((v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }).join(',')).join('\r\n')
}
module.exports = { parse, stringify }

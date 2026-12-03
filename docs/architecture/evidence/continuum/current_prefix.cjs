'use strict'
/**
 * The tool schemas TODAY's Nova worker preset puts in every request, and the part Nova's own gate always refuses. Reads the request header of
 * recorded worker sessions (an offline host run on the current code is enough: the header is built by DSH, not by the model).
 *   node docs/architecture/evidence/continuum/current_prefix.cjs <session log directory>
 */
const fs = require('node:fs'); const path = require('node:path'); const zlib = require('node:zlib')
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]))
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const events = (file) => { const b = fs.readFileSync(file); const at = []; for (let i = b.indexOf(MAGIC); i >= 0; i = b.indexOf(MAGIC, i + 4)) at.push(i); let t = ''; for (let k = 0; k < at.length; k += 1) { try { t += zlib.zstdDecompressSync(b.subarray(at[k], at[k + 1] || b.length)).toString() } catch { /* not a frame */ } } return t.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) }
const src = fs.readFileSync(path.join(__dirname, '../../../../config/nexus/nova-simple.cjs'), 'utf8')
const files = new Set([...(/const FILE_TOOLS = new Set\(\[([^\]]+)\]\)/.exec(src)[1]).matchAll(/'([^']+)'/g)].map((x) => x[1]))
for (const file of walk(process.argv[2]).filter((f) => f.endsWith('.zstd') && /nova_[0-9a-f]{32}/.test(f))) {
  const header = events(file).map((e) => e.data && (e.data.header || e.data)).find((h) => h && Array.isArray(h.tools) && h.tools.length && h.tools[0].parameters)
  if (!header) continue
  const size = (t) => JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length
  const refused = header.tools.filter((t) => !files.has(t.name) && t.name !== 'bash')
  const out = { toolsOffered: header.tools.length, toolsAlwaysRefused: refused.length, schemaTokensEstimate: Math.round(header.tools.reduce((n, t) => n + size(t), 0) / 4), refusedSchemaTokensEstimate: Math.round(refused.reduce((n, t) => n + size(t), 0) / 4), refused: refused.map((t) => t.name).sort() }
  fs.writeFileSync(path.join(__dirname, 'current-prefix.json'), JSON.stringify(out, null, 2) + '\n'); console.log(JSON.stringify(out)); break
}

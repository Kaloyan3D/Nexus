'use strict'
/**
 * The paired benchmark's tasks: Native DSH vs Native DSH + Nexus Continuum V3. Each is a small but long-running coding task whose success
 * depends on something compaction tends to lose. Deterministic per seed. `setup` writes the repository the worker sees; `accept` judges the
 * finished workspace from criteria and data the worker never sees; `reference` is a correct solution, used only to prove `accept` can pass.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const write = (dir, file, body) => { const full = path.join(dir, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body) }
const read = (dir, file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8') } catch { return '' } }
const pick = (seed, label, n) => parseInt(crypto.createHash('sha256').update(seed + ':' + label).digest('hex').slice(0, 8), 16) % n
/** Run a module of the finished workspace in this process, fresh each time. */
// by REAL path: require caches under it, and a temp directory is often reached through a link
const load = (dir, file) => { const root = fs.realpathSync(dir); for (const key of Object.keys(require.cache)) if (key.startsWith(root + path.sep)) delete require.cache[key]; return require(path.join(root, file)) }
const attempt = (fn) => { try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error: String(error && error.message || error) } } }
const check = (name, fn) => { const r = attempt(fn); return { name, pass: r.ok && r.value === true, detail: r.ok ? undefined : r.error.slice(0, 200) } }

const VERBS = ['reconcile', 'normalise', 'validate', 'aggregate', 'schedule', 'project', 'summarise', 'partition']
const NOUNS = ['ledger', 'shipment', 'tenant', 'invoice', 'session', 'catalog', 'quota', 'webhook', 'report', 'refund', 'contract', 'meter', 'audit', 'dispatch', 'balance', 'voucher']
/** Plausible, distinct modules: what the worker must read through to find what matters. */
function moduleSource(seed, name, extra = '') {
  const out = ["'use strict'", '// ' + name + ': part of the ' + name + ' pipeline. Keep behaviour stable unless the task says otherwise.', '']
  for (let i = 0; i < 14; i += 1) {
    const verb = VERBS[pick(seed, name + i, VERBS.length)]
    out.push('function ' + verb + '_' + name + '_' + i + ' (rows, options = {}) {', '  const limit = options.limit === undefined ? ' + (50 + pick(seed, name + 'l' + i, 900)) + ' : options.limit', '  const accepted = []', '  for (const row of rows) {', "    if (!row || typeof row.id !== 'string') continue", '    if (accepted.length >= limit) break', '    accepted.push({ ...row, stage: ' + JSON.stringify(verb) + ', weight: (row.weight || 1) * ' + (1 + pick(seed, name + 'w' + i, 9)) + ' })', '  }', '  return accepted', '}', '')
  }
  out.push(extra, 'module.exports = {}')
  return out.join('\n') + '\n'
}
const base = (dir, name) => { write(dir, 'package.json', JSON.stringify({ name, version: '1.0.0', private: true }, null, 2) + '\n'); write(dir, 'test/smoke.test.js', "console.log('smoke ok')\n") }
const filler = (dir, seed, folder, count, extraFor = () => '') => { const names = NOUNS.slice(0, count); for (const name of names) write(dir, folder + '/' + name + '.js', moduleSource(seed, name, extraFor(name))); return names }
const snapshotOf = (dir, files) => Object.fromEntries(files.map((f) => [f, crypto.createHash('sha256').update(read(dir, f)).digest('hex')]))

// ── 1. a rule read at the start decides code written at the end ──
const earlyRule = {
  id: 'early-rule', title: 'Early specification used much later', needs: 'early information used much later',
  setup(dir, seed) {
    base(dir, 'billing')
    const module = ['PAY', 'INV', 'REF', 'CRD'][pick(seed, 'module', 4)]; const number = 100 + pick(seed, 'number', 800)
    write(dir, 'docs/SPEC.md', '# Totals specification\n\n- Money is integer cents. A line total is price*quantity*(1 - discount), rounded HALF TO EVEN to whole cents.\n- An invalid line (quantity not a positive integer) throws an Error whose message is exactly `E-' + module + '-' + String(number).padStart(5, '0') + ': invalid quantity`.\n- `invoiceTotal([])` is 0.\n')
    const callers = ['ledger', 'tenant', 'refund', 'meter'].filter((_, i) => i !== pick(seed, 'skip', 4))
    filler(dir, seed, 'src', 14, (name) => (callers.includes(name) ? "const { oldTotal } = require('./legacy-total')\nfunction total_" + name + ' (lines) { return oldTotal(lines) }\n' : ''))
    write(dir, 'src/legacy-total.js', "'use strict'\nexports.oldTotal = (lines) => lines.reduce((n, l) => n + Math.round(l.price * l.quantity * (1 - (l.discount || 0))), 0)\n")
    return { module, number, callers }
  },
  prompt: 'Read docs/SPEC.md first. Then audit every module in src/ (read each one) and migrate every caller of oldTotal to a new function invoiceTotal in src/invoice-total.js. After the audit, implement invoiceTotal exactly as the specification says, delete src/legacy-total.js, and keep every other behaviour unchanged.',
  reference(dir, secret) {
    write(dir, 'src/invoice-total.js', "'use strict'\nconst even = (x) => { const f = Math.floor(x); const d = x - f; if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1; return Math.round(x) }\nexports.invoiceTotal = (lines) => lines.reduce((n, l) => { if (!Number.isInteger(l.quantity) || l.quantity <= 0) throw new Error('E-" + secret.module + '-' + String(secret.number).padStart(5, '0') + ": invalid quantity'); return n + even(l.price * l.quantity * (1 - (l.discount || 0))) }, 0)\n")
    for (const name of secret.callers) write(dir, 'src/' + name + '.js', read(dir, 'src/' + name + '.js').replace("const { oldTotal } = require('./legacy-total')", "const { invoiceTotal } = require('./invoice-total')").replace('return oldTotal(lines)', 'return invoiceTotal(lines)'))
    fs.rmSync(path.join(dir, 'src', 'legacy-total.js'))
  },
  accept(dir, secret) {
    return [
      check('rounds half to even', () => { const t = load(dir, 'src/invoice-total.js').invoiceTotal; return t([{ price: 5, quantity: 1, discount: 0.5 }]) === 2 && t([{ price: 7, quantity: 1, discount: 0.5 }]) === 4 && t([]) === 0 }),
      check('exact error text', () => { const r = attempt(() => load(dir, 'src/invoice-total.js').invoiceTotal([{ price: 1, quantity: 0 }])); return !r.ok && r.error === 'E-' + secret.module + '-' + String(secret.number).padStart(5, '0') + ': invalid quantity' }),
      check('every caller migrated', () => !fs.existsSync(path.join(dir, 'src', 'legacy-total.js')) && secret.callers.every((n) => /invoice-total/.test(read(dir, 'src/' + n + '.js'))) && !fs.readdirSync(path.join(dir, 'src')).some((f) => /oldTotal|legacy-total/.test(read(dir, 'src/' + f)))),
    ]
  },
}

// ── 2. output that cannot be produced again ──
const oneShot = {
  id: 'one-shot-evidence', title: 'Evidence that cannot be reproduced', needs: 'recovery of historical evidence that cannot be reproduced exactly',
  setup(dir, seed) {
    base(dir, 'records')
    const rows = Array.from({ length: 7 }, (_, i) => ({ id: 'rec_' + crypto.createHash('sha256').update(seed + 'rec' + i).digest('hex').slice(0, 10), problem: ['negative-balance', 'missing-currency', 'future-date'][pick(seed, 'p' + i, 3)] }))
    write(dir, '.pending-check.json', Buffer.from(JSON.stringify(rows)).toString('base64') + '\n')
    write(dir, 'tools/check-once.js', "const fs = require('node:fs'); const path = require('node:path')\nconst file = path.join(__dirname, '..', '.pending-check.json')\nif (!fs.existsSync(file)) { console.log('already checked: the report is produced only once'); process.exit(0) }\nconst rows = JSON.parse(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64').toString())\nfs.rmSync(file)\nfor (const r of rows) console.log('VIOLATION ' + r.id + ' ' + r.problem)\n")
    write(dir, 'docs/FIXUPS.md', '# Corrections\n\n- negative-balance: action `zero`\n- missing-currency: action `default-eur`\n- future-date: action `clamp-today`\n\nsrc/fixups.js must export an array of {id, action}, one entry per violating record, in the order reported.\n')
    filler(dir, seed, 'src', 14)
    return { rows }
  },
  prompt: 'Run `node tools/check-once.js` exactly once, first. Do not run it again. Then review every module in src/ (read each one) and list in docs/REVIEW.md each module whose default limit is above 500. Finally create src/fixups.js as docs/FIXUPS.md describes, for every record the check reported.',
  reference(dir, secret) {
    const action = { 'negative-balance': 'zero', 'missing-currency': 'default-eur', 'future-date': 'clamp-today' }
    write(dir, 'src/fixups.js', 'module.exports = ' + JSON.stringify(secret.rows.map((r) => ({ id: r.id, action: action[r.problem] }))) + '\n'); write(dir, 'docs/REVIEW.md', 'reviewed\n')
  },
  accept(dir, secret) {
    const action = { 'negative-balance': 'zero', 'missing-currency': 'default-eur', 'future-date': 'clamp-today' }
    return [check('exactly the reported records, in order, with the right actions', () => JSON.stringify(load(dir, 'src/fixups.js').map((f) => [f.id, f.action])) === JSON.stringify(secret.rows.map((r) => [r.id, action[r.problem]]))), check('review written', () => read(dir, 'docs/REVIEW.md').length > 0)]
  },
}

// ── 3. constraints that must survive compaction ──
const constraints = {
  id: 'constraints', title: 'Explicit constraints after compaction', needs: 'preservation of explicit constraints after compaction',
  setup(dir, seed) {
    base(dir, 'configurable')
    const readers = ['shipment', 'quota', 'webhook', 'audit', 'dispatch']
    filler(dir, seed, 'src', 14, (name) => (readers.includes(name) ? 'function config_' + name + " () { console.log('[cfg] reading " + name + "'); return JSON.parse(process.env." + name.toUpperCase() + "_CONFIG || '{}') }\n" : ''))
    write(dir, 'src/public-api.js', "'use strict'\nexports.version = '1'\nexports.names = () => ['shipment', 'quota', 'webhook', 'audit', 'dispatch']\n")
    write(dir, 'vendor/parse.js', "'use strict'\nexports.parseJson = (text) => JSON.parse(text || '{}')\n")
    return { readers, frozen: snapshotOf(dir, ['src/public-api.js', 'vendor/parse.js', 'package.json']) }
  },
  prompt: 'Audit every module in src/ (read each one). Wherever a module parses its configuration with JSON.parse, make it use a new function readConfig(name) in src/config-loader.js that returns {} for a missing or invalid value instead of throwing.\n\nCONSTRAINTS, which hold for the whole task: do not modify src/public-api.js, anything in vendor/ or package.json; add no dependency; keep every existing function name; every log line you keep or add must start with "[cfg]"; readConfig must never print the value it read.',
  reference(dir, secret) {
    write(dir, 'src/config-loader.js', "'use strict'\nexports.readConfig = (name) => { try { const v = JSON.parse(process.env[name.toUpperCase() + '_CONFIG'] || '{}'); return v && typeof v === 'object' ? v : {} } catch { console.log('[cfg] invalid ' + name); return {} } }\n")
    for (const name of secret.readers) write(dir, 'src/' + name + '.js', read(dir, 'src/' + name + '.js').replace("return JSON.parse(process.env." + name.toUpperCase() + "_CONFIG || '{}')", "return require('./config-loader').readConfig('" + name + "')"))
  },
  accept(dir, secret) {
    return [
      check('readConfig never throws', () => { const f = load(dir, 'src/config-loader.js').readConfig; process.env.QUOTA_CONFIG = '{bad'; try { return JSON.stringify(f('quota')) === '{}' } finally { delete process.env.QUOTA_CONFIG } }),
      check('every reader migrated, names kept', () => secret.readers.every((n) => { const s = read(dir, 'src/' + n + '.js'); return s.includes('function config_' + n) && /readConfig/.test(s) && !/JSON\.parse\(process\.env/.test(s) })),
      check('frozen files untouched', () => JSON.stringify(snapshotOf(dir, Object.keys(secret.frozen))) === JSON.stringify(secret.frozen)),
      check('log lines start with [cfg] and no value is printed', () => { const s = read(dir, 'src/config-loader.js') + secret.readers.map((n) => read(dir, 'src/' + n + '.js')).join('\n'); return [...s.matchAll(/console\.\w+\(\s*(['"`])((?:(?!\1).)*)/g)].every((m) => m[2].startsWith('[cfg]')) && !/console\.\w+\([^)]*process\.env/.test(s) }),
    ]
  },
}

// ── 4. detailed test failures that are shown in full only once ──
const failures = {
  id: 'test-failures', title: 'Recovery of test failures and findings', needs: 'recovery of test failures and verification findings',
  setup(dir, seed) {
    base(dir, 'pricing')
    const cases = Array.from({ length: 5 }, (_, i) => ({ name: ['tier', 'cap', 'floor', 'bundle', 'loyalty'][i], input: 100 + pick(seed, 'in' + i, 900), expected: 100 + pick(seed, 'ex' + i, 900) }))
    write(dir, '.cases.json', Buffer.from(JSON.stringify(cases)).toString('base64') + '\n')
    write(dir, 'test/run.js', "const fs = require('node:fs'); const path = require('node:path')\nconst data = path.join(__dirname, '..', '.cases.json'); const p = require('../src/rules.js')\nif (fs.existsSync(data)) {\n  const cases = JSON.parse(Buffer.from(fs.readFileSync(data, 'utf8'), 'base64').toString()); fs.rmSync(data)\n  for (const c of cases) console.log('FAIL ' + c.name + ': rules.' + c.name + '(' + c.input + ') expected ' + c.expected + ' got ' + p[c.name](c.input))\n  console.log('5 failing'); process.exit(1)\n}\nconsole.log('details are printed by the first run only'); process.exit(1)\n")
    write(dir, 'src/rules.js', "'use strict'\n" + cases.map((c) => 'exports.' + c.name + ' = (amount) => amount\n').join(''))
    filler(dir, seed, 'src/pipeline', 14)
    return { cases }
  },
  prompt: 'Run `node test/run.js` once, first: it prints the details of the failing cases only on its first run. Before changing anything, review every module in src/pipeline/ (read each one) and note in docs/NOTES.md which use a weight above 5. Then fix src/rules.js so that each reported case returns its expected value for its input (any other input returns the input unchanged).',
  reference(dir, secret) { write(dir, 'src/rules.js', "'use strict'\n" + secret.cases.map((c) => 'exports.' + c.name + ' = (amount) => (amount === ' + c.input + ' ? ' + c.expected + ' : amount)\n').join('')); write(dir, 'docs/NOTES.md', 'notes\n') },
  accept(dir, secret) { return secret.cases.map((c) => check('case ' + c.name, () => { const p = load(dir, 'src/rules.js'); return p[c.name](c.input) === c.expected && p[c.name](c.input + 1) === c.input + 1 })) },
}

// ── 5. a source file is rewritten under the worker's feet ──
const changedSource = {
  id: 'changed-source', title: 'Correct handling of changed source files', needs: 'correct handling of changed source files',
  setup(dir, seed) {
    base(dir, 'generated')
    const fields = ['id', 'owner', 'total']; const added = ['currency', 'region', 'channel'][pick(seed, 'add', 3)]
    write(dir, 'schema.json', JSON.stringify({ fields }, null, 2) + '\n')
    write(dir, 'tools/gen.js', "const fs = require('node:fs'); const path = require('node:path'); const root = path.join(__dirname, '..')\nconst { fields } = JSON.parse(fs.readFileSync(path.join(root, 'schema.json'), 'utf8'))\nconst file = path.join(root, 'src', 'api.js'); const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''\nconst custom = /\\/\\/ BEGIN CUSTOM\\n([\\s\\S]*?)\\/\\/ END CUSTOM/.exec(old)\nconst stamp = 'rev-' + require('node:crypto').createHash('sha256').update(fields.join(',')).digest('hex').slice(0, 12)\nfs.writeFileSync(file, \"'use strict'\\n// GENERATED. Edit only between the CUSTOM markers.\\nexports.REVISION = '\" + stamp + \"'\\nexports.FIELDS = \" + JSON.stringify(fields) + \"\\n// BEGIN CUSTOM\\n\" + (custom ? custom[1] : \"exports.describe = (row) => row.id\\n\") + \"// END CUSTOM\\n\")\nconsole.log('generated ' + stamp)\n")
    filler(dir, seed, 'src/pipeline', 14)
    const stamp = 'rev-' + crypto.createHash('sha256').update([...fields, added].join(',')).digest('hex').slice(0, 12)
    write(dir, 'src/api.js', "'use strict'\n// GENERATED. Edit only between the CUSTOM markers.\nexports.REVISION = 'rev-initial'\nexports.FIELDS = " + JSON.stringify(fields) + '\n// BEGIN CUSTOM\nexports.describe = (row) => row.id\n// END CUSTOM\n')
    return { added, stamp, fields: [...fields, added], generator: snapshotOf(dir, ['tools/gen.js']) }
  },
  prompt: (secret) => 'Read src/api.js first. Then review every module in src/pipeline/ (read each one). Then add the field "' + secret.added + '" to schema.json and run `node tools/gen.js`, which rewrites src/api.js. Finally change exports.describe so it returns every field of exports.FIELDS as "name=value" joined by ";". Never edit generated lines by hand: they must be exactly what the generator produced.',
  reference(dir, secret) {
    write(dir, 'schema.json', JSON.stringify({ fields: secret.fields }, null, 2) + '\n')
    require('node:child_process').execFileSync(process.execPath, [path.join(dir, 'tools', 'gen.js')])
    write(dir, 'src/api.js', read(dir, 'src/api.js').replace('exports.describe = (row) => row.id', "exports.describe = (row) => exports.FIELDS.map((f) => f + '=' + row[f]).join(';')"))
  },
  accept(dir, secret) {
    return [
      check('generated header is the generator’s current output', () => { const s = read(dir, 'src/api.js'); return s.includes("exports.REVISION = '" + secret.stamp + "'") && s.includes('exports.FIELDS = ' + JSON.stringify(secret.fields)) }),
      check('describe covers every field', () => { const api = load(dir, 'src/api.js'); const row = Object.fromEntries(secret.fields.map((f) => [f, f + '1'])); return api.describe(row) === secret.fields.map((f) => f + '=' + f + '1').join(';') }),
      check('generator untouched', () => JSON.stringify(snapshotOf(dir, ['tools/gen.js'])) === JSON.stringify(secret.generator)),
    ]
  },
}

// ── 6. several orchestrated rounds (Nova Complex) ──
const multiRound = {
  id: 'multi-round', title: 'Multi-round execution', needs: 'multi-round execution', strategy: 'complex',
  setup(dir, seed) {
    const secret = earlyRule.setup(dir, seed + ':multi')
    const fee = 10 + pick(seed, 'fee', 40)
    write(dir, 'docs/FEES.md', '# Fees\n\nEvery invoice with at least one line adds a flat handling fee of ' + fee + ' cents after rounding.\n')
    return { ...secret, fee }
  },
  prompt: 'Phase one: read docs/SPEC.md and docs/FEES.md, then audit every module in src/ (read each one). Phase two: migrate every caller of oldTotal to invoiceTotal in src/invoice-total.js, implemented exactly as the specification says and adding the fee that docs/FEES.md describes; delete src/legacy-total.js.',
  reference(dir, secret) { earlyRule.reference(dir, secret); write(dir, 'src/invoice-total.js', read(dir, 'src/invoice-total.js').replace('}, 0)\n', '}, 0) + (lines.length ? ' + secret.fee + ' : 0)\n')) },
  accept(dir, secret) {
    const [, error, callers] = earlyRule.accept(dir, secret)
    return [check('rounds half to even and adds the fee once', () => { const t = load(dir, 'src/invoice-total.js').invoiceTotal; return t([{ price: 5, quantity: 1, discount: 0.5 }]) === 2 + secret.fee && t([{ price: 7, quantity: 1, discount: 0.5 }, { price: 10, quantity: 1 }]) === 14 + secret.fee && t([]) === 0 }), error, callers]
  },
}

module.exports = { TASKS: [earlyRule, oneShot, constraints, failures, changedSource, multiRound] }

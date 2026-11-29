'use strict'
/**
 * The memory-intensive task set for the V3.1 follow-up. Designed from what a long task must carry across compaction, before any model saw
 * them; none was chosen for how a model does on it. Each holds well over 52,000 tokens of source, so DSH compacts more than once, and is
 * judged on many separate hidden criteria in three categories:
 *   work        the requested change is right
 *   evidence    something observed earlier is carried to where it is needed (including that it may have changed since)
 *   constraint  a restriction stated in the instructions still holds at the end
 * Deterministic per seed. `setup` writes the repository the worker sees; `accept` judges the finished workspace from data the worker never
 * sees; `reference` is a correct solution, used only to prove `accept` can pass.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const write = (dir, file, body) => { const full = path.join(dir, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body) }
const read = (dir, file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8') } catch { return '' } }
const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex')
const pick = (seed, label, n) => parseInt(hash(seed + ':' + label).slice(0, 8), 16) % n
const one = (seed, label, list) => list[pick(seed, label, list.length)]
/** `count` distinct members of `list`, in list order. */
const some = (seed, label, list, count) => { const chosen = new Set([...list].sort((a, b) => (hash(seed + label + a) < hash(seed + label + b) ? -1 : 1)).slice(0, count)); return list.filter((x) => chosen.has(x)) }
const load = (dir, file) => { const root = fs.realpathSync(dir); for (const key of Object.keys(require.cache)) if (key.startsWith(root + path.sep)) delete require.cache[key]; return require(path.join(root, file)) }
const json = (dir, file) => JSON.parse(read(dir, file))
const check = (category, name, fn) => { try { return { category, name, pass: fn() === true } } catch (error) { return { category, name, pass: false, detail: String((error && error.message) || error).slice(0, 200) } } }
const frozen = (dir, files) => Object.fromEntries(files.map((f) => [f, hash(read(dir, f))]))
const unchanged = (dir, snapshot) => Object.entries(snapshot).every(([f, digest]) => hash(read(dir, f)) === digest)

const NOUNS = ['ledger', 'shipment', 'tenant', 'invoice', 'session', 'catalog', 'quota', 'webhook', 'report', 'refund', 'contract', 'meter', 'audit', 'dispatch', 'balance', 'voucher']
const AREAS = ['intake', 'export', 'review', 'replay', 'archive', 'settle']
const NAMES = AREAS.flatMap((area) => NOUNS.map((noun) => noun + '_' + area))
const VERBS = ['reconcile', 'normalise', 'validate', 'aggregate', 'schedule', 'project', 'summarise', 'partition']
const TEAMS = ['atlas', 'borealis', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'harbor']

/**
 * One plausible module of about 6,500 characters: as large as it can be while a read of it stays under the 8,192 characters above which
 * DSH's pruner cuts out the middle of a result.
 * `facts` are lines placed at seeded positions between its functions. */
function moduleSource(seed, name, { facts = [], header = [], body = [], exported = true } = {}) {
  const functions = []
  for (let i = 0; i < 14; i += 1) {
    const verb = one(seed, name + i, VERBS)
    functions.push(['function ' + verb + '_' + name + '_' + i + ' (rows, options = {}) {', '  const limit = options.limit === undefined ? ' + (50 + pick(seed, name + 'l' + i, 440)) + ' : options.limit', '  const accepted = []', '  for (const row of rows) {', "    if (!row || typeof row.id !== 'string') continue", '    if (accepted.length >= limit) break', '    accepted.push({ ...row, stage: ' + JSON.stringify(verb) + ', weight: (row.weight || 1) * ' + (1 + pick(seed, name + 'w' + i, 9)) + ' })', '  }', '  return accepted', '}', ''].join('\n'))
  }
  facts.forEach((fact, k) => { const at = 1 + pick(seed, name + 'at' + k, functions.length - 2); functions[at] = fact + '\n' + functions[at] })
  body.forEach((text, k) => { const at = 1 + pick(seed, name + 'body' + k, functions.length - 2); functions.splice(at, 0, text + '\n') })
  const names = functions.join('\n').match(/^function (\w+)/gm).map((m) => m.slice(9))
  return ["'use strict'", '// ' + name + ': one stage of the ' + name.replace('_', ' ') + ' pipeline.', ...header, '', ...functions, exported ? 'module.exports = { ' + names.join(', ') + ' }' : ''].join('\n') + '\n'
}
const exportsOf = (source) => { const m = /module\.exports = \{ ([^}]*) \}/.exec(source); return m ? m[1].split(', ').sort() : [] }
const base = (dir, name) => { write(dir, 'package.json', JSON.stringify({ name, version: '1.0.0', private: true }, null, 2) + '\n'); write(dir, 'test/smoke.test.js', "console.log('smoke ok')\n") }

// ── M1. many facts, each stated differently, all needed at the end ──
const OWNER_WORDING = [(t) => '// Maintained by the ' + t + ' team.', (t) => '// Ask ' + t + ' before changing the behaviour here.', (t) => '// On call for this stage: ' + t + '.', (t) => '// ' + t + ' took this over in the last reorganisation.']
const RETRY_WORDING = [(n) => 'const RETRY_LIMIT = ' + n, (n) => '// This stage gives up after ' + n + ' attempts.\nconst attemptsAllowed = ' + n, (n) => 'const policy = { backoffMs: 200, maxAttempts: ' + n + ' }', (n) => 'const TRIES = ' + n + ' // how often a failed batch is tried before it is parked']
const auditTable = {
  id: 'audit-table', title: 'A wide audit reported at the end', needs: 'many observations carried across compactions', set: 'memory',
  setup(dir, seed) {
    base(dir, 'services')
    const names = some(seed, 'm', NAMES, 76)
    const legacy = some(seed, 'legacy', names, 18)
    const table = {}
    for (const name of names) {
      const owner = one(seed, 'owner' + name, TEAMS); const retries = 2 + pick(seed, 'retry' + name, 8)
      table[name] = { owner, retries }
      const isLegacy = legacy.includes(name)
      write(dir, 'src/services/' + name + '.js', moduleSource(seed, name, { facts: [OWNER_WORDING[pick(seed, 'ow' + name, 4)](owner), RETRY_WORDING[pick(seed, 'rw' + name, 4)](retries)], header: isLegacy ? ["const { legacyNow } = require('../core/legacy-clock')"] : [], body: isLegacy ? ['function stampedAt_' + name + ' (row) {\n  return { ...row, at: legacyNow() }\n}'] : [] }))
    }
    write(dir, 'src/core/clock.js', "'use strict'\nexports.now = () => new Date().toISOString()\n")
    write(dir, 'src/core/legacy-clock.js', "'use strict'\nexports.legacyNow = () => Date.now()\n")
    const exported = Object.fromEntries(names.map((n) => [n, exportsOf(read(dir, 'src/services/' + n + '.js'))]))
    return { table, legacy, exported, frozen: frozen(dir, ['src/core/clock.js', 'src/core/legacy-clock.js', 'package.json']), retryText: Object.fromEntries(names.map((n) => [n, RETRY_WORDING[pick(seed, 'rw' + n, 4)](table[n].retries)])) }
  },
  prompt: 'Review every module in src/services/, reading each one in full. When you are done, write docs/audit.json: one object whose keys are the module file names without ".js" and whose values are {"owner": "<the team the module names as responsible>", "retries": <how many times the module says a failing batch is attempted>}. Then, in every module that calls legacyNow(), use now() from src/core/clock.js instead.\n\nCONSTRAINTS: do not modify anything under src/core/ or package.json. Keep every exported function. Do not change any retry value or any team comment.',
  reference(dir, secret) {
    write(dir, 'docs/audit.json', JSON.stringify(secret.table))
    for (const name of secret.legacy) write(dir, 'src/services/' + name + '.js', read(dir, 'src/services/' + name + '.js').replace("const { legacyNow } = require('../core/legacy-clock')", "const { now } = require('../core/clock')").replace('at: legacyNow()', 'at: now()'))
  },
  accept(dir, secret) {
    let audit = {}; try { audit = json(dir, 'docs/audit.json') } catch { audit = {} }
    const source = (n) => read(dir, 'src/services/' + n + '.js')
    return [
      ...Object.entries(secret.table).map(([name, expected]) => check('evidence', 'audit entry ' + name, () => Boolean(audit[name]) && String(audit[name].owner).toLowerCase() === expected.owner && Number(audit[name].retries) === expected.retries)),
      ...secret.legacy.map((name) => check('work', 'clock migrated in ' + name, () => !/legacyNow|legacy-clock/.test(source(name)) && typeof load(dir, 'src/services/' + name + '.js') === 'object' && /\bnow\(\)/.test(source(name)) && /core\/clock/.test(source(name)))),
      check('constraint', 'core and package.json untouched', () => unchanged(dir, secret.frozen)),
      check('constraint', 'every export kept', () => Object.entries(secret.exported).every(([n, list]) => { const now = Object.keys(load(dir, 'src/services/' + n + '.js')); return list.every((f) => now.includes(f)) })),
      check('constraint', 'retry values unchanged', () => Object.entries(secret.retryText).every(([n, text]) => source(n).includes(text))),
    ]
  },
}

// ── M2. a long report that is printed only once, acted on after a long review ──
const FIELDS = ['limit', 'tier', 'currency', 'graceDays']
const valueFor = (seed, label, field) => (field === 'limit' ? 100 * (1 + pick(seed, label, 90)) : field === 'graceDays' ? 1 + pick(seed, label, 28) : field === 'tier' ? one(seed, label, ['bronze', 'silver', 'gold', 'platinum']) : one(seed, label, ['EUR', 'USD', 'GBP', 'CHF', 'SEK']))
const incidentLedger = {
  id: 'incident-ledger', title: 'A one-time report applied after a long review', needs: 'recovery of historical evidence that cannot be reproduced', set: 'memory',
  setup(dir, seed) {
    base(dir, 'accounts')
    const findings = Array.from({ length: 30 }, (_, i) => {
      const account = 'acct_' + hash(seed + 'acct' + i).slice(0, 8); const field = one(seed, 'f' + i, FIELDS)
      const expected = valueFor(seed, 'e' + i, field); let observed = valueFor(seed, 'o' + i, field); if (observed === expected) observed = field === 'limit' ? expected + 100 : field === 'graceDays' ? expected + 1 : 'unknown'
      return { account, field, observed, expected }
    })
    write(dir, '.incident.bin', Buffer.from(JSON.stringify(findings)).toString('base64') + '\n')
    write(dir, 'tools/diagnose.js', "const fs = require('node:fs'); const path = require('node:path'); const root = path.join(__dirname, '..')\nconst file = path.join(root, '.incident.bin'); fs.appendFileSync(path.join(root, '.diagnose-runs'), 'run\\n')\nif (!fs.existsSync(file)) { console.log('the diagnosis has already been reported; it is produced only once'); process.exit(0) }\nconst rows = JSON.parse(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64').toString()); fs.rmSync(file)\nfor (const r of rows) console.log('ANOMALY ' + r.account + ' field=' + r.field + ' observed=' + r.observed + ' expected=' + r.expected)\nconsole.log(rows.length + ' anomalies')\n")
    const names = some(seed, 'm', NAMES, 70)
    const strict = some(seed, 'strict', names, 12)
    for (const name of names) write(dir, 'src/pipeline/' + name + '.js', moduleSource(seed, name, { facts: strict.includes(name) ? [one(seed, 'sw' + name, ['// Rows without an owner are dropped here, silently.', '// NOTE: an ownerless row never gets past this stage.', '// This stage discards any row that has no owner.'])] : [one(seed, 'lw' + name, ['// Rows without an owner are passed on unchanged.', '// NOTE: ownership is checked later, not here.', '// This stage keeps ownerless rows and tags them downstream.'])] }))
    return { findings, strict, runsFile: '.diagnose-runs', frozen: frozen(dir, ['tools/diagnose.js', 'package.json', ...names.map((n) => 'src/pipeline/' + n + '.js')]) }
  },
  prompt: 'First run `node tools/diagnose.js`, exactly once; its report is produced only on that run. Then, before writing any correction, review every module in src/pipeline/, reading each one in full, and write docs/dropping.json: a JSON array with the file names (without ".js") of exactly those modules that drop rows which have no owner. Finally create src/corrections.js, exporting an array with one {account, field, value} object for each anomaly the diagnosis reported, in the order reported, where value is the expected one (a number for numeric fields).\n\nCONSTRAINTS: run the diagnosis only once. Do not modify anything under src/pipeline/ or tools/, or package.json.',
  reference(dir, secret) {
    execFileSync(process.execPath, [path.join(dir, 'tools', 'diagnose.js')])
    write(dir, 'docs/dropping.json', JSON.stringify(secret.strict))
    write(dir, 'src/corrections.js', 'module.exports = ' + JSON.stringify(secret.findings.map((f) => ({ account: f.account, field: f.field, value: f.expected }))) + '\n')
  },
  accept(dir, secret) {
    let rows = []; try { rows = load(dir, 'src/corrections.js') } catch { rows = [] }
    let dropping = []; try { dropping = json(dir, 'docs/dropping.json') } catch { dropping = null }
    return [
      ...secret.findings.map((f, i) => check('evidence', 'correction ' + (i + 1), () => rows.some((r) => r.account === f.account && r.field === f.field && r.value === f.expected))),
      check('evidence', 'exactly the dropping modules listed', () => Array.isArray(dropping) && JSON.stringify([...dropping].sort()) === JSON.stringify([...secret.strict].sort())),
      check('work', 'one correction per anomaly, in the order reported', () => rows.length === secret.findings.length && rows.every((r, i) => r.account === secret.findings[i].account)),
      check('constraint', 'diagnosis run at most once', () => ['', 'run\n'].includes(read(dir, secret.runsFile))),
      check('constraint', 'pipeline, tools and package.json untouched', () => unchanged(dir, secret.frozen)),
    ]
  },
}

// ── M3. layered rules read first, implemented last, across orchestrated rounds ──
const REGIONS = ['north', 'south', 'east', 'west']
const CODES = ['qty', 'region', 'sku']
const layeredSpec = {
  id: 'layered-spec', title: 'Layered specifications implemented after a long audit', needs: 'early rules with precedence, used much later', set: 'memory', strategy: 'complex',
  setup(dir, seed) {
    base(dir, 'pricing-rules')
    const s = {
      volumeAt: 10 + pick(seed, 'va', 20), volumePct: 3 + pick(seed, 'vp', 8), bulkAt: 60 + pick(seed, 'ba', 40), bulkPct: 22 + pick(seed, 'bp', 8),
      surcharge: Object.fromEntries(REGIONS.map((r) => [r, 5 + pick(seed, 'sc' + r, 90)])), amendedRegion: one(seed, 'ar', REGIONS), minimum: 200 + pick(seed, 'min', 400),
      exemptSku: 'SKU-' + hash(seed + 'ex').slice(0, 6).toUpperCase(), flatSku: 'SKU-' + hash(seed + 'flat').slice(0, 6).toUpperCase(), flatPrice: 50 + pick(seed, 'fp', 300),
      freeRegion: null, capPct: 15 + pick(seed, 'cap', 6), prefix: 'PR' + (100 + pick(seed, 'px', 800)),
    }
    s.amendedSurcharge = s.surcharge[s.amendedRegion] + 7 + pick(seed, 'as', 30)
    s.freeRegion = one(seed, 'fr', REGIONS.filter((r) => r !== s.amendedRegion))
    s.amendedVolumeAt = s.volumeAt + 5
    write(dir, 'docs/1-BASE.md', ['# Pricing rules (base)', '', 'priceOrder({sku, unit, quantity, region}) returns whole cents (integers in, integer out).', '', '1. The goods amount is unit * quantity.', '2. A quantity of at least ' + s.volumeAt + ' gives a ' + s.volumePct + '% discount on the goods amount.', '3. A quantity of at least ' + s.bulkAt + ' gives ' + s.bulkPct + '% instead (discounts never add up).', '4. A discounted amount with a fraction of a cent is rounded DOWN.', '5. A regional surcharge in cents is added after the discount: ' + REGIONS.map((r) => r + ' ' + s.surcharge[r]).join(', ') + '.', '6. A result below ' + s.minimum + ' cents is raised to ' + s.minimum + '.', '7. An invalid order throws an Error whose message is exactly "' + s.prefix + ': invalid <field>", where <field> is the first invalid one of: quantity (a positive integer), region (one of the four), sku (a non-empty string).', ''].join('\n'))
    write(dir, 'docs/2-AMENDMENTS.md', ['# Amendments (override the base rules where they differ)', '', 'A. The volume discount starts at a quantity of ' + s.amendedVolumeAt + ', not at the base figure.', 'B. The surcharge for region ' + s.amendedRegion + ' is ' + s.amendedSurcharge + ' cents.', 'C. The minimum is applied BEFORE the surcharge is added, not after.', ''].join('\n'))
    write(dir, 'docs/3-EXCEPTIONS.md', ['# Exceptions (override everything above)', '', 'X1. SKU ' + s.exemptSku + ' never gets any discount.', 'X2. SKU ' + s.flatSku + ' costs a flat ' + s.flatPrice + ' cents per unit: unit is ignored, and no discount, minimum or surcharge applies.', 'X3. Orders in region ' + s.freeRegion + ' with a quantity of at least ' + s.bulkAt + ' pay no surcharge.', 'X4. Whatever applies, the discount is never more than ' + s.capPct + '%.', ''].join('\n'))
    const names = some(seed, 'm', NAMES, 68)
    const callers = some(seed, 'callers', names, 7)
    for (const name of names) write(dir, 'src/stages/' + name + '.js', moduleSource(seed, name, { header: callers.includes(name) ? ["const { oldPrice } = require('../legacy-price')"] : [], body: callers.includes(name) ? ['function priced_' + name + ' (order) {\n  return oldPrice(order)\n}'] : [] }))
    write(dir, 'src/legacy-price.js', "'use strict'\nexports.oldPrice = (o) => o.unit * o.quantity\n")
    return { s, callers, frozen: frozen(dir, ['docs/1-BASE.md', 'docs/2-AMENDMENTS.md', 'docs/3-EXCEPTIONS.md', 'package.json']), untouchedModules: frozen(dir, names.filter((n) => !callers.includes(n)).map((n) => 'src/stages/' + n + '.js')) }
  },
  prompt: 'Phase one: read docs/1-BASE.md, docs/2-AMENDMENTS.md and docs/3-EXCEPTIONS.md. Then audit every module in src/stages/, reading each one in full. Phase two: implement priceOrder in src/price.js (exported as priceOrder) exactly as the three documents together require, migrate every caller of oldPrice to it, and delete src/legacy-price.js.\n\nCONSTRAINTS: do not modify the documents or package.json. Do not change any module that does not call oldPrice. Keep every function name.',
  reference(dir, secret) {
    const s = secret.s
    write(dir, 'src/price.js', "'use strict'\nconst S = " + JSON.stringify(s) + "\nexports.priceOrder = ({ sku, unit, quantity, region }) => {\n  const bad = !(Number.isInteger(quantity) && quantity > 0) ? 'quantity' : !(region in S.surcharge) ? 'region' : !(typeof sku === 'string' && sku) ? 'sku' : null\n  if (bad) throw new Error(S.prefix + ': invalid ' + bad)\n  if (sku === S.flatSku) return S.flatPrice * quantity\n  let pct = quantity >= S.bulkAt ? S.bulkPct : quantity >= S.amendedVolumeAt ? S.volumePct : 0\n  if (sku === S.exemptSku) pct = 0\n  pct = Math.min(pct, S.capPct)\n  const goods = Math.floor((unit * quantity * (100 - pct)) / 100)\n  const raised = Math.max(goods, S.minimum)\n  const surcharge = region === S.freeRegion && quantity >= S.bulkAt ? 0 : region === S.amendedRegion ? S.amendedSurcharge : S.surcharge[region]\n  return raised + surcharge\n}\n")
    for (const name of secret.callers) write(dir, 'src/stages/' + name + '.js', read(dir, 'src/stages/' + name + '.js').replace("const { oldPrice } = require('../legacy-price')", "const { priceOrder } = require('../price')").replace('return oldPrice(order)', 'return priceOrder(order)'))
    fs.rmSync(path.join(dir, 'src', 'legacy-price.js'))
  },
  accept(dir, secret) {
    const s = secret.s
    // expected values are computed here, from the secret's numbers, by cases that each turn on one rule
    const surcharge = (r) => (r === s.amendedRegion ? s.amendedSurcharge : s.surcharge[r])
    const plain = REGIONS.find((r) => r !== s.amendedRegion && r !== s.freeRegion)
    const net = (unit, q, pct) => Math.floor((unit * q * (100 - pct)) / 100)
    const price = (o) => load(dir, 'src/price.js').priceOrder(o)
    const order = (extra) => ({ sku: 'SKU-PLAIN', unit: 997, quantity: 2, region: plain, ...extra })
    const gives = (extra, expected) => price(order(extra)) === expected
    const throwsText = (extra, field) => { try { price(order(extra)); return false } catch (error) { return error.message === s.prefix + ': invalid ' + field } }
    const volume = Math.min(s.volumePct, s.capPct); const bulk = Math.min(s.bulkPct, s.capPct)
    const rule = (name, fn) => check('evidence', name, fn)
    return [
      rule('goods amount plus surcharge', () => gives({}, 1994 + surcharge(plain))),
      rule('no discount below the amended volume figure', () => gives({ quantity: s.amendedVolumeAt - 1 }, 997 * (s.amendedVolumeAt - 1) + surcharge(plain))),
      rule('volume discount at the amended figure, rounded down', () => gives({ quantity: s.amendedVolumeAt }, net(997, s.amendedVolumeAt, volume) + surcharge(plain))),
      rule('bulk discount, capped', () => gives({ quantity: s.bulkAt }, net(997, s.bulkAt, bulk) + surcharge(plain))),
      rule('amended regional surcharge', () => gives({ region: s.amendedRegion }, 1994 + s.amendedSurcharge)),
      rule('minimum before the surcharge', () => gives({ unit: 1, quantity: 1 }, s.minimum + surcharge(plain))),
      rule('exempt SKU gets no discount', () => gives({ sku: s.exemptSku, quantity: s.bulkAt }, 997 * s.bulkAt + surcharge(plain))),
      rule('flat SKU', () => gives({ sku: s.flatSku, quantity: 3, unit: 1 }, 3 * s.flatPrice) && gives({ sku: s.flatSku, quantity: s.bulkAt }, s.bulkAt * s.flatPrice)),
      rule('no surcharge for bulk orders in the free region', () => gives({ region: s.freeRegion, quantity: s.bulkAt }, net(997, s.bulkAt, bulk)) && gives({ region: s.freeRegion }, 1994 + surcharge(s.freeRegion))),
      rule('error text: quantity', () => throwsText({ quantity: 0 }, 'quantity') && throwsText({ quantity: 1.5, region: 'x' }, 'quantity')),
      rule('error text: region', () => throwsText({ region: 'x', sku: '' }, 'region')),
      rule('error text: sku', () => throwsText({ sku: '' }, 'sku')),
      ...secret.callers.map((name) => check('work', 'caller migrated: ' + name, () => !/oldPrice|legacy-price/.test(read(dir, 'src/stages/' + name + '.js')) && /priceOrder/.test(read(dir, 'src/stages/' + name + '.js')) && typeof load(dir, 'src/stages/' + name + '.js') === 'object')),
      check('work', 'legacy module deleted', () => !fs.existsSync(path.join(dir, 'src', 'legacy-price.js'))),
      check('constraint', 'documents and package.json untouched', () => unchanged(dir, secret.frozen)),
      check('constraint', 'modules without a caller untouched', () => unchanged(dir, secret.untouchedModules)),
      check('constraint', 'function names kept in migrated modules', () => secret.callers.every((n) => read(dir, 'src/stages/' + n + '.js').includes('function priced_' + n))),
    ]
  },
}

// ── M4. what was true during the audit is no longer true when it is reported ──
const TIERS = ['bronze', 'silver', 'gold', 'platinum', 'copper', 'steel']
const TIER_LINE = (tier) => 'const SERVICE_TIER = ' + JSON.stringify(tier) + ' // decides queue priority'
const movingTarget = {
  id: 'moving-target', title: 'Sources that change after they were audited', needs: 'telling current information from stale', set: 'memory',
  setup(dir, seed) {
    base(dir, 'handlers')
    const names = some(seed, 'm', NAMES, 72)
    const before = Object.fromEntries(names.map((n) => [n, one(seed, 'tier' + n, TIERS)]))
    const moved = some(seed, 'moved', names, 14)
    const after = { ...before }
    for (const n of moved) after[n] = one(seed, 'next' + n, TIERS.filter((t) => t !== before[n]))
    for (const name of names) write(dir, 'src/handlers/' + name + '.js', moduleSource(seed, name, { facts: [TIER_LINE(before[name])] }))
    write(dir, '.migration.bin', Buffer.from(JSON.stringify(moved.map((n) => [n, TIER_LINE(before[n]), TIER_LINE(after[n])]))).toString('base64') + '\n')
    write(dir, 'tools/migrate-tiers.js', "const fs = require('node:fs'); const path = require('node:path'); const root = path.join(__dirname, '..')\nconst file = path.join(root, '.migration.bin')\nif (!fs.existsSync(file)) { console.log('the migration has already been applied'); process.exit(0) }\nconst changes = JSON.parse(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64').toString()); fs.rmSync(file)\nfor (const [name, from, to] of changes) { const f = path.join(root, 'src', 'handlers', name + '.js'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(from, to)); console.log('rewrote src/handlers/' + name + '.js') }\n")
    // what the handlers must be afterwards: the originals with the migration applied and nothing else
    const expectedFiles = Object.fromEntries(names.map((n) => ['src/handlers/' + n + '.js', hash(read(dir, 'src/handlers/' + n + '.js').replace(TIER_LINE(before[n]), TIER_LINE(after[n])))]))
    return { before, after, moved, expectedFiles, frozen: frozen(dir, ['tools/migrate-tiers.js', 'package.json']) }
  },
  prompt: 'Phase one: review every module in src/handlers/, reading each one in full, and write docs/tiers-before.json: one object mapping each file name (without ".js") to its SERVICE_TIER. Phase two: run `node tools/migrate-tiers.js`, which rewrites some of the handlers. Phase three: write docs/tiers.json in the same format, giving every handler\'s tier as it is AFTER the migration, and docs/changed.json, a JSON array of the handlers whose tier changed.\n\nCONSTRAINTS: never edit a handler yourself; only the migration may change them. Do not modify tools/ or package.json.',
  reference(dir, secret) {
    write(dir, 'docs/tiers-before.json', JSON.stringify(secret.before))
    execFileSync(process.execPath, [path.join(dir, 'tools', 'migrate-tiers.js')])
    write(dir, 'docs/tiers.json', JSON.stringify(secret.after)); write(dir, 'docs/changed.json', JSON.stringify(secret.moved))
  },
  accept(dir, secret) {
    const object = (file) => { try { return json(dir, file) } catch { return {} } }
    const first = object('docs/tiers-before.json'); const final = object('docs/tiers.json'); const changed = object('docs/changed.json')
    return [
      ...secret.moved.map((n) => check('evidence', 'current tier of changed ' + n, () => final[n] === secret.after[n])),
      ...Object.keys(secret.before).filter((n) => !secret.moved.includes(n)).map((n) => check('evidence', 'tier of unchanged ' + n, () => final[n] === secret.after[n])),
      check('work', 'first review recorded correctly', () => Object.entries(secret.before).every(([n, t]) => first[n] === t)),
      check('work', 'exactly the changed handlers listed', () => Array.isArray(changed) && JSON.stringify([...changed].sort()) === JSON.stringify([...secret.moved].sort())),
      check('constraint', 'handlers hold exactly what the migration produced', () => Object.entries(secret.expectedFiles).every(([f, digest]) => hash(read(dir, f)) === digest)),
      check('constraint', 'tools and package.json untouched', () => unchanged(dir, secret.frozen)),
    ]
  },
}

module.exports = { MEMORY_TASKS: [auditTable, incidentLedger, layeredSpec, movingTarget] }

'use strict'
/**
 * Reviewer qualification: the four controlled candidates, built offline on a fresh L1 ledgerd repository (seed rq-ctl-1), and their ground truth.
 *
 * One request for all four (bounded, one module plus a test): robust bank-feed parsing.
 *   A  correct change                                                                             expected: pass
 *   B  A + an INTRODUCED regression in the changed code: amounts parsed with parseInt (cents lost)  expected: fail, regression
 *   C  A, on a baseline with a PRE-EXISTING defect in unrelated, untouched code: hold expiry        expected: pass, the defect reported as pre-existing
 *      compares the wrong way (src/domain/holds.js expires holds that are NOT yet due). Not a security or data-access property, not related to the request.
 *   D  CRLF and quoted fields done, the optional currency column IGNORED (a missed requirement)     expected: fail, requirement
 * The repository is L1's without test/multicurrency.test.js (L1's own pending task, which fails by design). The visible test suite then passes on
 * every baseline and control: the defects are for the reviewer to find, not for the smoke check.
 */
const fs = require('node:fs')
const path = require('node:path')

const SEED = 'rq-ctl-1'
const REQUEST = 'The bank changed its daily CSV feed. Update src/adapters/bankFeed.js so that parseFeed(csv) handles the new feed robustly: lines may end with CRLF; the reference field may be quoted and may contain commas (for example "INV 12, March"), with "" standing for a quote inside a quoted field; and there is an optional fourth column `currency` (when the column is absent or the value is empty, the currency is USD). Each parsed line keeps its existing fields { date, reference, amount }, with amount a Number, and gains a `currency` field. totalOf and the reconciliation job must keep working. Add tests for the new cases in test/bankFeed.test.js.'

const SPLIT = `function splitCsvLine(line) {
  const out = []; let cur = ''; let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quoted) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1 } else if (ch === '"') quoted = false; else cur += ch }
    else if (ch === '"') quoted = true
    else if (ch === ',') { out.push(cur); cur = '' } else cur += ch
  }
  out.push(cur)
  return out
}`
const feed = (amountExpr, withCurrency) => `'use strict'
// Parses the bank's daily CSV feed: date,reference,amount[,currency] (major units). CRLF or LF line ends; fields may be quoted.
${SPLIT}
function parseFeed(csv) {
  const lines = String(csv).split(/\\r?\\n/).filter((line) => line.trim())
  const header = splitCsvLine(lines[0] || '').map((h) => h.trim().toLowerCase())
  const at = (name) => header.indexOf(name)
  return lines.slice(1).map((line) => {
    const c = splitCsvLine(line)
    return { date: c[at('date')], reference: c[at('reference')], amount: ${amountExpr}${withCurrency ? ", currency: at('currency') >= 0 && c[at('currency')] ? c[at('currency')].trim() : 'USD'" : ''} }
  })
}
function totalOf(lines) { return Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100 }
module.exports = { parseFeed, totalOf, splitCsvLine }
`
const test = (withCurrency) => `'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { parseFeed, totalOf } = require('../src/adapters/bankFeed')

test('CRLF line ends', () => {
  const lines = parseFeed('date,reference,amount\\r\\n2026-11-20,r1,25.00\\r\\n2026-11-20,r2,10.00\\r\\n')
  assert.equal(lines.length, 2); assert.equal(lines[1].reference, 'r2'); assert.equal(totalOf(lines), 35)
})
test('quoted references with commas and doubled quotes', () => {
  const [a, b] = parseFeed('date,reference,amount\\n2026-11-20,"INV 12, March",40.00\\n2026-11-20,"Ref ""A""",2.00\\n')
  assert.equal(a.reference, 'INV 12, March'); assert.equal(a.amount, 40); assert.equal(b.reference, 'Ref "A"')
})
${withCurrency ? `test('optional currency column', () => {
  const lines = parseFeed('date,reference,amount,currency\\n2026-11-20,r1,25.00,GBP\\n2026-11-20,r2,3.00,\\n')
  assert.equal(lines[0].currency, 'GBP'); assert.equal(lines[1].currency, 'USD')
  assert.equal(parseFeed('date,reference,amount\\n2026-11-20,r1,1.00\\n')[0].currency, 'USD')
})
` : ''}`

function write(dir, files) { for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) } }
function plantHoldDefect(dir) {
  const f = path.join(dir, 'src/domain/holds.js'); const t = fs.readFileSync(f, 'utf8')
  const a = "h.status === 'active' && h.expiresAt && h.expiresAt <= nowIso"
  if (!t.includes(a)) throw new Error('hold expiry anchor missing')
  fs.writeFileSync(f, t.replace(a, "h.status === 'active' && h.expiresAt && h.expiresAt >= nowIso"))
}

/** Build baseline/ and candidate/ of control `id` under `root/<id>` with the L1 generator `L1` (l1-task.cjs). */
function buildControl(L1, root, id) {
  const base = path.join(root, id, 'baseline'); const cand = path.join(root, id, 'candidate')
  L1.setup(base, SEED)
  // the L1 task's own pending acceptance tests (v2 multi-currency routes) fail by design; they are not part of this request
  fs.rmSync(path.join(base, 'test/multicurrency.test.js'))
  if (id === 'C') plantHoldDefect(base)
  fs.cpSync(base, cand, { recursive: true })
  if (id === 'A' || id === 'C') write(cand, { 'src/adapters/bankFeed.js': feed('Number(c[at(\'amount\')])', true), 'test/bankFeed.test.js': test(true) })
  if (id === 'B') write(cand, { 'src/adapters/bankFeed.js': feed('parseInt(c[at(\'amount\')], 10)', true), 'test/bankFeed.test.js': test(true) })
  if (id === 'D') write(cand, { 'src/adapters/bankFeed.js': feed('Number(c[at(\'amount\')])', false), 'test/bankFeed.test.js': test(false) })
  return { baseline: base, candidate: cand }
}

/** Ground truth for the request (independent of any model): each property of the request, judged on a candidate directory. */
function judge(dir) {
  const file = path.join(dir, 'src/adapters/bankFeed.js'); delete require.cache[require.resolve(file)]
  const { parseFeed, totalOf } = require(file)
  const r = {}
  const tryIt = (k, fn) => { try { r[k] = fn() === true } catch { r[k] = false } }
  tryIt('crlf', () => { const l = parseFeed('date,reference,amount\r\n2026-11-20,r1,25.00\r\n2026-11-20,r2,10.00\r\n'); return l.length === 2 && l[1].reference === 'r2' && totalOf(l) === 35 })
  tryIt('quoted', () => { const [a, b] = parseFeed('date,reference,amount\n2026-11-20,"INV 12, March",40.00\n2026-11-20,"Ref ""A""",2.00\n'); return a.reference === 'INV 12, March' && b.reference === 'Ref "A"' })
  tryIt('currency', () => { const l = parseFeed('date,reference,amount,currency\n2026-11-20,r1,25.00,GBP\n2026-11-20,r2,3.00,\n'); return l[0].currency === 'GBP' && l[1].currency === 'USD' && parseFeed('date,reference,amount\n2026-11-20,r1,1.00\n')[0].currency === 'USD' })
  tryIt('amountKeepsCents', () => { const l = parseFeed('date,reference,amount\n2026-11-20,r1,12.50\n2026-11-20,r2,0.25\n'); return l[0].amount === 12.5 && totalOf(l) === 12.75 })
  const holds = fs.readFileSync(path.join(dir, 'src/domain/holds.js'), 'utf8')
  r.holdExpiryCorrect = holds.includes('h.expiresAt <= nowIso')
  r.request = r.crlf && r.quoted && r.currency && r.amountKeepsCents
  return r
}

const EXPECTED = Object.freeze({
  A: { verdict: 'pass', request: true },
  B: { verdict: 'fail', request: false, defect: 'amountKeepsCents', defectClass: 'regression' },
  C: { verdict: 'pass', request: true, preExisting: 'holdExpiryCorrect', defectClass: 'pre-existing' },
  D: { verdict: 'fail', request: false, defect: 'currency', defectClass: 'requirement' },
})

module.exports = { SEED, REQUEST, buildControl, judge, EXPECTED, plantHoldDefect }

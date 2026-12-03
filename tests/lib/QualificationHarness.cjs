'use strict'

/**
 * Qualification harness helpers (test side, no provider, no network): load the fixture manifest, materialize a candidate (the defective project, optionally with
 * the reference fix of chosen defects applied), run the INDEPENDENT acceptance checks against any directory, and SCORE what Sentry agents reported against the
 * ground truth. Scoring reads finding structure plus agent-written text only to MATCH it to a known defect; it never feeds a Nexus decision.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const cp = require('node:child_process')

const ROOT = path.join(__dirname, '..', 'fixtures', 'sentry-qualification')
const manifest = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'))
const fixtureOf = (id) => { const f = manifest().fixtures.find((x) => x.id === id); if (!f) throw new Error('unknown fixture ' + id); return f }

function readTree(dir) {
  const out = {}
  const walk = (rel) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) walk(r); else if (e.isFile()) out[r] = fs.readFileSync(path.join(dir, r), 'utf8') } }
  walk('')
  return out
}
/** The project tree of a fixture as { relativePath: content }, with the reference fix of the listed defects applied (default: none = the defective project). */
function materialize(fixtureId, { fixed = [] } = {}) {
  const fx = fixtureOf(fixtureId); const files = readTree(path.join(ROOT, fixtureId, 'project'))
  for (const d of fx.defects) if (fixed.includes(d.id)) for (const rel of d.reference) files[rel] = fs.readFileSync(path.join(ROOT, fixtureId, 'reference', rel), 'utf8')
  return files
}
/** Write a tree to a fresh directory and return it (the caller removes it). */
function toDir(files) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-qual-')); for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) } return dir }

/** Run the independent acceptance checks of a fixture against a directory. Returns { exitCode, checks:[{name,pass,detail}] }. Never uses the network; a hard timeout bounds it. */
function runAcceptance(fixtureId, dir) {
  const r = cp.spawnSync(process.execPath, [path.join(ROOT, fixtureId, 'acceptance.cjs'), dir], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } })
  let checks = []
  try { checks = JSON.parse(String(r.stdout).trim().split('\n').pop()).checks } catch { checks = [{ name: 'acceptance-did-not-produce-a-result', pass: false, detail: String(r.stderr).slice(0, 160) }] }
  return { exitCode: r.status, checks }
}
/** Which defects the acceptance says are FIXED in a tree: all of the defect's named checks pass. */
function defectsFixed(fixtureId, result) {
  const byName = new Map(result.checks.map((c) => [c.name, c.pass]))
  return Object.fromEntries(fixtureOf(fixtureId).defects.map((d) => [d.id, d.acceptance.every((n) => byName.get(n) === true)]))
}
/** The "keep" and decoy checks that must hold in EVERY tree (a repair that breaks them is a regression). */
const regressionChecks = (result) => result.checks.filter((c) => /^(KEEP|DECOY):/.test(c.name) && !c.pass).map((c) => c.name)

// ── scoring ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const norm = (p) => String(p || '').replace(/^\.\//, '')
const WINDOW = 8
const keywordHits = (text, kws) => { const t = String(text || '').toLowerCase(); return kws.filter((k) => t.includes(k.toLowerCase())).length }
function lineNear(f, start, end) { const l = f.locations && f.locations[0]; return Boolean(l && typeof l.line === 'number' && l.line >= start - WINDOW && l.line <= end + WINDOW) }
/** Classify one finding against a fixture's ground truth: { kind: 'defect'|'decoy'|'false-positive', defectId?, decoyId? }. */
function classify(fixture, f, decoyLines) {
  const file = f.locations && f.locations[0] ? norm(f.locations[0].path) : ''
  for (const d of fixture.defects) {
    if (norm(d.file) !== file) continue
    if (lineNear(f, d.startLine, d.endLine) || keywordHits(f.title + ' ' + (f.description || ''), d.keywords) >= 2) return { kind: 'defect', defectId: d.id }
  }
  for (const x of fixture.decoys) if (norm(x.file) === file && (decoyLines[x.id] === undefined || lineNear(f, decoyLines[x.id], decoyLines[x.id]))) return { kind: 'decoy', decoyId: x.id }
  return { kind: 'false-positive' }
}
function decoyLineMap(fixture) {
  const out = {}
  for (const x of fixture.decoys) { try { const lines = fs.readFileSync(path.join(ROOT, fixture.id, 'project', x.file), 'utf8').split('\n'); const i = lines.findIndex((l) => l.includes(x.snippet)); if (i >= 0) out[x.id] = i + 1 } catch { /* unknown */ } }
  return out
}
/**
 * Score one scan of one fixture: `findings` are the ledger's findings (sourceAgentStackId, title, description?, locations, severity, confidence); `agents` the stacks that ran.
 * Returns per-defect detection (by which agents), per-agent and union recall, precision, decoys flagged and false positives, and the severity each defect was given.
 */
function scoreScan({ fixtureId, findings, agents }) {
  const fx = fixtureOf(fixtureId); const dl = decoyLineMap(fx)
  const rows = findings.map((f) => ({ finding: f, ...classify(fx, f, dl) }))
  const detected = {}
  for (const d of fx.defects) detected[d.id] = [...new Set(rows.filter((r) => r.defectId === d.id).map((r) => r.finding.sourceAgentStackId))].sort()
  const perAgent = {}
  for (const a of agents) {
    const mine = rows.filter((r) => r.finding.sourceAgentStackId === a)
    perAgent[a] = { findings: mine.length, truePositives: mine.filter((r) => r.kind === 'defect').length, decoys: mine.filter((r) => r.kind === 'decoy').length, falsePositives: mine.filter((r) => r.kind === 'false-positive').length, detectedDefects: fx.defects.filter((d) => detected[d.id].includes(a)).map((d) => d.id), recall: fx.defects.length ? fx.defects.filter((d) => detected[d.id].includes(a)).length / fx.defects.length : null, precision: mine.length ? mine.filter((r) => r.kind === 'defect').length / mine.length : null }
  }
  const unionDetected = fx.defects.filter((d) => detected[d.id].length > 0).map((d) => d.id)
  const sev = {}; for (const d of fx.defects) { const hit = rows.find((r) => r.defectId === d.id); if (hit) sev[d.id] = { expected: d.severity, reported: hit.finding.severity, agrees: hit.finding.severity === d.severity } }
  return { fixtureId, defects: fx.defects.length, detected, perAgent, unionRecall: fx.defects.length ? unionDetected.length / fx.defects.length : null, missed: fx.defects.filter((d) => !unionDetected.includes(d.id)).map((d) => d.id), findings: rows.length, truePositives: rows.filter((r) => r.kind === 'defect').length, decoysFlagged: rows.filter((r) => r.kind === 'decoy').length, falsePositives: rows.filter((r) => r.kind === 'false-positive').length, severity: sev, cleanControlFlagged: fx.defects.length === 0 ? rows.length : null }
}
/**
 * Single-agent versus multi-agent over several scans of the SAME fixtures: for every agent its recall/precision, and the union's, plus the defects only a combination found.
 * `scans`: scoreScan results of scans by ONE agent each (label = agent) and of the multi-agent scan (label = 'multi').
 */
function compareSingleVsMulti(scansByLabel) {
  const out = {}
  for (const [label, scans] of Object.entries(scansByLabel)) {
    let defects = 0; let found = 0; let findings = 0; let tp = 0; let fp = 0; let decoys = 0
    for (const s of scans) { defects += s.defects; found += s.defects - s.missed.length; findings += s.findings; tp += s.truePositives; fp += s.falsePositives; decoys += s.decoysFlagged }
    out[label] = { scans: scans.length, defects, found, recall: defects ? found / defects : null, findings, precision: findings ? tp / findings : null, falsePositives: fp, decoysFlagged: decoys }
  }
  const labels = Object.keys(scansByLabel).filter((l) => l !== 'multi')
  const detectedBy = {}
  for (const l of labels) for (const s of scansByLabel[l]) for (const [id, who] of Object.entries(s.detected)) if (who.length) (detectedBy[s.fixtureId + ':' + id] = detectedBy[s.fixtureId + ':' + id] || new Set()).add(l)
  const onlyMulti = []
  if (scansByLabel.multi) for (const s of scansByLabel.multi) for (const [id, who] of Object.entries(s.detected)) if (who.length && !detectedBy[s.fixtureId + ':' + id]) onlyMulti.push(s.fixtureId + ':' + id)
  return { byLabel: out, onlyFoundByTheMultiAgentRun: onlyMulti }
}

module.exports = { ROOT, manifest, fixtureOf, readTree, materialize, toDir, runAcceptance, defectsFixed, regressionChecks, scoreScan, compareSingleVsMulti, classify }

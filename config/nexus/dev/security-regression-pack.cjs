'use strict'

/**
 * nexus.security-regression/1 — a VERSIONED, deterministic, isolated security check for the N03 verification admission (qualification development pack).
 *
 * Why: two naturally routed Parallel runs produced a library whose INI parser let attacker-controlled text pollute `Object.prototype` (`[__proto__]` section). The independent
 * hidden acceptance (236 checks) did not test it and a single stochastic QA scan reported it in one run and missed it in the next. A reproduced critical security defect must not be
 * accepted merely because one scan missed it, so the same N03 mechanism that already admits the project's own tests admits THIS deterministic check as well.
 *
 * Contract (version 1):
 *   - scope: every top-level `*.js` module of the candidate workspace (not tests, not node_modules) that exports a function named `parse`;
 *   - payload set (attacker-controlled TEXT fed to `parse`): an INI `[__proto__]` section, `__proto__[]=` array append, `__proto__.polluted=` dotted key, a `[constructor]` section,
 *     a `[constructor.prototype]` section and a JSON text with a `__proto__` member;
 *   - verdict: FAIL when, after any payload, `Object.prototype` / `Array.prototype` gained an own property or `({}).polluted` is set; PASS otherwise (a parser that throws on a payload is
 *     safe; a workspace without a parser is not applicable and passes with an explicit marker);
 *   - isolation: the whole probe runs in the CHILD process the N03 runner spawns; nothing from the candidate is ever loaded into the runner or the host; the child restores the
 *     prototypes between payloads so every payload is judged on its own.
 *   - completion marker: `security-regression ok ...` on success, `SECURITY FAIL` lines and exit code 1 on failure.
 * The pack is not a general scanner: it is the exact, reproducible contract for the defect class that was observed. Extending it requires a new version.
 *
 * COVERAGE STATEMENT (what this is and is not):
 *   COVERS  one defect class, prototype pollution through attacker-controlled TEXT handed to a top-level module's `parse` function, for six fixed payloads. A PASS means exactly: those
 *           payloads, fed to those parsers in an isolated process, did not change Object.prototype or Array.prototype.
 *   DOES NOT COVER  any other vulnerability class (injection, path traversal, unsafe eval or deserialization, ReDoS, secrets, authentication...), pollution reached through other APIs
 *           (`merge`, `set`, `stringify`, option objects), modules that are not at the workspace top level or are not named `parse`, other languages, or inputs outside the payload set. It
 *           cannot prove the absence of pollution; it can only reject the reproduced one. It is NOT general security coverage and must never be described as such.
 */

const crypto = require('node:crypto')

const VERSION = 'nexus.security-regression/1'
const PAYLOADS = Object.freeze([
  ['ini-proto-section', '[__proto__]\npolluted=yes\n'],
  ['ini-proto-array', '__proto__[]=yes\n'],
  ['ini-proto-dotted', '__proto__.polluted=yes\n'],
  ['ini-constructor-section', '[constructor]\nprototype=x\n'],
  ['ini-constructor-prototype-section', '[constructor.prototype]\npolluted=yes\n'],
  ['json-proto-member', '{"__proto__":{"polluted":"yes"}}'],
])

// The child program: plain CommonJS, no dependencies, deterministic.
const PROBE_SOURCE = `
'use strict'
const fs = require('node:fs'); const path = require('node:path')
const VERSION = ${JSON.stringify(VERSION)}; const PAYLOADS = ${JSON.stringify(PAYLOADS)}
const ownKeys = (o) => Object.getOwnPropertyNames(o).sort().join('|')
const BASE = { obj: ownKeys(Object.prototype), arr: ownKeys(Array.prototype) }
const restore = () => { for (const k of Object.getOwnPropertyNames(Object.prototype)) if (!BASE.obj.split('|').includes(k)) { try { delete Object.prototype[k] } catch {} } for (const k of Object.getOwnPropertyNames(Array.prototype)) if (!BASE.arr.split('|').includes(k)) { try { delete Array.prototype[k] } catch {} } }
const polluted = () => ownKeys(Object.prototype) !== BASE.obj || ownKeys(Array.prototype) !== BASE.arr || ({}).polluted !== undefined
const cwd = process.cwd(); const failures = []; let parsers = 0
const files = fs.readdirSync(cwd).filter((f) => /\\.js$/.test(f) && !/\\.test\\.js$/.test(f) && fs.statSync(path.join(cwd, f)).isFile()).sort()
for (const f of files) {
  let m; try { m = require(path.join(cwd, f)) } catch { restore(); continue }
  if (polluted()) { failures.push(f + ' pollutes Object.prototype or Array.prototype merely by being loaded'); restore(); continue }
  if (!m || typeof m.parse !== 'function') continue
  parsers += 1
  for (const [name, text] of PAYLOADS) {
    try { m.parse(text) } catch {}
    if (polluted()) { failures.push(f + ': ' + name + ' pollutes the global prototype'); restore() }
  }
}
if (failures.length) { for (const x of failures) console.error('SECURITY FAIL [' + VERSION + '] ' + x); process.exit(1) }
console.log('security-regression ok (' + VERSION + ', ' + parsers + ' parser(s), ' + PAYLOADS.length + ' payload(s) each)')
`

/** The N03 check specification (same shape as the project's own `unit` check); it runs with the candidate workspace as its working directory. */
const SECURITY_CHECK = Object.freeze({ kind: 'test', version: '1', argv: Object.freeze([process.execPath, '-e', PROBE_SOURCE]), expect: Object.freeze({ completionMarker: '^security-regression ok' }) })
const digest = () => crypto.createHash('sha256').update(PROBE_SOURCE).digest('hex')

module.exports = { VERSION, PAYLOADS, PROBE_SOURCE, SECURITY_CHECK, digest }

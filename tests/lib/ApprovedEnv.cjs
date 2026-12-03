'use strict'

/**
 * ApprovedEnv — reads ONLY the named variables from ONE explicitly named env file.
 *
 *  - The file is named by the owner (NEXUS_QUAL_ENV_FILE); nothing is searched, no directory is walked, no other file is opened.
 *  - Only the requested variable names are parsed; every other line is ignored without being recorded (not even its name).
 *  - Values are returned to the caller's memory and nowhere else: this module never prints, logs, writes or serializes a value.
 *    `describe()` is the only thing meant for a report, and it carries presence (absent/empty/nonempty) and file permissions, never a value.
 */

const fs = require('node:fs')

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function unquote(raw) {
  let v = String(raw).replace(/\r$/, '').trim()
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1)
  return v.trim()
}

/** @returns {{ ok:boolean, problems:string[], values:Record<string,string>, presence:Record<string,'absent'|'empty'|'nonempty'>, mode:string|null }} */
function readApproved(file, names) {
  const out = { ok: false, problems: [], values: {}, presence: {}, mode: null }
  for (const n of names) { if (!NAME.test(n)) { out.problems.push('invalid variable name requested'); return out } out.presence[n] = 'absent' }
  if (typeof file !== 'string' || !file) { out.problems.push('no env file was named (set NEXUS_QUAL_ENV_FILE to the approved file)'); return out }
  let text
  try { const st = fs.statSync(file); if (!st.isFile()) { out.problems.push('the named env path is not a regular file'); return out } out.mode = (st.mode & 0o777).toString(8); text = fs.readFileSync(file, 'utf8') } catch { out.problems.push('the named env file cannot be read'); return out }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
    if (!m || !names.includes(m[1])) continue
    const value = unquote(m[2])
    out.presence[m[1]] = value.length > 0 ? 'nonempty' : 'empty'
    if (value.length > 0) out.values[m[1]] = value
  }
  out.ok = names.every((n) => out.presence[n] === 'nonempty')
  if (!out.ok) out.problems.push('required variable(s) missing or empty: ' + names.filter((n) => out.presence[n] !== 'nonempty').join(', '))
  return out
}

/** The report-safe view: presence and permissions only. */
function describe(result) {
  return { presence: { ...result.presence }, fileMode: result.mode, groupOrWorldReadable: result.mode === null ? null : (parseInt(result.mode, 8) & 0o077) !== 0 }
}

module.exports = { readApproved, describe }

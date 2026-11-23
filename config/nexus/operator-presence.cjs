'use strict'

/**
 * nexus/operator-presence — a HUMAN-PRESENCE confirmation for privileged operator actions.
 *
 * Why it exists (oversight-boundary defect, found by audit): the operator identity of a gate decision is derived from the AUTHENTICATED OWNER PRINCIPAL (the launch-token
 * session of the DSH client). An AI agent that drives the owner's browser session or holds the launch token therefore produces decisions that are indistinguishable, in the
 * record, from the owner's own: in the previous milestone the assistant that was running the qualification recorded "resolve escalation / grant one more repair cycle"
 * under `op_local_owner`. An AI worker may PROPOSE a decision; it must not be able to authorize additional repair privileges, acknowledge findings, reject a feature, resolve
 * a held task or override a verification by itself.
 *
 * The control: before the Controller executes a privileged operator operation (gate decisions, hold resolution/abandon, check override), the TRUSTED HOST asks for an
 * operating-system-level confirmation that only a person at the machine can give: a native modal dialog raised by the host process, whose default and cancel button is DENY,
 * that names the operation and what it would do. The decision is executed only on an explicit "Approve" click; every other outcome (Deny, dismissal, timeout, a dialog
 * that cannot be shown: no GUI session, unsupported platform) is a refusal (fail closed). The approval is recorded in the receipt (method, time, digest of what was shown).
 *
 * What it does NOT claim: it is not a defence against a person who already controls the machine and its UI, nor against an agent that has been given OS-level UI control
 * (accessibility automation); it removes the case that actually occurred, an agent acting through the owner's authenticated HTTP/browser session. Hosts that enable it
 * (the real/provider development activations do, mandatorily) never accept those operations without it.
 */

const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

const clean = (v, n) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f"\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')

/** The text a person is shown: bounded, no markup, no control characters; the digest of exactly this text goes into the receipt. */
function describeRequest({ operation, subject, lines = [] }) {
  const body = ['A privileged Nexus operator action was requested through the owner\'s authenticated session.', '', 'Operation: ' + clean(operation, 60), subject ? 'Subject: ' + clean(subject, 80) : null, ...lines.slice(0, 8).map((l) => '• ' + clean(l, 160)), '', 'Approve ONLY if you asked for this yourself. An AI agent must not approve it for you.'].filter((l) => l !== null).join('\n')
  return { text: body, digest: sha256(body).slice(0, 32) }
}

/** macOS native dialog. Resolves to { approved } or { approved:false, reason }. Default and cancel button: Deny. */
function osDialogProvider({ platform = process.platform, run, timeoutSeconds = 120 } = {}) {
  const exec = run || ((cmd, args, ms) => new Promise((resolve) => {
    let child; try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }) } catch { resolve({ code: null, out: '', err: 'spawn failed' }); return }
    let out = ''; let err = ''; const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, ms)
    child.stdout.on('data', (d) => { if (out.length < 400) out += d }); child.stderr.on('data', (d) => { if (err.length < 400) err += d })
    child.on('error', () => { clearTimeout(timer); resolve({ code: null, out, err }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }) })
  }))
  return async function confirm(request) {
    if (platform !== 'darwin') return { approved: false, reason: 'unavailable', detail: 'no native confirmation dialog on ' + platform }
    const script = 'display dialog "' + request.text.replace(/\\/g, ' ').replace(/"/g, "'") + '" with title "Nexus operator confirmation" buttons {"Deny", "Approve"} default button "Deny" cancel button "Deny" with icon caution giving up after ' + timeoutSeconds
    const r = await exec('/usr/bin/osascript', ['-e', script], (timeoutSeconds + 10) * 1000)
    if (r.code !== 0) return { approved: false, reason: /User canceled|-128/.test(r.err || '') ? 'denied' : 'unavailable', detail: clean(r.err, 120) }
    return /button returned:Approve/.test(r.out) && !/gave up:true/.test(r.out) ? { approved: true } : { approved: false, reason: /gave up:true/.test(r.out) ? 'timeout' : 'denied' }
  }
}

/**
 * @param {{ provider: (request:{text:string,digest:string}) => Promise<{approved:boolean,reason?:string}>, method?: string, now?: () => string, log?: Function }} options
 */
function createOperatorPresence(options) {
  if (!options || typeof options.provider !== 'function') throw new Error('an operator-presence provider is required')
  const now = options.now || (() => new Date().toISOString())
  const log = typeof options.log === 'function' ? options.log : () => {}
  const method = options.method || 'os-dialog'
  let chain = Promise.resolve()   // one dialog at a time: a person is never shown two at once, requests queue
  const stats = { asked: 0, approved: 0, refused: 0 }
  function confirm(request) {
    const shown = describeRequest(request)
    const run = async () => {
      stats.asked += 1
      let r; try { r = await options.provider(shown) } catch (error) { r = { approved: false, reason: 'unavailable', detail: clean(error && error.message, 120) } }
      if (r && r.approved === true) { stats.approved += 1; log({ event: 'operator-presence', outcome: 'approved', operation: clean(request.operation, 40), digest: shown.digest }); return { ok: true, presence: Object.freeze({ method, at: now(), shownDigest: shown.digest }) } }
      stats.refused += 1; const reason = r && r.reason ? String(r.reason) : 'denied'
      log({ event: 'operator-presence', outcome: reason, operation: clean(request.operation, 40), digest: shown.digest })
      return { ok: false, code: 'OPERATOR_PRESENCE_REQUIRED', message: reason === 'unavailable' ? 'This privileged operator action needs a human confirmation at the host, and none could be obtained (' + clean(r && r.detail, 100) + '). Nothing was changed.' : 'The human confirmation at the host was ' + (reason === 'timeout' ? 'not given in time' : 'denied') + '. Nothing was changed.', retryable: true }
    }
    const p = chain.then(run, run); chain = p.catch(() => {}); return p
  }
  return Object.freeze({ confirm, method, stats: () => ({ ...stats }) })
}

module.exports = { createOperatorPresence, osDialogProvider, describeRequest }

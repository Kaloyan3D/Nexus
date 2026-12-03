'use strict'

/**
 * nexus/sentry-toolchains — Sentry Project Setup before a QA run, as a person would do it in Sentry's Setup tab:
 *   1. read what the project's own files ask for (toolchain-selection) and what each selected agent said it needs (toolchain-needs);
 *   2. ask the selected agents whose assessment is missing or stale for this revision (toolchain-assess) and poll until it completes;
 *   3. install every missing toolchain the project or an agent requires that Sentry's library offers, and poll until it is installed.
 * Sentry itself keeps the assessments (per revision content) and the installs, so a later preparation reuses both; a memo per
 * project + revision + agents means repair and retest cycles on a revision already prepared make no call at all.
 * The project profile of the Setup tab is not built: Nexus starts runs without `--profile`, so a run would not use it.
 */

const stackOf = (agent) => 'stack_' + agent + '_main'
const fail = (code, message, details, retryable = false) => ({ ok: false, code, message, ...(details ? { details } : {}), retryable })
const clip = (v, n = 200) => String(v === undefined || v === null ? '' : v).slice(0, n)

function createToolchainPreparer({ cli, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), pollMs = 5000, assessTimeoutMs = 20 * 60000, installTimeoutMs = 30 * 60000 }) {
  const prepared = new Map()
  let supported = null
  const stats = { preparations: 0, reused: 0, assessed: 0, installed: 0 }

  const unavailable = (r, what) => (r && r.kind === 'refused' && !r.notRunning
    ? fail('SENTRY_REFUSED', 'Sentry refused the ' + what + ': ' + clip(r.message || r.code, 160), { code: r.code })
    : fail('SENTRY_UNAVAILABLE', 'the ' + what + ' could not be read or started (' + clip(r && (r.code || r.cause || r.kind), 60) + ')', {}, true))

  async function prepare({ projectId, revisionId, agents }) {
    const key = projectId + '|' + revisionId + '|' + [...agents].sort().join(',')
    if (prepared.has(key)) { stats.reused += 1; return { ok: true, data: { ...prepared.get(key), reused: true } } }
    if (supported === null) {
      const cap = await cli.capabilities()
      if (cap.kind !== 'ok') return unavailable(cap, 'Sentry capabilities')
      supported = Boolean(cap.data && cap.data.features && cap.data.features.toolchainNeeds === true)
    }
    if (!supported) return { ok: true, data: { skipped: 'toolchain-setup-not-supported-by-this-sentry' } }
    stats.preparations += 1
    const report = { assessed: [], assessErrors: [], installed: [], alreadyInstalled: [], notOffered: [] }

    // 1–3: the agents' assessments for this revision, asked for only where missing or stale, polled until none is running
    const readNeeds = async () => { const r = await cli.toolchainNeeds(projectId); return r.kind === 'ok' ? { list: (r.data.needs && r.data.needs.agents) || [] } : { error: r } }
    const mine = (list) => agents.map((a) => list.find((x) => x.agentStackId === stackOf(a) || x.agentStackId === a) || { agentStackId: stackOf(a), state: 'none' })
    let needs = await readNeeds(); if (needs.error) return unavailable(needs.error, 'toolchain needs')
    const toAsk = agents.filter((a, i) => { const x = mine(needs.list)[i]; return x.state !== 'fresh' && !x.assessing })
    if (toAsk.length) {
      const r = await cli.toolchainAssess(projectId, toAsk)
      if (r.kind !== 'ok') return unavailable(r, 'toolchain assessment')
      report.assessed = toAsk; stats.assessed += toAsk.length
      needs = await readNeeds(); if (needs.error) return unavailable(needs.error, 'toolchain needs')
    }
    const assessBy = now() + assessTimeoutMs
    while (mine(needs.list).some((x) => x.assessing)) {
      if (now() >= assessBy) return fail('TOOLCHAIN_ASSESS_TIMEOUT', 'the agents did not finish the toolchain assessment in time; no QA run was started', { agents: toAsk }, true)
      await sleep(pollMs)
      needs = await readNeeds(); if (needs.error) return unavailable(needs.error, 'toolchain needs')
    }
    const assessments = mine(needs.list)
    for (const x of assessments) if (x.error || x.state !== 'fresh') report.assessErrors.push({ agent: x.agentStackId, reason: clip(x.error || 'assessment ' + x.state, 200) })

    // 4. required = what the project's files ask for that is not installed + what each agent said it needs
    const sel = await cli.toolchainSelection(projectId)
    if (sel.kind !== 'ok') return unavailable(sel, 'toolchain selection')
    const wanted = new Map()
    for (const item of (sel.data.selection && sel.data.selection.items) || []) {
      if (item.state === 'match') continue
      if (item.state === 'not_offered' || !item.offered) { report.notOffered.push({ packId: clip(item.packId, 40), version: clip(item.requested, 40), source: 'project' }); continue }
      wanted.set(item.packId + '@' + item.offered, { packId: item.packId, version: item.offered, source: 'project' })
    }
    for (const x of assessments) if (x.state === 'fresh') for (const n of x.needs || []) if (!wanted.has(n.packId + '@' + n.version)) wanted.set(n.packId + '@' + n.version, { packId: n.packId, version: n.version, source: x.agentStackId })

    const readStatus = async () => {
      const r = await cli.toolchainStatus(); if (r.kind !== 'ok') return { error: r }
      const m = new Map(); for (const p of r.data.toolchains || []) for (const v of p.versions || []) m.set(p.id + '@' + v.version, v)
      return { versions: m }
    }
    let status = await readStatus(); if (status.error) return unavailable(status.error, 'toolchain status')
    const pending = []
    for (const [k, w] of wanted) {
      const v = status.versions.get(k)
      if (!v) { report.notOffered.push(w); continue }
      if (v.installed) { report.alreadyInstalled.push(w); continue }
      if (!v.installing) { const r = await cli.toolchainInstall(w.packId, w.version); if (r.kind !== 'ok') return unavailable(r, 'install of ' + k) }
      pending.push(k)
    }
    const installBy = now() + installTimeoutMs
    for (;;) {
      const failed = pending.map((k) => [k, status.versions.get(k)]).filter(([, v]) => v && !v.installing && !v.installed && v.error)
      if (failed.length) return fail('TOOLCHAIN_INSTALL_FAILED', 'Sentry could not install a required toolchain (' + failed.map(([k]) => k).join(', ') + '); no QA run was started', { failed: failed.map(([k, v]) => ({ toolchain: k, error: clip(v.error, 300) })) })
      if (pending.every((k) => status.versions.get(k) && status.versions.get(k).installed)) break
      if (now() >= installBy) return fail('TOOLCHAIN_INSTALL_TIMEOUT', 'a required toolchain did not finish installing in time; no QA run was started', { pending }, true)
      await sleep(pollMs)
      status = await readStatus(); if (status.error) return unavailable(status.error, 'toolchain status')
    }
    for (const k of pending) { report.installed.push({ ...wanted.get(k), verification: clip(status.versions.get(k).verification, 200) || null }); stats.installed += 1 }
    prepared.set(key, report)
    return { ok: true, data: report }
  }

  return Object.freeze({ prepare, stats: () => ({ ...stats }) })
}

module.exports = { createToolchainPreparer, stackOf }

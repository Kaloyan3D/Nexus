'use strict'

/**
 * nexus/nova-jobs-settings — `nova-jobs` in data/nexus-settings.yaml (NX-08): whether Nova workers may run background jobs through DSH's own job
 * controller, and how many live process groups one task may hold. Read by the home-patch builder (the Nova preset's job tools and its bash
 * tool's background flag) and by the composition (Nova Simple's gate, the shell's process ownership), so both always agree.
 *
 *   nova-jobs:
 *     enabled: true        # default false: DSH's bash stays foreground-only for Nova workers, the job tools are not offered
 *     maxProcesses: 4      # live process groups per task, 1..16 (default 4)
 *
 * Background jobs need the OS-confined shell: where it is unavailable (Linux, Windows today) Nova's gate keeps them denied (fail closed).
 */
const fail = (message) => { throw new Error('nova-jobs: ' + message) }

function readNovaJobs(settings) {
  const raw = settings && typeof settings === 'object' ? settings['nova-jobs'] : undefined
  if (raw === undefined || raw === null) return { enabled: false, maxProcesses: 4 }
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('must be a mapping')
  for (const key of Object.keys(raw)) if (!['enabled', 'maxProcesses'].includes(key)) fail('does not take "' + key + '" (allowed: enabled, maxProcesses)')
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') fail('enabled must be true or false')
  if (raw.maxProcesses !== undefined && !(Number.isSafeInteger(raw.maxProcesses) && raw.maxProcesses >= 1 && raw.maxProcesses <= 16)) fail('maxProcesses must be an integer between 1 and 16')
  return { enabled: raw.enabled === true, maxProcesses: raw.maxProcesses || 4 }
}

module.exports = { readNovaJobs }

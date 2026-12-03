#!/usr/bin/env node
'use strict'
/**
 * Release installer step: write this installation's production Nova configuration (<data>/nexus/nova/production-config.json, owner-only) when
 * none exists. It never overwrites, never enables Nova (that stays the owner's `nexus nova enable` / the desktop app's enable action) and is
 * validated by the same code the host uses.
 *
 *   node scripts/Seed-NovaProductionConfig.cjs <installRoot> <dataRoot> [--budget-approved-at <ISO date>]
 *
 * The budget is the NX-12 proposal (docs/architecture/evidence/d5-defaults/proposal.json). It carries `approvedBy: "owner"` only when the owner's
 * approval date is passed; without it the configuration is written WITHOUT a budget and the host refuses to enable production until one exists.
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const [installArg, dataArg, ...rest] = process.argv.slice(2)
if (!installArg || !dataArg) { console.error('usage: Seed-NovaProductionConfig.cjs <installRoot> <dataRoot> [--budget-approved-at <ISO date>]'); process.exit(2) }
const installRoot = fs.realpathSync(installArg); const dataRoot = fs.realpathSync(dataArg)
const approvedAt = rest[0] === '--budget-approved-at' ? rest[1] : null
const P = require(path.join(installRoot, 'config', 'nexus', 'nova-production-activation.cjs'))
const file = P.configFile(dataRoot)
if (fs.existsSync(file)) { console.log(JSON.stringify({ seeded: false, reason: 'a production configuration already exists' })); process.exit(0) }
const proposal = JSON.parse(fs.readFileSync(path.join(installRoot, 'docs', 'architecture', 'evidence', 'd5-defaults', 'proposal.json'), 'utf8'))
const node = path.join(installRoot, 'runtime', 'node', 'bin', 'node')
const config = {
  schema: P.CONFIG_SCHEMA,
  checks: { project: { kind: 'static', version: '1', argv: [fs.existsSync(node) ? node : process.execPath, path.join(installRoot, 'config', 'nexus', 'checks', 'project-check.cjs')], timeoutMs: 900000, expect: { completionMarker: '^NEXUS-CHECK DONE$' } } },
  lifecycleChecks: ['project'],
  ...(approvedAt ? { budget: { task: proposal.task, limits: proposal.limits, sessionTimeoutMs: proposal.sessionTimeoutMs, approvedBy: 'owner', approvedAt } } : {}),
  repair: proposal.repair,
  strategies: ['simple', 'complex', 'parallel'],
  sentry: { connector: 'desktop', home: os.homedir() },
  routerPolicy: proposal.routerPolicy,
}
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
const v = P.validateProductionConfig(config, { dataRoot, installRoot })
console.log(JSON.stringify({ seeded: true, file: path.relative(dataRoot, file), valid: v.ok, problems: v.problems }))

#!/usr/bin/env node
'use strict'

/**
 * Operator tool: write a Nexus Nova DEVELOPMENT activation file for ONE install root / data root pair (see config/nexus/nova-activation.cjs and
 * docs/architecture/NEXUS-NOVA-HOST-ACTIVATION.md). It only writes the file (mode 0600, bound to the two roots, expiring, pinned to the development
 * composition's digest) and prints the environment line a host launch must carry. It never starts a host and never touches a running one.
 *
 *   node scripts/Nova-DevActivation.cjs write  <install-root> <data-root> [--mode=scripted|provider|real] [--broker=<descriptor file, real mode>] [--scenario=clean|defect|speculative|tools] [--ttl-hours=24] [--out=<absolute file>]
 *   node scripts/Nova-DevActivation.cjs check  <install-root> <data-root> <activation-file>
 */

const path = require('node:path')
const activation = require('../config/nexus/nova-activation.cjs')

const args = process.argv.slice(2)
const flags = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => { const [k, ...v] = a.slice(2).split('='); return [k, v.join('=') || 'true'] }))
const [command, installRoot, dataRoot, third] = args.filter((a) => !a.startsWith('--'))
const usage = () => { process.stderr.write('usage: Nova-DevActivation.cjs write <install-root> <data-root> [--scenario=..] [--ttl-hours=..] [--out=<file>]\n       Nova-DevActivation.cjs check <install-root> <data-root> <activation-file>\n'); process.exit(2) }

try {
  if (command === 'write' && installRoot && dataRoot) {
    const out = flags.out ? path.resolve(flags.out) : path.join(path.resolve(dataRoot), '..', 'nova-dev-activation.json')
    const made = activation.writeActivation({ installRoot: path.resolve(installRoot), dataRoot: path.resolve(dataRoot), scenario: flags.scenario || 'defect', mode: flags.mode || 'scripted', brokerDescriptor: flags.broker ? path.resolve(flags.broker) : undefined, ttlHours: flags['ttl-hours'] ? Number(flags['ttl-hours']) : 24, outFile: out })
    process.stdout.write(`activation written: ${made.file}\n  scenario ${made.record.scenario}, mode ${made.record.mode}, expires ${made.record.expiresAt}\n  launch the host with:  export ${made.env}\n`)
  } else if (command === 'check' && installRoot && dataRoot && third) {
    const result = activation.resolveActivation({ env: { [activation.ENV_VAR]: path.resolve(third) }, installRoot: path.resolve(installRoot), dataRoot: path.resolve(dataRoot) })
    process.stdout.write(JSON.stringify(result.active ? result.summary : { active: false, reason: result.reason, detail: result.detail || null }, null, 2) + '\n')
    process.exit(result.active ? 0 : 1)
  } else usage()
} catch (error) { process.stderr.write('error: ' + (error && error.message ? error.message : error) + '\n'); process.exit(1) }

#!/usr/bin/env node
'use strict'
/**
 * The desktop app's "Enable Nexus Nova" action: the app shows the owner a native confirmation dialog with what will be enabled (the same facts
 * `nexus nova enable` prints) and runs this ONLY after the owner confirmed in that dialog. `--describe` prints those facts (nothing changes);
 * `--confirmed-by-owner` writes the production record through the same enableProduction() the CLI uses. Restart the host to apply.
 */
const path = require('node:path')
const [root, mode] = process.argv.slice(2)
if (!root || !['--describe', '--confirmed-by-owner', '--disable'].includes(mode)) { console.error('usage: Enable-NovaProduction.cjs <installRoot> --describe|--confirmed-by-owner|--disable'); process.exit(2) }
const P = require(path.join(root, 'config', 'nexus', 'nova-production-activation.cjs'))
const dataRoot = path.join(root, 'data')
const out = (o, code = 0) => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(code) }
if (mode === '--disable') out(P.disableProduction({ dataRoot }))
const cfg = P.readProductionConfig({ dataRoot, installRoot: root })
if (!cfg.ok) out({ ok: false, code: 'CONFIG_INVALID', message: cfg.reason, problems: cfg.problems }, 4)
const b = cfg.config.budget
const facts = { configDigest: cfg.digest.slice(0, 16), strategies: cfg.config.strategies, checks: Object.keys(cfg.config.checks), taskBudget: { requests: b.task.requests, tokens: b.task.tokens }, budgetApprovedAt: b.approvedAt, sentry: 'desktop connector', enabled: P.resolveProductionActivation({ installRoot: root, dataRoot, env: {} }).active }
if (mode === '--describe') out({ ok: true, data: facts })
const r = P.enableProduction({ installRoot: root, dataRoot, interactive: true, env: {} })
out(r, r.ok ? 0 : 4)

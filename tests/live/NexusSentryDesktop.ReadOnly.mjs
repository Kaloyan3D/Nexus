// READ-ONLY live check of the desktop connector against the operator's RUNNING Sentry app (R4/R5). Never starts, stops or restarts anything
// (autoStart is off), never creates a project or a run, never reads a credential. Prints versions, flags and counts only.
//
//   node tests/live/NexusSentryDesktop.ReadOnly.mjs <packaged launcher (…/2.0.4/sentry)>
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)
const D = require('../../config/nexus/sentry-desktop-connector.cjs')
const C = require('../../config/nexus/sentry-contract.cjs')
const { createLimaRuntimeProbe } = require('../../config/nexus/sentry-integration.cjs')

const launcher = process.argv[2]
if (!launcher) { console.error('usage: NexusSentryDesktop.ReadOnly.mjs <packaged launcher>'); process.exit(2) }
const pinned = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'BUILD.json'), 'utf8')).launcherSha256
const home = os.homedir(); const tmpdir = D.operatorTmpdir()
const c = D.createDesktopConnector({ home, tmpdir, launcher, allowedSha256: [pinned], autoStart: false })
const out = { socketDiscovered: fs.existsSync(c.socketPath) }
const o = await c.observe(); out.ready = o.ready; out.version = o.version; out.instance = o.instance; out.executionMode = o.executionMode; out.runtimeVersion = o.runtimeVersion
const cap = await c.cli.capabilities()
out.capabilities = { kind: cap.kind, exitCode: cap.exitCode }
if (cap.kind === 'ok') { const v = C.validateCapabilities(cap.envelope); out.capabilities.contract = v.ok ? 'accepted' : v.problems; out.capabilities.productVersion = v.facts.productVersion }
const projects = await c.cli.projectList(); out.projects = projects.kind === 'ok' ? (Array.isArray(projects.data) ? projects.data.length : Array.isArray(projects.data && projects.data.projects) ? projects.data.projects.length : 'shape-unknown') : projects.kind
const probe = createLimaRuntimeProbe({ instance: o.instance || 'sentry-linux', limactl: c.lima.limactl, limaHome: c.lima.limaHome, home })
out.guestProbe = await probe()
out.starts = c.stats().starts
console.log(JSON.stringify(out, null, 1))
process.exit(out.ready && out.capabilities.contract === 'accepted' && ['unset', '0'].includes(out.guestProbe.includeAllImport) && out.starts === 0 ? 0 : 1)

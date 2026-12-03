'use strict'

/**
 * Development demonstration of the Nexus Nova execution dashboard (NOT shipped, NOT a route of the host, NOT a production activation).
 *
 * It boots a REAL Controller (Nova Foundation, strategy router, N01–N04), the real feature verifier/ledger/repair controller and the Controller-owned lifecycle manager,
 * with the deterministic development doubles for the model and for the `sentry` executable, then serves the dashboard's real handlers and the REAL GUI task handler
 * (`createGuiTaskHandler` → the shared Task API) on 127.0.0.1. The only stand-in is the admission check (there is no DSH web server here).
 *
 *   node ui/nexus-controller/tools/nova-dashboard-dev.cjs live [port] [--findings=defect|speculative|clean] [--pace=<ms>]
 *        a fresh Controller: open the printed URL, submit a task in the page and watch the lifecycle (nothing is pre-run).
 *          defect       the first candidate has a strong defect: Sentry finds it, Nexus repairs it, the retest resolves it, the Controller accepts.
 *          speculative  the first candidate triggers speculative findings: the lifecycle stops at the operator gate and waits for your decision.
 *          clean        no finding.
 *   node ui/nexus-controller/tools/nova-dashboard-dev.cjs <accepted|acknowledged|escalated|inconclusive> [port]
 *        a finished history, produced by the real code paths, for inspecting the page.
 */

const http = require('node:http')
const F = require('../../../tests/lib/NovaUiFixtures.cjs')
const { createGuiTaskHandler } = require('../../../config/nexus/controller.cjs')
const dash = require('../lib/nova-dashboard.cjs')

const flag = (name, dflt) => { const a = process.argv.find((x) => x.startsWith('--' + name + '=')); return a ? a.split('=')[1] : dflt }

async function main() {
  const name = process.argv[2] || 'live'; const port = Number(process.argv[3] && /^\d+$/.test(process.argv[3]) ? process.argv[3] : 0)
  let c; let target = '#/'
  if (name === 'live') {
    const pace = Number(flag('pace', '700')); const findings = flag('findings', 'defect')
    c = await F.boot(F.scratchDir(), { noFeature: true, beforeStep: pace > 0 ? () => new Promise((r) => setTimeout(r, pace)) : undefined, gateTtlMs: 24 * 3600 * 1000 })
    if (findings === 'speculative') c.mode.first = 'exports.add = (a, b) => a + b // BUG:medium:speculative:style-nit\n'
    if (findings === 'clean') c.mode.first = 'exports.add = (a, b) => a + b\n'
  } else {
    const s = await F.run(F.scratchDir(), name); c = s.c; target = '#/feature/' + s.featureId
  }
  const gui = createGuiTaskHandler({ core: c.core, connection: { admit: () => ({}) } })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1').pathname
    if (url.startsWith('/nexus/tasks/v1/')) return void gui(req, res)
    if (dash.ROUTES.includes(url)) return void dash.handlerFor(url)(req, res)
    if (url === '/') { res.writeHead(302, { location: '/nexus/nova' }); return void res.end() }
    res.writeHead(404); res.end()
  })
  server.listen(port, '127.0.0.1', () => console.log('READY http://127.0.0.1:' + server.address().port + '/nexus/nova?workspace=' + encodeURIComponent(c.workspace) + target + ' scenario=' + name + ' workspace=' + c.workspace))
  const stop = async () => { server.close(); await c.core.dispose(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}
main().catch((e) => { console.error(e); process.exit(1) })

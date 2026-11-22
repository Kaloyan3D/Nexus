'use strict'

/**
 * Dev/verification server for the Nexus Nova execution dashboard (NOT shipped, NOT a route of the host).
 * It boots one deterministic scenario on the REAL Controller + Sentry verifier/ledger/repair (the P2 test doubles for the model and for the `sentry`
 * executable), then serves the dashboard's real handlers and the REAL GUI task handler (`createGuiTaskHandler` -> the shared Task API) on 127.0.0.1.
 * The only stand-in is the admission check (`connection.admit` always admits, because there is no DSH web server here).
 *   node ui/nexus-controller/tools/nova-dashboard-dev.cjs <accepted|acknowledged|escalated|inconclusive> [port]
 */

const http = require('node:http')
const path = require('node:path')
const F = require('../../../tests/lib/NovaUiFixtures.cjs')
const { createGuiTaskHandler } = require('../../../config/nexus/controller.cjs')
const dash = require('../lib/nova-dashboard.cjs')

async function main() {
  const name = process.argv[2] || 'accepted'; const port = Number(process.argv[3] || 0)
  const s = await F.run(F.scratchDir(), name)
  const gui = createGuiTaskHandler({ core: s.c.core, connection: { admit: () => ({}) } })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1').pathname
    if (url.startsWith('/nexus/tasks/v1/')) return void gui(req, res)
    if (dash.ROUTES.includes(url)) return void dash.handlerFor(url)(req, res)
    if (url === '/') { res.writeHead(302, { location: '/nexus/nova#/feature/' + s.featureId }); return void res.end() }
    res.writeHead(404); res.end()
  })
  server.listen(port, '127.0.0.1', () => console.log('READY http://127.0.0.1:' + server.address().port + '/nexus/nova#/feature/' + s.featureId + ' scenario=' + name + ' workspace=' + s.c.b.d.workspace))
  const stop = async () => { server.close(); await s.dispose(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}
main().catch((e) => { console.error(e); process.exit(1) })

'use strict'

/**
 * Nexus Nova execution dashboard — page assets and route handlers (host side of @nexus/controller).
 *
 * Served on four EXACT routes, each registered behind the same admission as every other /nexus/* route (`protect` in index.js: Host/Origin fence + token cookie):
 *   GET /nexus/nova          the page shell
 *   GET /nexus/nova/core.js  the pure renderer/merge core (also required by the tests)
 *   GET /nexus/nova/app.js   the client runtime (polling by cursor, reconnect, open-state, filters, the new-task form)
 *   GET /nexus/nova/app.css  the visual system
 * The page talks ONLY to the existing GUI task route `POST /nexus/tasks/v1/<operation>` (hello, novaTimeline, novaSubmit, novaRun): the same shared Task API and
 * principal derivation as the CLI. It has no other backend, writes nothing itself, and never reads a file, a socket or a log. Script and style are same-origin
 * assets (no inline code), enforced by a strict Content-Security-Policy.
 */

const fs = require('node:fs')
const path = require('node:path')

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8')

const CSS = `
:root{--bg:#0d1017;--panel:#141925;--panel2:#1a2030;--line:#262e42;--text:#e6e9f2;--muted:#8a93a8;--nexus:#7c8cff;--sentry:#2bc4a8;--repair:#f59e42;--controller:#b78cff;--ok:#4ade80;--warn:#fbbf24;--error:#f87171;--info:#60a5fa;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--radius:10px}
@media (prefers-color-scheme:light){:root{--bg:#f5f6fa;--panel:#fff;--panel2:#f0f2f8;--line:#d9deea;--text:#1b2133;--muted:#5d6682;--nexus:#4a5bd8;--sentry:#0f8f79;--repair:#c26a0a;--controller:#7a4fd6;--ok:#1a8f4a;--warn:#a46a00;--error:#c43030;--info:#2a68c4}}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
a{color:var(--nexus)}code,.mono{font-family:var(--mono);font-size:12px;word-break:break-all}.muted{color:var(--muted)}
#app{max-width:1180px;margin:0 auto;padding:0 20px 80px}
.topbar{display:flex;gap:16px;align-items:center;padding:14px 0;border-bottom:1px solid var(--line);margin-bottom:18px;position:sticky;top:0;background:var(--bg);z-index:5}
.topbar .brand{font-weight:700;letter-spacing:.02em}.topbar .live{margin-left:auto;font-size:12px;color:var(--muted)}.topbar .live::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--muted);margin-right:6px}
.topbar .live[data-state=live]::before{background:var(--ok)}.topbar .live[data-state=retry]::before{background:var(--warn)}.topbar .live[data-state=idle]::before{background:var(--info)}
#banner:not(:empty){background:#3a2a12;color:#ffd58a;border:1px solid #6b4a14;border-radius:var(--radius);padding:8px 12px;margin-bottom:12px}
.runhead{display:flex;flex-wrap:wrap;gap:12px 24px;justify-content:space-between;align-items:flex-end;margin-bottom:14px}.runhead h1{margin:2px 0 0;font-size:20px;line-height:1.3;max-width:760px}.eyebrow{margin:0;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em}
.runhead__chips{display:flex;gap:8px;align-items:center;flex-wrap:wrap;position:relative}.strategy summary{cursor:pointer;list-style:none}.popover{position:absolute;right:0;top:34px;z-index:4;width:min(520px,90vw);background:var(--panel2);border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px;box-shadow:0 12px 30px #0006}
.chip{display:inline-block;border-radius:999px;padding:1px 9px;font-size:12px;border:1px solid var(--line);background:var(--panel2);white-space:nowrap}.chip--big{font-size:13px;padding:3px 12px;font-weight:600}
.chip--ok{color:var(--ok);border-color:#1f6b3d}.chip--warn{color:var(--warn);border-color:#6b5414}.chip--error{color:var(--error);border-color:#7a2a2a}.chip--info{color:var(--info);border-color:#25477a}.chip--muted{color:var(--muted)}
.chip--lane-nexus{color:var(--nexus);border-color:var(--nexus)}.chip--lane-sentry{color:var(--sentry);border-color:var(--sentry)}.chip--lane-repair{color:var(--repair);border-color:var(--repair)}.chip--lane-controller{color:var(--controller);border-color:var(--controller)}
.toolbar{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:8px 12px;margin-bottom:8px}.toolbar button,.newtask button{background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:4px 12px;cursor:pointer}.toolbar button:hover,.newtask button:hover{border-color:var(--nexus)}
.filter{cursor:pointer;user-select:none}.filter--nexus{color:var(--nexus)}.filter--sentry{color:var(--sentry)}.filter--repair{color:var(--repair)}.filter--controller{color:var(--controller)}
.legend{display:flex;gap:8px;align-items:center;margin:6px 2px 14px;font-size:12px}
.timeline{display:flex;flex-direction:column;gap:12px;position:relative}.timeline::before{content:"";position:absolute;left:11px;top:6px;bottom:6px;width:2px;background:var(--line)}
.stage{margin-left:26px;border:1px solid var(--line);border-left:4px solid var(--muted);border-radius:var(--radius);background:var(--panel)}.stage::before{content:"";position:absolute;left:5px;width:14px;height:14px;border-radius:50%;background:var(--bg);border:3px solid var(--muted);margin-top:14px}
.stage--nexus{border-left-color:var(--nexus)}.stage--nexus::before{border-color:var(--nexus)}.stage--sentry{border-left-color:var(--sentry)}.stage--sentry::before{border-color:var(--sentry)}.stage--repair{border-left-color:var(--repair);background:linear-gradient(90deg,#f59e4212,transparent 40%),var(--panel)}.stage--repair::before{border-color:var(--repair)}.stage--controller{border-left-color:var(--controller)}.stage--controller::before{border-color:var(--controller)}
.stage>details>summary{display:flex;gap:10px;align-items:center;padding:10px 14px;cursor:pointer;list-style:none;flex-wrap:wrap}.stage>details>summary::-webkit-details-marker,.ev summary::-webkit-details-marker{display:none}
.stage__lane{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);min-width:70px}.stage__label{font-weight:600}.stage__meta{margin-left:auto;color:var(--muted);font-size:12px}.stage__body{padding:0 14px 12px}
.events{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}.ev{border-radius:8px;border-left:3px solid transparent}.ev:hover{background:var(--panel2)}.ev summary{display:flex;gap:8px;align-items:center;padding:4px 8px;cursor:pointer;list-style:none;flex-wrap:wrap}
.ev__time{font-family:var(--mono);font-size:11px;color:var(--muted);min-width:92px}.ev__title{flex:1;min-width:200px}.ev--nexus{border-left-color:var(--nexus)}.ev--sentry{border-left-color:var(--sentry)}.ev--repair{border-left-color:var(--repair)}.ev--controller{border-left-color:var(--controller)}
.sev--ok .ev__title{color:var(--ok)}.sev--error .ev__title{color:var(--error)}.sev--warn .ev__title{color:var(--warn)}
.ev--handoff{background:linear-gradient(90deg,#f59e4226,transparent 70%);border:1px solid #f59e4255;border-left:5px solid var(--repair);margin:6px 0}.ev--handoff .ev__title{font-weight:700;color:var(--repair)}.handoff-mark{color:var(--repair);font-size:18px;font-weight:700}
.ev--decision{background:#4ade8014;border:1px solid #1f6b3d;border-left:5px solid var(--ok);margin:6px 0}.ev--decision.sev--error{background:#f8717114;border-color:#7a2a2a;border-left-color:var(--error)}
.ev--tech{opacity:.78}#app:not(.show-tech) .ev--tech{display:none}
#app.hide-nexus .ev--nexus,#app.hide-sentry .ev--sentry,#app.hide-repair .ev--repair,#app.hide-controller .ev--controller{display:none}
.ev__body{margin:4px 0 8px 22px;padding:10px 12px;background:var(--panel2);border:1px solid var(--line);border-radius:8px}.ev__body h5{margin:10px 0 4px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}.rec{margin:10px 0 0;color:var(--muted);font-size:11px}
.kv{display:grid;grid-template-columns:max-content 1fr;gap:2px 14px;margin:4px 0}.kv dt{color:var(--muted)}.kv dd{margin:0;word-break:break-word}.untrusted{margin:0 0 6px;color:var(--warn);font-size:11px}
.agents{display:flex;flex-wrap:wrap;gap:8px;margin:2px 0 10px}.agent{display:flex;gap:8px;align-items:center;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:6px 10px}
.workers{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:10px;margin-top:10px}.worker{border:1px solid var(--line);border-radius:8px;padding:8px;background:var(--panel2)}.worker h4{margin:0 0 6px;font-size:13px;color:var(--nexus)}
.summary{margin-top:26px;background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:16px 18px}.summary h2{margin:0 0 10px;font-size:17px}.summary h3{margin:0 0 6px}.summary h4{margin:16px 0 6px;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
.decision{border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px;margin-bottom:12px}.decision--accepted{border-color:#1f6b3d;background:#4ade8010}.decision--refused{border-color:#7a2a2a;background:#f8717110}.decision--none{background:var(--panel2)}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:0 28px}.tbl{width:100%;border-collapse:collapse}.tbl th,.tbl td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--line);vertical-align:top}.tbl th{color:var(--muted);font-weight:500;font-size:12px}
.alert{border-radius:var(--radius);padding:8px 12px;margin:8px 0;border:1px solid var(--line)}.alert--warn{background:#3a2a1288;border-color:#6b4a14}.alert--error{background:#3a1616aa;border-color:#7a2a2a}.alert ul{margin:4px 0 0 18px;padding:0}
.runcard{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:10px 14px;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);margin:6px 0;text-decoration:none;color:var(--text)}a.runcard:hover{border-color:var(--nexus)}.runcard .muted{margin-left:auto}
.newtask{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:12px 16px;margin-bottom:18px}.newtask h2,section>h2{font-size:16px;margin:0 0 8px}.newtask form{display:grid;gap:10px;max-width:720px}.newtask label{display:grid;gap:4px;color:var(--muted)}.newtask input,.newtask textarea{background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px;font:inherit}
.btn,.gate button,.gate select{background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:4px 12px;cursor:pointer;font:inherit}.btn:hover,.gate button:hover{border-color:var(--nexus)}
.gate{background:linear-gradient(180deg,#fbbf2412,transparent 60%),var(--panel);border:1px solid #6b5414;border-left:5px solid var(--warn);border-radius:var(--radius);padding:14px 18px;margin-bottom:18px}.gate h2{margin:0 0 6px;font-size:17px}
.gfinding,.gesc,.gfeature{border:1px solid var(--line);border-radius:var(--radius);padding:10px 14px;margin:12px 0;background:var(--panel2)}.gfinding legend,.gesc legend,.gfeature legend{padding:0 6px;font-weight:600}
.gchoice{display:grid;gap:6px;margin-top:10px}.gchoice label{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.gate textarea{width:100%;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px;font:inherit}
.src{margin:6px 0;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px 10px;overflow:auto;font-family:var(--mono);font-size:12px;line-height:1.5}.src__path{display:block;color:var(--muted);margin-bottom:4px}.src__ln{display:block;white-space:pre}.src__ln b{color:var(--muted);display:inline-block;min-width:30px;font-weight:400}.src__ln--hit{background:#f8717122;border-left:3px solid var(--error);margin-left:-8px;padding-left:5px}
.gate fieldset{min-width:0;max-width:100%}.gate,.gate *{overflow-wrap:anywhere}.gate select{max-width:100%}.fgroup{list-style:none;padding-left:0}.fgroup li{margin:3px 0}
.rationale li{margin:2px 0}ul.mono,ul.assigned,ul.unresolved,ul.acks{padding-left:18px}
.activity-block{margin-top:14px;border-top:1px dashed var(--line);padding-top:8px}.activity-title{margin:0 0 8px;font-size:13px;color:var(--nexus)}.activity-title .muted{font-weight:400;font-size:12px}
.session{border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin:8px 0;background:var(--panel2)}.session__head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.session__head .muted{margin-left:auto;font-size:12px}.session__origin{margin:4px 0;font-size:12px}.session__reason{margin:4px 0;color:var(--warn)}
.act--error{border-left-color:var(--error);background:#f8717112}.act--error .ev__title{color:var(--error)}.act--ok{border-left-color:var(--ok)}.act--pending{border-left-color:var(--info)}.act--gap{border-left-color:var(--warn);background:#fbbf2412}.chip.origin{font-weight:600}
@media (max-width:640px){#app{padding:0 12px 60px}.ev__time{min-width:0}.stage__meta{margin-left:0}}
`

const APP_JS = `(function () {
  'use strict'
  var ND = window.NovaDashboard
  var app = document.getElementById('app'), main = document.getElementById('main'), gateEl = document.getElementById('gate'), activationEl = document.getElementById('activation'), banner = document.getElementById('banner'), live = document.getElementById('live')
  var S = { view: null, model: null, cursor: null, actCursor: null, actLimit: {}, sig: null, gateSig: null, timer: null, failures: 0, token: 0, userOpen: {}, hello: null }
  function rid() { return 'ui-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) }
  function call(op, input) {
    return fetch('/nexus/tasks/v1/' + op, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ schemaVersion: 1, requestId: rid(), input: input || {} }) })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() })
  }
  function setLive(state, text) { live.setAttribute('data-state', state); live.textContent = text }
  function say(text) { banner.textContent = text || '' }
  function parse() { var m = /^#\\/(feature|task)\\/([A-Za-z0-9_]+)$/.exec(location.hash || ''); return m ? { kind: m[1], id: m[2] } : { kind: 'index' } }
  function remember() { Array.prototype.forEach.call(main.querySelectorAll('details[data-key]'), function (d) { S.userOpen[d.getAttribute('data-key')] = d.open }) }
  function restore() { Array.prototype.forEach.call(main.querySelectorAll('details[data-key]'), function (d) { var k = d.getAttribute('data-key'); if (Object.prototype.hasOwnProperty.call(S.userOpen, k)) d.open = S.userOpen[k] }) }
  main.addEventListener('toggle', function (e) { var d = e.target; if (d && d.getAttribute && d.getAttribute('data-key')) S.userOpen[d.getAttribute('data-key')] = d.open }, true)
  function scrollKeep(fn) { var y = window.scrollY; fn(); window.scrollTo(0, y) }
  function applyFilters() {
    ;['nexus', 'sentry', 'repair', 'controller'].forEach(function (l) { var c = main.querySelector('[data-filter-lane="' + l + '"]'); app.classList.toggle('hide-' + l, !!c && !c.checked) })
    var t = main.querySelector('[data-filter-technical]'); app.classList.toggle('show-tech', !!t && t.checked)
  }
  main.addEventListener('change', function (e) { if (e.target.matches && (e.target.matches('[data-filter-lane]') || e.target.matches('[data-filter-technical]'))) { S.filters = filterState(); applyFilters() } })
  main.addEventListener('click', function (e) {
    var t = e.target
    if (t.matches && t.matches('[data-expand-all]')) Array.prototype.forEach.call(main.querySelectorAll('.stage > details'), function (d) { d.open = true })
    if (t.matches && t.matches('[data-resume]') && S.view && S.view.kind === 'feature') call('novaLifecycleResume', { featureId: S.view.id }).then(function (r) { say(r.ok ? '' : r.error.code + ': ' + r.error.message); clearTimeout(S.timer); tick() })
    if (t.matches && t.matches('[data-activity-more]') && S.model) { var sid = t.getAttribute('data-activity-more'); S.actLimit[sid] = (S.actLimit[sid] || 200) + 200; S.sig = null; draw(ND.renderRun(S.model, { activityLimit: S.actLimit })) }
    if (t.matches && t.matches('[data-export-evidence]') && S.model) {
      var blob = new Blob([JSON.stringify(ND.exportEvidence(S.model, new Date().toISOString()), null, 2)], { type: 'application/json' }), a = document.createElement('a')
      a.href = URL.createObjectURL(blob); a.download = 'nexus-nova-evidence-' + (S.view ? S.view.id : 'index') + '.json'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href) }, 1000)
    }
    if (t.matches && t.matches('[data-collapse-all]')) Array.prototype.forEach.call(main.querySelectorAll('.stage > details'), function (d) { d.open = false })
  })
  function filterState() { var f = { lanes: {}, tech: false }; Array.prototype.forEach.call(main.querySelectorAll('[data-filter-lane]'), function (c) { f.lanes[c.getAttribute('data-filter-lane')] = c.checked }); var t = main.querySelector('[data-filter-technical]'); f.tech = !!(t && t.checked); return f }
  function restoreFilters() { if (!S.filters) return; Object.keys(S.filters.lanes).forEach(function (l) { var c = main.querySelector('[data-filter-lane="' + l + '"]'); if (c) c.checked = S.filters.lanes[l] }); var t = main.querySelector('[data-filter-technical]'); if (t) t.checked = S.filters.tech }
  function draw(markup) { scrollKeep(function () { remember(); main.innerHTML = markup; restore(); restoreFilters(); applyFilters() }) }
  function setGate(markup, sig) {
    if (sig === S.gateSig) return
    if (sig && gateEl.querySelector('form') && gateEl.contains(document.activeElement)) return   // never throw away what is being typed
    S.gateSig = sig; gateEl.innerHTML = markup
  }
  function refreshGate(token, pending) {
    if (!pending) { setGate('', ''); return }
    call('novaGate', { featureId: S.view.id }).then(function (r) {
      if (token !== S.token) return
      if (r.ok && r.data.pending) setGate(ND.renderGate(r.data), r.data.gateId + ':' + r.data.expired); else setGate('', '')
    }).catch(function () { /* the timeline poll reports the connection problem */ })
  }
  function fnv(text) { var h1 = 0x811c9dc5, h2 = 0x01000193; for (var i = 0; i < text.length; i++) { h1 = Math.imul(h1 ^ text.charCodeAt(i), 16777619) >>> 0; h2 = Math.imul(h2 + text.charCodeAt(i), 2246822519) >>> 0 } return h1.toString(16) + h2.toString(16) }
  gateEl.addEventListener('submit', function (e) {
    var f = e.target; if (!f.matches || !f.matches('[data-gate-form]')) return; e.preventDefault()
    var out = f.querySelector('[data-gate-out]'), btn = f.querySelector('button[type=submit]'), gateId = gateEl.querySelector('[data-gate-id]').getAttribute('data-gate-id')
    var decisions = []
    Array.prototype.forEach.call(f.querySelectorAll('.gfinding'), function (fs, i) {
      var k = fs.getAttribute('data-finding-key'), v = f.elements['d' + i].value
      if (v === 'acknowledge') decisions.push({ findingKey: k, decision: 'acknowledge', verdict: f.elements['v' + i].value, reason: f.elements['r' + i].value.trim() })
    })
    Array.prototype.forEach.call(f.querySelectorAll('.gesc'), function (fs, i) {
      var v = f.elements['e' + i].value; if (v !== 'none') decisions.push({ decision: 'resolve-escalation', escalationIndex: Number(fs.getAttribute('data-escalation')), grantCycles: Number(v), reason: f.elements['er' + i].value.trim() })
    })
    if (f.elements.reject && f.elements.reject.checked) decisions.push({ decision: 'reject-feature', reason: f.elements.rejectReason.value.trim() })
    if (!decisions.length) { out.textContent = 'Nothing to record: choose “Accept as…”, resolve an escalation or reject the feature. Findings you keep open stay blocking.'; return }
    btn.disabled = true; out.textContent = 'Recording…'
    call('novaDecide', { featureId: S.view.id, gateId: gateId, idempotencyKey: 'ui-' + fnv(gateId + JSON.stringify(decisions)), decisions: decisions }).then(function (r) {
      btn.disabled = false
      if (!r.ok) { out.textContent = r.error.code + ': ' + r.error.message; if (/^GATE_(STALE|EXPIRED)$/.test(r.error.code) || r.error.code === 'NO_PENDING_GATE') { S.gateSig = null; refreshGate(S.token, true) } return }
      out.textContent = 'Recorded as ' + r.data.actor.operatorId + ' (receipt ' + r.data.receiptId + (r.data.replayed ? ', replay' : '') + '). The Controller is re-checking every gate.'
      S.gateSig = null; clearTimeout(S.timer); tick()
    }).catch(function (err) { btn.disabled = false; out.textContent = 'Request failed: ' + err.message + ' — retrying the same decision is safe (it is idempotent).' })
  })
  function schedule(ms) { clearTimeout(S.timer); S.timer = setTimeout(tick, ms) }
  function showActivation(hello) {
    var a = hello && hello.novaActivation, html = a ? ND.renderActivation(a) : ''
    if (activationEl.getAttribute('data-sig') === html) return
    activationEl.setAttribute('data-sig', html); activationEl.innerHTML = html
  }
  function refreshActivation() { call('hello', {}).then(function (r) { if (r.ok) showActivation(r.data) }).catch(function () {}) }
  function tick() {
    var view = S.view, token = S.token
    if (S.hello === null) { S.hello = true; refreshActivation() }
    if (!view || view.kind === 'index') return loadIndex(token)
    var input = view.kind === 'feature' ? { featureId: view.id } : { taskId: view.id }
    if (S.cursor) input.after = S.cursor
    input.activity = true; input.activityLimit = 300; if (S.actCursor) input.activityAfter = S.actCursor
    call('novaTimeline', input).then(function (r) {
      if (token !== S.token) return
      if (!r.ok) { say((r.error && r.error.code) + ': ' + (r.error && r.error.message)); setLive('retry', 'not available'); return schedule(8000) }
      S.failures = 0; say('')
      S.model = ND.merge(S.model, r.data); S.cursor = S.model.cursor; S.actCursor = S.model.activityCursor
      var sig = JSON.stringify([S.model.eventCount, S.model.stages, S.model.summary, S.model.activity.length, S.model.activitySessions.map(function (x) { return [x.sessionId, x.status, x.nextSeq, x.eventCount, x.reason, x.origin && x.origin.state] }), S.model.activityUnavailable]); if (sig !== S.sig) { S.sig = sig; draw(ND.renderRun(S.model, { activityLimit: S.actLimit })) }
      var term = ND.isTerminal(S.model.summary)
      if (S.view.kind === 'feature') refreshGate(token, S.model.summary.pendingDecision)
      setLive(term ? 'idle' : 'live', term ? 'Finished · history preserved' : 'Live · updated ' + new Date().toLocaleTimeString())
      schedule(S.model.activityTruncated ? 60 : term ? 20000 : 1500)   // more recorded activity is waiting: page through it at once (bounded per request)
    }).catch(function () { if (token !== S.token) return; S.failures += 1; say('Connection lost — showing the last known history; retrying…'); setLive('retry', 'reconnecting'); schedule(Math.min(30000, 1500 * Math.pow(2, S.failures))) })
  }
  function loadIndex(token) {
    Promise.all([call('hello', {}), call('novaTimeline', {})]).then(function (rs) {
      if (token !== S.token) return
      if (rs[0].ok) showActivation(rs[0].data)
      var nova = rs[0].ok && rs[0].data.nova ? rs[0].data.nova : { enabled: false, reason: rs[0].ok ? 'hello reports no Nova Foundation on this host.' : 'hello failed: ' + (rs[0].error && rs[0].error.message) }
      if (rs[0].ok && rs[0].data.novaActivation && !rs[0].data.novaActivation.active) nova = { enabled: false, reason: (rs[0].data.novaActivation.kind === 'production-activation' ? 'Production activation' : 'A development activation') + ' was requested on this host but refused (' + rs[0].data.novaActivation.reason + '). Nothing was enabled.' }
      if (!rs[1].ok) { say((rs[1].error && rs[1].error.code) + ': ' + (rs[1].error && rs[1].error.message)); return schedule(8000) }
      var sig = JSON.stringify([rs[1].data, nova]); if (sig !== S.sig) { S.sig = sig; draw(ND.renderIndex(rs[1].data, { nova: nova })); var w = new URLSearchParams(location.search).get('workspace'), wi = main.querySelector('[name=workspace]'); if (w && wi && !wi.value) wi.value = w }   // redraw only when the data changed: a half-typed form is never thrown away
      say(''); setLive('live', 'Updated ' + new Date().toLocaleTimeString()); schedule(5000)
    }).catch(function () { if (token !== S.token) return; S.failures += 1; say('Connection lost — retrying…'); setLive('retry', 'reconnecting'); schedule(Math.min(30000, 1500 * Math.pow(2, S.failures))) })
  }
  main.addEventListener('submit', function (e) {
    var f = e.target; if (!f.matches || !f.matches('[data-newtask]')) return; e.preventDefault()
    var out = f.querySelector('[data-newtask-out]'), b = f.querySelector('button'); b.disabled = true; out.textContent = 'Submitting to the Controller…'
    var key = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : rid()
    call('novaLifecycleStart', { idempotencyKey: 'ui-' + key, workspace: f.workspace.value.trim(), prompt: f.prompt.value }).then(function (s) {
      if (!s.ok) { out.textContent = s.error.code + ': ' + s.error.message; b.disabled = false; return }
      out.textContent = 'Accepted by the Controller. It owns the lifecycle and runs it in the background.'
      location.hash = '#/feature/' + s.data.featureId
    }).catch(function (err) { out.textContent = 'Request failed: ' + err.message; b.disabled = false })
  })
  function route() { clearTimeout(S.timer); S.token += 1; S.view = parse(); S.model = null; S.cursor = null; S.actCursor = null; S.actLimit = {}; S.sig = null; S.failures = 0; main.textContent = 'Loading…'; setGateNow(); tick() }
  function setGateNow() { S.gateSig = null; gateEl.innerHTML = '' }
  window.addEventListener('hashchange', route)
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { clearTimeout(S.timer); tick() } })
  route()
})()
`

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Nexus Nova — executions</title><link rel="stylesheet" href="/nexus/nova/app.css"></head>
<body><div id="app"><nav class="topbar" aria-label="Nexus Nova"><span class="brand">Nexus Nova</span><a href="#/">Executions</a><span class="live" id="live" data-state="idle" role="status" aria-live="polite">Loading…</span></nav><div id="activation" role="note"></div><div id="banner" role="alert"></div><div id="gate"></div><div id="main">Loading…</div></div><script src="/nexus/nova/core.js"></script><script src="/nexus/nova/app.js"></script></body></html>
`

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const ASSETS = Object.freeze({
  '/nexus/nova': () => ({ type: 'text/html; charset=utf-8', body: HTML }),
  '/nexus/nova/core.js': () => ({ type: 'text/javascript; charset=utf-8', body: read('nova-dashboard-core.cjs') }),
  '/nexus/nova/app.js': () => ({ type: 'text/javascript; charset=utf-8', body: APP_JS }),
  '/nexus/nova/app.css': () => ({ type: 'text/css; charset=utf-8', body: CSS }),
})
const ROUTES = Object.freeze(Object.keys(ASSETS))

/** The handler of ONE exact route. GET/HEAD only; every response is no-store, nosniff and carries the strict CSP. */
function handlerFor(route) {
  const asset = ASSETS[route]
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }); res.end(); return }
    const a = asset()
    res.writeHead(200, { 'content-type': a.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': CSP, 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' })
    res.end(req.method === 'HEAD' ? undefined : a.body)
  }
}

module.exports = { ROUTES, handlerFor, CSP, ASSETS, CSS, APP_JS, HTML }

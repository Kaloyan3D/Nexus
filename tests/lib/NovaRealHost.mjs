// NovaRealHost.mjs — TEST-ONLY driver of the REAL Nexus execution for the qualification: one real DSH `web` host (real EMv2 Muse agent loop, real tools, real
// sessions) with the Nova Foundation + Nova Simple adapter attached (tests/lib/NovaSimpleDevHost.mjs), driven over its stdin/stdout ops. Derived from
// tests/live/NexusNovaSimple.Live.mjs (the existing live campaign) so that "a real Nexus execution" means exactly the thing that campaign already exercises.
//
//   scripted (live=false): the host's scripted model, egress blocked, NO provider and NO credential: a SYNTHETIC wiring self-test, labelled as such.
//   live (live=true):      the real model through the host's own provider path. The credential is handed to the child process ENVIRONMENT only
//                          (never argv, never a file); `.credentials.yaml` of the source install is deliberately NOT copied into the scratch data root.
//
// It provides (1) the host lifecycle, (2) an owner HTTP client, and (3) a Nova FACADE for the Controller-owned repair lifecycle (sentry-repair.cjs):
// `runRepairTask` = submit → run → N03 verify (the project's OWN smoke check, never the independent acceptance) → freeze the workspace as a candidate.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const SKIP_DATA = new Set(['sessions', 'logs', 'aih-state.json', 'routing', 'nexus', '.credentials.yaml'])
const TREE_SKIP = (rel) => rel.split(path.sep).some((part) => part === '.git' || part === '.ai-harness' || part === 'node_modules' || part === '.dsh')

export function preflightRoot(nexusRoot) {
  const need = ['app', 'runtime', 'data', 'config', 'scripts', 'tests/lib/NovaSimpleDevHost.mjs']
  const missing = need.filter((rel) => !fs.existsSync(path.join(nexusRoot || '/nonexistent', rel)))
  return { ok: missing.length === 0, missing }
}

/** Start the host. `apiKey` is only ever placed in the child's environment. */
export async function startNovaHost({ nexusRoot, live, apiKey, route, shell = true, extraEnv = {}, timeoutMs = 180000 }) {
  const pre = preflightRoot(nexusRoot); if (!pre.ok) throw new Error('the Nexus host root is incomplete (missing: ' + pre.missing.join(', ') + ')')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-qual-nexushost-'))
  const installRoot = path.join(scratch, 'install'); fs.mkdirSync(installRoot)
  for (const entry of fs.readdirSync(nexusRoot)) if (entry !== 'data') fs.symlinkSync(path.join(nexusRoot, entry), path.join(installRoot, entry))
  fs.mkdirSync(path.join(scratch, 'tmp'))
  const dataRoot = path.join(installRoot, 'data'); fs.mkdirSync(dataRoot)
  for (const name of fs.readdirSync(path.join(nexusRoot, 'data'))) { if (SKIP_DATA.has(name)) continue; fs.cpSync(path.join(nexusRoot, 'data', name), path.join(dataRoot, name), { recursive: true }) }
  const home = path.join(scratch, 'home'); fs.mkdirSync(home); fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = qualification\n\temail = qualification@example.invalid\n[safe]\n\tdirectory = *\n[init]\n\tdefaultBranch = main\n')   // an isolated HOME: the host never sees the operator's home
  const env = { ...process.env, HOME: home, TMPDIR: path.join(scratch, 'tmp'), NOVA_DEV_LIVE: live ? '1' : '0', DSH_HOME: dataRoot, AIH_INSTALL_ROOT: installRoot, AIH_HOST_APP: path.join(nexusRoot, 'app'), AIH_PWSH_HOST: path.join(nexusRoot, 'runtime', 'pwsh', 'pwsh'), DEEPSEEK_API_KEY: 'probe-not-a-credential', ...extraEnv }
  delete env.NEXUS_IPC
  for (const name of ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY_REAL', 'ANTHROPIC_AUTH_TOKEN']) delete env[name]   // no other provider's credential may reach the host
  if (live) { if (!apiKey) throw new Error('live mode needs the credential'); env.OPENCODE_API_KEY = apiKey } else { delete env.OPENCODE_API_KEY; Object.assign(env, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }) }
  const child = spawn(process.execPath, [path.join(nexusRoot, 'tests', 'lib', 'NovaSimpleDevHost.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []; const waiters = []; let stderr = ''; let out = ''
  child.stdout.on('data', (chunk) => { out += chunk; let i; while ((i = out.indexOf('\n')) >= 0) { const line = out.slice(0, i); out = out.slice(i + 1); let m; try { m = JSON.parse(line) } catch { continue } lines.push(m); for (const w of waiters.splice(0)) w() } })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  const scrub = (t) => (apiKey ? String(t).split(apiKey).join('<redacted>') : String(t))
  async function next(predicate, ms = 60000) {
    const deadline = Date.now() + ms
    for (;;) {
      const i = lines.findIndex(predicate); if (i >= 0) return lines.splice(i, 1)[0]
      if (Date.now() > deadline) throw new Error('host message timeout; stderr: ' + scrub(stderr.slice(-1500)))
      await Promise.race([new Promise((r) => waiters.push(r)), new Promise((r) => setTimeout(r, 200)), exited])
      if (child.exitCode !== null || child.signalCode !== null) { const j = lines.findIndex(predicate); if (j >= 0) return lines.splice(j, 1)[0]; throw Object.assign(new Error('host exited; stderr: ' + scrub(stderr.slice(-1500))), { exited: true }) }
    }
  }
  const ready = await next((m) => m.type === 'ready', timeoutMs)
  let msgId = 0
  const ask = async (message, ms = 120000) => { const id = ++msgId; child.stdin.write(JSON.stringify({ ...message, id }) + '\n'); const r = await next((m) => m.type === 'result' && m.id === id, ms); return r.result }
  // owner HTTP client (launch-token cookie), as the app does
  const base = `http://127.0.0.1:${ready.port}/`
  const minted = await fetch(ready.authUrl, { redirect: 'manual' }); const cookie = (minted.headers.get('set-cookie') || '').split(';')[0]
  const headers = { 'content-type': 'application/json', cookie, origin: base.slice(0, -1) }
  const api = async (endpoint, args) => {
    const response = await fetch(base + 'api/' + endpoint, { method: 'POST', headers, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload: { args: { request: args } } }) })
    const text = await response.text(); let body; try { body = JSON.parse(text) } catch { body = { raw: text } }
    const result = body && body.result
    return { ok: Boolean(result && result.ok), code: result && result.error ? result.error.code : null, value: result && result.value }
  }
  const workspaces = new Map()
  async function registerWorkspace(dir) { if (workspaces.has(dir)) return workspaces.get(dir); const r = await api('workspace/create', { path: dir }); const id = r.value && r.value.workspace && r.value.workspace.workspaceId; if (!id) throw new Error('workspace registration failed: ' + (r.code || 'unknown')); workspaces.set(dir, id); return id }
  let configured = false
  async function configure({ dshWorkspaceId, extraChecks, inputBound = 24000, outputBound = 8192, sessionTimeoutMs = 15 * 60 * 1000 }) {
    const r = await ask({ op: 'configure', provider: route.provider, model: route.model, real: true, shell, dshWorkspaceId, extraChecks, sessionTimeoutMs, inputBound, outputBound })
    if (!r || r.ready !== true) throw new Error('the host did not become ready: ' + JSON.stringify(r).slice(0, 200)); configured = true; return r
  }
  async function stop() { try { if (child.exitCode === null && child.signalCode === null) { child.stdin.write('exit\n'); await Promise.race([exited, new Promise((r) => setTimeout(r, 15000))]); if (child.exitCode === null) child.kill('SIGKILL') } } catch { /* gone */ } fs.rmSync(scratch, { recursive: true, force: true }) }
  return { ask, api, registerWorkspace, configure, stop, scratch, get stderr() { return scrub(stderr) }, get configured() { return configured }, live, route }
}

// ── workspace ⇄ candidate helpers (candidates live in the runner's test-kit store) ─────────────────────────────────────────────────────────────
export function readTree(dir) {
  const out = {}
  const walk = (rel) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (TREE_SKIP(r)) continue; if (e.isDirectory()) walk(r); else if (e.isFile()) out[r] = fs.readFileSync(path.join(dir, r), 'utf8') } }
  walk('')
  return out
}
/** The real file modes of the workspace (octal strings, e.g. '644'), so a mode the agent changed is visible even though the frozen candidate carries text only. */
export function readModes(dir) {
  const out = {}
  const walk = (rel) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (TREE_SKIP(r)) continue; if (e.isDirectory()) walk(r); else if (e.isFile()) out[r] = (fs.statSync(path.join(dir, r)).mode & 0o777).toString(8) } }
  walk('')
  return out
}
export function writeTree(dir, files) {
  const want = new Set(Object.keys(files))
  for (const rel of Object.keys(readTree(dir))) if (!want.has(rel)) fs.rmSync(path.join(dir, rel), { force: true })
  for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
}

/** The project's own smoke test as an N03 deterministic check (cwd = workspace). It passes on the defective project BY DESIGN: it is never the judge of correctness. */
export const SMOKE_CHECK = { kind: 'test', version: '1', argv: [process.execPath, '-e', "const r=require('child_process').spawnSync(process.execPath,['test/smoke.test.js'],{stdio:'pipe'});if(r.status!==0){process.stderr.write(String(r.stderr));process.exit(1)};console.log('TESTS DONE: 1 passed')"], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }

/**
 * The Nova facade of sentry-repair.cjs over the real host.
 * @param {object} o host, store (the runner's candidate store), dir (the workspace the host edits), hostTasks (Map: taskId → meta for the shadow-like verifier),
 *   scriptFor (scripted mode only: ({brief, dir}) → scripted model steps), attemptId (() => id), checkId, onUsage (taskView) => void
 */
export function createHostNovaFacade({ host, store, dir, hostTasks, scriptFor, attemptId, checkId = 'accept-smoke', onUsage, scripted }) {
  const asBudget = (b) => ({ engineerRequests: Math.max(1, (b && b.totalRequests ? b.totalRequests : 17) - 1), engineerTokens: Math.max(20000, (b && b.totalTokens ? b.totalTokens : 220000) - 20000), reviewerRequests: 1, reviewerTokens: 20000 })
  const candidateOf = () => store.candidate(readTree(dir))
  function restoreTo(headCandidate) { const open = store.open(headCandidate); const files = {}; for (const e of open.manifest.entries) if (!e.deleted && e.mode !== '120000') files[e.path] = open.readBlob(e.blob).toString('utf8'); writeTree(dir, files); return { ok: true } }
  const classify = (r) => { const t = JSON.stringify(r && r.error ? r.error : r || {}); return /budget/i.test(t) ? 'budget-exceeded' : 'failed' }
  return Object.freeze({
    async runRepairTask({ brief, budget, timeMs, key, onTask, headCandidate }) {
      restoreTo(headCandidate); const modesBefore = readModes(dir)
      const wsId = await host.registerWorkspace(dir)
      if (!host.configured) await host.configure({ dshWorkspaceId: wsId, extraChecks: { [checkId]: SMOKE_CHECK } })
      if (scripted) await host.ask({ op: 'scriptNext', steps: scriptFor({ brief, dir }) })
      const created = await host.ask({ op: 'newTaskIn', key, workspace: dir, dshWorkspaceId: wsId, prompt: brief.text, budget: asBudget(budget) })
      if (!created || !created.taskId) return { status: classify(created), reason: 'submit:' + JSON.stringify(created && created.error ? created.error : created).slice(0, 140) }
      const taskId = created.taskId; onTask({ taskId })
      const run = await host.ask({ op: 'run', taskId, expectedRevision: created.revision }, Math.max(60000, (timeMs || 600000) + 60000))
      if (run && run.error) { const view = await host.ask({ op: 'task', taskId }); if (onUsage) await onUsage(view, taskId); return { status: classify(run), reason: 'run:' + JSON.stringify(run.error).slice(0, 140), taskId } }
      const verify = await host.ask({ op: 'verify', taskId, expectedRevision: run.revision, checks: [checkId] })
      const view = await host.ask({ op: 'task', taskId }); if (onUsage) await onUsage(view, taskId)
      if (!verify || verify.error || verify.verdict !== 'passed') return { status: classify(verify), reason: 'n03:' + String(verify && (verify.verdict || (verify.error && verify.error.code))).slice(0, 80), taskId }
      const candidate = candidateOf()
      const modesAfter = readModes(dir); const modeDivergence = Object.keys({ ...modesBefore, ...modesAfter }).filter((p) => modesBefore[p] !== modesAfter[p]).map((p) => ({ path: p, before: modesBefore[p] || null, after: modesAfter[p] || null }))
      hostTasks.set(taskId, { attemptId: attemptId(), candidate, workspaceModes: { before: modesBefore, after: modesAfter, changed: modeDivergence }, verdictDigest: sha256(JSON.stringify({ taskId, verdict: verify.verdict, review: verify.reviewDisposition || null })), prompt: brief.text })
      return { status: 'ready', taskId, candidate, usage: null }
    },
    async complete({ taskId }) {
      const st = await host.ask({ op: 'task', taskId }); const r = await host.ask({ op: 'complete', taskId, expectedRevision: st.revision })
      return r && r.error ? { ok: false, code: r.error.code, message: String(r.error.message || '').slice(0, 120) } : { ok: true }
    },
    async cancel({ taskId }) { const st = await host.ask({ op: 'task', taskId }); await host.ask({ op: 'cancel', taskId, expectedRevision: st.revision }) },
    async restore({ headCandidate }) { return restoreTo(headCandidate) },
  })
}

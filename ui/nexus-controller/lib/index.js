// @nexus/controller — host half: read-only controller-state adapter.
//
// Registers ONE exact HTTP route on the official webServer registry:
//
//   GET /nexus/controller.json?session=<sessionId>
//
// The handler reads REAL Nexus controller state (task ledger, session
// bindings, routing state, routing decisions, launcher state, git) through
// the pure adapter in status.cjs and returns a small normalized JSON
// snapshot. It is strictly read-only: no route writes anything, no state is
// mutated, and every read is fail-closed (missing/corrupt sources degrade to
// null rather than erroring).
//
// Profiles without a webServer (tui, headless) load this row harmlessly:
// the route half is bound through Cordis lifecycle injection, so it only
// ever activates once the webServer service is available — and if the
// service arrives AFTER this plugin starts (composition ordering), the
// injection resolves then, instead of being lost to a one-time lookup.
import { readFileSync, statSync, writeFileSync, unlinkSync, mkdirSync, accessSync, constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import status from './status.cjs'
import detail from './detail.cjs'
import gate from './gate.cjs'
import engineering from './engineering.cjs'
import registryAdapter from './registry.cjs'
import novaDashboard from './nova-dashboard.cjs'

const name = 'nexus-controller'

const GIT_TTL_MS = 10000
const SETTINGS_TTL_MS = 10000

function createSingleFlight(keyOf = (value) => String(value)) {
  const flights = new Map()
  return function runSingleFlight(value, operation) {
    const key = keyOf(value)
    const existing = flights.get(key)
    if (existing) return existing
    const run = Promise.resolve().then(operation)
    flights.set(key, run)
    run.finally(() => {
      if (flights.get(key) === run) flights.delete(key)
    }).catch(() => {})
    return run
  }
}


/**
 * DSH 0.2.x has no server-wide authentication: only /api and the app shell are
 * behind the per-process Web token (dsh-client-connection). Routes a plugin
 * registers on webServer are the plugin's own responsibility, and these routes
 * read controller state and take operator actions (gate decisions, profile
 * changes, workspace registration, provider/credential-connection management).
 * Every route therefore requires the same admission as /api: the Host/Origin
 * fence plus the token-derived browser cookie, via ctx.connection.admit().
 * Fail closed: without the connection service no request is served.
 */
function protect(webCtx, handler) {
  return (req, res) => {
    const connection = webCtx.connection
    const verdict = connection && typeof connection.admit === 'function' ? connection.admit(req) : { rejection: 503 }
    if (verdict && 'rejection' in verdict) {
      res.writeHead(verdict.rejection, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: verdict.rejection === 503 ? 'connection-service-unavailable' : 'not-admitted' }))
      return undefined
    }
    // P2-B2B: every mutating Nexus route asks the host Controller first
    // (managed sessions are operated only through the task API; host registry
    // mutations are refused while a managed task is live or pending).
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const route = routeVerdict(webCtx, new URL(req.url || '/', 'http://nexus.invalid').pathname, {})
      if (!route.allowed) { refuseRoute(res, route.reason); return undefined }
    }
    return handler(req, res)
  }
}

/** Controller verdict for one Nexus route; no Controller service => legacy behavior. */
function routeVerdict(webCtx, route, input) {
  let controller
  try { controller = webCtx.get('nexusController') } catch { controller = undefined }
  if (!controller) return { allowed: true, reason: null }
  if (typeof controller.routeVerdict !== 'function') return { allowed: false, reason: 'nexus-controller-incompatible' }
  try { return controller.routeVerdict(route, input) } catch { return { allowed: false, reason: 'nexus-route-guard-failed' } }
}

function refuseRoute(res, reason) {
  res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ ok: false, error: reason }))
}

function apply(ctx) {
  // Cordis lifecycle injection: starts this callback once the webServer
  // service is available (immediately, or later when the service appears).
  // Without the service the callback never runs — the plugin stays inert.
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    // Phase 3.2.5: the LIVE runtime data root (DSH_HOME) owns install-root
    // identity — the same precedence as the controller bridge and the
    // engineering profile layer. AIH_INSTALL_ROOT stays the fallback for
    // tooling that runs without the DSH runtime; when both are set they are
    // set consistently by the aih entrypoints, and when they disagree the
    // DSH runtime root must win so the UI reads the same data plane the
    // controller writes.
    const configuredRoot = process.env.DSH_HOME
      ? dirname(resolve(process.env.DSH_HOME))
      : (process.env.AIH_INSTALL_ROOT || '')
    if (!configuredRoot) throw new Error('Nexus install root is unavailable; launch through the repo-local aih entrypoint.')
    const installRoot = resolve(configuredRoot)
    const dataRoot = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(installRoot, 'data')
    const resolveWorkspaceSingleFlight = createSingleFlight((workspacePath) => {
      const canonical = resolve(String(workspacePath || ''))
      return process.platform === 'win32' ? canonical.toLowerCase() : canonical
    })
    // Platform-aware PowerShell host (mirror of scripts/Platform.ps1
    // Get-AihPowerShellHost): Windows keeps powershell.exe; POSIX prefers the
    // AIH_PWSH_HOST override, the setup.sh-pinned runtime/pwsh/pwsh, then a
    // system pwsh on PATH.
    const pwshHost = (() => {
      if (process.platform === 'win32') return 'powershell.exe'
      if (process.env.AIH_PWSH_HOST) return process.env.AIH_PWSH_HOST
      const pinned = join(installRoot, 'runtime', 'pwsh', 'pwsh')
      try { accessSync(pinned, constants.X_OK); return pinned } catch { /* fall through */ }
      return 'pwsh'
    })()
    const settingsPath = join(dataRoot, 'nexus-settings.yaml')
    const statePath = join(dataRoot, 'aih-state.json')

  // js-yaml resolves through the app closure (the same pattern
  // scripts/Read-Verification.mjs uses); absent it, model display names fall
  // back to prettified model ids. Fail-closed either way.
  let loadYaml = null
  try {
    const requireFromApp = createRequire(join(installRoot, 'app', 'package.json'))
    loadYaml = requireFromApp('js-yaml')
  } catch {
    loadYaml = null
  }

  const gitCache = new Map()
  const gitFilesCache = new Map()
  const settingsCache = { at: 0, value: null }
  const detailCache = new Map() // sessionId -> { key, at, value } (mtime-keyed)


  function execGit(command, args, options) {
    return new Promise((resolvePromise, reject) => {
      execFile(command, args, options, (error, stdout) => {
        if (error) reject(error)
        else resolvePromise({ stdout })
      })
    })
  }

  /** Read-only git summary, cached per workspace (GIT_TTL_MS). */
  async function gitSummary(workspace) {
    if (!workspace) return null
    const now = Date.now()
    const cached = gitCache.get(workspace)
    if (cached && now - cached.at < GIT_TTL_MS) return cached.value
    const value = await status.collectGitSummary(workspace, execGit)
    gitCache.set(workspace, { at: now, value })
    return value
  }

  /** Read-only per-file git detail, cached per workspace (GIT_TTL_MS). */
  async function gitFiles(workspace) {
    if (!workspace) return null
    const now = Date.now()
    const cached = gitFilesCache.get(workspace)
    if (cached && now - cached.at < GIT_TTL_MS) return cached.value
    const value = await detail.collectGitFiles(workspace, execGit)
    gitFilesCache.set(workspace, { at: now, value })
    return value
  }

  /** Model display-name map from data/settings.yaml, cached. */
  function modelNames() {
    const now = Date.now()
    if (settingsCache.value !== null && now - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value
    const map = {}
    if (loadYaml) {
      try {
        const document = loadYaml.load(readFileSync(settingsPath, 'utf8'))
        const providers = document && document['llm-pi-ai'] && document['llm-pi-ai'].providers
        if (providers && typeof providers === 'object') {
          for (const [providerId, provider] of Object.entries(providers)) {
            if (!provider || typeof provider !== 'object' || !Array.isArray(provider.models)) continue
            for (const model of provider.models) {
              if (model && typeof model.id === 'string' && typeof model.name === 'string') {
                map[providerId + '/' + model.id] = model.name
              }
            }
          }
        }
      } catch {
        /* corrupt settings: fall back to prettified ids */
      }
    }
    settingsCache.value = map
    settingsCache.at = now
    return map
  }

  const handler = async (req, res) => {
    const generatedAtUtc = new Date().toISOString()
    let body
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const sessionId = (url.searchParams.get('session') || '').trim()
      const snapshot = await status.buildControllerSnapshot({
        dataRoot,
        sessionId,
        settingsPath,
        statePath,
        profilesPath: join(installRoot, 'config', 'engineering-profiles.json'),
        customProfilesPath: join(dataRoot, 'custom-engineering-profile.json'),
        policyPath: join(installRoot, 'config', 'routing-policy.json'),
        registryPath: join(installRoot, 'config', 'model-registry.json'),
        modelNames: modelNames(),
        gitSummary,
        nowUtc: () => generatedAtUtc,
      })
      body = JSON.stringify(snapshot)
    } catch {
      body = JSON.stringify({
        schemaVersion: 1,
        generatedAtUtc,
        state: 'idle',
        binding: null,
        task: null,
        execution: null,
        review: null,
        controller: null,
        git: null,
        error: 'controller-state-unavailable',
      })
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  // Files that feed the detail snapshot, per bound session. mtime-keyed so
  // the (immutable-history) snapshot is only recomputed when a source changes.
  function detailSourceKey(workspace, taskId, sessionId) {
    const binding = bindingOf(sessionId)
    const taskInstanceId = binding && typeof binding.taskInstanceId === 'string' && binding.taskInstanceId !== ''
      ? binding.taskInstanceId
      : null
    const paths = [
      join(dataRoot, 'routing', 'session-bindings.json'),
      join(dataRoot, 'routing', 'decisions.jsonl'),
      // TASK-0005: the cache key follows the generation-aware state file name.
      join(dataRoot, 'routing', 'states', status.routingStateFileName(workspace, binding?.preset || 'aih-engineering', taskId, taskInstanceId)),
      join(workspace, '.ai-harness', 'state', 'tasks.json'),
      join(workspace, '.ai-harness', 'state', 'decisions.jsonl'),
      join(workspace, '.ai-harness', 'runs', taskId, 'attempts.jsonl'),
      join(workspace, '.ai-harness', 'runs', taskId, 'evidence.json'),
      join(workspace, '.ai-harness', 'runs', taskId, 'review-packet.json'),
      join(workspace, '.ai-harness', 'runs', taskId, 'review-result.json'),
      join(dataRoot, 'completion', 'gates.jsonl'),
      join(dataRoot, 'completion', 'gate-actions.jsonl'),
      statePath,
    ]
    let key = sessionId
    for (const filePath of paths) {
      try {
        key += '|' + filePath + ':' + statSync(filePath).mtimeMs
      } catch {
        key += '|' + filePath + ':missing'
      }
    }
    return key
  }

  function bindingOf(sessionId) {
    const document = readJsonSafeSync(join(dataRoot, 'routing', 'session-bindings.json'))
    if (!document) return null
    return status.bindingsOf(document)[String(sessionId || '')] || null
  }

  function readJsonSafeSync(filePath) {
    try {
      const text = readFileSync(filePath, 'utf8')
      return text.trim() === '' ? null : JSON.parse(text)
    } catch {
      return null
    }
  }

  const detailHandler = async (req, res) => {
    const generatedAtUtc = new Date().toISOString()
    let body
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const sessionId = (url.searchParams.get('session') || '').trim()
      const binding = bindingOf(sessionId)
      if (!binding || !binding.workspace || !binding.taskId) {
        body = JSON.stringify({
          schemaVersion: 1,
          generatedAtUtc,
          state: 'idle',
          binding: null,
          task: null,
          execution: null,
          routingHistory: [],
          lifecycle: [],
          attempts: [],
          verification: { status: 'not-run', passed: 0, failed: 0, skipped: 0, total: 0, checks: [], artifactPath: null, artifactPresent: false, source: null },
          failures: { current: null, signatures: [], sameFailureCount: null },
          reviews: { codexCalls: 0, reviewRequired: false, decisions: [], result: null, packet: null },
          git: { summary: null, files: null },
          controller: null,
        })
      } else {
        const workspace = String(binding.workspace)
        const taskId = String(binding.taskId)
        const key = detailSourceKey(workspace, taskId, sessionId)
        const cached = detailCache.get(sessionId)
        const now = Date.now()
        if (cached && cached.key === key && now - cached.at < 60000) {
          body = JSON.stringify(cached.value)
        } else {
          const snapshot = await detail.buildDetailSnapshot({
            dataRoot,
            sessionId,
            statePath,
            profilesPath: join(installRoot, 'config', 'engineering-profiles.json'),
            customProfilesPath: join(dataRoot, 'custom-engineering-profile.json'),
            modelNames: modelNames(),
            gitSummary: await gitSummary(workspace),
            gitFiles: await gitFiles(workspace),
            nowUtc: () => generatedAtUtc,
          })
          if (!snapshot) {
            body = JSON.stringify({
              schemaVersion: 1,
              generatedAtUtc,
              state: 'idle',
              binding: null,
              task: null,
              execution: null,
              routingHistory: [],
              lifecycle: [],
              attempts: [],
              verification: { status: 'not-run', passed: 0, failed: 0, skipped: 0, total: 0, checks: [], artifactPath: null, artifactPresent: false, source: null },
              failures: { current: null, signatures: [], sameFailureCount: null },
              reviews: { codexCalls: 0, reviewRequired: false, decisions: [], result: null, packet: null },
              git: { summary: null, files: null },
              controller: null,
            })
          } else {
            detailCache.set(sessionId, { key, at: now, value: snapshot })
            body = JSON.stringify(snapshot)
          }
        }
      }
    } catch {
      body = JSON.stringify({
        schemaVersion: 1,
        generatedAtUtc,
        error: 'control-room-unavailable',
      })
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  }

    // ── operator gate action (TASK-0004) ────────────────────────────────
    // The browser NEVER mutates controller state directly: it sends
    // identifiers only ({sessionId, gateId, actionId, requestId}) and the
    // server validates the gate is current, the action is advertised, and
    // the requestId is not a replay. Duplicate submissions can therefore
    // never double-transition a gate (requestId idempotency + open-status
    // guard). Serialized through one in-process promise chain.
    let gateMutationChain = Promise.resolve()
    function withGateMutex(task) {
      const run = gateMutationChain.then(task, task)
      gateMutationChain = run.catch(() => {})
      return run
    }

    function readJsonBody(req) {
      return new Promise((resolvePromise) => {
        let text = ''
        req.on('data', (chunk) => { text += chunk })
        req.on('end', () => {
          try { resolvePromise(JSON.parse(text)) } catch { resolvePromise(null) }
        })
        req.on('error', () => resolvePromise(null))
      })
    }

    function execPowerShell(args) {
      return new Promise((resolvePromise) => {
        execFile(pwshHost, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(installRoot, 'scripts', 'Task.ps1'), ...args], { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
          if (error) { resolvePromise(null); return }
          try { resolvePromise(JSON.parse((stdout || '').trim())) } catch { resolvePromise(null) }
        })
      })
    }

    /** Exec the EngineeringProfile.ps1 controller CLI (same shape as
     *  execPowerShell; free-form payloads travel via a UTF-8 payload file,
     *  never argv — identical to the Task.ps1 contract). */
    function execEngineeringProfile(args) {
      return new Promise((resolvePromise) => {
        execFile(pwshHost, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(installRoot, 'scripts', 'EngineeringProfile.ps1'), ...args], { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
          if (error) { resolvePromise(null); return }
          try { resolvePromise(JSON.parse((stdout || '').trim())) } catch { resolvePromise(null) }
        })
      })
    }

    function writePayloadFile(payload) {
      mkdirSync(join(dataRoot, 'tmp'), { recursive: true })
      const payloadPath = join(dataRoot, 'tmp', 'aih-engineering-payload-' + randomUUID() + '.json')
      writeFileSync(payloadPath, JSON.stringify(payload), 'utf8')
      return payloadPath
    }

    /** GET  /nexus/engineering-profile.json — read-only editor state. */
    const engineeringHandler = async (req, res) => {
      const respond = (statusCode, body) => {
        res.writeHead(statusCode, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') {
        respond(405, { ok: false, error: 'method-not-allowed' })
        return
      }
      try {
        const profileContract = await execEngineeringProfile(['-Action', 'get', '-InstallRoot', installRoot])
        if (!profileContract || profileContract.schemaVersion !== 1 || !profileContract.engineAgentPresets || !Object.hasOwn(profileContract, 'preferredRoute')) {
          respond(503, { ok: false, error: 'engineering-route-contract-unavailable' })
          return
        }
        const state = engineering.buildEngineeringProfileState({
          installRoot,
          dataRoot,
          settingsPath,
          profilesPath: join(installRoot, 'config', 'engineering-profiles.json'),
          registryPath: join(installRoot, 'config', 'model-registry.json'),
          customProfilePath: join(dataRoot, 'custom-engineering-profile.json'),
          profileContract,
          nowUtc: () => new Date().toISOString(),
        })
        respond(200, state)
      } catch {
        respond(500, { ok: false, error: 'engineering-state-failed' })
      }
    }

    /** POST /nexus/engineering-profile.json — validated editor actions.
     *  Only two bounded actions: select (preferred profile) and save-custom
     *  (persist operator role bindings). The browser sends identifiers +
     *  bindings; the controller validates authoritatively and writes
     *  atomically. Never edits config files or ledgers in the browser. */
    const engineeringActionHandler = async (req, res) => {
      const respond = (statusCode, body) => {
        res.writeHead(statusCode, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'POST') {
        respond(405, { ok: false, error: 'method-not-allowed' })
        return
      }
      const request = await readJsonBody(req)
      if (!request) {
        respond(400, { ok: false, error: 'invalid-json-body' })
        return
      }
      const action = String(request.action || '')
      if (action !== 'select' && action !== 'save-custom') {
        respond(422, { ok: false, error: 'unknown-action' })
        return
      }
      let payloadPath = null
      try {
        let result
        if (action === 'select') {
          const profileId = String(request.profileId || '').trim()
          if (profileId === '') {
            respond(422, { ok: false, error: 'missing-profile-id' })
            return
          }
          result = await execEngineeringProfile(['-Action', 'select', '-ProfileId', profileId])
        } else {
          const roles = request.roles
          const shapeError = engineering.validateSaveCustomPayload(roles, null)
          if (shapeError) {
            respond(422, { ok: false, error: shapeError })
            return
          }
          payloadPath = writePayloadFile({ roles })
          result = await execEngineeringProfile(['-Action', 'save-custom', '-PayloadFile', payloadPath])
        }
        if (!result) {
          respond(500, { ok: false, error: action === 'select' ? 'select-failed' : 'save-custom-failed' })
          return
        }
        if (result.ok === false) {
          respond(422, { ok: false, error: String(result.error || 'controller-rejected') })
          return
        }
        respond(200, result)
      } catch {
        respond(500, { ok: false, error: 'engineering-action-failed' })
      } finally {
        if (payloadPath) { try { unlinkSync(payloadPath) } catch { /* best-effort cleanup */ } }
      }
    }

    const gateHandler = async (req, res) => {
      const respond = (statusCode, body) => {
        res.writeHead(statusCode, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'POST') {
        respond(405, { ok: false, error: 'method-not-allowed' })
        return
      }
      const request = await readJsonBody(req)
      if (!request) {
        respond(400, { ok: false, error: 'invalid-json-body' })
        return
      }
      const sessionId = String(request.sessionId || '')
      const gateId = String(request.gateId || '')
      const actionId = String(request.actionId || '')
      const requestId = String(request.requestId || '')
      if (!sessionId || !gateId || !actionId || !requestId) {
        respond(400, { ok: false, error: 'missing-identifier' })
        return
      }
      const managedRoute = routeVerdict(webCtx, '/nexus/gate-action.json', { sessionId })
      if (!managedRoute.allowed) { refuseRoute(res, managedRoute.reason); return }
      const binding = bindingOf(sessionId)
      try {
        const outcome = await withGateMutex(() => {
          const validation = gate.validateGateAction(dataRoot, binding, { sessionId, gateId, actionId, requestId })
          if (!validation.ok) {
            if (validation.replay) return { kind: 'replay' }
            const statusCode = validation.error === 'gate-stale' || validation.error === 'gate-not-waiting' ? 409 : (validation.error === 'action-not-allowed' || validation.error === 'action-not-advertised' ? 422 : 404)
            return { kind: 'error', statusCode, error: validation.error }
          }
          const resolvedGate = gate.resolveGate(dataRoot, binding, validation.gate, actionId, requestId)
          let completion = null
          if (actionId === 'approve') {
            // The ONLY bounded controller transition for approval: attempt
            // completion with the review passed (fails closed when
            // verification or criteria are not met). TASK-0005: the completion
            // is instance-guarded to the bound lifecycle generation.
            const completeArgs = ['-Action', 'complete', '-TaskId', String(binding.taskId), '-CodexReviewPassed']
            if (binding.taskInstanceId) completeArgs.push('-TaskInstanceId', binding.taskInstanceId)
            completion = execPowerShell(completeArgs)
          }
          return { kind: 'ok', gate: status.normalizeGateRecord(resolvedGate), completion }
        })
        if (outcome.kind === 'ok') {
          respond(200, {
            ok: true,
            gate: outcome.gate,
            completion: outcome.completion,
          })
        } else if (outcome.kind === 'replay') {
          respond(200, { ok: false, error: 'request-replay', replay: true })
        } else {
          respond(outcome.statusCode, { ok: false, error: outcome.error })
        }
      } catch (error) {
        respond(500, { ok: false, error: 'gate-action-failed' })
      }
    }

    /** POST /nexus/workspace-registration.json
     *
     * Bridge the DSH UI Workspace path into the existing Nexus Phase 3.1
     * Machine -> Workspace -> Repository -> Checkout identity model. The
     * browser supplies only a candidate path; Nexus resolves/canonicalizes it
     * host-side and returns the authoritative identity chain. No process cwd
     * is read or changed here.
     */
    const workspaceRegistrationHandler = async (req, res) => {
      const respond = (statusCode, body) => {
        res.writeHead(statusCode, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'POST') {
        respond(405, { ok: false, error: 'method-not-allowed' })
        return
      }
      const request = await readJsonBody(req)
      const workspacePath = request && typeof request.path === 'string' ? request.path.trim() : ''
      if (workspacePath === '') {
        respond(400, { ok: false, error: 'missing-workspace-path' })
        return
      }
      let payloadPath = null
      try {
        const result = await resolveWorkspaceSingleFlight(workspacePath, async () => {
          payloadPath = writePayloadFile({ path: workspacePath })
          try {
            return await new Promise((resolvePromise) => {
              execFile(
                pwshHost,
                ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(installRoot, 'scripts', 'NexusWorkspace.ps1'), '-Action', 'resolve', '-PayloadFile', payloadPath],
                { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
                (error, stdout) => {
                  if (error) { resolvePromise(null); return }
                  try { resolvePromise(JSON.parse((stdout || '').trim())) } catch { resolvePromise(null) }
                },
              )
            })
          } finally {
            try { unlinkSync(payloadPath) } catch { /* best-effort cleanup */ }
            payloadPath = null
          }
        })
        if (!result || !result.workspaceId || !result.repositoryId || !result.checkoutId || !result.executionRoot) {
          respond(422, { ok: false, error: 'workspace-resolution-failed' })
          return
        }
        respond(200, { ok: true, identity: result })
      } catch {
        respond(500, { ok: false, error: 'workspace-registration-failed' })
      } finally {
        if (payloadPath) { try { unlinkSync(payloadPath) } catch { /* best-effort cleanup */ } }
      }
    }

    /** POST /nexus/mode-default.json  { preset }
     *
     * Persist the operator's mode choice as the default for NEW sessions. DSH 0.2.x pins the
     * agent-preset registry from the generated home patch (its settings namespace refuses
     * writes), so the Nexus-owned nexus-settings.yaml is written through the launcher's own
     * atomic writer (scripts/NexusModeDefault.ps1). The body carries only a whitelisted preset
     * id - never a path - and the route is admission-gated like every /nexus/* route.
     */
    const MODE_DEFAULT_PRESETS = new Set(['aih-engineering', 'aih-deepseek'])
    const modeDefaultHandler = async (req, res) => {
      const respond = (statusCode, body) => {
        res.writeHead(statusCode, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'POST') {
        respond(405, { ok: false, error: 'method-not-allowed' })
        return
      }
      const request = await readJsonBody(req)
      const preset = request && typeof request.preset === 'string' ? request.preset : ''
      if (!MODE_DEFAULT_PRESETS.has(preset)) {
        respond(400, { ok: false, error: 'unsupported-preset' })
        return
      }
      let payloadPath = null
      try {
        payloadPath = writePayloadFile({ preset })
        const result = await new Promise((resolvePromise) => {
          execFile(
            pwshHost,
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(installRoot, 'scripts', 'NexusModeDefault.ps1'), '-InstallRoot', installRoot, '-PayloadFile', payloadPath],
            { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true },
            (error, stdout) => {
              if (error) { resolvePromise(null); return }
              try { resolvePromise(JSON.parse((stdout || '').trim())) } catch { resolvePromise(null) }
            },
          )
        })
        if (!result || result.ok !== true || result.preset !== preset) {
          respond(500, { ok: false, error: 'mode-default-not-saved' })
          return
        }
        respond(200, { ok: true, preset })
      } catch {
        respond(500, { ok: false, error: 'mode-default-failed' })
      } finally {
        if (payloadPath) { try { unlinkSync(payloadPath) } catch { /* best-effort cleanup */ } }
      }
    }

    // Announce this plugin's route guard to the host Controller (a managed
    // activation gate) for as long as both are live.
    if (typeof webCtx.inject === 'function') webCtx.inject(['nexusController'], (guardCtx) => {
      guardCtx.effect(() => {
        const controller = guardCtx.get('nexusController')
        return controller && typeof controller.attachRouteGuard === 'function' ? controller.attachRouteGuard('nexus-ui') : () => {}
      }, 'nexus-ui: route guard')
    })
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/controller.json', handler: protect(webCtx, handler) }),
      'nexus-controller: read-only state route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/control-room.json', handler: protect(webCtx, detailHandler) }),
      'nexus-controller: read-only control-room route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/gate-action.json', handler: protect(webCtx, gateHandler) }),
      'nexus-controller: operator gate action route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/engineering-profile.json', handler: protect(webCtx, engineeringHandler) }),
      'nexus-controller: engineering profile read route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/engineering-profile-action.json', handler: protect(webCtx, engineeringActionHandler) }),
      'nexus-controller: engineering profile action route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/workspace-registration.json', handler: protect(webCtx, workspaceRegistrationHandler) }),
      'nexus-controller: Phase 3.1 workspace registration route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/mode-default.json', handler: protect(webCtx, modeDefaultHandler) }),
      'nexus-controller: default-mode persistence route',
    )

    // ── Registry R3 (TASK-0047): Nexus-owned staged configuration API ──
    // Read/validate/compile plus revision-checked staged saves under
    // data/registry/. Never touches session bindings, presets,
    // settings.yaml or routing ledgers (session-pinning boundary).
    const registryServiceModule = createRequire(import.meta.url)(
      join(installRoot, 'config', 'registry', 'service.cjs'),
    )
    // Nexus Nova execution dashboard (read-only page): four exact, admitted routes; the page talks only to POST /nexus/tasks/v1/*
    for (const novaRoute of novaDashboard.ROUTES) {
      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'exact', path: novaRoute, handler: protect(webCtx, novaDashboard.handlerFor(novaRoute)) }),
        'nexus-controller: Nova execution dashboard ' + novaRoute,
      )
    }
    const registryService = registryServiceModule.createService({ installRoot, dataRoot })
    const registryHandlers = registryAdapter.createRegistryHandlers(registryService)
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/registry/v1/modes', handler: protect(webCtx, registryHandlers.modesHandler) }),
      'nexus-controller: registry R3 mode list route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/registry/v1/configuration', handler: protect(webCtx, registryHandlers.configurationHandler) }),
      'nexus-controller: registry R3 configuration route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/registry/v1/eligible', handler: protect(webCtx, registryHandlers.eligibleHandler) }),
      'nexus-controller: registry R3 eligible-routes route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/registry/v1/validate', handler: protect(webCtx, registryHandlers.validateHandler) }),
      'nexus-controller: registry R3 validation route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: '/nexus/registry/v1/preview', handler: protect(webCtx, registryHandlers.previewHandler) }),
      'nexus-controller: registry R3 compile-preview route',
    )
    // ── Registry R4 (TASK-0048): Models & Providers management API ──
    // Operator catalog CRUD + explicit probes under data/registry/. Same
    // trusted caller boundary as R3. No secret values cross these routes.
    const r4Routes = [
      ['/nexus/registry/v1/catalog', 'catalogHandler', 'registry R4 catalog route'],
      ['/nexus/registry/v1/providers', 'providerSaveHandler', 'registry R4 provider save route'],
      ['/nexus/registry/v1/models', 'modelSaveHandler', 'registry R4 model save route'],
      ['/nexus/registry/v1/routes', 'routeSaveHandler', 'registry R4 route save route'],
      ['/nexus/registry/v1/connections', 'connectionSaveHandler', 'registry R4 connection save route'],
      ['/nexus/registry/v1/providers/disable', 'providerDisableHandler', 'registry R4 provider disable route'],
      ['/nexus/registry/v1/models/disable', 'modelDisableHandler', 'registry R4 model disable route'],
      ['/nexus/registry/v1/routes/disable', 'routeDisableHandler', 'registry R4 route disable route'],
      ['/nexus/registry/v1/connections/disable', 'connectionDisableHandler', 'registry R4 connection disable route'],
      ['/nexus/registry/v1/providers/delete', 'providerDeleteHandler', 'registry R4 provider delete route'],
      ['/nexus/registry/v1/models/delete', 'modelDeleteHandler', 'registry R4 model delete route'],
      ['/nexus/registry/v1/routes/delete', 'routeDeleteHandler', 'registry R4 route delete route'],
      ['/nexus/registry/v1/connections/delete', 'connectionDeleteHandler', 'registry R4 connection delete route'],
      ['/nexus/registry/v1/connections/status', 'connectionStatusHandler', 'registry R4 connection status route'],
      ['/nexus/registry/v1/providers/test', 'providerTestHandler', 'registry R4 provider test route'],
      ['/nexus/registry/v1/providers/discover', 'providerDiscoverHandler', 'registry R4 provider discover route'],
      ['/nexus/registry/v1/routes/verify', 'routeVerifyHandler', 'registry R4 route verify route'],
      ['/nexus/registry/v1/routes/evidence', 'routeEvidenceHandler', 'registry R4 route evidence route'],
      ['/nexus/registry/v1/routes/project', 'routeProjectHandler', 'registry R4 route projection route'],
      ['/nexus/registry/v1/connections/list', 'connectionsHandler', 'registry R5 connections list route'],
      ['/nexus/registry/v1/connections/check', 'connectionCheckHandler', 'registry R5 connection check route'],
      ['/nexus/registry/v1/connections/discover', 'connectionDiscoverHandler', 'registry R5 connection discover route'],
    ]
    for (const [routePath, handlerName, label] of r4Routes) {
      const handler = registryHandlers[handlerName]
      if (typeof handler !== 'function') throw new Error('nexus-controller: missing registry R4 handler ' + handlerName)
      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'exact', path: routePath, handler: protect(webCtx, handler) }),
        'nexus-controller: ' + label,
      )
    }
  })
}

export { apply, name, createSingleFlight }

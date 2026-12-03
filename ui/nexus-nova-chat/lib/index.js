// @nexus/nova-chat — host half. It owns no lifecycle: it hands the pinned DSH session functions to the Controller's conversation adapter
// (config/nexus/nova-conversation.cjs), mounts that adapter's two DSH hooks and serves the one admission-gated route the mode selector uses.
//
// Fail closed: the step hook is mounted immediately. Until the Controller's adapter is attached (or if it never is), a conversation that already has a Nova
// binding and every Nova worker session are REFUSED a step, so no default agent can ever run in them.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session'
import { createSystemMessage, LlmError } from '@deepseek-ai/dsh-llm'

const name = 'nexus-nova-chat'
const ROUTE = '/nexus/nova-chat/conversation'
const SETTINGS_ROUTE = '/nexus/nova-chat/settings'
const MAX_SETTINGS_BODY = 24 * 1024
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const WORKER_SESSION = /^nova_[0-9a-f]{32}$/
const MAX_BODY = 4096
const SUBSCRIPTIONS_ROUTE = '/nexus/subscriptions'
const CHATGPT = 'openai'
const CHATGPT_RECORD = 'llm-pi-ai/openai'   // the record DSH's llm-pi-ai adapter reads for this route
// Anthropic does not allow third-party apps to offer Claude sign-in or to send their requests against Pro or Max limits without its approval.
const CLAUDE_STATUS = Object.freeze({ provider: 'anthropic', supported: false, state: 'unsupported', reason: 'Claude Pro and Max cannot be connected: Anthropic does not allow third-party apps to offer Claude sign-in or use subscription limits without its approval.', link: 'https://code.claude.com/docs/en/legal-and-compliance' })

/** True when the user's own settings give the `openai` route an API key. Unreadable settings count as no: the guard then applies. */
function ownOpenAiKeyRoute(dataRoot) {
  try {
    const text = readFileSync(join(dataRoot, 'nexus-settings.yaml'), 'utf8').replace(/\r\n/g, '\n')
    const route = /^ {4}openai:[ \t]*(?:#.*)?\n((?:(?: {6}.*| {0,6}#.*|[ \t]*)\n)*)/m.exec(text + '\n')
    return Boolean(route && /^ {6}apiKeyEnv:[ \t]*\S/m.test(route[1]))
  } catch { return false }
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((done, fail) => {
    let size = 0; const chunks = []
    req.on('data', (chunk) => { size += chunk.length; if (size > limit) { fail(new Error('body too large')); req.destroy() } else chunks.push(chunk) })
    req.on('end', () => { try { done(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (error) { fail(error) } })
    req.on('error', fail)
  })
}

function apply(ctx) {
  let adapter = null
  const dataRoot = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : null
  const bound = (sessionId) => Boolean(dataRoot && SESSION_ID.test(sessionId) && existsSync(join(dataRoot, 'nexus', 'nova', 'conversations', sessionId + '.json')))

  ctx.on('agent/pre-step', async (payload, next) => {
    if (adapter) return adapter.preStep(payload, next)
    const sessionId = String(payload?.agent?.session?.id || '')
    return WORKER_SESSION.test(sessionId) || bound(sessionId) ? { kind: 'reject' } : next()
  }, { prepend: true })
  ctx.on('session/event', (session, event) => { if (adapter) adapter.onSessionEvent(session, event) })

  // The billing guard of the ChatGPT plan route, mounted at once and refusing until it knows better: pi-ai would otherwise fall back to an
  // ambient OPENAI_API_KEY. The adapter sends nothing until its stream is iterated, so a refusal here means nothing left the host.
  let subscription = null
  ctx.on('llm/stream', (request, next) => {
    if (!request || request.provider !== CHATGPT || (dataRoot && ownOpenAiKeyRoute(dataRoot))) return next()
    const inner = next()
    return (async function* guarded() {
      if (!subscription) throw new LlmError('The ChatGPT subscription guard is not ready, so the request was not sent.', 'MISSING_CREDENTIAL')
      try { await subscription.assertSendable(request) } catch (error) { throw new LlmError(String(error.message || error), 'MISSING_CREDENTIAL') }
      for await (const chunk of inner) {
        if (chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') subscription.observeFailure(JSON.stringify(chunk.reason.failure || ''))
        yield chunk
      }
    })()
  }, { global: true, prepend: true })

  ctx.inject(['nexusController', 'credentials'], (scope) => {
    const core = scope.nexusController
    if (!core || typeof core.createSubscriptions !== 'function' || !dataRoot) return
    const credentials = scope.credentials
    const created = core.createSubscriptions({
      records: {
        read: () => credentials.readRecord(CHATGPT_RECORD),
        modify: (mutate) => credentials.modifyRecord(CHATGPT_RECORD, async (current) => mutate(current)),
        remove: () => credentials.deleteRecord(CHATGPT_RECORD),
      },
      loadProvider: async () => (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider(),
      createModels: async (options) => (await import('@earendil-works/pi-ai')).createModels(options),
      ownApiKeyRoute: () => ownOpenAiKeyRoute(dataRoot),
    })
    subscription = created
    scope.effect(() => () => { created.cancel(); if (subscription === created) subscription = null }, 'nexus-nova-chat: ChatGPT subscription')

    // Settings, Subscriptions. Same admission as every /nexus route. No reply carries a token.
    scope.inject(['webServer', 'connection'], (webCtx) => {
      const handler = async (req, res) => {
        const verdict = webCtx.connection?.admit ? webCtx.connection.admit(req) : { rejection: 503 }
        if (verdict && 'rejection' in verdict) return send(res, verdict.rejection, { ok: false, error: 'not-admitted' })
        const view = async () => ({ chatgpt: await created.status(), claude: CLAUDE_STATUS })
        try {
          if (req.method === 'GET') return send(res, 200, { ok: true, data: await view() })
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
          if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { ok: false, error: 'content-type' })
          const body = await readBody(req, MAX_SETTINGS_BODY)
          const actions = { connect: () => created.connect(), cancel: () => created.cancel(), disconnect: () => created.disconnect(), redirect: () => created.submitRedirect(body.url), 'refresh-models': () => created.refreshAccountModels() }
          if (!Object.hasOwn(actions, body.action)) return send(res, 400, { ok: false, error: 'action' })
          const result = await actions[body.action]()
          return send(res, 200, { ok: result.ok !== false, error: result.ok === false ? result.code || 'refused' : undefined, message: result.message || result.reason, data: await view() })
        } catch (error) {
          return send(res, 500, { ok: false, error: 'subscriptions-failed' })
        }
      }
      webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path: SUBSCRIPTIONS_ROUTE, handler }), 'nexus-nova-chat: subscriptions route')
    })
  })

  ctx.inject(['nexusController'], (scope) => {
    const core = scope.nexusController
    if (!core || typeof core.createConversationAdapter !== 'function') return
    const getSession = (id) => { try { return ctx.get('sessions')?.get(id) } catch { return undefined } }
    const created = core.createConversationAdapter({ dsh: { appendPluginRecord, createSystemMessage, pluginRecordOf }, getSession })
    created.start()
    adapter = created
    scope.effect(() => () => { created.stop(); if (adapter === created) adapter = null }, 'nexus-nova-chat: conversation adapter')

    scope.inject(['webServer', 'connection'], (webCtx) => {
      // admitted exactly like /api and every other /nexus/* route: Host/Origin fence + launch-token cookie
      const handler = async (req, res) => {
        const verdict = webCtx.connection?.admit ? webCtx.connection.admit(req) : { rejection: 503 }
        if (verdict && 'rejection' in verdict) return send(res, verdict.rejection, { ok: false, error: 'not-admitted' })
        try {
          if (req.method === 'GET') {
            const sessionId = new URL(req.url, 'http://nexus.invalid').searchParams.get('sessionId') || ''
            if (!SESSION_ID.test(sessionId)) return send(res, 400, { ok: false, error: 'sessionId' })
            // a worker session also learns which conversation to go back to
            const parentSessionId = WORKER_SESSION.test(sessionId) ? await created.parentOf(sessionId) : null
            return send(res, 200, { ok: true, data: { ...created.view(sessionId), ...(parentSessionId ? { parentSessionId } : {}) } })
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
          if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { ok: false, error: 'content-type' })
          const body = await readBody(req)
          const allowed = core.routeVerdict(ROUTE, { sessionId: body.sessionId })
          if (!allowed.allowed) return send(res, 403, { ok: false, error: allowed.reason })
          // Start Fresh: the next submission of this conversation carries nothing from before it
          const result = body.startFresh === true ? created.startFresh(String(body.sessionId || '')) : created.setMode(String(body.sessionId || ''), body.enabled)
          return send(res, result.ok ? 200 : 409, result.ok ? { ok: true, data: result.data } : { ok: false, error: result.code, message: result.message })
        } catch (error) {
          return send(res, 400, { ok: false, error: 'bad-request' })
        }
      }
      webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path: ROUTE, handler }), 'nexus-nova-chat: conversation mode route')

      // Settings, Model Registry: the one Nova assignment configuration. GET reads DSH's live catalog and Sentry's agent list (no inference);
      // POST saves or resets. No endpoint, header or credential is part of any reply.
      const settingsHandler = async (req, res) => {
        const verdict = webCtx.connection?.admit ? webCtx.connection.admit(req) : { rejection: 503 }
        if (verdict && 'rejection' in verdict) return send(res, verdict.rejection, { ok: false, error: 'not-admitted' })
        const service = typeof core.novaSettings === 'function' ? core.novaSettings() : null
        try {
          if (req.method === 'GET') return send(res, 200, service ? { ok: true, active: true, data: await service.view() } : { ok: true, active: false })
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
          if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { ok: false, error: 'content-type' })
          if (!service) return send(res, 409, { ok: false, error: 'nova-not-active' })
          const body = await readBody(req, MAX_SETTINGS_BODY)
          const allowed = core.routeVerdict(SETTINGS_ROUTE, {})
          if (!allowed.allowed) return send(res, 403, { ok: false, error: allowed.reason })
          let result
          if (body.action === 'reset') result = service.reset()
          else if (body.action === 'save') result = await service.save({ expectedRevision: body.expectedRevision, assignments: body.assignments, sentryAgents: body.sentryAgents })
          else return send(res, 400, { ok: false, error: 'action' })
          return send(res, result.ok ? 200 : 409, result.ok ? { ok: true, data: await service.view() } : { ok: false, error: result.code, problems: result.problems })
        } catch (error) {
          return send(res, 500, { ok: false, error: 'settings-failed', message: String(error?.message || error).slice(0, 200) })
        }
      }
      webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path: SETTINGS_ROUTE, handler: settingsHandler }), 'nexus-nova-chat: model settings route')
    })
  })
}

export { name, apply }

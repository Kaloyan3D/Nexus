'use strict'

/**
 * nexus/chatgpt-subscription — a ChatGPT plan as a DSH model route, through OpenAI's official "Sign in with ChatGPT" flow for open-source,
 * locally hosted apps. It holds NO OAuth, token or request code: sign-in and refresh are the pinned pi-ai library's (`openai` provider),
 * inference is DSH's ordinary llm-pi-ai adapter, and the grant lives in DSH's credential service. This module adds what DSH leaves out:
 *
 *  - the installation id OpenAI requires, and Nexus's own name in the registration;
 *  - the connect / cancel / disconnect state a Settings page needs;
 *  - the billing guard: pi-ai falls back to an ambient OPENAI_API_KEY when no sign-in is stored, which would silently switch from the plan to
 *    paid API billing. A request on the subscription route without a ChatGPT grant is refused before it is sent;
 *  - which models Model Registry may offer.
 *
 * No status, reply or log line carries a token.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const PROVIDER = 'openai'
const AGENT_NAME = 'Nexus'
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const MODELS_URL = 'https://api.openai.com/v1/models'
/** Answers after which the stored sign-in cannot work again (OpenAI's documented refresh and plan-usage codes). */
const REAUTH = /invalid_grant|invalid_refresh_token|refresh_token_(?:expired|invalidated|reused)|token_expired|subscription_sharing_invalid_user|reconnect ChatGPT/i
const NOT_CONNECTED = 'ChatGPT is not connected. Connect it under Settings, Subscriptions. This route never uses an OpenAI API key.'

const clip = (value, max = 240) => String(value === undefined || value === null ? '' : value)
  .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>').replace(/\b(?:sk-|eyJ)[A-Za-z0-9._-]{12,}/g, '<redacted>')
  .replace(/((?:access_token|refresh_token|id_token|code)["'=:\s]+)[A-Za-z0-9._~-]{8,}/gi, '$1<redacted>').slice(0, max)

/** Why this stored record is not a usable ChatGPT plan sign-in, or null. An API key in the same slot is never one. */
function grantProblem(record) {
  if (!record) return NOT_CONNECTED
  if (record.kind !== 'grant') return 'the stored OpenAI credential is an API key, not a ChatGPT sign-in. ' + NOT_CONNECTED
  const grant = record.payload
  if (!grant || grant.type !== 'oauth' || typeof grant.access !== 'string' || !grant.access || grant.access.startsWith('sk-') || typeof grant.refresh !== 'string' || !grant.refresh) return NOT_CONNECTED
  if (!Array.isArray(grant.scopes) || !grant.scopes.includes(PLAN_SCOPE)) return 'this sign-in did not allow ChatGPT plan usage. Reconnect and allow it.'
  return null
}

/** OpenAI's plan route accepts tools only as `additional_tools` input items; pi-ai sends them that way only for models declaring both. */
const sendsAcceptableTools = (model) => Boolean(model && model.compat && model.compat.supportsAdditionalTools && model.compat.supportsMidConvoSystemMessages)

/** The account's model list. OpenAI documents `models[]` with `slug` and `visibility`; anything else is "unknown", never "none". */
function accountSlugs(body) {
  if (!body || !Array.isArray(body.models)) return null
  const slugs = body.models.filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string' && m.slug).map((m) => m.slug.slice(0, 200))
  return slugs.length ? [...new Set(slugs)].slice(0, 200) : null
}

/**
 * @param {object} options
 * @param {string} options.stateDir holds the installation id and non-secret facts (never a token)
 * @param {{ read():Promise<object|undefined>, modify(fn):Promise<object|undefined>, remove():Promise<void> }} options.records DSH's credential record of this route
 * @param {() => Promise<object>} options.loadProvider pi-ai's `openaiProvider()`
 * @param {(o: object) => Promise<object>} options.createModels pi-ai's `createModels`
 * @param {() => boolean} [options.ownApiKeyRoute] true when the user's own settings give `openai` an API key: then it is not a subscription route
 * @param {typeof fetch} [options.fetch]
 */
function createChatGptSubscription({ stateDir, records, loadProvider, createModels, ownApiKeyRoute = () => false, fetch: fetchImpl, log = () => {}, now = () => new Date().toISOString() }) {
  const file = path.join(stateDir, 'chatgpt.json')
  let attempt = null
  let lastError = null
  let provider = null

  const piProvider = async () => (provider || (provider = await loadProvider()))
  function readState() {
    try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); return s && typeof s === 'object' ? s : {} } catch { return {} }
  }
  function writeState(patch) {
    const next = { ...readState(), ...patch }
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const temp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 1) + '\n', { mode: 0o600 })
    fs.renameSync(temp, file)
    return next
  }
  /** OpenAI identifies each installation by a stable id, chosen before the first sign-in. It identifies no person. */
  function hostId() {
    const existing = readState().hostId
    return typeof existing === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(existing) ? existing : writeState({ hostId: crypto.randomUUID() }).hostId
  }

  const reauthReason = () => { const r = readState().reauth; return r ? 'ChatGPT asks you to sign in again (' + r.reason + ').' : null }
  async function problem() { return grantProblem(await records.read()) || reauthReason() }

  async function status() {
    const base = { provider: PROVIDER, supported: true }
    if (ownApiKeyRoute()) return { ...base, state: 'own-api-key-route', reason: 'Your settings give the `openai` route an API key, so it is not a ChatGPT subscription route.', signIn: null, error: null, accountModels: null }
    const record = await records.read()
    const missing = grantProblem(record)
    const stale = missing ? null : reauthReason()
    const checked = readState().accountModels
    return {
      ...base,
      state: attempt ? 'connecting' : stale ? 'reauth-required' : missing ? 'disconnected' : 'connected',
      reason: stale || (record && missing ? missing : null),
      signIn: attempt ? { url: attempt.url, message: attempt.message } : null,
      error: lastError,
      accountModels: !missing && checked ? { count: checked.slugs.length, checkedAt: checked.checkedAt } : null,
    }
  }

  /** pi-ai's own refresh over DSH's record. It never sees the process environment, so no API key can stand in. */
  async function accessToken() {
    const store = {
      async read() { const r = await records.read(); return r && r.kind === 'grant' ? r.payload : undefined },
      async list() { return [] },
      async modify(_id, mutate) {
        const written = await records.modify(async (current) => {
          const next = await mutate(current && current.kind === 'grant' ? current.payload : undefined)
          return next === undefined ? undefined : { kind: 'grant', payload: JSON.parse(JSON.stringify(next)) }
        })
        return written && written.payload
      },
      async delete() { await records.remove() },
    }
    const models = await createModels({ credentials: store, authContext: { env: async () => undefined, fileExists: async () => false } })
    models.setProvider(await piProvider())
    const resolved = await models.getAuth(PROVIDER)
    return resolved && resolved.auth && resolved.auth.apiKey
  }

  /** Which models the account may list. A catalog read: no inference, no plan usage. A failure leaves the list unknown. */
  async function refreshAccountModels() {
    if (ownApiKeyRoute() || (await problem())) return { ok: false, reason: 'not connected' }
    try {
      const token = await accessToken()
      if (!token) return { ok: false, reason: 'no usable sign-in' }
      const response = await (fetchImpl || globalThis.fetch)(MODELS_URL, { headers: { authorization: 'Bearer ' + token, accept: 'application/json' }, signal: AbortSignal.timeout(15000) })
      if (!response.ok) { const text = await response.text().catch(() => ''); observeFailure(text); return { ok: false, reason: 'OpenAI answered HTTP ' + response.status } }
      const slugs = accountSlugs(await response.json())
      writeState({ accountModels: slugs ? { slugs, checkedAt: now() } : null })
      return slugs ? { ok: true, count: slugs.length } : { ok: false, reason: 'OpenAI returned no model list in the documented form' }
    } catch (error) { observeFailure(error && error.message); return { ok: false, reason: clip(error && error.message, 160) } }
  }

  function observeFailure(message) {
    const found = REAUTH.exec(String(message || ''))
    if (found) writeState({ reauth: { at: now(), reason: found[0].slice(0, 60) } })
    return Boolean(found)
  }

  /** Starts one sign-in. The browser page is opened by the user; OpenAI calls back on 127.0.0.1, or the user pastes the final address. */
  async function connect() {
    if (ownApiKeyRoute()) return { ok: false, code: 'OWN_API_KEY_ROUTE' }
    if (attempt) return { ok: true, state: 'connecting' }
    const controller = new AbortController()
    const current = { controller, url: null, message: null, paste: null }
    attempt = current; lastError = null
    let announced
    const started = new Promise((resolve) => { announced = resolve })
    current.done = (async () => {
      try {
        const oauth = (await piProvider()).auth.oauth
        const id = hostId()
        const credential = await oauth.login({
          signal: controller.signal,
          notify(event) {
            if (event && event.type === 'auth_url') { current.url = String(event.url); current.message = 'Open the page, sign in and allow plan usage.'; announced() } else if (event && event.message) current.message = clip(event.message, 160)
          },
          prompt(prompt) {
            return new Promise((resolve, reject) => {
              current.paste = resolve
              const stop = () => reject(new Error('withdrawn'))
              for (const signal of [prompt && prompt.signal, controller.signal]) if (signal) signal.addEventListener('abort', stop, { once: true })
            })
          },
        }, { getDeviceId: () => id, agentName: AGENT_NAME })
        if (controller.signal.aborted) return
        const record = { kind: 'grant', payload: JSON.parse(JSON.stringify(credential)) }
        const refused = grantProblem(record)
        if (refused) throw new Error(refused)
        await records.modify(async () => record)
        writeState({ reauth: null, accountModels: null })
        log({ event: 'chatgpt-subscription-connected' })
        attempt = null
        await refreshAccountModels()
      } catch (error) {
        if (!controller.signal.aborted) { lastError = clip(error && error.message); log({ event: 'chatgpt-subscription-connect-failed', error: lastError }) }
      } finally { if (attempt === current) attempt = null; announced() }
    })()
    await Promise.race([started, new Promise((resolve) => setTimeout(resolve, 5000).unref?.())])
    return attempt || !lastError ? { ok: true } : { ok: false, code: 'SIGN_IN_FAILED', message: lastError }
  }

  /** The address the browser ended on, for when it could not reach the local callback. pi-ai checks its origin, path and state. */
  function submitRedirect(url) {
    if (!attempt || !attempt.paste || typeof url !== 'string' || url.length > 4096) return { ok: false, code: 'NO_SIGN_IN_WAITING' }
    const resolve = attempt.paste; attempt.paste = null; resolve(url)
    return { ok: true }
  }
  function cancel() { if (attempt) { const a = attempt; attempt = null; a.controller.abort() } lastError = null; return { ok: true } }
  /** Removes the local grant. OpenAI keeps the app authorised until the user disconnects it in ChatGPT's own settings. */
  async function disconnect() {
    if (ownApiKeyRoute()) return { ok: false, code: 'OWN_API_KEY_ROUTE' }
    cancel()
    await records.remove()
    writeState({ reauth: null, accountModels: null })
    log({ event: 'chatgpt-subscription-disconnected' })
    return { ok: true }
  }

  /** What Model Registry may offer for `openai`, or null when this route is not a subscription. */
  async function providerState(id) {
    if (id !== PROVIDER || ownApiKeyRoute()) return null
    const reason = await problem()
    if (reason) return { connected: false, reason }
    const checked = readState().accountModels
    const toolless = (await piProvider()).getModels().filter((m) => !sendsAcceptableTools(m)).map((m) => m.id)
    return { connected: true, reason: null, onlyModels: checked ? checked.slugs : null, toolless }
  }

  /** The billing guard. Throws before anything is sent. */
  async function assertSendable(request) {
    if (!request || request.provider !== PROVIDER || ownApiKeyRoute()) return
    const reason = await problem()
    if (reason) throw Object.assign(new Error(reason), { code: 'MISSING_CREDENTIAL' })
  }

  return Object.freeze({ status, connect, submitRedirect, cancel, disconnect, refreshAccountModels, providerState, assertSendable, observeFailure, hostId, settled: () => (attempt ? attempt.done : Promise.resolve()) })
}

module.exports = { createChatGptSubscription, grantProblem, accountSlugs, sendsAcceptableTools, PROVIDER, AGENT_NAME, PLAN_SCOPE, NOT_CONNECTED }

'use strict'

/**
 * nexus/model-catalog — the models DSH is configured with, read from DSH's own running services. Nothing is duplicated or stored:
 * `llm.listProviders()`, `llm.listModels(provider)` and `llm.resolveModelInfo(provider, model)`. No inference request is made and no
 * credential is read; DSH lists no model for a provider whose key it cannot resolve, which is what `connected: false` reports.
 * A provider whose sign-in Nexus manages (`options.providerState`) is listed only while signed in: DSH lists its models even without one.
 */

const LIMIT_MS = 5000

const within = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(label + ' timed out')), ms)
  Promise.resolve(promise).then((v) => { clearTimeout(timer); resolve(v) }, (e) => { clearTimeout(timer); reject(e) })
})
const text = (v, n = 160) => String(v === undefined || v === null ? '' : v).slice(0, n)
const positive = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null)

/** Only these fields ever leave: a field this projection does not name (endpoint, header, key reference) cannot reach a browser. */
function modelView(provider, listed, info) {
  const reasoning = info && info.reasoning
  return {
    provider, model: text(listed.id, 200), name: text((info && info.name) || listed.name || listed.id),
    reasoningLevels: reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts.map((e) => text(e.id, 24)) : [],
    contextWindow: positive(info && info.context && info.context.contextWindow),
    outputLimit: positive(info && info.defaultMaxTokens),
    inputModalities: Array.isArray(listed.inputModalities) ? listed.inputModalities.map((m) => text(m, 16)) : [],
  }
}

/** @param {object} llm DSH's `llm` service. Never throws: a provider that fails is reported with its reason. */
async function discoverCatalog(llm, options = {}) {
  const limit = options.timeoutMs || LIMIT_MS
  if (!llm || typeof llm.listProviders !== 'function') return { ok: false, reason: 'the DSH model service is not available', providers: [] }
  const providers = await Promise.all(llm.listProviders().map(async (p) => {
    const entry = { id: text(p.id, 80), name: text(p.name || p.id), connected: false, reason: null, models: [] }
    try {
      const managed = options.providerState ? await within(options.providerState(entry.id), limit, 'reading the sign-in state') : null
      if (managed && !managed.connected) { entry.reason = text(managed.reason, 240); return entry }
      let listed = await within(llm.listModels(p.id), limit, 'listing models')
      if (managed && Array.isArray(managed.onlyModels)) listed = listed.filter((m) => managed.onlyModels.includes(m.id))
      for (const model of listed) {
        let info = null
        try { info = await within(llm.resolveModelInfo(p.id, model.id), limit, 'reading a model') } catch { info = null }
        const view = modelView(entry.id, model, info)
        if (managed && Array.isArray(managed.toolless) && managed.toolless.includes(view.model)) view.toolProblem = 'the ChatGPT sign-in route cannot send tools for this model'
        // a model without reasoning levels can still be refused: DSH applies the provider route's default effort to it. DSH's own call
        // resolution says so, locally, without a request
        if (!view.reasoningLevels.length && typeof llm.resolveCallConfig === 'function') {
          try { await within(llm.resolveCallConfig({ provider: entry.id, model: view.model }), limit, 'resolving a call') } catch (error) { view.callProblem = text(error && error.message, 160) }
        }
        entry.models.push(view)
      }
      entry.connected = entry.models.length > 0
      if (!entry.connected) entry.reason = 'DSH lists no model: the provider has no usable API key or declares no model'
    } catch (error) { entry.reason = 'DSH could not list this provider\'s models: ' + text(error && error.message, 120) }
    return entry
  }))
  return { ok: true, reason: null, providers }
}

const findModel = (catalog, provider, model) => {
  const p = catalog && catalog.providers.find((x) => x.id === provider)
  return p ? { provider: p, model: p.models.find((m) => m.model === model) || null } : { provider: null, model: null }
}

module.exports = { discoverCatalog, findModel }

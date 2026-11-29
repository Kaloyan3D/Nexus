'use strict'
/** The real pinned DSH agent loop, session, tool runtime and (optionally) compaction engine, with a scripted model. No network. */
const path = require('node:path')
const crypto = require('node:crypto')
const { createRequire } = require('node:module')

const ROOT = process.env.NEXUS_RUNTIME_ROOT
if (!ROOT) throw new Error('set NEXUS_RUNTIME_ROOT to an install that has app/')
const appRequire = createRequire(path.join(ROOT, 'app/package.json'))
const llm = appRequire('@deepseek-ai/dsh-llm')
const tools = appRequire('@deepseek-ai/dsh-tools')
const { Context } = appRequire('@deepseek-ai/cordis')
const sessionPkg = appRequire('@deepseek-ai/dsh-session')

const textOf = (m) => (Array.isArray(m.content) ? m.content : []).map((b) => b.text || b.arguments || '').join('')

async function coreContext({ persona = 'continuum prototype agent' } = {}) {
  const ctx = new Context()
  await ctx.plugin(llm.default); await ctx.plugin(sessionPkg.default); await ctx.plugin(appRequire('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-system-prompt').default, { persona }); await ctx.plugin(tools.default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-tool-executor-native')); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent').default)
  await ctx.plugin(appRequire('@deepseek-ai/dsh-token-meter').default); await ctx.plugin(appRequire('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  return ctx
}

/** A tool whose result is whatever `answer(callId, args)` gives; `{ text, isError }`. */
function scriptedTool(ctx, name, parameters, answer) {
  ctx.tools.register(tools.defineTool({
    name, description: 'scripted ' + name,
    parameters: Object.fromEntries(parameters.map((p) => [p, { type: 'string', description: p }])),
    output: { schema: { type: 'string' }, render: (a, v) => [{ type: 'text', text: v }] },
    execute: async (args, exec) => { const r = answer(exec.callId, args, exec); if (r.isError) throw new Error(r.text); return r.text },
  }))
}

/**
 * @param {object} options
 * @param {(request) => object} options.model returns { calls: [{id,name,args}], say } for each request the loop makes
 * @param {number} [options.window] the context window the adapter reports
 */
async function createWorld({ model, window = 1048576, onRequest = () => {}, auxiliary = () => 'AUXILIARY', persona }) {
  const ctx = await coreContext({ persona })
  class Scripted extends llm.LlmAdapter {
    providerRetryPolicy() { return llm.resolveRetryPolicy({ mode: 'normal', maxRetries: 0, retryableCodes: ['NONE'] }, 'continuum') }
    resolveModel(provider, id) { return Promise.resolve({ provider, id, name: id, context: { contextWindow: window } }) }
    async *stream(options) {
      if (options.purpose) {
        const text = auxiliary(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text } }; yield { type: 'finish', reason: { kind: 'stop' } }; return
      }
      onRequest(options)
      const step = model(options)
      let index = 0
      if (step.say) { yield { type: 'block-start', index, blockType: 'text' }; yield { type: 'block-end', index, block: { type: 'text', text: step.say } }; index += 1 }
      for (const call of step.calls || []) { yield { type: 'block-start', index, blockType: 'tool-call' }; yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: JSON.stringify(call.args || {}) } }; index += 1 }
      yield { type: 'finish', reason: { kind: (step.calls || []).length ? 'tool-calls' : 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mock'], new Scripted())
  const errors = []; ctx.on('agent/error', ({ error }) => errors.push(String(error && error.message || error)))
  async function createAgent(id) {
    const agent = await ctx.agentLoop.create(sessionPkg.SessionId(id || 'ct-' + crypto.randomBytes(6).toString('hex')), { provider: 'mock', model: 'mock' })
    const turn = (text, timeoutMs = 120000) => new Promise((resolve, reject) => {
      const seen = errors.length
      const timer = setTimeout(() => reject(new Error('turn timed out: ' + errors.join(' | '))), timeoutMs)
      const off = ctx.on('agent/status', ({ agent: a, status }) => { if (a === agent && status === 'idle') { clearTimeout(timer); off(); errors.length > seen ? reject(new Error(errors.slice(seen).join(' | '))) : resolve() } })
      agent.followup(llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    })
    return { agent, session: agent.session, turn }
  }
  return { ctx, createAgent, errors, llm, tools, sessionPkg, dispose: () => ctx.fiber.dispose().catch(() => {}) }
}

module.exports = { ROOT, appRequire, llm, tools, sessionPkg, Context, createWorld, coreContext, scriptedTool, textOf }

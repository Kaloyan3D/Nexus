'use strict'

/**
 * A minimal emulation of the DSH agent-loop EVENT SEMANTICS the Nova Simple adapter relies on, taken from
 * the pinned DSH 0.2.2 `dsh-agent-loop`: listeners form a waterfall (`prepend` runs first, `next()` calls
 * the rest and yields the seed config), `agent/request` fires before EVERY provider attempt (retries
 * included), a listener that throws refuses the step, `agent/request-error` may return `{kind:'retry'}`,
 * and `assistant/message` / `turn/end` are session events carrying usage. The same semantics are checked
 * against a REAL DSH host in tests/NexusNovaSimple.RealHost.Tests.mjs; this emulator exists only to make
 * the failure-path tests deterministic. Tools here really edit the workspace on disk.
 */

const fs = require('node:fs')
const path = require('node:path')

function createFakeCtx() {
  const listeners = new Map()
  const ctx = {
    on(name, fn, options = {}) {
      const list = listeners.get(name) || []
      options.prepend ? list.unshift(fn) : list.push(fn)
      listeners.set(name, list)
      return () => { const l = listeners.get(name) || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) }
    },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) || [])]) fn(...args) },
    async waterfall(name, payload, final) {
      const list = [...(listeners.get(name) || [])]
      const run = (i) => (i >= list.length ? Promise.resolve().then(final) : Promise.resolve(list[i](payload, () => run(i + 1))))
      return run(0)
    },
  }
  return ctx
}

/**
 * One agent turn over a script. Each step: { provider?: fn(proposedRoute) -> {usage,text,failure,model}, tools?: [{write:[file,content]}|{read:file}] }.
 * `retry` decides whether a request-error listener chain may retry (the real retry plugin sits innermost).
 */
async function runTurn({ ctx, sessionId, workspace, steps, route = { provider: 'p', model: 'eng' }, retryPlugin = true, maxAttempts = 3, onProviderCall, turn = 1 }) {
  const session = { id: sessionId }
  const agent = { session }
  const record = { providerCalls: 0, toolRuns: 0, messages: 0, error: null }
  try {
    for (let step = 1; step <= steps.length; step += 1) {
      const spec = steps[step - 1]
      let done = false
      for (let attempt = 0; attempt < maxAttempts && !done; attempt += 1) {
        const proposed = await ctx.waterfall('agent/request', { agent, turn, step }, () => ({ ...route, reasoningEffort: spec.effort || route.reasoningEffort || 'medium' }))
        const reply = await Promise.resolve(spec.provider ? spec.provider(proposed, attempt) : { usage: { inputTokens: 100, outputTokens: 20 }, text: 'ok' })
        record.providerCalls += 1
        if (onProviderCall) onProviderCall(proposed, attempt)
        if (reply.failure) {
          const action = await ctx.waterfall('agent/request-error', { agent, turn, step, provider: proposed.provider, failure: reply.failure }, () => (retryPlugin ? { kind: 'retry' } : undefined))
          if (action && action.kind === 'retry') continue
          throw Object.assign(new Error(reply.failure.message || 'request failed'), { code: reply.failure.code })
        }
        ctx.emit('session/event', session, { type: 'assistant/message', data: { turn, step, usage: reply.usage, interrupted: reply.interrupted === true, message: { source: { provider: proposed.provider, model: reply.model || proposed.model } } } })
        record.messages += 1
        for (const tool of spec.tools || []) {
          record.toolRuns += 1
          if (tool.write) { const file = path.join(workspace, tool.write[0]); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, tool.write[1]) }
          if (tool.edit) { const file = path.join(workspace, tool.edit[0]); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(tool.edit[1], tool.edit[2])) }
          if (tool.delete) fs.rmSync(path.join(workspace, tool.delete), { force: true })
          if (tool.chmod) fs.chmodSync(path.join(workspace, tool.chmod[0]), tool.chmod[1])
          if (tool.symlink) fs.symlinkSync(tool.symlink[1], path.join(workspace, tool.symlink[0]))
          if (tool.read) fs.readFileSync(path.join(workspace, tool.read), 'utf8')
        }
        done = true
      }
      if (!done) throw new Error('step exhausted its attempts')
    }
  } catch (error) { record.error = error }
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: record.error ? 'error' : 'end' } } })
  return record
}

module.exports = { createFakeCtx, runTurn }

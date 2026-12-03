'use strict'

/**
 * Nova-ContinuumPlane.cjs — preset plugin of `aih-nova-worker`, composed ONLY when `nova-continuum.enabled` is true. It offers the one
 * tool Nexus Continuum adds, `recall`, to Nova worker sessions. It holds nothing: the answer comes from the host's Continuum runtime
 * (`nova/continuum-recall`), which serves only a session the Nova adapter bound, from that session's own log.
 */

const path = require('node:path')
const { createRequire } = require('node:module')

const RECALL_EVENT = 'nova/continuum-recall'

/** DSH packages are resolved from the running DSH itself: this file lives under the data directory, outside its module tree. */
function dshRequire() {
  const bases = [process.env.AIH_HOST_APP && path.join(process.env.AIH_HOST_APP, 'package.json'), process.argv[1]].filter(Boolean)
  for (const base of bases) { try { const load = createRequire(base); load.resolve('@deepseek-ai/dsh-tools'); return load } catch { /* try the next base */ } }
  throw new Error('Nexus Continuum: the DSH tool package cannot be resolved')
}

function apply(ctx, config = {}) {
  const defineTool = config.defineTool || dshRequire()('@deepseek-ai/dsh-tools').defineTool
  ctx.tools.register(defineTool({
    name: 'recall',
    description: 'Return the exact earlier output of one of your own tool calls that left your context. Give the page id (such as p42, listed in a Nexus Controller record), or give only "pattern" to find which earlier outputs contain that exact text. It says whether the output still matches the current files; read a file again before changing it.',
    parameters: {
      page: { type: 'string', description: 'page id such as p42, or "brief" for your original instructions whole; omit to search with "pattern"' },
      lines: { type: 'string', description: 'optional: only these lines, "N" or "N-M" (file line numbers for a read)' },
      pattern: { type: 'string', description: 'with a page: only lines containing this exact text, with two lines around each; without a page: find pages containing it' },
    },
    output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => {
      const session = exec && exec.agent && exec.agent.session
      return ctx.waterfall(RECALL_EVENT, { session, args }, () => 'recall is not available in this session')
    },
  }))
}

module.exports = { name: 'aih-nova-continuum', inject: ['tools'], apply, RECALL_EVENT }

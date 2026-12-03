'use strict'

/**
 * Nova-ContinuumPrunerGuard.cjs — composed ONLY when `nova-continuum.enabled` is true, inside the Nova preset's compaction group, next to
 * DSH's tool-result pruner. DSH's pruner cuts the middle out of every large tool result during a compaction, including a recall reply the
 * model has not read yet. While the host names such replies (`nova/continuum-protect`: the newest ones, for a few steps, up to a size), this
 * guard has the pruner leave exactly those alone. Everything else is pruned exactly as DSH prunes it; with no answer nothing changes.
 */

const PROTECT_EVENT = 'nova/continuum-protect'
const textOf = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => (b && b.type === 'text' ? b.text : '')).join('')

function apply(ctx) {
  const pruner = ctx.toolResultPruner
  if (!pruner || typeof pruner.pruneSession !== 'function' || typeof pruner.pruneContent !== 'function') throw new Error('Nexus Continuum: DSH’s tool-result pruner has an unexpected shape; the guard is not installed')
  const pruneSession = pruner.pruneSession
  const guarded = function (session) {
    const keep = ctx.waterfall(PROTECT_EVENT, session, () => null)
    if (!keep || !keep.size) return pruneSession.call(this, session)
    const pruneContent = this.pruneContent
    this.pruneContent = function (blocks) { return keep.has(textOf(blocks)) ? null : pruneContent.call(this, blocks) }
    try { return pruneSession.call(this, session) } finally { this.pruneContent = pruneContent }
  }
  pruner.pruneSession = guarded
  ctx.effect(() => () => { if (pruner.pruneSession === guarded) pruner.pruneSession = pruneSession })
}

module.exports = { name: 'aih-nova-continuum-pruner-guard', inject: ['toolResultPruner'], apply, PROTECT_EVENT }

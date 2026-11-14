'use strict'

/**
 * nexus/strategies/nova-simple — Nova Simple through the strategy boundary (post-P3, roadmap P4/S02).
 *
 * Nova Simple IS the EMv2 Muse main agent, coordinated by the Nova Foundation. This descriptor
 * therefore delegates every execution decision to the Muse strategy and adds none of its own:
 * one implementing agent (`muse_main`), zero coordinator or classifier calls, no delegation, no
 * workers, no fallback, no reviewer of its own. Review and completion belong to N03/N04.
 *
 * It is a descriptor only. It is NOT registered in the shipped strategy set, so it contributes no
 * mode, readiness row or route to the shipped host; a trusted composition that enables the
 * Foundation registers it explicitly. It holds no model mapping, no write authority and, like
 * Muse, no completion decision.
 */

const muse = require('./muse.cjs')

const NOVA_SIMPLE_STRATEGY_ID = 'nexus.nova-simple'

const descriptor = Object.freeze({
  id: NOVA_SIMPLE_STRATEGY_ID,
  contractMajor: 1,
  build: 'nexus-nova-simple-1',
  label: 'Nova Simple (EMv2 Muse + Nova Foundation)',
  engines: ['nova-simple'],
  roles: ['muse_main'],
  planes: ['aih-muse'],
  mandatory: false,
  capabilities: Object.freeze({ independentReview: false, delegation: false, workers: false, fallback: false, coordinatorCalls: 0 }),
})

/** Same execution policy as Muse for the one agent; review/completion are not strategy decisions. */
function decide(view, event) {
  if (event && event.type === 'explicit-review') return [{ kind: 'refuse', code: 'nova-simple-review-is-controller-owned', notice: 'Nova Simple review is run by the Controller (N03), not requested through the agent.', noticeForm: 'nova-simple-review' }]
  return muse.decide(view, event)
}

function create() { return Object.freeze({ id: NOVA_SIMPLE_STRATEGY_ID, decide, readiness: muse.readiness ? (context) => muse.readiness(context) : () => ({ ready: true, reason: null }) }) }

module.exports = { descriptor, create, decide, NOVA_SIMPLE_STRATEGY_ID }

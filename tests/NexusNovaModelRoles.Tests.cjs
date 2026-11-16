'use strict'

/**
 * Provider-neutral model registry and role routing (config/nexus/{nova-models.json, model-roles.cjs}).
 * Eligibility (what may serve a role) is separate from selection (what a role uses). Nothing here contacts a provider:
 * live validation is tests/live/NexusNovaModelProbe.cjs (evidence/complex/model-probe.json).
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadModelRoles, ROLES, REQUIRED_ROLES } = require('../config/nexus/model-roles.cjs')
const { createModelPolicy } = require('../config/nexus/model-eligibility.cjs')

const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'nexus', 'nova-models.json'), 'utf8'))
const clone = () => JSON.parse(JSON.stringify(DOC))
let passed = 0
const pass = (name) => { passed += 1; console.log('PASS: ' + name) }

function main() {
  // 1. the shipped registry is valid for every strategy and routes only OpenCode Go
  for (const strategy of ['simple', 'complex', 'parallel']) {
    const m = loadModelRoles(DOC, { strategy }); assert.equal(m.ok, true, strategy + ': ' + m.problems.join('; '))
    for (const role of REQUIRED_ROLES[strategy]) assert.equal(m.route(role).provider, 'opencode-go', strategy + '/' + role)
  }
  const complex = loadModelRoles(DOC, { strategy: 'complex' })
  assert.deepEqual(ROLES, ['classifier', 'orchestrator', 'primaryWorker', 'secondaryWorker', 'reviewer'])
  // roles are independently routable: not one model for all of them
  assert.notEqual(complex.route('orchestrator').model, complex.route('primaryWorker').model)
  assert.notEqual(complex.route('reviewer').model, complex.route('primaryWorker').model)
  assert.deepEqual(complex.reviewerIndependence(), { sameProviderAsWorker: true, sameModelAsWorker: false })
  pass('the shipped registry is valid for Simple, Complex and Parallel, routes only OpenCode Go, and does not assume one model for every role')

  // 2. only verified models enter the N02 catalog; an unavailable model is registered but unusable
  const catalog = complex.catalog()
  assert.ok(catalog.every((e) => e.available === true && e.provider === 'opencode-go' && e.billing === 'subscription' && e.usageReporting === 'provider'))
  assert.equal(catalog.some((e) => e.model === 'deepseek-v4-pro'), false, 'a model the provider refused on the Responses route is not in the catalog')
  const bad = clone(); bad.roleRouting.orchestrator = { provider: 'opencode-go', model: 'deepseek-v4-pro' }
  assert.match(loadModelRoles(bad, { strategy: 'complex' }).problems.join(';'), /deepseek-v4-pro is unavailable, not verified available/)
  const policy = createModelPolicy({ catalog })
  assert.equal(policy.check({ provider: 'opencode-go', model: 'glm-5.3', role: 'orchestrator' }).ok, true)
  assert.equal(policy.check({ provider: 'opencode-go', model: 'glm-5.3', role: 'engineer' }).reason, 'role-not-permitted-for-model', 'N02 itself enforces model roles per call (worker roles are admitted as engineer calls)')
  assert.equal(policy.check({ provider: 'opencode-go', model: 'muse-spark-1.3-contributor', role: 'engineer' }).ok, true)
  assert.equal(policy.check({ provider: 'opencode-go', model: 'deepseek-v4-pro', role: 'orchestrator' }).reason, 'model-unknown')
  pass('only verified models reach the N02 catalog; N02 enforces the per-role eligibility on every call; a provider-refused model cannot be routed')

  // 3. eligibility and selection are separate: eligible is not preferred, ineligible cannot be selected
  const e = clone(); e.roleRouting.orchestrator = { provider: 'opencode-go', model: 'kimi-k3' }   // eligible alternative: configuration only
  assert.equal(loadModelRoles(e, { strategy: 'complex' }).route('orchestrator').model, 'kimi-k3')
  const ineligible = clone(); ineligible.roleRouting.primaryWorker = { provider: 'opencode-go', model: 'glm-5.3' }   // no tool-calling, not a worker model
  assert.match(loadModelRoles(ineligible, { strategy: 'complex' }).problems.join(';'), /primaryWorker: glm-5.3 is not eligible for this role/)
  const noTools = clone(); noTools.models.find((m) => m.model === 'glm-5.3').roles.push('primaryWorker'); noTools.roleRouting.primaryWorker = { provider: 'opencode-go', model: 'glm-5.3' }
  assert.match(loadModelRoles(noTools, { strategy: 'complex' }).problems.join(';'), /no verified tool-calling capability/, 'a worker route needs verified tool use')
  const ghost = clone(); ghost.roleRouting.reviewer = { provider: 'opencode-go', model: 'invented-model-9' }
  assert.match(loadModelRoles(ghost, { strategy: 'complex' }).problems.join(';'), /not registered/)
  const missing = clone(); delete missing.roleRouting.orchestrator
  assert.match(loadModelRoles(missing, { strategy: 'complex' }).problems.join(';'), /orchestrator: no route configured/)
  assert.throws(() => loadModelRoles(ghost, { strategy: 'complex' }).route('reviewer'), (err) => err.code === 'MODEL_ROUTE_INVALID')
  pass('eligibility is separate from selection: an eligible alternative is configuration only; an ineligible, unregistered, tool-less-worker or missing route is refused with a stable reason')

  // 4. validation against the ACTUAL provider connection (its own model list)
  const listed = ['muse-spark-1.3-contributor', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3', 'qwen3.8-max', 'deepseek-v4-pro']
  assert.equal(loadModelRoles(DOC, { strategy: 'complex', providerModels: listed }).ok, true)
  const withoutKimi = listed.filter((id) => id !== 'kimi-k3')
  assert.match(loadModelRoles(DOC, { strategy: 'complex', providerModels: withoutKimi }).problems.join(';'), /reviewer: kimi-k3 is not listed by the opencode-go connection/, 'a route the provider no longer lists is refused')
  pass('routes are validated against the provider connection\'s own model list when it is supplied: a model the provider does not list cannot be routed')

  // 5. the active provider pool: a new provider is configuration, and is refused until authorized for roles and strategy
  const add = clone()
  add.providers.acme = { protocol: 'openai-responses', baseURL: 'https://example.invalid/v1', credentialRef: 'ACME_KEY', billing: 'metered', usageReporting: 'provider', authorizedRoles: ['orchestrator'], authorizedStrategies: ['parallel'] }
  add.models.push({ provider: 'acme', model: 'acme-1', roles: ['orchestrator'], capabilities: ['reasoning'], limits: { contextTokens: 100000, maxOutputTokens: 8000 }, pricing: null, availability: { status: 'verified' } })
  add.roleRouting.orchestrator = { provider: 'acme', model: 'acme-1' }
  let r = loadModelRoles(add, { strategy: 'complex' })
  assert.match(r.problems.join(';'), /provider acme is not authorized for strategy complex/, 'registered but not authorized for Complex: refused')
  add.providers.acme.authorizedStrategies.push('complex')
  r = loadModelRoles(add, { strategy: 'complex' })
  assert.match(r.problems.join(';'), /not in the active provider pool of strategy complex/, 'authorized but not in the active pool: refused')
  add.activeProviders.complex.push('acme')
  r = loadModelRoles(add, { strategy: 'complex' }); assert.equal(r.ok, true, r.problems.join(';'))
  assert.equal(r.route('orchestrator').provider, 'acme', 'adding a provider needed registration, role/strategy authorization and pool membership: no strategy code changed')
  assert.deepEqual(r.restrictionsFor('complex').allowProviders.sort(), ['acme', 'opencode-go'])
  assert.deepEqual(loadModelRoles(DOC, { strategy: 'complex' }).restrictionsFor('complex'), { allowProviders: ['opencode-go'] }, 'the shipped pool is OpenCode Go only')
  const roleBad = clone(); roleBad.models.find((m) => m.model === 'glm-5.3').roles.push('secondaryWorker'); roleBad.providers['opencode-go'].authorizedRoles = ['orchestrator']
  assert.match(loadModelRoles(roleBad, {}).problems.join(';'), /does not authorize/)
  pass('provider expansion is configuration: a new provider is refused until it is registered, authorized for the role and strategy, and added to the active pool; the shipped pool is OpenCode Go only')

  // 6. structural validation
  assert.equal(loadModelRoles({ schema: 'wrong' }, {}).ok, false)
  const dup = clone(); dup.models.push(dup.models[0]); assert.match(loadModelRoles(dup, {}).problems.join(';'), /duplicate model/)
  const price = clone(); price.models[1].pricing = { reliable: false }; assert.match(loadModelRoles(price, {}).problems.join(';'), /pricing must be reliable or absent/)
  const status = clone(); status.models[1].availability = { status: 'maybe' }; assert.match(loadModelRoles(status, {}).problems.join(';'), /no valid availability status/)
  assert.ok(Object.isFrozen(loadModelRoles(DOC, {})) && Object.isFrozen(complex.route('reviewer')))
  // structured output is a verified, per-model capability: asked for only where the registry says the routed model has it
  assert.deepEqual(['orchestrator', 'primaryWorker', 'reviewer'].map((r) => complex.supports(r, 'json-object')), [true, true, true])
  assert.equal(complex.supports('orchestrator', 'tool-calling'), false, 'a capability the routed model does not have'); assert.equal(complex.supports('classifier', 'json-object'), true); assert.equal(complex.supports('secondaryWorker', 'json-object'), true)
  const noJson = clone(); noJson.models.find((m) => m.model === 'glm-5.3').capabilities = ['reasoning']; assert.equal(loadModelRoles(noJson, { strategy: 'complex' }).supports('orchestrator', 'json-object'), false)
  const unrouted = clone(); delete unrouted.roleRouting.classifier; assert.equal(loadModelRoles(unrouted, { strategy: 'complex' }).supports('classifier', 'json-object'), false, 'an unrouted role supports nothing and never throws')
  const unavailable = clone(); unavailable.roleRouting.orchestrator = { provider: 'opencode-go', model: 'deepseek-v4-pro' }; assert.equal(loadModelRoles(unavailable, {}).supports('orchestrator', 'json-object'), false)
  // reasoning effort is a per-model VERIFIED option too: only the verified level of a model that has it, never for an unrouted/unavailable route
  assert.deepEqual(['orchestrator', 'reviewer'].map((r) => complex.reasoningEffort(r, 'low')), [true, true], 'the routed orchestrator and reviewer models both have the verified option (planner probe, reviewer probe)'); assert.equal(complex.reasoningEffort('orchestrator', 'high'), false, 'an unverified level is not offered'); assert.equal(complex.reasoningEffort('classifier', 'low'), true, 'the routed classifier (glm-5.3) has the verified option (classifier probe)')
  // the classifier request policy: bounded, and only options the registry verified for the ROUTED model
  assert.deepEqual({ ...complex.classifierPolicy() }, { maxOutputTokens: 4096, timeoutMs: 90000, responseFormat: 'json_object', reasoningEffort: 'low' })
  const flashRouted = clone(); flashRouted.roleRouting.classifier = { provider: 'opencode-go', model: 'glm-5.3-flash' }; const fp = loadModelRoles(flashRouted, { strategy: 'complex' }).classifierPolicy(); assert.deepEqual([fp.responseFormat, fp.reasoningEffort], ['json_object', null], 'a model without a configurable effort is never asked for one')
  const plainClassifier = clone(); plainClassifier.models.find((m) => m.model === 'glm-5.3').capabilities = ['reasoning']; assert.equal(loadModelRoles(plainClassifier, { strategy: 'complex' }).classifierPolicy().responseFormat, null, 'no structured output without the verified capability')
  assert.deepEqual({ ...complex.classifierPolicy({ maxOutputTokens: 2048, timeoutMs: 30000, reasoningEffort: null }) }, { maxOutputTokens: 2048, timeoutMs: 30000, responseFormat: 'json_object', reasoningEffort: null })
  assert.deepEqual({ ...complex.classifierPolicy({ maxOutputTokens: -1, timeoutMs: 5, reasoningEffort: 'extreme' }) }, { maxOutputTokens: 4096, timeoutMs: 90000, responseFormat: 'json_object', reasoningEffort: 'low' }, 'invalid options fall back to the bounded defaults')
  const reviewerUnverified = clone(); reviewerUnverified.models.find((m) => m.model === 'kimi-k3').reasoning = { configurable: false, levels: [] }; assert.equal(loadModelRoles(reviewerUnverified, { strategy: 'complex' }).reasoningEffort('reviewer', 'low'), false, 'a reviewer model without the verified option is never asked for it')
  const noEffort = clone(); noEffort.models.find((m) => m.model === 'glm-5.3').reasoning = { configurable: false, levels: [] }; assert.equal(loadModelRoles(noEffort, { strategy: 'complex' }).reasoningEffort('orchestrator', 'low'), false)
  assert.equal(loadModelRoles(unrouted, { strategy: 'complex' }).reasoningEffort('classifier', 'low'), false); assert.equal(loadModelRoles(unavailable, {}).reasoningEffort('orchestrator', 'low'), false)
  pass('json-object structured output is a per-model verified capability (probe evidence); an unrouted, unavailable or capability-less route reports false')
  pass('malformed registries are refused (schema, duplicates, unreliable pricing, invalid availability); results are frozen')

  // 7. the reusable N03 reviewer request policy: only registry-VERIFIED options for the routed reviewer, bounded cap and timeout, budget-fitted input
  for (const strategy of ['simple', 'complex', 'parallel']) {
    const policy = loadModelRoles(DOC, { strategy }).reviewerPolicy()
    assert.deepEqual({ ...policy }, { maxOutputTokens: 8192, timeoutMs: 240000, responseFormat: 'json_object', reasoningEffort: 'low', fitInputToBudget: true }, strategy + ': the same verified policy for every strategy'); assert.ok(Object.isFrozen(policy))
  }
  const noJsonReviewer = clone(); noJsonReviewer.models.find((m) => m.model === 'kimi-k3').capabilities = ['reasoning']
  assert.equal(loadModelRoles(noJsonReviewer, { strategy: 'simple' }).reviewerPolicy().responseFormat, null, 'structured output is not requested from a reviewer model that is not verified to have it')
  assert.equal(loadModelRoles(reviewerUnverified, { strategy: 'simple' }).reviewerPolicy().reasoningEffort, null, 'no reasoning effort for a reviewer model whose registry entry does not verify it')
  const policyOptions = loadModelRoles(DOC, { strategy: 'simple' }).reviewerPolicy
  assert.equal(policyOptions({ reasoningEffort: null }).reasoningEffort, null, 'the option can be disabled explicitly'); assert.equal(policyOptions({ reasoningEffort: 'high' }).reasoningEffort, null, 'a level the registry has not verified is never requested even when configured')
  assert.deepEqual([policyOptions({ maxOutputTokens: -5, timeoutMs: 5 }).maxOutputTokens, policyOptions({ maxOutputTokens: -5, timeoutMs: 5 }).timeoutMs], [8192, 240000], 'an invalid cap or timeout falls back to the bounded defaults'); assert.equal(policyOptions({ maxOutputTokens: 4096, timeoutMs: 60000 }).maxOutputTokens, 4096)
  assert.equal(policyOptions({ timeoutMs: 10 * 60 * 1000 + 1 }).timeoutMs, 240000, 'the timeout is bounded')
  const unrouted2 = clone(); delete unrouted2.roleRouting.reviewer; const bare = loadModelRoles(unrouted2, { strategy: 'complex' }).reviewerPolicy(); assert.deepEqual([bare.responseFormat, bare.reasoningEffort], [null, null], 'an unrouted reviewer gets the unchanged request and never throws')
  pass('the reviewer request policy is derived from verified registry facts only (structured output, effort level), bounded, identical for Simple/Complex/Parallel, and degrades to the unchanged request')
}

main(); console.log('NexusNovaModelRoles: ' + passed + ' assertion groups passed.')

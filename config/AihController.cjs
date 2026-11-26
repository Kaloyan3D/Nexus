'use strict'

/**
 * aih-controller — the GUI -> deterministic-controller bridge for AI Harness.
 *
 * The vNext controller (TaskController.ps1 / Routing.ps1 / CodexReview.ps1)
 * lives on the PowerShell plane and is invoked by the CLI (aih-task,
 * aih-route, aih-context, aih-review). Previously the Web GUI message path
 * went straight from the chat to the root DeepSeek model with no task state,
 * no routing decision, and no way for an explicit user review request to
 * reach the independent review service.
 *
 * This plugin is mounted in the aih-engineering and aih-deepseek agent
 * presets (see Setup.ps1). It:
 *
 *  - binds every GUI session to a TaskController task and records the routing
 *    decision (execution class) as real controller state;
 *  - exposes DSH_AIH_TASK_ID / DSH_AIH_EXECUTION_CLASS / DSH_AIH_REVIEW_REQUIRED
 *    to the agent environment so the selected execution path is visible;
 *  - posts a visible controller notice into the session so the UI shows the
 *    execution path (ENGINEER NORMAL vs INDEPENDENT REVIEW);
 *  - implements the explicit /review (legacy /codex-review) command:
 *    TaskController -> execution class reviewer -> review packet (budget
 *    enforcement is POLICY-DRIVEN via codex.automaticReview.enforceLimits,
 *    disabled by default) -> ONE fresh read-only independent review ->
 *    ReviewResult -> telemetry. No engineering audit runs first; the turn is
 *    rejected so the review is controller-owned (0 engineer calls);
 *  - feeds deterministic failure signals (turn errors) into the routing
 *    state, so the same normalized-failure escalation to the reviewer works
 *    from GUI sessions;
 *  - returns review findings to the Deep Engineer for repair
 *    (review-findings signal).
 *
 * The reviewer is never exposed to the model as a tool: the preset keeps
 * tool-subagent-codex disabled and the review service is invoked only by this
 * controller bridge, always through New-AihReviewPacket policy-driven
 * enforcement (TASK-0007: unlimited review context unless the policy opts
 * back into the legacy hard budgets with enforceLimits=true).
 * The reviewer model is resolved from the ACTIVE ENGINEERING PROFILE (the
 * reviewer role); it can never become the root engineering model.
 */

const sessionReader = require('./Dsh-SessionEvents.cjs')
const messageSource = require('./Nexus-MessageSource.cjs')
const { promisify } = require('node:util')
const { createRequire } = require('node:module')
const presetShellEnvironment = require('./Preset-ShellEnvironment.cjs')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const engineeringProfiles = require('./Engineering-Profiles.cjs')
const engineeringIsolation = require('./Engineering-Isolation.cjs')
const museIsolation = require('./Muse-Isolation.cjs')
const registryShadowBinding = require('./registry/shadow-binding.cjs')
const registrySessionBinding = require('./registry/session-binding.cjs')
const registryService = require('./registry/service.cjs')
const contextCompaction = require('./ContextCompaction.cjs')
const compilerShadowHost = require('./ContextCompilerShadowHostV2.cjs')
const memoryProducerHost = require('./ContextMemoryProducerHostV2.cjs')
const compilerActiveHost = require('./ContextCompilerActiveHostV2.cjs')
const opencodeActiveHost = require('./ContextCompilerActiveOpencodeHostV2.cjs')
// P1 plugin-first foundation: the trusted host Nexus Controller (strategy
// dispatch, transition lanes, session-event claims, readiness) and its single
// legacy PowerShell runner. This file is the per-plane compatibility bridge.
const nexusControllerHost = require('./nexus/controller.cjs')
const nexusLegacyCli = require('./nexus/legacy-cli.cjs')
// P2-A: the host Controller owns the single session-binding writer; the
// durable reader and authority stamp are the same verbatim functions.
const nexusBindingStore = require('./nexus/binding-store.cjs')
const { loadBindings } = nexusBindingStore

const REVIEW_COMMAND = /^\s*\/(?:codex-)?review\b/i
const VERIFY_COMMAND = /^\s*\/verify\b/i
// Phase V0/V1: /visual-review is an ORTHOGONAL controller-owned command (the
// read-only visual reviewer capability). It is NOT an execution class, never
// changes routing semantics, and never hands the visual model a tool.
const VISUAL_REVIEW_COMMAND = /^\s*\/visual-review\b/i
// TASK-0007: these are NOT the review budget anymore. They are the LEGACY
// hard-budget fallbacks, used ONLY when the routing policy cannot be read or
// opts back into enforcement with codex.automaticReview.enforceLimits=true.
// The shipped Nexus policy sets enforceLimits=false: the controller bridge
// must not impose a file count or a context-token ceiling on its own.
const LEGACY_MAX_FILES = 8
const LEGACY_MAX_CONTEXT_TOKENS = 30000

// ── review budget policy (TASK-0007) ────────────────────────────────────────
//
// codex.automaticReview.enforceLimits decides whether the LEGACY hard budgets
// (file count / diff lines / context tokens / calls per task / output tokens)
// apply to the independent review. The shipped default is FALSE: unlimited
// review context, with only the provider/model context window as a real
// capacity boundary (surfaced as a provider-capacity error by the review
// transport). A missing flag or an unreadable policy fails SAFE to the
// legacy enforced behavior.
const REVIEW_BUDGET_POLICY_CACHE = new Map()

function reviewBudgetPolicy(installRoot) {
  // Direct helper calls (including checkout-local diagnostics/tests) resolve
  // from configured runtime state first, then from this checked-out module.
  // The live plugin path always supplies apply()'s validated installRoot.
  const root = installRoot
    ? path.resolve(String(installRoot))
    : process.env.AIH_INSTALL_ROOT
      ? path.resolve(process.env.AIH_INSTALL_ROOT)
      : process.env.DSH_HOME
        ? path.dirname(path.resolve(process.env.DSH_HOME))
        : path.resolve(__dirname, '..')
  const policyPath = path.join(root, 'config', 'routing-policy.json')
  const fallback = { enforceLimits: true, maxFiles: LEGACY_MAX_FILES, maxContextTokens: LEGACY_MAX_CONTEXT_TOKENS, source: 'fallback' }
  let mtimeMs = null
  try { mtimeMs = fs.statSync(policyPath).mtimeMs } catch { return fallback }
  const cached = REVIEW_BUDGET_POLICY_CACHE.get(policyPath)
  if (cached && cached.mtimeMs === mtimeMs) return cached.value
  let value = fallback
  try {
    const document = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
    const review = document && document.codex && document.codex.automaticReview
    if (review && typeof review === 'object') {
      value = {
        enforceLimits: review.enforceLimits === undefined ? true : Boolean(review.enforceLimits),
        maxFiles: Number.isFinite(Number(review.maxFiles)) ? Number(review.maxFiles) : LEGACY_MAX_FILES,
        maxContextTokens: Number.isFinite(Number(review.maxContextTokens)) ? Number(review.maxContextTokens) : LEGACY_MAX_CONTEXT_TOKENS,
        source: 'policy',
      }
    }
  } catch { value = fallback }
  REVIEW_BUDGET_POLICY_CACHE.set(policyPath, { mtimeMs, value })
  return value
}

// ── pure helpers (exported for deterministic tests) ─────────────────────────

function isReviewCommand(text) {
  return typeof text === 'string' && REVIEW_COMMAND.test(text)
}

function isVerifyCommand(text) {
  return typeof text === 'string' && VERIFY_COMMAND.test(text)
}

function isVisualReviewCommand(text) {
  return typeof text === 'string' && VISUAL_REVIEW_COMMAND.test(text)
}

// Image path-shaped tokens inside a /visual-review prompt. Extensions cover
// the evidence the V1 packet budget accepts (screenshots + references).
const VISUAL_IMAGE_TOKEN_RE = /[^\s'"`]+\.(?:png|jpe?g|webp|gif)(?![\w.])/gi

/**
 * Deterministic /visual-review request decomposition: path-shaped tokens that
 * resolve to files become screenshot evidence (missing paths are KEPT so the
 * controller service fails closed with a structured 'invalid image path'
 * error instead of silently reviewing something else); the remaining text is
 * the review question. This is input metadata, never model reasoning.
 */
function visualReviewRequestOf(text, workspace) {
  const remainder = typeof text === 'string' ? text.replace(/^\s*\/visual-review\b[\s:]*/i, '').trim() : ''
  const tokens = []
  VISUAL_IMAGE_TOKEN_RE.lastIndex = 0
  let match
  while ((match = VISUAL_IMAGE_TOKEN_RE.exec(remainder)) !== null) tokens.push(match[0])
  const screenshots = []
  const seen = new Set()
  for (const token of tokens) {
    const candidate = path.isAbsolute(token) ? token : path.resolve(String(workspace || '.'), token)
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    screenshots.push(candidate)
  }
  let question = remainder
  for (const token of tokens) question = question.split(token).join(' ')
  question = question.replace(/\s+/g, ' ').trim()
  return { question, screenshots, references: [], platform: 'unknown' }
}

/**
 * Cheap deterministic INPUT classification for the controller's production
 * pre-step boundary. This classifies the requested operation, never model
 * reasoning text, and never calls another model. Rich clients can use the
 * PowerShell structured contract directly; this conservative adapter exists
 * for ordinary GUI prompts.
 */
const IMPLEMENTATION_REQUEST_RE = /^(implement|build|fix|change|update|create|add|remove|refactor|rename|apply|write|edit)\b/i
const EMPIRICAL_REQUEST_RE = /^(does|is|what (type|value|exit code)|how does).*\b(runtime|serialize|serialise|regex|path|command|powershell|node|exit code)\b/i
const REPOSITORY_REQUEST_RES = [
  /^(where|which (file|function|test|config|module|script|component|code path)|what does (the )?(current|repository|implementation)|find (the )?(symbol|references|callers|definition|implementation))\b/i,
  /^(inspect|locate|trace|show|identify)\b/i,
  /^(explain|describe|show)\s+how\s+(the\s+)?(current|existing|repository|implementation|controller|code)\b/i,
  /^how\s+does\s+(the\s+)?(current|existing|repository|implementation|controller|code)\b/i,
  /^what\s+currently\s+(handles|implements|writes|reads|routes|resolves|creates|updates)\b/i,
  /\b(current|existing)\s+(implementation|code|controller|architecture|code path|routing|verification)\b/i,
  /\b(where|how)\s+[^?\n]*\b(defined|implemented|wired|connected|resolved|handled|written|used|called)\b/i,
]
const PRESCRIPTIVE_JUDGMENT_RES = [
  /\bshould\b/i,
  /^(recommend|design|choose|propose|decide)\b/i,
  /\b(best|better|safer)\s+(architecture|approach|design|option|strategy)\b/i,
]

function classifyEpistemicPrompt(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (IMPLEMENTATION_REQUEST_RE.test(value)) {
    return { kind: 'judgment', implementationReady: true, probeAvailable: false, repositoryAvailable: true, subject: 'implementation.request' }
  }
  // Runtime-observable questions win over generic references to "current"
  // implementation: empirical uncertainty should be measured, not read or
  // reasoned about.
  if (EMPIRICAL_REQUEST_RE.test(value)) {
    return { kind: 'empirical', implementationReady: false, probeAvailable: true, probeCost: 'low', probeRisk: 'safe', expectedInformationGain: 'high', decisionRelevance: 'medium', repositoryAvailable: true, subject: 'runtime.question' }
  }
  const prescriptive = PRESCRIPTIVE_JUDGMENT_RES.some((re) => re.test(value))
  const repositoryDescriptive = REPOSITORY_REQUEST_RES.some((re) => re.test(value))
  if (repositoryDescriptive && !prescriptive) {
    return { kind: 'repository', implementationReady: false, probeAvailable: false, repositoryAvailable: true, subject: 'repository.question' }
  }
  if (prescriptive) {
    return { kind: 'judgment', implementationReady: false, probeAvailable: false, repositoryAvailable: true, subject: 'engineering.judgment' }
  }
  return { kind: 'judgment', implementationReady: false, probeAvailable: false, repositoryAvailable: true, subject: 'engineering.question' }
}

/**
 * Parse the authoritative DSH assistant/chunk usage event. DSH reports newly
 * processed (uncached) input in inputTokens and cache hits separately in
 * cacheReadTokens. Missing cacheReadTokens means no cache hit for that call.
 * No cost is inferred here.
 */
function engineeringUsageOfEvent(event) {
  if (!event || event.type !== 'assistant/chunk') return null
  const data = event.data
  const chunk = data && data.chunk
  const usage = chunk && chunk.type === 'usage' ? chunk.usage : null
  if (!usage || typeof usage !== 'object') return null
  const uncached = Number(usage.inputTokens)
  const output = Number(usage.outputTokens)
  const cache = usage.cacheReadTokens === undefined || usage.cacheReadTokens === null ? 0 : Number(usage.cacheReadTokens)
  if (!Number.isFinite(uncached) || !Number.isFinite(output) || !Number.isFinite(cache)) return null
  const inputTokens = Math.max(0, Math.trunc(uncached))
  const cacheReadTokens = Math.max(0, Math.trunc(cache))
  const outputTokens = Math.max(0, Math.trunc(output))
  const turn = data && data.turn !== undefined && data.turn !== null ? String(data.turn) : ''
  const step = data && data.step !== undefined && data.step !== null ? String(data.step) : ''
  return {
    turn,
    step,
    stepId: turn || step ? turn + ':' + step : '',
    inputTokens,
    uncachedInputTokens: inputTokens,
    cacheReadTokens,
    outputTokens,
    usageAvailable: true,
  }
}

/** True when an execution class is the read-only reviewer class (canonical
 *  or legacy alias), so old persisted classes keep working. */
function isReviewClass(executionClass) {
  return canonicalExecutionClass(executionClass) === 'reviewer'
}

// Structured CLI recovery, redaction and diagnostics moved verbatim to
// nexus/legacy-cli.cjs (P1); re-bound here so existing exports are unchanged.
const {
  structuredCliStdout,
  verificationCliStdout,
  redactControllerDiagnostic,
  boundedControllerDiagnostic,
  controllerCliFailure,
  parseCliJson,
} = nexusLegacyCli

function reviewQuestionOf(text) {
  if (typeof text !== 'string') return ''
  const match = text.match(/^\s*\/(?:codex-)?review\b[\s:]*(.*)$/is)
  return match ? match[1].trim() : text.trim()
}

// ── deterministic review context classification ─────────────────────────────
//
// Progressive disclosure for explicit reviews: the packet starts from the
// question itself and repository context is added only when the question
// actually needs it.
//
//   A. self-contained inline review  -> 'inline'  (question-only packet)
//   B. explicitly referenced files   -> 'files'   (exactly the named files)
//   C. repository/task review        -> 'bundle'  (Context Engine, in budget)
//
// Classification is deterministic request metadata, not keyword guessing:
// path-shaped tokens that resolve to real workspace files win; otherwise an
// inline code definition (fenced block or function/class/arrow) marks a
// self-contained question; everything else falls through to the Context
// Engine. Existence checks make the decision reproducible for tests.

const REVIEW_FILE_EXTENSIONS =
  'js|cjs|mjs|ts|tsx|jsx|py|ps1|psm1|cs|fs|go|rs|java|kt|rb|php|sh|bat|cmd|sql|md|json|yml|yaml|toml|xml|html|css|vue|svelte|ini|cfg|conf|txt|env'
const REVIEW_FILE_TOKEN_RE = new RegExp('[\\w@][\\w.\/\\\\@+_-]*\.(?:' + REVIEW_FILE_EXTENSIONS + ')(?![\\w.])', 'gi')
const REVIEW_INLINE_CODE_RES = [
  /\`\`\`[\s\S]*?\`\`\`/,
  /\bfunction\s+[\w$]+\s*\([^)]*\)\s*\{/,
  /\bclass\s+[\w$]+\s*\{/,
  /\b(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>\s*\{/,
]
const REVIEW_FILE_MAX_BYTES = 64 * 1024 * 1024

// TASK-0007: maxFiles is the policy-derived cap (LEGACY_MAX_FILES only when
// the policy enforces limits); null or 0 means UNLIMITED.
function referencedFilesOf(question, maxFiles = LEGACY_MAX_FILES) {
  if (typeof question !== 'string') return []
  const tokens = []
  const seen = new Set()
  for (const raw of question.match(REVIEW_FILE_TOKEN_RE) || []) {
    const token = raw.replace(/^[`"'']+|[`"'']+$/g, '').replace(/\\/g, '/')
    if (seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
    if (maxFiles !== null && maxFiles > 0 && tokens.length >= maxFiles) break
  }
  return tokens
}

function hasInlineCode(question) {
  return typeof question === 'string' && REVIEW_INLINE_CODE_RES.some((re) => re.test(question))
}

function resolveReviewFiles(workspace, question, maxFiles = LEGACY_MAX_FILES) {
  const root = path.resolve(String(workspace || ''))
  const slices = []
  for (const token of referencedFilesOf(question, maxFiles)) {
    if (maxFiles !== null && maxFiles > 0 && slices.length >= maxFiles) break
    const candidate = path.resolve(root, token)
    if (candidate !== root && !candidate.startsWith(root + path.sep)) continue
    let stat
    try { stat = fs.statSync(candidate) } catch { continue }
    if (!stat.isFile() || stat.size > REVIEW_FILE_MAX_BYTES) continue
    let content
    try { content = fs.readFileSync(candidate, 'utf8') } catch { continue }
    slices.push({ path: token, score: 0, content, truncated: false })
  }
  return slices
}

function classifyReviewContext(workspace, question, maxFiles = LEGACY_MAX_FILES) {
  if (referencedFilesOf(question, maxFiles).length > 0) {
    return resolveReviewFiles(workspace, question, maxFiles).length > 0 ? 'files' : 'bundle'
  }
  return hasInlineCode(question) ? 'inline' : 'bundle'
}

function textOf(message) {
  if (!message || typeof message !== 'object') return ''
  const blocks = Array.isArray(message.content) ? message.content : []
  const textBlock = blocks.find((block) => block && block.type === 'text' && typeof block.text === 'string')
  return textBlock ? textBlock.text : ''
}

function isUserPrompt(message) {
  return Boolean(
    message &&
      message.role === 'user' &&
      message.source &&
      message.source.kind === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((block) => block && block.type === 'text'),
  )
}

function userPromptMessages(messages) {
  return Array.isArray(messages) ? messages.filter(isUserPrompt) : []
}

function isWorkerAgent(header) {
  return Boolean(header && (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0))
}

// Phase 2: labels describe EXECUTION SEMANTICS, never model identity. The
// actual model/provider for a run is reported separately (routing decision
// fields), so the UI never implies a vendor from the execution class.
// TASK-0007: the review class is "Independent Review (read-only)" — it is
// called "bounded" ONLY when the policy enforces the legacy hard budgets
// (enforceLimits=true), which is not the shipped default.
const EXECUTION_CLASS_LABELS = {
  deterministic: 'Deterministic',
  muse_main: 'Muse · Main Agent',
  engineer_normal: 'Engineer \u00b7 Normal',
  engineer_deep: 'Engineer \u00b7 Deep',
  reviewer: 'Independent Review (read-only)',
  solver: 'Solve (writable, approval-gated)',
}
const LEGACY_EXECUTION_CLASS_ALIASES = {
  deepseek_normal: 'engineer_normal',
  deepseek_deep: 'engineer_deep',
  codex_review: 'reviewer',
  codex_solve: 'solver',
}

function canonicalExecutionClass(executionClass) {
  if (typeof executionClass !== 'string' || executionClass === '') return executionClass
  const key = executionClass.trim().toLowerCase()
  return LEGACY_EXECUTION_CLASS_ALIASES[key] || key
}

function executionClassLabel(executionClass) {
  return EXECUTION_CLASS_LABELS[canonicalExecutionClass(executionClass)] || 'Engineer \u00b7 Normal'
}

// DSH 0.2 session format v4 refuses the retired catch-all `plugin` source kind
// on durable read (cold restore, resume, persistence reads): every producer
// owns its kind. Controller notices therefore use the producer kind
// `aih-controller` (the `plugin` field is kept for existing readers); see
// Nexus-MessageSource.cjs.
function createControllerMessage(text, form) {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: messageSource.controllerSource({ form: form ?? 'notice' }),
  }
}

/**
 * TASK-0007: review result notice. With budget enforcement disabled the
 * Control Room must NOT report the obsolete budget numbers ("8 files /
 * 30000 context tokens / 1 call"); it reports the enforcement state instead:
 * "Budget enforcement: disabled" next to the unchanged read-only/fresh facts.
 */
function reviewResultText(binding, summary, raw) {
  const budget = summary && summary.budget ? summary.budget : null
  const enforced = Boolean(budget && budget.enforceLimits)
  const budgetLine = enforced && budget
    ? 'Budget enforcement: enabled (' + budget.maxFiles + ' files / ' + budget.maxContextTokens + ' context tokens / ' + budget.maxCallsPerTask + ' call)'
    : 'Budget enforcement: disabled'
  const lines = [
    'Controller review result · task ' + binding.taskId,
    'Execution: Independent Review (read-only)',
    'Verdict: ' + summary.verdict,
    'Findings: ' + summary.findings + (summary.severities.length ? ' (' + summary.severities.join(', ') + ')' : ''),
    'Provider: ' + summary.provider + ' · model: ' + summary.model + ' · calls: ' + summary.callCount,
    budgetLine,
    'Read-only: true · fresh context: true · completion authority: controller (reviewer cannot complete the task)',
  ]
  if (raw && typeof raw === 'object') lines.push('Result JSON: ' + JSON.stringify(raw))
  return lines.join('\n')
}

// parseCliJson: see nexus/legacy-cli.cjs (verbatim move).

// ── TASK-0005: task identity / session binding validation ───────────────────
//
// Core invariants implemented here:
//   > TaskController state is authoritative. Session bindings are references
//     only.
//   > TASK DISPLAY IDENTITY != TASK LIFECYCLE IDENTITY.
//   > Once a task has an immutable lifecycle identity, no controller operation
//     may silently target another task merely because it shares TASK-NNNN.
//
//   taskId          'TASK-NNNN' — human-facing label (UI, logs, local
//                   sequencing). NEVER sufficient for durable identity.
//   taskInstanceId  'task_<32 hex>' — immutable lifecycle identity of exactly
//                   one task generation (routing identity, session binding
//                   identity, attempts, review identity, completion identity,
//                   operator gates, telemetry, cross-record joins). Generated
//                   once by TaskController; never reused.

/**
 * Normalize a workspace path for IDENTITY COMPARISON ONLY (never for display
 * or filesystem access). Mirrors status.cjs normalizeWorkspacePath:
 *   - forward slashes become backslashes; separators collapse
 *   - trailing separators are trimmed (a drive root like C:\ stays)
 *   - comparison is case-insensitive (Windows path semantics)
 * Equivalent forms compare equal (C:\Repo == c:\repo\) while
 * prefix-related paths never do (C:\Repo != C:\Repo2). Repository-relative
 * source path case semantics are untouched — this is workspace identity only.
 */
function normalizeWorkspaceIdentity(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return ''
  let normalized = workspace.replace(/[\\/]+/g, '\\')
  while (normalized.length > 3 && normalized.endsWith('\\')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized.toLowerCase()
}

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
 * Compare the workspace recorded in a binding with the CURRENT session
 * workspace. Returns 'workspace-mismatch' when they differ, null otherwise.
 * A missing workspace on either side never compares equal (fail-closed).
 */
function classifyBindingWorkspace(binding, workspace) {
  const bindingWorkspace = binding && typeof binding.workspace === 'string' ? binding.workspace : ''
  const normalizedBinding = normalizeWorkspaceIdentity(bindingWorkspace)
  const normalizedCurrent = normalizeWorkspaceIdentity(workspace)
  if (normalizedBinding === '' || normalizedCurrent === '') return 'workspace-mismatch'
  return normalizedBinding === normalizedCurrent ? null : 'workspace-mismatch'
}

/** Compare a persisted Phase 3.1 session identity with a freshly resolved
 * identity for the immutable session cwd. Missing legacy identity is allowed
 * so it can be upgraded in place; any contradictory identity fails closed. */
function classifyBindingRepositoryIdentity(binding, identity) {
  if (!binding || !identity) return 'repository-identity-missing'
  const fields = ['workspaceId', 'repositoryId', 'checkoutId']
  const hasPersistedIdentity = fields.some((field) => typeof binding[field] === 'string' && binding[field] !== '')
  if (!hasPersistedIdentity) return null
  for (const field of fields) {
    if (typeof binding[field] !== 'string' || binding[field] === '' || binding[field] !== identity[field]) return 'repository-identity-mismatch'
  }
  if (normalizeWorkspaceIdentity(binding.executionRoot) !== normalizeWorkspaceIdentity(identity.executionRoot)) return 'repository-identity-mismatch'
  if (normalizeWorkspaceIdentity(binding.checkoutRootPath) !== normalizeWorkspaceIdentity(identity.checkoutRootPath)) return 'repository-identity-mismatch'
  return null
}

/**
 * Classify a persisted binding against an authoritative TaskController
 * identity result (Task.ps1 -Action test-task). PURE and deterministic:
 *
 *   binding has taskInstanceId + exact instance exists  -> { verdict: 'valid' }
 *   task missing from the ledger                        -> stale 'task-missing'
 *   task exists under a DIFFERENT taskInstanceId        -> stale 'instance-mismatch'
 *   binding has NO taskInstanceId (legacy)              -> stale 'ambiguous-legacy-binding'
 *                                                          (its lifecycle generation
//                                                           cannot be proven, so it
//                                                           must never silently
//                                                           attach to a new
//                                                           generation)
 *
 * An unusable identity result (CLI failure, malformed output, missing ledger,
 * timeout — anything the TaskController could not answer authoritatively)
 * THROWS with code 'binding-validation-inconclusive': the caller must then
 * PRESERVE the binding, create NO replacement task and classify NOTHING as
 * missing. 'exists=false' is trusted only because the TaskController contract
 * guarantees it means 'ledger successfully read, task absent'.
 */
function classifyBindingIdentity(binding, identity) {
  if (!binding || typeof binding !== 'object') {
    const error = new Error('binding identity classification requires a binding')
    error.code = 'binding-validation-inconclusive'
    throw error
  }
  if (!identity || typeof identity !== 'object' || typeof identity.exists !== 'boolean') {
    const error = new Error('task identity could not be validated: the TaskController returned no authoritative answer (validation infrastructure failure)')
    error.code = 'binding-validation-inconclusive'
    throw error
  }
  const bindingInstance = typeof binding.taskInstanceId === 'string' ? binding.taskInstanceId : ''
  if (bindingInstance === '') {
    return { verdict: 'stale', reason: 'ambiguous-legacy-binding' }
  }
  if (!identity.exists) {
    return { verdict: 'stale', reason: 'task-missing' }
  }
  if (identity.instanceMatches !== true) {
    return { verdict: 'stale', reason: 'instance-mismatch' }
  }
  return { verdict: 'valid' }
}

function engineForPreset(preset) {
  return preset === 'aih-muse' ? 'muse' : 'dual'
}

function assertEngineBinding(binding, requestedPreset, authoritativeEngine) {
  const requestedEngine = engineForPreset(requestedPreset)
  const boundEngine = binding && typeof binding.engine === 'string' ? binding.engine : ''
  const taskEngine = typeof authoritativeEngine === 'string' ? authoritativeEngine : boundEngine
  if (!['dual', 'muse'].includes(boundEngine) || !['dual', 'muse'].includes(taskEngine) || requestedEngine !== boundEngine || taskEngine !== boundEngine) {
    const error = new Error(`engine-binding-violation: bound='${boundEngine || 'missing'}', task='${taskEngine || 'missing'}', requested='${requestedEngine}'.`)
    error.code = 'engine-binding-violation'
    throw error
  }
  return boundEngine
}

/**
 * Session-scoped binding validation/recovery lock (Part 13). One stale
 * session + two simultaneous controller events = ONE replacement task: the
 * second event waits for the first recovery to settle and then re-validates
 * against the fresh binding. The lock is PER SESSION — different sessions
 * never block each other.
 */
function createBindingGuard(deps) {
  const locks = new Map()
  async function withSessionBindingLock(sessionId, operation) {
    const key = String(sessionId || '')
    const previous = locks.get(key) || Promise.resolve()
    const run = previous.then(() => operation())
    const tail = run.then(() => null, () => null)
    locks.set(key, tail)
    tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key)
    })
    return run
  }

  async function recoverStaleBinding(agent, session, workspace, promptText, stale, reason, authoritative) {
    // Part 10: structured detection event with the full identity context,
    // removal from memory, persisted removal, then a FRESH authoritative task
    // through the normal binding flow. The stale binding is never pointed at
    // another task that merely shares its taskId, and no task is ever
    // reconstructed from binding contents.
    // TASK-0056: engine immutability survives recovery. The replacement task
    // is created with the EXPLICIT authoritative engine/preset carried forward
    // from the stale binding — never re-resolved from the mutable session
    // preference. ensureBinding guarantees `authoritative` is present and that
    // the requested engine already matched it before any invalidation runs.
    deps.log({
      event: 'stale-binding-detected',
      sessionId: session && session.id ? session.id : null,
      taskId: stale.taskId,
      oldTaskInstanceId: stale.taskInstanceId ?? null,
      oldWorkspace: stale.workspace ?? null,
      currentWorkspace: workspace,
      reason,
    })
    deps.invalidateBinding(stale)
    const created = await deps.createBinding(agent, session, workspace, promptText, authoritative)
    return { binding: created, outcome: 'recovered', stale: { taskId: stale.taskId, reason } }
  }

  /**
   * Validate (and if deterministically proven stale, recover) the session
   * binding under the session-scoped lock. Returns
   *   { binding, outcome: 'valid' | 'bound' | 'recovered', stale? }
   * and THROWS with code 'binding-validation-inconclusive' when validation
   * infrastructure fails (binding preserved, nothing created — Part 12).
   */
  async function ensureBinding(agent, session, workspace, promptText) {
    return withSessionBindingLock(session.id, async () => {
      const binding = deps.bindingFor(session)
      if (!binding) {
        const created = await deps.createBinding(agent, session, workspace, promptText)
        return { binding: created, outcome: 'bound' }
      }
      const workspaceReason = classifyBindingWorkspace(binding, workspace)
      if (workspaceReason) {
        const error = new Error(`session workspace mismatch: binding '${binding.workspace ?? ''}', session '${workspace ?? ''}'`)
        error.code = 'session-workspace-mismatch'
        throw error
      }
      if (typeof deps.validateWorkspaceIdentity === 'function') await deps.validateWorkspaceIdentity(binding, workspace)
      // TASK-0056: engine identity is immutable and is checked BEFORE any
      // stale-binding invalidation/recovery. A stale/missing task must NEVER
      // let the same session switch Muse <-> Dual during recovery. The
      // requested engine comes from the current session preset; the bound
      // engine comes from the persisted binding. Any mismatch — including a
      // legacy binding WITHOUT an engine, which cannot prove its identity —
      // fails closed with engine-binding-violation: no invalidation, no
      // replacement task, no downstream/model call.
      const staleEngine = deps.requestedPresetOf && typeof deps.requestedPresetOf === 'function'
        ? deps.requestedPresetOf(session)
        : binding.preset
      assertEngineBinding(binding, staleEngine)
      const authoritativeEngine = binding.engine
      const authoritativePreset = binding.preset
      // Part 21: a legacy binding WITHOUT taskInstanceId can never prove its
      // lifecycle generation, so it must not silently attach to (possibly
      // different) current controller state. It is stale/ambiguous by
      // definition and is safely rebound through the normal flow — with the
      // SAME engine identity carried forward explicitly.
      const bindingInstance = typeof binding.taskInstanceId === 'string' ? binding.taskInstanceId : ''
      if (bindingInstance === '') {
        return recoverStaleBinding(agent, session, workspace, promptText, binding, 'ambiguous-legacy-binding', { engine: authoritativeEngine, preset: authoritativePreset, ...(binding.registryPin ? { registryPin: binding.registryPin } : {}), ...(binding.registryRefused ? { registryRefused: binding.registryRefused } : {}) })
      }
      // Part 5/8: the authoritative identity test. A TaskController failure
      // here THROWS (inconclusive) — it must never become 'task missing'.
      let identity
      try {
        identity = await deps.testTaskIdentity(workspace, binding.taskId, binding.taskInstanceId)
      } catch (error) {
        if (error && error.code === 'binding-validation-inconclusive') throw error
        // Centralized Part 12 semantics: any validation-infrastructure
        // failure (CLI launch failure, timeout, corrupt ledger, malformed
        // JSON) is INCONCLUSIVE. The caller must preserve the binding, create
        // no replacement task, and classify nothing as missing.
        const wrapped = new Error('task identity could not be validated: ' + String(error && error.message ? error.message : error))
        wrapped.code = 'binding-validation-inconclusive'
        wrapped.cause = error
        throw wrapped
      }
      const verdict = classifyBindingIdentity(binding, identity)
      if (verdict.verdict === 'stale') {
        // TASK-0056: the stale verdict is proven, but the engine check above
        // already ran BEFORE any invalidation. Recovery still carries the
        // original bound engine explicitly so createBinding cannot re-resolve
        // it from the mutable profile preference.
        return recoverStaleBinding(agent, session, workspace, promptText, binding, verdict.reason, { engine: authoritativeEngine, preset: authoritativePreset, ...(binding.registryPin ? { registryPin: binding.registryPin } : {}), ...(binding.registryRefused ? { registryRefused: binding.registryRefused } : {}) })
      }
      assertEngineBinding(binding, binding.preset, identity.boundEngine)
      return { binding, outcome: 'valid' }
    })
  }

  return { ensureBinding, withSessionBindingLock, locks }
}

// Serialize preparation across standing preset mounts that share one data root.
const preparationLocks = createBindingGuard({})

// ── plugin ──────────────────────────────────────────────────────────────────

function resolveInstallRoot(env) {
  // Phase 3.2.5 (root-cause fix for the TASK-0005 e2e baseline failure):
  // the LIVE runtime data root (DSH_HOME) owns install-root identity.
  // AIH_INSTALL_ROOT is an operator override for CLIs that run WITHOUT the
  // DSH runtime. When both are present they are set consistently by the
  // aih entrypoints; when they DISAGREE (isolated test fixtures, relocated
  // data roots, alternate checkouts), resolving the install root from
  // AIH_INSTALL_ROOT sent this bridge's child controller CLIs (Route.ps1,
  // Task.ps1) to the PRODUCTION data root while the bridge itself wrote
  // runtime state under DSH_HOME - cross-root contamination, and the
  // documented fixture contract ("the bridge resolves relative to DSH_HOME")
  // was violated. Priority is therefore DSH_HOME first, AIH_INSTALL_ROOT
  // second. (PowerShell CLIs keep explicit -InstallRoot as the strongest
  // binding; resolveInstallRoot only fills what the caller omits.)
  const environment = env || process.env
  if (environment.DSH_HOME) return path.dirname(path.resolve(environment.DSH_HOME))
  if (environment.AIH_INSTALL_ROOT) return path.resolve(environment.AIH_INSTALL_ROOT)
  throw new Error('Nexus install root is unavailable; launch through the repo-local aih entrypoint.')
}

function apply(ctx) {
  const installRoot = resolveInstallRoot()
  const dataRoot = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(installRoot, 'data')
  const bindingsPath = path.join(dataRoot, 'routing', 'session-bindings.json')
  const tmpRoot = path.join(dataRoot, 'tmp')
  const scriptsRoot = path.join(installRoot, 'scripts')
  // ── P1: trusted host Nexus Controller ────────────────────────────────────
  // The PowerShell runner (host resolution, toolchain root, capture transport,
  // payload files, timeout, structured-failure recovery) moved verbatim to
  // nexus/legacy-cli.cjs and is owned by the host `nexusController` service,
  // together with strategy dispatch, per-generation transition lanes and
  // session-event claims. Inside a Cordis composition this bridge resolves the
  // service at every authority point WITHOUT injecting it: a missing, closed
  // or incompatible host Controller keeps this bridge mounted and makes it
  // refuse (fail closed) instead of unloading the hooks and letting turns run
  // without Controller policy. Bare unit harnesses embed an identical core.
  const bridgePlane = path.basename(__dirname)
  const controllerAccess = nexusControllerHost.resolveControllerAccess(ctx, {
    installRoot,
    dataRoot,
    ownerRoot: path.resolve(__dirname, '..'),
    log: (entry) => log(entry),
  })
  let attachedBridge = { core: null, detach: null, mountId: null }
  function syncBridgeAttachment(core) {
    if (attachedBridge.core === core) return
    try { if (attachedBridge.detach) attachedBridge.detach() } catch { /* previous host already disposed */ }
    attachedBridge = { core: null, detach: null, mountId: null }
    try {
      const detach = core.attachBridge({ plane: bridgePlane })
      attachedBridge = { core, detach, mountId: detach.mountId || null }
    } catch { /* closed host: refused below */ }
  }
  function controllerCore(purpose) {
    const resolved = controllerAccess.get()
    if (resolved.core) {
      syncBridgeAttachment(resolved.core)
      return resolved.core
    }
    const error = new Error('Nexus Controller unavailable (' + resolved.reason + '); ' + purpose + ' refused.')
    error.code = 'nexus-controller-unavailable'
    error.reason = resolved.reason
    throw error
  }
  /** Whether the session belongs to a Nexus-managed task (false when unknown). */
  function turnControllerManaged(session) {
    try { const resolved = controllerAccess.get(); return Boolean(resolved.core && resolved.core.admission && resolved.core.admission.isManaged(session)) } catch { return false }
  }
  // Attach now when the host service is already live; otherwise the first
  // authority point attaches. Detach exactly once when this bridge unloads.
  // Attachment is registration, not authority: attach to the live host service
  // even while it is still acquiring installation ownership. Every turn and
  // binding write still requires an owning host (controllerCore below).
  { const peeked = controllerAccess.peek(); if (peeked) syncBridgeAttachment(peeked) }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { if (attachedBridge.detach) attachedBridge.detach() } catch { /* host disposed first */ }
      attachedBridge = { core: null, detach: null, mountId: null }
    }, 'aih-controller bridge attachment')
  }
  // Task generation lane for Controller-serialized transitions.
  function laneOf(workspace, taskId, taskInstanceId) {
    return taskInstanceId ? String(taskInstanceId) : normalizeWorkspaceIdentity(String(workspace || '')) + '|' + String(taskId || '')
  }
  function laneOfBinding(binding) {
    return laneOf(binding && binding.workspace, binding && binding.taskId, binding && binding.taskInstanceId)
  }
  let bindings = {}
  let bindingsLoadFailure = null
  try { bindings = loadBindings(bindingsPath) } catch (error) { bindingsLoadFailure = error }
  // Read-version metadata detects another writer's authority write (moved
  // verbatim to nexus/binding-store.cjs). It cannot authorize a request.
  const authorityStamp = nexusBindingStore.authorityStamp
  const observedBindingAuthority = new Map(Object.entries(bindings).map(([id, b]) => [id, authorityStamp(b)]))
  const resolveWorkspaceSingleFlight = createSingleFlight(normalizeWorkspaceIdentity)

  function log(entry) {
    try {
      const logDir = path.join(dataRoot, 'logs')
      fs.mkdirSync(logDir, { recursive: true })
      const line = JSON.stringify({ ts: new Date().toISOString(), plugin: 'aih-controller', ...entry })
      fs.appendFileSync(path.join(logDir, 'aih-controller.log'), line + '\n')
    } catch {
      /* logging must never break the agent loop */
    }
  }

  // P2-A: this bridge no longer writes session-bindings.json itself. Its
  // cache and observed authority stamps are committed through the host
  // Controller's single binding writer (nexus/binding-store.cjs), which runs
  // the pre-P2-A merge/refusal/atomic-replace algorithm verbatim. A missing,
  // closed or remounted host refuses the write (strict callers throw, others
  // log), exactly where the old writer would have failed.
  function persistBindings(strict = false, removedSessionId = null) {
    try {
      const core = controllerCore('binding persistence')
      if (!attachedBridge.mountId) {
        const error = new Error('This plane bridge is not attached to the host Controller; the binding write was refused.')
        error.code = 'binding-writer-detached'
        throw error
      }
      core.bindings.commit(attachedBridge.mountId, { cache: bindings, observed: observedBindingAuthority }, { bindingsPath, removedSessionId })
    } catch (error) {
      log({ event: 'bindings-persist-failed', error: String(error) })
      if (strict) throw error
    }
  }

  /**
   * Invoke one controller CLI through the host Controller's single legacy
   * runner (nexus/legacy-cli.cjs). User-derived free text (descriptions,
   * review questions) NEVER travels on the command line: it goes in a UTF-8
   * payload file named by -PayloadFile, and stdout is parsed leniently.
   */
  async function invokePowerShell(script, args, options) {
    const payload = options && options.payload
    // The existing resolver honors DSH_AIH_PROFILE. Scope that input to
    // this child only, deriving it from committed controller authority;
    // global preferences and ordinary callers retain their old behavior.
    const taskBinding = payload && payload.taskInstanceId
      ? Object.values(bindings).find((item) => item.taskInstanceId === payload.taskInstanceId)
      : null
    const selectedProfile = taskBinding && taskBinding.preparationAuthority && taskBinding.preparationAuthority.profile
    const core = controllerCore('controller CLI ' + script)
    return core.legacy.invoke(script, args, {
      payload,
      tolerateNonZeroJson: Boolean(options && options.tolerateNonZeroJson),
      envOverlay: selectedProfile ? { DSH_AIH_PROFILE: selectedProfile } : undefined,
    })
  }

  async function createTask(workspace, description, reviewRequested, engine, preparation) {
    const task = await invokePowerShell('Task.ps1', ['-Action', 'create-task'], {
      payload: { workspace, description, reviewRequested: Boolean(reviewRequested), engine, ...(preparation || {}) },
    })
    if (!task || !task.taskId) throw new Error('aih-controller: task creation returned no taskId')
    return task
  }

  async function resolveWorkspaceIdentity(workspace) {
    return resolveWorkspaceSingleFlight(workspace, async () => {
      const identity = await invokePowerShell('NexusWorkspace.ps1', ['-Action', 'resolve'], {
        payload: { path: workspace },
      })
      if (!identity || !identity.workspaceId || !identity.repositoryId || !identity.checkoutId || !identity.executionRoot || !identity.checkoutRootPath) {
        const error = new Error('aih-controller: Phase 3.1 workspace identity could not be resolved')
        error.code = 'session-workspace-identity-unavailable'
        throw error
      }
      return identity
    })
  }

  async function routeTask(workspace, taskId, description, options = {}) {
    const payload = { workspace, description }
    if (options.signal) payload.signal = options.signal
    if (options.failureReason) payload.failureReason = options.failureReason
    if (options.reviewRequested) payload.reviewRequested = true
    // TASK-0005 Part 16: route requests carry the lifecycle instance; Route.ps1
    // re-validates it against the authoritative ledger (fail closed).
    if (options.taskInstanceId) payload.taskInstanceId = options.taskInstanceId
    if (options.requestedEngine) payload.requestedEngine = options.requestedEngine
    const args = ['-Preset', options.preset ?? 'aih-engineering', '-InstallRoot', installRoot]
    if (taskId) args.push('-TaskId', taskId)
    const bound = Object.values(bindings).find((item) => item.taskInstanceId && item.taskInstanceId === options.taskInstanceId)
    const profileId = options.profileId || (bound && bound.preparationAuthority && bound.preparationAuthority.profile)
    if (profileId) args.push('-ProfileId', profileId)
    if (options.dryRun) args.push('-DryRun')
    const decision = await invokePowerShell('Route.ps1', args, { payload })
    if (!decision || !decision.executionClass) throw new Error('aih-controller: routing returned no execution class')
    return decision
  }

  function loadTransitionConnection(connectionId) {
    try {
      if (typeof connectionId !== 'string' || connectionId === '') return null;
      const svc = registryService.createService({ installRoot, dataRoot });
      const res = svc.getConnections();
      const list = res && Array.isArray(res.connections) ? res.connections : [];
      const hit = list.find((c) => c && c.id === connectionId);
      return hit ? { id: hit.id, status: hit.status ?? null, provenance: hit.provenance ?? null, providerId: hit.providerId ?? null } : null;
    } catch { return null; }
  }

  function registryExecutionVerdict(binding) {
    const cls = registrySessionBinding.classifyRegistryState(binding)
    if (cls.state !== 'pinned') return registrySessionBinding.checkExecutionTarget({ binding, flagOn: registrySessionBinding.isRegistryBindingEnabled(process.env) })
    let target
    try { target = (binding.engine === 'muse' ? museIsolation : engineeringIsolation).controllerTargetFor(installRoot, binding) }
    catch { return { ok: false, code: 'registry-execution-target-unavailable' } }
    const role = binding.engine === 'muse' ? 'muse_main' : target.role
    const entry = registrySessionBinding.mapEntryFor(binding.registryPin, role)
    const connection = entry && entry.target ? loadTransitionConnection(entry.target.connectionId) : null
    return registrySessionBinding.checkExecutionTarget({ binding, target, connection, flagOn: registrySessionBinding.isRegistryBindingEnabled(process.env) })
  }

  // R7.4: a carried pin is historical evidence, never authority for the
  // replacement task. Persist a current-generation pending marker before
  // evaluation/rollback so interruption cannot turn recovery into plain legacy.
  function retireStaleRegistryPin(binding, purpose) {
    const pin = binding && binding.registryPin
    if (!pin || pin.taskInstanceId == null || binding.taskInstanceId == null || pin.taskInstanceId === binding.taskInstanceId) return false
    delete binding.registryPin
    delete binding.bindingAuthority
    const refusal = binding.registryRefused
    if (!refusal || !refusal.generation || refusal.generation.taskInstanceId !== binding.taskInstanceId) {
      binding.registryRefused = { code: 'registry-pending', generation: { taskId: binding.taskId, taskInstanceId: binding.taskInstanceId }, atUtc: new Date().toISOString(), reasons: [] }
    }
    binding.needsRouteCheck = true
    persistBindings()
    log({ event: 'registry-generation-retired', sessionId: binding.sessionId, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId,
      oldTaskId: pin.taskId, oldTaskInstanceId: pin.taskInstanceId, resolutionId: pin.resolutionId, purpose })
    return true
  }

  // R6.3.1 transition choke: EVERY routeTask consumer passes its decision
  // through here before mutating the binding. Returns the decision to
  // execute. Throws fail-closed (callers must not mutate on throw) and may
  // attach pins/markers plus persist them. Legacy sessions pass through
  // untouched in every mode.
  async function enforceRegistryTransition(binding, decision, opts) {
    const o = opts || {};
    const purpose = typeof o.purpose === 'string' ? o.purpose : 'transition';
    const flagOn = registrySessionBinding.isRegistryBindingEnabled(process.env);
    const plan = registrySessionBinding.planTransition({ binding, decision, flagOn, isInitialBind: o.isInitialBind === true });
    const sid = (binding && binding.sessionId) || null;
    const tid = (binding && binding.taskId) || null;
    const iid = (binding && binding.taskInstanceId) || null;
    if (plan.action === 'proceed-legacy') return decision;
    if (plan.reason === 'new-generation' || plan.action === 'rollback-pinned') retireStaleRegistryPin(binding, purpose);
    if (plan.action === 'rollback-refused' || plan.action === 'rollback-pinned') {
      binding.bindingAuthority = 'legacy-rollback';
      persistBindings();
      log({ event: 'registry-rollback', sessionId: sid, taskId: tid, taskInstanceId: iid, purpose, from: plan.action === 'rollback-refused' ? 'refused' : 'pinned-stale-generation', authority: 'legacy-rollback' });
      return decision;
    }
    if (plan.action === 'evaluate-fresh') {
      let shadowOut = o.shadow || null;
      if (!shadowOut) {
        try { shadowOut = registryShadowBinding.runShadowComparison(decision, { installRoot, dataRoot }); }
        catch (e) { shadowOut = { shadowOk: false, parity: false, code: 'shadow-threw', errors: [{ code: 'shadow-threw', message: String((e && e.message) || e) }] }; }
      }
      const verdict = registrySessionBinding.evaluateRegistryBinding(decision, shadowOut, { bindTask: { taskId: tid, taskInstanceId: iid } });
      if (!verdict.ok) {
        binding.registryRefused = { code: verdict.code, generation: { taskId: tid, taskInstanceId: iid }, atUtc: new Date().toISOString(), reasons: (verdict.mismatches || verdict.errors || []).map((m) => m.code) };
        persistBindings();
        log({ event: 'registry-binding-refused', sessionId: sid, taskId: tid, taskInstanceId: iid, purpose, code: verdict.code, reasons: binding.registryRefused.reasons });
        const error = new Error('registry transition refused (' + String(verdict.code) + ') at ' + purpose + ': refusing to proceed without a verified pin');
        error.code = verdict.code; error.mismatches = verdict.mismatches; error.bindingErrors = verdict.errors;
        throw error;
      }
      binding.registryPin = verdict.pin;
      binding.bindingAuthority = 'registry';
      if (binding.registryRefused) delete binding.registryRefused;
      persistBindings();
      log({ event: 'registry-bound', sessionId: sid, taskId: tid, taskInstanceId: iid, purpose, resolutionId: verdict.pin.resolutionId });
      return decision;
    }
    const checked = registrySessionBinding.verifyTransitionTarget(decision, binding.registryPin);
    if (!checked.ok) {
      log({ event: 'registry-transition-refused', sessionId: sid, taskId: tid, taskInstanceId: iid, purpose, code: checked.code, mismatches: (checked.mismatches || []).map((m) => m.code) });
      const error = new Error('registry transition refused (' + String(checked.code) + ') at ' + purpose);
      error.code = checked.code; error.mismatches = checked.mismatches;
      throw error;
    }
    const role = decision && decision.engine === 'muse' ? 'muse_main' : (decision && decision.role);
    const entry = registrySessionBinding.mapEntryFor(binding.registryPin, role);
    const connId = entry && entry.available === true && entry.target ? entry.target.connectionId : null;
    const current = loadTransitionConnection(connId);
    const az = registrySessionBinding.authorizationForTransition(current ? { id: connId, status: current.status, provenance: current.provenance, providerId: current.providerId } : null);
    if (!az.ok) {
      log({ event: 'registry-transition-refused', sessionId: sid, taskId: tid, taskInstanceId: iid, purpose, code: az.code });
      const error = new Error('registry transition refused (' + String(az.code) + ') at ' + purpose + ': current authorization does not entitle a new provider request');
      error.code = az.code;
      throw error;
    }
    return decision;
  }

  // R7.0 command-turn guard for visual and verify branches.
  // Refused or pending generations with the flag ON stop before any
  // model, transport, or verification work. With the flag OFF they
  // convert once to legacy-rollback and proceed. Pinned and legacy
  // sessions proceed (pinned turns already passed the entry gate).
  function guardRegistryCommandTurn(binding, session, purpose) {
    const gflag = registrySessionBinding.isRegistryBindingEnabled(process.env);
    const gcls = registrySessionBinding.classifyRegistryState(binding);
    if (gcls.state === 'legacy' || gcls.state === 'pinned') return null;
    if (!gflag) {
      binding.bindingAuthority = 'legacy-rollback';
      persistBindings();
      log({ event: 'registry-rollback', sessionId: session && session.id ? session.id : null, taskId: binding.taskId || null, taskInstanceId: binding.taskInstanceId || null, purpose, from: gcls.state, authority: 'legacy-rollback' });
      return null;
    }
    const gcode = (gcls.refusal && gcls.refusal.code) || 'registry-refused';
    appendMessage(
      session,
      createControllerMessage(
        'Controller: Registry execution refused (' + String(gcode) + ') for this command turn. No model was invoked and no verification ran.',
        'controller-registry-rejected',
      ),
    );
    log({ event: 'registry-execution-refused', sessionId: session && session.id ? session.id : null, taskId: binding.taskId || null, taskInstanceId: binding.taskInstanceId || null, purpose, code: gcode });
    return { kind: 'reject' };
  }
  async function markReviewRequested(workspace, taskId, taskInstanceId) {
    const args = ['-Action', 'set-review-requested', '-TaskId', taskId]
    if (taskInstanceId) args.push('-TaskInstanceId', taskInstanceId)
    await controllerCore('task transition').transition(laneOf(workspace, taskId, taskInstanceId), 'set-review-requested', () => invokePowerShell('Task.ps1', args, {
      payload: { workspace },
    }))
  }

  /**
   * TASK-0005 Part 5: authoritative task identity lookup through the
   * TaskController CLI (Task.ps1 -Action test-task). Returns the identity
   * contract { exists, taskId, taskInstanceId, instanceMatches } where
   * exists=false means ONLY 'ledger successfully read and task absent'.
   * Any validation-infrastructure failure (launch failure, timeout, corrupt
   * ledger, malformed JSON, non-zero exit) THROWS here — it must never be
   * misread as a missing task (Part 12).
   */
  async function testTaskIdentity(workspace, taskId, taskInstanceId) {
    const args = ['-Action', 'test-task', '-TaskId', taskId]
    if (taskInstanceId) args.push('-TaskInstanceId', taskInstanceId)
    const identity = await invokePowerShell('Task.ps1', args, { payload: { workspace } })
    if (!identity || typeof identity !== 'object' || typeof identity.exists !== 'boolean') {
      const error = new Error('aih-controller: test-task returned no authoritative identity result')
      error.code = 'binding-validation-inconclusive'
      throw error
    }
    return identity
  }

  // ── TASK-0004: controller-owned attempt/verification/gate lifecycle ─────
  // Every GUI lifecycle event below is a REAL producer boundary: attempts and
  // verification records come from the PowerShell controller CLIs (which own
  // the ledger), gates come from the shared gate module, and the browser is
  // never a producer. Nothing here is derived from polling or timestamps.

  function loadGateModule() {
    try {
      const requireFromApp = createRequire(path.join(installRoot, 'app', 'package.json'))
      try {
        return requireFromApp(path.join(dataRoot, 'profiles', 'node_modules', '@nexus', 'controller', 'lib', 'gate.cjs'))
      } catch {
        return requireFromApp(path.join(installRoot, 'ui', 'nexus-controller', 'lib', 'gate.cjs'))
      }
    } catch {
      return null
    }
  }

  const gateModule = loadGateModule()

  // ── TASK-0005: session binding validation / recovery guard ────────────────
  // Part 13: ONE session-scoped in-flight validation/recovery per session id.
  // Two overlapping controller events for the same stale session therefore
  // create exactly ONE replacement task; different sessions never block each
  // other (no global lock).
  const bindingGuard = createBindingGuard({
    bindingFor: (session) => bindingFor(session),
    createBinding: (agent, session, workspace, promptText, authoritative) => bindSession(agent, session, workspace, promptText, authoritative),
    requestedPresetOf: (session) => agentPresetOf(session),
    testTaskIdentity,
    validateWorkspaceIdentity: async (binding, workspace) => {
      const identity = await resolveWorkspaceIdentity(workspace)
      const mismatch = classifyBindingRepositoryIdentity(binding, identity)
      if (mismatch) {
        const error = new Error(`session repository identity mismatch: expected ${binding.repositoryId || 'unrecorded'}/${binding.checkoutId || 'unrecorded'}, actual ${identity.repositoryId}/${identity.checkoutId}`)
        error.code = mismatch
        throw error
      }
      // In-place upgrade for pre-universal bindings. The session cwd is
      // immutable and the Phase 3.1 resolver just validated it, so this adds
      // identity without migrating the session or its task.
      if (!binding.repositoryId) {
        Object.assign(binding, identity)
        binding.workspace = identity.executionRoot
        persistBindings()
      }
    },
    log,
    invalidateBinding: (stale) => {
      const key = stale && stale.sessionId ? stale.sessionId : null
      if (key && bindings[key]) {
        delete bindings[key]
        persistBindings(false, key)
      }
    },
  })

  function attemptsRecordsOf(workspace, taskId) {
    const filePath = path.join(workspace, '.ai-harness', 'runs', taskId, 'attempts.jsonl')
    try {
      const records = []
      for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try { records.push(JSON.parse(trimmed)) } catch { /* skip corrupt line */ }
      }
      return records
    } catch {
      return []
    }
  }

  function latestAttemptOf(workspace, taskId) {
    const records = attemptsRecordsOf(workspace, taskId)
    let latest = null
    for (const record of records) {
      if (record && record.taskId === taskId) latest = record
    }
    return latest
  }

  function attemptIsOpen(record) {
    return Boolean(record && (record.status === 'started' || record.status === 'verifying'))
  }

  // TASK-0005 Part 6: every task-scoped mutation carries the lifecycle
  // instance when the binding has one; TaskController fails closed on a
  // generation mismatch. Centralized at the bridge boundary by always passing
  // binding.taskInstanceId through the payload.
  function instancePayloadOf(binding) {
    return binding && binding.taskInstanceId ? { taskInstanceId: binding.taskInstanceId } : {}
  }

  // Phase 3.2.5: step/milestone-level role selection. EVERY engineering turn
  // selects its CURRENT role deterministically: engineer_normal is the
  // default; engineer_deep requires a task-local structured escalation
  // reason and de-escalates once its artifact is recorded. The task-level
  // classification is never overwritten by this (it stays the initial
  // planning/UI metadata); the step role applies to THIS step and is
  // mirrored into the routing state for the model enforcement layer. The
  // reviewer is never selected by this mechanism. Fail-safe: on any
  // engineering-plane failure the task-level class is used.
  async function selectEngineeringEpistemicStep(binding, turn, promptText) {
    const policyInput = classifyEpistemicPrompt(promptText)
    const uncertainty = await invokePowerShell('Engineering.ps1', ['-Action', 'uncertainty-create', '-TaskId', binding.taskId], {
      payload: {
        workspace: binding.workspace,
        taskInstanceId: binding.taskInstanceId || undefined,
        question: promptText,
        uncertaintyKind: policyInput.kind,
        subject: policyInput.subject,
        decisionImpact: 'medium',
        probeAvailable: Boolean(policyInput.probeAvailable),
        probeCost: policyInput.probeCost || 'low',
        probeRisk: policyInput.probeRisk || 'safe',
        expectedInformationGain: policyInput.expectedInformationGain || 'medium',
        decisionRelevance: policyInput.decisionRelevance || 'medium',
        repositoryAvailable: policyInput.repositoryAvailable !== false,
      },
    })
    if (!uncertainty || !uncertainty.id) return null
    const decision = await invokePowerShell('Engineering.ps1', ['-Action', 'epistemic-step', '-TaskId', binding.taskId, '-Preset', binding.preset || 'aih-engineering'], {
      payload: {
        workspace: binding.workspace,
        taskInstanceId: binding.taskInstanceId || undefined,
        uncertaintyId: uncertainty.id,
        question: promptText,
        implementationReady: Boolean(policyInput.implementationReady),
        stepKind: 'turn',
        milestoneId: turn ? String(turn) : undefined,
      },
    })
    if (!decision || !decision.selectedRole) return null
    if (decision.selectedRole !== 'engineer_normal' && decision.selectedRole !== 'engineer_deep') return null

    let retrieval = null
    let retrievalError = null
    if (decision.selectedAction === 'retrieve') {
      try {
        retrieval = await invokePowerShell('Engineering.ps1', ['-Action', 'working-set-retrieve', '-TaskId', binding.taskId], {
          payload: {
            workspace: binding.workspace,
            taskInstanceId: binding.taskInstanceId || undefined,
            query: promptText,
            maxResults: 20,
          },
        })
      } catch (error) {
        retrievalError = String(error && error.message ? error.message : error)
        log({ event: 'epistemic-retrieve-failed', taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, error: retrievalError })
      }
    }
    return { ...decision, retrieval, retrievalError }
  }

  async function selectEngineeringVerificationAction(binding) {
    const question = 'Acquire final correctness evidence for the current implementation.'
    const uncertainty = await invokePowerShell('Engineering.ps1', ['-Action', 'uncertainty-create', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, ...instancePayloadOf(binding), question, uncertaintyKind: 'verification', subject: 'verification.final', probeAvailable: false },
    })
    if (!uncertainty || !uncertainty.id) return null
    return invokePowerShell('Engineering.ps1', ['-Action', 'epistemic-select', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, ...instancePayloadOf(binding), uncertaintyId: uncertainty.id, verificationRequired: true },
    })
  }

  async function completeEngineeringEpistemicAction(binding, actionId, result, summary, failureSignature) {
    if (!actionId) return null
    return invokePowerShell('Engineering.ps1', ['-Action', 'epistemic-complete', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, ...instancePayloadOf(binding), actionId, actionResult: result, summary: summary || '', failureSignature: failureSignature || '' },
    })
  }

  async function beginAttempt(binding, turn, executionClass) {
    return controllerCore('attempt transition').transition(laneOfBinding(binding), 'begin-attempt', () => invokePowerShell('Task.ps1', ['-Action', 'begin-attempt', '-TaskId', binding.taskId, '-ExecutionClass', executionClass || binding.executionClass || 'engineer_normal'], {
      payload: {
        workspace: binding.workspace,
        sessionId: binding.sessionId,
        startedByTurn: String(turn ?? ''),
        requireNoOpenAttempt: true,
        ...instancePayloadOf(binding),
      },
    }))
  }

  async function attemptEvent(binding, status, extra) {
    const payload = { workspace: binding.workspace, taskId: binding.taskId, status, ...instancePayloadOf(binding) }
    if (extra && extra.reason) payload.reason = extra.reason
    if (extra && extra.failureSignature) payload.failureSignature = extra.failureSignature
    if (extra && extra.evidence) payload.evidence = extra.evidence
    return controllerCore('attempt transition').transition(laneOfBinding(binding), 'attempt-event:' + status, () => invokePowerShell('Task.ps1', ['-Action', 'attempt-event', '-TaskId', binding.taskId], { payload }))
  }

  // Phase 3.2.5: normalize a raw failure text through the deterministic
  // failure classifier (Engineering.ps1 classify-failure) so equivalent
  // failures share ONE stable task-local signature. Never fatal: when the
  // engineering plane is unavailable the caller's label is kept as-is.
  async function classifyFailureSignature(binding, evidence) {
    try {
      const classified = await invokePowerShell('Engineering.ps1', ['-Action', 'classify-failure', '-TaskId', binding.taskId], {
        payload: {
          workspace: binding.workspace,
          taskInstanceId: binding.taskInstanceId || undefined,
          evidenceText: evidence || '',
          actionSummary: 'turn-error',
        },
      })
      if (classified && classified.signature) {
        return { signature: String(classified.signature), classification: String(classified.classification || 'unknown') }
      }
    } catch { /* fail-safe below */ }
    return null
  }

  async function recordFailure(binding, signature, evidence) {
    let failureSignature = signature
    const classified = await classifyFailureSignature(binding, evidence)
    if (classified && classified.signature) failureSignature = classified.signature
    return controllerCore('attempt transition').transition(laneOfBinding(binding), 'failure', () => invokePowerShell('Task.ps1', ['-Action', 'failure', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, failureSignature, evidence: evidence || '', ...instancePayloadOf(binding) },
    }))
  }

  async function writeEvidence(binding, evidenceDoc) {
    return controllerCore('task transition').transition(laneOfBinding(binding), 'evidence', () => invokePowerShell('Task.ps1', ['-Action', 'evidence', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, evidenceDoc, ...instancePayloadOf(binding) },
    }))
  }

  async function completionCheck(binding, codexReviewPassed) {
    const args = ['-Action', 'complete', '-TaskId', binding.taskId]
    if (codexReviewPassed) args.push('-CodexReviewPassed')
    return controllerCore('task transition').transition(laneOfBinding(binding), 'complete', () => invokePowerShell('Task.ps1', args, { payload: { workspace: binding.workspace, ...instancePayloadOf(binding) } }))
  }

  // Phase 3.2.5 production integration: initialize the task-local Engineering
  // lifecycle once, at the same authoritative binding boundary that creates
  // taskInstanceId. The CLI action is idempotent and generation-aware.
  async function initializeEngineeringLifecycle(binding) {
    if (!binding || (binding.executionClass !== 'engineer_normal' && binding.executionClass !== 'engineer_deep')) return null
    return invokePowerShell('Engineering.ps1', ['-Action', 'lifecycle-init', '-TaskId', binding.taskId], {
      payload: {
        workspace: binding.workspace,
        taskInstanceId: binding.taskInstanceId || undefined,
        text: binding.description || '',
      },
    })
  }

  async function planEngineeringVerification(binding) {
    const pwshHost = controllerCore('verification plan').legacy.pwshHost
    await initializeEngineeringLifecycle(binding)
    const requirements = await invokePowerShell('Engineering.ps1', ['-Action', 'requirements-snapshot', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, ...instancePayloadOf(binding) },
    })
    const requirementIds = requirements && Array.isArray(requirements.requirements)
      ? requirements.requirements.filter((item) => item && item.required !== false).map((item) => String(item.id || '')).filter(Boolean)
      : []
    return invokePowerShell('Engineering.ps1', ['-Action', 'plan-verification', '-TaskId', binding.taskId], {
      payload: {
        workspace: binding.workspace,
        ...instancePayloadOf(binding),
        verificationScope: 'final',
        reason: 'Controller-owned /verify final project verification.',
        requirementIds,
        commands: [{
          name: 'aih-verify-project',
          executable: pwshHost,
          argv: ['-File', path.join(scriptsRoot, 'Verify-Project.ps1'), '-Kind', 'all'],
          cwd: binding.workspace,
          timeoutMs: 600000,
        }],
      },
    })
  }

  async function completeEngineeringVerification(binding, plan, result, summary) {
    if (!plan || !plan.verificationId) throw new Error('Engineering verification plan did not return a verificationId.')
    return invokePowerShell('Engineering.ps1', ['-Action', 'complete-verification', '-TaskId', binding.taskId], {
      payload: {
        workspace: binding.workspace,
        ...instancePayloadOf(binding),
        verificationId: plan.verificationId,
        status: result,
        summary,
      },
    })
  }

  function readReviewResult(workspace, taskId) {
    try {
      return JSON.parse(fs.readFileSync(path.join(workspace, '.ai-harness', 'runs', taskId, 'review-result.json'), 'utf8'))
    } catch {
      return null
    }
  }

  function readEvidence(workspace, taskId) {
    try {
      return JSON.parse(fs.readFileSync(path.join(workspace, '.ai-harness', 'runs', taskId, 'evidence.json'), 'utf8'))
    } catch {
      return null
    }
  }

  function ensureGateFor(binding, verdict, attempt) {
    if (!gateModule) {
      log({ event: 'gate-module-unavailable' })
      return null
    }
    try {
      return gateModule.ensureGate(dataRoot, binding, 'review-required', { attempt, reviewVerdict: verdict })
    } catch (error) {
      log({ event: 'gate-ensure-failed', error: String(error) })
      return null
    }
  }

  function supersedeGateFor(binding, reason) {
    if (!gateModule) return null
    try {
      return gateModule.supersedeGate(dataRoot, binding, reason)
    } catch (error) {
      log({ event: 'gate-supersede-failed', error: String(error) })
      return null
    }
  }

  /**
   * Crash reconciliation (restart-safe): an attempt left in 'verifying' by a
   * process crash must never stay open forever. Truth comes only from real
   * records: a completed evidence artifact for that attempt closes it
   * (passed/failed from the artifact); a missing artifact marks it
   * interrupted. Runs at the producer boundary (pre-step), before any new
   * attempt can begin — so a restart never silently creates Attempt N+1.
   */
  async function reconcileAttempt(binding) {
    const latest = latestAttemptOf(binding.workspace, binding.taskId)
    if (!latest || latest.status !== 'verifying') return null
    const evidence = readEvidence(binding.workspace, binding.taskId)
    const evidenceMatches = evidence && evidence.attempt === latest.sequence && typeof evidence.finishedAtUtc === 'string'
    if (evidenceMatches) {
      const checks = Array.isArray(evidence.verification) ? evidence.verification : []
      const failed = checks.some((check) => check && String(check.status || '').toUpperCase() === 'FAIL')
      if (failed) {
        await recordFailure(binding, 'verification-failed', 'verification completed before restart but failed ' + checks.filter((c) => c && String(c.status || '').toUpperCase() === 'FAIL').length + ' check(s)').catch(() => null)
      } else {
        await attemptEvent(binding, 'passed').catch(() => null)
        await runCompletionTail(binding, binding._session).catch((error) => log({ event: 'reconcile-completion-failed', error: String(error) }))
      }
      return { reconciled: true, outcome: failed ? 'failed' : 'passed' }
    }
    await attemptEvent(binding, 'interrupted', { reason: 'verification-incomplete' }).catch(() => null)
    return { reconciled: true, outcome: 'interrupted' }
  }

  // ── Phase V2: controller-owned AUTOMATIC visual verification ───────────
  // Runs at the completion boundary (after deterministic verification has
  // passed): detect visual requirement -> bounded loop (capture -> visual
  // review -> adjudicate -> repair handoff / convergence). The engineering
  // session never types /visual-review; the loop is controller-owned.
  async function runVisualLoop(binding) {
    return invokePowerShell('VisualLoop.ps1', ['-Action', 'iterate', '-TaskId', binding.taskId, '-InstallRoot', installRoot], {
      payload: { workspace: binding.workspace, ...instancePayloadOf(binding) },
    })
  }

  async function detectVisualLoop(binding) {
    return invokePowerShell('VisualLoop.ps1', ['-Action', 'detect', '-TaskId', binding.taskId, '-InstallRoot', installRoot], {
      payload: { workspace: binding.workspace, ...instancePayloadOf(binding) },
    })
  }

  function persistVisualUnavailable(binding, reason) {
    const visualRoot = path.join(binding.workspace, '.ai-harness', 'runs', binding.taskId, 'visual')
    const statePath = path.join(visualRoot, 'state.json')
    let state = null
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch { return null }
    if (!state || state.required !== true) return null
    const exactReason = 'controller invocation failed: ' + String(reason || 'unknown visual-loop failure')
    const reasons = Array.isArray(state.reasons) ? state.reasons.map(String) : []
    if (!reasons.includes(exactReason)) reasons.push(exactReason)
    state.status = 'unavailable'
    state.reasons = reasons.slice(-20)
    state.updatedAtUtc = new Date().toISOString()
    fs.mkdirSync(visualRoot, { recursive: true })
    const temporary = statePath + '.' + crypto.randomUUID() + '.tmp'
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2))
    fs.renameSync(temporary, statePath)
    return state
  }

  function visualRepairPacketText(binding, loop) {
    const lines = [
      'Controller: visual verification requires repair · task ' + binding.taskId + ' · iteration ' + String(loop.iteration) + '/' + String(loop.maxIterations),
      '',
      String(loop.repairPacket || ''),
      '',
      'Repair in this session, then run /verify again: deterministic re-verification is required before the next automatic visual review.',
      'The visual reviewer never edits files; findings were adjudicated by controller policy (rejected findings are listed as IGNORED).',
    ]
    return lines.join('\n')
  }

  // ── Context Compaction V1: controller-owned checkpoint + apply ──────────
  // The task text below is historical context for the NEXT request, never
  // controller truth: routing and completion stay authoritative in
  // TaskController state. Every uncertain boundary keeps old context (KEEP).
  async function lifecycleCli(action, binding, extraArgs, extraPayload) {
    const args = ['-Action', action, '-TaskId', binding.taskId]
    if (Array.isArray(extraArgs)) args.push(...extraArgs)
    return invokePowerShell('ContextLifecycleCli.ps1', args, {
      payload: Object.assign({ workspace: binding.workspace, taskInstanceId: binding.taskInstanceId || undefined }, extraPayload || {}),
    })
  }

  async function evaluateContextCompactionAtCompletion(binding, session) {
    if (!binding || !binding.taskInstanceId) return null
    const sessionId = session && session.id ? String(session.id) : ''
    const eligibility = await lifecycleCli('eligibility', binding, [], { sessionId })
    if (!eligibility || eligibility.eligibilityDecision !== 'eligible') {
      // Never downgrade durable progress: a repeated completion check that
      // now reads keep (e.g. a small follow-up call lowered the volatile
      // latest signal) must not overwrite checkpoint-ready/applied telemetry.
      const existing = await lifecycleCli('snapshot', binding, [], {}).catch(() => null)
      if (!existing || existing.state === 'inactive' || existing.state === 'blocked') {
        await lifecycleCli('write-telemetry', binding, [], { sessionId }).catch(() => null)
      }
      log({ event: 'context-compaction-not-eligible', sessionId, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, reason: eligibility && eligibility.eligibilityReason })
      return eligibility
    }
    await lifecycleCli('transition', binding, [], { to: 'eligible', reason: eligibility.eligibilityReason, sessionId })
    const checkpoint = await lifecycleCli('build-checkpoint', binding, [], {
      continuityUserText: (binding && typeof binding.lastUserPrompt === 'string' && binding.lastUserPrompt !== '') ? binding.lastUserPrompt : contextCompaction.lastTextOfRole(session, 'user', 2000),
      continuityAssistantText: contextCompaction.lastTextOfRole(session, 'assistant', 4000),
      sessionId,
    })
    await lifecycleCli('transition', binding, [], { to: 'checkpoint-ready', reason: 'checkpoint constructed and validated', sessionId, checkpointPath: checkpoint && checkpoint.path ? String(checkpoint.path) : null })
    // Freeze the operation boundary from the completion-captured surface:
    // captureCompletionBoundary ran synchronously at COMPLETE time (see
    // runCompletionTail), so Task B events arriving during slower
    // checkpoint/state work cannot enter Task A's operation. The persisted
    // operation carries the exact validated segment plan plus the
    // completionBoundarySeq cap and repository identity.
    const frozen = freezeCompactionBoundary(session, binding.completionBoundarySeqs || null)
    if (frozen) {
      await lifecycleCli('freeze-operation', binding, [], {
        sessionId,
        replacementStart: frozen.replacementStart,
        replacementEnd: frozen.replacementEnd,
        sourceEventSeqs: frozen.sourceEventSeqs,
        segments: frozen.segments,
        completionBoundarySeq: frozen.completionBoundarySeq,
        repositoryId: binding.repositoryId || null,
        checkoutId: binding.checkoutId || null,
        checkpointPath: checkpoint && checkpoint.path ? String(checkpoint.path) : null,
      })
      await lifecycleCli('transition', binding, [], { to: 'apply-pending', reason: 'frozen operation persisted at completion; boundary owned by ' + binding.taskId, sessionId })
    } else {
      log({ event: 'context-compaction-freeze-deferred', sessionId, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId })
    }
    const telemetry = await lifecycleCli('write-telemetry', binding, [], {
      sessionId,
      checkpointPath: checkpoint && checkpoint.path ? String(checkpoint.path) : null,
      checkpointSizeBytes: checkpoint && checkpoint.sizeBytes !== undefined ? checkpoint.sizeBytes : null,
    })
    log({ event: 'context-compaction-checkpoint-ready', sessionId, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, checkpointSizeBytes: checkpoint && checkpoint.sizeBytes })
    return telemetry
  }

  // Prove one landed replacement from DURABLE state (F5), strongest proof
  // first: flush through the supported barrier, then (1) read the backend's
  // exact durable bytes via sessionPersistence.readRaw and locate the
  // operationId there; falling back to (2) restoring the live log through
  // the public Session.fromRestore path (proves the replacement passes
  // public restore validation with stable identity). Returns true only on
  // durable evidence -- never from the live in-memory object alone. Any
  // failure returns false (the caller remains awaiting-durability).
  async function verifyOperationDurable(session, operationId, sessionId) {
    try {
      if (!session || !operationId) return false
      const flushed = await flushSessionDurable(session).catch(() => false)
      if (flushed !== true) return false
      // Strongest proof: the backend's exact durable bytes contain the
      // operationId. When the backend exposes a raw surface, its answer is
      // authoritative: present bytes lacking the op, or no materialized
      // artifact right after this session's successful flush, both FAIL.
      // Only a backend with NO raw surface at all falls back to
      // flush-participation plus public-restore validation below.
      try {
        const persistence = ctx && typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : null
        if (persistence && typeof persistence.readRaw === 'function') {
          const raw = await persistence.readRaw(session.id)
          const content = raw && typeof raw.content === 'string' ? raw.content : ''
          if (content !== '' && content.indexOf(operationId) !== -1) return true
          log({ event: 'context-compaction-raw-proof-absent', sessionId, operationId })
          return false
        }
      } catch (rawError) {
        log({ event: 'context-compaction-raw-proof-failed', sessionId, operationId, error: String(rawError && rawError.message ? rawError.message : rawError) })
        return false
      }
      const dshSession = loadDshSessionModule()
      if (!dshSession || typeof dshSession.Session.fromRestore !== 'function') return false
      // The full persisted header is the restore contract (DSH 0.2 validates every field, e.g.
      // version 4 and the isSeeded flag); a partial copy would make every restore proof fail.
      const header = session.header && typeof session.header === 'object'
        ? JSON.parse(JSON.stringify(session.header))
        : null
      if (!header || header.version === undefined || !header.id) return false
      const seed = JSON.parse(JSON.stringify(sessionReader.sessionEvents(session)))
      const restored = dshSession.Session.fromRestore(String(session.id || sessionId || 'restored'), seed, header)
      const found = contextCompaction.findReplacementByOperation(restored, operationId)
      return Boolean(found)
    } catch (error) {
      log({ event: 'context-compaction-durable-verify-failed', sessionId, operationId, error: String(error && error.message ? error.message : error) })
      return false
    }
  }

  // Resolve the real pinned dsh-session module through the install root
  // (same pattern as loadGateModule). Null when unavailable.
  const dshSessionCache = new Map()
  function loadDshSessionModule() {
    const key = String((typeof installRoot !== 'undefined' && installRoot) ? installRoot : '')
    if (dshSessionCache.has(key)) return dshSessionCache.get(key)
    let mod = null
    try {
      const base = key ? path.resolve(key) : __dirname
      const requireFromApp = createRequire(path.join(base, key ? 'app' : '', 'package.json'))
      mod = requireFromApp('@deepseek-ai/dsh-session')
      if (!mod || !mod.Session) mod = null
    } catch { mod = null }
    dshSessionCache.set(key, mod)
    return mod
  }

  // Cross-process application lock (F5/Codex two-process race): one
  // session+operation owner at a time across the physical append -> flush
  // -> durable-verify transaction. Implemented through a CLI-guarded named
  // mutex (same primitive family as the task-ledger lock), scoped narrowly
  // and never held across Git/model/checkpoint work. Acquire may BLOCK or
  // time out (KEEP); it never launches a second writer. Returns an
  // { acquired, release } pair; release is best-effort and idempotent.
  // Test-only short-lease injection (§19): AIH_COMPACTION_TEST_LEASE_S sets
  // the production default lease for the lock/heartbeat path. Production
  // default (unset) is 60s. The code path is identical in both cases.
  function compactionLockLeaseSeconds() {
    const raw = Number(process.env.AIH_COMPACTION_TEST_LEASE_S)
    if (Number.isFinite(raw) && raw >= 1 && raw <= 600) return Math.trunc(raw)
    return 60
  }

  async function acquireCompactionApplyLock(binding, operation, sessionId) {
    const operationId = operation && operation.operationId ? String(operation.operationId) : ''
    const leaseSeconds = compactionLockLeaseSeconds()
    const result = await lifecycleCli('acquire-apply-lock', binding, [], {
      sessionId,
      operationLockId: operationId,
      lockLeaseSeconds: leaseSeconds,
    }).catch(() => null)
    if (!result || result.acquired !== true || !result.ownerId) {
      return { acquired: false, reason: (result && result.reason) || 'lock-unavailable' }
    }
    const ownerId = String(result.ownerId)
    let released = false
    return {
      acquired: true,
      ownerId,
      leaseSeconds,
      release: () => {
        if (released) return
        released = true
        lifecycleCli('release-apply-lock', binding, [], { lockOwnerId: ownerId }).catch(() => null)
      },
    }
  }

  // Owner-token heartbeat: renews the lease every lease/3 while the attempt
  // runs, so a healthy live owner is never evicted by wall-clock expiry.
  // Renewal is owner-guarded (only our ownerId extends our lease) and runs
  // alongside awaited async persistence -- never inside synchronous blocks.
  // If renewal fails, healthy=false: the holder must stop before APPLIED.
  function startCompactionHeartbeat(binding, sessionId, operationId, ownerId, leaseSeconds) {
    const intervalMs = Math.max(250, Math.floor(Number(leaseSeconds) * 1000 / 3))
    const state = { healthy: true, stopped: false, failures: 0, beating: false, expiresAtUtc: null }
    const beat = async () => {
      if (state.stopped || state.beating) return
      state.beating = true
      try {
        const res = await lifecycleCli('renew-apply-lock', binding, [], {
          sessionId,
          operationLockId: operationId,
          lockOwnerId: ownerId,
          lockLeaseSeconds: leaseSeconds,
        }).catch(() => null)
        if (res && res.renewed === true) {
          state.failures = 0
          state.expiresAtUtc = res.expiresAtUtc || state.expiresAtUtc
        } else {
          state.failures += 1
          if (state.failures >= 2) state.healthy = false
        }
      } finally {
        state.beating = false
      }
    }
    state.timer = setInterval(() => { beat().catch(() => {}) }, intervalMs)
    if (state.timer && typeof state.timer.unref === 'function') state.timer.unref()
    state.stop = () => { state.stopped = true; if (state.timer) clearInterval(state.timer) }
    state.beatNow = () => beat()
    return state
  }

  // §14 ownership gate: prove this process still owns the lease before an
  // irreversible/critical stage. Returns true only on a fresh successful
  // renewal (which also extends the lease past the coming stage).
  async function checkCompactionOwnership(binding, sessionId, operationId, ownerId, leaseSeconds) {
    const res = await lifecycleCli('renew-apply-lock', binding, [], {
      sessionId,
      operationLockId: operationId,
      lockOwnerId: ownerId,
      lockLeaseSeconds: leaseSeconds,
    }).catch(() => null)
    return Boolean(res && res.renewed === true)
  }

  // Flush one session through the supported DSH durability barrier
  // (ctx.sessions.flush -> session/flush -> write-behind drain). Returns
  // true when at least one durability listener participated, false when no
  // listener handled the session (detached/foreign session), and THROWS when
  // the durable write fails. No sleep/timeout emulation anywhere.
  async function flushSessionDurable(session) {
    if (!session) throw new Error('flush requires a session');
    if (!ctx || typeof ctx.get !== 'function') throw new Error('session store unavailable for durability flush');
    const sessions = ctx.get('sessions');
    if (!sessions || typeof sessions.flush !== 'function') throw new Error('ctx.sessions.flush is unavailable; durability cannot be proven');
    return sessions.flush(session);
  }

  // Applied on the NEXT agent/pre-step after authoritative completion: the
  // supported DSH surface seam (user/message with surfaceOp replace) changes
  // the MODEL-FACING projection while the raw session log stays intact (the
  // transcript renders from append-origin events). The replacement boundary
  // is FROZEN per operation (never recomputed): retry reuses the exact
  // frozen seqs, crash reconciles by operationId, and APPLIED lands only
  // after the DSH durability barrier. Any failure keeps the old context and
  // lets the turn proceed normally.
  //
  // Narrow in-process guard: duplicate pre-step handlers for the same
  // operationId join one in-flight attempt instead of appending twice. It
  // spans only the append+flush section (no Git, model, or external I/O
  // inside) and never replaces the durable operation record as the source
  // of truth: a second process still reconciles through persisted state.
  const compactionInflightByOperation = new Map()
  // Freeze the replacement boundary ONCE from the completion-time surface,
  // excluding the host-owned dynamic runtime-context snapshot (F1): the
  // frozen range only ever covers Task A bulk, and the CURRENT request keeps
  // its authoritative runtime policy because the retained snapshot node is
  // never shadowed and is refreshed below after the replace lands.
  // Returns the frozen operation or null (KEEP) without mutating state.
  // capturedBoundary caps eligible seqs: when the completion-time capture
  // recorded one, every frozen seq must satisfy seq <= capture (Task B
  // events are mathematically incapable of entering Task A's operation).
  function freezeCompactionBoundary(session, capturedBoundary) {
    const cut = contextCompaction.balancedRetainCut(session, { maxTailNodes: 6, maxTailChars: 6000, minShadowed: 1 })
    if (!cut) return null
    const cap = capturedBoundary === null || capturedBoundary === undefined ? null : Number(capturedBoundary)
    if (cap !== null && Number.isFinite(cap)) {
      const capped = cut.shadowedSeqs.filter((seq) => Number(seq) <= cap)
      if (capped.length === 0) return null
      cut.shadowedSeqs = capped
    }
    const ownedRuntime = contextCompaction.runtimeContextSeqsOf(session)
    const excluded = ownedRuntime.filter((seq) => cut.shadowedSeqs.indexOf(seq) !== -1)
    const segments = contextCompaction.splitRangeAroundOwned(session, cut.shadowedSeqs, ownedRuntime)
    if (!segments) return null
    const flat = []
    for (const segment of segments) for (const seq of segment.sourceEventSeqs) flat.push(seq)
    // completionBoundarySeq is the DSH-native immutable cap: the highest
    // live event seq observed at COMPLETE time (or the highest frozen seq
    // when no capture exists). Validated at persist AND at apply.
    const boundary = (cap !== null && Number.isFinite(cap))
      ? cap
      : flat[flat.length - 1]
    return {
      segments,
      replacementStart: flat[0],
      replacementEnd: flat[flat.length - 1],
      sourceEventSeqs: flat,
      excludedRuntimeSeqs: excluded,
      completionBoundarySeq: boundary,
    }
  }

  // F2 completion-boundary capture: SYNCHRONOUS, no awaits. Called the
  // moment authoritative COMPLETE is established, before any slower
  // checkpoint/state work. Records the highest live event seq so the later
  // freeze is constrained to eventSeq <= boundary. Uses durable/event
  // sequence identity only -- never wall-clock time.
  function captureCompletionBoundary(session, binding) {
    try {
      if (!session || !binding || sessionReader.sessionEventCount(session) < 0) return null
      const boundary = sessionReader.sessionEventCount(session) - 1
      if (!Number.isFinite(boundary) || boundary < 0) return null
      binding.completionBoundarySeqs = boundary
      return boundary
    } catch {
      return null
    }
  }

  // F1 ownership rule (final): DSH owns runtime-policy projection, Nexus
  // owns compaction. Nexus NEVER appends a runtime snapshot of its own: the
  // frozen segmented plan already excludes DSH-owned runtime/system-prompt
  // snapshot nodes, so the retained snapshot survives the replace; the
  // loop's own projection then commits exactly one CURRENT candidate per
  // its supersession semantics (unchanged -> retained; changed -> OLD
  // superseded + one NEW). The redundant Nexus refresh path was removed
  // because it raced the loop's already-built candidate and duplicated NEW.

  async function maybeApplyContextCompaction(session, binding, agent) {
    if (!binding || !binding.taskInstanceId || !session) return null
    const sessionId = session.id ? String(session.id) : ''
    let snapshot = null
    try {
      snapshot = await lifecycleCli('snapshot', binding, [], {})
    } catch (error) {
      log({ event: 'context-compaction-snapshot-failed', sessionId, taskId: binding.taskId, error: String(error) })
      return null
    }
    // Legacy checkpoint-ready without a frozen operation is never admitted
    // to the apply path (F2/F5 repair): BLOCK/KEEP and require fresh work.
    if (!snapshot || (snapshot.state !== 'checkpoint-ready' && snapshot.state !== 'apply-pending' && snapshot.state !== 'awaiting-durability')) return null
    if (!snapshot.lifecycle || snapshot.lifecycle.taskInstanceId !== binding.taskInstanceId) {
      log({ event: 'context-compaction-generation-mismatch', sessionId, taskId: binding.taskId })
      return null
    }
    // Apply-time revalidation checks IDENTITY (still controller-complete,
    // same lifecycle generation), not pressure: the threshold decision was
    // authoritatively made at completion and stored in lifecycle state. A
    // small post-completion call lowers the volatile latest signal without
    // erasing the bulk, so below-threshold keep does not block; any other
    // keep (not complete, mismatch, unproven) blocks and keeps old context.
    const eligibility = await lifecycleCli('eligibility', binding, [], { sessionId }).catch(() => null)
    const belowThresholdKeep = eligibility && eligibility.eligibilityDecision === 'keep'
      && typeof eligibility.eligibilityReason === 'string' && eligibility.eligibilityReason.indexOf('below-threshold') === 0
    if ((!eligibility || eligibility.eligibilityDecision !== 'eligible') && !belowThresholdKeep) {
      await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'revalidation at apply time: ' + (eligibility && eligibility.eligibilityReason ? eligibility.eligibilityReason : 'not eligible'), sessionId }).catch(() => null)
      await lifecycleCli('write-telemetry', binding, [], { sessionId, blockedReason: 'apply-time revalidation failed' }).catch(() => null)
      return null
    }
    const checkpoint = await lifecycleCli('read-checkpoint', binding, [], {}).catch(() => null)
    const provenance = contextCompaction.checkpointProvenanceValid(checkpoint, { taskId: binding.taskId, taskInstanceId: binding.taskInstanceId })
    if (!provenance.valid) {
      await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'checkpoint provenance invalid at apply time: ' + provenance.reason, sessionId }).catch(() => null)
      return null
    }
    if (typeof session.append !== 'function') {
      log({ event: 'context-compaction-no-append-seam', sessionId, taskId: binding.taskId })
      return null
    }
    // Case A first: the frozen replacement may already be durably present
    // (crash after append, before APPLIED). Reconcile, never re-append.
    let operation = await lifecycleCli('read-operation', binding, [], {}).catch(() => null)
    if (operation && operation.taskInstanceId !== binding.taskInstanceId) {
      log({ event: 'context-compaction-operation-generation-mismatch', sessionId, taskId: binding.taskId })
      return null
    }
    // F2 MANDATORY: no live reconstruction fallback. Missing artifact,
    // legacy checkpoint-ready, or any invalid record BLOCKs/KEEPs here.
    // Re-freezing from the later live surface would adopt Task B events into
    // Task A's operation. Full provenance is validated BEFORE any DSH
    // mutation (schema, operationId, task, instance, session, workspace,
    // repository identity, checkpoint, boundary, seq uniqueness and order,
    // segments, completion cap). No silent catches: transition failures
    // return a structured blocked result.
    const operationCheck = contextCompaction.validateOperationForApply(operation, {
      taskId: binding.taskId,
      taskInstanceId: binding.taskInstanceId,
      sessionId,
      workspace: binding.workspace,
      repositoryId: binding.repositoryId || null,
      checkoutId: binding.checkoutId || null,
    })
    if (!operationCheck.valid) {
      const transitioned = await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'operation provenance invalid: ' + operationCheck.reason, sessionId }).then(() => true).catch((error) => {
        log({ event: 'context-compaction-block-transition-failed', sessionId, taskId: binding.taskId, error: String(error && error.message ? error.message : error) })
        return false
      })
      if (transitioned) {
        await lifecycleCli('write-telemetry', binding, [], { sessionId, blockedReason: 'operation provenance: ' + operationCheck.reason }).catch(() => null)
      }
      log({ event: 'context-compaction-operation-provenance-blocked', sessionId, taskId: binding.taskId, reason: operationCheck.reason })
      return { blocked: true, reason: operationCheck.reason }
    }
    const operationId = operation.operationId
    // Join duplicate in-flight attempts for the same operationId instead of
    // appending twice. The durable operation record stays authoritative.
    if (compactionInflightByOperation.has(operationId)) {
      return compactionInflightByOperation.get(operationId)
    }
    const attempt = (async () => {
      // Cross-process ownership FIRST: only one process may physically
      // apply this operation. A loser KEEPs/BLOCKs and reconciles; it never
      // appends. The lock spans append/flush/verify only.
      const applyLock = await acquireCompactionApplyLock(binding, operation, sessionId)
      if (!applyLock.acquired) {
        log({ event: 'context-compaction-lock-contended', sessionId, taskId: binding.taskId, operationId, reason: applyLock.reason })
        return { awaitingDurability: true, operationId, reason: 'apply-lock-contended' }
      }
      // Heartbeat starts immediately after acquisition and renews every
      // lease/3, so a live owner is never evicted mid-transaction. Every
      // critical stage below additionally re-proves ownership explicitly.
      const heartbeat = startCompactionHeartbeat(binding, sessionId, operationId, applyLock.ownerId, applyLock.leaseSeconds)
      const stopHeartbeat = () => { try { heartbeat.stop() } catch {} try { applyLock.release() } catch {} }
      try {
      // F5 MANDATORY: memory presence is not durability. When the landed
      // node is visible only in the live Session, first force the supported
      // persistence barrier, then prove the replacement from DURABLE state
      // (restore the persisted log through the public Session.fromRestore
      // path and locate the operationId there). Only a durable proof may
      // reconcile to APPLIED; otherwise remain awaiting-durability.
      const liveNodes = contextCompaction.surfaceNodesOf(session)
      const landed = contextCompaction.findReplacementByOperation(session, operationId)
      let durablyVerified = false
      if (landed) {
        durablyVerified = await verifyOperationDurable(session, operationId, sessionId)
        if (!durablyVerified) {
          await lifecycleCli('transition', binding, [], { to: 'awaiting-durability', reason: 'landed in memory only; durable proof pending', sessionId }).catch(() => null)
          log({ event: 'context-compaction-awaiting-durable-proof', sessionId, taskId: binding.taskId, operationId })
        }
      }
      const reconcile = await lifecycleCli('reconcile', binding, [], {
        liveSurfaceSeqs: liveNodes,
        landedReplacementSeq: landed ? landed.seq : -1,
        sessionId,
        durablyVerified,
      })
      if (!reconcile) return { blocked: true, reason: 'reconcile-unavailable' }
      if (reconcile.decision === 'await-durability') {
        await lifecycleCli('transition', binding, [], { to: 'awaiting-durability', reason: 'reconcile: ' + (reconcile.reason || 'durable proof pending'), sessionId }).catch(() => null)
        return { awaitingDurability: true, operationId }
      }
      if (reconcile.decision === 'reconcile-applied') {
        const transitioned = await lifecycleCli('transition', binding, [], { to: 'applied', reason: 'reconciled: frozen replacement durably verified', sessionId }).then(() => true).catch((error) => {
          log({ event: 'context-compaction-applied-transition-failed', sessionId, taskId: binding.taskId, error: String(error && error.message ? error.message : error) })
          return false
        })
        if (!transitioned) return { blocked: true, reason: 'applied-transition-failed' }
        await lifecycleCli('write-telemetry', binding, [], { sessionId, checkpointPath: snapshot.lifecycle.checkpointPath || null }).catch(() => null)
        await lifecycleCli('mark-applied', binding, [], { sessionId, appliedAtUtc: new Date().toISOString(), appliedAfterStepId: contextCompaction.maxStepIdOfSession(session) || '' }).catch(() => null)
        log({ event: 'context-compaction-reconciled', sessionId, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, operationId })
        return { reconciled: true, operationId }
      }
      if (reconcile.decision !== 'retry-same') {
        await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'reconcile: ' + (reconcile.reason || 'frozen boundary unsafe'), sessionId }).catch(() => null)
        await lifecycleCli('write-telemetry', binding, [], { sessionId, blockedReason: 'frozen boundary unsafe at retry' }).catch(() => null)
        return null
      }
      // F2 current-prompt guard: no shadowed seq may be newer than the
      // frozen completion boundary. The frozen seqs ARE the boundary; any
      // live user/message newer than replacementEnd that is NOT retained
      // outside the frozen range blocks the apply (Task B prompt safety).
      // (The reconcile already proved all frozen seqs are still live; this
      // additionally proves no NEWER event was adopted into the operation.)
      const frozenSeqs = reconcile.sourceEventSeqs || operation.sourceEventSeqs
      // §14 gate 1 (before physical append): still the lease owner?
      if (!heartbeat.healthy) {
        log({ event: 'context-compaction-heartbeat-unhealthy', sessionId, taskId: binding.taskId, operationId })
        return { awaitingDurability: true, operationId, reason: 'heartbeat-unhealthy' }
      }
      if (!(await checkCompactionOwnership(binding, sessionId, operationId, applyLock.ownerId, applyLock.leaseSeconds))) {
        log({ event: 'context-compaction-ownership-lost-pre-append', sessionId, taskId: binding.taskId, operationId })
        return { awaitingDurability: true, operationId, reason: 'ownership-lost-pre-append' }
      }
      const checkpointText = await lifecycleCli('checkpoint-text', binding, [], {})
      const message = createControllerMessage(checkpointText && checkpointText.text ? String(checkpointText.text) : '(context checkpoint unavailable)', 'context-checkpoint')
      message.source = Object.assign({}, message.source, { operationId })
      // F2/F7: segments come ONLY from the validated frozen operation.
      // No silent fallback to a broader single span: when segments are
      // absent where segmentation is required, BLOCK/KEEP (the provenance
      // gate above already enforced segments-missing, so this is defense
      // in depth, never a recomputation).
      const frozenSegments = Array.isArray(operation.segments) ? operation.segments : null
      if (!frozenSegments || frozenSegments.length === 0) {
        await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'frozen segment plan missing at apply', sessionId }).catch(() => null)
        log({ event: 'context-compaction-no-frozen-segments', sessionId, taskId: binding.taskId, operationId })
        return { blocked: true, reason: 'segments-missing' }
      }
      // Partial-segment handling (contract A): under the operation lock,
      // finish ONLY the remaining exact frozen segments, never duplicate
      // already-landed ones. A crash between segments leaves some landed;
      // retry detects per-segment presence via the frozen seqs and appends
      // only the missing segments.
      const liveNodesNow = contextCompaction.surfaceNodesOf(session)
      const liveSetNow = new Set(liveNodesNow)
      const remainingSegments = []
      for (const segment of frozenSegments) {
        if (!segment || typeof segment.start !== 'number' || typeof segment.end !== 'number' || !Array.isArray(segment.sourceEventSeqs) || segment.sourceEventSeqs.length === 0) {
          await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'malformed frozen segment at apply', sessionId }).catch(() => null)
          log({ event: 'context-compaction-malformed-segment', sessionId, taskId: binding.taskId, operationId })
          return { blocked: true, reason: 'segment-malformed' }
        }
        const liveCount = segment.sourceEventSeqs.filter((seq) => liveSetNow.has(seq)).length
        if (liveCount === 0) continue
        if (liveCount !== segment.sourceEventSeqs.length) {
          await lifecycleCli('transition', binding, [], { to: 'blocked', reason: 'partially shadowed segment cannot be safely re-appended', sessionId }).catch(() => null)
          log({ event: 'context-compaction-partial-segment-blocked', sessionId, taskId: binding.taskId, operationId })
          return { blocked: true, reason: 'segment-partially-shadowed' }
        }
        remainingSegments.push(segment)
      }
      const appendedSeqs = []
      for (const segment of remainingSegments) {
        const node = session.append('user/message', message, { surfaceOp: { op: 'replace', startSeq: segment.start, endSeq: segment.end }, sourceEventSeqs: segment.sourceEventSeqs })
        appendedSeqs.push(node.seq)
      }
      const transitionedPending = await lifecycleCli('transition', binding, [], { to: 'awaiting-durability', reason: 'replacement appended in memory; durability unconfirmed', sessionId }).then(() => true).catch((error) => {
        log({ event: 'context-compaction-durability-transition-failed', sessionId, taskId: binding.taskId, error: String(error && error.message ? error.message : error) })
        return false
      })
      if (!transitionedPending) return { blocked: true, reason: 'awaiting-durability-transition-failed' }
      // F5 durability barrier: the supported ctx.sessions.flush drain. Only
      // after it settles AND the replacement is proven from restored
      // durable state may APPLIED be persisted. Flush failure or missing
      // proof -> remain awaiting-durability (structured, never APPLIED).
      let flushed = false
      try {
        flushed = await flushSessionDurable(session)
      } catch (flushError) {
        log({ event: 'context-compaction-flush-failed', sessionId, taskId: binding.taskId, operationId, error: String(flushError && flushError.message ? flushError.message : flushError) })
        return { awaitingDurability: true, operationId }
      }
      if (flushed === false) {
        log({ event: 'context-compaction-no-durability-listener', sessionId, taskId: binding.taskId, operationId })
        return { awaitingDurability: true, operationId }
      }
      // §14 gate 2 (around flush) + persistence-backed proof: flush, then
      // verify the replacement from DURABLE state (backend artifact or
      // public restore). Memory presence alone never suffices. The
      // heartbeat keeps renewing across the awaited flush; an explicit
      // ownership re-proof follows before finalization.
      const durablyProven = await verifyOperationDurable(session, operationId, sessionId)
      if (!heartbeat.healthy) {
        log({ event: 'context-compaction-heartbeat-unhealthy-post-flush', sessionId, taskId: binding.taskId, operationId })
        return { awaitingDurability: true, operationId, reason: 'heartbeat-unhealthy-post-flush' }
      }
      if (!(await checkCompactionOwnership(binding, sessionId, operationId, applyLock.ownerId, applyLock.leaseSeconds))) {
        log({ event: 'context-compaction-ownership-lost-pre-finalize', sessionId, taskId: binding.taskId, operationId })
        return { awaitingDurability: true, operationId, reason: 'ownership-lost-pre-finalize' }
      }
      if (!durablyProven) {
        log({ event: 'context-compaction-durable-proof-missing', sessionId, taskId: binding.taskId, operationId })
        return { awaitingDurability: true, operationId }
      }
      const appliedAtUtc = new Date().toISOString()
      const transitionedApplied = await lifecycleCli('transition', binding, [], { to: 'applied', reason: 'surface replace proven durable; model-facing bulk shadowed', sessionId }).then(() => true).catch((error) => {
        log({ event: 'context-compaction-applied-transition-failed', sessionId, taskId: binding.taskId, error: String(error && error.message ? error.message : error) })
        return false
      })
      if (!transitionedApplied) return { blocked: true, reason: 'applied-transition-failed' }
      await lifecycleCli('write-telemetry', binding, [], { sessionId, checkpointPath: snapshot.lifecycle.checkpointPath || null })
      await lifecycleCli('mark-applied', binding, [], { sessionId, appliedAtUtc, appliedAfterStepId: contextCompaction.maxStepIdOfSession(session) || '' })
      // F1: no Nexus runtime refresh here. The retained DSH-owned snapshot
      // survives the segmented replace and the loop commits exactly one
      // CURRENT candidate per its own supersession semantics.
      log({ event: 'context-compaction-applied', sessionId, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, operationId, shadowedSeqs: frozenSeqs.length })
      appendMessage(session, createControllerMessage('Controller: context checkpoint applied · task ' + binding.taskId + '.\nPrior execution history was compacted to a structured checkpoint; the repository remains the source of truth. Completion authority stays with the deterministic controller.', 'context-compaction-applied'))
      return { applied: true, operationId, shadowed: frozenSeqs.length }
      } finally {
        try { stopHeartbeat() } catch { /* best effort */ }
      }
    })().finally(() => { compactionInflightByOperation.delete(operationId) })
    compactionInflightByOperation.set(operationId, attempt)
    return attempt.catch((error) => {
      log({ event: 'context-compaction-apply-failed', sessionId, taskId: binding.taskId, error: String(error && error.message ? error.message : error) })
      return null
    })
  }

  /** Completion decision after a passed verification (review disposition aware). */
  // `options.reviewUsable === false` (P2-B2F, managed Task API only): the
  // review on disk does not belong to the current candidate (an older turn),
  // so it is treated as absent — it can neither pass review nor open a gate.
  async function runCompletionTail(binding, session, options) {
    const review = options && options.reviewUsable === false ? null : readReviewResult(binding.workspace, binding.taskId)
    const reviewPass = Boolean(review && String(review.verdict) === 'pass')
    // V2: automatic visual loop at the completion boundary. Failures of the
    // loop infrastructure must never block non-visual completion accounting.
    let visualLoop = null
    try {
      visualLoop = await runVisualLoop(binding)
    } catch (error) {
      const reason = String(error && error.message ? error.message : error)
      const unavailableState = persistVisualUnavailable(binding, reason)
      visualLoop = unavailableState
        ? { ok: false, visualWorkRequired: true, errorKind: 'visual-review-controller-invocation-failed', error: reason, reason, state: unavailableState }
        : null
      log({ event: 'visual-loop-failed', taskId: binding.taskId, error: reason, visualRequired: Boolean(unavailableState) })
    }
    const visualState = visualLoop && visualLoop.state ? visualLoop.state : null
    const visualStatus = visualState && visualState.status ? String(visualState.status) : 'none'
    const visualWorkRequired = Boolean(visualLoop && (visualLoop.visualWorkRequired === true || (visualState && visualState.required === true)))
    if (visualWorkRequired && visualStatus !== 'pass') {
      if (visualStatus === 'revise' && visualLoop.repairPacket) {
        appendMessage(
          session,
          createControllerMessage(visualRepairPacketText(binding, visualLoop), 'controller-visual-repair'),
        )
      } else if (visualStatus === 'exhausted') {
        appendMessage(
          session,
          createControllerMessage('Controller: visual iteration budget exhausted · task ' + binding.taskId + ' · operator attention required (HUMAN_REVIEW_PENDING). No automatic commit; completion stays blocked until visual status is pass.', 'controller-visual-blocked'),
        )
      } else if (visualStatus === 'unavailable') {
        appendMessage(
          session,
          createControllerMessage('Controller: visual verification unavailable · task ' + binding.taskId + ' · ' + String(visualLoop.reason || visualLoop.error || 'runtime or provider unavailable') + ' · no fabricated PASS; completion stays blocked until visual status is pass.', 'controller-visual-blocked'),
        )
      } else {
        appendMessage(
          session,
          createControllerMessage('Controller: visual verification incomplete · task ' + binding.taskId + ' · status ' + visualStatus + ' · no fabricated PASS; completion stays blocked until the controller-owned visual loop reaches pass.', 'controller-visual-blocked'),
        )
      }
      return { complete: false, visualBlocked: true, visualStatus, visualLoop }
    }
    const completion = await completionCheck(binding, reviewPass)
    const complete = Boolean(completion && completion.complete)
    if (complete) {
      // F2: capture the immutable completion event boundary SYNCHRONOUSLY
      // at COMPLETE time -- before the notice append and before any awaited
      // compaction work -- so Task B events can never enter Task A's freeze.
      captureCompletionBoundary(session, binding)
      appendMessage(
        session,
        createControllerMessage(
          'Controller: task ' + binding.taskId + ' COMPLETE.\nCompletion authority: deterministic controller. Verification passed' + (reviewPass ? '; independent review passed.' : '.') +
            (visualStatus === 'pass' ? '\nVisual review: VISUAL_REVIEW_PASS · HUMAN_REVIEW_PENDING (human acceptance is external; nothing was committed automatically). Final visual report: ' + String((visualLoop && visualLoop.resultPath) || '') : ''),
          'controller-complete',
        ),
      )
      // Context Compaction V1: authoritatively COMPLETE is the ONLY eligibility
      // trigger. Evaluate pressure, persist checkpoint-ready state, and record
      // telemetry. Every failure only logs: the session keeps working (KEEP).
      // The model-facing projection change happens on the NEXT pre-step via
      // maybeApplyContextCompaction (supported surface replace seam).
      evaluateContextCompactionAtCompletion(binding, session).catch((error) => log({ event: 'context-compaction-evaluate-failed', sessionId: session && session.id, taskId: binding.taskId, error: String(error) }))
    } else if (binding.reviewRequired && review && String(review.verdict) === 'fail') {
      const latest = latestAttemptOf(binding.workspace, binding.taskId)
      ensureGateFor(binding, 'fail', latest ? latest.sequence : null)
      appendMessage(
        session,
        createControllerMessage(
          'Controller: operator action required · task ' + binding.taskId + '\nReview approval required (verdict: FAIL). The Control Room shows the gate with Approve / Reject actions.',
          'controller-gate',
        ),
      )
    }
    return completion
  }

  /** Controller-owned deterministic verification (explicit /verify command). */
  // `report` (optional, P2-B2D): the shared Task API's verification action
  // passes an object that receives the structured outcome. The /verify chat
  // command passes none; its behavior is unchanged.
  async function executeVerifyTurn(agent, binding, report) {
    const session = agent.session
    const latest = latestAttemptOf(binding.workspace, binding.taskId)
    if (report) Object.assign(report, { attempt: latest ? latest.sequence : null })
    if (!latest || !attemptIsOpen(latest)) {
      if (report) Object.assign(report, { verification: 'rejected', reason: 'no-open-attempt' })
      appendMessage(
        session,
        createControllerMessage(
          'Controller: verification rejected · task ' + binding.taskId + '\nNo open attempt exists to verify. Run an engineering prompt first; verification records only real executions.',
          'controller-verify-error',
        ),
      )
      return { kind: 'reject' }
    }
    const verificationStartedAtUtc = new Date().toISOString()
    let epistemicAction = null
    try {
      epistemicAction = await selectEngineeringVerificationAction(binding)
      await attemptEvent(binding, 'verifying')
      const engineeringVerification = await planEngineeringVerification(binding)
      const result = await invokePowerShell('Verify-Project.ps1', [
        '-Workspace', binding.workspace,
        '-InstallRoot', installRoot,
        '-TaskId', binding.taskId,
        '-Kind', 'all',
        '-ContinueOnFailure',
        '-Json',
      ], { tolerateNonZeroJson: true })
      const checks = Array.isArray(result) ? result : (result && Array.isArray(result.Results) ? result.Results : [])
      const finishedAtUtc = new Date().toISOString()
      const normalized = checks.map((check) => {
        if (!check || typeof check !== 'object') return null
        const name = String(check.Name ?? check.name ?? '')
        if (name === '') return null
        const status = String(check.Status ?? check.status ?? 'FAIL').toUpperCase()
        return {
          name,
          kind: String(check.Kind ?? check.kind ?? 'verify'),
          status,
          exitCode: Number.isFinite(Number(check.ExitCode)) ? Number(check.ExitCode) : null,
          command: String(check.Command ?? check.command ?? ''),
          startedAtUtc: String(check.StartedAtUtc ?? check.startedAtUtc ?? '') || null,
          finishedAtUtc: String(check.FinishedAtUtc ?? check.finishedAtUtc ?? '') || null,
          attempt: latest.sequence,
        }
      }).filter(Boolean)
      const failed = normalized.filter((check) => check.status === 'FAIL').length
      const skipped = normalized.filter((check) => check.status === 'SKIP').length
      const passed = normalized.length - failed - skipped
      const evidence = {
        schemaVersion: 2,
        attempt: latest.sequence,
        // TASK-0005 Part 19: the verification artifact names the lifecycle
        // instance it evidences.
        taskInstanceId: binding.taskInstanceId || null,
        startedAtUtc: verificationStartedAtUtc,
        finishedAtUtc,
        acceptanceCriteria: [],
        verification: normalized,
        scopePass: true,
      }
      await completeEngineeringVerification(
        binding,
        engineeringVerification,
        failed > 0 ? 'fail' : 'pass',
        passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped',
      )
      await completeEngineeringEpistemicAction(binding, epistemicAction && epistemicAction.actionId, failed > 0 ? 'failed' : 'succeeded', passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped')
      await writeEvidence(binding, evidence)
      if (report) Object.assign(report, { verification: failed > 0 ? 'failed' : 'passed', checks: { total: normalized.length, passed, failed, skipped }, failingChecks: normalized.filter((c) => c.status === 'FAIL').map((c) => c.name), evidencePath: '.ai-harness/runs/' + binding.taskId + '/evidence.json' })
      if (failed > 0) {
        await recordFailure(binding, 'verification-failed', failed + ' of ' + normalized.length + ' check(s) failed during verification of attempt ' + latest.sequence)
      } else {
        await attemptEvent(binding, 'passed')
        const completion = await runCompletionTail(binding, session, report && report.reviewUsable === false ? { reviewUsable: false } : undefined).catch((error) => { log({ event: 'verify-completion-failed', error: String(error) }); return { complete: false, error: String(error && error.message ? error.message : error) } })
        if (report) report.completion = completionSummary(completion)
      }
      appendMessage(
        session,
        createControllerMessage(
          'Controller verification · task ' + binding.taskId + ' · attempt ' + latest.sequence + ' · ' + (failed > 0 ? 'FAILED' : 'PASSED') +
            ' (' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped)' +
            (failed > 0 ? '\nFailing checks: ' + normalized.filter((c) => c.status === 'FAIL').map((c) => c.name).join('; ') : '') +
            '\nEvidence: .ai-harness/runs/' + binding.taskId + '/evidence.json',
          'controller-verify-result',
        ),
      )
      return { kind: 'reject' }
    } catch (error) {
      await completeEngineeringEpistemicAction(binding, epistemicAction && epistemicAction.actionId, 'interrupted', String(error && error.message ? error.message : error)).catch(() => null)
      // Infrastructure failure (launch failure, timeout/abort, or no
      // parseable structured result): the attempt must NEVER stay
      // live-looking in 'verifying'. The smallest truthful terminal state is
      // interrupted (verification-incomplete) — the same record the
      // crash-reconcile path writes for a stale verifying attempt without
      // evidence.
      const latestAfter = latestAttemptOf(binding.workspace, binding.taskId)
      if (latestAfter && latestAfter.status === 'verifying') {
        await attemptEvent(binding, 'interrupted', { reason: 'verification-incomplete' }).catch(() => null)
      }
      if (report) Object.assign(report, { verification: 'incomplete', reason: String(error && error.message ? error.message : error).slice(0, 300) })
      appendMessage(
        session,
        createControllerMessage(
          'Controller verification failed · task ' + binding.taskId + '\n' + String(error && error.message ? error.message : error) + '\nThe attempt was closed as interrupted (verification incomplete); no evidence artifact was written.',
          'controller-verify-error',
        ),
      )
      log({ event: 'verify-failed', taskId: binding.taskId, error: String(error) })
      return { kind: 'reject' }
    }
  }

  // Bounded projection of a completion-check result (no raw payloads).
  function completionSummary(completion) {
    if (!completion || typeof completion !== 'object') return { complete: false, reason: 'completion-result-missing' }
    const reasons = []
    for (const key of ['reason', 'blockedReason', 'error']) if (typeof completion[key] === 'string' && completion[key]) reasons.push(completion[key])
    // TaskController `complete` returns its denial reasons as `reasons`.
    if (Array.isArray(completion.reasons)) for (const item of completion.reasons.slice(0, 10)) reasons.push(String(item).slice(0, 300))
    if (Array.isArray(completion.blockers)) for (const blocker of completion.blockers.slice(0, 10)) reasons.push(typeof blocker === 'string' ? blocker : JSON.stringify(blocker).slice(0, 200))
    if (Array.isArray(completion.missing)) for (const item of completion.missing.slice(0, 10)) reasons.push('missing: ' + (typeof item === 'string' ? item : JSON.stringify(item).slice(0, 200)))
    if (completion.visualBlocked) reasons.push('visual-status:' + String(completion.visualStatus || 'unknown'))
    return {
      complete: completion.complete === true,
      ...(reasons.length ? { reason: reasons.join('; ').slice(0, 900) } : {}),
      ...(typeof completion.codexRequired === 'boolean' ? { reviewRequired: completion.codexRequired } : {}),
      ...(completion.visualBlocked ? { visualBlocked: true, visualStatus: String(completion.visualStatus || 'unknown') } : {}),
    }
  }

  async function automaticallyVerifyVisualTask(session, binding) {
    if (!session || !binding || binding.visualAutoGateRunning) return null
    const latest = latestAttemptOf(binding.workspace, binding.taskId)
    if (!latest || !attemptIsOpen(latest)) return null
    binding.visualAutoGateRunning = true
    try {
      const detection = await detectVisualLoop(binding)
      const required = Boolean(detection && (detection.required === true || (detection.state && detection.state.required === true)))
      if (!required) return detection
      // P2-B2F: a Nexus-managed task verifies only through its explicit
      // operator action (shared Task API), after its last turn: the
      // requirement is recorded now and enforced by that verification's
      // completion tail; no automatic verification between managed turns.
      if (turnControllerManaged(session)) {
        log({ event: 'managed-visual-required-deferred', taskId: binding.taskId, sessionId: session.id })
        return detection
      }
      appendMessage(
        session,
        createControllerMessage(
          'Controller: visual verification REQUIRED · task ' + binding.taskId + '. The controller will run deterministic verification and then the automatic VisualLoop. Visual Review is a controller-owned capability; no skill lookup or engineer invocation is required.',
          'controller-visual-required',
        ),
      )
      return executeVerifyTurn({ session }, binding)
    } catch (error) {
      const reason = String(error && error.message ? error.message : error)
      const state = persistVisualUnavailable(binding, reason)
      appendMessage(
        session,
        createControllerMessage(
          'Controller: automatic visual gate unavailable · task ' + binding.taskId + ' · ' + reason + '. No skill fallback and no fabricated PASS; completion remains blocked' + (state ? ' with visual status unavailable.' : ' until requirement detection can run.'),
          'controller-visual-blocked',
        ),
      )
      log({ event: 'automatic-visual-gate-failed', taskId: binding.taskId, error: reason, statePersisted: Boolean(state) })
      return null
    } finally {
      binding.visualAutoGateRunning = false
    }
  }

  async function contextBundle(workspace, taskId, question) {
    // TASK-0007: the routing policy decides the review budget. With
    // enforcement disabled (shipped default) the controller imposes NO file
    // count and NO context-token ceiling: it passes the explicit unlimited
    // semantic (0 = unlimited) to the Context Engine. Retrieval still ranks
    // and selects relevant files; unlimited never means a blind full-repo
    // dump, and full-repository consent stays a separate authorization gate.
    const budget = reviewBudgetPolicy(installRoot)
    // Progressive disclosure: the explicit review question decides how much
    // repository context is gathered. 'inline' (self-contained code in the
    // question) gathers none; 'files' (explicitly named workspace files)
    // gathers exactly those; 'bundle' falls through to the Context Engine.
    const maxFiles = budget.enforceLimits ? budget.maxFiles : null
    const contextMode = classifyReviewContext(workspace, question, maxFiles)
    if (contextMode === 'inline') return { contextMode, fileSlices: [] }
    if (contextMode === 'files') return { contextMode, fileSlices: resolveReviewFiles(workspace, question, maxFiles) }
    const bundleArgs = ['-Operation', 'bundle', '-TaskId', taskId]
    if (budget.enforceLimits) {
      bundleArgs.push('-MaxContextTokens', String(budget.maxContextTokens), '-MaxFiles', String(budget.maxFiles))
    } else {
      bundleArgs.push('-MaxContextTokens', '0', '-MaxFiles', '0')
    }
    const bundle = await invokePowerShell('Context.ps1', bundleArgs, { payload: { workspace, query: question } })
    if (!bundle || !Array.isArray(bundle.fileSlices)) throw new Error('aih-controller: context bundle returned no file slices')
    // TASK-0009: context-quality guard. When the Context Engine reports that
    // the bundle contains no meaningful source/test/docs/config evidence (even
    // after its one deterministic broaden retry), the reviewer is NOT called:
    // the empty fileSlices plus the structured contextQuality report travel
    // back to executeReviewTurn, which rejects the review turn.
    if (bundle.contextQuality && bundle.contextQuality.status === 'fail') {
      return { contextMode, fileSlices: [], contextQuality: bundle.contextQuality }
    }
    return { contextMode, fileSlices: bundle.fileSlices }
  }

  async function runReview(workspace, taskId, question, filesSlices, contextMode, attempt, taskInstanceId) {
    fs.mkdirSync(tmpRoot, { recursive: true })
    const filesPath = path.join(tmpRoot, 'review-' + taskId + '-' + Date.now() + '.json')
    fs.writeFileSync(filesPath, JSON.stringify(filesSlices))
    const args = ['-TaskId', taskId, '-FilesPath', filesPath, '-Execute', '-InstallRoot', installRoot]
    if (attempt && Number.isInteger(Number(attempt))) args.push('-Attempt', String(attempt))
    // TASK-0005: the review is identity-scoped to exactly this lifecycle instance.
    if (taskInstanceId) args.push('-TaskInstanceId', taskInstanceId)
    return invokePowerShell('Review.ps1', args, { payload: { workspace, question, contextMode, taskInstanceId: taskInstanceId || undefined } })
  }

  function reviewSummary(review) {
    if (!review || review.ok === false) return review
    const result = review.result || {}
    const findings = Array.isArray(result.findings) ? result.findings : []
    const severities = findings.map((f) => f.severity).filter(Boolean)
    return {
      verdict: result.verdict ?? 'unknown',
      findings: findings.length,
      severities: severities.length ? severities : [],
      provider: review.provider,
      model: review.model,
      callCount: review.callCount,
      budget: review.budget,
    }
  }

  // ── P2-B2C: format-v4-safe Controller notice publication ─────────────────
  // DSH 0.2 format v4 requires the protected `system/message` head to be the
  // FIRST surface event of a session. DSH appends that head inside the first
  // step, AFTER agent/pre-step returns, so a notice appended directly during
  // the first pre-step (binding, attempt, refusal ...) would precede it and
  // make the durable log unreadable on cold restore. Until the head exists, a
  // notice is therefore published through DSH's own pre-step contract: the
  // `enter` decision's messages, which DSH appends right after the head and
  // before the claimed prompt (same visible notice, same model-visible order
  // relative to the prompt). A notice raised while no step will enter (a
  // rejected first turn, an observer after it) waits in a durable per-session
  // queue and is published at the session's next entered step. Once the head
  // exists every notice is appended directly, exactly as before.
  // Only real DSH 0.2 sessions (snapshotEvents, no legacy `events` array) carry
  // the v4 invariant; legacy/test sessions keep direct append.
  const noticeBuffers = new WeakMap() // session -> notices raised during its current pre-step
  const pendingNoticeDir = path.join(dataRoot, 'routing', 'pending-notices')
  const requiresSurfaceHead = (session) => Boolean(session && typeof session.snapshotEvents === 'function' && session.events === undefined)
  function pendingNoticeFile(sessionId) { return path.join(pendingNoticeDir, encodeURIComponent(String(sessionId)) + '.json') }
  function readPendingNotices(sessionId) {
    try {
      const document = JSON.parse(fs.readFileSync(pendingNoticeFile(sessionId), 'utf8'))
      return document && document.schemaVersion === 1 && document.sessionId === sessionId && Array.isArray(document.notices) ? document.notices : []
    } catch { return [] }
  }
  function writePendingNotices(sessionId, notices) {
    const file = pendingNoticeFile(sessionId)
    if (notices.length === 0) { try { fs.rmSync(file, { force: true }) } catch { /* already gone */ } return }
    fs.mkdirSync(pendingNoticeDir, { recursive: true, mode: 0o700 })
    const temporary = file + '.' + crypto.randomUUID() + '.tmp'
    const fd = fs.openSync(temporary, 'w', 0o600)
    try { fs.writeFileSync(fd, JSON.stringify({ schemaVersion: 1, sessionId, notices })); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, file)
  }
  function queuePendingNotices(session, notices) {
    if (!notices.length) return
    try {
      writePendingNotices(session.id, [...readPendingNotices(session.id), ...notices])
      log({ event: 'controller-notice-deferred', sessionId: session.id, forms: notices.map((m) => m.source && m.source.form), reason: 'no-protected-surface-head' })
    } catch (error) {
      log({ event: 'controller-notice-defer-failed', sessionId: session.id, forms: notices.map((m) => m.source && m.source.form), error: String(error && error.message ? error.message : error) })
    }
  }
  function appendMessage(session, message) {
    if (!session || typeof session.append !== 'function') return
    if (!requiresSurfaceHead(session) || messageSource.hasProtectedSurfaceHead(sessionReader.sessionEvents(session))) {
      session.append('user/message', message, { surfaceOp: 'append' })
      return
    }
    const buffer = noticeBuffers.get(session)
    if (buffer) buffer.push(message)
    else queuePendingNotices(session, [message])
  }
  /** Wrap one pre-step: publish pre-head notices through the `enter` decision. */
  async function publishThroughPreStep(payload, next, inner) {
    const session = payload && payload.agent && payload.agent.session
    if (!requiresSurfaceHead(session)) return inner(payload, next)
    const buffer = []
    noticeBuffers.set(session, buffer)
    let result
    try { result = await inner(payload, next) } finally { if (noticeBuffers.get(session) === buffer) noticeBuffers.delete(session) }
    if (result && result.kind === 'enter' && Array.isArray(result.messages)) {
      const queued = readPendingNotices(session.id)
      const publish = [...queued, ...buffer]
      if (publish.length) {
        log({ event: 'controller-notice-published-in-step', sessionId: session.id, forms: publish.map((m) => m.source && m.source.form), queued: queued.length })
        return { ...result, messages: [...publish, ...result.messages] }
      }
      return result
    }
    queuePendingNotices(session, buffer)
    return result
  }
  // A queued notice leaves the durable queue only once DSH appended it.
  function settlePublishedNotice(session, event) {
    if (!event || event.type !== 'user/message' || !event.data || !messageSource.isControllerSource(event.data.source)) return
    const pending = readPendingNotices(session.id)
    if (!pending.length) return
    const remaining = pending.filter((notice) => notice.id !== event.data.id)
    if (remaining.length !== pending.length) { try { writePendingNotices(session.id, remaining) } catch { /* retried on next publication */ } }
  }

  function noticeText(binding) {
    return [
      'Controller: task ' + binding.taskId + ' bound to this session.',
      binding.taskInstanceId ? 'Task instance: ' + binding.taskInstanceId : null,
      'Execution: ' + executionClassLabel(binding.executionClass),
      'Review: ' + (binding.reviewRequired ? 'required (policy or explicit request)' : 'not required'),
      'Completion authority: deterministic controller.',
    ].filter(Boolean).join('\n')
  }

  // `options.report` (optional, P2-B2F): the shared Task API's review action
  // passes an object that receives the structured outcome. The /review chat
  // command and automatic escalation pass none; their behavior is unchanged.
  async function executeReviewTurn(agent, binding, question, options) {
    const session = agent.session
    const report = options && options.report ? options.report : null
    const workspace = binding.workspace
    const taskId = binding.taskId
    const taskInstanceId = binding.taskInstanceId || null
    try {
      if (options.explicit) {
        const decision = await routeTask(workspace, taskId, question, {
          preset: binding.preset,
          requestedEngine: binding.engine,
          reviewRequested: true,
          taskInstanceId,
        })
        // R6.3.1: reviewer transitions validate against the generation pin
        // (a routeTask throw behaves exactly as before).
        await enforceRegistryTransition(binding, decision, { purpose: 'review-explicit' })
        binding.executionClass = decision.executionClass
        binding.reviewRequired = Boolean(decision.reviewRequired)
        await markReviewRequested(workspace, taskId, taskInstanceId)
      }
      const { contextMode, fileSlices, contextQuality } = await contextBundle(workspace, taskId, question)
      // TASK-0009: fail closed BEFORE the reviewer when the bundle quality
      // guard rejected the selected evidence. Zero engineer and zero reviewer
      // calls happen on this path; the operator gets a structured reason.
      if (contextQuality && contextQuality.status === 'fail') {
        appendMessage(
          session,
          createControllerMessage(
            'Controller review rejected · task ' + taskId +
              '\nThe reviewer was NOT called: the repository context bundle contained no meaningful source/test/config/docs evidence for this question.' +
              '\nReason: ' + (contextQuality.reason || 'no meaningful evidence selected') +
              '\nNo files were modified; completion authority remains with the controller.',
            'review-context-quality',
          ),
        )
        log({ event: 'review-context-quality', taskId, contextMode, quality: contextQuality })
        if (report) Object.assign(report, { review: 'rejected', reason: 'context-quality: ' + String(contextQuality.reason || 'no meaningful evidence selected').slice(0, 200) })
        return { kind: 'reject' }
      }
      const latest = latestAttemptOf(workspace, taskId)
      const reviewAttempt = latest && Number.isInteger(latest.sequence) ? latest.sequence : null
      if (report) Object.assign(report, { attempt: reviewAttempt })
      const review = await runReview(workspace, taskId, question, fileSlices, contextMode, reviewAttempt, taskInstanceId)
      if (review && review.ok === false && review.kind === 'packet-too-large') {
        appendMessage(
          session,
          createControllerMessage(
            'Controller review rejected · task ' + taskId + '\nThe reviewer was NOT called (the review packet was rejected by policy).\nViolations: ' +
              (Array.isArray(review.violations) ? review.violations.join('; ') : 'unknown') +
              '\nRead-only: true · completion authority: controller',
            'review-packet-too-large',
          ),
        )
        log({ event: 'review-packet-too-large', taskId, contextMode, violations: review.violations })
        if (report) Object.assign(report, { review: 'rejected', reason: 'packet-too-large' })
        return { kind: 'reject' }
      }
      if (!review || review.ok !== true) {
        throw new Error('aih-controller: review service returned no result')
      }
      appendMessage(session, createControllerMessage(reviewResultText(binding, reviewSummary(review), review.result), 'review-result'))
      // TASK-0004: the review disposition drives the operator gate at the
      // producer boundary. FAIL (and completion actually blocked) → ensure a
      // waiting gate (idempotent); PASS → supersede any waiting gate.
      const verdict = review.result && String(review.result.verdict)
      if (verdict === 'fail' && binding.reviewRequired) {
        ensureGateFor(binding, 'fail', reviewAttempt)
        appendMessage(
          session,
          createControllerMessage(
            'Controller: operator action required · task ' + taskId + '\nReview verdict FAIL. The Control Room shows the gate with Approve / Reject actions.',
            'controller-gate',
          ),
        )
      } else if (verdict === 'pass') {
        supersedeGateFor(binding, 'review-passed')
      }
      log({ event: 'review-completed', taskId, contextMode, summary: reviewSummary(review) })
      if (report) {
        const findings = review.result && Array.isArray(review.result.findings) ? review.result.findings : []
        Object.assign(report, {
          review: verdict === 'pass' ? 'passed' : verdict === 'fail' ? 'failed' : 'uncertain',
          verdict: verdict || null,
          findings: findings.length,
          blockingFindings: findings.filter((item) => item && (item.severity === 'blocker' || item.severity === 'high')).length,
          completedAt: review.result && review.result.completedAtUtc ? String(review.result.completedAtUtc) : new Date().toISOString(),
          gateOpened: verdict === 'fail' && Boolean(binding.reviewRequired),
        })
      }
      return { kind: 'reject' }
    } catch (error) {
      appendMessage(
        session,
        createControllerMessage(
          'Controller review failed · task ' + taskId + '\n' + String(error.message) + '\nNo files were modified; completion authority remains with the controller.',
          'review-error',
        ),
      )
      log({ event: 'review-failed', taskId, error: String(error) })
      if (report) Object.assign(report, { review: 'incomplete', reason: String(error && error.message ? error.message : error).slice(0, 300) })
      return { kind: 'reject' }
    }
  }

  // ── Phase V0/V1: controller-owned VISUAL REVIEW (orthogonal capability) ─
  // One manual invocation per turn: bounded visual packet -> ONE multimodal
  // transport call -> validated structured critique -> persisted artifacts.
  // The turn is REJECTED (no model call): the visual reviewer is never a
  // writable subagent, never gains completion authority, and never alters
  // routing/task state (telemetry only, via the controller service).
  async function runVisualReview(workspace, taskId, request, taskInstanceId) {
    // V2: manual /visual-review is an operator override - always trigger=manual,
    // never an automatic loop iteration.
    const args = ['-TaskId', taskId, '-Execute', '-InstallRoot', installRoot, '-Trigger', 'manual']
    if (taskInstanceId) args.push('-TaskInstanceId', taskInstanceId)
    return invokePowerShell('VisualReview.ps1', args, {
      payload: {
        workspace,
        question: request.question,
        platform: request.platform,
        taskInstanceId: taskInstanceId || undefined,
        screenshots: request.screenshots,
        references: request.references,
        invariants: request.invariants,
      },
    })
  }

  function visualReviewResultText(binding, result) {
    const lines = [
      'Controller: visual review complete · task ' + binding.taskId,
      'Verdict: ' + String(result.verdict) + ' · score: ' + String(result.score) + '/10 · model: ' + String(result.model || result.modelId || ''),
      'Findings: ' + (Array.isArray(result.findings) ? result.findings.length : 0) + ' · artifacts: ' + String(result.runDirectory || ''),
    ]
    for (const finding of Array.isArray(result.findings) ? result.findings.slice(0, 8) : []) {
      lines.push('- [' + String(finding.severity) + '] ' + String(finding.area) + ': ' + String(finding.observation) + ' → ' + String(finding.recommendation))
    }
    lines.push('Read-only: true · no code edits returned · human acceptance and completion authority remain with the controller.')
    return lines.join('\n')
  }

  async function executeVisualReviewTurn(agent, binding, request) {
    const session = agent.session
    const taskId = binding.taskId
    const taskInstanceId = binding.taskInstanceId || null
    try {
      if (!Array.isArray(request.screenshots) || request.screenshots.length === 0) {
        appendMessage(
          session,
          createControllerMessage(
            'Controller visual review rejected · task ' + taskId + '\nNo screenshot was supplied. Attach at least one existing PNG/JPEG screenshot path in the /visual-review prompt.\nNothing was modified; completion authority remains with the controller.',
            'visual-review-missing-screenshot',
          ),
        )
        log({ event: 'visual-review-missing-screenshot', taskId })
        return { kind: 'reject' }
      }
      const review = await runVisualReview(binding.workspace, taskId, request, taskInstanceId)
      if (!review || review.ok !== true) {
        const reason = review && review.error ? String(review.error) : 'no structured result'
        const violations = review && Array.isArray(review.violations) && review.violations.length ? review.violations : null
        appendMessage(
          session,
          createControllerMessage(
            'Controller visual review failed · task ' + taskId + '\n' + reason + (violations ? '\nViolations: ' + violations.join('; ') : '') + '\nThe visual reviewer was not given any tool; no files were modified; completion authority remains with the controller.',
            'visual-review-error',
          ),
        )
        log({ event: 'visual-review-failed', taskId, reason, violations })
        return { kind: 'reject' }
      }
      appendMessage(session, createControllerMessage(visualReviewResultText(binding, review), 'visual-review-result'))
      log({ event: 'visual-review-completed', taskId, iteration: review.iteration, verdict: review.verdict, score: review.score })
      return { kind: 'reject' }
    } catch (error) {
      appendMessage(
        session,
        createControllerMessage(
          'Controller visual review failed · task ' + taskId + '\n' + String(error && error.message ? error.message : error) + '\nNo files were modified; completion authority remains with the controller.',
          'visual-review-error',
        ),
      )
      log({ event: 'visual-review-failed', taskId, error: String(error) })
      return { kind: 'reject' }
    }
  }

  async function bindSession(agent, session, workspace, promptText, authoritative) {
    const workspaceIdentity = await resolveWorkspaceIdentity(workspace)
    if (normalizeWorkspaceIdentity(workspaceIdentity.executionRoot) !== normalizeWorkspaceIdentity(workspace)) {
      const error = new Error(`session execution root mismatch: expected '${workspaceIdentity.executionRoot}', actual '${workspace}'`)
      error.code = 'session-workspace-mismatch'
      throw error
    }
    const reviewRequested = isReviewCommand(promptText)
    // TASK-0056: stale recovery carries the ORIGINAL bound engine forward
    // explicitly. A fresh bind (no authoritative identity) selects once from
    // the new session preset; a recovery bind MUST reuse the stale binding's
    // engine/preset and never re-resolve from the mutable preference.
    const preset = authoritative && typeof authoritative.preset === 'string' ? authoritative.preset : agentPresetOf(session)
    const engine = authoritative && typeof authoritative.engine === 'string' ? authoritative.engine : engineForPreset(preset)
    if (!['dual', 'muse'].includes(engine)) {
      const error = new Error(`engine-binding-violation: bound='missing', task='missing', requested='${engineForPreset(preset)}'.`)
      error.code = 'engine-binding-violation'
      throw error
    }
    // Resolve the selected profile before creating a task. A late Web profile
    // fetch must never let a Muse preference enter the Dual agent plane (or
    // vice versa). DeepSeek-only is intentionally locked to its preset route.
    const preparation = authoritative && authoritative.preparation
    if (!preparation && preset !== 'aih-deepseek') {
      const profileState = await invokePowerShell('EngineeringProfile.ps1', ['-Action', 'get', '-InstallRoot', installRoot])
      const preferred = profileState && profileState.preferredProfile
      const profileEngine = profileState && profileState.preferredEngine
      const route = profileState && profileState.preferredRoute
      if (!preferred || !preferred.id || profileEngine !== engine ||
          (engine === 'muse' && (!route || route.profileId !== preferred.id || route.engine !== 'muse' || !route.provider || !route.model))) {
        const error = new Error('Controller routing failed: selected agent plane does not have a matching, resolved preferred profile. Inference was not started.')
        error.code = 'controller-routing-unavailable'
        throw error
      }
    }
    const task = await createTask(workspace, reviewRequested ? reviewQuestionOf(promptText) : promptText, reviewRequested, engine,
      preparation ? {
        controllerSessionKey: crypto.createHash('sha256').update(bindingsPath + '\n' + session.id).digest('hex'),
        controllerProfileId: preparation.profile,
        controllerPreparationAuthority: preparation,
      } : undefined)
    // TASK-0005 Part 1: every newly created task carries an immutable
    // taskInstanceId from the TaskController; the binding references it.
    const taskInstanceId = task.taskInstanceId ?? null
    const binding = {
      sessionId: session.id,
      taskInstanceId,
      taskId: task.taskId,
      workspace,
      workspaceId: workspaceIdentity.workspaceId,
      repositoryId: workspaceIdentity.repositoryId,
      checkoutId: workspaceIdentity.checkoutId,
      checkoutRootPath: workspaceIdentity.checkoutRootPath,
      executionRoot: workspaceIdentity.executionRoot,
      preset,
      engine,
      description: task.description,
      executionClass: task.executionClass || 'engineer_normal',
      reviewRequired: Boolean(task.reviewRequested),
      needsRouteCheck: true,
      boundAtUtc: new Date().toISOString(),
      ...(preparation ? { preparationAuthority: preparation } : {}),
    }
    // R6.3.1: candidate Registry authority for this generation. Recovery
    // carries the stale pin/refusal forward for the choke below. A fresh
    // flag-ON bind starts pending BEFORE the pre-route persist, so even a
    // crash before evaluation cannot silently become legacy on restart.
    const incomingPin = authoritative && authoritative.registryPin ? authoritative.registryPin : null
    const incomingRefusal = authoritative && authoritative.registryRefused ? authoritative.registryRefused : null
    if (incomingPin) binding.registryPin = incomingPin
    if (incomingRefusal && !incomingPin) binding.registryRefused = incomingRefusal
    if (registrySessionBinding.isRegistryBindingEnabled(process.env) && !incomingPin) {
      binding.registryRefused = { code: 'registry-pending', generation: { taskId: binding.taskId || null, taskInstanceId: binding.taskInstanceId || null }, atUtc: new Date().toISOString(), reasons: [] }
    }
    // Persist the generation-safe identity before routing. If Route.ps1 fails,
    // the next prompt/restart validates and resumes this same task instead of
    // creating an orphan plus a duplicate replacement task.
    if (preparation) {
      const previousRoutePath = engineeringProfiles.routingStatePath(installRoot, binding)
      if (fs.existsSync(previousRoutePath)) {
        const state = JSON.parse(fs.readFileSync(previousRoutePath, 'utf8'))
        if (state.taskId !== binding.taskId || state.taskInstanceId !== binding.taskInstanceId ||
            state.preset !== binding.preset || Object.keys(preparation).some((key) => state[key] !== preparation[key])) {
          const error = new Error('Interrupted allocation has conflicting routing authority.')
          error.code = 'session-prepare-conflict'
          throw error
        }
      }
    }
    bindings[session.id] = binding
    persistBindings(Boolean(preparation))
    const decision = await routeTask(workspace, task.taskId, task.description, {
      preset,
      requestedEngine: engine,
      reviewRequested,
      taskInstanceId,
    })
    // R6.2 shadow parity: read-only comparison of the authoritative legacy
    // decision against the staged Registry compilation. Observable only: any
    // shadow outcome (including shadow failure) must never alter the legacy
    // decision, the binding identity, or the execution path. The diagnostics
    // live on the in-memory binding only; persistBindings serializes a
    // whitelist, so shadow output is never written to session-bindings.json.
    try {
      binding.shadowParity = registryShadowBinding.runShadowComparison(decision, { installRoot, dataRoot })
    } catch (e) {
      binding.shadowParity = { shadowOk: false, parity: false, code: 'shadow-threw', message: String((e && e.message) || e) }
    }
    try {
      const shadow = binding.shadowParity || {}
      log({ event: 'shadow-parity', sessionId: session.id, taskId: task.taskId, taskInstanceId, preset, engine, parity: shadow.parity === true, code: shadow.code || null, resolutionId: shadow.resolutionId || null, mismatches: (shadow.mismatches || []).map((m) => m.code) })
    } catch { /* logging must never break the bind */ }
    // R6.3.1: every generation passes the transition choke. Fresh flag-ON
    // binds evaluate (reusing the shadow above); recovery verifies the carried
    // pin or re-evaluates for the new generation; rollback converts markers to
    // legacy-rollback. Legacy sessions pass through untouched.
    await enforceRegistryTransition(binding, decision, { purpose: 'bind', isInitialBind: true, shadow: binding.shadowParity || null })
    binding.executionClass = decision.executionClass
    binding.reviewRequired = Boolean(decision.reviewRequired)
    binding.needsRouteCheck = false
    await initializeEngineeringLifecycle(binding)
    persistBindings(Boolean(preparation))
    registerShellEnvironment()
    if (!preparation) appendMessage(session, createControllerMessage(noticeText(binding), 'controller-binding'))
    log({ event: 'session-bound', sessionId: session.id, taskId: task.taskId, taskInstanceId, engine, executionClass: binding.executionClass })
    return binding
  }

  /** Host extension: no agent construction, prompt submission or inference. */
  async function prepareSession(request) {
    const fail = (code, message) => { const error = new Error(message); error.code = code; throw error }
    const allowed = ['sessionId', 'cwd', 'preset', 'profileId']
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.keys(request).some((key) => !allowed.includes(key)) ||
        allowed.some((key) => typeof request[key] !== 'string' || !request[key].trim()) ||
        !['aih-engineering', 'aih-deepseek', 'aih-muse'].includes(request.preset) ||
        !path.isAbsolute(request.cwd)) fail('session-prepare-invalid', 'Expected sessionId, absolute cwd, supported preset and profileId only.')
    request = Object.freeze({ ...request })
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
    const session = sessions && sessions.get(request.sessionId)
    if (!session || isWorkerAgent(session.header)) fail('session-prepare-invalid', 'An existing root host session is required.')
    // On POSIX the immutable cwd is case-sensitive (the legacy comparison
    // helper intentionally retains its ordinary first-turn semantics).
    const sameCwd = (left, right) => process.platform === 'win32'
      ? normalizeWorkspaceIdentity(left) === normalizeWorkspaceIdentity(right)
      : path.resolve(left) === path.resolve(right)
    if (!session.header || !session.header.cwd || !sameCwd(session.header.cwd, request.cwd)) fail('session-workspace-mismatch', 'Requested cwd differs from the immutable session cwd.')
    if (agentPresetOf(session) !== request.preset) fail('engine-binding-violation', 'Requested preset differs from the host session preset.')
    return preparationLocks.withSessionBindingLock(bindingsPath, () => bindingGuard.withSessionBindingLock(session.id, async () => {
      // Validate the durable document rather than treating corrupt state as
      // a blank install. In-memory recovery remains unchanged for lazy turns.
      if (fs.existsSync(bindingsPath)) {
        const durable = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'))
        if (!durable || durable.schemaVersion !== 1 || !durable.bindings || typeof durable.bindings !== 'object' || Array.isArray(durable.bindings)) fail('session-prepare-conflict', 'Binding document is invalid.')
        for (const [id, persisted] of Object.entries(durable.bindings)) {
          const cached = bindings[id]
          if (cached && cached.preparationAuthority && (cached.taskId !== persisted.taskId || cached.taskInstanceId !== persisted.taskInstanceId || cached.engine !== persisted.engine)) {
            fail('session-prepare-conflict', 'Prepared generation differs from durable authority.')
          }
          if (cached && registrySessionBinding.classifyRegistryState(cached).state !== 'legacy' &&
              registrySessionBinding.classifyRegistryState(persisted).state === 'legacy' && persisted.bindingAuthority !== 'legacy-rollback') {
            fail('registry-authority-unverifiable', 'Registry authority disappeared without durable rollback.')
          }
          const current = cached || {}
          for (const field of ['preparationAuthority', 'registryPin', 'registryRefused', 'bindingAuthority']) {
            if (!Object.prototype.hasOwnProperty.call(persisted, field)) delete current[field]
          }
          bindings[id] = Object.assign(current, persisted)
          observedBindingAuthority.set(id, authorityStamp(persisted))
        }
      }
      const existing = bindingFor(session)
      // Dry-run uses the normal production resolver and performs no writes.
      const selected = await routeTask(request.cwd, null, 'Prepare engineering session', {
        preset: request.preset, requestedEngine: engineForPreset(request.preset), profileId: request.profileId, dryRun: true,
      })
      const authority = { profile: selected.profile, engine: selected.engine, provider: selected.provider, model: selected.model }
      if (authority.profile !== request.profileId || authority.engine !== engineForPreset(request.preset) || !authority.provider || !authority.model) fail('session-prepare-conflict', 'Requested engineering profile did not resolve exactly.')
      let binding = existing
      if (binding) {
        if (binding.sessionId !== session.id) fail('session-prepare-conflict', 'Existing binding belongs to another session.')
        if (!sameCwd(binding.workspace, request.cwd)) fail('session-workspace-mismatch', 'Existing binding has a different cwd.')
        assertEngineBinding(binding, request.preset)
        if (binding.preset !== request.preset) fail('session-prepare-conflict', 'Existing binding has a different preset.')
        const identity = await resolveWorkspaceIdentity(request.cwd)
        const mismatch = classifyBindingRepositoryIdentity(binding, identity)
        if (mismatch) fail(mismatch, 'Existing binding has conflicting repository authority.')
        if (!binding.repositoryId) Object.assign(binding, identity)
        const task = await testTaskIdentity(binding.workspace, binding.taskId, binding.taskInstanceId)
        if (classifyBindingIdentity(binding, task).verdict !== 'valid') fail('session-prepare-conflict', 'Existing task authority is incompatible; preparation cannot replace it.')
        assertEngineBinding(binding, request.preset, task.boundEngine)
        if (task.preparationAuthority && Object.keys(authority).some((key) => task.preparationAuthority[key] !== authority[key])) fail('session-prepare-conflict', 'Task allocation authority conflicts with selection.')
        const statePath = engineeringProfiles.routingStatePath(installRoot, binding)
        const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null
        if (binding.preparationAuthority && Object.keys(authority).some((key) => binding.preparationAuthority[key] !== authority[key])) fail('session-prepare-conflict', 'Prepared profile or target has drifted.')
        if (state) {
          if (state.taskId !== binding.taskId || state.taskInstanceId !== binding.taskInstanceId ||
              state.preset !== binding.preset || state.executionClass !== selected.executionClass || !sameCwd(state.workspace, binding.workspace) ||
              Object.keys(authority).some((key) => state[key] !== authority[key])) fail('session-prepare-conflict', 'Routing state conflicts with requested authority.')
        } else if (!binding.preparationAuthority || !binding.needsRouteCheck) {
          fail('session-prepare-conflict', 'Existing binding lacks compatible routing authority.')
        }
        // Only an interrupted preparation may finish its missing route.
        if (binding.needsRouteCheck) {
          if (!binding.preparationAuthority) fail('session-prepare-conflict', 'Incomplete ordinary binding cannot be asserted by preparation.')
          const decision = await routeTask(binding.workspace, binding.taskId, binding.description, {
            preset: binding.preset, requestedEngine: binding.engine, taskInstanceId: binding.taskInstanceId,
          })
          // R6.3.1: interrupted-preparation completion obeys the same pin.
          await enforceRegistryTransition(binding, decision, { purpose: 'prepare-complete' })
          binding.executionClass = decision.executionClass
          binding.reviewRequired = Boolean(decision.reviewRequired)
          await initializeEngineeringLifecycle(binding)
          binding.needsRouteCheck = false
        }
        binding.preparationAuthority = authority
        persistBindings(true)
      } else {
        binding = await bindSession(null, session, request.cwd, 'Prepare engineering session', {
          preset: request.preset, engine: authority.engine, preparation: authority,
        })
      }
      // Verify committed production state, including the exact resolved target.
      const state = JSON.parse(fs.readFileSync(engineeringProfiles.routingStatePath(installRoot, binding), 'utf8'))
      if (state.taskId !== binding.taskId || state.taskInstanceId !== binding.taskInstanceId || state.preset !== binding.preset ||
          state.executionClass !== selected.executionClass || !sameCwd(state.workspace, binding.workspace) ||
          Object.keys(authority).some((key) => state[key] !== authority[key])) fail('session-prepare-conflict', 'Persisted routing authority differs from selection.')
      // Flush production identity and route files before acknowledging the
      // preparation, even though their writers already use atomic replacement.
      const authorityFiles = [bindingsPath, engineeringProfiles.routingStatePath(installRoot, binding),
        path.join(binding.workspace, '.ai-harness', 'state', 'tasks.json'),
        path.join(binding.workspace, '.ai-harness', 'runs', binding.taskId, 'manifest.json'),
        path.join(binding.workspace, '.ai-harness', 'runs', binding.taskId, 'ccv2-authority.json')]
      const authorityDirectories = new Set()
      for (const file of authorityFiles) {
        // Windows FlushFileBuffers requires a writable file handle.
        const fd = fs.openSync(file, 'r+')
        try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
        if (process.platform !== 'win32') {
          let directory = path.dirname(file)
          while (directory !== path.dirname(directory)) {
            authorityDirectories.add(directory)
            if (directory === dataRoot || directory === binding.workspace) break
            directory = path.dirname(directory)
          }
        }
      }
      for (const directory of authorityDirectories) {
        const fd = fs.openSync(directory, 'r')
        try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      }
      persistBindings(true)
      const result = { sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, ...authority }
      const logDir = path.join(dataRoot, 'logs')
      fs.mkdirSync(logDir, { recursive: true })
      const fd = fs.openSync(path.join(logDir, 'aih-controller.log'), 'a')
      try {
        fs.writeSync(fd, JSON.stringify({ ts: new Date().toISOString(), plugin: 'aih-controller', event: 'nexus-session-prepared', ...result, status: existing ? 'reused' : 'new' }) + '\n')
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      if (process.platform !== 'win32') {
        for (const directory of [logDir, dataRoot]) {
          const fd = fs.openSync(directory, 'r')
          try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
        }
      }
      return Object.freeze(result)
    }))
  }

  // Cordis host extension, scoped alongside the controller preset. No DSH
  // session.create semantics or host RPC schema is changed.
  ctx.on('nexus/session-prepare', (request) => prepareSession(request))

  // ── P2-B2D host hooks for the shared Task API (managed tasks) ─────────────
  // Same authorities as the GUI: the existing /verify pipeline
  // (Verify-Project + Engineering verification plan + Task.ps1 evidence/
  // failure/complete) and TaskController attempt events. The Controller has
  // already authorized the operator action; these re-validate identity.
  function managedBindingFor(request) {
    const fail = (code, message) => { const error = new Error(message); error.code = code; throw error }
    if (!request || typeof request.sessionId !== 'string' || typeof request.taskInstanceId !== 'string') fail('task-action-invalid', 'sessionId and taskInstanceId are required')
    if (bindingsLoadFailure) throw bindingsLoadFailure
    loadBindings(bindingsPath)
    const binding = bindings[request.sessionId]
    if (!binding || binding.taskInstanceId !== request.taskInstanceId) fail('task-identity-mismatch', 'the session is not bound to that task instance')
    return binding
  }
  async function verifyForTaskApi(request) {
    const binding = managedBindingFor(request)
    const identity = await testTaskIdentity(binding.workspace, binding.taskId, binding.taskInstanceId)
    if (classifyBindingIdentity(binding, identity).verdict !== 'valid') { const error = new Error('task identity is not valid'); error.code = 'task-identity-mismatch'; throw error }
    const latest = latestAttemptOf(binding.workspace, binding.taskId)
    if (!latest || (request.attempt !== undefined && String(latest.sequence) !== String(request.attempt))) { const error = new Error('the task attempt changed'); error.code = 'attempt-changed'; throw error }
    let session
    try { const store = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions; session = store && store.get(request.sessionId) } catch { session = undefined }
    const guard = guardRegistryCommandTurn(binding, session, 'verify')
    if (guard) return { attempt: latest.sequence, verification: 'rejected', reason: 'registry-refused' }
    const report = request.reviewUsable === false ? { reviewUsable: false } : {}
    await executeVerifyTurn({ session }, binding, report)
    delete report.reviewUsable
    const after = latestAttemptOf(binding.workspace, binding.taskId)
    return { ...report, attemptStatus: after ? after.status : null }
  }
  function liveSessionOf(sessionId) {
    try { const store = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions; return store && store.get(sessionId) } catch { return undefined }
  }
  // P2-B2F: the existing explicit review (EMv1 Dual only, by strategy) for
  // the current candidate. The strategy decides; Muse refuses (typed).
  async function reviewForTaskApi(request) {
    const binding = managedBindingFor(request)
    const identity = await testTaskIdentity(binding.workspace, binding.taskId, binding.taskInstanceId)
    if (classifyBindingIdentity(binding, identity).verdict !== 'valid') { const error = new Error('task identity is not valid'); error.code = 'task-identity-mismatch'; throw error }
    const latest = latestAttemptOf(binding.workspace, binding.taskId)
    if (!latest || !attemptIsOpen(latest) || (request.attempt !== undefined && String(latest.sequence) !== String(request.attempt))) { const error = new Error('the task attempt changed'); error.code = 'attempt-changed'; throw error }
    const session = liveSessionOf(request.sessionId)
    const turnController = controllerCore('task review')
    const decision = turnController.decide(binding.engine, { sessionId: request.sessionId, taskId: binding.taskId, preset: binding.preset }, { type: 'explicit-review' })
    if (decision.kind !== 'runReview') return { attempt: latest.sequence, review: 'unavailable', reason: decision.code || decision.kind }
    const guard = guardRegistryCommandTurn(binding, session, 'review')
    if (guard) return { attempt: latest.sequence, review: 'rejected', reason: 'registry-refused' }
    const report = {}
    // The review question is the task's own user instructions (all managed
    // turns, newest last): a managed binding is prepared before its first
    // prompt, so its description is a generic placeholder.
    let instructions = []
    try {
      const events = session ? sessionReader.sessionEvents(session) : null
      instructions = (Array.isArray(events) ? events : []).filter((event) => event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user').map((event) => textOf(event.data).trim()).filter(Boolean)
    } catch { instructions = [] }
    const question = instructions.length ? instructions.slice(-4).join('\n').slice(0, 2000) : binding.description
    await executeReviewTurn({ session }, binding, question, { explicit: true, report })
    return { attempt: latest.sequence, ...report }
  }
  // P2-B2F: resolve the existing controller-owned review gate exactly as the
  // Control Room does (validate current gate + action + requestId replay,
  // append the journal record, and on approve run the ONE bounded transition:
  // TaskController completion with the review passed). `complete-approved`
  // re-runs that transition for an already approved gate (crash recovery).
  async function gateForTaskApi(request) {
    const binding = managedBindingFor(request)
    if (!gateModule) { const error = new Error('gate module unavailable'); error.code = 'gate-unavailable'; throw error }
    const instance = typeof binding.taskInstanceId === 'string' && binding.taskInstanceId !== '' ? binding.taskInstanceId : null
    if (request.mode === 'complete-approved') {
      const current = gateModule.currentGateFor(dataRoot, binding.sessionId, binding.workspace, binding.taskId, instance)
      if (!current || String(current.gateId) !== String(request.gateId) || current.status !== 'approved') return { disposition: 'stale', reason: 'gate-not-approved' }
      return { disposition: 'completion-rerun', gateStatus: 'approved', completion: completionSummary(await completionCheck(binding, true)) }
    }
    const validation = gateModule.validateGateAction(dataRoot, binding, { sessionId: binding.sessionId, gateId: request.gateId, actionId: request.choice, requestId: request.requestId })
    if (!validation.ok) return validation.replay ? { disposition: 'duplicate' } : { disposition: 'stale', reason: validation.error }
    const resolved = gateModule.resolveGate(dataRoot, binding, validation.gate, request.choice, request.requestId, 'operator-task-api')
    let completion = null
    if (request.choice === 'approve') completion = completionSummary(await completionCheck(binding, true))
    return { disposition: 'resolved', gateStatus: resolved.status, gateRevision: resolved.revision, ...(completion ? { completion } : {}) }
  }
  async function closeForTaskApi(request) {
    const binding = managedBindingFor(request)
    const latest = latestAttemptOf(binding.workspace, binding.taskId)
    let attemptClosed = false
    if (latest && attemptIsOpen(latest)) {
      await attemptEvent(binding, 'interrupted', { reason: 'operator-closed' })
      attemptClosed = true
    }
    return { attempt: latest ? latest.sequence : null, attemptClosed }
  }
  ctx.on('nexus/task-verify', (request) => verifyForTaskApi(request))
  ctx.on('nexus/task-close', (request) => closeForTaskApi(request))
  ctx.on('nexus/task-review', (request) => reviewForTaskApi(request))
  ctx.on('nexus/task-gate', (request) => gateForTaskApi(request))

  // Phase M3: the effective agent preset is resolved from the newest
  // agent-preset/selected event (the same authority the isolation layer uses),
  // falling back to the session header. A session recomposed onto another
  // agent plane (the mode selector's only path) must route as the plane it
  // now runs — the stale header alone would dispatch the wrong engine.
  function agentPresetOf(session) {
    try {
      const presetEvents = sessionReader.sessionEvents(session)
      if (Array.isArray(presetEvents)) {
        for (let index = presetEvents.length - 1; index >= 0; index -= 1) {
          const event = presetEvents[index]
          if (event && event.type === 'agent-preset/selected' && event.data && event.data.agentPreset) {
            const selected = String(event.data.agentPreset)
            if (selected === 'aih-engineering' || selected === 'aih-deepseek' || selected === 'aih-muse') return selected
          }
        }
      }
      const header = session.header || {}
      if (header.agentPreset === 'aih-deepseek') return 'aih-deepseek'
      if (header.agentPreset === 'aih-muse') return 'aih-muse'
    } catch {
      /* fall through */
    }
    return 'aih-engineering'
  }

  function bindingFor(session) {
    const cached = bindings[session.id]
    const durable = loadBindings(bindingsPath)[session.id]
    if (!durable) {
      if (cached && (cached.preparationAuthority || registrySessionBinding.classifyRegistryState(cached).state !== 'legacy')) {
        const error = new Error('Previously bound session authority is missing from durable state.')
        error.code = 'bindings-unverifiable'
        throw error
      }
      return cached || null
    }
    if (cached && cached.preparationAuthority &&
        (cached.taskId !== durable.taskId || cached.taskInstanceId !== durable.taskInstanceId || cached.engine !== durable.engine)) {
      const error = new Error('Prepared authority conflicts with the mounted controller binding.')
      error.code = 'session-prepare-conflict'
      throw error
    }
    if (cached && registrySessionBinding.classifyRegistryState(cached).state !== 'legacy' &&
        registrySessionBinding.classifyRegistryState(durable).state === 'legacy' && durable.bindingAuthority !== 'legacy-rollback') {
      const error = new Error('Registry authority disappeared without an explicit durable rollback.')
      error.code = 'registry-authority-unverifiable'
      throw error
    }
    // Keep runtime-only members on the same object, but absence of a durable
    // authority field is meaningful (e.g. an explicit rollback), not a merge.
    const current = cached || {}
    for (const field of ['preparationAuthority', 'registryPin', 'registryRefused', 'bindingAuthority']) {
      if (!Object.prototype.hasOwnProperty.call(durable, field)) delete current[field]
    }
    bindings[session.id] = Object.assign(current, durable)
    observedBindingAuthority.set(session.id, authorityStamp(durable))
    return bindings[session.id]
  }

  let environmentRegistered = false
  function registerShellEnvironment() {
    if (environmentRegistered) return
    environmentRegistered = true
    try {
      presetShellEnvironment.ensure(ctx)
      ctx.shellEnv.register({
        name: 'aih-controller-task-state',
        variables: {
          DSH_AIH_TASK_ID: { description: 'TaskController task id bound to this session.' },
          DSH_AIH_TASK_INSTANCE_ID: { description: 'Immutable lifecycle instance identity of the bound task (task_<32hex>).' },
          DSH_AIH_EXECUTION_CLASS: { description: 'Execution class selected by the deterministic routing policy.' },
          DSH_AIH_REVIEW_REQUIRED: { description: '1 when an independent review is required for completion.' },
          DSH_AIH_WORKSPACE_ID: { description: 'Nexus Phase 3.1 logical Workspace identity.' },
          DSH_AIH_REPOSITORY_ID: { description: 'Nexus Phase 3.1 logical Repository identity.' },
          DSH_AIH_CHECKOUT_ID: { description: 'Nexus Phase 3.1 physical Checkout identity.' },
        },
        resolve: (execution) => {
          const agent = execution && execution.agent
          const session = agent && agent.session
          if (!session) return {}
          const binding = bindingFor(session)
          if (!binding) return {}
          return {
            DSH_AIH_TASK_ID: binding.taskId,
            DSH_AIH_TASK_INSTANCE_ID: binding.taskInstanceId || undefined,
            DSH_AIH_EXECUTION_CLASS: binding.executionClass,
            DSH_AIH_REVIEW_REQUIRED: binding.reviewRequired ? '1' : '0',
            DSH_AIH_WORKSPACE_ID: binding.workspaceId || undefined,
            DSH_AIH_REPOSITORY_ID: binding.repositoryId || undefined,
            DSH_AIH_CHECKOUT_ID: binding.checkoutId || undefined,
          }
        },
      })
    } catch (error) {
      log({ event: 'shell-env-register-failed', error: String(error) })
    }
  }

  async function recordEngineeringModelUsage(binding, event) {
    const usage = engineeringUsageOfEvent(event)
    const current = binding && binding.currentEngineeringStep
    if (!usage || !current || !current.role) return null
    const roleTarget = current.roleTarget && typeof current.roleTarget === 'object' ? current.roleTarget : {}
    return invokePowerShell('Engineering.ps1', ['-Action', 'record-model-usage', '-TaskId', binding.taskId], {
      payload: {
        workspace: binding.workspace,
        taskInstanceId: binding.taskInstanceId || undefined,
        role: current.role,
        milestoneId: usage.stepId || current.stepId || '',
        inputTokens: usage.inputTokens,
        uncachedInputTokens: usage.uncachedInputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        usageAvailable: usage.usageAvailable,
        model: roleTarget.model || '',
        provider: roleTarget.provider || '',
      },
    })
  }

  // ── Context Compaction V1: controller-owned root pressure + post-compaction ──
  // Root pressure counts ONLY root engineering calls (Dual engineer_normal /
  // engineer_deep, Muse muse_main). Reviewer, visual-review, worker/subagent
  // and ambiguous usage are excluded by rootUsageCandidateOf so they can
  // never pollute the compaction metric. Failures here only log (KEEP).
  function rootUsageViewOf(binding, session) {
    const current = binding && binding.currentEngineeringStep
    const role = current && typeof current.role === 'string' ? current.role : null
    const roleTarget = current && current.roleTarget && typeof current.roleTarget === 'object' ? current.roleTarget : {}
    return {
      engine: binding && binding.engine,
      role: binding && binding.engine === 'muse' ? 'muse_main' : role,
      executionClass: binding && binding.executionClass,
      isWorker: contextCompaction.isWorkerSession(session),
      stepId: current && current.stepId ? String(current.stepId) : '',
      model: typeof roleTarget.model === 'string' ? roleTarget.model : '',
      provider: typeof roleTarget.provider === 'string' ? roleTarget.provider : '',
    }
  }

  async function recordContextRootUsage(binding, session, event) {
    const candidate = contextCompaction.rootUsageCandidateOf(event, rootUsageViewOf(binding, session))
    if (!candidate) return null
    const recorded = await invokePowerShell('ContextLifecycleCli.ps1', ['-Action', 'record-root-usage', '-TaskId', binding.taskId], {
      payload: {
        workspace: binding.workspace,
        taskInstanceId: binding.taskInstanceId || undefined,
        engineRole: candidate.engineRole,
        engine: candidate.engine,
        uncachedInputTokens: candidate.uncachedInputTokens,
        cacheReadTokens: candidate.cacheReadTokens,
        outputTokens: candidate.outputTokens,
        usageAvailable: true,
        model: candidate.model || '',
        provider: candidate.provider || '',
        stepId: candidate.stepId || '',
        sessionId: session && session.id ? String(session.id) : '',
      },
    })
    maybeRecordPostCompactionUsage(binding, session, candidate).catch((error) => log({ event: 'context-post-compaction-record-failed', sessionId: session && session.id, taskId: binding.taskId, error: String(error) }))
    return recorded
  }

  const postCompactionRecordedGenerations = new Set()
  async function maybeRecordPostCompactionUsage(binding, session, candidate) {
    if (!binding || !binding.taskInstanceId) return null
    const generationKey = String(binding.taskId) + '\n' + String(binding.taskInstanceId)
    if (postCompactionRecordedGenerations.has(generationKey)) return null
    const snapshot = await invokePowerShell('ContextLifecycleCli.ps1', ['-Action', 'snapshot', '-TaskId', binding.taskId], {
      payload: { workspace: binding.workspace, taskInstanceId: binding.taskInstanceId || undefined },
    })
    if (!snapshot || snapshot.state !== 'applied') return null
    if (!snapshot.lifecycle || snapshot.lifecycle.taskInstanceId !== binding.taskInstanceId) return null
    // F7 correlation: a delayed pre-apply candidate delivered after apply
    // is NOT event-time AFTER. The lifecycle gate throws for those; only a
    // genuinely correlated observation advances the per-generation marker.
    let recorded = null
    try {
      recorded = await invokePowerShell('ContextLifecycleCli.ps1', ['-Action', 'record-post-compaction-usage', '-TaskId', binding.taskId], {
        payload: {
          workspace: binding.workspace,
          taskInstanceId: binding.taskInstanceId || undefined,
          postCompactionEffectiveInputTokens: candidate.effectiveInputTokens,
          sessionId: session && session.id ? String(session.id) : '',
          stepId: candidate.stepId || '',
        },
      })
    } catch (error) {
      log({ event: 'context-post-compaction-not-correlated', sessionId: session && session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, reason: String(error && error.message ? error.message : error) })
      return null
    }
    postCompactionRecordedGenerations.add(generationKey)
    log({ event: 'context-post-compaction-recorded', sessionId: session && session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId, postCompactionEffectiveInputTokens: candidate.effectiveInputTokens })
    return recorded
  }

  ctx.on('session/event', async (subject, event) => {
    if (!subject || !event) return
    if (requiresSurfaceHead(subject)) settlePublishedNotice(subject, event)
    const binding = bindings[subject.id]
    if (!binding) return
    // P1: the host Controller claims each (session, seq, type) once, so
    // standing preset mounts that observe the same session never run the
    // usage/failure/interrupt/reroute side effects twice.
    let eventController
    try {
      eventController = controllerCore('session event')
    } catch (error) {
      log({ event: 'session-event-controller-unavailable', sessionId: subject.id, taskId: binding.taskId, type: event.type || null, reason: error && error.reason ? error.reason : String(error) })
      return
    }
    if (!eventController.claimEvent(subject.id, event)) return
    if (engineeringUsageOfEvent(event) && binding.currentEngineeringStep) {
      recordEngineeringModelUsage(binding, event)
        .catch((error) => log({ event: 'engineering-usage-record-failed', sessionId: subject.id, taskId: binding.taskId, error: String(error) }))
    }
    if (event && event.type === 'assistant/chunk') {
      recordContextRootUsage(binding, subject, event)
        .catch((error) => log({ event: 'context-root-usage-record-failed', sessionId: subject.id, taskId: binding.taskId, error: String(error) }))
    }
    if (event.type === 'turn/end' && event.data && event.data.reason) {
      const reason = event.data.reason
      const completedEngineeringStep = Boolean(binding.currentEngineeringStep && binding.currentEngineeringStep.role)
      if (reason.kind === 'error' && reason.error && reason.error.message) {
        const actionId = binding.currentEpistemicActionId
        binding.currentEpistemicActionId = null
        completeEngineeringEpistemicAction(binding, actionId, 'failed', String(reason.error.message), 'turn-error')
          .catch((error) => log({ event: 'epistemic-action-complete-failed', sessionId: subject.id, error: String(error) }))
        // TASK-0004: a genuinely failed turn records the attempt failure at
        // the producer boundary (the controller owns the ledger).
        const latest = latestAttemptOf(binding.workspace, binding.taskId)
        if (latest && attemptIsOpen(latest)) {
          recordFailure(binding, 'attempt-failed', String(reason.error.message))
            .then(() => log({ event: 'attempt-failure-recorded', sessionId: subject.id, taskId: binding.taskId }))
            .catch((error) => log({ event: 'attempt-failure-record-failed', sessionId: subject.id, error: String(error) }))
        }
        binding.needsRouteCheck = true
        routeTask(binding.workspace, binding.taskId, binding.description, {
          preset: binding.preset,
          requestedEngine: binding.engine,
          signal: 'attempt-failure',
          failureReason: String(reason.error.message),
          taskInstanceId: binding.taskInstanceId || undefined,
        })
          .then(async (decision) => {
            // R6.3.1: failure-signal re-routes obey the generation pin. A
            // refused transition keeps the previous class and stays loud;
            // the pending needsRouteCheck retries visibly on the next turn.
            try {
              await enforceRegistryTransition(binding, decision, { purpose: 'attempt-failure-signal' })
            } catch (enforceError) {
              log({ event: 'failure-signal-refused', sessionId: subject.id, taskId: binding.taskId, code: (enforceError && enforceError.code) || 'unknown' })
              return
            }
            binding.executionClass = decision.executionClass
            log({ event: 'failure-signal-routed', sessionId: subject.id, taskId: binding.taskId, executionClass: decision.executionClass })
          })
          .catch((error) => log({ event: 'failure-signal-failed', sessionId: subject.id, error: String(error) }))
      } else if (reason.kind === 'aborted' || reason.kind === 'interrupted') {
        const actionId = binding.currentEpistemicActionId
        binding.currentEpistemicActionId = null
        completeEngineeringEpistemicAction(binding, actionId, 'interrupted', 'turn-' + reason.kind)
          .catch((error) => log({ event: 'epistemic-action-complete-failed', sessionId: subject.id, error: String(error) }))
        // TASK-0004: a user abort or system interrupt closes the open attempt
        // as interrupted (smallest truthful state) instead of leaving it open.
        const latest = latestAttemptOf(binding.workspace, binding.taskId)
        if (latest && attemptIsOpen(latest)) {
          attemptEvent(binding, 'interrupted', { reason: 'turn-' + reason.kind })
            .then(() => log({ event: 'attempt-interrupted-recorded', sessionId: subject.id, taskId: binding.taskId }))
            .catch((error) => log({ event: 'attempt-interrupt-record-failed', sessionId: subject.id, error: String(error) }))
        }
      } else {
        const actionId = binding.currentEpistemicActionId
        binding.currentEpistemicActionId = null
        await completeEngineeringEpistemicAction(binding, actionId, 'succeeded', 'engineering turn completed')
          .catch((error) => log({ event: 'epistemic-action-complete-failed', sessionId: subject.id, error: String(error) }))
      }
      binding.currentEngineeringStep = null
      if (completedEngineeringStep && reason.kind !== 'error' && reason.kind !== 'aborted' && reason.kind !== 'interrupted') {
        await automaticallyVerifyVisualTask(subject, binding)
      }
    }
  })

  // CCV2-C07H production shadow installation: the ONE production call
  // site for Compiler Shadow Mode. Observes the final llm/stream request
  // read-only (observe only, never authority); default off means zero
  // behavioral change. Never throws into controller startup.
  // Restricted CCv2 scope: retain the live B03/pressure read registry.
  // The durable memory writer is source-disabled until fencing is verified.
  const memoryProducer = memoryProducerHost.installMemoryProducer(ctx, {
    bindingFor: (sessionId) => bindings[sessionId] || null,
    flush: (session) => flushSessionDurable(session),
    log,
  })
  const sessionSourceFor = memoryProducer.registry ? memoryProducer.registry.sessionSourceFor : undefined
  // CCv2 RC1.1: the same registry serves the OpenCode projection's activation
  // gate its durable usage samples (read-only event snapshot).
  const liveSessionFor = memoryProducer.registry ? memoryProducer.registry.liveSessionFor : undefined

  compilerShadowHost.installCompilerShadowObserver(ctx, { installRoot, bindingsPath, log, sessionSourceFor })

  // CCV2-C08 production active installation: the ONE production call
  // site for active compiled projection. OFF/OBSERVE modes return every
  // request verbatim (zero behavioral change; C07 keeps its own
  // observer); ACTIVE attempts one validated compiled projection with
  // deterministic legacy fallback. Never throws into startup.
  compilerActiveHost.installCompilerActiveProjection(ctx, { installRoot, bindingsPath, log, sessionSourceFor })

  // CCV2-OC01H production OpenCode installation: the ONE production call
  // site for certified OpenCode Muse projection. Startup loads the
  // durable authority certification (fail-closed to QUARANTINED when
  // absent/invalid/stale); OFF/OBSERVE/uncertified modes return every
  // request verbatim. Never throws into controller startup.
  // The Meta counter credential comes from the managed DSH credential store
  // (data/.credentials.yaml; its resolver honours the inherited
  // environment first), resolved per request just before remote counting.
  const resolveMetaApiKey = async () => {
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    if (!credentials || typeof credentials.resolve !== 'function') return undefined
    const found = await credentials.resolve('MODEL_API_KEY')
    return found && typeof found.value === 'string' && found.value !== '' ? found.value : undefined
  }
  opencodeActiveHost.installOpencodeActiveProjection(ctx, { installRoot, bindingsPath, log, sessionSourceFor, liveSessionFor, resolveMetaApiKey })

  // F1 ORDERING: prepended so compaction runs BEFORE the loop's
  // runtime-context projection decision for this request is consumed.
  // DSH assembles CURRENT context, then the waterfall runs: this handler
  // (a) applies the frozen replace (shadowing only Task A bulk; the stale
  // owned snapshot is excluded by the frozen segments), and (b) appends the
  // fresh CURRENT snapshot via the real DSH message factory. The loop's own
  // projection then sees the fresh snapshot as retained and appends
  // nothing -- exactly ONE authoritative CURRENT copy reaches the request.
  // { prepend: true } is the supported cordis listener ordering primitive.
  ctx.on('agent/pre-step', (payload, next) => publishThroughPreStep(payload, next, preStepCore), { prepend: true })

  async function preStepCore(payload, next) {
    let promptText = ''
    let explicitReview = false
    try {
      const agent = payload && payload.agent
      const session = agent && agent.session
      // A corrupt durable document cannot be interpreted as an empty store.
      // Quarantine this mount until a repaired document is loaded on restart.
      if (bindingsLoadFailure) throw bindingsLoadFailure
      loadBindings(bindingsPath)
      if (!session) return next()
      // P1: every session step requires the live host Controller. Missing,
      // closed or incompatible => typed refusal below (no next(), no model).
      const turnController = controllerCore('turn admission')
      // P2-B2C: a history held by the host (invalid DSH 0.2 log from older
      // writers) gets no binding, attempt, notice or model call here either.
      const heldHistory = turnController.sessionHealth && typeof turnController.sessionHealth.checkLive === 'function' ? turnController.sessionHealth.checkLive(session.id) : null
      if (heldHistory && heldHistory.state === 'held') {
        log({ event: 'session-held-step-refused', sessionId: session.id, reason: heldHistory.reason, gate: 'bridge' })
        return { kind: 'reject' }
      }
      // A Nexus Nova conversation never runs this plane: the host claims its input for the Controller-owned lifecycle and rejects the step further down the chain.
      // No engineering task, attempt, notice or workspace ledger is created for it.
      if (typeof turnController.isNovaConversation === 'function' && turnController.isNovaConversation(session.id)) return next()
      // P2-A: Nexus-managed sessions (registered by the future shared task API)
      // are refused while managed admission is disabled; ordinary sessions pass.
      // P2-B2B: the same idempotent admission ticket as the host gate (either
      // may run first); older Controllers expose only the synchronous check.
      const managedVerdict = typeof turnController.admission.admit === 'function'
        ? await turnController.admission.admit(session, payload)
        : turnController.admission.check(session)
      if (!managedVerdict.allowed) {
        log({ event: 'managed-step-refused', sessionId: session.id, code: managedVerdict.code, gate: 'bridge' })
        appendMessage(session, createControllerMessage('Controller: this session is managed by the Nexus task API, and managed admission is disabled in this version.\nNo model or tool execution was allowed and no task state was changed.', 'controller-managed-refused'))
        return { kind: 'reject' }
      }
      const existing = bindingFor(session)
      const marked = registrySessionBinding.classifyRegistryState(existing).state !== 'legacy'
      const promptMessages = userPromptMessages(payload.messages)
      if (marked && (isWorkerAgent(session.header) || payload.step !== 1 || promptMessages.length === 0 || !textOf(promptMessages[0]) || !session.header || !session.header.cwd)) {
        assertEngineBinding(existing, agentPresetOf(session))
        const workspaceReason = classifyBindingWorkspace(existing, session.header && session.header.cwd)
        if (workspaceReason) throw new Error('Registry continuation workspace identity is unavailable')
        const identity = await testTaskIdentity(existing.workspace, existing.taskId, existing.taskInstanceId)
        if (classifyBindingIdentity(existing, identity).verdict !== 'valid') {
          log({ event: 'registry-execution-refused', sessionId: session.id, code: 'registry-generation-mismatch', purpose: 'continuation' })
          return { kind: 'reject' }
        }
        const verdict = registryExecutionVerdict(existing)
        if (!verdict.ok) {
          log({ event: 'registry-execution-refused', sessionId: session.id, code: verdict.code, purpose: 'continuation' })
          return { kind: 'reject' }
        }
        return next()
      }
      if (isWorkerAgent(session.header)) return next()
      if (payload.step !== 1) return next()
      const prompts = userPromptMessages(payload.messages)
      if (prompts.length === 0) return next()
      promptText = textOf(prompts[0])
      if (!promptText) return next()
      explicitReview = isReviewCommand(promptText)
      const workspace = session.header && session.header.cwd
      if (!workspace) return next()

      registerShellEnvironment()

      // ── TASK-0005: binding validation before ANY reuse ──────────────────
      // TaskController state is authoritative; a persisted binding is a
      // reference only. Validation/recovery runs under the session-scoped
      // lock (exactly one replacement task per stale session), and a
      // validation-infrastructure failure fails SAFE (binding preserved, no
      // replacement task, nothing classified as missing).
      let ensured
      try {
        ensured = await bindingGuard.ensureBinding(agent, session, workspace, promptText)
      } catch (error) {
        if (error && error.code === 'binding-validation-inconclusive') {
          const reason = String(error && error.message ? error.message : error)
          log({ event: 'binding-validation-inconclusive', sessionId: session.id, error: reason })
          if (explicitReview) {
            // Part 12: explicit /review keeps its fail-closed behavior —
            // no engineer fallback, no fake review result, no model call.
            appendMessage(
              session,
              createControllerMessage(
                'Independent review unavailable: the controller could not validate the session binding against the authoritative task ledger (validation infrastructure failure).\n' + reason + '\nThe existing binding was preserved; no task was created or removed; no model call was made; completion authority remains with the controller.',
                'controller-error',
              ),
            )
            return { kind: 'reject' }
          }
          if (isVerifyCommand(promptText)) {
            appendMessage(
              session,
              createControllerMessage(
                'Controller verification unavailable: the session binding could not be validated against the authoritative task ledger.\n' + reason + '\nThe existing binding was preserved; no task was created or removed; no verification ran.',
                'controller-verify-error',
              ),
            )
            return { kind: 'reject' }
          }
          appendMessage(
            session,
            createControllerMessage(
              'Controller: the session binding could not be validated (validation infrastructure failure).\n' + reason + '\nThe existing binding was preserved; no task was created or removed; controller state was not recorded for this turn.',
              'controller-error',
            ),
          )
          // An unmarked legacy Dual session keeps its historical degradation.
          // Registry state cannot authorize execution without proven identity,
          // including when flag OFF would otherwise permit explicit rollback.
          const unvalidated = bindingFor(session)
          if (registrySessionBinding.classifyRegistryState(unvalidated).state !== 'legacy') return { kind: 'reject' }
          const inconclusive = turnController.decide(engineForPreset(agentPresetOf(session)), { sessionId: session.id, preset: agentPresetOf(session) }, { type: 'binding-inconclusive' })
          return inconclusive.kind === 'degradeLegacy' ? next() : { kind: 'reject' }
        }
        throw error
      }
      let binding = ensured.binding
      if (ensured.outcome === 'recovered') {
        // Part 10: the stale binding self-healed into a FRESH authoritative
        // task; nothing from the old generation is carried over.
        appendMessage(
          session,
          createControllerMessage(
            'Controller: the previous session binding was stale (' + ensured.stale.reason + ' · task ' + ensured.stale.taskId + ').\nA fresh authoritative task was created and bound: ' + binding.taskId + (binding.taskInstanceId ? ' (instance ' + binding.taskInstanceId + ')' : '') + '.\nNo record from the previous task generation was carried over.',
            'controller-recovery',
          ),
        )
      }

      try {
        assertEngineBinding(binding, agentPresetOf(session))
      } catch (error) {
        appendMessage(
          session,
          createControllerMessage(
            'Controller blocked execution: ' + String(error.message || error) + '\nThe existing task remains bound to engine=' + String(binding.engine || 'missing') + '. Start a new explicitly selected session to use another engine. No model call was made.',
            'engine-binding-violation',
          ),
        )
        log({ event: 'engine-binding-violation', sessionId: session.id, taskId: binding.taskId, boundEngine: binding.engine || null, requestedPreset: agentPresetOf(session) })
        return { kind: 'reject' }
      }

      // Identity was authoritatively validated above. Repair an interrupted
      // recovery snapshot before the entry gate sees a pin from another task.
      retireStaleRegistryPin(binding, 'turn-entry-recovery')

      // R6.3.2 execution gate.
      {
        const gFlag = registrySessionBinding.isRegistryBindingEnabled(process.env);
        const gCls = registrySessionBinding.classifyRegistryState(binding);
        if ((gCls.state === 'refused' || gCls.state === 'pending') && gFlag && !binding.needsRouteCheck) {
          binding.needsRouteCheck = true;
          log({ event: 'registry-route-check-rearmed', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null });
        }
        if (gCls.state === 'pinned') {
          const gVerdict = registryExecutionVerdict(binding);
          if (!gVerdict.ok) {
            appendMessage(session, createControllerMessage('Controller: Registry execution refused (' + String(gVerdict.code) + ') for this session. The bound generation currently has no verified execution target. No attempt was started and no model was invoked.', 'controller-registry-rejected'));
            log({ event: 'registry-execution-refused', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, purpose: 'pre-step', code: gVerdict.code });
            return { kind: 'reject' };
          }
        }
      }

      if (explicitReview) {
        // Strategy boundary: the bound engine's strategy decides whether an
        // explicit review may run. EMv2 Muse has NO independent reviewer
        // (review.independent=false) and refuses with its historical notice;
        // EMv1 Dual dispatches the existing legacy review path unchanged.
        const reviewDecision = turnController.decide(binding.engine, { sessionId: session.id, taskId: binding.taskId, preset: binding.preset }, { type: 'explicit-review' })
        if (reviewDecision.kind === 'refuse') {
          if (reviewDecision.notice) appendMessage(session, createControllerMessage(reviewDecision.notice, reviewDecision.noticeForm || 'controller-error'))
          log({ event: reviewDecision.code, sessionId: session.id, taskId: binding.taskId })
          return { kind: 'reject' }
        }
        if (reviewDecision.kind !== 'runReview') return { kind: 'reject' }
        return executeReviewTurn(agent, binding, reviewQuestionOf(promptText), { explicit: true })
      }

      if (isVisualReviewCommand(promptText)) {
        const visualGuard = guardRegistryCommandTurn(binding, session, 'visual-review');
        if (visualGuard) return visualGuard;
        return executeVisualReviewTurn(agent, binding, visualReviewRequestOf(promptText, binding.workspace))
      }

      if (isVerifyCommand(promptText)) {
        const verifyGuard = guardRegistryCommandTurn(binding, session, 'verify');
        if (verifyGuard) return verifyGuard;
        return executeVerifyTurn(agent, binding)
      }

      // Context Compaction V1: if the bound generation completed earlier with
      // a ready checkpoint, apply the model-facing projection change now
      // (supported surface replace; raw log untouched). Never blocks the
      // turn: any failure keeps the old context and execution continues.
      try {
        await maybeApplyContextCompaction(session, binding, agent)
      } catch (error) {
        log({ event: 'context-compaction-pre-step-failed', sessionId: session.id, taskId: binding.taskId, error: String(error) })
      }
      // Track the latest user prompt for checkpoint continuity (bounded use).
      binding.lastUserPrompt = String(promptText).slice(0, 2000)

      // TASK-0004: crash-safe reconciliation at the producer boundary. An
      // attempt left in 'verifying' by a dead process is closed from real
      // records (evidence artifact when present, interrupted otherwise)
      // BEFORE any new attempt may open — a restart never creates Attempt N+1.
      binding._session = session
      try {
        await reconcileAttempt(binding)
      } catch (error) {
        log({ event: 'attempt-reconcile-failed', sessionId: session.id, taskId: binding.taskId, error: String(error) })
      }

      if (isReviewClass(binding.executionClass)) {
        const decision = await routeTask(binding.workspace, binding.taskId, promptText, {
          preset: binding.preset,
          requestedEngine: binding.engine,
          signal: 'review-findings',
          taskInstanceId: binding.taskInstanceId || undefined,
        })
        // R6.3.1: findings repair validates against the generation pin. A
        // refused transition skips the repair branch loudly instead of
        // executing an unverified target.
        try {
          await enforceRegistryTransition(binding, decision, { purpose: 'review-findings' })
        } catch (enforceError) {
          log({ event: 'registry-transition-refused', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, purpose: 'review-findings', code: (enforceError && enforceError.code) || 'unknown' })
          appendMessage(session, createControllerMessage('Controller: Registry transition refused for review findings (' + String((enforceError && enforceError.code) || 'unknown') + '). The affected execution is stopped here. No model was invoked.', 'controller-registry-rejected'));
          return { kind: 'reject' };
        }
        binding.executionClass = decision.executionClass
        appendMessage(
          session,
          createControllerMessage(
            'Controller: independent review findings returned to the Deep Engineer for repair. Execution: ' + executionClassLabel(decision.executionClass) + '. The reviewer does not remain the parent.',
            'controller-repair',
          ),
        )
        return next()
      }

      if (binding.needsRouteCheck) {
        const decision = await routeTask(binding.workspace, binding.taskId, promptText, { preset: binding.preset, requestedEngine: binding.engine, taskInstanceId: binding.taskInstanceId || undefined })
        // R6.3.1: refused or unpinned-mismatched generations never complete
        // routing here. The check stays pending and retries loudly next turn;
        // legacy sessions behave exactly as before.
        let routeChecked = false
        try {
          await enforceRegistryTransition(binding, decision, { purpose: 'route-check' })
          routeChecked = true
        } catch (enforceError) {
          log({ event: 'registry-transition-refused', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, purpose: 'route-check', code: (enforceError && enforceError.code) || 'unknown' })
        }
        if (!routeChecked) {
          if (binding.registryRefused && registrySessionBinding.isRegistryBindingEnabled(process.env)) {
            appendMessage(session, createControllerMessage('Controller: Registry binding for this session is not verified (' + String(binding.registryRefused.code || 'refused') + '); execution stays parked until the staged configuration agrees with the bound generation.', 'controller-registry-parked'))
          }
          return { kind: 'reject' };
        } else if (isReviewClass(decision.executionClass)) {
          binding.executionClass = decision.executionClass
          appendMessage(
            session,
            createControllerMessage(
              'Controller: repeated identical failure reached the configured threshold; escalating to independent review. Execution: ' + executionClassLabel('reviewer'),
              'controller-escalation',
            ),
          )
          return executeReviewTurn(agent, binding, binding.description, { explicit: false })
        }
        if (routeChecked) {
          binding.executionClass = decision.executionClass
          binding.reviewRequired = Boolean(decision.reviewRequired)
          binding.needsRouteCheck = false
          persistBindings()
        }
      }

      // Engineering turns own the attempt lifecycle: one execution = exactly
      // one attempt. Reload/reconnect/restart never adds an attempt — the
      // ledger's open-attempt guard is authoritative and the durable turn
      // identity (startedByTurn) makes the same execution idempotent.
      const latest = latestAttemptOf(binding.workspace, binding.taskId)
      if (!latest || !attemptIsOpen(latest)) {
        const nextSequence = latest ? latest.sequence + 1 : 1
        // Phase 3.2.5: the step role for THIS turn (deterministic; Normal is
        // the default; Deep only through the structured escalation gate).
        let stepRole = null
        let stepRefused = false;
        var attemptStartFailed = false;
        // Phase M3: the Muse engine runs exactly ONE main agent with NO Dual
        // role semantics. The epistemic step router is a Dual-plane authority
        // (it selects engineer roles and step role targets) and never applies
        // to a muse session: stepRole stays null and the attempt runs on the
        // task-level execution class (muse_main) resolved by routing.
        // Strategy boundary: EMv2 Muse runs exactly ONE main agent with NO Dual
        // role semantics (stepRouting=false: the attempt runs on the
        // task-level execution class muse_main); EMv1 Dual uses the epistemic
        // step router (stepRouting=true). The strategy proposes; the
        // Controller validates and owns the attempt transition.
        const turnDecision = turnController.decide(binding.engine, { sessionId: session.id, taskId: binding.taskId, preset: binding.preset }, { type: 'engineering-turn' })
        if (turnDecision.kind !== 'runRoot') {
          log({ event: 'strategy-turn-refused', sessionId: session.id, taskId: binding.taskId, strategyId: turnDecision.strategyId, code: turnDecision.code || turnDecision.kind })
          return { kind: 'reject' }
        }
        try {
          const stepDecision = turnDecision.stepRouting ? await selectEngineeringEpistemicStep(binding, payload.turn, promptText) : null
          if (stepDecision) {
            stepRole = stepDecision.selectedRole
            // R6.3.1/R6.3.2: step targets validate against the generation pin
            // before reaching the attempt. A refused step rejects the turn (no
            // fallback execution); legacy sessions keep the degraded null-role shape.
            let stepTargetOk = true
            if (binding.registryPin && stepRole) {
              const stepTargetRole = engineeringProfiles.roleOfExecutionClass(stepRole) || null
              const stepTarget = stepDecision.roleTarget || (stepDecision.step && stepDecision.step.roleTarget) || null
              const stepChecked = registrySessionBinding.validateStepTarget(binding.registryPin, stepTargetRole, stepTarget)
              if (!stepChecked.ok) {
                log({ event: 'step-target-pin-mismatch', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, stepRole, code: stepChecked.code })
                stepTargetOk = false; stepRefused = true
              } else {
                const stepEntry = registrySessionBinding.mapEntryFor(binding.registryPin, stepTargetRole)
                const stepConnId = stepEntry && stepEntry.available === true && stepEntry.target ? stepEntry.target.connectionId : null
                const stepCurrent = loadTransitionConnection(stepConnId)
                const stepAz = registrySessionBinding.authorizationForTransition(stepCurrent ? { id: stepConnId, status: stepCurrent.status, provenance: stepCurrent.provenance, providerId: stepCurrent.providerId } : null)
                if (!stepAz.ok) {
                  log({ event: 'step-target-pin-mismatch', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, stepRole, code: stepAz.code })
                  stepTargetOk = false; stepRefused = true
                }
              }
            }
            if (!stepTargetOk) {
              stepRole = null
            } else {
            binding.currentEpistemicActionId = stepDecision.actionId || null
            binding.currentEngineeringStep = {
              role: stepRole,
              stepId: stepDecision.step && stepDecision.step.stepId ? String(stepDecision.step.stepId) : String(payload.turn ?? ''),
              roleTarget: stepDecision.roleTarget || (stepDecision.step && stepDecision.step.roleTarget) || null,
              selectedAction: stepDecision.selectedAction || null,
            }
            const candidates = stepDecision.retrieval && Array.isArray(stepDecision.retrieval.candidates) ? stepDecision.retrieval.candidates : []
            const paths = candidates.map((item) => item && item.file ? String(item.file) : '').filter(Boolean).slice(0, 8)
            const retrievalLine = stepDecision.selectedAction === 'retrieve'
              ? '\nRepository evidence preload: ' + (stepDecision.retrievalError
                  ? 'FAILED (' + stepDecision.retrievalError + '); structured retrieval remains available to Engineer Normal.'
                  : String(candidates.length) + ' candidate(s)' + (paths.length ? ' · ' + paths.join(', ') : '') + '.')
              : ''
            appendMessage(
              session,
              createControllerMessage(
                'Controller epistemic action: ' + String(stepDecision.selectedAction || 'reason').toUpperCase() + ' · ' + String(stepDecision.selectionReason || '') + '\nEngineering role: ' + executionClassLabel(stepRole) + '.' + retrievalLine,
                'controller-epistemic-action',
              ),
            )
            }
          }
        } catch (error) {
          log({ event: 'step-routing-failed', sessionId: session.id, taskId: binding.taskId, error: String(error) })
          if (binding.registryPin && /registry-step-target-mismatch|registry-role-unpinned|registry-role-unavailable/.test(String((error && error.message) || error))) {
            appendMessage(session, createControllerMessage('Controller: Registry step target refused for this session. The selected step does not match the bound generation. No attempt was started and no model was invoked.', 'controller-registry-rejected'));
            log({ event: 'registry-execution-refused', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, purpose: 'step-routing', code: 'registry-step-target-mismatch' });
            return { kind: 'reject' };
          }
        }
        if (stepRefused) {
          appendMessage(session, createControllerMessage('Controller: Registry step target refused for this session. The selected step does not match the bound generation. No attempt was started and no model was invoked.', 'controller-registry-rejected'));
          log({ event: 'registry-execution-refused', sessionId: session.id, taskId: binding.taskId, taskInstanceId: binding.taskInstanceId || null, purpose: 'step-target', code: 'registry-step-target-mismatch' });
          return { kind: 'reject' };
        }
        try {
          await beginAttempt(binding, payload.turn, stepRole)
          appendMessage(
            session,
            createControllerMessage(
              'Controller: attempt ' + nextSequence + ' started · task ' + binding.taskId + ' (execution ' + executionClassLabel(stepRole || binding.executionClass) + turnDecision.executionLabel + ').',
              'controller-attempt',
            ),
          )
        } catch (error) {
          attemptStartFailed = true;
          log({ event: 'begin-attempt-failed', sessionId: session.id, taskId: binding.taskId, error: String(error) })
          appendMessage(
            session,
            createControllerMessage(
              'Controller: attempt start rejected for task ' + binding.taskId + '\n' + String(error && error.message ? error.message : error),
              'controller-error',
            ),
          )
        }
      }

      // R7.0: a failed attempt start rejects registry generations instead of
      // falling through to next(). Legacy keeps the existing behavior.
      if (attemptStartFailed && registrySessionBinding.classifyRegistryState(binding).state !== 'legacy') {
        return { kind: 'reject' }; 
      }
      return next()
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      const agent = payload && payload.agent
      const session = agent && agent.session
      log({
        event: 'pre-step-error',
        sessionId: session && session.id ? session.id : null,
        preset: session ? agentPresetOf(session) : null,
        error: boundedControllerDiagnostic(message),
        ...(error && error.cliFailure ? { cliFailure: error.cliFailure } : {}),
      })
      if (error && error.code === 'bindings-unverifiable') log({ event: 'registry-execution-refused', sessionId: session && session.id, code: error.code, purpose: 'binding-load' })
      if (error && error.code === 'nexus-controller-unavailable') {
        // Fail closed: no host Controller, no engineering step. The bridge
        // stays mounted precisely so this refusal cannot be bypassed.
        if (session) {
          appendMessage(
            session,
            createControllerMessage(
              'Controller blocked execution: the trusted Nexus Controller service is not available (' + String(error.reason || 'unavailable') + ').\nNo model or tool execution was allowed and no task state was changed. Restart Nexus; if this persists, reinstall the agent planes.',
              'controller-unavailable',
            ),
          )
        }
        return { kind: 'reject' }
      }
      if (error && error.code === 'engine-binding-violation') {
        if (session) {
          appendMessage(
            session,
            createControllerMessage(
              'Controller blocked execution: ' + message + '\nThe persisted session/task engine identity did not match the requested engine. Start a new explicitly selected session to use another engine. No model call was made.',
              'engine-binding-violation',
            ),
          )
        }
        return { kind: 'reject' }
      }
      if (error && (error.code === 'session-workspace-mismatch' || error.code === 'repository-identity-mismatch' || error.code === 'repository-identity-missing' || error.code === 'session-workspace-identity-unavailable')) {
        if (session) {
          appendMessage(
            session,
            createControllerMessage(
              'Controller blocked execution: the session workspace identity could not be proven.\n' + message + '\nNo model or tool execution was allowed. Reopen the registered checkout or create a new conversation from the intended workspace.',
              'controller-workspace-error',
            ),
          )
        }
        return { kind: 'reject' }
      }
      if (explicitReview) {
        // FAIL CLOSED: an explicit /codex-review must never degrade into a
        // DeepSeek review while appearing to the user as Codex. Surface the
        // controller failure visibly and end the turn without any model call.
        if (session) {
          appendMessage(
            session,
            createControllerMessage(
              'Independent review unavailable: controller bridge failed.\n' + message + '\nNo files were modified; no model call was made; completion authority remains with the controller.',
              'controller-error',
            ),
          )
        }
        return { kind: 'reject' }
      }
      // A Muse request without controller state must stop here. Continuing to
      // agent/request only replaces the useful controller failure with the
      // secondary Muse-Isolation error `missing-session-binding`.
      let routingFailureSuffix = ''
      if (session) {
        try {
          const failureDecision = controllerCore('routing failure').decide(engineForPreset(agentPresetOf(session)), { sessionId: session.id, preset: agentPresetOf(session) }, { type: 'routing-failure' })
          routingFailureSuffix = typeof failureDecision.noticeSuffix === 'string' ? failureDecision.noticeSuffix : ''
        } catch { /* the notice below still fails closed */ }
      }
      if (session && promptText) {
        appendMessage(
          session,
          createControllerMessage(
              'Controller routing failed for this session.\n' + boundedControllerDiagnostic(message) +
              '\nNo authoritative execution target was produced. Inference was not started.' +
              routingFailureSuffix,
            'controller-error',
          ),
        )
      }
      return { kind: 'reject' }
    }
  }

  ctx.on('agent/disposed', (agent) => {
    const session = agent && agent.session
    if (session) {
      const resolved = controllerAccess.get()
      if (resolved.core) resolved.core.forgetSession(session.id)
    }
    if (session && bindings[session.id]) {
      delete bindings[session.id]
      persistBindings(false, session.id)
    }
  })
}

/**
 * Supported host API. Dispatches to the mounted production controller through
 * Cordis' scoped extension mechanism; never creates an agent or submits a turn.
 */
async function prepareSession(ctx, request) {
  if (!ctx || typeof ctx.waterfall !== 'function') {
    const error = new Error('A Nexus host context is required for session preparation.')
    error.code = 'session-prepare-unavailable'
    throw error
  }
  return ctx.waterfall('nexus/session-prepare', request, () => {
    const error = new Error('The production Nexus controller is not mounted in this host context.')
    error.code = 'session-prepare-unavailable'
    throw error
  })
}

module.exports = { name: 'aih-controller', inject: ['shellEnv'], apply }
module.exports.prepareSession = prepareSession
module.exports.isReviewCommand = isReviewCommand
module.exports.reviewQuestionOf = reviewQuestionOf
module.exports.isVisualReviewCommand = isVisualReviewCommand
module.exports.visualReviewRequestOf = visualReviewRequestOf
module.exports.classifyEpistemicPrompt = classifyEpistemicPrompt
module.exports.engineeringUsageOfEvent = engineeringUsageOfEvent
module.exports.textOf = textOf
module.exports.isUserPrompt = isUserPrompt
module.exports.userPromptMessages = userPromptMessages
module.exports.executionClassLabel = executionClassLabel
module.exports.canonicalExecutionClass = canonicalExecutionClass
module.exports.isReviewClass = isReviewClass
module.exports.contextCompactionForTest = contextCompaction
module.exports.isWorkerAgent = isWorkerAgent
module.exports.createControllerMessage = createControllerMessage
module.exports.parseCliJson = parseCliJson
module.exports.normalizeWorkspaceIdentity = normalizeWorkspaceIdentity
module.exports.createSingleFlight = createSingleFlight
module.exports.classifyBindingWorkspace = classifyBindingWorkspace
module.exports.classifyBindingRepositoryIdentity = classifyBindingRepositoryIdentity
module.exports.classifyBindingIdentity = classifyBindingIdentity
module.exports.engineForPreset = engineForPreset
module.exports.assertEngineBinding = assertEngineBinding
module.exports.createBindingGuard = createBindingGuard
module.exports.structuredCliStdout = structuredCliStdout
module.exports.verificationCliStdout = verificationCliStdout
module.exports.controllerCliFailure = controllerCliFailure
module.exports.redactControllerDiagnostic = redactControllerDiagnostic
module.exports.referencedFilesOf = referencedFilesOf
module.exports.hasInlineCode = hasInlineCode
module.exports.resolveReviewFiles = resolveReviewFiles
module.exports.classifyReviewContext = classifyReviewContext
module.exports.reviewBudgetPolicy = reviewBudgetPolicy
module.exports.reviewResultText = reviewResultText

# ADR — Controller-owned Nexus ↔ Sentry lifecycle (who drives it, where state lives)

Status: accepted for implementation on `work/nova-ui-visibility` (successor of `9ca374c1`). Production stays NO-GO; nothing is pushed or merged.

## Audit result (verified in source)

| Question | Finding |
|---|---|
| Who can drive the workflow today? | Nobody inside the product. Every step exists as a trusted library call: Nova steps behind the Task API (`novaSubmit/novaRun/novaVerify/novaComplete`), the feature verifier + ledger (`createSentryShadow`: `verifyTask`, `completeFeature`, `createOwner`, `verifyFinal`, `acceptFeature`, `recover`), the bounded repair controller (`createRepairController().settle`), and the operator operations at the verifier API (`acknowledge`, `resolveEscalation`, `rejectFeature`, `clearHold`). The P2.5 runner and the P2 tests call them in sequence from OUTSIDE the host; `tests/lib/OperatorGate.cjs` is a qualification-only file gate. **A test runner is not an orchestration authority and is not reused.** |
| Where is lifecycle state? | Already durable and authoritative: the Nova task journals (N01) and the feature ledger. `verifier.featureStatus()` is a complete state machine (`tasks-in-progress → implementation-completed → final-qa-pending → final-qa-passed → accepted`, with `needs-repair`, `held`, `rejected`) and `acceptanceBlockers()` lists exactly what still blocks acceptance. |
| Adaptive policy | `sentry-policy.cjs` / `verifier.plan`: profile per position (deterministic-only, full-fast, targeted-fast, full-full). The stepper never chooses a profile; it only calls `verifyTask`, which applies the policy. |
| Host admission | Nova exists only when trusted host code passes `options.nova.enabled === true`; the shipped host never does. Task API operations refuse when absent. Unchanged. |
| Recovery | Held effects are classified by the existing hold bridge; `verifier.recover(featureId)` reconciles Sentry effects; the ledger enforces limits itself; repair cycles abandoned by a restart are counted, never replayed. Unchanged and reused. |
| Existing UI entry | The DSH mode picker (`ui/nexus-mode-selector`) lists agent presets for chat sessions; Nova is not a chat preset, so it is added as ONE entry that opens the Nova page. The Tauri desktop has no client for the JS Controller (separate bridge requirement, not built). |

## Decision

1. **One new Controller-side component, `config/nexus/nova-lifecycle.cjs`: a stateless stepper, not a second orchestrator.** `advance(featureId)` reads the authoritative state (`featureStatus`, task journals) and performs exactly the next existing trusted call; it stores no lifecycle state of its own. Single-flight per feature in memory; the ledger lease and operation keys remain the cross-process guards.
2. **A tiny durable intake record per lifecycle** (`<data>/nexus/nova/lifecycle/<ft_…>/`): the identity (idempotency key hash → deterministic `featureId`), the workspace and the prompt (needed to resume), and a **hash-chained log of the stepper's own observations and operator receipts** (refused submit, waiting for operator, resumed after restart, decision receipts). It records no verdict and decides nothing; it exists so a restart can resume and so the timeline can show Controller decisions that no other record holds. Same discipline as the journal and ledger (append, fsync, chain, damaged = refused).
3. **Idempotent start.** `featureId = ft_<sha256(principal|idempotencyKey)>`; the first task is submitted with a key derived from it; every later step uses the existing operation keys. A page reload, a repeated click or a restart never creates a second execution.
4. **Never inside a request.** `start` writes the intake record, answers, and the stepper runs in the background. At host start `recoverAll()` resumes every non-terminal lifecycle through `verifier.recover` and the same stepper. No cancellation or resume is invented: a task that ended `interrupted` is reported failed, a held effect waits for the existing hold resolution.
5. **Operator decisions are Task API commands bound to a gate.** The gate is derived from the ledger (`gateId` = hash of feature, final attempt, blocking finding keys, open escalations and the ledger revision), expires (default 24 h from the ledger record that created it) and goes stale when anything changes. A decision names the gate, the exact finding keys, a decision from the closed list (`acknowledge`, `keep-open`, `resolve-escalation`, `reject-feature`), a verdict label and a justification; the actor is derived from the authenticated principal, never from the request. Every accepted decision calls the verifier's existing operator operation (which records `finding_acknowledged` etc.) and is receipted in the lifecycle log with its idempotency key. Nothing is acknowledged automatically and no rule suppresses findings by pattern.
6. **Acceptance stays the verifier's.** After a decision the stepper only re-evaluates; `acceptFeature` still enforces `acceptanceBlockers()`. The UI cannot force acceptance: there is no operation that accepts.
7. **Sentry-agnostic Task API.** The Task API gains neutral operations (`novaLifecycleStart`, `novaLifecycleStatus`, `novaFindings`, `novaGate`, `novaDecide`) that delegate to `core.lifecycle`, which a trusted host composition supplies (`options.nova.lifecycle`); `task-api.cjs` still never names Sentry (existing guard test).

## Consequences / limits

- Lifecycle correctness depends on the existing stores; the stepper adds no new failure authority. A bug in it can stall a lifecycle (it reports `blocked`), not accept one.
- Per-tool/file telemetry remains bounded by what the runtimes expose (see the integration report).
- The shipped host still has Nova disabled; the development activation is the composition in `ui/nexus-controller/tools/nova-dashboard-dev.cjs` and the test fixtures.

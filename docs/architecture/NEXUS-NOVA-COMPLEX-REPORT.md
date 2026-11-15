# Nexus Nova Complex — orchestrator + one worker (roadmap P5, first package)

Branch `work/nova-complex` (worktree `Nexus-nova-complex`, from `fe7f5dc5` on `work/nova-simple`). Local commit only; nothing pushed, merged or enabled.
Scope of this package: **Nova Complex only**. Nova Parallel, automatic strategy selection, the unified frontend, Sentry (S01) and canaries (S03) are **not started**, as directed.

## 1. What was asked, and what this package is

Order directed by the owner: Complex → Parallel → automatic strategy selection → single public "Nexus Nova" mode → Sentry as the **final** independent verification stage of the common final-candidate pipeline → canaries. N03 deterministic verification and the existing independent review stay active throughout. This package delivers, as one reviewable change:

1. the **smallest safe development baseline** (§2: dependency check, §3: what was reused unchanged);
2. a **provider-neutral model/role registry** with eligibility separate from selection (§4);
3. **Nova Complex**: one orchestrator, one primary worker, N02-admitted calls only, separate identities and budget scopes (§5–§7);
4. deterministic, real-DSH-host and live OpenCode Go validation (§9–§11).

## 2. Roadmap dependency check (the actual `Depends on` lines, not the assumption)

The reordering was checked against the roadmap text. Package IDs are preserved; the approved edits are recorded in the roadmap section *"Approved dependency changes for the unified Nexus Nova delivery (2026-11-15)"* (nothing renumbered, original package texts untouched).

| Finding | Handling |
|---|---|
| P5 originally "Depends on X0 and P4" and P4 includes S01 (Sentry) and S03. Reordering puts Sentry last. | P5 now depends on P3 + P4/**S02** only. Sentry/S03 are not prerequisites of any strategy; X04's Sentry clause becomes the common final-candidate pipeline step. |
| **X0 was never run** (`tests/diagnostics/NovaActivationProbe.mjs` does not exist), so the DSH child-activation path is unproven. | Complex does **not** use DSH child activation. The worker is a Controller-owned session through the same session ports and Simple adapter already proven in S02. This *avoids* X0's concern; it does not satisfy it. DSH-native child agents would still need X0. |
| P6 needs per-platform worktree isolation (P02). | Unchanged; Parallel is not started. |
| Strategy selection and the unified frontend have no package in the roadmap. | Recorded as new packages after P6; not started. |

## 3. What was reused unchanged (and what was not touched)

Reused as-is: N01 journal/effects/evidence, N02 admission/budgets/permits, N03 snapshot/checks/independent review, N04 Controller lifecycle and the journal-enforced `completion-policy`, the shared Task API (strict inputs, `nova:operate`), the Nova Simple adapter (bound session, per-request admission, default-deny tool boundary, OS-confined Seatbelt shell), the EMv2 Muse session path, the Adaptive Reasoning Governor fix. The shipped host still never enables Nova (`nova` is absent unless trusted composition passes `enabled: true`). No gate was weakened.

Changed outside Complex itself (all small, all tested):
- `config/nexus/budget.cjs` — **latent N02 defect fixed**: for a model with no known context limit (`maxTotalTokens` null) the ledger re-normalised *trusted provider usage* against a limit of 0, so every such call was recorded as "unknown usage" and charged its full reservation. `admission.settle` already treated null as "no bound"; the derivation now does too. Direction of the old bug was conservative (over-charge), never under-charge; it only mattered once models with unknown limits (every non-Muse OpenCode Go model) were registered.
- `config/nexus/nova-foundation.cjs` — Complex executor kind and gate, orchestrator agent/budget scope, readiness gate in `verify`, cancel without a session id, projection fields (`strategy`, `agents`, `orchestration`).
- `config/nexus/task-api.cjs` — `novaSubmit` budget accepts `orchestratorRequests` / `orchestratorTokens` (strict, non-negative integers; still no strategy/model/role field).
- `tests/lib/FakeDshAgent.cjs` — `runTurn` takes a turn number (multi-turn sessions).

## 4. Provider-neutral model and role registry

`config/nexus/nova-models.json` (data) + `config/nexus/model-roles.cjs` (loader/validator).

- **Roles:** classifier, orchestrator, primaryWorker, secondaryWorker, reviewer. Strategies: simple, complex, parallel (required roles differ per strategy).
- **Eligibility is separate from selection.** A model's `roles` (what it *may* serve) and a provider's `authorizedRoles/authorizedStrategies` and the strategy's `activeProviders` pool define eligibility; `roleRouting` selects what each role *uses*. Changing the orchestrator from `glm-5.3` to `kimi-k3` is a one-line configuration change (tested, §9).
- **Structured output is a verified per-model capability (`json-object`).** The probe (`--json`) confirmed every registered model returns a parseable object in `json_object` mode on the Responses route; the Complex driver asks for it only when the registry says the routed model has it (an optional `responseFormat` hint forwarded by the N02 model-call adapter; N02's capability vocabulary gained `json-object`). The strict schema parse still decides. See §10 for why this exists. A route is refused unless the model is registered, **verified** available, eligible for the role, its provider is authorized for the role and strategy and is in the active pool, worker routes have verified tool-calling, and — when the provider's own model list is supplied — the provider lists it.
- **N02 stays the enforcement point.** The catalog handed to N02 contains only verified models, with registry roles mapped to the admission roles N02 records (`primaryWorker`/`secondaryWorker` → `engineer`). Even a misrouted role (a model outside the catalog) is refused by admission before any provider contact (tested).
- **Provider expansion is configuration:** a new provider needs registration, role/strategy authorization and pool membership; none is added. **OpenCode Go is the only active provider** for simple, complex and parallel; billing `subscription`, no pay-as-you-go path exists in the registry.
- **No invented models.** Registry content comes from the live OpenCode Go connection (`GET /zen/go/v1/models` lists 30 ids) plus one ≤256-token `/responses` probe per candidate (`tests/live/NexusNovaModelProbe.cjs`, evidence `evidence/complex/model-probe.json`): `muse-spark-1.3-contributor`, `glm-5.3`, `glm-5.3-flash`, `kimi-k3`, `qwen3.8-max` verified; `deepseek-v4-pro` returned HTTP 400 on the Responses route and is registered **unavailable** (cannot be routed). Context/output limits are recorded only where known (Muse); the others are `null` (unknown), never guessed.
- Default routes: classifier `glm-5.3-flash`, orchestrator `glm-5.3`, primary/secondary worker `muse-spark-1.3-contributor`, reviewer `kimi-k3`. The reviewer is a different **model** from the worker and the orchestrator (same provider; model-family independence from the worker is not claimed beyond that).

## 5. Nova Complex architecture

```
submit ──► N01 task + attempt ── controller root budget
                                  ├─ orchestrator scope  (N02 role orchestrator)
                                  ├─ worker scope        (N02 role engineer)
                                  └─ reviewer scope      (N02 role reviewer)
run:  PLAN (1 orchestrator call) ─► plan persisted as trusted observation ─► agent-session intent (durable)
      ─► worker = EMv2 Muse session (Simple adapter binds it; every request admitted per request)
      ─► worker turn ENDS ─► ASSESS (1 orchestrator call) ─► ready | continue(guidance → same session) | abort
      ─► at most maxRounds (default 2) assessments; a limit-forced "continue" is recorded as round-limit
verify (gated on a trusted `ready`/`round-limit` decision of the current attempt) ─► N03 capture ─► deterministic checks ─► independent review ─► verdict
complete ─► N04 completion policy (journal reducer)
```

Properties, each backed by a test (§9):
- **One authoritative task.** Everything is one N01 task/attempt; the orchestrator is not a second task owner. Strategy comes from trusted composition (`executorKind: 'nova-complex'`), never from a request field (`strategy`, `model`, `provider`, `role`, `mode`, `orchestrator`, `executorKind` are all refused as `USAGE`).
- **Separate agent identities, scopes and routes.** `orchestrator-1`, `engineer-1`, `reviewer-1`; child budgets are carved from the controller root, the root equals their sum and is bounded by the Controller limit; each scope is charged only for its own calls from provider-reported usage.
- **The orchestrator is event-driven, not a running model.** It is called once to plan (before the worker exists) and once per worker-turn end (never while the worker executes — asserted against both the emulated and the **real** DSH event order). Calls are bounded by `1 + maxRounds`, by its own N02 scope and by an explicit output cap (default **8192** tokens: live, a reasoning model spent a whole 4096 budget on reasoning and returned no text). Its input is Controller-built and bounded: a capped workspace listing (no dependency trees), the README excerpt, and an assessment digest of two separated kinds of fact — **controller-observed** (changed files, short excerpts read by the Controller, and the shell commands the worker ran with their recorded outcome from the N01 journal) and, only if the host composition supplies it, **worker-reported** detail (tool names, command previews, last message) that is clipped, labelled "the worker's own claims; unverified", and placed after the reliable facts.
- **The orchestrator has no authority over evidence.** It has no tools, no workspace write path and no journal write path; its reply is parsed against a strict schema (extra fields such as a claimed `verdict`, `completed` or `evidence` are dropped and never stored). Plan and decisions are recorded by the Controller as trusted **observations**; an untrusted claim of the same kind, or a decision of another attempt, satisfies nothing. The orchestration module contains no verdict, attestation, claim, check, review or completion call (source-scanned by a test).
- **A "ready" only lets verification start.** `novaVerify` refuses `ORCHESTRATOR_NOT_READY` without a trusted ready decision; after that N03 and N04 decide everything. A ready decision cannot turn an unchanged workspace into a candidate (`NO_WORKSPACE_CHANGE`), cannot pass a defective candidate (the unit check fails it; the independent reviewer fails a subtle defect only it can see), and the round limit starts verification but never implies a pass.
- **The worker cannot approve itself.** It is the unchanged Simple worker: default-deny tool boundary, confined shell on macOS only, no journal/evidence/permit access. Under Complex the real-host test shows a write outside the workspace, the shell (when not enabled) and a web fetch denied by the Nova boundary.

## 6. Fail-closed behaviour of the orchestrator

| Orchestrator output | Result |
|---|---|
| prose / array / two JSON objects / truncated / off-schema plan | `ORCHESTRATOR_INVALID` (typed reason), **no plan recorded, no worker started**, call stays charged, task not held, a later `run` is a new admitted call |
| unknown decision (`complete`, `pass`), `continue` without guidance, prose assessment | `ORCHESTRATOR_INVALID`, `workerFinished: true`, nothing marked ready, verification refused, worker never restarted |
| `abort` | `ORCHESTRATOR_ABORTED`; execution settled failed; not verifiable |
| definite provider error (HTTP 503) | `ORCHESTRATOR_UNAVAILABLE`; not held; no retry inside the run |
| ambiguous failure (socket dropped after send) | N02 permit settles **uncertain** → task **held**, charge kept, never retried |
| admission refusal (scope exhausted / unknown model / host not owner) | `ORCHESTRATOR_REFUSED`, `providerContacted: false` |

## 7. Recovery, interruption, cancellation

- **Durability order:** plan evidence → `agent-session` intent → session → per-turn assessments (each decision durable before the next turn) → session outcome settled once. An intent without an outcome is held by N01 recovery (never re-run).
- **Crash matrix** (deterministic, one test per fault point): after the plan call (permit settled, plan not persisted) and after the plan record → the task is still runnable; a persisted plan is **reused** (no second plan call), an unpersisted one is bought again (disclosed, both charged). After the intent, after bind, after the first turn, after an assessment and before settlement → **held** on restart, charges kept, no provider re-contacted, no worker restarted, nothing verifiable or completable. A superseded host admits nothing.
- **Cancellation** honours three phases: during planning (worker never starts; task stays runnable with its plan), during the worker (confirmed stop → `SESSION_FAILED`/`confirmed-stopped`, unknown outcome → held; no assessment is bought after a stop), during an assessment (no further worker turn is dispatched; never counts as ready). A stop with nothing in flight is refused (`NOT_CANCELLABLE`), never faked.
- **Known gap (unchanged, pre-existing):** a held task cannot be resolved or cancelled from the Task API in this version.

## 8. Cost model

The orchestrator is not a continuously running agent; its cost is `1 plan + (rounds) assessments`, each one N02-admitted request with its own scope, reserved before contact and settled from provider-reported usage (per-scope ledgers: `unknownTokenCalls: 0` everywhere in the live campaign). Measured, from the final live campaign (subscription; the provider reports no price, so cost is tokens, not money):

| Task | Orchestrator tokens (calls) | Worker tokens (requests) | Reviewer tokens | Orchestrator share | Wall clock |
|---|---|---|---|---|---|
| A bug fix | 2,780 (2) | 11,155 (6) | 622 | 19 % | 36 s |
| B multi-step | 6,124 (2) | 12,923 (8) | 1,076 | 30 % | 91 s |
| C edge-case-heavy | 9,743 (2) | 11,463 (5) | 1,008 | 44 % | 101 s |
| D budget-bounded failure | 3,162 (1) | 9,149 (2) | 0 | 26 % | 29 s |

Honest reading: on tasks this small the orchestrator adds a **third of the tokens and roughly 20–40 s** (a reasoning model's plan call is the expensive one: 1.4k–6.8k tokens) and the worker alone would very likely have finished them. **Complex's value over Simple is not demonstrated by these tasks**; they validate the mechanism, not the benefit. A head-to-head Simple-vs-Complex comparison on larger tasks is the evidence that strategy selection will need, and it was not run.

## 9. Test evidence

| Suite | Result | What it proves |
|---|---|---|
| `tests/NexusNovaModelRoles.Tests.cjs` | 7 groups | registry validity per strategy, eligibility ≠ selection, N02 catalog and per-call role enforcement, provider-list validation, provider expansion by configuration only, `json-object` capability, malformed registries |
| `tests/NexusNovaComplex.Tests.cjs` | 14 groups | strict schemas and bounded prompts; full lifecycle; continue/round-limit; every fail-closed orchestrator case; cost discipline; forged evidence / untrusted claims / non-selectable strategy; verification independence (a defect only the reviewer sees); budget carving; **crash recovery at all 7 Complex fault points**; cancellation in all 3 phases; composition gates; provider-neutral routing + N02 refusal of a misrouted model; structured-output gating; bounded orchestrator input |
| `tests/NexusNovaComplex.RealHost.Tests.mjs` | 5 groups | on a **real pinned DSH 0.2.2 host** (scripted models): real multi-turn worker session, per-request N02 admission across turns, orchestrator only after a turn ended, default-deny tools still enforced, invalid plan starts no session, "ready" cannot create a candidate |
| mutation checks | 3/3 caught | removing the readiness gate, accepting a `complete` decision, removing the stop-before-next-turn guard each fail the suite |

All three suites are production-lane rows. Existing suites re-run green after the shared-code changes: N01 journal (25), N02 admission (20), N03 verification (24), N04 controller (18), Nova Simple (13), legacy isolation (5), request-boundary effort (5).

## 10. Live OpenCode Go validation (real inference, existing subscription)

Harness: `tests/live/NexusNovaComplex.Live.mjs` (not in the lane). Real DSH host, real Muse worker session with the OS-confined shell, real orchestrator (`glm-5.3`) and independent reviewer (`kimi-k3`) from the registry, disposable git repositories, acceptance tests the worker and orchestrator never see. Credential: read from the gitignored `.env` into the process environment only; never printed, logged or written; the evidence is scanned for it by the harness and again by hand (0 occurrences in the worktree and in every run output). Only `opencode.ai/zen/go/v1` was contacted; no pay-as-you-go endpoint, no other provider.

Three campaigns, all kept in `docs/architecture/evidence/complex/` because the first two found real defects:

1. **`live-run1-…-FAILED-CLOSED.json` — plain-text orchestrator.** Both tasks stopped with `ORCHESTRATOR_INVALID` before any worker started. Diagnosis (bounded one-call probes, raw replies not retained): across the 6 plain-text plan calls made (2 in this run + 4 diagnostic), **1 parsed**; 4 were *complete, untruncated* but malformed JSON (where the structure was inspected: a stray trailing `}` in one, a stray `]` in another), and 1 returned **no text at all** because reasoning consumed the entire 4096-token cap. The fail-closed path did exactly its job (no plan recorded, no worker, task not held, call charged). **Fix:** `json_object` structured output for models the registry has verified for it and an 8192 default output cap; afterwards **16 of 16** orchestrator replies parsed (3 diagnostic + 13 in the two later live campaigns). This is a property of the model, not of the parser: the parser was deliberately **not** loosened.
2. **`live-run2-…-without-shell-facts.json`.** Both tasks completed (independent reviewer pass, hidden acceptance pass) but both ended on a forced `round-limit`: the orchestrator answered `continue` twice because "the progress report contains no evidence the worker ran the test suite" — the worker had run it; the digest only showed changed files. Cost: an extra worker turn and assessment per task. **Fix:** the digest now carries the Controller-observed shell commands and their recorded outcome, plus optional clearly-labelled worker-reported detail.
3. **`live-campaign.json` — final.** A, B and C each: one plan, one worker turn (6 / 8 / 5 worker requests, shell tests actually run by the worker), one assessment (`ready`), N03 `passed` with `independent-pass`, N04 `complete`, harness acceptance **passes** (4 / 2 / 8 hidden test cases). D (worker budget of 2 requests): plan, two worker requests, `SESSION_FAILED`, **no assessment bought, no completion**, admission left open: 0. Orchestrator calls happened only after a worker turn had ended for every task (`orchestratorOnlyAfterTurnEnd: true`), every call went through N02 (each permit `settled`), and `unknownTokenCalls` is 0 for all three agents.

Not validated live (stated plainly): a model returning an invalid reply *after* structured output, an orchestrator `abort`, a stop during a live worker turn, crash recovery against real inference (covered deterministically and on the real DSH host with scripted models only), tasks large enough to need more than one worker turn.

## 11. Regression results

Final production lane on the final code: **PASS — 145 of 145 suites, 3,653 assertions, 0 failed, 21 min** (macOS, fresh disposable root from the local DSH 0.2.2 test install; includes the three new Complex rows and every Nova Simple, Governor, Shell and Sandbox real-host suite) (evidence `evidence/complex/lane.json`). The earlier lane run on the first version of this package (before the structured-output, digest and capability changes) was also green: 145/145 suites, 3,651 assertions, 20 min; it is superseded, not relied on.

## 12. Defects found and fixed in existing code

| Defect | Where found | Fix |
|---|---|---|
| N02 budget ledger treated provider-reported usage as "unknown" (charged the full reservation) for any model with no known context limit | first deterministic Complex run (orchestrator ledger showed `reportedTokens: 0`) | `budget.cjs`: `null` limit means no bound, as at settlement time (regression covered by the Complex lifecycle test) |
| Registry roles (`primaryWorker`) did not match the roles N02 admits worker calls under (`engineer`) | first deterministic Complex run (worker refused `role-not-permitted-for-model`) | catalog maps registry roles to admission roles |
| A stop requested during planning was refused (`NOT_CANCELLABLE`), and a stop during an assessment could still dispatch another worker turn | design review while writing the cancellation tests | live entry for the whole run; stop honoured in all three phases |
| N02 capability vocabulary was closed | adding `json-object` | one new entry; `capability-unknown` for anything else still tested |

## 13. Known limitations and blockers

1. **Complex's benefit over Simple is unproven** (§8). It is a mechanism today.
2. **An invalid orchestrator assessment after the worker finished leaves the task unverifiable.** The worker is never restarted (safe), and there is no "re-assess only" path or held-task resolution in this version. With structured output this did not occur in the live campaign, but it is a reachable dead end; an operator must submit a new task.
3. **The orchestrator's own reasoning is opaque and paid for**: 1.4k–6.8k tokens per plan on `glm-5.3`; latency 15–30 s per plan call.
4. **Reviewer independence is model-level, not family-level**: reviewer `kimi-k3` differs from worker (`muse-spark`) and orchestrator (`glm-5.3`), all via the same provider. Independence is not claimed beyond that.
5. **Platform:** the worker's shell is macOS-only (Seatbelt); Linux/Windows fail closed. No Linux/Windows Complex run exists.
6. **Provider limits unknown** for non-Muse models (context/output limits recorded as `null`, never guessed); pricing unreliable → cost is tokens only.
7. **Still open from earlier packages and gating any public Nova execution:** production enablement composition/attestation, held-task resolution and orphan cleanup, ordinary Muse/Dual read exposure, installed-engine sandbox inspection. The shipped host still never enables Nova.
8. **Not started, by instruction:** Nova Parallel, automatic strategy selection, the unified "Nexus Nova" frontend, Sentry (S01), canaries (S03). Sentry protocol/isolation/risk-policy approval is still outstanding.
9. The orchestrator's `progressDigest` worker-reported detail is wired only in the test development host; the shipped composition has no such port yet (the orchestrator then sees Controller-observed facts only, which the live campaign showed is sufficient).

## 14. Rollback

Nothing is wired into a shipped path. To remove Complex: delete `config/nexus/nova-complex.cjs`, `model-roles.cjs`, `nova-models.json`, the three test files and lane rows, and revert the Foundation/Task API additions; the `budget.cjs` fix and the N02 `json-object` vocabulary entry are independent and safe to keep. The branch is local and unpushed.

## 15. Requirements carried forward

- **Nova Parallel (next, not started):** needs P02 worktree isolation per worker; the registry already has the `secondaryWorker` role and a `parallel` strategy pool; Parallel must reuse this package's invariants unchanged (one N01 task, per-agent scopes carved from the root, orchestrator events not polling, no worker evidence authority) and add a **merge/integration stage that produces one final candidate** that N03 then verifies.
- **Strategy selection:** should be informed by a Simple-vs-Complex comparison on larger tasks (§8) and must charge its own classifier calls to N02.
- **Sentry (S01):** bind findings to the single final integrated candidate; it plugs into `verify` after N03's deterministic checks and review, uniformly for all strategies. Nothing in Complex assumes or blocks it.

## 16. Verdict

- **Development/review GO** for Nova Complex on macOS: implemented, deterministic + real-host + live evidence, regressions green, no gate weakened, nothing pushed or enabled.
- **NO-GO for any user-facing or production execution**: unchanged blockers (§13.7), unproven benefit (§13.1), the unverifiable dead end (§13.2).
- **Stopped for review as instructed.** Parallel was not started.

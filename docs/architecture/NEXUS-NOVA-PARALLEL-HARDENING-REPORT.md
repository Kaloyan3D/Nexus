# Nexus Nova Parallel — reliability hardening (addendum to the Parallel package, roadmap P6)

Branch `work/nova-parallel`, on top of the Parallel commit `e0870662`. Local commit, **not pushed, not merged, not enabled**.
Scope: the four items the review asked for before Adaptive Strategy Selection. Strategy selection, Sentry, a frontend, new providers and production enablement are **not touched** and not started.
The original Parallel report (`NEXUS-NOVA-PARALLEL-REPORT.md`) is unchanged apart from a one-line pointer to this addendum, including its record of the first lane's `ContextCompactionF2Prod` INCOMPLETE; §4 below keeps that failure and reports the new lane next to it.

| # | Item | Result |
|---|---|---|
| 1 | Held-task resolution (Simple, Complex, Parallel) | **Implemented and verified**: inspect → confirm / assert → release, or abandon; real DSH host, SIGKILL scenario resolved end to end |
| 2 | N03 reviewer reliability | **Root-caused and fixed by configuration only**; measured on real OpenCode Go, small and large integrated candidates |
| 3 | Unexpected `blocked` worker turns | **Cause not established.** Fully characterised what it cannot be, one deterministic reproduction attempt (not reproduced, idle and 3× CPU oversubscribed), diagnostics now collected for every worker session |
| 4 | Final regression gate | **complete production lane PASS** on the final sources: 152/152 suites, 3,702 assertions, 0 failed, 0 incomplete (the original timeout is kept in the record, §4) |

---

## 1. Held-task resolution

### 1.1 The problem

N01 puts a task into `held` when an effect's outcome is uncertain (a worker session that never reported, a model request whose answer was not recorded, a command whose effects cannot be seen, a publish that may have half-happened). Before this work `held` could only be left through `cancelling`, and nothing could tell the operator *what* was uncertain. The review asked for the minimum authenticated, Controller-owned mechanism, not a workflow UI.

### 1.2 Surface (deliberately small)

| Operation | Capability | What it does |
|---|---|---|
| `novaInspectHold { taskId }` | `nova:resolve` | read only: the exact held operations, the Controller's classification of each (with the observation it is based on), live sessions in this host, child-worker states (Parallel), the durable operation history, hold/release provenance, release blockers |
| `novaResolveHold { taskId, expectedRevision, decisions[{opId, decision}], release?, reason }` | `nova:resolve` | records a decision for each named operation; with `release: true` also releases the task if (and only if) every guard agrees |
| `novaAbandon { taskId, expectedRevision, reason }` | `nova:resolve` | closes a held task as `interrupted` with provenance |

`nova:resolve` is granted only to the host-authenticated **local owner** (`OWNER_CAPABILITIES`); a plugin may not even inspect, read-only owners, absent, forged and capability-less principals are refused (test group 5). The **operator identity is derived from the authenticated principal** by the host, never accepted from the client; every record carries `operatorId`, `principalId`, `via`, and a mandatory reason (trimmed; empty is refused at both the API and the module). Input is strictly validated (`strictFields`, ≤ 64 decisions, enum decisions). There is no UI: the minimum is the three IPC operations and the Foundation methods behind them.

### 1.3 What the Controller can know (classification)

Classification comes only from the Controller's **own observations**, never from an agent claim:

| Held operation | Outcome | Basis | Decision allowed |
|---|---|---|---|
| `agent-session`, still bound in this host | unknown → the Controller **stops** the session and observes how it ends | `controller-stopped-session` | `confirm` (only after an *observed* stop) |
| `agent-session`, durable session record says the turn ended | confirmed completed / confirmed failed | `session-record` | `confirm` |
| `agent-session`, no session record at all | confirmed failed (nothing ran) | `session-record` | `confirm` |
| `agent-session`, issued by a **previous host generation** | confirmed failed (its agent loop died with that host; partial work is never treated as a result) | `host-restarted` | `confirm` |
| `agent-session`, record says it is still running somewhere this host does not control; or same generation, unbound, unobservable | **unknown** | — | none (abandon only) |
| `model-permit` (a request whose answer was not recorded) | confirmed failed: no process of this task can still receive the answer | `no-delivery-possible` | `confirm` |
| `model-permit`/`shell-command` of an agent that still has a live session | unknown | — | none (resolve the session first) |
| `shell-command` | **unknown** — a command's workspace effects cannot be observed | — | `assert-failed` only (recorded as an *operator assertion*, never as a confirmation) |
| Parallel `workspace-publish` | confirmed completed (destination equals the integrated tree), confirmed failed (destination equals the baseline), or unknown (partial/foreign state) | `destination-equals-…` | `confirm` unless unknown |
| any other kind | unknown | — | none |

### 1.4 Guarantees and how they are enforced

* **Never replay an ambiguous effect.** Resolution only writes a trusted observation and resolves the effect; it admits and starts nothing. Real-host scenario G asserts `requestsAdmitted === 0` after inspection, after resolution and after release; the dead sessions are never resumed — the run continues on **fresh** sessions (attempt 2 of each node).
* **Never refund uncertain consumption without evidence.** A resolved permit projects as `interrupted` and stays charged in full; abandoning refunds nothing. Tests compare every budget figure before and after (Simple, Complex, Parallel) and the real-host test asserts `remaining` tokens never grow.
* **Preserve N01 identity, attempt fencing and journal integrity.** The only exit from `held` besides cancel is the new journal record `hold_released`; the **journal itself enforces** its invariants on every append *and* on replay: state `held`, hold reason `uncertain-effect:*`, returned only to the state it interrupted (`executing`, `candidate_frozen`, `verifying`, `reviewing_or_exempt`), **no** operation of this attempt still `held`/`intended`, a **trusted `hold-release` observation of this attempt** (an agent claim or an observation of another kind never qualifies), revision and attempt compare-and-swap. A hand-forged record violating any one rule makes the journal `corrupt` on replay (tested one invariant at a time, plus a control record that satisfies all rules and replays healthy).
* **Prevent duplicate execution after restart.** An unconfirmed session is stopped (`cancelTurn`) and **stays bound**, so it is still behind the Nova gates: a still-running session can make no further admitted request while the task is held (`TASK_HELD`). Confirming requires an observed stop. A session that cannot be stopped keeps the task held — only abandonment closes it.
* **Child workers accounted for before release (Parallel).** `releaseGuard` refuses a release while any worker node's last session is `held` or `intended`, and `inspect` lists the node states; Complex refuses release when the worker session is unresolved; a Complex task with no recorded orchestrator readiness can only be abandoned.
* **Abandon** = `held → cancelling → interrupted`, stops every session it can, records what **stays unknown** (those effects remain held, charged, in the evidence), and refunds nothing.

### 1.5 Verification

| Check | Result |
|---|---|
| `NexusNovaHold` (7 groups): N01 journal (every invariant isolated by replay of a forged record + control), Simple confirm/release/no replay, ambiguous model request never refunded, unknown stays unknown (stop + fence, observed-stop requirement, abandonment provenance), authority, Complex, **classification unit matrix (every branch)** | pass |
| `NexusNovaHoldParallel` (5 groups): two live workers crashed → both classified and resolved, the run resumes on fresh attempt sessions, publish classified from the destination, release blocked while any node is unresolved, unconfirmed worker stopped and fenced | pass |
| **Real DSH 0.2.2 host, SIGKILL with two real worker sessions live** (`NexusNovaParallel.RealHost` F→G): the restarted host holds both sessions; operator inspects (both `confirmed-failed` / `previous-host-generation`), confirms, releases to `executing`; nothing admitted by inspect/resolve/release; the run resumes on fresh sessions, integrates, publishes, `verify` passes, `complete` completes | pass |
| **Mutation check** of the hold logic (`scratchpad` script, 8 mutants: release with unresolved operations, without trusted evidence, of a non-uncertain hold; assert for any operation; unknown confirmable; abandon without reason; release ignoring blockers; unobservable session treated as failed) | first pass: 3 + 2 mutants escaped → **the tests were extended** (journal invariants isolated by replay, classification matrix, Foundation-level reason check) and a real gap closed (a whitespace-only reason was accepted by the module; now trimmed); **second pass: 8/8 caught, 0 escaped** |

### 1.6 What stays unresolvable (by design) and caveats

* An `agent-session` whose record says it is still running elsewhere, or that this host can neither observe nor stop: **abandon only**.
* A `shell-command` can only be *asserted* failed; its possible workspace effects are not observable. The next attempt of a Simple/Complex task works on the workspace as it is.
* A Parallel `workspace-publish` whose destination is neither the baseline nor the integrated tree (partial/foreign): unknown → abandon only.
* Complex without a recorded orchestrator readiness cannot be released (it would need the orchestrator to be called again, which release never does): abandon only.
* Holds that are not for an uncertain effect (verification interrupted, effect conflict, test hold): **abandon only**; the journal refuses their release.
* `host-restarted` assumes the agent loop died with the host (true for the in-process DSH agent loop this composition uses). A **zombie previous-host process** that survives its Controller is outside what the Controller can see; production composition must ensure the previous host's agent processes are gone (or provide a session-record port that reports `running`, which makes the classification `unknown`).
* Partial work a dead worker left in an isolated directory is never treated as a result; Parallel re-runs the node from its exact base. In Simple/Complex, partial edits in the task workspace remain, as for any failed turn.

---

## 2. N03 reviewer reliability

### 2.1 Reproduction and root cause

The reviewer (`kimi-k3`, registry route) truncated or timed out on larger Parallel candidates (3 of 4 heavy arms in the first campaign). Reproduced with the **real review input over real snapshots** and the real strict `parseReview`, through the same trusted Responses transport (`tests/live/NexusNovaReviewProbe.cjs`, evidence `docs/architecture/evidence/hardening/review-probe.json`):

| Request configuration (large 9.6K-char candidate) | n | valid | substantively right | latency | output tokens |
|---|---|---|---|---|---|
| kimi-k3, default effort, **4096 cap (the production setting)** | 2 | **0** (`review-reply-truncated`, hit the cap) | – | 34–37 s | 4096 (all spent before a reply) |
| kimi-k3, default effort, 12288 cap | 5 | 5 | 5 | median 37.5 s, max 54.9 s | median 3,936, max 6,745 |
| kimi-k3, `json_object`, 12288 cap | 2 | 2 | 2 | 38–42 s | 4,082–4,726 |
| kimi-k3, **`json_object` + `reasoning.effort: low`**, 8192/12288 cap | 20 | **20** | **20** | **median 4.6 s, max 19.6 s** | **median ~420, max 815** |
| glm-5.3, `json_object` + `reasoning.effort: low` | 8 | 8 | 8 | 1.5–9.2 s | 128–850 |
| qwen3.8-max, `json_object`, 12288 | 1 | 0 (**no reply within the 120 s transport timeout**) | – | 120 s | – |

"Substantively right" = `pass` for the correct candidate, `fail` for a candidate carrying one injected real defect (small `mul` using `+`; large: LRU `has()` recency, CSV trailing CRLF, semver caret upper bound — all four defective variants were failed every time, both correct variants passed every time). Raw replies are not recorded. Samples are small: the point is the failure mode and the order of magnitude, not a statistic.

Root cause (three contributing, independent settings, none a model defect): (1) the reviewer burned its **hidden reasoning budget** at default effort (4–7K tokens for a verdict of a few hundred) against a **4096 output cap**; (2) the review input was cut at a **fixed 16,000 characters that ignored the reviewer's own N02 budget**; (3) the transport's **120 s timeout** is shorter than a default-effort review of a larger candidate can take (and a model that may think for minutes, e.g. qwen3.8-max, simply timed out).

### 2.2 The change (configuration, reusable by Simple, Complex and Parallel)

* **Registry-verified options only.** `kimi-k3` now records `reasoning: { configurable: true, levels: ['low'] }` with the probe as evidence (it already had `json-object`); `glm-5.3`'s effort evidence now cites the reviewer probe too. `loadModelRoles(...).reviewerPolicy()` derives the policy from what the registry *verified for the model routed to the reviewer role*: `json_object` and `reasoning.effort: low` only where verified, a bounded output cap (**8192**) and call timeout (**240 s**, ≤ 600 s), and `fitInputToBudget`. A model without the verified options gets the **unchanged** request.
* **Input sized to the reviewer's own budget.** With `fitInputToBudget`, `buildReviewInput` gets `min(120,000, (remaining − cap − 64) × 2 × 0.9)` characters: the reservation (input upper bound + output cap) always fits the reviewer's N02 scope, a larger candidate is shown in full where the budget permits, and otherwise it is truncated **and disclosed** to the reviewer (the "input truncated" note and `inputTruncated: true` in the evidence). Without the policy the historical 16,000-character cap applies.
* **Recorded.** The review evidence carries `policy` (cap, format, effort, timeout, input size/allowed) and the status projection shows it, so every review states what was asked of the reviewer.
* **Transport.** `ResponsesTransport` and the model-call adapter accept a bounded per-request `timeoutMs`.
* **Unchanged on purpose:** the strict review schema, `parseReview`, candidate/snapshot echo checks, model-identity check, fail-closed handling, independence rules, budget accounting from provider usage. Nothing about a malformed, truncated, prose or provider-error reply can become PASS (tested under the policy for all four).
* Composition: Complex and Parallel (dev/live host, test harnesses) pass `roles.reviewerPolicy()`; `config.reviewerPolicy` is consumed by the **Foundation's shared verify step**, so Simple (which has no registry in its dev composition) takes the same object (`msg.reviewerPolicy`). The shipped host does not enable Nova, so there is no production composition to change.

### 2.3 Verification

* Deterministic: `NexusNovaModelRoles` 8 groups (policy derived from verified facts only, bounded, identical for the three strategies, degrades to the unchanged request); `NexusNovaVerification` 25 groups (policy forwarded and recorded; no policy ⇒ unchanged; garbage options not forwarded; a candidate whose fixed-cap reservation exceeds a 5,000-token reviewer budget is **refused by admission without the policy and reviewed (truncation disclosed) with it**; an ample budget shows the larger candidate in full; truncated / prose / wrong-candidate / wrong-snapshot / provider-error replies under the policy are never PASS, make one request, and are accounted); Simple, Complex and Parallel suites each prove the Foundation path with the policy and the fail-closed behaviour.
* **Real flow, real OpenCode Go** (`docs/architecture/evidence/hardening/live-reviewer-policy-A-H.json`), through the whole Nova Parallel flow on a real DSH host (independent acceptance scripts the agents never see):

| Integrated candidate | input | review input truncated | reviewer total tokens | verify (unit check + review) | N03 | acceptance |
|---|---|---|---|---|---|---|
| small (task A, 3 modules) | 3.3K chars | no | 1,232 | **1.7 s** | valid independent pass | 24/24 |
| **heavy (task H, 3 independent modules + entry)** | 16.0K chars | no | 5,220 | **13.7 s** | valid independent pass | pass |

  For comparison, the first campaign's reviewer (default effort, 4096 cap, 120 s) truncated or timed out in 3 of 4 heavy arms.

---

## 3. The two `blocked` worker turns

**The episode (original report §10.3):** in the first full campaign (task B, three concurrent workers, real OpenCode Go), two of the three worker turns ended `blocked` before any model request (after 114 s and 128 s), the third ran normally; the task failed closed, nothing was published.

**Established from the surviving evidence and the code:**

* `blocked` is the turn-end reason of a step that a hook on DSH's `agent/pre-step` **rejected** (`{kind: 'reject'}`). **Nova's own hooks cannot produce it:** Nova Simple registers `agent/request`, `agent/request-error` and the session/tool hooks, **not** `agent/pre-step`. The refusals came from the existing (pre-Nova) Controller/EMv2 pre-step gate chain.
* It was **not an N02 admission or session-binding decision of Nova**: Nova's gates (admission, binding, `TASK_HELD` fencing) all live in `agent/request`, which runs **after** `agent/pre-step`; the two nodes had `authorizedCalls: 0`, i.e. the step never got that far. Nova's scheduling limit (`maxConcurrent`) acts before a session is created, so it is not a concurrency-limit decision either.
* It was **not a provider issue**: no request had been sent.
* Observed on the **real gate chain** (new diagnostic, below): every worker's first step runs **six legacy PowerShell CLI invocations** (`NexusWorkspace`, `EngineeringProfile`, `Task`×2, `Route`, `ContextLifecycleCli`) before the model request — **4.2–5.6 s per first step with three concurrent workers on an idle machine** (max 3 CLIs in flight), 0 failures, 0 timeouts. In the original episode the surviving worker's first assistant message came **191 s** after the start; the other two were refused at 114 s and 128 s. So the gate chain was far slower than it normally is, and a refusal inside it is consistent with **a stall or failure of that CLI chain under contention** — but that is a hypothesis, not a finding.

**What was tried (deterministic reproduction):** `NexusNovaParallel.RealHost` group **H** runs repeated rounds of three simultaneous real worker starts on the real gate chain (scripted model), with an outermost pre-step recorder (decision, duration), the Controller's refusal log and the legacy-bridge counters:

| Condition | rounds × workers | first-step gate chain | refusals / throws / non-completed turns | legacy bridge |
|---|---|---|---|---|
| idle machine | 4 × 3 | 4.2–5.6 s | **0** | 72 invocations, 0 failures, 0 timeouts, max 3 in flight |
| 3× CPU oversubscription (24 busy loops on 8 cores) | 3 × 3 | 10.6–15.3 s | **0** | 54 invocations, 0 failures, 0 timeouts, max 3 in flight |
| live, real inference, instrumented (tasks B and A) | 2 tasks, 8 real worker sessions (3 concurrent at the start of each) | max 5.6 s per session (3.3–5.6 s) | **0** (every turn `completed`, every step `enter`) | – | |

**Not reproduced; cause not established.** CPU contention alone stretches the chain about 3× but does not refuse a step within the range tested; it does not reach the ≥ 114 s of the original episode. **No defect was found, so none was "fixed", and no explanation is claimed.** The remaining uncertainty is the exact gate and trigger: the original run's Controller log and turn-end detail were not retained, and the instrumentation that would have answered it did not exist.

**Diagnostics now collected, so the next occurrence is attributable** (`tests/lib/NovaSimpleDevHost.mjs`, `tests/live/NexusNovaParallel.Live.mjs`): for **every** worker session, the number of pre-step gate chains, the longest duration and the decisions taken; for any session whose turn does not end `completed`: the turn-end reason and detail, the first pre-step records (decision, duration, legacy CLI calls in flight at the start), the Controller's own refusal/health log lines for that session (`session-held-step-refused`, `managed-step-refused`, `binding-validation-inconclusive`, `registry-execution-refused`, …) and the legacy-bridge statistics. Group H stays in the production lane as a standing smoke test of the three-worker start.

**A design consequence worth recording for the next package:** Nova workers pay about 5 s (idle) of legacy gate-chain work per worker start, and that chain is also the most plausible place for contention-induced refusals. A refused worker already fails closed (Parallel: node `failed`, dependents `blocked`, `PARALLEL_INCOMPLETE`, nothing published, no spend), and a resubmitted task starts fresh; if strategy selection weighs worker start cost, this chain should be counted.

---

## 4. Regression gate

### 4.1 The original failure (kept)

The first lane on the Parallel commit `e0870662` (`evidence/parallel/lane.json`, original report §11) ended **FAIL (exit 1)**: 149 PASS, 0 FAIL, **1 INCOMPLETE** — `ContextCompactionF2Prod` (an existing suite, unrelated to Nova) hit the harness's 480 s suite timeout after 27 passed / 0 failed while an unrelated desktop application was holding the CPU. An isolated re-run of that suite passed (69/69, 194 s). That re-run was useful evidence but **not** a complete passing lane, and it is not presented as one. The record and the original report text are unchanged.

### 4.2 The complete lane on the final sources

`Test-Harness.ps1 -Lane production` on a fresh disposable root (pinned 0.2.2 test install + the hardened sources, nothing else), launched after every code change of this package was made; no code changed afterwards. One descriptive text was corrected after the lane to the exact probe aggregates: the `kimi-k3` `notes` string in `config/nexus/nova-models.json` (no code reads `notes`; `NexusNovaModelRoles`, `NexusNovaComplex`, `NexusNovaHold` and `NexusNovaParallel` were re-run directly afterwards and pass). The rest is this report, the evidence and the memory notes. Evidence: `evidence/hardening/lane.json` (the harness's own report) and `evidence/hardening/lane-environment.txt`.

| | first lane (`e0870662`) | **final lane (hardened)** |
|---|---|---|
| harness result | **FAIL** (exit 1) | **PASS (exit 0)** |
| suites | 150: 149 PASS, **1 INCOMPLETE** | **152: 152 PASS, 0 FAIL, 0 SKIP, 0 NOT_RUN, 0 INCOMPLETE** |
| assertions | 3,641 passed, 0 failed | **3,702 passed, 0 failed** |
| wall time | 75 min (loaded machine) | 25.9 min |
| `ContextCompactionF2Prod` | INCOMPLETE at the 480 s limit | **PASS 69/69 in 214 s** |
| slowest suites | – | F2Prod 214 s, `NexusNovaParallelRealHost` 104 s, `NexusNovaShellRealHost` 76 s |

New suites in the lane: `NexusNovaHold` (7 groups) and `NexusNovaHoldParallel` (5); extended: Verification (25), ModelRoles (8), Simple (14), Complex (15), Parallel (13), Parallel.RealHost (8: A–H, including the SIGKILL → operator resolution → resume scenario G and the three-worker start stress H). Before the lane every deterministic Nova suite was also run directly (all pass; the `RealProcess`/`ControllerCore`/`ControllerPanel` suites need the installed DSH app and run only in the lane).

**Environment, honestly:** a controlled machine, not a sterile one. No unrelated build/test/media workload was running (the earlier lane's problem), CPU was ~80% idle before and ~65–70% idle after, nothing of mine ran during the lane except a status poll; the desktop apps that were open anyway (Claude, the ChatGPT app with its Codex CLI at ~10% CPU, Chrome) were not closed. A pass with a 214 s run of a 480 s-limited suite shows the timeout has margin when the machine is quiet; it does not prove that suite cannot time out again under heavy unrelated load.


---

## 5. Files

| Area | Files |
|---|---|
| N01 journal | `config/nexus/contracts.cjs` (`hold_released`, release rules), `config/nexus/task-store.cjs` (reducer, `releaseHold`, effect issue generation/time) |
| Hold resolution | `config/nexus/hold-resolution.cjs` (new), `config/nexus/nova-foundation.cjs`, `config/nexus/nova-simple.cjs`, `config/nexus/nova-complex.cjs`, `config/nexus/nova-parallel.cjs`, `config/nexus/task-api.cjs`, `config/nexus/ipc.cjs` |
| Reviewer policy | `config/nexus/model-roles.cjs`, `config/nexus/nova-models.json`, `config/nexus/review.cjs`, `config/nexus/model-call-adapter.cjs`, `tests/lib/ResponsesTransport.cjs` |
| Tests | `tests/NexusNovaHold.Tests.cjs`, `tests/NexusNovaHold.Parallel.Tests.cjs` (new), additions in Verification, ModelRoles, Simple, Complex, Parallel, Parallel.RealHost (F→G, H); harness registration in `scripts/Test-Harness.ps1` |
| Live / diagnostics | `tests/live/NexusNovaReviewProbe.cjs` (new), `tests/live/NexusNovaParallel.Live.mjs`, `tests/lib/NovaSimpleDevHost.mjs` |
| Evidence | `docs/architecture/evidence/hardening/` (`review-probe.json`, `live-reviewer-policy-A-H.json`, blocked-turn diagnostics, the lane record) — scanned for the credential: 0 occurrences |

## 6. Verdict

**Development gate: GO (macOS only), now without the lane condition. User-facing execution: NO-GO (unchanged). Not pushed, not merged, not enabled; strategy selection not started.**

* **Closed:** (1) a held task can now be inspected, reconciled from the Controller's own observations (or asserted/abandoned with explicit operator provenance) and released — never replaying an ambiguous effect, never refunding uncertain consumption, never duplicating execution after a restart — for Simple, Complex and Parallel, proven on the real DSH host with a SIGKILL under two live workers and by an 8-mutant mutation check; (2) the reviewer's truncation/timeouts are explained and fixed by registry-verified configuration only (measured: 20/20 valid and correct kimi-k3 reviews at a median 4.6 s instead of 0/2 at 4096 tokens, and a valid review of a 16K-character integrated heavy candidate in a 13.7 s verify), with the strict schema and fail-closed behaviour untouched; (4) the complete production lane passes.
* **Not closed (stated, not hidden):** (3) the unexplained `blocked` worker turns are **not reproduced and the cause is not established**; no fix was made and none is claimed; the diagnostics that would attribute the next occurrence are now collected for every worker session and group H is a standing smoke test. It fails closed (nothing published, no spend beyond the worker that ran).
* **Limits that carry forward:** the reviewer samples are small (kimi-k3: 20 runs, glm-5.3: 8, single heavy integrated candidate end to end); some held situations remain abandon-only (unobservable shell effects beyond assertion, an unknown-state session, partial publish, Complex without readiness, non-uncertain holds); a zombie agent process of a previous host is outside what the Controller can see; resolution has no UI (three IPC operations); macOS is still the only implemented confinement (Linux/Windows fail closed); the shipped host still does not enable Nova.
* **Stopped here, as instructed:** committed locally only; nothing pushed or merged; Adaptive Strategy Selection, the single "Nexus Nova" frontend, Sentry (last) and the canaries are not started and wait for the go.

# Nexus Nova Simple via EMv2 Reuse (roadmap P4 · S02)

**Branch** `work/nova-simple` from `feature/nexus-nova-p3-foundation` at `3d2a8362` (verified: the P3 branch contains it). Local only; not pushed, not merged. The installed Nexus application, production DSH and the shipped host composition are untouched.

**Verdict: DEVELOPMENT GO for the integration; live validation OUTSTANDING.** What is verified: the Nova Simple adapter mediates every model request of a **real EMv2 Muse agent loop on a real DSH host** through N02, executes real tools with a confined tool surface, hands the real workspace result to N03, and completes through N04 — with a **scripted model**. What is **not** verified and not claimed: any real-model inference (no `OPENCODE_API_KEY` in this session; §10), production enablement (blocked, §13), and the brief's "agent runs the tests itself" (the worker has no shell, §6/§13). Two findings need your attention before any enablement: a security finding about stock tool access (§9) and the absence of a patched gateway on this machine (§1).

## 1. Confirmed roadmap package and architectural ownership

* **Package: P4 · S02** — "Add `config/nexus/strategies/nova-simple.cjs`. Reuse Muse agent behavior. Run deterministic verification and required review through the Nova completion gate… Simple selection has zero coordinator/classifier calls." The roadmap text says "required Sentry"; per this assignment, review is the existing N03 independent reviewer and **S01 (Sentry) and S03 (canary rows)** were not started. The roadmap was not re-numbered; only S02's verified status is added.
* **Where EMv2 lives.** In the one DSH host process: the agent loop is `@deepseek-ai/dsh-agent-loop`, the Muse plane is the Nexus plugins (`Muse-Isolation`, `Controller-RequestBoundary`, `AihController`, `Muse-Reasoning*`) loaded into that same DSH composition, and the Nexus Controller core and the Nova Foundation run in the same process. I found **no separate "Nexus Native" runtime that hosts EMv2** in this repository; the documents use "native" for DSH 0.2's native selection/APIs.
* **Smallest trustworthy boundary.** Trusted Cordis listeners on DSH's own agent events, in that process. Nothing is relocated, no engine is copied, there is **one** Controller. Task and session ownership: the **N01 journal** owns the Nova task and attempt (`nv_…`); the DSH session is owned by DSH and is *bound* to exactly one task/attempt/workspace by the adapter.
* **The P2 managed path was not used or weakened.** Managed sessions need the patched `gateway/authorize` hook; only the standard gateway is installed here (sha `91abae7e…`, not the allowlisted build), so managed admission stays inactive (asserted in the real-host test) and standard DSH still refuses managed submission.

## 2. EMv2 reuse audit

| Component | Where | Class | Nova Simple does |
|---|---|---|---|
| Muse main agent loop, tool-call iteration | `dsh-agent-loop` + Muse plane | **1 reuse unchanged** | executes the task |
| Adaptive Reasoning Governor | `Muse-ReasoningGovernor/Activity/Signals/Runtime` | **1 unchanged** | picks effort per step; adapter admits the route+effort it chose and passes it through unchanged (tested: low/high/medium) |
| Route selection / request boundary | `Controller-RequestBoundary`, `Muse-Isolation` | **1 unchanged** | the adapter wraps it **outermost** and admits the *final* route |
| Provider invocation | DSH `llm/stream` (`llm-pi-ai`) | **1 unchanged** | untouched; mediated one level up at `agent/request` |
| Retry policy | `dsh-llm-retry` on `agent/request-error` | **2 minimal adapter** | adapter returns `{kind:'stop'}` for ambiguous failures so the plugin never retries; definite failures defer to it (each retry re-fires `agent/request` and is admitted separately) |
| Tool discovery/execution | `dsh-tools`, `dsh-tool-fs`, executors | **1 unchanged** | real tools run; a **default-deny boundary** (`tools/pre-execute`) confines a bound session (§9) |
| Filesystem/command execution | DSH fs/bash tools | **1/4** | file tools reused; the shell is not offered to the worker (§13) |
| Session creation/continuation, context, compaction | `sessionController`, session log, `dsh-compaction`, CCv2 | **1 unchanged** | create/prompt through the DSH session service; history grows across requests (verified 6→8→10 messages); no compaction change |
| Execution state, tool activity evidence | session event log, `Muse-ReasoningActivity` | **1 unchanged** | read-only: Nova reads `assistant/message` usage and `turn/end` |
| Error handling, cancellation | loop + `sessionController.cancel` | **2** | `novaCancel` calls the existing cancel and reports a *confirmed* stop only when `turn/end` is observed |
| Task/budget/evidence authority | — | **not EMv2** | N01/N02/N03/N04 (reused, unmodified in meaning) |
| Review (`explicit-review`) | Muse refuses | **4** | review is Controller-run N03, not agent-requested |
| Delegation, workers, Complex/Parallel | — | **4 not applicable** | none |

Nothing was re-implemented: the adapter contains no reasoning code, process runner, provider path, task store or budget ledger (asserted by a source test).

## 3. Architecture decision

```
User → Task API → Trusted Controller core → Nova Foundation (N01 journal · N02 admission/budget · N03 verification · N04 completion)
                                                 │ run: effect intent → createSession → bind → prompt → awaitTurnEnd → effect outcome
                                                 ▼
                                  Nova Simple adapter (config/nexus/nova-simple.cjs)
        agent/request (outermost, after route+effort are final)  ─► N02 admit + durable start; throws ⇒ request never sent
        agent/request-error                                       ─► settle provider-error | uncertain; 'stop' ⇒ never retried
        session/event assistant/message (usage) / turn/end        ─► settle from provider usage | close open requests uncertain
        tools/pre-execute (bound sessions)                        ─► default-deny tool surface, files confined to the workspace
                                                 ▼
                      EXISTING EMv2 Muse main agent (loop, Governor, tools, session, context) — unchanged
                                                 ▼
          Foundation: capture real workspace → N03 checks + independent review → N04 completion policy
```
The agent never writes the journal, mints permits, approves its own candidate or completes a task. The strategy descriptor (`strategies/nova-simple.cjs`) delegates every decision to Muse's (zero coordinator calls) and is **not registered** in the shipped strategy set.

## 4. Minimal adapter design

`nova-simple.cjs` (~250 lines): `bindSession` (one session ↔ one task/attempt/workspace; rebinding, second session, foreign workspace, unbudgeted agent, unknown task all refused), `admitRequest`/`settleMessage`/`requestFailed`/`turnEnded` (pure, unit-tested), `attach(ctx)` (the four listeners), `toolVerdict` (pure policy), `classifyTurnEnd`. Foundation additions: executor kind `emv2-muse` with its own gate (§8), `runEmv2`, `novaCancel`, and verify's `NO_WORKSPACE_CHANGE` check.

## 5. Exact integration boundaries

* **Per model request:** `agent/request` fires before every provider attempt including retries (verified in the pinned loop source *and* on a real host). Admission uses the route that the inner Muse boundary finalized; a different route is refused.
* **Usage:** DSH records provider usage in `assistant/message`; the permit settles from it. Missing usage or an interrupted message without usage ⇒ uncertain, charged. `turn/end` with an open request ⇒ uncertain.
* **Fencing:** every call re-checks the Foundation (host lock, generation, task health/state/hold/attempt); a superseded host admits nothing.
* **Ordinary sessions:** an unbound session passes every listener untouched (tested on a real host).

## 6. Real execution evidence (real DSH host, scripted model)

`NexusNovaSimple.RealHost` (pinned DSH 0.2.2 `web` profile; real agent loop, Muse plane, tool executor, sessions; trusted **test-only** composition `tests/lib/NovaSimpleDevHost.mjs`; scripted model; no network):

* ordinary Muse session untouched (0 admissions) and the plane's route learned: `opencode-go/muse-spark-1.3-contributor`, effort `medium` (Governor output);
* **3 requests, 2 real tool executions** (`working_directory` ×2): 3 permits, 3 durable `permit-start`, settled from the recorded usage (110+162+220 tokens); history 6→8→10 messages and the third request saw both tool results; one route;
* **budget exhaustion mid-session** (1 request allowed): the 2nd request never reached the model; the turn did not complete;
* **ambiguous failure** (TIMEOUT): uncertain, task held, charge kept, **the real retry plugin never retried**, a held task binds no new session;
* **definite failure** (RATE_LIMITED): `provider-error`; provider requests == permits == permit-starts;
* **full Foundation lifecycle with the REAL executor kind**: `Foundation.run` → real DSH session → the scripted model fixes a **seeded defect with the real `read` and `edit` tools** (file changed on disk) → N03 capture + deterministic check + independent review → N04 completion; execution labelled `emv2-muse`, not synthetic; a talk-only session ends in `NO_WORKSPACE_CHANGE`;
* **tool boundary** (§9).

`NexusNovaSimple` (12 groups, fake DSH event surface with identical semantics, real Controller/N01–N04): binding rules; every request admitted/started/settled; exhaustion; retries and ambiguity; route authority and Governor effort passthrough; executor gate; end-to-end; false-completion prevention (talk-only, defective, stale, invalid reviewer); crash after intent/bind/before settle; fencing; cancellation (confirmed vs unknown, refusal without a live session); tool policy; overhead.

## 7. Adaptive Reasoning Governor, session continuity

Governor modules are unchanged and unreferenced by the adapter; the real host shows effort `medium` on every request and the unit test shows `low/high/medium` reaching the provider unchanged through the adapter. Session continuity is the DSH session log: history grows, tool results persist across requests; nothing is reconstructed.

## 8. N01 / N02 / N03 / N04 integration; real-executor gate

* **N01:** effect `agent-session` (intent durable *before* any session exists; outcome from the confirmed turn end); an intent without an outcome becomes `uncertain/held` on restart (tested after intent, bind and before settle). The baseline workspace digest is stored in the intent.
* **N02:** one reservation per request; never-started reservations are released on restart; uncertain stay charged; no second ledger.
* **N03:** the Foundation captures the *real* workspace; verification refuses `NO_WORKSPACE_CHANGE` (a final message is not a candidate); the worker is the plan's implementer and cannot be the reviewer.
* **N04:** completion policy and drift check unchanged; the agent cannot complete.
* **Gate.** `executorKind: 'emv2-muse'` is a separate kind with its own gate: needs the adapter, the DSH session ports and a trusted `attest()` (here: the tool boundary is attached; production-grade attestation is the verified gateway hook), is unreachable through the synthetic marker or any client field (tested), and is **never wired by the shipped host** (asserted).

## 9. Security findings and boundary

**Finding (real host, recorded):** on this composition the stock tools of an ordinary Muse session could **write a file outside the workspace and read the Controller's Nova journal** (the file existed; the journal read succeeded). This is a property of the DSH tool/permission configuration in the test composition and applies to any existing Muse session, not only Nova; whether a user's installed app has a sandbox configured was not examined. For Nova Simple it is blocking, so the adapter adds a **default-deny `tools/pre-execute` boundary for bound sessions**: only file/search/working-directory tools; every path must resolve (symlinks followed) inside the task workspace; the Controller data root, `.git`, `.ai-harness`, `.ssh`, `.gnupg` are denied; the shell, web, MCP, sub-agent, workflow, patch-with-embedded-paths and unknown tools are denied. Verified on the real tool pipeline: out-of-workspace write, relative escape, `.git/hooks` write, journal read and `bash` are refused (nothing created, no journal content in the model's context); an in-workspace write works; an ordinary session is unaffected. The worker holds no credentials, HMAC key or journal access.

**Consequence:** the worker has **no shell**, so it cannot run the test suite itself (brief steps 8–9). A shell cannot be confined by inspecting its arguments; it must wait for an attested sandbox. Deterministic checks therefore run as N03 checks on the captured candidate.

Also observed: the Muse plane creates its own TaskController ledger (`.ai-harness/…`, `TASK-0001`) inside the workspace on first prompt. That is the plane's internal bookkeeping, **not** Nova authority; Nova ignores it, snapshots exclude it, and the worker is denied it.

## 10. Real OpenCode Go integration

**Not run.** `OPENCODE_API_KEY` is not in this session's environment and was not searched for. `tests/live/NexusNovaSimple.Live.mjs` runs Task A (functional bug fix), B (multi-step implementation) and C (budget-bounded failure) on disposable repositories with acceptance tests the worker never sees, and records per task: route, session id, worker and reviewer model requests, tool invocations and failures, retries, provider-reported tokens, cost ("unknown"), duration, files changed, independent acceptance, N03 result and final status. **Self-test only** (scripted model, labelled `SYNTHETIC`): `evidence/s02/live-harness-selftest/SYNTHETIC-selftest.json` — A and B complete with acceptance passing, C stops on budget exhaustion with no completion. This proves harness logic, not model behavior. To run it (from an installed root whose DSH has the OpenCode Go route configured; bounded by the task budgets: ≤12/16/1 worker requests):

```bash
NOVA_SIMPLE_LIVE=1 OPENCODE_API_KEY=… node tests/live/NexusNovaSimple.Live.mjs --evidence docs/architecture/evidence/s02/live
```

Note for the first live run: the model route must equal the Muse plane's selected route (default `opencode-go/muse-spark-1.3-contributor`, override with `NEXUS_NOVA_LIVE_ROUTE`), otherwise the adapter correctly refuses the request. Outcomes are recorded, not asserted, except that a budget-bounded task never completes.

## 11. Failure, interruption, restart, cancellation, held tasks

Crash after the session intent / after binding / before settlement ⇒ restart holds the task as uncertain, charge kept, nothing re-run, never completed. A superseded host generation admits nothing. **Cancellation:** `novaCancel` is allowed only for a live session in this host, is deliberately not revision-gated, and reports `confirmed-stopped` (turn end observed, effect `failed`) or `outcome-unknown` (effect `uncertain`, task held); with no live session it refuses (`NOT_CANCELLABLE`) and never fakes a result. **Held-task resolution is explicitly not implemented** (a safe version needs trusted evidence about the session's real outcome); a held task cannot be completed, run, verified, cancelled or retried.

## 12. Complete regression results

Final source (`work/nova-simple`), same `lane.sh` procedure as N01–N04 (fresh root cloned from the 0.2.2 test install, `Test-Harness.ps1 -Lane production`, egress blocked):

* **Production lane: 138/138 rows PASS, 3,609 assertions, 0 failed, 0 skipped** (`evidence/s02/lane-s02.json`). N04 baseline: 136 rows / 3,589 assertions; the difference is exactly the two new rows (`NexusNovaSimple` 12, `NexusNovaSimpleRealHost` 8 = 20). Every N01–N04 and P2 row (managed-task real host, host enforcement, owner-peer guard, gateway authorization, Muse/Dual contracts, context suites) passed unchanged: that is the EMv2 Muse, Dual and standard-DSH-gate regression evidence.
* **CI source gate:** pass (`evidence/s02/ci-source-gate.log`). Logs: `simple-tests.log`, `simple-realhost.log`.
* **Modified existing tests:** none weakened; N04's boundary/controller tests were updated only for the added `novaCancel` operation in the operation lists.
* **Not run:** the live OpenCode Go campaign (§10), Windows/Linux real-host, patched-gateway modes, full GitHub CI matrix, S01/S03.

## 13. Performance measurements

macOS APFS, journal fsync included (`evidence/s02/performance.txt`; one run, ms):

| Measure | Result |
|---|---|
| Session binding | 0.09 |
| N02 admission + durable permit-start, per model request | p50 33.1, p95 39.9 |
| N02 settlement from provider usage, per model request | p50 17.6, p95 20.2 |
| **Nova overhead per model request** | **≈ 51 p50** (three fsync'd journal appends: reservation, start, outcome) |
| 12-request session, adapter on vs bare emulated loop | 601 vs 0.3 total (the 601 ms is the ≈ 12 × 50 ms journal cost) |
| Candidate capture (300 files), verification, completion decision, restart recovery | from N04: ≈ 1.8 s, ≈ 0.4 s, ≈ 48 ms, ≈ 0.4 s (22 tasks); unchanged |
| Real-host Foundation lifecycle (scripted model, 3 requests, capture, check, review, completion) | within the 44 s of the whole real-host suite including host start |
| Model-call latency, provider-side session total | **not measured**: no real provider was called |

Against a real provider (typically seconds per request) the per-request overhead is a few percent. Duplicated work identified, **not changed**: admission re-projects the task's budget from the in-memory journal on every request (O(operations), microseconds at this size) and each request costs three fsyncs; neither is demonstrated to matter next to model latency, and no cache was added.

## 14. Known limitations and production blockers

1. **No real-model run** (§10). 2. **Production enablement blocked:** the real executor needs a production-grade protection attestation (verified `gateway/authorize` hook or an equivalent proof that peers cannot drive the session) and a composition row that wires adapter + DSH session ports + provider route + check catalog; none ships. 3. **No shell for the worker** until a sandbox can be attested; the agent cannot run tests itself. 4. **Held-task resolution** and **cancellation after a restart** are not implemented. 5. The tool boundary relies on tool *names* and path-valued arguments (`file_path`, `path`, `paths`, `cd`, `directory`, `dir`, `cwd`, `root`); a new DSH file tool with a differently-named path argument is denied by default (unknown tool) — safe but may need an allowlist update. 6. The tool boundary is defence for Nova sessions only; **existing Muse/Dual sessions keep the stock tool behavior** (finding, §9). 7. Real turn-end kinds were observed only partially (`completed`); `classifyTurnEnd` treats unknown kinds as unconfirmed (held). 8. The Muse plane's workspace-local TaskController ledger coexists with the Nova journal; it is not reconciled. 9. Not run: Windows/Linux real-host, patched-gateway modes, full CI matrix, S01 Sentry, S03 canaries.

## 15. Rollback

Nothing is enabled in a shipped composition: revert the commit. The adapter, strategy descriptor and executor kind are inert without trusted composition code; no `nova` option exists in the shipped host. Journals written by a test composition keep the N04 `completion_decided` forward-only caveat.

## 16. Requirements for Nova Complex and Parallel

A verified sandbox (for shell and for worktree isolation) and a decision on the tool boundary as shared infrastructure; an attested composition row; per-worker session ownership using the same bind/admit/settle contract (one binding per worker session, one budget scope per worker); operator resolution of held tasks; a real-model validation of Simple first (§10). None of that was started.

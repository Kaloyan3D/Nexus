# Nexus Nova Simple via EMv2 Reuse (roadmap P4 · S02)

**Branch** `work/nova-simple` from `feature/nexus-nova-p3-foundation` at `3d2a8362` (verified: the P3 branch contains it). Local only; not pushed, not merged. The installed Nexus application, production DSH and the shipped host composition are untouched.

**Verdict: DEVELOPMENT GO for the integration; live validation OUTSTANDING.** What is verified: the Nova Simple adapter mediates every model request of a **real EMv2 Muse agent loop on a real DSH host** through N02, executes real tools with a confined tool surface, hands the real workspace result to N03, and completes through N04 — with a **scripted model**. What is **not** verified and not claimed: any real-model inference (no `OPENCODE_API_KEY` in this session; §10), production enablement (blocked, §13), and the brief's "agent runs the tests itself" (the worker has no shell, §6/§13). See §17–§23 for the post-S02 validation: the existing sandbox, shell feasibility, and the exact readiness verdict.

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

**Finding (S02, CORRECTED in the post-S02 validation, §18):** the first probe showed a stock `write` landing outside the workspace and a stock `read` of the Controller's journal succeeding. The *write* observation was largely a **test artifact** (the "outside" path was inside the sandbox's temp area, which `workspace-write` allows by design). The *read* observation is **genuine and by design**: the DSH sandbox confines file writes only; reads, network and process creation are unconfined in every mode. So an ordinary Muse session can read Controller journals and any readable credential file. For Nova Simple that is blocking, so the adapter adds a **default-deny `tools/pre-execute` boundary for bound sessions**: only file/search/working-directory tools; every path (and glob argument) must resolve (symlinks followed) inside the task workspace; the Controller data root, `.git`, `.ai-harness`, `.ssh`, `.gnupg` are denied; every other installed tool is denied (inventory-tested, §19). Verified on the real tool pipeline: out-of-workspace write, relative escape, `.git/hooks` write, journal read and `bash` are refused (nothing created, no journal content in the model's context); an in-workspace write works; an ordinary session is unaffected. The worker holds no credentials, HMAC key or journal access.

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

---

# Post-S02 validation and security closure

## 17. Scope of this validation

Questions: what isolation EMv2 already provides, whether it was absent in the S02 composition, whether it protects Controller state, whether Nova's tool boundary can be bypassed, whether a shell can reuse an existing OS-enforced environment, and real-inference status. Evidence: `tests/NexusNovaSandbox.RealHost.Tests.mjs` (real DSH host; **synthetic** secrets only; nothing real read or printed), the DSH package sources/READMEs of the pinned 0.2.2-rc.1, and the extended tool-boundary suites. No new orchestration, no new engine, no new sandbox.

## 18. Existing sandbox findings

DSH has a real, OS-enforced sandbox: `dsh-sandbox` (contract), `dsh-sandbox-local` (macOS **Seatbelt** via `sandbox-exec`, Linux bwrap/Landlock, Windows ACL), consumed by `dsh-bash-sandbox`/`dsh-pwsh-sandbox` (shell) and `dsh-fs-sandbox` (file mutations), with per-session mode (`read-only`, `workspace-write`, `danger-full-access`) and approval policy (`ask` here). Observed on the S02 test host (real, measured):

| Fact | Result |
|---|---|
| Mounted | `LocalSandboxProvider` (runner `sandbox-exec`, enforcement `full`), `SandboxBashExecutor`, `SandboxedFileSystem`; approval policy `ask` |
| Effective mode of an ordinary Muse session | `workspace-write` (deployment default) |
| Was isolation absent in the S02 composition? | **No.** It was mounted and enforcing. My earlier "write outside the workspace" probe landed in the temp area (`/private/tmp` subtree is writable under `workspace-write` on macOS); a write to the real home directory is **denied** (`workspace-write`: outside write denied, inside allowed; `read-only`: every write denied) |
| Writes | confined as documented |
| **Reads** | **unconfined in every mode**: a confined shell reads the Controller journal, a private credential file and lists another workspace (synthetic stand-ins) |
| Network / processes | unconfined (documented: "file effects are the whole policy vocabulary"): loopback sockets and child processes work in `read-only` too |
| Shared drop zone | the temp area is writable (and, with unconfined reads, readable) by any confined shell |
| Escalation | a denied call can ask for `danger-full-access` through the approval flow |

## 19. Production-versus-test threat model

* **What the S02 test host proves:** the *behavior of the pinned DSH sandbox and tools on this composition*; the read/network/process findings follow from DSH's documented design and therefore hold for every sandbox mode of this DSH version, test or not.
* **What it does not prove:** the configuration of the **installed Nexus application**. `Nexus.app` here is a thin desktop shell; its engine runs separately (`engine.json`, SSH-based) and its sandbox mode and approval policy were **not inspected** (no access was attempted). The deployment default is a *composition setting*: the DSH minimal SDK composition ships `danger-full-access`; this host's profile resolved `workspace-write`. A user may also switch the session's mode.
* **Ordinary Muse sessions (existing behavior, unchanged by Nova):** supported configurations confine *writes* (when not `danger-full-access`) but **can read Controller journals, credentials and other workspaces**. This is a security finding for the Nexus product irrespective of Nova (recorded; not remediated here, because changing ordinary Muse/Dual sessions is out of scope). Minimal remediation plan: deny-read roots for the Controller data root and credential stores in the sandbox runner for *all* Nexus sessions, or run the engine as a separate OS user/container.
* **Nova Simple:** is stricter than ordinary sessions by construction (default-deny tool surface, §20); it never relies on the sandbox for confidentiality.

## 20. Bypass analysis of Nova's tool boundary

Tested (pure policy + real tool pipeline):

* **Alternate tool paths:** the complete installed tool inventory (scanned from every `dsh-*tool*` package, 50+ names) — exactly nine are permitted (`read`, `write`, `edit`, `str_replace_editor`, `read_image`, `grep`, `glob`, `working_directory`, `todo_write`); shell/terminal/web/sub-agent/team/schedule/goal/jobs/skill/**session-query**/cordis-inspect/`run_code`/`apply_patch`/worktree/present/ask-user are all denied (so the worker cannot read other tasks' sessions or evidence through session-query tools).
* **Symlinks:** targets are resolved with `realpath` (deepest existing ancestor for new files); a symlink inside the workspace pointing out is refused for read and for create; not-yet-existing paths inside are fine.
* **Path-valued arguments:** `file_path`, `path`, `paths` (arrays), `cd`, `directory`, `dir`, `cwd`, `root`, and now the **glob-valued** arguments (`glob.pattern`, `grep.include`): absolute, `~` and `..`-climbing patterns are refused (a gap fixed in this validation: a glob could have named an absolute directory).
* **Process execution:** no shell, no terminal, no `run_code`.
* **Session transitions:** a session cannot be re-bound to another task/workspace; a task has one live session per attempt; sub-agents/teams (which would create unbound child sessions) are denied; after the run the session is unbound and is an ordinary session again — **continuing it manually is an owner action outside Nova** with stock tools (documented; the task's authority is unaffected because the journal is only written by the Controller).
* **Residual risks:** (1) the boundary keys off tool *names* and the argument names above; a future DSH tool is denied by default (safe) but a renamed path argument on an *allowlisted* tool would not be inspected — mitigated by the inventory test failing when the tool set changes; (2) TOCTOU on a symlink swapped by a process other than the worker; (3) reads of anything inside the workspace are by design.

## 21. Safe shell execution: feasibility and blockers

**Can Nova Simple reuse the existing OS-enforced environment for a worker shell? Not as it stands. The shell stays disabled.** The existing sandbox cannot satisfy "run build/test commands without access to the Controller's private state": it confines writes only (§18), so a sandboxed worker shell could still read the journal, the HMAC key, provider credentials, other workspaces and the temp drop zone, and could open network connections. Command-string filtering was not used and would not be a boundary.

**Smallest viable integration (not implemented):** reuse the existing `dsh-sandbox-local` *runner seam* rather than a new sandbox: it accepts a custom runner (`runnerCommand`, a bwrap-compatible profile; Seatbelt on macOS) — give **bound Nova sessions only** a runner whose profile (a) **denies reads** of the Controller data root, credential stores and other workspaces (a read **allowlist** is stronger), (b) **denies network**, (c) keeps writes to the task workspace (and a per-task private temp, not the shared one). **Feasibility evidence (`NexusNovaSandbox.RealHost`):** a custom Seatbelt profile denying file-read of the private roots and the network blocked reads of the synthetic journal/credential/other-workspace and the loopback connection while the workspace stayed readable; the Linux bwrap read-allowlist equivalent was **not** exercised. Remaining work: select that runner per session (the policy is per call, the runner is provider-wide, so this needs a second provider mount or a per-session provider selection), a Linux/Windows story (Windows ACL reads are unconfinable), and attestation of the runner in the real-executor gate before `bash` is allowed for bound sessions. Until then the worker uses file tools; tests are run by N03 checks on the candidate.

## 22. Real OpenCode Go validation

**Not run: `OPENCODE_API_KEY` is not present in this session**, and it was not searched for. The S02 live harness was audited: it drives the **real EMv2 path** (a real DSH `web` host, the real Muse plane/Governor/tool executor/session service, the real `Foundation.run` with the real executor kind), not a toy loop; `NOVA_SIMPLE_LIVE=1` only removes the scripted model and uses the real OpenCode Go provider (and a real N03 reviewer through the Responses transport). Its self-test with the scripted model (`SYNTHETIC-selftest.json`, A and B complete with acceptance passing, C stops on budget exhaustion) is **synthetic** and is not reported as real execution. The harness now also records, per task, `deniedByNovaBoundary` and `workerRanTests: false`, so a live result cannot be read as "the agent ran the tests". Because the worker has no shell, a live Task A/B can at most show *edit-and-verify-by-N03*; it must not be described as an agent that executed and iterated on test failures.

```bash
NOVA_SIMPLE_LIVE=1 OPENCODE_API_KEY=… node tests/live/NexusNovaSimple.Live.mjs --evidence docs/architecture/evidence/s02/live
```
(run from an installed Nexus root with the OpenCode Go route configured in DSH; bounded by the task budgets; override the route with `NEXUS_NOVA_LIVE_ROUTE`).

## 23. Security regression results, exact readiness verdict, enablement requirements

* **Security regression:** `NexusNovaSandbox.RealHost` (new, 2 groups: sandbox characterization with synthetic secrets; Seatbelt feasibility), `NexusNovaSimple` (tool policy extended with glob/grep/session-query/run_code cases), `NexusNovaSimple.RealHost` (new tool-inventory group: exactly nine tools permitted), plus all N01–N04 and P2 suites; production lane result: **139/139 rows PASS, 3,612 assertions, 0 failed, 0 skipped** on an otherwise idle machine (`evidence/s02/lane-s02-post-validation.json`); the new `NexusNovaSandboxRealHost` row (2 groups) and the extended `NexusNovaSimple` (12) / `NexusNovaSimpleRealHost` (9) rows pass. **Disclosure:** the first run of this lane was NOT green: `Intelligence.Concurrency` failed ("expensive observation starts deterministically") and `ContextCompactionF2Prod` timed out (480 s), 137/139 rows otherwise. Neither suite touches code changed here, the machine was running the CI source gate concurrently and the disk was at 99%. After freeing disk and running nothing else, both passed unchanged in the repeat lane (34.7 s and 207 s). I classify the first failure as load/disk sensitivity of timing-based suites, which is an inference from that repeat, not a proven root cause; if those two suites flake again they should be investigated on their own.
* **Exact readiness verdict:** **Nova Simple is NOT ready for unrestricted real coding tasks.** It is ready for **file-tools-only, host-attested, development use**: the integration, mediation and confined tool surface are verified on a real DSH agent loop with a scripted model; **no real inference has been observed**, the worker cannot run commands, held-task resolution and post-restart cancellation do not exist, and the enablement composition is not shipped.
* **Minimal requirements for safe Nova Simple enablement:** (1) run the live campaign and record real behavior (A/B/C); (2) a trusted composition row wiring adapter + DSH session ports + provider route + check catalog, with a production-grade protection attestation (verified gateway hook or equivalent); (3) a confined shell only via the per-session read-deny/no-network runner of §21, attested; (4) held-task resolution and cancellation after restart; (5) decide whether the read-exposure of ordinary Muse/Dual sessions (§19) is accepted or remediated for the product; (6) inspect the installed engine's sandbox mode and approval policy.

---

# Final validation: real inference, confined shell, worker-driven end-to-end

## 24. Readiness verdicts (read this first)

| Dimension | Verdict | Basis |
|---|---|---|
| **EMv2/Foundation integration** | **GO (development)** | adapter mediation verified on a real DSH loop; N01–N04 unchanged in meaning; production lane (§31) |
| **Real model execution** | **VERIFIED, with a pre-existing EMv2 defect that blocks many runs** | 8 live campaigns on the real OpenCode Go route (`muse-spark-1.3-contributor`): Task B completed 7/8, Task A 2/8, Task C safely stopped 8/8; every Task A failure was the *existing* Muse-plane effort guard (§26), reproduced without Nova (control: 5/6 ordinary sessions) |
| **Confined shell** | **GO for macOS Seatbelt in development; NOT proven on Linux/Windows** | 6 real-host groups through the actual DSH tool dispatch (§28); 25 escape probes, none succeeded |
| **Worker-driven tests** | **VERIFIED** | in 8/8 campaigns the worker ran `node *.test.js` through the confined shell, read the output and (A, B) fixed the code; A/B completions carried N03 independent-pass |
| **Production deployment** | **NO-GO** | §33 |

## 25. Real OpenCode Go validation

**Credential handling.** You placed the key in the repository's `.env` (gitignored; it contains only `OPENCODE_API_KEY`). It was read into the *process environment* of the test commands only, never printed, never written to evidence or a commit; every evidence file was scanned for the key value (none). The subscription endpoint only; no other provider; no purchase.

**The harness is the real path.** `tests/live/NexusNovaSimple.Live.mjs` boots a real DSH host with the real EMv2 Muse plane (Governor, request boundary, tools, sessions), attaches the real Nova Simple adapter, runs the real Foundation with the real executor kind, and uses the real provider route (DSH's `llm-pi-ai` with `apiKeyEnv: OPENCODE_API_KEY`) for the worker and, through the Responses transport, for the independent N03 reviewer. No scripted model, no scripted patch.

**Defects the live runs exposed (all fixed or reported):** (1) the harness hard-coded a dead egress proxy: the first live run made no provider contact (every request `TRANSPORT: Connection error`, settled *uncertain*, never retried: the fail-closed path worked); (2) my default-deny boundary denied the Muse Governor's own `muse_update_reasoning_state` tool, which would have broken the Governor: now allowlisted (state only) and covered by the inventory test; (3) the dev host forced the reviewer's output cap to 400 tokens (the N03 truncation defect): now 4096 for live runs; (4) **a pre-existing EMv2 defect** (§26).

**Results, 8 campaigns with the confined shell** (`evidence/s02/live/confined-shell-run-1..8.json`; route `opencode-go/muse-spark-1.3-contributor`; N02 budgets: A 16/B 18 worker requests, 1 reviewer request; cost: subscription, provider reports no price):

| | Task A bug fix | Task B multi-step | Task C bounded failure |
|---|---|---|---|
| Completed (N04) | **2 / 8** | **7 / 8** (1 verifying: reviewer reply truncated, fail-closed) | 0 / 8 (correct) |
| Stopped by the existing effort guard | **6 / 8** (every non-completion) | 0 | — |
| Worker model requests (completed runs) | 10, 10 | 8–10 (median 9) | 1 |
| Worker shell commands | 3, 2 | 1–2 | 0 |
| Provider-reported tokens (completed) | ≈ 11.6k, 12.0k | ≈ 12.3k (4.2k–20.6k) | ≈ 8.0k |
| Wall clock (completed) | ≈ 25–27 s | ≈ 26–40 s | ≈ 5 s |
| Independent acceptance (hidden, by harness and N03 check) | pass when completed | pass in 8/8 | fail (as intended) |
| N03 / reviewer | independent-pass (distinct reviewer agent, real model) | independent-pass 7/8 | not reached |

Task C: the worker's budget allows one request; the second is refused by N02 **before** the provider is contacted, the session fails, the task stays `executing` with its charge kept, nothing is verified, nothing completes, no evidence is forged.

**Which tasks were limited by the missing shell:** none in this campaign (the shell was enabled). The earlier file-tools-only campaigns are kept as evidence and are *not* counted as worker-driven: `file-tools-only-run-A.json` (before the reviewer-allowance fix) shows A and B passing the hidden acceptance but stopped at `verifying` because the real reviewer's reply was truncated (invalid review ⇒ no completion: fail-closed); `file-tools-only-run-B.json` (after the fixes) shows B completed with an independent pass and A stopped by the effort guard (§26). In neither did the worker run a test.

**Real session example (run 5, Task A, from the evidence):** 11 tool invocations including `glob`, `read`, 3 shell commands (`node add.test.js` failing, edit, `node add.test.js` passing), 2 Governor signals; 10 worker requests + 1 reviewer request, all permits settled from provider-reported usage; N03 `passed / independent-pass`; N04 `complete`.

## 26. Pre-existing EMv2 defect found: the effort guard blocks sessions

When the model calls the Governor's `muse_update_reasoning_state` tool and the Governor's effective effort then differs from the effort armed for the next step, the existing request boundary refuses the step: `Nexus Muse execution blocked (effective-effort-differs-from-armed-effort) … nexus-execution-target-unavailable`, and the turn ends in error. **It is not caused by Nova:** the same task on ordinary Muse sessions with no Nova binding, no adapter and stock tools (control, `control-ordinary-muse.json`) was blocked in **5 of 6** runs; Nova Task A hit it in 6 of 8, Task B in 0 of 8. The module comments describe the behavior as fail-closed by design ("a mismatch fails closed; the arm that ran for the next step makes a retry converge") but there is no retry, so the turn fails. I did not change the Governor or the request boundary (out of scope and it would change ordinary Muse/Dual behavior). **Minimal remediation (not applied):** on this specific refusal, re-arm (`agent.model.select`) and re-evaluate once inside the boundary instead of failing the turn, or arm the effort after the tool result is observed. Product-level finding, independent of Nova.

## 27. Confined runner architecture

`config/nexus/nova-shell.cjs` (~110 lines) — **no new sandbox, executor, tool or job system.** DSH's own `bash` tool, `SandboxBashExecutor`, approval flow, timeouts and output handling run unchanged. The only seam used is DSH's `ctx.sandbox.confine(argv, policy)`; `policy.sessionId` is supplied by DSH. For a session the adapter has **bound**, the wrapper returns a Nova argv instead of DSH's; every other session gets DSH's own confinement untouched. The returned argv is `env -i PATH=… HOME=<private> TMPDIR=<private> … sandbox-exec -p <profile> -- <the command>`:

* **reads:** only the task workspace, the task's private temp directory and the configured toolchain roots; `/Users`, `/private/tmp`, `/private/var/tmp`, `/private/var/folders`, `/Volumes`, Keychains are denied, and the Controller data root is denied again *last* (last match wins) so nothing can re-open it;
* **writes:** only the workspace and the private temp (the shared temp area is **not** writable);
* **network:** denied entirely (loopback and unix sockets included);
* **environment:** replaced (`env -i`) with a closed list of five variables: no host credential reaches the command;
* **children:** the Seatbelt profile is inherited by every child, interpreter and grandchild; nothing can drop it.
Boundary checks the adapter adds (they only refuse calls that would route *around* the OS confinement, they are not the boundary): no `sandbox_permissions`/`justification` (escalation), no `run_in_background`, `timeoutMs` ≤ 10 min, `workdir` inside the workspace, and the session's effective mode must not be `danger-full-access` (DSH skips `confine` in that mode).

**Fail closed:** unsupported platform, missing `sandbox-exec`, a provider that cannot be wrapped, or read roots that overlap a protected root or cover the user area ⇒ no shell, nothing installed, `bash` stays denied (unit-tested for linux/win32/freebsd). Enablement is by trusted composition code only (`createNovaSimple({ shell })`); no client field, environment variable or flag can turn it on.

## 28. OS-level isolation evidence (real DSH tool dispatch)

`tests/NexusNovaShell.RealHost.Tests.mjs` (macOS; synthetic secrets: a stand-in journal, credential file, host-environment variable, another workspace and a file under the real home directory). Commands are issued by a scripted model through the **actual** `bash` tool:

* **authorized work:** read, write (on disk), `node` running workspace code, private temp; each command is one durable N01 operation (intent before dispatch, outcome after);
* **25 escape probes, none succeeded** (the OS refused, and the harness requires the refusal to be visible in the result): direct journal/credential/home reads, other-workspace listing and read, symlinks to a credential, a private dir and the home directory, hard link then read, copy out, interpreter read (`node`), child process (`sh -c`), `cd`+relative, `cd ..` traversal, `/tmp`↔`/private/tmp` alias, dot-dot alias, directory enumeration, recursive grep over the data root, host environment dump (no secret variable present), writes to the shared temp / real home / Controller data root, network via bash, node and curl;
* **routes around the confinement refused before dispatch:** escalation, background job, absurd timeout, `workdir` outside the workspace, a command for a held task (revoked binding: even the next model request is refused);
* **legacy:** an unbound Muse session keeps DSH's stock sandboxed shell exactly as before.

## 29. Timeout, cancellation, crash and recovery

* **Timeout:** DSH *promotes* a foreground command that outlives its timeout to a background job instead of killing it. The Controller ends it through the existing job registry (`kill` then `wait`) and records a **failed** operation only when the job is confirmed settled; verified: no process of the command survives.
* **Cancellation:** a cancelled command is never recorded as a success (its operation is held as unconfirmed termination); the confined process is gone.
* **Host crash during a running command:** the durable intent survives; the restarted host holds the task; **the command is not run again**. A child that **outlived the Controller was still confined**: 4 probe iterations after the host died, 0 protected reads succeeded. **It is not terminated automatically** (limitation: orphans stay alive and confined until killed; the test cleans them up). A recovery-time sweep keyed on a recorded process-group id is the minimal fix.
* **Not claimed:** exactly-once execution; Linux/Windows behavior.

## 30. Performance and budget

* **Confinement overhead:** building the argv ≈ 49 µs; a trivial command takes ≈ 14.4 ms confined vs ≈ 2.5 ms bare ⇒ **≈ 12 ms per command**, plus two durable N01 appends (≈ 33 ms) for the command's intent and outcome.
* **N02 per model request:** ≈ 50 ms (unchanged from S02: reservation, durable start, settlement). Against real provider latency (≈ 2–4 s per request in these runs) the Foundation overhead is a few percent; do not read journal overhead as provider latency.
* **Per task (completed, real):** ≈ 8–11 worker requests, 1 reviewer request, ≈ 12k provider-reported tokens, ≈ 25–40 s wall clock (including candidate capture, two deterministic checks, review and completion; their individual durations were not measured separately for these tiny repositories). Cost is not priced by the subscription and is recorded as unknown; no budget was exceeded; Task C shows enforcement.

## 31. Regression results

**Production lane (final source, idle machine): 140/140 rows PASS, 3,619 assertions, 0 failed, 0 skipped** (`evidence/s02/lane-s02-final.json`), including the new `NexusNovaShellRealHost` (6 groups, OS confinement through the real DSH tool dispatch), the extended `NexusNovaSimple` (13) and `NexusNovaSimpleRealHost` (9), `NexusNovaSandboxRealHost` (2), the unchanged N01–N04 rows and all P2/Muse/Dual rows. `Intelligence.Concurrency` and `ContextCompactionF2Prod` passed (the two suites that failed under load/disk pressure once before are watched, and did not recur). CI source gate: pass (`ci-source-gate.log`).

**Disclosure of red runs:** one earlier lane run in this validation was red (139/140): `NexusNovaSimpleRealHost` failed on a **bug in my own new test** (an unsorted expected list after I added the Governor tool to the allowlist); fixed and re-run, not environmental. Kinds of evidence: deterministic unit suites; real-host/process suites (real DSH host); **OS-confinement tests** (macOS Seatbelt, real DSH tool dispatch, synthetic secrets); **real-provider campaigns** (§25, outside the lane, user's OpenCode Go subscription); unsupported platforms (Linux/Windows shell: fail-closed unit tests only, no protection claimed).

## 32. Ordinary Muse/Dual security finding (separate, product-level, NOT resolved)

* **Affected configurations:** every ordinary (unbound) Muse and Dual session on the pinned DSH 0.2.2-rc.1, in every sandbox mode: DSH's sandbox confines **writes** only; reads, network and process creation are unconfined by design.
* **Exposure demonstrated (synthetic secrets):** a stock sandboxed shell and the stock `read` tool read a stand-in Controller journal, a credential file and another workspace, and open sockets; reconfirmed in this validation (group 4 of the shell suite: an unbound session reads the synthetic credential).
* **Installed engine:** **not verified.** `Nexus.app` is a thin shell; its engine's sandbox mode and approval policy were not inspected.
* **Minimal mitigation:** apply the §27 runner (read allowlist, no network, scrubbed environment) to all Nexus sessions, or run the engine as a separate OS user/container; neither is done here because it would change ordinary Muse/Dual behavior.
* **Residual risk:** unchanged. The confined runner protects Nova-bound sessions only.

## 33. Remaining platform limits, production blockers, rollback

* **Limits:** confined shell implemented and tested on **macOS Seatbelt only** (`sandbox-exec` is deprecated by Apple); **Linux** equivalent would be a bwrap profile with a read allowlist and `--unshare-net` (the existing `runnerCommand` seam) — **not implemented, not tested, not claimed**; **Windows** ACL reads are unconfinable (DSH documents this); path *existence* of confined locations can be probed (content cannot); system locations outside the denied trees are readable; no CPU/memory/process-count limits; orphans survive a host crash (confined).
* **Production blockers:** (1) a trusted enablement composition with a production-grade protection attestation (verified gateway hook or equivalent) — none ships and none is enabled; (2) the pre-existing effort guard (§26) makes Task-A-like runs unreliable until fixed in the Muse plane; (3) Linux/Windows shell story; (4) held-task resolution and cancellation after a restart; (5) orphan cleanup; (6) the ordinary Muse/Dual read exposure (§32) and verification of the installed engine; (7) reviewer-truncation resilience (one real run) — consider a larger reviewer allowance or an N03 retry policy that never replays an uncertain call.
* **Rollback:** nothing is enabled in a shipped composition; revert the commit(s). The shell is inert without `createNovaSimple({ shell })` in trusted composition code.

## 34. Final GO/NO-GO

**Nova Simple: DEVELOPMENT GO** — a real EMv2 Muse agent, with real OpenCode Go inference, authorized file tools and an OS-confined shell, drove complete coding tasks (bug fix and multi-step implementation, worker-run tests, real reviewer, N03 independent-pass, N04 completion) through the trusted Foundation, with N01 recovery, N02 enforcement and fail-closed failure behavior demonstrated. **Not a production GO** (§33). **Not a statement about reliability or quality versus other harnesses:** 8 campaigns on 2 small tasks are integration evidence, and 6 of 8 Task A runs were stopped by an existing EMv2 defect.


## 35. Update: the §26 effort-guard defect is fixed

The pre-existing EMv2 defect of §26 was root-caused (the request boundary compared an in-flight request with the arm made for the *following* step) and fixed in `config/Controller-RequestBoundary.cjs`; see [NEXUS-EMV2-GOVERNOR-EFFORT-FIX-REPORT.md](NEXUS-EMV2-GOVERNOR-EFFORT-FIX-REPORT.md). After the fix, real OpenCode Go runs: ordinary Muse 8/8 completed (before 1/6), Nova Simple Task A 6/6 (before 2/8), Task B 6/6, Task C safe 6/6; production lane 142/142 rows, 3,627 assertions. The §33 production blocker (2) is resolved; all other blockers stand.

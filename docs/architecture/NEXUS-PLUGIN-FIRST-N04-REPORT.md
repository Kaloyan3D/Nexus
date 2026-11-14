# Nexus Nova — P3 / N04: Trusted Controller Integration

**Branch** `work/nova-n04` (from `feature/nexus-nova-p3-foundation` at `8436a034`, which contains N01, N02 and the N03 reviewer-integration fix). Local only; not pushed, not merged. Production DSH is untouched, the installed Nexus app is untouched, and the shipped host composition still never enables Nova.

**N04 verdict: GO** for the Foundation integration: N01, N02 and N03 operate together behind the real Controller core and the shared Task API, with verified admission, budgets, evidence, independent review, recovery and an authoritative, durable completion decision. Three things are stated plainly rather than hidden: (1) the N04 live OpenCode Go campaign was **not run** in this session (no `OPENCODE_API_KEY` in the environment; §10), (2) nothing Nova-owned is enabled in the shipped host — enablement is a deliberate, trusted-code act that a later phase must add (§13, §17), and (3) the execution step is synthetic and gated to isolated test processes, so this proves the Foundation, not Nova agent execution.

## 1. Controller integration architecture

```
GUI (/nexus/tasks/v1/<op>)      CLI route (authenticated IPC nexus-task-ipc/1)
        └───────────── same envelope validator, same principal definition ─────────────┐
                                                                                        ▼
                               Shared Task API  (config/nexus/task-api.cjs)
                               capability gate → enabled? → input validation → workspace authorization
                                                                                        ▼
                               Trusted Controller core  (config/nexus/controller.cjs)
                               host ownership lock + generation fence (P2, unchanged)
                                                                                        ▼
                               Nova Foundation service  (config/nexus/nova-foundation.cjs)  [NEW glue, no state]
                               per-task exclusive operation, revision CAS, resumable steps
        ┌───────────────────────────┬──────────────────────────────┬─────────────────────────────┐
        ▼                           ▼                              ▼                             ▼
  N01 task-store              N02 admission/budget          N03 snapshot/verify/review    completion-policy [NEW]
  (the only lifecycle         (permits are N01 effects)     (evidence is N01 evidence)    (pure; enforced by the
   and journal authority)                                                                  N01 reducer)
```

* **Nothing new holds state.** `nova-foundation` constructs the N01 store (fence = the P2 lock via the existing `fenceFromCore`), the N02 engine and the N03 verifier/reviewer, and orchestrates them. There is no second lifecycle, journal, budget ledger or verification engine.
* **Startup/ownership.** The store opens lazily and only while the Controller holds the installation lock (`setOwnership(held)` triggers it). On open it runs one ordered recovery (`admission.recover` → which drives the journal's own recovery → `verifier.recover`). Host loses the lock or a newer generation appears → every Nova read and write refuses with `HOST_NOT_READY`.
* **Enablement.** The Foundation exists only if trusted host code passes `nova: { enabled: true, … }` when it creates the core. `createControllerCore` in the shipped host plugin never does, so `core.nova` is `undefined`, every Nova operation answers `REQUIRED_CAPABILITY_UNAVAILABLE / nova-foundation-disabled`, a Nova id answers `MODE_UNAVAILABLE` exactly as before, and no Nova state is created (test group 1).

## 2. Existing versus newly implemented integration points

| Area | Existing (reused unchanged) | New in N04 |
|---|---|---|
| Authority | P2 host lock + generation, `epoch.json` fence, `fenceFromCore` | — |
| Task identity/journal | N01 `createTask/openAttempt/registerCandidate/transition/effects/evidence`, idempotent receipts, revision + exact-attempt CAS | journal record `completion_decided` (the only way into `ready_to_complete`/`complete`); `task_created` now also stores the bounded `request`; view `completion`/`request` |
| Admission/budget | N02 `allocate/admit/begin/settle/recover/status`, single-use HMAC permits | none (called, not modified) |
| Verification/review | N03 `captureCandidate/plan/runCheck/finalize/overrideReview/recover`, reviewer through N02 | `snapshot.workspaceDigest` (read-only freshness digest) |
| Policy | N01 reserved states; N03 PASS invariant | `completion-policy.cjs`, evaluated by the Controller **and** the reducer |
| Controller/API | P2 `task-api`, IPC server, GUI task route, principals | `nova-foundation.cjs`; 5 operations `novaSubmit/novaRun/novaVerify/novaOverride/novaComplete`; Nova ids served by `getStatus/getResult/follow`; one shared `localOwnerPrincipal(via)`; capability `nova:operate` |
| GUI route | `/nexus/tasks/v1` handler inline in the host plugin | the same handler extracted unchanged into exported `createGuiTaskHandler` (mounted by the plugin, and driven over HTTP in tests) |
| Execution gate | — | `executorGate`: the only accepted executor kind is the synthetic test stand-in, only in an isolated process |
| Tests | N01–N03 suites | `NexusNovaController` (18 groups), `NexusNovaController.RealProcess` (5), `NexusNovaBoundary.RealHost` (3, real DSH host), harness, live harness; two module-list assertions in N02/N03 tests extended by `completion-policy.cjs` |

Not changed: `admission.cjs`, `budget.cjs`, `model-eligibility.cjs`, `model-call-adapter.cjs`, `verification.cjs`, `review.cjs`, legacy `TaskController`, managed intake/broker, gateway policy, strategies (Muse, Dual), the CLI binary and its contract, installed app and production DSH.

## 3. Task authority and mutation boundaries

* **Who can mutate.** Only the Task API, only for a host-derived `local-owner` principal carrying `nova:operate` (IPC and GUI), only when the Foundation is enabled. The caller identity comes from the transport; the IPC/GUI envelope validators reject client-supplied principals, unknown fields and unknown operations. Inside the service every journal write uses the `internal` principal, which no client, plugin, agent or renderer can obtain; the store rejects any other writer (tested with `undefined`, a read-grant owner and a plugin principal).
* **Read** uses `tasks:read`; workspace authorization is re-resolved on every request through the existing authorizer and a foreign workspace is concealed (`NOT_FOUND`).
* **Revision CAS.** Every mutation takes a decimal `expectedRevision`; a stale value is `STALE_ACTION` with the current revision. Inside, steps use N01's exact task-revision and attempt-revision CAS.
* **One mutation per task at a time** (`TASK_BUSY`, retryable); a second caller never interleaves.
* **Not exposed:** no operation writes the journal, mints a permit, records evidence, settles budget or decides a verdict; there is no cancel/repair/resolve operation (see §13).
* **Legacy isolation:** `cancel`, `continueTask`, `respond` refuse Nova tasks; legacy/managed ids are never routed to Nova; a Nova run leaves the TaskController ledger and the binding store byte-identical.

### 3a. Synthetic execution is not reachable from any public client

`novaRun` takes only `taskId` and `expectedRevision`. It has no field through which a client could supply an executor, a result, evidence, a permit, an effect, a summary, a prompt or files: every such field is `USAGE` through the Task API, the GUI principal and the IPC socket (tested per field, per route, for `novaRun/Verify/Complete/Override`), and a plugin or read-only principal gets `AUTH_REQUIRED`. The executor and provider transport come only from the trusted host's `nova` option; the execution effect (`workspace-execution`) is written by the Controller with the internal principal, after an N02 permit admitted and settled the model call, bound to that permit id, and labelled `executorKind: synthetic-test` (status `execution.synthetic: true`, `hello.nova.executor`).

`run` additionally refuses (zero provider calls, zero effects, zero permits, no state change; verified per case) unless **all** hold: an executor and transport are configured; `executorKind` is the synthetic test kind (**no production kind exists in this build**); the process environment carries the isolation marker `NEXUS_NOVA_SYNTHETIC_EXECUTOR=isolated-test`; and the data root is under the OS temp directory. Without an executor `verify` has no execution effect to verify (`EXECUTION_NOT_RECORDED`). This is a guard against accidental enablement by trusted code, not a boundary against code running with the host's privileges. The shipped host never enables the Foundation at all (§1; real-host proof in §9).

## 4. Actual end-to-end lifecycle evidence

Group 2 (`NexusNovaController`) and group 1 of `…RealProcess` drive the lifecycle through the authenticated IPC socket (a real separate host process in the latter, with the real kernel lock and real HTTP provider requests):

`novaSubmit` (task + attempt + three budgets: controller root, engineer, reviewer) → `novaRun` (N02 admission, single-use permit, provider call, durable `workspace-execution` intent, synthetic controlled executor, durable outcome) → `novaVerify` (capture → `candidate_frozen` → `verifying` → plan with `candidate-integrity` + catalog `unit` + required independent review → checks on a hash-verified materialization → review through N02 → verdict → `reviewing_or_exempt`) → `novaComplete` (policy → `ready_to_complete` → `complete`).

Observed: `verdict passed / independent-pass`, status `verifying` (not completed) until `novaComplete`, then `completed`, attempt closed; **two** provider calls with **two** settled permits; engineer ledger `reportedTokens 130`; journal intact; evidence trusted-only (0 agent claims); the same state is reproduced by replaying the journal from disk and by a restarted host process.

## 5. GUI / CLI entry points: shared-API parity versus real entry-point coverage

Distinguished explicitly:

* **Shared Task API parity** (in-process, group 13): identical operations through the `gui` and `ipc` principals give identical state, verdicts, policy decisions, budget accounting, provider-call counts and machine-readable errors across success, defect, reviewer-only defect and budget refusal. Both transports take their principal from the single `taskApi.localOwnerPrincipal(via)` and validate with the same `ipc.validateRequest`.
* **Real GUI HTTP handler with the Foundation enabled** (group 16): the GUI route logic was extracted unchanged into the exported `createGuiTaskHandler`, which the host plugin mounts (asserted) and the test serves over a real HTTP socket with a fake admission gate: no cookie → 401, wrong method → 405, bad JSON/forged principal/unknown operation → `USAGE`, full submit→run→verify→complete works over HTTP and equals the IPC route's outcome.
* **Real production-composition host** (`NexusNovaBoundary.RealHost`, pinned DSH 0.2.2, real IPC, real `nexus` CLI entry point, real GUI route behind the launch-token cookie): every Nova operation is refused with `nova-foundation-disabled` over GUI HTTP and IPC; a Nova id is `MODE_UNAVAILABLE` through the GUI; unknown/forged/result-carrying requests are `USAGE`; unadmitted requests are 401; the CLI has no `nova` command (usage error, non-zero exit) and cannot even address a Nova id (`nexus status nv_…` → `USAGE`, exit 2); `hello` does not advertise Nova and `listModes` shows no Nova mode; managed `submit` is still refused by the same host; no `data/nexus/nova` directory, intake record or model traffic is created.
* **Not built and not claimed:** no `nexus nova …` CLI commands (they would extend the v1 CLI contract for a service the shipped host never enables), no GUI panel (`ui/nexus-controller/lib/index.js` unchanged), and no real-host run of the **enabled** Foundation through the CLI binary or the DSH web server — that needs an enablement path that deliberately does not exist yet. The enabled path is covered at the real handler (HTTP), real IPC server/client and real host process (lock, SIGKILL) levels instead.

## 6. Completion policy and failure behavior

A verification PASS is evidence, not completion. `completion-policy.evaluate` (pure) allows `ready` (from `reviewing_or_exempt`) and then `complete` (from `ready_to_complete`) only if **all** hold, reporting every failed rule:

lifecycle state correct and not held · current attempt open and owning the candidate · plan's snapshot equals the candidate's · latest plan of that candidate has a **final PASS** · every required check has exactly one **trusted**, candidate- and attempt-bound PASS result (agent claims never count) · a required review is an independent pass (reviewer ≠ implementer) or an authorized operator override, **matching the verdict's recorded disposition** · no effect held, uncertain, conflicting or in flight.

The store evaluates it itself (callers cannot pass an outcome: `COMPLETION_DENIED` + reasons) and the **reducer re-evaluates it on every append and replay**, so a hand-built journal that "completes" a task is `corrupt` (tested). Beyond the journal, the Controller also requires: the stored snapshot still verifies, and the **workspace still digests to the verified snapshot** (read-only `workspaceDigest`); drift, an extra file or a corrupted blob deny completion without changing state.

Failure behavior (all tested): failed deterministic check → `repair_pending`/status `failed`; reviewer-only defect → failed; prose/wrong-candidate/wrong-snapshot/unavailable review → awaiting resolution, completion denied; interrupted verification or uncertain effect → `held`; a reviewer FAIL cannot be overridden; an override is accepted only for an **unavailable or invalid** review, is attributed to the host-derived identity (`local-owner:ipc|gui`), is recorded as `operator-override`, shows `independent:false`, and is never an independent pass.

## 7. N01 / N02 / N03 reuse and compatibility

N01: still the only lifecycle authority; new record type is additive to the same hash chain; old journals replay unchanged (`request` absent → `null`). N02: permits, budgets, ledger, recovery used as built (the Controller calls `admission.recover`, which already orders journal recovery correctly); a never-started reservation is released on restart and the lost result is paid for again on re-run, an unsettled execution effect holds. N03: capture/checks/review/verdict used as built; verification of a failed task closes the attempt (`repair_pending`) via the existing transition. All N01/N02/N03 suites pass unchanged except one assertion each extended with `completion-policy.cjs` in the "loads only N0x modules" isolation checks.

## 8. Crash, concurrency and restart results

* **Concurrency (in-process and two real IPC connections):** exactly one `novaRun`/`novaVerify`/`novaComplete` wins per task revision, others `TASK_BUSY`/`STALE_ACTION`; one provider request; one completion decision; two writers on one journal revision cannot both commit.
* **Crash points (in-process simulated crash + restart as a new host generation):** after admission → no provider call, reservation released, re-run allowed; after model → re-run admitted as a new, charged call (260 tokens charged, nothing uncertain); execution intent / before settle → `held`, never re-run, never complete; after capture / checks / review / verdict → resume with no second capture, check or review call; between ready and complete → durable `ready_to_complete`, completion finishes.
* **Real SIGKILL of a host process** (real lock, real HTTP provider): between checks and review, after review before verdict, between ready and complete → restarted host never reports completion, resumes with at most one reviewer request in total and completes; after execution intent → `held/uncertain`, ledger `reportedTokens 130` preserved, nothing re-run, provider saw exactly one engineer request.
* **Host generation / ownership:** a newer generation supersedes an older host (older refuses with `HOST_NOT_READY`, state unchanged); a host that lost the lock refuses reads and writes; a contender process cannot acquire the lock and its Nova operations refuse.
* **Unknown outcomes:** engineer call dropped after start, reviewer call dropped, executor throwing mid-write → held, charged, never retried, never complete.

## 9. Security and gateway boundary verification

Real-host proof (`NexusNovaBoundary.RealHost`, §5) shows the production composition exposes no way to run Nova. Standard unpatched DSH still refuses managed submission: `submit` answers `REQUIRED_CAPABILITY_UNAVAILABLE` with and without the Foundation enabled, `refusedOperations` is unchanged, enabling Nova changes neither `admission.state` nor the activation problem list, and the P2 gateway/host-enforcement/owner-peer/real-host suites run unchanged in the production lane (§11). No production DSH patch, no new gateway hook, no authorization bypass. Threat model unchanged and **not extended**: a same-privilege local process that edits journal or snapshot files is **detected** (hash chain, reducer policy re-check, snapshot digest) but not prevented; verification commands run with host privileges in a verified copy (no sandbox); the two-pass capture is not an atomic filesystem snapshot under arbitrary concurrent writers.

## 10. Real OpenCode Go integration results

**Not run.** `OPENCODE_API_KEY` is not present in this session's environment; the harness reads it only from there and nothing was searched for elsewhere. `tests/live/NexusNovaController.Live.cjs` runs the integrated lifecycle through the real Controller core and Task API with **real** engineer and reviewer model calls, a synthetic executor, one correct and one defective candidate (2 calls each) and a zero-call budget refusal (≤5 requests, 2048-token caps, subscription endpoint only), and records whether each reviewer verdict was appropriate. Verified only against a synthetic local endpoint (`evidence/n04/live-harness-selftest/SYNTHETIC-endpoint-selftest.json` — proves harness logic, not provider behavior). N03's operator-run live reviewer campaign (valid PASS for a correct and valid FAIL for a defective candidate, zero-call refusal) remains the provider evidence for the reviewer path; it is separate from N04's synthetic evidence. To run:

```bash
OPENCODE_API_KEY=… node tests/live/NexusNovaController.Live.cjs --evidence docs/architecture/evidence/n04/live
```

## 11. Complete regression results

Final source (`work/nova-n04`), same `lane.sh` procedure as N01–N03 (fresh root cloned from the 0.2.2 test install, `Test-Harness.ps1 -Lane production`, egress blocked):

* **Production lane: 136/136 rows PASS, 3,589 assertions, 0 failed, 0 skipped** (`evidence/n04/lane-n04.json`). Baseline N03 lane: 133 rows / 3,563 assertions; the difference is exactly the three new rows (`NexusNovaController` 18, `NexusNovaControllerRealProcess` 5, `NexusNovaBoundaryRealHost` 3 = 26). Every N01, N02, N03 and P2 row (managed tasks real-host, host enforcement, owner-peer guard, task API, IPC, CLI, strategies, Muse/Dual contracts, context suites) passed unchanged, which is the legacy P2/Muse/Dual compatibility evidence.
* **CI source gate** (`.github/ci/check-source.sh`): pass (`evidence/n04/ci-source-gate.log`).
* **Suite logs:** `controller-tests.log` (18 groups), `controller-realprocess.log` (5 groups), `boundary-realhost.log` (3 groups).
* **Modified existing tests:** two "loads only N0x modules" isolation assertions (N02, N03) now list `completion-policy.cjs`; nothing else weakened, skipped or suppressed.
* **Not run:** the N04 live provider campaign (§10), Windows/Linux real-host suites, the full GitHub CI matrix, the patched-gateway real-host mode (`NEXUS_TEST_GATEWAY=patched`; Nova adds no scenario there).

## 12. Performance measurements

300-file workspace, journal fsync included, macOS APFS (`evidence/n04/performance.txt`, one run; ms):

| Measure | Result |
|---|---|
| Admission (`admit`) | p50 18.3, p95 22.1 |
| Budget reservation (`allocate`) | p50 14.7, p95 15.3 |
| Permit `begin` / `settle` | p50 16.8 / 17.4 |
| Journal append with fsync | p50 16.1, p95 25.1 (one fsync'd append ≈ one fsync) |
| Task view read (in memory) | 0.26 |
| Submit (task + attempt + 3 budgets, 5 appends) | 67 |
| `run` incl. admission, transport, executor, effect records | 90 |
| Candidate capture (300 files) | 1,834 (per-blob fsync, N03 behaviour) |
| `verify` after capture (plan, checks, review, verdict, transition) | 427 |
| Completion freshness digest (300 files) | 16.5 |
| Completion decision (digest + two durable records) | 48 |
| Restart recovery (22 tasks: open, replay, ordered recovery) | 376 |

Findings: the journal has no repeated scans (state is replayed once at open and held in memory; each mutation is one fsync'd append). **Fixed in N04:** the first completion freshness check re-captured the workspace (writing and fsyncing every blob, ≈1.7 s); it now uses the read-only `workspaceDigest` (16 ms, no writes) and completion dropped from ≈1.8 s to ≈48 ms. Not changed (not an integration inefficiency): capture's per-blob fsync (§13.7). Each Nova call clones the task view (`structuredClone`), ≈0.3 ms at this size; no caching layer was added.

## 13. Known limitations and production blockers

1. **Nova is not enabled in any shipped composition** (deliberate). A later phase needs a trusted enablement path (host configuration, model catalog, check catalog, provider transport) and a real executor; none exists here, by design.
2. **The execution step is synthetic and isolation-gated** (§3a): there is no production executor kind, and the isolation checks guard against accidental enablement, not against same-privilege code. No agent loop, workers, strategy selection or repair loop. `repair_pending` is as far as a failed candidate goes; a second attempt is not exposed.
3. **Future operational requirements (explicitly not implemented):** *cancellation* — there is no `cancel` for a Nova task (the managed `cancel` refuses Nova tasks); and *held-task resolution* — `held` (uncertain effect, interrupted verification) can only be inspected, never resolved or retried: N01 has `resolveEffect` but no operation exposes it. A held task cannot be completed, run, verified or silently retried (tested, including across restart); P4 needs both operations, with operator authorization and trusted evidence, before enabling. Detail: **No operator resolution for a held task.** `held` (uncertain effect, interrupted verification) can only be inspected; N01 has `resolveEffect` but no operation exposes it, and there is no `cancel` for Nova tasks. P4 needs both before enabling.
4. **Review override scope is narrow** (unavailable/invalid review only, once per plan, before the verdict). A reviewer FAIL is final.
5. **No sandbox** for check commands, same-privilege tampering is detected not prevented, capture is two-pass not atomic (N03 limits, unchanged).
6. **No `nexus nova …` CLI commands, no GUI panel** for Nova; Windows has no IPC transport (existing P2 limitation).
7. **Capture cost** (~1.7 s for 300 files) is dominated by per-blob `fsync` in N03; not changed in N04.
8. **Journal format is forward-only.** A journal containing `completion_decided` is unreadable (`corrupt`) to N01–N03 builds. Nothing shipped enables Nova, so none exist outside tests; keep this in mind before any enablement.
9. **Not run here:** the N04 live provider campaign; Windows/Linux real-host and the full GitHub CI matrix; patched-gateway real-host Nova scenarios (Nova adds none).

## 14. Rollback strategy

The shipped host never sets `nova`, so rollback of the behavior is "do nothing": `core.nova` stays `undefined`. To remove the code, revert the N04 commit; N01–N03 keep working (their suites pass on that tree). If a test or future composition ever produced journals with `completion_decided`, keep the N04 reader (journals are retained, never rewritten) or archive them; do not downgrade the reader beneath them.

## 15. Explicit N04 verdict

**GO** — N01, N02 and N03 operate together through the real trusted Controller core and the shared Task API: verified admission and zero-call refusal, N02 budgets and single-use permits, N01 journal/evidence, N03 capture/verification/independent review, durable recovery across real SIGKILL and restart, concurrency, and an authoritative completion decision enforced by the journal itself. Failure paths prove that unauthorized, stale, incomplete, forged and uncertain work is never completed. Existing P2, Muse and Dual behavior is intact (production lane, §11). Conditional items are limitations, not hidden gaps: §10 (no live N04 run), §13.

### Confirmations requested before the final verdict

| Guarantee | Result | Evidence |
|---|---|---|
| GUI/CLI boundary distinguished from shared-API parity; real entry points tested | confirmed (no new surface built) | §5; `NexusNovaBoundary.RealHost`, `NexusNovaController` groups 13, 16 |
| `novaRun` cannot fabricate execution or bypass the trusted boundary | confirmed | §3a; group 17 |
| Production Nova execution disabled | confirmed | group 1; real-host test on the production composition |
| Held task cannot be completed or silently retried (also across restart) | confirmed | groups 9, 10, 18d; real-process SIGKILL scenario |
| Override cannot masquerade as independent review (also on replay) | confirmed | groups 4, 18a |
| Replay/restart cannot manufacture completion | confirmed; same-privilege rewrite with index deleted is a stated limit | groups 12, 18b, 18c |
| Legacy P2/Muse/Dual unchanged | confirmed | group 14; 136/136 lane |
| Cancellation and held-task resolution documented as future requirements | done | §13.3, §17.3 |

## 16. Final P3 Foundation readiness assessment

The Foundation (authority journal, evidence, admission/budgets, candidate verification, independent review, completion policy, Controller/Task API integration, recovery) is **built and verified as a disabled, testable service**. It is ready to be the base of Nova Simple **provided** the §17 requirements are met. It is not ready to be switched on in production as-is, and nothing here claims Nova agent execution, isolation, or provider-side behavior beyond what the evidence shows.

## 17. Requirements for beginning the subsequent Nova agent execution phase

1. A trusted **enablement composition** (host config → `nova` option: catalog, check catalog, provider transport, executor) with its own security review; keep default off.
2. A real **executor** replacing the synthetic one, running every model call and tool through N02 admission/permits and every workspace write as an N01 effect.
3. **Operator operations** for held tasks (`resolveEffect` from trusted evidence, cancel/close) and a bounded **repair attempt** path (`repair_pending` → new attempt with fresh budget and fresh verification).
4. **Run the N04 live campaign** and keep its evidence separate from synthetic evidence.
5. A **CLI/GUI surface** (`nexus nova …`, panel) once 1–3 exist, without changing v1 CLI response schemas.
6. Decide on a **check sandbox** and faster capture before accepting untrusted candidates.
7. Re-run the full lane including the patched-gateway real-host suites on every target platform.

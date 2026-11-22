# Nexus Nova — real-provider UI end-to-end (OpenCode Go + Lima-backed Sentry)

Branch `work/nova-ui-visibility` (local, nothing pushed), baseline `df16f8f9`. Owner-authorized paid OpenCode Go inference (subscription allowance; no Extra Usage intentionally enabled). Evidence: `docs/architecture/evidence/nova-real-ui/` (timelines, activity, Sentry CLI call log, 12 browser screenshots).

## 1. Result

**One complete Nexus → Sentry → Nexus lifecycle, started in the real DSH browser client and run uninterrupted by the Controller, ended in a clean Controller acceptance** (feature `ft_342b8e4b…`, 8 min 35 s):

| Step | What happened (all recorded; screenshots 06–12) | Real / double |
|---|---|---|
| 1. Mode selector | The real DSH client offers "Nexus Nova (automatic strategy)"; selecting it opened `/nexus/nova` | real client |
| 2. Submission | A synthetic additive task typed into the page (add `splitWeighted` to a synthetic money-utils project) | real |
| 3. Router | `Strategy selected: simple` — Stage A deterministic rule ("at most 2 components … no model call was needed"), routes `opencode-go/muse-spark-1.3-contributor` (worker), `opencode-go/kimi-k3` (reviewer), classifier route `opencode-go/glm-5.3` (not needed for this task; see §4) | real router |
| 4–5. Worker | A real DSH session on the real route: 17 tool calls (reads, globs, an edit, a write, shell commands incl. one real `exit 128`), measured usage; labelled "Provider execution" | real provider |
| 6. Deterministic verification | `candidate-integrity` pass, `unit` (the project's own smoke test) pass, **independent review (kimi-k3) pass** | real reviewer |
| 7. Real Sentry QA | `Sentry QA planned: full-fast`, candidate imported as a Sentry revision, run `run_01M82HP41R…` in the Lima guest, 2 min 22 s, one QA agent `stack_opencode_main` on `opencode-go/muse-spark-1.3-contributor`, evidence class `real-provider-candidate` | real Sentry runtime, real agent |
| 8. Findings | 1 real finding (medium, confirmed): "split/splitWeighted sum-preservation violation on large negative totals", with expected/actual/root cause/reproduction/evidence ids; triaged `actionable` by the Controller | real |
| 9. Repair | `Handoff to Nexus: 1 finding(s)` → a bounded repair task routed by the same real router → a real worker changed `src/money.js` only → N03 incl. real review pass → repaired candidate bound to a new Sentry revision, `full-fast` re-scan | real |
| 10. Retest | `run_01M82HZQ49…` finding-specific retest bound to the original finding and the repaired revision: **`no_longer_reproduces`** | real Sentry |
| 11. Final Full QA | `Sentry QA planned: full-full (final)`, run `run_01M82J0PK6…`, 1 min 46 s, no blocking findings | real Sentry |
| 12. Controller decision | `Controller accepted the exact final candidate` — clean acceptance, authority `controller`, final tree digest = owner tree digest | Controller |

Everything except two items is real. **Still doubled or scoped**: the install/admission is a development activation (not production); only Simple is wired; the single QA agent is the audited P2.5 single-agent setup (not the six-agent qualification); the synthetic workspace is disposable. Nothing was scripted for a qualification decision: the page states what is real (activation notice) and every session/QA result carries its origin (`Provider execution`, evidence class `real-provider-candidate`).

## 2. Phase 1 — composition audit: what was reused, what was missing

| Requirement | Wiring |
|---|---|
| Real Strategy Router | `createStrategyRouter` over the real role registry (`nova-models.json`) and the real Responses transport; Stage A deterministic rules, classifier `glm-5.3` when ambiguous |
| Real OpenCode Go worker | the unmodified DSH route (no interception), Nova Simple adapter, OS-confined shell |
| Real reviewer | N03 independent review on `kimi-k3` through the same transport |
| Deterministic verification | N03 `candidate-integrity` + `unit`; in real mode `unit` is the synthetic project's own `test/smoke.test.js` |
| Real Sentry CLI + Lima | `createSentryCli` over the real `sentry cli` launcher of a **broker the operator starts** (`tests/live/NovaSentryLimaBroker.mjs`): the bring-up code of the audited P2.5 runner (real Desktop modules, macOS Lima host platform, PASS-THROUGH guest runtime entry, credential pushed into the guest runtime's process memory) extracted as a standalone **infrastructure** process. It holds no verifier/ledger/repair/orchestration logic. |
| Repair / retest controller | the existing `createRepairController`, driven by the existing Controller-owned lifecycle manager |
| Acceptance | the existing verifier/ledger acceptance, `authority: controller` |

The external qualification runner was **not** copied into the product as an orchestrator. Reused: provider key handling (`ApprovedEnv`: only `OPENCODE_API_KEY`, by name), single-agent guard (`authorizedAgentGuard`: a start must name exactly `opencode`; a retest must use the explicit `all` form), the recording CLI (every mutating call and run-status change is appended to `sentry-cli-calls.jsonl`), the Lima runtime probe.

**Integration gaps found by real runs and resolved (none hidden behind a test double):**

1. **`retestWho` was not forwarded by `createSentryShadow`**: with one configured QA agent Sentry refuses a default retest (`PROVIDER_NOT_READY`, the known S3 finding). Forwarded; the single-agent guard refuses anything else.
2. **Repair budget below the router minimum.** The P2.5 repair budget (17 requests / 220k tokens) drove Simple directly; with the real router the repair task is routed like any task and the router refuses Simple below 240,000 tokens (`STRATEGY_REFUSED`, repair `budget-exceeded`, operator escalation). The repair policy now clears the minimum and stays bounded (maxCycles 2, 6 scans, 40 requests, 500k tokens), and the **same** policy reaches both the repair controller and the verifier (the ledger limits were silently the defaults in that first run).
3. **Missing lifecycle scratch directory** (the repair controller restores the workspace through it): created by the composition.
4. **A finding of the FINAL Full QA in a completed feature ended in a silent `NO_PROGRESS` block with no operator gate** (the repair controller refuses a completed feature; nobody reopened it). The stepper now has the Controller reopen the feature **only within the same repair limits** (`reopenForRepair`, trusted authority `controller`); at a limit it escalates to the authenticated operator gate. The progress signature now includes completed/reopened. Covered by a lifecycle test through the real manager (final-only finding → reopen → repair → re-complete → second final QA → accept; and the limit → gate). It happened for real: on the recovered feature, the final QA found a third finding, the Controller reopened, repaired, retested and accepted (§5).
5. **Truthfulness of the page**: (a) a failed lifecycle showed "in progress" after any host restart (a `driver_resumed` record was treated as progress; the index also ignored the lifecycle log); (b) "Operator decision required" was shown while the reopened feature was being repaired. Both fixed in the timeline projection and tested.
6. `NexusModeDefaultRoute` test environment — see §7.

## 3. Phase 2 — the real development activation

`mode: "real"` extends the existing activation record: exact key set plus `brokerDescriptor` (real mode only; refused in any other mode and when relative). Unchanged: explicit file, owner-only (0600), installation and data-root binding, expiry ≤ 14 days, SHA-256 pin of the composition, refusal under `NODE_ENV=production`. The composition validates the broker descriptor strictly before wiring anything (owner-only regular file, schema, **live broker pid**, single authorized provider and agent, existing executable and import root) and refuses without `OPENCODE_API_KEY` in the host environment. No credential is persisted: the key goes env file → host process memory; the broker's key goes env file → in-memory-keyed store → guest runtime memory; evidence files were scanned (no key-like strings, no home paths). Launch: `start.sh --nova-real` with `NOVA_DEV_BROKER_DESCRIPTOR`. The normal Nexus host (3080), the shipped admission and the operator's own Sentry data were not touched (isolated host on 3094, disposable workspaces, disposable guest data root).

## 4. The attempts, including the ones that did not reach Sentry

| # | Fixture / task | Outcome |
|---|---|---|
| 1 | Q1 paginator (seeded off-by-one) + unrelated additive task | worker did the task; **the real independent reviewer found the seeded defect** → N03 failed → Controller refused (`TASK_VERIFICATION_FAILED`), no Sentry run |
| 2 | Q2 cart-cache | reviewer found the missing cache invalidation → same |
| 3 | Q4 rate-limiter (race) | reviewer failed it → same |
| 4 | Q0 clean control + a subtle additive task (`splitWeighted`) | N03 passed (real reviewer) → real Sentry found 3 successive large-magnitude edge cases in the project (each repaired and retested `no_longer_reproduces`); first attempt hit gaps 2–4 above (repair budget refused → operator gate → fixed, restart, operator granted a cycle → repair → … → final QA finding → reopen → repair → second final QA clean → **accepted**) |
| 5 | Q0 again, **uninterrupted**, through the browser | accepted (the qualification run of §1) |
| 6 | classifier smoke: ambiguous task | the **real classifier (glm-5.3) was called**; its answer was rejected by the router's validator (`component-path-unsafe`) and the router fell back conservatively to Simple (`A-fallback`, recorded with rationale); the worker then omitted the README's required tests and the real reviewer failed it (correct) |

Consequences, stated plainly: the real reviewer catches seeded defects before Sentry ever sees them, so seeded-defect fixtures cannot exercise the Sentry loop through the product's own gate; the findings in the qualification run are **real Sentry findings on real worker code** (a boundary the reviewer did not flag), not planted ones. The Router's real classifier works end to end but its output was invalid for an ordinary ambiguous prompt; that is router calibration work, not changed here. The real router chose Simple every time; Complex/Parallel are not wired on this host (`strategy-not-composed`, shown in the decision), so no override was needed or made.

## 5. Phases 5–6 — operator gate, refresh, restart

- **Operator gate (screens 03–05)**: on attempt 4 the repair escalated (`repair-budget-exceeded`, caused by gap 2). After the host was fixed and restarted (the gate survived the restart), the operator decision recorded through the page was *Resolve and grant one more repair cycle* with the justification that the escalation came from a composition defect and that granting a cycle does **not** acknowledge the finding. No finding was ever acknowledged; no prior fixture decision was reused; the receipt is in the lifecycle log (`op_local_owner`). The qualification run needed no gate (nothing blocked).
- **Restart mid paid operation (observed, not planned)**: the host was restarted while a real Sentry run was in flight; recovery observed the same run (single `runStart`, polled to completion), created no duplicate task and replayed no paid operation. Runs, tasks, sessions and decisions were identical afterwards.
- **Restart on the finished qualification run**: 247 Controller events, 181 activity events, the 4 Sentry run ids, the 2 DSH sessions and the summary were identical before and after a host restart (compared by id).
- Page refresh: the page rebuilds from the durable history; open panels/scroll state is preserved across live redraws (previous milestone).

## 6. Provider usage (durable records; Sentry numbers are Sentry's visible-token lower bound)

All real runs of this milestone (attempts 1–6, qualification run included):

| Party | Calls | Input / output tokens |
|---|---|---|
| Worker `muse-spark-1.3-contributor` (DSH, measured) | 123 | 205,331 / 43,572 |
| Reviewer `kimi-k3` | 10 | 17,235 / 3,553 |
| Classifier `glm-5.3` | 1 | 887 / 225 |
| Sentry QA agent (13 runs recorded in the two completed features; + earlier probe-sized runs) | 13 runs, 271 turns | 828,645 / 85,954 (+ 3,970,732 cached input) |

Plus two one-call probes (glm-5.3, kimi-k3) before the first run. The qualification run alone: worker 47,733 / 10,119 (31 responses, 2 sessions), 4 Sentry runs. Subscription allowance only.

## 7. Verification

- **Deterministic first**: 63/64 `.cjs` Nexus suites exit 0 before any paid run; later runs re-ran the touched suites after every fix (NexusNovaLifecycle 11 groups incl. the final-QA reopen and resume-not-progress cases, NexusNovaActivation 9 groups incl. real mode, Timeline, Dashboard, Activity).
- **`NexusModeDefaultRoute`**: root cause confirmed (the disposable root has no `.git`; `Install-NexusPresets.ps1` re-prepares closure manifests only for a source tree and otherwise consumes manifests setup staged). Minimal repair applied to the **test setup only** (the disposable root is made a one-commit git source tree, the method `tests/live/prepare-nexus-qual-root.sh` uses): all 4 of its assertions pass unchanged; no assertion weakened.
- **CCv2 baseline failures (unrelated, reported separately)**: `ContextCompilerShadowHostV2` and `ContextCompilerActiveOpencodeHostV2` fail with `ccv2-durable-mutation-disabled` identically at the previous baseline.
- **Final regression (final tree, each suite run individually with its real exit code)**: 64/64 `.cjs` Nexus suites exit 0 (including `NexusModeDefaultRoute`); the 16 `.mjs` RealHost / host-enforcement suites, run from an installed qualification root (`tests/live/prepare-nexus-qual-root.sh`, no credential, isolated HOME), exit 0 — `NexusTaskVerification.RealHost` failed once in teardown (`ENOTEMPTY` while removing its temp directory, after all its checks had printed PASS: the known teardown race) and exit 0 on an immediate rerun. The DSH activity suite (13 groups) and the activation suite (9 groups) pass. The two CCv2 suites were not touched by this work and remain failing as at the baseline.

## 8. Remaining gaps

- Only Simple is wired; no real Complex/Parallel session was exercised on a real host.
- The classifier produced an invalid answer for the ambiguous smoke task; Stage A made the classifier unnecessary for the qualification task. The classifier path is therefore proven callable, not proven useful.
- Sentry exposes run-level state and the final export only: no per-agent progress, files or tests are shown (the page does not invent any). Per-agent telemetry contract: previous report §8.
- Single-agent Sentry only; the six-agent qualification, Native VZ, Windows and Tauri are untouched. The Lima broker is an operator-started helper, not a product service.
- The qualification run had no operator gate; the gate path with real findings was exercised only for an escalation (repair budget), not for an acknowledgement.
- Sentry findings differ run to run (three successive edge cases in one project, one in the uninterrupted run): the loop's outcome is a measured sample, not a reliability claim.
- The first-run "Preview Notice" of the isolated DSH host was dismissed with its Continue button.
- Production remains NO-GO.

# Nexus Nova — Router quality calibration: preregistered plan

Branch `work/nova-router-calibration` (worktree `Nexus-nova-calibration`) on the preserved baseline `305bb1ec` (local tag `nova-router-baseline-305bb1ec`). Local only: nothing is pushed, merged or enabled; Sentry, the frontend and canaries are not started.

**Identifier.** The approved roadmap (`NEXUS-PLUGIN-FIRST-MIGRATION-ROADMAP.md`) defines N01–N04 for the Nova foundation and no N05; this work is therefore **not** called N05. It is the calibration of the unnumbered strategy-selection package (`NEXUS-NOVA-STRATEGY-ROUTER-REPORT.md`).

This plan was written and committed **before any calibration run** (the git history orders it). Its decision rules are not changed after results are seen; a deviation is reported as a deviation.

## 1. Question
Does the baseline router (policy `nexus.strategy-policy/1.1.1`) choose, on tasks it has not been tuned on, the strategy that gives the best *observed* outcome — independently verified success, then cost and latency as an explicit trade-off? The target is the executed outcome, not a complexity label.

## 2. Hard constraints and the preference
* Hard constraints (never traded): the safety invariants of the router report §14 (trusted Controller authority, deterministic Stage A, at most one budget-reserved classification, no escalation to Parallel on classifier failure, no completion/verification by the router, parent budget never enlarged, durable attempt-bound decision, no replay of uncertain operations, N01–N04 untouched), plus N03 verification and the independent reviewer on every strategy.
* The cost-versus-latency preference is **explicit and versioned**: `exchange.secondsPerKiloToken` (baseline 0.5 s per 1,000 tokens), `riskyMultiplier` and the Parallel margin live in the policy configuration whose digest is recorded in every decision. Results are reported as a **Pareto set** (success, time, tokens) and as the range of exchange rates for which each strategy is the cheapest, so a different preference can be read off without re-running anything.

## 3. What is measured, and what is not claimed
* **Measured usage:** provider-reported tokens by stage (classifier, planner, assessor, worker, reviewer), model calls, tool calls, wall-clock (run, verification), budget utilization.
* **Monetary cost:** the OpenCode Go subscription reports no per-request price. **No monetary figure is produced**: *equivalent API cost* would need a reliable public price per model, which the registry does not carry (`pricing: null`), and *actual billed cost* is not observable per run. Both columns exist in the evidence schema and are `unknown`.
* **Validity labels per run:** `valid` (completed or failed on its merits), `infrastructure` (provider/transport failure, pwsh crash, harness error), `void-fixture` (the acceptance was shown to assert something unspecified). Infrastructure runs are listed, never silently dropped and never counted as strategy failures; strategy failures are `verification-failed` / `acceptance-failed` / `budget-exhausted` / `plan-invalid`.

## 4. Benchmark
Twelve new tasks (`tests/calibration/corpus`), six families, one development and one held-out task per family; none is a paraphrase of A, B, C1, C2.

| Family | Dev | Held-out | What it probes |
|---|---|---|---|
| F1 small localized defect | T01 moving-average off-by-one | T02 inclusive day count | planning adds overhead |
| F2 multi-file, conceptually simple | T03 currency field through 4 modules | T04 verbosity option through 4 modules | mechanical breadth, not difficulty |
| F3 coupled architectural refactor | T05 callbacks → promises (4 coupled modules) | T06 exceptions → Result values (3 coupled modules) | planning may prevent rework |
| F4 independent modules, shared contract | T07 four validators + registry | T08 four formatters + shared options | parallelizable, coordination cost |
| F5 misleading complexity | T09 architectural wording, one constant | T10 small-looking, subtle algorithm | signals that mislead |
| F6 constrained / error-prone | T11 tight declared budget (40 requests) | T12 exact bill splitting | budget limits; likely mistakes |

Each task has a fixed repository snapshot, an explicit objective, environmental constraints, a declared budget, independent hidden acceptance tests, and a reference solution. The corpus test (`NexusNovaCalibrationCorpus`) enforces: acceptance fails on the starting repository, passes on the reference, fails on 34 single-line mutants; every hidden assertion names a numbered README claim (`§n`) and every claim is asserted (nothing is tested that the task does not state; comparisons are key-order-insensitive unless the README fixes the order); the prompt names no strategy and the family is not visible; and the **held-out criteria are frozen** by digest (`heldout.manifest.json`, written before any policy change and before any run).

## 5. Hypotheses (stated before data)
* **H1** Complex's advantage on C1 (fewer worker requests) reflects a real planner effect that a pre-execution signal can predict. *Evidence so far:* offline, the planner call itself cost ~11 s and ~3.8 K tokens; Complex used 14.5 vs 25.5 worker requests at the same tokens and tool calls per request; with n = 4 vs 2 the exact permutation p cannot go below 0.067. Not distinguishable from noise yet.
* **H2** The router's C2 instability comes from the classifier's categorical `difficulty` label crossing a sharp cost boundary (the ×1.5 "risky" multiplier), not from Stage A or the classifier input. *Evidence so far (offline, deterministic replay):* supported (see the report).
* **H3** On tasks of the F1/F2/F5 kind, Simple is Pareto-optimal.
* **H4** On F3 (coupled refactors) Complex is not worse than Simple on success, and may be cheaper.
* **H5** Parallel is Pareto-optimal only for large independent components.

## 6. Experiment ladder and spend control
1. **Offline (done before any run):** component breakdown and exact permutation tests of the recorded campaigns, decision-margin table, deterministic replay of the recorded C1/C2 decisions, determinism of Stage A and of the classifier input (50 reconstructions), pwsh crash-report analysis.
2. **Pilot P1 — development set only.** Forced Simple and forced Complex, 6 tasks × 2 repetitions = 24 runs; forced Parallel on T07 only × 2 (the one task with independent components) = 2 runs. **26 runs, ~1.2 M provider-reported tokens at most, ~1 hour, existing OpenCode Go subscription, no other provider.** Router *decisions* are obtained without executing (Stage A + the single classification), 3 repetitions per development task (≈ 18 classifications, ~2 K tokens each); the router's *outcome* on a task is then the measured outcome of the strategy it chose plus its measured classification overhead (derived, and labelled derived: a router run dispatches to exactly these drivers, as the earlier campaign showed).
3. **Candidate policy (only if the pilot supports one):** designed from development data, frozen (committed, digest recorded) **before** any holdout run, implemented as an **inactive, versioned experimental configuration**.
4. **Pilot P2 — held-out set, run once.** Only if the frozen candidate would decide differently from the baseline on at least one held-out task (the decision is computed offline from Stage A plus the classifications). Forced Simple/Complex, 2 repetitions per held-out task where the two policies differ (cap 24 runs). The holdout is never used to adjust the candidate; if it is run, whatever it shows is reported, and the candidate is not iterated afterwards without declaring the holdout spent.
5. **Expansion** only if P1/P2 leave a decision open that more runs could settle, and only within the same subscription; otherwise stop.

## 7. Decision rules (fixed now)
* A policy change is *justified* only if, on the **held-out** tasks, the candidate's derived outcomes are **no worse in verified success and not Pareto-dominated** by the baseline's, **and** better on at least one of time or tokens in a majority of the tasks where the two policies differ, **and** this holds with the sample sizes stated; otherwise the baseline stays. A development-set improvement alone never justifies a change.
* A change needs the new policy version, an inactive-by-default configuration, deterministic/IPC/crash-recovery/real-host tests, new mutation tests for the new decision branches, and the full production lane.
* No threshold is chosen to make a particular task (C1) route differently; a planning-benefit term must be derived from signals available before execution (never hidden-test results or future outcomes) and justified by the pilot as a mechanism, not tuned to a task.
* Statistics: report counts, medians, ranges, exact permutation tests and paired comparisons; no significance claim below the smallest achievable p; no gain claimed from fewer than the stated runs.

## 8. PowerShell investigation (bounded, separate)
Collect and report: the 25 crash reports (identical stack, process lifetime 0.11–0.16 s, 11 bursts from 19 parent processes), versions (pwsh 7.5.3, .NET 9.0.8, arm64 native, macOS 27.2.1), memory state, and a controlled stress of the Controller's own CLI call (concurrency 6/12/24, with and without 8 CPU burners). No speculative fix; no causal claim about the earlier `blocked` turns without a controlled reproduction. If unreproduced it is reported as an unresolved blocker.

## 9. Stopping
Commit the fixtures, analysis, evidence, reports and (only if justified) the inactive candidate policy locally; return the commit hash, the quality/cost/latency trade-offs, the remaining counterexamples and an explicit GO/NO-GO. No push, merge, production enablement, Sentry, frontend or canary.

## 10. Addendum written after the development pilot and BEFORE any held-out run (declared deviation)

* **What the dev pilot and the dry run showed** (evidence `evidence/router-calibration/pilot-dev*`, `dec-dev*`): Simple was Pareto-best or tied on T01, T03, T05, T09; Complex was slightly cheaper on T11 (n = 2); T07 was uninformative (one README-derivable edge case, inherited property names as an "unknown kind", failed 5 of 6 runs on every strategy). The baseline's decisions on the dev tasks were Simple on T01/T03/T07/T11, **Complex on T05 (3/3) and on T09 (1/3, knife-edge margins of 4–5 %)**; the Complex decisions on T05/T09 come only from the 1.1.0 grounded-risk rule (the classifier called both tasks simple). No dev evidence shows that rule rescuing a success; on T09 it cost 84 % more time and about twice the tokens.
* **Candidate, frozen now:** experimental configuration `nexus.strategy-policy/1.2.0-exp.1` = the baseline with `classification.groundedRiskOverride: false` (the classifier's difficulty/planning assessment is used as given). One switch, nothing else; inactive unless a trusted composition passes it as the router's `policy`; the baseline default is unchanged. No planning-benefit term is added: the only positive evidence for planning (C1, C2, T11: greenfield multi-deliverable tasks) is three tasks with n = 2 and the held-out set has a single task of that kind (T08), so such a term could not be validated and would be tuned to the very tasks that suggested it.
* **Deviation from §6.4:** the held-out set is now run once for the **baseline as well** (forced Simple and forced Complex, 2 repetitions on all six held-out tasks, 24 runs; no Parallel run, no task of the held-out set has components large enough for the policy to consider it), because the question asked is how the *baseline* decides on unseen tasks; the candidate is evaluated on the same runs. Decisions for both policies come from one decision-only dry run (3 repetitions per task, the same single classification evaluated under both configurations). Because the baseline is evaluated on the held-out set, the set is **spent for any later candidate**: a candidate suggested by its results is a hypothesis for a new set, not a validated change.
* The decision rule of §7 stands unchanged.

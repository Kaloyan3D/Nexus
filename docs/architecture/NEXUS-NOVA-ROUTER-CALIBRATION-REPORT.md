# Nexus Nova — Router quality calibration: report

Branch `work/nova-router-calibration` (worktree `Nexus-nova-calibration`), based on the preserved baseline commit `305bb1ec` (local tag `nova-router-baseline-305bb1ec`). Local only. Nothing is pushed, merged or enabled. Sentry, the frontend and canaries are not started.
Plan (committed before any run): `NEXUS-NOVA-ROUTER-CALIBRATION-PLAN.md`. Evidence: `evidence/router-calibration/`.

**Identifier.** The approved roadmap defines N01–N04 and no N05, so this work is not named N05.

**Verdict in one paragraph.** The policy change that survived is small: one switch, `classification.groundedRiskOverride`, default **off** in `nexus.strategy-policy/1.2.0`. Policy 1.1.1 stays available as a replayable configuration. On 12 new tasks the router's chosen strategy is **never better than always-Simple** on cost, on the development or the held-out set. The preferred strategy is not stable per task: Complex is better on 2 of 12 tasks (T10, T11) and the router chose Simple on both. The change removes the largest observed router losses (T05, T06). It is supported by **one** differing held-out task, not by a statistical result. Verdict: **development GO (macOS only), production NO-GO**. Section 10 gives the evidence.

---

## 1. Verified baseline

| Item | Verified value |
|---|---|
| Baseline commit | `305bb1ec4e13b6028bfcb37ed190b44fe96e4fd7`, tag `nova-router-baseline-305bb1ec` |
| Baseline policy | `nexus.strategy-policy/1.1.1` (grounded-risk override on, per-node Parallel allocation 24 requests / 400K tokens) |
| Baseline verdict | development GO (macOS), production NO-GO; 18/18 router mutants caught; lane 157/157 suites, 3,740 assertions (first lane attempt red from an unrelated `pwsh` crash window, see §9) |
| Source changed since baseline | exactly 3 production files: `config/nexus/strategy-policy.cjs`, `config/nexus/strategy-router.cjs` (two call sites pass the policy config), `scripts/Test-Harness.ps1` (+1 suite registration). Everything else (N01–N04, EMv2/Simple, Complex, Parallel, hold resolution, Task API, IPC) is byte-identical to the baseline (`git diff --stat 305bb1ec HEAD -- config scripts ui skills`). |
| Baseline recoverable | `previousConfig('1.1.1')` reproduces its decisions; pinned by tests (§8) |

## 2. C1 root cause (evidence versus hypotheses)

C1 is the 3-module task on which forced Complex finished in ≈97 s with ≈43K tokens while forced Simple took ≈148 s and ≈67K tokens, and the router chose Simple 4/4.

**Evidence** (`baseline-component-breakdown.json`, `baseline-permutation-tests.json`):
* The Complex advantage is **fewer worker requests** (median 14.5 vs 25.5), not cheaper requests. Tokens and tool calls per worker request were about the same in both arms.
* The planner/assessor overhead was small (≈11 s, ≈3.8K tokens) compared with the saved worker time.
* The router's choice is consistent with its cost model: the model estimated Simple 156 vs Complex 179 at a 14.7% margin. The model has no term for "planning reduces the number of worker turns", so it could not prefer Complex on the signals it has.
* Replaying the recorded decision under the same policy reproduces it exactly (`c2-decision-sensitivity.json`, Stage A and classifier input identical over 50 reconstructions).
* **Statistics.** With n = 4 against 2 the smallest achievable exact permutation p is 0.067. Worker requests on C1 reach that floor (p = 0.067); time (0.133) and tokens (0.2) do not. **No significance claim is possible.**

**Hypothesis, not established:** that the planner's brief is what reduces worker turns on greenfield multi-deliverable tasks. The calibration set contains one clean such pair (T11, Complex 45 s / 16.5K against Simple 54 s / 18.5K, n = 2) and T10, which is not that kind of task. Within these runs the C1 effect is neither confirmed nor refuted.

**What was not done:** no threshold was moved to make C1 route to Complex (plan §7). A planning-benefit term was designed against pre-execution signals only and not activated (§5).

## 3. C2 variance

C2 produced Complex three times and Simple once with identical input.

* **Cause (deterministic replay):** the classifier's categorical `difficulty` label (medium vs high) decides the outcome. At *medium* the model costs Simple 207 vs Complex 230 and chooses Simple. At *high*, Simple is multiplied by the risky factor (1.5), giving 310.5 against 230, and chooses Complex. The flip occurs between risky multipliers 1.11 and 1.12, a boundary the cost margin (11.1%) sits on. A difficulty sweep and a multiplier sweep are in `c2-decision-sensitivity.json`.
* Stage A signals and the classifier input are identical across runs (50 reconstructions, one digest each). The variability is in the **single** model classification. No second classification was added (the ≤1 invariant stands).
* The classifier also describes the same task with different component counts (observed on T07: 2, 2 and 6 components across three classifications), so the instability is not limited to one label.
* It is a sensitivity of the policy to a categorical label near a knife-edge margin, not nondeterminism in the Controller.

## 4. Benchmark design and coverage

Twelve new tasks in `tests/calibration/corpus`, six families, one development and one held-out task each (full table in the plan §4). None is a paraphrase of A, B, C1 or C2. Each has a fixed repository snapshot, a declared budget, a reference solution, and independent hidden acceptance tests. The corpus test (`NexusNovaCalibrationCorpus`, 5 groups, registered in the lane) enforces:
* acceptance fails on the starting repository, passes on the reference, and fails on 34 single-line mutants of the reference;
* every hidden assertion names a numbered README claim and every claim is asserted. Nothing is tested that the task does not state;
* the prompt names no strategy; the family is not visible to the router;
* the held-out criteria are frozen by digest (`heldout.manifest.json`) before any policy change and before any run.

Coverage limits: six families with n = 2 tasks each; one task with large independent components (T07), so Parallel was exercised on one task. Tasks are small JavaScript repositories, not the user's product code. No claim about generalization beyond this kind of task is made.

## 5. Planning-benefit estimate (experimental, not activated)

Evaluated against the plan's rule: the term must come from pre-execution signals and be justified as a mechanism, not tuned to a task.
* The only positive planning evidence is C1, C2 and T11, three greenfield multi-deliverable tasks with n = 2 each. The held-out set contains a single task of that kind (T08), and Complex failed on it once (`ORCHESTRATOR_INVALID`). A term fitted to those three tasks could not be validated on the held-out set and would be tuned to the tasks that suggested it.
* **Decision: no planning-benefit term was added to any policy configuration.** The production policy is unchanged in that respect. What is needed to evaluate one is in §10 (recommendations).

## 6. Results

Usage is **provider-reported tokens**, wall-clock seconds and request counts. **No monetary figure is produced:** the registry carries `pricing: null` for the OpenCode Go models, and billed cost is not observable per run. "Equivalent API cost" and "actual billed cost" are `unknown` by design. "Cost" below is the policy's own explicit unit, seconds + 0.5 s per 1,000 tokens (versioned `exchange.secondsPerKiloToken`), never a currency.

Validity labels: all 50 live runs are `valid` (26 development, 24 held-out). **0 infrastructure exclusions and 0 void fixtures** in these two campaigns. Strategy failures are listed per cell.

### 6.1 Development pilot (forced strategies, 26 runs, n = 2 per cell)

| Task | Family | Strategy | Valid | Passed | Median time s | Median tokens | Median worker req | Planner+assess tok | Failures |
|---|---|---|---|---|---|---|---|---|---|
| T01 | F1 | complex | 2/2 | 2 | 42 | 29,823 | 8.0 | 1,810 | — |
| T01 | F1 | simple | 2/2 | 2 | 24 | 23,303 | 9.5 | 0 | — |
| T03 | F2 | complex | 2/2 | 2 | 47 | 26,193 | 9.0 | 2,760 | — |
| T03 | F2 | simple | 2/2 | 2 | 36 | 22,317 | 13.5 | 0 | — |
| T05 | F3 | complex | 2/2 | 2 | 59 | 20,137 | 8.0 | 2,622 | — |
| T05 | F3 | simple | 2/2 | 2 | 39 | 23,057 | 12.0 | 0 | — |
| T07 | F4 | complex | 2/2 | 0 | — | — | — | — | verification-failed ×2 |
| T07 | F4 | parallel | 2/2 | 0 | — | — | — | — | verification-failed ×2 |
| T07 | F4 | simple | 2/2 | 1 | 76 | 35,633 | 16.0 | 0 | verification-failed ×1 |
| T09 | F5 | complex | 2/2 | 2 | 44 | 28,571 | 9.5 | 2,181 | — |
| T09 | F5 | simple | 2/2 | 2 | 24 | 13,812 | 9.5 | 0 | — |
| T11 | F6 | complex | 2/2 | 2 | 45 | 16,466 | 6.0 | 2,473 | — |
| T11 | F6 | simple | 2/2 | 2 | 54 | 18,466 | 9.5 | 0 | — |

T07 was uninformative: one README-derivable edge case (inherited property names treated as an "unknown kind") failed 5 of 6 runs on every strategy. Its pass/fail data is not used to rank strategies. Parallel was run only on T07 (the one task with independent components), and passed 0 of 2 there.

### 6.2 Held-out set (run once, 24 runs, n = 2 per cell; both policies evaluated on the same runs)

| Task | Family | Strategy | Valid | Passed | Median time s | Median tokens | Median worker req | Planner+assess tok | Failures |
|---|---|---|---|---|---|---|---|---|---|
| T02 | F1 | complex | 2/2 | 1 | 70 | 27,204 | 9.0 | 2,255 | verification-failed |
| T02 | F1 | simple | 2/2 | 1 | 39 | 17,167 | 9.0 | 0 | verification-failed |
| T04 | F2 | complex | 2/2 | 2 | 76 | 25,174 | 12.0 | 3,107 | — |
| T04 | F2 | simple | 2/2 | 2 | 59 | 31,785 | 15.0 | 0 | — |
| T06 | F3 | complex | 2/2 | 2 | 109 | 31,738 | 12.0 | 3,586 | — |
| T06 | F3 | simple | 2/2 | 2 | 60 | 38,891 | 18.5 | 0 | — |
| T08 | F4 | complex | 2/2 | 1 | 73 | 34,595 | 15.0 | 4,017 | ORCHESTRATOR_INVALID |
| T08 | F4 | simple | 2/2 | 2 | 63 | 26,104 | 12.5 | 0 | — |
| T10 | F5 | complex | 2/2 | 2 | 59 | 20,605 | 7.5 | 2,403 | — |
| T10 | F5 | simple | 2/2 | 2 | 91 | 29,030 | 10.5 | 0 | — |
| T12 | F6 | complex | 2/2 | 2 | 50 | 20,923 | 6.0 | 2,354 | — |
| T12 | F6 | simple | 2/2 | 2 | 49 | 17,436 | 9.0 | 0 | — |

Medians are over runs that passed acceptance. T02 (an inclusive-day-count pitfall derivable from the README) failed once under each of Simple and Complex.

### 6.3 Router decisions (decision-only dry run, 3 repetitions per task, Stage A + the single real classification, nothing executed)

* **Policy 1.1.1 (previous):** Complex on T05 (3/3) and on T06 (3/3); Simple everywhere else.
* **Policy 1.2.0 (current default):** Simple on every task in this set, on all repetitions.
* The two Complex decisions of 1.1.1 came **only** from the grounded-risk override: the classifier had called both tasks simple. On T09 the earlier campaign recorded Complex 1 of 3 with 4–5% margins; that task is a knife-edge for 1.1.1.
* A router run dispatches to exactly the forced strategy, so its outcome is **derived**: measured outcome of the chosen forced strategy plus measured classification overhead (4–11 s, ≈1.0–1.6K tokens). These derived figures are labelled *derived*. No live router run was repeated in this calibration (spend control).

## 7. Cost breakdown, comparison with fixed strategies and the baseline router

Derived cost = seconds + exchange rate × Ktokens, summed over tasks in which at least one strategy passed all runs (dev 5 tasks; held-out 4 tasks; T07 and T02 have no strategy that passed all runs and are excluded from totals). Lower is better.

| Set | Rate (s/Ktoken) | Always-Simple | Always-Complex | Retrospective oracle | Router 1.1.1 | Router 1.2.0 |
|---|---|---|---|---|---|---|
| Dev | 0.1 | 189 | 249 | 179 | 236 | 217 |
| Dev | **0.5** | 229 | 297 | 219 | 277 | 259 |
| Dev | 2 | 380 | 479 | 367 | 431 | 418 |
| Held-out | 0.1 | 271 | 303 | 238 | 334 | 286 |
| Held-out | **0.5** | 318 | 343 | 281 | 379 | 334 |
| Held-out | 2 | 493 | 491 | 444 | 550 | 516 |

Per-task regret against the oracle at 0.5 (`regret-dev.json`, `regret-holdout.json`):

| Task | Oracle | 1.1.1 router | 1.2.0 router |
|---|---|---|---|
| T01 | Simple | 0% | 0% |
| T03 | Simple | 11.9% | 11.9% |
| T05 | Simple | 54.4% | 19.8% |
| T09 | Simple | 28.0% | 28.0% |
| T11 | Complex | 29.8% | 29.8% |
| T04 | Simple | 7.9% | 7.9% |
| T06 | Simple | 64.2% | 7.4% |
| T08 | Simple | 9.6% | 9.6% |
| T10 | Complex | 59.3% | 59.3% |
| T12 | Simple | 0% | 0% |

Reading:
* **Against the best fixed strategy.** Always-Simple has the lowest derived cost in every row except held-out at rate 2, where Complex is marginally cheaper (491 vs 493), a difference far inside the run noise. **Neither router beats always-Simple.** Policy 1.2.0 costs roughly 13% (dev) and 5% (held-out) more than always-Simple at rate 0.5, mostly from the classifier overhead and the two knife-edge tasks. Policy 1.1.1 costs roughly 21% and 19% more.
* **Against the baseline router.** 1.2.0 is cheaper than 1.1.1 in every set and rate. The differences come from two tasks: T05 and T06, where 1.1.1 chose Complex on the grounded-risk rule.
* **Against the oracle.** Both routers lose to the retrospective oracle. This is not a failure mode specific to either policy; the oracle selects on measured outcomes after the fact.
* **Where Complex wins.** T10 and T11 are won by Complex (Complex Pareto-dominates Simple on T10 held-out: 59 s vs 91 s and 20.6K vs 29.0K tokens; T11 slightly). The router chooses Simple on both, under both policies, because the signals it has describe small, bounded tasks.
* **Exchange-rate sensitivity.** The ranking does not change for rates 0.1–2 s per Ktoken, except for the single held-out cell described above.
* **Pareto view (success, time, tokens).** On the medians Simple is faster and uses fewer tokens (Pareto-dominates) on T01, T03 and T09; Complex does on T10 (held-out) and nearly on T11 (faster by 9 s, fewer tokens); the others are trade-offs between time and tokens (T05: Simple 39 s / 23.1K against Complex 59 s / 20.1K; T06: Simple 60 s / 38.9K against Complex 109 s / 31.7K; T04, T08, T12 mixed or tied). No strategy dominates across tasks.
* **Uncertainty.** n = 2 per cell, medians of two runs. No test in this report reaches the smallest-achievable-p threshold that would permit a significance claim, and none is made. Sign tests on time and tokens (Simple vs Complex, dev 4/5 faster; held-out 3/4 faster) give p = 0.375 (dev, time), 1.0 (dev, tokens), 0.625 (held-out, time and tokens).
* **Token and stage breakdown.** Complex adds planner + assessor tokens of ≈1.8K–4.0K per run and ≈10–15 s of non-worker time; it pays that back only when the worker request count falls enough (T05, T10, T11 on tokens; T10, T11 in time).

## 8. Safety and regression evidence

* **Invariants kept (unchanged code paths):** trusted Controller authority; deterministic Stage A; at most one budget-reserved classification, never retried; no escalation to Parallel on classifier failure; the router never completes, verifies, approves or executes; parent budget never increased; the durable decision binds the attempt; uncertain operations are not replayed and uncertain budget is not refunded; N01–N04 unchanged; Parallel only on attested hosts.
* **Tests:** Router Core (13 groups, incl. new 9b: 1.2.0 default versus the preserved 1.1.1 configuration; 9c: deterministic replay of the recorded C1/C2 costs and the 1.11 multiplier flip), Router/IPC (13 groups, incl. `policyGroup`: the same task and classification routes Simple under 1.2.0 and Complex under `previousConfig('1.1.1')`, each decision recording its version and configuration digest), Router Recovery (6 groups), corpus (5 groups). All pass on the final source.
* **Mutation testing:** 23 mutants (18 baseline + 5 new on the changed branches: override always on; default turned back on; policy config not passed to the classification profile; planning need dropped from the override; previous configuration not replayable). **23/23 caught, 0 escaped** (`evidence/router-calibration/mutation-23.txt`).
* **Full production lane:** see the addendum at the end of this report (lane result on this exact commit).

## 9. PowerShell status (bounded, separate)

**Unresolved blocker; not a router defect.**
* 25 macOS crash reports of `pwsh` startup (identical `FileLoadException` → `SIGABRT` stack, process lifetime 0.11–0.16 s) in 11 bursts from 19 parent processes, between 15:12 and 15:21 on one day (`pwsh-crash-reports-parsed.json`, `pwsh-crash-bursts.json`). Environment: pwsh 7.5.3, .NET 9.0.8, native arm64, macOS 27.2.1.
* **Controlled stress** of the Controller's own CLI call (concurrency 6/12/24, with and without 8 CPU burners; `pwsh-stress.jsonl`): the last rows are 120/120 and 240/240 successful, 0 aborts, 0 new crash reports. **The crash was not reproduced.**
* No speculative fix was made. **No causal claim** is made about the earlier `blocked` turns: the crash is a candidate mechanism for them, not an established cause.
* Consequence for the lane: a run is rerun and reported as such if a crash window overlaps it (see the addendum).

## 10. Is a policy change justified?

Plan §7 required, on the held-out tasks: no worse verified success; not Pareto-dominated by the baseline; better on at least one of time or tokens in a majority of the tasks where the two policies differ.

* The two policies differ on **one** held-out task, T06 (Complex vs Simple). Both passed 2/2. Simple is faster (60 s vs 109 s) and uses more tokens (38.9K vs 31.7K); it is not dominated. It is better on time in 1 of 1 differing tasks. The rule is **formally met**, on a sample of one task and two runs per arm.
* Dev-set support is only that the Complex decisions on T05 (and T09's 1/3) cost more time without a success being rescued; the dev set cannot justify a change on its own (plan §7), and it did not.
* The 1.2.0 change is conservative by design (the classifier's own assessment is used as given, instead of overriding it with the task text's grounded risk). It keeps the version, digest and replay ability of 1.1.1. It does not claim that "Simple is right more often".
* The held-out set is **spent**: both policies were evaluated on it. A further candidate suggested by its results is a hypothesis for a new set.

**Remaining counterexamples (not fixed):**
1. Router never beats always-Simple on the benchmark (both sets).
2. T10 (held-out, Complex dominates) and T11 (dev, Complex slightly better): the router chose Simple.
3. C1 earlier: unexplained planner effect at n = 2, not predicted by Stage A.
4. Complex `ORCHESTRATOR_INVALID` on T08 (1 of 2).
5. T02 and T07: README-derivable pitfalls fail across strategies; none of the strategies is better.
6. Classification overhead (4–11 s, ≈1–1.6K tokens) is paid on every non-clear task, and does not pay for itself on this benchmark.
7. Decisions on knife-edge margins remain unstable (T05, T07, T09, C2).

**Recommendations (not implemented):**
* A new, larger evaluation (not this holdout) with at least six greenfield multi-deliverable tasks and n ≥ 5 per cell would be the minimum to test a planning-benefit term. Only then should a term be added, behind an inactive versioned configuration.
* Reducing classification overhead (skip Stage B when Stage A's margin is wide) deserves its own measurement.
* A reproducible `pwsh` crash trigger is needed before any lane decision depends on it.

## 11. Verdict

* **Development: GO** (macOS only; adaptive router with policy 1.2.0 behind the trusted composition, `previousConfig('1.1.1')` preserved). Conditions: unchanged safety invariants; no production claim.
* **Production / user-facing: NO-GO.** The router does not beat the cheapest fixed strategy on this benchmark; the policy change rests on one held-out task; there is no monetary cost evidence; Parallel was exercised on one task; the Windows and Linux hosts were not run; the `pwsh` startup crash is unexplained.
* Do not start Sentry, the frontend or canaries on this basis.

---

## Addendum: production lane on the final source

Fresh disposable root from the local DSH 0.2.2-rc.1 test install plus this worktree's sources, real `pwsh`/`node` toolchain, `-Lane production -ContinueOnFailure`, 2026-11-16 18:21–18:52 UTC (≈ 31 min), idle machine, no network proxy leak (all proxies pointed at a dead port).

* **158/158 suites PASS, 3,748 assertions passed, 0 failed** (baseline lane: 157 suites, 3,740 assertions; the difference is the new `NexusNovaCalibrationCorpus` suite, 5 assertion groups, and the 3 added router-policy groups). Router Core, Router, Router Recovery, Router Campaign Fixtures, Router RealHost and Calibration Corpus all PASS (`evidence/router-calibration/lane-production-summary.json`).
* **No `pwsh` crash window overlapped this lane:** the most recent of the 25 crash reports is from 15:21 and the lane started at 18:21; no suite had to be rerun. This is an observation about this lane, not evidence that the crash is fixed (§9).
* The lane ran on macOS only. Windows and Linux hosts were not run.

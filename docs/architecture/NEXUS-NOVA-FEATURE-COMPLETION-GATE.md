# Verified feature completion, and the N03 crash window

2026-12-02. Branch `work/nova-sentry-restore`, on top of R1–R5 (`NEXUS-NOVA-SENTRY-RESTORE-R1-R5.md`). Commits **d68d200a** (Track B),
**0c1be394** and **b9bec262** (Track A), **21079235** (module boundary and tests; the commit every result in §7 was measured on). Offline only:
no real inference, push, merge or deployment. It closes §9.1 and §9.2 of the R1–R5 report.

## 1. The plan

The Controller owns the plan. It is a fold over `plan_version` records in the lifecycle's hash-chained log, and only an authorized **submission**
produces one. A worker, a reviewer and Sentry have no operation on it.

| Requirement | How it holds |
|---|---|
| Stable identity | `I1`, `I2`, …: never reused or renumbered, with a digest over text, criteria, kind and required flag |
| Content | Taken from the user's own words: list items (nested bullets are acceptance criteria) and sentences that ask for, oblige, forbid or specify something. Everything else becomes one `residual` background item, so nothing is dropped |
| No silent removal | No record type removes an item. A fold that finds any inconsistency makes the whole plan unusable (`FEATURE_PLAN_UNREADABLE`), never a partial plan |
| Extension and supersession | A later submission adds items, or replaces one by naming it (`[supersedes I2] …`). An unknown, repeated or same-submission target is refused before anything runs |
| Required stays required | A required item can be superseded only by a required item. Only the user's own word "optional" makes an item optional |

**The states are derived on every read.** Nothing stores "complete".

| State | Meaning |
|---|---|
| pending | Nothing accepted delivers it, or a file it names is missing |
| implemented | An accepted candidate exists, without sufficient current evidence |
| blocked | The newest valid assessment says it is not met |
| verified | Everything in §2 holds |

## 2. Evidence for one item

All of these must hold. A worker's claim is not an input.

| Evidence | Kind |
|---|---|
| A structured reviewer assessment `met`, in a passed and independent review of an accepted candidate, for exactly this item text | **model-based** |
| Every reference checked by the Controller against the candidate's own bytes (exact quote, passed check, real deletion) | deterministic |
| Files the requirement names exist | deterministic |
| A change item cites content the feature really changed. Prose proves only a requirement about prose, so a status file proves no code | deterministic |
| The deterministic checks of the head candidate passed | deterministic |
| The evidence still applies to the head: cited file, mode, transitive imports and build configuration are unchanged, and the dependency graph is known | deterministic |

- The two kinds are recorded separately, with the Sentry evidence the ledger holds for that candidate. Sentry's profile and verdict remain
  the adaptive policy's alone.
- Missing, duplicate, unknown, malformed or truncated assessments count as nothing.
- A review that says "pass" while calling a required item unmet is a rejection.
- **Batched:** up to 10 items are assessed inside the review that already runs. If items are still open, one bounded review-only
  re-assessment of the accepted head follows (at most 8 per feature, repeated only after progress or a new explicit finalization).
- **Boundary:** the N03 review loads only `nova-plan-assessment.cjs`. It cannot read a request, write a plan version or derive completion.

## 3. The gate

`completionGate` is asked by the lifecycle, and again by the verifier for `completeFeature` and `acceptFeature`, so no path bypasses it. The
ledger binds the decision to the plan version, its digest and the head candidate.

1. The plan is readable and the ledger healthy.
2. Every task is accepted.
3. Every required item is verified on the current head.
4. The scope is closed.
5. No blocking defect is open.

Then the existing order is unchanged: completion → owner → **Full Full on the final revision** → acceptance. If that QA leads to a repair, the
affected items are revalidated in the repair's own review, and the gate and Full Full run again on the new candidate.

| Case | Behaviour |
|---|---|
| Closed plan | Completes **autonomously**, in one submission or across several |
| `/finalize` | Closes the scope and asks the same gate. It verifies nothing |
| Inactivity | `dormant`. Idle expiry and every timer are removed |
| Uncertain classification | Scope `unresolved`: never completes until the user confirms the scope |
| Open-ended request | Scope `open`: needs the user's finalization, and a plan that is verified |

## 4. Track B: the N03 crash window

Reproduced first, with a real SIGKILL: a crash between opening the attempt and recording its brief stranded the task (`TASK_NOT_ROUTABLE`).

- **Recovery is idempotent.** The brief is a pure function of older durable evidence, so a restart writes the identical record under the same
  operation key. Only the Controller can do it, and only for an attempt that has produced nothing.
- **Backstop:** a later attempt without a brief is refused (`N03_REPAIR_INCOMPLETE`) instead of running without its instructions.

## 5. Required scenarios

All run on the real Controller with scripted models and a scripted Sentry. The suite is `NexusNovaFeaturePlan` (21 groups) plus
`NexusNovaN03Crash` (7 groups).

| Scenario | Result |
|---|---|
| Two-item plan, one delivered | incomplete; bounded repair, or overruled by the missing file if the reviewer is gullible |
| Worker falsely claims all complete | no effect; a claim file cited as evidence proves nothing |
| Reviewer omits a required item | one re-assessment, then explicitly incomplete |
| Invalid evidence reference (and every other malformed form) | verifies nothing |
| Finalization with unfinished work | refused (typed, directive and UI) |
| Idle with unfinished work | dormant after a simulated year; never complete |
| Requirement supersession | only by naming an open item; tampered records refused, also with consistent digests |
| Verified evidence invalidated by a later change | stale, asked again in the same review |
| Complete in one submission / across several | autonomous |
| Final Sentry QA discovers a defect | reopened, repaired, revalidated, new Full Full |
| Restart during completion or repair | real SIGKILL at five points (decided, final, repair, before and after the re-assessment review): continues, nothing early or twice |

## 6. Changes to existing behaviour and tests

- P1/P2: `sentry-policy`, `-triage`, `-revalidation` and `-budget` are unchanged. `sentry-scope` only exports an existing function. The
  verifier asks the gate, and the ledger validates its binding.
- A feature with an undecided blocking finding now stops **before** final QA. Final QA reports the finding again, so the operator may have to
  decide twice (P2 triage is unchanged).
- **An existing test had accepted unfinished work:** the Complex worker delivered one of three named files. The gate refuses that; the
  fixture now delivers all three.
- Work-unit, lifecycle and dashboard tests restate the new reasons (`plan-verified`, `dormant`, the earlier operator gate).

## 7. Regression (all on `21079235`, sequentially)

The suites, the lane, Lima and mutation ran one after another, about 2 h 25 min in all. The sources were clean, and the commit was the same at
the end as at the start. The power log shows no sleep during the run.

| Run | Result |
|---|---|
| Checkout suites | 85 / 88. The other 3 (ControllerPanel, Profiles and Skills.Runtime) need installed app modules and pass in the lane |
| Installed lane | 11 / 11 (8 RealHost suites, plus those 3) |
| Lima P1 / P2 contract suites (test VM, fake agents) | 40 / 40 and 61 / 61 |
| Mutation (green baseline of 23 suites; a timeout counts as inconclusive) | **402 caught, 0 escaped, 0 stale, 0 inconclusive** |

**What the regression corrected**

- The first complete run (on `b9bec262`) failed one existing suite, `NexusNovaVerification`: the N03 review had come to load the plan writer
  and the request classification. The reviewer's side is now its own pure module, and the isolation check names the forbidden ones.
- In the same run 3 of 401 mutants escaped (FP4, FE8, FE10: the fixture failed for a second reason, which hid the mutation) and 2 were
  inconclusive (G1, OG12: unbounded waits in the tests). All five are now decided by assertions. **No product code was changed for them.** The
  hangs are bounded in the test, not counted as kills.
- Two drafts (FG12, FG13) were removed as second lines of defence; FE8–FE14 cover the first line instead.
- One suite failure in an earlier run was a 14-minute lid-closed sleep in the middle of it. Sleep is now checked for every run.

## 8. Limits

1. **These are scripted doubles.** They show what the Controller decides, not how well a real reviewer assesses requirements.
2. **A requirement that names no file rests mostly on the reviewer's judgement.** The Controller proves that the cited content exists, changed
   in the feature, is current and passed the checks. It cannot prove that the content satisfies the sentence. The reviewer's qualification
   remains **FAILED**, so a wrong `met` with a genuine citation can complete such an item, subject to the checks and the final Full Full.
3. **Background** may be dismissed as `no-requirement` on the reviewer's word alone. Extraction is text-based: one sentence asking for two
   things is one item.
4. An item the reviewer wrongly calls unmet is resolved by supersession or a new finalization; after 8 assessments only by supersession.
5. A task that **ends failed blocks its feature** (`FEATURE_TASKS_OPEN`), including later submissions. Pre-existing; not changed here.
6. A re-assessment costs one additional reviewer request in its own task.
7. Not mutated: `sourcesOf`'s filters, `TASKS_NOT_ACCEPTED`, `FEATURE_SENTRY_EVIDENCE_MISSING`, and the acceptance-stage call of the gate
   (the completion-stage call is).
8. The full `Test-Harness.ps1` lane was not run. The live read-only desktop check was not repeated (the connector is unchanged).

## 9. Release blockers (outstanding)

1. **Production activation** does not exist: `desktop` mode lives in the development composition.
2. **CLI packaging** uses the source checkout's installed modules, not 2.0.4's own lockfile.
3. **Broker security:** no peer authentication, and 2.0.4 allows provider-key writes (Sentry-side).
4. **Real Trinity validation** has not run and needs approval. With it: 2.0.4's run-level behaviour, and the reviewer's per-item
   assessments on a real model.
5. The **reviewer qualification** remains FAILED.

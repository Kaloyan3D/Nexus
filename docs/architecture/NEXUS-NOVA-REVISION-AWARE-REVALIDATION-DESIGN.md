# Revision-aware revalidation of outstanding Sentry findings — root cause, contracts, design, test plan

Baseline `b337d9c9`. Status of the two pending gates at the time of writing (checked 2026-11-23 14:52Z, ledger-derived): Complex gate valid until 2026-11-24T12:19:39Z, natural-Parallel gate valid until 2026-11-24T13:32:50Z; neither has an `escalation_resolved` record. Nothing was decided by the assistant.

## 1. Answer to "can the existing workflow retest C and D?"

**Not without a code-changing repair cycle, and not independently for D at all.** Four existing contracts, each verified in the code:

1. `sentry-repair.cjs finish()` retests only `base.findingKeys`, the keys of the cycle that just ended (`verifier.retest({ featureId, attemptKey, findingKeys: open() })`); `verifier.retest` itself defaults to the cycle's keys (`sentry-verifier.cjs:867`). A finding that is not the cycle's target is never offered to Sentry.
2. The retest is an N01 effect of the repair task and N01 admits Sentry effects only while the task is `executing | candidate_frozen | verifying | reviewing_or_exempt` (`EFFECT_STATES`, `journalRefuses`, verifier lines 95-96, 879-880). `finish()` completes the task *after* the retest ("retest FIRST, complete after"). From then on the head attempt belongs to a completed task and `verifier.retest(head)` answers `TASK_STATE_REFUSES_SENTRY`. The existing `settle()` branch for inconclusive findings acknowledges this by escalating `retest-inconclusive`.
3. A cycle whose repair changes nothing ends `no-change` *before* any Sentry scan (`checkRepairDiff` → `no-change`, `runCycle` lines 109-115): no candidate, no verification, no retest. A cycle only reaches a retest if the worker produces a changed, allowed, N03- and Sentry-verified candidate.
4. `runCycle` picks one finding per cycle (`findingsPerCycle` 1 in the qualification policy), ordered by severity then key, among `outstanding | still-reproduces` and `actionable` findings. A `potential-duplicate` (D) is never repaired or retested on its own; it is cleared when its parent (C) is `resolved-by-retest` (`findingClear`).

Consequence for the Complex gate: a granted cycle 3 targets C (the only actionable open finding). The worker faces code that is already correct. If it changes nothing the cycle ends `no-change` and the grant is spent with C still `outstanding`; if it makes a harmless allowed edit (the natural-Parallel run's cycle 1 also added a test file), the candidate is re-verified and C is retested on the exact new revision, and D is then cleared through C. **So the cycle is not inevitably a no-change loop, but nothing in the workflow guarantees a retest, and D is never independently retested.** There is no supported operator action that retests a finding without a repair cycle. I did not spend or request that grant on the owner's behalf.

## 2. Root cause of the outstanding-finding defect

A finding's lifecycle state changes only through a `retest_concluded` verdict (`sentry-ledger.cjs:255-275`), and a retest is requested only for the keys of the cycle that produced the revision (point 1). A later repair revision can change the code a *different* open finding points at (same file, or a file it imports). That finding keeps its evidence from an older revision, stays `outstanding` and `actionable`, keeps blocking, and (because the cycle limit counts every cycle, including cycles spent on code that is already correct) can exhaust the repair budget and escalate to an operator even though the defect is gone. Both pending gates are instances: Complex (C, D fixed incidentally by cycle 2, which targeted B) and natural Parallel (the INI empty-array finding).

The defect is a **selection** defect, not a verdict defect: every contract needed to revalidate (revision-bound retest, verdict per finding, open-state check, scan budget) already exists and is correct.

## 3. Design: the smallest Controller-owned correction

**Where.** Only `sentry-repair.cjs finish()`, at the one moment the N01 journal admits the effect: after the cycle's own retest and before `nova.complete`. No ledger, verifier, N01/N02/N03/N04, router, lifecycle-stepper or Task API change.

**What.** A pure selector `config/nexus/sentry-revalidation.cjs` (`selectRevalidation`) names the open findings *potentially affected* by the newly published revision. `finish()` then issues **one** additional `verifier.retest` for them (so at most one extra Sentry scan per cycle, bounded by the existing `maxScans`).

Selection (signals are conservative triggers for asking, never proof of a fix):

| Rule | Detail |
|---|---|
| open | state in `outstanding | still-reproduces | retest-inconclusive` (the ledger's own `OPEN_FINDING`); never `resolved-by-retest` or `acknowledged` |
| not the cycle's own finding | those were just retested |
| stale | the finding's latest evidence revision (its retest's revision, else its source run's revision) differs from the new head revision; a finding already evidenced on the head revision is never re-asked (no duplicate paid operation) |
| signal | (a) a changed path equals one of the finding's locations; or (b) a changed path is a transitive import of a location file (the candidate's own import graph, the same graph the repair allowance uses); or (c) the finding has no usable location and something changed (cannot be excluded) |
| order and bound | severity desc, actionable before potential-duplicate, key asc (deterministic); at most `RETEST_MAX - ownKeys` (12 total); the remainder is reported as `omitted`, not dropped silently |
| budget | skipped (recorded) when `repair.scans + 1 > maxScans`; never raises a limit |

**Verdicts.** Unchanged ledger semantics: an *accepted* retest closes a finding only with `no_longer_reproduces` bound to the new revision and content hash (`f.retest.revisionId/contentHash`); `still_reproduces` makes it `still-reproduces` (repairable next cycle); `cannot_tell`, a partial, rejected or failed retest leaves it open as `retest-inconclusive`. Original finding records, ids, evidence ids and triage are untouched; the retest only adds `f.retest` and a state. The Controller never acknowledges, suppresses or downgrades a finding.

**Cycle accounting.** The revalidation happens inside an already-counted, already-verified cycle: `repair.cycles` does not grow, `maxPerFinding` attempts (counted per cycle fingerprint) do not change. The extra scan counts against `maxScans`, exactly like the cycle's own retest.

**Separate retest, not extra items in the cycle's retest.** `validateRetestRun` accepts a retest only if every item gets a counted verdict; adding items to the cycle's own retest would let an extra item's missing verdict turn the cycle target's resolution into `retest-inconclusive`, a regression of the qualified path. A second retest isolates the failure: if it fails, only the extras stay open; the cycle's own verdicts are final.

**Failure semantics.** A failed or refused revalidation never fails the cycle: the cycle already ended `verified`; the outcome is reported in `out.revalidation` (`selected`, `omitted`, `retest | skipped`, never an exception). An inconclusive extra stays open and unresolved; `settle()` then treats it like any inconclusive actionable finding (a later retest attempt is refused after completion by N01 and escalates `retest-inconclusive`, i.e. an operator decides).

**Replay and restart.** `resumeCycle` re-enters `finish()` with the recorded `changedPaths`; the selector excludes findings already evidenced on the head revision, so a concluded revalidation is not paid twice; an unfinished retest of the same selection is resumed by the verifier's existing logic.

**UI.** No schema change. The timeline already renders a retest stage with per-finding verdicts; a retest none of whose items belongs to the cycle's own findings is labelled "Sentry revalidation".

## 4. What this does and does not fix

* Fixes (future runs): incidental fixes by a cycle are revalidated in the same cycle, on the exact new revision, by an independent Sentry retest. In both observed cases it would have prevented the escalation: at Complex cycle 2 the retest set would have been {B} then {C, D}; at natural-Parallel cycle 2 the empty-array finding would have been revalidated.
* Does **not** rescue an already-escalated feature by itself: Complex's C and D are stale *now* and the N01 contract forbids a retest on the completed cycle-2 task. A granted cycle 3 that produces a verified candidate would revalidate them (C as the target, D as an extra). A `no-change` cycle still cannot.
* Does not change acceptance: every gate (open escalation, hold, blocking finding, final Full QA, identical trees) is evaluated exactly as before.

## 5. Candidate second increment (not implemented, needs an owner decision)

For a stale finding that no cycle can reach (the Complex case), the legal moment is the **feature owner's final QA**: the owner task is in an effect-admitting state and `verifier.retest` already supports `positionKind: 'feature-final'` attempts. The missing piece is letting the stepper reach completion/final QA when the only remaining actionable findings are stale-and-unrevalidated after the cycle limit and an operator has resolved the escalation. That changes the order of `featureStatus` (`needs-repair` before completion) and therefore a qualified lifecycle invariant; I recommend deciding it explicitly and calibrating it, not shipping it unasked.

## 6. Focused test plan

Pure selector (`tests/NexusNovaSentryRevalidation.Tests.cjs`, no I/O):
1. incidental fix: changed path equals a location -> selected, reason `location-changed`
2. unrelated files: nothing selected; reason absent
3. dependency signal: changed path is a transitive import of a location file -> selected `dependency-changed`; an importer of the location is not
4. no-location finding selected only when something changed
5. exclusions: the cycle's own findings, resolved, acknowledged, and findings already evidenced on the head revision (stale-revision rule) are never selected
6. retest-inconclusive findings are selected; `still-reproduces` too
7. ordering, bound and `omitted`: severity, actionable before duplicate, key; cap 12 minus own; determinism under shuffled input
8. malformed input is refused without throwing (null graph, missing locations)

Controller with the real Nova foundation and the deterministic fake Sentry (extends `NexusNovaSentry.P2.Foundation` style):
9. incidental fix: bug A (target) and bug B (other, same file) fixed by one repair -> one cycle, two retests, both `resolved-by-retest`, `repair.cycles.length === 1`, original ids and evidence unchanged, retest bound to the new revision and content hash
10. unrelated file: bug in an unrelated file is not retested and stays `outstanding` (one retest only, one scan)
11. stale revision: a finding evidenced on the new head revision is not asked again (no duplicate scan)
12. inconclusive: the revalidation returns `cannot_tell` -> the extra stays open as `retest-inconclusive`, not acknowledged, the cycle target stays resolved
13. partial failure: the revalidation retest fails/partial -> own finding resolved, extras open, cycle still `verified`, completion not blocked
14. scan budget: with `maxScans` leaving no room the revalidation is skipped and recorded, no external call, limits unchanged
15. `still_reproduces` extra: becomes `still-reproduces`, repairable next
16. restart: `resumeCycle` after revalidation concluded issues no second retest
17. architecture guards: no new write path (the module has no I/O, never calls `acknowledge`/`resolveEscalation`), `task-api.cjs` still free of the word that names the QA product
18. regression: the existing P2 suites (Foundation, Core, Ledger, main), the mutation harness, the lifecycle and UI suites unchanged

## 7. What implementation and testing found (added after the build)

1. **Scan-budget arithmetic.** Every Sentry run registered after a repair began counts against `maxScans`, the final Full QA included, and an operator grant never raises it. A revalidation retest therefore must not starve the final QA or a still-needed cycle. Implemented rule (`sentry-repair.cjs revalidate`): revalidate only if `scans + 1 + 2 x neededCycles + 1 <= maxScans`, where `neededCycles` = min(remaining cycles, ceil(remaining actionable findings that are NOT being revalidated / findingsPerCycle)); otherwise skipped and recorded (`skipped: scan-budget`). The first version of this change lacked the reserve and would have broken the qualification configuration (two cycles x (2 + 1) + final = 7 > 6); a test now covers it (`budget reserve`) and mutants RV7, RV11, RV12 keep it honest.
2. The qualification development budget (`REAL_REPAIR.maxScans` 6) could not fund a granted cycle plus the final QA; it is 8 for new features.
3. A retest cannot be issued on top of an inconclusive cycle retest (skipped, recorded): an unreliable answer is not extended with more paid questions.
4. The timeline labels a retest none of whose findings belongs to the cycle as "Sentry revalidation" (`purpose: revalidation`), derived from existing ledger records; no schema change.
5. Not implemented, as designed: the second increment (final-QA revalidation of findings no cycle can reach). It would be the only way to give an already-escalated feature like the Complex run an independent verdict, and it changes a qualified ordering of `featureStatus`.

## 8. Second increment, implemented: evidence-only revalidation on the unchanged head candidate, and scan-budget admission

### 8.1 Why the final QA attempt of the feature owner is the carrier (the N01 contract)
A Sentry effect may only be journaled against a task in `executing | candidate_frozen | verifying | reviewing_or_exempt`. The head candidate's own task (the last repair task) is `complete` by the time a stale finding is looked at, so it can no longer carry anything. The feature OWNER task is created in `executing` (`createOwner`) and stays open until acceptance; its **final QA attempt** (`positionKind: feature-final`, `taskId` = owner) is bound to exactly the head candidate (`completed.headCandidate`), shares the head's Sentry revision (the final QA reuses it, no new revision is created) and is already a supported carrier of `verifier.retest` (`a0.positionKind === 'feature-final'`). So no ledger, N01 or verifier change is needed: the retest is the existing retest, carried by the existing owner attempt.

### 8.2 Control flow (Controller-owned, `nova-lifecycle.cjs` stepper + `sentry-repair.cjs`)
1. `settle()` (feature not yet completed): `revalidationPlan` computes the **stale** open findings (their evidence is older than the head revision AND a verified repair after that evidence changed their location or a transitive import; cumulative over cycles, `changedSince`). The plan is `wanted` only if every actionable finding is stale (otherwise something known-current still needs a repair and the in-cycle revalidation handles the stale ones) and the allowance fits (final QA + retest). `settle` then stops with `revalidate` instead of spending a cycle, and the stepper completes the feature with the Controller authority.
2. Stepper, feature completed, plan still `wanted`: create the owner (if absent), run the mandatory final Full QA (which is needed anyway), then `revalidateEvidenceOnly` = ONE `verifier.retest` of the stale findings (up to 12) carried by the accepted final attempt. No repair task, no new candidate, no new revision, no cycle count.
3. Outcomes by the ledger's unchanged rules: an accepted `no_longer_reproduces` bound to the revision and content hash closes a finding; `still_reproduces` makes it actionable again and the existing reopen-for-repair path runs (within its limits and the admission below); `cannot_tell`, partial, failed or invalid evidence leave it `retest-inconclusive`, still blocking acceptance, surfaced as the operator's findings gate; nothing is acknowledged.
4. Durable and exactly-once by the existing records: `retest_planned` (the request) -> effect intent / outcome for `run-retest` -> `retest_concluded` (the result). A crash after the plan is resumed from the same record (never planned or started twice); an ambiguous start is recorded uncertain, reconciled to the existing Sentry run and the owner task is held for an authenticated operator (the existing hold contract), never replayed.
5. A legacy feature that already escalated (`cycle-limit`) is not touched. After an authenticated operator resolves the escalation WITHOUT granting a cycle (a human decision the assistant did not take), the same stepper completes it, runs the final QA and the revalidation instead of re-escalating.

### 8.3 Scan budget: worst case and admission
Counted by the ledger against `maxScans` from the first repair cycle on: every registered run and retest run. Units: cycle = verification run + its own retest = **2**; mandatory final Full QA = **1**; evidence-only revalidation = **1**; in-cycle revalidation = **1**.

| Path | Scans after the first cycle began |
|---|---|
| each repair cycle | 2 (+1 if in-cycle revalidation runs) |
| final Full QA of a head | 1 (once per completed head; again after a reopen) |
| evidence-only revalidation | 1 |
| stale-only, no cycle needed | final 1 + revalidation 1 = 2 |
| still_reproduces then one more cycle | final 1 + revalidation 1 + cycle 2 + final 1 = 5 |

Admission (`limitReached(v, lim, needScans)`): a repair cycle, a reopen-for-repair and a retry of an inconclusive retest are admitted only if `used + own scans + the final QA <= maxScans`; otherwise a `scan-budget` escalation is recorded with the numbers (`... cannot fund this step and still leave the mandatory final Full QA: u used, n needed; an operator grant raises the cycle count, never the scan budget`). The evidence-only revalidation is admitted only if final + retest fit; if not, the findings stay unresolved and the plan says why. Limits of existing ledgers are never changed.

### 8.4 Security gate (contract found, implemented as an N03 check)
`config/nexus/dev/security-regression-pack.cjs`, contract `nexus.security-regression/1`, is registered as the N03 check `security` next to the project's own `unit` check in the real-mode development composition (hash-pinned together with the composition) and requested by the lifecycle for every task and repair of a feature. A failing candidate fails deterministic verification (a refusal, no Sentry scan, no repair cycle, never accepted). It is not a general scanner; what a production-wide gate would require is stated in the report (limitations).

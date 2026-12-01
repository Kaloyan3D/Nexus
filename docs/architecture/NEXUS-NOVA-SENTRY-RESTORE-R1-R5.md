# Restoring R1–R5: the adaptive Sentry verification in Nova, end to end

2026-12-01. Branch `work/nova-sentry-restore` (from `work/reviewer-context`, which is the competition build plus the corrected reviewer).
Commits: **1584361a** (R3, R1, R2), **0b85026a** (R4, R5), then the regression fixes **6b550358**, **be482b5a**, **0194154f**, **eef5b952**,
**b265cd4d** (the commit every result in §8 was measured on). Implemented in the approved dependency order, with deterministic offline tests
first. **No real inference.** No push, merge or deployment. The P1/P2 architecture is preserved in its entirety: policy, scope, contract,
adapter, ledger, verifier, triage, repair, retest and revalidation are reused, not replaced. The only P1/P2 code changes are listed in §6.

## 1. R3: the N03 repair lifecycle

| | |
|---|---|
| Trigger | The task's N03 verdict failed **and** the failure is actionable: a deterministic check that ran and failed (its exit code and output tails are concrete), or an independent review that rejected the candidate with at least one high/medium `regression` or `requirement` finding (from a reviewer that does not classify: a high/medium finding naming a file) |
| Never repaired (fail closed) | Candidate-integrity failures; checks or reviews without a verdict (provider error, identity/nonce mismatch, truncated reply): these keep the existing hold for an explicit operator decision; rejections whose only findings are pre-existing, out of scope or low severity; anything over the attempt limit (default 2) |
| Mechanism | The **existing task state machine**: `repair_pending → executing`, the next attempt of the **same** task (`core.nova.openN03Repair`, Controller-internal). The Controller records a bounded repair brief (failed checks with their output, blocking findings) as trusted evidence on the new attempt. The worker or orchestrator receives the unchanged request plus that brief (Simple, Complex and Parallel alike) |
| What is preserved | The request is unchanged. The strategy, role pins and budget scopes of the repaired attempt are kept: the router follows the brief chain, so a repair is never re-classified onto another strategy. Budget: the worker continues on its own scope; the new review gets one reviewer scope **carved from the task's own root budget** (sized like the routed reviewer allocation), or there is no repair (`N03_REPAIR_BUDGET`). Nothing is granted beyond the task's authorization |
| Re-verification | From scratch: every deterministic check runs again, and a **new** independent review receives the original request, the brief as Controller instructions, an N03-repair scope, and a diff against the workspace **before the task** (the whole change is judged). **Sentry never receives a candidate N03 has not passed** |
| Outcomes | Accepted after the repair; `N03_REPAIR_LIMIT` (the cause named: deterministic and/or reviewer); `N03_REPAIR_NO_CHANGE` ("the previous candidate's failure stands"); `TASK_VERIFICATION_FAILED` with the precise reason |
| Second-attempt correctness | A second attempt suffixes the journal operation keys its executor uses once per attempt; the first attempt keeps its historical keys byte for byte. The "already ran" guards and the execution check are scoped to the current attempt |

## 2. R1: standalone tasks, features and subsequent tasks (Controller classification)

`config/nexus/nova-work-classification.cjs`, `nexus.nova-work-classification/1.0.0`: deterministic, recorded with every unit. It is
**independent of the execution strategy**: it carries no strategy field, and Simple/Complex/Parallel stay the router's decision.

| Class | Rule |
|---|---|
| Subsequent | An **open** feature of the **same conversation and workspace**, plus **positive evidence**: an explicit continuation ("Next:", "Also", …), a reference to the feature, or `/continue`. Sharing the conversation, or some vocabulary, is never enough. An explicit "unrelated / separate / new feature" never joins |
| Feature | A plan (two or more listed items, or three or more imperative objectives), an open-ended multi-request intent, a long request, or `/feature` |
| Standalone | A short, single-objective request, or `/standalone` |
| Uncertain | The **conservative path**: a separate feature (Full Fast now, Full Full at completion). Never standalone, which could exempt it, and never a join, which could target it |

**The policy stays the sole authority.** The lifecycle registers a standalone unit (`multiTask: false`) or a feature, and `verifyTask` plans
a standalone unit against the task's captured pre-task baseline. That gives the policy the real diff: `deterministic-only` is reachable
again, and its risk escalation applies. An unavailable baseline leaves the diff unknown, and the policy escalates. A risky standalone task
whose Sentry QA finds an actionable defect is repaired and retested like any other: a standalone unit may hold the repair task of its own
open repair cycle (§6). The baseline is used **only** for a unit the lifecycle classified standalone; a unit the shadow verifier registers by
default is planned as in P1. A standalone unit with findings that are uncertain (not actionable) waits at the **existing authenticated operator
gate**; only an acknowledgement lets it end. The user's explicit choice (`workKind`, or a typed directive) is honoured within these rules. Directives are stripped
from the worker's text.

## 3. R2: feature continuity and completion

- **Submissions are durable records** (create-once, before any effect). A feature spans submissions of the same authorized conversation and
  workspace. Each submission is **its own task**, with its own admission and budget.
- **Identity is stable:** the feature ledger, and so the Sentry project and its revision history. A subsequent task is planned against the
  accepted baseline (`feature-subsequent`): changed and impacted paths, Targeted Fast, the existing unsafe-scope Full fallback, and
  revision-bound repair and retest.
- **Completion happens only when the Controller decides the feature is due.**

  | Reason it is due | Condition |
  |---|---|
  | `plan-delivered` | The request is not open-ended and its submission's task is accepted: autonomous completion. **The plan's items are not checked (§9.1)** |
  | `finalization-requested` | Explicit finalization, for example "Finalize the feature." or `/finalize` |
  | `idle-expiry` | An open-ended feature idle beyond its TTL (default 24 h): never open indefinitely. **Its plan may be unfinished (§9.1)** |

  Every task must still be accepted and complete; the ledger enforces it again. Then the existing completion → owner → **Full Full on the
  final (existing) revision** → acceptance. A completed feature is never a join target, so it is not silently reopened.
- **Distinct states:** each submission has `taskPhase` and its own `phase` (for example `task-accepted`); the unit has `featurePhase`
  (`none` for standalone, `open`, `final-qa`, `accepted`, …). Native chat passes its conversation, records each run's submission and shows
  that submission's phase.
- **Restart recovery** works from the durable records: a pending submission is re-submitted idempotently; the first submission keeps its
  original key, so a concurrent driver can never create a second first task.

## 4. R4: production Sentry connectivity

- **Audit first** (`NEXUS-SENTRY-2.0.4-CONTRACT-AUDIT.md`): 2.0.4 is contract-compatible, so `productVersions` becomes
  `['2.0.1', '2.0.4']`. Everything else in the contract and evidence validation is unchanged.
- **Correctly packaged CLI.** The macOS 2.0.4 app ships no CLI client. `scripts/Build-SentryCli.mjs` builds it from the **exact source
  commit**: `git archive`, the source checkout's own esbuild, read-only. It writes a `sentry` launcher and a `BUILD.json` with digests. The
  connector pins the launcher digest.
- **`sentry-desktop-connector.cjs`:**
  - socket discovery with Sentry's own rule from the **operator's** HOME/TMPDIR (a host's isolated ones would miss it);
  - the read-only broker handshake;
  - the **unchanged** adapter pointed at the packaged launcher;
  - the guest probe on the app's **own** limactl and Lima home;
  - host-path import, which the 2.0.4 app stages into its VM itself.

  There is no second runtime or VM.
- **Composition:** activation mode `desktop` with host `start.sh --nova-desktop`. The benchmark modes (`simulated-sentry`, `intercepted`,
  `real` with the test broker) are unchanged and separate.

## 5. R5: automatic startup

`ensureReady` reuses the running app when its broker answers (welcome, protocol 1, an approved product version) **and** its runtime reports
`connected`. Otherwise it starts the installed app in the background (`open -g -b io.sentry.qa.desktop`) and waits for that verified
readiness with a deadline.

- Single-flight and cached.
- Failures stop with `SENTRY_UNAVAILABLE` and the reason: start disabled, not installed, start failed, version not approved, handshake
  refused, readiness timeout.
- **Lazy:** every adapter call is gated, and the verifier never calls the adapter for a deterministic-only plan. A deterministic-only task
  never starts, or even checks, Sentry (tested end to end).
- It never stops or restarts the app.

## 6. Changes to P1/P2 code (minimal, behaviour-preserving)

| File | Change |
|---|---|
| sentry-verifier.cjs | `registerTask`: a standalone unit may additionally hold the repair task of its own open repair cycle; `isStandalone` exposed |
| sentry-integration.cjs | `verifyTask` passes a standalone unit's pre-task baseline (`baseCandidate`, which P1 already supported); `createLimaRuntimeProbe` accepts `limaHome`/`home` |
| sentry-repair.cjs | The repaired origin is the latest task of the feature's own work (for a one-task feature, its first task, as before) |
| sentry-contract.cjs | `productVersions` adds 2.0.4 (after the audit) |
| sentry-policy.cjs, sentry-scope.cjs, sentry-ledger.cjs, sentry-triage.cjs, sentry-revalidation.cjs | **unchanged** |

## 7. Validation

The ten scenarios run deterministically offline, on the real Controller with the doubles:

| # | Scenario | Suite | Result |
|---|---|---|---|
| 1 | Small standalone → deterministic-only (no Sentry call, no project) | NexusNovaWorkUnits | pass |
| 2 | Risky standalone → risk-escalated Full Fast | NexusNovaWorkUnits | pass |
| 3 | New feature → Full Fast (task accepted, feature open) | NexusNovaWorkUnits | pass |
| 4 | Subsequent → Targeted Fast, same Sentry project | NexusNovaWorkUnits | pass |
| 5 | Unsafe targeted scope → Full fallback | NexusNovaWorkUnits | pass |
| 6 | Actionable N03 rejection → bounded repair → independent re-verification | NexusNovaN03Repair | pass |
| 7 | Sentry finding → repair → revision-bound retest | NexusNovaWorkUnits | pass |
| 8 | Authoritative completion → Full Full on the final revision | NexusNovaWorkUnits | pass |
| 9 | Unrelated submission → its own unit | NexusNovaWorkUnits | pass |
| 10 | Restart across submissions of an open feature | NexusNovaWorkUnits | pass |
| — | Autonomous completion; idle expiry; no reopening; classification rules | NexusNovaWorkUnits | pass |
| — | Connector: discovery, reuse, start, every failure, gating, laziness | NexusSentryDesktopConnector | pass |
| — | Live read-only against the running desktop (autoStart off) | tests/live/NexusSentryDesktop.ReadOnly.mjs | ready 2.0.4, contract accepted, guest probe unset, 0 starts |

| — | Risky standalone with an actionable finding: repair and retest in its own unit; any other task refused | NexusNovaWorkUnits | pass |
| — | Standalone with an uncertain finding: operator gate, across a restart | NexusNovaWorkUnits | pass |
| — | Repair authority (Controller only) and budget (root full, worker exhausted) | NexusNovaN03Repair | pass |

These use scripted doubles for the models and for `sentry`. They show the Controller's decisions, not how real models or real Sentry behave.

**Existing suites updated deliberately.** One change widens a check: the activation guard's environment allowlist gains the desktop mode's
three non-credential variables. The rest restate new behaviour.
- Suites that test the feature pipeline now declare it (`workKind: 'feature'`, or a typed `/feature` where only text can be sent).
- Two expectations moved from a terminal `TASK_VERIFICATION_FAILED` to R3's `N03_REPAIR_NO_CHANGE`. In both, the scripted worker repeats
  itself, so the failure stands. Nothing is accepted, and nothing reaches Sentry.

## 8. Regression (all on `b265cd4d`, sequentially, sources clean and unchanged from start to end)

| Run | Result |
|---|---|
| Checkout suites | 83 / 86. The other 3 (ControllerPanel, Profiles, Skills.Runtime) need installed app modules that a source checkout does not have; they pass in the lane |
| Installed lane | 11 / 11 (8 RealHost, plus those 3) |
| Lima P1 / P2 contract suites (test VM, fake agents; host build `c054f1a`, whose three checked modules match the guest's byte for byte) | 40 / 40 and 61 / 61 |
| Live read-only check on the operator's running Sentry 2.0.4 | ready, contract accepted, probe `unset`, 0 starts |
| Mutation | 331 mutants: 329 caught, 0 escaped, 0 stale, **2 inconclusive** (the runner exits 1). G1 and OG12 each remove a termination condition; the suite then hangs in the group that tests that decision (unmutated: 31 s and 22 s). Consistent with detection, but not counted as kills |

This is not the full `Test-Harness.ps1` lane; that was not run on this branch.

**What the regression corrected**

- **An earlier campaign result was unsound and is withdrawn** ("294 caught, 0 escaped", on `0b85026a`). The runner did not check that its suites
  pass unmutated; `Sentry.Foundation` was red, so 2 kills (I1, I2) were invalid. It counted timeouts as kills, and two anchors (RV9, RV10) had
  been stale since before this branch. It also did not cover most R1–R5 code. The runner now requires a green baseline and reports timeouts
  as inconclusive; the anchors are restated and 35 R1–R5 mutants were added (one further draft, L-R2, was dropped as unreachable).
- **The first sound run** over the new and unproven mutants gave 33 caught, 11 escaped, 1 inconclusive. The escapes were closed with tests,
  except that RV9 was retargeted to the decision that is reachable, L-R2 was dropped and L-R3 was retargeted to the new gate. One new
  assertion was itself vacuous (its hook never ran) and was repaired after its mutant escaped.
- **Product defects found and fixed:** (a) the default shadow path could fall from Full Fast to deterministic-only; (b) a standalone task with
  an uncertain finding was a dead end: no operator gate, shown as still running.
- **D1** (desktop: unapproved version) was inconclusive in two batches. The first hang is explained (an open server kept a failed test alive,
  now fixed); the second was not reproduced or explained. It has been caught in every run since, including the final campaign.
- **The P1 Lima isolation check** now uses the P2 suite's guest-database digest, because its host CLI snapshot needs `OPERATOR_SENTRY`, which was
  not set. It covers the database inside the **test VM**. It says nothing about the operator's running desktop app and its own VM.

## 9. Remaining blockers

1. **REQUIREMENT NOT MET: the Controller does not verify that a feature's plan is complete.** Measured with the scripted doubles: a two-item
   plan of which the worker delivered one was accepted as `plan-delivered`, and an uncertain one-submission request completed at once. The
   plan is recorded but never compared with the result, and `idle-expiry` can complete an open-ended feature with undelivered work. The
   scripted reviewer cannot see a missing requirement; a real reviewer might, but nothing in the Controller does. Owner decision needed.
2. **N03 repair crash window (from reading the code; not reproduced).** A crash after the new attempt is opened and before its brief is recorded
   leaves an attempt without a brief: expected to fail closed (no routing decision, so no run) and to strand the task. Simulating it was
   attempted and failed because the store is frozen.
3. **Real Trinity validation not run.** `NEXUS-TRINITY-VALIDATION-PLAN.md` is prepared. It needs approval: Sentry's own agents use real
   providers, which the Nexus egress guard does not cover.
4. **The 2.0.4 run-level behaviour is unverified live:** import/update read-back, targeted runs, retest, nonce reconciliation and
   `hashVersion` on real results. Background start (`open -g`) was tested only against a fake broker.
5. **Nova activation is development-only (pre-existing).** The `desktop` mode lives in the development composition, so the production connector
   is not reachable from a production activation.
6. **The reviewer qualification remains FAILED.** R3's repairs and §9.1's only safeguard both depend on that reviewer.
7. **CLI packaging uses the source checkout's installed `node_modules`.** A release build should install 2.0.4's own lockfile.
8. **Classification is deterministic and text-based.** Joining needs explicit continuation evidence, so a related request without a marker
   becomes its own unit.
9. **The broker has no peer authentication, and 2.0.4 adds provider-key writes to its allowlist** (Sentry-side). Nexus's adapter cannot
   express them.
10. **The leftover test broker** (pid 23323, VM `nexus-a1-linux`) is still running. Whether to stop it is the operator's decision.

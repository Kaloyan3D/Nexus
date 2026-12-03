# Nexus Nova — Sentry Integration P1: CLI adapter, revisions and adaptive verification

Branch `work/nova-sentry-p1` (worktree `Nexus-nova-sentry`) on `6375692b` (`work/nova-router-calibration`). Sentry baseline: `c054f1a` on `dev/macos-lima-adaptation` (upstream v2.0.1 + the audited macOS/Lima patch). Local only: nothing pushed or merged, no production feature enabled, no frontend, no canary, no paid or real-provider call, no change to Sentry's installation, source tree, operator projects, credentials or the operator's Lima data.

**Verdict: Development GO (macOS, shadow mode only). Production NO-GO.** The foundation is implemented and validated end to end against the *real* macOS `sentry cli` → Desktop-broker code → Sentry runtime in the Lima guest on a disposable data root, with deterministic fake agents. It is evidence-only: no mandatory gate, no repair loop, no effect on N03/N04. Section 11 lists what is not established and the contracts that turned out incompatible.

Evidence classes used below: **UNIT** (deterministic suites, fake `sentry` executable) · **CTRL** (a real Controller: N01 journal, N03 snapshots, Foundation, hold resolution; fake `sentry`) · **LIVE** (disposable macOS/Lima run: the real CLI launcher, real broker modules, real Sentry runtime; fake agents) · **UNVERIFIED**.

---

## 1. What was built

| Piece | File | Role |
|---|---|---|
| Contract | `config/nexus/sentry-contract.cjs` | the pure `nexus-sentry-revision/1` rules: capability validation, envelope parsing, definite-vs-uncertain failure classification, canonical-result acceptance, stored-text sanitization |
| Scope | `config/nexus/sentry-scope.cjs` | Sentry's import view of a candidate (the two 2.0.1 filters, ported), the contentHash Sentry will record, revision diff (add/modify/delete/rename), static dependency graph, Targeted scope, path validation |
| Policy | `config/nexus/sentry-policy.cjs` | versioned, deterministic verification selection (deterministic-only / Full Fast / Targeted Fast / Full Full), independent of the strategy router |
| CLI adapter | `config/nexus/sentry-cli.cjs` | the only place a Sentry process starts: allowlisted launcher, argv arrays, allowlisted environment, bounded output and deadlines, no shell |
| Ledger | `config/nexus/sentry-ledger.cjs` | the durable, hash-chained, fenced **feature verification ledger** with a rule-enforcing reducer |
| Verifier | `config/nexus/sentry-verifier.cjs` | plan → bind revision → run → monitor → ingest → conclude → accept; reconciliation, recovery, operator resolution |
| Integration | `config/nexus/sentry-integration.cjs` | trusted-composition adapters: N03 snapshot store, N01 task journal, hold bridge, Lima runtime probe, shadow controller |
| Foundation hook | `config/nexus/nova-foundation.cjs` (+9 lines) | an opt-in `config.sentryHold`: held `sentry-*` effects are classified by the verifier's read-only observation; absent = byte-for-byte the old behavior |
| Lane registration | `scripts/Test-Harness.ps1` (+4) | the four new suites |

The only changes to existing production files are that hook and the registration. N01–N04, the Task API, IPC, the router, Simple/Complex/Parallel and the hold resolution do not mention Sentry (CTRL asserts it).

## 2. Architecture (source-specific)

```mermaid
flowchart TB
  subgraph Nova["Nexus Nova Controller (sole task authority)"]
    EX["Simple / Complex / Parallel executor<br/>(strategy router — unchanged)"] --> CAND["frozen candidate<br/>snapshot.cjs (N03)"]
    CAND --> N03["N03 verification<br/>verification.cjs"]
    N03 -->|"passed verdict"| SHADOW
    N04["N04 completion<br/>completion-policy.cjs"]
    subgraph P1["Sentry integration P1 (shadow, trusted composition only)"]
      SHADOW["sentry-integration.cjs<br/>createSentryShadow.verifyTask"] --> VER["sentry-verifier.cjs"]
      VER --> POL["sentry-policy.cjs<br/>profile selection"]
      VER --> SCOPE["sentry-scope.cjs<br/>diff · impact · Targeted scope<br/>expected contentHash"]
      VER --> LEDGER["sentry-ledger.cjs<br/>feature ledger (hash chain, fence)"]
      VER --> CLI["sentry-cli.cjs<br/>allowlisted spawn"]
      VER --> CON["sentry-contract.cjs<br/>result acceptance"]
      VER -. "effects + trusted observations" .-> JRN["N01 task journal<br/>task-store.cjs"]
    end
    JRN -->|"uncertain effect ⇒ task held"| HOLD["hold-resolution.cjs<br/>(authenticated operator)"]
    HOLD -. "driver.classifyHeldEffect (opt-in hook)" .-> VER
  end
  CLI -->|"sentry cli … --json"| LAUNCH["macOS launcher<br/>~/Projects/Sentry/sentry"]
  LAUNCH -->|"Unix socket, NDJSON v1"| BROKER["Desktop broker<br/>cli-server.ts"]
  BROKER --> SVC["DesktopApplicationService<br/>macos-lima-platform.ts"]
  SVC -->|"limactl shell … node host.js --stdio"| RT["Sentry runtime (Lima guest)<br/>ProjectManager · RunCoordinator · SQLite"]
  N04 -. "never reads Sentry" .- P1
```

Data flow of one verified task: N03 passes → `verifyTask` reads the task and its frozen candidate from N01 → the policy selects a profile from the candidate diff, the baseline and the task text → the verifier materializes the candidate where the Sentry runtime can read it, imports it (add/update) or reuses the existing revision, reads the revision list back and compares the hash with Nexus's own → starts a run bound to that revision (`--revision`, nonce in `--instructions`) → polls `run status` → fetches `run result` → validates it against the request → concludes in the ledger and records trusted observations in the task journal. The task's completion path is not touched at any point.

## 3. Adaptive verification (versioned policy `nexus.sentry-verification-policy/1.0.0`)

| Condition | Profile | Sentry arguments |
|---|---|---|
| small, bounded, low-risk **standalone** task with a **known** diff | `deterministic-only` | none: N03 only, **no Sentry call** (UNIT: the fake saw zero calls) |
| larger/difficult standalone task, or an unknown diff | `full-fast` | `--mode full --depth fast` |
| first accepted-baseline task of a feature (A1) | `full-fast` | `--mode full --depth fast` |
| later feature tasks (A2, A3 …) | `targeted-fast` | `--mode targeted --depth fast --paths <derived>` |
| authoritatively completed feature | `full-full` | `--mode full --depth full` on the existing final revision |

Rules that make it conservative: risk can only raise the profile; a feature task is never exempt from Sentry; the deterministic exemption needs a known diff of ≤ 3 files, 1 unit, no deletion and no risk marker (security, database, concurrency markers in paths **or** task text); an unsafe scope reason (shared interface, deleted file with importers, rename with importers, build/dependency config, unanalyzed language, > 100 paths that cannot be broadened, no existing path, no accepted baseline, truncated dependency graph) or a high-risk/cross-module change raises Targeted to Full; the final profile is refused unless the Controller recorded the feature as completed from trusted authority — the task text "the feature is complete" is not an input. The policy **refuses any input field naming a strategy/executor/router**, so it cannot be merged with the strategy selection. Every plan records `policyVersion`, the configuration digest and the escalation reasons (ledger + trusted observation).

A task's **position** is derived from accepted baseline progress in the ledger, never from labels or order: with no accepted candidate it is `feature-first`, otherwise `feature-subsequent`; failed, rejected or unaccepted attempts are recorded but are never baseline progress (UNIT).

## 4. Revision lifecycle and Targeted QA

* **Baseline.** The previous *accepted* candidate of the feature — not "the last imported Sentry revision". UNIT proves it: A2's attempt is imported into Sentry but rejected, A3's diff is computed against A1.
* **Diff, independently of Sentry.** From the trusted N03 manifests: added, modified, deleted, renamed (unique content-digest pair), mode-only. Impact: a bounded static import graph (JS/TS relative imports, Python relative imports) with transitive importers (depth 2) and the importers of deleted/renamed-from files from the *previous* graph. Unanalyzed languages and a truncated graph make the scope unsafe.
* **What Sentry will import.** The two 2.0.1 import filters (hash exclusions + generated-source selection) are reproduced, including the "file named like an excluded folder is kept" rule. Excluded-only changes are therefore *not relevant*.
* **The hash is reproducible.** Nova candidates contain only internal symlinks, so Sentry's link-scope classification is reproducible; Nexus computes the `contentHash` Sentry will record. It was validated **against real Sentry on an adversarial tree** (excluded folders, `a`/`a-b`/`a.b` ordering, empty directories, internal/broken/directory/excluded-target links, non-ASCII names) and is pinned in a **golden vector** (`1d956bc2…e6ba`, UNIT) and in every LIVE binding (`hashMatches: true`). A revision whose hash differs from the candidate's is recorded, never bound, and no run starts on it.
* **Update only when needed.** If the candidate's computed hash equals the hash of the revision Sentry already holds, the existing revision is reused: no `project update` (an identical update would create a new revision with the same hash). LIVE: excluded-only and unchanged candidates left the real revision count unchanged, and the final Full Full ran on the existing final revision (3 revisions before and after).
* **Targeted scope.** Existing, imported, canonical, project-relative paths only: changed + impacted (never a deleted or renamed-from path); > 100 broaden to directories when they fit, else Full; commas (not representable in `--paths`), `..`, absolute, backslash, excluded, duplicate, > 500 chars are refused. Validated **before** `run start`.
* **Explicit binding.** Every run passes `--revision <id>`; the ledger records which revision holds which candidate.

## 5. The CLI adapter and the contract it enforces

* One absolute launcher whose real path has the basename `sentry`, is a regular executable file and (optionally) matches a pinned sha256. Arguments are an **argv array** ending in `--json`; `shell: false`; the child runs in its own process group and the group is killed at the deadline (a stuck launcher or its `node` child cannot hold the Controller; UNIT found and fixed a pipe-holding grandchild). Output is bounded; over-limit output is **too-large**, not a failure (UNIT found and fixed a precedence bug: the kill signal masked it).
* Environment = allowlist (`PATH HOME TMPDIR LANG LC_* USER LOGNAME SHELL LIMA_HOME` + an **informational** `SENTRY_CLI_CLIENT_NAME`). `SENTRY_CLI_TRANSPORT`, `SENTRY_CLI_PIPE_PATH`, `SENTRY_DATA_ROOT`, `SENTRY_LIMA_INSTANCE`, `SENTRY_IMPORT_INCLUDE_ALL`, every other `SENTRY_*`, credentials and `NODE_OPTIONS` can never reach the child. The client name is a label, not authentication.
* Only allowlisted commands exist: no retest, web, tools, profile, `--wait`, export, delete, settings or toolchain call is expressible.
* **Runtime configuration is verified, not scrubbed.** Scrubbing the host environment proves nothing about the Lima guest (`limactl shell` forwards no variable; verified). A fixed read-only guest probe reads `SENTRY_IMPORT_INCLUDE_ALL`; only `unset`/`0` pass, an empty/failing/unparsable answer is `unknown` (refused), and **every accepted result must show `hashVersion 2`**.
* Preflight (each attempt, before any mutation): `cliContractVersion 1`, `ipcProtocolVersion 1`, an approved broker-reported product version (a missing `productVersion` means direct transport), the required features and the top-level `asyncRunStart`/`runResultExport`, the requested agents, the runtime probe. LIVE found that the audit listed `asyncRunStart`/`runResultExport` under `features`, whereas the real document has them top-level; corrected.
* **Failure classification.** A mutating call is `refused` only for a code that proves Sentry did not act (`ACTIVE_RUN_EXISTS`, `PROJECT_LOCKED`, `INVALID_ARGUMENT`, `*_NOT_FOUND`, `SENTRY_DESKTOP_NOT_RUNNING`, `PROVIDER_NOT_READY`, …); a timeout, a signal, a cut connection, unparsable output, `INTERNAL_ERROR` and `RUN_MAY_HAVE_STARTED` are `uncertain`; `EXPORT_TOO_LARGE`/`RESPONSE_TOO_LARGE` are `too-large` (evidence not obtained); `PROJECT_COPY_DRIFT` stops everything. Exit code 5 (findings) is not a failure.

## 6. Durable execution, ledger and recovery

**Ledger** (`<data>/nexus/nova/sentry/features/<ft_…>/ledger.jsonl`): one append-only, sha256-chained record per line, fsynced, writable only under the host installation lock and the generation named by `epoch.json` (the N01 fence). A torn tail refuses writes until `recover()` truncates it; any other damage is `corrupt` and is never repaired. The **reducer enforces the rules on every append and every replay**, so a forged record with a valid chain that breaks a rule is corrupt (UNIT):

* effects are intended before they are dispatched, under the single project lease; an unresolved effect blocks every later effect and the lease release; only an uncertain effect is resolved — by reconciliation or by a **named** operator;
* a project update never overlaps a non-terminal run; a run is registered only for a succeeded run-start of the same attempt and revision; a terminal run never changes;
* a hash-mismatched revision never binds an attempt and can never be reused; a candidate is accepted only after a usable verification **and** the N03 verdict; the final QA is planned only after the feature was completed; a feature is completed only by a trusted authority from tasks that are accepted **and** authoritatively `ready_to_complete`/`complete` in their own N01 journals (re-read, not claimed).

**Effect discipline** (project add/update, run start, run cancel), identical for each: lease → N01 `beginEffect` (journal first: it may refuse a held task or a state that admits no effect, and then nothing is recorded or called) → ledger intent with the pre-operation observation (revision ids / run ids) and, for a run, a **correlation nonce in `--instructions`** → exactly one CLI call, **never retried by the verifier** → outcome `succeeded` / `failed` (provable refusal) / `uncertain`.

**Uncertain outcomes** are reconciled from read-only observation under the lease: an update by the **set difference of revision ids** (exactly one new, current, expected-hash revision, project `ready`); a project add only if exactly one new project matches; a run start by **exactly one nonce match** in `run list` + `run show`. Anything else is held: several new revisions, several nonce matches, a run without the nonce, an unreadable run, a non-quiescent project, and **no matching run at all** — Sentry has no idempotency key and a request may still be in flight, so absence is not proof. A Sentry that cannot be observed concludes nothing and holds nothing (retryable). An uncertain journal effect holds the **real task** (N01), the verifier pauses until the authenticated operator resolves and releases the hold, and the authenticated hold resolution classifies the effect through `classifyHeldEffect`: `confirmed-completed` only from Sentry's own state, `unknown` (abandon only) otherwise; `assert-failed` is refused for these effects (CTRL).

**Crash recovery** continues from the ledger alone: an intent without an outcome becomes uncertain and is reconciled, never replayed; a stale lease of a previous generation is freed only when nothing is unresolved; only attempts already in flight are resumed (recovery never starts new paid work); a modified, unrecorded or vanished Sentry revision stops everything before any update or run.

## 7. Result interpretation

A successful CLI invocation, a created run, a terminal run and acceptable evidence are four different facts. `run result` is accepted only when **all** hold: the run, project, revision and snapshot ids equal the request; the revision's `contentHash` equals the value read back from `project revisions` (and Nexus's own); `hashVersion` is 2; the snapshot belongs to that revision and its hash equals the revision's; mode and depth equal the request; for Targeted, exactly one `TargetSpec` bound to that snapshot with exactly the requested paths; the requested agents ran and finished; every finding belongs to this run and one of its agent runs; the run's own correlation nonce is present; one adapter class (never mixed); the export is within the canonical limit; and — in production — the evidence is not fake. Outcomes are `completed`, `partial`, `failed`, `cancelled`, `pre-execution-failure`, `evidence-invalid`, `evidence-unavailable`; **there is no "clean" and no merged Sentry verdict**. Findings are kept per agent with severity, confidence, category, locations and evidence references, as `outstanding`; host paths and secrets are redacted; provider usage keeps numeric fields only. `EXPORT_TOO_LARGE`, a missing or a malformed result are `evidence-unavailable` — never success, never acceptable. Fake-agent evidence is detectable (`runtimeIdentity.adapterId`; `exportKind` is `sentry.agent-run` even for fakes, LIVE) and `providerVerified` is false for it.

## 8. Results

### 8.1 Deterministic suites (production lane)

| Suite | Groups | Covers |
|---|---|---|
| `NexusNovaSentryCore` | 29 | contract, result validation, import filters, hash (golden vector), diff, scope, path safety, policy, CLI adapter (allowlist, environment, argv, deadline, bound), ledger rules/tamper/torn/fence, runtime probe, source guards |
| `NexusNovaSentry` | 24 | profiles end to end, A1/A2/A3 + final, baseline by acceptance, escalation, deleted/renamed/excluded, no redundant update, hash mismatch, external change (each sign alone), cross-feature confusion, invalid scope, pre-execution failure, findings/partial/failed/too-large/missing/malformed/wrong identity/nonce/mixed/no hashVersion, cancellation, compatibility, concurrency and project locking, usage |
| `NexusNovaSentryRecovery` | 18 | interrupted update after commit, ambiguous update, update not committed, lost start response (row / no row / silent), reconciliation edge cases, crashes at every durable boundary, stale lease, unobservable Sentry, torn/corrupt ledger, monitor errors, stale revision, cancellation, no new work on recovery |
| `NexusNovaSentryFoundation` | 6 | the real Controller: N01 effects, candidate-bound trusted observations, N03/N04 unchanged, real hold resolution, guards, isolation |

### 8.2 Recovery and fault injection (all UNIT or CTRL unless noted; each is also LIVE where marked)

| Fault | Observed behavior |
|---|---|
| update committed in Sentry, error reported (LIVE) | uncertain → set-difference reconciliation → adopted; task held until operator release; **one** update call, no extra revision |
| update did not commit | quiescent project, no new revision → resolved failed; deliberate second call is a new, separately recorded attempt |
| several new revisions / project still updating | held for the operator; hold hook says `unknown` (abandon only); unrecorded revisions are never adopted afterwards |
| run-start response lost, row exists (LIVE) | one nonce match → adopted; one run, one start call |
| request never reached the runtime (LIVE) / start error with no row | held: absence is not proof; never retried; after operator resolution exactly one start |
| a run without the nonce, two runs with it | unknown, never adopted |
| Nexus crash after intent / after the call (LIVE) / after update call / after evidence / after revision bound / after materialize | recovered from the ledger: no replay, no duplicate run or revision, no repeated result fetch |
| stale lease with / without an unresolved effect | freed only without one; otherwise `LEASE_HELD_UNRESOLVED` |
| Sentry unreachable during recovery | nothing concluded, nothing held, retryable; reconciles later to the same single run |
| runtime killed mid-run (LIVE) | see §11.2; evidence is rejected non-clean once Sentry terminalizes it |
| torn / corrupt ledger | refused until recovered / never repaired |
| persistent status read errors | run keeps running in Sentry and is resumed, never duplicated |
| `EXPORT_TOO_LARGE` through the real broker (LIVE) | `evidence-unavailable`, candidate cannot be accepted |
| invalid path that bypasses the guard (LIVE) | real Sentry accepts the start, then fails with zero agents and no reason → `pre-execution-failure`; the verifier itself never lets such a scope through |

### 8.3 Live conformance on macOS/Lima (40 / 40; `evidence/sentry-p1/lima-results.json`)

Real `sentry cli` launcher (broker transport; no-broker control returns `SENTRY_DESKTOP_NOT_RUNNING` and creates no local data), headless composition of the real broker modules, real runtime in the Lima guest (Node 24.18.1, disposable data root), fake agents, no credential, no provider, operator state unchanged (before/after digest identical). L1 contract + guest probe; **L2 A1 Full Fast → A2 Targeted Fast (exact diff) → A3 → feature completion → final Full Full without a new revision** (4 runs, 3 revisions, real depths `fast,fast,fast,full`, Nexus-computed hash = Sentry's hash on every revision); L3 shared-interface escalation, deletion, excluded-only reuse, no redundant update; L4 real async invalid-path behavior; L5 update refused during an active real run, async cancel, Nexus-initiated cancel after the deadline; L6 lost response, never-arrived request, update-after-commit; L7 Nexus crash and recovery; L8 `EXPORT_TOO_LARGE`; L9 runtime kill; **L10 the real N03 snapshot store and materialization imported by the real Sentry across the read-only mount**.

### 8.4 Mutation testing

88 decision-level mutants across contract, scope, policy, CLI adapter, ledger, verifier and integration: **88 caught, 0 escaped, 0 stale anchors** (final full run on the final code, `evidence/sentry-p1/mutation-final.txt`). The first run escaped 12; each was closed with a test isolating one condition (e.g. a moved current-revision pointer *without* a stray revision, and the reverse), and one real bug (output bound masked by the kill signal) was found by a test written for a mutant. One mutant (the verifier's own `hashMatches` re-check) is equivalent by invariant: the ledger already refuses to bind such a revision.

### 8.5 Regression

Full production lane on the final code (fresh disposable root, real `pwsh`/`node`, macOS only): **162/162 suites, 3,825 assertions passed, 0 failed** (baseline `6375692b`: 158 suites, 3,748 assertions; the difference is the four new suites, 77 groups). N01–N04, Simple, Complex, Parallel, hold resolution, router, calibration corpus and real-host suites are unchanged and green. No `pwsh` crash window overlapped the lane (newest crash report predates it). Known open item carried over: the `apps/runtime` arm64 toolchain test in the *Sentry* repository still fails (an x86-only assertion in an upstream test); it is not part of this repository's lane and was not touched.

## 9. Real versus fake

All runs here use deterministic fake agents (`adapterId: fake-harness`). They prove revision/snapshot/scope binding, locking, cancellation, reconciliation, recovery and result validation against the real CLI, broker and runtime schemas. They do **not** prove that a real agent honors a Targeted scope, finds a defect, finishes within limits, or what a real run costs. No Sentry provider call, credential or paid QA run was made, `runtimeVerified` is false for every agent, and `providerVerified` is false for all evidence recorded.

## 10. Decisions and deliberate deviations

* **Feature identity and order are Controller-registered**, not inferred from `A1`/`A2`; position derives from accepted progress.
* **Final Full-depth QA is recorded in the ledger only.** N01 admits effects only in executing/verifying states, and the feature's tasks are already complete, so the final QA has no N01 effect/observation (its effects still follow the ledger discipline and recovery).
* **An uncertain effect pauses the verifier until the authenticated hold release**, even when Sentry's own state makes it unambiguous: N01 holds the task and only the operator may release it. More conservative (and more friction) than auto-resolving.
* **Sentry's own findings are advisory evidence**; triage, repair and retest are the next package (retest is not even expressible in the adapter).
* A development-only `skipAgentReadiness` exists for the credential-less disposable harness; it cannot be enabled without `allowFakeEvidence`.

## 11. Incompatible contracts, limitations and unknowns

1. **`capabilities` shape (fixed).** `asyncRunStart` and `runResultExport` are top-level, not in `features`; the audit's contract text was wrong and the unit fake first repeated the error. Found by LIVE.
2. **Orphaned run after a fast Sentry runtime restart (unresolved, Sentry-side).** Run status is a pure read; abandoned runs are recovered **only at runtime boot**, which spares an owner whose lease is < 20 s old. LIVE: a runtime killed and restarted within the window leaves the run `agents_running` and the project `locked_for_run`; `run cancel` stays `cancellation_requested`. Nexus therefore times out, requests cancellation, holds the attempt (`CANCEL_NOT_TERMINAL`) and accepts nothing; only a later runtime boot after the stale window terminalizes it (then the result is `partial`/`failed` and rejected). Nexus cannot clear this through the CLI and does not try.
3. **A bad Targeted path fails silently** (`failed`, zero agents, no reason) — known; mitigated by pre-validation.
4. **Exclusive ownership cannot be enforced against the Sentry Desktop UI.** A human changing the project is detected before every update/run (moved pointer, unrecorded revision) and held, not prevented.
5. **No broker authentication**; the client name is a label.
6. **The disposable harness composes the broker headlessly**: the Electron main/renderer/Keychain path is not exercised.
7. **Real-provider behavior, a > 6 MB export through the Lima transport, and update duration against the CLI's 600 s request timeout on a large repository: unverified.** (`EXPORT_TOO_LARGE` handling itself is verified through the real broker.)
8. **Dependency impact is a bounded static graph** (JS/TS/Python); other languages and dynamic dispatch are unknown and escalate to Full. Targeted QA is investigation guidance, not a dependency-complete scan.
9. The host `limactl` and the guest `demo-source` are operator-managed; the macOS adaptation is committed only on `dev/macos-lima-adaptation`.

## 12. Development GO / NO-GO

**GO — development, macOS, shadow mode, fake or operator-approved fixtures**, under the boundaries above. Basis: 77 deterministic groups, 6 real-Controller groups, 40/40 live checks against the real CLI/broker/Lima runtime, 88 mutants caught, and the full lane green with no change to N01–N04 behavior.

**NO-GO — production, real paid QA, a mandatory Sentry gate, auto-repair, retest, frontend or canaries.** Not established: any real-provider behavior or cost, scope adherence by real agents, the Electron/Keychain path, broker authentication, and the Sentry-side orphaned-run limitation (§11.2) which must be handled operationally before any gate depends on Sentry.

## 13. Reproduction

* Lane suites: `node tests/NexusNovaSentry.{Core,,Recovery,Foundation}.Tests.cjs` (also registered in `scripts/Test-Harness.ps1`).
* Mutation: `node tests/mutation/mutate-sentry.cjs [regexp]` (restores every edit, even on SIGTERM).
* Live: `NEXUS_SENTRY_LIMA=1 SENTRY_B=<built Sentry source tree> [OPERATOR_SENTRY=<operator tree, read-only snapshot>] node tests/live/NexusNovaSentry.Lima.mjs` (needs the Lima instance; outside the production lane). It removes its fixtures, disposable root and guest directory.
* Evidence (sanitized: ids, paths and digests masked): `docs/architecture/evidence/sentry-p1/` — `lima-results.json`, `lane-production-summary.json`, `mutation-final.txt`.

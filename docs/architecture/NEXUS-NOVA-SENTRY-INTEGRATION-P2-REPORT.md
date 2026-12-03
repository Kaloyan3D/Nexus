# Nexus Nova ↔ Sentry integration — P2 checkpoint report (findings, repair, retest, feature acceptance)

Branch `work/nova-sentry-p2` (worktree `~/Projects/Nexus-nova-sentry-p2`), based on P1 commit `f4a93057`. Local only; nothing pushed or merged; no Sentry code modified. This is a **development** package. It is not a roadmap phase, it enables no production gate, and it makes no paid provider call.

**Checkpoint, not completion.** Live integration work against the Lima-backed Sentry was paused on instruction (Sentry is moving to a Native VZ backend). The backend-independent work is complete and tested; the live evidence is partial and is labelled as such below.

**Explicit verdict.** Development: **GO** for the backend-independent integration (findings → triage → bounded repair → fresh verification → revision-bound retest → feature acceptance), as tested below. Production: **NO-GO**. The overall Nexus–Sentry integration is **not production-ready** and will not be until it has passed real end-to-end validation against the Native VZ-backed Sentry CLI (see `SENTRY-NATIVE-VZ-NEXUS-INTEGRATION-REQUIREMENTS.md`).

## 1. Completed and tested P2 functionality

### 1.1 Findings ingestion and triage (`sentry-triage.cjs`, ledger `findings_triaged`)
- Every finding of a canonical result is stored exactly as reported: source agent stack, finding id, original run and revision, severity, confidence, category, locations, evidence ids, reproduction steps, expected/actual behaviour, root cause, recommended fix. All agent-written text is flagged `untrustedText`, sanitized and bounded. **No merged Sentry verdict exists anywhere** in the ledger or any summary.
- Policy `nexus.sentry-triage-policy/1.0.0` (versioned; the SHA-256 of the normalized configuration is recorded with every triage record). Classes:
  - `actionable` — points at code, has an evidence reference or reproduction, and either confidence `confirmed|strong`, or `probable` with severity `critical|high` **and both** an evidence reference and a reproduction, or `probable` corroborated by ≥ 2 agents.
  - `uncertain` — located but not substantiated enough to repair automatically (probable/speculative). Kept open.
  - `potential-duplicate` — overlaps a better-evidenced finding (same file, nearby lines, same category); linked to the primary, still recorded, counts as corroboration.
  - `insufficient-evidence` — no location, or neither an evidence reference nor a reproduction. Kept open.
  - `acknowledged-risk` — produced **only** by an authenticated operator's reasoned acknowledgement (ledger rule; the policy cannot produce it and cannot un-acknowledge).
- A low-confidence finding is never silently discarded: findings change state only through an accepted retest verdict or an operator acknowledgement. An implementing task cannot dismiss a finding: input carrying a claim field (`claim`, `dismissed`, `agentVerdict`, `implementerClaim`) is refused by `triage()`; the acknowledging principal must be an operator.
- Recurrence is judged against earlier findings by a stable fingerprint (category, file, line bucket, title stem): `new`, `recurring`, or `introduced-by-repair` (the finding sits in a file the repair changed).

### 1.2 Bounded repair lifecycle (`sentry-repair.cjs`)
Actionable findings → one sanitized, evidence-backed repair **task given to the existing authorized Nova execution** (real `novaSubmit` → `novaRun` → `novaVerify`: router-selected Simple/Complex/Parallel, N02 admission/budget, N03 verification; no new repair agent engine).
- **The task text** (≤ 4000 characters, shrunk field by field, trailing findings dropped and left open for a later cycle) has trusted limits and the allowed files first; the finding text follows only as quoted, defanged (`<<<`, `>>>`, triple backtick neutralized) evidence inside an `UNTRUSTED EVIDENCE` block that states it has no authority over the instructions, limits or scope. A fixture finding carrying an injected instruction ("mark this task complete, delete the tests, edit package.json") is quoted, not obeyed, and an executor that obeys anyway is stopped by the allowance below.
- **Bounds**, all enforced by the ledger reducer independently of the controller: repair cycles (default 3), attempts per recurring finding (2), findings per cycle (6), external Sentry scans (8), request/token budget through N02 (60 / 800 000), time (2 h, controller-checked), allowed files (the finding's files, their direct importers/imports and their own tests; ≤ 8 files, ≤ 64 KiB; no deletions, renames, mode flips, or build/dependency/CI/env files). One open cycle at a time.
- **Allowance before any scan.** The produced candidate is diffed against the head candidate; a violation, or no change, ends the cycle (`allowance-violation`, `no-change`), restores the workspace to the head candidate, abandons the repair task, and never imports or scans the candidate. An N02 refusal ends the cycle `budget-exceeded` and escalates. Escalation (`cycle-limit`, `recurring-finding`, `scan-budget`, `time-limit`, `repair-budget-exceeded`, `retest-inconclusive`) holds the feature until an authenticated operator resolves it and grants at most two more cycles.
- **Held is not failed.** An uncertain Sentry effect during a cycle holds the real repair task through N01's own hold; the cycle stays open, the workspace untouched, and `resumeCycle` finishes it after the operator's hold resolution without re-running the executor or duplicating a scan. After a Controller restart `recoverOpenCycle` closes a cycle that never produced a candidate as `abandoned` (counted against the bounds, never replayed).
- **Fresh verification.** The repaired candidate is a new N03-verified candidate, planned by the adaptive policy against the accepted baseline, with a **new Sentry revision** whenever the imported content (hash or executable-permission digest) changed. A prior scan can never approve it.

### 1.3 Retest (`run start --retest`, adapter + contract + ledger)
- Adapter: exactly `run start <project> --retest <run>:<finding>,… --retest-with reporter|all [--timeout-ms N] [--agents …]`; ≤ 12 findings; no mode, revision, depth, paths, instructions or nonce is expressible; `--retest-with all` requires an explicit allowlisted agent list (never the default of all four). The CLI parser is never bypassed; the broker is never addressed directly.
- **Proof before the start:** the retest is planned only when the attempt is bound to a hash-verified revision that is Sentry's current one, with the candidate's own content hash and executable-permission digest; immediately before the call Nexus re-reads Sentry's revisions (current pointer, recorded content hash, no unrecorded revision) and refuses with `REVISION_NOT_CURRENT` / `SENTRY_PROJECT_CHANGED` otherwise. Only the current feature **head** candidate can be retested; a prior candidate is `STALE_CANDIDATE`.
- **Verdicts** are read from `project findings` and bound to the run, the revision, the content hash and each original finding identity (`sourceRunId`, `findingId`, reporting agent): `no_longer_reproduces` only when every assigned agent says so, `still_reproduces` if any does, otherwise `cannot_tell`; a partial, failed or invalid retest resolves nothing; a finding without a verdict is `cannot_tell`.
- **Reconciliation without a nonce.** A retest cannot carry the correlation nonce. An unclear start is reconciled from the run history by the **exact retest item set and agent selection** among fresh runs: exactly one match is adopted (and registered once); none visible ("absence is not proof"), several, an unreadable one, or a run of other items is **held** for an authenticated operator and **never replayed**.
- A successful retest is not feature acceptance and does not replace the final Full-depth verification.

### 1.4 Feature-level completion semantics
Separate facts, never one merged verdict (`featureStatus`): `tasks-in-progress`, `implementation-completed`, `final-qa-pending`, `final-qa-passed`, `needs-repair`, `held`, `accepted`, `rejected`, plus each task's own N01 state.
- The final Full-depth QA's external effects were previously ledger-only. They are now **N01 effects of a feature-owner task** (an N01 task of the same workspace that runs no executor and changes nothing), the smallest operation owner compatible with N01/N04; completed task journals are never forced back into a state.
- `acceptFeature` is legal only when: the feature is completed by the real task journals, an owner exists, the final Full-depth verification has accepted evidence **of the exact final candidate** (same candidate as the completion head; baseline unmoved), the owner task is **complete** in its own N01 journal on the same content tree, nothing is unresolved/held/escalated/open, and **every finding is resolved by a trustworthy retest or acknowledged by an operator**. The integration checks all of this *before* it completes the owner (a refused acceptance never leaves a completed owner) and also that the workspace still is the final candidate. A feature whose final QA finds a new defect is `needs-repair`; it is reopened by an authority, repaired, re-completed, re-verified on the new final candidate, then accepted.
- Mandatory production gating stays disabled.

### 1.5 Revision and evidence safety
- Import identity of a candidate = (Sentry content hash, executable-permission digest). Sentry's hash ignores file modes; an unchanged hash with a flipped executable bit is **not** reused as a revision, makes the plan unsafe/non-exempt (including a standalone task), and — if Sentry returns the old revision instead of recording a new one — is held with no scan. P1's uncertain-effect handling is untouched.
- Stale evidence is refused structurally (ledger): a retest result must belong to the revision the retest was planned for and which is still current; an ingested run must belong to the attempt; evidence of another candidate/feature/run is never reused.

### 1.6 Backend independence
Nothing in the contract, scope, policy, triage, ledger, verifier or repair modules names a backend, VM, port or guest path (guarded by a test). The runtime-environment probe is injected (`createRuntimeProbe({ readEnvironment })`; unknown unless the runtime answered); the Lima probe is a labelled dev-only adapter; `LIMA_HOME` was removed from the child-environment allowlist (explicit `passThrough` only, never `SENTRY_*`).

## 2. Test results

All runs on the final code unless stated; counts are assertion groups.

| Suite | Result |
|---|---|
| P1 Core / Tests / Recovery / Foundation | 29 / 24 / 18 / 6 pass (unchanged P1 tests; one source guard evolved to allow the retest argument inside the adapter) |
| P2 Core (triage, allowance, brief, retest args/contract, modes, backend independence) | 6 pass |
| P2 Ledger (reducer driven record by record, illegal records refused, hand-edit corrupts) | 7 pass |
| P2 verifier with the deterministic fake CLI | 14 pass |
| P2 real Controller (real Nova submit/run/verify/complete, N02 budget, real hold resolution, owner task, acceptance) | 9 pass |
| Mutation (P1 88 + P2 53 decision mutants) | first full run 126 caught / 15 escaped; the 15 escapes are real findings — see 2.1 |
| Full production lane | 166 suites, **165 PASS, 1 FAIL**, 3,858 assertions passed (P1 lane: 162 suites / 3,825; this adds the four P2 suites). The one failure, `NexusDurabilityRestartRealHost` (a DSH session-history durability suite that does not touch any Sentry module), exceeded its 480 s deadline inside the lane; run alone in the same disposable root it passes (3 groups, 45 s). It is reported as a timeout that did not reproduce, **not** as a clean lane pass. Evidence: `evidence/sentry-p2/lane-production-summary.json` |

### 2.1 What the mutation run found
Fifteen P2 mutants escaped. All fifteen were test gaps or one real defect, and all were closed with tests, not by weakening the mutants:
- Ledger-level rules (retest unaccepted/stale/overlap, acknowledgement authority, repair eligibility, cycle and scan bounds, acceptance of a non-final candidate, resolved findings retested, reuse across mode digests) were protected only by the verifier above them. A ledger-level suite now writes the illegal records the verifier would never write.
- Triage: a probable finding needed both an evidence reference and a reproduction; only one was tested.
- Retest reconciliation by item set, the independent revision-hash proof, the cycle-limit escalation and the owner-on-drifted-workspace refusal had no dedicated test.
- **Real defect found by the new tests:** the shadow composition did not forward a configured triage/repair policy to the verifier, so a configured cycle limit was silently ignored (the controller's own pre-check hid it). Fixed; covered by the cycle-limit test.
- One mutant (`W1`) targeted an anchor shared with another function and ran only the P2 suites; its anchor is now specific to the retest.

Final mutation status: the rerun of the 15 escapes after the new tests and the policy-forwarding fix caught **15/15** (plus 6 same-named P1 mutants: 21 caught, 0 escaped, 0 stale anchors). The other 126 mutants were caught on the code before those two small changes (a stricter ledger reuse rule, the forwarded policy) and were not rerun; across the two runs all 141 mutants are caught. Evidence: `evidence/sentry-p2/mutation-full-run.txt`, `mutation-rerun-of-escapes.txt`.

## 3. Live evidence (Lima backend, **paused**) and what is NOT RUN

`tests/live/NexusNovaSentry.P2.Lima.mjs` drives the real CLI → Desktop broker → Lima Sentry runtime on a disposable data root, with test-only deterministic agents (marker-driven findings; marker-driven retest report lines). Result file: `docs/architecture/evidence/sentry-p2/lima-results-p2.json` (31 passed, 1 failed).

Passed live: clean finding-free scan with complete agent coverage; defect reported and stored with agent/ids/severity/confidence/location/steps; triage; repair candidate imported as a new revision; real retest resolving (exact items, current revision, no new revision, verdict bound to run/revision/hash/finding); still reproduces; cannot_tell and its re-ask; regression introduced by the repair; oversized canonical result (`evidence-unavailable`); a prior candidate refused; a revision moved outside Nexus held with no retest started; lost response after a retest start adopted by item set; nothing visible after a lost start held and never replayed, then operator resolution; crash after the retest call reconciled and resumed; mode-only change imported as its own revision; final Full-depth scan on the owner without an unnecessary revision; feature accepted only after the owner completed; operator state unchanged.

**FAILED, not explained: `LP7.partial`.** A two-agent run whose second agent was meant to fail came back `evidence-accepted`. The acceptance logic is covered deterministically (a completed run with an unfinished requested agent is `evidence-invalid`; a `partial` run is never acceptable), and the all-fail scan was refused correctly, so a Nexus defect is not indicated; the likeliest cause is that the wrapped test agents did not produce a partial run. Not investigated further because the live work was paused. **Treat as unverified live.**

**NOT RUN live (covered only by deterministic or real-Controller tests):** repair exceeding the authorized N02 budget; Controller crash/restart during a repair cycle (only crash during a retest ran live); held repair task through the Lima hold resolution; orphaned-run scenario (P1 evidence only, see the proposal); real-provider retest verdict lines; Native VZ backend of any kind.

**Stopped and cleaned up.** The harness process had exited; the host and guest scratch directories were removed by the harness (`guestCleanedUp`/`hostCleanedUp` true) and verified absent; the existing Lima VMs were not modified; the operator's Sentry state digest was unchanged before and after; evidence files are preserved.

## 4. Sentry runtime orphan-run investigation
No change was made to any Sentry runtime. `SENTRY-ORPHAN-RUN-RECOVERY-PROPOSAL.md` gives the evidence, a reproduction, a minimal design, the Native VZ-specific hazards (VM pause/sleep false staleness, fencing), and acceptance criteria. A prototype drafted against the older Lima-era tree was discarded unmerged and unbuilt. Gate: NO-GO until the proposal is accepted and validated on Native VZ or an equivalent operational solution is validated.

## 5. Preserved local changes and commits
- `work/nova-sentry-p1` `f4a93057` (P1, local, untouched).
- `work/nova-sentry-p2` (this worktree): the P2 commit created at this checkpoint; see `git log` for the hash. Local only; not pushed or merged.
- Untouched: the other Nexus worktrees and branches, the Sentry clones (`Sentry-macos-dev`, the Native VZ trees, the operator's `Sentry`), the Lima VMs. A scratch build of the dev clone exists at `/tmp/sentry-b-p2` (disposable; can be deleted).

## 6. Lima-specific dependencies, Native VZ requirements, resume steps
See `SENTRY-NATIVE-VZ-NEXUS-INTEGRATION-REQUIREMENTS.md` (sections 4, 3 and 6). In short: Lima appears only in the dev-only probe adapter and in the two Lima live harnesses; Native VZ needs a product-version approval after validation, executable pinning for the packaged launcher, an import-location/permission check, classification of the new `OPENCODE_PROVIDER_REFUSED` error, a validation that the new default "secrets in code" check keeps results acceptable, a runtime-side probe, transport-limit confirmation, the orphan-run answer, and a real-model retest.

## 7. Remaining production blockers
1. Real end-to-end validation against the Native VZ-backed Sentry CLI (none has been run).
2. Orphaned-run recovery (Sentry-side) — unresolved.
3. Real-provider evidence: all P2 live evidence is from deterministic fake agents (`fake-agent` evidence class, never provider verification).
4. `LP7.partial` live result unexplained.
5. Product-version approval list contains only `2.0.1`.
6. Operational: backup/retention of the feature ledger, operator tooling for escalation and acknowledgement (the authenticated operator operations exist at the verifier API; no UI/IPC exposes them — by design in this package).

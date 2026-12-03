# Nexus Nova P3 / N01 — Authority audit, durable journal and evidence foundation

Branch `feature/nexus-nova-p3-foundation`, starting commit `081ec03afd886d8107cd9d2aa3506586ce403ef9` (P2 merge, PR #40; ancestor of `origin/dev`). Pinned DSH `dsh-v0.2.2-rc.1`. Platform evidence: macOS arm64, node v26.13 (unit/real-process suites) and v24.18.1 (installed lanes), pwsh 7.5.3. Date: 2026-11-13.

**N01 verdict: GO** (development, isolated fixtures). Nova admission stays disabled and nothing in N01 is loaded by the running Controller. Details in §11.

N01 has two internal checkpoints, not separate roadmap phases: **A** (authority audit, §1–§2) and **B** (implementation and validation, §3–§9).

---

## 1. Existing P2 authority map (Checkpoint A)

Three authority domains exist today. Each has exactly one lifecycle or state owner per task identity.

| Domain | Identity shape | Owns | Does **not** own |
|---|---|---|---|
| **Legacy TaskController** (`scripts/Task.ps1` → `TaskController.ps1`, workspace `.ai-harness/state/tasks.json`, `runs/<TASK-NNNN>/`) | display `TASK-NNNN`, lifecycle `task_<32hex>` | Legacy execution status, attempts, evidence file, completion decision | Idempotency, delivery, conversation, route binding |
| **P2 managed intake** (`config/nexus/intake-store.cjs`, `managed-tasks.cjs`, `<data>/nexus/intake/`, `managed-identities.jsonl`) | client task id `nt_<32hex>`, DSH session `session-<uuid>` | Request identity, delivery intent/state, managed-session registry, tombstones. Its records carry *no execution status, budget or completion authority* (header comment, `intake-store.cjs:5-9`) | Task status/completion (delegated to the legacy ledger) |
| **Trusted Nexus Controller** (`controller.cjs`, `task-api.cjs`, `binding-store.cjs`, `host-ownership.cjs`) | — | Host lifetime lock and generation, the single binding writer, per-lane serialization of legacy transitions, activation gates, the task API projections | Persistence of task state of its own (until N01) |

### The nine questions

1. **Who creates task identities.** Legacy: `New-AihTaskInstanceId` (`TaskController.ps1:44`, `task_<guid N>`) and `Resolve-AihNextTaskId` (`:201`, display `TASK-NNNN`, keyed allocation in `New-AihTask` `:231`). Managed: `intake-store.reserve` (`:196`, `:214`) mints `nt_<16 random bytes>` plus the session id, and the legacy `bound` step later attaches the legacy `taskInstanceId`. *Nothing creates a Nova identity.*
2. **Who owns lifecycle transitions.** Legacy status: only `Update-AihTaskRecord` (`:318`) under a per-workspace named mutex; the Controller orders callers per lane (`controller.cjs:338` `transition`). Intake state: `intake-store.transition` (`:251`) compare-and-swap, restricted to delivery states. Completion: `Test-AihTaskCompletion` (`:459`) is the only writer of `complete`.
3. **Where attempts are recorded.** `Start-AihTaskAttempt` (`:372`) bumps `task.attempt` under the mutex, then appends to `runs/<id>/attempts.jsonl` *outside* the mutex. Attempt ids are `<TASK-id>-A<n>`. The task API's attempt id is a projection of the latest line.
4. **Authoritative records.** Legacy ledger + `attempts.jsonl` + `evidence.json` + gate journal (workspace-resident, so agent-writable in principle); intake records and the identity ledger (outside the workspace); `session-bindings.json` (single writer, `binding-store.cjs:159`); the DSH session log (conversation).
5. **Derived projections.** `task-api.cjs` `project()`: status, `attemptId`, verification/review state and the **revision** (a fingerprint counter over the ledger, attempts, evidence and review files: it detects change, it is not a CAS token). `managed-tasks` registry maps (`bySession`, `byTask`). The managed-session set.
6. **Revisions and concurrency.** Legacy: `taskInstanceId` guard only (no revision). Intake: per-record `revision` with `annotate(expectedRevision)` and `transition(from→to)` CAS; synchronous on one JS thread. Bindings: stamp-merge conflict (`bindings-write-conflict`). Cross-process: the host lifetime lock (`host-ownership.cjs`, `flock`/semaphore, never TTL) and its generation.
7. **Crash reconciliation.** Intake: atomic record write (temp + fsync + rename + dir fsync), append-only identity ledger with `repairLedger`, `managed-tasks.reconcile()` (`:556`) and `resumePending`, deliver-only-if-never-admitted, park whenever work may have run. Legacy: only specific repairs (keyed preparation reuse). Attempt/ledger/manifest/evidence writes are sequential and not transactional.
8. **Legacy mutation paths that could touch a Nova identity.** Every `Task.ps1` action; every `TaskController.ps1` function that takes `-TaskId/-TaskInstanceId` (`Get-AihTask`, `Test-AihTaskIdentity`, `Update-AihTaskRecord`, `Start-AihTaskAttempt`, `Add-AihAttemptEvent`, `Set-AihTaskEvidence`, `Add-AihTaskFailure`, `Set-AihTaskReviewRequested`, `Test-AihTaskCompletion`, `Add-AihLearning`) and everything built on them (`Engineering.ps1`, `CodexReview.ps1`, `Verify-Project.ps1`, `Review.ps1`); the Controller's bounded runner `legacy-cli.cjs` (`invoke`) that every JS caller (`AihController.cjs:871,1047,1064,1248-1306`) goes through; the task API `locate()`; and the `/nexus/*` mutation-route verdict in `gateway-policy.cjs`. Two functions (`Set-AihTaskEvidence`, `Add-AihTaskFailure`) write a file under `runs/<TaskId>/` *before* reaching the guarded update, so a function-level guard was needed, not only a guard in the update path.
9. **What Nova needs that P2 does not provide** (the reason for new code, in order of necessity):
   - an authoritative store whose **lifecycle is not the legacy status vocabulary** and whose **evidence is outside the workspace** (the legacy evidence file is workspace-resident and its completion path accepts `-CodexReviewPassed` booleans);
   - **exact attempt-scoped CAS** with attempt identities independent of the display counter, and a task **revision that is an authoritative sequence**, not a change fingerprint;
   - **durable intent/outcome records for external effects**, with an `uncertain/held` result and a recovery that never replays;
   - **idempotent receipts** for every transition (P2 has them only for intake);
   - **evidence classes** (claim / Controller observation / verifier attestation) bound to task, attempt, workspace, candidate and operation;
   - **tamper/rollback/corruption detection** for the record itself (P2's intake store detects a missing record via the ledger, but has no chain);
   - a **candidate/snapshot identity contract** (none exists; the legacy flow verifies a mutable workspace).

   Explicitly **not** missing: host ownership/fencing (reused), principal model (reused), per-task serialization (the JS thread, as in P2), a task API (N04), admission (N02).

### Responsibilities of the three components, as left by N01

- **Trusted Controller**: the only writer of Nova state. N01 gives it a store (`task-store.cjs`) whose write authority is its P2 lock and generation (`fenceFromCore`). N01 does not instantiate the store inside `createControllerCore`.
- **Legacy TaskController**: unchanged in behaviour; it now *refuses* Nova identities at every entry point. It never learns about Nova.
- **P2 managed intake**: unchanged. It keeps `nt_` identities and delivery state for *legacy* tasks. Nova stores its own intake fields (principal, idempotency key, fingerprint) in its own journal, as the architecture decided.

## 2. Reuse-versus-new decision

| Option | Verdict | Reason |
|---|---|---|
| **Reuse P2 primitives** | **Used where they fit** | Host lock + generation (`host-ownership.cjs`), internal/local-owner principal convention, the `ownershipHeld` gate, the file-durability discipline (temp+fsync+rename+dir fsync, append+fsync), tombstone-style retention of lost identities, deterministic injected crash points. |
| **Extend existing stores** | **Rejected** | The legacy ledger has one writer *per workspace* and a strict schema-1 reader (new fields/states would either break old readers or need all callers upgraded, as the architecture's table already concluded); its evidence is workspace-resident. The intake store is deliberately status-free and keyed by idempotency key, one JSON file per key; making it a lifecycle store would give `nt_` tasks *two* lifecycles (this report's central constraint) and would mutate the module the P2 GO rests on. Neither supports an append-only chain or per-attempt CAS without a rewrite. |
| **Nova-specific append-only records** | **Chosen, minimal** | One journal per Nova task, outside workspaces, hash-chained, with a derived rebuildable index. Everything else (admission, budget, verification pipeline, snapshots) is deferred. |

**Rejected alternatives, specifically:**
- *One global journal for all Nova tasks.* A single torn or corrupt line would take every task down; per-task files isolate corruption and make recovery per task.
- *SQLite/other embedded DB.* New native dependency and a second durability model to qualify on three platforms; the journal needs only append + fsync, which P2 already relies on.
- *Store signed receipts instead of a hash chain.* A signature needs a key the Controller process holds, which same-privilege code can use; the chain gives tamper *detection* without a secret. Signatures are used where they belong: *verifier* attestations, with keys the Controller does not hold.
- *Reuse the controller's lane `transition()` for the store.* The store is synchronous, so it needs no lane; a lane would only add an await point inside the CAS window.

**Module count: three, each justified.** `contracts.cjs` (pure: identities, canonical JSON, lifecycle table, manifest/candidate/attestation contracts; no IO, so N02–N04 can import it without importing the store), `task-store.cjs` (journal, CAS, effects, recovery, index, fence), `evidence.cjs` (admission policy: pure, no writes, so it can be unit-tested against forged input and cannot change lifecycle even by mistake).

## 3. Exact source changes

New (no existing P2 module is edited except the guard points below):

| File | Role |
|---|---|
| `config/nexus/contracts.cjs` | Contracts (pure) |
| `config/nexus/task-store.cjs` | Journal store |
| `config/nexus/evidence.cjs` | Evidence policy |
| `tests/NexusNovaJournal.Tests.cjs` | 25 groups; deterministic, simulated crashes labelled SIMULATED |
| `tests/NexusNovaDurability.RealProcess.Tests.cjs` | 4 groups; real child processes, real `flock`, real `SIGKILL` |
| `tests/NexusNovaLegacyIsolation.Tests.cjs` | 5 groups; real PowerShell |

Edited (legacy isolation only; 59 lines added, 0 removed across 6 files):

| File | Change |
|---|---|
| `scripts/TaskController.ps1` | `Assert-AihNotNovaIdentity`; called at the head of `Get-AihTask`, `Test-AihTaskIdentity`, `Update-AihTaskRecord`, `Start-AihTaskAttempt`, `Add-AihAttemptEvent`, `Set-AihTaskEvidence`, `Add-AihTaskFailure`, `Set-AihTaskReviewRequested`, `Test-AihTaskCompletion`, `Add-AihLearning` |
| `scripts/Task.ps1` | Same assertion before any action |
| `config/nexus/legacy-cli.cjs` | `invoke()` refuses identity-shaped Nova values in argv and payload identity fields before spawning |
| `config/nexus/task-api.cjs` | `locate()` answers `MODE_UNAVAILABLE` for a Nova id (no state, no routing) |
| `config/nexus/gateway-policy.cjs` | `nexusRouteVerdict` denies Nova identities on legacy `/nexus/*` mutation routes |
| `scripts/Test-Harness.ps1` | Three lane rows |

Deliberately **not** changed: `controller.cjs`, `intake-store.cjs`, `managed-tasks.cjs`, `binding-store.cjs`, `host-ownership.cjs`, the CLI, the GUI, DSH, presets, composition, install closures. The new modules are not required by anything the Controller loads, so the installed closures and the running product are byte-for-byte unaffected.

## 4. Journal and lifecycle contracts

**Layout** (`<data>/nexus/nova/`, dirs 0700, files 0600, outside every workspace; `createTask` refuses a workspace that contains, or sits inside, the authority root):

```
epoch.json                        writer generation (fence)
tasks/<nv_…>/journal.jsonl        AUTHORITATIVE, append-only
index.json                        DERIVED
```

**Record.** `{ v:1, seq, prev, type, taskId, [attemptId], [opKey, fp], gen, at, by, …body, hash }`, `hash = sha256(canonical(record − hash))`, `prev` = previous hash. Types: `task_created`, `attempt_opened`, `candidate_registered`, `state_transition`, `effect_intent`, `effect_outcome`, `effect_conflict`, `effect_resolution`, `evidence_recorded`, `integrity_event`. Acknowledgement happens only after write + `fsync`; creation also fsyncs the directory. The reducer validates every record on a clone *before* a byte is written, and again on replay.

**Identities** (disjoint from legacy by shape): task `nv_<32hex>`, task instance `nova_<32hex>`, attempt `na_<32hex>`, operation `nop_<32hex>`, evidence `ne_<32hex>`, candidate `cand_<sha256>`; legacy `TASK-NNNN`, `task_<32hex>`, `nt_<32hex>`.

**Revision and CAS.** `revision` = journal `seq` (authoritative, gap-free). Every mutation presents `expectedRevision`; attempt-scoped mutations also present the exact `attemptId` and `expectedAttemptRevision` (the attempt's own counter, bumped by every record tagged with it). Losers get `STALE_REVISION` / `STALE_ATTEMPT` / `STALE_ATTEMPT_REVISION`. Only the **current open** attempt accepts effects, evidence, transitions or results.

**Idempotency.** Every mutation carries an `opKey` (`createTask` uses `principal + idempotencyKey`). Identical retry → the original receipt with `replayed:true`, appending nothing, also after restart; different payload → `IDEMPOTENCY_CONFLICT`. A replay is answered before the CAS check, so a committed operation is never turned into `STALE_REVISION` by its own success.

**Lifecycle table** (`contracts.TRANSITIONS`):

```
prepared → executing* | held | cancelling            (* only via openAttempt)
executing → candidate_frozen* | held | cancelling    (* only via registerCandidate)
candidate_frozen → verifying | held | cancelling
verifying → reviewing_or_exempt | repair_pending | held | cancelling
reviewing_or_exempt → ready_to_complete† | repair_pending | held | cancelling
ready_to_complete† → complete† | repair_pending | held | cancelling
repair_pending → executing* | held | cancelling      (a repair is a NEW attempt; candidate resets)
held → cancelling        cancelling → interrupted | held        interrupted, complete: terminal
† RESERVED for N03: no N01 code enters them, the reducer rejects them even in a hand-built journal.
```

A hold needs a reason. Closing an attempt (`repair_pending`, `interrupted`) turns every operation of that attempt that has no outcome into `held`.

**Failure states.** `ok`; `torn-tail` (valid prefix readable, writes refused until owner recovery); `corrupt` (bad JSON/seq/chain/hash, an illegal transition, a foreign record, an out-of-band append: all writes refused, **never auto-repaired**); `rolled-back` (journal behind or diverging from the derived index: explicit, journaled `acknowledgeRollback`); `io-error` (outcome on disk unknown: reload). One task's damage does not affect another. A deleted journal leaves its idempotency key `IDEMPOTENCY_RETIRED`.

**Derived index.** `index.json` is rewritten after each commit from the in-memory state, rebuilt from the journals by `rebuildIndex`/`recover`, and never consulted for a decision. Its only uses: listing for later readers, and detecting tail loss / rewritten history / vanished journals. A lying or corrupt index changes nothing but its own status (tested).

## 5. Ownership and fencing boundaries

The store is writable only while all of the following hold; each is checked before every append:
1. it was opened while `fence.held()` (otherwise it is **read-only**);
2. `fence.held()` still holds (`NOT_OWNER` if the P2 lock is lost);
3. `fence.generation()` equals the generation it opened under (`STALE_GENERATION`);
4. `epoch.json` still names that generation (`STALE_GENERATION`, and the store latches).

`fenceFromCore(core)` binds this to the P2 Controller (`ownershipHeld`, `ownership.generation`); a core without a lock generation (an unenforced test core) yields a read-only store. Principals follow the P2 convention: only `{kind:'internal'}` (constructed by trusted host code) mutates; reads additionally accept `local-owner` with `tasks:read`. `epoch.json` is written only by an owner at `open()`, so a second *real* host cannot take it (the kernel lock refuses it first).

**What this protects against (supported threat model):** an accidental second host or a stale host generation writing the same data root; a torn or interrupted write; a crashed host leaving a half-recorded transition; a later bug that tries an illegal transition; stale attempts, stale revisions, replays and duplicate deliveries; agent-supplied evidence being mistaken for trusted evidence; legacy callers addressing a Nova identity.

**What it does not protect against.** A process running with the same OS privileges can read, edit, truncate or replace the journal, the epoch file and the index, or call `acquire`/`open` with a forged fence. Such tampering is *detected* (hash chain, sequence, index comparison, the external-write size check), not *prevented*, and detection of a full rewrite of both journal and index by the same actor is not possible without an external anchor. The "lock-ignoring process" test shows the intended outcome: it can displace the legitimate holder (a denial of service), but cannot make the displaced holder write. Workers' filesystem confinement and a separate service identity are release gates outside N01 (architecture §5). There is no new sandbox.

## 6. Effect recovery semantics

N01 does not claim exactly-once. Contract for an executor:
1. `beginEffect` — durable (written + fsynced) before the external effect starts; returns an `opId`. A crash before it means nothing was dispatched.
2. Dispatch the effect.
3. `settleEffect(outcome: succeeded | failed | uncertain)`. Identical repeat → idempotent; a **different** answer for the same `opId` appends `effect_conflict`: the op and the task are held. A result for a closed or superseded attempt is refused (`STALE_ATTEMPT`); the op stays `held`.

After a crash, `recover()` (owner only):
- repairs a torn tail (and discards a never-acknowledged creation);
- turns **every intent without an outcome** into `outcome: uncertain` → op `held`, task `held` (reason `uncertain-effect:<opId>`);
- **never** calls an executor. An intent that declared `replay: { policy:'safe-by-contract', contractRef }` (the name of an *external system's* idempotency contract) is only **listed** as `replayEligible`, left `intended`, and re-dispatch is the executor's decision under that contract. The default is `never`;
- is idempotent (`recovery:<opId>` keys); a crash inside recovery is recovered again.

A held op is resolved only by `resolveEffect` with a **trusted** evidence record (Controller observation or verifier attestation) bound to that `opId`; a claim is refused. Resolution does not release the task from `held`; that is a later, explicit decision (N02+).

## 7. Evidence and candidate identity contracts

| Class | Who | Trust | Can satisfy a requirement |
|---|---|---|---|
| `agent_claim` | any agent/tool, via the Controller's port | none; stored for audit | never |
| `controller_observation` | the trusted Controller, about something it itself observed | the host principal (not a signature) | yes, as input |
| `verifier_attestation` | an independent verifier | Ed25519 signature checked against a **host-registered key** (keyId → verifierId, scoped `purposes`, revocable) | yes, as input |

A digest is an integrity binding, never an identity proof: a claim carrying the right snapshot digest, or an attestation with a valid-looking digest and no verifiable signature, is refused or stays a claim. Trusted records bind `taskId`, `taskInstanceId`, `attemptId`, `workspaceId`, `candidateId`, `operationId` (if present), `kind`, `subjectDigest`, `verdict`, `nonce`, `issuedAt`; every field is checked against current state, the attempt must be the current open attempt, the candidate must be the one the attempt registered, and the subject digest must be that candidate's snapshot. Replay of the same signed statement is idempotent; a reused nonce with different content is refused. Controller observation of a held op's outcome is the single case allowed on a closed attempt.

**Candidate identity** (contract only; capture is N03): `candidateId = sha256(canonical({schema, taskId, taskInstanceId, attemptId, workspaceId, baseDigest, snapshotDigest}))`. Built by the store from its own state, never from caller-supplied task fields. The same bytes in a new attempt are a *different* candidate. `snapshotDigest` is sha256 of a canonical manifest with strict rules: relative NFC POSIX paths, no `.`/`..`/empty segments, case-fold collision rejected, bytewise strict ordering, modes `100644|100755|120000` (links must stay inside the root), submodules rejected, deletions explicit.

**Evidence never marks a task `verified` or `complete`.** `evidence_recorded` does not touch lifecycle in the reducer; the store exposes no completion or verification entry point; `ready_to_complete`/`complete` are refused by the store and by replay. `evidenceSummary` reports what trusted evidence exists as *input* to N03's gate.

## 8. Fault-injection evidence

SIMULATED = a code-injected fault point throws and the store latches (like a dead process); torn files are written by hand. REAL = child processes, the real pinned `flock` through `host-ownership`, `SIGKILL`.

| Scenario | Kind | Result |
|---|---|---|
| Crash at `before-append`, `mid-write`, `before-fsync`, `after-fsync`, `after-index` while recording an intent | SIMULATED | Never a lost acknowledged intent, never a duplicate; torn tail detected, refused, repaired; the retry is `replayed` iff the record was durable; the unsettled intent is held on recovery |
| Crash while creating a task (`before-append`, `after-mkdir`, `mid-write`, `before-fsync`, `after-fsync`) | SIMULATED | Unacknowledged creation discarded; acknowledged one replays; one task per key |
| Torn tail; flipped byte; deleted / garbage / swapped / foreign-task records; zero-filled tail; re-hashed illegal history; out-of-band append | SIMULATED (file damage) | `torn-tail` / `corrupt`; refused; no auto-repair; other tasks unaffected |
| Journal behind index; rewritten history; deleted journal | file damage | `rolled-back` / `journal-missing`; explicit acknowledgement; key retired |
| `SIGKILL` after a durable intent | **REAL** | Kernel released the lock; new generation; intent survived; recovery held it |
| `SIGKILL` in the middle of a journal write | **REAL** | File really ends in a partial record; torn tail detected, repaired under the new owner; op held |
| 4 kill/restart rounds, kills after 3, 9, 1, 17 acknowledged writes | **REAL** | Every acknowledged record survived, none duplicated, ≤ 1 in-flight record also durable, chain valid after each recovery |
| Contending process; lock-ignoring process with a forged generation | **REAL** | Contender: `contended`, read-only, `NOT_OWNER`, zero bytes written. Rogue: displaces the holder, whose next write is `STALE_GENERATION` |

**Not proven (stated, not hidden):** power-loss or OS-crash durability (SIGKILL does not drop the disk cache); Windows named-semaphore and Linux paths for these suites (macOS only here; the lock primitive itself is P2's, qualified separately under R02); behaviour on network or non-POSIX file systems.

## 9. Regression results

Evidence in `evidence/n01/` (sanitized: names, results and counts only). Both lanes were run by the same procedure, in the same environment, back to back, with the standard unpatched DSH `0.2.2-rc.1`, isolated HOME/TMPDIR, blocked egress and no provider keys.

| | Post-merge baseline (`081ec03a`, `git archive`) | N01 tree |
|---|---|---|
| Production lane rows | 126 | **129** (+`NexusNovaJournal`, +`NexusNovaDurabilityRealProcess`, +`NexusNovaLegacyIsolation`) |
| Rows passed | 125 | **129** |
| Assertions passed / failed | 3,476 / 1 | **3,510 / 0** (+34: 25 + 4 + 5 groups) |
| Rows that changed result | — | `NexusTaskVerificationRealHost` FAIL → PASS |
| Rows missing / introduced failures | — | **0 / 0** |

- **Introduced failures: 0.** Every baseline row exists in the N01 lane with identical counts except the one below.
- **Baseline failure, not caused by N01:** `NexusTaskVerificationRealHost` (2 passed, 1 failed). It failed at teardown with `ENOTEMPTY` on `fs.rmSync` of its temp directory, after its checks had passed; it passed in the N01 lane and is untouched by this work. Classified as a teardown race in that suite; it is **not** hidden or excused: it is listed here and the row is unchanged.
- **Difference from the P2 closure numbers (128 rows, 2 failures: `ContextRestrictedProductionV2`, `Harness`).** The closure's lane root (`mkroot.sh`) is not in the repository and was rebuilt for this report, so absolute numbers are not directly comparable: this baseline has 126 rows, and `ContextRestrictedProductionV2` and `Harness` *pass* here. The valid comparison is baseline-vs-N01 under one procedure, which is what the table shows. The post-merge baseline therefore differs from the P2 closure's; I did not adjust any gate or expectation to make the lanes match.
- Lane roots needed three corrections before the baseline was valid (a closure manifest deleted by an over-eager `rsync --delete`, a missing `docs/` tree that `NexusControllerCore` reads, and the global git identity the CCv2 laboratory fixture inherits). The first two lanes were discarded; only the final pair is reported. No test or gate was changed.
- **Source identity.** `diff -rq` of `scripts/ tests/ ui/ config/ skills/` between the N01 lane root and the working tree is empty; sha256 of tracked-diff + untracked non-docs source at lane time `7ce74253…3521cdca` (`evidence/n01/source-identity.txt`). Only `docs/` was written afterwards.
- **CI source gates, run locally on the final tree:** `.github/ci/check-source.sh` (JS, shell, routing and CCv2 source contracts), `check-powershell.ps1` (135 sources parse), `check-lock.cjs` (765 locked packages), `test-harness-summary.cjs` (production shard inventories complete and disjoint, with the three new rows) — all pass. The full GitHub matrix (Windows PowerShell 5.1 / pwsh 7, Ubuntu, `npm audit`) was **not** run: only macOS arm64 is available here.
- **Repeatability of the new suites:** `NexusNovaJournal` and `NexusNovaDurability.RealProcess` run five times in a row with no failure (also inside the lane).
- **Not re-run:** the patched-gateway PoC real-host suites (`NEXUS_TEST_GATEWAY=patched-poc`, P2 §3). N01 does not touch what they exercise beyond the identity-shape guards in `legacy-cli.invoke`, `task-api.locate` and `nexusRouteVerdict`, which ordinary legacy ids pass through unchanged (covered by `NexusTaskApi`, `NexusLegacyCli`, `NexusManagedIntake`, `NexusTaskGates`, `NexusTaskContinuation`, `TaskIdentity` and the standard-DSH real-host rows, all green), but they were not re-executed.

## 10. Known limitations and rollback

- **Not wired.** The Controller does not construct or expose the store; the task API has no Nova operations (N04); admission, budget (N02) and verification/snapshot capture (N03) are absent. Managed submission remains refused on standard DSH.
- Detection, not prevention, against same-privilege tampering (§5). No external anchor for tail truncation beyond the derived index.
- A record is limited to 256 KiB, payloads to 32 KiB, effect params to 8 KiB; larger artifacts must be referenced by digest.
- One commit clones the task state (`structuredClone`) to validate before writing and rewrites the index; fine for N01 volumes, to be measured before N05/N06 (many workers).
- Torn-tail repair truncates under the writer; if a crash happens between the truncate and the integrity record the repair is simply redone (no event) — accepted.
- Linux/Windows qualification of the new suites is pending (same status as the rest of P2; CI covers the source gates).
- Legacy refusal is by identity *shape*. A client that makes up a string that happens to match the legacy shapes is, by definition, not a Nova identity.

**Rollback.** N01 adds no runtime wiring, so rollback is `git revert` of the N01 commit: it removes three unused modules, three tests and the guards. Nothing in the data root is created unless a caller constructs the store; the `nexus/nova` directory can be left (readers ignore it) or deleted. The guards are additive and safe to keep on their own.

## 11. Verdict

**N01: GO** (development, isolated fixtures, macOS arm64).

Basis: every N01 invariant has a deterministic test and, for durability and ownership, a real-process test; 0 introduced failures against the actual post-merge baseline; legacy and P2 behaviour unchanged (guards are additive and shape-based); Nova admission is still disabled, managed submission is still refused on standard DSH, and nothing N01 adds is loaded by the running Controller.

**Conditions carried forward (not blockers for N02):**
1. **Same-privilege tamper is detected, not prevented** (§5); worker confinement and a separate service identity remain release gates.
2. **Power-loss durability and Windows/Linux qualification of the new suites** are unproven (§8, §10).
3. The store is **not wired**; wiring (one host row, after ownership is held) and the pin record are N02 decisions.
4. The baseline noise (`NexusTaskVerificationRealHost` teardown race) should be fixed in its own change, not here.
5. R01–R08 (the P2 production backlog) are unchanged and still gate any production release.

## 12. Readiness for N02

N02 (admission and budget) can start. It can rely on: stable Nova identities; a store whose `createTask` is idempotent per principal+key and records mode and workspace binding; `effect_intent`/`effect_outcome` records it can use for budget reserve/settle (`beginEffect` with `kind:'budget-reserve'`, settle once, held when uncertain); recovery that reports instead of re-spending; `fenceFromCore` for the host row; and the `MODE_UNAVAILABLE` stub in the task API. N02 must decide: where the store is instantiated (one host row, after `ownership.state === 'held'`), the pin record format (it can be a `task_created`-adjacent journal record type; the reducer must be extended deliberately, not by free-form fields), and reserve/settle semantics for untracked auxiliary calls. N03 will need to extend the reducer to admit `ready_to_complete`/`complete` and add the immutable-snapshot capture and independent verification that produce the attestations N01 already admits.

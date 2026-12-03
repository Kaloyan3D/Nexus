# Nexus Nova P3 / N03 — Candidate verification and independent review

Branch `work/nova-n03` (worktree `Nexus-nova-n03`), from `4648551a` (N02). Pinned DSH `dsh-v0.2.2-rc.1`. Platform: macOS arm64, node v26.13 direct / v24.18.1 in the installed lane, pwsh 7.5.3, git 2.x. Date: 2026-11-14.

**N03 verdict: GO** for candidate capture, the verification plan/check/verdict contracts, the independent-review contract and recovery, all on N01's journal and N02's admission (§14), with real OpenCode Go reviewer integration **validated** (§10): run 1 failed on an exhausted 400-token output cap, fixed, and the corrected live run produced a valid PASS for a correct and a valid FAIL for a defective candidate, plus a zero-call budget refusal.

**Enforced vs contract.** *Tested enforcement:* snapshot capture and its consistency rule, verification against captured bytes only, per-check proof rules, evidence binding, the verdict state machine, the journal-level PASS invariant, reviewer independence, N02 admission/budget for model reviews, crash recovery — proven deterministically and with real processes, real `flock`, real `SIGKILL` and a real local HTTP reviewer. *Not connected to production:* nothing in the running Controller loads these modules (a test asserts it), there is no Nova route, Nova execution stays disabled, and managed submission is still refused on standard DSH. N04 integrates.

---

## 1. Existing verification architecture audit

| Component | What it does | Why it cannot be the Nova verifier |
|---|---|---|
| `scripts/Verify-Project.ps1` + `Project.ps1` | Detects project commands from the workspace (`Get-AihProjectProfile`: package.json scripts, dotnet, python, conventional files), runs them **in the live workspace**, `PASS` iff exit code 0, optional → `SKIP`, per-check JSON + output digest | Commands are *derived from workspace files* (an agent can shape them); runs against a mutable directory; exit code is the only proof; no completion marker, no "tests actually ran" check; evidence lives in the workspace |
| `TaskController.ps1` `Set-AihTaskEvidence`, `Test-AihTaskCompletion` | Writes `evidence.json` into the workspace run folder; completion accepts caller-supplied `-CodexReviewPassed` / `-CodexFindingsResolved` booleans | Workspace-resident, forgeable, caller-asserted review — and N01 makes it refuse Nova identities anyway |
| `scripts/Review.ps1`, `CodexReview.ps1` | Legacy Dual reviewer through a packet and a local transport; review artifacts in the workspace | Bound to legacy tasks and the workspace; not candidate/snapshot bound; stays as is |
| P2 task API verification/gates | Operator actions over the existing `/verify`, review provenance, gate journal | Legacy cohort; reused unchanged for legacy tasks |
| N01 `evidence.cjs` | Evidence classes, bindings, signed attestations | **Reused**: all N03 evidence is N01 evidence |
| N01 snapshot contracts (`contracts.cjs`) | Manifest/digest/candidate identity (contract only) | **Reused**: N03 implements the capture those contracts reserved |
| N02 admission/permits | Model eligibility, budgets, permits | **Reused** for every reviewer model call |

No safe reusable adapter exists for the legacy engine (its inputs and outputs are workspace-resident, it is exit-code-only and it refuses Nova identities), so N03 adds a *small* runner and keeps the legacy engine untouched. What it carries over from the legacy design: structured per-check results, bounded output with digests, required vs optional checks, and the CI harness's *completion-marker* idea (a suite must prove it ran).

## 2. Candidate snapshot implementation (`config/nexus/snapshot.cjs`)

Captures content into a content-addressed store outside every workspace: `<data>/nexus/nova/snapshots/<snapshotDigest>/{manifest.json, meta.json, blobs/<sha256>}` (private, files read-only after publish). The manifest is exactly N01's `nexus.snapshot-manifest/1` and its digest is N01's `snapshotDigest` — N03 invents no second identity.

**Policy (the only one, stated in the module):**
- *Included:* regular files and symlinks. With git: tracked files plus untracked files git does not ignore; deletions of tracked files are explicit `deleted` entries (base = the HEAD tree, recorded as a sha256 of `git-tree:<sha1>`). Without git: every file except excluded names, no base, no deletion information.
- *Excluded:* any `.git` path segment, top-level `.ai-harness`.
- *Symlinks are never followed.* A link is recorded by its target string and must be relative and stay inside the workspace lexically and after resolving the real parent chain. An absolute link, an escaping link, or a link that resolves outside through a directory link **refuses the capture** (`SNAPSHOT_UNSAFE_SYMLINK`).
- *Refused:* FIFOs/sockets/devices, non-NFC paths, a file over 8 MiB, more than 256 MiB or 20,000 entries.
- *Not captured:* empty directories, xattrs, owners, timestamps.

**Consistency.** Pass 1 stats, reads (`O_NOFOLLOW`, fstat before/after) and hashes every file while writing its blob; pass 2 re-enumerates and re-hashes everything and must reproduce pass 1 exactly (path set, types, sizes, link targets, content digests). Any difference — including a same-size rewrite with a restored mtime — refuses with `SNAPSHOT_UNSTABLE`. The snapshot appears atomically (a fully written, fsynced temporary directory renamed into place) or not at all; a dead capture leaves only `.tmp-*`, removed by recovery.

**Execution.** `materialize` re-hashes every blob against the manifest, rebuilds the tree in a fresh directory and re-walks it; a tampered or missing blob is `SNAPSHOT_CORRUPT` and nothing is run. If a trusted executable copy cannot be established, verification is `unavailable → unverifiable`; there is no fallback to the live workspace.

**Candidate registration** goes through N01 `registerCandidate` (manifest validated by N01's rules, identity built from the task's own task/instance/attempt/workspace ids). The workspace root comes from the N01 task, never from the caller (tested: a caller-supplied root is ignored). A `snapshot-capture` Controller observation records provenance (source, git head/tree, dirty flag, root digest, capture time, entry and byte counts). Capture refuses unless the host holds ownership, before it writes a single blob.

## 3. Verification and review contracts (`verification.cjs`, `review.cjs`)

**Plan** (`verification_planned`, new N01 record type): immutable, bound to the attempt's registered candidate and snapshot digest, with the implementing agent's id and a list of checks `{checkId, kind: test|build|static|review|evidence-validation, version, required, overridable?}`. `candidate-integrity` (kind `evidence-validation`, required) is always planned. Plans name **catalog ids**; kind and version come from a trusted host catalog (fixed argv, timeout, proof rules). A check the catalog does not know is still planned, runs to `unavailable: check-not-supported` and makes the verdict `unverifiable` — never silently dropped, never passed. One active plan per candidate; re-verification is a new plan.

**Check execution** (`runCheck`): durable `check-started` observation first (a check starts at most once per plan; a second request, concurrent or later, is `check-already-started` and never executes), then the command in a fresh hash-verified materialization (fixed argv, no shell, scrubbed environment, bounded output, timeout, process-group kill), then a `check-result` observation. Evidence carries: check id and version, candidate/snapshot ids, executor identity and host generation, start/completion timestamps, argv digest, exit code/signal/timeout, stdout/stderr digests and bounded tails, artifacts, outcome, reason, and an evidence digest.

**An exit code is not proof.** A run passes only if it exits as expected **and** proves the work happened: a completion marker seen exactly once, required output present, forbidden output absent, and for tests no "no tests ran" shape. Exit 0 without proof is `masked` (a failure). Not found/spawn failure → `unavailable`; timeout, signal, oversize output → `error`; wrong exit → `fail`.

**Review** (`runReview`): the reviewer is an agent with its own id, role `reviewer` and budget scope, admitted through **N02** (eligibility, scope ownership, budget, permit `begin` before contact, one settlement). It sees a bounded rendering of the **captured** snapshot (never the live workspace) and must echo `candidateId` and `snapshotDigest` in a single JSON verdict. Outcomes: `pass`, `fail`, `unavailable` (admission refused, provider error), `interrupted` (outcome uncertain; N02 holds the task), `invalid` (not JSON, wrong candidate/snapshot echo, answered by a model other than the permit's). Self-review and non-reviewer roles are refused before any call. The check starts once per plan and the N02 idempotency key is derived from plan+check, so a retry cannot reach the provider twice.

**Operator override** is a separate Controller observation (`operator-override`, trusted principal, operator id and reason), allowed only on a review check the plan marked `overridable`. It never creates a review result; the verdict carries `reviewDisposition: operator-override` and the review check state stays `missing`.

## 4. Reused versus new

| Reused (unchanged behaviour) | New |
|---|---|
| N01 journal, CAS, receipts, ownership/generation, recovery, evidence classes, snapshot manifest/candidate contracts | `snapshot.cjs` (capture/store/materialize), `verification.cjs` (catalog runner, plan, state, verdict, recovery), `review.cjs` (reviewer contract) |
| N02 admission, eligibility, budgets, permits, adapter, recovery | N01 additions: record types `verification_planned`, `verification_verdict`, store `planVerification`/`recordVerdict`, view `verifications`, id `nvp_`, constants |
| Legacy verification, TaskController, Muse/Dual: **untouched** | 4 test files, 2 lane rows, live harness |

## 5. Evidence identity and trust model

- **Who produced it.** Check and capture evidence are `controller_observation`s: the trusted Controller ran the fixed command on captured bytes and recorded what it saw. Reviewer evidence is the Controller's observation of the reply of an N02-permitted call by an independent agent; its trust is the permit (agent, role, route, scope) plus the echoed candidate binding. A signed external verifier (`verifier_attestation`, N01) remains available for N04+/Sentry.
- **What it is bound to.** Every record carries `candidateId`, `snapshotDigest`, plan id, check id and run id; N01 refuses evidence for another candidate, attempt or task; the verifier additionally requires the result's run id to equal the durable start's, the payload to name this candidate and snapshot, and exactly one result per check.
- **What counts.** Only trusted evidence is read. An agent's claim — even one shaped exactly like a result — is ignored, and cannot block a verdict.
- **The journal backs the verifier.** The reducer refuses a `passed` verdict unless every required check has exactly one trusted, candidate-bound, passing result (reviews: independent and reviewer ≠ implementer, or an authorized override with the matching disposition). A re-hashed journal whose evidence no longer backs its PASS is `corrupt` on replay.
- **A digest is not identity.** Digests bind content; issuer identity comes from the Controller principal, the N02 permit, or a registered verifier key.

## 6. N01 / N02 integration

*N01:* every durable fact is a journal record (`registerCandidate`, `verification_planned`, observations `check-started`/`check-result`/`operator-override`/`snapshot-capture`, `verification_verdict`); fencing, CAS, idempotent receipts, torn-tail/corruption handling are N01's. Verification never changes the task lifecycle and cannot reach `ready_to_complete`/`complete` (still reserved). *N02:* every review is `admit → begin → provider → settle`; the reviewer scope's budget refuses a second review with zero provider calls; uncertain reviews are held and stay charged; permits are single-use and bound to the reviewer agent and route. Deterministic checks are local process executions authorized by the trusted catalog; they spend no model budget and N02 is not asked to meter them (stated limitation, §12).

## 7. Verification state machine

Derived from the journal (`stateOf`); only the five final outcomes are stored.

```
pending ─(any check started)─► running ─(finalize)─► passed | failed | incomplete | interrupted | unverifiable
   any state ─(attempt closed or candidate superseded)─► stale   (derived, never stored)
```

Verdict precedence: `failed` (a required check failed or was masked) > `unverifiable` (a required check unavailable for `check-not-supported`, `snapshot-unavailable` or `snapshot-corrupt`) > `interrupted` > `incomplete` (missing, skipped, unavailable, error, invalid) > `passed`. `finalize` refuses while a check is running (`checks-running`) or when the candidate is stale, and is idempotent. Optional checks never replace a required one and never block a pass.

## 8. Crash and restart evidence

SIMULATED = injected fault point (verifier or N01 commit path). REAL = child processes, real pinned `flock`, real `SIGKILL`, real commands, real local HTTP reviewer.

| Scenario | Kind | Result |
|---|---|---|
| Capture crash mid-pass / before manifest / before publish / after publish before registration | SIMULATED | no partial candidate; temporary directories removed on recovery; retry succeeds; identical content published once |
| Crash after check start / after execution / before publishing the result | SIMULATED | start durable, no result → `running`, never pass; recovery → `interrupted` check and plan; command executed ≤ once; recovery idempotent |
| Torn / unfsynced result record; torn / durable verdict | SIMULATED | torn result → interrupted; durable result honoured once; torn verdict never existed; durable verdict survives |
| Workspace changes during capture (rewrite, add, remove, same-size rewrite) | live mutation | `SNAPSHOT_UNSTABLE`, nothing published |
| `SIGKILL` while a real check process runs | **REAL** | durable start → running → recovery interrupts; the command ran exactly once; never replayed |
| `SIGKILL` during snapshot capture | **REAL** | only a `.tmp-*` directory; no candidate; recovery removes it; retry succeeds |
| `SIGKILL` mid-write of the verdict | **REAL** | torn tail repaired; no verdict; finalizing again records exactly one |
| Real HTTP reviewer answers, process killed before settlement | **REAL** | review interrupted, N02 permit uncertain/held and charged, plan interrupted, no second reviewer request |
| Contending host process | **REAL** | `host-not-owner`, nothing written |

Not proven: power-loss durability; Windows/Linux runs (macOS only; the lock primitive is P2's).

## 9. Unit and real-process results

`NexusNovaVerification.Tests.cjs` (**24 groups**) and `NexusNovaVerification.RealProcess.Tests.cjs` (**5 groups**); N01 and N02 suites rerun unchanged (25 + 4 + 5 and 20 + 4 groups). Coverage: stable snapshot, git tracked/untracked/deleted/ignored, mutation during capture, symlinks (internal, absolute, escaping, via directory link), FIFO, oversize, store tamper, candidate binding, required test PASS/FAIL, masked results, missing/skipped/optional checks, unsupported checks, running checks, forged and mismatched receipts, cross-task and cross-attempt reuse, verification against captured bytes, duplicate and concurrent operations (four concurrent starts execute once), restart, journal consistency (including a re-hashed forged journal), reviewer pass/fail/invalid/unavailable/interrupted, self-review and role refusal, stale review, N02 refusals and budget stop (zero calls), operator override, legacy isolation.

**Performance.** Measured in `NexusNovaVerification.Tests.cjs` (`evidence/n03/performance.txt`): capturing a workspace of 309 small files took ~1.5–1.7 s (two read passes, a durable blob write and fsync per unique file; dominated by fsync, linear in files and bytes); one check including hash-verified materialization of the snapshot and process spawn took ~230 ms. Planning, state derivation and verdict recording are journal appends and view projections (the N02 figures apply: ~17 ms per durable write, ~1.5 ms per projection). Review cost is one model call plus the N02 overhead; N03 spends no extra model call, token or budget beyond the review itself.

## 10. Real OpenCode Go reviewer results

**Status: real reviewer integration is VALIDATED** (operator-run, subscription endpoint, `muse-spark-1.3-contributor`, 2 provider calls of the 5-call bound). Sanitized evidence, no credentials (scanned): `evidence/n03/live/live-review-campaign.json` (success, 2048-token cap) and `evidence/n03/live/live-review-campaign-run1-cap400-FAILED.json` (run 1).

| Scenario | Provider calls | Review | Verdict / disposition | Substantive | Usage (provider-reported, `settled-trusted`) |
|---|---|---|---|---|---|
| correct candidate | 1 | `pass`, structured JSON | `passed` / `independent-pass` | appropriate ("implements the documented behavior") | in 249 / out 680 (566 reasoning) |
| defective candidate (`a - b`) | 1 | `fail`, structured JSON | `failed` | appropriate — finding: `add.js` returns `a - b` instead of `a + b`, contradicting README (high) | in 244 / out 574 (445 reasoning) |
| second review, same reviewer scope | **0** | refused `admission:budget-exhausted:requests-exhausted` | — | — | — |

Both responses were `status: completed` with `reasoning`+`message` items; candidate id and snapshot digest echoed and verified; reported model equals the permitted model. The model's verdicts are recorded, not asserted; here they were correct for both candidates (n=1 each — an integration check, not a model-quality study). Real cost: subscription only (`costMicros` unknown by design).

**Run 1 (failed) and diagnosis.** Both calls used exactly the 400-token cap and produced `invalid: review-reply-no-json-object` (verdict `incomplete`, never PASS/FAIL). The successful run shows reasoning alone used 445–566 tokens, which exceeds 400: **the reasoning model exhausted the output cap before writing its reply** (confirmed by the successful run's diagnostics). Other causes: parsing was not wrong (but the transport ignored `status`/`incomplete_details`, making truncation indistinguishable from prose); provider JSON mode was not needed and remains opt-in/unverified; the prompt allowed preamble and was tightened.

**Fix (smallest, fail-closed):**
- `tests/lib/ResponsesTransport.cjs`: returns sanitized `diagnostics` (status, incomplete reason, output item/content types, reply chars, reasoning tokens — never headers or credentials) and `finish.truncated`; only `message` `output_text` parts are reply text.
- `model-call-adapter.cjs`: passes `finish`/`diagnostics` through; settlement unchanged (usage still reduces the charge only from provider data).
- `review.cjs`: a reply that cannot be parsed and was truncated is `invalid: review-reply-truncated` (still `invalid`, still `incomplete`, never PASS/FAIL); diagnostics recorded in the evidence; default review output allowance 400 → **2048** (bounded, N02-reserved; a catalog limit below it refuses admission, fail-closed). Schema validation, `candidateId`/`snapshotDigest` binding, independence and evidence rules are untouched.
- Regression tests: truncated reasoning-only reply → `invalid/review-reply-truncated`, still accounted (500 tokens), one call; Responses shape parsing; default allowance.

**Synthetic proof** (`evidence/n03/live-harness-selftest/`, local emulator; proves harness/contract logic, not the provider): at cap 400 both reviews are `review-reply-truncated`; at 2048 pass/fail/zero-call refusal.

**Invalid provider responses.** A truncated reply → `invalid: review-reply-truncated`; a malformed 2xx body (non-JSON, `null`, array) → `interrupted` with `detail: unreadable provider response…`, the N02 operation `uncertain`, task held and charged, never PASS; covered by a regression test through the real transport. No path raises an unhandled exception out of the reviewer.

Re-run: `OPENCODE_API_KEY=… node tests/live/NexusNovaVerification.Live.cjs --evidence <dir>`.

## 11. Complete regression results

**Final re-run after the reviewer-integration fix:** production lane (same `lane.sh` procedure) **133/133 rows PASS, 3563 assertions, 0 failed** (`evidence/n03/lane-n03-final.json`); N03 deterministic suite 24 groups, N03 real-process suite 5 groups (the real-process catalog output limit was raised 2000→4096 to admit the new 2048 default; the first re-run had failed for exactly that reason, and N02 correctly refused the call), N02 suites 20 + 4 groups. Not re-run: Windows/Linux real-host and full GitHub CI matrix.

Evidence in `evidence/n03/` (names, results and counts only). Same lane procedure and environment as N01/N02 (standard unpatched DSH `0.2.2-rc.1`, isolated HOME/TMPDIR, blocked egress, no provider keys).

| | N02 baseline (`4648551a`; the N02 lane) | N03 tree |
|---|---|---|
| Production lane rows | 131 | **133** (+`NexusNovaVerification`, +`NexusNovaVerificationRealProcess`) |
| Rows passed | 131 | **133** |
| Assertions passed / failed | 3,534 / 0 | **3,563 / 0** (+24 +5 groups) |
| Rows that changed result or count | — | **none** |
| Introduced failures | — | **0** |

- The baseline is the N02 lane: N03 only adds files plus the small N01 reducer/store/contract additions, and every N01 and N02 row (`NexusNovaJournal` 25, `NexusNovaDurabilityRealProcess` 4, `NexusNovaLegacyIsolation` 5, `NexusNovaAdmission` 20, `NexusNovaAdmissionRealProcess` 4) re-ran in the N03 lane with unchanged counts, as did every P2 row (task API, managed intake, host ownership, real-host rows, Muse/Dual routing, registry). No legacy script, Muse/Dual or P2 file was touched.
- **Source identity:** `diff -rq` of the five source trees between the N03 lane root and the working tree is empty.
- **CI source gates, final tree:** `check-source.sh`, `check-powershell.ps1` (135 sources), `check-lock.cjs`, `test-harness-summary.cjs` (inventories complete and disjoint with the two new rows): pass. The full GitHub matrix (Windows PowerShell 5.1/pwsh 7, Ubuntu, `npm audit`) was not run: macOS arm64 only.
- Repeatability: the deterministic and real-process N03 suites each passed three consecutive runs and in the lane.
- **Standard DSH admission restrictions:** the standard-DSH real-host rows (`NexusManagedTasksRealHost`, `NexusTaskGatesRealHost`, …) pass unchanged; managed `submit`/`continue` remain refused (N03 is not loaded by the Controller).
- **Not re-run:** patched-gateway PoC real-host suites; the live OpenCode Go reviewer campaign (§10).

## 12. Known limitations

- **Not wired / Nova disabled.** N04 owns integration; nothing in the Controller loads N03.
- **No sandbox.** Check commands run with host privileges in a hash-verified copy; they can read the host and use the network. The guarantee is *which bytes* they see and *which commands* may run (trusted catalog), not confinement. Worker-filesystem confinement remains a release gate.
- **Same-privilege tampering** with journal files or the snapshot store is *detected* (chain, digests, re-hash on every use), not prevented; the PASS invariant protects the journal against a buggy or forged writer, not against an attacker who can rewrite the whole chain and index.
- **Deterministic checks are not metered by N02** (no model spend); concurrency of local executions is not limited beyond the per-plan once-only rule.
- **Capture limits.** 8 MiB per file, 256 MiB total, 20,000 entries, regular files and symlinks only, no empty directories; capture is O(files) with an fsync per blob (~1.5 s for ~310 small files here).
- **Review quality is the model's.** Input is truncated to 16,000 characters and the reviewer is told so; a truncated review is not a complete review (flagged in the evidence, not yet a policy input). A reviewer's agreement with the candidate is evidence, not proof.
- **Git detection** requires the workspace root to be the repository top level; otherwise directory mode is used and no deletions are known.
- **A `masked` result is a failure**, which is conservative: a proof rule that is too strict fails a good candidate rather than passing a bad one.
- **Linux/Windows** qualification of the new suites is pending (same status as the rest of P2/P3).

## 13. Rollback

N03 adds no runtime wiring: `git revert` of the N03 commit removes three modules, four test files (one live), two lane rows and the small N01 additions (two record types, two store methods, view field, constants). A journal containing `verification_*` records would not replay under N01/N02-only code (unknown record type), but none can exist before Nova admission is enabled. The snapshot store is under `nexus/nova/snapshots/` and can be deleted at will.

## 14. Verdict

**N03: GO** (development, isolated fixtures, macOS arm64), with the live-evidence gap below.

Basis: a candidate is captured consistently (two-pass, atomic publish, unsafe symlinks refused, mixed snapshots refused), bound in N01's journal to its task, attempt, workspace, manifest digest and provenance, and verified only against the captured bytes by commands the trusted catalog names, with proof rules so an exit code alone never passes; evidence is Controller-observed and candidate/run-bound, agent claims count as nothing, and the journal itself refuses a PASS its evidence does not back; reviews run as independent agents through N02 permits and budgets, are bound to the echoed candidate and snapshot, and an operator override can never appear as a reviewer PASS; missing, stale, forged, incomplete, masked or failed required evidence never yields PASS; every crash point (simulated) and four real-process kills end in an explicit interrupted/unverifiable/incomplete state with no replay; 0 introduced failures across the 133-row production lane; legacy verification, Muse/Dual and P2 untouched; Nova stays disabled and unloaded.

**Conditions carried forward:**
1. **No real reviewer evidence** (credential unavailable here). Run the live campaign in §10 before relying on real-model review behaviour, usage reporting or the Go endpoint's requirements.
2. **Not integrated.** The verdict is data until N04's completion policy consumes it; the protocol (`capture → plan → run → finalize`, N02 `begin/settle`) only holds once every Nova path goes through it.
3. **No sandbox** for check commands (§12); same-privilege tampering is detected, not prevented.
4. Deterministic checks are not metered by N02; capture cost is linear with an fsync per blob.
5. R01–R08 (P2 production backlog) unchanged.

## 15. Readiness for N04

N04 can integrate on: `captureCandidate → plan → runCheck/runReview → finalize` with `stateOf` as the one read of verification state; the stored verdict (`outcome`, `reviewDisposition`, reasons, per-check results) as the input to the Controller's completion policy; N02 for every model call; `recover()` (N02 first, then verification) at host start. N04 must: instantiate the store, admission and verifier once, in the host row, after ownership is held; call `releaseUnstarted` before closing an attempt; decide the completion policy (a `passed` verdict with `independent-pass` vs `operator-override` vs `not-required`), the repair loop and fresh-candidate semantics on a new attempt; route `nexus` CLI/GUI actions (including the explicit operator override) through the same task API; supply the trusted check catalog and the reviewer role/route configuration; and run the live reviewer campaign above.

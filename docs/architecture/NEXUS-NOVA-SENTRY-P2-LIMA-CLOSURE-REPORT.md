# Nexus Nova × Sentry — P2 Lima closure report

Branch `work/nova-sentry-p2-lima-closure` (worktree `~/Projects/Nexus-nova-sentry-p2-lima`), derived from the P2 commit `2a648a00`. Local only: nothing pushed or merged, no production gate enabled, no frontend, no paid model call, no Native VZ work. The P1/P2 reports and evidence are unchanged; this report supersedes the P2 report's open items (`LP7.partial`, "mutation partly rerun", "lane 165/166").

**Verdict.** Development: **GO** on the existing macOS/Lima backend with deterministic fake agents. Production: **NO-GO**. Real-agent behaviour is still unverified, and one Sentry-side defect (orphaned runs) is unresolved.

## 1. Baseline identities (verified in this session)

| Item | Finding |
|---|---|
| Nexus | branch `work/nova-sentry-p2-lima-closure` from `2a648a00` (P2) on `f4a93057` (P1). Changes since P2: one token in `config/nexus/sentry-integration.cjs` (forwards the dev-only `skipAgentReadiness` option; same guard as the verifier's own), tests, fakes and live harness, evidence. **No file outside `config/nexus/sentry-*.cjs` and the lane registration has changed since P1**, so N01–N04, the router (v1.2.0), Simple/Complex/Parallel and the Foundation are byte-identical to P1. |
| Environment change found | The earlier P2 worktree (`Nexus-nova-sentry-p2`), the Lima dev clone `Sentry-macos-dev` and several other worktrees no longer exist on disk (their branches/commits do). I created the closure worktree from the branch; the Sentry side is below. |
| Audited Lima build | commit **`c054f1a`** (`feat(macos): Lima-guest runtime launcher and host platform`, Sentry 2.0.1), read from the operator repo's object store (`backup/dev-macos-lima-adaptation`) into a throw-away clone in the session scratchpad and built offline with `tsc`. The operator repo was only read. |
| Existing guest runtime | VM `nexus-a1-linux` (it was **Stopped**; I started it, nothing else about it was changed). `~/.local/share/sentry/demo-source`: version 2.0.1, Node v24.18.1. SHA-256 of seven built files **identical** to the fresh `c054f1a` build: `apps/runtime/dist/{runtime,host}.js`, `packages/{run-engine,persistence,schemas,project-manager,snapshot-engine}/dist/index.js` (e.g. `runtime.js` `57c35be3…8c339`, `run-engine` `e438eab8…c79c5`). |
| Operator repo now | `~/Projects/Sentry` is on `work/sentry-lima-dev` `72016ff` = the Lima adaptation **re-applied on newer upstream `origin/dev` `2777580`** (per its own restoration report). That is **not** the audited build and **not** what the guest runs. I did not use it. Its `runtime-lease.ts` is identical to `c054f1a`; `run-engine`/`runtime` differ, but none of the differences touch `recover()` or `isFresh`. Re-validating the Nexus contract against it is listed under blockers. |
| Native VZ | not used. Its worktrees were only checked for the existence of commit `c054f1a`; the Native VZ trees (`Sentry-native-vz-*`), the archive branch and the backups were not modified, built or run. (Lima's own `vmType: vz` is Lima's use of Apple's framework and is unrelated to the Native VZ Sentry backend.) |
| CLI transport/capabilities | real `sentry cli` → Desktop broker → Lima runtime. Baseline probe (5/5): capabilities satisfy the contract (`cliContractVersion` 1, `ipcProtocolVersion` 1, `productVersion` 2.0.1 reported only by the broker, `retest`, `targetedExecution`, `runDepth`, `runCancellation`, `findingsByRevision`, `asyncRunStart`, `runResultExport` present); the runtime's `SENTRY_IMPORT_INCLUDE_ALL` is unset; without the broker the CLI is refused with `SENTRY_DESKTOP_NOT_RUNNING` and creates nothing. The probe's first run had a mistaken assertion (the broker's dispatch log does not list `capabilities`); it is kept as `lima-baseline-probe-run1-flawed-assertion.json`. |
| Backend independence | `NexusNovaSentry.P2.Core` group 6 passes: no Lima/VM/port/guest name in the contract, scope, policy, triage, ledger, verifier or repair modules; the Lima probe is a labelled dev-only adapter. |
| Operator data | untouched. The Sentry Desktop is not running, so the CLI snapshot used before is impossible; the isolation check now digests the operator's runtime database and its directory listing inside the guest, read-only, before and after (`6ad3b930a56a5a15` both times, in every live run). |

## 2. `LP7.partial` — root cause and fix

**Root cause: the test fixture, not Sentry, not Nexus.** The harness's verifier factory (`mkVerifier`) hard-coded the agent set to `['opencode']` and ignored the `agents` argument, so the "two-agent partial" scenario never asked Sentry for a second agent. Evidence (`lima-lp7-probe-run1-single-agent-fixture.json`): the plan recorded `agents: ['opencode']`, Sentry created exactly one AgentRun (`completed`), the parent run was `completed`, and Nexus correctly accepted a complete single-agent run. The failed live check asserted something the fixture never produced.

I did not assume this. After correcting the fixture I reproduced the scenario on the real CLI → broker → Lima runtime with deterministic fake agents (`lima-lp7-probe.json`, 7/7), five scenarios, each with the precondition "planned agents equal requested agents":

| Scenario (two agents unless noted) | Sentry parent run | AgentRuns | Nexus |
|---|---|---|---|
| second agent loses transport (`partial`) | **`partial`** | opencode `completed`, glm `interrupted` (`WORKER_DISCONNECTED`) | `evidence-rejected`, not usable |
| first agent loses transport | `partial` | opencode `interrupted`, glm `completed` | `evidence-rejected` |
| all agents fail | `failed` | both `failed` | `evidence-rejected` |
| one-agent control | `completed` | `completed` | accepted |
| two-agent success control | `completed` | both `completed` | accepted |

Sentry's aggregation (`aggregateAgentRunOutcome`: `completed` only if every agent completed, else `partial` if any produced usable output, else `failed`), the CLI adapter, the canonical result and Nexus's validator (`agent-not-run`, `completed-run-with-unfinished-agents`, `partial` never accepted) all behave correctly. **No production code defect; nothing in an acceptance contract was changed.**

Regression protection added: (a) `NexusNovaSentry.P2` group 15 — requested agents reach the plan and the run (`--agents`), and a partial run, an all-failed run, a "completed" run with a failed requested agent, and a "completed" run missing a requested agent are never usable evidence, with the both-completed control accepted (two new fake-CLI faults); (b) the live harness now fails loudly if the planned agents differ from the requested ones, and the harness factory honours `agents`.

## 3. Mutation campaign (final sources)

141 mutants (88 P1 + 53 P2), every one executed against the final sources, twice:

| Campaign | Caught | Escaped | Equivalent | Stale/invalid |
|---|---|---|---|---|
| 1 (after the live work) | 140 | **1** (`L2`: a stale retest result is recorded) | 0 | 0 |
| **2 (final, after the fix)** | **141** | **0** | 0 | 0 |

`L2` had been caught in the earlier campaign only incidentally (probably by a timing-dependent assertion); it escaped this time with no ledger-level test of the rule. A ledger test now exercises it directly (the current revision moves after a retest ran → its verdicts are refused and the finding stays open), with its control. Tests added or corrected in this task: the multi-agent regression, the stale-result ledger test, the harness `agents` fix; two fake-CLI faults. No production source was changed to make a mutant pass. Evidence: `mutation-campaign-1-140-of-141-L2-escaped.txt`, `mutation-campaign-2-final-141-of-141.txt`; the P2 campaign files are preserved unchanged.

## 4. Full production lane

| Run | Result |
|---|---|
| P2 (2026-11-17, preserved) | 165/166; `NexusDurabilityRestartRealHost` FAIL (917 s) |
| **A** (this task, first) | 165/166; `UpdateRootResolution` FAIL; durability **PASS (46 s)** |
| **B** (this task, final) | **166/166 PASS, 3,862 assertions, 0 failed**, exit 0, 35 min |

**The original durability failure is explained: the machine slept.** The suite ran 23:08:16–23:23:34 UTC (01:08:16–01:23:34 local); `pmset` shows *Entering Sleep state due to 'Maintenance Sleep' … 903 secs* at 01:08:31 and the wake at 01:23:34 — the suite's 917.9 s lasted exactly the sleep. The child host process and its timers were suspended, and the 480 s deadline fired on wake. Not a Controller or durability regression: the suite passes in 46–52 s whenever the machine stays awake (runs A and B, under heavy load from an unrelated Lima benchmark and desktop apps; load average peaked above 30 in run B without a failure). I did not raise any timeout. The smallest justified correction is operational: run the lane under `caffeinate -s` (used for run B and the mutation campaigns); no test or harness file changed for it.

**Run A's failure is environmental and independent of the code:** `UpdateRootResolution` asserts that the test install's persisted source-root metadata names a positively identified checkout; the template install (`~/Nexus-DSH-0.2.2-Test`) records `/Users/kaloyannikolov/Projects/Nexus-dsh-0.2.2`, a worktree that no longer exists on this machine. The template was not touched; the disposable lane root's `data/install-source-root` is pointed at the checkout under test (documented in the lane helper). The run-A files are kept (`lane-run-A/`), the final lane is `lane-run-B-final/`, both with the load samples.

## 5. Final Lima live campaign (LP1–LP18), real CLI → broker → Lima runtime

Final run: **61/61 passed** (`lima-results-p2.json`, log `live-run-final-LP1-LP18.log.txt`, load average 6–15 from unrelated work). Earlier complete runs are kept: LP1–LP16 44/44 (`run1-before-lp17/`) and LP1–LP17 51/51 (`run2-before-lp18/`, with its log); the original P2 run (31/32) is in `evidence/sentry-p2/`. LP18 is P1's three-task scenario ported into this campaign so that it is verified in this environment, not only in P1's evidence. Disposable project data and broker, deterministic fake agents (marker-driven findings and retest report lines), no credential, no paid request; host and guest scratch removed and verified absent after every run.

| Area | Checks |
|---|---|
| A1 Full Fast; A2/A3 Targeted Fast on the exact derived diff with revision binding; final Full Full on the existing revision (4 runs, 3 revisions, depths fast/fast/fast/full, Nexus hash equals Sentry's) | **LP18**; also LP1, LP3, LP12, LP13 |
| Independent findings stored per agent with ids/severity/confidence/location/steps; triage; no merged verdict | LP2 |
| Bounded repair → new real revision → retest resolves (exact items, current revision, no new revision) | LP3 |
| Still reproduces; cannot_tell (and re-ask as a new recorded retest); regression introduced by the repair | LP4, LP5, LP6 |
| Partial / failed / oversized results; the corrected two-agent partial | LP7 (+ probe) |
| Stale candidate; revision moved outside Nexus held, no retest started | LP9 |
| Ambiguous starts (response lost after / before the call), held and never replayed; no duplicate external effect | LP10 |
| Crash/restart during a retest, reconciled by the exact item set | LP11 |
| Mode-only change not reused; final QA effects on the owner; acceptance only after the owner completed | LP12, LP13 |
| **Real Controller** (Nova Foundation, N01–N04) with the real runtime: repair as a real Nova task, N02 budget, fresh scan, retest, final Full QA on the owner task, acceptance | LP14 |
| **Repair over its authorized N02 budget** recorded and escalated, no scan of the refused repair | LP15 |
| **Controller restart during a repair**: an open cycle is abandoned, never replayed; a lost scan response holds the real task, the real hold resolution releases it, the cycle resumes once, one scan of the candidate and one retest in total | LP16 |
| Orphaned run | LP17 (section 7) |

Not re-run in this task: P1's own live harness (its L1–L10 include the real N03 snapshot store, L10); its isolation check needs a running Desktop. P1's results stay in `evidence/sentry-p1/`.

## 6. Repair, retest and crash/recovery evidence
- **Repair/retest:** LP3, LP14 (real Nova task: N03 passed, N04 complete, own N02 budget; the retest is an N01 effect of the repair task, `replay: never`; exactly three Sentry runs: initial scan, repair-candidate scan, one retest). Over-budget repair: LP15. The allowance violation, untrusted-text quoting and the `no-change` outcome are covered by the deterministic real-Controller suite (`P2.Foundation`), **not** re-run live in this task.
- **Crash/recovery:** retest crash after the call (LP11); every retest crash point and the held/never-replayed start cases on the fake CLI (`P2` groups 8–9); Controller restart during a repair (LP16, `P2.Foundation` group 7); the ledger's hand-edit corruption and illegal-record refusals (`P2.Ledger`).

## 7. Orphan-run status
Reassessed on the existing Lima runtime (LP17, 7/7), without touching Sentry's database:
- **Still reproduces.** After the runtime process is killed (no lease release) and restarted within the 20 s window, the run stays `agents_running`.
- **The project stays `locked_for_run`.**
- **Nexus holds correctly:** it never concludes the attempt, reports the cancellation as not terminal (`CANCEL_NOT_TERMINAL`, hold recorded), and starts nothing on the locked project (`SENTRY_BUSY`; no `runs:start` reached the broker).
- **Recovery after the stale window completes:** the next runtime boot terminalized the run (`partial`, agents interrupted), the project returned to `ready`, Nexus concluded the attempt `evidence-rejected` (accepted nothing), and the feature continued on the same project.
- **No additional P2-side guard is required.** The defect is Sentry-side and unchanged; `SENTRY-ORPHAN-RUN-RECOVERY-PROPOSAL.md` (lazy reaping of provably dead owners with fencing and the acceptance table) remains the proposal; no Sentry change was made. The newer Lima branch's `recover()` logic is also unchanged. **Production remains NO-GO** until the proposal (or a validated operational procedure) closes it.

## 8. P2 invariants (Phase 7)
Unchanged and exercised: N01 journal, N02 budgets/admission, N03 candidate-bound verification, N04 completion authority, Simple/Complex/Parallel, router v1.2.0 — **no source file of any of them changed since P1**, and all of their suites pass in lane B (166/166); LP14–LP16 and the real-Controller P2 suite run them end to end with Sentry. Controller-owned triage and separate per-agent findings (LP2, `P2.Core`); untrusted finding text quoted, defanged and bounded (`P2.Core`, `P2.Foundation` injection test); bounded repairs and allowance enforced before any scan (`P2.Foundation`, ledger bounds in `P2.Ledger`); fresh verification after repairs (LP3, LP14); feature acceptance only on the owner task completed on the exact final candidate (LP13, LP14, `P2.Ledger`); a retest never substitutes for the final Full QA (LP13, LP14); no stale evidence (LP9, the new ledger test); no blind retry after an ambiguous effect (LP10, LP11, LP16b, LP17); no mandatory production Sentry gate (the source guards and the opt-in hook are unchanged).

## 9. Remaining security and production blockers
1. **No real-agent evidence.** All evidence is from deterministic fake agents (evidence class `fake-agent`). Real verdict lines, real findings quality and real timing are unverified.
2. **Orphaned runs** (Sentry-side), unresolved (section 7).
3. **Newer Lima branch.** The operator tree is on latest-dev + Lima (`72016ff`); the guest runs the audited `c054f1a` build. If Nexus is to target the newer branch, the capability list, findings export, agent list (a new `claude` agent), run notes and the product-version approval list need re-validation; Nexus currently approves only `2.0.1`.
4. **Guest sandbox requirement** (from Sentry's restoration report): real agents on an Ubuntu 24.04 guest need `kernel.apparmor_restrict_unprivileged_userns=0` (or a bwrap AppArmor profile); not exercised here (fake agents), and not applied to `nexus-a1-linux`.
5. **The Lima adaptation is not upstream** (lives in `c054f1a` and the operator's `work/sentry-lima-dev`).
6. **Operational:** no UI/IPC for the authenticated operator operations (acknowledge, escalation, hold clearing) by design in this package; ledger backup/retention; the lane depends on the machine not sleeping (use `caffeinate -s`) and on a surviving source checkout for `UpdateRootResolution`.
7. **Native VZ:** postponed by decision; its requirements document (`SENTRY-NATIVE-VZ-NEXUS-INTEGRATION-REQUIREMENTS.md`) is preserved unchanged.

## 10. Recommendation (not started)
Next bounded real-provider qualification campaign, on the existing Lima runtime: one agent (OpenCode), one provider key with a hard spend cap, a disposable guest with the bwrap prerequisite set, and a small seeded fixture project. Run, in order: (1) a clean Fast scan; (2) a scan of a candidate with one seeded, reproducible defect; (3) Nexus repairs it through the bounded cycle and a Targeted scan plus retest on the new revision, with real verdict lines; (4) the final Full scan and acceptance; (5) one forced partial (agent timeout) and one cancellation. Pre-agree the stop rules (budget, wall-clock, any `evidence-invalid`), record the provider/model identity and token usage with each run, and keep the deterministic LP1–LP17 campaign as the regression gate before and after.

## Reproduction
- Suites: `node tests/NexusNovaSentry.{Core,,Recovery,Foundation,P2.Core,P2.Ledger,P2,P2.Foundation}.Tests.cjs` (the P2 suites and their lane registration are in `scripts/Test-Harness.ps1`).
- Mutation: `caffeinate -s node tests/mutation/mutate-sentry.cjs` (`NEXUS_MUTATION_DRY=1` checks the anchors only).
- Live (needs the running `nexus-a1-linux` and a built Sentry tree at the audited commit): `NEXUS_SENTRY_LIMA=1 SENTRY_B=<built c054f1a tree> LIMA_OUT=<dir> node tests/live/NexusNovaSentry.P2.Lima.mjs`; diagnostics: `…P2.Lima.LP7Probe.mjs`, `…P2.Lima.BaselineProbe.mjs`. The Sentry tree can be built offline from the operator repo's object store (a clone checked out at `c054f1a`, the operator tree's `node_modules` copied, `tsc -p` per package in dependency order).
- Evidence: `docs/architecture/evidence/sentry-p2-lima-closure/`.

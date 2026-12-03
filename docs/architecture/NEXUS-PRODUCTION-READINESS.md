# Nexus Nova production readiness backlog

Branch `work/nexus-production-readiness` (worktree `Nexus-production`), started 2026-12-02 from `work/nova-sentry-restore` `0381584f`.
That base contains the competition build (`work/competition-integration`), the corrected reviewer (`work/reviewer-context`), the model
registry and subscription UI (`work/nova-model-settings`, `work/nova-subscriptions`), R1–R5, the completion gate and the N03 crash fix.
**Local only.** Nothing is pushed, merged into the competition branch, or activated in production.

Status vocabulary: **DONE (offline)**: implemented and regression-tested with deterministic tests and scripted doubles; live qualification
is a separate approval. **PARTIAL**: part fixed, rest open. **DECISION**: audited; blocked on an owner decision. **OPEN**: not started.

## Owner decisions and state (2026-12-02)

Vocabulary: **implemented**; **offline-qualified** (deterministic tests and scripted doubles, real processes and the real macOS sandbox where
stated); **native-platform-qualified** (run on the target platform's real runtime); **production-ready** (all of that plus live
qualification and owner approval). Nothing below is production-ready yet.

| # | Item | State |
|---|---|---|
| D1 | NX-05 git-aware capture | implemented, offline-qualified (`857bef01`); reviewer integration `8bd68d62` |
| D2 | NX-09 stream timeout recovery | implemented, offline-qualified (`71713fd5`); Complex/Parallel audit recorded |
| D3 | NX-08 background jobs | implemented, offline-qualified on macOS (`e10a1ec1`, containment `e0a5080f`..`7cff4f5c`); **kept off by default**; real-DSH job tools not yet qualified |
| D7 | sandboxed N03 checks [P0] | implemented, offline-qualified on macOS (`090d7ef1` git hardening, `e0a5080f`..`1b3915ad`); no sandbox => checks refused |
| P2 | process lifecycle containment [P0] | implemented, offline-qualified on macOS: kernel-checked sandbox membership ends `posix_spawn` SETSID escapees |
| NX-01A | failed task recovery | implemented, offline-qualified (`ed19eb67`..`05b6a018`) |
| D5 | token-class budgets | implemented, offline-qualified (`ccb38795`, `53dce78a`); **numerical defaults proposed, not active** |
| D4 | production activation, `nexus.nova-cli/1`, Windows named pipe | approved; **not started** |
| D6 | Windows confinement (AppContainer + Job Object) | approved (Windows stays a full target); **not started**; Windows shell stays fail-closed |

Regression: `e90b6d46` checkout 89/92 (3 install-dependent, pass in the lane), lane 11/11, Lima 40/40 + 61/61 (its mutation stage was
interrupted by the session end and is superseded by the campaign on the final commit). Full regression of the current head: pending.

## B1 defect inventory (benchmark `ee1810d0`, inventory commit `860f0ea` in the benchmark repository, read-only)

The benchmark evidence was only read; nothing in it was changed.

| B1 bug | Verdict | Evidence | Item |
|---|---|---|---|
| 1 `WORKSPACE_INVALID` (navidrome 0/3) | **Root cause corrected; partly fixed.** It was not symlinks or repository size: a 36 MB build binary (`/navidrome`) that `.gitignore` excludes broke the 8 MiB file limit in directory mode. The cause was swallowed into "cannot be read" | Reproduced on the frozen workspace: directory mode `SNAPSHOT_TOO_LARGE "navidrome"`, git mode ok (196 ms). flipt, qutebrowser, tutanota pass in both modes (< 0.4 s) | NX-05 (D1) |
| 2 toolchains (flipt 1/3, tutanota 0/3, kv-store 2/3) | **Partly fixed in Nexus, partly benchmark environment.** `/opt/homebrew` was already readable, only not on `PATH`; module downloads and `npx` hung against the blocked network | NX-06 commit; real Go build and test pass in the sandbox. A Go/npm/pip module **cache** must still be provided by the operator (or the benchmark): the sandbox stays offline | NX-06 |
| 3 `component-path-unsafe` (9/18) | **Fixed.** The refusal detail was journaled but missing from the routing view (that is why the driver saw `null`) | NX-07 commit | NX-07 |
| 4 tutanota compile breaks, 0 reviewer calls | **Benchmark driver** called the worker's `run` only, so N03 verification and the reviewer never ran. Nexus side: the public path must run the whole lifecycle (NX-04). Complex `assess` accepting "ready" without a successful type check: **still present** (unaudited) | Driver `nexus_nova_driver.py`; reviewer route configured but 0 calls | NX-04, NX-11 |
| 5 9 tools vs 22, no background jobs | **Still present** | `nova-simple.cjs:113` `shell-background-denied` | NX-08 (D3) |
| 6 300 s stream idle timeout; 0 orchestrator cache reads | **Still present.** The timeout is DSH's per-provider `streamIdleTimeoutMs` (default 300 000), which Nexus can configure; the session failure after a passing patch is a Nexus lifecycle decision | `dsh-llm-pi-ai` provider profile | NX-09 (D2), NX-10 |
| 7 `RESPONSE_MODEL_MISMATCH` | **Benchmark tooling** (wire proxy compares with the wrong model) | | Gemini |
| new: tutanota patches of 26 MB | **Benchmark environment.** The frozen tutanota workspace lacks 741 tracked files (`app-android`, `app-ios`); every harness's patch, Claude Code and DSH included, contains the same 741 deletions | `git status` of the frozen tree: 741 `D` | Gemini |

## Items

### NX-01 Feature Completion Gate [P0] — DONE (offline)
- Existing: commits `0c1be394`, `b9bec262`, `21079235`, report `docs/architecture/NEXUS-NOVA-FEATURE-COMPLETION-GATE.md`.
- Evidence (frozen `21079235`): checkout 85/88 (3 need installed modules, pass in the lane), lane 11/11, Lima 40/40 + 61/61, mutation 402/402.
- Limits: requirements that name no file rest on the reviewer (qualification FAILED); a failed task blocks its feature; an undecided
  finding may be decided twice.
- Next: none offline. Live: with NX-11.

### NX-01A Failed feature task recovery [P0] — implemented, offline-qualified
- `ed19eb67`..`05b6a018`: one linked recovery task per recoverable failure (two per feature, no chains), freshly verified; only when accepted
  does the Controller record `superseded-by-recovery` (ledger-checked). `NexusNovaRecovery` 6 groups (incl. real SIGKILL); 5/5 mutants.

### NX-02 Repair crash recovery [P0] — DONE (offline)
- `d68d200a`: reproduced with a real SIGKILL, idempotent brief recovery, refusal of an attempt without a brief. `NexusNovaN03Crash` 7 groups.

### NX-05 Workspace snapshot compatibility [P0] — DONE (offline)
- `6a0ef036` real snapshot cause in refusals; `857bef01` git-aware capture bound to the attempt baseline (D1).
- A repository at its top level is captured as git sees it, with tracked deletions; directory mode elsewhere. The baseline's visible paths
  stay captured (no `.gitignore`, `info/exclude`, `core.excludesFile` or index change hides an edit). `.git` must stay a real directory.
  Ignored files are compared with the baseline's ignored index (size, mode, mtime, ctime, inode). Created or changed ignored build artifacts
  are recorded (path, change, category, size, never content); credential-like or possibly-source ignored changes refuse the capture.
  A per-snapshot policy record makes every freshness check (plan assessment, Sentry restore and acceptance) recompute with the policy that
  produced the candidate; older snapshots keep directory mode, so journals replay.
- Evidence: `NexusNovaWorkspaceSnapshot` 6 groups (hiding attempts, identity, tampering, the B1 navidrome shape through the real Controller);
  11/11 mutants. Disposable copies of the four frozen B1 repositories: navidrome now captures (directory mode refused it); freshness digest
  equal to the candidate in all four; the materialized Sentry import carries the edits; a `.gitignore` hiding attempt is refused in all four;
  6–8 s per capture (durable blob writes, unchanged by this work).
- Limits: the ignored-change classification is heuristic (artifact directories and extensions, binary or executable content); unknown text
  in an ignored path refuses the capture rather than guessing.
- `8bd68d62`: the reviewer receives the bounded, sanitized list of ignored artifacts the attempt changed (never their content).

### NX-06 Sandbox and toolchain compatibility [P0] — macOS DONE (offline); Windows D6
- `77d06559`, `6835d58c`, `52656c24`: toolchain discovery onto PATH (no new read access), explicit read-only roots and caches (home,
  ancestors, credential locations, protected roots refused), offline environment for go/npm/pip/cargo.
- Evidence (real commands under the real Seatbelt profile, macOS 27.2): Go build and test; npm script; real `tsc` 5.6.3 `--noEmit` in 1.1 s
  offline, the B1 tutanota failure (TS2420) reported where `node --check` passes; Python unittest; blocked network fails within seconds.
- Windows: not qualified (no machine). Shell and PowerShell are denied for Nova workers; DSH's Windows backend restricts writes only (D6).
- Limits: the macOS `/usr/bin/python3` stub prints an xcrun cache warning; module caches must be configured by the operator.

### NX-07 Strategy classifier path compatibility [P0] — DONE (offline)
- `76de1c05`: directories, `./` and the workspace root are normalized and noted; absolute, drive, `~`, `..`, inner `.`/empty segments,
  backslash and NUL stay refused; the routing view carries `reasonDetail` and `pathNotes`. A directory-path classification now reaches
  Stage B; Parallel stays the policy's decision (it never read the paths).
- Router mutation runner hardened (green baseline, restore on signals, inconclusive timeouts, dry run; stale M17 anchor repaired): 27/27.

### NX-08 Background job management [P1] — DONE (offline); real-DSH and Windows qualification open
- `e10a1ec1` (D3): DSH's own job controller (`nova-jobs.enabled`, default off; `maxProcesses` 1..16). Every confined command records its
  process group; the turn end ends the task's groups and waits for the confirmation; surviving groups make the session uncertain (held);
  nothing is captured while one is alive; a restarted host sweeps its predecessor's leftovers (never another installation's); reused PIDs are
  never signalled; the profile denies setsid/setpgid.
- Evidence: `NexusNovaJobs` 10 groups with real processes under real Seatbelt (descendants, isolation, PID reuse, restart sweep, read-only
  commands, group escape); 7/7 mutants.
- Limits: `posix_spawn` with SETSID/SETPGROUP still leaves the group (measured; the process stays confined); job tools not yet exercised end
  to end on a real DSH host (RealHost lane); Windows not supported (D6).

### NX-09 Stream timeout recovery [P1] — DONE (offline)
- `71713fd5` (D2): a confirmed provider stream timeout of a Simple session is recorded permanently; the timed-out request holds the task
  (operator confirms with the Controller's classification); then ONE Controller-only verification of the candidate (normal capture, N03
  checks, independent review never waived, Sentry policy), recorded once. Per-provider `streamIdleTimeoutMs` (integer 30 s..30 min), absent =
  DSH's 300 s.
- Evidence: `NexusNovaStreamTimeout` 8 groups (B1 shape accepted, wrong change rejected, no change, other failures unchanged, authority,
  SIGKILL restart, bounds, cancellation); 9/9 mutants.
- Limits: Complex and Parallel sessions keep failing closed; the hold needs an operator (an automatic confirmation would be a new authority).

### NX-10 Orchestrator cache audit [P2] — AUDITED: provider-side
- `docs/architecture/NEXUS-PRODUCTION-AUDITS.md`. Identical prompts missed across reps; classifier hits are sporadic; one minor prefix
  ordering flaw in the assess prompt documented, not changed.

### NX-03 Production activation [P0] — PROPOSAL READY (D4)
- Existing: `nova-activation.cjs` accepts only an explicit, expiring, host-bound `development` record; the composition (Foundation, shell,
  Sentry connector, routing) lives in `config/nexus/dev/nova-dev-composition.cjs`.

### NX-04 Public Nexus Nova CLI [P0] — PROPOSAL READY (D4)
- Existing: `scripts/nexus-cli.cjs` (v1 subset over the authenticated IPC: host status, modes, status, result, wait, continue, …). It has
  **no Nova lifecycle commands** (submit through the lifecycle, feature status, events, cancel).

### NX-11 Independent reviewer qualification [P0] — OPEN
- Existing: P0 corrections and the FAILED qualification (G4) on `work/reviewer-context`; plan-item assessment (NX-01). Evidence preserved.
- Complex `assess` can still declare a candidate ready without a successful type check; it only starts verification (N03 checks and the
  reviewer decide), but D7 matters for what those checks may run. Not yet changed.

### NX-12 Budget and admission calibration [P0] — D5 implemented; defaults proposed
- Token-class dimensions enforced; B1 replay: proposed defaults admit 21/21, a flat 3M per class refuses 9/21. Numbers await approval.

### NX-13 Sentry connector qualification [P0] — OPEN
- Offline P1/P2 and R1–R5 suites green on this branch; NX-05 keeps the Sentry import consistent (materialized candidate). Live: needs approval.

### NX-14 Security audit [P0] — AUDITED; two P0 holes closed (offline, macOS)
- `090d7ef1`: the Controller's `git` calls ran a worker-configured `core.fsmonitor`/clean filter on the host (reproduced, 7 executions in
  one capture); now plumbing only, hooks off, no system/global config.
- D7 (`e0a5080f`..`1b3915ad`): every N03 check runs in the worker sandbox on a disposable copy of the exact candidate, process-bounded, its
  processes confirmed ended before the result counts; no sandbox => unavailable. `NexusNovaCheckSandbox` 8 groups: home files, environment
  credentials, the Controller data root, unix sockets / loopback / internet, background children, process floods, posix_spawn escapes.
- Process containment: membership by sandbox_check (per-task canary rule, same user only); a first, too-loose version matched system daemons
  during testing (found and fixed; it may have signalled a few user-owned macOS agents, which launchd restarts).
- External (Sentry-side): broker without peer authentication; provider-key writes in its allowlist.

### NX-15 Conversation continuity [P1] — OPEN
- Existing: `work/nova-conversation-continuity` `7bdfeeb0` (5 commits not in this branch), not activated.
### NX-16 Provider configuration UI [P1] — OPEN
- Existing: model registry and subscription sign-in are in this branch.
### NX-17 Final branch integration [P0] — OPEN
### NX-18 Full regression and release qualification [P0] — OPEN
### NX-19 Standalone packaging [P0] — OPEN (macOS and Windows)

### NX-20 Tauri v2 desktop wrapper [FINAL] — NOT STARTED
- Starts only after the standalone runtime, the production lifecycle and the public CLI are stable and qualified. Reuses the existing UI
  and the one production host; least-privilege capabilities; no shell exposed to the frontend; installable macOS and Windows builds.

## For the benchmark evaluator (Gemini), not changed here
- The B1 driver calls `op: 'run'` only: no N03 verification, no reviewer, no lifecycle.
- The wire proxy flags `RESPONSE_MODEL_MISMATCH` against the wrong model.
- The frozen tutanota workspace lacks 741 tracked files.
- Toolchain parity: Nova's sandbox is offline by design; module caches must be staged for both harnesses or the comparison is unequal.
- The frozen navidrome workspace contains a 36 MB built binary (`/navidrome`, ignored by git): it is what broke Nova's directory-mode capture.

# Nexus Nova production readiness backlog

Branch `work/nexus-production-readiness` (worktree `Nexus-production`), started 2026-12-02 from `work/nova-sentry-restore` `0381584f`.
That base contains the competition build (`work/competition-integration`), the corrected reviewer (`work/reviewer-context`), the model
registry and subscription UI (`work/nova-model-settings`, `work/nova-subscriptions`), R1–R5, the completion gate and the N03 crash fix.
**Local only.** Nothing is pushed, merged into the competition branch, or activated in production.

Status vocabulary: **DONE (offline)**: implemented and regression-tested with deterministic tests and scripted doubles; live qualification
is a separate approval. **PARTIAL**: part fixed, rest open. **DECISION**: audited; blocked on an owner decision. **OPEN**: not started.

## Decisions needed from the owner

| # | Item | Question | Recommendation |
|---|---|---|---|
| D1 | NX-05 | What is the candidate in a git repository: every file of the workspace (today), or what git tracks plus untracked files git does not ignore? | Git-aware in a repository at its top level (the policy `snapshot.cjs` already implements and N03 documents), directory mode elsewhere. Files the attempt creates or changes in **ignored** paths are listed in the candidate's provenance and shown to the reviewer, never silently dropped. Limits unchanged |
| D2 | NX-09 | When a worker session fails (provider stream timeout) after the workspace changed, may the Controller verify that work instead of failing the task? | Yes, once: the same N03 verification as any candidate (a failed session is a worker claim of nothing). Plus a per-provider `streamIdleTimeoutMs` in the Nexus provider configuration for high-reasoning models |
| D3 | NX-08 | Background processes for Nova workers (servers, daemons) | DSH's existing job controller, enabled for Nova sessions only inside the same Seatbelt profile, with per-task job and output limits, kill on task end and restart cleanup. New tool surface: `job_list`, `job_output`, `job_kill` |
| D4 | NX-03, NX-04 | How production activation is authorized (today only an expiring, host-bound **development** record exists), and whether the public CLI talks to a running host over the existing authenticated IPC | Proposal to follow from the NX-03/NX-04 audit; not decided by me |

Real inference (NX-11 qualification, NX-13 live connector, NX-18 live qualification) needs separate approval each.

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

### NX-02 Repair crash recovery [P0] — DONE (offline)
- `d68d200a`: reproduced with a real SIGKILL, idempotent brief recovery, refusal of an attempt without a brief. `NexusNovaN03Crash` 7 groups.

### NX-05 Workspace snapshot compatibility [P0] — PARTIAL, D1
- Done (`6a0ef036`): the refusal keeps `WORKSPACE_INVALID` and carries `details.cause` (`SNAPSHOT_TOO_LARGE`, `SNAPSHOT_UNSAFE_SYMLINK`, …)
  and the file; unexpected errors are `SNAPSHOT_FAILED` without their text. `NexusNovaWorkspaceSnapshot` (2 groups).
- Existing: `snapshot.cjs` already implements git-aware capture (tracked + untracked-not-ignored, deletions, symlink protection, two-pass
  stability). Nova's call sites force directory mode (`git: false`); no recorded rationale.
- Open: D1. Then: the call sites, the ignored-change report, tests on the four frozen repositories (copies), Sentry import consistency.

### NX-06 Sandbox and toolchain compatibility [P0] — PARTIAL
- Done (`77d06559`, `6835d58c`): discovery of already-readable system toolchain directories onto `PATH`; explicit read-only toolchain roots
  and caches (refused for home, its ancestors, credential locations, protected roots); offline environment (go, npm, pip, cargo) so blocked
  lookups fail at once; build caches in the private temp directory. `NexusNovaToolchain`: real commands under the real Seatbelt profile
  (Go build and test, npm script, Python unittest; protected and home files unreadable; network blocked within seconds).
- Open: the composition that sets the roots (only the development composition creates the shell: NX-03); Python through the macOS
  `/usr/bin/python3` stub prints an xcrun cache warning (does not fail); TypeScript with a real `tsc` not tested (none installed here);
  Linux has no sandbox (fail closed, `bash` denied).

### NX-07 Strategy classifier path compatibility [P0] — DONE (offline)
- `76de1c05`: directories, `./` and the workspace root are normalized and noted; absolute, drive, `~`, `..`, inner `.`/empty segments,
  backslash and NUL stay refused; the routing view carries `reasonDetail` and `pathNotes`. A directory-path classification now reaches
  Stage B; Parallel stays the policy's decision (it never read the paths).
- Router mutation runner hardened (green baseline, restore on signals, inconclusive timeouts, dry run; stale M17 anchor repaired): 27/27.

### NX-08 Background job management [P1] — DECISION (D3)
- Existing: DSH has a job controller; Nova Simple denies `run_in_background` and kills promoted jobs on timeout, recording failure only when
  the kill is confirmed.

### NX-09 Stream timeout recovery [P1] — DECISION (D2)
- Existing: `streamIdleTimeoutMs` is a per-provider DSH setting (default 300 s); Nexus does not set it.

### NX-10 Orchestrator cache audit [P2] — OPEN

### NX-03 Production activation [P0] — OPEN, D4
- Existing: `nova-activation.cjs` accepts only an explicit, expiring, host-bound `development` record; the composition (Foundation, shell,
  Sentry connector, routing) lives in `config/nexus/dev/nova-dev-composition.cjs`.

### NX-04 Public Nexus Nova CLI [P0] — OPEN, D4
- Existing: `scripts/nexus-cli.cjs` (v1 subset over the authenticated IPC: host status, modes, status, result, wait, continue, …). It has
  **no Nova lifecycle commands** (submit through the lifecycle, feature status, events, cancel).

### NX-11 Independent reviewer qualification [P0] — OPEN
- Existing: P0 corrections and the FAILED qualification (G4) on `work/reviewer-context`; plan-item assessment (NX-01). Evidence preserved.

### NX-12 Budget and admission calibration [P0] — OPEN
### NX-13 Sentry connector qualification [P0] — OPEN (offline parts largely exist: P1/P2, R1–R5, connector suite)
### NX-14 Security audit [P0] — OPEN
### NX-15 Conversation continuity [P1] — OPEN
- Existing: `work/nova-conversation-continuity` `7bdfeeb0` (5 commits not in this branch), not activated.
### NX-16 Provider configuration UI [P1] — OPEN
- Existing: model registry and subscription sign-in are in this branch.
### NX-17 Final branch integration [P0] — OPEN
### NX-18 Full regression and release qualification [P0] — OPEN
### NX-19 Standalone packaging [P0] — OPEN

## For the benchmark evaluator (Gemini), not changed here
- The B1 driver calls `op: 'run'` only: no N03 verification, no reviewer, no lifecycle.
- The wire proxy flags `RESPONSE_MODEL_MISMATCH` against the wrong model.
- The frozen tutanota workspace lacks 741 tracked files.
- Toolchain parity: Nova's sandbox is offline by design; module caches must be staged for both harnesses or the comparison is unequal.

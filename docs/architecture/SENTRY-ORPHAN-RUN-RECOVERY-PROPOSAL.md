# Proposal: orphaned Sentry run recovery (for the Native VZ Sentry branch)

Status: **proposal with evidence, not an implementation.** Nothing here was applied to any Sentry tree. A prototype I drafted against the older Lima-era runtime was discarded unmerged and unbuilt. Target: `work/sentry-native-vz-p3c-qualification` (and its P4 successor), after the owners agree on the design.

## 1. Problem

A Sentry run whose owning runtime died stays non-terminal, and its project stays `locked_for_run`, until the **next runtime boot** after the dead owner's lease has gone stale. Nexus cannot start, cancel or conclude anything on such a project, and may not edit Sentry's database or force-unlock it.

## 2. Evidence (source, current Native VZ branch `e6b4a82`)

- `packages/persistence/src/runtime-lease.ts`: heartbeat every `DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000`; an owner is stale after `DEFAULT_RUNTIME_STALE_AFTER_MS = 20_000` (`isFresh`).
- `packages/run-engine/src/index.ts` `RunCoordinator.recover()`: terminalizes every non-terminal run whose owner is not fresh (agents → `interrupted` with `APP_INTERRUPTED`, report checkpoint restored, run takes the aggregate outcome, project lock released) — **but it is called only from `apps/runtime/src/runtime.ts` at host start** (`await host.recover()`); `Runtime.recover()` just delegates. No periodic or on-demand path exists. `runStatus`, `listRuns` and `startRun` never reap.
- Consequence A: owner killed and the runtime restarted **within 20 s** → `recover()` skips the run (owner still "fresh") and nothing re-checks later.
- Consequence B: owner killed, nobody restarts the runtime → the run is never terminalized.
- Unchanged between the audited Lima-era tree and `e6b4a82`: `runtime-lease.ts` is byte-identical; `recover()`'s freshness logic is unchanged.
- Observed behaviour (P1 live evidence, `docs/architecture/evidence/sentry-p1/lima-results.json`, checks L9a/L9b): after a fast restart the orphaned run stayed non-terminal and Nexus's verifier held; after the stale window the next boot terminalized it as interrupted and Nexus concluded `evidence-rejected`. (Lima-based evidence of a backend-independent code path; it must be re-run on Native VZ.)

## 3. Reproduction (backend-independent, host-side, real SQLite)

Use the existing pattern in `packages/run-engine/tests/closure.test.ts` (a `SentryDatabase`, a `SentryRepository`, a `RuntimeInstanceLease`, a `BlockingAdapter` run):

1. Owner runtime O (`lease` with an injected clock) starts a run that blocks.
2. A second runtime R opens the same data root and starts its own lease.
3. Stop O's heartbeat (no `release()`), advance the injected clock by > `staleAfterMs`.
4. Call `R.coordinator.getRunStatus(runId)` / `listRuns` / `startRun`: the run is still `agents_running` and the project is still locked.
5. Only a fresh `RunCoordinator(...).recover()` terminalizes it.

For the live variant: kill the runtime process (`kill -9`, no lease release) and read status through the CLI before and after a restart, within and after 20 s.

## 4. Minimal correction

Add `RunCoordinator.reapOrphanedRuns(): readonly QARunId[]`: the existing per-run terminalization of `recover()` (extract it into a private method used by both), restricted to runs that are:

- non-terminal;
- owned by **another** runtime (`run.runtimeInstanceId` set and `!== this lease.instanceId`);
- whose owner (and, if the project is locked for the run, the lock owner) is **not fresh** by `lease.isFresh`.

It never touches a run this runtime owns, a run with a fresh owner, or a legacy run without an owner record (boot `recover()` keeps judging those). It also closes pending cancel requests of runs it terminalized, as `recover()` does. It is idempotent. Call it, best-effort, from the runtime's `listRuns`, `runStatus` and `startRun` (the paths that observe or are blocked by the stuck state). No other behaviour changes; `recover()` at boot keeps working.

## 5. Hazards the design must answer before it is accepted (Native VZ specific)

1. **Pause / sleep false-staleness.** A paused VM, host sleep or a stalled vsock stops heartbeats while the owner is alive. A reaper that fires in that window would terminalize a live run, and the owner would later write to a terminal run. Required: either (a) reaping only when the platform confirms the owner runtime is gone (VM stopped / process exited — information the host platform has and the persistence layer does not), or (b) a configurable, longer threshold plus **fencing**: the owner re-checks its lease and its runs' status before every write and stops its run when it finds it terminalized or its lease superseded.
2. **Two live runtimes** against one data root (a CLI direct transport and Desktop): the freshness rule already distinguishes them; the new path must use the same rule and never reap by "I am not the owner" alone.
3. **Clock source.** `isFresh` compares wall-clock timestamps written by different processes; the guest/host clock relation must be monotonic enough (a resumed VM can jump). State the assumed bound.
4. **Report checkpoint restoration** must run inside the same transaction as the status change (as in `recover()`), so a reaped run never loses findings that were checkpointed.

## 6. Acceptance criteria

All verified with a real SQLite database; the live ones also against the Native VZ-backed runtime.

| # | Case | Required result |
|---|---|---|
| A1 | genuinely **live** owner (heartbeating), another runtime reads status/list/starts a run | run untouched; not reaped; start refused with the normal active-run error |
| A2 | **crashed** owner (no heartbeat, no release) past the stale window | next status/list/start terminalizes it (agents `interrupted`, outcome by aggregate, lock released); a following start is accepted |
| A3 | crashed owner **within** the stale window | not reaped; reaped on the first read after the window (this is what boot recovery cannot do) |
| A4 | released owner (`releasedAt` set) | reaped |
| A5 | the reading runtime's own run | never reaped, even if its own heartbeat is late |
| A6 | legacy run without an owner id | untouched by the new path |
| A7 | idempotence | a second call returns nothing and changes nothing |
| A8 | pending cancel request on a reaped run | request completed, run `interrupted`, never reported as cancelled |
| A9 | VM paused longer than the window, then resumed (owner alive) | owner is not corrupted: either the run was not reaped, or the owner observes it was fenced and stops without writing |
| A10 | checkpointed findings of a reaped run | preserved exactly as at boot recovery |
| A11 | regression | the existing `recover()` closure tests still pass unchanged |

## 7. Nexus-side requirements (no change to Nexus is needed for correctness)

- Nexus keeps treating a non-terminal run as **unfinished evidence**: it never concludes it, never starts on the locked project, holds (`HELD_FOR_OPERATOR` / `CANCEL_NOT_TERMINAL`) and reports. This is already implemented and tested (P1 L9a).
- After the correction, Nexus's existing path concludes a reaped run as `evidence-rejected` (non-clean, interrupted agents) — already the behaviour observed after a boot-time recovery.
- Until the correction is accepted **and** validated on Native VZ, the production gate stays NO-GO for this item. A validated alternative operational solution (for example a supervised restart protocol that waits the stale window) would also close it, but only with evidence.

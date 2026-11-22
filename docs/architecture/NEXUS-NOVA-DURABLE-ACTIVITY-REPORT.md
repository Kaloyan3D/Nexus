# Nexus Nova — durable agent activity in the execution dashboard

Branch `work/nova-ui-visibility` (local, nothing pushed), baseline `3a8e64a1`. Page: `/nexus/nova`. Evidence: `docs/architecture/evidence/nova-activity/`.
Fixtures: `tests/fixtures/dsh-session-tools-scenario.json` (a sanitized real DSH 0.2.2 record of the scripted tools scenario) and `tests/fixtures/dsh-session-provider-real.json` (a sanitized real record of a Nova Simple worker on the real OpenCode Go route).

## 1. What a user can now do

Open a task or feature at `/nexus/nova`, and under each Nexus execution stage see **what the worker actually did**, as recorded by DSH: every tool call with its outcome, the workspace-relative file it touched, file-change and read metadata, shell commands with their exit status and timeout, model responses with usage, turn boundaries. Reload, restart the host, or come back later: the same history comes back, because it is read from the durable session record, not from anything held in memory.

Nothing here decides anything. The Controller's hash-chained journal and feature ledger remain the only authority for lifecycle and acceptance; the activity is supplementary observational evidence and is labelled so on every row.

## 2. The real contracts (inspected, not assumed)

| Question | Finding | Source |
|---|---|---|
| Durable storage | One zstd-framed `session.v4.jsonl.zstd` per session under `sessions/<workspace-slug>/<sessionId>/`. The first line is the session header (`type: session`, `cwd`, id); every following line is an event with a contiguous `seq` from 0. | read from real records |
| Supported read API | `ctx.sessionPersistence`: `stat(id)` → `{header, eventCount, revision}`; `open(id,'read')` → handle with `header`; `handle.read(offset, length)` → `{eventState, events}` (a bounded slice; never a torn tail); `close()`. Read handles never take write ownership. | DSH `dsh-session-persistence` README + types |
| Is a file-level adapter needed? | **No.** The supported API gives bounded, offset-addressed reads; no session file is ever opened by path. | — |
| Session identity | `nova_<32 hex>`, deterministic: `sha256(taskId:attemptId)` (Simple, Complex) or `sha256(taskId:attemptId:nodeId:n)` (Parallel). | `nova-foundation.cjs`, `nova-complex.cjs`, `nova-parallel.cjs` |
| Task ↔ session link | The Nova journal records an `agent-session` effect intent per worker session (`params.sessionId`, plus `nodeId`/`nodeAttempt`/`workerRole`/`workspaceRoot` for Parallel); the task header records the workspace. | real journals |
| Persisted tool facts | `tool/call` (name, call id, JSON argument string), `tool/result` (`isError`, `meta`: `operation`+`path`+`diffs` for file writes, a read window for reads, `{cwd}` for commands; `error: {name, code}` for failures), `job/registered` + `job/settled` (the process DSH observed: `status`, `detail: "exit code: N"` / `"signal: NAME"`), `assistant/message` (source route, usage), `model/selection`, `step/*`, `turn/*`, `workspace/changes` (a marker only). | real records |
| Survives a restart | All of the above (it is the durable record). Verified: after a host restart the same 58 activity events with identical ids were returned (§7). | real run |
| Live only | The `session/event` stream and the changed-file summary DSH keeps in memory. Neither is needed: DSH routes live events into the persistence handle, and reads on the same backend see them (rows arrived while the task was running; §7). The view therefore polls the durable record and does not add a second, in-memory source. | DSH README; observed |
| Simple / Complex / Parallel | Simple: one session, task workspace. Complex: one worker session executing a recorded plan (the record does not say which subtask a call served: shown as such). Parallel: one session per worker node, each in its own isolated directory that is **removed after the publish**. | production drivers |

Three facts found by running against the real record, each of which changed the design:

1. **Provider call ids contain `|`** (`call_<hex>|fc_<hex>`); my first validator rejected them and tool results lost their names. The id is accepted as recorded.
2. **A non-zero exit is not an error flag.** DSH returns `isError: false` for `exit 3`; the code is only in DSH's job record and in a marker line in the output text.
3. **The output text cannot be trusted for the exit status.** In the first real provider run the worker printed `[exit code: 1]` itself (`node add.test.js; echo "[exit code: $?]"`) while the command's real exit status was 0. The first version parsed that marker and showed a failed command. The projection now reads the exit status **only from DSH's job record** and never from output text.

## 3. What is projected, and what never is

Per event: stable id `session:<sessionId>#<seq>`, source, seq, time, `trust: dsh-session-record`, turn/step, the tool name and class, call id, workspace-relative path (or an explicit `outside-workspace`, with the path withheld), file operation (`create`/`update`), per-file character and line counts, read window (offset, line count, total lines), error flag and DSH's failure name/code, shell exit code / signal / duration / "ended by the host after its timeout" (from the job record), command **length and digest only**, output size, model route and usage, turn end reason, gaps.

Never: raw arguments (only their *names*), command text (the DSH job `label` is the command and is dropped), file contents, diffs, stdout/stderr, environment variables, assistant text, hidden model reasoning, user prompts. Muse's own bookkeeping tool (`muse_*`) is recorded but shown only as a technical row, its arguments never. Pinned by a canary test (§6) and by the fixtures, which contain the real reasoning blocks and tool output.

A file read or change appears only when a recorded `tool/call` or `tool/result` says so. Nothing is inferred from assistant text.

## 4. Provenance and isolation

| Source | Trust class shown | Integrity |
|---|---|---|
| Nova task journal | `controller-journal-hash-chained` | hash-chained, replayed through the store's own checks |
| Feature ledger | `controller-ledger-hash-chained` | same |
| Lifecycle log | `controller-lifecycle-log-hash-chained` | same |
| DSH session record | `dsh-session-record` | written by DSH, **not** hash-chained, not tamper-evident |
| Session origin record | `host-recorded-not-hash-chained` | written once by the host composition |

Every Controller event now carries its `trust`; every activity event carries `trust: dsh-session-record`; every session carries the integrity sentence. The page says, above the activity, that it is supplementary to the Controller records, which stay authoritative.

Ownership (nothing is read unless provably the task's own):

1. session ids come **only from the task's verified journal**; `novaTimeline` takes `taskId`/`featureId` and cannot be told a session id (unknown fields and malformed cursors are refused);
2. the id must **re-derive** from the journal's task, attempt (and node) identities; a forged or foreign id is `unverified-link`; one id claimed by two tasks is `ambiguous-ownership`; neither is read;
3. the DSH header's `cwd` must resolve (symlinks resolved) to the workspace the journal recorded **for that session**: the task workspace, or for an isolated Parallel worker only its own directory (another worker's directory or the task workspace is refused). A directory that no longer exists (integrated workers are deleted) is compared lexically, so finished Parallel workers stay readable;
4. the host's workspace registry must still authorize the **task** workspace;
5. the caller's principal must match the task's recorded principal.

Reads use only `open(id,'read')`; handles are always closed; nothing is written, flushed or settled (a test compares every file under `nexus/` before and after a read: names, sizes, mtimes). Displayed paths are workspace-relative and sanitized (control and bidi characters removed); a path outside the workspace, a traversal, or a symlink pointing out is withheld. Damaged evidence degrades explicitly: `not-recorded`, `unreadable` (without echoing DSH's message), `degraded` (malformed rows counted, not shown), `unavailable`, explicit **gap rows** for missing seqs, duplicates and out-of-order rows dropped and counted, never reordered into the story.

## 5. Scripted versus real: a durable execution-origin classification

A DSH record names the route a session was configured with. For a scripted development session it names a real route (`opencode-go/muse-spark-1.3-contributor`) and artificial token counts (5/5). The party that knows the truth is the host composition that created the session, so it writes `<data>/nexus/nova/session-origins/<sessionId>.json` **before the first turn**: `origin: scripted-test-double` (usage `synthetic`) or `origin: provider` (usage `measured`). The record is created exclusively (never overwritten), refuses relabelling (a scripted session can never become a provider one), is mode 0600, and a symlinked, malformed, foreign-keyed or inconsistent record is reported as `invalid`, not trusted.

The genuine transport identity is **preserved** (the record still names the route; the view shows it beside the classification). A session with no origin record, including every session recorded before this change, is **`unclassified`**: neither scripted nor real, usage `not established`. Nothing previously recorded is relabelled.

The label appears in: the task header ("Execution: Scripted test double / Provider execution / mixed"), every worker stream, every model-selection and model-response row (with the usage line: **SYNTHETIC — not provider usage, not billable** vs measured vs not established), the "Usage by execution origin" table in the final summary, the Controller's own worker-finished usage (which Nova must report as `provider` because it cannot know better: annotated from the session's origin), and the exported evidence (`Export evidence (JSON)`: Controller events with their trust, activity with trust and origin per event, controller shell records, completeness flag).

The development composition's scripted classifier/reviewer transport now reports its usage as `estimate` instead of `provider`, so even the hash-chained journal no longer claims provider-measured usage for a test double.

## 6. Live synchronization, replay, pagination

- **Cursor per session** (`activityAfter: {"session:<id>": seq}`): each event is delivered once, in record order; the client de-duplicates by id and keeps per-session seq order (across sessions only the clock orders whole sessions' rows).
- **Bounded**: `activityLimit` (default 300, max 1000) per response; the page keeps paging (60 ms) while `activityTruncated`, then returns to its normal poll. The reader reads from the cursor only: an idle poll does `stat` and **opens nothing**; growth is read from the cursor; each record is read once. A 3,002-record session is delivered across bounded pages with 3,002 records read in total.
- **Cold replay** after a reload or restart starts from seq 0 with identical ids (verified on the real host).
- **Redraw only on change**; open panels, filters and scroll position are restored across redraws (verified live while a task was running: rows grew 0 → 2 → 8, an opened event panel stayed open, scroll position unchanged).
- **Long sessions** show the latest 200 rows per worker with "Show earlier…" (+200), so thousands of rows are never drawn at once.
- **Latency** (measured on the real host, scripted tools run, polling every 100 ms, 51 events): from the DSH record's own timestamp to first availability through the durable read API, **median 72 ms, p90 191 ms, max 225 ms**. The durable path is therefore effectively live; the page itself polls every 1.5 s, so a user sees an event within about 1.5 s of it being recorded. No second, in-memory tap was added for that reason.

## 7. Verification

**Unit/integration, `tests/NexusNovaUi.Activity.Tests.cjs` (13 groups, stable over repeated runs)** — real-record projection; failure/timeout/exit metadata; a real provider record (pipe ids, bookkeeping tools, the printed-marker case); canary secrecy; path traversal/symlink; ownership derivation, forgery and double claims; reader isolation (cross-task, wrong workspace, unauthorized, unavailable); corrupt/missing/incomplete/duplicate rows; **real Parallel journals** from the production driver (3 workers, directories removed, another worker's or the task directory refused); 3,002-record pagination; origin store (never relabelled, tamper, symlink); Task API (opt-in, bounded, resumable, restart-equivalent, writes nothing, Controller events/stages/summary identical with and without activity); the page (failures distinct, one stream per worker, origin everywhere, technical rows collapsed, escaping, merge idempotent, draw-time join of Controller shell records, windowing, runtime wiring). `NexusNovaActivation` gained group 8 (provider mode).

**Real DSH host, scripted `tools` scenario** (`start.sh --nova tools`, port 3092): a failed read (missing file), a refused read outside the workspace, `exit 3`, a command that outlived its timeout (killed by the host: `signal SIGTERM`, "ended by the host after its timeout"), a stale edit, a write, a read, a successful edit. Drawn in the real DSH client with failures in red, `exit 3` and `signal SIGTERM` chips, "Scripted test double" on the header and the stream. 375 px: no horizontal overflow. Evidence: `scripted-tools-activity.json`.

**Real provider, owner-authorized, real DSH host** (`start.sh --nova-provider`, port 3093; OpenCode Go `muse-spark-1.3-contributor`; worker and independent reviewer real; strategy classifier and QA runtime test doubles; stated on the page):

| Run | Task | Outcome | Worker tool calls | Model responses | Input / output / cache-read tokens (measured) |
|---|---|---|---|---|---|
| 1 | fix `add`, run the project test | **Accepted, clean** | 12 incl. 5 bookkeeping; bash ×3 (DSH job record: exit 0 each; one printed its own `[exit code: 1]` line), read ×3, edit ×1 | 11 | 19,903 / 1,030 / 79,225 |
| 2 | fix `add`, create `mul.js` + `mul.test.js`, run both | **Accepted, clean** | 10 incl. 3 bookkeeping; glob, read ×2, edit, write ×2 (create), bash | 10 | 18,985 / 1,228 / 69,753 |

Both rendered in the real DSH client as "Execution: Provider execution", usage "Measured (provider)". After a host restart the same 58 activity events (identical ids) and the same Controller events came back for run 2. Reviewer calls and the classifier are Controller-side (not session activity). Evidence: `real-provider-run1-activity.json`, `real-provider-run2-activity.json`, `restart-replay-check.txt`. Cumulative real inference this milestone: 2 tasks (≈ 39 k input, 2.3 k output tokens at the worker, plus the reviewers' small calls; Go subscription, no extra usage).

**Controller acceptance unaffected**: in every run the Controller reached its own decision from its own records (including a scripted run where the activity showed successful writes while the Controller refused with `NO_WORKSPACE_CHANGE` because the file already had the content: the view never overrode it).

**Regression** (final tree): the 64 `.cjs` Nexus suites run individually with real exit codes: **63 exit 0**, 1 exit 1 (`NexusModeDefaultRoute`, §9, baseline). The 16 `.mjs` RealHost/host-enforcement suites, which need an installed root with planes (`tests/live/prepare-nexus-qual-root.sh`, no credential, isolated HOME): **16/16 exit 0**. Adjacent suites that touch the changed modules (13 outside the Nexus naming): 11 exit 0, 2 exit 1 (`ContextCompilerShadowHostV2`, `ContextCompilerActiveOpencodeHostV2`: `ccv2-durable-mutation-disabled`, a CCv2 gating unrelated to this work) — **both fail identically at the baseline `3a8e64a1`** (checked in a throwaway worktree). No suite was weakened or skipped; the remaining ~120 node suites unrelated to Nexus (and the PowerShell/Windows suites) were not run.

## 8. Sentry visibility boundary (unchanged by design)

The page still shows only what Sentry genuinely exposes through the CLI contract Nexus uses: run-level state transitions, the configured agents and their final statuses, findings, retests, final QA outcome. No per-agent tool, file or test activity is shown or inferred. **What a future per-agent view would need from Sentry** (not implemented): a run event stream or paged event log keyed by `runId` with a monotonically increasing `seq`, a stable event id, and an `agentRunId` on every event; typed events for agent start / tool invocation / tool completion (name, outcome, workspace-relative path, exit status, duration — never content) / agent completion / failure / scan phase boundaries; a stated integrity class (hash chain or signature) so the Controller can label it; per-event token usage with its basis (measured vs estimated); a completeness marker (`final: true`) and resumption by `afterSeq`; and the same no-content rule enforced on Sentry's side. Until then the honest ceiling remains run-level.

## 9. `NexusModeDefaultRoute` — investigated separately

**Still baseline-reproducible**: it fails identically at `3a8e64a1` (this milestone's parent, checked in a throwaway worktree) and at `002c78d3`; this milestone changes neither the test nor `Install-NexusPresets.ps1`.

**Root cause (found and verified)**: the test builds a disposable root by copying `config`, `scripts`, `ui` and runs `Install-NexusPresets.ps1`. That installer re-prepares the dependency-closure manifests **only when `<root>/.git` exists** ("the source checkout is the only closure-manifest authority; installed trees consume manifests that setup staged"). The disposable root has no `.git` and no staged manifests, so it is treated as an installed tree and `closure copy` fails with `ENOENT … config/.engineering-preset-closure.json` ("Dependency closure copy failed for aih-engineering"). Verified two ways: preparing the manifests in that root makes the same install succeed; and a scratch patch that makes the disposable root a one-commit git repo (the method `tests/live/prepare-nexus-qual-root.sh` already uses) makes **all 4 of the suite's assertions pass**. The failure is a test-environment defect, not a product defect.

**Proposed fix (not applied, per the instruction to investigate separately)**: three lines in the test before the install: `git init -q`, `git add config scripts ui`, `git commit -q -m x` in the disposable root. No assertion is weakened.

## 10. Honest limits

- The activated development host wires **Simple only**. Complex and Parallel were verified against journals written by their production drivers, a real Parallel harness run, and fixtures (§7), **not** with real-provider Parallel/Complex worker sessions on the activated host. An existing live harness (`tests/live/NexusNovaParallel.Live.mjs`, `NexusNovaComplex.Live.mjs`) can produce such sessions; I did not run them.
- Provider mode runs the **strategy classifier and the QA runtime as test doubles** (stated on the page); the real Nexus ↔ Sentry ↔ Nexus lifecycle on a real Sentry was not exercised here (that is the Lima lane).
- The view is the DSH record: it is not tamper-evident (labelled). The exit status is DSH's job record, also not a Controller record. The Controller's own hash-chained shell record (outcome, error flag, timeout, ended-by-Controller) is shown beside it, joined by call id, and has no exit code.
- A bash command whose job record is absent shows no exit status ("not recorded"), never a guess.
- Write/edit diffs are summarised as counts; the per-turn changed-file summary DSH keeps in memory is not available (only a marker is persisted).
- No origin record exists for sessions recorded before this change: they stay `unclassified` (the two earlier dev-host runs show this).
- The index page and the timeline still replay the journals on every poll (documented earlier); only the activity is incremental.
- Windows harness, Tauri desktop client: not touched. Production remains NO-GO; no push, no merge.

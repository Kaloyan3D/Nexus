# Nexus Nova — what agent activity the backend really exposes (audit)

Audit only: no telemetry feature was built in this milestone. Branch `work/nova-ui-visibility`, local. Evidence: `docs/architecture/evidence/nova-host-activation/` (`worker-session-event-census.json`: every event type and one sanitized sample of each from 5 real DSH worker sessions recorded by the isolated activated host; `controller-log-nova-events.jsonl`), the DSH 0.2.2 packages in the pinned app, and this repository's sources.

> **Status update:** the read-only session-record projection recommended below is now implemented — see `NEXUS-NOVA-DURABLE-ACTIVITY-REPORT.md`. Two statements in this audit were refined by running against real records: the shell exit status is taken **only** from DSH's `job/settled` record (a command can print a marker-looking line itself; the output text is never parsed), and provider-composed call ids contain `|`. Items marked *src.* (`bash`, `read`, `edit` shapes) were then observed in real records (scripted tools scenario and a real provider run).

## Bottom line

**The platform exposes far more than the Controller surfaces.** Every worker turn is a real DSH session whose durable record (`sessions/<workspace-slug>/<sessionId>/session.v4.jsonl.zstd`) and live in-process stream (`session/event`) contain tool calls, tool results with the file and operation touched, model selection, token usage, step/turn boundaries and a changes marker. The Nova journal already links each task to its `sessionId`. What is missing is a **read-only projection** of those session records into the Nova timeline — not new instrumentation. Sentry is different: through the CLI contract Nexus uses, it exposes coarse run-level status and a final result export, not a per-agent activity stream.

This corrects limit 3 of the lifecycle report ("no tool/file stream exists"): true of the Controller's session *ports* (`createSession, prepare, prompt, awaitTurnEnd, cancelTurn, inspectSession, progressDigest`), false of the platform.

## Findings per requested item

Legend: **P** = platform exposes it · **J** = already in a Nova durable record (journal/ledger/lifecycle log) · **UI** = shown by the dashboard today · *obs.* = observed in a real record in the evidence set; *src.* = established from DSH/Nexus source only (not observed in this evidence — scripted workers only called `write`).

| # | Item | P | J | UI | Source and shape |
|---|---|---|---|---|---|
| 1 | **Tool invocation** | yes, *obs.* | partly: shell commands and model requests only | no (shell by digest/length; no other tools) | DSH event `tool/call` `{turn, step, callId, name, arguments}`; live: `session/event` and Cordis hooks `tools/pre-execute`, `tools/execute`; model side `assistant/message.content[type=tool-call]`. Nova journal: `shell-command` effects (command digest + length, outcome) and N02 model-request permits. |
| 2 | **Tool completion / failure** | yes, *obs.* | no (except shell outcome) | no | `tool/result` `{toolCallId, message.isError, meta.operation, meta.path, meta.diffs[]}`; hooks `tools/post-execute`, `tools/result`; failures also `agent/error`, `agent/request-error` (Nova Simple already consumes `agent/request-error` to stop on request failure). |
| 3 | **File reads and modifications** | modifications yes, *obs.*; reads *src.* | no (repair task `changed paths` only; the first task has digests only) | repair paths only | modification: `tool/result.meta{operation:"update", path, diffs}` for the file tools; read: `tool/call{name:"read", arguments.file_path}` (*src.*, seen in the live campaign harness scripts). `workspace/changes` in the durable record is only a marker `{turn}`; the per-turn changed-file summary is kept by DSH's `TurnRecorder` (memory/temp), not in the record. |
| 4 | **Shell commands and outcomes** | yes, *src.* | yes (digest, length, outcome, termination) | digest/length | `tool/call{name:"bash", arguments.command}`; `tool/result` carries `exitCode`, `timedOut`, `signal`, `stdout`, `truncated` per the DSH bash packages. Nova deliberately records the command **text-free** (digest + length): that policy must stay. |
| 5 | **Worker and subtask transitions** | yes | yes | yes | Nova journal: attempt, worker started/succeeded, candidate, per-node states for Complex/Parallel (projection-tested with real-record-shaped data only). DSH: `agent/created`, `agent/status`, `agent/disposed`, `subagent/*` (Nova does not use DSH subagents). |
| 6 | **QA agent start/completion** | n/a | yes, coarse | yes | Sentry has no per-agent event stream in the CLI Nexus uses. Run-level: `run status` poll (status, counts, tokens) recorded as run-status transitions in the ledger; per-agent identity and status only in the final canonical `run result` export (`agentRuns[]`), which is what the dashboard shows ("QA agent stack_opencode_main completed"). Start of an agent inside a run is **not** observable before the export. |
| 7 | **Sentry scan lifecycle** | n/a | yes | yes | run planned → revision imported → run started → status transitions → result accepted/refused → concluded (ledger records, hash-chained). Granularity = the poll interval; no sub-run progress. |
| 8 | **Test execution results** | yes (Nova side) | yes (N03 checks) | yes | N03 checks (`candidate-integrity`, `unit`, `independent-review`) are journal records with verdicts. Tests an agent runs itself appear only as `bash` tool results (item 4). Sentry's own test runs are **not** exposed: only findings. |
| 9 | **Findings publication** | n/a | yes | yes | Sentry export `findings[]` and `project findings` → ledger finding records (severity, confidence, evidence ids, state machine); triage and gate derive from them. |
| 10 | **Repair and retest transitions** | n/a | yes | yes | ledger repair/retest records, repair task journals, retest verdicts bound to the original finding and revision. |

## What a truthful per-tool/file view requires (recommendation, not built)

1. **A read-only reader** over the DSH session record, reached the way the Controller already reaches sessions: `ctx.get('sessionPersistence').open(id,'read')` + `handle.read(0)` (used today by `readDurable`, `lastReply` and session health), keyed by the `sessionId` that the Nova journal already stores per task attempt. A new Task API operation (`tasks:read`) would return a bounded, cursor-paged projection merged into `novaTimeline` as *technical* events with their own source (`session:<id>`).
2. **Metadata only, never content.** Project: tool name, call id, turn/step, operation, **workspace-relative** path (validated to lie inside the task workspace), `isError`, exit code / timed-out / truncated flags, byte counts and digests, usage. Never `arguments` of `write`/`edit` (full file text), never diffs, never bash command text or stdout (Nova's existing command-digest policy).
3. **Honest integrity class.** DSH session records are not hash-chained like the journal and ledger: they are written by DSH and are not tamper-evident. The view must label this source ("reported by the DSH session record") and must not give it the same assurance as the Controller's chained records. A damaged or unreadable record must degrade to "unavailable", never to a partial story.
4. **Live view.** `session/event` is in-process only (trusted host code); the browser can only poll, as for the other sources. A host-side tap could append a bounded in-memory ring per task for sub-second updates, but the durable record remains the authority; nothing derived from it may be shown as a Controller decision.
5. **Flush timing.** A live session's last events are visible in the record only after `sessions.flush`; the reader must tolerate a record that lags the live agent and say so.
6. **Scripted-mode caveat.** In the development activation the record names a real route (`opencode-go/muse-spark-…`) and token counts 5/5 although the model was scripted. Any activity view must show the activation notice, and usage from a scripted session must not be presented as provider usage.
7. **Sentry.** Unless the CLI gains an event surface, the honest ceiling is run-level transitions plus the final export. Do not infer per-agent progress or test execution from findings.

## Not established

- The `bash`, `read`, `edit` result shapes were read from DSH source and earlier campaign harnesses, not observed in this evidence set (the scripted worker only calls `write`). A reader must be written against real recorded sessions of those tools before it ships.
- Whether DSH keeps its session records for the retention the Controller would need (the Controller's history is its own journal; the session record is DSH's).
- Parallel/Complex worker sessions were not run on the activated host (Simple only).

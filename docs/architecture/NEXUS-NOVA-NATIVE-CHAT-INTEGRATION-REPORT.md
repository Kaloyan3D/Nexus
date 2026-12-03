# Nexus Nova — Native Chat Integration (Option C, minimal implementation)

Branch `work/nova-native-chat` (from `3af8eced`, the approved audit). Local commits only: nothing pushed, merged or enabled for production. Pinned DSH `0.2.2-rc.1`. Nova stays a **development activation**.

## 1. Result

In the original Nexus UI the owner selects **Nexus Nova** in the existing mode selector, types in the original composer, and the conversation stays open. In that conversation appear, in order: the user's message (native), the strategy and its recorded rationale, each Nexus execution with a button into the worker's **own native session**, each Sentry run with its findings, each repair handoff, each retest/revalidation, the operator gate and the Controller's final decision. No `/nexus/nova` redirect, no custom message, reasoning, tool-call, Trajectory or streaming renderer, no new orchestration or persistence system.

| Definition-of-done item | State |
|---|---|
| Select Nova in the original UI, send a normal message, stay in the conversation | **Shown** (fixtures and real) |
| Existing native agent experience for workers | **Shown** live on real runs: streaming text, Think blocks, reads/edits/bash, to-dos, Trajectory |
| Sentry verification in the same conversation | **Shown** (real Lima Sentry) |
| Repairs and later verification followable | **Shown** (real: two repair iterations, retest, revalidation) |
| Final Controller decision in the conversation | **Shown** on real run 3 (accepted). Real run 2 ends at an **operator gate that is waiting for the owner** (§6) |

## 2. S1–S3 on the pinned runtime

Disposable host and plugin (`docs/architecture/evidence/nova-native-chat/spikes/`, spike sources saved as `.txt`). All three **PASS**, after two corrections that the spikes forced.

| | Result | What was learned |
|---|---|---|
| **S1** custom records in a conversation | PASS: `appendPluginRecord` (static import of `@deepseek-ai/dsh-session` works from a Nexus plugin and is the same module instance); records render live, update in place, survive page reload and host restart | A record appended **during** a turn is folded into that turn's collapsed "Completed" section. Nexus therefore never appends while the conversation has an open turn. |
| **S2** claim a composer submission | PASS: original message rendered natively; **0** `llm/stream` / `agent/request` / `request/header`; no assistant message | `agent/pre-step` rejection leaves the claimed message unlogged, so the claim logs it itself. A log whose first surface record is a user message is invalid in DSH format v4: Nexus session-health **held** the conversation on its next turn. The claim therefore first writes a minimal Nova **system head**, inside a normal step. |
| **S3** native worker sessions, unauthorized input prevented | PASS: `uiWorkspace.openSession` shows the real worker with native tool calls, errors, exit codes and diffs; composer blocked through the supported `conversation.blocks` API; a prompt injected straight through `sessionController.prompt` was rejected by the host hook with no model call | The composer block is an affordance only; the host guard is what enforces. A rejected injection leaves an empty "blocked" turn in the worker log; the foreign text is neither logged nor executed. |

## 3. Implementation (what changed)

| File | Change |
|---|---|
| `config/nexus/nova-conversation.cjs` (new) | The adapter: durable binding `<data>/nexus/nova/conversations/<session>.json`; claim; worker-input guard; mirror. No lifecycle authority. |
| `config/nexus/nova-chat-projection.cjs` (new) | Pure projection of `novaTimeline` / `novaLifecycleStatus` / `novaGate` into bounded nodes. |
| `ui/nexus-nova-chat/` (new plugin) | Host: two DSH hooks plus one admission-gated route (`/nexus/nova-chat/conversation`). Client: one `ConversationNodeDefinition`, one keyed `conversation.chat.node` renderer, worker composer blocks, the gate form. |
| `ui/nexus-mode-selector/lib/client.js` | Nova binds the blank conversation instead of navigating to the dashboard. |
| `config/nexus/controller.cjs` | Three small seams: `createConversationAdapter`, `isNovaConversation`, `authorizeWorkerPrompt` / `isWorkerPromptAuthorized`. |
| `config/nexus/dev/nova-dev-composition.cjs` | The driver port declares each worker prompt before sending it (one line). |
| `config/AihController.cjs` | The engineering preset passes a Nova conversation through before binding a task. Found in the browser: it was opening a `TASK-0001` ledger for the conversation (no model call, but a workspace write). |
| composition, installer, test harness | Register the plugin and the suite. |

The Controller, Strategy Router, execution drivers, repair, revalidation, Sentry integration, ledgers and virtualization are unchanged. `/nexus/nova` stays as a diagnostic page.

### How one submission flows
1. The mode selector binds a **blank** conversation (a used one is refused; once Nova ran there the binding cannot be removed).
2. `agent/pre-step`: the binding record is written **first**, then system head + the exact user message are logged and the step is rejected. The default chain is never entered, including for non-user wake-ups, with Nova disabled, or with a damaged binding.
3. `novaLifecycleStart` runs with a key derived from (conversation, submission id). Replays, restarts and even a rolled-back binding resolve to the same lifecycle.
4. Once per second, only while the conversation is loaded and has no open turn, the Controller's records are projected and a node is appended **only when its content changed**. After a restart the mirror is rebuilt from the log, so nothing is duplicated.

Nodes carry ids, statuses, clipped titles and rationale. Worker messages, reasoning, tool output and file content are never copied. Worker links come from the Controller's own hash-chained `worker-started` records.

## 4. Deterministic browser evidence (scripted worker, fake Sentry, real DSH client)

`docs/architecture/evidence/nova-native-chat/fixtures/`: Nova selected without navigation (01); live repair (02); retest, final QA, accepted (03, 09); preserved message with the finding's current state (04); native repair session with a locked composer (05); ordinary Engineering session unchanged, default agent runs and fails on the host's placeholder key as before (06); operator gate and its form, **not submitted** (07, 08). `conversation-log-after-two-submissions-and-restart.txt`: after two submissions and a restart, 18 nodes / 43 records, no duplicate or out-of-order revision, 0 request headers, 0 assistant messages, one system head. The pending gate survived a restart.

## 5. Real OpenCode Go + Lima runs through the original composer

`docs/architecture/evidence/nova-native-chat/real/`. Real router (its deterministic rule chose Simple each time, so no classifier call was made), real DSH workers (`muse-spark-1.3-contributor`), real reviewer, real Sentry runtime `c054f1a` in `nexus-a1-linux`, one QA agent (`opencode`).

| Run | Feature | Outcome |
|---|---|---|
| 1 | `ft_fecac558eaf3fa35c60d1f10` | **Refused by the Controller, correctly, because of my test fixture**: the real-mode `unit` check requires `test/smoke.test.js` to print `smoke ok` and my base did not. No Sentry run. The conversation shows `unit fail` and `TASK_VERIFICATION_FAILED` (screenshot 03). |
| 2 | `ft_477f303f59a8d03268044af3` (`splitWeighted`) | Simple → N03 pass → real Sentry: 2 findings → repair 1 **rejected by the real independent reviewer** → repair 2 verified → Sentry run of the new candidate (2 new findings) → retest `no_longer_reproduces` → revalidation of the second original finding `still_reproduces` → **operator gate `cycle-limit`** (05–11, 14). 11 nodes / 39 records, 0 request headers, 0 assistant messages. |
| 3 | `ft_bdb4593992316c4485999186` (`isEven`, narrower task, second workspace) | Simple → N03 pass → Sentry 0 findings → final Full QA 0 findings → **Controller accepted, clean** (12, 13, 15, 16). 5 nodes / 18 records, unchanged after reload. |

**Restart recovery with a paid run in flight** (run 2): the host was restarted while Sentry run `…EMNKD05K` was running. The same 8 nodes came back, the lifecycle logged `driver_resumed host-start`, and the only Sentry calls after the restart are `runStatus` on that same run: **no second `runStart`** (`restart-mid-run-cli-calls.txt`).

Provider usage from durable records, all three runs (`provider-usage.json`): Nova model requests (workers and reviewer) 73 calls, 140,023 input / 26,660 output tokens; Sentry 6 agent runs, 407,514 input / 36,381 output / 1,499,082 cached (Sentry's visible figures are a lower bound). Billing is not observable from the host.

**Complex and Parallel** were **not** run live through the native UI in this milestone. They are covered by projecting two real recorded runs (`tests/fixtures/native-chat/`, derived read-only from their journals): every recorded worker session is linked (6 Parallel workers named by subtask with plan dependencies; 3 Complex sessions), two repair iterations, the evidence-only revalidation carried by the final QA, the recorded OS-dialog gate decision and acceptance.

**Environment note:** the earlier Sentry build under the scratch area had been partly removed by the system's temporary-file cleanup. I stopped my own old broker (its guest state is kept), rebuilt `c054f1a` offline from the local Sentry repository (read-only use) and started a new broker.

## 6. Operator gate left for the owner (not decided by me)

- Feature `ft_477f303f59a8d03268044af3`, gate `gate_58182c1964fb7b9242bfc27c15a0d4bd`, escalation `cycle-limit`, expires **2026-11-27 11:34:58 UTC**.
- The decision is made in the conversation: *Review and decide*, then the host's macOS confirmation dialog. The form calls only the existing `novaGate` / `novaDecide` operations and pre-selects nothing. I opened it and submitted nothing.
- It needs the host on port 3098 and the broker still running. The broker's build lives in the scratch area, so a reboot or cleanup removes it.

## 7. Regression

- New suite `NexusNovaNativeChat` (11 groups) runs the real Controller, lifecycle, Sentry verifier/ledger and fake `sentry` CLI against a minimal DSH log, plus the client definition and the two real recorded runs.
- Targeted mutants on the safety guards: **14/14 caught** (`mutants.txt`). The first pass had one escape (the submission-derived lifecycle key); a rolled-back-binding case now covers it.
- `.cjs` Nexus suites: **72/72 exit 0** (`node-suite-lane.txt`). The lane started before the last projection edit and added test group; the native-chat suite and the mutants were re-run on the final tree.
- Real-host suites: see §7.1.
- Existing test updated: the dashboard source contract that asserted the old redirect. The PowerShell harness lists gained the new plugin and suite but **were not run** (macOS lane runs the node suites).

### 7.1 Real-host suites
**16/16 exit 0** (`realhost-suite-lane.txt`), run from a fresh qualification root prepared from this branch (`tests/live/prepare-nexus-qual-root.sh`; no credential, isolated HOME and TMPDIR). They cover host enforcement, owner/peer guard, managed tasks, the Nova boundary, sandbox and shell, Simple, Complex, Parallel and router hosts, session cold restore, durability restart and task verification, continuation and gates. After the focused suites were re-run on the final tree: native chat 11/11, dashboard 11/11, timeline 9/9, real-ledger replay 2/2.

## 8. Remaining limitations

1. **Chat only.** Nova nodes do not appear in the conversation's Trajectory (it shows the system head and the message). Worker Trajectories are fully native.
2. A running worker session keeps DSH's **stop** button. It interrupts that worker; the Controller treats it as the worker's outcome. Only new input is blocked.
3. The claimed turn shows DSH's own "Completed in Ns" line, and the header keeps the conversation's agent-preset label. The preset is deliberately not changed.
4. Records are appended only while DSH has the conversation loaded. The lifecycle runs regardless; opening the conversation catches up.
5. One open lifecycle per conversation; a second request is refused with a visible reason. Requests are text only.
6. Sentry reports run-level progress and final results only; nothing finer is shown.
7. A node can lag the Controller by about a second (polling; there is no push in the Task API).
8. Worker sessions still write the engineering preset's `.ai-harness` ledgers into the workspace (existing behaviour, unchanged).
9. If a Nexus **managed** task is active in the same workspace, the existing workspace-exclusivity guard can reject the step before the Nova claim sees it, and that submission is not logged.
10. A forked worker session is an ordinary new session, not a Nova worker.
11. The gate form has not been submitted from the browser against a real gate. Its payload is checked in the suite, and the decision path itself is the unchanged one.
12. Worker-prompt authorizations are held in memory. If DSH replayed a prompt a driver had queued before a crash, it would be refused (fail closed). The restart exercised here happened while no worker turn was running.
13. Production stays disabled: development activation, development Sentry build, no Native VZ, no per-agent Sentry telemetry.

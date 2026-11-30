# Nova conversation continuity: product issue and proposed minimal solution

2026-11-30. Branch `work/nova-conversation-continuity`, from 5f01f09d. **Implemented (§8) after the owner approved the semantics; not activated, pushed or merged.** This is
a Nova product issue. It is **not** about DSH compaction, which only manages context inside one worker session.

## 1. The issue

In a Nexus Nova conversation, every new user message starts a new, independent task that sees **nothing** of the earlier messages. A
constraint or decision the user states in message 1 ("never touch `vendor/`", "money is integer cents") reaches the task of message 2 only
if the user repeats it, or if the workspace happens to show it. DSH renders all earlier messages in that same chat, so the user sees one
conversation, while each task sees only its own message.

| Fact | Where |
|---|---|
| A new submission starts a new lifecycle with only `{ idempotencyKey, workspace, prompt }`. Nothing about the earlier submissions, their outcomes or the conversation is passed | `config/nexus/nova-conversation.cjs:227` (`startRun` → `novaLifecycleStart`) |
| The lifecycle's durable intake holds only identity, workspace and that prompt (at most 4,000 characters) | `config/nexus/nova-lifecycle.cjs:12, 32, 274` |
| A new submission is accepted once the previous lifecycle has finished (`accepted`, `rejected`, `failed`, `refused-start`); while one is open it is refused | `nova-conversation.cjs:30, 162-170` |
| Worker sessions accept only the Controller's own prompts, so nothing typed later can reach a running worker | `nova-conversation.cjs` `guardWorker` |
| Engineering managed tasks have `continueTask` (another turn in the same task). It is explicitly refused for Nova | `config/nexus/task-api.cjs:593` (`nova-continueTask-not-available`) |
| The native-chat integration report lists its limitations (one open lifecycle per conversation, text only, polling). **It does not say that later requests do not see earlier ones** | `NEXUS-NOVA-NATIVE-CHAT-INTEGRATION-REPORT.md` §8 |

## 2. Intended semantics, as far as the code and records show

Nothing states the intended semantics. The design evidence points one way:
- Nova was built **Controller-first**. A lifecycle is a unit of authority, budget, admission, review and settlement, with an immutable
  intake. Keeping each task independent is consistent with that.
- Native chat was added later, as a view and an entry point over that lifecycle (the adapter "adds NO orchestration and holds NO
  lifecycle authority"). Continuity was not designed in, but it was not argued against either.

So the current behaviour is **"each message is an independent task in the same workspace."** It is coherent from the Controller's side.
It is not what the chat presents, and it is undocumented. This is the issue: a mismatch between semantics and presentation, and lost user
constraints.

**What should be decided (owner):** whether a Nova conversation means a sequence of tasks that carry the user's own earlier instructions
forward (proposed below), or independent tasks that happen to share a chat. In the second case the fix is presentation only: say so in the
chat, before the second message.

## 3. What must not happen

- **No unrestricted history.** Worker transcripts, tool output, file contents and model text from earlier tasks must not flow into later
  tasks. They are large, untrusted (an injection path) and unreviewed, and they would make admission and budget unpredictable.
- **No model-written memory.** Our own experiments rejected model-written distillation three times: text notes, voluntary structured
  memory and Controller-required structured memory (`work/continuum-discovery`). A model summary of the conversation could also drop or
  distort a constraint without anyone noticing.
- **Not via persona or system text.** On the competition model, the worker follows instructions in the Controller's task prompt (70% for
  just-in-time requests) and ignored persona instructions (0%) (Round II). Anything carried must be part of the task prompt.
- **Nothing silent.** The user must see what was carried into a task, and must be able to start without it.
- **Controller authority and integrity preserved.** It is decided and recorded by the Controller, in the intake (so a restart or resume
  uses exactly the same text). It is counted by admission and budget, and shown to the independent reviewer.

## 4. Proposed minimal solution: a Controller-built "conversation brief"

When a submission starts a new lifecycle in a conversation that already ran Nova, the adapter builds a **brief** from two sources only:
1. **The user's own earlier submissions in this conversation, verbatim** (the text the user typed, already in the conversation's binding
   and log). This is exactly where user constraints and decisions live.
2. **The Controller's own records of their outcomes**: phase (accepted, rejected, failed, refused), the feature id, and the files the
   accepted candidate changed (from the ledger). No worker text.

Mechanics:
- `novaLifecycleStart` gains an optional `brief` field. The adapter fills it; the Task API validates it (only for a conversation the
  principal owns, bounded size). The lifecycle stores it in `intake.json` with its digest, so the idempotency key and a resume reproduce it
  exactly.
- The worker's first prompt carries it in a delimited section, after the current request:
  `Earlier requests in this conversation (verbatim, oldest first). Follow what still applies; where the current request differs, the
  current request wins.` The reviewer prompt carries the same section, so a review can check that earlier constraints still hold.
- **Bound:** the most recent requests first, up to a fixed character budget (for example 6,000). Anything left out is named ("2 earlier
  requests omitted: <digests>"), never dropped silently.
- **Visible:** the chat shows a node "Carried into this task: N earlier requests (C characters)". A per-message "start fresh" option sends
  no brief.

**Why this is minimal:** it adds one optional intake field, one prompt section and one chat node. There is no new store, no model call,
no change to admission, review or settlement semantics, and no change to DSH or its compaction. The only new input to a task is text the
same user already typed into the same conversation, plus records the Controller already holds.

**What it does not solve:** a decision that the *worker* made in an earlier task and recorded nowhere but its transcript. It reaches a
later task only through the workspace (an ADR, the code) or the user's own words. That boundary is deliberate (§3). If the evidence shows
it matters, the next step is a Controller-captured decision record, not transcript replay.

## 5. Alternatives considered

| Option | Verdict |
|---|---|
| Do nothing; document that each message is independent | Coherent but surprising. The minimum if the owner chooses independent tasks (§2) |
| Pass the full earlier conversation, worker transcripts included | Rejected: unrestricted history, injection, unbounded cost (§3) |
| A model-written summary of the conversation | Rejected: unreliable in our experiments; can silently drop or distort constraints |
| Explicit "standing rules" the user marks (for example a conversation rules panel) | Precise and deterministic, but needs a UI and a change in user habit. A possible later addition to the brief |
| Nova `continueTask` (another turn in the same worker session) | Larger. It reopens a finished lifecycle's authority, budget and review, and still fails once the worker session is compacted |

## 6. How it would be measured (before any implementation decision)

**Track M** of the long-horizon benchmark (design §3.2) runs four sequential submissions in one Nova conversation. Constraints and
decisions are stated only in turn 1, and hidden checks cover each of them. Running it on today's code measures the loss; running it again
with the brief measures the fix. That is about 5–10M tokens per run, and it needs approval.

## 7. Decisions requested

1. The intended semantics (§2): a sequence of tasks that carry the user's instructions forward, or independent tasks.
2. If the first: approve implementing the brief (§4) on its own branch, with tests, and measuring it with Track M.

## 8. Implementation (owner-approved semantics, 2026-11-30)

**Semantics (owner):** a Nova conversation is a sequence of independent, Controller-governed tasks that preserve applicable user instructions
and decisions across submissions.

| Requirement | How |
|---|---|
| On by default, within one conversation and its authorized workspace | `createNovaConversations({ continuity })`: enabled unless a host sets `enabled: false`. Only earlier submissions of the same conversation binding **and** the same workspace are carried |
| Each submission stays an independent lifecycle | Unchanged: own idempotency key, intake, admission, budget, execution, verification and settlement. The brief is extra input to that lifecycle, nothing more |
| Earlier user messages verbatim, bounded | `nova-conversation-brief.cjs`: the user's own text (kept in the binding, or read back from the conversation log for older bindings). The most recent messages that fit (default 6,000 characters, 12 messages; hard limits 24,000 and 50) are carried **whole and contiguous** |
| Authoritative outcome records | For each earlier submission, the Controller's own `novaLifecycleStatus` (or the start refusal). **Only `accepted` is "completed"**; rejected, failed, held and unfinished tasks are labelled NOT completed, and refused ones not started |
| No transcripts, model summaries or tool results | The only sources are user text and Controller records. Nothing is generated |
| Historical objectives are not new assignments | Every role receives `CURRENT REQUEST (this is your assignment)` first, then a delimited section: earlier messages are reference, not tasks; constraints still apply unless the current request changes them; the current request wins, and a later message wins over an earlier one. **Routing reads only the current request** (tested) |
| Failed work never shown as completed | Outcome labels (above); tested with a failed prior task |
| Immutable intake, restart reproducibility, idempotency | The brief is decided once, at claim time, and frozen into the claimed run before anything starts. It then goes into `intake.json` with its digest. A replay with a different brief is `IDEMPOTENCY_CONFLICT`; a claimed run started after a restart uses the frozen brief (tested). A brief is accepted only well-formed, bounded, for the same workspace and with a matching digest; the IPC boundary does not accept one at all |
| Admission accounting | Each worker request of a task with a brief reserves the composed text's size (2 bytes per token + 64) on top of the fixed per-request bound (`nova-simple`). The reviewer's input, and therefore its admitted reservation, includes the brief. The scripted engineer path admits the composed text |
| The same context for every role | Simple workers; Complex and Parallel planners, workers and assessments (the objective stays the current request; the context section is added beside it); the independent reviewer (the request plus the context, only when a brief exists); Sentry **repair workers** (the brief plus the feature's own request as context; the repair brief stays the assignment) |
| Show exactly what was carried; explicit omissions | A `context` node before each run's nodes lists every carried message (full text, its outcome) and every omission (number, reason). A worker or reviewer is told `INCOMPLETE: … could not be carried` when anything was omitted |
| Start Fresh | The "Start fresh for the next request" button on the context card (`POST /nexus/nova-chat/conversation { sessionId, startFresh: true }`, same admission as the mode switch), or a message starting with `/fresh`. Everything before it is excluded, and the brief and card say so |
| Without a brief, nothing changes | No brief: the worker text, the review input and the repair task are byte-identical to before (tested) |

**Tests:** `tests/NexusNovaConversationContinuity.Tests.cjs`, 13 groups. Unit level, the brief. End to end on the real Controller,
lifecycle, Foundation, router, verifier and Sentry repair (UI fixtures):
- what the 2nd and 3rd task's intake, Foundation request, worker, reviewer and repair worker receive, and the worker admission reserve;
- a failed prior task, conversation isolation, `/fresh` and Start Fresh, a restart, idempotency and forged or foreign briefs;
- oversized history;
- continuity switched off;
- Complex and Parallel (planner, workers, assessment);
- the client card.

**Not done:** real-model behaviour. Whether a worker actually honours carried constraints, decisions and supersessions is what Track M
measures (`tests/live/long-horizon/m1-task.cjs`, `run-m-task.mjs`, `m1-plan.json` on `work/long-horizon-bench`). It is prepared offline and
needs a separate approval.

## 9. Real-model qualification (Track M, 2026-11-30)

A = no brief; B = brief. Same models, task, seed, messages and budgets (`work/long-horizon-bench`: `NEXUS-TRACK-M-RUN1.md`):
- The brief carried exactly this conversation's earlier messages, completely.
- The superseding correction was applied.
- No earlier objective was re-done or treated as an assignment.
- Overhead was about 250–400 tokens per request.
- Constraint and decision preservation were equal (M1 does not stress them).
- Nova acceptance was 0/3 (A) vs 2/4 (B). That came through the **reviewer**, which now sees the request and context and no longer rejects
  turns for work later turns were meant to do.

A worker-memory benefit needs a constraint-stressing task before any claim.

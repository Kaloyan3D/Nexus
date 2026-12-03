# Nexus Nova — Native DSH UI Integration Architecture Audit

Status: **ANALYSIS ONLY.** No frontend or backend was implemented, no Controller / Router / Sentry / DSH code was modified, no model was called, no ledger was touched, no operator decision was taken, nothing was pushed or merged. This document is the only file created for this milestone.

Baseline: branch `work/nova-ui-visibility`, commit `f38b72a1` (HEAD verified before writing).
Audited artifact set: pinned DSH `@deepseek-ai/dsh` **0.2.2-rc.1** installed at `~/Nexus-DSH-0.2.2-Test/root/app/node_modules/@deepseek-ai/` (abbreviated `$DSH` below) and the repository at the baseline commit.

Evidence legend used throughout. Every claim in this document carries one of these tags, so that *demonstrated* and *assumed* are never confused:

| Tag | Meaning |
|---|---|
| **[T]** | Declared in a shipped TypeScript contract (`.d.ts`) of the pinned DSH — the type exists, its semantics are documented in the declaration. |
| **[S]** | Read in shipped runtime code (`lib/client.js` / `lib/index.js`) — the implementation was inspected. |
| **[P]** | A shipped, in-composition or shipped-but-not-installed DSH package already uses the mechanism the way we would — a *precedent*. |
| **[R]** | Verified in this repository (Nexus code at `f38b72a1`). |
| **[A]** | **Assumption / unverified.** Nothing inspected proves it. Every [A] that the recommendation depends on is repeated in §14 as a verification spike or blocker. |

DSH ships compiled bundles plus `lib/types/**/*.d.ts`; there is **no TypeScript source** in the install. The `.d.ts` files are therefore the authoritative contract and line numbers into `lib/client.js` are valid only for 0.2.2-rc.1.

---

## 1. Executive summary

**The question.** Can Nexus Nova's Controller-owned lifecycle (Simple / Complex / Parallel strategies, router, durable Task API, `novaTimeline`, Sentry findings/retests, evidence-only revalidation, operator gates, final acceptance) be presented *inside* the existing DSH Chat UI — keeping native Chat, visible reasoning, tool calls and results, Trajectory, streaming, session history and the composer — instead of the standalone `/nexus/nova` dashboard?

**The answer, from source.** Yes in principle, but only through one path, and that path has three load-bearing unknowns that must be proven by spikes before any design is committed.

1. **The pinned DSH does expose a real, typed, supported extension model for exactly this.** [T] Chat and Trajectory are *projections of one session's append-only event log*. New domain state is rendered by registering a `ConversationNodeDefinition` (`kind`, `target`, `match`, `start`, `update`, `buildViewNode`) via `ctx.uiConversation.events.register(...)`, drawn by a keyed `conversation.chat.node` slot component. The closest shipped precedent, `dsh-client-ui-workflow-run`, renders a multi-child lifecycle (phases/members) as a single chat node whose rows *open the child sessions natively* (`openSession`). [P][S] The closest precedent for rendering a **foreign session natively** is `dsh-client-ui-subagent`, which mounts a fixed Chat view of another session in the right sidebar (`sidebarRightTabs`, resource provider, `SessionReference`). [P][S]
2. **There is no extension point that lets a client plugin invent session events or read a second session's events into the current conversation's log.** [T] Chat nodes are derived only from events *in the displayed session's log*. A Nova lifecycle node therefore needs lifecycle events *in the user's conversation session* — written by the Controller (host side) as ignorable plugin records — **and** a client definition that matches them. Unknown ignorable events are retained but not rendered by any surface without a definition. [S]
3. **The current backend gives the frontend no conversation↔feature identity.** [R] `novaLifecycleStart` takes no conversation-session id; the Controller binds *worker* sessions (`nova_…`), not the user's chat session. A durable `conversationSessionId ↔ featureId` mapping and a no-second-execution entry path (a claimed Chat message must start a Nova lifecycle **and** must not also run the default agent) do not exist and are the largest design decision.

**Recommended architecture (§11): Option C — hybrid.** The Controller (already the sole authority) mirrors a *small, redacted, versioned* set of lifecycle events into the user's conversation session as `ignorable` plugin records. A new client plugin registers `ConversationNodeDefinition`s and keyed chat-node renderers for those events (stage rail, strategy, Sentry cycle, finding card, operator gate, final result). Worker agent sessions stay **real DSH sessions** and are opened through the **existing** native Chat/Trajectory navigation (`openSession` / sidebar session tab) — they are never re-rendered by custom code. The existing Task API remains the read model and the *only* write path; the UI only reads, and operator actions keep the existing operator-presence dialog. Option A (a turn-tail card + sidebar tab fed by the polling `novaTimeline` API, no events in the log) is the **pre-approved fallback** if spike S1 shows the mirror is not deliverable. Option B (patching compiled DSH bundles) is **not recommended**.

**Verdict (§15): CONDITIONAL GO** — for Phase 0 (verification spikes, no product code) only. Not a GO for implementation; the spikes decide between C and A. The standalone dashboard stays the supported operator surface until Phase 3 acceptance.

**Relative complexity (§13).** C ≈ 2× A, mostly because it adds a host-side event mirror with durability and replay concerns; B is cheaper to write and the most expensive to own.

---

## 2. Exact pinned DSH version and frontend architecture

### 2.1 Version and composition
- Package: `@deepseek-ai/dsh` **0.2.2-rc.1**, installed under `~/Nexus-DSH-0.2.2-Test/root/app/node_modules/@deepseek-ai/`. [R]
- UI composition is declared by `$DSH/dsh-web-app/cordis.patch.yml`: enables `ui-chat` (priority 331), `ui-workflow-run` (371), `ui-subagent` (385), `ui-trajectory` (464) among others. [R] `ui-action-cards` is **not** in the base composition. [R]
- Nexus client plugins are declared in `config/home.cordis.patch.yml`: `@nexus/ui-brand`, `@nexus/controller`, `@nexus/mode-selector` (alongside host-side entries `nexus-routing-integrity` and `nexus-opencode-session-header`). The repo also carries `ui/nexus-ui`, which holds the `/nexus/*` page assets and the slot-registration pattern; it is **not** listed in the home patch and how it is composed was not re-audited here ([A-low]). [R]
- Nexus client plugins are **hand-written, dependency-free bundles** (`ui/nexus-controller/lib/client.js`, `ui/nexus-mode-selector/lib/client.js`, `ui/nexus-ui/lib/client.js`) that register through `ctx` and load via `window.__ModuleLoader__`; they are copied into the DSH tree by `scripts/Install-NexusUi.ps1` with `ui/nexus-ui/patch-copy.json`. [R] Nexus has **no TypeScript build** of its own for client code.

### 2.2 Frontend architecture in one paragraph
Cordis plugin graph on the client. Each UI plugin contributes through typed service facets on `ctx`: `ctx.slots` (inject/register), `ctx.uiConversation` (events/views/groups/userText/interactions registries), `ctx.sidebarRightTabs`, `ctx.resources`, `ctx.uiWorkspace`. [T] A conversation is **event-sourced**: the session controller delivers `SessionEventLike` records; `UiConversation` folds them through registered `ConversationNodeDefinition`s into `ConversationViewNode`s per **view target**; *Chat* and *Trajectory* are two `ConversationViewDefinition`s (`views.register`) over the **same** nodes/event stream. [T][S] (`dsh-client-ui-chat/lib/client.js:11538` registers the Chat view; `dsh-client-ui-trajectory/lib/client.js:3532` registers Trajectory.)

### 2.3 Nova frontend today (baseline)
- The `@nexus/mode-selector` composer control offers a Nova option that **navigates away** to `/nexus/nova#/` (`ui/nexus-mode-selector/lib/client.js:300,333`). [R] It does not start a Nova task inside Chat.
- `/nexus/nova` is a standalone page served by `@nexus/ui`, talking to the Task API at `/nexus/tasks/v1/<op>` (`config/nexus/controller.cjs:85,1063-1069`). Polling only; no push. [R]
- `@nexus/controller` client (`ui/nexus-controller/lib/client.js:3669 apply`; slot registrations `3777-3820`) already injects Nexus UI into DSH slots — so Nexus **already** uses `ctx.slots` in the pinned build. [R] This is demonstrated, not assumed.

---

## 3. Source-backed extension API inventory

The prompt's named candidates are checked individually. "Exists" means the symbol is in a shipped contract.

| Candidate named in the audit prompt | Exists? | Evidence |
|---|---|---|
| `ConversationNodeDefinition` | **Yes** | `$DSH/dsh-client-ui-conversation/lib/types/client/contract/conversation.d.ts:180` — fields `kind`, optional `target`, `match`, `start`, `update`, optional `publication`, plus the per-location builders. [T] |
| `conversation.chat.node` slot | **Yes** | `$DSH/dsh-client-ui-chat/lib/types/client/contract/slots.d.ts:243,372` — a *keyed* slot: one component per node `kind`. [T] |
| `uiConversation.events.register` | **Yes** | `.../conversation/event-registry.d.ts:19` (`register(definition): () => void`) and `:25` (`registerFallback`). [T] |
| Client UI plugins / render slots | **Yes** | `ctx.slots.inject/register`; slot catalogue `.../contract/slots.d.ts` (see below). [T] |
| Session-event subscriptions | **Yes (read)** | Definitions *are* the subscription; the session controller's `MutableSessionEventSource` / `SessionEventLike` (`dsh-api-session-controller/lib/types/client/contract/events.d.ts`). [T] |
| A way for a client plugin to *append* session events | **No** | No client-side append facade exists. Server-side `appendPluginRecord(session, type, data)` (`$DSH/dsh-session/lib/types/index.d.ts:121`) and `pluginRecordOf` (`:130`) exist for host plugins. [T] |
| Server→client projection | **Yes** | `ctx.sessionProjections.register({ key, stateSchema, init, apply, wire, stateVersion })` (`dsh-session-projection/lib/types/index.d.ts`) with client hook `useProjection`. [T] |
| Client→host action channel | **Yes (precedent)** | typert host/remote contributions, used by `dsh-action-cards`. [P] |

### 3.1 Slots relevant to Nova (names verified)
`conversation.chat.node` (keyed), `conversation.chat.turnTail` (list, `slots.d.ts:436`), `conversation.chat.flow`, `conversation.view` (list; **Chat and Trajectory are entries**, `conversation.d.ts … slots.d.ts:289`), `conversation.content` (`:427`, variant `embedded`), `conversation.session.header.actions` / `.lineage` (`:254`/`:248`), `conversation.input.*`, `shell.overlay`, `sidebar.right.pane.tab`, `sidebar.chat.conversation`. [T]

### 3.2 Merge-extensible type maps
`ChatNodeDataMap`, `SessionEventMap`, `SessionProjectionMap`, `PluginRecordMap` are *declaration-merging* maps, so a plugin can add typed node kinds / records without editing DSH. [T] (`dsh-client-ui-chat/lib/types/client/contract/chat-nodes.d.ts`; `dsh-session/lib/types/types.d.ts:261` SessionEventMap, plugin-record types ~507-540.) Nexus' hand-written bundles can't merge TS types, but runtime registration does not depend on them. [A-low]

### 3.3 What is *not* extensible (hard limits)
- **Trajectory's contribution union is closed.** `TrajectoryContribution` is a finite union (`dsh-client-ui-trajectory/lib/types/client/trajectory-contract.d.ts`); slot `conversation.trajectory.images` is the only plugin hook found. Trajectory has **no `registerFallback`**. [T][S] A definition with `target: 'trajectory'` is possible because Trajectory is just another `ConversationViewDefinition` target (`client.js:3532`, message definition ~3120–3160 producing `{kind:'node'}`), but how Trajectory *renders an unknown node kind* is **unverified [A]** (spike S5).
- **Session event types are a closed known set; unknown events must be marked `ignorable: true`** (`dsh-session/lib/types/types.d.ts:515`). Ignorable events are *retained* (checkpoints, replay) but are *not rendered*: Chat's fallback definition only handles append-surface events (`dsh-client-ui-chat/lib/client.js:11804 unknownFallbackDefinition`, `:11570 isAppendSurfaceEvent`) and the session controller skips ignorable events when no definition matches (`dsh-api-session-controller/lib/client.js:279`). [S] So an ignorable Nova event is **invisible until a definition matches it**.
- **Upstream restricts who calls `appendPluginRecord` in-repo** (CI policy noted in the contract docs). That is a *DSH repo* CI rule, not a runtime guard; whether a Nexus host plugin may call it in the pinned install is **unverified [A]** (spike S1).

---

## 4. Native reasoning / tool / Trajectory rendering contracts

How the original Chat gets reasoning, tool calls, tool results and streaming — and therefore what we must **not** replace:

1. **One session, one log.** Assistant reasoning, text, tool-call and tool-result items are events in the *worker's own session*. Chat nodes for them come from the standard definitions in `dsh-client-ui-chat/lib/client.js` (`conversation-nodes/*`); Trajectory builds its own nodes from the *same* events (`dsh-client-ui-trajectory/lib/client.js`). [S]
2. **Streaming** is process-local `AssistantStreamFrame`s (`dsh-agent/lib/types/runtime-types.d.ts`, `type:'start'|'chunk'|'end'`, monotone `revision`), delivered per attached Agent lifecycle, then folded into the durable embedded stream. [T] It is bound to *that agent's session*; it is not forwardable into another session.
3. **Chat view vs Trajectory view** are siblings under `conversation.view`; each owns its node placement (`ChatConversationViewNode{anchorSeq, location, visibility, groupTree}`). [T]
4. **Tool presentation** is a host service (`dsh-agent-tool-presentation`) the standard definitions call. [T]

**Consequence (hard rule):** the only way to keep native reasoning/tool/streaming fidelity for a Nova worker is to render **that worker's own session through DSH's own Chat/Trajectory views** — never to translate worker events into custom Nova cards. The audit therefore treats "inline reasoning" as a **navigation/embedding problem**, not a rendering problem. Everything Nova adds is *lifecycle chrome around* native sessions.

### 4.1 The native precedents (what is demonstrated)
| Need | Precedent | Evidence |
|---|---|---|
| Lifecycle node with child rows that open child sessions | `dsh-client-ui-workflow-run` | `lib/client.js:718` (definition), `:776` (register), `:789` (keyed chat node), `MemberRow … openSession({…})` at `:214-258`, `WorkflowRunPanel` at `:316`. [P][S] |
| Native render of **another session** beside the current one | `dsh-client-ui-subagent` | `FixedChatConversationView :787`, `ConversationSlotPanel :791`, `SidebarChatTab :805`, `registerSidebarChat :822`, `sidebarRightTabs.register :824`, resource provider `:760`, `ctx.inject(["resources","sidebarRightTabs"]) :1244`. [P][S] |
| Foreign session lifetime | `SessionReference` (ref-counted `sessions` retain) + `SessionProvider` seat | `dsh-client-ui-session`/`dsh-client-ui-conversation` contracts. [T] |
| Programmatic navigation | `uiWorkspace.openSession(target)`; `scope.sessions.subagentAddress` | workflow-run + subagent bundles. [P][S] |
| Plugin records + projection + turn-tail card | `dsh-action-cards` / `dsh-client-ui-action-cards` | `dsh-action-cards/lib/types/{types,projection}.d.ts`. [P] — **not installed** in the base composition. |

---

## 5. Multi-session identity and ownership model

### 5.1 The identities that exist today [R]
| Identity | Form | Authoritative owner | Where it lives |
|---|---|---|---|
| User conversation session (Chat) | DSH session id | DSH session store | DSH; **not known to Nova** |
| Feature | `ft_…` | Controller / Sentry ledger | `config/nexus/execution-records.cjs` ledger |
| Task | `nv_<32hex>` | Controller Task API | task store + journal |
| Attempt | `na_<32hex>` | Controller | journal |
| Strategy | simple / complex / parallel | Router + Controller | journal |
| Worker session | `nova_<32hex>` | DSH (created through the `createSession` seam of the dev composition, `config/nexus/dev/nova-dev-composition.cjs:138`) | DSH session store; managed-session admission/binding state in `config/nexus/binding-store.cjs` / `managed-tasks.cjs` |
| Sentry run / revision / candidate / retest | ids in ledger records | Sentry ledger (`ft_…`) | ledger |
| Repair iteration | cycle ordinal | Controller (`repair_cycle_started`) | ledger |
| Operator gate | gate id + decision records | owner via operator-presence dialog | journal/ledger |

### 5.2 The gap
`novaLifecycleStart` (`config/nexus/task-api.cjs:936`) takes `{idempotencyKey, workspace, prompt}`. It does not take, and the journal does not record, **which DSH conversation session issued it.** [R] Worker sessions are bound to tasks (managed-session admission, `managed-tasks.cjs`), not the user's chat. So today there is no durable answer to *"which Chat conversation does feature `ft_x` belong to?"* — the dashboard works because it lists features globally.

### 5.3 Required mapping (design)
A **Controller-owned, append-only binding record** — written in the Nova journal, never in the DSH session — of:

```
ConversationBinding {
  conversationSessionId   // DSH chat session (user-visible)
  claimedMessageRef       // seq / clientMessageId of the user message that started it
  featureId, taskId       // ft_…, nv_…
  idempotencyKey          // derived: H(conversationSessionId, claimedMessageRef)
  createdAt, schema: 'nexus.nova.conversation-binding/1'
}
```
Cardinality: one conversation → many features over time (each user request is a new feature); one feature → exactly one conversation (immutable binding). Worker sessions, Sentry runs, candidates, repair iterations and gates are all *derived* from `featureId` and are never stored per-conversation. The UI always asks the Controller "what does conversation C own?" and never infers it from DOM or from session names.

### 5.4 Duplicate-submission prevention (three layers)
1. **Idempotency at the Task API:** `novaLifecycleStart` already dedupes by `idempotencyKey` [R]; the key becomes `H(conversationSessionId, claimedMessageRef)` so the same Chat message can never start two features, including after reload/resume/replay.
2. **No double execution of the claimed message:** the existing `agent/pre-step` seam (`config/nexus/controller.cjs:984`; `PreStepDecision = reject | enter`, `dsh-agent/lib/types/runtime-types.d.ts:117`) lets the Controller *reject* a step so the default agent never runs a model call for a Nova-claimed message. [R][T] Managed-task intake already uses this pattern with reserved request ids and delivery evidence (`managed-tasks.cjs admitStep :665`). **Caveat:** a rejected step means the claimed user message is *not appended to the log* (comment at `managed-tasks.cjs:685`); see §6 and blocker B2.
3. **Single-flight in the UI:** the composer submission is claimed (CommandClaim / MessageSubmission contract, `conversation/contract/composer-submission.d.ts`); UI actions (operator decisions) disable on in-flight and re-read state from the API — they never retry blindly (the operator-presence dialog already enforces one decision per gate).

---

## 6. Inline Sentry integration options

The target sequence (10 steps, repeated per repair cycle):

1. user asks in Chat → 2. Controller routes (strategy) → 3. native worker session(s) build the candidate → 4. deterministic verification (unit + security pack) → 5. Sentry baseline/QA scan → 6. findings triaged → 7. repair handoff to a worker (new native session) → 8. retest (revision-aware / evidence-only) → 9. loop 6–8 within cycle/scan budget → 10. final QA, acceptance or operator gate.

The question is *where each step is visible and which owner writes it*. Four candidate shapes:

### Shape 1 — Lifecycle events mirrored into the conversation session (events + definitions)
Controller appends redacted `nexus-nova/*` plugin records to the **user's conversation session**; a client plugin matches them with `ConversationNodeDefinition`s and keyed chat nodes. Pros: node placement, history, reload, Trajectory/Chat parity and session-history durability come for free from the event log; works for resumed sessions. Cons: requires a host write path into the DSH session log (S1) and a replay/idempotence story for the mirror.

### Shape 2 — Polling cards (turn-tail / sidebar tab) from the Task API
A client plugin injects a `conversation.chat.turnTail` card and a `sidebar.right.pane.tab` that poll `novaTimeline` for the *bound* feature. Pros: **zero** changes to DSH session logs; reuses the already-qualified Task API and its cursors. Cons: not part of conversation history (disappears from "scroll back"), no Trajectory presence without extra work, polling latency, requires the conversation↔feature binding (§5).

### Shape 3 — Projection-driven (`sessionProjections`)
A server-side projection folds the *conversation session's* events into Nova state and `wire`s it to `useProjection`. Pros: first-class, versioned, checkpointed. Cons: the projection only sees events **in that session**; Nova's authority lives in the Nova ledger, not the chat log, so it is only useful *after* Shape 1 mirrors events — it is an optimization of Shape 1, not an alternative.

### Shape 4 — Patch compiled DSH
Edit bundles to special-case Nova. Not an extension; see Option B.

### 6.1 Where each of the 10 steps goes (recommended = Shape 1 + native sessions)
| Step | Visible as | Owner of truth | Native? |
|---|---|---|---|
| 1 user ask | the user's own Chat message | DSH log (**needs B2 resolved**) | native |
| 2 routing | `nexus-nova/strategy` node (strategy + reason) | Controller journal | custom chrome |
| 3 worker build | **link row opening the worker session** (Simple: 1; Complex: planner/worker/reviewer; Parallel: N) | worker session log | **fully native Chat/Trajectory** |
| 4 verification | `nexus-nova/verification` node (checks + verdict, security pack version) | journal | custom chrome |
| 5 Sentry scan | `nexus-nova/sentry-run` node (run id, scans used/budget) | Sentry ledger | custom chrome |
| 6 findings | `nexus-nova/finding` cards (severity, status, evidence ref) | ledger | custom chrome |
| 7 repair handoff | `nexus-nova/repair-cycle` node → link row to the **repair worker's native session** | ledger + worker session | custom chrome + **native** |
| 8 retest | `nexus-nova/retest` node (revision-aware / evidence-only, labelled as such) | ledger | custom chrome |
| 9 repeat | additional `repair-cycle` nodes, same identity scheme, never collapsed | ledger | custom chrome |
| 10 final | `nexus-nova/result` node: accepted / escalated / waiting-operator; gate action | ledger + operator decision | custom chrome |

---

## 7. Chat / Trajectory presentation design

### 7.1 Principle
**Add, never replace.** The conversation keeps the standard Chat view, composer, and Trajectory. Nova contributes *nodes inside the existing flow* and *links into existing sessions*.

### 7.2 Chat
- A single **Nova run card** (keyed chat node, kind `nexus-nova/run`) anchored at the user's claimed message, containing the stage rail (route → build → verify → scan → repair → final) driven by the same stage names `novaTimeline` already emits (`config/nexus/nova-timeline.cjs`).
- **Child-session rows** reuse the workflow-run pattern: each worker/repair session is a row with live status; click → `uiWorkspace.openSession(...)` into the normal Chat/Trajectory of that session. No custom reasoning rendering.
- Optional **sidebar tab** (subagent precedent) to pin a worker's native Chat view beside the conversation without leaving it.
- Finding / gate / result nodes are small cards; the operator action button calls the existing Task API operator operation, which still triggers the macOS operator-presence dialog (the UI never records a decision).

### 7.3 Trajectory
- Trajectory remains the standard per-session Trajectory of each *worker* session (opened natively). A conversation-level Nova view is **optional** and has two candidate forms: (a) a `ConversationNodeDefinition` with `target:'trajectory'` (S5 must prove Trajectory renders an unknown node kind), or (b) one additional `conversation.view` entry ("Nova") alongside Chat and Trajectory (the view list is an open slot, [T]). Form (b) is the safer fallback because it does not depend on Trajectory's closed union.
- Trajectory is **never** modified.

### 7.4 UX for the eight scenarios
| Scenario | Presentation |
|---|---|
| **Simple** | Run card (strategy: Simple) + one worker row; the worker's reasoning/tool calls live in its native session. Card shows verify verdict, scans, result. |
| **Complex** | Stage rail shows planner → worker → reviewer; three child rows; reviewer verdict card. The operator gate appears **inline in the card** when waiting. |
| **Parallel** | Strategy row lists N parallel workers with per-worker status; selection/merge result as a node. All workers open natively; no multiplexed stream. |
| **Sentry handoff** | A `sentry-run` node with run id, scan N of budget, state (running/complete), and link to the evidence (`novaTimeline` event refs). |
| **Repair handoff** | `repair-cycle` node: cycle k of max, the findings in scope, and a row for the *repair worker's native session*; the worker is a normal agent session (no special rendering). |
| **Repeated repair** | Each cycle is its own node, never overwritten (stable identity: `featureId + cycle`); header shows scans used/remaining and why a cycle was refused (scan-budget numbers per the existing escalation text). |
| **Operator action** | A gate card with the exact decision options the Controller offers; clicking calls the existing operation and the owner approves the OS dialog. UI shows "awaiting operator-presence approval" and never a decision it did not read back. |
| **Final result** | A `result` node: accepted (Controller authority) / escalated (reason code) / waiting-operator, with the evidence-only revalidation chain labelled as such (carried by the accepted final-QA attempt, per the existing contract), and a link to the report/evidence. |

Reasoning/progress visibility requirement: *the user must see reasoning and tool calls without leaving the conversation.* Two ways, in preference order: (1) the sidebar tab embedding the worker's native Chat (subagent precedent [P][S]); (2) a row that opens the worker in the main pane. **Inline embedding of a full native Chat inside a chat node is unproven [A]** (S3) and is deliberately not required.

---

## 8. Missing API contracts

Classification vocabulary: **RO** read-only adapter · **MB** minimal backend API · **DM** durable identity mapping · **EP** new event projection · **UN** unsupported / not buildable on the pinned DSH.

| # | Gap | Class | Notes |
|---|---|---|---|
| G1 | `conversationSessionId ↔ featureId` binding | **DM** | New Controller-owned record (§5.3); required by every option. Must be written in the Nova journal; never in `config/nexus/task-api.cjs` text containing the forbidden word, and never by the UI. |
| G2 | `novaLifecycleStart` accepts a conversation reference | **MB** | Add optional `conversationRef` (+ derived idempotency); additive, backward compatible; dashboard path unchanged. |
| G3 | "What does conversation C own?" query | **MB**/**RO** | New read operation `novaConversation({conversationSessionId})` returning bound features + cursors. Pure read. |
| G4 | Timeline for a bound feature | **RO** | `novaTimeline` already provides events/stages/summary/activity/activitySessions with cursors (`lifecycle:`/`ledger:`/`journal:`/`session:`). Reusable as is. |
| G5 | Worker session discoverability | **RO** | `activitySessions` already lists worker sessions with ids; **whether the DSH sidebar/`openSession` can show `nova_…` sessions** is unverified (spike S3, [A]). |
| G6 | Mirror lifecycle events into the conversation session | **EP** | Controller→session `appendPluginRecord`-style write of redacted `nexus-nova/*` ignorable records. Depends on S1. Record schemas are versioned; replay-safe (idempotent by `featureId+eventKey`). |
| G7 | Client plugin: definitions + keyed nodes | frontend only | No backend. Uses the typed registries in §3. |
| G8 | Claimed Chat message → Nova start without second execution | **MB** + design | `agent/pre-step` `reject` exists, but then the user's message is not logged (B2). Needs either a Controller-side log append of the claimed message (needs S1 + proof it renders as a native user message) or acceptance that Nova claims messages from a dedicated Nova composer path (the existing mode selector). |
| G9 | Operator decision from the UI | **RO**/existing | Existing operator operation + OS dialog; UI shows state only. **No new decision path.** |
| G10 | Push (instead of polling) | **UN** (for now) | No push channel exists in the Task API; the pinned DSH exposes `sessionProjections.wire` only for *session-derived* state. Polling stays; Shape 1 gives push *indirectly* because mirrored events arrive through the normal session stream. |
| G11 | Trajectory node for Nova kinds | **UN until proven** | Closed contribution union; S5. |
| G12 | Subscribe to a *different* session's events into the current conversation | **UN** | No such API; native render of another session uses `SessionReference`/sidebar, not event forwarding. |

---

## 9. Security and persistence analysis

### 9.1 Security
- **Authority stays in the Controller.** UI is read-only plus the existing operator operation. No Nova state is authoritative in the DSH session log; mirrored events are *derived, redacted copies* and carry a monotone cursor that the UI cross-checks against `novaTimeline`.
- **Route guard.** `fetchRouteVerdict` (`config/nexus/gateway-policy.cjs`) denies DSH's mutating fetch routes for managed sessions (`MUTATING_FETCH_ROUTES`), and `nexusRouteVerdict` refuses any legacy `/nexus/*` mutation carrying a Nova identity (`^(nv|nova)_[0-9a-f]{32}$`). [R] The native UI must not weaken either: opening a worker session natively is a *read/navigate*; sending a message into a managed worker session through the native composer is already denied (`nexus-managed-session`). **The native Chat of a worker must be read-only with its composer disabled** — spike S3 must confirm the composer is not offered, or is denied cleanly with a visible reason.
- **Operator presence.** The five privileged operations remain behind the OS dialog; the assistant/UI cannot record decisions. Unchanged.
- **Redaction.** Mirrored events must carry ids, statuses, counts, codes and evidence *references* — never provider keys, launch tokens, raw prompts of other tasks or file contents. Reuse the existing timeline redaction in `nova-timeline.cjs`.
- **Forbidden-word invariant.** `config/nexus/task-api.cjs` must never contain the word `sentry`; Sentry-specific UI strings live only in the client plugin and in `nova-timeline.cjs` projections that already exist.
- **Cross-session leakage.** `conversationSessionId` binding is checked server-side: `novaConversation` returns only features bound to the *requesting* conversation's owner principal.
- **No second execution.** Prevented by idempotency + pre-step reject; a regression test must prove one Chat message ⇒ ≤1 feature and 0 default-agent model calls.

### 9.2 Persistence and reliability
| Concern | Option C (mirror) | Option A (polling) |
|---|---|---|
| Survives page reload | Yes — events are in the session log | Yes — re-poll |
| Survives DSH/host restart | Yes if mirror writes are idempotent and a **replay-on-start** reconciles ledger → session log | Yes |
| History scroll-back / export | Yes (part of transcript) | No |
| Divergence risk (mirror ≠ ledger) | **Real**: mirror can lag or be missing after a crash → reconcile by cursor on start; ledger always wins | None |
| Session-format compatibility | `ignorable: true` records are retained by old readers (types.d.ts:41-47); *format-version* changes to DSH could still break — the 0.2 session format v4 notice-before-head defect from earlier work is a documented precedent (see memory index) | None |
| Resume of a conversation after Nova finished | Works; nodes re-fold from the log | Works only while feature record exists |
| Failure mode if mirror breaks | Chat shows no Nova chrome; **Task API and dashboard still correct** | Same |

Key reliability rule: **the mirror is a view, never a source.** If it fails the system degrades to Option A / dashboard without data loss.

---

## 10. Architecture comparison matrix

| Criterion | **A — Native plugin, polling cards** | **B — Minimal pinned-DSH frontend adaptation** | **C — Hybrid (recommended)** |
|---|---|---|---|
| Description | Client plugin: turn-tail card + sidebar tabs from `novaTimeline` polling; worker sessions opened natively | Edit compiled `client.js` bundles (e.g., teach Chat/Trajectory about Nova) | Controller mirrors lifecycle events into the conversation log; client definitions + keyed nodes; native worker sessions; polling API remains the read model |
| Uses only supported extension points | **Yes** [T][P] | **No** | **Yes**, if S1 passes |
| DSH files modified | none | compiled bundles (unsupported) | none |
| Survives DSH upgrade | Likely (typed contracts) | **No** (line-fragile) | Likely; mirror record schema versioned |
| Native reasoning/tool/streaming preserved | Yes (worker sessions opened natively) | Yes if done carefully | Yes |
| Appears in conversation history | No | Possible | **Yes** |
| Trajectory presence | Only via worker sessions / extra view | Possible but invasive | Via worker sessions + optional Nova view (S5) |
| New backend work | G1–G3 (small) | G1–G3 | G1–G3 + **G6/G8 (event mirror, entry path)** |
| Biggest risk | UX feels "bolted on"; no history | Maintenance + silent breakage | S1/S2/S3 unknowns; mirror divergence |
| Duplicate-execution control | needs G8 | needs G8 | needs G8 (same) |
| Reversibility | **Highest** | Lowest | High (mirror optional; degrade to A) |
| Relative effort | 1× | ~0.8× build / highest ownership | ~2× |
| Verdict | **Pre-approved fallback** | **Not recommended** | **Recommended, conditional on spikes** |

Why not B: nothing in the audit shows a need that the typed registries cannot meet; compiled-bundle patching would couple Nexus to DSH's minified internals (line numbers in this document are already version-specific), and Nexus's own hand-written-bundle pipeline gives no safety net.

---

## 11. Recommended implementation architecture

**Option C, staged so every stage is independently shippable and degrades to A.**

```
 DSH conversation session C  ──(user message, composer)──►  Controller (@nexus/controller host)
        ▲                                                        │ claim (pre-step) + ConversationBinding (G1,G2)
        │ mirrored ignorable                                     ▼
        │ nexus-nova/* records (G6)                    Nova lifecycle (existing): router → workers → verify → Sentry → repair → final
        │                                                        │ writes ledger/journal (authority)
 client plugin @nexus/ui-nova-chat                                │
   ├─ ConversationNodeDefinitions (match nexus-nova/*)            │
   ├─ keyed conversation.chat.node renderers (run card, finding, gate, result)
   ├─ child rows → uiWorkspace.openSession(worker session)  ◄─────┘ worker sessions nova_… are real DSH sessions (native Chat/Trajectory)
   ├─ optional sidebar tab (native worker Chat, read-only)
   └─ reads Task API (novaConversation/novaTimeline) for authoritative state + operator action
```

Design rules:
1. **Task API is the only write path and the read authority.** Mirrored events are a convenience projection with a cursor; the UI reconciles against `novaTimeline`.
2. **Event schema (versioned, minimal):** `nexus-nova/run-started`, `strategy`, `worker-started|finished` (ref only), `verification`, `sentry-run`, `finding`, `repair-cycle`, `retest`, `gate`, `result`. Each carries `{schema, featureId, eventKey, ledgerCursor, redacted payload}`; `eventKey` makes the mirror idempotent.
3. **Native-first for agent work:** no custom reasoning renderer, ever.
4. **Client plugin packaging:** a new `ui/nexus-nova-chat` hand-written bundle in the same style as `ui/nexus-controller` (no TS build), loaded via the existing installer and composition patch. **Not** a new page and **not** the `/nexus/nova` dashboard.
5. **Host side:** the mirror lives in `@nexus/controller` next to the `session/event` seam (`controller.cjs:1073`), driven by ledger/journal appends (outbox pattern), with a startup reconcile.
6. **Entry path:** decided by spike S2/G8 — either the Controller claims the Chat message in `agent/pre-step` (and appends it itself), or Nova keeps its dedicated entry (mode selector) and *then* opens the bound conversation. Both are within the existing seams.
7. **Dashboard retained** as the operator/diagnostic surface; no regression to `/nexus/nova`.

### 11.1 Smallest proof-of-concept (PoC) design — Phase 0 only
Goal: prove or refute S1–S5 with the *least* code, on a throwaway Nexus dev DSH data root, with a **deterministic fake** lifecycle (no provider calls, no Sentry, no ledger touched).
1. A scratch host plugin appends **one** ignorable `nexus-nova/poc` plugin record to a fresh *conversation* session on demand. (S1)
2. A scratch client bundle registers one `ConversationNodeDefinition` + one keyed `conversation.chat.node` renderer for it and a row that calls `uiWorkspace.openSession(<another fake session id>)`. (S2, S3)
3. Check: reload, resume, session history list, export, Trajectory behaviour, composer state of the opened session.
4. Output: a pass/fail table per spike in an evidence file; **no product code merged.**
PoC code is discarded after the report. It adds no page, touches no ledger, and is not part of the Nexus plugin set.

---

## 12. Phased implementation plan

Each phase is blocked on owner approval of the previous phase's evidence.

### Phase 0 — Verification spikes (no product code)
- **Files:** scratch only (outside `config/` and `ui/`), evidence under `docs/architecture/evidence/nova-native-ui-spikes/`.
- **Contracts proven:** S1–S6 (§14).
- **Tests:** manual + scripted browser checks on a scratch DSH data root; PoC from §11.1.
- **Acceptance:** each spike has a written pass/fail with captured evidence; a decision memo recommends C or A.
- **Effort:** ~2–3 days.
- **Risk:** low (no production surface).

### Phase 1 — Identity & read APIs (backend, additive)
- **Files:** `config/nexus/task-api.cjs` (additive ops, no Sentry word), `config/nexus/nova-lifecycle.cjs` (binding write), journal schema `nexus.nova.conversation-binding/1`, tests `tests/NexusNovaConversationBinding.Tests.cjs`.
- **Contracts:** G1, G2, G3; idempotency `H(conversationSessionId, claimedMessageRef)`.
- **Tests:** binding immutability; duplicate message ⇒ one feature; cross-principal denial; restart replay; mutants for the binding/dedupe guard; existing 166-lane stays green.
- **Acceptance:** `novaConversation` returns exactly the bound features; dashboard unchanged; mutation score ≥ the repository's current bar.
- **Effort:** ~4–6 days. **Risk:** medium (touches the Task API surface; mitigated by additive-only changes).

### Phase 2 — Client plugin, read-only (Option A shape)
- **Files:** new `ui/nexus-nova-chat/{package.json,lib/client.js}`, `config/home.cordis.patch.yml` (+1 plugin), `scripts/Install-NexusUi.ps1`/`patch-copy.json`.
- **Contracts:** turn-tail card + sidebar tab polling `novaConversation` + `novaTimeline`; child rows → `openSession`; read-only worker view.
- **Tests:** render tests with fixtures from `docs/architecture/evidence/nova-real-strategies/security-gate/parallel-timeline.json` shapes; browser E2E on the dev host; composer-disabled assertion for managed sessions.
- **Acceptance:** all eight scenarios (§7.4) render from real timeline fixtures; no composer for worker sessions; no console errors; native Chat/Trajectory unaffected (regression screenshots).
- **Effort:** ~6–8 days. **Risk:** medium (hand-written bundle fragility).

### Phase 3 — Event mirror and native nodes (Option C proper)
- **Files:** `config/nexus/nova-conversation-mirror.cjs` (outbox + reconcile), hook in `controller.cjs` near `session/event`; client definitions + keyed nodes in `ui/nexus-nova-chat`.
- **Contracts:** G6 (+G8 if S2 supports claiming).
- **Tests:** idempotent mirror, crash-reconcile (kill between ledger append and mirror), ordering with the user message, resume/export, Trajectory neutrality, redaction, divergence alarm; mutants on the outbox and `eventKey`.
- **Acceptance:** killing the host at every step leaves ledger authoritative and the UI converges after restart; no duplicate nodes; dashboard identical.
- **Effort:** ~8–12 days. **Risk:** **high** (new durable write path into DSH session logs).

### Phase 4 — Operator action & final result in Chat
- **Files:** client gate/result nodes; no backend decision path change.
- **Tests:** operator flow shows "awaiting approval", reads back the Controller's recorded decision; E2E with the real dialog performed by the *owner* only.
- **Acceptance:** zero UI-recorded decisions; gate card matches ledger.
- **Effort:** ~3–4 days. **Risk:** low–medium.

### Phase 5 — Qualification and rollout
- Real-provider run (owner-authorized) through the native UI for Simple/Complex/Parallel; screenshots; decide whether to retire dashboard links (not the dashboard).
- **Effort:** ~3–5 days. **Risk:** medium (cost, stochastic).

Total estimate (single engineer, serial): **~26–38 working days** for C; A alone (Phases 0–2): ~12–17 days.

---

## 13. Relative complexity and maintenance risk

| Component | Complexity | Maintenance risk | Why |
|---|---|---|---|
| Binding + read APIs (G1–G3) | Low–Med | Low | Additive, covered by existing test/mutation machinery |
| Polling client plugin (A) | Medium | Medium | Hand-written bundles; DSH slot/prop contracts are typed but Nexus can't type-check them |
| Event mirror (G6) | **High** | **High** | New durable write into a foreign log; ordering, idempotence, crash recovery, session-format drift |
| Definitions + keyed nodes | Medium | Medium | Typed contract, but `ConversationNodeContext`/location semantics are intricate |
| Trajectory presence | Medium | Medium–High | Closed contribution union; may need the separate view |
| Compiled-bundle patch (B) | Low to write | **Highest** | Silent breakage on every DSH change |

Maintenance guidance: pin DSH, add a **contract smoke test** that loads the real `lib/types` declarations/symbol names used (registry methods, slot names) and fails the Nexus lane when DSH changes them.

---

## 14. Explicit blockers and unknowns

Everything below is **unverified**; none may be treated as fact.

| ID | Unknown | Why it matters | How to resolve |
|---|---|---|---|
| **S1** | May a Nexus host plugin append ignorable plugin records to a *conversation* session in the pinned runtime, and do they reach the client assembler live and on resume? (`appendPluginRecord` is documented with an upstream in-repo-callers CI rule; runtime enforcement unknown.) | Whole of Option C hinges on it | PoC step 1; read `dsh-session` runtime; test live + reload |
| **S2** | Entry path/user-message visibility: after `agent/pre-step` `reject`, the claimed message is not logged (`managed-tasks.cjs:685`); `PreStepDecision` has no "run my own step" variant (`runtime-types.d.ts:117`). Can the Controller log the user message itself so it renders natively? | Decides whether Chat itself starts Nova or the mode-selector path does | Spike with a fake Controller; inspect how the session writes user input |
| **S3** | Can `nova_…` worker sessions be opened/embedded natively (`openSession`, sidebar tab/resource provider) with the composer disabled/denied cleanly? Do they show in session history/sidebar? | The "reasoning/tool calls visible natively" promise | PoC step 2 on a fake worker session |
| **S4** | Does a chat-node component receive a `SessionProvider` seat/props sufficient for inline native embedding (vs sidebar)? | Inline embedding is a nice-to-have | Spike; not required for GO |
| **S5** | How does Trajectory render a `{kind:'node'}` of an unknown kind and does a `target:'trajectory'` definition from a plugin work? | Decides Nova view vs Trajectory node | PoC; fallback is an extra `conversation.view` |
| **S6** | Does the hand-written bundle pipeline (`window.__ModuleLoader__`) expose `ctx.uiConversation` to Nexus plugins at the right priority/order relative to `ui-chat` (331)? | Registration order | Read `ui/nexus-controller` loader usage; spike |
| B1 | No push channel in the Task API | Polling latency for Option A | Accept; Option C gives indirect push |
| B2 | Message-claim vs second-execution design (G8) is undecided | Duplicate-execution safety | Owner decision after S2 |
| B3 | Upstream DSH session-format changes (0.2 format-v4 defect class) could invalidate mirrored records | Persistence risk | Contract smoke test + `ignorable` discipline |
| B4 | `ui-action-cards` pattern (plugin record + projection + turnTail) is **not installed** in the base composition and was inspected only as a type contract | Precedent for Shape 3 only | Do not rely on it as proof of runtime behaviour |
| U1 | I did not run the DSH UI against any of this (analysis-only); all runtime behaviour statements are from contracts and compiled code reading | Honest limit of the audit | Phase 0 |

---

## 15. Verdict

**CONDITIONAL GO — for Phase 0 only.**

- **GO** on the *direction*: Option C hybrid, with native worker sessions, Task API as sole authority, no custom reasoning rendering, and Option A as the pre-approved fallback.
- **NO-GO** for implementing any frontend or backend before the spikes (S1–S3 are gating; S4–S6 are informative) are run and the owner reviews the evidence.
- **NO-GO** for Option B.
- The standalone `/nexus/nova` dashboard remains the supported surface until the owner accepts Phase 3 evidence.

**Stop condition.** This audit ends here. Nothing will be implemented until the owner reviews this report and approves the recommended architecture (or chooses A or another option), and approves the Phase 0 spike scope. No operator decision, ledger change, push, merge or production activation was made or implied.

# Nexus Nova UI — execution visibility: contract audit and UI-to-backend integration map

Branch `work/nova-ui-visibility` (worktree `Nexus-nova-ui`, cut from `work/nova-sentry-p25-qualification-prep` `7d9e1d2c`, local only). Audit date 2026-11-22. This document was written BEFORE any UI code; the implementation is bound by it. No orchestrator is added, the qualified backend is not changed except for the read-only pieces listed in §5.

## 1. What exists (verified in source)

| Layer | Where | What it gives the UI |
|---|---|---|
| Trusted Controller | `config/nexus/controller.cjs` (`createControllerCore`) | one in-process owner of tasks; the Nova Foundation exists only when the TRUSTED host passes `options.nova.enabled === true` (the shipped host never does) |
| Shared Task API | `config/nexus/task-api.cjs` | `hello, listModes, getStatus, getResult, follow, submit, continueTask, cancel, respond, …, novaSubmit, novaRun, novaVerify, novaOverride, novaComplete, novaCancel, novaInspectHold, novaResolveHold, novaAbandon`. `follow` is a revision long-poll over the task view (≤30 s), not a stream |
| GUI route to it | `createGuiTaskHandler` → `POST /nexus/tasks/v1/<operation>` on the DSH web server, admitted by `connection.admit` (Host/Origin fence + token cookie); allowlist = `ipc.cjs` `OPERATIONS` + `INPUT_FIELDS` | **the existing, authenticated browser → Controller path**; the UI must use it, never files or sockets |
| CLI transport | `config/nexus/ipc.cjs` (`nexus-task-ipc/1`, Unix socket, HMAC handshake) | same operations, same principal derivation |
| Nova journal (N01) | `<data>/nexus/nova/tasks/<nv_…>/journal.jsonl`, `task-store.cjs` | append-only, hash-chained, fsynced, `seq`-ordered; types: `task_created, attempt_opened, budget_allocated, evidence_recorded, effect_intent, effect_outcome, effect_conflict, effect_resolution, candidate_registered, state_transition, verification_planned, verification_verdict, completion_decided, hold_released, integrity_event`. `getTask` returns the reduced VIEW only; records are not exposed |
| Strategy decision | `evidence_recorded/strategy-decision` (+ `strategy-classification`, `strategy-refusal`) written by `strategy-router.cjs` | selected strategy, executor kind, stage, `rationale[]`, `evaluated`, `rejected`, routes, budget, signals, classifier, policy version — authoritative selection rationale |
| Complex / Parallel structure | `orchestration-plan`, `orchestration-decision`, `parallel-baseline`, `parallel-node-result`, `parallel-integration` evidence; per-node `agent-session` / `workspace-publish` effects | stages and dependencies; one stream per worker (`opKey` carries the node id) |
| Nova verification | `verification_planned/verdict`, `evidence_recorded/check-started|check-result`, `snapshot-capture`, `candidate_registered` | deterministic checks, outcome, reasons, candidate identity (id, manifest and snapshot digests) |
| Tool activity (coarse) | `effect_intent/model-permit|agent-session|shell-command|workspace-execution` + `effect_outcome` | what the engine ran and whether it settled; **no per-tool-call or per-file stream** |
| Sentry feature ledger (P2) | `<data>/nexus/nova/sentry/features/<ft_…>/ledger.jsonl`, `sentry-ledger.cjs` | append-only hash-chained, seq-ordered; `plan_recorded` (profile, candidate), `revision_bound`, `run_registered`, `run_observed` (status), `evidence_ingested` (outcome, accepted, agents with status/provider/model/usage/failure, **findings with title/severity/confidence/locations/evidence ids/descriptions**), `findings_triaged`, `verification_concluded`, `candidate_accepted`, `repair_cycle_started|task_bound|candidate_recorded|ended` (changed paths, outcome, usage), `retest_planned|run_registered|concluded` (per-finding verdicts), `finding_acknowledged` (operator id, reason), `hold_marked|cleared`, `escalation_*`, `feature_completed`, `owner_bound`, `feature_accepted|rejected` |
| Sentry CLI contract | `sentry-contract.cjs`, `sentry-cli.cjs` | commands `run start/retest/list/show/status/result/cancel`; no event, log or tool stream |
| Desktop app | `apps/nexus-desktop` (Tauri + Rust + React) | its "Nexus Adaptive / Stable" engines are the Rust Kernel's (`muse`); it has **no client for the JS Controller's Task API** and its Sentry page states that no Sentry API exists |
| DSH-hosted Nexus UI | `ui/nexus-controller` (host routes under `/nexus/*`, 3.9 k-line client), `ui/nexus-mode-selector` | the only UI that already lives on the same host as the JS Controller and its `/nexus/tasks/v1/*` route |

## 2. Where the UI lives (decision)

The dashboard is a page of the **DSH-hosted Nexus UI** (`@nexus/controller` plugin), served from the same host as the Controller and calling only `POST /nexus/tasks/v1/<operation>` plus one new exact page route. It is NOT built into the Tauri desktop: that app has no path to the JS Controller, and adding a Rust client for `nexus-task-ipc/1` (HMAC handshake, capability file) is a security-sensitive transport project, not a UI task. Recorded as a decision, reversible later (the desktop could consume the same read-only operation).

## 3. UI-to-backend integration map

| UI element | Source of truth | Call | Notes |
|---|---|---|---|
| Nexus Nova engine entry (one unified mode) | `hello().nova` (`enabled`, `ready`, `executor`) | `hello` | one mode, no Simple/Complex/Parallel choice; when `nova` is absent the UI says Nova is not enabled on this host and why (never a silent fallback) |
| Submit task | Task API | `novaSubmit` then `novaRun` | idempotency key generated by the UI; any refusal shown verbatim |
| Strategy decision + rationale | `evidence_recorded/strategy-decision` | `novaTimeline` | selected strategy, executor, stage, rationale lines, rejected strategies, classifier agreement, policy version |
| Controller state, revision, hold, completion | `getStatus` view (`state, revision, hold, health, completion, integrity`) | `getStatus` / `novaTimeline.summary` | `follow` is used only as a wake-up; state is always re-read |
| Planning stages, dependencies (Complex) | `orchestration-plan` evidence | `novaTimeline` | rendered only if the evidence carries them |
| Worker streams (Parallel) | per-node effects + `parallel-node-result` | `novaTimeline` | one lane per node/worker id exposed |
| File modification | `repair_candidate_recorded.changedPaths`, `repair_cycle_ended.changedPaths`, candidate/snapshot digests | `novaTimeline` | file CONTENT diffs are not in the journal; only paths and digests are shown |
| Tool executions | `effect_intent/outcome` kinds | `novaTimeline` | coarse (what was admitted, what settled), labelled as such |
| Deterministic checks/tests | `verification_planned`, `check-started/result`, `verification_verdict` | `novaTimeline` | check ids, outcome, reasons |
| Candidate revisions | `candidate_registered`, ledger `revision_bound/plan_recorded` | `novaTimeline` | candidate id, snapshot digest, Sentry revision id |
| Sentry QA profile, run status, agents | ledger `plan_recorded.profile`, `run_registered/observed`, `evidence_ingested.agents`, `retest_concluded.agents` | `novaTimeline` | N agents, any stack ids; never a fixed layout |
| Findings, severity, evidence | `evidence_ingested.findings`, `findings_triaged` | `novaTimeline` | evidence ids and the bounded sanitized text the ledger kept |
| Handoff to Nexus, repair iterations | `repair_cycle_started/task_bound/candidate_recorded/ended` | `novaTimeline` | findings assigned, repair task id, candidate, outcome; every cycle kept |
| Retest, final QA stages | `retest_*`, `plan_recorded.positionKind = feature-final`, `owner_bound` | `novaTimeline` | separate stages; verdict per finding |
| Operator decisions | `finding_acknowledged`, `hold_cleared`, `escalation_*` | `novaTimeline` | operator id, reason, finding |
| Final acceptance | `feature_accepted|rejected` + `completion_decided` | `novaTimeline.summary` | exact decision, authority, final tree digest, checks, unresolved findings |
| History/reopen | the journals and the ledger themselves | `novaTimeline` (index mode) | nothing is cached in the UI as authority; a refresh re-reads and re-derives everything |

## 4. Observability gaps (exact)

1. **G1 Nova is disabled in the shipped host** (`options.nova.enabled` is code-only; the Foundation accepts only a synthetic executor guarded by an isolation marker). The UI can submit only on a host that enabled Nova; otherwise it reports `hello().nova` absent. No change made.
2. **G2 The Nova ↔ Sentry loop is not driven by any Controller route.** Scan, triage, bounded repair, retest, final QA and acceptance are library calls (`sentry-integration.cjs`, `sentry-verifier.cjs`, `sentry-repair.cjs`) made by a host script; the Task API has no Sentry operation and the P2 report states that no UI/IPC exposes the operator operations (acknowledge, hold clear). The UI is therefore **read-only for Sentry**: it shows a feature's lifecycle exactly when a driver has produced a ledger; it never starts a scan, retest or acceptance and never acknowledges a finding. A product decision (which trusted component drives the loop) is outside this task.
3. **G3 Sentry agent tool/file/test activity is not exposed.** The CLI offers run status, run result and the final export only. Observable: run status transitions the Controller polled, per-agent status/provider/model/failure, usage after completion, findings with evidence references and locations. NOT observable: files an agent inspected, tests it ran, per-tool events, live token counts. The UI shows these facts as "not exposed by Sentry" instead of inventing them.
4. **G4 Nova per-tool-call and per-file activity** is in the DSH session transcript, not in the journal or any Task API operation. Shown: effects and outcomes (coarse), changed paths of repairs, candidate digests. A transcript adapter is possible later but touches message-format and privacy rules (the DSH 0.2 head rule) and is not part of this task.
5. **G5 No push stream.** `follow` is a revision long-poll; the timeline operation is cursor-based polling (resume by per-source `seq`), safe across reconnect, reorder and duplicates.
6. **G6 Free-form model text is untrusted.** Finding descriptions are sanitized/bounded by `sentry-contract.sanitizeText` before the ledger keeps them; the UI renders them as text only (never HTML).

## 5. Minimal read-only additions (everything else is UI)

1. `config/nexus/nova-timeline.cjs` — pure projection of journal records and ledger records into one ordered, de-duplicated event list + stages + summary (no I/O of its own).
2. `task-store.cjs`: `records(principal, taskId, { afterSeq, limit })` — read-only, re-reads and verifies the hash chain of the returned span; `sentry-ledger.cjs`: `readRecords(featuresDir, featureId, afterSeq)` — same, read-only, no writer lock.
3. `task-api.cjs`: `novaTimeline` (capability `tasks:read`, no mutation) + `ipc.cjs` allowlist entry; reachable from the GUI through the existing `/nexus/tasks/v1/novaTimeline`.
4. `ui/nexus-controller`: one exact admitted page route serving the dashboard; the dashboard calls only `/nexus/tasks/v1/*`.

Out of scope and untouched: any orchestrator, the qualified verifier/repair/gate logic, provider/model configuration, Native VZ, six-agent qualification, production hardening.

## 6. Added during implementation

- **G7** The Nova journal has no dedicated cancelled state (an owner stop ends a task as `interrupted`); the UI shows Cancelled only when the transition reason names the stop.
- **G8** The Task API and the controller core stay Sentry-agnostic (architecture guard in `NexusNovaSentry.Foundation.Tests.cjs`): the projection and the record readers know the ledger, the Task API only delegates.

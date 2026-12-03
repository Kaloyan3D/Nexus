# Nexus Nova UI — full execution visibility: implementation report

Branch `work/nova-ui-visibility` (worktree `Nexus-nova-ui`, from `work/nova-sentry-p25-qualification-prep` `7d9e1d2c`, local only, nothing pushed or merged). The contract audit and the UI-to-backend map were written first: `NEXUS-NOVA-UI-EXECUTION-VISIBILITY-AUDIT.md` (commit `71ea44ae`). Production stays NO-GO; no orchestrator was added; the qualified verifier/repair/gate/ledger logic is unchanged.

## What was built

| Piece | File | Role |
|---|---|---|
| Read-only record readers | `config/nexus/execution-records.cjs` | read the Nova task journals and the feature verification ledger through the stores' OWN replay (hash chain, sequence, illegal transitions); a damaged history yields no events and a named problem |
| Pure projection | `config/nexus/nova-timeline.cjs` | records → ordered, de-duplicated events (each from exactly one durable record, `id = source#seq[:part]`), stages, authoritative summary; deterministic regardless of input order |
| Task API operation | `task-api.cjs` `novaTimeline` (+ `ipc.cjs` allowlist) | `tasks:read`; `{}` index, `{taskId}` / `{featureId}` history, `after` per-source cursor; reachable from the GUI through the EXISTING admitted route `POST /nexus/tasks/v1/novaTimeline` |
| Dashboard renderer | `ui/nexus-controller/lib/nova-dashboard-core.cjs` | pure UMD: every string escaped, merge by event id, layout dynamic in the number of agents and workers |
| Page + routes | `ui/nexus-controller/lib/nova-dashboard.cjs`, registered in `index.js` | four exact routes behind `protect()` (`/nexus/nova`, `core.js`, `app.js`, `app.css`), strict CSP, no inline code; the page calls only `hello`, `novaTimeline`, `novaSubmit`, `novaRun` |
| Fixtures / dev server | `tests/lib/NovaUiFixtures.cjs`, `ui/nexus-controller/tools/nova-dashboard-dev.cjs` | scenarios produced by the REAL Controller + Sentry verifier/ledger/repair with the deterministic fake `sentry` executable; the dev server serves the real handlers and the real `createGuiTaskHandler` |

The user sees: top bar (task title from the recorded prompt, `Strategy: <name> (automatic)` with the authoritative rationale, Controller state chip); centre, one card per stage in order of first activity (Nexus execution, Sentry baseline QA, **Repair iteration N — handoff**, Nexus repair, repaired-candidate QA, **Sentry retest**, final QA owner task, **Sentry final QA**, Controller decisions), each expandable to its events and each event expandable to its recorded evidence and its durable record reference (`ledger:ft_… #seq · type`); handoffs are highlighted; Parallel workers render one stream each; the QA agent strip has one entry per agent record; filters per lane and a "Technical records" toggle (nothing is deleted, only hidden); bottom, the final summary (exact Controller decision, authority, final tree digests and Sentry revision, completed checks, repair iterations, retests, unresolved findings, operator acknowledgements, holds/escalations, history problems). A clean acceptance and an operator-adjudicated one are labelled differently.

## Acceptance criteria

| # | Criterion | Status | How verified |
|---|---|---|---|
| 1 | Select Nexus Nova | **met on the page** | one unified "Engine: Nexus Nova" panel (no Simple/Complex/Parallel choice), readiness from `hello().nova`, honest "not enabled" state; **not added** to the existing DSH mode selector or the Tauri engine picker (see limits) |
| 2 | Submit a real task | **met** | the form drove `novaSubmit` + `novaRun` on the real Controller in the browser pane; the task appeared with its recorded events |
| 3 | Observe the automatic strategy decision | met | `strategy-decision` evidence: strategy, executor, stage, rationale lines, rejected alternatives, classifier agreement, policy version |
| 4 | Follow actual agent execution | met at the granularity the records have | worker start/finish, model-request admission, candidate, state transitions, checks, verdict; no per-tool-call stream exists (G4) |
| 5 | Watch Sentry's observable QA activities | met at the granularity Sentry exposes | profile, revision bound, run status transitions, every agent record with status/provider/model/failure/usage, findings with evidence ids; files inspected/tests run/tool events are not exposed (G3) and are not shown |
| 6 | Findings and handoff back to Nexus | met | `repair-handoff` event with the assigned findings, `repair-nexus-resumed`, `repair-candidate` (changed files) |
| 7 | Repair and retest cycles | met | every iteration kept (tests: 2 iterations under escalation); retest verdicts per finding; final QA as its own stage |
| 8 | Authoritative final acceptance | met | only a recorded `feature_accepted`/`feature_rejected` counts; otherwise the page says no decision is recorded |
| 9 | Reopen later | met | the index lists features and tasks; a test rebuilds the identical events, stages and summary from the files alone after the Controller is disposed |

## Verification

- `NexusNovaUiTimeline` 9 groups, `NexusNovaUiDashboard` 8 groups (both new, registered in `scripts/Test-Harness.ps1`), run 3 times: stable. They cover: traceability of every event to a durable record; read-only (data root byte-identical before and after); cursor/reconnect/duplicates/reordering; accepted, adjudicated, escalated (two iterations kept), retest-inconclusive; torn tail kept, hand-edited ledger refused (integrity-error, no events of that ledger); authorization, input validation, IPC/GUI allowlist, a refused request reveals no history; hostile model text rendered inert in every field; 0/1/3/5 agents; per-node worker streams; the page cannot call verify/complete/override/abandon/resolve/acknowledge/accept; CSP without inline code.
- Existing suites unchanged and passing after the change: all 12 Sentry suites, Nova Controller 18, Hold 7 + 5, Router (4 suites), Parallel 13, Complex 15, Simple 14, ControllerBridge 10. Two real problems were found and fixed on the way: the architecture guard "task-api.cjs does not know Sentry" (the wording is gone, the Task API stays Sentry-agnostic) and a projection that depended on input order (found by the reopen test). `NexusControllerCore` needs the pinned DSH app (`AIH_HOST_APP`) and fails in this worktree for that environmental reason only (its earlier groups pass).
- Browser pane (desktop and 375 px): rendering of the real accepted and escalated lifecycles, expand/collapse, handoff styling, final summary, executions index, real submission through the form, no console errors. A UX bug found there (the index redrawing and discarding a half-typed form) was fixed: the page redraws only when the data changed.

## Limits (not hidden)

1. **Nova is disabled in the shipped host** (code-only `options.nova.enabled`, synthetic executor). The page shows what a Nova-enabled host records; on the shipped host it says Nova is not enabled.
2. **The Sentry loop has no Controller route** (G2). The page observes it, it never starts a scan, retest, repair or acceptance and cannot acknowledge a finding (operator actions stay in the verifier API). A UI-initiated submit therefore produces the Nexus part of the timeline; the QA, handoff, retest and final-QA stages appear when a trusted driver has run the verifier (verified here with the real verifier/repair controller via fixtures, not by clicking submit).
3. **Fixtures are deterministic doubles** for the model and the `sentry` executable, as the brief asked; nothing here ran against the real provider or the Lima Sentry runtime.
4. Per-tool/file/test activity of Sentry agents (G3) and per-tool-call activity of Nova (G4) are not exposed by their backends and are **not shown**; changed files come from repair records only.
5. **G7**: the Nova journal has no dedicated cancelled state. "Cancelled" is shown only when an interrupted task's transition names the stop; otherwise it is "Failed". Held/cancelled/failed mapping and Parallel worker lanes are tested at projection level on real-record shapes, not with real Parallel/Complex runs; `orchestration-plan` structure is rendered generically (its payload shape was not verified).
6. **G8**: the Tauri desktop app has no client for the JS Controller and is not integrated; there is no link to `/nexus/nova` in the existing drawer or mode selector yet (the page is directly reachable and admitted like every `/nexus/*` route).
7. Light theme and other browsers were not visually verified. Updates are polling (1.5 s while running, 20 s once finished), not a push stream (G5).

## Recommended next steps (not started)

(1) decide which trusted component drives the Nova ↔ Sentry loop and expose its operator actions through the Task API, then add the gate (operator decisions) to this page; (2) a link from the Nexus drawer and the mode selector; (3) real Parallel/Complex fixtures and a cancelled state in the journal; (4) a transcript adapter for Nova tool-level activity if the DSH message rules allow it.

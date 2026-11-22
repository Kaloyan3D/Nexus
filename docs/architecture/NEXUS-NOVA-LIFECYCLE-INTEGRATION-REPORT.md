# Nexus Nova — Controller-owned lifecycle and full UI integration: report

Branch `work/nova-ui-visibility` (successor of `9ca374c1`), local only: nothing pushed or merged, **production stays NO-GO**. No real provider call was made (fake model and fake `sentry` executable only). Architecture decision: `NEXUS-NOVA-LIFECYCLE-ADR.md`. The dashboard of `9ca374c1` was preserved and extended, not rebuilt.

## What now exists

| Deliverable | Where | Notes |
|---|---|---|
| Controller-owned lifecycle | `config/nexus/nova-lifecycle.cjs` (+ `lifecycle-log.cjs`) | a **stateless stepper** over the existing authorities (task journals, feature ledger, `featureStatus`, `acceptanceBlockers`); it only performs the next existing trusted call (Nova submit/run/verify/complete through the Task API, `verifyTask` under the adaptive policy, the bounded repair controller, `completeFeature`, the owner task, the final QA, `acceptFeature`). No state of its own beyond a durable **intake record** (identity, workspace, prompt) and a **hash-chained log** of its own observations and operator receipts |
| Trusted composition seam | `controller.cjs` `attachLifecycle(manager)` / `lifecycle` | attached once by trusted host code; disposed with the core; a client can never attach one |
| Task API commands | `task-api.cjs` (Sentry-agnostic) + `ipc.cjs` allowlist | `novaLifecycleStart`, `novaLifecycleStatus`, `novaLifecycleResume`, `novaGate`, `novaFindings`, `novaDecide` (+ `novaTimeline` from `48b60234`); reachable from the browser through the existing admitted route `POST /nexus/tasks/v1/<op>` |
| Operator gate | `nova-lifecycle.cjs` (`gateOf`, `decide`) | derived from the ledger; gate id = hash of feature, final attempt, blocking finding keys, open escalations and ledger revision; expires (default 24 h from the ledger record that created it); stale when the ledger moves; closed decision list (`acknowledge`, `keep-open`, `resolve-escalation`, `reject-feature`); verdict label + justification (60–300 chars for an acknowledgement); actor derived from the authenticated principal; idempotent receipts; applied only through the verifier's own operator operations. **No operation accepts a feature.** |
| UI | `ui/nexus-controller/lib/nova-dashboard*.cjs`, `ui/nexus-mode-selector/lib/client.js` | the page starts a lifecycle, never orchestrates (it cannot call run/verify/complete/override/abandon/accept); gate panel with complete findings, exact source lines, revision; four distinct finding groups; held/blocked note with "Resume lifecycle"; ONE "Nexus Nova (automatic strategy)" entry in the existing mode selector |
| Timeline | `nova-timeline.cjs` | the lifecycle log is a third durable source (`lifecycle:<ft>`): Controller accepted/started, waiting for operator, held/blocked/refused, resumed after restart, operator decision receipts (actor, gate, results); `summary.pendingDecision`, `summary.driver`, `outcome` incl. `operator-decision-required` |
| Local demonstration | `ui/nexus-controller/tools/nova-dashboard-dev.cjs live` | a fresh real Controller + lifecycle with the development doubles; open the printed URL, submit in the page, watch, decide |

## Lifecycle semantics (as implemented and tested)

Start is idempotent (`featureId = ft_<hash(principal, key)>`; the first task uses a derived key); the intake is written before any effect; the feature and the first task are admitted synchronously (a refusal is the answer), the run is **never** inside the request. States read from the authoritative records: first task `executing → (settled session) → novaVerify → Sentry verification under the adaptive policy → novaComplete`; feature `needs-repair → bounded repair (settle / resumeCycle) → tasks complete → completeFeature → owner task + final Full QA → acceptFeature`. Waits are explicit: `waiting-operator` (gate), `held` (an uncertain effect: released only by the existing authenticated hold resolution, then **resume**), `blocked`, `failed` (N03 failed, no change, refused), `accepted`, `rejected`. Progress is judged on the authoritative status, not on ledger length (a defect found while testing: a held repair outcome had been retried 40 times). Host start calls `recoverAll()`; page reads never start anything; a repeated start is the same lifecycle.

## Required cases (A–R) and evidence

| | Case | Evidence |
|---|---|---|
| A | select Nexus Nova from the existing UI | mode selector carries exactly one entry (test group 11 of the dashboard suite, static contract) and opens `/nexus/nova`; **the mode selector itself was not executed in a DSH browser** (no DSH web client available here) — it is verified by source contract, not by a run |
| B | one submission = one admitted task | lifecycle test 2: concurrent + repeated starts → one first task, 4 Sentry runs total, no extra; HTTP test: an unadmitted start starts nothing |
| C | automatic strategy shown | strategy event with rationale in the timeline (lifecycle test 1; browser) |
| D | truthful completion | task journals `complete`, Controller decision recorded in the ledger (test 1) |
| E | Sentry under the adaptive policy | profiles `full-fast`, `targeted-fast`, `full-full` per position (test 1) |
| F/G/H | findings → authorized repair → new revision → retest bound to the original finding and repaired revision | test 1 |
| I | final Full QA when required | test 1 (owner task, `full-full`, trees identical) |
| J | blocking findings stop acceptance | test 3 (`waiting-operator`, no decision) |
| K | operator action resolves only authorized findings | test 3: validation matrix (short/over-long reason, bad verdict, unknown or duplicate finding, unknown decision, stale gate, forged actor, weak principal) applies **nothing** on any error; partial decisions keep the rest blocked; expired gate refused (test 4) |
| L | acceptance only after every gate | the Controller accepts after the last blocker; labelled adjudicated, never clean |
| M | reconnect/refresh/restart | test 5: lifecycle cut between steps resumes on a **restarted Controller** on the same data and the same Sentry: same task and run counts as the undisturbed run; reads start nothing; the page re-reads everything from durable records |
| N | repeats and ambiguity do not duplicate | tests 2, 5, 6 (lost Sentry response adopted, hold released by the authenticated resolution, then `Resume`: executor and scan counts equal the reference) |
| O | held, escalated, refused, failed | tests 6–7 + projection tests + renderer test (every outcome label) |
| P | multi-agent records | renderer test: 0/1/3/5 agents, per-node workers (no six-agent paid run) |
| Q | damaged history never rendered as trustworthy | timeline test 6 (torn tail keeps its prefix, hand-edited ledger shows no event of it); the lifecycle log uses the same chain rule |
| R | desktop and narrow layouts | browser pane at desktop and 375 px, including the gate (a real overflow bug was found and fixed) |

End-to-end in the browser (live demo, `--findings=speculative`): submit in the page → Controller accepted → strategy selected (simple, automatic) → worker → Sentry QA → the operator gate appeared with both findings, evidence, source and revision → a short justification was refused by the server (the form kept its content) → a valid decision for both findings was recorded as `op_local_owner` → "Controller accepted the exact final candidate", summary "Accepted with operator adjudication".

## Defects found and fixed during this work (all by tests or by the browser)

1. a held repair outcome was treated as progress (40 retries, ~80 ledger records) → held outcomes stop the stepper, progress = authoritative status change;
2. the lifecycle source was missing from the cursor validation (every page poll refused) → regression assertion added;
3. the finding card overflowed on a 375 px screen (`fieldset` min-width);
4. the projection depended on input order (found earlier by the reopen test); the Task API must not name Sentry (existing guard) — the wording was removed;
5. the existing `NexusControllerPanel` suite had been failing since the dashboard routes were first registered (34 → 38 expected routes, two route lists) — fixed; it was not run in the previous round, which I should have caught.

## Environment gap (pinned DSH)

`NexusControllerCore` (15 groups, real Cordis lifecycle) and `NexusControllerPanel` need the pinned DSH app (`@deepseek-ai/cordis`). They pass against the installed DSH 0.2.2 test install (cordis 4.1.0) with `AIH_HOST_APP=$HOME/Nexus-DSH-0.2.2-Test/root/app` for Core, and with an untracked, locally excluded symlink `<worktree>/app → that install` for Panel (it requires from `ROOT/app`). Without them both suites **fail** (not skip) and must not be counted as passing. The exact exit codes of the final run are in the evidence section below.

## Final verification run (real exit codes)

47 suites were run one by one with their own exit code captured (`AIH_HOST_APP=$HOME/Nexus-DSH-0.2.2-Test/root/app`, the untracked locally excluded `app` symlink in place): **47 of 47 exit 0.** New or extended in this work: `NexusNovaLifecycle` 9 groups, `NexusNovaUiDashboard` 11, `NexusNovaUiTimeline` 9; unchanged and passing: all 12 Sentry suites (incl. the Foundation guard that `task-api.cjs` does not know Sentry), Controller Core 15 and Panel (real Cordis lifecycle), Bridge 10, Nova Admission 20 + RealProcess 4, Journal 25, Verification 25 + RealProcess 5, Simple 14, Complex 15, Parallel 13 (+4 suites), Router (4 suites), Hold 7 + 5, Controller 18 + RealProcess 5, Durability RealProcess 4, BindingAuthority, HostOwnership, ModeContract, WorkspaceGuard. Not run in this round: the Windows/PowerShell harness (`scripts/Test-Harness.ps1` registers the three new suites but was not executed) and the live-provider and Lima qualification lanes (no provider call was authorized for this UI integration).

## Remaining limits (not hidden)

1. **Nova stays disabled in the shipped host** (a documented, explicit development activation now exists: `NEXUS-NOVA-HOST-ACTIVATION.md`). The lifecycle exists only where trusted host code enables Nova and attaches the manager (`options.nova.enabled` + `attachLifecycle`); the dev harness does it for the demonstration. The page states this precisely when it is absent; there is no UI activation and no production enablement.
2. **The mode selector entry was not run in a DSH browser** (source-contract test only; *since verified in the real client, see the activation report*). The Tauri desktop app still has no client for the JS Controller; integrating it needs a separate, authenticated bridge for `nexus-task-ipc/1` (Rust client with the HMAC handshake), not built.
3. **Telemetry is bounded by what the Controller's ports expose** (*erratum, see `NEXUS-NOVA-AGENT-ACTIVITY-AUDIT.md`: the underlying DSH session record and live `session/event` stream DO carry tool calls, results and file operations; only the Controller's ports and the Nova journal do not surface them*). The Controller's session ports are `createSession, prepare, prompt, awaitTurnEnd, cancelTurn, inspectSession (status/turn end), progressDigest`: there is **no tool-call, file-read or file-write stream** to read. Shown: worker sessions and their outcomes with provider-reported usage, model-request admissions, shell commands **by digest and length** (the text is deliberately not recorded), N03 checks and verdicts, candidate identities, repair changed paths, Sentry run status transitions, per-agent status/model/failure/usage, findings with evidence ids. Not shown, because not recorded: files an agent read, Nova's per-tool arguments, the first task's changed-file list (only digests exist), Sentry's per-file progress, live tokens. Nothing is inferred from final findings.
4. **Held-effect resolution has no UI.** A held lifecycle is shown with its reason and a Resume button; releasing the hold uses the existing authenticated `novaInspectHold`/`novaResolveHold` operations (tested through the Task API), not a screen.
5. A lifecycle whose first task fails N03 or changes nothing ends `failed`: there is no automatic retry or Nova-level repair loop (not invented).
6. Parallel/Complex lanes and plan dependencies are rendered from the records; they were verified with real-record-shaped data (projection and renderer tests), not with a real Complex/Parallel lifecycle.
7. The gate decision list is the verifier's: acknowledging, resolving an escalation (grant 0 or 1 more cycle) and rejecting; there is deliberately no "accept" and no pattern-based suppression (the Q1 `totalPages` adjudication remains one recorded decision, not a rule).

## Next step (not started)

A DSH-browser check of the mode selector entry (or the Rust bridge for the desktop app), and a decision on how the trusted host enables Nova outside the dev harness — both outside this task.


## Erratum (durable-activity milestone)

Limit 3 ("no tool/file stream exists") was true of the Controller's session ports only. The DSH session records carry tool calls, results, file-operation metadata and shell process records; they are now projected read-only into the execution dashboard, with provenance and execution-origin labels: see `NEXUS-NOVA-DURABLE-ACTIVITY-REPORT.md`.

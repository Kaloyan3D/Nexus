# Real Trinity validation (Nova × reviewer × Sentry desktop): plan

2026-12-01. **Prepared, NOT RUN.** Every stage that sends a request to a model provider, or that creates a project or run in the operator's
Sentry app, needs the owner's approval. This validates `work/nova-sentry-restore` (R1–R5) on the operator's real installed Sentry 2.0.4
desktop app. There is no second runtime or VM.

## Setup (no inference)

1. **Package the CLI** into the host:
   `node scripts/Build-SentryCli.mjs --source ~/Projects/Sentry --commit 536591fb --version 2.0.4 --out <host>/root/runtime/sentry-cli --node <host node>`.
   The connector pins the launcher digest from `BUILD.json`.
2. **Prepare a development host** from the branch: `scripts/Prepare-NovaDevHost.sh <host>`. Then start it with `start.sh --nova-desktop`,
   which sets activation mode `desktop` and passes the operator's HOME/TMPDIR. OpenCode Go only, for Nova's worker and reviewer. Sentry's
   own agents use the providers configured inside the Sentry app, which the Nexus egress guard does not cover; state this in the approval.
3. **Read-only preflight:** `tests/live/NexusSentryDesktop.ReadOnly.mjs <launcher>`. It must report ready, 2.0.4, contract accepted, guest
   probe `unset`, and 0 starts.

## Stages

| Stage | What | Requests / runs | Pass |
|---|---|---|---|
| **T1** read-only, live | The preflight above, run from the host composition | none | as above |
| **T2** auto-start | The operator **closes** Sentry.app. A risk-escalated standalone task (for example auth.js) is submitted: Nexus starts the app in the background, waits for readiness, imports, runs Full Fast. Separately, with the app removed from the PATH of `open` (a stub), the start fails with `SENTRY_UNAVAILABLE` / `START_FAILED` | 1 Nova task, 1 Sentry run | started once; QA evidence accepted; clear failure in the negative case |
| **T3** Trinity, one feature | A small fixture repository with a planted defect, in one conversation: (a) an open-ended feature, first task → reviewer → Full Fast; (b) a "Next: …" task → Targeted Fast on the same project; (c) a task whose Sentry run finds the planted defect → repair → revision-bound retest; (d) "Finalize the feature." while one planned item is undelivered → refused by the completion gate; the item delivered → every required item verified → Full Full on the final revision → acceptance | about 4–6 Nova tasks; about 5 Sentry runs (1 retest) | every profile as the policy decides; same project throughout; retest bound to the repaired revision; no completion before every required item is verified, and the real reviewer's per-item assessments recorded and compared with the independent hidden checks; `hashVersion == 2`; evidence class real (not `fake-agent` / `fake-harness`); independent hidden checks of the fixture pass |
| **T4** R3 live | One task whose first candidate fails the smoke check or the reviewer: one N03 repair attempt, re-verified, then Sentry | 1 task (2 attempts), 1 run | as in the offline suite |
| **T5** failure paths | Sentry closed mid-run; an uncertain `run start` reconciled by nonce; version-not-approved simulated by an allowlist without 2.0.4 | minimal | holds, never accepts; no duplicate runs |

## Cost and safety

- Nova side: OpenCode Go only (worker and reviewer), roughly a Track M arm.
- Sentry side: each Full/Targeted run executes the Sentry app's configured agents with their own providers. **This is the cost to approve.**
  Choose the cheapest single approved agent, with a bounded `--timeout-ms`.
- The fixture is a disposable directory. Nexus creates its own Sentry projects for it and never touches the operator's three existing projects.
- Nothing is pushed, merged or deployed.

## Report

For each stage: the requests made; every Sentry CLI call (the recorded `sentry-cli-evidence.jsonl`); profiles and revisions; evidence class;
`hashVersion`; the independent hidden checks of the fixture; and any hold with its reason.

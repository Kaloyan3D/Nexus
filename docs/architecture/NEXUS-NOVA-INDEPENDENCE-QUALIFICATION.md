# Nexus Nova Independence — Final Integration Qualification

Run on 2026-11-26 22:34–22:44 UTC (2026-11-27 local) on an isolated development host. Branch `work/nova-integration-qual`, host built from commit `229582b6`. Evidence: [`evidence/nova-independence/qualification/`](evidence/nova-independence/qualification/): `observations.json`, the network recording `request-boundary.jsonl` and its recorder `wiretap.cjs`, the accepted diff `accepted-money-js.diff`, and three screenshots.

## 1. Result

**The independence integration passed on the development host.** One real task ran through native Nova Chat with the real Sentry Lima runtime: Nexus → Sentry → repair → retest → Controller acceptance. Role pins held, and an Engineering Profile change had no effect.

**The accepted code breaks the user's request** (§4), and the Controller reported the result as "clean". The causes are older than the independence work: Nova review (N03, `a67f1170`) and the Sentry repair loop (P2, `2a648a00`). Production stays **NO-GO**.

| Scope item | Result |
| --- | --- |
| `aih-nova-worker` with real Sentry Lima, native Nova Chat | Done |
| One real repair → retest → Controller decision | Done: 1 repair, accepted, 0 operator decisions |
| Repair keeps the original role pins | Shown: identical, with `rolePinsFrom` naming the first task |
| Unrelated Engineering Profile change | No effect on Nova |
| Model, provider, effort, output limit at the request boundary | Verified for the DSH host process; one admission gap (§7) |
| Missing readable Think summaries | Explained for this run: the provider returns them only on some turns (§8) |
| Auxiliary requests | One substitution gap found and fixed (`229582b6`) (§9) |

## 2. Setup

- Host `~/Nexus-Nova-DevHost-qual2`, port 3097, started with `--nova-real`. Only `opencode.ai` and loopback were reachable; every other destination went to a dead proxy.
- A second Sentry broker (runtime 2.0.1, its own guest directory and data root) on the same Lima instance. The review broker and the hosts on 3091, 3094 and 3098 were left running. No gate was decided.
- Fresh clone of the earlier money workspace at its base commit, with the same `splitWeighted` prompt as the earlier run.
- A passive recorder (`wiretap.cjs`) wrapped the host's `fetch`. It stores request controls, reply counts and text lengths, and no headers, keys or prompt, reply or reasoning text.

## 3. The lifecycle

| UTC | Step |
| --- | --- |
| 22:34:40 | Strategy: Simple, chosen by a deterministic rule |
| 22:35:27 | Task passed integrity, unit, security and independent review |
| 22:35:31 | Sentry run started |
| 22:37:00 | Engineering Profile changed (§6) |
| 22:37:29 | Sentry: 2 findings. One actionable, one marked potential duplicate. Candidate accepted into the baseline. Repair cycle 1 started |
| 22:38:52 | Repair passed the same four checks |
| 22:40:38 | Sentry run on the repair: 0 findings. Cycle closed as verified |
| 22:41:23 | Targeted retest of the repaired finding: no longer reproduces |
| 22:41:56 | Evidence-only revalidation of the other finding: no longer reproduces |
| 22:43:40 | Final feature QA: 0 findings. `feature_accepted` |

Sentry recorded `opencode-go` / `muse-spark-1.3-contributor` for its agent runs. The broker plan sets variant `low`. Sentry calls its provider from inside the guest, so the host recorder does not see those calls.

## 4. What the accepted code changed

The request said to keep the existing `assertCents` behaviour for `total`, and "do not modify any existing function".

- The first candidate obeyed: it added `splitWeighted` and changed only the export line of existing code.
- The accepted result **rewrote `assertCents`, `add` and `split`**. `assertCents` now accepts `BigInt` and throws `RangeError` for unsafe integers. `add` now throws on unsafe results.

Why this passed:

1. **The reviewer is never given a task.** `buildReviewInput` in `config/nexus/review.cjs` (since N03, `a67f1170`) sends fixed instructions, two digests and the candidate's files (here all six workspace files). It sends no request and no diff. The reviewer can find defects in the code, but cannot check what was asked or see what changed. **This applies to every Nova review, first tasks included.**
2. **The repair brief also leaves out the request.** `repairBrief` in `config/nexus/sentry-triage.cjs` writes Controller limits, allowed files and Sentry's finding text. The 1,357-character brief had no part of the user's request.
3. **Triage picked the old code.** The finding on the new `splitWeighted` code was classed `potential-duplicate` of a finding on the existing `split` function (same file, nearby lines, same category). Only the `split` finding went to repair.
4. Repair scope is limited by file, not by function, and `src/money.js` was allowed.

I did not change this. It needs an owner decision on two points: how the request and the diff travel into repair and review, and what happens to findings in code the task did not change (repair, report or ask).

## 5. Role pins

- Both tasks record identical pins for all five roles. The repair has `rolePinsFrom` = `nv_f095b3d96458df6db443a20465ccd782`.
- Both session intents record the same worker target: `opencode-go` / `muse-spark-1.3-contributor`, `medium`, 32,768.
- The reviewer pin holds provider and model only. Its effort (`low`) and cap (8,192) come from Nova code and registry data, so a change there would apply to later repairs.
- The final feature task made no model call.

## 6. Engineering Profile isolation

At 22:37:00, while Sentry was running, the host's Engineering Profile changed from OpenCode Go Muse to **Meta Muse** (HTTP 200, still saved after the run). The repair started 29 seconds later. Its requests matched the first task's: same host, model, effort, cap and reviewer. No request went to a Meta host. Only the saved setting changed; no Engineering session used it.

## 7. Request boundary

| Request | Count | Host | Model | Reasoning | Output cap |
| --- | --- | --- | --- | --- | --- |
| Worker turns (task / repair) | 10 / 15 | `opencode.ai` | `muse-spark-1.3-contributor` | `medium`, summary `auto` | 32,768 |
| Independent reviews | 2 | `opencode.ai` | `kimi-k3` | `low` | 8,192 |
| Worker session titles | 2 | `opencode.ai` | `muse-spark-1.3-contributor` | `minimal`, summary `auto` | 4,096 |

- All 29 returned HTTP 200.
- Worker turns and reviews match the journal's model permits one for one (11 and 16). The two titles have no permit.
- DSH session logs record the same worker provider, model, effort and cap.
- The only other attempts were two `api.deepseek.com/models` list requests from DSH's DeepSeek plugin. The dead proxy refused both.

**Admission gap (older than this work, `cba6bc1d`):** each worker permit reserves `min(8192, request cap)` output tokens, but the request allows 32,768. A larger reply would be counted only at settlement. The largest reply here was 3,535 tokens.

## 8. Think summaries

- **Nova shows them.** On a real turn the provider sent 415 characters of summary. DSH stored the block, and the native chat showed it as a "Think" line. The renderer was not modified.
- **Why many blocks are empty, in this run:** the request controls were the same on every worker turn. All 6 turns with 271 or more reasoning tokens returned a readable summary. All 19 turns with 216 or fewer returned none.
- **Same task on both presets** (same first-task prompt, model, effort and cap; repair briefs differ with Sentry's findings):

| Preset | Task sessions | Repair sessions | Readable blocks |
| --- | --- | --- | --- |
| Old `aih-muse` (2 earlier runs) | 1/10, 1/9 | 2/9, 2/8 | 6 of 36 |
| `aih-nova-worker` (this run) | 1/7 | 5/11 | 6 of 18 |

I found no sign that the Nova preset loses summaries. The earlier "0 of 43" may have come from turns with little reasoning. I cannot test that: the earlier evidence kept no reasoning-token counts. The token split is an observation of 25 turns, not a documented provider threshold. The samples are too small to say that either preset gets more summaries.

## 9. Auxiliary requests

DSH mounts two callers: session titles and compaction.

**Gap found and fixed (`229582b6`):** the Nova transport guard checked task requests only. DSH's own callers used the worker route wherever observed, but nothing enforced it. In an offline probe on the pinned host, test-issued auxiliary calls from a bound worker on `zai-direct`, `flash-max-direct` and an undeclared `opencode-go` model reached the provider position. They now fail with `ROUTE_NOT_AUTHORIZED`. An auxiliary call must use the worker's provider and model; DSH still chooses its effort and cap.

- **Titles, real:** worker titles used the worker model on OpenCode Go. The parent chat took a title from the prompt text with no model call.
- **Compaction, offline:** DSH's own `/compact` used the worker provider and model, cap 65,536, no effort set.
- **Compaction, not wire-captured:** with no effort set, the route default would apply. This host's route sets `reasoning: xhigh`.
- **Parent chat:** it uses the Nova preset and is never bound, so the preset plugin refuses every auxiliary call (new test, `b53fd2de`). A live `/compact` there answered "No compactable history yet" and sent nothing.
- Auxiliary calls are not admitted or budgeted by N02.
- The dev-host script now lets real runs reach only `opencode.ai`.

## 10. Tests

Run at `b53fd2de` with no credential and blocked egress, on the pinned DSH 0.2.2-rc.1.

- Nexus suites: **73/73 passed**.
- Real-host suites, on a freshly built test root: **17/17 passed**. The independence suite has 7 groups, one of them new.
- Targeted mutants: **20/20** Node and **7/7** real-host caught, including four new ones for the auxiliary guards.
- Not rerun: the older suites outside this set that the independence report lists as failing before and after.

## 11. Remaining limitations

1. No review receives the request or a diff; repair loses the request too; triage can send repair to unchanged code (§4). **Highest priority.**
2. Admission reserves less output than the request allows (§7).
3. Auxiliary calls are outside admission; compaction effort follows the route default (§9).
4. Reviewer effort and cap are not pinned (§5).
5. Sentry's model calls are attested by Sentry's records and the broker plan, not captured on the wire (§3).
6. Sentry's QA agent uses the same model as the Nova worker, so its QA is not model-independent.
7. One real lifecycle with a single repair, on the Simple strategy. Complex and Parallel were not rerun with real Sentry.
8. Readable reasoning depends on the provider (§8).

## 12. State

- Commits (local only): `229582b6` (fix), `b53fd2de` (test), plus the commit that adds this report.
- No push, merge, production activation or operator decision. The Model Registry refactor was not started. EMv1 and EMv2 are not dependencies of this path.
- My host (3097) and broker are stopped. The broker's guest directory `/tmp/nexus-sentry-ui-mwy4po8d` remains in the Lima guest.

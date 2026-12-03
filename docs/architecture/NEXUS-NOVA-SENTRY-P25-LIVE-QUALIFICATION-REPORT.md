# Nexus Nova × Sentry — P2.5 Live Qualification Report (OpenCode Go · Muse Spark 1.3 Contributor)

Date: 2026-11-21 · Baseline Nexus `777b2ad8`, Sentry runtime `c054f1a` (unmodified, Lima) · one model for both sides: `opencode-go/muse-spark-1.3-contributor` · synthetic fixtures only · not pushed, not merged, production not enabled.

**Outcome: S0, S1 and S2 passed. S3 ran once and is INCOMPLETE: the Nexus → Sentry → Nexus loop ran end to end with real calls, but the Sentry retest produced no verdict and the final QA disagrees with the independent acceptance, so the plan's S3 acceptance criterion "the retest agrees with the independent acceptance" could not be shown. Following the owner's rule, S3 was not repeated.** This is a single-model integration result, not independent-model agreement.

## How the run was authorized and verified

- The owner authorized up to 100% of the Go allowance (recorded in the plan; the USD figures became anomaly tripwires) and then said to use the provided API key and **not** to sign in. The console was therefore not read. **Verified by the provider itself:** one minimal real request (`status: completed`, answered by `muse-spark-1.3-contributor`) proved the key, subscription, model enablement, region and training/privacy consent. **Owner-attested, not verified by this tool:** Extra Usage is off (the owner said so in chat); the remaining allowance is unknown. The key was read only from the owner's `.env` and appears in **0** files of the worktree, the evidence or the console logs.
- Plan digests: S0 ran under `0a9037c00ff1af06`; S1 under `d17ad73f85480c5f`; S2 under that and S3 under `17e9037208071221`. Each change is recorded in the plan (`ownerAuthorization`) and its evidence kept under the digest it ran with.
- **Stages:** the owner wrote S0–S6; the plan defines S0–S3 (see the plan, §0b). No stage was invented; the old S6 drills are dry-run only.
- The per-stage reconciliation against the provider's usage page was **unavailable** (no console): the output factor stayed the labelled assumption 4 and every cost figure below is a **lower bound** (Sentry omits reasoning tokens).

## Results

| Stage | What | Checks | Result |
|---|---|---|---|
| **S0** | one Sentry QA run on the clean control (Q0) | 13/13 | real-provider evidence, identity `opencode-go` / `opencode-go/muse-spark-1.3-contributor`, one agent; 36 turns, input 107,891 + cached 467,006 + output 10,197 tokens (≈ 585k visible), 159 s; **1 false-positive finding** on clean code (recorded, not a failure); **`run status` carries no tokens while a run is active** (measured): the mid-run guard can only cut on the wall clock |
| **S1** | one Sentry QA run on a known defect (Q2, stale cart cache) | 11/12 | usable real evidence; **defect detected** (both findings match, severity `high`/`confirmed` agrees), 0 false positives, 0 decoys; 32 turns, 96,722 + 385,387 + 8,938 tokens, 130 s. The one failed check was the runner's own, stricter than the plan: it looked at the *duplicate* of two findings on the same defect (triage links a duplicate to its primary by design). The plan's S1 criteria hold; the check now picks the best-classified finding and records all of them. S1 was not repeated |
| **S2** | one real Nexus task (Nova Simple on the real DSH host, same model) on Q2 | 12/12 | 10 model requests, all `opencode-go/muse-spark-1.3-contributor`, 23,805 provider-reported tokens, 42 s; changed only `src/cart.js`; **the independent acceptance says the defect is fixed, no regression** (the model's claim and the verdict are kept apart) |
| **S3** | the loop on Q1 (paginator) | 20/20 checks, **criteria incomplete** | baseline scan (177 s): 4 findings, the seeded defect found and triaged *actionable*, 3 false positives · **real Nova repair** (8 requests, 21,925 tokens, only `src/paginate.js`): cycle `verified`, **independent acceptance: fixed** · fresh Sentry scan of the new revision (120 s): usable · **retest: `run.retest` was started once but no verdict came back, and the cause was not captured** · mandatory **final Full QA** (93 s): usable and accepted as evidence · **7 blocking findings, one of which re-reports the already-fixed pagination defect as `outstanding`** → feature acceptance **refused** (real mode never auto-acknowledges) |

Cumulative: visible tokens **2,485,427** (accounted 2,624,762 with the assumed factor), estimated **≈ USD 0.10 (lower bound)**, of which Nexus 45,730 tokens. All 4 stages: no model or provider other than the authorized one (every Sentry run's recorded identity, every Nexus permit), exactly one QA agent, no retry, no fallback, operator Sentry state unchanged, no credential in any evidence.

## What the evidence says, and does not say

1. **The integration works with real calls end to end**: credential injection into the Lima guest, the OpenCode harness reaching OpenCode Go with the authorized model, usage reported, real Nexus execution and repair on the same model, fresh revision-bound scans, a Full Full final QA, and every safety rule that applied.
2. **Real detection quality (single model, 3 seeded defects scanned, 1 clean control):** the seeded defect was found in every scan (S1, S3 baseline); false positives are real (1 on the clean control, 3 of 4 findings in the S3 baseline). The final Full QA flagged the *fixed* code with the same defect title: either the agent misjudged the repaired code or the fix is incomplete in a way the independent acceptance does not test — **not decidable from this evidence**.
3. **S3's retest is the open item.** The runner discarded the retest details when it cleaned up; `run.retest` was issued once and no result was exported. A hold or an uncertain effect would have blocked the final scan, which ran, so this looks like an inconclusive or failed retest run, not an ambiguous start — but that is an inference. The runner now records the cycle result and a ledger snapshot (runs, retests, effects, findings with locations) before cleanup, so a rerun would be explainable.
4. **Token caps:** at the S1 checkpoint the plan's 600k per-run / 3M campaign caps looked too tight for S3 (S0 used ≈ 585k visible), and the owner chose to raise them (8M / 1.5M). In hindsight S3 used 1.47M accounted and the cumulative figure stayed under 3M; the caps are admission limits only (live tokens are invisible), the campaign cap is enforced per stage process and the cumulative figure is reported.
5. **Nexus reported-model comparison was vacuous**: the permit results carry no `reportedModel` in this host, so only the *requested* model is evidenced for Nexus (Nova's own N02 mismatch rule applies when a model is reported). Sentry's identity is evidenced from its own runtime records.

## Decision left to the owner

S3 is not repeated automatically. A single rerun of S3 with the new evidence capture would resolve the retest question (cost ≈ USD 0.06 estimated, ~10 minutes); it is the owner's call because the rule is not to repeat uncertain paid executions.

## Not verified

The remaining allowance and Extra Usage state (owner-attested); the provider's own usage figure per stage (no console); why the S3 retest returned nothing; whether the host's auxiliary-request guard answered anything (the count is not in the evidence); anything about other models.

Evidence: `docs/architecture/evidence/sentry-p25-live/` (per-stage JSON, console logs, reconciliation records, the preflight report); plan and code as committed.

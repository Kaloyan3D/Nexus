# Continuum V3 — paired benchmark, stage 1 (real inference)

2026-11-29. 12 runs: six tasks, each on native Nova (DSH tuned compaction) and on the same plus Continuum V3. Stage 2 has **not** started. Nothing was pushed, merged or activated.

## 1. Verdict

**No improvement was demonstrated. On this evidence Continuum V3 did worse than native.**

| | Native | Continuum |
|---|---|---|
| Independent (hidden) acceptance: tasks passed | **6 / 6** | **5 / 6** |
| Hidden criteria passed | 20 / 20 | 18 / 20 |
| Nova's own acceptance | 4 / 6 | 3 / 6 |
| Constraint violations | 0 | 0 |
| Provider requests | 162 | 177 |
| of which compaction | 54 | 64 |
| Recall calls made by the model | – | **0** |
| Input tokens, total | 2,221,361 | 2,401,071 (**1.08×**) |
| uncached | 779,147 | 1,124,044 (1.44×) |
| cache read | 1,442,214 | 1,277,027 |
| Output tokens | 91,002 | 107,579 |
| Wall-clock, sum of runs | 596 s | 719 s |

**Decision rule, fixed before the runs.** Continuum counts as an improvement only if it passes at least as many instances of every task, strictly more in total, with at most 1.15× native's input. All six pairs count (every run compacted). It fails the first two conditions (the `constraints` task; 5 against 6) and meets the third. **Result: no demonstrated improvement.**

One run per task per arm: differences this size can come from chance. The traces below show two causes that are not chance.

## 2. Every run

None was discarded or repeated. "Nova" is Nova's own verdict; "hidden" is the independent check the worker never saw.

| Task (order run) | Arm | Nova | Hidden | Requests | Compaction | Uncached | Cache read | Output | Seconds |
|---|---|---|---|---|---|---|---|---|---|
| early-rule | native | rejected: reviewer | pass 3/3 | 21 | 2 | 97,898 | 179,856 | 8,428 | 68 |
| early-rule | Continuum | rejected: reviewer | pass 3/3 | 48 | 18 | 335,731 | 331,101 | 32,644 | 213 |
| one-shot-evidence | Continuum | accepted | pass 2/2 | 18 | 8 | 142,202 | 108,093 | 16,382 | 86 |
| one-shot-evidence | native | accepted | pass 2/2 | 23 | 10 | 135,486 | 183,267 | 18,079 | 103 |
| constraints | native | accepted | pass 4/4 | 45 | 21 | 134,286 | 595,210 | 23,193 | 155 |
| constraints | Continuum | **held** | **fail 2/4** | 10 | 4 | 73,313 | 20,759 | 4,235 | 28 |
| test-failures | Continuum | rejected: reviewer | pass 5/5 | 21 | 5 | 131,085 | 118,830 | 11,920 | 76 |
| test-failures | native | rejected: reviewer | pass 5/5 | 22 | 8 | 107,485 | 169,187 | 17,021 | 93 |
| changed-source | native | accepted | pass 3/3 | 24 | 11 | 201,037 | 106,497 | 14,171 | 74 |
| changed-source | Continuum | accepted | pass 3/3 | 45 | 21 | 226,204 | 465,945 | 23,165 | 147 |
| multi-round (Complex) | Continuum | accepted | pass 3/3 | 35 | 8 | 215,509 | 232,299 | 19,233 | 169 |
| multi-round (Complex) | native | accepted | pass 3/3 | 27 | 2 | 102,955 | 208,197 | 10,110 | 103 |

"Compaction" counts compaction requests. No recovery request was made: `recall` was never called. The provider never reported cache writes (unknown for all 339 requests) and did not report cache reads for 58 of them; unknown values are not counted as cache reads.

Nova rejected four runs on its model reviewer's findings, and the hidden check passed all four. The hidden check does not cover what a reviewer may find (in `early-rule`, a rounding edge case), so neither result overrules the other.

## 3. What happened

### 3.1 Continuum made the model redo finished work

The model re-read files it had already read **92 times with Continuum and 11 without**: 49 against 1 in `early-rule`, 17 against 2 in `changed-source`, 26 against 6 in `multi-round`, and none extra in the other three.

The `early-rule` trace shows how. The task says to audit every module. After each compaction, Continuum restated those instructions word for word, with a checkpoint that does not say which audit steps are done and a header saying that where DSH's summary differs, the record is correct. The model then announced that it was starting or resuming the audit ("Audit resuming — listing every module…") and read the modules again. That refilled the context and triggered the next compaction: 18 compaction requests against 2. The native run carried on from DSH's summary ("Found another caller in refund — finishing the audit").

This is the design working as built: "protect the instructions" without "protect the progress" reads like a new assignment. The traces support this strongly, but with one run per arm they do not prove it.

### 3.2 The failed run: a Phase 0 defect, hit in the Continuum arm

In `constraints`, one compaction reply contained a tool call besides its summary, so the stream ended with `tool-calls`. Phase 0's admission code treats only `stop` and `max-tokens` as a finished compaction. It recorded the outcome as unknown, although the provider had answered and reported usage. Nova then held the task, as designed for unknown outcomes, and the worker stopped before changing anything.

- The code is **Phase 0's, the same in both arms.** Native did not draw such a reply in these runs. It is not Continuum's code; whether Continuum's added context made such a reply more likely cannot be told from one case.
- My Phase 0 tests did not cover this ending.
- It is counted as a failure, as recorded. The plan allows repeating a run only for a provider or host failure, with both attempts listed; this qualifies as a host failure. **I did not repeat it.** A repeat could not change the verdict: native passed 6 of 6, so Continuum cannot pass strictly more.

### 3.3 The benchmark itself had two flaws, both mine

1. **The compaction threshold was too low for how this model works.** I set about 20,000 tokens. The model often read 5 to 16 files in one step, which DSH cannot split, so compaction could often only target a small slice and failed with "summary is not smaller than the shadowed content": **35 of 54 attempts native, 31 of 65 with Continuum.** Worker requests reached 38,000 tokens. Both arms spent much of their effort on this.
2. **There was no room to show improvement.** Native passed every hidden criterion. The tasks did not defeat native compaction, even the one-time output: the model kept what it needed.

### 3.4 What did not help here

- **Recall:** offered in every Continuum request, never called. Whether a model notices missing information was the open question; in these six tasks it never asked.
- **Automatic recovery:** 5 recoveries (2 in `early-rule`, 3 in `multi-round`). Their effect cannot be separated out.
- **Edit guard:** no edit was held.
- **Added text:** by estimate, about 10,600 tokens of records and 6,500 of recovered evidence across the arm, under 1% of its input. The cost came from what the model did next, not from the text itself.

## 4. Integrity of the campaign

- **Frozen:** every Continuum file is unchanged from commit `c4dca233`. Both hosts were built from `9c9b0698`; later commits changed only the run driver and the guard, before the first run.
- **Identical arms:** same commit, models, reasoning effort, thresholds, budgets, strategy per task, seed per pair, and fake Sentry. The composed presets differed only by Continuum's rows (checked).
- **Order:** pairs ran back to back, with the first arm alternating by task. One run at a time.
- **Models:** muse-spark-1.3-contributor (workers, compaction, titles; effort medium), kimi-k3 (reviewer, 11 calls), glm-5.3 (Complex orchestrator, 4 calls; with a forced strategy the classifier is not called). All OpenCode Go.
- **Egress:** a guard in each host process allowed only `https://opencode.ai/zen/go/…` and was proven active before every task. All 339 forwarded requests returned HTTP 200. The only blocked attempt was DSH's DeepSeek model listing (a GET). The pay-as-you-go Zen paths and every other provider were refused. The guard never stopped the campaign.
- **Key:** read by name by the host start script; not found in the evidence, host logs or run records.

### Changes made to run it (benchmark hosts only)

- **Budgets, as you authorized:** 2,000 requests and 200 million tokens per task; worker up to 150 million; orchestrator 4 million; reviewer 2 million; repair 100 million; 60 minutes per worker session. This needed an optional ceiling in the router's policy, because the worker share was capped in code at 1.2 million. Without the profile, defaults and the policy digest are unchanged.
- **Strategy:** forced per task (`bench-force-simple`, `bench-force-complex`) so both arms of a pair use the same one.
- **Deviation from the plan, decided before any real run:** the plan used provider mode for the five simple tasks. That mode's only check requires an `add.js` file, so Nova would have rejected every task. All tasks ran in simulated-Sentry mode: real inference, fake Sentry.

## 5. Subscription usage

- **Used:** 339 requests; 4,622,432 input tokens (of which 2,719,241 reported as cache reads) and 198,581 output tokens. This includes titles, which Nova records but does not budget.
- **Allowance:** the API sent **no usage, quota or rate-limit headers**, so I cannot say how much of your allowance this used or what remains. No limit was reached. Please check the OpenCode console.
- **Overage:** I could not see your account's overage setting. I relied on your earlier statement that extra usage is off. The guard blocks other paid APIs and stops on an exhausted-allowance reply, but it cannot see billing that OpenCode applies to successful requests.

## 6. Recommendation before stage 2

**Do not run stage 2 with this setup.** It would mostly measure the same two problems.

1. **Fix the Phase 0 defect:** a compaction that ends in `tool-calls` has finished. Add the missing test. It affects both arms.
2. **Change Continuum so a restatement cannot read as a new assignment:** restate constraints and current guidance, not the whole brief, where DSH's summary follows it; state recorded progress, such as files already read and changed; say to continue, not restart; drop the claim that the record outranks the summary about progress. Whether this works needs a new real test; this stage cannot show it.
3. **Repair the benchmark:** raise the threshold so that a batch of parallel reads can be compacted (for example 50,000–60,000, tested on both arms first) with larger repositories, and add tasks native actually fails.
4. Then run a new stage 1 with new seeds, as a new frozen version. These results stay on record.

If the goal is only a competitive entry soon, native compaction is the better choice today. Keep `nova-continuum.enabled` off.

## 7. Evidence

`docs/architecture/evidence/continuum-v3/stage1/`: `results.jsonl` (one record per run; no file content), `diagnosis.json` (compaction and re-read counts from the saved sessions), `progress.log`. Harness: `tests/live/continuum-bench/` on branch `work/continuum-stage1`.

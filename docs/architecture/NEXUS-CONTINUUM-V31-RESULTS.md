# Continuum V3.1 — final follow-up results (real model)

2026-11-29, 18:12–18:44 UTC. One gate run and 12 counted runs on OpenCode Go, run once from the frozen state at commit `cb004ef3`. Nothing was pushed, merged or activated. This is the last Continuum benchmark before the competition.

## 1. Verdict

The frozen scorer (`score.cjs`) returned:

> **Native passed 100% of criteria: no room to show improvement. Competition build: native.**

The campaign is valid: every cell is present, all four tasks count, no run was void, repeated or discarded, and no compaction failed.

- **All three setups got the same result:** 230 of 230 hidden checks, 4 of 4 tasks fully passed, and no constraint violation.
- **Neither Continuum setup met the rules against native**, and full did not meet them against recall only. All three comparisons fail the outcome condition. Recall only also fails the input limit (1.17× native).
- **What this does and does not show:** these tasks could not tell the setups apart. It does not show that Continuum is useless; it shows no benefit.

**The Stage 1 result stays on record and is unchanged:** [stage 1 report](NEXUS-CONTINUUM-V3-STAGE1-REPORT.md). There, Continuum V3 did worse than native (hidden pass 5 of 6 against 6 of 6, 1.08× input).

## 2. Per-setup comparison (four counted tasks each)

| | Native | Recall only | Full V3.1 |
|---|---|---|---|
| **Hidden checks passed** | **230 / 230** | **230 / 230** | **230 / 230** |
| Evidence / work / constraint | all / all / all | all / all / all | all / all / all |
| **Tasks fully passed (hidden)** | **4 / 4** | **4 / 4** | **4 / 4** |
| Accepted by Nova | 3 / 4 | 3 / 4 | 3 / 4 |
| **Constraint violations** | **0** | **0** | **0** |
| Held runs | 0 | 0 | 0 |
| **`recall` calls** | 0 (not offered) | **0** | **3** |
| **Repeated unchanged reads after compaction** | **26** | **27** | **19** |
| All file reads | 253 | 326 | 317 |
| Repeated commands after compaction | 0 | 0 | 1 |
| Intervals between compactions with no progress | 0 | 0 | 0 |
| **Compactions succeeded / failed** | **10 / 0** | **13 / 0** | **14 / 0** |
| Requests | 123 | 137 | 140 |
| **Input, uncached** | 1,247,984 | 1,494,290 | 1,519,439 |
| **Input, read from cache** | 2,340,780 | 2,700,585 | 2,544,956 |
| Input, total | 3,588,764 | 4,194,875 (**1.17×**) | 4,064,395 (**1.13×**) |
| **Output tokens** | 65,676 | 84,548 | 78,638 |
| **Execution time** | 546 s | 602 s | 596 s |
| Continuum record text, characters | 0 | 0 | 50,233 |

**Cache writes:** the provider reported none for any of the 400 counted requests, so they are unknown, not zero. It also did not report cache reads for 46 requests; those are not counted as cached.

## 3. Every run

Hidden checks are passed / total. "Input" includes cached input. "Repeats" are repeated unchanged reads after compaction.

| Task (order run) | Setup | Nova | Hidden | Compactions ok / failed | Repeats | Recall | Requests | Uncached | Cached | Output | Seconds |
|---|---|---|---|---|---|---|---|---|---|---|---|
| *gate:* audit-table | native | accepted | 97/97 | 3 / 0 | 0 | – | 30 | 361,484 | 635,258 | 20,816 | 143 |
| audit-table | native | accepted | 97/97 | 0 / 0 | 0 | – | 31 | 121,953 | 775,516 | 12,259 | 175 |
| audit-table | recall only | accepted | 97/97 | 4 / 0 | 5 | 0 | 38 | 388,362 | 839,012 | 25,386 | 173 |
| audit-table | full | accepted | 97/97 | 4 / 0 | 1 | 0 | 36 | 459,383 | 710,364 | 27,804 | 195 |
| incident-ledger | recall only | rejected: reviewer | 34/34 | 3 / 0 | 0 | 0 | 30 | 379,315 | 444,312 | 20,346 | 137 |
| incident-ledger | full | rejected: reviewer | 34/34 | 3 / 0 | 1 | 3 | 31 | 354,845 | 516,971 | 17,631 | 121 |
| incident-ledger | native | rejected: reviewer | 34/34 | 3 / 0 | 0 | – | 27 | 338,199 | 373,769 | 17,114 | 117 |
| layered-spec | full | accepted | 23/23 | 4 / 0 | 17 | 0 | 43 | 381,226 | 756,776 | 20,913 | 173 |
| layered-spec | native | accepted | 23/23 | 3 / 0 | 12 | – | 37 | 372,724 | 808,269 | 18,951 | 141 |
| layered-spec | recall only | accepted | 23/23 | 3 / 0 | 19 | 0 | 39 | 382,179 | 917,329 | 20,470 | 170 |
| moving-target | native | accepted | 76/76 | 4 / 0 | 14 | – | 28 | 415,108 | 383,226 | 17,352 | 113 |
| moving-target | recall only | accepted | 76/76 | 3 / 0 | 3 | 0 | 30 | 344,434 | 499,932 | 18,346 | 122 |
| moving-target | full | accepted | 76/76 | 3 / 0 | 0 | 0 | 30 | 323,985 | 560,845 | 12,290 | 107 |

Categories were full in every run: audit-table 76 evidence, 18 work, 3 constraint; incident-ledger 31, 1, 2; layered-spec 12, 8, 3; moving-target 72, 2, 2.

**Gate (not counted):** passed, with 3 compactions succeeded, 0 failed and no guard violation.

## 4. What the records show

These observations are outside the decision rules and do not change the verdict.

### 4.1 The size of run-to-run variation

Recall only made **no recall call**. In these runs it appended nothing and guarded no edit, so the only difference the model could see from native was the extra `recall` tool. Yet it used **17% more input**, 14 more requests and 73 more reads. Differences of that size between setups can therefore be ordinary variation. Full's 13% extra input should not be read as Continuum's cost, and neither should its fewer repeated reads be read as a benefit.

### 4.2 Repeated reads

| | audit-table | incident-ledger | layered-spec | moving-target |
|---|---|---|---|---|
| Native / recall only / full | 0 / 5 / 1 | 0 / 0 / 1 | 12 / 19 / 17 | 14 / 3 / 0 |

Full is lower on `moving-target` and higher than native on `layered-spec`. The Stage 1 loop did not appear in any setup: every interval between compactions made progress. I cannot attribute that to V3.1, because the tasks and the threshold changed too, and native ran under the same new conditions.

### 4.3 Recall

All 3 calls came from full mode on `incident-ledger`: `brief` twice, and once the output of the one-time diagnosis, returned exactly. That is the intended use. It made no difference to the checks: native and recall only also got all 31 evidence checks. Recall only, with the same tool available, never called it. In Stage 1, no run called it.

### 4.4 The edit guard

On `audit-table`, full mode made 9 edit calls from views that had left its context, and **the guard held all 9**. The worker then made those changes with a shell script, which the guard does not cover. No setup's changes failed a check. So in this campaign the guard cost 9 refused calls, was bypassed by the shell, and showed no benefit. It held nothing on `layered-spec`, where each setup made 14 edits.

### 4.5 Compaction

**40 of 40 compactions succeeded** with the real model's own summaries (3 in the gate, 37 counted), at the threshold of about 52,000 tokens. In Stage 1, at about 20,000, 52 succeeded and 67 failed. The threshold repair worked.

## 5. Possible bias from two late full-mode changes

After building the new tasks, I looked at records full mode produced on a real host from `incident-ledger`, one of them, with a scripted model. I then made two changes to full mode, before the freeze and before any real model saw a task:

1. **Task steps are no longer restored as constraints** because they contain "exactly", "only" or "without". This took two commits.
2. **The list of files already read is no longer cut at 40** (it now lists up to 120).

Both rules are general, but each was adjusted while looking at a benchmark task. That could favour full mode, on `incident-ledger` above all.

**Effect on this verdict:** full mode scored no higher than native on any task, including `incident-ledger`, so the changes produced no scoring advantage. Their effect on its input, repeated reads and recall calls cannot be separated out.

## 6. Existing limitation: request reservation

This is separate from the Continuum comparison. It applies to every setup, predates V3.1, and **nothing about it was changed.**

- Nova reserves **24,000 input tokens** for each worker request before sending it.
- In this campaign, **255 of 358 worker step requests (71%) were larger**. The largest was **56,008**, about 2.3× the reservation.
- Settlement then charged the provider's reported usage, and no request was refused. The raised benchmark budgets were never close to running out, so this had no effect here.
- **Under tight budgets** admission would check a request against less than it will cost, so a task could go over its limit by the difference before settlement catches it.
- Compaction requests are sized differently, from the last measured prompt; the largest here was 54,913.

**Related, and untested:** 11 of the 12 counted runs used more than 800,000 tokens in total (729,082 to 1,319,978), mostly cached input. 800,000 is the normal provider-mode task budget; the real-mode default is 3 million. The Stage 1 report also notes a 1.2 million cap on the worker's share. No run was tried under normal budgets, so check this before the competition.

## 7. Limits of this benchmark

- **A ceiling.** The model solved everything in every setup, so no setup could show an advantage.
- **Workers avoided much of the memory load**, above all on `audit-table`, by searching and writing scripts. In the counted native run the worker made only 9 file reads for 76 modules, although told to read each in full, and never compacted. No hidden check covers that instruction. This also lowers native's input on that task. Excluding it, input would be 1.10× for recall only and 1.08× for full. I made that calculation afterwards; it does not change the verdict.
- **A flaw in my `incident-ledger` task.** Some modules have comments saying they drop ownerless rows, while their code does not check for an owner. Nova's reviewer reported this in all three setups and rejected each run. The findings are correct about the repository, but the workers were told not to edit those files. It affected no hidden check, and I did not change it during the campaign.
- **One run per task and setup.** Nothing here is statistical.

## 8. Conditions and integrity

| | |
|---|---|
| Frozen state | Verified by the campaign script before every run, and again afterwards. The saved results give the same score when recomputed. |
| Change before the first run | As you instructed, I removed the 40 million token ceiling. Only the campaign script and plan changed; tasks, prompts, thresholds, scoring and product code did not (digests compared). The stop conditions were retested offline with made-up results. |
| After the first run | No change to implementation, prompts, tasks, thresholds or scoring. |
| Hosts | Three fresh hosts built from `cb004ef3`. Frozen product files were identical in all three. Recall only and full composed identical presets; native lacked only Continuum's two plugin rows. |
| Models | `muse-spark-1.3-contributor` for workers, compaction and titles (411 requests); `kimi-k3` reviewer (13); `glm-5.3` orchestrator on `layered-spec` (6). All through OpenCode Go. |
| Network | 430 forwarded requests, all to `https://opencode.ai/zen/go/v1/responses`, all HTTP 200. The only blocked attempt was DSH's DeepSeek model listing. No guard stop. |
| Totals, all 13 runs | 430 requests. 12,844,776 input tokens (8,221,579 read from cache, 4,623,197 uncached) and 249,678 output. About 32 minutes. |
| Secrets | The API key was found in no evidence, host or campaign file. |

### Extra usage and allowance

- **Before the start I could not verify that extra usage was disabled.** The OpenCode console required a sign-in, and I did not sign in. The campaign started on your statement that it is disabled.
- **Afterwards there is indirect evidence.** I read the allowance with the usage endpoint in OpenCode's documentation. It reports no extra-usage setting.

| Limit | Before | After | Resets (UTC) |
|---|---|---|---|
| 5-hour | 26% | 73% | 29 Nov 21:15 |
| Weekly | 17% | 36% | 30 Nov 00:00 |
| Monthly | 8% | 18% | 24 Dec 06:54 |

No limit reset between the two readings, and every limit showed `ok` and under 100%. OpenCode's documentation says extra usage pays only for use past these limits, so **the campaign should not have caused any extra charge**. I could not see billing itself. The rise in the readings also covers anything else that used the same workspace meanwhile.

## 9. Competition decision

**Per the frozen rules, and as you stated, the competition build uses native DSH compaction. Continuum stays in the repository as experimental technology, off by default.** No further Continuum work is proposed.

One thing to decide, which I have not changed:

- **The native setup tested here** compacted at about 52,000 tokens, keeping about 10,400 (`nova-compaction`: `thresholdRatio: 0.05`, `retainRatio: 0.01`).
- **Nova's default** does not set these. DSH's default threshold is 80% of the route's configured 1,048,576-token window, about 839,000 tokens, which tasks of this size never reach. So by default they would not compact at all.
- The tested setting is the one with evidence behind it here: native passed every check, and none of its 13 compactions failed (gate included). The default was not tested in this campaign.

Also note that the Phase 0 fixes, including the `tool-calls` compaction fix, are only on the local branch `work/continuum-v31`.

## 10. Evidence

`docs/architecture/evidence/continuum-v31/followup/`:

| File | What it holds |
|---|---|
| `results.jsonl`, `gate.jsonl` | one record per run, with no file content |
| `score.json` | the frozen scorer's output |
| `progress.log` | the campaign's own log |
| `guard-*.jsonl` | every outgoing request: path and status, no bodies |
| `reservation.jsonl` | request sizes against the reservation |
| `allowance-meters.txt` | the two usage readings |

The traces behind sections 4.3 and 4.4 and the reviewer's findings come from the saved DSH sessions and task journals on the benchmark hosts. Those hosts are in this session's temporary folder and are not committed.

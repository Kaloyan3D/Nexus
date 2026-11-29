# Continuum V3.1 — corrective iteration and proposed follow-up

> **Update:** the follow-up proposed here was approved and run. See [the results](NEXUS-CONTINUUM-V31-RESULTS.md). The text below is as written before the run.

2026-11-29. Branch `work/continuum-v31`, local only. **All work was offline: no model was called.** Stage 2 was not started. Nothing was pushed, merged or activated. Continuum stays off by default.

## 1. Where this stands

- Both fixes and the benchmark preparation are done.
- **No improvement has been shown.** The negative Stage 1 result stands. Nothing below shows that V3.1 does better with a real model; only the proposed follow-up can.
- I ask you to approve, change or reject one small follow-up (section 9).

## 2. Phase 0 fix: a compaction ending in `tool-calls`

Before, such a reply was recorded as an unknown outcome, so Nova held the task. DSH would also have accepted its text as the summary. That happened in Stage 1: 76 characters of "Auditing every src module…" would have replaced the previous summary.

The four things are now separate:

| Question | Answer for this reply |
|---|---|
| Did the provider finish the inference? | Yes. `stop`, `max-tokens` and `tool-calls` are all finished. |
| Usage settlement | Charged with the reported usage. The task is not held. |
| Is it a valid summary? | **No.** DSH receives an error (`NEXUS_INVALID_SUMMARY`) and keeps the context as it was. |
| The unexpected tool call | **Not run.** Counted and logged. |

A reply containing a tool call is refused as a summary even if it ends with `stop`. Regression tests cover both endings with a spy tool, and check that the next turn works. Mutants: 5 of 5 caught.

## 3. Why Stage 1 looped

Measured from the saved Stage 1 sessions (`evidence/continuum-v3/stage1/continuity.json`). A repeat is a read of lines already read, with the file unchanged and a compaction in between.

| Six runs per arm | Native | Continuum V3 |
|---|---|---|
| Compactions succeeded / failed | 19 / 35 | 33 / 32 |
| Reads | 122 | 212 |
| **Repeated unchanged reads after compaction** | **19** | **112** |
| Repeated commands after compaction | 0 | 0 |
| Intervals between compactions with no progress | 3 of 13 | 18 of 27 |
| Record text added, characters | 0 | 42,265 |

(This counts more strictly than the "92 against 11" in the Stage 1 report.)

The traces support your hypothesis. After each compaction V3 restated the whole task and said its record outranked DSH's summary. Its checkpoint did not say what had been done. The model announced it was starting the audit and read the files again. DSH's own summaries already tracked progress well, listing which files were audited and which were not, and V3 told the model to trust them less. One run per arm cannot prove cause.

## 4. What V3.1 changes

After a compaction, full mode appends one message. It says the worker is **continuing** work already under way, and that DSH's summary above remains the account of progress.

| Memory | What the message holds | Source |
|---|---|---|
| Task | Only the constraint sentences that are no longer anywhere in context, word for word; the newest Controller guidance if it left context; the task's first line only if even that is gone | Controller instructions, journal |
| Evidence | A failing command's unresolved output; ids of earlier output that reading again cannot reproduce | Session log |
| Execution | Files read and whether each is unchanged or changed since; files edited; commands run and how the last run ended; Controller phase, orchestrator rounds and verdict; the worker's own todo list, **labelled unverified** | Tool records, journal |

- A recorded read or command is stated as something that happened, never as finished work. "Ended without an error" is stated as not being proof that anything passed.
- The whole instructions are no longer restated. `recall {"page":"brief"}` returns them exactly.
- Nothing inside an untrusted-evidence fence can become a constraint. This is tested against the Controller's real repair task with hostile finding text.
- Re-reading is never blocked.
- No model call, embedding or new architecture was added.

**Which sentences count as constraints is a fixed wording rule.** Checking records on a real host with one of the new memory tasks showed two flaws:

- **The rule restored task steps** such as "First run the diagnosis, exactly once" and "Then review every module…", because they contain "exactly", "only" or "without". That is the restated assignment again, and could start a second diagnosis run or a second full read. Now "only", "exactly", "without", "at most" and "at least" do not count in a sentence that opens as a step. Words that forbid or require still do. On that task, the final record restores only its `CONSTRAINTS:` line.
- **The list of files already read stopped at 40** ("+22 more"). It now lists up to 120.

I made these changes **after seeing records from the new task set**, though before any model saw it. The rule is general, but it was adjusted with one of those tasks in view, which could favour full mode in the follow-up. The changes affect full mode only.

**The rule remains imperfect:**

- A step that also says "keep … unchanged" is still restored whole.
- A restored "Do not run it again." loses what "it" refers to. The command list shows what was run.
- It can miss a constraint worded unusually.

## 5. The three configurations

| | Setting | What runs |
|---|---|---|
| A. Native | `nova-continuum.enabled: false` | DSH compaction only |
| B. Recall only | `enabled: true`, `mode: recall-only` | exact `recall`, journalled digests, pruner protection. **Appends nothing; guards no edit.** |
| C. Full V3.1 | `enabled: true`, `mode: full` | B, plus the record, automatic recovery and the edit guard |

B and C compose identical presets and differ only in runtime settings (tested). With Continuum off, the composed presets are Phase 0's, byte for byte.

## 6. Verification

| Check | Result |
|---|---|
| Continuum tests | 10 groups pass; 48 of 48 mutants caught on the final code |
| Phase 0 tests | 9 groups pass; 5 of 5 mutants for the new fix caught |
| Benchmark tests | 5 groups pass: task validity, each hidden check, decision rules, continuity measures, freeze |
| Real pinned host, model intercepted | Native, recall only and full, each through Simple, Complex and Parallel: **9 of 9 accepted**, no held task, protected file untouched |
| Nexus tests | 78 of 78 |
| Real-host suites | 17 of 17 |
| Related suites / PowerShell suites | 52 of 70 / 28 of 46, the same counts as the Phase 0 baseline |

On the real host:

- **Full mode:** in every worker request after a compaction, the constraint was present and the continuation stated. The largest record in these runs was 1,510 characters, and none claimed to outrank the summary.
- **Recall:** exact in both Continuum arms, including `brief`. Edit holds and automatic recovery happened only in full mode.
- **Recall only:** added nothing to context.
- **Saved sessions:** DSH's durable-read rule refuses none of their messages.

About these runs:

- Native and recall-only runs used commit `7effddd8`. Full runs used the final record code (`d663577d`); the two differ only in a file that only full mode uses.
- **First regression pass:** I started it without PowerShell on the path, which caused 13 failures. The benchmark test also failed, correctly, because I had not refrozen after the record fixes. All 14 passed on rerun.
- The regression lanes ran before the last one-line record change. The Continuum, Phase 0 and benchmark tests, the full-mode host runs and the full-mode replays were repeated after it.

## 7. Offline comparison

39 recorded long sessions (10,814 requests) were replayed through the real DSH loop with the product modules, at 30k, 50k and 100k tokens. Recall only and full V3.1 were rerun. The native and DSH-tool arms run only DSH code, so their earlier results are reused. No run failed, lost an original or hit an integrity failure. All 458 sampled recalls in each recall arm were byte-exact.

At 50k:

| Arm | Input, % of no compaction | Needed lines missing if the model does not ask | Of what was missing, recovered exactly if it does ask | Record text added (tokens) |
|---|---|---|---|---|
| Native DSH compaction | 15.9 | 42.4% | 25.5% | 0 |
| **Recall only** | 15.9 | 42.7% | 94.8% | 0 |
| Full V3 (previous) | 16.9 | 42.3% | 95.0% | 1.48M |
| **Full V3.1** | 16.4 | 43.6% | 95.1% | 0.71M |
| DSH's own session-event tools | 15.7 | 45.1% | 82.6% | 0 |

- **V3.1 adds about half the record text V3 did**, at all three thresholds. If the model never asks, full mode's input over native is **+5% at 30k, +3% at 50k and +2% at 100k** (+10%, +8% and +5% if it asks whenever it can).
- **The recovery gain comes from recall and pruner protection.** Recall only matches full mode: 93.5–94.8% against 93.4–95.1%.
- **If the model does not ask, no arm is meaningfully better.** Full V3.1 misses slightly more than V3 at 30k (54.7% against 52.6%) and 50k (43.6% against 42.3%), as expected with a shorter record.
- Full V3.1 keeps every sentence its own wording rule picks in front of the model; native keeps almost none of them word for word. This only shows that restoring works. The rule marks its own homework, and native's summary can carry a constraint in other words.
- **A replay cannot show behaviour.** It cannot show whether V3.1 stops the repeat loop, or whether the model will ever call `recall`. **In Stage 1 it called it zero times.** If that holds, the recall advantage above is worth nothing in practice, and recall only should behave like native.

### Do the record and automatic recovery earn their cost?

**Offline, no.** Share of needed lines missing at 30k / 50k / 100k, when the model does not ask:

| | 30k | 50k | 100k |
|---|---|---|---|
| Native | 53.7% | 42.4% | 30.8% |
| Recall only | 53.9% | 42.7% | 30.7% |
| Record, without automatic recovery | 56.3% | 45.3% | 30.6% |
| Full V3.1 (record and recovery) | 54.7% | 43.6% | 28.6% |

- The record alone loses more than native at 30k and 50k, most likely because its text brings the next compaction sooner.
- Automatic recovery wins back 1.6–2.0 points. That leaves full mode worse than native at 30k and 50k, and 2.2 points better at 100k.
- Only **2–5% of automatic recoveries** were used within the next 20 requests (about 574k tokens of recovered text at 50k, when the model also asks).
- Exact recovery does not improve over recall only.
- The edit guard, observing only, would have held 14 of 508 edits at 50k. A replay cannot tell whether any of those holds would have prevented a mistake.

The one thing left in their favour is what a replay cannot measure: whether the continuation message changes how the model behaves after compaction. The follow-up's comparison of full mode with recall only tests exactly that.


## 8. Repaired benchmark

### 8.1 Compaction threshold

The replays below run real tool batches through the real DSH loop, token meter, pruner and compaction engine. The summary is simulated at the size real ones had.

| Threshold / retained (tokens) | Stage 1 batches joined into one long session (about 390k tokens of tool output): compactions succeeded / failed |
|---|---|
| about 20,000 / 4,200 | 25 / 87 (78% failed) |
| 35,000 / 4,200 | 16 / 0 |
| **52,428 / 10,485 (chosen)** | 11 / 0 |
| 57,671 / 10,485 | 9 / 0 |

- **The replay reproduces the problem.** On the Stage 1 sessions taken one by one at 20k, 86% of compactions failed; the real figure was 65%. It is a mechanical model, not an exact one. At 35k and above those short sessions never compact.
- **A full read of each new task:** 9 compactions, 0 failed.
- **Real intercepted host** at the chosen setting, with a scripted worker reading all 70 modules of one memory task: in each of the three arms 2 compactions succeeded and 0 failed. The largest request was about 52k tokens, and Nova refused none. This checked the mechanics, not the task, so those runs end "failed".
- **Still unproven:** that compaction succeeds with the real model's own summaries. The follow-up's gate run checks that first.
- Nova reserves 24,000 input tokens per request, so a 52k request is under-reserved; settlement charges the actual usage. This predates V3.1 (Stage 1 reached 38k) and I did not change it.

### 8.2 Harder tasks

The six Stage 1 tasks are unchanged and kept as regression cases. Four new tasks were designed around what a long task must remember, before any model saw them. None was chosen for how a model does on it.

| Task | What must be remembered | Hidden checks (evidence / work / constraint) | Size to read |
|---|---|---|---|
| `audit-table` | an owner and a retry count from each of 76 modules, each worded differently | 76 / 18 / 3 | ~111k tokens |
| `incident-ledger` | 30 anomalies printed only once, applied after reviewing 70 modules | 31 / 1 / 2 | ~102k |
| `layered-spec` (Complex) | three rule documents with precedence, implemented after auditing 68 modules | 12 / 8 / 3 | ~98k |
| `moving-target` | tiers of 72 modules, 14 of which a migration rewrites after the review | 72 / 2 / 2 | ~104k |

- Every task fails untouched, passes with its reference solution, and is identical for the same seed.
- Each check was tested to fail for its own defect only, including a stale value.
- Reading any file stays under the 8,192 characters at which DSH's pruner cuts a result. My first version exceeded it and would have tested the pruner instead.
- A capable model may answer some questions by searching rather than reading. That is legitimate, but lowers the memory load.
- If native passes 95% or more of the checks, the rules report that there is no room to show improvement.

### 8.3 Measures and freeze

Each run reports every check by category, constraint violations, compaction successes and failures, repeated unchanged reads and commands after compaction, progress between compactions, record size, recall calls, tokens by class, requests and time.

`freeze.json` holds digests of the harness, decision rules, plan and product code, plus each seed's repository and prompt. The campaign script checks them before every run. I exercised its gate, arm order, stop conditions and scoring offline with made-up results.

## 9. Proposed follow-up (not run)

**One gate run, then 12 counted runs.** Details: `tests/live/continuum-bench/plan-v31.json`.

1. **Gate (not counted):** native, `audit-table`. Continue only if at least 2 compactions succeed, at most 20% of attempts fail, and the egress guard reports no violation.
2. **Campaign:** 4 memory tasks × 3 arms × 1 seed, with the arm order rotating. Same models and simulated-Sentry mode as Stage 1. OpenCode Go only, with no paid fallback, purchase or overage.
3. **Budgets:** the same raised limits as Stage 1, on the benchmark hosts only. You approved them for Stage 1, so please confirm them for this run too.

**Estimate, a projection and not a measurement:** 0.8–2.0 million input tokens per run, counting cached ones; **10–26 million in total** (Stage 1 used 4.6 million), over about 1–2 hours. No new run starts after 40 million. OpenCode Go sends no usage headers, so please check your console before and after, and confirm extra usage is off.

**Decision rules, applied by `score.cjs`.** An arm counts as a meaningful improvement over native only if **all** of these hold:

- the average share of checks passed is at least 5 points higher, or it fully passes more tasks without a lower average;
- no category is more than 2 points lower;
- it has no more constraint violations;
- it uses at most 1.15× the input tokens, cached ones included;
- it has no more held runs;
- its repeated unchanged reads after compaction are at most 1.5× native's, or native's plus 5.

The competition build is **native unless an arm meets this**. Full mode is chosen over recall only if it also meets the rule against recall only. The campaign gives no conclusion if a run is missing, fewer than 3 tasks compacted, or more than 20% of any arm's compactions fail.

**What it can show:** with one run per cell, a direction, not statistics. A 5-point margin could come from chance.

**What I need from you:** approval of this plan, or changes to it. If you would rather spend nothing more, the evidence so far supports building with native compaction and keeping Continuum off.

## 10. Where things are

| | |
|---|---|
| Product | `config/nexus/continuum-records.cjs`, `nova-continuum.cjs`, `continuum-settings.cjs`; Phase 0 fix in `nova-simple.cjs` |
| Tests | `tests/NexusNovaContinuum.Tests.cjs`, `tests/NexusNovaPhase0.Tests.cjs`, `tests/NexusContinuumBench.Tests.cjs` |
| Benchmark | `tests/live/continuum-bench/` (the README has the setup steps) |
| Evidence | `docs/architecture/evidence/continuum-v31/` |

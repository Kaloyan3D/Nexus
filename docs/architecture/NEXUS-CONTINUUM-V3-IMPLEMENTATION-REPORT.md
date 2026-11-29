# Nexus Continuum V3: hybrid context management

Branch `work/nova-continuum-v3` (local only), from the Phase 0 baseline plus the prototype's experiment files. No real inference, nothing pushed or merged, no budget changed. Off by default.

## 1. Verdict

| Question | Answer |
|---|---|
| Can Nova compact long tasks with native DSH while Continuum keeps the Controller's instructions and recovers earlier evidence? | **Yes**, in tests and on a real pinned host (Simple, Complex, Parallel) with a scripted model. |
| Is there an offline improvement over native DSH? | **Yes for exact recovery of evidence. No meaningful one for missed dependencies.** |
| Is it at comparable token cost? | **Close at high thresholds, not at low ones:** +2.6% input at 100k, +6% at 50k, +12% at 30k. |
| Is task success or information preservation with a real model improved? | **Not demonstrated.** It cannot be shown offline. |
| Is the definition of done met? | **The mechanism, yes. "Demonstrate an actual improvement over native DSH", only for recoverability.** The rest needs the paired real benchmark, which needs your approval. |

**Recommendation:** keep it behind the flag, and approve stage 1 of the benchmark (section 8) if you want the question answered. Do not activate it in production.

## 2. What was built

| Requirement | Implementation |
|---|---|
| DSH keeps compaction | Continuum removes nothing from context. There is no demotion engine, no tiers and no second loop. |
| Context Pages | An index derived from the session log: call, result, digest, tool and target, version as the session saw it, outcome, availability (in context, pruned, compacted), freshness. No content is copied. |
| Protected context | After a compaction, the Controller's instructions that left context are restated **verbatim**, once: the session's brief, the **current** guidance, the journal objective if the brief lacks it, and the latest unresolved failure. Superseded guidance is not restated. Nothing is repeated while it is still in context. It is sent as a user-level message, never as a system prompt. |
| Controller checkpoint | Built from the task journal (state, attempt, orchestrator plan and decisions, observed commands, verdicts) and recorded operations. No model call. At most 1,800 characters, only after a compaction, only when changed. |
| Recall | `recall` by page id, with `lines` or `pattern`, or a search of this session's out-of-context output. Digest-checked, labelled current, historical or unknown. |
| Integrity across restarts | At each compaction the digests of what left context are recorded in the hash-chained task journal. A mismatch is refused. |
| Version validation | A file is compared with its content when it was read; after a restart, a read's numbered lines are compared with the file. Command output is always labelled historical. |
| Edit guard | When your view of a file left context, or the file no longer matches anything seen, `edit` needs a current read containing the old text, and `write` needs a current whole-file view. |
| Dependency recovery (B) | A failed command or a call naming a file recovers at most 2 items per step (2,500 tokens), only if the file is unchanged; with line numbers, only a ±30-line window. |
| Controller recovery (C) | New Controller guidance naming files, including the message arriving with the request. |
| Recall pruning | A guard beside DSH's pruner leaves the newest recall replies whole for 2 steps, up to 32,000 characters. Everything else is pruned as DSH does it. |
| Thresholds | `nova-compaction` passes DSH's own keys to the Nova preset, with or without Continuum. No threshold is built in. |
| Accounting | Phase 0's admission and records, plus per-step `recallRelated` and estimated tokens added. Unknown provider fields stay unknown. |

Enable in `data/nexus-settings.yaml`, then recompose the presets and restart:

```yaml
nova-continuum:
  enabled: true
nova-compaction:        # optional; DSH's keys
  thresholdRatio: 0.019
  retainRatio: 0.004
```

With neither key, the composed presets are **byte for byte** Phase 0's (tested). Product changes outside the five new modules: `nova-simple.cjs` (binding, recall gate, edit guard, overhead record), the dev composition, the preset composer and the preset closure list.

Not built: nothing for native UI beyond DSH's own session history.

## 3. Verification

- **Integration tests:** 8 groups in `tests/NexusNovaContinuum.Tests.cjs`, with a real Nova task, journal, admission and tool gate; the real DSH loop, compaction engine and pruner; both preset plugins; real files.
- **Mutation check:** 31 of 31 caught, with the baseline verified first. One further mutant was removed because it cannot change behaviour.
- **Real pinned host:** Simple, Complex (two orchestrator rounds) and Parallel (two isolated workers), each with Continuum off and on, with the final code: **all six accepted**. DSH compacted as often off as on (6, 6 and 12 times), every compaction was admitted and nothing was held. With Continuum on, the constraint was verbatim in every request after compaction (6/6, 7/7, 12/12; 0 when off, by construction of the scripted lossy summary), no request carried more than one record, exact recall and recovered evidence were in the request bodies, an edit from memory was blocked, and every tool call kept its result. In this deliberately tiny context the largest request was 15–17% bigger. The 12 saved Continuum messages pass Nexus's mirror of DSH's durable-read source rule.
- **Provider requests:** checked on that host from the serialized bodies DSH's own adapter produced (OpenAI Responses). The provider was a local script, so nothing reached a provider. Other adapters were not checked for V3.
- **Regressions:** Nexus 77/77. Related 52/70 and PowerShell 28/46, **the same as Phase 0**; in the full run 10 PowerShell suites failed because PowerShell itself crashed at startup, and were rerun. Real-host 16/17 in the full run: the Engineering session cold-restore test hung once for 900 seconds and left its test host running. It then passed 3 of 3 reruns in 51–52 seconds, as on Phase 0. It does not construct Continuum. **The cause of the hang is not known.**
- **Not exercised:** a repair worker on a host (it binds through the same adapter path), restart of a running host in the middle of a task, and the native UI by eye.

### 3.1 Defects found and fixed

| Found by | Defect |
|---|---|
| Real host only | DSH 0.2.2 refuses the generic `plugin` message source when sessions are saved. The in-memory tests accepted it; every compacted task would have failed. |
| Tests | New guidance is recorded after the pre-step hook, so Continuum saw it one request late and could restate the **previous** guidance as current. |
| Tests | Checkpoint paths were cut at the end, losing file names. |
| Tests | The checkpoint counted a failing test run among commands that "finished". The journal records the operation's outcome, not the exit code. A loose test assertion had hidden this. |
| Replay | Multi-line commands broke the recall header, so the start of the original was ambiguous. |
| Replay | A long first instruction left no room for the current guidance. My first fix then truncated briefs of 10–16k characters; both now have separate limits. |

Two **measurement** errors were also caught before any result was reported: the first recovery measure counted the model's own search query as recovered evidence, and one rerun silently did not run. All numbers below are from runs made after the fixes.

## 4. Offline comparison

39 recorded long sessions (10,814 requests, 707 dependencies) through the real DSH loop, compaction engine, pruner and the **product modules**. 34 runs, none failed. Every original stayed in the log; 9,618 of 9,618 sampled recalls were byte-exact; no integrity failures or internal errors.

Arms: **A** native after Phase 0 (never compacts on these sessions: 100% input, nothing missed). **B** tuned compaction. **C** B + recall only. **D** full hybrid (edit guard observing). **D−** D without automatic recovery. **E** B + DSH's own `session_event_search` and `session_event_read`. **C−** C without the pruner guard.

### 4.1 Misses going unnoticed (missed % of dependencies)

| Threshold | B | C | E | D− | D |
|---|---|---|---|---|---|
| 30k | 53.7 | 53.9 | 53.3 | 55.6 | 52.6 |
| 50k | 42.4 | 42.7 | 45.1 | 45.3 | 42.3 |
| 100k | 30.8 | 30.7 | 31.0 | 30.0 | 28.7 |

**D does not meaningfully reduce misses.** Against B it missed 8, 1 and 15 fewer of 707. By session (fewer / more / same): 11/8/20, 6/6/27, 11/2/26. The restated record alone (D−) **adds** misses at 30k and 50k, because it takes room and compaction then runs more often. Automatic recovery wins that back.

### 4.2 What D costs against B

| Threshold | Logical input | Cost at assumed cache 0.02 | at 0.1 | Compactions |
|---|---|---|---|---|
| 30k | +11.9% | +25% | +19% | +44% |
| 50k | +6.2% | +11% | +8% | +22% |
| 100k | +2.6% | +6% | +4% | +12% |

Cache prices are hypothetical; the real one is unknown, and so is how your subscription counts cached tokens. The largest request grew about 6% at 30k and not at 50k or 100k. Added processing was under 1 ms per request in this harness.

### 4.3 Exact recovery when every miss is noticed

Share of missing sources brought back exactly. Each arm got the same one-identifier search query, and could read a source only once its own search or record had shown it.

| Threshold | B (read again) | E (DSH tools) | C− (no guard) | C | D |
|---|---|---|---|---|---|
| 30k | 29.5 | 75.8 | 79.8 | 93.7 | 92.8 |
| 50k | 25.5 | 82.6 | 83.1 | 94.8 | 95.0 |
| 100k | 24.8 | 88.9 | 90.6 | 93.5 | 94.0 |

- **Against plain compaction the gain is large.** B can only re-read unchanged files; most missed sources are command output or changed files, which cannot be reproduced.
- **DSH already ships exact recovery.** Its session tools return the original from the same log. They also allow access to other sessions in the same workspace, so Nova should not mount them as they are.
- **Most of Continuum's lead over them comes from one small piece: the pruner guard.** Without it (C−) Continuum is within about 4 points of DSH's tools.
- Recovery costs extra requests in every arm: D made 4–12% more requests than A.

### 4.4 Instructions after compaction

| Threshold | First instruction verbatim, sessions within the limit | Current instruction verbatim: B → D |
|---|---|---|
| 30k | D 100% | 33.3 → 64.8 |
| 50k | D 100% | 43.4 → 69.4 |
| 100k | D 100% | 62.6 → 78.9 |

- B's first-instruction retention is 0% **by construction**: the simulated summary keeps nothing. This proves the mechanism, not how real summaries behave.
- 21 of the 39 sessions start with more than 16,000 characters; only the beginning is restated. Nova caps a submitted objective at 4,000 characters, and orchestrator guidance at 1,200.

### 4.5 Recovery precision and the edit guard

- Automatic recoveries: 376–798 per run, of which only **1.6–3.6%** were used within 20 requests. They added about 0.3% of input or less. Precision is poor.
- The edit guard, observing, would have held 10–33 of 508 edits and writes (2–6.5%). Whether those holds would have prevented mistakes is unknown.

### 4.6 What the replay cannot show

The model is a recording, so nothing here is task success or behaviour. A miss counts repeated lines only. Noticing every miss and knowing what to search for are best-case assumptions. File freshness comes from the recorded operations, not from a real workspace. The traces are another coding agent's sessions on this project, not Nova traffic, and carry no orchestrator or verification records, so **controller recovery and checkpoints are tested mechanically only.** Tokens are characters / 4.

## 5. Accounting and budgets

Every inference request, compaction included, is admitted and budgeted (Phase 0). A recall reply travels in the next ordinary step, which is admitted like any other. Usage records separate uncached input, cache reads, cache writes and output, with unknown left unknown, and now say whether a step was recall-related and what Continuum added (estimated). Session titles remain recorded and not budgeted.

**No budget was changed.** One change is proposed for the benchmark only (section 8).

## 6. Security and isolation

Continuum serves only sessions the Nova adapter bound, each from its own log and inside its own workspace. Other session ids and unbound sessions get nothing. Parallel candidates are separate bindings in separate directories. Repair work is a new task and session, so it has no earlier history to recall. `recall` passes the tool gate only when the binding was made with Continuum. Restated text keeps its original trust: a repair brief's untrusted-evidence fences are restated with it.

## 7. Remaining limitations

1. **No evidence of better task success.** This is the open question.
2. Misses are essentially unchanged; the model has to notice and ask.
3. Overhead is significant at low thresholds, mostly through more frequent compaction.
4. Automatic recovery is imprecise.
5. The edit guard does not cover files changed through shell commands such as `sed -i`; it covers `edit`, `write` and `str_replace_editor`.
6. Without a journal observation, command output can never be shown to be current.
7. The pruner guard wraps two methods of DSH's pruner service. It refuses to install if their shape changes, but a DSH upgrade needs rechecking.
8. If DSH compacts after a request is rejected for size, the record is added at the following step.
9. Restated instructions over 16,000 characters (brief) or 6,000 (guidance) are cut.

## 8. Real benchmark (prepared, not run)

`tests/live/continuum-bench/`: six tasks, covering early rules used late, one-time output, explicit constraints, one-time test failures, a regenerated source file, and a multi-round Complex task. All 12 validation instances fail untouched and pass with the reference solution, judged by hidden checks. In a dry run on a scripted host, Nova **accepted** a candidate that solved nothing and the hidden check failed it, which is why the benchmark does not rely on Nova's own verdict.

- **Comparison:** native DSH with tuned compaction against the same plus Continuum. Same model (muse-spark-1.3-contributor through OpenCode Go), reasoning effort medium, threshold about 20k (chosen so these small repositories compact), budgets and acceptance.
- **Proposed budget change (needs approval):** on benchmark hosts only, raise the provider-mode default task budget from 800,000 to 1,200,000 tokens, within the existing 2,000,000 limit. Cached input now counts.
- **Stage 1:** 12 runs, capped at 720 requests and 14.4 million tokens (estimate 6–10 million). **Stage 2:** 24 more, capped at 28.8 million, only after reviewing stage 1. How OpenCode Go charges cached tokens against your allowance is unknown.
- **Decision rule, fixed in advance:** an improvement only if Continuum passes at least as many instances of every task, strictly more in total, using at most 1.15× native's input. With this few pairs the result is directional, not statistical.

## 9. Evidence and reproduction

`docs/architecture/evidence/continuum-v3/` holds `replay.json` (numbers only) and `real-host.json` (flags only).

```bash
NEXUS_RUNTIME_ROOT=<install> node tests/NexusNovaContinuum.Tests.cjs
NEXUS_RUNTIME_ROOT=<install> node experiments/continuum/replay/replay-v3.cjs --segments <private dir> --arm D --threshold 50000 --recovery silent --out <file>
node tests/live/continuum-bench/bench.cjs validate
```

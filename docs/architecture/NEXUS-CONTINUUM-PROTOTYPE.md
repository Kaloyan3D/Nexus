# Nexus Continuum — offline prototype and evaluation

Branch `work/continuum-prototype` (local only). Code in `experiments/continuum/`. No provider was called. Nothing is wired into Nova.

## 1. Verdict

| Question | Answer |
|---|---|
| Can information leave context and stay exactly recoverable, using only supported DSH operations? | **Yes.** Shown on the real DSH loop and on the HTTP bodies of DSH's real OpenAI-compatible adapter. |
| Is standalone Continuum (move old tool results out) competitive with tuned native compaction? | **No, on these traces.** It leaves 58–65% of input in place; compaction leaves 10–31%. Missed dependencies are similar. |
| Do five logical tiers change behaviour? | **No.** Only "protect recently used files" did. The prototype is simplified to *protected or eligible, oldest first*. |
| Does automatic recovery reduce missed dependencies? | **B (tool operations): yes, modestly. C (controller): no evidence. A (model asks): cannot be measured offline.** |
| Does the cost gate pay off? | **Not as built.** At an assumed 0.1 cache price it cost more than no gate. |

**Recommendation.** Do not develop standalone demotion into Nova's context manager. The part worth continuing is **recovery on top of native compaction**: DSH shrinks the context, and Continuum gives exact originals back from the session log. Its measured gain in missed dependencies is small (2–4 points). Its stronger property, exact recovery of output that cannot be reproduced, is shown to work but its value is not measured. This is not a production approval request.

## 2. The baseline: Phase 0 (not part of Continuum)

Committed on `work/nova-phase0`, and the base of this branch. None of its effects are counted as Continuum's.

- The Nova worker is offered only the 9 tools Nova can allow.
- Cached input is counted. On 37 recorded real tasks this charges **5.07×** the tokens; one task would have had a call refused by its per-agent limit. **No budget was changed; that is your decision.**
- Compaction requests are admitted and budgeted; every model request leaves a usage record. Title requests are recorded, not budgeted.
- Found and fixed: DSH compaction asked for 65,536 output tokens by default (Nova now asks 8,192). Removing the job tools had silently left the worker told that timed-out commands move to the background.
- Regressions: Nexus 76/76, real-host 17/17, related 52/70 and PowerShell 28/46 with no new failures against the base runs.

## 3. What was built

| Requirement | How |
|---|---|
| Context Pages backed by DSH events | One page per tool result, an index derived from the session log. After a restart a new instance derives the same pages. No database, no shadow history. |
| Logical classification separate from physical state | Physical: in context or referenced, read from DSH's surface. Logical: computed on demand, writes nothing. A page went from HOT to COLD while every request stayed an exact prefix of the next. |
| Cache-aware batched demotion | At a boundary, old tool results are replaced by placeholders. Below the activation size nothing happens. Optional cost gate; with an unknown cache price only context pressure moves anything. |
| Exact recovery | `recall` returns the original byte for byte, from the asking session only. Superseded or possibly changed content is labelled. |
| Append-only promotion | Messages added in `agent/pre-step`. |
| Controller checkpoint | Built only from recorded operations plus facts the Controller supplies. In the prototype these come from the session; a Nova journal adapter was not built. |
| Protected content | System, user and assistant messages are never touched. Instruction files, unresolved failing commands and the newest results stay. Call/result pairing is checked on the wire. |
| Dependency-aware recovery | **B**: a call or a failed command names a file whose evidence left. **C**: an assignment, orchestrator guidance or verification finding names it. Never superseded content; optional file-digest check. Shell viewers (`cat`, `sed -n`, `grep` …) count as reads. |
| Experimental flag | Needs `experimental: true` **and** `NEXUS_EXPERIMENTAL_CONTINUUM=1`. A test asserts no product file names it. |

It also works after DSH's own compaction: what compaction removed is recalled and recovered exactly.

**Checks:** 16 test groups on the real DSH loop; 16 of 16 targeted mutants caught.

### 3.1 The provider boundary

DSH's real `llm-pi-ai` OpenAI-compatible adapter, pointed at a fake server on this machine (`tests/wire.test.cjs`, 7 groups, `evidence/wire.json`):

- Before the first boundary, every HTTP body carries exactly the messages plain DSH sends. The only fixed addition is the `recall` tool (333 bytes), and the tool list is identical in every request.
- Demoted content is absent from the HTTP body; placeholders travel in the same tool messages.
- Every call keeps its own result; system prompt and task instruction are byte-identical.
- History changed in 1 of 7 requests (the one boundary); the others extend the previous request byte for byte.
- Recovered evidence and recall replies arrive exact and appended.

Not checked: other adapters (Responses, Anthropic-style), and how any real provider caches these requests.

## 4. How it was evaluated, and what that cannot show

39 segments, 10,814 requests of long coding sessions recorded on this machine (a different coding agent, mostly on this repository) are replayed through the real DSH loop: the scripted model makes the recorded calls and the tools return the recorded results. Everything is measured at the provider-adapter boundary. 97 runs, none failed, no internal errors, and every original tool result was still byte-identical in the session log. With nothing removed, 0 of 707 dependencies were missed, which checks the harness.

- **A "miss"** means the recorded next step repeats a distinctive earlier line that is no longer in the request. It is a **lower bound** on need, and it exists in 4.7% of requests.
- **A replay cannot show behaviour.** It cannot say whether a model would notice a miss, hallucinate, re-read, or cope.
- **Native compaction's summary is simulated:** 2,000 tokens that keep no needed line verbatim. A real summary may keep some, or be longer (Nova allows 8,192).
- **Tokens are characters / 4.** No external counting was used.
- **Cache prices are hypothetical** (0.02, 0.1, 0.25, 0.5 of uncached). The real price on Nova's route is unknown.
- **Subscription allowance is unknown.** How OpenCode Go counts cached tokens is not established. If it counts all input equally, "logical input" is the relevant column; the cost columns are API-style pricing only.
- **Not Nova traffic.** Long sessions with several user turns and heavy repository exploration stand in for multi-round Complex execution. No Complex run was replayed.

## 5. Results

### 5.1 At a 50,000-token threshold, misses going unnoticed

Percent of native DSH (after Phase 0). Cost is input only.

| Arm | Logical input | Cost, cache 0.02 | Cost, cache 0.1 | Missed dependencies |
|---|---|---|---|---|
| Native DSH | 100 | 100 | 100 | 0 |
| **Tuned native compaction** | **15.9** | **41.8** | **21.6** | 41.6 |
| Compaction + recall + B + C | 15.9 | 42.8 | 21.8 | 39.7 |
| Recency demotion + recall | 59.1 | 79.0 | 63.5 | 46.0 |
| Recency + B | 59.3 | 81.0 | 64.0 | 40.9 |
| Continuum, simplified (protect hot + B + C + checkpoint) | 60.6 | 88.1 | 66.6 | 36.8 |

With output tokens added at a hypothetical 4× the uncached input price (this includes compaction's summaries), cost at cache 0.02 is **58.5% for compaction** and 91.0% for the full Continuum arm.

### 5.2 Across thresholds (missed % / logical input %)

| Arm | 30k | 50k | 100k |
|---|---|---|---|
| Compaction | 52.9 / 9.9 | 41.6 / 15.9 | 29.8 / 30.3 |
| Compaction + recall + B + C | 48.7 / 10.0 | 39.7 / 15.9 | 26.3 / 30.5 |
| Recency + recall | 51.1 / 57.6 | 46.0 / 59.1 | 31.0 / 63.6 |
| Continuum, simplified | 41.2 / 59.4 | 36.8 / 60.6 | 25.9 / 64.9 |

Continuum misses a little less at the same threshold, but only because it leaves far more in context. Compaction at 100k reaches about the same miss rate as recency demotion at 100k with less than half the input. Every approach that removes anything misses a quarter to a half of these dependencies.

### 5.3 Why standalone demotion cannot compete here

| Share of the final requests at 50k | Native | Simplified Continuum |
|---|---|---|
| The model's own text and tool calls | 43% | 67% |
| Large tool results | 44% | 7% |
| Small tool results (under 400 tokens) | 10% | 15% |
| Placeholders, copies, checkpoints | 0% | 7% |

Continuum removes most large results. It must not rewrite what the model said, and in these shell-heavy sessions that includes whole files written inside commands. The largest request stayed near **331,000 tokens** at a 50,000 threshold (native 542,000; compaction 55,000). The threshold was therefore never reached after a boundary, and each boundary moved everything eligible.

### 5.4 When every miss is noticed

If the model always notices (an upper bound on **A**), recovery costs about 1–3% more requests. At 50k and cache 0.1, cost rises from 21.6 to 22.7 for compaction (which here re-reads, assuming that always works and returns the same bytes) and from 63.5 to 65.3 for recency demotion with recall.

In the compaction arms some steps still missed **after** recovery (24–50 per run at 30–50k). In a traced run at 50k (30 such steps, 36 missing sources), all 36 sources were over 8,192 characters and the latest recovered reply was shorter than the source: DSH's tool-result pruner trims recovered output again at the next compaction. Demotion arms had none. A hybrid would need to exempt recall replies.

## 6. The noticing problem

| Mechanism | Result |
|---|---|
| **A. Model asks** | Works mechanically. **Whether a model notices cannot be tested offline.** This needs real inference, which needs your approval. |
| **B. Tool operations** | On recency demotion at 50k: misses 46.0 → 40.9, logical input +0.2 points, cost +0.5 to +2 points. With compaction at 100k: 29.8 → 26.3 together with C. Precision is low: only **6–9%** of automatic recoveries were used within the next 20 requests. |
| **C. Controller** | **Effectively untested.** These traces contain only user assignments, which rarely name files: 8–15 recoveries per run and no measurable effect. Orchestrator guidance and verification findings work in tests but do not occur in the traces. |
| Checkpoint | Costs 60,000–330,000 tokens per whole replay. It lists what left context, which might help noticing; a replay cannot measure that. |

At 50k, B and C on top of compaction helped in 11 segments, hurt in 7 and changed nothing in 21; at 30k it was 20/8/11 and at 100k 15/1/23. Treat the hybrid's gain as small.

All recovery stays within the session. Without a workspace digest check, "current" means only "unchanged as far as the session recorded": a command that edits a file without naming it is not detected. **Any real use must validate against the workspace.**

## 7. Hierarchical tiers

Missed % at 50k:

| Policy | Everything eligible leaves | Partial batches (order matters) |
|---|---|---|
| Recency | 46.0 | 33.4 |
| Superseded first | 46.0 (identical) | 33.2 |
| Protect HOT only | 39.5 | 28.1 |
| HOT + superseded first (WARM = COLD) | 39.5 (identical) | 28.1 |
| Full tiers | 39.5 (identical) | 27.9 |

- In the first column a boundary took everything eligible, so ordering could not matter. I added partial batches so that it would.
- With ordering exercised, WARM versus COLD and superseded-first changed misses by at most 0.2 points here, and by at most 0.3 at 30k and 100k. Full ordering also cost more (cache 0.02: 107.6 against 105.2 for HOT only).
- **HOT protection is the one distinction that works:** against recency, fewer misses in 25 segments and more in 1.
- Partial batches miss less, but at a 0.02 cache price they cost about as much as native or more (97–108%; every HOT-protecting variant is above native). They keep more in context and rewrite history often.

**Decision applied:** the default is now PINNED and HOT protected, everything else oldest first. "Superseded" remains as a **version check** that blocks automatic recovery, not as a memory tier. The five-tier labels remain only to reproduce this comparison. This is evidence about these traces and these definitions, not proof that no hierarchy can help.

## 8. Cache price and the activation gate

- **Cost gate:** at an assumed price of 0.02 it declined almost everything (5 boundaries; cost 96.8% of native). At 0.1 it cost 69.7% against 65.6% without a gate. Its 20-request horizon is far shorter than these segments (median 306 requests), a likely cause that I did not test. **Not validated.**
- **Short tasks:** below the activation size, requests carry the same messages as without Continuum. The recall tool's schema is still sent.
- **Thresholds:** 30k, 50k and 100k trade misses against input steadily. These replays do not single out a right value, and the 40-request threshold was not tested.
- **Nova today:** none of the 58 recorded real Nova sessions reached 50,000 tokens (largest 41,406). The configured window of that route's model is 1,048,576 tokens, so DSH's default compaction threshold is far above anything recorded.

## 9. What would be needed next (each needs your approval)

1. A small **real-model** test of noticing (A) and of what real compaction summaries lose. Without it, the main question stays open.
2. If you continue with the hybrid: exempt recall replies from the pruner, and validate recovered files against the workspace digest.
3. Replays of real long Nova Complex runs once such runs exist, to test C with real findings.

## 10. Reproduce

```bash
export NEXUS_RUNTIME_ROOT=<install with app/>
node experiments/continuum/tests/continuum.test.cjs
node experiments/continuum/tests/wire.test.cjs
python3 experiments/continuum/replay/load_traces.py <private dir> <transcripts...>
node experiments/continuum/replay/replay.cjs --segments <private dir> --arm simplified --activation 50000 --recovery silent --out <file>
python3 experiments/continuum/replay/summarize.py <runs dir> experiments/continuum/evidence/replay.json
```

The segments hold private transcript text and are not committed. `evidence/replay.json` holds numbers only.

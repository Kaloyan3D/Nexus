# Nexus Continuum: concept and feasibility review

2026-11-28. Branch `work/continuum-feasibility` (from the audit, `d0dc4eaf`). Pinned DSH `0.2.2-rc.1`. **Research only: no product code changed, no model request made.** This judges the idea, not the old code ([audit](NEXUS-CONTEXT-COMPILER-V2-AUDIT.md)). Evidence: [`evidence/continuum/`](evidence/continuum/).

Labels: **[measured]** from recorded real runs; **[run]** offline probe on the pinned DSH; **[sim]** trace-driven simulation; **[literature]** reported by others, not reproduced; **[hypothesis]** not tested.

---

## Verdict: CONDITIONAL GO for a narrow Continuum. NO-GO for the full five-tier design.

| Question | Short answer |
| --- | --- |
| Is the principle sound? | **Yes.** "Information can leave the active context without leaving the task's memory" is a good principle, and recent work independently builds on it |
| Feasible on DSH 0.2.2? | **Yes, with no DSH change** (16 of 16 mechanisms shown) [run] |
| Will it save tokens? | **Not on today's Nova tasks:** nothing there would ever trigger it [measured]. On long coding sessions, simple batched eviction cut logical input by about 16–27% [sim] |
| Will it save money? | **Only sometimes, and less than the tokens suggest.** Batched eviction ranged from about a 25% saving to a **24% loss**, depending on how cheap cached input is, the eviction window, and an unmodelled part of the context [sim] |
| What is the biggest weakness? | **Recovery depends on the model noticing what is missing.** Old results are reused rarely but far from where they appeared |
| Is five tiers right? | **No.** The evidence supports two states (in context, referenced) plus a "never move" mark |
| Is smarter selection the prize? | **It would be, but nothing tested gets it.** At a 0.1 cached price, perfect foresight beats the cheapest recency setting (30% misses) by about 3–4 cost points and the safer one (18–20% misses) by about 7–8, while missing nothing. The simple signals tested recovered little of that [sim] |

Two findings matter more than any memory design for Nova today:

1. **Today's Nova worker is offered 25 tools, and Nova always refuses 16 of them.** Their schemas are about 3,400 tokens in **every** request; in the real runs that is roughly **26–32% of all worker input** (estimate from character counts). None of those 16 was called in 57 real sessions [measured]. Removing them from the worker preset changes nothing earlier in history, so it cannot break prompt caching.
2. **My audit's "deduplicate first" step is not supported.** Its −29% came from a repeat I built into the fixture. In real traces, identical repeated results are **0.3–0.4%** of tool output [measured]. The audit also **missed that DSH already ships** an arrival-time output reducer with retrieval (`dsh-spill-policy`) and model-facing session history tools (`dsh-tool-session-query`). Neither is loaded in Nova.

---

## 1. Evidence used

| Source | What it is | Limits |
| --- | --- | --- |
| **Real Nova runs** ([script](evidence/continuum/nova_runs_study.cjs), [result](evidence/continuum/nova-runs-study.json)) | 58 real-provider sessions (57 Nova workers), 664 requests, Muse on OpenCode Go plus one GLM-5.3 | **All on very small test repositories.** Most predate the current worker preset |
| **Long coding traces** ([script](evidence/continuum/trace_study.py), [K=10](evidence/continuum/trace-study.txt), [K=20](evidence/continuum/trace-study-k20.txt), [K=40](evidence/continuum/trace-study-k40.txt)) | 9 local coding-agent transcripts of this project: about 10,640 requests in 36 stretches between compactions. Aggregates only | **Not Nova.** One agent product, one project, mostly one developer. Includes the session that wrote this, so counts drift by a few requests |
| **DSH probe** ([script](evidence/continuum/dsh-seams.cjs), [result](evidence/continuum/dsh-seams.txt)) | The pinned agent loop, session store and compaction engine with a scripted model | Not a live provider |
| **Literature** | §9 | Several are recent preprints; some figures come from tool-extracted summaries of long papers |

### 1.1 What real Nova work looks like [measured]

| Measure | Value |
| --- | --- |
| Requests per session | median 11, maximum 23 |
| Largest single request | **41,406 tokens**; median largest 17,684. No compaction ever occurred |
| First request | median 8,218 tokens; "first-request size × requests" is **53%** of all input |
| Input billed as cache reads | **85%**; 99% of later requests hit the cache |
| Results over 8,192 characters | in 5 of 58 sessions; the largest 15,466 |
| Identical repeated results | 0.4% of result text |
| Tool-call arguments against results | about the same volume (139k and 154k estimated tokens) |

### 1.2 Do agents reuse old tool output? [measured on long traces]

A **dependency** here: the model's output repeats a distinctive line that, at that moment, exists only in an earlier tool result, for example the old text of an edit. It is a **lower bound**; a model also uses what it never quotes.

- Only **4.8%** of requests had such a dependency (709 in all, 76 of them edits).
- But when they did, the source was often **old**: **56%** were more than 10 requests back, **44%** more than 20, **27%** more than 40. For edits: 57%, 46%, and only **1.3% beyond 40**.
- A given old result is reused rarely: **1.8%** of the time.

| Signal available at decision time | Chance of later reuse (base 1.8%) |
| --- | --- |
| Already reused once | **10.1%** (never reused: 1.0%) |
| Larger than 2,000 tokens | 8.8% (smaller: 1.2%) |
| Age 10–19 / 20–39 / 40–79 / 80+ requests | 3.9 / 2.8 / 2.3 / 1.4% |
| Same file touched in the last 10 requests | 3.0% |
| Unresolved error | **0.5%** (but errors are often used without being quoted) |

The file-touch signal is weak and the error signal is not supported here. Reuse history, size and age carry information.

### 1.3 Caching [measured]

On the long traces, append-only operation was billed as **99.1% cache read, 0.9% cache write**. That is the bar any rewrite must clear.

---

## 2. The central question: tokens and cost

### 2.1 Cache arithmetic

Rewriting history removes `R` tokens from each of the `N` later requests, but everything after the first changed message (`S` tokens) is billed uncached once. With cached price `c` relative to uncached, and no summary call, it pays only when `N·R > S·(1 − c)/c`:

| `c` | needs `N·R >` | Example prices |
| --- | --- | --- |
| 0.02 | **49·S** | DeepSeek flash: hit $0.003, miss $0.15 per million ([official](https://api-docs.deepseek.com/quick_start/pricing)); Pro is about 0.033 |
| 0.1 | 9·S | common list ratio, for example Claude in the [Manus write-up](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus) |
| 0.2 | 4·S | ratios third-party pages give for some OpenCode Go models; **unverified**: the [official Go page](https://opencode.ai/docs/go/) did not show per-model chat prices when read. Muse's cache price is unknown to me |

DeepSeek's cache works on whole persisted prefix units, best effort, with no stated expiry ([guide](https://api-docs.deepseek.com/guides/kv_cache)). OpenCode says a stable session header helps its routing and caching, and states no discount or lifetime.

### 2.2 Simulation [sim]

Each stretch is replayed under a policy. Eviction replaces a result with a 60-token reference. Cost charges the unchanged prefix at `c` and the rest at 1. A **miss** (a dependency on an evicted result) costs one extra request plus the result appended again. Rules use only past information, except the **oracle**, which knows all future reuse.

Simulated request sizes are only **56%** of the provider's measured sizes (thinking blocks, reminders and so on are missing). So two bounds are given: **optimistic**, the missing part scales with what is shown; **pessimistic**, it can never be evicted.

All stretches, window K=10. Values relative to keeping everything (100%); each cell is **optimistic / pessimistic**.

| Policy | Logical input | Cost c=0.02 | Cost c=0.1 | Cost c=0.2 | Reuses missed |
| --- | --- | --- | --- | --- | --- |
| Identical-result dedup | 99.8 / 99.9 | 99.8 / 99.9 | 99.8 / 99.9 | 99.8 / 99.9 | 0% |
| Cap large results on arrival | 99.2 / 99.6 | 99.6 / 99.8 | 99.3 / 99.6 | 99.2 / 99.6 | 6% |
| Evict old results **every step** | 71 / 82 | **163 / 183** | 91 / 104 | 80 / 92 | 40% |
| Evict old results **in batches** | 73 / 83 | 90 / 106 | 77 / 88 | 75 / 85 | 30–34% |
| Batches, protect hot files and open errors | 73 / 83 | 92 / 108 | 77 / 88 | 75 / 85 | 28–32% |
| Same, behind a cost gate | 76 / 85 | 90 / 103 | 79 / 89 | 77 / 86 | 25–28% |
| Batches, protect previously reused | 76 / 84 | 92 / 106 | 79 / 89 | 77 / 86 | **24–28%** |
| **Oracle**, same batch rhythm | 68 / 79 | 88 / 106 | 72 / 85 | 70 / 82 | **0%** |

Window size, batched eviction:

| K | Logical input | Cost c=0.02 | Cost c=0.1 | Missed | With previously-reused protection: missed |
| --- | --- | --- | --- | --- | --- |
| 10 | 73 / 83 | 90 / 106 | 77 / 88 | 30–34% | 24–28% |
| 20 | 74 / 83 | 94 / 113 | 78 / 89 | 25–27% | 16–19% |
| 40 | 75 / 84 | **100 / 124** | 80 / 92 | 18–20% | **10–12%** |

What this shows, within the model's limits:

1. **When** you rewrite matters far more than **what** you pick. Every-step eviction is ruinous at cheap cached prices.
2. **The value of a better ranking depends on the miss rate you can accept.** At c=0.1 the oracle beats batched recency by about 3–4 points at K=10 and about 7–8 at K=40; at c=0.02 and K=40 the gap is 12–17 points. The oracle is not attainable.
3. **The signals tested recovered little of that gap.** Hot-file and open-error protection barely differed from plain recency. Protecting reused results cut misses (K=40: from 18–20% to 10–12%) but cost 1–4 points more, not less.
4. At DeepSeek-like ratios there is little or nothing to win, and a real risk of paying more.
5. The five stretches of up to 100 requests (94 requests, **a very small sample**) saw no effect from batched policies: stale material never reached the 20,000-token batch. Every-step eviction made them cost **7–41% more** at c=0.02–0.1.
6. Dedup and arrival caps are close to worthless **on these traces**. The recording agent already truncates large outputs, so this understates caps for other tools.

**These are not savings estimates for Nexus.** The replay cannot show how a model behaves with less context. Misses count only quoted reuse, so true misses are higher, and a miss a model does not notice costs success, not an extra request. Output tokens are not counted.

### 2.3 Scenarios

| Scenario | Logical input | Cached/uncached and cost | Extra requests | Success risk | Against native DSH |
| --- | --- | --- | --- | --- | --- |
| Short Simple (today's Nova) | **No change**: triggers never fire [measured sizes] | Unchanged. Every-step eviction would raise cost | none | none if it stays idle | DSH also never acts |
| Long Simple | −17 to −27% batched [sim] | c=0.02: −10 to +6%. c=0.1: −23 to −12%. c=0.2: −25 to −15% | 2% | misses 30% of quoted old reuses | DSH acts only near the window unless thresholds are lowered |
| Multi-round Complex | As Long Simple **if** rounds accumulate; Nova's are small today [hypothesis] | same | same | orchestrator guidance must never move | same |
| Parallel workers | Each session is short: no in-session gain. 44% of lines read by later sessions in a workspace had been read before [measured, tiny repos] | Sharing may save **requests**, each with an 8k prefix, but not the need to see content [hypothesis] | unknown | stale evidence across diverging workspaces | DSH has no cross-session memory |
| Large repository exploration | Likely the best case for eviction [hypothesis; no direct data] | depends on `c` | likely higher | high if the model forgets what it saw | pruner cuts middles |
| Repeated file reads | Identical: **~0**. Changed re-reads exist (17 of 131 read calls) [measured, small sample] | Dropping superseded versions is untested | low | an old version may be needed to compare | DSH does neither |
| Large build/test outputs | Nova's largest result was 15k characters [measured] | little today | read-back calls | failure line lost if cut badly | `dsh-spill-policy` already does this, with a saved copy |
| Frequent return to earlier decisions | Savings shrink | recalls are uncached | highest | **highest**: the main failure mode | native keeps everything until pressure |
| History rarely relevant again | Best realistic case (base reuse 1.8%) | positive only if `c` is not tiny and enough requests remain | low | low | similar to a lowered DSH threshold |

Computation overhead is negligible next to a model call: eviction is a metadata pass at a boundary. **Extra inference** is only the recall round trips.

---

## 3. Judging the original concept, part by part

| Concept | Verdict | Why |
| --- | --- | --- |
| Memory outlives active context | **Keep** | Sound, and DSH's log already provides it |
| Five tiers | **Remove** | Tiers change behaviour only when something is moved out. HOT and WARM are both "in context"; COLD and ARCHIVE are both "not in context, recallable". ARCHIVE **is** the DSH log. Keep **in context** / **referenced**, a **pinned** mark, and an eviction **order** (a score, not a state) |
| Dynamic promotion | **Simplify** | Rewriting a stub back in place breaks the cache from that point. Promote by **appending** the recalled text. DSH permits both [run] |
| Automatic promotion from file or finding | **Defer** | The file signal gave only 1.7× lift. In Nova, repair is a **new session**, so this becomes "what to put in the repair brief" |
| Context Pages | **Simplify** | A page is a **reference to a DSH event**, plus derived metadata (tool, path, size, error, reuse count, superseded-by). Derive it from the log; store nothing authoritative. Pages for "decisions" and "dependencies" need something to extract them: do not invent that |
| Page integrity and versions | **Keep, cheaply** | The event sequence number and content digest identify the exact bytes. For a file, the stored result **is** the historical version that was seen. It is not the file's full history |
| Checkpoints | **Keep, Controller-only** | §4 |
| Compiler that builds each request | **Remove** | Rebuilding per request fights prompt caching, roles and tool protocol: what sank CCv2. Replace with an **eviction planner** that proposes a few in-place replacements at a boundary |
| Representations (full, structured, extractive, reference) | **Simplify to two** | Full, or a reference with a short deterministic head and tail. A structured reducer only per tool, once measured |
| PINNED verbatim | **Keep** | Here it just means never selected: system prompt, user and Controller messages, assistant text |
| Weighted score `Σ w·signal` | **Do not start with it** | Nothing supports weights. Start with recency plus "reused before"; add a signal only if replay shows fewer misses at equal cost |
| Embeddings or model-assisted selection | **Not now** | There is a gap to perfect selection, but nothing shows a call would close enough of it to pay for itself. Test cheaper signals first |
| Fail to native context | **Keep, and report it** | Silent fallback is how CCv2 stayed broken unnoticed |

---

## 4. Checkpoints: what Nova already has

| Checkpoint field | In Nova's Controller today | To add |
| --- | --- | --- |
| Original objective | Yes, the task request, verbatim | none |
| Requirements and constraints | **Not structured**; only inside the objective text | Nothing for a prototype: pin the objective. Workers get no new user instructions mid-task |
| Completed work | Candidate snapshot and changed files; shell effects as intent plus result **digest** | a short list derived from tool events |
| Execution state | Yes: state, attempt, role, rounds, budgets, holds | none |
| Decisions | Complex and Parallel plans and orchestrator decisions (model-written, Controller-recorded) | none; do not infer more from prose |
| Verification | Yes: verdicts, review, Sentry findings | none |
| Remaining actions | Orchestrator guidance; Sentry repair brief | none for Simple |
| Relevant pages | No | the references the planner already knows |

Little needs adding. A checkpoint matters **only after something is evicted or compacted**; before that it repeats what is already in context. DSH can append it as runtime context without touching earlier messages [run]. Superseded copies stay in context until something removes them, so update it only at boundaries and keep it small.

---

## 5. Recovery

| Requirement | Finding |
| --- | --- |
| Explicit retrieval tool | **Works** [run]: a tool read the original from the running session's log by sequence number. Nova must allow it in `toolVerdict` and confine it to the worker's **own** session |
| Exact historical versions | The recorded result, byte for byte [run]. Not versions the agent never read |
| After restart | **Works** [run] |
| After DSH native compaction, repeated | The original stayed readable after one native compaction [run]; the log is append-only, so repetition should not change this [hypothesis] |
| Promotion after recall | By appending: automatic and cache-safe [run] |
| Outdated or superseded evidence | A reference should say when the same file was read or edited later. Not built or tested |
| Automatic retrieval from files or dependencies | Not supported by current evidence |
| **Will the model know it needs something?** | **Unknown, and the main risk.** [Folio](https://arxiv.org/html/2611.16627v1) warns that recoverability does not mean the agent finds or uses the right evidence. [Franke](https://arxiv.org/html/2610.10590v1) notes the model may not notice that recovery is needed (and its main case never used it). [ReCAP](https://arxiv.org/html/2609.40118v1) reports sessions that lost the task statement or their own latest edit under score-only selection, with nothing signalling the loss [literature] |

Therefore: every reference must say **what** was moved (tool, target, size, whether it failed, first and last lines) and exactly **how** to get it; edits to a file whose last read is only a reference should be caught; and recovery behaviour must be an evaluation criterion, not an assumption.

---

## 6. Prompt caching: can the idea coexist with it?

**Yes, if history is treated as append-only except at rare boundaries.** Shown on the pinned DSH [run]:

- **Before first send:** a result can be shrunk before any request carries it. Every earlier request remained a byte-identical prefix, **and the exact original stayed in DSH's log**. This is the cheapest transformation there is. (Its measured value on these traces is small.)
- **Batched demotion:** several non-adjacent results can be replaced at one boundary; the request then changes from the earliest replaced message on.
- **Recovery by append:** the prefix is untouched.
- **Checkpoint by append:** earlier messages are untouched.

So Continuum is not a compiler that recompiles. It is **append-only execution with occasional, cost-gated demotion**. The old picture of a context freshly assembled for each step does **not** coexist with efficient caching.

---

## 7. Feasibility on DSH 0.2.2 [run unless noted]

| Need | Supported mechanism |
| --- | --- |
| Selective, durable transformation | `session.append` of `tool/result` with `surfaceOp: replace` over exactly that node |
| Roles and tool protocol | DSH refuses to re-bind a replaced result: only content may change. It refuses to overwrite the system prompt |
| One authoritative history | The log keeps originals; the "surface" is what the model sees. No second history |
| Request equals intended context | The model adapter received exactly the surface. Provider wire serialization by the real adapters was **not** re-captured here |
| Restore after restart | Seeding a session from its events reproduced the surface and the originals |
| Retrieval tool | An ordinary DSH tool; `dsh-tool-session-query` exists too, with broader reach than Nova should grant |
| Arrival-time reduction | `tools/post-execute` may return new content, but then **the log never holds the original**. So `dsh-spill-policy` needs its side store, and its saved path is outside Nova's workspace confinement [code]. Replacing **before first send** avoids both problems |
| Trigger point | `agent/pre-step` runs before the request is built |
| Native compaction | Reusable as the last resort; `summarize()` can be overridden. It needs a declared context window and, by default, 65,536 tokens of headroom |
| Nova authority | Demotion calls no model. Compaction summaries do, and today are **not admitted or budgeted** (audit F8) |
| DSH changes | **None needed** |

No shadow loop and no second history are required.

---

## 8. Algorithmic weaknesses

1. **The noticing problem** (§5).
2. **Weak predictability.** With reuse at 1.8% per old result, any rule evicts almost only unused material **and** still misses a sizeable share of the rare reuses.
3. **Little to win at very cheap cached prices**, with a real chance of loss.
4. **Horizon unknown.** The cost gate needs the number of remaining requests, which nobody knows at decision time.
5. **Only about half the context is results.** In the long traces tool-call **arguments** were 41% of modelled tokens (53% results); in Nova the two were about equal. This design does not touch arguments; rewriting assistant messages is riskier and was not tested.
6. **Short tasks get nothing** but added moving parts.
7. **Cross-session memory is the least proven and riskiest** part: shared workspaces change, Parallel nodes diverge, and stale evidence may mislead.
8. **Evaluation risk:** a policy can look good on tokens while success falls. [A large study](https://arxiv.org/abs/2609.32961v1) found fewer tokens need not mean faster or cheaper, and [Complexity Trap](https://arxiv.org/html/2508.21433v3) has one setup where masking lowered solve rate significantly [literature].

---

## 9. Is any of it new?

| Prior work | What it already covers |
| --- | --- |
| [MemGPT](https://arxiv.org/abs/2310.08560) (2023) | Memory tiers and virtual context management, borrowed from operating systems |
| [Complexity Trap](https://arxiv.org/html/2508.21433v3) (2025) | Masking old observations roughly halved cost and matched summarization on SWE-bench Verified; no recovery |
| [Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus) (2025) | Append-only context, cache hit rate first, **restorable** compression |
| Anthropic [context editing and memory tool](https://www.anthropic.com/news/context-management) | Clearing old tool results, with external memory |
| [CliffCompaction](https://arxiv.org/html/2609.26779v1) | Append-only until a threshold, then deterministic dropping from originals; reports cost reductions, with provider-metered figures |
| [Franke](https://arxiv.org/html/2610.10590v1) | Tool results replaced in place by stubs, originals recoverable by appending. One saving case, one not; one quality loss |
| [ReCAP](https://arxiv.org/html/2609.40118v1) | Dependency and importance selection with revival, no model call |
| **[Folio](https://arxiv.org/html/2611.16627v1)** | **The closest:** recoverable multi-resolution folding with handles over an append-only source log, demotion that never reverses so the prefix stays stable, a **cost-based trigger** using cached prices, no model call at fold time, retrieval tools |
| DSH 0.2.2 itself | Durable log under a rewritable surface, spill with retrieval, history query tools, pruner, compaction |

So **tiered recoverable memory, reference stubs, cache-aware batched folding and deterministic selection are not new**, singly or together. Do not market them as inventions.

What could be a contribution **[hypothesis]**: using **authoritative software-task state** (Controller objective, attempt, verification verdicts, Sentry findings) as the checkpoint and as reactivation evidence **across the sessions of a verified pipeline**, with every model call admitted and budgeted. I found no work doing exactly that, in a **limited** search that was not a systematic review. It is a systems contribution only if it measurably improves cost per accepted task.

---

## 10. Alternative architectures

| | **A. Minimal DSH optimizer** (audit D) | **B. Full Continuum** | **C. Hybrid: recoverable, cache-aware demotion** (recommended, if gated) | **A0. Hygiene only** |
| --- | --- | --- | --- | --- |
| Content | dedup, pinned instructions, tuned native compaction | 5 tiers, pages, checkpoints, compiler, retrieval | DSH log as store; batched demotion to references; recall tool; Controller checkpoint; DSH compaction as last resort | Trim refused tools; fix accounting; admit summary calls; lower DSH thresholds |
| Feasible | Yes | Only by rebuilding history per request or a second store | Yes, shown [run] | Yes |
| Effort [estimate] | ~600–900 lines with tests | **Above 10,000**: CCv2's scale | **~1,200–1,800** with tests | ~200–400 |
| Maintainability | Good | Poor | Good if it stays on public seams | Very good |
| Expected effect | Dedup about nil on real traces [measured] | Nothing shows its extra parts select better than C | Long tasks only; depends on `c` | **About a quarter or more of Nova worker logical input** (estimate); cost effect smaller since much is cached |
| Information risk | Pruner cuts middles; summaries lossy | High: roles, protocol, rebuild | Recoverable; noticing risk remains | None observed |
| Benchmark value | Low | Hard to attribute | Good: one variable at a time | The honest baseline for all others |

---

## 11. Recommended algorithm

**Name it for what it does: recoverable demotion.** One module on public DSH seams, shared by modes, no Engineering or Muse dependency.

```
state per result (derived from the DSH log, nothing else stored):
    in-context | referenced
    pinned = anything that is not a tool result, plus the latest read of a file with an unverified edit
    meta   = tool, target, size, isError, age, reused?, superseded-by

on agent/pre-step:                                   # never during a tool batch
    if window unknown or session not enrolled: return native
    candidates = in-context, not pinned, older than K requests, never reused, larger than a floor
    R = tokens they would free ; S = tokens after the earliest candidate that would be re-billed
    trigger only if R >= BATCH and (expected_remaining · R · c  >  S · (1 − c)  or  context >= safety limit)
        c from the provider's recorded prices; unknown price -> treat as 0.02 (act only for safety)
    replace each candidate, in one pass, with a reference:
        tool, target, size, status, first and last lines, "recall(ref)"
    append the Controller checkpoint (only here, only if changed)
    log one record: what moved, tokens, expected break-even

recall(ref [, lines | pattern]):                     # a Nova-allowed tool, own session only
    return the original from the log; mark it reused (so it is not selected again)

guard: an edit whose old text exists only behind a reference -> tell the model to recall it first
last resort: DSH native compaction, admitted and budgeted by the Controller
every request: record uncached, cache read, cache write, output, recalls, summary calls
```

Invariants: originals stay in the DSH log; roles, call IDs and order never change; instructions and assistant text never move; the prefix changes only at a recorded boundary; every model call is admitted; any error leaves the native context **and logs why**.

Start with recency plus never-reused, K=20–40. Add signals one at a time, keeping each only if replay shows **fewer misses at equal or lower cost**.

---

## 12. Minimal prototype and evaluation

### Order of work

| Phase | Work | Gate to continue |
| --- | --- | --- |
| **0** (not Continuum, do regardless) | Trim the 16 always-refused tools from the worker preset; fix Nova's cached-input accounting (audit F7); admit summary calls (F8); log per-request cache fields | Journal matches the session log; success unchanged |
| **1** Workload and replay | Replay harness on DSH session logs. Record **long Nova tasks on a realistic repository** | **Does Nova have tasks whose requests exceed about 50,000 tokens or 40 requests? If not, stop** |
| **2** Offline | Policy and recall behind a flag; replay on those logs | At the target provider's real `c`, cost **≤ 90%** of baseline B **in the pessimistic bound**, with fewer than 15% of quoted reuses missed |
| **3** Live (separate approval) | Paired runs | Below |

### Arms

**A** native DSH, current Nova (after phase 0). **B** native DSH with **lowered thresholds** and pruner: the real competitor. **C** plain batched recency masking **with** recall. **D** C plus reuse protection and the Controller checkpoint. If D does not beat C, ship C or nothing and drop the rest.

### Live criteria (set before running)

| Criterion | Pass |
| --- | --- |
| Cost per **accepted** task at real prices | D ≤ 90% of B, with the spread shown |
| Success (same Sentry and review gates) | Not worse: no more than one extra failure per 20 paired tasks, and none traced to missing information |
| Recall behaviour | On tasks seeded to need evicted evidence, the model recalls (or rereads) it every time it acts on it |
| Edits against referenced content | None applied from guessed text |
| Requests per task, wall time | ≤ 110% of B |
| Cache read share | Reported per request; no unexplained drop outside boundaries |
| Overhead | No extra model call except recalls and admitted summaries |

**Kill if:** phase 1 finds no long workload; C matches D; the provider's `c` is near 0.02 and cost gains vanish; or any success loss is traced to unnoticed eviction.

Task set: tasks that need an early or mid-result fact late; superseded facts; repeated and changed re-reads; long test logs; large exploration; and tasks where history is irrelevant. OpenCode Go only unless you decide otherwise. Several repetitions per task, arms interleaved.

### Effort [estimate]

Phase 0: 1–3 days. Phase 1: 2–4 days plus the cost of recording long runs. Phase 2: 4–7 days (policy ~300 lines, references and metadata ~200, recall and Nova allow-rule ~150, checkpoint ~200, accounting and tests the rest). Phase 3: mostly run time and tokens, which need your approval.

---

## 13. What I do not know

1. **No long Nova workload exists in the data.** Every real Nova run was on a tiny test repository.
2. The long traces come from another agent whose behaviour already reflects its own truncation and compaction.
3. Quoted reuse understates need. Real miss rates are higher by an unknown amount.
4. The 44% of unmodelled context makes the cost range wide.
5. No model was run with references, so recall behaviour is entirely untested.
6. Cache prices and cache behaviour for Muse and GLM on OpenCode Go are unverified.
7. A lowered-threshold DSH with its pruner was **not** simulated; arm B is where that is settled.
8. Real provider wire bytes after a surface replacement were not captured.
9. The refused-tool estimate uses characters ÷ 4; most real sessions predate today's preset.
10. The literature search was targeted, not systematic. Folio's per-task cost figures and some ablations, CliffCompaction's metered costs and ReCAP's failure examples came from tool-extracted summaries of long papers, not text I checked.

---

## Reproduce

```bash
python3 docs/architecture/evidence/continuum/trace_study.py <transcript.jsonl> [more]
```

```bash
NEXUS_RUNTIME_ROOT=<install> node docs/architecture/evidence/continuum/dsh-seams.cjs
```

```bash
node docs/architecture/evidence/continuum/nova_runs_study.cjs <session log directory> [more]
```

`TRACE_K` and `STUDY_OUT` select the window and output file. [`cross_session_study.cjs`](evidence/continuum/cross_session_study.cjs) gives the cross-session figure and [`current_prefix.cjs`](evidence/continuum/current_prefix.cjs) today's tool schemas. The saved files hold aggregates only: no transcript or session text.

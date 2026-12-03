# Context Compiler V2 and Nexus context compaction: technical audit

2026-11-28. Branch `work/context-audit`, from `db7dc904` (latest Nova line). Pinned DSH `0.2.2-rc.1`. **Audit only: no product code changed.** No provider call was made; every run was in a sandbox that blocks all network access except loopback, with an empty environment. Evidence and reproduction: [`evidence/context-audit/`](evidence/context-audit/).

Labels used below: **[run]** observed in an offline run on the pinned DSH or the shipped code; **[code]** read from source, not executed; **[lab]** run in the repository's research laboratory, a private copy with the production write switch forced on; **[hypothesis]** not measured.

---

## 1. Executive verdict

**On the pinned DSH, Nexus's custom context optimisation does nothing.** Neither Context Compiler V2 nor the custom compaction changes a single model request. Integrating the existing code into Nova would add no optimisation.

| Component | State on `0.2.2-rc.1` |
| --- | --- |
| **Live compaction** ("V1", in `AihController.cjs`, Engineering only) | **Dead twice.** Its trigger listens for an event the pinned DSH no longer emits **[run + code]**. If it were triggered, DSH rejects its history rewrite **[run]**. |
| **Context Compiler V2, active mode** | **Off and unable to run.** Off by default **[code]**. Its memory cannot be written: a switch is hard-coded to `false` **[code, tests]**. With the switch forced on, it still falls back on every real request, for two further format reasons **[lab]**. |
| **Compiler V2 shadow/observe** | Off by default; never changes a request **[code]**. |
| **CCv2 "apply", generation, retention, pressure modules** | 9 modules, 7,440 code lines, unreachable from any plugin **[static]**. |
| **Nova** | Loads no Nexus context module, with any provider **[static, installed plane]**. It runs DSH's own compaction and pruner. |

The likely cause **[hypothesis]**: the subsystem was built for DSH `0.1.1-rc.2`, which `main` still pins. The 0.2 migration changed usage events, the system prompt's place in history and the tool-result format, and the context code was not ported. I did not run it on 0.1.1.

**Behind the breakage are design problems.** When the lab forces Compiler V2 to compile, it drops **every tool result** without saying so, and puts the rest, including the assistant's own words, into **one user message**. A user constraint gets no typed protection, because nothing ever records one. When the live compaction's rewrite is allowed in a counterfactual, it keeps 4 of 12 planted facts.

**Recommendation: option D.** Replace it with a much smaller engine built on DSH's own supported seams, reusing a few ideas (§9, appendix C). Do not integrate the current code into Nova.

---

## 2. Actual runtime architecture

### 2.1 What loads where

```
DSH composition (scripts/Build-NexusHomePatch.cjs)
├─ preset aih-engineering / aih-muse
│   ├─ DSH standard plugins: compaction-basic, tool-result-pruner, token meter, ...
│   └─ AihController.cjs
│        ├─ "V1" task-boundary compaction ─ scripts/ContextLifecycle(.Cli).ps1   (one new pwsh per call)
│        ├─ ContextMemoryProducerHostV2   → read-only session observer (writer disabled)
│        ├─ ContextCompilerShadowHostV2   → llm/stream observer, default off
│        ├─ ContextCompilerActiveHostV2   → agent/request projection, default off
│        └─ ContextCompilerActiveOpencodeHostV2 → llm/stream projection, default off,
│                                           only opencode-go/muse-spark-1.3-contributor
├─ preset aih-nova-worker
│   ├─ DSH standard plugins: compaction-basic, tool-result-pruner, token meter, ...
│   └─ Nova-WorkerPlane.cjs             (no Context*.cjs, no Muse reasoning governor)
└─ host: controller.cjs                 (no Context*.cjs reachable)
```

### 2.2 Why each custom path is inert

| # | Break | Evidence |
| --- | --- | --- |
| B1 | The compaction pressure signal is recorded only for `assistant/chunk` events (`AihController.cjs:3246`, its single caller). The pinned agent loop records and publishes `assistant/message` only. In pinned DSH, only the old session-format migration packages mention `assistant/chunk`. | **[run]** event types of a real session; **[code]**. The engineering usage parser (`:230`) has the same filter. |
| B2 | `freezeCompactionBoundary` (`:1737`) replaces a range starting at history node 0. In DSH 0.2 node 0 is the system prompt: *"node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node"*. | **[run]** shipped selection functions, shipped checkpoint renderer, the controller's append loop, real DSH session. I did not run a whole Engineering host. |
| B3 | All durable CCv2 writes assert `durableMutationEnabledV2()`, which returns `false` in source (`ContextDurableMutationPolicyV2.cjs`, commit `23e30994`, "until mutation-time fencing is verified"). PowerShell has the same refusal. The producer installs as a read-only observer, so the pages and sealed checkpoint that both active hosts need are never written. | **[code]**, `ContextRestrictedProductionV2` passes |
| B4 | With B3 forced off: the producer's coverage omits the DSH 0.2 system message, so `checkLiveCoverageV2` (`ContextCompilerShadowHostV2.cjs:653`) rejects every real request (`active-current-turn-invalid`). | **[lab]** uncovered message `0:system` |
| B5 | With B3 forced off and the old request shape: `callIdsOfMessage` (`:697`) recognises a tool result only as a `tool-result` content block. DSH 0.2.2 sends a `role: "tool"` message with `toolCallId`. Every finished tool call looks open, and compilation fails: `protocol-open tool call call_2_1 has no committed result`. | **[lab]** |

---

## 3. Algorithms as implemented

### 3.1 Live compaction ("V1")

Intended: after a verified task completes, replace that task's history with a short authoritative checkpoint before the next task.

```
on session event e:                                   # never true on DSH 0.2.2 (B1)
  if e.type == 'assistant/chunk' and engine in {muse, dual root roles}:
      pwsh record-root-usage: latest := uncachedInput + cacheRead      # cache WRITES omitted

on authoritative task COMPLETE:
  if latest < 120_000: KEEP                           # one constant, any model window
  checkpoint := fixed template from the task ledger and Git facts
  cut := balancedRetainCut(surface, maxTailNodes=6, maxTailChars=6000)
         # newest whole nodes, tool calls and results balanced; if none fits: KEEP
  segments := split(surface before cut, around DSH runtime-context nodes)   # includes node 0 (B2)
  persist operation (lifecycle state machine, lock, heartbeat, durability proof)

before EVERY later model step of a bound task:
  pwsh snapshot                                       # a new PowerShell process each time
  if an operation is pending:
      for segment in segments:
          append SAME checkpoint message, replacing segment    # one copy per segment
```

| Question | Answer |
| --- | --- |
| Retained | At most 6 newest history nodes totalling at most 6,000 characters; DSH runtime-context nodes |
| Removed | Everything older: all file contents, tool output, reasoning, intermediate decisions, mid-task user instructions |
| Summarised | Nothing is summarised. A template lists task description (first 4,000 chars), status, acceptance criteria, verification outcomes, HEAD, changed files, final assistant report (4,000), **final user request (2,000, last)**; the whole text is cut at **6,000** characters, so the end is lost first (`ContextLifecycle.ps1:672`) |
| Relevance | None. Recency for the tail; fixed fields for the template |
| Budgets | None beyond the character caps |
| Tool call/result pairs | Kept balanced (a sound rule) |
| Constraints | Survive only if inside the task description's first 4,000 characters, the final report or the final request |
| Model-assisted | No. Deterministic, no extra inference |
| Complexity | Cut selection O(n); segment split O(n·m). Process cost dominates: 9 PowerShell call sites at completion and 25 in the apply function, 0.33–0.46 s per start in two runs **[run: render call]** |
| Failure mode **[code]** | A rejected append is caught at the end of the apply function, which only logs `context-compaction-apply-failed`. The stored state is not changed, so the operation stays pending and is retried on **every later step** |

### 3.2 Context Compiler V2 (intended; reachable only in the lab)

```
producer (per session event, synchronous):
  units := user text, assistant text, balanced tool transaction → immutable content-addressed pages
  tier(unit) := PINNED/HOT for the current generation or checkpoint-referenced; WARM while "not provably
                irrelevant"; else COLD                                   # ContextMemoryProducerV2.cjs:372
  at each turn end: seal checkpoint(manifest from the task ledger, typed task authority)
  rewrite tool-transaction index, coverage hashes and staged.json        # on every tool result

active projection (per root model request):
  require: policy mode 'active'; route with a verified counter; sealed checkpoint; staged pages;
           every non-current live message covered; no open tool protocol          # any failure → native request
  candidates := pinned requirements/constraints/decisions + HOT/WARM pages       # no retrieval, no scoring
  view       := deterministic compile (fail closed)
  pack       := keep by tier priority under hardMax/target; compress by a ladder of
                full → structured → extractive → reference forms
  render     := ONE text; request.messages := [that text as the current user turn]
                (OpenCode variant: the text is appended to request.system, and the open turn stays native)
  count with the route's counter; if over budget → native request
```

| Question | Answer (**[lab]** counterfactual unless noted) |
| --- | --- |
| Retained | Objective and acceptance criteria; user texts; assistant texts; tool **calls** as text; the current turn |
| Removed | **All tool results** (5 calls rendered, 0 results), with **no notice** and no tool to fetch them. The retriever (`ContextRetrieverV2`) is not used by the active hosts **[static]** |
| Summarised | No model summary. Deterministic compression forms only |
| Relevance | Tier by generation and "provably irrelevant"; no task-aware or content relevance |
| Constraints and decisions | The sealed checkpoint held `constraints: []`, `decisions: []` although the session stated three constraints and one decision. `applyTaskAuthorityMutationV2`, the only way to record one, has **no runtime caller** **[static]**. They survived here only as ordinary text; the superseded and the current Node version both appear, unresolved |
| Tool protocol | No invalid protocol is sent, because calls become plain text. That is also the defect: the model sees calls without outcomes |
| Authority | The assistant's earlier words and the call arguments arrive in the **user** role |
| Budget | Native route: window minus host prefix, tools, framing, output and reserve. OpenCode route: hard-coded `{ hardMax: 60000, target: 50000 }` on a 1,048,576-token window (`ContextCompilerActiveOpencodeHostV2.cjs:437`) |
| Activation (OpenCode) | At about 907,018 tokens of a 1M window on a route without reasoning replay **[test text]**. The authors' own replays found that dropping the open turn's reasoning loses continuity (`ContextActivationPressureV2.cjs` header), so there it is only an overflow safety net |
| Deterministic | Yes. No model takes part |
| Complexity **[code]** | Per root request it reads all staged pages, hashes all live messages, compiles, sorts, renders and counts: O(history) per step, so O(n²) over a task. The producer also rewrites growing files per tool result: O(n²) bytes |

### 3.3 Native DSH, for comparison (`dsh-compaction-basic`, `dsh-compaction-tool-result-pruner`)

```
before each step (and on model switch):
  if model window unknown: warn once, do nothing
  threshold := floor(min(0.8·window, window − outputCap − 65,536))        # ≤ 0 → warn, do nothing
  if tokenMeter(session) < threshold: return            # anchored on provider usage: input+cacheRead+cacheWrite
  prune: every tool result > 8,192 chars → first 4,096 + marker + last 1,024    # visible marker, no model call
  if now below threshold: return
  summarise an older range with ONE model call that reuses the conversation as its prefix; keep ~16% tail
on CONTEXT_WINDOW_EXCEEDED: prune, compact, retry
```

---

## 4. Quantitative code inventory

Non-blank, non-comment lines ([`inventory.py`](evidence/context-audit/inventory.py), [output](evidence/context-audit/inventory.txt)).

| Part | Files | Code lines |
| --- | --- | --- |
| `config/Context*.cjs` | 47 | **31,708** (39,569 total) |
| – reachable by `require` from an Engineering plane | 38 | 24,268 |
| – **unreachable from any plugin** (tests only) | 9 | **7,440** |
| – reachable from Nova's worker plane or the host Controller | 0 | 0 |
| `config/Muse*.cjs` | 5 | 1,724 |
| `AihController.cjs` (context is one concern of it) | 1 | 2,992 |
| Context PowerShell and related scripts | 4 | 2,453 (`ContextLifecycle.ps1` alone is 1,947 raw lines) |
| `tests/Context*` | 122 | 36,470 |
| Design record `context-compaction-v2.md` | 1 | 6,526 raw lines |

Unreachable: `ActiveApply`, `ActiveApplyLockClient`, `CompleteTask`, `GenerationRuntime`, `Pressure`, `RecoveryFault`, `RepositoryEvidenceSource`, `Retention`, `Shadow`. "Reachable" is an upper bound: B1–B5 show reachable code that cannot take effect.

- **Exports:** 609 of 894 exported names have no runtime caller outside their own module (static, by name).
- **Duplication:** 39 helper names are defined in more than one context module, 166 extra copies. `sha256HexUtf8` in 30 modules, `isPlainObject` in 25, `unknownKeyOf` in 22, `canonicalJsonOf` in 17, `deepClone` in 12.
- **Implemented twice:** checkpoint rendering, operation persistence, apply locks and the durable-write refusal exist in both JavaScript and PowerShell **[code]**. Tool-pair balancing is written separately in at least three places (`balancedRetainCut`, `pairLiveToolTransactionsV2`, producer units).

### Tests

[`test-results.txt`](evidence/context-audit/test-results.txt), 100 Node suites:

| Result | Suites |
| --- | --- |
| Pass against shipped code | 69 (3 of them need a Git identity) |
| Pass **only** in the research laboratory (`tests/Ccv2ResearchRunner.cjs`) | 17 |
| Fail in both modes or cannot run | 14: eight written for DSH 0.1.1-rc.2, three crash on the 0.2.2 API shape, one needs a 0.1.1-only package (**the only real-loop test of the OpenCode projection**), one needs native Linux, one has another developer's home path hard-coded |

**Why green tests missed the breaks:**
- The compaction suites that pass on a real DSH session build it **without a system message**, so the rejected node 0 never exists.
- `ContextCompactionBridge` supplies a hand-made `assistant/chunk` event.
- The active-compiler suites run only with the production switch rewritten, and stage pre-0.2 message shapes.
- Many assert codes, digests and byte equality. I found **no test or recorded measurement showing fewer billed tokens for equal task success.**

No context benchmark with a token-savings result exists in the repository. The "projected reclaim" figures in tests are arithmetic on estimates.

---

## 5. Ranked findings

| # | Severity | Finding | Source |
| --- | --- | --- | --- |
| F1 | Critical | Live compaction never triggers on the pinned DSH (B1) | `AihController.cjs:3246`, `:230`; `ContextCompaction.cjs:54` |
| F2 | Critical | Its history rewrite is rejected by DSH (B2) | `AihController.cjs:1737`, `:1988`; `ContextCompaction.cjs:131` |
| F3 | Critical | Compiler V2 cannot work in production (B3), and still cannot with B3 removed (B4, B5) | `ContextDurableMutationPolicyV2.cjs`; `ContextCompilerShadowHostV2.cjs:653,697,757` |
| F4 | High | When it does compile, all tool results vanish silently; assistant text moves into the user role | **[lab]**, §6.3 |
| F5 | High | Constraints and decisions are never captured as state | no caller of `applyTaskAuthorityMutationV2` |
| F6 | High | Live design loses most information even if repaired: 4 of 12 facts; a 6,000-character cap with the final request last; a fixed 120,000-token trigger | `ContextLifecycle.ps1:19,672` |
| F7 | High | **Usage accounting is wrong in two places.** The Nexus trigger omits cache writes. **Nova's budget settles uncached input only** (`nova-simple.cjs:271`) | §6.4 |
| F8 | High (Nova) | DSH compaction summary calls pass Nova's route check but are **not admitted or budgeted** | `nova-simple.cjs:395–401` |
| F9 | High (if enabled) | The OpenCode projection sends prompt content to **`api.meta.ai`** with a Meta key to count tokens: one request per unique text segment, plus the payload. The user chose OpenCode Go. Inactive today | `ContextRemoteCounterMuseV2.cjs:8,10,822` |
| F10 | Medium | A PowerShell process is started before every model step of a bound Engineering task for a feature that cannot act **[code; start time measured separately]** | `AihController.cjs` `maybeApplyContextCompaction` |
| F11 | Medium | A rejected rewrite is only logged, stays pending and is retried each step; with several segments the same checkpoint would be inserted once per segment **[code]** | `AihController.cjs:1983–1995, 2048` |
| F12 | Medium (if enabled) | CCv2 memory, which holds transcript content, is written under the **user's workspace** (`.ai-harness/ccv2/`). Redaction is applied; I found nothing that excludes the folder from the user's Git | `ContextMemoryProducerV2.cjs:107` |
| F13 | Medium | Hard-coded to one model: OpenCode projection accepts only `opencode-go` + Muse; Meta counter; Responses wire projector; the activation rule copies DSH **0.1.1**'s 0.8 ratio and ignores 0.2.2's headroom term | `ContextCompilerActiveOpencodeV2.cjs:6`; `ContextActivationPressureV2.cjs:69` |
| F14 | Medium | Excess scope: page store, snapshots, trust seals, generations, leases, authority certification and lifecycle machines re-implement or surround what DSH's durable log and surface already provide | §4 |

### The audit's effectiveness questions

| Question | Answer |
| --- | --- |
| Does CCv2 reduce actual input tokens? | **No, not on the pinned DSH.** In the lab counterfactual the compiled request was 1,606 tokens against 42,070, by deleting every tool result. That is not evidence of useful savings |
| Do estimates match provider tokenisation? | Only DeepSeek has a local tokenizer. Nothing was compared with a provider's billed count. §6.4 compares estimates with each other |
| Is prompt caching preserved? | Switching to a compiled request replaces the whole history, so the cached message prefix is lost. Between two consecutive compiled requests, 7,523 of 7,610 characters stayed an identical prefix **[lab]** |
| Extra inference? | CCv2 and V1: none. The OpenCode path: extra **counting** calls to another vendor. DSH summary: one call |
| Wasted repeated work? | Yes: F10, F11, per-step full rebuild |
| Can relevant information be removed? | Yes, measured (F4, F6) |
| Do instructions get weaker? | Yes: V1 can truncate them away; CCv2 leaves them as undifferentiated text |
| Invalid tool relationships? | Not as protocol. CCv2 orphans calls from results; V1 and DSH keep pairs |
| Repeated compaction cycles? | V1: the retry loop in F11. DSH: bounded retries, then an error if still above threshold |
| When would enabling CCv2 be worse than DSH? | Always, as it stands. Even repaired: it drops all tool output where DSH's pruner keeps head and tail with a marker; it flattens roles; it discards the cached prefix at activation; for Muse it depends on a second vendor |

---

## 6. Offline experiments

### 6.1 Fixture

Four turns, five tool calls (one identical repeated read), a failing test, early constraints, a later correction of an earlier constraint, a decision, a failed attempt, a final report and a new request. Twelve marked facts. The four facts inside tool output sit **in the middle** of large results, which is deliberately hard for head-and-tail pruning. It is small and synthetic: it shows mechanisms, **not** typical savings.

Tokens are counted with the local DeepSeek V4 tokenizer over message text (tool schemas excluded). It is exact for DeepSeek models only.

### 6.2 Real pinned DSH agent loop ([script](evidence/context-audit/compaction-experiment.cjs), [output](evidence/context-audit/compaction-experiment.txt))

| Case | Input summed over 9 requests | Final request | Extra model calls | Facts in final request | History rewritten at |
| --- | --- | --- | --- | --- | --- |
| No compaction (1M window) | 259,345 | 42,070 tok / 142 KB | 0 | 12/12 | never |
| DSH compaction **with** pruner (100k window, threshold 34,464) | 194,469 | 9,632 / 36 KB | 0 | **8/12**: lost the four mid-result facts | step 8 |
| DSH compaction **without** pruner | 219,639 **plus the summary call** (it was given 67,179 characters) | 22,217 / 74 KB | 1 | 9/12 outside the summary text* | step 8 |
| **Nexus live compaction** | 259,345 | 42,070 | 0 | 12/12 | **never: the append was rejected** |
| *Counterfactual:* Nexus rewrite with node 0 excluded | 218,221 | 946 / 5 KB | 0 | **4/12** | step 9 |
| *Sketch:* identical result replaced **when it arrives** | **183,733** | 29,468 / 101 KB | 0 | **12/12** | **never** |

\* The native summary is model-written in production; here it was a fixed marker. The two missing constraints were **in** the summariser's input, so whether they survive depends on the model. Nothing is claimed about summary quality.

Observations:
- With the default 65,536-token headroom, DSH does **nothing** on a 40,000-token window **[run]**. On the pinned defaults, a 128k window with a 32,768 output cap would start at 29,696 tokens **[arithmetic]**.
- On a 1M window DSH starts near 838,000 tokens. Bounded Nova tasks will rarely reach it, so for Nova the value of context work is **billed cost per step**, not fitting the window **[hypothesis]**.
- The pruner changed old results, so only 6% of the previous request remained a reusable prefix at that step.
- The sketch's 29% reduction comes entirely from the one repeated 40,000-character read in this fixture. It is **not** an expected saving.

### 6.3 Compiler V2 pipeline ([script](evidence/context-audit/ccv2-pipeline-lab.cjs), [as shipped](evidence/context-audit/ccv2-pipeline-lab.txt), [counterfactual](evidence/context-audit/ccv2-pipeline-lab-counterfactual.txt))

57 real DSH events → shipped producer → 3 sealed generations, 11 pages (2 PINNED, 1 HOT, 11 WARM decisions) → shipped native projection on a DeepSeek route.

| Input to the projection (write switch forced on in both) | Result |
| --- | --- |
| The request exactly as DSH built it | Native fallback, `active-current-turn-invalid` (B4), 114–125 ms |
| System prompt moved to `request.system` | Native fallback, `active-compiler-failed` (B5) |
| *Counterfactual:* also teach the DSH 0.2 tool-result shape | Compiled in 94–99 ms: 1,606 tokens / 8 KB. Facts 8/12; **all four tool-output facts lost**; no omission notice |

The OpenCode projection was **not** run end to end: its real-loop test cannot start on 0.2.2.

### 6.4 Accounting, estimates, latency ([script](evidence/context-audit/accounting-experiment.cjs), [output](evidence/context-audit/accounting-experiment.txt))

| Usage record (DSH form: `input` is uncached) | DSH meter | Nexus trigger | Nova settlement |
| --- | --- | --- | --- |
| input 400, cache write 90,000 | 90,400 | 400 | **400** |
| input 1,200, cache read 118,000, write 4,000 | 123,200 | 119,200, below 120,000 | **1,200** |
| input 121,000, no cache fields | 121,000 | 121,000 | 121,000 |

The "Nexus trigger" column feeds the function the old event shape; on the pinned shape it returns nothing. An earlier real OpenCode Go run showed the same Nova gap: 8,945 journalled against 30,788 input ([subscriptions report §8](NEXUS-SUBSCRIPTIONS.md); not re-run).

| Text | DeepSeek tokenizer | characters ÷ 4 | difference |
| --- | --- | --- | --- |
| Source code | 15,805 | 15,188 | −4% |
| Prose | 14,130 | 15,000 | +6% |
| JSON | 1,533 | 1,412 | −8% |
| Repetitive test log | 12,600 | 10,268 | −19% |

On the whole fixture request, characters ÷ 4 was 18% below the tokenizer. Latency across two runs (the saved outputs hold the second): tokenizer load 146–162 ms; counting 60 KB 43–71 ms; one PowerShell checkpoint render 332–460 ms; V1 cut selection under 1 ms.

---

## 7. Comparison with native DSH

| Capability | DSH 0.2.2 | Nexus today |
| --- | --- | --- |
| Works on the pinned runtime | Yes | No |
| Pressure measurement | Provider usage including cache reads and writes, plus a character estimate | Omits cache writes; receives nothing |
| Threshold | From window, output cap and headroom; configurable per model | Fixed 120,000 (V1); copied old ratio (CCv2) |
| Model-free reduction | Pruner with a visible marker | CCv2 drops results without a marker |
| Summary | One model call reusing the cached prefix | None (template, or deterministic render) |
| Durable, replayable history change | Yes, surface replace with lifecycle events | Parallel page store, operations, locks |
| Overflow recovery | Yes | OpenCode path only, as a "safety net" |
| Cache behaviour | Changes history only at pressure; `in-history` system updates | Whole-history replacement at activation |
| Unknown window | Does nothing (warns) | CCv2 refuses |

**Native DSH weaknesses worth fixing:** it only acts near the window, so it does nothing for cost on large windows; pruning happens only at pressure and then rewrites history; a middle cut can delete the failing line or a signature (shown); the summary is model-dependent; it does nothing when the window is unknown or smaller than the headroom.

---

## 8. Algorithmic improvements

The goal should be **billed cost per accepted task at equal quality**, not a smaller request.

**Cache arithmetic [hypothesis, to be measured].** Rewriting history removes `R` tokens from each of `N` later requests, but `S` tokens after the first edit must be processed uncached once. With cached price `pc`, uncached `pu` and any summary cost `C`, it pays only when `N·R·pc > S·(pu − pc) + C`. At `pc/pu = 0.1`, that is `N·R > 9·S + C/pc`. A rewrite near the end of a short task can cost more than it saves.

| Direction | Verdict | Why |
| --- | --- | --- |
| **Reduce results when they arrive** (before they enter history) | **Do first** | No cache break, no model call. Measured on the fixture's duplicate: −29%, 12/12 facts |
| – identical or unchanged re-reads → reference | First | Exact and safe if the earlier copy is still in context; must be restored if that copy is later pruned |
| – structured reduction for known shapes (test and build logs: keep failures, counts, tail) | Next, measured per tool | Lossy, so it needs the retrieval below |
| – full output kept by content hash, fetched by a tool | Required for any lossy step | CCv2's evidence-reference idea, made usable |
| **Correct accounting** (all input classes, all calls) | **Prerequisite** | Without it no benchmark is meaningful (F7, F8) |
| **Pin instructions verbatim** (user messages, Controller objective, acceptance criteria, findings) outside any summary | Do | User text is small; deterministic. Do not guess "decisions" from prose |
| Cache-aware gate before rewriting history | Do | Uses the arithmetic above |
| Adaptive thresholds from window, output cap and prices | After measurement | DSH already allows per-model policy |
| Better estimation | Keep DSH's meter anchored on provider usage | A per-model tokenizer is rarely worth shipping; never call another vendor to count |
| Incremental compilation | Not needed if history is not rebuilt | |
| Semantic or embedding relevance, model-assisted selection | **Not now** | Extra calls or machinery, no evidence of need |
| Hybrid: deterministic first, DSH summary only under real pressure | Yes | DSH already provides the summary; give it the pinned items as protected input |

---

## 9. Target architecture (proposal)

One small module, shared by Nova and any other mode, with **no** Engineering, EM v1/v2 or Muse dependency. It changes context only through DSH's supported seams, so DSH's log stays the single record of what the model saw.

```
tool result ──► L1 ingestion (tools/post-execute, deterministic, never rewrites history)
                 dedup unchanged · per-tool reducers · full copy by hash + read-back tool · visible notice
history      ──► L2 pinned ledger: verbatim user instructions + Controller facts, appended in history
pressure     ──► L3 DSH compaction engine and pruner (supported surface replace)
                 + cost gate · protected pinned items · summary calls admitted by the Controller
every request ─► L4 meter: uncached / cache read / cache write / output / summary calls → N02 settlement
```

Rules: fail open to the native request; never remove without a visible marker; never move text between roles; never call a provider the user did not select; every model call is Controller-admitted; memory lives in Controller data, not the workspace.

### Nova compatibility

| Area | What the design must handle |
| --- | --- |
| Simple | One session, one prompt: L1 and L4 give immediate value |
| Complex | Prompts the **same** session again with orchestrator guidance (`nova-complex.cjs:286`): in-session compaction matters here; guidance is a pinned instruction |
| Parallel | Isolated sessions and workspaces per node (`nova-parallel.cjs:479`): all caches and dedup state must be per session |
| Repair | A new task and session (`sentry-repair.cjs` → `nova-foundation.cjs:507`): nothing carries over; the "task boundary" compaction concept does not apply to Nova |
| DSH compaction | Already loaded in the worker preset. Needs F8 fixed and declared windows (settings declare one on OpenCode Go only for Muse; other windows come from DSH's catalog, not checked) |
| Authorization | Admission happens per step at `agent/request`; the reservation is a fixed input bound (24,000 in the development composition), not the real size |
| Durable history | Use DSH surface operations only. A request rewrite at `llm/stream` (CCv2's method) would make Nova's checks, DSH's meter and the wire disagree |

**Engineering dependencies to remove** if any code is reused: session bindings and `.ai-harness` ledger readers, `ContextLifecycle*.ps1`, `engine`/`muse_main`/`executionClass` conditions, Muse route constants, the Meta counter, routing-policy sections.

---

## 10. Minimal roadmap

Each step ships alone, behind a flag, with its own offline tests on a **real pinned session that includes a system message**.

0. **Stop the dead cost (separate decision):** disable the V1 hooks so no PowerShell is started per step. Keep the code until step 5.
1. **Measurement (L4).** Fix Nova settlement (F7), admit and settle summary calls (F8), write one per-request record. *Exit:* journal matches the DSH session log for every provider's usage shape.
2. **Dedup at ingestion.** Visible reference; invalidated if the referenced copy leaves context. *Exit:* fixtures show no fact loss and no prefix change.
3. **Pinned ledger** and its protection across DSH compaction. *Exit:* constraints present after forced compaction, including the superseded-constraint case.
4. **One reducer at a time** (test logs first) with hash store and read-back tool. Keep only reducers that pass §11.
5. **Remove** the CCv2 tree and V1 once nothing imports them, in its own change with the Engineering regressions. Keep the history in Git.
6. **Cost-gated compaction policy**, only if measurements show long tasks need it.

Rough size **[estimate]**: steps 1–4 are on the order of 1–2 thousand lines with tests, against 31,708 lines today.

---

## 11. Benchmark methodology

**Offline gate (free, every change).** Replay recorded and synthetic sessions on the pinned DSH. For each arm record: serialized bytes; tokens by the same counter; **first differing byte against the previous request** (cache); extra calls; latency; and whether each labelled fact the task later needs is still reachable. Reachability, not text length, is the pass condition. Include: long coding sessions, very large outputs, repeated and **changed** re-reads, failed attempts, multi-round Complex tasks, early constraints, superseded facts, repeated compaction, and facts placed head, middle and tail.

**Arms:** (A) DSH with compaction off; (B) DSH defaults, the real baseline; (C) B with tuned pruner; (D) B + dedup; (E) D + pinned ledger; (F) E + one reducer. Existing CCv2 is not an arm: it cannot run.

**Paid runs (separate approval; OpenCode Go only unless you say otherwise).** Paired: same tasks, model, effort and limits; arms interleaved; several repetitions each; pre-registered task set, including tasks that need early or mid-result facts. Primary: **billed cost per accepted task**, with acceptance by the same Sentry and review gates. Report separately: uncached, cache-read, cache-write and output tokens, summary calls, requests per task, wall time, success rate. Report spread, not only means. Stop an arm if success falls. Never infer savings from character counts or from a smaller final request.

Record for each provider whether it reports cache fields at all; a missing field is **unknown**, not zero.

---

## 12. Remaining uncertainties

1. Behaviour on DSH 0.1.1-rc.2 (`main`) was not run; the "broke in migration" explanation is inferred.
2. No full Engineering host was run. B1 and B2 rest on the pinned DSH's real events and write rule with the shipped functions, and on reading the controller.
3. The OpenCode projection was not executed end to end; its behaviour comes from code, and B3 and B5 from shared functions.
4. The native compiled path was measured on one synthetic session. Other shapes may fail or keep differently.
5. No provider tokenizer other than DeepSeek's, and no billed count, was compared. GLM, Kimi and Muse counts are unknown.
6. Prompt caching on OpenCode Go was not measured; "prefix preserved" means identical bytes, not a confirmed cache hit.
7. Native summary quality is model-dependent and untested.
8. Export and duplication figures are static; dynamic use by name could be missed.
9. The V1 retry loop and duplicate-checkpoint behaviour are from code.
10. Lease fencing needs native Linux. Windows was not examined.
11. The Rust "Nexus Native" code on `main` (`native/nexus-broker/src/context.rs`) is a separate product and out of scope.

---

## Appendix A. Component verdicts

**Keep** means keep the idea or a small piece, not the module as is.

| Component | Verdict | Reason |
| --- | --- | --- |
| Balanced tool-pair retention rule | **KEEP** (idea) | Sound; DSH's compaction also protects pairs |
| Fail-to-native on any doubt | **KEEP** (idea) | Right safety direction; but silent total fallback also hid that nothing worked, so report it |
| Secret redaction before persistence (`CheckpointV2.redact…`, page-store rules) | **KEEP**, extract | Useful for any stored tool output |
| Content-addressed full evidence with references | **IMPROVE** | Right idea; needs a read-back tool and a small store |
| DeepSeek tokenizer registry with pinned data | **SIMPLIFY** | Honest and exact for one family; offline benchmarking only |
| Constraint/decision authority records | **REPLACE** | Never fed. Use verbatim user messages and Controller records |
| Memory producer, tiers, page and checkpoint models | **REPLACE** | A second history that re-parses DSH internals; this is what broke |
| Compiler, budget allocator, compression ladder, renderer, layout | **REPLACE** | Whole-history rebuild, flattened roles, dropped results, O(n) per step |
| Active hosts (native, OpenCode), activation pressure, authority certification | **REMOVE** | Route-locked, off, cannot run |
| Meta remote counter and Responses wire projector | **REMOVE** | Sends content to another vendor; single-route |
| Shadow observer and comparison | **REMOVE** | Observes a compiler that is being replaced |
| Retriever and lexical index | **REMOVE** | Not used by any active path |
| The 9 unreachable modules | **REMOVE** | Unreachable |
| V1 lifecycle in PowerShell, operation state machine, lock and heartbeat | **REMOVE** | Cannot act; DSH already provides durable, replayable surface changes |
| `ContextCompaction.cjs` usage and surface helpers | **REPLACE** | Written for old events and surface rules |
| DSH compaction engine, pruner, token meter | **KEEP** (as they are) | The working base |

## Appendix B. Provider independence

**The algorithms are not model-independent.**

| Dimension | Finding |
| --- | --- |
| Tokenizers | One local (DeepSeek V4), one remote (Muse through Meta), a byte-counting test stub. Other routes fail closed |
| Windows | OpenCode logic requires exactly 1,048,576; V1 uses 120,000 for every window |
| Tool formats | Only pre-0.2 `tool-result` blocks; the wire projector targets OpenAI Responses |
| Reasoning | Native replay or none; compiled requests drop reasoning where replay is not supported |
| Caching | No cache model in selection or activation |
| Usage formats | DSH normalises providers to uncached + cache read + cache write. Nexus uses a subset, differently in two places |
| Muse | Activation, counter, budget constants and certification are Muse-specific. Nothing shows they generalise |

## Appendix C. The four options

No percentage is predicted for any option. The only measured figures are in §6.

| | A. Minimal fixes | B. Simplify and improve in place | C. Refactor, keep ideas | **D. Replace with a small engine** |
| --- | --- | --- | --- | --- |
| What | Port B1, B2, B4, B5; lift B3 | Delete unreachable code, then fix and trim the compiler | New architecture around the page/checkpoint model | §9 on DSH seams; keep rules, redaction, references |
| Benefit | Code runs again | Smaller, runs | Cleaner internals | Works with DSH, cache-safe first step, Nova-ready |
| Evidence | Fixing formats exposes F4 and F6: the repaired outputs lose tool output or most facts | Same core design | Core assumption (a rebuilt shadow history) is what broke and what flattens roles | Pinned DSH seams used in the runs; the dedup sketch kept all facts with no cache break |
| Complexity | Looks small, but B3 exists because fencing is unverified | High: about 24k reachable lines | Very high | Low to moderate |
| Regression risk | **High**: turns on untested history rewrites | High | High | Low per step; each is optional and fails to native |
| Token savings | Smaller requests by deleting information; net billed effect **unknown** | Unknown | Unknown | Unknown in general; mechanism measured on one fixture |
| Nova fit | Poor: Engineering and Muse bound | Poor to fair | Fair after long work | Good |
| Benchmarking | No honest baseline until quality loss is fixed | Late | Very late | Can start after step 1 |

**D is recommended.** C is the alternative only if you want deterministic whole-history compilation as the product's identity. Then it should still start with steps 1–3, because they are needed to prove any compiler is better than DSH.

## Appendix D. Reproduce

With `NEXUS_RUNTIME_ROOT` pointing at an install that has `app/` and `runtime/`, from the repository root:

```bash
python3 docs/architecture/evidence/context-audit/inventory.py
```

```bash
node docs/architecture/evidence/context-audit/compaction-experiment.cjs
```

```bash
node docs/architecture/evidence/context-audit/accounting-experiment.cjs
```

The lab pipeline also needs `GIT_CONFIG_GLOBAL` naming a file with a fixture identity; add `--counterfactual` for the third row of §6.3:

```bash
node docs/architecture/evidence/context-audit/ccv2-pipeline-lab.cjs
```

All runs used `env -i`, a temporary `HOME`, and `sandbox-exec` with [`no-network.sb`](evidence/context-audit/no-network.sb). [`run-context-suites.sh`](evidence/context-audit/run-context-suites.sh) runs the context suites; it needs a temporary `app` link to the pinned DSH app in the repository root.

**Reproduced:** after the report was drafted, the suites (through that runner), both experiments with saved results and the inventory were run again. Pass and fail per suite, token counts, surviving facts, the lab outcomes and the inventory were identical; only timings moved.

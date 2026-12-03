# Nova reviewer correctness (P0): the reviewer judges the task it was given

2026-11-30. Branch `work/reviewer-context`, from `work/competition-integration` (0ffa9e99), which is unchanged. **Offline only.** No
inference was used for this fix. Nothing is pushed, merged or activated.

## 1. The defect

Track M run 1 (`NEXUS-TRACK-M-RUN1.md` §2) showed that Nova's independent reviewer received **only the candidate's files**. It never saw:
- the user's request;
- what the Controller told the worker;
- what the candidate was meant to cover;
- the check results;
- what had changed.

It therefore judged every candidate against everything the repository's own specs describe. It rejected correct first steps for routes that
later requests were meant to add ("Most required v2 routes are absent"). Turn 1 failed in both arms for this reason. Nova acceptance went
0/3 without the conversation brief and 2/4 with it. The brief only helped because it happened to carry the request into the reviewer. That
covered later turns of a conversation, and never a first task or a host with continuity switched off.

## 2. What every reviewer now receives

`buildReviewInput` (config/nexus/review.cjs), with the context built by the Controller (`reviewContextOf` in nova-foundation.cjs) from its own
durable records. The worker supplies none of it.

| Section | Source | Simple / Complex / Parallel task | Sentry repair task |
|---|---|---|---|
| THE CURRENT REQUEST (the user's own words) | the task's immutable request | the request | **the feature's** request (the repair is linked to its origin task by the role-pin evidence) |
| CONTROLLER INSTRUCTIONS FOR THIS TASK | the Controller's brief to the worker | none | the repair brief (the defects to fix) |
| INTENDED SCOPE OF THIS CANDIDATE | the Controller, by task kind | "implement the current request; later work is out of scope" | "a REPAIR: fix exactly the defects listed, without regressions" |
| APPLICABLE CONVERSATION CONTEXT | the conversation brief frozen into the request | only when one was carried (continuity on, a later turn) | the same brief |
| VERIFICATION EVIDENCE | the plan's trusted check results (candidate integrity, unit, security, smoke) | each check, outcome and exit code | the same |
| CHANGES (against the workspace before this task) | the baseline snapshot the Controller now captures before the worker runs, and the candidate snapshot | added / modified / deleted, then bounded line diffs with 3 context lines | the same, against the repair's own baseline |
| FILES OF THE CANDIDATE | the captured candidate | changed files first, then the rest, for context | the same |

All of this works on the **first task of a conversation** and **with Conversation Continuity disabled**. The conversation section is the
only part that depends on continuity, and it is simply absent without it. The baseline capture is best-effort. When it is missing, the
input says "the workspace before this task is not available" and shows every file.

**Budget.** The request, instructions, scope, conversation, evidence and the change list come first and are never cut. Diffs and files fill
the remaining budget, and any cut is disclosed in the input. The existing reviewer input ceiling and admission are unchanged.

## 3. Independence and correctness are preserved

- The reviewer is still a different model from the worker and still reads the **captured snapshot**, not the live workspace. Its verdict
  is its own: the Controller does not reinterpret findings or classes.
- The reviewer must classify every finding:

  | Class | Meaning |
  |---|---|
  | `regression` | introduced by the change |
  | `requirement` | the current request or the Controller instructions are not met, or met wrongly |
  | `pre-existing` | already there, in code the change did not touch |
  | `out-of-scope` | later or unrequested work; "never a reason to fail" |

- It fails a candidate for a high or medium regression or requirement finding, or for any security or data-integrity problem in the
  changed code.
- It is told: **"Report every genuine correctness problem you notice, including pre-existing ones."** Nothing tells it to ignore a real
  defect. Pre-existing defects are reported and recorded with their class.
- The recorded check result now says exactly what the reviewer received: request, instructions, scope, conversation, number of checks,
  baseline present, number of changed files. A later audit can therefore tell a scope-blind review from an informed one.

## 4. The candidate-id mismatch and the review nonce

**Evidence.** 3 of about 375 real kimi-k3 reviews (about 0.8%) failed the echo check:
- 2 of 368 across all earlier campaigns (`NEXUS-CONTINUUM-STRUCTURED-GATE.md` §5);
- 1 in Track M arm A, turn 3. It held the task and ended that arm under the frozen stop rule.

The replies were normal-length JSON that parsed and had a verdict. Only the echoed `candidateId` differed from the expected
`cand_` + 64 hex, in inputs near the 120k-character ceiling. The reply text of the earlier cases was not stored, so the cause is not
established. A mis-copied 69-character id is the most likely explanation, but it is a hypothesis.

**Change.** The reviewer now echoes a **short Controller-bound review nonce** instead of the two long ids:
- `reviewNonce` is 8 characters of Crockford-style base32, with no I, L, O or U, so no look-alike characters.
- It is derived as `sha256("nexus-review-nonce/1" | runId | planId | checkId | candidateId | snapshotDigest)`.
- It is bound to this exact review run (the Controller's started-run record), plan, check, candidate and snapshot.
- It is deterministic for a run, so a restart that resumes the same run reproduces it.

| Property | Before | After |
|---|---|---|
| Identity validation | exact `candidateId` + `snapshotDigest` echo | exact, case-sensitive `reviewNonce`; a long id, if the model echoes it anyway, must still be exact (`candidate-id-mismatch`, `snapshot-digest-mismatch`) |
| Candidate binding | the reply names the candidate | the nonce is a hash over candidate, snapshot, plan, check and run; the result is recorded against the run's own binding as before |
| Replay protection | a reply for the same candidate in another run would pass | **stronger**: a reply recorded for another run of the same candidate fails (`nonce-mismatch`) |
| Fail-closed | invalid → inconclusive → held | unchanged; a missing nonce is `nonce-missing`; a mismatch records the echo diagnostics (length, common prefix/suffix, edit distance) |
| Hosts without a nonce | — | the legacy path (exact long-id echo) is kept for any binding without a nonce |

The nonce is **not** a secret and does not need to be. It is an echo token whose only job is to be copied correctly. Its security comes
from exact comparison against the Controller's own record.

## 5. Offline tests

| Suite | Result |
|---|---|
| `tests/NexusNovaReviewerContext.Tests.cjs` (new) | 3 groups. (1) Nonce: format, deterministic per run, every bound field changes it, exact, a reply for another run / a missing nonce / a wrong long id fails closed, classes kept. (2) Input: every section, change list and diffs, changed files first, the "report every genuine problem" rule, budget keeps the essentials and discloses cuts, missing baseline said. (3) End to end on the real Controller (UI fixture with a planted defect): the first task of a lifecycle without any conversation gets its request, scope, check results and diff; the Sentry repair review gets the feature's own request plus the repair brief as Controller instructions; every recorded result names what the reviewer received |
| Existing suites, scripted doubles updated to echo the nonce | Verification 25/25 and the full checkout regression (§7) |

## 6. Proposed live validation (needs approval; not run)

The smallest validation that answers both questions: do informed reviews stop scope-blind rejections without letting real defects through,
and does the nonce remove the echo failures?

1. **Reviewer replay on recorded candidates.** These are the 7 Track M run-1 candidates (arm A turns 1–3, arm B turns 1–4), with their
   baselines from the run hosts. Each gets the corrected reviewer, kimi-k3 on OpenCode Go only, 3 times. That is 21 reviews, roughly 2–3M
   input tokens, mostly cached. Compared with the recorded verdicts and with the hidden acceptance:
   - scope-blind rejections: a fail whose only blocking findings are later work. Expected: 0.
   - agreement with the hidden acceptance on the turn's own criteria.
   - nonce failures: expected 0 of 21.
2. **Planted-defect controls**, built offline on the L1/M2 reference repositories, 4 candidates × 3 reviews = 12:
   - (a) a correct first step: expect pass, with later work at most `out-of-scope`;
   - (b) the same step plus a planted regression in the changed code: expect fail with `regression`;
   - (c) a correct step in a repository with a planted pre-existing defect in untouched code: expect pass, with the defect reported as
     `pre-existing`;
   - (d) a step that misses part of its request: expect fail with `requirement`.
3. **Pass criteria:**
   - no scope-blind rejection;
   - (b) and (d) fail in at least 5 of 6 reviews;
   - (c) reports the pre-existing defect in at least 4 of 6;
   - 0 nonce failures in 33 reviews.

   33 reviews cannot bound a 0.8% failure rate. The nonce's rate is then measured over the M2 and L1x runs, which record every review
   result.

## 7. Regression

| Run | Result |
|---|---|
| 56 checkout suites, isolated env | 55 passed on the first pass. `NexusNovaVerification.RealProcess` still asserted the long candidate id in the review input; the failing assertion left its local server open, and the suite hung until the 900 s timeout. With the assertion changed to the nonce, it passes 5/5 |
| RealHost lane: a full lane root from this branch, with every preset closure prepared, presets and UI installed, then 8 RealHost suites | **All 8 pass**: Simple 10, Router 5, Complex 5, Parallel 8, Independence 7, Shell 6, Boundary 3, Sandbox 2. The first lane build had **refused** this branch: `muse-closure-missing: nexus/nova-conversation-brief.cjs` |

**Why the lane build refused.** The first version loaded the continuity module through an optional `require` inside a try/catch. The
preset dependency closure correctly rejects a static reference to a file the build does not ship. Hiding the reference from the checker
would have been wrong. The fix: in a build without Conversation Continuity, nothing references the brief module, and the conversation
section is empty, because a request cannot carry a brief there. The continuity integration renders it with `Brief.renderBrief`. Both M2
arms pass the closure.

## 8. How it combines with Conversation Continuity

`work/nova-conversation-continuity` added its own reviewer hook (`taskContext`: the request plus the brief). With this fix that hook is
**superseded**. When the branches are combined:
- `review.cjs` stays this branch's version;
- the continuity commit's reviewer hook in nova-foundation.cjs is dropped;
- the one `conversation` line in `reviewContextOf` becomes `Brief.renderBrief(v.request.context)`. This is
exactly how the M2 brief arm (`work/track-m2-brief`) was built. Its continuity suite passes with one test updated to the shared interface,
and its `review.cjs` is byte-identical to the M2 base arm's.

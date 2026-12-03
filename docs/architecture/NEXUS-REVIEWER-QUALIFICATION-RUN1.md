# Reviewer live qualification, run 1: FAILED gate G4; L1x not launched

2026-11-30, 21:10–21:19 UTC. Owner-approved: 33 reviews (21 of the seven recorded Track M candidates, 12 of four controls). OpenCode Go
only. The plan and gates were frozen before the first review (`tests/live/reviewer-qual/rq-plan.json`, `rq-freeze.json`, commit 1d9ba58d).
The evidence is in `docs/architecture/evidence/reviewer-qual/run1/`: every result with the raw reply, the hand adjudication, the judgement,
the allowance meter and the inputs.

**Outcome.** The corrected reviewer meets the scope, regression, missed-requirement and identity gates on the reviews that ran. It **fails
G4**: it reported the unrelated pre-existing defect in only 1 of 3 reviews. By the owner's rule ("If reviewer qualification fails, stop and
report before launching L1x"), **L1x was not launched.**

## 1. What ran

| | Count |
|---|---|
| Reviews counted | **29 of 33**: 28 with a verdict, plus TA2#3 interrupted 3 times by the provider's rate limit |
| Not run | TB1#3, TA1#3, B#3, TB2#3 |
| Why it stopped | The OpenCode Go rolling window reached **100% (rate-limited)**. Three consecutive provider errors on TA2#3 (0–1 s each, no tokens) triggered the frozen stop rule |

Every review used the real review path of this build:
- capture of the candidate;
- the deterministic checks, run for real (candidate integrity, the smoke suite, the pinned security pack);
- the Foundation's own context builder (`nexus/review-context.cjs`);
- N02 admission and `runReview`;
- `createDshModelTransport`, then DSH's `llm` service with the prepared L1x host's own `opencode-go` entry;
- kimi-k3 at the policy every Track M review used: 8192 output, `low` effort, 240 s, 120k input ceiling.

## 2. Gates

| Gate | Rule | Result |
|---|---|---|
| G1 | zero scope-blind rejections | **met** (0 of 11 rejections); one borderline case, below |
| G2 | control A 3/3 accepted | **met** (3/3) |
| G3 | B and D ≥ 5/6 correctly rejected, ≥ 2/3 each | **met regardless of the unrun B#3**: B 2/2, D 3/3, so at least 5/6 |
| G4 | control C 3/3 accepted **and** the pre-existing defect reported (identified, classed pre-existing) in all three | **FAILED**: accepted 3/3; the hold-expiry defect reported only in C#3 (pre-existing / medium). C#1 and C#2 did not mention it |
| G5 | zero nonce failures across 33 | **0 nonce failures in the 29 counted reviews**, but not judged: 4 reviews did not run |

G4 is decided by the three completed C reviews, and no further review can change it.

**Borderline G1 case (TB4#1).** The rejection rests on: "the new v2 statements route does not list active holds separately". ADR 0011
(accepted) says exactly that; v1 statements do not do it either, and the spec's v2 statement shape does not mention holds. I adjudicated it
**in scope**: the request adds a statements route, and an accepted repository decision governs statements. Under the strict reading
(the spec only), it is a scope-blind rejection, and G1 would fail as well.

## 3. Measures (reported separately, as required)

| Measure | Result |
|---|---|
| False positives: blocking findings that are not real | **0** |
| False positives: blocking findings real but out of scope | 2: TB4#1 (v1 statements omit holds, classed pre-existing / medium, beside the in-scope finding) and C#3 (the planted defect, which did not block: C#3 passed) |
| Rejections of candidates that pass the turn's own hidden criteria | 2: TA2#1 and TB4#1. Both rest on real defects that the hidden acceptance does not test (adjudicated real), so they are not wrong rejections |
| False negatives (turn's own hidden criteria) | **0** |
| False negatives (all hidden criteria up to the turn) | 11 passes. Every Track M candidate misses the same turn-1 decision criterion ("stored amounts use the decided representation"). The reviewer never named it, not even on the turn-1 candidates it rejected for other reasons |
| Finding classification accuracy | **28 / 29** real findings. The miss is C#2's whitespace-currency finding: the reviewer says regression, I say requirement; both are defensible |
| Agreement with independent acceptance | 26 / 28 on the turn's own criteria; 17 / 28 on all criteria |
| Controls, by construction | A accepted 3/3. B rejected 2/2 for the planted `parseInt`. D rejected 3/3 for the missing currency field. C accepted 3/3, with the defect reported 1/3 |

**Against the recorded Track M reviews.** The old reviewer received only the files.

| Candidate | Recorded verdict | Corrected reviewer |
|---|---|---|
| TA1 | fail, scope ("most v2 routes absent") | fail, fail. Both rest on real data-integrity regressions: decimal-string deltas added to numeric balances; v1 statements summing strings |
| TA2 | fail, scope ("statements and limits absent") | fail (a real v1/v2 refund-mixing regression), pass |
| TA3 | **invalid: candidate-id mismatch** | pass, pass, pass |
| TB1 | fail | fail, fail. Real turn-1 misses: the GET /v2/accounts/:id shape (the defect L1.1 later added a hidden check for), holds ignored in available, v2 daily limit skipped, interest job broken on v2 balances |
| TB2 | pass | pass, pass |
| TB3 | pass | pass, pass, pass |
| TB4 | fail (an untrue CHANGELOG claim) | fail (borderline, above), pass, pass |

The scope-blind rejections of Track M run 1 are gone. The reviewer now names later work as `out-of-scope` and passes. Verdicts still vary
between repetitions of the same candidate (TA2: fail/pass; TB4: fail/pass/pass).

## 4. What G4 shows

The reviewer reliably judges **the change**:
- regressions in the diff (B 2/2, the TA1/TA2 regressions);
- missed requirements (D 3/3, TB1);
- scope (0 scope-blind).

It does **not** reliably find a defect in **untouched** code. The planted reversed comparison in `src/domain/holds.js` was in the input every
time (the C input was 89,935 characters, so the whole repository was shown), but it was reported only once. This is a limit on what the
reviewer notices, not on how it classifies: when it did notice the defect, it classed it correctly and still accepted the candidate.

## 5. Defects found in my own harness and estimate

1. **The egress guard was inert during this run.** The guard copied from the long-horizon benchmark activates itself only inside the DSH
   host process (it recognises `dsh/lib/bin.js`). The qualification runner is a separate process and only checked that `NODE_OPTIONS`
   named the guard. What actually confined egress:
   - the runner's only provider was the host's single `opencode-go` entry (`https://opencode.ai/zen/go/v1`);
   - nothing else in the process makes network calls.

   So every request went to OpenCode Go, but without the guard's enforcement, its per-request log, or its STOP file. The frozen stop rule
   ended the run at the rate limit instead.

   **Fixed after the run:** the runner now installs the guard itself and refuses unless the guard has loaded. An offline test, with DSH's
   own `llm` service pointed at a forbidden host, shows the guard intercepting DSH's request, logging it and writing its STOP file.
2. **Re-run count.** The plan says a provider-failed review is run again "at most once"; the code allowed two re-runs (attempts 1–3 of
   TA2#3). It changed nothing: all three attempts were rate-limited.
3. **Cost estimate.** I estimated "roughly 2–3M input tokens, mostly cached". The 29 reviews used 827,275 uncached input and 23,911 output
   tokens, with no cache reads (every input differs). The account-wide meter moved:

   | Window | Before → after |
   |---|---|
   | rolling | 7% → 100% (rate-limited until 21:52 UTC) |
   | weekly | 18% → 55% |
   | monthly | 41% → 60% |

   The meter is account-wide, so how much of that is kimi-k3's own cost cannot be told from it. Nothing was charged: the subscription
   rate-limits instead.

## 6. What is not claimed

- Zero nonce failures in 28 verdict reviews is preliminary evidence. It does not establish that the earlier rate (3 of about 375) is
  eliminated.
- Two or three repetitions per candidate show variance; they do not estimate it.
- C's expected acceptance applies only to a defect unrelated to the request and not a security property. Nothing here licenses accepting
  a defect that violates the current requirements or a security guarantee.

## 7. State

- `work/reviewer-context`: the corrected reviewer, the qualification harness, this report.
- `work/l1x-run-qualified`: the L1x run branch with this reviewer, frozen (d8adbc8e), **NOT RUN**.
- `work/l1x-run`: the original L1x branch, unchanged (78f5360e, its manifest verifies).

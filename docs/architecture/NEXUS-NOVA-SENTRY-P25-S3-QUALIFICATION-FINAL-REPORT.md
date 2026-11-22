# Nexus Nova × Sentry — P2.5 S3 qualification and integration hardening: final report

Date: 2026-11-22 · model `opencode-go/muse-spark-1.3-contributor` for Nexus and for exactly one Sentry QA agent (`stack_opencode_main`) · audited Lima runtime build `c054f1a` · synthetic disposable projects only · plan digest `c4e26357e6d0bc46` for attempts 4–Q8 (earlier digests below) · all work is local commits on `work/nova-sentry-p25-qualification-prep`, **nothing pushed or merged** · **production remains NO-GO**.

This is single-model integration evidence (the same model builds and judges), not independent-model agreement, and one pass per fixture is not a reliability statistic.

## 1. Verdict

**The complete real-provider lifecycle was demonstrated once, with one legitimate operator adjudication: S3 attempt 7 (Q1-paginator), outcome class B.** All eight completion criteria were met on the real provider (detect, repair, independent acceptance, Sentry scan of the repaired candidate, finding-specific retest `no_longer_reproduces`, mandatory final Full QA, every outstanding finding handled, Controller accepted the exact final candidate). It is **not a clean QA result (class A)**: the final scan reported one finding, `totalPages(0,3)` returns 1, which the owner explicitly adjudicated as accepted-by-design for the synthetic fixture (record: `evidence/sentry-p25-live/owner-decision-attempt5-totalpages.md`, commit `2f5ecd1f`).

Fresh-input confirmation (one run each, no reruns): **Q6-slugify class A, Q7-range class A, Q8-wordcount class C.** In Q8 the repair was correct per the independent oracle and the retest agreed, but the final Full QA reported a *genuine* contract deviation (see §4) that was left open; the Controller correctly refused acceptance. So 3 of the 4 end-of-loop attempts that reached the final scan on the post-fix code ended accepted (Q1 B, Q6 A, Q7 A) and 1 was correctly refused (Q8 C); there are no statistical reliability claims in that sentence.

## 2. Every real S3 attempt (and the stages before it)

| # | Run | Fixture | Outcome | Root cause / note | Accounted tokens | Est. USD |
|---|---|---|---|---|---|---|
| S0 | clean control | Q0 | 13/13 | 1 false positive on the clean project | 615,685 | 0.020 |
| S1 | Sentry only | Q2 | 11/12 | the failed check was my own, stricter than the plan | 517,861 | 0.018 |
| S2 | Nova task | Q2 | 12/12 | real Nova Simple task fixed Q2, acceptance agrees | 23,805 | 0.005 |
| S3-1 | first S3 | Q1 | INCOMPLETE | retest started, no verdict; cause not captured; final QA flagged the fixed defect again | 1,467,411 | 0.057 |
| S3-2 | owner-authorized repeat | Q1 | D, not accepted | Sentry refused the retest start: `PROVIDER_NOT_READY` (the desktop gate checked every stack for a retest naming no agent) | 1,392,223 | 0.050 |
| S3-3 | attempt 3 | Q1 | retest verdict obtained, not accepted | first real retest `no_longer_reproduces`; 2 final findings (totalPages, string items), no operator gate existed → refused | 1,854,117 | 0.066 |
| S3-4 | attempt 4 | Q1 | baseline-miss, no repair | usable baseline scan reported 0 findings (true Sentry miss, one scan of high variance) | 530,059 | 0.018 |
| S3-5 | attempt 5 | Q1 | retest ok, **gate timed out**, refused | 2 final findings (both totalPages); owner decision pending; preserved as unsuccessful | 1,699,007 | 0.064 |
| S3-6 | attempt 6 | Q1 | scored "baseline-miss", really a **harness scoring false negative** | Sentry DID report the seeded defect ("paginate first page skips first size items", actionable) without a line number; my keyword matcher needed ≥2 keywords | 467,164 | 0.017 |
| S3-7 | attempt 7 | Q1 | **ACCEPTED, class B** | 1 owner-covered finding adjudicated through the gate; harness 24/25 (one stale assertion of mine, §3) | 1,437,756 | 0.056 |
| C-Q6 | confirmation | Q6-slugify | **A, accepted**, 23/23 | clean final QA | 1,216,029 | 0.046 |
| C-Q7 | confirmation | Q7-range | **A, accepted**, 23/23 | clean final QA | 1,735,049 | 0.058 |
| C-Q8 | confirmation | Q8-wordcount | **C, refused**, 25/25 | genuine contract deviation left open (§4) | 1,301,350 | 0.047 |

Plan digests moved c580a11a → 0a9037c0 → d17ad73f → 17e90372 → c4e26357e6d0bc46 (each documented before execution; limits, provider, model, single agent and acceptance requirements never weakened).

**Totals (13 paid executions): 14,257,516 accounted tokens, ≈ USD 0.52 estimated.** These are lower bounds: Sentry's usage excludes reasoning tokens (the ledger applies a labelled assumed output factor, never reconciled), the provider's own usage page was never consulted (owner: API key only, no console), and the small preflight probe/listing requests are not in these ledgers. Extra Usage is the owner's attestation ("turned off"); it cannot be read with the API key and was not verified.

## 3. Fixes and commits (all offline-verified, all local)

| Commit | Change |
|---|---|
| `7b28454e`, `bc7c6316` | lifecycle evidence capture + recording CLI + A–E classifier; probe cap 2048 (a 256 cap was consumed by reasoning tokens) |
| `4616414a` | verifier option `retestWho: 'all'` naming the single plan agent (fixes `PROVIDER_NOT_READY`); preflight reproduces the refusal |
| `76f6d4e7` | evidence completeness (exact initial/repaired sources with modes and git ids, full baseline finding, verified persistence before cleanup, CLI boundary admits only the authorized agent), preflight gates |
| `c53392dc` | **operator gate**: the runner never decides about a finding; blockers + exact source are published; only validated, probe-backed decisions are applied through the authenticated-operator acknowledge; a genuine defect can never be acknowledged; wait bounded |
| `fa635b99` | predefined confirmation fixtures Q6–Q8 with independent oracles; plan records the autonomous authorization and gate policy |
| `35f39878` | `baseline-miss` / `baseline-not-actionable` classes (a miss was mislabelled "D: retest missing") |
| `2f5ecd1f` | owner decision recorded with its exact evidence before attempt 6 |
| `4529718f` | Q1/D1 matcher keywords (scoring metadata only; project, reference, `acceptance.cjs` and D1 check names unchanged) + test with the real finding verbatim and the three recorded totalPages findings as negatives |
| `6dbeebed` | attempt 7 evidence; stale pre-decision acceptance assertion corrected (it expected a refusal whenever the final scan had blockers, measured before operator decisions) |
| `83bdc118`, `f0ca8e2b`, `de39a501` | confirmation evidence Q6, Q7, Q8 |

Two of these were harness defects of my own that cost paid runs: the matcher false negative (attempt 6) and the stale assertion (attempt 7, harmless to the product outcome). Both are recorded in the attempt directories (`ATTEMPT-NOTE.md`).

## 4. Findings and adjudications

- **Q1 `totalPages(0,size)` returns 1** (attempts 3, 5, 7): reproduces; pinned by the project's own unchanged smoke test (`assert.equal(totalPages(0, 3), 1)`, sha256 `d02c4358…` identical in initial and final source), consistent with the independent oracle `KEEP:total-pages`, untouched by the repair, README silent on a zero count. Owner-adjudicated accepted-by-design for this synthetic fixture only; applied in attempt 7 through the gate with a fresh nonce (`7b543381aa1e21c457b21681`), probe on the published final source, state `acknowledged`. An expired nonce was never reused. Attempt 5's own gate timed out undecided and stays unsuccessful.
- **Q1 string items to `paginate`** (attempt 3 only): reproduced, outside any documented contract; never acknowledged (the gate did not exist); did not recur.
- **Q8 `countWords` splits on `\s+`** (only Q8 finding): reproduces (`countWords("a b")` → 2, NBSP-only → 0; README: whitespace is spaces, tabs and line breaks only) and contradicts the documented definition; the independent oracle does not cover non-ASCII whitespace. Not covered by the owner decision, so it was judged independently, recorded `genuine-defect`, **left open**, acceptance refused. This is a real limit of the Nova repair (it used `\s`), found by Sentry, not suppressed.

## 5. Verification

- All 12 Sentry suites pass at the final commit (Core 29, Foundation 6, P2.Core 6, P2.Foundation 9, P2.Ledger 7, P2 15, Qualification.Core 5 / Evidence 10 / Pipeline 3 / Policy 8, Recovery 18, base 24 assertion groups).
- Mutation testing (earlier in the campaign): 161/161 original mutants; 74/74 after the live-phase changes; 40/40 evidence capture; 45/45 retest-form; 57/57 at the gate commit; 119 at the safeguards commit; OG16 caught. **The three later changes (classifier classes, Q1 keywords, acceptance assertion) are covered by assertions (the keyword test was shown to fail on the old manifest) but were not re-run through the mutation driver.**
- Dry runs through the real CLI → broker → Lima runtime with fake agents: 22/22, class A after the last change.
- Credential hygiene: `OPENCODE_API_KEY` read by name from the one owner-named `.env`, never printed or committed (leak checks pass in every run); operator Sentry state digest unchanged before/after every run; no model/provider other than the authorized one observed.

## 6. Known remaining limitations

1. **Single-scan variance is large**: Q1 baseline findings per scan ranged 0–4 and final-scan findings 0–7 across attempts; attempt 4 was a true miss. A single Sentry scan is not a reliable detector, and acceptance depends on what the final scan happens to say.
2. **Fixture ambiguity**: Q1's README under-specifies the zero-item count; the owner adjudication resolves it for this fixture, it does not make Sentry's claim wrong in general. The confirmation fixtures Q6–Q8 are documented, but they are small and synthetic.
3. **Accounting is a lower bound** (reasoning tokens; no provider reconciliation; Extra Usage unverified).
4. **Operator gate identity** is a file-based gate with a nonce and an operator id; the id `op_owner_delegate` records that the decision was applied on the owner's explicit written decision, not an independent authentication of a person.
5. Sentry-side items unchanged: the orphan-run issue; Sentry omitting reasoning tokens; the desktop start gate checking every stack for a retest that names no agent (worked around by `retestWho: 'all'`).
6. Native VZ development not resumed; Lima-backed runtime only; one QA agent only.

## 7. Recommendation for the next production-hardening milestone

Keep production NO-GO. In order: (1) fix upstream in Sentry the retest start gate (gate on the assigned stacks only) and report reasoning tokens in usage, then drop the `retestWho` workaround; (2) address the orphan-run issue; (3) make the final-scan outcome less variance-driven (e.g. a fixed second scan or an agreed disposition for repeated duplicate findings) and define the operator identity properly (authenticated principal instead of a file nonce) before any real acknowledgement; (4) a calibrated reliability study (≥ N runs per fixture on a larger, separately authored fixture set, with a held-out oracle) before any statement about reliability; (5) only then discuss a production decision, with provider-side usage reconciliation and Extra Usage verified by the account owner.

Evidence: `docs/architecture/evidence/sentry-p25-live/` (`s3-attempt3`…`s3-attempt7`, `conf-Q6-slugify`, `conf-Q7-range`, `conf-Q8-wordcount`, each with lifecycle JSON, console log, preflight and, where a gate existed, the published blockers, source and decisions; `owner-decision-attempt5-totalpages.md`).

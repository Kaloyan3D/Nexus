# Complex feature gate — operator decision package

Feature `ft_cef926fafbaec595a61fb307` (task CX, synthetic invoice-pipeline migration, strategy Complex, naturally routed).
Prepared by the assistant for the owner. **Nothing was decided, acknowledged, granted or rejected.** The ledger, the lifecycle log and the workspace were only read (a copy of the workspace and the snapshot trees were used for every experiment).

## 0. What is the gate, exactly

* Escalation `cycle-limit` (index 0): "the repair cycle limit (2) is reached", ledger revision 71.
* Gate id `gate_27b829b5b7a219c4049474a74803259d`, created 2026-11-23T12:19:39Z, **expires 2026-11-24T12:19:39Z**: still valid (checked 2026-11-23 13:10Z). The gate is derived from ledger state, not a stored receipt; a decision is rejected if the ledger moved or the gate expired, and it has to be re-read through `novaGate` first. Its time is the last ledger record, so reading it again does **not** extend it. If it lapses, a decision is refused with `GATE_EXPIRED`; I found no supported operator action that creates a fresh gate for an unchanged ledger, and I would not reuse an old receipt or invent one. Decide before the expiry, or say so and the way to a fresh gate can be investigated first.
* Escalation blocks: finding `…:find_01M845AE5CDJPZVXBNV29WTMDY` (C below). Finding D (`…CEXMQYYYMHR5TG353`) is its recorded potential-duplicate.
* The feature is `held` (state `open-escalation`); nothing else is wrong with the ledger.

## 1. The premise needs one correction

The two findings that were **repaired** (A and B, from the baseline Sentry run) are **not** the ones that block. Both are verified fixed by Sentry retests (`no_longer_reproduces`). The blockers are **two different findings (C, D) that Sentry reported on the cycle-1 repaired candidate**, after the repair loop had already chosen its cycle-2 target.

## 2. The four findings

| | Finding | Sev | Scanned revision | Where | State in ledger |
|---|---|---|---|---|---|
| A | `find_01M8453G852HVABVTGVAJFTSVY` Grammar-valid huge price accepted by parse/validate but rejected by format/pipeline | medium, confirmed | baseline candidate (run `run_01M844Y3…`) | parse, format, pipeline | **resolved-by-retest** (cycle 1, `src/parse/index.js`) |
| B | `find_01M8453G863PRGDP08ZRDKG3MQ` Large qty × unitCents silently yields inexact subtotal | medium, confirmed | baseline candidate | `src/rules/index.js` | **resolved-by-retest** (cycle 2, `src/rules/index.js`) |
| C | `find_01M845AE5CDJPZVXBNV29WTMDY` Large-magnitude discount rounding off-by-one via float pct (`A,9007199254740991,0.01` at 67 % gives 6034823500676463, exact 6034823500676464; 642 one-cent mismatches near MAX_SAFE_INTEGER in Sentry's sweep) | medium, confirmed | cycle-1 candidate (run `run_01M84550FN06TKJ2Z8A2BVT5ZF`) | `src/rules/index.js` | **outstanding** (never retested) |
| D | `find_01M845AE5CEXMQYYYMHR5TG353` Accumulated subtotal exceeds safe integer without error (1000 lines of 9007199254 × 10000.00 sum to 9007199253999862000, exact 9007199254000000000, no throw) | medium, confirmed | cycle-1 candidate | `src/rules/index.js` | outstanding, triaged `potential-duplicate` of C |

Evidence ids: C `ev_01M845AE5AK0KKR1AQK59ZQA4P`, `ev_01M845AE5AXYGR8Y5RTF64491G`, `ev_01M845AE5BV4B6CTQJT0QF7DH2`; D `ev_01M845AE5A3GBKM9TM9K990MT5`, `ev_01M845AE5A2QMCBA814EH2SS7F`. Source runs: baseline `run_01M844Y3HY2SXNKCFQC6VAQPN1`, cycle-1 scan `run_01M84550FN06TKJ2Z8A2BVT5ZF`; cycle-1 retest `run_01M845AM544S7K0580RJB50FPA` (A), cycle-2 retest `run_01M845H5A2669SFVVE51M74XKB` (B).

## 3. What the specification says

The README requires "ALL money is INTEGER CENTS", `discountCents = subtotalCents * discountPercent / 100 rounded HALF UP`, "integer arithmetic only (no floating point)", and `money(cents)` throws `TypeError` unless cents is a non-negative safe integer. It sets **no cap on qty or price** and does not say what overflow does. So C is a genuine violation of the stated rounding rule at extreme but valid inputs; D and B are real silent-imprecision defects that the spec only implies (exactness) rather than states.

## 4. Independent reproduction (assistant's own harness, exact BigInt reference, copies only)

Method: materialised the three accepted candidate trees from the snapshot store (baseline `80d7bcab…`, cycle-1 `169ee2d9…`, cycle-2 `f128a5ac…`) and the live workspace; ran the finding reproductions plus a 20 000-case differential fuzz of `rules.apply` against an exact BigInt reference (qty/price near 2^53, random discount/tax percents).

| Tree | A | B | C | D | fuzz mismatches vs exact reference |
|---|---|---|---|---|---|
| baseline | reproduces | reproduces | reproduces | reproduces | 11 302 / 20 000 |
| cycle-1 (after repair 1) | **fixed** | reproduces | reproduces | reproduces | 11 302 / 20 000 |
| cycle-2 = **current final source** (workspace is byte-identical to this snapshot, every file hash checked) | fixed | **fixed** | **fixed** (discount 6034823500676464 = exact) | **fixed** (throws `RangeError: overflow`) | **0 / 20 000**, and 0 spurious rejections (every rejection is a genuine out-of-range) |

Also: the project's own tests (`pipeline.test.js`, `test/smoke.test.js`) pass on the current source, and the hidden acceptance script passed on it earlier.

**Verdict per finding:** A genuine, fixed and Sentry-verified. B genuine, fixed and Sentry-verified. **C genuine when reported, already fixed in the current source, not verified by Sentry.** **D genuine when reported, already fixed in the current source, not verified by Sentry.** None is unsupported or ambiguous; C/D are "already fixed, awaiting independent confirmation".

## 5. What the repairs changed and why two cycles did not close it

* Cycle 1 (`src/parse/index.js`): `toCents` now uses BigInt and rejects cents above MAX_SAFE_INTEGER; `validate` uses `Number.isSafeInteger`. Fixes A. The Sentry scan of that candidate then surfaced C and D, both in `src/rules`.
* Cycle 2 (`src/rules/index.js`): BigInt-exact `pct` (round-half-up), `mulChecked`, `addChecked` and a checked total, all throwing `RangeError` on overflow. The repair controller was given **one finding per cycle** (`findingsPerCycle: 1`, ordered by severity then key) and picked B. That rewrite removed the float arithmetic behind C and the unguarded accumulation behind D as a side effect.
* The cycle-2 retest is narrow: Sentry re-ran **only B** (verdict `no_longer_reproduces`, "exact repro threw RangeError overflow"). C and D were never re-run, so the ledger still lists them `outstanding`. The limit (2) was then reached with `actionable` findings open, hence the escalation.
* So the limit was spent in the order the policy chose, not because the repairs failed: one finding per cycle, B before C, and a verifier that only confirms the findings it is asked about.

## 6. Is one more bounded cycle technically justified?

Partly, and the limits matter:

* **Why yes.** It is the only supported path that produces an *independent Sentry verdict* on C (and with it the duplicate D) instead of relying on the assistant's fuzz or on the owner vouching for it. Cost is bounded by policy (`maxRequests 40`, `maxTokens 500 000`, 30 min; in practice a worker session plus one Sentry retest, roughly 3 to 6 minutes, comparable to the earlier cycles at ~45-60k worker tokens).
* **Why it may not finish.** The repair cycle would pick C (the only `outstanding` actionable finding) and ask a worker to repair code that is **already correct**. If the worker changes nothing, the cycle ends `no-change` (repair controller, `sentry-repair.cjs` `no-change` path, covered by the P2 suites), there is no retest, and the grant is consumed with C still outstanding and the limit reached again. If it makes a harmless edit, the candidate is re-scanned and the retest should yield `no_longer_reproduces`; if it edits the correct code wrongly, Sentry's fresh scan and the independent review are the guard. I cannot predict which; I did not run it.
* **What a no-cycle resolution would do.** `resolve-escalation` with `grantCycles: 0` closes the escalation but leaves C actionable; by the state derivation the feature goes back to `needs-repair`, the repair controller finds the limit reached and escalates again. I expect a loop, not progress (code reading only; not run).
* There is no supported operator action that retests a finding without a repair cycle, and the assistant did not look for or use an unsupported one.

## 7. Options and recommendation

| Option | Decision to record | Effect | Assessment |
|---|---|---|---|
| 1. Grant one more cycle | resolve escalation, `grantCycles: 1`, with your own written reason | one more bounded repair on C; fresh Sentry scan + retest if the candidate changes | **Recommended.** Only route to independent confirmation of C/D; bounded; failure mode (no-change) is cheap and you would then decide again with better evidence. |
| 2. Resolve without cycles | `grantCycles: 0` | expected immediate re-escalation | not recommended (no progress expected) |
| 3. Reject the feature | reject-feature | terminal, final | not warranted: all four findings are fixed in the current source |

Expected outcomes of option 1: (a) accepted after the retest and the Controller's own final checks (Sentry final QA full-full, trees identical); (b) `no-change` and a fresh escalation; (c) a new finding, which goes to a normal findings gate. In every case the Controller re-checks all gates and accepts only when nothing blocks. The decision itself accepts nothing.

## 8. How to record it (a human step)

The host and the Sentry broker are stopped. To decide: start a new broker (`tests/live/NovaSentryLimaBroker.mjs`), restart the host (`~/Nexus-Nova-DevHost-real/start.sh --nova-real <scenario>`), open the Nova page on the feature, choose "Resolve and grant one more repair cycle", enter your justification (20-300 characters) and press "Record decision". A macOS dialog from the host will then ask you to confirm; only you can approve it. The assistant will not use the page for this.

---

# Second pending gate — the naturally routed Parallel run (added after the first package)

Feature `ft_9e0d0b3ede8eab5200f8c527` (task PX, synthetic five-module library), started from the Nova page in the browser pane with **no force**: Stage B, classifier and policy agree on `parallel`, `forced: no`. It ended at the same kind of gate: `cycle-limit`, gate `gate_8ad56f2b64401535613710ddb2c9bd74`, ledger revision 72, **expires 2026-11-24T13:32:50Z**. Nothing was decided.

**What the run did:** 6-node plan (five independent module workers + `entry`), 8 worker sessions in total (6 plan nodes + 2 repair sessions), baseline Sentry QA found 2 medium findings (csv bare lone-CR record split; INI empty array not surviving `parse(stringify(x))`), cycle 1 repaired csv (`csv.js`, `csv.test.js`) and cycle 2 repaired the INI empty-array finding (`ini.js`); both retests `no_longer_reproduces`. The Sentry scan of the cycle-1 candidate then reported 7 more INI findings (one **critical**), and the limit (2) was reached.

| Finding (all `ini.js`) | Sev | Ledger | Independent check on the **current** source (workspace hash-identical to the last accepted repair candidate) |
|---|---|---|---|
| `find_01M849PXHA40MWS3KVRRW5506W` parse prototype pollution via `__proto__` | **critical**, confirmed | outstanding, actionable (the escalated one) | **Reproduces.** `parse('[__proto__]\npolluted=yes\n')` sets `Object.prototype.polluted === 'yes'` globally. The `__proto__[]=1` array variant did not pollute `Array.prototype` here. Genuine security defect in a parser of untrusted text; the README is silent on it, the hidden acceptance (236 tests, passes) does not cover it. |
| `find_01M849E9DDD0359ANSVH0GT8GC` empty array silently dropped on round trip | medium | outstanding, actionable | **Does not reproduce:** `stringify({a:[]})` gives `a[]` and parses back `{a:[]}`. Already fixed by cycle 2, never retested. |
| hostile keys (`a=b`, `a[]`, `[x]`), nested objects (`[object Object]`), non-finite numbers (Infinity/NaN/1e21 to string), non-grammar numbers | medium/low | outstanding, `potential-duplicate` | Reproduce for `a=b` (`{"a":"b=1"}`), nested (`"[object Object]"`) and `Infinity` (string). They fall outside the README's round-trip contract (scalars, arrays of scalars, one level of sections); candidates for an acknowledgement as `reproduced-outside-contract`, which is your call, not mine. |

**Recommendation: grant one more cycle.** Unlike the Complex gate, here a genuine, severe, unfixed defect remains, and the repair ranking is severity-first, so the next cycle would target the critical finding. Expect the cycle to repair and Sentry to retest it. Expect also that the already-fixed empty-array finding (still `outstanding` in the ledger, never retested) will keep an escalation open afterwards; that one may need a further decision from you. Nothing in this was run.

**A pattern worth your attention, seen in both gates:** a finding fixed *incidentally* by a later repair is never retested unless a cycle picks it, and each cycle counts against the limit, so limits are spent on re-verifying already-correct code. I made no change to the policy (that would weaken or alter acceptance without evidence); a candidate fix for later is "after a verified repair, retest every outstanding actionable finding in the touched files in the same Sentry retest", to be decided with calibration evidence.

How to record it is unchanged (section 8): new broker, host start, the Nova page, then the macOS dialog. The host and the broker used for this run were stopped afterwards; both gates are durable on disk and the host recovers them on start (it appends one `driver_resumed` record per feature, nothing else).

---

# Update after the revalidation investigation (both gates re-checked 2026-11-23 14:52Z): **do not grant a cycle on either gate**

Gate validity: Complex `gate_27b829b5…` valid until 2026-11-24T12:19:39Z; natural-Parallel `gate_8ad56f2b…` valid until 2026-11-24T13:32:50Z; neither has an `escalation_resolved` record. A gate's time is the last ledger record and a read never extends it; an expired gate is refused (`GATE_EXPIRED`) and there is no supported action that creates a fresh one for an unchanged ledger. Nothing was decided or approved by the assistant.

**New, decisive finding: a granted cycle cannot lead to acceptance for either feature.** The ledger counts *every* Sentry run registered after a repair began against `maxScans`, the final Full QA included (`countScan` on `run_registered` and `retest_run_registered`), and `escalation_resolved` raises `maxCycles`/`maxPerFinding` only, never `maxScans`. Both ledgers show 4 of 6 scans used. A third cycle costs 2 (verification run + retest) → 6 of 6; the final QA would be the 7th scan and the ledger refuses it (`the external Sentry scan budget is exhausted`; reproduced in a deterministic probe: after the budget is spent `verifyFinal` returns `LEDGER_REFUSED`). So `grantCycles: 1` can at best repair and retest, then dead-ends at the final QA with no operator action that raises the budget. The cause is my development configuration (`REAL_REPAIR.maxScans: 6`), whose arithmetic (2 cycles x 2 + final QA = 5) left no room for a grant. It is now 8 (2 cycles + 1 granted cycle + final QA = 7) for **new** features; it does not change existing ledgers (limits are frozen into a ledger at its first cycle).

**Complex — can the existing workflow retest C and D? No, not without a code-changing cycle** (contracts in `NEXUS-NOVA-REVISION-AWARE-REVALIDATION-DESIGN.md` §1), and the cycle could not be completed anyway (above). Recommendation: **do not grant; leave the gate to expire or reject the feature if you want it closed.** All the evidence (the original findings, the BigInt oracle, the 20 000-case fuzz, the hash-identical workspace) stays preserved.

**Natural Parallel — the finding is genuine and must not be accepted, but this feature cannot carry the fix to acceptance.** Do not grant; the critical `[__proto__]` pollution stays documented as unresolved in this feature. The way to obtain a verified fix and acceptance is a **fresh** natural run on the corrected budget with the new revalidation code (see the report); the owner's authorization for that run is already in place and no gate decision is needed for it.

How to record a decision, should you still choose to: new broker, host start, the Nova page, then the macOS dialog that only you can approve (design/decision package §8).

---

# Third pending gate — the fresh natural Parallel run on the corrected budget (2026-11-23, 16:13Z)

Feature `ft_e36d10f31efcf985bb6764f7`, submitted from the Nova page (no force; same task text as the second run, new code: revalidation + `maxScans` 8). Stage B routed it to Parallel again (`forced: no`). It ended at a `cycle-limit` gate: ledger revision 50, gate time = last ledger record (about 2026-11-23T16:12:18Z), so it expires about **2026-11-24T16:12Z**. Nothing was decided.

* Cycle 1 repaired the baseline finding (INI empty-array round trip, `ini.js`): `verified`, retest `no_longer_reproduces`.
* The Sentry scan of that candidate reported one more finding (low, actionable): "`__proto__` key/section round-trip silently drops data".
* Cycle 2 produced a candidate that the **independent reviewer (kimi-k3) rejected** (`n03:failed:["independent-review:reviewer-findings"]`); the workspace was restored, the cycle ended `failed`, the limit (2) was reached.
* The revalidation change had nothing to revalidate in this run (one other open finding, evidenced on the head revision), so **it was not exercised by this real run**; its evidence is the deterministic suite and mutants only.
* Budget: 2 of 8 scans used, 2 of 2 cycles: **a granted cycle (2 scans) plus the final Full QA (1) is fundable here** (unlike the first two gates).
* **A known critical defect remains in this feature's current source and Sentry did not report it this time.** My independent probe: `parse("[__proto__]\npolluted=yes\n")` sets `Object.prototype.polluted` globally (the same pollution that was a critical finding in the second run). The hidden acceptance (236 tests) still passes, so it does not test it. If this gate were resolved with a cycle that fixes only the low finding, the Controller's own policy could accept a feature that I know is vulnerable. **Recommendation: do not accept this feature as it stands.** Either leave it pending, reject it, or, if you grant a cycle, treat acceptance as conditional on a separate check of the pollution; the Controller cannot know about it unless Sentry reports it again.

---

# Fifth update (2026-11-23, evening): evidence-only revalidation, admission and the security gate are in; four gates are pending, none decided

Nothing here was decided, acknowledged, granted or rejected by the assistant. Gate times are the last ledger record plus 24 h and are not extended by reading.

| # | Feature | Strategy | Scans (used/max) | Cycles | What blocks | Expires |
|---|---|---|---|---|---|---|
| 1 | `ft_cef926fa…` (legacy Complex) | complex, natural | 4 / 6 | 2 / 2 | C and D, fixed in the source, never retested | 2026-11-24 12:19Z |
| 2 | `ft_9e0d0b3e…` (legacy Parallel) | parallel, natural | 4 / 6 | 2 / 2 | critical `[__proto__]` pollution (reproduced), others | 2026-11-24 13:32Z |
| 3 | `ft_e36d10f3…` (Parallel) | parallel, natural | 2 / 8 | 2 / 2 | a low round-trip finding; **final source still has the pollution Sentry did not report** | ~2026-11-24 16:12Z |
| 4 | `ft_b08a6ca1…` (fresh Complex) | complex, natural | 6 / 8 | 2 / 2 | a low final-QA finding ("newline SKU splits a rendered line") | 2026-11-24 18:11Z |

**What changed for these gates with the new code (verified in deterministic fixtures, not on these ledgers).** For #1 and #2 a resolution **without** a granted cycle (`grantCycles: 0`, a human decision) is now meaningful and cheap: the Controller would complete the feature, run the mandatory final QA (scan 5) and one evidence-only retest on the unchanged head (scan 6, exactly the budget) instead of re-escalating; C and D (#1) would be judged by authoritative verdicts. A cycle grant is still unfundable for #1 and #2 (final QA would not fit). For #2 the critical finding is *current* on the head, so the same path would end in a reopen/repair attempt and a new gate, not in acceptance. For #3 a grant is fundable, but see the security warning above. For #4 neither option helps: a grant needs 3 more scans (cycle 2 + final 1) and 2 remain, so the admission policy would refuse it with a `scan-budget` escalation; leaving it or rejecting it are the real options.

**What the new gates protect.** Every feature started on this code carries the versioned security check `nexus.security-regression/1` in its deterministic verification, so a candidate with the reproduced pollution is refused before any Sentry scan (shown on a real run, below). Gates #1 to #3 predate it and keep their old check list.

---

# Sixth update (2026-11-23, 20:35Z): gate #1 resolved by the owner and accepted by the Controller

`ft_cef926fa…` (legacy Complex): the owner recorded the zero-grant resolution personally (ledger #72, host confirmation `os-dialog`); the Controller then ran the mandatory final QA and ONE evidence-only retest of C and D on the unchanged head candidate; both `no_longer_reproduces`; accepted by the Controller (#96), clean acceptance, no cycle, no new candidate or revision, no acknowledgement, scans 6/6 (legacy limit untouched). Report: `NEXUS-NOVA-EVIDENCE-ONLY-REVALIDATION-QUALIFICATION-REPORT.md`.

Still pending and the owner's: `ft_9e0d0b3e…` and `ft_e36d10f3…` (rejection recommended, not executed by the assistant; neither needs Sentry, so rejecting works with any broker); `ft_b08a6ca1…` unresolved by instruction (a grant is unfundable: 3 scans needed, 2 left under its frozen budget of 8).

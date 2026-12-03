# Nexus Nova × Sentry — P2.5 S3 repeat (the one authorized re-execution)

Date: 2026-11-21 · plan digest `17e9037208071221` · model `opencode-go/muse-spark-1.3-contributor` for Nexus and for exactly one Sentry QA agent · audited Lima runtime `c054f1a` · single-model integration evidence, not independent-model agreement · production remains **NO-GO** · nothing pushed or merged · **no further paid run was made after this one.**

## Verdict

**Category D — the retest was unavailable. The cause is now known and it is an integration defect, not a provider failure: Sentry refused to START the retest with `PROVIDER_NOT_READY`.** The product outcome of S3 is **not accepted**: the repair is correct by the independent acceptance and the final Full QA found nothing, but the baseline finding was never resolved (a finding changes state only through a retest or an operator acknowledgement), so Controller-owned feature acceptance was correctly refused. The harness ended `21/21 PASS`; that is test-harness success, not feature acceptance. A fix was made and verified **offline** and is committed; whether it works against the real provider is **untested** and needs a new authorization.

## Mandatory reconciliation, before any paid request

1. **Previous S3 ledger and evidence.** The earlier attempt's disposable ledger, Sentry project and runtime data lived in a disposable data root that the run itself deleted (`guestCleanedUp: true`, `hostCleanedUp: true` in its evidence). Its preserved JSON carries masked identifiers (`run_<id>`), so no run id could be looked up.
2. **Sentry CLI query of the old runs: impossible** (no data root, no identifiers). Not attempted and not faked.
3. **Nothing from the old attempt remains active.** The Lima VM `nexus-a1-linux` had been stopped; after restart the guest showed no `/tmp/nexus-sentry-lima-*` directory and no Sentry runtime, harness or `opencode` process; the host had no leftover disposable directory or process; the operator's Sentry data was untouched.
4. **No uncertain external operation was replayed.** The old attempt is held as an unreconciled historical record.
5. **Independence of the new run:** a brand-new disposable data root and ledger, an empty Sentry project list (asserted by the preflight), a new project, revisions, feature, task and run identifiers, and a rebuilt Sentry tree and Nexus host root (the scratch area had been wiped).
6. **Verified before the run:** model/provider (`opencode-go`, `muse-spark-1.3-contributor`, one agent, no fallback), plan digest, token caps (8M campaign / 1.5M per run, run counts and timeouts unchanged), the provider accepted one minimal request (a first probe came back `incomplete` because 254 of its 256 output tokens were reasoning; the cap was raised to 2048 and the second probe `completed`), prices equal the provider's listing. **Extra Usage remains the owner's attestation (the owner said it is off); it cannot be read with the API key and was not verified.**
7. **Evidence-capture code committed and covered by tests before the run:** commit `7b28454e` (Evidence suite, 5 groups, 40/40 mutants), preflight fix `bc7c6316`.

## What happened in the run (one execution, `evidence/sentry-p25-live/s3-repeat/`)

| Step | Result |
|---|---|
| Baseline scan (Sentry, Full Fast) | completed, real-provider evidence; **1 finding, the seeded defect** ("paginate offset off by one page", `src/paginate.js`, high/confirmed, triaged *actionable*), 0 false positives; 38 turns, 110,698 input + 485,408 cached + 11,552 output tokens, 146 s |
| Nexus repair (Nova Simple, real DSH host, same model) | 7 model requests, 21,504 provider-reported tokens; changed only `src/paginate.js`; cycle `verified`; **independent acceptance: defect fixed, no regression** |
| Repair-verification scan of the new revision | completed, usable; 24 turns, 63,874 + 272,596 + 7,112 tokens, 85 s |
| **Retest** | **`run retest` was issued once and Sentry REFUSED it: `PROVIDER_NOT_READY` — "Cannot start QA - provider not ready: stack_chatgpt_main: OpenCode credential missing (OPENAI_API_KEY); OpenCode model not set | stack_deepseek_main: DeepSeek credential missing …". No retest run was ever created, so there is no run id, no operation id and no agent to report; the ledger effect `run-retest` is `failed` with `{"code":"PROVIDER_NOT_READY"}`; the finding stays `outstanding`.** |
| Mandatory final Full QA (Full Full, owner task) | completed, usable evidence; **0 findings** on the exact final revision `rev_01M7ZR0Z0339NPMFZ7F4TRPKH6` (content hash `51d2eabe831e…f19d`, snapshot `3a2fb567e808…`, tree digest `6b02b9f18bd4…`); 25 turns, 60,925 + 277,046 + 6,379 tokens, 100 s |
| Controller-owned feature acceptance | **refused**: "1 finding(s) are neither resolved by a retest nor acknowledged by an operator" — the baseline finding. The runner never auto-acknowledges |

Provider identity: every Sentry agent run reports provider `opencode-go`, model `opencode-go/muse-spark-1.3-contributor`, status `completed`; Sentry's own `run show`/`run status` for all 3 runs agree (parent `completed`, agent `completed`, no failure). Every Nexus permit named the authorized model; no other model or provider was observed.

**Usage and cost (lower bounds — Sentry's output excludes reasoning):** S3 repeat 1,317,094 visible tokens, ledger-accounted 1,392,223, ≈ **USD 0.050** estimated. Cumulative over all five paid executions (S0, S1, S2, first S3, this S3): **3,802,521 visible tokens, ≈ USD 0.15 estimated** — above the original 3M cap, which the owner had raised to 8M. The provider's own usage page was not consulted.

## The retest lifecycle you asked for

| Item | Evidence |
|---|---|
| Original run and finding | `run_01M7ZQVJVBZN60RW9J6THJNC9R` / `find_01M7ZQZV3RMHDJ015ZRHXRCMNJ` (`stack_opencode_main`) |
| Retest request | `run start --retest <that run:finding> --retest-with reporter --timeout-ms 1200000`, project `proj_01M7ZQVHBNKYWNBS94B6XVHQPY`, retest key `rt-1d0f995a9add-0`, revision `rev_01M7ZR0Z0339NPMFZ7F4TRPKH6` (content hash `51d2eabe…f19d`) |
| Response | `refused` / `PROVIDER_NOT_READY` after 987 ms |
| Retest run id / operation id | none: no run was created |
| Agent identity, parent and agent terminal statuses | not applicable (no run); the three other runs are `completed` |
| Finding-specific verdict | **missing** (`verdictStatus: missing`, `whyNoVerdict: retest-start-answered-refused:PROVIDER_NOT_READY`), recorded as missing, never as inconclusive-resolved |

The full structured record (request and response of every mutating CLI call, every status change, the ledger runs/retests/effects, the exact final source with per-file hashes, every final finding with its annotations, the direct Sentry queries) is in `qualification-real-S3.lifecycle.json`.

## Final Full QA findings

**None were reported.** The seven findings of the first S3 attempt **did not recur**; they cannot be adjudicated because that attempt's final source and ledger were not preserved. So the question "genuine remaining defect, or unsupported finding?" is **not answerable from this evidence**: the two final scans differ (7 findings versus 0, 4 baseline findings versus 1), which is model variance between runs that nothing here can explain, and is a measured limit of single-scan results. Independent deterministic tests cover only the seeded defect (`D1:*`, all passing on the final tree) and `KEEP:total-pages`.

## Classification and the disagreements

**D (retest unavailable).** It is not E (the provider and the infrastructure worked: every run completed, the provider answered); the refusal is a readiness-gate configuration defect that the earlier fake-agent tests could not show, because their runtime gate was stubbed to always-ready. There is **no disagreement** between retest, Full QA and deterministic acceptance: the retest says nothing, the final QA says clean, the independent acceptance says fixed. The one open disagreement is between Sentry's two final scans across the two attempts, above.

**Cause (established offline, against the real runtime readiness with only OpenCode configured).** A retest started with `--retest-with reporter` carries no agent list, so Sentry's desktop pre-run gate (`preRunGate(undefined)`) checks **every** stack and refuses when any is unconfigured; the offline reproduction shows exactly that (`reporterFormWithoutAgentList`: not ready, refused stacks `stack_chatgpt_main`, `stack_deepseek_main`, `stack_glm_main`) while `explicitSingleAgentForm` is ready. The first S3 attempt's retest most likely died the same way (one `run.retest` call, no polling afterwards), but its response was not captured, so that is an inference.

## The fix (offline, committed, not exercised against the provider)

The Nexus verifier gained an opt-in option `retestWho`; the default stays `reporter` (P2 behaviour unchanged for everyone). With `retestWho: 'all'` the retest names the attempt's own plan agents explicitly (`--retest-with all --agents opencode`), which the gate checks alone; with exactly one QA agent it is the same retest. S3 opts in. Verified: the Evidence suite (6 groups) shows the default unchanged, the explicit form naming `['opencode']`, the same verdict, and an unknown value refused; the preflight now reproduces the refusal and proves the explicit form ready against the real runtime readiness; a dry run of S3 through the real CLI → broker → Lima runtime accepted the explicit retest and concluded `no_longer_reproduces`; all 12 Sentry suites pass; **45/45 evidence/gate/retest-form mutants and the verifier's W/V mutants are caught** (see the evidence logs). A bug in my own runner edit (a trailing comment swallowing the capture state) was found by that dry run, fixed and is now covered by a test.

## What remains

- **Open:** the retest of the real provider with the fix, and with it the plan's criterion "the retest agrees with the independent acceptance". It needs a **new owner authorization**; none was taken.
- **Not verified:** Extra Usage (owner-attested), the provider's own usage figures, why the first attempt's retest died, the 7 first-attempt findings, and why two scans of near-identical code differ so much.
- **Separate Sentry-side items** (unchanged): the orphan-run issue; Sentry omitting reasoning tokens from usage; and now **the desktop start gate checking every stack for a retest that names no agent** (an upstream fix would gate on the assigned stacks only).

Evidence: `docs/architecture/evidence/sentry-p25-live/s3-repeat/` (preflight reports incl. the first incomplete probe, the S3 results and lifecycle files, `offline-fix-verification/`, mutation logs); all earlier S0–S3 evidence is untouched.

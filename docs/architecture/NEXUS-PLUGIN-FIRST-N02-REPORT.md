# Nexus Nova P3 / N02 — Admission, model eligibility and budget enforcement

Branch `work/nova-n02` (worktree `Nexus-nova-n02`), from `078b870c` (N01). Pinned DSH `dsh-v0.2.2-rc.1`. Platform: macOS arm64, node v26.13 direct / v24.18.1 in the installed lane, pwsh 7.5.3. Date: 2026-11-13.

**N02 verdict: GO** for the engine, contracts, N01 integration and recovery (§16), with **one stated gap: the real OpenCode Go campaign was not run** because the trusted provider credential is not present in this session's environment (§9). The campaign is written, self-tested against a synthetic endpoint, and runnable with one command.

**What is runtime-enforced and what is only a contract.** *Tested enforcement:* every admission decision, budget arithmetic, reservations, permits, recovery, fencing and their journal persistence, all proven on N01's real journal with a synthetic transport and with real child processes, real `flock` and real `SIGKILL`. *Not connected to production:* nothing in the running Controller constructs the engine, no execution path calls the adapter, there is no Nova route, and managed submission is still refused on standard DSH. N04 wires it.

---

## 1. Existing admission and routing audit

| Concern | Where it lives today | What it does | Relation to N02 |
|---|---|---|---|
| Managed-session admission | `controller.cjs` `activation()` / `admission` (gates: hook, policy, guards, ownership, platform) | Decides whether *managed P2 sessions* may run; fails closed; no runtime switch | **Untouched.** It answers "is the host ready", not "may this call spend". Nova admission stays disabled |
| Route authorization | `gateway-policy.cjs`, `Routing-Integrity.cjs` (final provider/model assertion against the session binding), `Controller-RequestBoundary.cjs` | Refuses a request whose provider/model differs from the bound target | Untouched; N02 never changes a route |
| Model eligibility / selection | `config/registry/` (`resolver.cjs` fail-closed route availability `verified`; `service.cjs`), `config/model-registry.json` (capabilities, limits, `enabled`), `Routing.ps1` | Registry owns eligibility of a *resolution*; routing chooses a target per task/role | N02's eligibility is a separate, pure contract that can be bound to the registry (`catalogFromModelRegistry`, `routeCheck`); it never selects |
| Budget | Legacy only: `CodexReview.ps1` packet budgets (file/diff/context ceilings, policy-driven), `TaskController` `maxAttempts` (bounded retries), `Telemetry.ps1`/`AihController.cjs` usage events (observation) | Per-review packet limits, attempt cap, usage *observation* | None is a call/token/cost reservation, none is hierarchical, none is journaled with CAS |
| Persistence/ownership | N01 journal; P2 host lock + generation | — | **Reused** for everything N02 stores |

**Gap that justifies N02:** no existing component reserves capacity before a model call, records a durable permit, distinguishes reported/estimated/unknown usage, or survives a crash with an explicit charged-or-released rule. Nothing duplicated: N02 owns no store and no lock.

## 2. Admission policy and model-eligibility contracts

`config/nexus/admission.cjs` (policy + trusted-adapter surface), `model-eligibility.cjs`, `budget.cjs` (pure), `model-call-adapter.cjs`.

**Request** (all validated): `taskId`, `attemptId`, `expectedRevision`, `idempotencyKey`, `principalId`, `agent{agentId, role}`, `budgetId`, `operation`, `provider`, `model`, `workspaceId`, `tools`, `requiredCapabilities`, `expected{inputTokensUpperBound, maxOutputTokens}`, optional `logicalOp`/`attempt` (retry counter). The caller is the trusted host principal (`{kind:'internal'}`, the P2 convention); `principalId` is the *originating user's* id and must equal the task's owner.

**Check order and decisions** (every one typed, stable `reason`, never throws for policy outcomes, never writes on refusal):

| Decision | Reasons (examples) |
|---|---|
| `unauthorized` | `principal-not-trusted`, `principal-not-task-owner`, `workspace-mismatch`, `budget-not-owned-by-agent` |
| `invalid-request` | `idempotency-key-invalid`, `expected-consumption-invalid`, … |
| `unknown-task`, `stale-attempt`, `stale-revision`, `task-held`, `task-state-refused` | task/attempt/revision/lifecycle checks against the N01 view |
| `capability-denied` | `role-unknown`, `operation-not-permitted-for-role`, `tool-not-permitted-for-role`, `capability-missing:<c>`, `role-not-permitted-for-model`, `output-exceeds-model-limit`, `context-exceeds-model-limit` |
| `model-unavailable` | `model-unknown`, `model-unavailable`, `eligibility-revoked`, `provider-restricted`, `route-not-verified`, `route-check-failed` |
| `budget-exhausted` | `requests-exhausted`, `tokens-exhausted`, `costMicros-exhausted`, `retries-exhausted`, `budget-unknown`, `parent-<dim>-insufficient` |
| `budget-unenforceable` | `monetary-bound-unavailable` (a money limit with no reliable price) |
| `concurrency-limit` | `concurrent-limit-reached` (reports which ancestor refused) |
| `idempotency-conflict`, `duplicate` | same key, different request; operation already running/settled/cancelled/generation-superseded |
| `admission-unavailable` | `host-not-owner`, `store-stale-generation`, `task-journal-corrupt`, `budget-state-inconsistent`, … |

Role policy (trusted host config): per role, permitted operations, tools (`'*'` or a list) and capabilities. Only `model-call` exists; no other operation is invented.

**Eligibility** (`createModelPolicy`): catalog entries carry provider, model, `available`, capabilities (`tool-calling`, `reasoning`, `vision`, `streaming`), role scope, context/output limits, `usageReporting` (`provider|partial|none`), `billing` (`metered|subscription|unknown`) and `pricing` (only when `reliable`). `check()` answers *may this role use this route now*; it has no selection, ranking, fallback or default. Runtime revocation/restriction/availability changes apply from the next admission. `catalogFromModelRegistry` maps `config/model-registry.json` (read-only; accounting facts are left **unknown**, never inferred); `routeCheck` lets the host bind the registry's route verification. Muse and Dual routing are not read, imported or changed (a test asserts the admission modules load only N01 modules and that the registry/profile/settings files are byte-identical).

## 3. Budget hierarchy and accounting semantics

One root budget per task; children carry an `ownerAgentId`. Allocation is a Controller act (`budget_allocated`, internal principal, task-revision CAS, idempotent). Nobody else can create or enlarge a scope: a worker principal is `unauthorized`, and an agent can only spend the scope it owns.

| Dimension | Meaning | Hierarchy rule |
|---|---|---|
| `requests` | authorized model calls | **carved** from the parent |
| `tokens` | token **upper bound** the executor must enforce (input bound + output cap) | carved |
| `costMicros` | micro-USD upper bound, **only with a reliable price** | carved |
| `concurrent` | reserved + running operations in the subtree | shared: checked at the scope and every ancestor |
| `retries` | admitted re-attempts of a logical operation in the subtree | shared |

*Carving* moves capacity out of the parent (`available = limit − Σ child limits − committed − reserved`), so a child cannot create capacity and the sum over any tree cannot exceed the root; a child of a finite parent must itself be finite. The journal reducer enforces the structural rule even for a hand-built journal; admission additionally requires the parent's *actual* remaining capacity.

**Usage kinds are never conflated.** A settlement records tokens with a source (`provider` | `estimate` | `unknown`) and cost with a source (`provider-billed` | `estimate` | `unknown`).
- Only **provider-reported** tokens and **provider-billed** cost can charge less than the reservation. An unused remainder is returned.
- An **estimate** or **unknown** is charged at the **reservation upper bound** and recorded as unknown. A subscription call that reports no usage is charged and flagged, never zero.
- Reported usage that is invalid, internally inconsistent (`total ≠ input+output`), above the model's context bound, or from a different answering model than the permit authorized is degraded to `settled-incomplete` (full charge) with an issue code.
- Reported above the reservation is charged as reported and flagged `overrun`; the scope then has negative remaining and refuses everything.
- Cost: with no reliable price the cost upper bound is `null`; a scope with a money limit then refuses (`budget-unenforceable`) rather than claim a guarantee it cannot make. Without a money limit, cost stays *unknown*, tracked in the ledger (`unknownCostCalls`), never as zero.
- A per-scope ledger separates: `authorizedCalls`, `reportedTokens`, `estimatedTokens`, `unknownTokenCalls`, `billedCostMicros`, `estimatedCostMicros`, `unknownCostCalls`, `overruns`.

Remaining-budget projection (`status()`) is derived from the journal on every call; there is no cached counter that could drift.

## 4. Durable reservation lifecycle

```
admit ──► reserved ──begin──► running ──settle──► settled (trusted | incomplete)
              │                  │      ├──────► provider-error  (charged in full)
              │                  │      └──────► interrupted     (charged in full)
              │                  └─ crash/ambiguity ─► uncertain/held (charged in full, never released)
              └─ cancel / restart-recovery ─► cancelled-before-execution (released)
```

| State | Journal representation |
|---|---|
| reserved | `effect_intent` kind `model-permit`, params = the full reservation and permit facts, `replay: never`; written **before** the permit is returned |
| running | + Controller observation `permit-start` bound to the operation (durable **before** provider contact) |
| settled / provider-error / interrupted / cancelled | `effect_outcome` with `disposition`, normalized usage, issues, provider request id, answering model |
| uncertain | `effect_outcome: uncertain` → operation `held`, task `held` (N01 reducer) |

The charge of every state is a deterministic function of the journal (`budget.project`); stored "charged" values are never trusted.

**Atomic reservation.** The capacity check reads the task at revision R; the reservation commits with `expectedRevision = R` and the attempt's exact revision (N01 CAS). Two workers reserving one budget race on that CAS; the loser gets `stale-revision`. Consequence, stated honestly: a lagging worker must re-read and retry (documented client behaviour); in exchange the in-flight sum can never exceed a limit, also across processes (single lock holder).

**Never refund on uncertainty.** Only an operation with **no durable `permit-start`** is released (cancel, attempt-closing release, or restart). Anything started and unsettled is uncertain, stays charged, holds the task, and is never retried by this module. Closing an attempt without calling `releaseUnstarted` first holds even unstarted reservations (charged): the safe default.

## 5. Permit lifecycle and anti-replay

A permit = `{permitId (the journal operation id), taskId, taskInstanceId, attemptId, agentId, role, operation, provider, model, workspaceId, budgetId, reserve, maxOutputTokens, tools, generation, issuedAt, expiresAt, issuedRevision, mac}`; `mac` = HMAC-SHA256 under a random key that exists only in the engine's process.

`validate` (read-only) and `begin` (durable start) check, in order: MAC (forgery/tampering), host generation and lock (`permit-stale-generation`), every caller-supplied binding (task, agent, role, provider, model, workspace, operation, budget → `permit-binding-mismatch:<field>`), the journal operation and its recorded parameters, expiry (default 120 s, max 1 h), task not held, attempt current and open, and the operation state: only `reserved` is startable (`permit-spent` if running, `permit-settled`/`permit-cancelled` after). **Single use**: `begin` writes `permit-start` once. A permit does not survive the host process (the key dies with it); recovery releases or holds its operation. A different engine instance rejects it as forged. The adapter calls the provider with `min(requested, permit.maxOutputTokens)`.

Limit of this protection: the MAC key is process memory, so it keeps an *agent* from forging or replaying a permit but not code running inside the host process (§13).

## 6. N01 journal integration

- **N01 changes (deliberate, minimal, tests unchanged):** one new record type `budget_allocated` (reducer enforces structural carve-out rules; `contracts.cjs` id `nb_…` and `newBudgetId`), `allocateBudget` in the store, `budgets` and `principalId` in the task view, and `recover(principal, { effects:false })` so N02 can classify permit operations from durable evidence before N01 holds the rest. No existing N01 record, identity, transition or error code changed; all 25 N01 journal groups pass unmodified.
- **Everything else is existing N01 machinery:** reservations are `effect_intent`s, starts are Controller observations, settlements are `effect_outcome`s, retries are idempotent receipts under `permit:<key>` / `start:<op>` / `settle:<op>` keys, ownership and generation are the store's fence, corruption/torn-tail/rollback handling is N01's.
- **No second authority:** no file, lock, counter or lifecycle owned by N02; the engine is a pure function over the N01 view plus writes through N01's API.

## 7. Crash and restart evidence

SIMULATED = injected fault point on N01's commit path (latches the store). REAL = child processes, the real pinned `flock`, real `SIGKILL`, real local HTTP provider.

| Scenario | Kind | Result |
|---|---|---|
| Crash before / during / after the durable reservation (`before-append`, `mid-write`, `before-fsync`, `after-fsync`, `after-index`) | SIMULATED | Nothing durable lost or doubled; a durable never-started reservation is released on restart; the retried id is `duplicate: operation-already-cancelled`, a fresh key admits |
| Host restart with reserved-unstarted + running + settled operations | SIMULATED (clean close) | Unstarted released, started held and charged, settled untouched; task held; recovery idempotent; old permits `permit-forged` |
| `SIGKILL` with one unstarted and one started reservation | **REAL** | Both durable; unstarted released, started uncertain/held and charged |
| `SIGKILL` mid-write of a reservation | **REAL** | Torn tail detected/repaired; nothing charged; nothing admitted |
| Real provider responds, process killed **before** settlement | **REAL** | `running` after restart → `uncertain` and charged in full; the provider saw exactly one request with the permit cap; recovery made no provider call |
| Contending host process | **REAL** | `contended` → `admission-unavailable: host-not-owner`, journal untouched |
| Lost lock, changed generation, read-only open, superseded generation | deterministic | all `admission-unavailable`, nothing reserved |
| Closing an attempt with open permits | deterministic | held (charged); late results not admitted |
| Corrupted budget state | deterministic | a reservation naming no budget → `budget-state-inconsistent`; a forged over-allocation → N01 `corrupt` |

Not proven: power-loss durability; Windows/Linux runs of the new suites (macOS only; the lock primitive is P2's, R02).

## 8. Synthetic test results

`NexusNovaAdmission.Tests.cjs` (**20 groups**) and `NexusNovaAdmission.RealProcess.Tests.cjs` (**4 groups**), plus all N01 suites unchanged. Coverage: authorization success/denial; role/model/tool/capability mismatch; revoked, unavailable and restricted models; invalid task/attempt; stale revision; reservation and settlement; duplicate keys; parent/child isolation (a worker cannot enlarge or spend another scope); concurrent reservations (9 competing workers, exactly the limit reserved); a 400-step seeded property test (no carved limit, concurrency bound or root total ever exceeded); exhaustion in a multi-step task (committed work unchanged); missing/inconsistent/estimated usage; unknown pricing; host fencing; permit forgery/replay/cross-binding reuse/expiry/generation; crash recovery; uncertain effects; adapter on a synthetic transport (start-before-contact, cap enforcement, errors, ambiguity never retried); Muse/Dual isolation.

## 9. Real OpenCode Go session results

**NOT RUN. No request was made to any provider.** `tests/live/NexusNovaAdmission.Live.cjs` reads the credential only from `OPENCODE_API_KEY` (the `apiKeyEnv` of the Nexus `opencode-go` provider in `config/settings.yaml`); it is unset in this session, and I did not search disks or keychains for it, nor drive the Desktop engine, because that would bypass the trusted connection rather than use it. The campaign refuses to run without it (exit 3).

What exists and was verified without the provider: the harness (admit → real adapter → settle → remaining), run against a **synthetic local endpoint** with a synthetic credential: valid admission and usage reconciliation, a refused request with zero provider calls, a second request after settlement, the budget limit reached by controlled execution (3 calls, 4th refused with zero calls), a provider error (HTTP 400, charged in full), and identity recording. That output (`evidence/n02/live-harness-selftest/`) is **synthetic and proves the harness logic, not the provider's behaviour.**

To run the real campaign (subscription only; at most 8 requests, 16–64 output tokens, no retry loops):

```bash
OPENCODE_API_KEY=… node tests/live/NexusNovaAdmission.Live.cjs --evidence docs/architecture/evidence/n02/live
```

It will record, per scenario: provider calls made, settled disposition, provider-reported tokens, the answering model vs the permit's model, and remaining budget. Unknowns to confirm live: that the Go endpoint reports `usage` with the Responses field names, the privacy opt-in/`x-opencode-session` requirements noted in `config/settings.yaml`, and that `muse-spark-1.3-contributor` (or `NEXUS_N02_LIVE_MODEL`) is the model the subscription serves. Scenario limits are in §14.

## 10. Model usage and cost accounting accuracy

Accuracy is **by construction, not by measurement against a provider** (no live run): provider-reported counts are the only values that reduce a charge; every other source is charged at the upper bound, so the budget can only be *over*-conservative, except for the one case where a provider *under-reports*, which N02 cannot detect (§13). Dollar cost is never fabricated: for a subscription (`billing: subscription`, no price) it is unknown and unenforceable; a monetary limit is only accepted with a reliable per-million-token price, and the reservation bound is then `ceil((inputBound·in + outputCap·out)/1e6)` micro-USD (tested). The catalog in the live harness declares **no** pricing for OpenCode Go, so the live run would exercise the unknown-cost path.

## 11. Full regression results

Evidence in `evidence/n02/` (names, results and counts only). Same lane procedure and environment as N01 (standard unpatched DSH `0.2.2-rc.1`, isolated HOME/TMPDIR, blocked egress, no provider keys).

| | N01 baseline (`078b870c`; the N01 lane, identical source) | N02 tree |
|---|---|---|
| Production lane rows | 129 | **131** (+`NexusNovaAdmission`, +`NexusNovaAdmissionRealProcess`) |
| Rows passed | 129 | **131** |
| Assertions passed / failed | 3,510 / 0 | **3,534 / 0** (+20 +4 groups) |
| Rows that changed result or count | — | **none** |
| Introduced failures | — | **0** |

- The baseline is the N01 lane rather than a fresh lane of `078b870c`: the N01 lane ran on exactly that source (`scripts/ tests/ ui/ config/ skills/` identical; only `docs/` was added at the commit), with the identical `lane.sh` procedure. Its earlier-session flake (`NexusTaskVerificationRealHost` teardown `ENOTEMPTY`) did not occur in either of the last two lanes.
- All N01 suites ran unmodified in the lane (`NexusNovaJournal` 25, `NexusNovaDurabilityRealProcess` 4, `NexusNovaLegacyIsolation` 5) and P2 rows (`NexusTaskApi`, `NexusManagedIntake`, `NexusIntakeContract`, `NexusHostOwnership`, `NexusControllerCore`, the real-host rows, Muse/Dual routing, registry) have unchanged counts.
- **Source identity:** `diff -rq` of the five source trees between the N02 lane root and the working tree is empty.
- **CI source gates, final tree:** `check-source.sh`, `check-powershell.ps1` (135 sources), `check-lock.cjs`, `test-harness-summary.cjs` (inventories complete and disjoint with the two new rows): pass. The full GitHub matrix (Windows PowerShell 5.1/pwsh 7, Ubuntu, `npm audit`) was not run: macOS arm64 only.
- Repeatability: `NexusNovaAdmission` three consecutive runs, all 20 groups; the real-process suite passed in the lane and standalone.
- **Not re-run:** patched-gateway PoC real-host suites; the live OpenCode Go campaign (§9).

## 12. Performance overhead

Measured in `NexusNovaAdmission.Tests.cjs` (150 full admit → start → settle cycles on one task, macOS arm64, APFS; `evidence/n02/performance.txt`, three runs):

| Operation | p50 | p95 |
|---|---|---|
| `admit` (validate, project, reserve, durable write) | 17.7–18.0 ms | 20.2–20.5 ms |
| `begin` (validate + durable `permit-start`) | 16.8–17.1 ms | 19.0–20.0 ms |
| `settle` (normalize usage + durable outcome) | 17.0 ms | 19.0–20.4 ms |
| `status` (full projection, no write) | 1.4 ms | 3.0–3.2 ms |

Each mutation is one journal append with `fsync`; the ~17 ms is the fsync on this machine, so the engine's own CPU cost is about 1–3 ms (a refused request costs about `status` time and writes nothing). Per call the journal grows about 3.1 KB (reservation, start, settlement; 470 KB for 150 calls). Every decision currently re-reads the task view (a structured clone) and re-derives the projection, which is linear in journal size; it was still ~1.4 ms at 450 records. For Parallel with many workers, budget projection should be cached per revision (a derived, never authoritative, optimization) — deliberately not done in N02. One extra provider-call overhead for a real model call (a few hundred ms to seconds) dwarfs this; no extra model call or token is spent by admission.

## 13. Known limitations and threat model

- **Not wired** (§header). Nova admission disabled; no production caller. N04 owns integration.
- **Same-privilege code.** A process in the host with the same OS privileges can read the permit MAC key, edit journal files (detected by N01's chain, not prevented) or call the internal API. Permits protect against agents and stale/duplicate callers, not against the host being compromised. No sandbox was added.
- **The executor is trusted to honour the permit.** N02 binds the cap into the permit and the adapter enforces it; a different transport that ignores `maxOutputTokens` can overspend a provider. The *input* bound is caller-declared (`inputTokensUpperBound`), not measured by N02.
- **Provider under-reporting** cannot be detected; the reservation bound is what limits exposure. Overruns (over-reporting) are detected.
- **Subscription quotas** are tracked only as authorized calls and token upper bounds; a provider-side quota is not read.
- **Strict dollar guarantee** exists only with a reliable price and an enforced output cap.
- **Revision CAS means lagging workers see `stale-revision`** and must retry; a very busy task serializes admission (one journal, ~18 ms per durable write on this machine).
- **Uncertain operations hold the task** (N01 rule); releasing is an explicit later decision. Unreleased reservations of a closed attempt are charged.
- **A provider error is charged in full** (conservative; a clean pre-processing 4xx could be refunded in a later refinement).
- Retries are counted per scope for admitted `attempt > 0` requests; the logical-operation link (`logicalOp`) is recorded but not enforced against reuse.
- Child capacity is not returned to the parent when the child finishes (reclaim is N03+).

## 14. Live-scenario limits (per the assignment)

| Scenario | Plan | Limit |
|---|---|---|
| Valid admission, eligible real model | 1 call, 64 output tokens | needs the credential |
| Refused request, zero calls | 0 calls | needs none (also covered deterministically) |
| Usage reporting and reconciliation | from scenario 1 and 5 | depends on the endpoint returning `usage` |
| Budget limit reached live | root limit 3 requests; calls 1, 5, 6 consume it; 4th refused with 0 calls | bounded to 3 authorized calls |
| Second request after settle | 1 call | — |
| Provider error | 1 call to a non-existent model id | HTTP 400 `Model is unavailable` is documented in `config/settings.yaml`; missing-usage metadata cannot be reproduced on demand against the real provider and is covered synthetically only |
| Actual provider/model identity | recorded for every settled call | — |

All scenarios run through the trusted adapter; none is a managed Nova task, `nexus submit` or `continue`.

## 15. Rollback

N02 adds no runtime wiring, so rollback is `git revert` of the N02 commit: it removes four modules, three test files, the lane rows and the small N01 additions (`budget_allocated`, `allocateBudget`, `recover` option, view fields). Journals that contain `budget_allocated` records would not replay under N01-only code (the reducer rejects unknown record types), but no such journal can exist before Nova admission is enabled. Nothing in the data root is touched by the engine unless a caller constructs it.

## 16. Verdict

**N02: GO** (development, isolated fixtures, macOS arm64), with the live-evidence gap below.

Basis: admission, eligibility, hierarchical budgets, durable permits and recovery are implemented on N01's journal with no second authority (no new store, lock or lifecycle); each required scenario in §7–§8 has a deterministic test, and the crash, ownership and "provider answered but nothing settled" cases are also proven with real processes, real `flock`, real `SIGKILL` and a real HTTP provider; a refused request provably leaves the journal byte-identical and makes no provider call; uncertain operations stay charged and held and are never retried; 0 introduced failures across the 131-row production lane; the N01 reducer and all N01 suites are unchanged in behaviour; Muse/Dual routing, the registry and profiles are untouched; managed submission is still refused on standard DSH and Nova admission is not wired.

**Conditions carried forward:**
1. **Live OpenCode Go evidence is missing** (credential not available in this session). Run the campaign in §9 before relying on real usage-reporting behaviour, the `usage` field names, or the Go endpoint's privacy/session requirements. Until then provider accuracy is *by construction* (§10), not measured.
2. The engine is **not on any production path**; the permit/adapter protocol only holds once N04 routes every Nova model call through `begin → provider → settle` and refuses calls without a permit.
3. Same-privilege tampering and a transport that ignores the permit cap are outside the protection (§13).
4. Projection cost is linear in journal size; cache before many-worker modes (§12).
5. R01–R08 (P2 production backlog) are unchanged.

## 17. Readiness for N03

N03 (snapshots, independent verification, review, completion) can build on: the lifecycle and evidence classes of N01; `model-permit` operations and per-scope ledgers so verification/review model calls are admitted and budgeted like any other call (a verifier/reviewer role with its own scope); permit start/settle semantics for any external review service; and the `ready_to_complete`/`complete` states still reserved. N03 must add: reservation of repair/re-verification budget up front, reclaim of unspent child capacity, the reducer extension for completion, and the live OpenCode Go evidence this report could not collect.

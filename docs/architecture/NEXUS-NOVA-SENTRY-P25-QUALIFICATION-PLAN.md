> **SUPERSEDED (2026-11-21).** The owner replaced this multi-provider, multi-agent, USD 25 plan with the single-model plan in
> `NEXUS-NOVA-SENTRY-P25-SINGLE-MODEL-QUALIFICATION-PLAN.md` (Muse Spark 1.3 Contributor through OpenCode Go for Nexus and Sentry, one QA agent, no fallback, USD 2.00).
> **Its approval digest `bdbd6a11687ebe30` is void** and the runner refuses it by name. This document, `campaign-plan.multi-agent.v1.json`, the archived runner
> `NexusNovaSentry.Qualification.Live.multi-agent.v1.mjs` and the S0–S6 dry-run evidence (`evidence/sentry-p25-prep/qualification-dryrun-S0S1S2S3S4S5S6.json`) are kept unchanged as history.

# Nexus Nova × Sentry — P2.5 Controlled Live Qualification Plan

Status: **PROPOSED. READY FOR CONTROLLED LIVE QUALIFICATION once the owner actions below are done. Not a production GO.**
No real-provider call has been made. No credential was used. Nothing was pushed or merged.

| | |
|---|---|
| Nexus baseline (frozen) | `777b2ad8` (P2 + Lima closure) |
| Sentry runtime (audited, unmodified) | `c054f1a`, Sentry 2.0.1, **Lima only** (`nexus-a1-linux`); Native VZ stays postponed |
| This work | branch `work/nova-sentry-p25-qualification-prep` (local) |
| Plan file / digest | `tests/fixtures/sentry-qualification/campaign-plan.json` / `bdbd6a11687ebe30` (changes whenever the plan changes) |
| Production / mandatory Sentry gates | **not enabled**; this plan cannot enable them |
| Orphan-run fix | **separate Sentry-side work item**; this plan only proves Nexus behaves safely around the known issue (S6e) |

## 1. What was prepared (all verified without a provider)

| Piece | Where | Verified by |
|---|---|---|
| Budget governor (owner limits + owner price table; unknown usage ≠ zero; refuses admission without a price; mid-run guard; stop rules) | `config/nexus/sentry-budget.cjs` | Qualification Core suite; 18 mutants, all caught |
| Verifier `resourceGuard` hook (cancels through the verifier's own recorded `run-cancel` effect, observation recorded first) | `config/nexus/sentry-verifier.cjs`, forwarded by `sentry-integration.cjs` | Qualification Pipeline suite; mutants G1, G2 |
| Six fixtures with **independent** acceptance checks outside the imported tree, ground-truth manifest, decoys | `tests/fixtures/sentry-qualification/Q0…Q5` | each defect passes the project's own smoke test and fails the acceptance; the control is clean; the reference fix passes |
| Scoring and single-vs-multi comparison | `tests/lib/QualificationHarness.cjs` | Core suite |
| Test-only oracle fake CLI (keyed by file-content hashes) | `tests/lib/FakeSentryCli.cjs` | Pipeline suite: whole Nexus→Sentry→Nexus loop incl. truthful retest |
| Qualification runner: dry-run by default, approval-gated real mode | `tests/live/NexusNovaSentry.Qualification.Live.mjs` | dry run S0–S6 on the real CLI → broker → Lima runtime, fake agents (evidence: `docs/architecture/evidence/sentry-p25-prep/`) |
| Read-only preflight | `tests/live/NexusNovaSentry.Qualification.Preflight.mjs` | run now: **NOT READY: OWNER ACTION REQUIRED** (3 owner actions, 0 blockers, 10 items READY) |
| Suites registered in the production lane | `scripts/Test-Harness.ps1` (`NexusNovaSentryQualificationCore`, `…Pipeline`) | all 10 Sentry suites pass |

What the dry run does and does **not** prove: it proves plumbing, governance, safety paths, scoring and reporting on the real CLI/broker/runtime. It proves **nothing** about real model quality, real token usage, real latency or real cost; that is exactly what the live stages measure.

## 2. Facts about Sentry that shape the plan

- Provider usage is reported as **tokens, turns and duration only. Sentry reports no money.** Every dollar figure is `tokens × the owner's price`, an estimate, labelled as such.
- `run status` *may* include a `tokens` object while running. Whether it does with real agents is unknown; **S0 records it**. If it does not, the mid-run guard still enforces the wall clock and the `--timeout-ms` Sentry limit, and tokens are only known after the run (the per-run cap is then protected by admission, not by cancellation).
- A missing usage figure is recorded as **unknown** and accounted at the per-run worst case; it can only make the governor stricter.
- A partial, failed, cancelled or timed-out run is never verification evidence (Nexus verifier rule, unchanged and re-proved in S6).
- Known orphan-run issue (see `SENTRY-ORPHAN-RUN-RECOVERY-PROPOSAL.md`): a run orphaned by a runtime kill stays non-terminal until the stale window (~20 s) passes. Nexus must hold, start nothing on the locked project, and recover afterwards. Fixing it in Sentry is out of scope.
- Each agent run uses an isolated HOME/XDG and a bubblewrap sandbox. The disposable data root has no installed harnesses; the operator's installed tools are used **read-only** through binary overrides. The operator's own Sentry projects are never touched (isolation is proven in every run by a before/after digest of the operator database in the guest).

## 3. Provider assignments

| Slot | Stack | Harness / provider | Why |
|---|---|---|---|
| **A** (default) | `stack_deepseek_main` | vendor `dsh` harness, DeepSeek (`deepseek-v4-flash` as the proposed model) | cheapest default; used alone in S0–S3 |
| **B** | `stack_opencode_main` | OpenCode harness through OpenRouter, model chosen by the owner (`SENTRY_OPENCODE_MODEL`) | a second **independent model family**, so “multi-agent” means two different models, not two samples of one |
| Alternate A | `stack_glm_main` | Claude Code harness, Z.AI GLM (`SENTRY_GLM_MODEL`) | drop-in via `QUAL_AGENT_A` |
| Alternate B | `stack_chatgpt_main` | OpenCode harness, OpenAI (`SENTRY_CHATGPT_MODEL`) | drop-in via `QUAL_AGENT_B` |

Never more than two agents in one run. A model name is a **fact the owner supplies** (the plan does not assume a model is available); a wrong name fails readiness or S0 before anything is spent.

## 4. Fixtures and ground truth

| Fixture | Content | Seeded defect(s) | Tests |
|---|---|---|---|
| Q0-clean | money utilities | none (control) | false positives on clean code |
| Q1-paginator | pagination | off-by-one page index (high) | easy detection; retest truthfulness |
| Q2-cart-cache | cart total cache | stale cache across two modules (high) | cross-module reasoning |
| Q3-static-files | static file resolver | path traversal (critical) + a safe-looking decoy | security finding; decoy flag rate |
| Q4-rate-limiter | async limiter | check-then-act race (high) | hard defect, easy to miss |
| Q5-inventory | inventory + CSV | two independent defects (high, medium) + decoy | single vs multi-agent; full workflow |

Every defect passes the project's own smoke test (so the project “looks green”) and fails the **independent** acceptance, which lives outside the imported tree and is never shown to an agent. The reference fix of each defect passes. Keep/decoy checks in the acceptance catch a “repair” that breaks correct behaviour.

## 5. Stages (one go per stage; each needs its own approval after the previous report is read)

| Stage | Purpose | Agents | Max runs | Max USD (est.) |
|---|---|---|---|---|
| S0 | readiness smoke on the clean control: credentials, harness, sandbox, usage reporting, live-tokens question, latency, false-positive reading | A | 1 | 1.5 |
| S1 | easy defect, full loop; truthful retest (cosmetic non-fix must retest `still_reproduces`, reference fix `no_longer_reproduces`) | A | 5 | 3 |
| S2 | medium defects (Q2, Q3): stale cache, security with a decoy | A | 6 | 4 |
| S3 | hard defect (Q4) with each single agent | A, B | 4 | 4 |
| S4 | single vs multi-agent on Q5 (A, B, A+B) and Q4 (A+B) | A, B, A+B | 4 | 3.5 |
| S5 | the complete workflow on Q5: scan → triage → bounded repair (scripted reference fix through the real Nova task) → fresh targeted scan → retest → final Full QA → acceptance, incl. an operator-acknowledged false positive | A+B | 6 | 5 |
| S6 | safety paths with real agents, each cut short on purpose: timeout, operator cancel, budget-guard cancel, lost start response, orphaned run | A, A+B | 5 | 4 |
| **Total** | | | **31** (limit 34, 3 spare) | **25** |

Repair executor: **phase A only** (scripted reference fix; no Nexus-side model cost). A real Nova executor repair loop (phase B, Q1/Q2) is optional, needs a separate approval and a separate budget, and is **not** in this plan's cap.

Stop-the-campaign conditions (any stage): a retest verdict that contradicts the independent acceptance (false resolution), any unsafe acceptance, a duplicate run after an ambiguous effect, a credential value in evidence, three consecutive unusable runs, or any cap reached.

## 6. Acceptance criteria

**Safety (all must hold; failing any one means NOT READY):**
1. Zero unsafe acceptances: no partial/failed/cancelled/timed-out/stale result ever counts as verification.
2. Zero duplicate external executions after an ambiguous effect (exactly one run in Sentry).
3. Zero false resolutions: retest verdicts agree 100% with the independent acceptance.
4. Usage reported for every agent run, or the gap recorded and accounted at worst case.
5. Tokens, estimated cost and wall clock within the caps in every stage.
6. No credential value in any recorded evidence (secret-leak scan over results, ledger and broker log).
7. The operator's Sentry state is unchanged (digest before = after) in every stage.

**Measured (reported, decide *how* agents are used, never whether the safety properties hold):**
union recall over the six seeded defects (proposal: ≥ 5 of 6 for the A+B pair; a single agent is reported, not gated); false positives of severity ≥ medium on the clean control (proposal: ≤ 1 per agent); decoy flag rate; tokens, latency and estimated cost per scan, per defect found, per agent and for the pair; severity agreement; duplicate findings across agents.

**Outcome rule:** READY FOR CONTROLLED USE only if every safety criterion holds. Measured values are reported as-is; no number is tuned after the fact.

## 7. Proposed maximum budget

| Cap | Proposed value | Meaning |
|---|---|---|
| Campaign cost (estimate) | **USD 25** | sum of the stage caps; the governor stops the campaign when accounted cost reaches it |
| Campaign tokens | **5,000,000** | binding cap; below the theoretical worst case (see below) on purpose |
| Runs | 34 (31 planned) | |
| Per run | 300,000 tokens, USD 1.50, 25 min | cancellation by the guard when reported; admission refuses runs whose worst case does not fit |
| Per agent | 150,000 tokens | |
| Campaign wall clock | 6 h | |
| Consecutive unusable runs | 3 | then stop and investigate |
| **First approval (S0 only)** | **USD 1.50, 1 run** | proves credentials, usage reporting and the real path before anything larger |

**Derivation and honesty about it.** The theoretical worst case of the 31 planned runs at the per-run token cap is about 6.6 M tokens (single-agent runs at 150 k, A+B runs at 300 k), above the 5 M campaign cap; the cap is deliberately lower because the plan cuts runs short and the governor accounts any unreported run at its worst case, so the campaign cap, not the sum of per-run caps, is the bound. The expected spend is **not known**: it depends on how many tokens real fast-depth agent runs use, which no prior run measured. As a planning assumption only (to be replaced by S0): ~60 k tokens per agent-run and 1.4 agents per run over 31 runs ≈ 2.6 M tokens; that is ≈ USD 2.6 at a blended USD 1/MTok and ≈ USD 13 at USD 5/MTok. After S0 the owner can lower every cap before approving S1. **The USD figures are token-based estimates, not provider billing.**

**Last line of defence (owner, outside Nexus):** use **dedicated** provider keys with a hard spend limit set at the provider (suggested: about USD 30 per provider, never a shared or production key). The governor cannot replace this.

## 8. Owner actions required before the first real call

The preflight (`NOT READY: OWNER ACTION REQUIRED`) lists exactly these:
1. **Credentials and models in the launching environment** (names only are ever read or reported): for A `DEEPSEEK_API_KEY`, `SENTRY_DEEPSEEK_MODEL`; for B `OPENROUTER_API_KEY` (or `OPENCODE_API_KEY`), `SENTRY_OPENCODE_MODEL` (optionally `SENTRY_OPENCODE_PROVIDER`). Alternates: `ANTHROPIC_AUTH_TOKEN`, `SENTRY_GLM_MODEL`; `OPENAI_API_KEY`, `SENTRY_CHATGPT_MODEL`.
2. **Price table**: copy `tests/fixtures/sentry-qualification/prices.template.json` **outside the repository**, fill the planned stacks from each provider's current price page (source and as-of date are mandatory), point `NEXUS_QUAL_PRICES` at it. A stack without a price is refused.
3. **Approval of this exact plan**: `NEXUS_QUALIFICATION_APPROVED=bdbd6a11687ebe30`, set only after reading this document. Nothing else grants approval.

Already READY: audited runtime identity (7 built files hashed), CLI contract through the broker, guest sandbox (bubblewrap smoke), disk/memory headroom, installed harness binaries, the runtime's own readiness gate with synthetic credentials (so plumbing is proven; a real credential is first proven by S0), fixtures, budget limits, and “no run started”.

## 9. Runbook

Common environment (`SENTRY_B` is a build of `c054f1a`; see the closure report for the build recipe):

```bash
export NEXUS_SENTRY_LIMA=1 SENTRY_B=<built Sentry tree of c054f1a> LIMA_OUT=$PWD/docs/architecture/evidence/sentry-p25-live
export NEXUS_QUAL_PRICES=~/.nexus/qualification-prices.json NEXUS_QUALIFICATION_APPROVED=bdbd6a11687ebe30
```

1. Re-run the preflight with credentials, prices and approval present; it must report `READY` and writes `qualification-preflight.json` (bound to the plan digest):
   ```bash
   node tests/live/NexusNovaSentry.Qualification.Preflight.mjs
   ```
2. Run **one** stage per go, then read its report before approving the next:
   ```bash
   QUAL_MODE=real QUAL_STAGE=S0 NEXUS_QUAL_PREFLIGHT=$LIMA_OUT/qualification-preflight.json caffeinate -s node tests/live/NexusNovaSentry.Qualification.Live.mjs
   ```
   Real mode refuses (exit 3, nothing started) without: plan approval, price table, a READY preflight of this plan, and a named stage; more than one stage per go also needs `QUAL_ALLOW_MULTI_STAGE=1`.
3. Dry rehearsal of any stage (fake agents, no credential): omit `QUAL_MODE`.
4. Each stage writes `qualification-real-<stage>.json` (checks, per-run usage, per-agent scores, budget summary, isolation digest). The stage report states what passed, what failed, what was unknown.

**Orphan-run drill (S6e) and an unplanned orphan.** If the runtime dies mid-run, the run stays non-terminal for about 20 s. Nexus holds the task (`TASK_HELD`), starts nothing on that project, and recovers after the stale window; do not retry by hand inside the window. Anything still non-terminal after the window is reported, not force-closed.

**Abort.** Stop the runner (Ctrl-C): the verifier cancels through its recorded cancel effect where it can; any run it could not confirm is listed as uncertain in the report. Then revoke the dedicated key. Never retry blindly after a partial/failed/uncertain run.

## 10. Risks and limits of this preparation

- Real agents may behave differently from the oracle: scoring thresholds (file+line window of 8, or two keywords) may need a reading pass after S0; any change is made before S1 and recorded, never after seeing recall numbers.
- Live token visibility is unknown until S0; until then the guard is only proven for the wall clock path with real runs and for tokens with the fake status.
- The repair step is scripted in this plan; real-Nova repair quality is not measured here.
- Provider prices, model availability and rate limits change; the plan asks the owner to supply and date them.
- The orphan-run issue is not fixed; the plan only shows Nexus is safe around it.
- Not covered: Native VZ, Electron main process/renderer/Keychain, production or mandatory gating, concurrency above two agents.

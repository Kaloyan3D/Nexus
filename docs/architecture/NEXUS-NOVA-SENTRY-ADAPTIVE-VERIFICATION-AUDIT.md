# Audit: the adaptive Sentry verification (P1) on the competition integration branch

2026-12-01. **Investigation only:** no code change, no inference, no push or merge. The audit compares `work/nova-sentry-p1` (f4a93057)
with `work/competition-integration` (0ffa9e99), using the Git history, the source and the tests. It follows
`NEXUS-NOVA-SENTRY-E2E-INTEGRATION-INVESTIGATION.md` and does not redesign anything.

## 0. Answer in one paragraph

**The adaptive verification architecture survived intact.** Every P1 module is on the competition branch:
- policy, scope, contract, CLI adapter, ledger, verifier and integration;
- the P2 additions on top: triage, bounded repair, revision-bound retest, feature acceptance and revalidation.

All 18 Sentry and lifecycle suites pass offline today, and P1's four suites have exactly P1's group counts. **Nothing was lost in the
independence, Controller, native-chat or model-registry migrations.** Every later edit to these files changed or added behaviour; none
removed a capability.

What does **not** reach users is a matter of **how the Nova lifecycle uses the verifier**, decided when the lifecycle was introduced
(39331f6c) and never revisited:
1. every lifecycle registers its feature as multi-task, so **`deterministic-only` is unreachable**;
2. each native-chat submission is its own feature with its own Sentry project, so **later tasks of a conversation never get
   `targeted-fast`** or reuse a revision (only repair candidates do);
3. an N03 failure ends the lifecycle.

The rest needs only production runtime connectivity.

## 1. History

| Branch | Commit | Ancestor of competition-integration? |
|---|---|---|
| `work/nova-sentry-p1` | f4a93057 (2026-11-17) | yes |
| `work/nova-sentry-p2` | 2a648a00 | yes |
| `work/nova-sentry-p2-lima-closure` | 777b2ad8 | yes |
| `work/nova-sentry-p25-qualification-prep` | 7d9e1d2c | yes |
| `work/nova-ui-visibility`, `work/nova-native-chat`, `work/nova-independence`, `work/nova-integration-qual` | — | yes |

No Sentry work was left out of the line of history. The commits that later touched the Sentry modules or the lifecycle:

| Commit | Change | Removed a capability? |
|---|---|---|
| 39331f6c | The Controller-owned lifecycle (the stepper), with its ADR | — (new) |
| 002c78d3 | The UI integration | — |
| 93ab72f3 | Real-provider UI end to end; gaps found by real runs fixed | no |
| 57f89360 | Evidence-only revalidation, scan-budget admission | no: repair calls were rewritten through the budget |
| 6f6ab5e2 | Nova independent of Engineering Mode | no: `runRepairTask` rewritten for Nova's own run path |
| 88660fd1 | Model Registry with Sentry agent selection | no: agents chosen from the registry instead of a constant |
| 4c06c41e | Optional model verification | no: one settings line |

**P1 → competition-integration, per module** (lines changed): policy +1, scope +27, contract +113, cli +34, ledger +219, integration
+174, verifier +388.
- **Policy:** the only change adds one conservative rule (an executable-permission change is never "small").
- **Scope:** the import identity became (contentHash, modeDigest), and a flipped executable bit now makes targeting unsafe. Diff and
  impact computation are unchanged.
- **Everything else:** P2 and P2.5 additions (retest, triage, repair, budget, revalidation, agent selection).

## 2. Tests, run offline today on competition-integration (0ffa9e99, clean tree, isolated environment)

| Suite | Groups | Result |
|---|---|---|
| NexusNovaSentry.Core | 29 | pass (= P1) |
| NexusNovaSentry | 24 | pass (= P1) |
| NexusNovaSentry.Recovery | 18 | pass (= P1) |
| NexusNovaSentry.Foundation | 6 | pass (= P1) |
| NexusNovaSentry.P2, P2.Core, P2.Foundation, P2.Ledger | 15, 6, 9, 7 | pass |
| NexusNovaSentry.Qualification Core / Evidence / Pipeline / Policy | 5, 10, 3, 8 | pass |
| NexusNovaSentryRevalidation, NexusNovaSentryEvidenceRevalidation, NexusNovaScanBudgetInvariants | 14, 15, 3 | pass |
| NexusNovaLifecycle, NexusNovaUi.Timeline, NexusNovaRealLedgerReplay | 10, 9, 2 | pass |

**18 / 18 suites pass.** Not re-run in this audit:
- the Sentry mutation campaign (`tests/mutation/mutate-sentry.cjs` still exists; P1 88/88, P2 Lima closure 141/141);
- the live Lima suites (P2 closure 61/61 on 2026-11-20). They need the test broker, not inference.

## 3. The ten questions

| # | Question | Finding | Class |
|---|---|---|---|
| 1 | Which components of the adaptive policy still exist? | **All of them:** the four profiles (`deterministic-only`, `full-fast`, `targeted-fast`, `full-full`), the four positions (`standalone`, `feature-first`, `feature-subsequent`, `feature-final`), the small-task rule (known diff, ≤ 3 files, 1 unit, no deletion, no risk marker, short task text; now also no permission change), risk-only-raises, the unsafe-scope reasons forcing Full, the authoritative-completion requirement for Full Full, and the refusal of strategy fields | existing |
| 2 | Which are reachable in Nova? | Through the lifecycle (one submission): `feature-first/full-fast` → (on Sentry findings) repair → `feature-subsequent/targeted-fast` for the repaired candidate, with Full fallback when unsafe, plus its retest → `feature-final/full-full`. The lifecycle test pins exactly this sequence. **Unreachable:** `standalone` and therefore `deterministic-only`; `targeted-fast` for a *user's* later task (§4) | reachable / unreachable |
| 3 | Was anything lost in the migrations? | **No.** Every P1 and P2 capability and test is present and passing; the post-P2 edits replaced or added code (§1) | — |
| 4 | Is the Fast/Full selection still functioning? | **Yes, in the verifier**, where it is fully tested. In Nova, the selection's *inputs* are fixed by the lifecycle: the first task of every submission is `feature-first` (`full-fast` at minimum, never exempt), and only repairs are `feature-subsequent` | existing; partly unreachable |
| 5 | Does Nexus still compute changed and impacted paths correctly? | **Yes.** `sentry-scope.cjs` computes the diff from the trusted N03 manifests (added, modified, deleted, renamed, mode-only, now mode-changed) and the bounded static import graph (depth 2, the previous graph's importers for deletions and renames). Sentry's import filters and contentHash are reproduced (golden vector). The path rules run before `run start`. Core and Sentry suites pass. In Nova it is exercised only for repair candidates | existing |
| 6 | Is the revision and retest lifecycle intact? | **Yes:** explicit `--revision` binding, hash read-back and mismatch refusal, reuse when (hash, modeDigest) are equal, update only when needed, nonce-reconciled uncertain starts, retest bound to the exact revision with `retestWho: all`, revalidation, final Full Full on the existing final revision. The P2 and Recovery suites pass. **Limit in Nova:** revisions are reused only within one submission, because every submission adds a new Sentry project (Track M arm B: two projects for two turns) | existing; scope limited |
| 7 | How does Nova decide that a feature is complete? | `shadow.completeFeature` with Controller authority, when **every task in the feature ledger is accepted and its own N01 journal says `complete`** (re-read, not claimed). Task text cannot complete a feature. In Nova a feature = **one native-chat submission** (its first task plus any repair tasks), so every accepted submission is a completed feature and gets its own Full Full | existing (one submission = one feature) |
| 8 | Are small tasks still eligible for deterministic-only? | **In the policy and verifier, yes** (tested). **In Nova, no.** The lifecycle always calls `registerFeature({ multiTask: true })` (nova-lifecycle.cjs:161, 298, unchanged since 39331f6c), so no task is ever `standalone`. Only the shadow's feature-less `verifyTask` (sentry-integration.cjs:195) creates a standalone unit, and the lifecycle never makes that call. The ADR says the stepper "never chooses a profile", but its `multiTask: true` choice decides the position. This is an unintended consequence, not a recorded decision | **unreachable (latent regression of the approved policy, since 39331f6c)** |
| 9 | Which components only need production runtime connectivity? | All of them: contract, CLI adapter, policy, scope, ledger, verifier, integration, triage, repair, retest, revalidation, budget, and the lifecycle's Sentry stages. They run today against the fake (and, before, against the audited Lima runtime through the test broker). What is missing is the connector to the installed desktop: D1, D3–D7 in the integration investigation | missing production integration |
| 10 | Which components need implementation or repair? | Below | — |

## 4. What survived, what was lost, what needs restoring

**Survived (existing, tested, reachable in Nova):**
- Full Fast for the first task of a submission.
- Targeted Fast for repair candidates, with Full fallback when unsafe.
- Revision-bound retest, revalidation, and the feature's Full Full on the existing final revision.
- Authoritative feature completion and acceptance.
- Every recovery and fail-closed rule.

**Lost: nothing.** No capability, test or rule from P1 or P2 is missing.

**Existing but unreachable in Nova (needs restoring in the lifecycle, not in the architecture):**

| ID | What | Cause | What restoring means |
|---|---|---|---|
| R1 | **Deterministic-only for small, low-risk tasks** | The lifecycle registers every feature as multi-task, so no task is ever `standalone` | The lifecycle must create a **standalone unit** for a submission that is one bounded task, instead of a multi-task feature, and let the existing policy decide. A standalone unit holds exactly one task and has no feature-final stage: that is the existing rule. **Owner decision needed:** which submissions are standalone units and which are features. The policy itself is unchanged |
| R2 | **Targeted Fast for later tasks, and revision reuse across them** | Native chat starts one lifecycle, so one feature and one Sentry project, per submission. The verifier's multi-task feature (`registerTask` for A2, A3 …) is never used for user tasks. Each turn gets Full Fast plus its own Full Full | The lifecycle must let a later submission **join the open feature** of its conversation and workspace, as `feature-subsequent` against the accepted baseline, instead of starting a new feature and project. It must complete the feature only when the feature is done, not after every task. **Owner decision needed:** what ends a feature (an explicit user or operator action, or a Controller rule). The verifier already supports every step |
| R3 | **A candidate N03 rejects is never repaired or seen by Sentry** | `repair_pending` is terminal in the lifecycle; repairs come only from Sentry findings | A bounded repair attempt for N03 failures, through the existing `repair_pending → executing` transition. D2 in the integration investigation |

**Missing production integration (connectivity only, no change to the architecture):**
- R4: the desktop 2.0.4 connector (D1, D3–D6).
- R5: auto-start and readiness (D7).

The 2.0.4 CLI contract must be audited before the version allowlist changes.

## 5. Evidence from real runs (fake Sentry)

| Run | Submissions reaching Sentry | Plans recorded | Projects |
|---|---|---|---|
| Track M arm B | 2 of 4 (turns 2 and 3; turns 1 and 4 were rejected by N03 → R3) | each `feature-first/full-fast` then `feature-final/full-full` | 2 separate Sentry projects (R2) |
| L1, L1x, Track M arm A | 0 (all ended at N03 → R3) | none | none |

## 6. Recommended restoration order (nothing implemented)

| Order | Item | Notes |
|---|---|---|
| 1 | **R3** (N03 failure → one bounded repair attempt) | Smallest; makes Sentry reachable in the cases the benchmarks hit |
| 2 | **R1 and R2**, after the owner's two decisions (which submissions are standalone units; what ends a feature) | Lifecycle-only changes that call the existing verifier APIs. The existing lifecycle, policy, Sentry suites and the mutation campaign must keep passing |
| 3 | **R4 and R5** (connectivity), after the 2.0.4 contract audit | Then the Trinity validation plan of the integration investigation |

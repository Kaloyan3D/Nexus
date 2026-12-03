# Nexus Nova — complete real strategy integration (Simple, Complex, Parallel in the development host)

Baseline: `work/nova-ui-visibility` @ `93ab72f3`. Development activation only (real mode, owner-authorized OpenCode Go usage, synthetic projects). Nothing pushed, merged or enabled for production. Evidence: `docs/architecture/evidence/nova-real-strategies/` (screenshots, sanitized timelines before/after a host restart, restart comparison).

## 1. Result — what is true and what is not

| Strategy | How it was selected | Real DSH sessions | Controller outcome | Status |
|---|---|---|---|---|
| Simple | automatic (previous milestone's qualified run; also the repair executor inside the Complex run) | yes | accepted (previous milestone) | unchanged and still passing its suites; **no new controlled Simple run was made in this milestone** |
| Complex | **automatic** (real classifier + policy chose it; not forced) | 3 task sessions (orchestrated worker + 2 repair sessions routed to Simple) | **no final decision yet**: lifecycle is at an operator gate (`cycle-limit`, repair limit 2 reached) | **pending a human decision** — deliberately not decided by the assistant |
| Parallel | **forced** through the router's documented development seam (`force-parallel`), labelled `forced` everywhere | 6 worker sessions, one workspace each | **accepted** by the Controller (clean acceptance, trees identical) | complete |

Important limits, stated plainly:

* **Complex has not completed.** It routed naturally, planned (7 ordered steps), executed, was verified, Sentry QA found two real medium findings, repair ran, the repaired candidate was re-verified and retested, and the repair-cycle limit escalated to an operator gate. That is the lifecycle working as designed, but it is not an "accepted" outcome. The gate is still pending and awaits the owner. Recording it needs a macOS confirmation dialog (section 2).
* **Correction (see §12): this statement was too strong.** The first Parallel run was forced, but a later, unforced run of the same kind of task routed to Parallel naturally. Original text: **Parallel did not route naturally.** Under the calibrated policy (1.2.0) Parallel is chosen only when the cost model shows ≥20 % saving over the best sequential strategy, and medium-sized, coupled-looking modules never did. The run used the documented `force` seam (a trusted-composition evaluation seam that records `forced:true`, keeps every hard constraint, and is only available in real mode). Router validity for Parallel is therefore **not** demonstrated by a natural decision.
* The Sentry QA agent, the independent reviewer (kimi-k3), the classifier/orchestrators (glm-5.3) and the worker (muse-spark-1.3-contributor) were not switched at any point.

## 2. Oversight-boundary audit (objective 1)

**Finding (defect, confirmed).** In the previous milestone the operator gate decision "resolve escalation / grant one more repair cycle" was recorded under `op_local_owner`, but it was issued by the AI assistant driving the owner's authenticated browser session. The operator identity of a decision is derived from the authenticated owner principal; an agent holding that session is indistinguishable in the record from the owner. An AI worker may propose a decision; it must not be able to authorize extra repair privileges, acknowledge findings, reject a feature, resolve a held task or override a verification.

**Fix (closed before further live work).** `config/nexus/operator-presence.cjs`: before the Controller executes a privileged operator operation, the trusted host raises a native macOS modal dialog whose default and cancel button is **Deny**, naming the operation and what it would grant. Only an explicit *Approve* click passes; Deny, dismissal, timeout, no GUI session or an unsupported platform are all refusals (fail closed). Dialogs are queued one at a time. The approval (method, time, digest of the exact text shown) is written to the durable receipt (`actor.presence`).

Guarded operations (exactly five, asserted by test): gate decision, resolve a held task, abandon a held task, override a failed verification check, waive the independent review. A suite asserts that every `nova:resolve` capability operation is in that list. The provider and real development activations make the control mandatory; hosts without it (the scripted development host and the existing suites) behave as before.

**What this does not claim.** It does not defend against a person who controls the machine, nor against an agent given OS-level UI control (accessibility automation). It removes the case that actually occurred: an agent acting through the owner's authenticated HTTP/browser session. The assistant took no operator decision in this milestone; the Complex gate is open for the owner.

## 3. Providers, accounts and model identities (objective 1)

What was verified, from durable records:

* **Worker**: `muse-spark-1.3-contributor` on the OpenCode Go route configured in the DSH session; recorded on every worker session/tool record.
* **Independent reviewer**: `kimi-k3` (recorded in every task journal). **Classifier / orchestrators**: `glm-5.3`.
* **Billing route**: the gateway's own response carries `usage.opencode.billing_source: "go"` and `usage.cost: 0`; Nexus now keeps `billingSource` and `reportedCost` in the response diagnostics. All four task journals that hold such a capture show `billingSource: go`, `reportedCost: 0`.
* **Sentry QA agent**: single agent `opencode`, provider/model/variant read from the canonical qualification plan, run in the Lima guest through the operator-started broker; single-agent guard active.
* No Extra Usage was enabled by this work (owner's statement).

What cannot be proven from inside Nexus: a model name does not prove which account was billed. The `billing_source` evidence exists only where Nexus itself called the gateway (classifier/orchestrator/reviewer captures: one per task journal); DSH worker-session usage is provider-reported token counts without a billing-source field, and the Sentry guest's billing is not observable from the host. The account-level statement ("Go subscription, not Extra Usage") therefore rests on the gateway's per-response field plus the owner's account setting, not on a cross-check of the provider invoice.

## 4. Wiring (objective 2)

No replacement implementations. The real development composition now supplies, behind the **one** trusted Controller and the existing router: the production Complex driver (`nova-complex`) and Parallel driver (`nova-parallel`), real DSH node sessions (each registered through the workspace controller with its own workspace), the existing journals, verification and budget policies, the real Sentry runtime, and `retestWho:'all'` with a shared `REAL_REPAIR` policy for verifier and repair controller. `config/nexus/task-api.cjs` still never contains the word "sentry". Activation records keep the 14-day, owner-only, install/data-root-bound, SHA-pinned design; scenarios `force-complex` / `force-parallel` are accepted only in real mode.

## 5. Router validation (objective 5)

* `component-path-unsafe`: the classifier rejected a classification whose component path failed the path-safety check. It was **sporadic** (the same task classified cleanly on rerun), a model output that violates the rule, not a defect in the rule. Path safety and schema validation were **not** weakened; the classifier now records `detail.rejected` and the router a `reasonDetail`, so a rejection is auditable. The conservative fallback is unchanged (an invalid classification falls back to a safe strategy and is recorded as such).
* Natural routing of the Complex task (`CX`, migration of an invoice pipeline across four coupled modules): Stage B, classifier agrees, "5 components, width 2, coupling high, planning required"; Parallel was considered and rejected as inadequate ("components are tightly coupled; concurrent edits would conflict"); Complex was the cheapest admissible strategy.
* `tests/live/NovaRouteProbe.cjs` performs dry routing with the real classifier (no execution) for task sets.
* Not demonstrated: a task that **naturally** routes to Parallel. See section 1.

## 6. Complex run (feature `ft_cef926fafbaec595a61fb307`, task CX)

Screenshots: `complex-01…04`. Everything below is read from the durable records; no planning stage was invented.

* Router decision (Controller, Stage B) with the authoritative rationale and journal pointer.
* **Plan** (driver `orchestration-plan` record): 7 ordered steps; the plan records **no dependencies between them**, so the UI shows "this plan records no dependencies" rather than drawing edges. Acceptance criteria and risks are those the plan names.
* Orchestrator assessments, rounds (`continue` … `ready`), tool activity by agent, workspace publish, candidate registration, Controller state transitions, Nexus verification checks.
* Sentry QA planned (full-fast), candidate imported, run completed, result accepted-as-evidence, 2 medium findings (grammar-valid huge price accepted by parse/validate but rejected by format/pipeline; large qty × unitCents silently yields inexact subtotal), Controller triage `actionable`, repairs routed to Simple, retest, repair iterations, and finally the `cycle-limit` escalation gate.
* Latency/usage: 55 provider-reported responses, 131,673 tokens (115,854 in / 15,819 out), 16.9 minutes from first record to the gate.
* An independent hidden acceptance script (not visible to any agent) was run against the resulting workspace afterwards and passed. It is evidence about the code, not a substitute for the Controller's decision, which is still pending.

## 7. Parallel run (feature `ft_2541daaaa78173e62a65e71a`, task PX)

Screenshots: `parallel-01…05`.

* Plan of 6 nodes with dependencies as the Controller recorded them: five independent module workers (semver, csv, lru, glob, ini) and an `entry` node depending on all five.
* **6 real worker sessions** (distinct `nova_…` session ids), each with its own workspace, shown as separate columns with their own tool streams; file changes are attributed to the worker that made them. Failed tool calls (e.g. reading a file before it existed) are shown as failed, not hidden.
* Trusted aggregation: workspace publish, candidate revision registered, Nexus verification (candidate-integrity, unit, independent-review), orchestrator assessment `ready`, Sentry QA baseline (full-fast), final QA owner task, Sentry final QA (full-full), Controller accepted the exact final candidate (final tree == owner tree, `Clean acceptance`).
* Latency/usage: 65 provider-reported responses, 243,130 tokens (174,679 in / 68,451 out), 9.6 minutes.
* Hidden acceptance passed against the resulting workspace.
* Not exercised on the real host: partial worker failure, cancellation, a held outcome. Those paths are covered by the deterministic suites (`NexusNovaParallel`, hardening) only; no real-provider run of them was made, and none was provoked.

## 8. Restart and replay (objective 7)

Host process stopped and started on the same data root (`evidence/…/restart-replay.md`):

* Parallel: 408 activity rows before and after, identical ids; outcome `accepted` before and after; every top-level field identical apart from volatile timestamps; all six worker sessions reconstructed.
* Complex: 296 activity rows before/after, identical ids; outcome `operator-decision-required` before and after; the single difference is one new durable Controller record, `driver_resumed`, produced by the restart. The ledger and the three task journals are unchanged and the gate is still pending.

## 9. UI changes

* Timeline/dashboard: strategy decision with rationale and forced marking, Complex plan steps and assessments, Parallel plan nodes with dependencies, per-worker columns, classification display. Raw prompts, file contents, shell commands, secrets and hidden reasoning are not shown (command rows show agent and length only; orchestrator text is labelled plain text, never instructions).
* Real-mode notice rewritten (it previously said only Simple was wired). The notice now says the forced strategy applies to **new** tasks and that each execution shows its own strategy decision; the screenshots `complex-01` and `parallel-01` were taken before that last wording change and show the older sentence ("FORCES the parallel strategy") above a Complex feature that was in fact routed naturally. The feature's own header and decision card are authoritative.
* Earlier-milestone fixes carried here: `reopenForRepair`, repair signatures, `driver-resumed` is not progress, reopen-aware final conclusion.

## 10. Verification

* **Node suites**: 66/66 `.cjs` Nexus suites exit 0, each run individually with its real exit code (the previous 64 plus the two new ones: `NexusOperatorPresence` 3 groups, `NexusNovaRealStrategies` 6 groups). `NexusNovaActivation` (9 groups, date-relative now), `NexusModeDefaultRoute` and `NexusNovaSimple` included.
* **RealHost suites**: 16/16 `.mjs` suites exit 0 from a freshly prepared qualification root (`tests/live/prepare-nexus-qual-root.sh`), including the Simple, Complex, Parallel and Router RealHost suites, restart/durability and task gates.
* **Not re-run in this milestone**: the two Context Compiler v2 host suites (`ContextCompilerShadowHostV2`, `ContextCompilerActiveOpencodeHostV2`) which fail at the baseline for an unrelated reason (`ccv2-durable-mutation-disabled`, identical before this work); the Windows harness; Tauri.
* **Live evidence**: one natural-routed real Complex run (pending gate), one forced real Parallel run (accepted), both with independent hidden acceptance checks, screenshots and a restart replay comparison (sections 6-8). Provider usage totals above are summed from the provider-reported usage in the durable timeline records.
* The single-run nature of the live evidence should be read as such: one run per strategy; no repetition was used to select a favourable result.

## 11. Remaining gaps

State at hand-over: the real host (port 3094) and the Sentry broker are **stopped**; the broker's disposable state is kept as evidence (guest `/tmp/nexus-sentry-ui-*`, host `/tmp/nsb-*`, import dir under `$HOME`). The Complex feature's gate is durable in the host data root (`~/Nexus-Nova-DevHost-real`); to decide it, start a new broker with `tests/live/NovaSentryLimaBroker.mjs`, restart the host with `start.sh --nova-real <scenario>` and use the page.

1. Complex gate pending — needs the owner (confirm with the macOS dialog) to resolve, or reject. After that the Controller re-checks every gate; nothing is accepted by the decision itself.
2. (Superseded by §12: a natural Parallel routing and run now exist; it is not accepted, it is at a gate.)
3. No real-provider run of partial failure/cancellation/held outcomes for Parallel or Complex.
4. No fresh controlled Simple run this milestone.
5. Billing route proven per gateway response where Nexus calls the gateway; account-level billing for worker sessions and the Sentry guest is not independently observable.
6. The presence control does not defend against OS-level UI automation.
7. Contributor model is training-enabled: all projects were synthetic.
8. Production NO-GO unchanged: development activation only.

## 12. Follow-up: Complex gate diagnosis and natural Parallel (after commit c2861c7f)

Companion document: `NEXUS-NOVA-COMPLEX-GATE-DECISION-PACKAGE.md` (the owner's decision package for both pending gates). Nothing was decided, acknowledged, granted or rejected by the assistant.

**Complex gate, diagnosis.** The two findings repaired in cycles 1 and 2 (A, B) are verified fixed. The two *blocking* findings (C: discount rounding off-by-one at near-2^53 magnitudes; D: unguarded subtotal accumulation) were reported on the cycle-1 candidate, are genuine at that revision (reproduced independently against an exact BigInt reference on the materialised snapshot trees), and are **already fixed in the current final source** (0/20 000 mismatches in a differential fuzz; the workspace is hash-identical to the cycle-2 snapshot) but were never retested by Sentry, because the cycle-2 repair targeted B (one finding per cycle) and fixed C and D only as a side effect. Recommended decision: grant one cycle (the only supported route to an independent Sentry verdict), with the stated risk that the cycle may end `no-change`.

**Natural Parallel routing.** The routing policy was not changed. Parallel is admissible only if width >= 2, <= 6 components, low coupling, a model-assisted confirmation, and at least 20 % cost saving over the best sequential strategy. Arithmetic on the cost model: three or five `m`-sized components never save 20 % (the per-worker fixed overhead absorbs it); five `l`-sized independent components plus an entry node do. Dry routing with the real classifier (one `glm-5.3` call each, no workers): C1 (three modules) simple (saving -22 %), C2 (five modules) complex (the classifier proposed 7 components, over the 6-node plan limit), PX (five large independent modules + entry) **parallel** (6 components, width 5, coupling low, saving above the margin). The earlier statement that medium-sized modules do not route to Parallel stays true, but the previous run's conclusion that Parallel needs the force seam was premature: the classifier's size labels vary by sample. The task text states the intended scale ("several hundred lines each ... can be written independently"), which the classifier relies on; the real README is what the workers implement.

**One real, browser-initiated, unforced run** (Nova page selected in the DSH client, task submitted from the page, activation `clean`, notice on the page says no strategy is forced): feature `ft_9e0d0b3ede8eab5200f8c527`: Stage B, `forced: no`, Parallel; 6-node plan, 8 worker sessions, 574 activity rows, Sentry baseline + repaired-candidate QA + 2 retests, 2 repair cycles; 102 provider-reported responses, 395,270 tokens (315,582 in / 79,688 out), about 16 minutes to the gate. **Result: not accepted.** It ended at a `cycle-limit` operator gate with 9 Sentry findings (one critical, genuine: prototype pollution through `[__proto__]` in `ini.js`, reproduced on the current source). The hidden acceptance script passes (236 tests), which shows its limits as an oracle. No second run was made.

**UI evidence for all four executions** (`evidence/nova-real-strategies/ui-evidence-matrix.json`, screenshots, timelines): strategy decision and rationale recorded for each; worker sessions with their own activity streams (2 / 3 / 6 / 8 sessions); the Complex plan shows 7 steps and no dependencies (the plan records none); the Parallel plan shows 6 nodes with dependencies; Sentry handoffs, findings, repairs, retests and final QA appear in the Simple and Parallel-forced runs; the two gated runs end at the Controller gate with no acceptance decision shown. After a second host restart all four features reproduce identically; the two gated ones gain exactly one durable `driver_resumed` record each and the gates persist.

**State at the end of this follow-up:** two pending operator gates (Complex, natural Parallel), both expiring 2026-11-24 (12:19Z and 13:32Z). The host (port 3094) and the Sentry broker used for the follow-up were stopped afterwards (broker state kept as evidence); both gates are durable and are recovered when the host is restarted.

## 13. Follow-up 2: revision-aware revalidation, budget finding, fresh natural run (commit a44e4347 and after)

Full analysis: `NEXUS-NOVA-REVISION-AWARE-REVALIDATION-DESIGN.md`; owner's package for the three pending gates: `NEXUS-NOVA-COMPLEX-GATE-DECISION-PACKAGE.md`. No gate was decided, acknowledged, granted or rejected by the assistant.

**Root cause.** A finding changes state only through a revision-bound retest verdict, and the repair controller retested only the cycle's own findings. A later repair that fixed a different open finding incidentally left it `outstanding` and `actionable`; the limit then counted cycles spent on code that was already correct. Retests can only be issued while the repair task is open (N01), so the only legal moment to ask is inside the cycle that produced the revision.

**Change (small, Controller-owned).** `config/nexus/sentry-revalidation.cjs` (pure selector) + `sentry-repair.cjs revalidate()`: after the cycle's own retest and before the task completes, open findings whose location was changed, or whose file transitively imports a changed file, or that cannot be located, and that were not already evidenced on the head revision, are offered to ONE separate independent retest on the exact new revision. The ledger's semantics are untouched: only an accepted `no_longer_reproduces` bound to the revision and content hash closes a finding; `still_reproduces` makes it repairable; inconclusive, partial and failed retests leave it open; nothing is acknowledged or suppressed; the cycle count and `maxPerFinding` do not change. It is skipped (recorded) when it would starve the final Full QA or unavoidable cycles, or when the cycle's own retest was inconclusive.

**Verification.** New suite `NexusNovaSentryRevalidation` (14 groups: pure selector, incidental fix, the one-cycle-limit failure mode, unrelated files, dependency signal and stale revision, inconclusive, partial/failed retest, inconclusive cycle retest, scan budget and reserve, replay, architecture, qualification budget); 12 mutants, all caught (one escape found and closed along the way); control run with revalidation disabled fails the incidental-fix test. Full node lane 67/67, RealHost lane 16/16 on a fresh root. **Real-provider validation of the new logic: not achieved**; the fresh real run (below) had nothing to revalidate.

**Decisive finding on the gates.** Every Sentry run after a repair began, the final Full QA included, counts against `maxScans`, and an operator grant raises `maxCycles` only. Both earlier gated features had used 4 of 6 scans; a granted third cycle costs 2 and the final QA would be refused (`LEDGER_REFUSED`, reproduced in a probe). The 6 was my development configuration; it is 8 for new features (a test guards `maxScans >= 2 x (maxCycles + 1) + 1`). Consequently a grant on the Complex or the second Parallel gate cannot end in acceptance.

**Complex: can C and D be retested?** Not by the existing workflow without a code-changing cycle, and that cycle could not be completed (budget). They remain unverified by Sentry; their independent BigInt/fuzz evidence is preserved. The proposed second increment (revalidate on the owner's final QA) is designed, not implemented.

**Fresh natural Parallel run** (`ft_e36d10f31efcf985bb6764f7`): browser-initiated, no force, Parallel again (Stage B); 98 provider-reported responses, 442,674 tokens (359,231 in / 83,443 out), 15 minutes; baseline finding repaired and retested; a new low finding led to a repair that the independent reviewer rejected (shown in the UI); `cycle-limit` gate again, now fundable (2 of 8 scans). Hidden acceptance 236 tests passes, **yet an independent probe shows the `[__proto__]` pollution still present in its final source, unreported by Sentry in this run**: the hidden oracle and a single QA agent are both insufficient for this class of defect. The feature must not be accepted as it stands.

**Totals of live evidence now:** Simple accepted (earlier); Complex natural, gated; Parallel forced, accepted; Parallel natural x2 (second and third runs), both gated. Natural-routing Parallel has now been selected twice by the real router, and neither natural run has been accepted.

## 14. Follow-up 3: evidence-only revalidation, scan-budget admission, security regression (commit 57f89360)

Contracts, flow and the budget table: `NEXUS-NOVA-REVISION-AWARE-REVALIDATION-DESIGN.md` §8. Evidence: `docs/architecture/evidence/nova-real-strategies/{revalidation,security-gate}/`. No gate was decided, no ledger or limit of an existing feature was changed, nothing was pushed.

**1. Evidence-only revalidation (implemented).** Stale open findings (a verified repair after their evidence changed their location or a transitive import) are retested on the UNCHANGED head candidate, with no repair task, no new candidate, no new revision and no cycle: the Controller completes the feature, runs the mandatory final Full QA, and carries one existing `verifier.retest` on the accepted final attempt of the feature owner (the only open N01 task that may carry a Sentry effect on the head: the last repair task is complete). Ledger semantics unchanged: only an accepted `no_longer_reproduces` bound to the revision and content hash closes a finding; `still_reproduces` reopens the normal repair path; inconclusive, partial, failed, mismatched-revision, stale-candidate and ambiguous (lost response, crash after the plan) outcomes leave findings open, never acknowledged, never accepted; ambiguous operations hold the owner task for an authenticated operator (existing contract), resume is exactly-once.

**2. Scan-budget admission (implemented).** Every run after the first repair cycle counts (the final QA too; a grant raises the cycle count only). A cycle, a reopen and a retry are admitted only if their scans plus the mandatory final QA fit; otherwise a `scan-budget` escalation records the numbers. The revalidation is skipped, with a recorded reason, when it would not fit; findings stay unresolved.

**3. Security regression (implemented).** `nexus.security-regression/1` (pack, fixtures of the real vulnerable source and a minimal fix, digests, frozen historical oracle digest) runs in an isolated child process, never in the runner; registered as the N03 check `security` in the real-mode composition (the composition's activation pin covers the pack digest) and requested for every task and repair. Required contract for a production-wide gate (not invented here): a registry of versioned, deterministic checks per defect class and module role, admitted by the same N03 plan, with explicit not-applicable results and an owner-visible policy; a failing security check is a hard refusal (no automatic repair loop is wired to deterministic findings).

**4. UI.** The durable timeline shows a revalidation as its own stage: findings asked (with severity and prior state), carrier, exact candidate revision and content hash, the responsible Sentry run, each verdict, a result summary (resolved, still unresolved, other open findings, whether a new final QA is required, the Controller's next step); a retest table marks the kind. History is identical after a host restart (one `driver_resumed` record each).

**5. Verification.** `NexusNovaSentryEvidenceRevalidation` (15 groups: two findings incidentally fixed and retested on the unchanged head, a genuine defect a scan missed (still_reproduces then a real cycle), inconclusive/partial/failed, mismatched revision, stale candidate, lost response, crash after the plan, admission with exact and insufficient budgets, repair limit already reached, a legacy escalated feature resumed after an operator resolves without a grant, a known-current finding repaired first, a guard before the final QA, architecture) and `NexusSecurityRegression` (5 groups) plus the earlier revalidation suite (14); 13 new mutants, all caught (two escapes found and closed). Node lane 69/69, RealHost lane 16/16 on a fresh root.

**6. Real-provider qualification (fresh disposable projects, browser-initiated, natural routing).**
* **Parallel `ft_c0891893d6f9ef349b6b8e39` (project px4): refused, the correct outcome.** Routed to Parallel (Stage B, not forced); 6 workers; the library passes the 236-check hidden acceptance **and the independent reviewer (kimi-k3)**, but the new deterministic `security` check failed (`security:exit-code:1`; my independent probe in an isolated child: `[__proto__]` section sets `Object.prototype.polluted`). Lifecycle `failed` (`TASK_VERIFICATION_FAILED`): no Sentry scan, no repair cycle, never accepted; about 4 minutes, 76 responses, 218,374 tokens. This is the third of three natural Parallel runs whose INI parser carried the pollution.
* **Complex `ft_b08a6ca11f53d6c8d1d23c0c` (project cx2): natural, ends at a gate.** Router chose Complex (Stage B); 8-step plan; baseline QA, two verified repair cycles, and **one real in-cycle revalidation on real Sentry**: a finding reported on the cycle-1 candidate ("huge-price integer-cents inexact yet accepted as valid", medium) was revalidated on cycle 2's revision and resolved by an authoritative `no_longer_reproduces`, without a third cycle. The final Full QA then reported a new low finding ("newline SKU splits a rendered line") and the cycle limit (2) escalated. Hidden acceptance 60/60. About 15 minutes, 45 timeline-measured responses, 115,212 tokens. Scans 6/8: a granted cycle (3 needed) would not fit; documented in the gate package.
* **Not achieved on real data:** the evidence-only path carried by the final attempt (the stale-only state did not arise naturally and I did not manufacture it; the legacy gated features need an owner decision before the Controller can take that path); an accepted natural Complex or Parallel run. Neither is claimed.

**7. Remaining limitations.**
1. Four gates pending (see the decision package); gates expire after 24 h and no supported action refreshes one.
2. `maxScans` 8 funds two cycles, the final QA and ONE in-cycle revalidation, not a granted third cycle once revalidations have run (6 used in the Complex run). Funding a grant too needs about 10; I left it at 8 and recommend the owner choose.
3. The evidence-only path is proven by deterministic fixtures, mutants and the legacy-resume fixture, not yet by a real ledger.
4. Revalidation signals use repair-cycle diffs only; changes made by other feature tasks after a finding are not tracked (conservative: they may leave a finding unasked).
5. The security gate is one versioned pack for one defect class (parsers fed attacker-controlled text), in the development composition; it refuses (no auto-repair) and cannot see defects outside its payload set. Gates #1 to #3 predate it. The independent reviewer and one QA agent both missed the pollution in at least one natural run.
6. Sentry QA is stochastic: findings differ between scans of near-identical code (a low finding appeared only at the final QA of the Complex run).
7. Development composition only; production NO-GO unchanged.

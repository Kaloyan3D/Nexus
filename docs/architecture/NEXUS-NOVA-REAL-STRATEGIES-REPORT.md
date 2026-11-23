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
* **Parallel did not route naturally.** Under the calibrated policy (1.2.0) Parallel is chosen only when the cost model shows ≥20 % saving over the best sequential strategy, and medium-sized, coupled-looking modules never did. The run used the documented `force` seam (a trusted-composition evaluation seam that records `forced:true`, keeps every hard constraint, and is only available in real mode). Router validity for Parallel is therefore **not** demonstrated by a natural decision.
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
2. No natural Parallel routing; Parallel evidence is from a forced, labelled run. A calibration against tasks that genuinely cost less in parallel is future work.
3. No real-provider run of partial failure/cancellation/held outcomes for Parallel or Complex.
4. No fresh controlled Simple run this milestone.
5. Billing route proven per gateway response where Nexus calls the gateway; account-level billing for worker sessions and the Sentry guest is not independently observable.
6. The presence control does not defend against OS-level UI automation.
7. Contributor model is training-enabled: all projects were synthetic.
8. Production NO-GO unchanged: development activation only.

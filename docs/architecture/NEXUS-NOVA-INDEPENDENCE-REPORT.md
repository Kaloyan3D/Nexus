# Nexus Nova: Independence from Engineering Mode v1 and v2

> **Follow-up:** real Sentry, the auxiliary requests and the missing Think summaries (§9) are covered in [the final integration qualification](NEXUS-NOVA-INDEPENDENCE-QUALIFICATION.md). It also records that Nova review is not given the task.

Branch `work/nova-independence`, from the Model Registry audit commit `4c3064bb` (finding F9). Local commits only: nothing pushed, merged or enabled for production. Pinned DSH `0.2.2-rc.1`. Nova stays a **development activation**.

## 1. Result

Nexus Nova now has its own DSH agent preset, `aih-nova-worker`. Nova's Controller picks each role's model, reasoning effort and output limit from Nova configuration. DSH applies that target through `agent.model.select()`, and the Controller checks it again at admission and at the transport. No Engineering plane, profile, router, task ledger or reasoning governor takes part. A change to any Engineering profile has no effect on Nova.

| Definition-of-done item | State |
|---|---|
| Nova runs without Engineering Mode v1 or v2 | **Shown** on the real pinned host with intercepted requests (§6) |
| The Controller selects and authorizes Nova's own models | **Shown** |
| Workers send exactly those targets | **Shown** at the provider position, with identical requests under all 4 shipped profiles |
| Changing an Engineering profile cannot affect Nova | **Shown**, including changes during an open Nova turn |
| Simple, Complex and Parallel share DSH without depending on each other | Existing deterministic and real-host suites pass (§7) |
| Real OpenCode Go qualification | **Done** for Simple, Complex and Parallel; one harder run failed review once (§8). Real Sentry was **not** run |
| Worker sessions keep Think blocks, tools and Trajectory | Tools and Trajectory **shown** live. Think rendering **shown offline only**: the real model returned no readable reasoning text (§9) |

## 2. Dependency map

Classification: **A** = accidental coupling (removed). **N** = required behaviour that Nova now owns. **S** = shared infrastructure (kept).

| Dependency before | Used by | Class | After |
|---|---|---|---|
| Workers created on `aih-muse` | Simple, Complex, Parallel, and so repair and revalidation | A | `aih-nova-worker` |
| Nova conversation kept its Engineering preset, so that plane's plugins ran in it | native chat | A | Choosing Nova on a blank conversation puts it on the Nova preset |
| `AihController.cjs` pre-step for every worker: created an Engineering task, ran `Route.ps1`, ran its completion tail, recorded usage, installed context features | all workers | A | Not mounted |
| Worker model from `Routing.ps1`, from the host-wide Engineering profile; Nova only accepted or rejected it | all workers | A | The Nova role target, applied through the shared request boundary |
| `Muse-Isolation.cjs` | all workers | A | `Nova-WorkerPlane.cjs`: one small plugin using the same shared boundary |
| Muse Adaptive Reasoning Governor and its tool `muse_update_reasoning_state` | all workers | Muse-only policy (A) | Effort is **Nova configuration** per role (N). The tool is neither offered nor allowed |
| Muse output cap 32,768 | all workers | N | `maxOutputTokens` in Nova role configuration |
| Muse persona | all workers | A | Nova worker persona |
| `.ai-harness` ledgers written into the workspace | all workers | A | None are written |
| `strategies/nova-simple.cjs`, "Nova Simple is the Muse strategy" | one test (never registered) | A | Removed |
| `Routing-Integrity.cjs` read the Engineering binding store for every request | all sessions | A for Nova | Nova sessions are passed to Nova's own transport check before that store is read |
| Composer Profile chip, executor pills, Engineering drawer | UI | A | Hidden in Nova conversations and worker sessions |
| Models re-read from live configuration after routing | review, orchestrator, Parallel nodes, repair tasks | N | Role pins (§4) |
| `Controller-RequestBoundary.cjs` (`agent.model.select` and the `agent/request` guard) | all planes | S | Reused unchanged |
| Host Controller guards: admission, session health, workspace exclusivity | all sessions | S | Unchanged |
| Nova's own tool boundary and OS-confined shell | Nova | already N | Unchanged, apart from removing the Muse tool from the allowed list |
| DSH standard preset plugins (tools, sandbox, compaction, instructions) | all presets | S | Same list as the Muse plane, without delegation |
| DSH provider catalog (`llm-pi-ai` in `nexus-settings.yaml`) and `OpenCode-SessionHeader.cjs` | all | S | Unchanged. It is provider configuration, not Engineering configuration (§5) |
| Names `emv2` and `emv2-muse` | Nova ledgers and configuration keys | historical | **Kept**: they are written into existing ledgers |

Every Engineering preset that DSH generates is **byte-identical** to the one generated before this change (checked by the new suite).

## 3. The authoritative path

```
config/nexus/nova-models.json  roleRouting {provider, model, reasoningEffort, maxOutputTokens}
        │  model-roles.cjs: only values the model was VERIFIED for
strategy decision (journal)   rolePins = every role's target
        │
durable session intent        target = {provider, model, reasoningEffort, maxOutputTokens}
        │
nova-simple.bindSession ──▶ answers 'nova/worker-target' (a synchronous Cordis waterfall)
        │
Nova-WorkerPlane.cjs ──▶ Controller-RequestBoundary: agent.model.select() + agent/request guard
        │
N02 admission (provider, model, effort)  ──▶  exact transport check at llm/stream (provider, model, effort, cap)  ──▶ provider
```

- **The last check is exact, missing values included.** My first version only compared effort when the binding had one. A real Complex run showed the gap: the test host had dropped the worker's effort and cap, DSH filled in the provider route's own defaults (`xhigh`, 131,072), and Nova admitted the request. The shipped composition passes the full target, so the app was not affected, but the guarantee was weaker than claimed. The check now refuses any value DSH fills in. The Complex and Parallel real-host suites did not check effort then; they do now.
- **No model is selected by the preset.** An unbound session on the Nova preset sends nothing, including title requests. The refusal happens at the transport, so the user's message and the reason stay in the session log. Refusing at `agent/request` would silently lose the message; the first version did, and the real-host test caught it.
- **Worker defaults:** effort `medium`, 32,768 output tokens. In the recorded real Nova runs, the old Muse governor sent `medium` on 9 requests and `high` on 4, always with 32,768.
- **Another model needs only configuration:** a registry entry with verified tool calling, plus role routing. It needs no new preset, profile or strategy code. Tool-calling verification is **still required**. In production `nova-models.json`, only `muse-spark-1.3-contributor` is worker-eligible, and I did not widen that.

## 4. Model pins

- A strategy decision now records `rolePins` for all five roles. Later steps of that task read them: the worker, Parallel nodes, the orchestrator and the reviewer, including its request policy. A configuration change after routing does not move them.
- **Repairs inherit.** Before a repair task is routed, the repair controller copies the pins of the feature's first task into the new task as a journal record (`strategy-role-pin`).
- **Nothing is substituted.** If a pinned model is no longer eligible, the follow-up is refused before any session starts (`PINNED_ROUTE_NOT_ELIGIBLE`).
- The strategy classifier is not pinned. It only chooses a strategy, before pins exist.

## 5. DSH restriction

DSH itself requires every model to be declared in the provider route's model list (`llm-pi-ai`). The entry must include its reasoning levels. For an undeclared model, DSH ends the turn before sending anything:

```
pi-ai provider "opencode-go" has no configured model "fixture-undeclared-model"
```

So a new Nova worker model needs two entries: one in `nova-models.json` (eligibility and role) and one in the DSH provider route (`nexus-settings.yaml`, then a patch rebuild). That is the smallest solution available today. The later shared registry should generate the DSH entry.

## 6. Observed inference boundary (real host, intercepted)

`tests/NexusNovaIndependence.RealHost.Tests.mjs`. The fake provider sits **innermost** at `llm/stream`, inside every transport guard, and no provider is contacted. Raw observations: `evidence/nova-independence/realhost-observations.json`.

| Check | Observed |
|---|---|
| All 4 shipped profiles (`deepseek-codex`, `glm-codex`, both Muse profiles) | Every Nova request: `opencode-go/muse-spark-1.3-contributor`, `medium`, 32,768, same tools, Nova persona. No Engineering binding, no `.ai-harness`, no delegation or Muse tool |
| Auxiliary requests of Nova workers (session title) | The same worker route |
| Profile changed 3 times while a Nova turn was held open | All 3 requests of that turn unchanged |
| Another party writes a different model selection mid-turn | One authorized request had been sent. The next was refused (`nova-route-mismatch`); nothing else reached the provider position |
| A second tool-capable model (`zai-direct/glm-5.3-flash`, test routing only) | Same preset and tools; requests carried that model, `high`, 4,000 |
| Undeclared model | DSH refused it; 0 requests |
| Engineering v1 and v2 sessions before and after all of the above | Identical: v1 `flash-high-direct`, `high`; v2 `opencode-go` Muse, `medium` |

## 7. Regression

All on the final code unless noted. Offline: no provider key.

| Set | Result |
|---|---|
| Nexus Node suites (the previous milestone's 72, plus `NexusNovaIndependence`) | 73 / 73 pass |
| Real-host suites on the pinned DSH (16 existing plus `NexusNovaIndependence.RealHost`) | 17 / 17 pass |
| Safety mutants, each breaking one guard on a throwaway copy | Node 18 / 18 caught; real host 5 / 5 caught |
| All 243 tracked Node suites in an isolated environment, compared with the pre-change commit in matching clones | No suite that passes before fails after |

- **The wider set is not green.** About 54 older suites (context compaction, Registry, installer, Muse and native suites) fail both before and after. I did not repair them. In the matching comparison, only one changed its first error. That was my own edit to the preset staging test, now fixed; the test passes 12 / 12 after also staging the host bundle, which it had never done. Comparing first errors cannot rule out a second problem hidden behind an old failure. That comparison ran before the last UI and transport-check commits; the two Nexus and real-host rows above ran after them.
- **One intermittent failure:** `NexusTaskVerification.RealHost` failed 2 times in about 15 runs on this branch. One was an `ENOTEMPTY` error while deleting its temporary folder. I lost the other log, so its cause is unknown. It passed in the final run. I did not run it repeatedly on the old commit.
- **One mutant escaped at first:** the test for "never auto-switch a Nova session" could not fail, because its fake host never answered. I fixed the test and removed a guard of mine that did nothing.
- **Tests changed because the design changed:** the Nova suites that created workers on `aih-muse` now use the Nova preset. The "Nova Simple is the Muse strategy" group became an independence check. The contract "choosing Nova never changes the preset" is now "only ever applies Nova's own preset". In the Governor suite, the Nova half now proves the Muse signal cannot move Nova's effort; the Engineering half is unchanged and passes.

## 8. Real OpenCode Go qualification

Existing subscription, provider `opencode-go` only. Workers: `muse-spark-1.3-contributor`. Orchestrator: `glm-5.3`. Reviewer: `kimi-k3`. All three models are reached through OpenCode Go. Evidence: `evidence/nova-independence/real/`. The `*-sessions.json` files list what each worker session sent.

| Run | Outcome | Worker requests sent |
|---|---|---|
| Simple, through the native UI (real worker and reviewer; the strategy was chosen by rule; Sentry is the offline stand-in) | Accepted. 5 worker and 1 reviewer calls admitted | `medium`, 32,768 |
| Complex, task A, first run | Completed and accepted | `xhigh`, 131,072: **the gap described in §3** |
| Complex, task A, after the fix | Completed and accepted | `medium`, 32,768 |
| Parallel, task A (4 worker sessions, 3 at once) | Completed and accepted | `medium`, 32,768 in all 4 |
| Complex, task B, run 1 | **Failed:** the independent reviewer reported findings. The separate acceptance check passed | `medium`, 32,768 |
| Complex, task B, run 2 | Completed and accepted | `medium`, 32,768 |

- **Task B:** it completed in the campaign recorded before this change, when the Muse governor chose the effort. One failure in two runs cannot be attributed to the fixed `medium` effort, and cannot be cleared of it. The campaign does not record the reviewer's findings, and the failure did not recur while I was capturing them.
- **During the UI run** the throwaway host's Engineering Profile was set to "GLM + Codex" to show Nova ignores it. No Codex, GLM-direct or DeepSeek model was called.
- **One other outbound connection, in the UI run only:** at startup, DSH's built-in DeepSeek plugin requested `api.deepseek.com/models` with the host's placeholder key and got HTTP 401. No inference. It happens because provider mode removes the dev host's network block. For all later live runs, only `opencode.ai` and loopback were reachable, which I verified first.
- **Not run:** real Sentry in Lima, so no real-model repair or revalidation. Repair on the new preset is shown with scripted models (UI and deterministic suites). The running Sentry broker serves your pending review host, which I did not want to disturb. The live strategy-router campaign was also not run.

## 9. Native UI

Original DSH UI on the pinned runtime. Screenshots: `evidence/nova-independence/ui/` (scripted models) and `real/`.

- Choosing Nova removes the Profile button. The seat reads "Nexus Nova · models chosen by the Controller", and the conversation header shows "Nexus Nova".
- Each worker card names the target the Controller authorized. A worker or repair session shows "Nexus Nova worker · provider / model · effort", taken from that session's own recorded model selection. Its message box stays read-only.
- Chat tool entries and Trajectory are DSH's own.
- The side panel in Nova sessions shows only a Nova note. A new ordinary session still shows Normal Engineering with the Profile button and the Engineering panel, and Nova is not saved as the default.

**Think blocks: not proven with the real model.**

- **Offline:** with a scripted reply that carries reasoning text, a Nova worker session shows native "Think" lines (`ui/07-…`). So rendering works.
- **Real runs:** 0 of 43 reasoning blocks on the Nova preset had readable text, so no Think lines appeared. Recorded real runs on the old Muse plane had readable text in 6 of 42 blocks, on harder tasks.
- **Request comparison:** I captured both presets' network requests locally, with no provider contacted. The request controls are identical: `reasoning {effort: medium, summary: auto}`, `include: [reasoning.encrypted_content]`, 32,768, `store: false`.
- **What differs:** Nova offers 25 tools instead of 26 (no Muse signal tool) and sends fewer input messages.
- **Conclusion:** Nova still asks for summaries in the same way. Why the provider returned none is **unknown**. Different prompts and tasks could explain it, but I have not shown that.

## 10. Compatibility and migration

- **No ledger is rewritten or migrated.** New fields are additive: `rolePins` and `rolePinsFrom` in decisions, `target` in session intents, and the `strategy-role-pin` record.
- **Decisions made before role pins** keep their recorded routes. If the configuration still names them, the task continues. If it names something else, the step is refused (`pinned-route-changed`), never moved.
- **In-flight sessions at upgrade time** follow the existing restart rule: an unconfirmed session is held and never re-run. New sessions, including repairs, use the new preset.
- **Conversations bound to Nova before this change** stay on their old Engineering preset, because DSH does not allow switching a started session. Nova still claims their input, and the UI treats them as Nova. That old preset's plugins remain loaded in them, so **start a new conversation** for new Nova requests.
- **Old Nova worker sessions** on `aih-muse` stay readable.
- **Installed hosts need the full installer** (`setup.sh` or `Setup.ps1`, which run `Complete-Install.ps1`), not only `Install-NexusPresets.ps1`. The installer copies the new `Routing-Integrity.cjs` into the data folder. With the old copy, every Nova worker request is refused. It fails closed, with the unhelpful message `cannot get property "sessions" without inject`; this happened to my own test install. The new bundle is listed in `setup.sh`, `Setup.ps1` and `Doctor.ps1`.
- **Found, not changed:** that message comes from an existing line in `Routing-Integrity.cjs` that reads `ctx.sessions`, which DSH refuses. From the code, any request with no Engineering binding fails there with this message instead of the intended one. Fixing it would change Engineering behaviour, so I left it alone.
- **Behaviour change:** workers no longer adapt reasoning effort during a turn. Effort is fixed per role (default `medium`) and set in `nova-models.json`.

## 11. Remaining limitations

1. **Shared DSH tools are still offered** to Nova workers, such as web, scheduling and plugin manager, as the Muse plane offered them. Nova's boundary denies them when called. Removing them from the preset would change the tool list the model sees, so I left it unchanged.
2. **One plugin file is shared.** The Nova bundle uses `Controller-RequestBoundary.cjs`. That module still contains dormant Registry code and uses `Engineering-Profiles.cjs` for path helpers. Neither affects Nova's target.
3. **DSH auxiliary calls** (titles, compaction) are not admitted requests. For bound workers they were observed on the worker route.
4. **A new worker model** needs the two entries in §5.
5. **No model picker** yet. Role routing is a file.
6. **Not verified on Windows or Linux.** The PowerShell installer and harness changes were not run on Windows.
7. **Not part of this work:** the Model Registry findings other than F9, and the v1/v2 bugs F2 to F7 from the audit.
8. **Readable reasoning from the real model** has not been seen on the Nova preset (§9).
9. **Real Sentry** has not been run with the new preset (§8).
10. Nova remains a development activation. Nothing here makes it production-ready.

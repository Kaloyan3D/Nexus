# Nexus Nova: Minimal Model Registry and Sentry Settings

2026-11-27. Branch `work/nova-model-settings`, from `1b78e132` (the verified independence integration), in its own worktree. Local commits only. Pinned DSH `0.2.2-rc.1`. Nova remains a **development activation**; production is **NO-GO**. Issue #41 is not addressed. Evidence: [`evidence/nova-model-registry/`](evidence/nova-model-registry/).

## 1. Result

> **Update, same day:** by owner decision, model verification is now **optional in the development activation** (§11, `4c06c41e`). §11 replaces the Muse-only limit below, and the eligibility statements in §2, §4 and §9.

**The product flow works on the development host.** Configure providers in DSH, open Settings, Model Registry, choose models for Simple, Complex and Parallel and the Sentry agents, then start a Nova task. The Controller calls exactly those routes, and every Sentry run uses exactly those agents.

Two limits matter for a demo:
- **Only Muse can be a worker today.** It is the only model Nova's records mark as verified with tool calling. Other models appear in the dropdowns with the reason they cannot be picked.
- **There are five real Sentry agents, not six,** and the runtime Nexus uses offers four (§5).

## 2. Discovery

DSH's running services give the whole catalog: `llm.listProviders()`, `listModels()` and `resolveModelInfo()` return names, reasoning levels, context window and a declared output limit. No provider-specific discovery was needed, and opening Settings makes no inference request.

Three facts changed the design:
1. **DSH did not declare two of the qualified default models.** Its `opencode-go` route listed only Muse. The shipped route now also declares `glm-5.3` and `kimi-k3`, with only their verified `low` level. The installer's managed-route sync upgrades the earlier shipped route and leaves user-edited routes alone.
2. **Nova's classifier, orchestrator and reviewer bypassed DSH.** They used a hard-coded OpenCode URL in a transport under `tests/lib/`, so no other provider could serve them. They now go through `llm.stream` (`config/nexus/dsh-model-transport.cjs`), with DSH's endpoint and key.
3. **That exposed a crash in Engineering's routing guard.** `Routing-Integrity.cjs` threw on a stream whose session id has no Engineering binding. Controller calls now pass it only when no DSH session has that id.

DSH exposes no tool-calling flag and no JSON-output mode. Tool calling comes from Nova's verification record. Controller replies are now requested as plain text and checked by the existing strict parsers.

**Status shown for each model:** configured (DSH lists it), verified (Nova's record), eligible (verified for that role). A provider DSH cannot connect is listed with a reason. Credentials are never read: DSH lists no model for a provider whose key it cannot resolve.

## 3. Settings page

A `settings.section` page inside DSH's own Settings, using its controls and style.
- **Simple:** worker.
- **Complex:** orchestrator, worker.
- **Parallel:** orchestrator, primary worker, secondary worker. This matches the code: the primary worker runs the heaviest steps and steps others depend on; the secondary runs the other independent steps.
- **Sentry verification:** the connected runtime's agents with readiness, and Select all.
- **Advanced** (collapsed): classifier, reviewer, and effort and output limit per role.

Every option shows its provider. Invalid saved choices are named with the reason. Save, Discard and Reset to defaults are available; changing a dropdown sends nothing.

## 4. Runtime behaviour

- **One configuration:** `<data>/nexus/nova/model-settings.json` holds assignments, Sentry agents and a revision, nothing else. Without it, the defaults are the qualified `nova-models.json` routes.
- **Same resolver:** one routing document per strategy is given to the unchanged `loadModelRoles`. Eligibility rules were not loosened. Effort and output limits are now checked for every role, not only workers.
- **Snapshot:** taken at lifecycle start, before classification, stored in the intake and pinned to each task. Repairs copy it and inherit the existing role pins. Saves affect new tasks only.
- **No substitution:** a task does not start if any saved route is ineligible, missing from DSH or unusable, or a selected agent is not ready. The message names the role. All assignments are checked, so one broken Parallel slot also blocks a Simple task until fixed or reset.

## 5. Sentry agents

| Source | Runnable agents |
| --- | --- |
| Current Sentry (`~/Projects/Sentry`, `main`) | OpenCode, DeepSeek, GLM, ChatGPT, Claude |
| Runtime Nexus runs (`c054f1a`) | OpenCode, DeepSeek, GLM, ChatGPT |

The source defines a sixth ID, `stack_future_main`, and labels it fictional. It is not offered. I added `claude` to Nexus's allowed identities; it appears only when a runtime lists it.

The page shows what the connected runtime's `agent list` reports. In the real run, only OpenCode was ready; the others were "not set up on this host", because the broker configures only the OpenCode Go key.

The feature's pinned agents drive baseline QA, repair verification, retests, evidence-only revalidation and final QA. In real and intercepted mode a guard refuses any start or retest that names a different set. Retests use Sentry's `all` form over the pinned agents; with several agents, a finding clears only when each assigned agent says so (existing Sentry rule). **No new Sentry orchestration was added.**

## 6. Old Registry

The three old web panels (Registry modes, Models & Providers, Connections) are no longer mounted in the Engineering tab. Their code and host routes remain for other consumers. The Engineering profile editor is unchanged. The new code does not import the old Registry. `NEXUS_REGISTRY_BINDING` was not touched.

## 7. Verification

### Intercepted, on the real pinned host

Real DSH catalog, Settings route, native Nova chat, strategy drivers and DSH provider adapters. A test preload answered every provider request and recorded it. Sentry was the project's fake runtime, driven through the real CLI adapter. All 11 checks passed (`tests/live/NexusNovaSettings.Intercept.mjs`).

| Requirement | Observed |
| --- | --- |
| DSH models fill Settings | 11 models; `glm-5.3` from two providers is two routes |
| Refusals | Unverified route, unknown model, unverified effort, empty or unready agent set, stale page |
| Settings change during a running task | Models, repair included, and agents unchanged |
| Engineering profile change | No effect; no request to its provider |
| 1, 3 and 5 agents | Every run and retest named exactly that set |
| Selected agent becomes unready | Start refused; no model or Sentry request |
| Persistence | Survived host restart |
| Mixed Simple | Worker and repair at `api.z.ai` with the Z.ai key; reviewer at `opencode.ai` with the OpenCode key |
| Complex | Orchestrator at `api.z.ai`, worker at `opencode.ai` |
| Parallel | Three roles on their own routes, across both providers |
| Eligibility withdrawn | Roles named, start refused with no model request, reset restores defaults |
| Credentials | No key, endpoint or key name in any of the 28 settings replies checked |

**The mixed-provider phases used a TEST eligibility file** (`tests/fixtures/nova-models.mixed-providers.test.json`) that marks two `zai-direct` models verified. Production does not. `parallel` and `complex` were forced strategies.

The only other outbound attempts were DSH's own DeepSeek model listing; the preload refused them.

On `zai-direct`, DSH sends both `high` and `max` as `thinking: enabled`, because the shipped route declares no `reasoning_effort` support.

### Real, OpenCode Go and Sentry in Lima

One Complex task (forced strategy) after saving two changes through the Settings route: orchestrator `kimi-k3` and reviewer `glm-5.3`. It ran on `88660fd1`; the later fix (`d1767882`) restores the broker's provider check and an effort fallback that this configuration does not reach. The intercepted phases were rerun after the fix.

- 34 model requests from the host, all HTTP 200, all to `opencode.ai`. Two DeepSeek model-list attempts were blocked.
- Orchestrator calls (6) went to `kimi-k3` at `low`; reviews (3) to `glm-5.3` at `low`, limit 8,192; worker turns (22) to Muse at `medium`, limit 32,768; the other 3 were titles.
- All three tasks carry the same settings digest; both repairs inherit the first task's pins. Every call matches a permit.
- Sentry: 7 starts and retests, each naming `opencode`; Sentry records its model as `opencode-go/muse-spark-1.3-contributor`.
- **End state:** two repair cycles, then **waiting for an operator decision** (cycle limit; final QA found one finding in `split`). I made no decision.
- The repairs again changed existing functions (`add`, `split`) that the request said not to modify. This is issue #41.

**Not exercised live:** a second provider, more than one Sentry agent, the classifier, Simple and Parallel strategies, and the Claude agent.

### Regressions

On the final code, with no credential and blocked egress:

- Nexus suites: **74/74 passed** (73 existing and the new `NexusNovaSettings`, 10 groups).
- Real-host suites on a freshly built test root: **17/17 passed**.
- 49 older Engineering and Registry suites that read changed files: the same result for each on the base and on this branch (36 pass, 13 fail on both). 15 PowerShell suites: also unchanged.
- Targeted mutants: **19/19** for the new guards, and **20/20** Node and **7/7** real-host for the earlier independence guards.

The first Nexus lane on `88660fd1` failed six suites. Three needed the worktree's `app` link. Three were mine and are fixed in `d1767882`: I had dropped the broker's OpenCode Go check, changed an effort fallback, and put the QA product's name into the Controller. I updated two source-text assertions in the activation suite for the new guard and the settings line.

## 8. Size

Product code: **+944 / −76** lines in 21 files. 76 of the added lines are the earlier shipped route, recorded so installs upgrade. New modules: `nova-settings.cjs` (287), `dsh-model-transport.cjs` (77), `model-catalog.cjs` (62); the page is about 180 lines. Tests: +815 / −5, including a 320-line test fixture. For scale, the old Registry modules are about 11,300 lines.

## 9. Remaining limitations

1. **Issue #41 stands:** review and repair do not receive the request, repairs can break user constraints, output reservations are lower than the cap, and auxiliary calls are outside budgets. Reviewer and orchestrator effort and limit are now pinned when chosen in Settings; with "Default" they still come from code. I do not claim #41 is resolved.
2. Using another model or provider requires adding verification to `nova-models.json`. There is no in-product verification flow.
3. Controller calls no longer request JSON-output mode. One real run parsed every plan, assessment and review; that is a small sample.
4. A task with a broken assignment in any strategy cannot start (§4).
5. The settings page works only on a host with Nova activated, and Nova is activated only for development.
6. Adding `glm-5.3` and `kimi-k3` to the DSH route also makes them visible in DSH's ordinary model picker.
7. An install whose `opencode-go` route the user edited is not upgraded. The page then says which model DSH does not declare.
8. Sentry's own model calls are recorded by Sentry, not captured on the wire.

## 10. State

- Commits, local only: `88660fd1` (feature), `d1767882` (regression fixes), `27685726` (guard test), plus the commit that adds this report.
- No push, merge, production activation or operator decision.
- My test host and Sentry broker are stopped. The real run's gate stays pending in that throwaway host's data.
- Review hosts on 3091, 3094 and 3098 and the review broker were not touched. The earlier pending gate on 3098 passed its expiry (11:34 UTC) during this work.
- To try it: `scripts/Prepare-NovaDevHost.sh <dir>`, then start with `--nova-real` (needs the Sentry broker) or `--nova-provider` (Simple only, fake Sentry).

## 11. Optional model verification in the development activation

Owner decision: pre-verification is no longer needed to select a model. Commit `4c06c41e`. Evidence: [`evidence/nova-model-registry/optional-verification/`](evidence/nova-model-registry/optional-verification/).

### Policy

Only the development composition sets it (`MODEL_VERIFICATION = 'optional'`). `loadModelRoles`, N02 admission and the settings module **default to the old, required rule**, so production requirements are unchanged. `nova-models.json` is unchanged and its records now only label models.

**No longer required:** a `nova-models.json` entry, `verified` status, a per-model role list, or recorded tool calling. The page marks such a choice **Unverified** and still lets you save it.

**Still enforced:**
- **Provider authorization.** A provider that `nova-models.json` records keeps its role, strategy and pool authorization. **My reading of "provider authorization" for a provider it does not record:** configuring it in DSH with a working key authorizes it. Without that, no newly configured provider could be selected.
- The model must exist in DSH, from a connected provider, at save, at task start and at every N02 admission (the catalog is re-read before each lifecycle step).
- Reasoning levels must be ones DSH declares. Output limits are DSH's and any recorded limit.
- Settings snapshots, role pins, the worker request guard, auxiliary-route guard, N02 permits, budgets and the Sentry agent pins.

**Defaults for an unverified model** are written into the task's snapshot when it starts: `medium` for workers and `low` for other roles where DSH offers them. A role that would ask for more output than DSH declares gets DSH's limit. A worker whose model has levels but no `medium` needs a level chosen; the page fills in the first one other than `off`. Verified routes behave as before.

**No substitution, explicit failure.** A model that cannot do the job fails the task. Two gaps found by the test are fixed:
- A failed worker turn said only "ended without completing its turn". It now names the route and quotes DSH's error, for example `400: acme-no-tools does not support tool calling`.
- An admission refusal of an orchestrator or classifier did not say why. It now does. The case that exposed it: the orchestrator asked for 24,576 output tokens from a model DSH limits to 16,000. The limit is now applied to every role.

### Correction: how a model is configured on a Nexus install

**DSH's Models page cannot add or change providers here.** DSH rejects the write: `llm-pi-ai` is "overridden by a home patch". Providers and models are declared in `data/nexus-settings.yaml`, then the home patch is regenerated (`scripts/Build-NexusHomePatch.cjs`) and the host restarted. API keys can be stored through DSH's credential service. Earlier wording in this report that implied the Models page can configure providers was wrong. I did not change this.

### Verification (intercepted, real pinned host)

All 14 checks passed with the production `nova-models.json`. A new provider, `acme-direct`, that no Nova file names was added to DSH's settings.

| Phase | Observed |
| --- | --- |
| Policy | Every DSH model selectable for every role; unknown model, unsupported level and bad Sentry sets still refused |
| New model | Listed nothing without a key; selectable once DSH stored one, without a further restart. Simple ran worker, repair and review on it with its key; "Default" pinned as `medium` and 16,000. `nova-models.json` and Engineering profiles unchanged |
| Complex | Orchestrator on the new model, worker on `zai-direct`, reviewer on `opencode-go` |
| Parallel | Orchestrator, primary and secondary worker on new models; a model without levels was sent none |
| Runtime failure | Provider refusing tools, and a model that never uses them: task failed with the reason; only the chosen model was asked; no review or Sentry run |
| Model removed | Named on the page; start refused with no model request |

Complex and Parallel were forced strategies. Sentry was the fake runtime. **No real model call was made for this change,** so no unverified model is shown to work for real; the first real use of one is its first test. (§12 reports the first one.)

### Tests

On `4c06c41e`, with no credential and blocked egress:

- Nexus suites: **74/74 passed**. One run was interrupted: the Mac entered maintenance sleep during `NexusNovaSentry.Qualification.Policy`, which then failed; rerun alone while awake, it passed in 1 s.
- Real-host suites on a freshly built root: **17/17 passed**.
- `NexusNovaSettings`: 15 groups, five of them new for this policy, including that the strict default still refuses the same models and routes.
- 49 older Node suites and 15 PowerShell suites: unchanged from the base `1b78e132` (the Node set is 36 pass, 13 fail on both).
- Mutants: **30/30** for the settings and policy guards (including "production becomes optional" in both the resolver and admission), plus **20/20** Node and **7/7** real-host earlier ones.

This change: product code **+187 / −66**, tests +214 / −35.

### Limitations

1. "Unverified" says nothing about whether a model can do the role. A weak model can spend budget before failing.
2. A model that never calls tools fails with "finished without changing the workspace", which does not name tool calling as the cause.
3. An unverified provider has no recorded pricing or usage facts. Admission treats its price as unknown and charges what the provider reports, or the full reservation. A budget with a money limit would refuse it.
4. Nothing records a successful unverified run as verification. No qualification system was built.
5. Issue #41 is not addressed.

## 12. One real run with an unverified worker: GLM-5.3

2026-11-28, one execution, no retry. OpenCode Go only. Host prepared from `61e7009b` in a new `simulated-sentry` development mode: real model calls, Nova chooses the strategy, and Sentry is the fake runtime. Evidence: [`evidence/nova-model-registry/unverified-worker-qualification/`](evidence/nova-model-registry/unverified-worker-qualification/).

The owner approved the §11 reading of provider authorization for development mode.

### Setup

- **Saved through Model Registry:** all four worker slots `opencode-go/glm-5.3` at `low`, labelled Unverified. Orchestrators and classifier GLM-5.3, reviewer `kimi-k3`. Every role limited to 4,096 output tokens. So no strategy could have used Muse.
- **Repository:** `src/greet.js`, `src/index.js`, `test/smoke.test.js` and `package.json`.
- **Task**, typed in native Nova chat: add `shout(name)`, export it, add one assertion, run the test. The prompt also asked to read the three files in one step, edit together, run the test once and answer in one sentence, to keep tokens low.

### Outcome: passed

| Item | Result |
| --- | --- |
| Strategy | **Simple**, chosen automatically by a deterministic rule; no classifier call |
| Tool calls | **7, none failed:** 3 `read`, 3 `edit`, 1 `bash` (`node test/smoke.test.js`, printed `smoke ok`) |
| Files | The three requested edits and nothing else (`workspace.diff`). I reran the test: exit 0; `shout('Ada')` returns `HELLO, ADA!` |
| Controller checks | Candidate integrity, unit, security and independent review passed |
| Sentry (simulated) | Two runs, 0 findings. This says nothing about quality |
| End state | Accepted, no repair, no operator decision |
| Time | **13.2 s** from task start to acceptance |

### Provider and model at the inference boundary

A recorder at the host's network boundary saw **six model requests, all to `opencode.ai`**, all HTTP 200. **Muse appears in none of them, or in the worker's session log.**

| # | Purpose | Model requested and reported | Input (cached) | Output (reasoning) | Total |
| --- | --- | --- | --- | --- | --- |
| 1 | Worker: read | `glm-5.3` | 6,705 (0) | 41 (0) | 6,746 |
| 2 | Session title | `glm-5.3` | 220 (64) | 9 (0) | 229 |
| 3 | Worker: edit | `glm-5.3` | 7,009 (6,656) | 201 (0) | 7,210 |
| 4 | Worker: test | `glm-5.3` | 7,314 (7,104) | 24 (0) | 7,338 |
| 5 | Worker: reply | `glm-5.3` | 7,346 (7,232) | 64 (0) | 7,410 |
| 6 | Review | `kimi-k3` | 456 (0) | 153 (25) | 609 |
| | **Total** | | **29,050 (21,056)** | **492 (25)** | **29,542** |

All six asked for `low` effort and at most 4,096 output tokens. The journal's permits and the session's own record name the same routes. The only other outbound attempt was DSH's DeepSeek model listing at host start; egress blocked it.

**Subscription usage as reported by the provider:** every reply says `billing_source: go` and `cost: 0`. Its `list_cost` fields add up to 0.021182 and its `allowance` fields to 0.019908; the replies state no unit. No rate-limit or quota header came back, so remaining allowance is not observable here.

`nova-models.json` is unchanged (same hash on the host and in the repository), no Engineering profile was created, and nothing marks GLM-5.3 verified.

### The 30,000-token cap was not enforced by Nova

Nova cannot enforce it: the router refuses a lifecycle budget below 240,000 tokens for Simple. Nova gave the task its default 150 requests and 3,000,000 tokens (worker 36 and 550,000; reviewer 1 and 40,000).

I enforced the cap with a client-side stop in the recorder (`budget-tap.cjs`): it refuses to send a request when reported usage plus the estimated input would pass 30,000. It refused nothing. A self-test against a fake provider showed that it does refuse. It cannot cap the output of the last request. **The run finished with 458 tokens to spare**, so one more worker step would have been refused.

### Limitations

1. One tiny task, once. It shows that GLM-5.3 can act as a Simple worker through this path. It is not verification, and the model stays Unverified.
2. The prompt told the worker how to batch its steps. This says nothing about its behaviour or token use on an open-ended task.
3. Only Simple ran. The Complex and Parallel worker slots, GLM-5.3 as orchestrator or classifier, and any repair were not exercised.
4. The reviewer received 1,249 characters: the candidate files, not the request or a diff (issue #41, unchanged). Its pass does not show that the request was met; the diff and my rerun do.
5. Each worker permit records 8,192 output tokens, while the request on the wire was limited to 4,096. Admission uses the composition's per-request default when the request carries no lower value at that point (`nova-simple.cjs`). The reservation errs high; the permit does not show the limit actually sent.
6. The journal calls the Simple executor `emv2-muse`. That is the executor's internal name, not the model.
7. The reported model is what OpenCode Go returns. What runs behind the gateway cannot be checked from here.
8. Sentry was simulated.


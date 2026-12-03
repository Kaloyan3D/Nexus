# Nexus Model Registry: Critical Code Quality and Architecture Audit

Date: 2026-11-26. Baseline: branch `work/nova-native-chat`, commit `e69daedc`, clean tree. All line numbers refer to that commit.

Audit only. No source or configuration change, no runtime activation on any real host, no provider call, no credential read or printed, no ledger or gate action.

**How to read the evidence.** Each claim is tagged with how it was established.

| Tag | Meaning |
|---|---|
| **[host]** | Observed on a throwaway real DSH 0.2.2-rc.1 host. An audit plugin answered every `llm/stream` locally, so no provider was contacted. |
| **[probe]** | Observed by running committed modules or `Route.ps1 -DryRun` offline on a disposable copy. |
| **[test]** | Result of an existing test suite on a clean disposable copy. |
| **[code]** | Read from source. Not executed. |

---

## 1. Executive verdict

**Verdict: C. Significant refactor that keeps the useful parts.**

**The Model Registry does not choose the model for any request in the web application.** This applies to Engineering v1, Engineering v2 and Nova.

- With the default setting (flag off) a saved assignment has no effect on any request.
- With `NEXUS_REGISTRY_BINDING=1` it can only **block** a session. It compares its own answer with the old router's answer. If they match, it returns the old router's decision. If they differ, it stops the turn. It never substitutes its own choice.
- So there is no configuration in which changing an assignment in the registry UI changes which model the web app calls.

This is partly deliberate. The release document describes an "equality-gated binding only" bridge with the flag off ([registry-r7-release-readiness.md](registry-r7-release-readiness.md), section 3). The step that would make the registry authoritative was never built. The UI does not say this: it says saves are for "future activation" and that legacy controls stay authoritative "until R6", a stage that has already shipped.

**Your suspicion about Engineering v1 and v2 is partly right.**

| Question | Answer |
|---|---|
| Do v1 and v2 reach the expected model in a fresh session whose preset matches the profile? | **Yes** [host], with two exceptions below. |
| Is anything seriously broken? | **Yes.** A preset/profile mismatch silently loses the user's message and can leave the session stuck [host]. v1 delegation ignores the selected profile and sends work to DeepSeek [host]. |
| Exceptions to "reaches the expected model" | DeepSeek-only sends a different route and effort from the one its routing ledger records [host]. Profile changes never reach existing sessions, although the UI says they will [host]. |
| Is the new registry the cause? | **No.** These defects are in the older routing path. The registry neither causes nor fixes them. |

Two more facts matter before depending on it:

1. **A new API-key provider cannot be brought into service through the UI.** Verification sends no credential, so a provider that requires one always fails [probe]. Providers added in the UI are also never given to DSH [code].
2. **It is not suitable as a production runtime dependency today.** The main reason is not a security hole. It does not do the job its UI implies, and its tests do not show that it does.

It is not "fake" code. Schema validation, the resolver, the versioned stores, the endpoint policy and the pinned HTTPS transport are real. The **native desktop path** does take its model targets from the registry [code; not executed]. This is why the verdict is C and not D.

---

## 2. Actual runtime architecture

### 2.1 What picks the model in the web app

```
Profile menu ─▶ POST /nexus/engineering-profile-action.json
                     └▶ data/nexus-settings.yaml  "engineering-profile:"   (ONE value for the whole host)

First turn of a session
  AihController ─▶ scripts/Route.ps1 ─▶ scripts/Routing.ps1
                     reads: profile files + config/model-registry.json
                  ─▶ routing record {provider, model, reasoning, engine}
                  ─▶ session binding (kept for the life of the session)
                  ─▶ Controller-RequestBoundary: agent.model.select() + agent/request guard
                  ─▶ DSH llm-pi-ai provider (defined only in nexus-settings.yaml) ─▶ inference

Exceptions that bypass the profile
  aih-deepseek preset ......... DeepSeek-Isolation.cjs forces flash-max-direct
  delegated child agents ...... models hardcoded in config/delegation-block.yml
```

### 2.2 Where the new registry sits

```
Registry UI (controller drawer) ─▶ /nexus/registry/v1/* ─▶ config/registry/service.cjs ─▶ data/registry/*.json
                                                                       │
   at every bind: shadow-binding.cjs compares registry vs legacy ──────┘
        flag OFF  → result is logged ("shadow-parity") and ignored
        flag ON   → mismatch: turn refused │ match: LEGACY decision returned, plus a "pin" record
```

`config/model-registry.json` is **not** the new registry. It is the older catalog that the live router reads. The new registry imports it (`legacy-import.cjs:263`) and layers operator files on top.

### 2.3 UI-to-inference chain, step by step

| Step | State | Evidence |
|---|---|---|
| UI edits an assignment | Implemented | `ui/nexus-controller/lib/client.js:1994` (`RegistryPanel`) |
| Assignment is saved, versioned and validated | Implemented | [host] scenario F: HTTP 200, revision 0 |
| Saved assignment becomes runtime configuration (web) | **Missing** | No writer from `data/registry/` into router inputs or DSH settings |
| Provider resolution from the registry (web) | **Compare only** | `AihController.cjs:975-995` |
| Credential resolution for registry connections | **Missing** | `probes.cjs:435-441` accepts only an injected `testBearer` |
| Registry provider projected into DSH | **Missing** | `Build-NexusHomePatch.cjs:190-204` uses only `llm-pi-ai` from settings |
| Registry changes the next request | **No** | [probe] P2, [host] F: identical selection before and after |
| Registry selects targets (native desktop) | Implemented, not exercised | `native-intent-bridge.cjs`; `linux_app.rs:1542,1705` |

### 2.4 Direct answers to the runtime questions

| Question | Answer |
|---|---|
| What happens when a user changes a model in the registry UI? | A file in `data/registry/` changes. Nothing else. With the flag on, new sessions of that mode are refused if the choice differs from the legacy router. |
| Does the next request change? | No [host][probe]. |
| What happens when a user changes the **Profile** menu? | **New** sessions follow it. Existing sessions keep their original provider and model [host]. |
| Why is activation off by default? | The only switch is the environment variable `NEXUS_REGISTRY_BINDING=1` (`session-binding.cjs:7`). No script, installer or UI sets it [code]. The release document calls live behaviour "UNVERIFIED" and records one flag-on live run that failed with `shadow-compile-failed` because mode files were missing from a preset copy (fixed afterwards, "awaiting user retest"). |
| Can a provider or model be added without code changes? | Through the registry UI: records can be saved, but they never become usable on the web [probe][code]. Through the legacy files: it needs edits to `nexus-settings.yaml` providers, the install-managed `config/model-registry.json` and a profile, then a patch rebuild and restart [code; not tried]. |
| Different providers per role? | v1 legacy profiles: yes for controller-routed roles; **no** for delegated children. v2: one main role. Registry: can be saved per slot, never applied. |
| Are capabilities enforced? | The registry filters eligible routes when configuring. On the web, nothing at request time reads those results. The legacy router checks engine scope and reasoning level. Nova enforces its own separate checks. |
| Silent fallback? | The registry has none. The legacy path does substitute silently: `DeepSeek-Isolation.cjs:83-88` replaces the route, and the locked `aih-deepseek` preset ignores a Muse profile [probe]. |
| Is the UI accurate? | No. See F1, F5 and F6. |

### 2.5 Status of each capability

| Capability | Web | Native desktop |
|---|---|---|
| Schemas, validation, versioned stores | Implemented | Implemented |
| Eligibility and resolver | Implemented, used for UI and comparison | Used [code] |
| Assignment selects the model | **Missing** | Implemented, not exercised |
| Flag-on binding and pinning | **Partial**: veto and pin check only. Module-level [probe]; no host was started with the flag on | n/a |
| Provider onboarding to a usable route | **Missing** (credentials, DSH projection) | Unknown |
| Provider probes | Partial: only providers that need no key can pass | Unknown |
| Codex connection check | Implemented: reads file metadata only, lists a local `/models` | Unknown |
| Claude subscription execution | **Missing**: `runClaudeAgent` (`subscription-connections.cjs:692`) has only test callers, and no host supplies `spawnEvents` | Unknown |
| Engineering v3 / Nova mode | **Planned only** (`runnable:false`, `resolver.cjs:392`) | n/a |

---

## 3. Quantitative inventory

### 3.1 Size

| Area | Files | Physical lines | Code lines (no blank or comment lines) |
|---|---:|---:|---:|
| Backend `config/registry/*.cjs` | 29 | 10,545 | 8,374 |
| of which `native-*` | 10 | 2,524 | 1,869 |
| of which reachable from no production entry point | 5 | 1,427 | 1,064 |
| Mode definitions (JSON) | 5 | 207 | 207 |
| Host route adapter `ui/nexus-controller/lib/registry.cjs` | 1 | 788 | 630 |
| Frontend: registry section of `client.js` (lines 1419-2703; the file has 3,884) | part of 1 | 1,285 | not counted |
| Registry-named test files | 30 | 10,235 | 9,296 |
| **Docs, counted separately** (spec + `registry-r*.md`) | 12 | 4,363 | n/a |

`NEXUS_REGISTRY_ARCHITECTURE.md` still says "DRAFT / Target architecture (not implemented)".

### 3.2 Reachability from production entry points

| Reached by | Modules | Lines |
|---|---:|---:|
| Web and native | 14 | 6,814 |
| Native only | 8 | 1,908 |
| Web only (`shadow-binding`, `session-binding`) | 2 | 397 |
| **None** (`index`, `parity`, `migration`, `native-shadow`, `native-shadow-daemon`) | 5 | 1,427 |

"Reached" means reachable through the require graph. It does not mean the code changes behaviour.

### 3.3 Consumers outside `config/registry/`

- Web runtime: `AihController.cjs:55-57`, `Controller-RequestBoundary.cjs:49-50`, `DeepSeek-Isolation.cjs:7`, `Engineering-Isolation.cjs:32`, `config/nexus/binding-store.cjs:46`.
- Web UI: `ui/nexus-controller/lib/registry.cjs`, the routes in `ui/nexus-controller/lib/index.js` (about lines 760-805), and `client.js`.
- Native: `linux_app.rs:1542,1705`, `native/nexus-runtime/src/lib.rs:274`, `native/nexus-broker/src/config.rs:240`, packaging `verify-package.mjs:135-181`.
- Tooling: `scripts/gen-canonical-vectors.cjs:7`.
- Nova: **none** of the registry's selection code.

### 3.4 Exports

| Exports | Count |
|---|---:|
| Total | 293 |
| Used by a non-test importer | 101 |
| Used by tests only | 67 |
| No reference outside their own file | 125 |
| of those, used inside their own file (exported needlessly) | 111 |
| of those, **not used at all** | **14** |

### 3.5 Complexity

- Longest functions: `createService` about **1,030 lines** (`service.cjs:60` onward), `createRegistryHandlers` 509, `saveModeConfig` 159, `issueExecutionTargetV2` 152, `verifyRoute` 147, `requestPinned` 139.
- 138 backend lines exceed 200 characters. The worst files are `session-binding.cjs` (21), `subscription-connections.cjs` (20), `native-shadow.cjs` (17) and `probes.cjs` (15). These are the files that decide authorization, so they are hard to review.

### 3.6 Method and limits

Counts come from `git ls-files` with throwaway Python scripts. The export and reachability analysis is **regex-based**. Name collisions, dynamic property access and modules loaded by path string can cause errors in either direction. The 14 dead symbols were spot-checked with `git grep -w`. Function lengths use brace matching. The scripts were not committed.

---

## 4. Findings ranked by severity

Severity reflects user and security impact, not code style. "Registry" or "Legacy" shows which system owns the defect.

| ID | Severity | System | Finding |
|---|---|---|---|
| F1 | Critical | Registry | Registry assignments can never select a model in the web app |
| F2 | Critical | Legacy | Preset/profile mismatch silently loses the user's message and sticks the session |
| F3 | High | Legacy | v1 delegation ignores the profile and sends work to DeepSeek |
| F4 | High | Registry | Turning the flag on would block working GLM and OpenCode Muse setups |
| F5 | High | Registry | New API-key providers cannot be verified or used |
| F6 | High | Legacy | Profile changes never reach existing sessions; the UI says they will |
| F7 | Medium | Legacy | DeepSeek-only records one route and sends another |
| F8 | Medium | Both | No single source of truth |
| F9 | Medium | Nova | Nova depends on the host-wide Engineering Muse profile |
| F10 | Medium | Registry | Tests do not show runtime behaviour; 8 of 28 standalone suites fail |
| F11 | Medium | Registry | The caller chooses whether the private-network protection applies |
| F12 | Medium | Registry | A connection can be marked "connected" with no proof |
| F13 | Low | Registry | Dead, unreachable and duplicated code |
| F14 | Low | Registry | Oversized functions and very long lines in authorization code |
| F15 | Low | Registry | The v3 "Nexus Nova" manifest does not describe Nova |

### F1. Critical: the registry cannot select a model in the web app

**Evidence**
- Flag off: `planTransition` returns `proceed-legacy` (`session-binding.cjs:147-161`) and the controller returns the legacy decision at once (`AihController.cjs:967`).
- Flag on: a successful evaluation stores a pin and then runs `return decision`, the **legacy** object (`AihController.cjs:990-995`). A verified pinned transition also returns it (`:1015`). A mismatch throws (`:982-988`).
- `evaluateRegistryBinding` requires `shadowOut.parity === true` (`session-binding.cjs:54`).
- The comparison module's own header says "Callers MUST NOT branch production behavior on parity" (`shadow-binding.cjs:10`). The flag-on path does branch on it.
- [probe] P2: saving a different v1 engineer (`zai-direct/glm-5.3`) and a different v2 route (`meta-model-api`) succeeded. The router chose the same targets before and after.
- [host] F: `PUT /nexus/registry/v1/configuration` returned 200. The next v2 session still used `opencode-go`.
- UI text: "Staged configuration (R3 preview): saves here are versioned preferences for future activation. They never modify the running session — the legacy controls below stay authoritative until R6." (`client.js:2152`).

**Impact.** About 1,300 lines of UI let the operator configure something that has no effect. An operator can reasonably believe a role now uses a different model, provider or data-use tier. It does not.

**Correction.** Do one of two things; do not leave it in between.
- Now: label the panel "Not applied to the web app", or hide it.
- Later: make the resolved assignment the input to `Controller-RequestBoundary` (`agent.model.select` and the request guard) and remove the equality gate.

### F2. Critical: a preset/profile mismatch silently loses the message and sticks the session

**Evidence**
- [probe] P1: the router rightly rejects `muse` on `aih-engineering` (`Routing.ps1:544`) and a dual profile on `aih-muse` (`Routing.ps1:416`).
- [host] E: with either mismatch there was no model request and the turn ended `blocked`. **The user's message was not in the conversation log and nothing was shown.** The controller's explanation was written to `data/routing/pending-notices/<session>.json`.
- Cause [code]: the error is raised at `AihController.cjs:2690`. When a step is not entered, `publishThroughPreStep` only queues the notices (`AihController.cjs:2431-2448`, queue at `:2447`). DSH does not log a claimed message for a rejected step.
- [host] stuck-session run: before the first turn, preset switching works repeatedly. After the blocked message, DSH answers "This session has already started". The second message was blocked too. The **only** recovery was changing the **host-wide** profile to match the session. Messages 3 and 4 then worked. Messages 1 and 2 were permanently lost, and the notices arrived late.

**Impact.** Lost input, no visible reason, and a recovery that changes behaviour for every other new session.

**Limit.** The sessions were created with mismatched presets directly. I did **not** reproduce which ordinary UI timing produces a mismatch. The mode selector normally keeps the two aligned.

**Correction.** (1) A blocked step must keep the user's message and show the reason. The Nova adapter already solves a similar problem by logging the claimed message itself. (2) Prevent the mismatch: when the session's preset fixes the engine, resolve a compatible profile for that engine, or refuse the profile change with a clear message. (3) Allow recovery without a host-wide change.

### F3. High: v1 delegation ignores the selected profile

**Evidence**
- `config/delegation-block.yml:22-42` hardcodes `deepseek_normal` (`flash-high-direct`, `deepseek-v4-flash`, high) and `deepseek_deep` (`flash-max-direct`, `deepseek-v4-flash`, max).
- Unmarked child agents skip controller routing: `if (isWorker && !marked) return null` (`Engineering-Isolation.cjs:205`).
- The `glm-codex` profile declares `deepEngineer` as `glm-5.3-flash` at max (`config/engineering-profiles.json`).
- [host] With `glm-codex`, the parent called `zai-direct/glm-5.3-flash`. Both `deepseek_deep` and `deepseek_normal` were offered. A `deepseek_deep` call produced a child request to **`flash-max-direct/deepseek-v4-flash`, max**. The same happened under `deepseek-codex`. `deepseek_normal` was not called; its target is from the config.

**Impact.** Delegated work goes to a second vendor that the "GLM + Codex" description does not name. That is a data-routing and billing issue as well as a configuration one. The tool names do say "deepseek", so this may be an intentional early design. The profile selection does not reveal it.

**Correction.** Generate delegation targets from the resolved profile, or state on the profile that delegated work goes to DeepSeek and let the operator disable it.

### F4. High: turning the flag on would block working setups

**Evidence** [probe] P3, flag on and nothing saved. The gate falls back to a default preview of the registry.

| Setup (legacy routes each one successfully) | Gate result |
|---|---|
| `deepseek-codex` on `aih-engineering` | bound |
| `muse-spark-1.3-contributor` (Meta) on `aih-muse` | bound |
| `deepseek-codex` on `aih-deepseek` | bound |
| `muse-spark-1.3-contributor-opencode` on `aih-deepseek` (preset lock routes to DeepSeek) | bound |
| **`glm-codex` on `aih-engineering`** | **refused** `registry-binding-mismatch` |
| **`muse-spark-1.3-contributor-opencode` on `aih-muse`** | **refused**: legacy `opencode-go`, registry `meta-model-api` |

**Impact.** Enabling activation breaks two real configurations, including the OpenCode Go setup used for Nova's live runs. It also means a Profile menu change must be repeated by hand in the registry.

**Limit.** Module level only. No host was started with the flag on.

**Correction.** Do not enable the flag. In the target design there is one assignment, so there is nothing to keep equal.

### F5. High: a new API-key provider cannot be verified or used

**Evidence**
- Probes send a credential only if the connection object carries `testBearer` (`probes.cjs:435-441`).
- The service says that value is "for offline calls and credential-gated tests" and the HTTP boundary never forwards secrets (`service.cjs:713-714`).
- The HTTP handlers pass none (`ui/nexus-controller/lib/registry.cjs:604,609,613`) and reject a request body that contains one (`:593`).
- Nothing resolves `credentialRef` into a secret on the web path [code].
- [probe] P4: provider, model, connection and route all saved. `verifyRoute`, called exactly as the UI calls it, returned `probe-auth-failed`. The stand-in provider logged `GET .../v1/models auth=ABSENT`. The route never became eligible.
- Operator providers are never added to DSH (`Build-NexusHomePatch.cjs:190-204`).

**Impact.** The "add provider" workflow cannot finish for ordinary hosted providers. The "verified route" tests pass only because they inject a bearer and a fake network (`tests/RegistryR4Providers.Tests.cjs:166`).

**Correction.** Resolve credential references inside the host through the credential mechanism DSH already uses, send the secret only to the pinned origin of that provider, and generate DSH provider entries from the catalog. Until then, mark probing as unsupported for keyed providers.

### F6. High: profile changes never reach existing sessions

**Evidence**
- [host] C and D: after choosing a profile of the other engine, or a different profile of the same engine, existing sessions kept their original provider and model.
- UI text: "Preferred profile updated. The change applies at the next safe execution boundary." (`client.js:1265`; the chip title at `:3273` says the same).
- The value is stored host-wide (`EngineeringProfile.ps1:43`, `Set-AihEngineeringProfileKey`).

**Impact.** A user who switches away from a provider for cost, privacy or outage reasons keeps using it in the open conversation. Both Muse routes carry the `contributor` data-use tier, so this matters. Keeping a session pinned is a sound design. The wording is what is wrong.

**Correction.** Say "applies to new sessions", and show each session's actual provider and model next to the control.

### F7. Medium: DeepSeek-only records one route and sends another

**Evidence.** [host] In scenario A the routing ledger recorded `flash-high-direct`, high (`engineer_normal`). The request actually sent was `flash-max-direct`, **max**. The cause [code] is `DeepSeek-Isolation.cjs:60`, which returns no controller target for an unmarked binding, after which the listener at `:74-90` forces `flash-max-direct`. The effort stays at high or max if proposed, otherwise it becomes max (`:19-23`). The vendor and model stay the same.

**Impact.** Audit records and cost expectations are wrong.

**Correction.** Make the router return what the preset will really send, or apply the routed target in this plane too.

**A related observation, not a defect.** Muse requests went out at effort `medium` while the router and profile say `xhigh` [host]. This matches an adaptive governor that treats `xhigh` as a ceiling, but the UI and ledger should show the effective value.

### F8. Medium: no single source of truth

| Location | Written by | Read by | Effect and timing |
|---|---|---|---|
| `config/model-registry.json` | repository, installer | `Routing.ps1`, registry import | **Live** at the next route resolution |
| `config/engineering-profiles.json`, Nexus/Muse profile catalog | repository | `Routing.ps1`, `NexusProfiles.ps1`, registry import | **Live**, new sessions |
| `data/custom-engineering-profile.json` | Profile menu "custom" | `Routing.ps1` | **Live**, new sessions |
| `config/routing-policy.json` default profile | repository | `Routing.ps1` | Last fallback |
| `data/nexus-settings.yaml` `engineering-profile` | Profile menu (`EngineeringProfile.ps1:43`) | `Routing.ps1:118-121`, `NexusProfiles.ps1` | **Live**, host-wide, new sessions |
| `data/nexus-settings.yaml` `llm-pi-ai`, `agent-default-model` | installer, operator | `Build-NexusHomePatch.cjs:186-204` | After a patch rebuild and restart |
| Env `DSH_AIH_PROFILE`, `AIH_ACTIVE_PROFILE` | launcher or operator | `Routing.ps1:116-117` | Override the saved setting |
| `config/settings.yaml` default model | repository | template | Ships `flash-max-direct` |
| `config/delegation-block.yml` | repository | patch builder (`:131`) | **Live** for child agents; ignores profiles |
| `DeepSeek-Isolation.cjs:83-88` | code | runtime | **Live** hardcode |
| `ui/nexus-mode-selector/lib/client.js:17` onward, `MODE_SELECTIONS` | code | UI | Hardcoded DeepSeek selection |
| `ContextTokenizerRegistryV2.cjs:37-38`, `ContextRemoteCounterMuseV2.cjs:13`, `ContextCompilerActiveOpencodeHostV2.cjs:404` | code | context compiler | Hardcoded route entries |
| `data/registry/*.json` (mode configurations, custom providers and models, routes, connections, status) | Registry UI | registry service, comparison, flag-on gate, native bridge | **No web effect** (flag off); veto (flag on); native selection |
| `config/nexus/nova-models.json` | repository | `model-roles.cjs` | **Live** Nova admission and role routing |

**Precedence for a v1 or v2 profile** (`Routing.ps1:106-126`; `NexusProfiles.ps1` is similar): explicit profile id, then `DSH_AIH_PROFILE`, then `AIH_ACTIVE_PROFILE`, then the saved setting, then the preset's profile, then the policy default. A preset with `profileOverrideAllowed=false` rejects a conflicting explicit id and ignores the environment and saved setting.

**Can Engineering profile changes affect Nova?** **Yes** [code]. See F9.

**Correction.** One catalog plus one operator overlay. One assignment store. Hardcodes either read from the resolved assignment or are listed as locked exceptions that the UI displays.

### F9. Medium: Nova depends on the Engineering Muse profile

**Evidence** [code]
- All Nova workers are created on `agentPreset: 'aih-muse'` (`nova-foundation.cjs:453`, `nova-complex.cjs:258`, `nova-parallel.cjs:470`).
- Nova admission rejects a request whose provider or model differs from its own binding (`ROUTE_NOT_AUTHORIZED`, `config/nexus/nova-simple.cjs:240`).
- So the worker's model is produced by the Engineering Muse plane, and Nova only accepts or rejects it.
- The Profile chip also appears in Nova conversations: `ComposerPreference` and `NexusModelSeat` decide by preset only (`client.js:3426,3483`), and `client.js` contains no Nova check. This was my integration miss in the native chat milestone.

**Impact.** Choosing a v1 profile would block new Nova workers. [host] demonstrated that block for the `aih-muse` preset, though not with Nova running. Choosing the Meta Muse profile would route workers to `meta-model-api`, which Nova admission refuses. The failure is closed (no wrong model is used), but its cause would be hard to see.

**Correction.** Give Nova workers a Nova-owned target applied through the same `agent.model.select` boundary, independent of the Engineering profile. Hide the chip in Nova sessions. Keep Nova's admission check.

### F10. Medium: the tests do not show runtime behaviour

See section 8.

### F11. Medium: the caller chooses whether private-network protection applies

**Evidence**
- `trustedPrivateNetwork` and `allowPrivateLocal` come from the HTTP request body on provider save (`ui/nexus-controller/lib/registry.cjs:478-482`) and on test, discover and verify (`:598-601`). The shipped UI has no control to set them: its provider draft starts both as `false` (`client.js:2331,2334`) and sends those values (`:2344`). Setting them takes a hand-built request.
- `checkRequestTarget` skips the restricted-address refusal for remote dialects when `trusted` is set (`provider-config.cjs:155` region).
- [probe] On the committed function, no flags: private, loopback, link-local `169.254.169.254` and DNS-to-private targets were all **refused**. With `trustedPrivateNetwork:true` all were **allowed**. This tested the policy function, not an HTTP request.

**Impact.** Anyone who can send an admitted request can make the host probe internal or link-local addresses. The risk is limited: admission and origin checks apply, and probes carry no credential. The comment shows the opt-in is intentional. The weakness is that it is a per-request value rather than a stored host policy.

**Correction.** Move the exception to a host-side allowlist per provider that an operator sets deliberately. Never allow link-local metadata addresses.

### F12. Medium: "connected" can be set without proof

**Evidence.** `setConnectionStatus` accepts `connected` with only `attested: true` (`service.cjs:663-672`). The comment explains that the host has no authenticated credential-write boundary.

**Impact.** The status shown means "someone said so". Because routing ignores it on the web, today's harm is a misleading display. It would become an authorization weakness if the gate or a future selector trusted it.

**Correction.** Distinguish `attested` from `verified` in storage and UI. Only a real check may produce `verified`.

### F13. Low: dead, unreachable and duplicated code

See section 6.

### F14. Low: maintainability

`createService` holds about 1,030 lines of unrelated duties: catalog edits, configuration, probes, subscription checks and projection. Many authorization checks sit on lines over 200 characters (section 3.5). **Impact:** reviewing a change to the gate is error-prone. **Correction:** split the service by duty and apply a formatter, after the dead parts are removed.

### F15. Low: the v3 manifest does not describe Nova

`config/registry/modes/engineering-v3.json` is named "Engineering Mode v3 / Nexus Nova", is planned and not runnable, and has slots `planner`, `engineer`, `reviewer`, `verifier` and `specialist`. Nova's real roles are classifier, orchestrator, primary worker, secondary worker and reviewer (`model-roles.cjs:22`). **Correction:** remove it, or rewrite it only when Nova adopts the registry.

---

## 5. File and line index

| Topic | Location |
|---|---|
| Flag definition, equality gate, transition plan | `config/registry/session-binding.cjs:7`, `:54`, `:147-161` |
| Comparison module: header rule, preset map | `config/registry/shadow-binding.cjs:10`, `:43-45` |
| Transition enforcement and its call sites | `config/AihController.cjs:959-1016`; calls at `:2488`, `:2776`, `:2869`, `:3280`, `:3596`, `:3620` |
| Comparison logged at bind, flag off included | `config/AihController.cjs:2770` |
| Blocked-step notices; mismatch error | `config/AihController.cjs:2431-2448`, `:2690` |
| Request boundary | `config/Controller-RequestBoundary.cjs:160`, `:181`, `:203` |
| Child-agent bypass; DeepSeek forcing | `config/Engineering-Isolation.cjs:205`; `config/DeepSeek-Isolation.cjs:57-90` |
| Hardcoded delegation | `config/delegation-block.yml:22-42` |
| Profile precedence; mismatch rejections | `scripts/Routing.ps1:106-126`, `:416`, `:544` |
| Registry connection status, probe credentials | `config/registry/service.cjs:663-672`, `:713-736` |
| Probe authentication | `config/registry/probes.cjs:427-441` |
| HTTP probe handlers and network flags | `ui/nexus-controller/lib/registry.cjs:478-482`, `:593-614` |
| Route protection | `ui/nexus-controller/lib/index.js:62-80`; `config/nexus/gateway-policy.cjs:60` |
| Secret-shaped evidence rejection | `config/registry/operator-catalog.cjs` (about `:246`) |
| UI claims | `ui/nexus-controller/lib/client.js:1265`, `:2152`, `:3273` |
| Nova worker preset and admission | `config/nexus/nova-foundation.cjs:453`, `nova-complex.cjs:258`, `nova-parallel.cjs:470`, `config/nexus/nova-simple.cjs:240` |
| Nova role eligibility and reviewer policy | `config/nexus/model-roles.cjs:22`, `:74`, `:124` |

---

## 6. Dead code and duplication

### 6.1 Unreachable modules (no production entry point)

| Module | Lines | What still references it | Recommendation |
|---|---:|---|---|
| `migration.cjs` | 610 | only `index.cjs:19` | Remove with its tests, after confirming no manual migration is planned |
| `parity.cjs` | 157 | only `index.cjs:18` | Remove |
| `index.cjs` | 44 | tests only (and a code sample in `registry-r1-core.md`) | A test-only entry point. Remove after pointing tests at real modules |
| `native-shadow.cjs` | 415 | native tests | **Confirm with the native owner**, then remove |
| `native-shadow-daemon.cjs` | 201 | `native-shadow.cjs:36`, native tests | Same |

`runtime-projection.cjs` is reachable, but only the service and `index.cjs` use it, to produce a view for the UI. Nothing applies the projection.

### 6.2 Exports with no use at all (14)

| Module | Symbols |
|---|---|
| `config-store.cjs` | `loadModeEntry` |
| `dsh-adapter.cjs` | `adapterDescriptor` |
| `muse-canonical.cjs` | `resolveModelId` |
| `native-registry-catalog.cjs` | `findSelection` |
| `native-shadow-daemon.cjs` | `redactForLog` |
| `profile-compat.cjs` | `isSupportedProfile` |
| `runtime-projection.cjs` | `isSupportedDialect` |
| `shadow-binding.cjs` | `SHADOW_SCHEMA_VERSION` (unrelated files define the same name) |
| `subscription-connections.cjs` | `SUBSCRIPTION_SCHEMA_VERSION`, `CODEX_BUILTIN_PROVENANCE`, `OPENCODE_PROVIDER_ID`, `specializeBuiltinProvider`, `specializeBuiltinConnection`, `specializeBuiltinRoute` |

Evidence: each name appears only at its definition and export lines in its own module. See the method limits in 3.6. A further 111 exports are only used internally and can simply stop being exported.

### 6.3 Duplication and fake or unfinished functionality

| Item | Concrete impact |
|---|---|
| Two model catalogs (`model-registry.json`, `nova-models.json`) plus registry operator files | A model must be declared and verified more than once, and they can disagree |
| Two assignment systems (profiles; mode configurations) | The cause of F4 |
| Two provider definitions (DSH `llm-pi-ai`; registry providers) | The cause of half of F5 |
| Lock plus atomic-write code implemented twice (`config-store.cjs:84-86,330,412-414`; `operator-catalog.cjs:71-73,338,387-389`) | Two places to fix any persistence or locking bug |
| Two separate "shadow" mechanisms (web `shadow-binding`; `native-shadow*`) | Similar names, different purposes; easy to misread |
| Assignment UI with no web effect | Fake from the user's point of view (F1) |
| `runClaudeAgent` with no production caller | Looks like Claude execution support; it is not wired |
| `catalogFromModelRegistry` (`model-eligibility.cjs:121`) | Only a test calls it (`NexusNovaAdmission.Tests.cjs:113`), so the registry-to-Nova bridge does not exist |

**Fair assessment of the "AI slop" suspicion.** The signs that hold up are: layers built far ahead of any consumer, a large unused export surface, five unreachable modules, a staged rollout that stopped at the comparison step while UI and documents kept growing, and tests that prove modules against their own fakes. What does not hold up: I found validation and fail-closed behaviour that works as written, and the long files are mostly doing something. The core problem is **unfinished integration**, not invented code.

---

## 7. Security findings

No credential value was read or printed during this audit.

| Area | Assessment |
|---|---|
| Secret storage | Registry records hold references (`credential://...`), not keys. Evidence containing secret-shaped text is rejected, by pattern matching only (`operator-catalog.cjs`). Pattern matching will not catch every key format. |
| Secrets from the browser | Handlers reject bodies carrying bearer or key fields (`registry.cjs:593,734`). Good. |
| Cross-provider credential leakage through probes | None observed: web probes send no credential at all. The same fact makes verification impossible (F5). A future credential resolver must bind each secret to one pinned origin. |
| Route authentication | Registry routes require connection admission and, for changes, the controller's route verdict. Changes are refused while a managed task is live or pending (`index.js:62-80`, `gateway-policy.cjs:60`). I found no bypass; I did not attempt to attack it. |
| Endpoint policy and DNS pinning | Restricted targets are refused by default and the transport pins the validated address. The per-request override in the API weakens this (F11). |
| Config tampering | Anyone who can write `data/registry/` can, with the flag on, only cause refusals, because the legacy target is what runs. Tampering with the **legacy** files changes real routing. |
| Unauthorized role changes | Any admitted session of this single-user host can change the **host-wide** Engineering profile, which changes the vendor and data-use tier of every later session. |
| Cross-vendor data routing | v1 delegation sends delegated work to DeepSeek whatever the profile (F3). |
| Verification claims | "Connected" can be attested without proof (F12). |
| Capability enforcement | Configuration-time only on the web (2.4). |
| Budget enforcement | `requestBudgetBytes` is carried through schemas and resolver; the only issuer that passes it to execution is native (`native-issuer.cjs:212`). The web path does not enforce it from the registry. |
| Pinning and mid-execution change | Sessions keep their original target [host]. This is good behaviour that contradicts the UI text (F6). With the flag on, a changed target or revoked connection causes refusal [test][code]. |
| Unverified activation | The only switch is an environment variable. It cannot be set from the browser. |

**Safe as a production dependency?** **No**, in its current role. With the flag off it adds attack surface (27 routes and outbound probes) without selecting anything. With the flag on it can deny service to working configurations. I found **no** path by which the registry leaks a credential or silently redirects traffic.

---

## 8. Test quality

### 8.1 Results

30 registry-related suites were selected and run offline on a clean disposable copy, with no keys and the binding flag unset.

| Result | Count | Suites and reason |
|---|---:|---|
| Passed | 20 | Core, InstalledRuntime, LegacyBaseline, R2Compatibility, R3Hardening, R4ProbeSecurity, R4Providers, R4TransportBinding, R51Auth, R5Connections, R62Shadow, R631Lockdown, R63Binding, R65Matrix, R70Readiness, RequestBudget, NativeRegistryCatalog, NativeTaskBinding, NexusModeContract, NexusEngineContract |
| Failed: **stale expected mode list** (`engineering-v2-jobs` was added) | 4 | RegistryAdaptiveMode, RegistryR3UI (27 of 29), NativeTargetV2, MusePresetRegistryModes |
| Failed: **false positive** | 1 | R511CliContract: a "PowerShell 7 only syntax" regex matches `?token=` inside a comment in `Common.ps1` |
| Failed: **likely stale fixture** | 1 | R632Execution (11 of 12): looks for `data/settings.yaml`, the pre-migration name |
| Failed: **PowerShell runtime crash**, not classifiable | 2 | R74RollbackRecovery, PreferredRouteContract (`System.IO.FileLoadException`), also in a normal environment; a known flake on this machine |
| **Not run**: needs an installed copy as an argument | 2 | R75InstallationAudit, R751DependencyCompatibility |

So 20 of 28 standalone suites passed. 6 of the 8 failures look like test or fixture rot, which suggests these suites are **not run routinely**. The production harness `scripts/Test-Harness.ps1` registers only `RegistryInstalledRuntime` from the `.cjs` registry suites (line 114), plus the older `Intelligence.Registry.Tests.ps1` (line 72).

These results are from macOS. They say nothing about Windows or Linux.

### 8.2 What the tests do not prove

1. **That a saved assignment changes an inference.** No test does. It cannot (F1).
2. **That anything works inside real DSH.** None of the registry suites boots the pinned host or observes `llm/stream`.
3. **That a real provider can be onboarded.** The verified-route path injects `testBearer`, a fake `fetch` and a fake DNS lookup. The UI can supply none of the bearer.
4. **That the UI works in a browser.** UI tests run the client in a VM with stubbed React.
5. **That enabling the flag is safe for shipped profiles.** The default-profile refusals in F4 were not caught.
6. **Anything about v1/v2 user experience:** message preservation, stuck sessions, delegation targets or ledger-versus-request agreement.
7. **That credential handling works end to end.** There is no resolver to test.

Several suites also assert exact lists and counts, such as mode ids and route counts. These break on legitimate additions without protecting behaviour.

**Missing test that matters most:** boot the pinned host, save an assignment through the HTTP route, send a message, and assert the provider, model and effort observed at `llm/stream`. The harness used for this audit shows this can be done offline.

---

## 9. KEEP / SIMPLIFY / REFACTOR / REMOVE / COMPLETE

| Module | Lines | Decision | Note |
|---|---:|---|---|
| `schemas.cjs` | 608 | **KEEP** | Trim unused fields once the target is fixed |
| `resolver.cjs` | 553 | **KEEP** | Becomes the single resolution function |
| `config-store.cjs` | 436 | **KEEP** | Share its lock and write code with the catalog |
| `operator-catalog.cjs` | 552 | **SIMPLIFY** | Use the shared persistence code |
| `provider-config.cjs` | 310 | **KEEP**, fix F11 | |
| `pinned-transport.cjs` | 259 | **KEEP** | |
| `probes.cjs` | 984 | **SIMPLIFY + COMPLETE** | Real credential resolution; reduce check variants |
| `service.cjs` | 1,091 | **REFACTOR** | Split by duty |
| `legacy-import.cjs` | 433 | **SIMPLIFY**, later **REMOVE** | Temporary until one catalog exists |
| `profile-compat.cjs` | 274 | **SIMPLIFY**, later **REMOVE** | Same |
| `dsh-adapter.cjs`, `runtime-projection.cjs` | 278 | **COMPLETE** | Turn a view into the real DSH provider and target output |
| `muse-canonical.cjs` | 209 | **KEEP** for now | Needed while two Muse ids exist |
| `subscription-connections.cjs` | 827 | **SIMPLIFY** | Keep working checks; remove unwired Claude execution and dead exports |
| `session-binding.cjs` | 209 | **REFACTOR** | Keep a small pin and verify step. Drop the parity requirement |
| `shadow-binding.cjs` | 188 | **REMOVE** after the selector replaces it | Also remove the call sites in `AihController` |
| `migration.cjs`, `parity.cjs`, `index.cjs` | 811 | **REMOVE** | Section 6.1 |
| `native-shadow*.cjs` (2 unreachable) | 616 | **REMOVE after confirmation** | |
| Other 8 `native-*.cjs` | 1,908 | **KEEP unchanged** | Out of scope until the native product's status is decided |
| Host adapter `registry.cjs` | 788 | **SIMPLIFY** | Fewer routes |
| Registry UI in `client.js` | 1,285 | **REFACTOR** | Move out of the 3,884-line file; show effective values. Hide until it has an effect |
| `modes/engineering-v3.json` | | **REMOVE** | F15 |

Removing the equality gate with the flag off does not change current behaviour [code]. Still verify that with the real-host test in 8.2.

---

## 10. Nova readiness

**The registry is not ready to serve Nova.** Nova does not use it.

| Requirement | Registry today | Nova today |
|---|---|---|
| Five roles: classifier, orchestrator, primary worker, secondary worker, reviewer | No. v3 slots differ and the mode is not runnable | Yes, in `model-roles.cjs` |
| Dynamic DSH worker model selection | No | **No**: comes from the Engineering Muse plane (F9) |
| No Engineering profile dependency | No | **No** (F9) |
| Several providers | Can be saved, not applied | Declared in `nova-models.json`; workers limited by the plane |
| Capabilities and tool support | Configuration-time filter | Enforced by `routeProblem` (`model-roles.cjs:74`): registered, verified, role-eligible, provider authorization, live list, tool calling for workers |
| Budgets | Carried, enforced only toward native | Nova has its own enforcement |
| Reviewer independence | I found no such rule in the resolver (`profile-compat.cjs` only carries an `independentReview` value) | Reviewer policy exists; independence is reported (`model-roles.cjs:162`), which is not the same as enforced |
| Execution isolation | Not a registry concern | Unchanged by this audit |
| Simple, Complex, Parallel | No | Supported by Nova's compositions; not re-run here |

**Order that preserves Controller authority**
1. **Decouple first, without the registry.** Give each Nova worker an explicit target from Nova's role routing, applied through the supported request boundary. Admission stays as the independent check. This removes the Engineering dependency on its own.
2. **Then share the catalog.** Merge the fields Nova needs (verification evidence, role eligibility, tool support, pricing, provider authorization) into one catalog that `model-roles.cjs` reads.
3. **Then assignment UI** for the five roles, writing a versioned assignment that is pinned when a lifecycle starts. A change affects new lifecycles only.
4. The Controller, router, admission, reviewer policy, budgets and gates stay where they are. The registry supplies data and never grants authority.
5. Keep Sentry's QA agent configuration separate. Nothing found here justifies merging it.

---

## 11. Minimal target architecture

Meets only the eight stated requirements.

```
catalog/builtin.json  +  data/registry/overlay.json
   providers {id, dialect, baseUrl, credentialRef, network policy (host-side)}
   models    {id, capabilities, reasoning levels, limits, data-use tier, verification evidence}
   routes    {provider + model, eligible roles}
                      │
data/registry/assignments.json        {mode, role → route + reasoning, revision}
                      │
resolve(mode, role) → {provider, model, reasoning, revision, resolutionId}   or a visible refusal
                      │
        ┌─────────────┴──────────────┐
 DSH provider projection        pin on the session / task / lifecycle
 (patch build; restart rule)           │
                               agent.model.select()  +  agent/request guard
                                       │
                                   llm/stream  ──▶ effective target recorded and shown in the UI
```

Rules:
1. **One catalog, one assignment store, one resolver.**
2. **What is resolved is what is sent.** The ledger and UI record the target observed at the request.
3. **No silent fallback.** A failure keeps the user's message and shows the reason.
4. **Secrets stay with DSH or the OS.** Nexus stores references and sends each secret only to its pinned origin.
5. **Pinned at start.** Changes apply to new sessions or lifecycles, and the UI says so.
6. **Locked exceptions are visible**, such as DeepSeek-only.
7. **No parity layer.** Move one mode at a time, with the real-host test, then delete that mode's legacy path.

My rough estimate for the web backend is 2,500 to 3,500 lines, compared with about 8,000 lines in the web-reachable backend and host adapter today (7,211 plus 788). This is a design estimate, not a measurement.

---

## 12. Prioritized remediation

| Priority | Work | Fixes | Done when |
|---|---|---|---|
| **P0** | Blocked turns keep the message and show why | F2 | Real-host test: mismatch shows the message and an error |
| **P0** | Prevent mismatches; recover without a host-wide change | F2 | The stuck-session script recovers inside the session |
| **P0** | Delegation follows the profile, or the DeepSeek routing is disclosed and can be disabled | F3 | Observed child target matches what the UI states |
| **P0** | Honest UI: mark or hide the registry panel; correct "next safe boundary"; show each session's real model; hide the chip in Nova | F1, F6, F9 | No UI text promises an effect that does not exist |
| **P0** | Do not set `NEXUS_REGISTRY_BINDING` | F4 | |
| **P1** | DeepSeek-only ledger matches the request | F7 | |
| **P1** | Nova-owned worker targets | F9 | Changing the Engineering profile leaves Nova unaffected, shown on a real host |
| **P1** | Host-side network exceptions; separate "attested" from "verified" | F11, F12 | |
| **P1** | Repair the 6 rotten suites; add the real-host selection test to the harness | F10 | |
| **P2** | Remove unreachable modules, dead exports and the v3 manifest | F13, F15 | |
| **P2** | Credential resolution and DSH provider projection | F5 | A keyed test provider goes from UI to an observed request |
| **P2** | One catalog, one assignment, selection through the boundary; migrate v2, then v1; delete the gate | F1, F4, F8 | The real-host test passes for each mode |
| **P3** | Nova role UI; split the service and client | F14 | |

**Owner decision needed before P2:** is the registry meant to become authoritative for the web app? If not, remove the web gate and panel and keep only what the native product needs.

---

## 13. Effort and trade-offs

Rough engineer-day estimates with **low confidence**. They are judgement, not measured velocity, and they include tests but not review waiting time.

| Package | Days |
|---|---:|
| P0 user-visible fixes | 5-10 |
| P1 | 5-9 (Nova decoupling is 2-4 of these) |
| P2 cleanup | 3-5 |
| P2 credentials and projection | 5-9 |
| P2 single source of truth and migration | 8-14 |
| P3 | 4-8 |
| **Total for C** | **about 30-55** |

P0 and P1 are worth doing under **any** verdict.

| Option | For | Against | Risk |
|---|---|---|---|
| **A** keep | No cost | Leaves a UI with no effect, a harmful flag and rotten tests | High; **not defensible** |
| **B** clean specific modules | Cheap | Removing dead code does not make assignments work | Medium; the main defect stays |
| **C** refactor, keep the useful parts (**recommended**) | Keeps validation, resolver, stores, network policy, transport and the native path | Largest planning burden; the legacy and new paths coexist during migration | Medium |
| **D** replace with something much smaller | Cleanest result for web and Nova; `model-roles.cjs` shows a compact role router is feasible | The native path depends on shared modules, so it must be ported or two registries kept; good security code would be rewritten | Medium to high |

**What would change my answer.** If you decide the native desktop product is frozen or abandoned, D becomes attractive: about 1,900 native-only lines would go, and most of the reason to preserve the current structure goes with them. In that case I would still reuse the network policy and pinned transport.

---

## 14. Unknowns and limits

1. **Native desktop path:** not executed. Whether it works today, and whether it is still a product you ship, is unknown. My notes say the Linux test VMs have been deleted.
2. **Flag on in a real host:** never started. F4 and the flag-on behaviour are from modules, code and existing tests.
3. **How a mismatch arises in ordinary UI use** (F2): not reproduced. I began a browser attempt and stopped when the app reported that you had clicked in that tab.
4. **Real providers, accounts and subscriptions:** none contacted. Whether any live credential works is unknown.
5. **Nova interplay (F9):** from code. The block was shown for the `aih-muse` preset, not with a Nova run.
6. **Delegation:** only `deepseek_deep` was exercised. Other delegation or review tools were not.
7. **Windows and Linux:** not tested. Two suites crashed in PowerShell and two were not run.
8. **Export analysis:** regex-based (3.6).
9. **Security:** a code review with a few offline checks, not a penetration test.
10. **Which existing installations have `data/registry/` content** or set the flag themselves: unknown.

---

## Appendix: reproduction notes

All runtime work used disposable copies under `/tmp/claude-501/audit` and a throwaway host directory, `~/Nexus-Registry-AuditHost` (port 3099, Nova off, dead proxy, placeholder key). The raw logs and probe scripts are **not committed** and temporary-file cleanup may remove them. The essential results are quoted here. A first suite run was discarded because a probe had changed the same copy while the suites were running; the results above are from a fresh copy.

Host observations (requests as seen at `llm/stream`; session-title requests omitted):

```
v2 OpenCode profile, aih-muse         -> opencode-go/muse-spark-1.3-contributor        medium   completed
v2 Meta profile, aih-muse             -> meta-model-api/muse-spark-1.3-contributor     medium   completed
v1 deepseek-codex, aih-engineering    -> flash-high-direct/deepseek-v4-flash           high     completed
v1 glm-codex, aih-engineering         -> zai-direct/glm-5.3-flash                      high     completed
DeepSeek-only, aih-deepseek           -> flash-max-direct/deepseek-v4-flash            max      completed
existing session after profile change -> unchanged provider and model (4 cases)
mismatch (2 cases)                    -> no request, turn "blocked", message not logged
v1 glm-codex, deepseek_deep call      -> child: flash-max-direct/deepseek-v4-flash     max
after Registry UI save, new v2        -> opencode-go (unchanged)
stuck session: switch preset          -> "This session has already started"
```

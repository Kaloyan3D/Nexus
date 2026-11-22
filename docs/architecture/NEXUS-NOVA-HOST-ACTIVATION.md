# Nexus Nova — DSH host activation (development) — ADR, operations, verification

Branch `work/nova-ui-visibility` (successor of `002c78d3`), local only: nothing pushed or merged, **production stays NO-GO**. Nova is **still off in every shipped host**; this milestone adds one explicit, documented, development-only way to switch it on, and verifies it in the running DSH web client.

## 1. Audit of the real host (what was actually there)

| Question | Finding (verified in source and in a running host) |
|---|---|
| Where is the Controller built? | `config/nexus/controller.cjs` `apply(ctx)`: ONE Cordis plugin, ONE `nexusController` service per host (a duplicate row is rejected, tested). Loaded through the published closure `data/.agent-presets/.nexus-host` (`MusePresetDependencyClosure.cjs` host profile), not from `config/` directly. |
| Why was Nova unreachable? | `createControllerCore` only builds the Nova Foundation when `options.nova.enabled === true`, and the host plugin never passed `options.nova`. The only real-host composition (`tests/lib/NovaSimpleDevHost.mjs`) builds its **own, second** Foundation outside the Controller and is driven over stdin, so **no Task API / GUI route ever reached a Foundation on a real DSH host**. The lifecycle seam (`core.attachLifecycle`) therefore had no caller outside tests. |
| Admission | unchanged and reused: ownership lock (`routing/nexus-host.lock`), `connection.admit` on every `/nexus/*` route, route guard, workspace authorizer (DSH workspace registry), Task API capability table. `managed` intake gates (gateway hook allowlist) are a separate path; see §6. |
| Ordering constraints | the Foundation needs ownership held (`setOwnership` → `ensure()`); the Sentry shadow needs `core.nova.parts()` (so it cannot exist before the Foundation); worker sessions need `sessionController`, `sessionPersistence`, `sessions`, `workspaceRegistry`. |
| Closure walker | `MusePresetDependencyClosure.cjs` rejects non-literal `require` in the host closure. The development composition must stay **out** of the closure (it uses the fake Sentry executable from `tests/`), which dictates §2.5. |

## 2. Decision

1. **No new orchestrator, no second lifecycle manager.** The activation builds the *existing* `createLifecycleManager` (nova-lifecycle.cjs) and attaches it with the *existing* `core.attachLifecycle`. The Foundation is the one the Controller creates from `options.nova` (the host plugin now supplies that option **only** when an activation is accepted).
2. **Nova stays off by default.** `controller.cjs` contains no `enabled: true` (guard test). Without `NEXUS_NOVA_DEV_ACTIVATION` nothing is read or loaded and the host log has no trace of it.
3. **Activation = an explicit record** (`config/nexus/nova-activation.cjs`), accepted only when ALL hold; otherwise `inactive` with a named reason, reported by `hello.novaActivation` and the log (no half-applied state):
   - the environment names the file (`NEXUS_NOVA_DEV_ACTIVATION=<absolute path>`); `NODE_ENV=production` refuses unconditionally;
   - regular file, not a symlink, owned by the host user, mode `0600`, ≤ 8 KiB, exactly the documented keys;
   - `environment: "development"` and the literal acknowledgement `DEVELOPMENT-ONLY-NOT-FOR-PRODUCTION`;
   - **bound to this host**: realpath of install root and data root must equal the host's own (a copied file or a leaked variable activates nothing elsewhere);
   - not expired, lifetime ≤ 14 days, not dated in the future;
   - pins the SHA-256 of the development composition; the file's bytes must match.
   *Threat model:* this prevents accidental or inherited enablement (a leaked variable, a copied file, an expired record, a production host). It is not a defence against a local owner who can write the install root and the data root: that user can edit the host itself. Hence the visible notice, the expiry and the log line, rather than a claim of confinement.
4. **Exactly-once attach, after the right preconditions.** The host plugin attaches in `activateNova()` only after: ownership `held` → DSH services (`sessionController`, `sessionPersistence`, `sessions`, `workspaceRegistry`) present → `core.nova.ensure()` ok. It is guarded by a local latch **and** by the core's own refusal of a second attach. Then `recoverAll()` resumes unfinished lifecycles (durable intake + chained log; idempotent start keys, ledger op keys). Until then the lifecycle operations refuse and `hello.nova.lifecycle` is `false`.
5. **The single deliberate dynamic edge.** `loadComposition(activation)` (in `nova-activation.cjs`) loads `config/nexus/dev/nova-dev-composition.cjs` through `module.createRequire`, because the closure walker forbids a literal require and the file must not be in the shipped closure. It is reachable only through an accepted activation (digest-pinned, root-bound); the path is the fixed location under the verified install root, never taken from a request or from the file. A guard test asserts the host plugin has no other dynamic load and that no shipped module names the composition.
6. **What the development composition is** (`config/nexus/dev/nova-dev-composition.cjs`): the real strategy router + Simple strategy + Foundation, real DSH worker sessions (real agent loop, tools, sandbox, persistence) over ports built from the DSH services, the real Sentry verifier/ledger/repair controller and the lifecycle manager. **Scripted:** the worker's model (a listener on `llm/stream` that intercepts **only sessions this composition created**; every other session keeps its real route), the classifier and the independent reviewer (a scripted transport), and the Sentry runtime (the project's deterministic fake `sentry` executable, `allowFakeEvidence`). No credential is read, no provider is called. Scenarios: `clean`, `defect` (detect → repair → retest → final Full QA), `speculative` (probable findings → operator gate). `live` mode is **not** provided and not authorized.
7. **Visibility.** `hello.novaActivation` (plain data, no paths) and a notice on every Nova page: development activation, scripted model, test double, not for production, expiry; or "refused: <reason>. Nothing was enabled." The mode selector entry already reads `hello.nova.enabled && hello.nova.lifecycle`.

## 3. How to activate (development)

```sh
scripts/Prepare-NovaDevHost.sh <dest-dir> [donor-install-root]   # builds an ISOLATED install root + data root from this checkout
<dest-dir>/start.sh                  # Nova OFF (the default)
<dest-dir>/start.sh --nova defect    # writes a fresh 24 h activation for THIS data root and starts with it (clean|defect|speculative)
<dest-dir>/stop.sh                   # stops only the host in its own pid file (no pkill)
```

`Prepare-NovaDevHost.sh` symlinks only the pinned DSH `app` and the `runtime` of a donor install (default `~/Nexus-DSH-0.2.2-Test/root`), copies `config`, `scripts`, `bin`, `ui`, `skills` and `tests/lib/FakeSentryCli.cjs` from the checkout, copies none of the donor's sessions, logs, state or credentials, prepares the four closures, installs the three UI plugins and publishes the planes and home patch (the script's own `Install-NexusPresets.ps1` step boots the composed profile and fails unless the host Controller is ready and every plane attached). The host listens on its own port (default 3091, `NOVA_DEV_PORT`) with a placeholder key and a dead proxy. It refuses a non-empty destination it did not create, a destination inside the donor or the checkout, and a running host. Hand-written activation: `node scripts/Nova-DevActivation.cjs write|check <install-root> <data-root> …`.

## 4. Verification

**Suite `tests/NexusNovaActivation.Tests.cjs` (7 groups, real pinned Cordis, minimal DSH service doubles):** inert by default (even with a valid file lying in the data root); 21 refusal cases (relative path, missing, symlink, wrong owner, mode, unknown/missing key, schema, environment, acknowledgement, mode, scenario, data root, install root, digest, future issue date, lifetime, bad dates, expiry, size, unreadable, production); refused/foreign activation reported by hello and log with its reason and nothing enabled; accepted activation: Foundation present, **lifecycle absent until services exist**, then attached once, a second attach refused, one `nova-lifecycle-attached` per generation; restart: intake survives, `recoverAll` resumes it, **no second task**, a repeated start is the same lifecycle; static guards (no `enabled: true`, composition unreachable from the shipped graph, scripted model limited to its own sessions, no credential read).

**Real DSH web client** (isolated host on port 3091, in the Browser pane; evidence in `evidence/nova-host-activation/`):
1. *Default (Nova off):* the real client's new-session MODE selector listed `Nexus Nova (not enabled on this host)`; choosing it opened `/nexus/nova`, which said "Nexus Nova is not enabled on this host" (no activation line, no submit form).
2. *Activated:* host log `nova-activation active=true → nova-dev-composition-ready → nova-lifecycle-attached recovered=0`; `hello`: `novaActivation{mode scripted, scenario defect, notForProduction}`, `nova{enabled, ready, executor nova-adaptive, lifecycle true}`, ownership held. The selector read `Nexus Nova (automatic strategy)`; selecting it opened the page with the development notice and an enabled form.
3. *Task creation through the page:* a DSH-registered workspace, the form → `novaLifecycleStart`: strategy `simple (automatic)`, a **real DSH worker session** (`nova_…` session record on disk, real `write` tool call/result and `workspace/changes`), N03 checks pass, Sentry baseline `full-fast`, finding (high) triaged actionable, repair iteration, retest `no_longer_reproduces`, final Full QA `full-full`, trees identical, **Controller: Accepted — clean acceptance**; `add.js` on disk repaired.
4. *Defect found by the real run and fixed:* the first run's repair attempts ended `no-change` and the Controller correctly raised the operator gate (`recurring-finding`), because my scripted worker looked for the repair brief only in the first two messages of the model request. The scenario was fixed (`JSON.stringify(messages)`), nothing in the Controller was weakened; the earlier feature stayed at its gate, which became the restart test.
5. *Restart reconciliation on the real host:* host stopped and started again on the same data root: log `nova-lifecycle-attached recovered=1`, task count unchanged (3), the interrupted feature still "Operator decision required" with its 28 records; the page after a new launch token showed both features.
6. *Dashboard navigation:* list → feature → back to the list; the list showed both features with their outcomes.

**Regression:** see §7.

## 5. Corrections to earlier statements

- The lifecycle report (`NEXUS-NOVA-LIFECYCLE-INTEGRATION-REPORT.md`) listed "mode selector entry was not run in a DSH browser" as a limit. It now has been (default and activated), see §4.
- Limit 3 of that report said no tool or file stream exists. That is true of the **Controller's session ports** and false of the platform: the durable DSH session record and the live `session/event` stream carry tool calls, results and file changes. See `NEXUS-NOVA-AGENT-ACTIVITY-AUDIT.md`.

## 6. Limits (not hidden)

1. **Development only, scripted only.** No live provider, no real Sentry runtime, no production enablement path. `live` mode would need its own owner authorization.
2. **Session records of scripted workers name a real route.** The DSH record's `model/selection` and `assistant/message.source` say `opencode-go/muse-spark-…` and tokens 5/5 although the model was scripted. The activation notice is the marker; the Nova UI shows the route Nova selected, not what answered. Do not read scripted usage as evidence of provider behaviour.
3. **Managed-intake gates stay closed on the donor install:** `gateway-hook-unverified:gateway-build-not-allowlisted` (the donor's DSH gateway build digest is not in this checkout's allowlist). This blocks only the legacy managed `submit` path; the Nova operations do not depend on it. Unchanged and out of scope.
4. **The development composition loads Nova modules from the install root's `config/`, the host Controller from the published closure.** Two copies of the same source in one process; they are identical at install time (`Prepare-NovaDevHost.sh` publishes both), but a hand-edited install could diverge.
5. **Only the Simple strategy is composed** (Complex and Parallel are available in the code and the router, not wired in this composition).
6. **Index read cost:** the Nova page's list view replays every journal and ledger on each 5-second poll; fine for tens of executions, not for thousands (first paint of the list was ~1–3 s here). A cached/indexed projection is future work.
7. **Not run:** Windows/PowerShell harness; Tauri desktop (still no client for the JS Controller); live-provider and Lima lanes.
8. The app's first-run "Preview Notice" dialog was dismissed with its Continue button in the scratch instance (informational, local, throwaway data root).

## 7. Regression (real exit codes)

53 suites matching `Nexus(Nova|Controller|Binding|Host|Mode|Workspace|Task|Cli|SessionDurability)*.Tests.cjs` were run one by one with their own exit code (`AIH_HOST_APP=$HOME/Nexus-DSH-0.2.2-Test/root/app`, the untracked local `app` symlink): **52 exit 0, 1 exit 1.** Includes the new `NexusNovaActivation` (7 groups), the extended `NexusNovaUiDashboard` (11), the lifecycle, timeline, Controller Core/Panel (real Cordis), the guard that the Task API does not name the QA product, and the shipped-host guard in `NexusNovaController`.

The one failure is `NexusModeDefaultRoute`: its disposable plane install fails with `Dependency closure copy failed for aih-engineering` (it copies `config`/`scripts`/`ui` into a root without `.git` and without closure manifests). **It fails identically on the baseline commit `002c78d3`** (verified in a throwaway worktree), so it is pre-existing and unrelated; it was not part of the 47-suite set of the previous report, which is why it was not noticed. Not fixed here.

Not run: Windows/PowerShell harness (the new suite is registered in `scripts/Test-Harness.ps1`), live-provider and Lima lanes.

## 8. State left behind

The isolated development host `~/Nexus-Nova-DevHost` (port 3091, activation scenario `defect`, expires 24 h after start) may still be running; stop it with `~/Nexus-Nova-DevHost/stop.sh`. It holds two features (one accepted, one waiting at an operator gate) and its own data root; nothing of the real Nexus on port 3080 was touched.

## 9. Provider mode (added with the durable-activity milestone)

The activation record's `mode` now accepts `provider` besides `scripted`. It exists for owner-authorized paid development runs: the **worker** runs on its real DSH route (the composition does not intercept it) and the **independent reviewer** on the real provider; the strategy classifier stays the scripted double (it always answers Simple: only Simple is wired) and the QA runtime stays the deterministic fake. The page says exactly this.

- Launch: `<dest>/start.sh --nova-provider` reads `OPENCODE_API_KEY` **by name** from `NOVA_DEV_KEY_ENV_FILE` (default `~/Projects/Nexus/.env`), hands it to the host process only, never prints or writes it, and starts without the dead proxy (the scripted launch keeps it). Without the key nothing starts; a composition loaded without the key in the host environment refuses (`no OPENCODE_API_KEY`) before registering anything.
- Everything else about the activation is unchanged: explicit, bound to the install and data roots, expiring, digest-pinned, refused under `NODE_ENV=production`.
- The composition reads exactly one credential name, only in this mode, never logs or concatenates it (static guard in `NexusNovaActivation` group 7); group 8 tests acceptance, production refusal and the no-key refusal.
- Worker sessions get a durable origin record `provider` (usage `measured`); scripted sessions get `scripted-test-double` (usage `synthetic`). See `NEXUS-NOVA-DURABLE-ACTIVITY-REPORT.md` §5.
- New scripted scenario `tools`: a deterministic mix of successful and failed tool calls (missing-file read, refused outside read, non-zero exit, command that outlives its timeout, stale edit, write, read, edit) so the activity view has real DSH records of every shape. The confined shell (macOS Seatbelt) is now enabled in the composition so `bash` is a real, confined tool.
- Hosts: `Prepare-NovaDevHost.sh` also copies `tests/lib/ResponsesTransport.cjs` (the Controller-side Responses transport used for the real reviewer).

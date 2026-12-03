# EMv2 — Adaptive Reasoning Governor × request boundary: effort mismatch fix

**Branch** `work/nova-simple` from `c781ac29`. Local only; not pushed, not merged. Nova stays disabled in the shipped host; no filesystem permission of ordinary Muse/Dual was touched.

**Verdict: GO.** The root cause is fixed with a ~25-line change in the shared request boundary; the `effective-effort-differs-from-armed-effort` protection is kept and still refuses stale or unauthorized changes; a real Muse session and real Nova Simple sessions on the real OpenCode Go route no longer hit the failure (Task A 6/6 completed, was 2/8; ordinary Muse 8/8 completed, was 1/6).

## 1. Exact root cause

`config/Controller-RequestBoundary.cjs` installs an **arm/guard pair**. The *arm* (on `agent/inbox/claimed` and on every `agent/pre-step`) computes the controller target and the adaptive effort (`prepare` → the Governor state), records it with `agent.model.select()` and stores it as one `armed` value per agent. The *guard* (`agent/request`) requires the request to match that `armed` value.

DSH's loop fixes a step's selection **before** `agent/pre-step`: `preStep()` reads `selection = this.model.current()` and only then dispatches `agent/pre-step` (`dsh-agent-loop`, `preStep`, verified in the pinned source). So the arm made in step N's pre-step is recorded for **step N+1**; step N's request still carries the selection fixed from the **previous** arm. The code's own comment says so ("the pre-step arm prepares the FOLLOWING step"), but a single `armed` slot was used for both purposes: at step N's pre-step it was overwritten with the arm for N+1, and step N's guard then compared the request's effort (fixed earlier) with the freshly armed one.

When the Governor state changes between two steps — exactly what `muse_update_reasoning_state` does — the two efforts differ and the guard refuses with `effective-effort-differs-from-armed-effort`; the turn ends in error. When the effort does not change, both values are equal, which is why most sessions worked. The documented design ("a signal affects FUTURE requests only; the next request resolves against the updated state") was therefore not actually achievable on the real loop.

Ruled out: incorrect event ordering by the Governor tool (it executes after the current request, as documented), stale Governor scope, retries/continuation (the failure occurs on a plain next step), a mismatch between provider capability clamping and intent.

## 2. Original reproducible failure

* **Deterministic, double-level** (`tests/ControllerRequestBoundaryEffort.Tests.cjs`, DSH-ordering test double + the real boundary): step 1 at `medium`, Governor sets `high`, step 2 → `blocked (effective-effort-differs-from-armed-effort)`. Fails on the old code with exactly that error.
* **Real plane** (`tests/NexusMuseGovernorEffort.RealHost.Tests.mjs`, real DSH host, real Muse plane with the real Governor/request boundary/tools, scripted model calling the real `muse_update_reasoning_state`): on the old boundary the turn ends `error` after 2 requests with `Nexus Muse execution blocked (effective-effort-differs-from-armed-effort)`; on the fixed boundary it completes (`evidence/governor-fix/realhost-scripted-before-fix.log`, `…-after-fix.log`).
* **Live:** ordinary Muse sessions, real OpenCode Go model, no Nova: blocked 5/6 before the fix (`evidence/s02/live/control-ordinary-muse.json`).

Note for anyone reproducing on a root: the Muse plane files are installed into the root at install time; real-host checks of a boundary change need a freshly built root (the lane builds one every time).

## 3. Minimal source change (`config/Controller-RequestBoundary.cjs`)

* A second per-agent slot `governingByAgent`: the arm that fixed the selection of the step **in flight**. At `agent/pre-step` the standing arm is **promoted** to it *before* arming for the following step (a refused or absent arm is not promoted: the guard then falls back to the arm made in that pre-step, which is exactly the existing behavior for the first step of a brand-new session with a provisional selection).
* The guard validates the request against the governing arm (route, effort, `finalize(…, governing.prepared)`), and validates that `agent.model.current()` equals the **pending** arm (nobody else wrote a selection since the last arm).
* A refused arm for the following step (e.g. a capability refusal from `prepare`) still refuses the request: never a fallback effort.
No change to the Governor, `Muse-Isolation`, the Governor tool, Dual/DeepSeek/Engineering planes (constant efforts ⇒ governing == pending ⇒ identical behavior), or Nova Simple.

## 4. Invariants (all asserted)

1. A dispatched request keeps the effort that fixed its selection and is frozen; nothing armed later rewrites it.
2. A Governor decision takes effect on a **later** request (the one whose selection is fixed after the next arm): in the double efforts `medium, medium, high` for state changes between steps; a series `medium,high,low,high,xhigh,medium,medium` yields the expected delayed efforts; several decisions between two requests collapse to the state at the next arm.
3. Refused as before: a downstream listener rewriting the in-flight effort (`effective-effort-differs-from-armed-effort`), a foreign `model.select` between arm and request (`step-selection-differs-from-controller-target`), a route change mid-turn (stale), a request reaching the guard with no arm (`controller-route-selection-not-armed`), a refused/unsupported effort arm (no fallback effort).
4. Provider/model route is still matched exactly; capability clamping is unchanged (inside `prepare`).
5. Session continuation (a new claim) arms from the current Governor state: the first request of the new turn already carries the effort the Governor left.

## 5. Deterministic regression results

* `ControllerRequestBoundaryEffort` (new, 5 groups): reproduction + invariants above; the reproduction group fails on the old code.
* `NexusMuseGovernorEffort.RealHost` (new, 3 groups, real DSH plane): **ordinary Muse session**: effort changed mid-turn (`medium → medium → medium → xhigh → xhigh → medium`), all 6 requests made, turn completed, no refusal; **Nova-bound session**, same script: 6 requests, 6 settled N02 permits, provider-reported tokens settled exactly; **session continuation**: a second turn completes.
* Existing suites unchanged and passing: `MuseIsolation` (20), `DeepSeekIsolation`, `EngineeringIsolation`, `ControllerRouteSelection` (9), `MuseOpenCodeGo` (16), `ContextCompilerShadowV2`, `NexusControllerBridge`, Governor/Runtime/Signals/Activity suites (via the lane), and all N01–N04 and S02 suites. `ComposedRoutingAuthority`, `ComposedRoutingMatrix`, `ControllerSessionBootstrap`, `ContextCompilerShadowHostV2` cannot run outside an installed root (they fail identically on the old code when run standalone: missing pwsh runtime) and are covered by the production lane.

## 6. Real validation (OpenCode Go subscription, `muse-spark-1.3-contributor`; key from the repository `.env`, never printed; evidence scanned for the key)

**Ordinary Muse, real Governor** (`control-ordinary-muse-after-fix.json`, 8 runs, same task as the earlier control): **8/8 turns completed, 0 blocked by the effort guard, 8/8 independent acceptance passes**, the Governor tool called 3–5 times per run (before the fix: 5/6 blocked).

**Nova Simple, 6 campaigns** with the confined shell (`nova-simple-run-1..6.json`):

| | Task A bug fix | Task B multi-step | Task C bounded failure |
|---|---|---|---|
| Completed (N04) | **6 / 6** (before: 2 / 8) | **6 / 6** (before: 7 / 8) | 0 / 6 (correct) |
| Effort-guard blocks | **0** (before: 6 / 8) | 0 | — |
| Worker requests (median) | 11.5 | 9.5 | 1 |
| Worker shell commands | 2–3 | 1–2 | 0 |
| Provider-reported tokens (median) | ≈ 20.9k | ≈ 9.2k | ≈ 8.0k |
| Wall clock (median) | ≈ 28 s | ≈ 33 s | ≈ 5 s |
| Reviewer / N03 | distinct real reviewer, independent-pass in all completed | same | not reached |

Task C: second request refused by N02 before the provider is contacted; task stays `executing`, nothing verified or completed. **No failed live attempt occurred after the fix;** all earlier failed attempts (the 6/8 guard blocks, the 5/6 control blocks, the one truncated reviewer reply) are kept in the S02 evidence and report. This is integration evidence, not a quality or speed comparison with other harnesses.

## 7. Full production lane

**142/142 rows PASS, 3,627 assertions, 0 failed, 0 skipped** on an idle machine (`evidence/governor-fix/lane.json`); previous lane 140 rows / 3,619 assertions, the difference being exactly the two new rows (`ControllerRequestBoundaryEffort` 5, `MuseGovernorEffortRealHost` 3). All Muse/Dual/Governor/routing rows passed unchanged, including the four suites that cannot run standalone (`ComposedRoutingAuthority` 2, `ComposedRoutingMatrix` 8, `ControllerSessionBootstrap` 32) and the load-sensitive `Intelligence.Concurrency` (15) and `ContextCompactionF2Prod` (69), which did not recur. CI source gate: pass (`ci-source-gate.log`). Nothing in CI or existing tests was weakened. Not run: Windows/Linux real-host and the full GitHub CI matrix.

## 8. Compatibility assessment

Muse: fixed. Nova Simple: benefits automatically (no Nova code changed); N02 per-request permits and exact accounting verified with Governor changes. Dual/DeepSeek/Engineering planes share the boundary but use constant efforts, so governing equals pending and behavior is unchanged (their suites pass). Session continuation: verified. Provider errors/retries: unchanged (the guard runs on every attempt against the same governing arm). Authorized model/route changes: a route change mid-turn is still refused as stale, as before.

## 9. Remaining limitations

* **Delay.** DSH fixes a request's selection before its pre-step, so a Governor decision made by a tool that executes after request N cannot affect request N+1 (already fixed) and takes effect on **request N+2** (observed in the real-host script: signal after request 2 ⇒ effort changes at request 4). This is the existing "adaptive effort takes effect one step later" design; before the fix the turn failed instead. Making it faster would require re-selecting inside the request path, which DSH forbids (`agent/request` may not change the selection).
* The routing state's stored effort leads the in-flight request by one step (`prepare` writes at arm time, as before); readers of that field see the effort armed for the following step.
* Outside the fix's scope and unchanged: the ordinary Muse/Dual read-exposure finding, Linux/Windows shell, held-task resolution, production enablement.

## 10. Verdict

**GO** for the boundary fix: root cause identified and fixed minimally, protection retained, deterministic and real-plane regressions in place, and real inference sessions (ordinary Muse and Nova Simple) no longer interrupted by the mismatch.

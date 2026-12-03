# Nexus for macOS — release candidate 1 (Apple Silicon)

Status: release candidate, 2026-12-02. Branch `work/nexus-production-p5` (local, not pushed). DMG: `Nexus-1.0.0-rc.1-arm64.dmg`, sha256 `5c217a750d8cb367f1dcc69a737c8123ea8800c9c7b27da149d2f7829eaa8d50`.

## What ships

| Component | Where | State |
|---|---|---|
| Standalone runtime | `scripts/Build-NexusRelease.sh` → release root (pinned Node 24.18.1, PowerShell 7.5.3, DSH 0.2.2 app, Nexus) | built offline from an exact revision; no development checkout needed |
| Desktop app | `apps/nexus-host-desktop` (Tauri v2) | installs the bundled root into `/Users/Shared/Nexus-<user>/root` (owner-only), starts the one host, shows the Nexus UI, stops the host on quit; Nexus Nova is on by default (see below), Disable/Enable from the menu |
| DMG | `apps/nexus-host-desktop/package-macos.sh` → `Nexus-1.0.0-rc.1-arm64.dmg` | ad-hoc signed (Developer ID signing and notarization need the owner's certificate) |
| Production activation | `config/nexus/nova-production-activation.cjs` | owner-only record bound to installation, machine and configuration digest; never together with a development activation |
| Public CLI | `nexus nova …` (`nexus.nova-cli/1`), `nexus host start|status|stop` | authenticated Unix-socket IPC; safe-shutdown drain |
| Nova strategies | Simple, Complex, Parallel behind the strategy router | composed from the owner's configuration; model verification required |
| Continuum | approved cache-aligned native compaction (`nova-compaction`: thresholdRatio 0.05, retainRatio 0.01, alignEffort opencode-go) | applied by the release builder |
| Sentry | installed Sentry desktop app 2.0.4 through the digest-pinned packaged CLI (relocatable launcher) | adaptive verification, repair, retest |
| Completion gate and recovery | Controller feature completion gate, NX-01A linked recovery | unchanged |
| Conversation Continuity | Controller-built brief carried to worker, orchestrators, reviewer and repairs | merged into the release candidate |
| Budgets | NX-12 proposal, owner-approved 2026-12-02 | per task: 200 requests, 24M tokens (600k uncached, 22M cached, 1M cache write, 160k output); repair cycle 60 requests / 8M tokens |

## Nexus Nova is the default (owner decision 2026-12-03)

- Installation: after seeding the owner-approved configuration, the installer enables production Nova through the same `enableProduction()` the
  owner's Enable action uses (same record, same checks: valid approved configuration, macOS host binding, no development activation). If the
  configuration is not ready, the installation completes with Nova off. "Disable Nexus Nova…" (or `nexus nova disable`) leaves a marker, so later
  upgrades never turn it back on; enabling again clears it.
- Chat: a new blank conversation is bound to Nexus Nova whenever the host reports production Nova available. The DSH preset default stays an
  Engineering mode (a Nova preset never runs without its Controller binding). Choosing an Engineering mode turns the default off for new
  conversations; choosing Nova turns it back on.

## Why the installation lives in /Users/Shared/Nexus-&lt;user&gt;

Two security rules, both kept: the confined worker and check shell refuses read roots inside the home directory (the runtime is one), and Sentry refuses
project paths under `/private`, `/Library` and other system prefixes. An owner-only (0700) per-user folder under `/Users/Shared` satisfies both.

## Live smoke (real OpenCode Go inference, real Sentry desktop app) — owner-approved 2026-12-02

Fresh installation of the release root (desktop installer path, `/Users/Shared/NexusSmoke-<user>/root`), production activation with the
owner-approved budget, host started through `nexus host start` with only the OpenCode Go key and all other egress blocked. Every task was
submitted and observed through the public CLI (`nexus nova submit / events --follow / result / status`) or the native chat routes.

| Scenario | Path | Result |
|---|---|---|
| Simple bug fix (standalone) | CLI, production | **accepted**: router Simple; candidate integrity + project check (sandboxed) + real independent review (kimi-k3) pass; adaptive Sentry policy: deterministic-only for a small standalone fix |
| Multi-module feature with real Sentry | CLI, production | Sentry full-fast scan reported findings → bounded repair task → N03 + review pass → new Sentry run on the repaired revision **verified**; later the gate stopped at **operator decision** (findings neither retested nor acknowledged) — correct |
| Planning-heavy redesign (feature) | CLI, production | router chose **Complex** (model-assisted); the real reviewer **failed** the first candidate → N03 repair attempt → review pass → Sentry accepted the candidate; two Sentry repair runs ended `failed` inside Sentry ("OpenCode run exited with code 1") → repair unverified → operator gate (handled correctly) |
| Three independent modules | CLI, documented trusted seam (`force-parallel`, desktop mode) | **Parallel** executed: orchestrator plan, 3 parallel workers, 3 node results, integration; the integrated result passes the project's tests. (The seam verifies with its development fixture check, so its verdict is not a product verdict.) The production router chose Simple for this task, as calibrated |
| Conversation Continuity | native chat routes (`/nexus/nova-chat/conversation`, `session/prompt`) | message 2 carried message 1 verbatim with the Controller's outcome; the worker followed the rule set in message 1 (JSDoc on the new function) |
| Provider configuration | Settings route (`/nexus/nova-chat/settings`) | model verification required; every role slot has a verified OpenCode Go assignment; Sentry desktop runtime connected with its agents |
| Safe shutdown | `nexus host stop` | drained, stopped, no live session left |

Not exercised live: a Sentry **retest** with the corrected explicit form (the Sentry agent failures above meant no retest was reached after the fix);
the same option passes the Lima live suites.

## Defects found and fixed during the sprint

Found by integration, packaging and the live smoke; each fixed with a focused test where the code is Nexus's own:

1. D5 token classes starved one-request roles (reviewer, orchestrator, classifier) — classes are now pooled per subtree.
2. A feature whose last task failed without a terminal state reported its submission as running — a chat stayed busy for ever.
3. `setup.sh` installed `config/nexus` from a stale file list (missing Continuum settings, model registry, checks) — now copied as a tree.
4. The release removed the log folders the launcher writes to — kept.
5. `nexus host start` read the login URL before the host printed it — read after readiness.
6. The desktop window lost the SameSite=Strict login cookie across the login redirect — the UI opens as its own top-level window.
7. The host runs the Controller from its prepared closure copy, which carries code only — the production composition reads the installation's model registry.
8. An upgrade kept the previous release's prepared closures in `data/` — release-managed files are refreshed, user state kept.
9. The checks sandbox could not read the installation's check script — added as a read root.
10. The reviewer was sent DSH's default `xhigh` effort, which kimi-k3 refuses — production passes the registry's verified reviewer policy.
11. Sentry retests used the reporter form the pinned-agent guard refuses, and the verifier missed the configured repair limits — fixed (production and development desktop mode).
12. `nexus nova events --follow` did not stop at `task-accepted` — fixed.
13. Installation location: the confined shell refuses read roots in home and Sentry refuses `/private` and `/Library` paths — installs go to an owner-only `/Users/Shared/Nexus-<user>`.

Known, not changed: the ChatGPT subscription OAuth helper is a shared user-level service the launcher reuses; stopping one host does not stop it.

## Final consolidated regression (one run, no mutation campaign)

- Checkout suites: 95/99 at 9c9a7c15. The three install-dependent suites (ControllerPanel, Profiles, Skills.Runtime) pass in the installed lane.
  NexusNovaPhase0 failed on the new not-sent diagnostic; the test was restated (fca67c95) and passes 9/9.
- Installed RealHost lane: 12/12, including NexusNovaJobs.RealHost 7/7.
- Lima: P1 40/40, P2 61/61.
- The release-report document was committed while the checkout stage ran (documentation only).

## Installation verified from the final DMG

Mounted, copied, launched: the bundled root installed into an owner-only `/Users/Shared` folder, the host started, the window showed the
authenticated Nexus UI, the production configuration was seeded with the approved budget (Nova off until the owner enables it), and quitting
stopped the host.

## Not done

- Developer ID signing and notarization (needs the owner's certificate); the DMG is ad-hoc signed.
- A live Sentry retest with the corrected form (see above).
- Windows and Linux (deferred by the owner).

# Nexus for macOS — release candidate 1 (Apple Silicon)

Status: DRAFT, being finalized during the delivery sprint (2026-12-02). Branch `work/nexus-production-p5` (local).

## What ships

| Component | Where | State |
|---|---|---|
| Standalone runtime | `scripts/Build-NexusRelease.sh` → release root (pinned Node 24.18.1, PowerShell 7.5.3, DSH 0.2.2 app, Nexus) | built offline from an exact revision; no development checkout needed |
| Desktop app | `apps/nexus-host-desktop` (Tauri v2) | installs the bundled root into `/Users/Shared/Nexus-<user>/root` (owner-only), starts the one host, shows the Nexus UI, stops the host on quit; owner-confirmed Enable/Disable Nexus Nova |
| DMG | `apps/nexus-host-desktop/package-macos.sh` → `Nexus-1.0.0-rc.1-arm64.dmg` | ad-hoc signed (Developer ID signing and notarization need the owner's certificate) |
| Production activation | `config/nexus/nova-production-activation.cjs` | owner-only record bound to installation, machine and configuration digest; never together with a development activation |
| Public CLI | `nexus nova …` (`nexus.nova-cli/1`), `nexus host start|status|stop` | authenticated Unix-socket IPC; safe-shutdown drain |
| Nova strategies | Simple, Complex, Parallel behind the strategy router | composed from the owner's configuration; model verification required |
| Continuum | approved cache-aligned native compaction (`nova-compaction`: thresholdRatio 0.05, retainRatio 0.01, alignEffort opencode-go) | applied by the release builder |
| Sentry | installed Sentry desktop app 2.0.4 through the digest-pinned packaged CLI (relocatable launcher) | adaptive verification, repair, retest |
| Completion gate and recovery | Controller feature completion gate, NX-01A linked recovery | unchanged |
| Conversation Continuity | Controller-built brief carried to worker, orchestrators, reviewer and repairs | merged into the release candidate |
| Budgets | NX-12 proposal, owner-approved 2026-12-02 | per task: 200 requests, 24M tokens (600k uncached, 22M cached, 1M cache write, 160k output); repair cycle 60 requests / 8M tokens |

## Why the installation lives in /Users/Shared/Nexus-&lt;user&gt;

Two security rules, both kept: the confined worker and check shell refuses read roots inside the home directory (the runtime is one), and Sentry refuses
project paths under `/private`, `/Library` and other system prefixes. An owner-only (0700) per-user folder under `/Users/Shared` satisfies both.

## Live smoke (real OpenCode Go inference, real Sentry desktop app) — owner-approved 2026-12-02

(results recorded at the end of the sprint)

## Defects found and fixed during the sprint

(listed at the end of the sprint)

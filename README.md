# Nexus

**A controller-owned AI engineering harness: Nexus Nova plans, builds, verifies and reviews code changes; Sentry runs QA on the result; the Controller, not the model, decides what is done.**

Nexus runs on the DeepSeek Harness (DSH) runtime and keeps its sessions, tools, permissions, Git integration and web UI. On top of it, Nexus adds a deterministic Controller that owns routing, budgets, verification, review, completion and operator decisions, and a desktop app for macOS.

> **Platforms.** macOS on Apple Silicon is the supported target (desktop app, release candidate 1). A Windows port is in progress, see [docs/windows/WINDOWS-HANDOFF-PROMPT.md](docs/windows/WINDOWS-HANDOFF-PROMPT.md). The older Linux installer ([docs/linux.md](docs/linux.md)) has not been re-tested with Nova.

## How it works

```mermaid
flowchart LR
    U[User: chat or CLI] --> C[Nexus Controller]
    C --> R[Strategy router]
    R --> S1[Simple]
    R --> S2[Complex]
    R --> S3[Parallel]
    S1 & S2 & S3 --> W[Worker in a confined shell]
    W --> V[Deterministic checks]
    V --> RV[Independent reviewer]
    RV -->|defects| RP[Bounded repair]
    RP --> V
    RV -->|pass| Q[Sentry QA]
    Q --> G[Feature completion gate]
    G --> F[Final message: done, skipped, still to do]
```

The model does the engineering work. The Controller keeps the truth in durable, hash-chained records, so a model can never mark its own work complete.

## Nexus Nova

- **Strategies.** *Simple* (one worker), *Complex* (an orchestrator plans steps, a worker builds them) and *Parallel* (independent modules built side by side, then integrated). A router picks one per task.
- **Verification.** Every candidate goes through deterministic checks (integrity, the project's own tests in a sandbox) and an independent reviewer that did not write the change. Defects lead to a bounded number of repair attempts. Repairs that make no progress stop early.
- **Feature plans.** A request is split into plan items. An item is *verified* only when the reviewer cites real code from the candidate and the Controller checks the quote against the files. Code that was already in the repository counts, and the item is marked as already present.
- **Budgets.** Every task has one budget for requests and tokens, shared by its roles (worker, orchestrator, reviewer), with a small reviewer cap. Repairs have their own limit.
- **Honest endings.** When Nova cannot finish something (repair limit, no progress, budget), it does not loop or crash. It ends the feature with a summary that lists what was done, what was skipped and why, and a follow-up request you can copy.
- **Conversation continuity.** Each message in a Nova chat carries a Controller-built brief of the earlier messages and their outcomes.
- **Models.** Role assignments come from the model registry in Settings. Real runs use OpenCode Go models through DSH.

## Sentry QA

Nexus connects to the installed Sentry desktop app through its digest-pinned CLI. An adaptive policy decides when a candidate needs a Sentry scan. Findings are triaged, repaired and retested before the feature can complete. Nexus restarts a stuck Sentry app on its own.

## Install (macOS)

Build a release root and a DMG from a checkout:

```sh
sh scripts/Build-NexusRelease.sh <checkout> <output-dir> HEAD
sh apps/nexus-host-desktop/package-macos.sh <output-dir>/root <dmg-dir>
```

Open the DMG and install Nexus. On first launch the app installs its runtime into an owner-only folder, `/Users/Shared/Nexus-<user>`. The confined shell refuses read roots inside your home folder and Sentry refuses system paths, so the runtime lives there. The app starts the host, shows the Nexus UI and stops the host when you quit. Nexus Nova is on by default; turn it off with **Disable Nexus Nova…** or `nexus nova disable`.

To run from source for development instead, see [docs/macos.md](docs/macos.md).

## CLI

```sh
nexus host start | status | stop          # one host per installation; stop drains running work first
nexus nova submit --workspace <dir> --prompt "<request>"
nexus nova events <feature-id> --follow    # live progress
nexus nova status | result | cancel | resume <feature-id>
nexus nova gate <feature-id>               # see a pending operator decision
nexus nova decide <feature-id> --gate <gate-id> --decision-file <file.json>
nexus nova enable | disable | config check # owner only
```

The CLI talks to the host over an authenticated local socket. Exit codes: 0 ok, 2 usage, 3 host unavailable, 4 refused, 5 failed, 6 incomplete or held, 8 internal.

## Security

- The worker and the check commands run in a confined shell with explicit read roots; the startup sweep only ever signals the task's own processes.
- The browser cannot edit task records; operator decisions are validated server-side against the current gate.
- Missing, stale, corrupt or unauthorized state fails closed instead of looking successful.
- Production activation is an owner-only record bound to the installation, the machine and the configuration.

See [SECURITY.md](SECURITY.md) for credentials and reporting.

## Testing

The Controller and Nova suites are plain Node scripts:

```sh
node tests/NexusNovaFeaturePlan.Tests.cjs
node tests/NexusNovaLifecycle.Tests.cjs
```

Some suites need an installed runtime (`AIH_HOST_APP`, `NEXUS_RUNTIME_ROOT`). Live suites that call real models or Sentry are separate and need explicit approval because they consume quota.

## Documentation

- [docs/README.md](docs/README.md): documentation index
- [docs/release/NEXUS-MACOS-RC1.md](docs/release/NEXUS-MACOS-RC1.md): what the macOS release candidate ships and how it was tested
- [docs/architecture/](docs/architecture/): Nova, Sentry, Continuum and Controller design documents and reports
- [docs/architecture/NEXUS-CLI-CONTRACT.md](docs/architecture/NEXUS-CLI-CONTRACT.md): the CLI contract
- [docs/macos.md](docs/macos.md), [docs/linux.md](docs/linux.md), [docs/windows/](docs/windows/): platform notes
- [docs/quick-start-bg.md](docs/quick-start-bg.md): quick start in Bulgarian

## Design principle

> **The model performs engineering work. The Controller owns engineering truth.**

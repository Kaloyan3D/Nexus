# Sentry 2.0.4: CLI contract audit before widening the version allowlist (R4)

2026-12-01. A **source audit** of upstream Sentry **2.0.1** (`3db5b499`, the base of the audited macOS/Lima build `c054f1a`) against **2.0.4**
(`536591fb`, the installed desktop app's `build-identity.json`), over everything the Nexus adapter and contract depend on. It was read-only
throughout: `git show` / `git diff` / `git archive` on the operator's Sentry checkout, which is unchanged. It was followed by a read-only live
check against the running app.

## Verdict

**Contract-compatible for everything Nexus uses.** `productVersions` is extended to `['2.0.1', '2.0.4']` (sentry-contract.cjs). Every other
rule of the contract and of the evidence validation is unchanged.

## Findings

| Area | 2.0.1 → 2.0.4 | Effect on Nexus |
|---|---|---|
| Broker capabilities (frontend-application.ts) | **Superset.** Every feature Nexus requires is present (projectLifecycle, targetedExecution, retest, runDepth); top-level `asyncRunStart`, `runResultExport`, `ipcProtocolVersion: 1`, and `productVersion` from the broker welcome. Added: models, fullAccess, findingsExport, suggestTargets, toolchainNeeds, customAddons, runNotes; agent stack `claude` | none |
| CLI flags (arguments.ts) | Superset (added `--agent`, `--agent-note`, `--run`, `--findings`, `--env`, `--stdin`, `--value`, `--command`, `--path-entries`, `--no-secrets`); every flag Nexus builds is unchanged | none |
| Exit codes (exit-codes.ts) | **Identical** (0 / 1 / 2 / 3 / 4 / 5 findings / 6 / 7 / 8) | none |
| Import filters (persistence/src/exclusions.ts, project-manager/src/source-selection.ts) | **Byte-identical** | Nexus's independent `contentHash` (sentry-scope.cjs, golden vector) stays valid |
| Hashing primitives (persistence/src/filesystem.ts) | **Unchanged** | none |
| Evidence and lifecycle schemas | **Unchanged**; run.schema only gained fields; cli.schema agent enums widened (`claude`) | none: unknown fields are ignored, every validated field is present |
| Correlation nonce | `run.configuration.instructions = { message, createdAt }` is still recorded (run-engine 481); instructions are refused on a retest | the `correlation-nonce-missing` check stays valid; Nexus never sends one on a retest |
| `--retest-with` | Unchanged (`all`, `reporter`, …) | `retestWho: 'all'` unchanged |
| Project import | The macOS desktop **stages** a host project into its VM ("zero-mount host-to-guest atomic tar project staging", lima-manager.ts) | a host `importRoot` is correct; no shared mount, no second VM |
| Broker allowlist (cli-ipc.ts) | Only additions: toolchain/model commands, **provider key writes (`providers:save/clear/persist/forget-*`) and account login/logout** | Nexus's adapter cannot express them. Note: the broker still has no peer authentication, so any same-user process can now write provider keys through it |
| Packaging | The macOS 2.0.4 app ships the broker server but **no CLI client** | Nexus packages the 2.0.4 CLI from the exact source commit (scripts/Build-SentryCli.mjs), digest-pinned |

## Live check (read-only, autoStart off; `tests/live/NexusSentryDesktop.ReadOnly.mjs`)

| Check | Result |
|---|---|
| Socket discovered with Sentry's rule from the operator's HOME/TMPDIR | yes |
| Ready, version, instance, mode | ready: version 2.0.4, instance `sentry-linux`, lima, runtime 2.0.4 connected |
| `capabilities` through the packaged CLI → `validateCapabilities` (Nexus contract) | **accepted**, product 2.0.4 |
| Projects (read-only list) | 3 |
| Guest probe through the app's own limactl and Lima home | `SENTRY_IMPORT_INCLUDE_ALL` unset |
| Starts | 0 (the running app was neither started nor touched) |

## Not established here (Trinity validation, prepared separately)

- The run-level behaviour of 2.0.4 under Nexus: import and update with revision read-back, a targeted run, a retest, an async start with
  nonce reconciliation, cancellation.
- `hashVersion == 2` on real results.
- Real-agent evidence classes.

These need runs on the operator's desktop (its agents use real providers), which this audit did not start. The third-party modules of the
packaged CLI come from the source checkout's installed lockfile, not a fresh install of 2.0.4's lockfile.

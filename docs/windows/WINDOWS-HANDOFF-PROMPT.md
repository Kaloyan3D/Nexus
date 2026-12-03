# Nexus on Windows: handoff prompt

Paste everything below the line into your coding agent, running in a checkout of `dev`.

---

## Goal

Make Nexus, with Nexus Nova, the Sentry QA connection and the `nexus` CLI, run end to end on Windows 10/11 x64, fast. It does not have to be production-hardened: commands may run **without an OS sandbox** on Windows. All of Nova's recent work was built and tested on macOS only, so expect small Windows issues (paths, quoting, line endings) along the way. Fix them as you meet them.

## Rules

1. **macOS behaviour must not change.** Every Windows path goes behind `process.platform === 'win32'`. The macOS Seatbelt sandbox, the process sweep and every existing check stay exactly as they are.
2. **One switch for the unsandboxed mode.** Add one setting, for example `platform.allowUnconfinedShell: true` in `data/nexus/nova/production-config.json` (or the env var `NEXUS_NOVA_ALLOW_UNCONFINED=1`). It is honoured only on `win32` and is off by default. Without it, Windows behaves as now (Nova stays off).
3. **No "demo" wording anywhere in the app UI.** Where the UI must say something, use neutral wording, for example in Nova settings: "Commands run without an operating-system sandbox on this platform."
4. **Do not weaken or delete tests.** Add Windows branches, and add tests for them where practical.
5. Use **OpenCode Go** as the model provider. Never print API keys.

## Prerequisites on the machine

- Windows 11 x64 with **WSL2 + Ubuntu** (Sentry runs its QA in it).
- **Sentry v2.0.4** for Windows (release ZIP), set up with `.\sentry.ps1 setup`. Provider keys go in Sentry Desktop → Settings → Providers.
- PowerShell 5.1+ (the Nexus installer brings its own Node).
- Work on a spare machine or VM: without the sandbox, a Nova worker can do anything your Windows user can.

## To do, in order

### 1. Fix the Windows installer (blocks everything else)

**Symptom:** after `setup.ps1`, the installed harness fails with `Cannot find module '../config/nexus/continuum-settings.cjs'`.

**Cause:** `scripts/Setup.ps1` copies `config/registry` as a tree but never copies `config/nexus` (nor `config/competition`). Only a fixed file list reaches the install. `setup.sh` already copies both trees (around line 190).

**Fix:** in `scripts/Setup.ps1`, next to the `config/registry` block, copy `config/nexus` and `config/competition` recursively into `$layout.Config` the same way (`Get-ChildItem -Recurse -File` + `Copy-AihSourceFile`).

**Verify:**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1
```
```powershell
aih-doctor -Offline
```
Then `aih -Open`, and a normal (non-Nova) conversation works.

### 2. Let Nova start on Windows (four macOS-only gates)

| File | Today | Change on `win32` with the switch on |
|---|---|---|
| `config/nexus/controller.cjs:61` | `QUALIFIED_PLATFORMS = ['darwin']` | treat `win32` as qualified |
| `config/nexus/nova-shell.cjs:120` | `platform-unsupported` → `available()` is false, so the worker gets no shell and checks cannot run | `available()` true; `confineArgv` returns the command unchanged; skip the macOS-only ownership probe (koffi `sandbox_check`) and the Seatbelt profile; kill a task's processes by its recorded PIDs with `taskkill /T /F /PID <pid>`; make `sweep()` a no-op or kill only PIDs this host recorded |
| `config/nexus/nova-production-activation.cjs:57` | `machineBinding()` returns null off macOS, so production activation fails | read `MachineGuid` with `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid` and hash it exactly like the macOS branch |
| `config/nexus/operator-presence.cjs:44` | no native confirmation dialog, so `nova enable` and gate decisions are refused | show a real Yes/No dialog through PowerShell (`Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(...,'YesNo')`) and return approved only on Yes |

The project's own checks (D7) run through the same shell, so they work once `nova-shell.cjs` does.

**Verify:** `nexus nova config check`, then `nexus nova enable` (the Windows dialog appears), restart Nexus, and a Nova chat task runs the worker and its checks.

### 3. Sentry connection

File: `config/nexus/sentry-desktop-connector.cjs`, plus the launcher path in `config/nexus/nova-production-composition.cjs:155` and `config/nexus/nova-production-activation.cjs:150`.

- **Endpoint:** today a Unix socket in `$TMPDIR` (`sentry-cli-v1-<scope>.sock`, line 44). On Windows, use Sentry's named pipe. Take the exact name from Sentry's own `cliPipePath()` (Sentry repo, `apps/cli/src/desktop-client.ts`); `SENTRY_CLI_PIPE_PATH` overrides it.
- **Auto-start:** today `open -g -b io.sentry.qa.desktop`. On Windows, start the Sentry Desktop executable (or `sentry open`).
- **Auto-restart when stuck:** today `ps` + `osascript`. On Windows, set `autoRestart: false`, or use `tasklist` / `taskkill`.
- **CLI launcher:** Nexus expects `runtime/sentry-cli/2.0.4/sentry`, built on macOS by `scripts/Build-SentryCli.mjs`. On Windows, point `sentry.launcher` in `production-config.json` at the `sentry` CLI that ships with the Sentry ZIP.
  - The CLI is digest-pinned (`config/nexus/sentry-cli-evidence.cjs`, `guardedCli` / `pinnedAgentGuard`): record the Windows CLI's digest as an accepted pin.
- **Runtime probe:** `createLimaRuntimeProbe` (`sentry-integration.cjs`) checks the macOS Lima VM. Skip it on Windows; Sentry uses WSL2 there.

**Verify:** a Nova task reaches the Sentry QA step, a Sentry run appears in Sentry Desktop, and its findings show in the Nova chat.

### 4. `nexus` CLI over a named pipe

Files: `config/nexus/ipc.cjs` (server; path built at line 78, `listen` at line 222) and `scripts/nexus-cli.cjs` (client).

- On Windows, use a named pipe such as `\\.\pipe\nexus-nova-<hash>`, the same hash as the socket name. Node's `net.createServer().listen(pipePath)` and `net.connect(pipePath)` support named pipes natively.
- Skip the Unix-only parts on Windows: socket file permissions, `umask`, the private socket directory and peer-UID checks. Keep the authentication token handshake.

**Verify:** `nexus nova status` and `nexus nova config check` talk to the running Nexus.

### 5. Desktop app (Tauri), optional, after 1–4

File: `apps/nexus-host-desktop/src-tauri/src/main.rs` (264 lines, macOS paths).

- **Install root:** `/Users/Shared/Nexus-<user>/root` → `%LOCALAPPDATA%\Nexus\root`.
- **Node path:** `runtime/node/bin/node` → `runtime\node\node.exe`.
- **First-launch install:** `Install-NexusDesktop.sh` via `/bin/sh` → a PowerShell equivalent (or `setup.ps1`).
- **Dialogs:** `osascript` → Tauri's dialog plugin.
- **Packaging:** `cargo tauri build` on Windows (MSI or NSIS) instead of `package-macos.sh`.

Until this is done, the browser (`aih -Open`) shows the same Nexus UI.

## Done when

A Nova task in the Nexus chat on Windows runs the worker, runs the project's checks, gets an independent review, goes through Sentry QA, and ends with the normal result card. If it can't finish everything, it ends with the "Finished with open issues" card listing what was skipped. `nexus nova status` works from a terminal, and macOS behaves exactly as before.

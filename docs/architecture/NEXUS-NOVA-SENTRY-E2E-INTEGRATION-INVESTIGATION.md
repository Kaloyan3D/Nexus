# Nexus Nova × Sentry: end-to-end integration investigation

2026-12-01. **Investigation only.** No product code was changed. No model call, QA run or campaign was started. The running Sentry
instances were neither restarted nor stopped. Every probe was read-only:
- process and socket listings;
- `limactl list`;
- one CLI-broker handshake per instance, plus `system:info`, `system:active-runs`, `runtime:status`, `projects:list` and `runs:list`,
  all pure reads.

Credentials, tokens and data paths are not reproduced here. Code references are to `work/competition-integration` (0ffa9e99), which is
identical to the latest `work/reviewer-context` in every Sentry file.

## 1. What is actually running

There are **two independent Sentry runtimes** on this Mac. The desktop dashboard shows only the first.

| | A. Sentry desktop app (the operator's) | B. Nexus test broker (left running) |
|---|---|---|
| Process | `/Applications/Sentry.app` (Electron), pid 87911, started 2026-12-01 07:39 | `tests/live/NovaSentryLimaBroker.mjs` under the Nexus Node runtime, pid 23323 (with `caffeinate`), **running since 2026-11-26 13:21** |
| Build | **2.0.4**, `io.sentry.qa.desktop`, source commit `536591fb`, runtime protocol 1 | **2.0.1 + the macOS Lima adaptation** (`c054f1a`, the build Nexus was audited against) |
| Lima | the app's **bundled** `limactl` 2.3.0, home `~/Library/Application Support/Sentry/lima` | Homebrew `limactl` 2.2.1, home `~/.lima` |
| VM | `sentry-linux`: Running, vz, aarch64, 4 CPU, 6 GiB, 32 GiB | `nexus-a1-linux`: Running, vz, aarch64, 4 CPU, 6 GiB, 32 GiB (`arthur-bench-linux` stopped) |
| Runtime process | `limactl shell sentry-linux … node /opt/sentry/runtime/current/apps/runtime/dist/host.js --stdio` (guest Node 22) | `limactl shell nexus-a1-linux node /tmp/nexus-sentry-ui-…/runtime-entry.mjs --stdio` (guest Node 24) |
| App ↔ runtime | **stdio pipe** over `limactl shell` (SSH), owned by the app process | stdio pipe owned by the broker |
| External IPC | **CLI broker Unix socket** `$TMPDIR/sentry-cli-v1-365b00fcbd7c.sock`, NDJSON, same-user permissions, no peer authentication | its own CLI socket under a private `HOME`/`TMPDIR` (`/tmp/nsb-…/tmp/sentry-cli-v1-46484abe5544.sock`) |
| TCP listeners | only Lima's SSH forwards (127.0.0.1:55260/55261) | only Lima's SSH forwards (127.0.0.1:49777/49778) |
| Handshake (`welcome`) | protocol 1, **product 2.0.4** | protocol 1, product 2.0.1 |
| `runtime:status` | macos / lima / instance `sentry-linux` / **connected**, runtime 2.0.4 | macos / lima / connected, runtime 2.0.1 |
| Runs | 0 active; 3 projects; **4 runs** (3 completed, 1 cancelled), latest **2026-11-27 07:57** = the dashboard | 0 active; 2 projects; 6 runs (all completed), latest 2026-11-26 |
| Storage | `~/Library/Application Support/Sentry` (Lima, `wizard-state.json`: instance `sentry-linux`, harnesses opencode/claude/deepseek set up 2026-11-27); `~/Library/Application Support/@qa/desktop` (renderer data, `credentials`, `sentry-prefs`) | guest data root under `/tmp/nexus-sentry-ui-…`; descriptor in an old session scratchpad |

The `sentry-crash` process (pid 46300) is Viber's crash reporter. It has nothing to do with Sentry QA.

**Is Nexus configured to talk to the desktop instance? No.** No Nexus composition names the desktop app, its socket, its VM or its Lima
home (§3).

## 2. How a client reaches Sentry (2.0.4 source)

| Fact | Detail |
|---|---|
| CLI client | `apps/cli` (package `@qa/cli`, binary **`qa`**) speaks NDJSON over the broker socket |
| Socket path | `$TMPDIR/sentry-cli-v1-<first 12 hex of sha1(lowercase($HOME/.local/share/sentry/launcher))>.sock`. It is a function of the client's **`HOME` and `TMPDIR`** |
| Handshake | `hello {protocolVersion 1, client {type: cli, name}}` → `welcome {protocolVersion, product {name, version}}`, then `request {id, command, payload}` frames limited to an allowlist |
| No running app | **`SENTRY_DESKTOP_NOT_RUNNING`**, and no direct-runtime fallback. Sentry's own CLI reference says: "Desktop must be open first" |
| Lima lifecycle | Owned by the desktop app: its bundled `limactl` starts the `sentry-linux` hostagent; the app opens the runtime over `limactl shell` |

Probe: with the operator's login `HOME`/`TMPDIR`, the computed socket is exactly the desktop's (`365b00fcbd7c`). With a Nexus development
host's `HOME`/`TMPDIR` it is `763e87595a50` (L1x host) or `f394bf500034` (Track M host): sockets that do not exist.

## 3. What Nexus does today

**Only one composition wires Sentry:** the development composition `config/nexus/dev/nova-dev-composition.cjs`. Nova is activated only by
a development activation record (`config/nexus/nova-activation.cjs`): it expires after 24 h, carries "not for production", and
`NODE_ENV=production` refuses it.

| Activation mode | Sentry used | Source |
|---|---|---|
| `real` | The real runtime, **only through the test broker** (`tests/live/NovaSentryLimaBroker.mjs`), via its descriptor. The broker composes the desktop services headlessly over an **already running** Lima VM and serves a CLI socket under its own `HOME`/`TMPDIR` | `readBrokerDescriptor` (missing descriptor or dead pid: the host refuses to load) |
| `simulated-sentry`, `intercepted`, `provider`, `scripted` | The deterministic **fake** `tests/lib/FakeSentryCli.cjs`, installed per host under `data/nexus/nova/dev-sentry`. Evidence class `fake-agent`, accepted only because `allowFakeEvidence: true` | lines 389–396 |

The adapter `config/nexus/sentry-cli.cjs` is the only code that starts a Sentry process:
- it runs an absolute, allowlisted executable with basename **`sentry`**, optionally sha256-pinned, with an allowlisted environment;
- every call has a deadline, and it never retries a mutating command.

**The automatic-startup questions:**

| Question | Answer |
|---|---|
| Does Nexus start the Sentry runtime? | **No.** No code opens Sentry.app, starts a Lima VM or launches a runtime (searched: `open -a`, `Sentry.app`, `limactl start/create`, `launchctl`, `io.sentry`). The test broker also needs the VM already running |
| Does it require the desktop app? | The supported CLI path does ("Desktop must be open first"). Nexus's `real` mode instead requires the operator-started **test broker**, not the app |
| Does it connect to an existing runtime? | Only to the broker named in the activation, or to the fake |
| Does it start a separate runtime? | Not by itself. The `real`-mode setup is a separate runtime (the broker, VM `nexus-a1-linux`), started by hand |
| Who owns the Lima lifecycle? | Desktop: the app. Broker: the operator (VM pre-started). Nexus: nobody |
| Is there a readiness handshake? | Per use: the verifier calls `capabilities` (contract version, IPC version, **product version in an allowlist**, features) and probes the guest for `SENTRY_IMPORT_INCLUDE_ALL` via `limactl shell <instance>`. There is no startup readiness wait |
| What happens on failure? | `SENTRY_DESKTOP_NOT_RUNNING` → `SENTRY_UNAVAILABLE`; a version or feature mismatch → refused; a guest probe that cannot read the environment → `RUNTIME_CONFIG_INCOMPATIBLE`. Each **stops the feature** (blocked or held). Nexus never retries a start and never launches anything |

**The intended Trinity experience is not supported today.** No path lets a user submit a Nova task and have Nexus bring Sentry up.

## 4. The pipeline as implemented (all three strategies)

```
Nova worker (Simple | Complex | Parallel: integrated, published candidate)
  → N03 capture → deterministic checks (integrity, unit/smoke, security) + independent reviewer
      PASS → task `reviewing_or_exempt`
      FAIL / INCOMPLETE / UNVERIFIABLE → task `repair_pending`        (nova-foundation.cjs:692, one path for every strategy)
  → [only after PASS] Sentry task QA: shadow.verifyTask → capabilities, guest probe, project add/update, run start, status, result
      → evidence ingested → verification concluded
  → Sentry findings → feature `needs-repair` → repair controller (sentry-repair.cjs) → repair task (a Nova task)
      → N03 again → Sentry retest
  → feature owner → final Sentry QA (verifyFinal, full depth) → feature accepted
```

**Every condition that keeps a candidate from reaching Sentry:**

| # | Condition | Code |
|---|---|---|
| 1 | No candidate: the session failed (`EXECUTION_FAILED`), was interrupted (held), or changed nothing (`NO_WORKSPACE_CHANGE`) | nova-lifecycle.cjs:121–127 |
| 2 | **N03 did not pass.** The task goes to `repair_pending`, and the lifecycle treats that as **terminal**: `stop: failed, TASK_VERIFICATION_FAILED` | nova-lifecycle.cjs:146 |
| 3 | N03 interrupted (`verifying`, held) | nova-lifecycle.cjs:145 |
| 4 | Sentry unreachable, or the version/features are not approved (`SENTRY_UNAVAILABLE`) | sentry-verifier.cjs:185–189 |
| 5 | The guest environment cannot be read, or `SENTRY_IMPORT_INCLUDE_ALL` is set | sentry-verifier.cjs:200 |
| 6 | No broker in `real` mode: the composition refuses to load | nova-dev-composition.cjs:114–126 |
| 7 | Evidence not usable (`EVIDENCE_NOT_USABLE`), or `fake-agent` evidence without `allowFakeEvidence` | nova-lifecycle.cjs:137; sentry-contract.cjs:209 |

The state machine allows `repair_pending → executing` (a new attempt; contracts.cjs:97), but **the lifecycle never takes it**. Repairs come
only from Sentry findings.

## 5. Why Sentry did not execute in the benchmarks

| Run | Activation | Sentry CLI calls | Sentry ledger | Why Sentry did not run |
|---|---|---|---|---|
| L1 run 1 | `simulated-sentry` (fake), by the frozen plan | **0** | `feature_created`, `task_registered` | N03 **deterministic** check failed (my benchmark had no `test/smoke.test.js`) → `repair_pending` → terminal |
| L1x run 1 | `simulated-sentry` (fake), by the frozen plan | **0** | the same | N03 **reviewer** rejected (5 real findings) → `repair_pending` → terminal |
| Track M arm A, turns 1–3 | `simulated-sentry` | **0** | the same, 3 features | turns 1–2: N03 reviewer rejected → terminal; turn 3: reviewer reply held (id mismatch) |
| Track M arm B, turns 2–3 | `simulated-sentry` | **18**, all to the fake | 29 events per feature: fast task QA + full final QA, `fake-agent` evidence, **accepted** | Sentry (the fake) **did** run where N03 passed |
| Track M arm B, turns 1 and 4 | `simulated-sentry` | 0 | 2 events | N03 reviewer rejected → terminal |

**Root cause, precisely:**
1. **No benchmark ever used a real Sentry runtime. That was intentional.** Every frozen plan specified `simulated-sentry` (the fake). The
   desktop app was not in the picture, and the test broker was not configured on those hosts.
2. **Where Sentry (even the fake) did not run, the cause was a Controller lifecycle decision, not connectivity.** An N03 failure is
   terminal: no repair attempt, no Sentry. In L1 the failing part of N03 was a deterministic check; in L1x and Track M, the reviewer.
3. **No runtime connectivity failure occurred in any run.** No host attempted to contact a real Sentry, and no `SENTRY_UNAVAILABLE` was
   recorded.

## 6. Confirmed integration defects

| ID | Defect | Evidence | Effect |
|---|---|---|---|
| **D1** | **No production Sentry integration exists.** Sentry is wired only in the development composition, as the fake or the test broker; nothing connects to the installed desktop app | §3 | The Trinity experience cannot work outside a development activation |
| **D2** | **An N03 failure is terminal.** `repair_pending` ends the lifecycle as `failed`; reviewer findings never become a repair; the designed new attempt is unused. All strategies. The message calls a reviewer rejection a "deterministic verification" failure | nova-lifecycle.cjs:146; nova-foundation.cjs:692; contracts.cjs:97 | Sentry never sees a candidate the reviewer rejects (L1x, Track M), even when the findings are concrete and fixable |
| **D3** | **Version pin.** The contract accepts only product **2.0.1**; the desktop is **2.0.4** | sentry-contract.cjs:21, 68 | Against the desktop, `capabilities` would refuse (`product-version-not-approved`) and the feature would stop |
| **D4** | **No launcher.** The adapter requires an executable named `sentry`. Sentry 2.0.4 installs no CLI launcher: the app bundle has only `dist/main`, `preload` and `renderer`; the CLI package's binary is `qa`, and nothing is on the PATH. The audited `sentry` launcher came from the Lima adaptation build that only the test broker uses | sentry-cli.cjs:34–50; app bundle listing | Nexus has no executable to call for the desktop |
| **D5** | **Discovery depends on `HOME`/`TMPDIR`.** The CLI derives the socket from them; Nexus development hosts run with private `HOME`/`TMPDIR`, and the adapter passes the host's values | probe in §2 | Even with a launcher, a Nexus host computes the wrong socket and gets `SENTRY_DESKTOP_NOT_RUNNING` |
| **D6** | **Guest probe targets the wrong Lima.** `createLimaRuntimeProbe` uses `limactl` from the PATH with the host's `HOME`; the desktop VM is under the app's Lima home and driven by its bundled `limactl` | sentry-integration.cjs:297–313 | The required `SENTRY_IMPORT_INCLUDE_ALL` check would read "unknown" → `RUNTIME_CONFIG_INCOMPATIBLE` |
| **D7** | **No provisioning or readiness wait.** Nothing starts the app or the VM, and nothing waits for readiness; unavailability simply stops the feature | §3 | The user must open Sentry by hand before submitting, against the Trinity intent |

**Operational findings (not code defects):**
- The **test broker (pid 23323) has been running since 26 Nov**. It keeps a second 6 GiB VM (`nexus-a1-linux`) and a second runtime alive.
  It is a leftover of the earlier qualification work, and whether to stop it is the operator's decision.
- The broker socket has no peer authentication (any same-user process can drive it). This was already recorded in the CLI audit.
- The 2.0.4 contract has not been audited. The 2.0.1 audit's corrections cannot be assumed to carry over: asynchronous path failures,
  exit 5 for completed-with-findings, nonce reconciliation, `EXPORT_TOO_LARGE`, `hashVersion == 2`.

## 7. Can Nexus provision Sentry automatically?

**Not today (D1, D4–D7).** The architecture allows it with a small, well-bounded step, because the desktop app already owns everything
hard: the Lima VM, the runtime and the providers. Nexus only needs to bring the app up and wait for it:

1. **Discover.** Compute the socket from the operator's real `HOME`/`TMPDIR` (not the host's private ones). Handshake: `hello` → `welcome`,
   product version in the allowlist.
2. **If not running:** `open -g -b io.sentry.qa.desktop` (LaunchServices, in the background). Then poll the socket with a deadline until
   `welcome` arrives **and** `runtime:status.connected == true`. The app starts its own VM, which took about 25 s here (hostagent 07:39:09,
   runtime 07:39:30).
3. **Otherwise** stop with `SENTRY_UNAVAILABLE` and a message that says what failed (app missing, VM failed, version not approved). Never
   start a second runtime, and never retry a mutating command.

A product version of the headless broker (Nexus owning a VM) would be a larger change and would duplicate what the app does. **Not
recommended.**

## 8. Smallest recommended fixes (proposals; nothing implemented)

| Order | Fix | Size |
|---|---|---|
| 1 | **D2, the lifecycle.** On an N03 failure with concrete findings, use the designed `repair_pending → executing` attempt: one bounded repair carrying the reviewer's or checks' findings, within the existing repair limits. Correct the failure message (reviewer vs deterministic). The independent review and fail-closed rules stay | small, in nova-lifecycle; tests |
| 2 | **Audit Sentry 2.0.4's CLI contract** (as was done for 2.0.1) before widening the version allowlist (D3) | audit, no product change |
| 3 | **A desktop connector** in the composition (D1, D4–D6). Either Sentry ships a `sentry`/`qa` launcher for macOS, or Nexus pins the 2.0.4 CLI entry; allow the basename and pin its digest. The connector passes the operator's real `HOME`/`TMPDIR` explicitly to the CLI child, as the broker descriptor's `cliEnv` already does, and probes the guest with the app's bundled `limactl` and its Lima home. It keeps every adapter guarantee | medium |
| 4 | **Auto-start and readiness (D7)**, as in §7 | small |
| 5 | **Operational.** The operator decides whether to stop the leftover test broker and its VM | none |

## 9. Proposed end-to-end Trinity validation (needs approval; nothing run)

| Stage | What it shows | Inference |
|---|---|---|
| T0 offline | The fake Sentry with the lifecycle fix: an N03 rejection leads to one repair, then Sentry QA, then acceptance; an unavailable Sentry stops with a clear reason | none |
| T1 read-only, live desktop | From a Nexus host's connector: socket discovery with the operator's `HOME`/`TMPDIR`, the handshake, `capabilities` against the audited 2.0.4 allowlist, the guest probe through the app's Lima | none |
| T2 auto-start | With Sentry.app **closed by the operator**: Nexus opens it, waits for `runtime:status.connected`, proceeds; it reports a clear failure when the app is missing | none |
| T3 one tiny Trinity run | One Nova Simple task on a small fixture with a planted defect: worker → reviewer → Sentry task QA (cheapest approved agent, bounded timeout) → finding → repair → retest → final QA → acceptance. Records every CLI call, evidence class (must not be `fake-harness` / `fake-agent`) and `hashVersion == 2` | yes: a small, capped amount, with the owner's approval |
| T4 failure paths | Sentry closed mid-run; VM stopped; version not approved; a `RUN_MAY_HAVE_STARTED` uncertain start (nonce reconciliation) | minimal |

**Gate:** T3 accepts only on Sentry evidence from the real 2.0.4 runtime with real agents. The independent hidden checks stay the
correctness authority, and reviewer acceptance alone is not enough.

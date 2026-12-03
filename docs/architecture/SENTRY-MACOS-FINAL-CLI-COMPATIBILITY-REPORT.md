# Sentry macOS — final CLI compatibility and revision-contract report

Follow-up to `SENTRY-MACOS-CLI-REVISION-CONTRACT-AUDIT.md` (accepted as the source of truth). Scope: preserve the macOS adaptation, close the write-path gap with a disposable CLI → broker → runtime run, verify execution identity, and fix the Nexus ↔ Sentry contract. No Nexus code, no Sentry production data, no installed binary and no operator working tree was changed. No push, merge, release or production enablement. No paid or real-provider run.

**Verdict: GO for beginning Nexus Nova → Sentry *development* integration** (macOS, Lima runtime, deterministic fakes and disposable data only), under the contract in §7. **NO-GO** for any production, real-provider or mandatory-gate use until the items in §6 are closed. Details in §8.

Evidence tags: **SRC** source-traced · **E2E** disposable CLI → broker → Lima-runtime run (this task) · **FAKE** deterministic fake agents inside E2E · **PROD-RO** read-only commands on the operator's real stack (previous task) · **UNIT** upstream suites · **UNVERIFIED**.

---

## 1. Preserved macOS baseline

| Item | Result |
|---|---|
| Isolated copy | `~/Projects/Sentry-macos-dev` — an independent `git clone` of the operator repo (the operator's `.git`, branch, worktree list and working tree were not touched: still `main` @ `3db5b499`, 17 dirty entries, patch fingerprint unchanged) |
| Branch / commit | `dev/macos-lima-adaptation` @ **`c054f1a187a4a9b38be90d893fbf085be86e6467`** (tree `3ffb70ed…`), parent = upstream v2.0.1 `3db5b49985a8218350d227e9dbe87ff232f35a5e`. Origin URL points at upstream; **nothing pushed** |
| Fingerprints re-verified before commit | tracked diff excluding `.superharness/` = `025bedaad0b280be` ✔ · `macos-lima-platform.ts` = `6908510862cebe66` ✔ — both identical to the audit |
| Committed content | exactly the audited patch: 13 modified files + 1 new file (216 insertions, 22 deletions) |
| Deliberately not committed | `.superharness/*` handoff state, `node_modules`, `dist`, `.turbo`, `.DS_Store`, operator data, any credential. Dev clone `git status` is clean |
| Differences from the audited patch | **none** (file-for-file identical, verified by hash). The harness and evidence of this task are *not* in the product branch, to keep it equal to the audited adaptation |
| Operator installation | unchanged. After the E2E run, a read-only snapshot of the operator's real broker (9 projects, per-project revision and run counts, state) has the same digest as before (`661f8b51ace99ab1`) |

## 2. Isolation of the disposable stack

| Requirement | How it was met |
|---|---|
| Separate CLI Unix socket | CLI and broker both derive the path from `HOME`/`TMPDIR`; the disposable pair gives a different socket than the operator's (check `isolation.socket-distinct`). No `SENTRY_CLI_PIPE_PATH` test hook was used by the CLI |
| Separate `HOME`, `TMPDIR` | `mkdtemp /tmp/snd-…/{home,tmp}` for every CLI child |
| Separate data root | runtime in the Lima guest with `--data-root /tmp/sentry-e2e-<id>/data` (guest `/tmp`, not the operator's `demo-data`); hello confirmed `dataRoot == disposable` |
| No operator database access | operator snapshot before/after identical (`isolation.operator-state-unchanged`) |
| No credentials / no paid calls | empty `ProviderCredentialService` (own file, in-memory fake `safeStorage`); runtime entry sets a dead proxy; agents are fakes |
| No direct-transport fallback | `SENTRY_CLI_TRANSPORT` unset and deleted from every child; **negative control**: with no broker on its socket the CLI returned `SENTRY_DESKTOP_NOT_RUNNING` (exit 1) and created **no** local data directory (`3.negative-control-no-broker-no-direct-fallback`); every import/update/run command is seen by the broker log |
| No production launcher/runtime change | the real `sentry cli` launcher is used as is; the runtime entry is a **disposable guest file** (`fake-host.mjs`) selected through `SENTRY_RUNTIME_ENTRY`; installed `host.js` is neither used nor modified |

**What is real vs injected.** Real, unmodified, built from the audited source: the macOS launcher and `apps/cli/dist/index.js`; `SentryCliServer`, `dispatchDesktopCommand`, `DesktopApplicationService`, `ProviderCredentialService`, `createHostPlatform` → `macos-lima-platform` → `StdioRuntimeClient` → `limactl shell`; and the runtime (`SentryRuntimeHost`, `ProjectManager`, `RunCoordinator`, SQLite) in the Lima guest. **Not exercised:** the Electron main process, renderer, window lifecycle, Keychain/`safeStorage` — the broker was composed headlessly, mirroring `bootstrapDesktop`. **Injected (test-only, in the disposable entry, by prototype patch):** the harness registry (deterministic fake agents; scenario `hold` = an agent that never finishes until cancelled), the provider-readiness gate, and a one-shot fault at `ProjectManager.fault('after_database_committed')`. Transport cut for scenario 12 is done in the harness broker by destroying the socket of a client with a declared name after dispatch.

## 3. Execution identity (§3 of the task)

| Item | Value |
|---|---|
| CLI executable | `sentry cli` → `node apps/cli/dist/index.js` (dev entry `runCli`; `--version` → `qa 2.0.1`); launcher sha256 `4ce4a38702ca38c6` (equal in the dev branch); `index.js` sha256 `7e1e873b1226436a` — **identical** for the operator's installed build and a fresh rebuild; host Node v26.13.0 |
| CLI contract / IPC / product | `cliContractVersion 1`, `ipcProtocolVersion 1`, `productVersion 2.0.1` (from the broker welcome frame) |
| Transport used | broker (Unix socket, NDJSON); proven by broker log, welcome-sourced `productVersion` and the negative control (§2). Development `direct` transport was never reachable in the tested environment |
| Desktop source identity | dev branch `c054f1a`; operator's running Desktop is Electron 36.2.1 run from the operator's tree, not started or touched by this task |
| Desktop build ↔ source | a fresh `tsc -b` of the audited source in a scratch copy: `apps/desktop/dist/main` **112/112 files identical** to the operator's host build; `apps/runtime/dist` **36/36 identical**; `apps/cli/dist`: all `.js` identical (2 `.d.ts` differ) |
| Host build staleness | `packages/harness-opencode/dist/{adapter,environment}.js` on the **host** are stale (built 2026-11-09; they lack the `small_model` part of the patch). Not executed on the host (the harness runs in the guest). In `packages/`, 31 files differ in total: the harness-opencode `.js`/`.d.ts`/maps (the patch) and declaration files elsewhere (the two I diffed differ only in property order). Not rebuilt or replaced |
| Lima runtime executable | guest `node v24.18.1` at `/usr/bin/node` (sha256 `a990a8ae388fc285`), kernel Linux 6.8.0-149 aarch64, `limactl 2.2.1`, VM `nexus-a1-linux` (vz) |
| Lima runtime source/build | guest `demo-source` has no `.git`; its 545 `.ts/.tsx/package.json` files under `apps/`+`packages/` are **identical to the dev commit**; its **146 compiled `.js` files are byte-identical to the fresh rebuild** (`runtime.js` `57c35be3598e3895`, `host.js` `120a98c584df140d`) — the guest build corresponds to the audited source |
| Runtime data root | disposable guest `/tmp/sentry-e2e-<id>/data` (removed afterwards; host fixtures and `/tmp/snd-*` also removed) |
| Environment | no `SENTRY_*` variables exist on the host or in the guest login environment; **`limactl shell` does not forward host environment variables** (verified), so the runtime's environment is the guest's, never the Electron host's |

## 4. Disposable end-to-end results (57 checks, 57 pass; `evidence/sentry-macos-readiness/e2e-results.json`)

Every command below went through the real launcher, the broker and the Lima runtime.

| # | Requirement | Result |
|---|---|---|
| 1 | `capabilities --json` | `cliContractVersion 1`, `ipc 1`, `2.0.1`, features `targetedExecution`, `retest`, `asyncRunStart`, `runDepth` |
| 2 | Import A1 → R1 | revision `rev_…`, broker command `projects:add`; 1 revision, current = R1 |
| 3 | Update A2 → R2 | new revision, different hash |
| 4 | R1 retained, R2 current | 2 revisions; R1 hash unchanged; guest bytes: R1 `a-v1` with `b` present, R2 `a-v2` with `b` absent |
| 5 | Targeted on R2 with changed-file paths | `--paths src/a.txt,src/c.txt --revision R2` completed; canonical result `targetSpecs[0].snapshotId == projectSnapshot.id`, `includePaths` equal to the request, snapshot belongs to R2 |
| 6 | Full QA on R1 and R2 independently | both completed; **no revision created**; current still R2 |
| 7 | Canonical `run result` | `projectRevision.id == projectSnapshot.projectRevisionId == requested revision` for targeted(R2), full(R1), full(R2); `projectRevision.contentHash` equals the value from `project revisions`; R1 and R2 snapshots differ; `run status` carries **no** revision or snapshot field |
| 8 | Update during active run | `project update` → `ACTIVE_RUN_EXISTS`, exit 4, `retryable:true`; a second run → `ACTIVE_RUN_EXISTS`; no revision created |
| 9 | Cancel and lock release | `run cancel` returns `cancellation_requested` (not final); status polls to `cancelled`; afterwards `project update` succeeds |
| 10 | Identical update | new revision id, **same contentHash**, count +1 |
| 11 | Invalid / deleted / stale targets | see §5-A: rejected only *asynchronously* for path errors; unknown/malformed revision, scope/mode mismatch and all retest combinations rejected synchronously (exit 2) |
| 12 | Async start identity, reconciliation | normal start returns `runId` + `agents_running` immediately. With the connection cut after the runtime accepted the run: CLI exit 1 `INTERNAL_ERROR`, **no `runId`**, broker had seen the start; listing runs found exactly one new run, matched by a nonce placed in `--instructions` (visible in `run show`); a blind retry was stopped by `ACTIVE_RUN_EXISTS`. Cancelled afterwards |
| 13 | Interrupted update after durable commit | CLI exit 1 `INTERNAL_ERROR` although the revision **was committed**; before/after set difference of `project revisions` = exactly 1 new revision, now current; project usable afterwards; fault was one-shot |
| 14 | Cross-project association | foreign revision (P1's R1 on P2) rejected (exit 2); P2 has 1 revision and 1 run; run ids of the two projects are disjoint; `run list` scoped; a retest of a P1 finding in P2 rejected |
| R | Retest | `--depth`, `--revision`, `--paths`, `--instructions` with `--retest` rejected by the CLI with **0 broker requests**; a valid retest ran on the current revision and its result revision equals the current one |

## 5. New findings and corrections to the audit

**A. A bad targeted path is *not* reported by `run start` (new, important).** The run row is persisted before the frozen-manifest path check. Without `--wait`, `run start` for `src/b.txt` (deleted) returned **exit 0, `agents_running`, a `runId`**, and the run then ended `failed` asynchronously. With `--wait` it returns an envelope with `ok:true` but `data.status:"failed"` and **exit 6**. The failed run has **no reason anywhere through the CLI**: `summary:null`, 0 agent runs, 0 activities, 0 events, no target spec, and the canonical result contains none of `INVALID_TARGET`/`not found`. The same applies to `../x`, `/etc/passwd`, `src/../../x` and an excluded directory (`node_modules`). Consequences: (1) Nexus must validate paths itself before starting; (2) `ok:true` is not success, only `data.status` plus exit code are; (3) a `failed` run with zero agent runs is a *pre-execution* failure, not a verification result; (4) each such attempt leaves a failed run row (6 after this test). Unknown or malformed revision ids *are* rejected synchronously (exit 2) because revision selection precedes row creation.

**B. Exit codes carry state.** A completed run with findings exits **5**; failed 6; partial 7; cancelled 8. Exit 5 is not an error, and `ok:true` does not imply a pass.

**C. Uncertain outcomes surface as `INTERNAL_ERROR` (exit 1) without a run id.** A cut broker connection and a post-commit update failure are both reported this way; the audit's `RUN_MAY_HAVE_STARTED` only appears for a runtime-side timeout. A client cannot tell "did not start" from "started" without reconciling.

**D. Fake injection is indistinguishable by `exportKind`.** Runs executed by the injected fakes report `executionKind: production` and `exportKind: sentry.agent-run`; the only marker is `agentRuns[].runtimeIdentity.adapterId = fake-harness`. `exportKind` therefore proves nothing about real provider execution. Nexus must record and require the adapter/model identity, and must not treat the runtime or its client name as authenticated.

**E. Runtime environment is the guest's.** `limactl shell` forwards no host environment, so scrubbing `SENTRY_IMPORT_INCLUDE_ALL` from a CLI or Desktop child proves nothing about the runtime. It must be verified runtime-side (§7, C-12).

**F. Previously reported and confirmed by E2E:** identical updates create new revisions; historical revisions retained; locking; per-revision snapshots; retest parser-only restrictions (the engine accepted retest with an older revision in the FAKE audit; here the CLI blocked it before any broker traffic).

## 6. Acceptance criteria, reported independently

**Source-supported behavior (SRC):** revision creation, retention and rollback atomicity; per-snapshot target validation; lock state machine; async start identity; export size gate (6,000,000 bytes → `EXPORT_TOO_LARGE`); exit-code mapping; retest parser rules; hash algorithm and exclusion sets (audit §§3–9).

**Disposable end-to-end CLI/broker/runtime evidence (E2E):** all of §4 (57/57), in the real macOS launcher, broker code and Lima runtime; plus the identity and build-correspondence results of §3.

**Fake-agent execution evidence (FAKE):** every run in §4 used deterministic fakes. They prove revision/snapshot binding, scope binding, locking, cancellation and reconciliation, **not** that a real agent honours a scope, finds a defect, or finishes within the limits.

**Real provider behavior — remaining unverified (UNVERIFIED):** any real-agent run (`runtimeVerified:false` for all four agents), real scope adherence of Targeted QA, real run duration/cost, `partial` outcomes from real agents, real provider failure modes, a > 6 MB canonical export through the Lima transport (the size gate is unit-tested only), update duration against the CLI's 600 s request timeout on a large repository, and the Electron main/renderer/Keychain path.

**Unresolved compatibility or security limitations:**
1. The broker socket has **no peer authentication** (same-user file permissions only); `SENTRY_CLI_CLIENT_NAME` is a self-declared label.
2. The macOS adaptation lives in a **dev branch commit that is not upstream**; the operator's running Desktop still runs the uncommitted working tree. The commit is identical to it.
3. Host `harness-opencode` build is stale (not executed there); `.d.ts` order differences only otherwise.
4. Invalid targets leave failed run rows with no diagnostic (§5-A); an `ok:true` envelope can carry `failed`.
5. Hash equivalence: the revision hash cannot be reproduced from the source when a relative symlink escapes the project (link scope is classified against the managed copy); excluded paths never enter the hash (audit §4).
6. `project revisions` exposes no `hashVersion`, file count or diff; the revision's `hashVersion` is visible only in a run result.
7. Guest source is a manual copy (`demo-source`, no git); it can drift from the host tree (today identical).
8. **Historical audit suite is not all green:** the previous task ran 424 passing tests and **1 failing** (`apps/runtime` `toolchains.test.ts › resolves the exact Go archive and checksum`). Cause now confirmed in source: the product selects the Go archive from `process.arch` (`arm64` on this host) while the test hard-codes the `linux-amd64` file name, so the assertion fails on arm64 hosts; this is a host-architecture assumption in an upstream test, not a revision/run defect. It remains failing and is not marked green anywhere. The 57 E2E checks are a separate suite and do not replace it.

## 7. Nexus ↔ Sentry revision integration contract (executable)

Each clause is checkable; the **Check** column names the E2E check IDs in `e2e-disposable-broker.mjs` that exercise it (re-run to re-verify any clause). "MUST" is a requirement on Nexus.

| ID | Clause | Check / basis |
|---|---|---|
| **C-01 Transport & identity** | Invoke only `sentry cli <cmd> --json` against the running Desktop. Run `capabilities` first: require `ok`, `cliContractVersion==1`, `ipcProtocolVersion==1`, `productVersion` in an allow-list, features `projectLifecycle,targetedExecution,retest,runDepth,asyncRunStart,runResultExport`. Never set `SENTRY_CLI_TRANSPORT`, `SENTRY_CLI_PIPE_PATH`. `SENTRY_CLI_CLIENT_NAME` (set `nexus-nova`) is **informational only, never authentication**; the broker authenticates nobody | `1.capabilities`, `3.*` |
| **C-02 Mutual exclusion** | Nexus holds an exclusive per-project lease from before `project update` until the result is accepted or the attempt is held. No second Nexus actor may touch that project. Sentry allows one active run per project and no queue | `8.*`, `9.*` |
| **C-03 Lifecycle** | `project update <id> <abs-path>` creates a new revision every time, even with identical content; record `revisionId` from the response. Do not update when Nexus's own diff is empty | `3.update-A2`, `10.*` |
| **C-04 Ambiguous update** | After any update error, timeout or disconnect: do **not** retry. Compare `project revisions` against the list captured immediately before the update (**set difference of `revisionId`s**, under C-02). Exactly one new revision → adopt it (and verify `contentHash` against Nexus's expectation where reproducible, C-07); zero → the update did not commit; more than one, any foreign change or any doubt → **HOLD for operator resolution**. `contentHash` and timestamps alone are never a sufficient identity | `13.*` |
| **C-05 Candidate binding** | A Nova candidate is bound to `(projectId, revisionId, contentHash, snapshot at result time)`. Every later call for that candidate passes `--revision <revisionId>` explicitly | `4.*`, `6.*`, `7.*` |
| **C-06 Explicit revision & selection** | Older revisions run from retained bytes without moving the current revision; current revision runs from the working copy with an integrity check. Malformed/unknown/foreign ids are rejected synchronously (exit 2) | `6.*`, `11.unknown-*`, `14.foreign-*` |
| **C-07 Import exclusions & hash equivalence** | Nexus MUST NOT assume `contentHash` equals a hash of its own tree. Import excludes `node_modules,.git,dist,build,coverage,.turbo,.pnpm-store,.sentry-live,.tmp-sentry-test-fixtures,.ai-harness,.superharness,.DS_Store,*.log` and generated-source folders; file mode is not hashed; a relative escaping symlink changes link scope. Treat `contentHash` as an opaque identity read back from Sentry. Anything Nexus needs analysed must not live in an excluded path | audit §4 |
| **C-08 Diff & Targeted scope** | Sentry computes **no** revision diff and Targeted QA does **not** guarantee dependency coverage. Nexus derives changed paths itself (e.g. `git diff --name-status`), relative POSIX, deleted files removed, excluded folders removed, ≤100 paths, ≤500 chars. Targeted QA is scope *guidance* delivered to agents as text and never replaces a required Full QA | `5.*`, `7.targeted-*` |
| **C-09 Path validation** | Because path errors fail only after the run row exists and give no reason (§5-A), Nexus MUST validate every path against its own expected snapshot before `run start`. Any run that ends `failed` with zero agent runs is a *pre-execution failure*: it is never evidence, never "verified", and never retried automatically | `11.*` |
| **C-10 Async start & recovery** | Start without `--wait`; poll `run status`. Put a unique nonce in `--instructions` for every non-retest start (≤5000 chars). A start that returns no `runId` (exit ≠ 0 with the broker possibly having acted, `INTERNAL_ERROR`, `DESKTOP_*`, `RUN_MAY_HAVE_STARTED`) is **uncertain**: under C-02 list runs before and after, match the nonce via `run show`; exactly one → adopt; none → safe to start once more; more than one or unclear → HOLD. Never auto-retry a start. A blind retry is also blocked by the lock, but that is a safety net, not a plan | `12.*` |
| **C-11 Locking** | `ACTIVE_RUN_EXISTS` / `PROJECT_LOCKED` (exit 4, `retryable`) → bounded back-off, never override. Cancel is asynchronous (`cancellation_requested`); wait for `cancelled` before updating | `8.*`, `9.*` |
| **C-12 Runtime config** | `SENTRY_IMPORT_INCLUDE_ALL` is runtime-side, in the guest's environment (not forwarded from the host). Nexus MUST verify it: preflight read of the guest environment (`limactl shell <instance> printenv SENTRY_IMPORT_INCLUDE_ALL` must be empty/`0`) **and** every accepted result must show `projectRevision.hashVersion == 2`. A missing or different value → reject the result and hold. Scrubbing a CLI child's environment is not a control | §5-E, `7.*` |
| **C-13 Retest** | `--retest <run>:<finding>,…` only, never with `--mode`, `--paths`, `--instructions`, `--depth`, `--revision` (the CLI enforces this client-side; the engine does not). A retest follows the *current* revision, so update first. **A retest is never a substitute for required Full QA** | `R.*` |
| **C-14 Result acceptance** | Accept a run only if: exit/`ok` consistent **and** `data.status == "completed"` (not merely `ok:true`; exit 5 = completed with findings is allowed, 6/7/8 are not); `result.projectRevision.id == requested revisionId`; `result.projectSnapshot.projectRevisionId == requested`; `projectRevision.contentHash` equals the value read from `project revisions`; for targeted runs `targetSpecs[0].snapshotId == projectSnapshot.id` and `includePaths` equal the request; `agentRuns` non-empty and the requested agents present; `agentRuns[].runtimeIdentity.adapterId` and model recorded and, in production, not `fake-harness`; `hashVersion == 2`. Store `revisionId, contentHash, snapshotId, snapshot contentHash, runId`; **drop `projectRevision.sourcePath`** | `7.*` |
| **C-15 Failure, partial, size** | `failed`, `partial`, `cancelled` are never a pass. A mandatory Sentry gate with `partial` or `failed` evidence **blocks completion**. **`EXPORT_TOO_LARGE`, `RESPONSE_TOO_LARGE` or any inability to retrieve the canonical result is "evidence not obtained", never success**: if Sentry is a mandatory gate, Nexus completion stays **blocked** and the case is held for the operator (inspect in Desktop); Nexus must not downgrade, skip or substitute another result | audit §9 |
| **C-16 Stop conditions** | Hold (never improvise) on: capability/identity mismatch, `PROJECT_COPY_DRIFT`, `SENTRY_DESKTOP_NOT_RUNNING`, revision-list surprises (C-04), nonce ambiguity (C-10), `hashVersion` ≠ 2 (C-12) | — |

Machine-readable summary (for a future conformance module):

```json
{
  "contract": "nexus-sentry-revision/1",
  "requires": {"cliContractVersion": 1, "ipcProtocolVersion": 1, "productVersions": ["2.0.1"], "hashVersion": 2},
  "acceptRun": {"dataStatus": ["completed"], "exitAllowed": [0, 5], "agentRunsMin": 1, "adapterNot": ["fake-harness"]},
  "neverAutoRetry": ["run start", "project update"],
  "hold": ["EXPORT_TOO_LARGE", "RESPONSE_TOO_LARGE", "ambiguous-update", "ambiguous-start", "hashVersion-mismatch", "PROJECT_COPY_DRIFT"],
  "retestIsNeverFullQa": true,
  "targetedIsNeverDiffOrCoverageGuarantee": true,
  "clientNameIsAuthentication": false
}
```

## 8. GO / NO-GO

**GO — begin Nexus Nova → Sentry development integration**, limited to: macOS host with the Lima runtime, disposable or operator-approved fixtures, deterministic fake agents for tests, the contract of §7, and the E2E harness as the conformance suite. Basis: the product adaptation is preserved on a dedicated branch exactly as audited; the real CLI → broker → Lima-runtime write path behaves as the audit predicted in all 14 requested scenarios (57/57 checks); the installed guest runtime and host desktop/runtime/CLI builds correspond to the audited source; the contract now covers the corrections that the E2E run exposed.

**NO-GO — production, real-provider or mandatory-gate reliance.** Not established: any real-agent behaviour or cost, real scope adherence, a >6 MB export through Lima, the Electron/Keychain path, broker authentication, and the arm64 toolchain test still fails. Nexus integration work must not depend on these until verified, and must keep Sentry advisory until they are.

## 9. Reproduction and artifacts

* Product branch: `~/Projects/Sentry-macos-dev`, `dev/macos-lima-adaptation` @ `c054f1a`.
* Evidence (sanitized: ids masked, home/fixture/guest paths replaced) in `evidence/sentry-macos-readiness/`: `e2e-disposable-broker.mjs` (harness and conformance suite), `e2e-results.json`, `identity-host.txt`, `identity-guest.txt`, `cmp-dist.sh`, `dist-compare-*.txt`, `rebuild.log`.
* Re-run: build the audited source in a scratch copy (`tsc -b` of `packages/*`, `apps/cli`, `apps/runtime`, `apps/desktop/tsconfig.main.json`), then `SENTRY_B=<copy> E2E_OUT=<dir> OPERATOR_SENTRY=<operator tree, read-only snapshot> node e2e-disposable-broker.mjs` (Lima instance `nexus-a1-linux` running, host `$HOME` mounted at the same path). The harness removes its fixtures, disposable root and guest directory.
* Not started: Nexus integration, Sentry production changes, push/merge/release.

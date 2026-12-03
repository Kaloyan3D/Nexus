# Sentry macOS — CLI and revision contract audit

Read-only discovery plus isolated-fixture verification. Nothing in Nexus, in the Sentry repository, in the installed runtime or in the operator's Sentry data was modified; nothing was pushed or merged. This report and `evidence/sentry-macos-audit/` are new, untracked files.

**Evidence classes** (used on every claim below):

| Tag | Meaning |
|---|---|
| **SRC** | read from the local source, traced by hand |
| **PROD-RO** | executed against the *real running* production CLI → Desktop broker → Lima runtime, read-only commands only |
| **RT-REAL** | executed against the *real installed runtime* (Lima guest, `demo-source` build) with a **disposable data root and fixture**, over the runtime's stdio RPC. This is not the CLI/broker path |
| **FAKE** | deterministic fake harness, in-process `ProjectManager` + `RunCoordinator`, in a scratch clone with a disposable data root |
| **UNIT** | existing upstream test suites, run in the scratch clone |
| **UNVERIFIED** | not executed (paid provider, or would write to production data) |

Isolation: every fake/unit run used a throwaway `HOME`/`TMPDIR`, no provider keys, a dead proxy and a pipe path pointing at a non-existent socket. The scratch clone is an APFS copy of the Sentry tree made in the session scratchpad; the real tree was never written to.

---

## 1. Exact local source and binary identity

| Item | Finding |
|---|---|
| Source repository | `~/Projects/Sentry`, remote `Mert1026/Sentry` |
| Branch / HEAD | `main` @ `3db5b49985a8218350d227e9dbe87ff232f35a5e` (merge of `release/v2.0.1`) |
| Upstream tag | `v2.0.1` peels to the **same commit** (`git ls-remote` against upstream: `3db5b499…`) |
| **Working tree** | **dirty.** 13 tracked files modified + 1 untracked file (`macos-lima-platform.ts`, 63 lines) = the macOS adaptation. It is **not committed or tagged anywhere**. Patch fingerprint (sha256, first 16 hex): tracked diff excluding `.superharness/` `025bedaad0b280be`; `macos-lima-platform.ts` `6908510862cebe66` |
| Product version | `2.0.1` (`package.json`; broker `welcome.product.version`; runtime `runtimeVersion`) — PROD-RO |
| CLI contract version | `cliContractVersion: 1`, `ipcProtocolVersion: 1` — PROD-RO |
| CLI executable | `~/Projects/Sentry/sentry cli <cmd>` → `node apps/cli/dist/index.js` (built 2026-11-12). There is **no installed `sentry` on `PATH`**, no `~/.local/bin/sentry`, and **no application bundle** (`/Applications` has no Sentry app). The Desktop is the **source checkout run through Electron 36.2.1** (`sentry open` → `open -n -a Electron --args apps/desktop`) |
| Launcher | The macOS `sentry` script supports only `open`, `cli`, `stop`, `help`. **`sentry version` and `sentry status` do not exist on macOS** (exit 2). The only version surface is `sentry cli --version` → `qa 2.0.1` |
| CLI code | `apps/cli` is **byte-identical to upstream** (no diff under `apps/cli`). The macOS `sentry cli` runs the *development entry* `index.js` (`runCli`), not `packaged-entry.js`/`production.ts` |
| CLI transport on macOS | Default `executeFrontendCommand`: **one short-lived Unix-domain-socket connection per invocation** to the Electron broker, NDJSON `hello` → `welcome` → `request`/`response` (protocol v1). Socket: `$TMPDIR/sentry-cli-v1-<sha1(HOME/.local/share/sentry/launcher)[:12]>.sock`, mode 0755 under the user-scoped `/var/folders` tmp. Identity is self-declared (`SENTRY_CLI_CLIENT_NAME`) — no peer authentication beyond file permissions |
| **Running Desktop broker required?** | **Yes** for the default path (`SENTRY_DESKTOP_NOT_RUNNING` otherwise). **Trap:** because the macOS launcher runs the dev entry, `SENTRY_CLI_TRANSPORT=direct` is honoured. That mode opens SQLite and harnesses on the **macOS host**, bypasses Desktop and the Lima guest, and must never be inherited by Nexus |
| Runtime ownership | The Electron main process (PID owner) spawns `limactl shell --workdir /tmp nexus-a1-linux node <guest>/apps/runtime/dist/host.js --stdio --data-root <guest>/demo-data`. The **runtime lives in a Lima VM** (`nexus-a1-linux`, vz, aarch64, 4 CPU, 6 GiB, 32 GiB disk, Node v24.18.1), not on macOS |
| Persistent data | **Inside the Lima guest disk**: `<guest-home>/.local/share/sentry/demo-data` (`sentry.db` + WAL, `projects/`, `toolchains/`, `openai-account/`). It holds the operator's real projects (9 listed, up to 15 revisions each). The host is not the owner of this data |
| Guest ↔ host source | Host `$HOME` is mounted into the guest **read-only** (virtiofs) at the **same absolute path**. Sentry only reads sources; `prepareSourcePath` requires an absolute POSIX path |
| Guest build vs host tree | SHA-256 of all 545 `.ts/.tsx/package.json` files under `apps/` and `packages/` of the guest `demo-source` equals the host working tree (0 differences, AppleDouble `._*` files excluded). The guest `dist` was built on 2026-11-12 from that source; whether `dist` equals a fresh build of the source was **not** verified |

Host: macOS 27.2.1, arm64, Node v26.13.0. The installed implementation is therefore *upstream v2.0.1 + an uncommitted Lima launcher patch*; it is not a packaged release.

## 2. Source-traced CLI command contracts

All commands below are SRC unless tagged. Path: `arguments.ts` (parser) → `frontend-application.ts` → broker (`cli-server.ts`, allowlist `CLI_BROKER_COMMANDS`, Zod `desktop-command-router.ts`) → `desktop-service.ts` → runtime RPC (`runtime.ts`, NDJSON stdio) → `ProjectManager` / `RunCoordinator`.

| CLI | Broker command → runtime method | Response shape (CLI JSON `data`) |
|---|---|---|
| `project add <abs-path>` | `projects:add` → `projects.add` | `{projectId, revisionId, contextSnapshotId}` |
| `project update <id> [abs-path]` | `projects:update` → `projects.update` → `updateProjectCopy` | `{projectId, revisionId, contextSnapshotId}` — only the *new* revision id; no hash, no stats |
| `project revisions <id>` | `projects:get` + `projects:revisions` + `runs:list` + `runs:get` per run | `{projectId, currentRevisionId, revisions:[{revisionId, importedAt, contentHash, current, runIds[]}]}` — PROD-RO confirmed. **No file count, size, parent link or diff** |
| `run start <id> --mode full\|targeted …` | `runs:start` → `runs.start` → `coordinator.run` | async: `{simulated:false, runId, projectId, status, operationId}`; `--wait` polls `runs:status` every 2 s and adds `agents`, `findings.total` |
| `--revision <rev_…>` | same call, `revisionId` | validated by regex `^rev_[0-9A-HJKMNP-TV-Z]{26}$` in parser, router Zod and engine |
| `--mode targeted --paths a,b` | `includePaths` (split on `,`, trimmed, empties dropped; ≤100 entries, ≤500 chars each; broker request ≤256 KiB) | — |
| `--depth fast\|full` | `depth` → `configuration.executionSafeguards.depth` (stored only when given) | `run list` shows `depth` = `fast` or `full` (default) |
| `run status <id>` | `runs:status` | `{runId, projectId, mode, status, createdAt, startedAt, completedAt, depth, timeLimitMs, agents, findings, tokens}` — PROD-RO. **No revision, no snapshot id** |
| `run show <id>` | `runs:get` | `{run, agentRuns, findings, evidence, exports, counts}` — `run.snapshotId` is present but **no revision**; PROD-RO |
| `run result <id>` | `runs:export-content` format `json`, base64 → parsed | `{runId, format:'json', result:<canonical export>}` — see §9 |
| `run start --retest <run>:<finding>,…` | `retest:{findings,who}` | see §6 |

Other facts: `INVALID_TARGET` from the engine is mapped to `INVALID_ARGUMENT` (exit 2) by the frontend; `PROJECT_COPY_DRIFT` → exit 4; `ACTIVE_RUN_EXISTS`/`PROJECT_LOCKED` → exit 4 and `retryable:true`; `RUN_MAY_HAVE_STARTED`, `EXPORT_TOO_LARGE`, `RESPONSE_TOO_LARGE` → exit 4.

Read-only real-CLI results (PROD-RO, no provider settings or credentials printed): `capabilities` ok (features include `targetedExecution`, `retest`, `runDepth`, `asyncRunStart`, `runResultExport`, `findingsByRevision`); `project list` → 9 projects, each with `projectId,name,state,currentRevisionId,sourcePath,updatedAt,runCount` (**`sourcePath` is a private host path**); `agent list` → `opencode, deepseek, glm, chatgpt` all `configured`, `binaryAvailable`, **`runtimeVerified:false`** (nothing was verified by a real provider run in this audit).

## 3. Revision creation and retention semantics

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Every successful update creates a new immutable revision | **Yes.** `createProjectRevisionId()` is called unconditionally; the revision row is inserted once and never rewritten; the retained copy is written to `projects/<id>/revisions/<revId>` (reflink if the filesystem supports it, else copy) and hash-validated *before* the database commit | SRC, FAKE, RT-REAL, UNIT |
| 2 | Identical updates also create new IDs | **Yes.** No content-hash de-duplication. Same `contentHash`, new `revisionId`, revision count +1 | FAKE (R3 → R4 duplicate), RT-REAL |
| 3 | Updating preserves historical revisions | **Yes**, rows and retained bytes (R1 bytes still `a-v1` after R2/R3). History is retained indefinitely until explicit project deletion (`storage-health.ts` header); there is no pruning code. A revision from before material retention existed has no bytes and cannot be run | FAKE, RT-REAL, SRC |
| — | "Immutable" | By convention + verification, **not by filesystem protection**: the retained directory is a normal writable directory. A tampered retained copy is detected at run start (`PROJECT_COPY_DRIFT`) | FAKE |
| — | Atomicity and rollback | Update: staging copy → context prepared → working copy moved to a per-operation backup → staging promoted → retention + hash validation → one SQLite transaction (project, revision, context, managed copy) → cleanup. A failure before the commit restores the previous working copy, removes partial material and writes no revision. A failure *after* the commit (`after_database_committed`) still throws to the caller although the revision exists | SRC, FAKE (3 injected stages restore, 1 post-commit case commits) |
| — | Storage cost | One full copy per revision on filesystems without reflink (the Lima guest ext4 has none). 15 revisions on one operator project were observed; there is no quota other than a best-effort free-space preflight | SRC, PROD-RO |

## 4. Snapshot selection and integrity guarantees

* **Selection** (`RunCoordinator.run`): `revisionId` omitted *or equal to the current revision* → the managed **working copy**, after `assertWorkingCopyIntegrity` (rescan; mismatch = `PROJECT_COPY_DRIFT`). An explicit **older** revision → the **retained material**, read-only, with that revision's own context snapshot; the working copy is never moved and no revision is created. An older revision whose retained view omitted inert links is hashed against a recorded sidecar view. Malformed, unknown or other-project ids → `INVALID_TARGET`; missing material → `INVALID_TARGET … predates retained run material`.
* **Snapshot**: a fresh `ProjectSnapshot` per run (`manifest.ndjson`, one entry per file/symlink/directory with sha256) whose aggregate `contentHash` must equal the revision hash (or retained view hash) or the run fails with `PROJECT_COPY_DRIFT`.
* **Verified by FAKE:** a run on R1 froze R1 bytes (`src/a.txt` sha256 = `a-v1`, `b.txt` present); a run on R2 froze R2 bytes (`a-v2`, `b.txt` absent); after both, the current revision was still R2 and the revision count unchanged (2).
* **Hash algorithm** (needed if Nexus wants to compare): `sha256` over the concatenated canonical JSON lines of each entry `{relativePath,type,sizeBytes,sha256[,linkTarget,linkScope]}` in byte-sorted traversal order. **File mode is not in the hash** (FAKE: chmod-only change keeps the hash). A symlink's entry hashes `linkScope + "\0" + target`.
* **Equivalence limits (question 11):**
  * Import applies two filters: *source selection* (`excludeGeneratedSource`: `.pytest_cache`, `__pycache__`, `.venv`, `venv`, `.cache`, `.tmp`, `.next`, `.nuxt`, `*.tsbuildinfo`, plus the exclusion set) and the *v2 hash exclusion set* (`node_modules`, `.git`, `dist`, `build`, `coverage`, `.turbo`, `.pnpm-store`, `.sentry-live`, `.tmp-sentry-test-fixtures`, `.ai-harness`, `.superharness`, `.DS_Store`, `*.log`, matched at any depth, folders only for the directory names). `SENTRY_IMPORT_INCLUDE_ALL=1` in the *runtime* environment switches to the legacy un-excluded hash.
  * FAKE: changing only excluded content (`node_modules/…`, `dist/…`, `*.log`) produced a **new revision id with the identical `contentHash`**; a naive hash of the whole source tree never equals the revision hash.
  * FAKE: for a clean tree (no escaping links) the hash recomputed from the **source** with both filters equals the revision hash exactly. With a relative symlink that escapes the project (`../outside.txt`) the **source reports `linkScope: external` but the managed copy reports `broken`** (the target is resolved from the copy's location), so **the revision hash cannot be reproduced from the source tree**.
  * FAKE: external/broken links are copied into the working copy but **left out of retained material** (recorded as inert); `internal` links are kept. A target path naming such a link is accepted on the current revision and **rejected with `INVALID_TARGET` on an older retained revision** (asymmetry).

## 5. Targeted scope and path restrictions

* Targeted mode needs a non-empty scope (parser: `--paths` required for `targeted`, forbidden for `full`; engine repeats both checks → `INVALID_TARGET`).
* Paths are validated **against the frozen manifest of the run's own snapshot**, after the snapshot exists — not against the live source. Trailing `/` is stripped; a path is accepted if it is a file, symlink or directory in the manifest or a prefix of a file path.
* FAKE: after R1→R2 (a changed, b deleted, c added) the changed-file scope `{src/a.txt, src/c.txt}` produced a `TargetSpec` whose `snapshotId` resolves to a snapshot of **R2**. `src/b.txt` on the current revision → `INVALID_TARGET`; the **same path with `--revision R1` is accepted** (checked against R1's frozen manifest). `../x`, `/etc/passwd`, `src/../../x`, a targeted run with no scope and a full run with a scope are all rejected.
* Excluded folders (`node_modules`) are absent from the snapshot and cannot be targeted (`INVALID_TARGET`).
* **Side effect of a bad path:** the run row is persisted *before* path validation, so a rejected path leaves a terminal `failed` run row (no agents started) and the lock is released (FAKE: 1 failed row, state back to `ready`). Nexus will see these rows in `run list`.
* **The CLI has no file-level revision diff** (no command, no router entry, no runtime method, no result field; grep over `apps/` and `packages/` found none). `project revisions` returns only ids, timestamps, hashes and run links. **Nexus must compute changed paths itself** (FAKE does it from the two frozen manifests; for Nexus the natural source is `git diff` on its own worktree, intersected with what Sentry will actually hold, i.e. after exclusions and minus deleted files).

## 6. Retest behavior

* Parser (`arguments.ts`): `--retest` forces `full`; rejects `--mode targeted`, `--instructions`, `--paths`, `--depth`, `--revision`, a duplicate finding, more than 12 findings, malformed `<run>:<finding>`; `--retest-with` only with `--retest` (`reporter` default, `all`). UNIT covers the depth and revision rejections.
* Engine: without `revisionId` a retest runs on the **current** revision; `depth` is silently dropped for a retest (FAKE: `executionSafeguards.depth` absent although `fast` was passed).
* **Gap (FAKE):** the broker's Zod schema and the engine **do not reject** `retest` combined with `revisionId`, and the engine ran the retest against the **older** revision R1. "Retest always operates on the current revision and rejects explicit revision/depth" is therefore true **only through the CLI parser**. Any client talking to the broker directly (or a future Desktop code path) is not protected. Nexus must go through `sentry cli` and must not pass `--revision` with `--retest`.
* An unknown finding or run → `INVALID_TARGET` → CLI `INVALID_ARGUMENT` (FAKE, UNIT).
* A retest of findings reported on an earlier revision takes the *current* revision; the engine records each finding's source revision only as a short hash digest in the agent context.

## 7. Project locking and concurrency semantics

* `managedCopy.state` ∈ `ready | locked_for_run | updating | deleting`. Run start takes `locked_for_run` inside a SQLite transaction (atomic across connections: UNIT). `updateProjectCopy` requires `ready`.
* FAKE (real in-flight run, gated by a never-finishing fake agent, then cancelled): while running, `updateProjectCopy` → `ACTIVE_RUN_EXISTS`; a second run → `ACTIVE_RUN_EXISTS`; revision count unchanged; after cancellation the state returned to `ready` and the update succeeded. UNIT `start-identity` additionally covers two concurrent starts (one accepted, one `ACTIVE_RUN_EXISTS`).
* **One run per project at a time; no queue.** `ACTIVE_RUN_EXISTS` and `PROJECT_LOCKED` are `retryable:true`, exit 4.
* A runtime that died mid-update leaves `updating`; the next update runs a salvage pass (`recoverAbandonedOperations`) when the owner's lease is not fresh (UNIT `update-salvage`).
* The run lock is released by the owning runtime; a dropped CLI connection never cancels or releases a run.
* Concurrent `project update` calls on the same project: the second sees `updating` → `PROJECT_LOCKED`. Overlapping update backups are per-operation (UNIT).

## 8. Async run ownership and recovery

* **Ownership:** the runtime owns the run promise (`pendingRuns`); `runs.start` returns as soon as the run row is persisted (`{operationId, runId, status}`), and the CLI without `--wait` returns that exact identity **with no follow-up request** so a late pipe failure cannot hide a started run. `--wait` is a client-side poll; a CLI that exits does not stop the run.
* **No idempotency key.** Neither the CLI, the broker nor the runtime accepts a client request id for `run start`; `operationId` is generated by the runtime. A retry after an *uncertain* failure would start a second paid run unless the caller reconciles first.
* **Uncertain outcomes:** (a) broker→runtime timeout → Desktop checks recent project runs and throws `RUN_MAY_HAVE_STARTED` (exit 4, not retryable) naming the run if one appeared; (b) CLI→broker failure (`DESKTOP_TIMEOUT` after 600 s, `DESKTOP_DISCONNECTED`, `SENTRY_DESKTOP_NOT_RUNNING`) carries **no run id**. `RUN_MAY_HAVE_STARTED` reconciliation in the Desktop is a one-shot heuristic on the project, not an identity.
* **Safe recovery procedure (SRC-derived, not exercised end-to-end):** embed a unique nonce in `--instructions` (contained in `run.configuration.instructions.message`, after the scope preamble for targeted runs, visible in `run show`; ≤5000 chars; not accepted for `--retest`), and after any uncertain failure list the project's runs and match the nonce before deciding to start again. For retests, which accept no instructions, reconcile on `(projectId, retest.items[].findingId, createdAt ≥ attempt start)`.
* **Update has the same shape of risk:** a failure after `after_database_committed` (FAKE) or a lost response produces a committed revision with an error to the caller. Reconcile with `project revisions` (compare `contentHash` and `importedAt`) before retrying.
* Run-start identity tests (UNIT `start-identity`): never returns an unpersisted run id; returns a persisted identity before the workflow settles; never associates a conflicting request with another row.

## 9. Canonical result JSON schema and size limits

`run result --json` → `{schemaVersion:1, command:'run.result', ok:true, data:{runId, format:'json', result}}`. `result` (PROD-RO on an existing completed run; FAKE for the fixture sequence):

```
schemaVersion, exportKind ('sentry.agent-run' production | 'sentry.fake-run' simulation),
qaRun, projectRevision, projectSnapshot, projectContextSnapshot, agentRuns, investigationPlans,
emergentHypotheses, runActivities, harnessEvents, findings, evidence, targetSpecs, artifacts
```

* **Exact revision and snapshot are exposed here and only here.** `projectRevision` = `{schemaVersion,id,projectId,sourcePath,importedAt,contentHash,hashVersion,stats{fileCount,directoryCount,totalBytes}}`; `projectSnapshot` = `{id, projectId, projectRevisionId, createdAt, sourceState, manifest{entryCount,fileCount,directoryCount,symlinkCount,totalBytes,artifactId}, contentHash}`. PROD-RO and FAKE: `projectSnapshot.projectRevisionId == projectRevision.id`, and the revision appeared in `project revisions`. `targetSpecs[].snapshotId` binds a targeted scope to the snapshot.
* `run show`, `run status` and `run list` expose **neither revision nor snapshot id** (`run.snapshotId` only). The run→revision map is also in `project revisions[].runIds`.
* **Privacy:** `projectRevision.sourcePath` is the absolute host path. Nexus must not persist or forward it.
* **Size limits:** one-response canonical export ≤ **6,000,000 raw bytes** (`RUNTIME_EXPORT_MAX_RAW_BYTES`; source constant and the installed guest bundle agree), enforced *before* materialising bytes → `EXPORT_TOO_LARGE` (CLI exit 4). Runtime line limit 8 MiB (`MAX_RPC_LINE_BYTES`); CLI IPC response limit 32 MiB; request limit 256 KiB. A real completed run produced an **827,900-byte** result (PROD-RO), so large real runs are within ~7× of the limit. The runtime transport on macOS is the same stdio NDJSON code through `limactl shell`; the constants are the same code path. An actual **> 6 MB export through limactl was not exercised** (UNVERIFIED).

## 10. Verified differences from upstream

Upstream is `Mert1026/Sentry` v2.0.1 (`3db5b499…`, verified by `git ls-remote`). The local tree adds, uncommitted:

| Area | Change | Effect on this contract |
|---|---|---|
| `sentry` launcher | macOS branch: `open` (requires `SENTRY_LIMA_INSTANCE`, derives guest runtime entry and data root, launches Electron via `open -n`), `stop`, `cli`, `help`. All other verbs refused | `version`/`status` don't exist; `cli` runs the dev entry (direct transport reachable) |
| `macos-lima-platform.ts` (new), `create-host-platform.ts`, `host-platform.ts`, `runtime-client.ts`, `stdio-runtime-client.ts`, boot-failure, renderer runtime view/settings | `HostKind 'macos'`, `ExecutionMode 'lima'`; runtime spawned with `limactl shell … node host.js --stdio --data-root …`; same-path source mount | Runtime and storage are in the guest; no change to CLI, broker, project or run logic |
| `packages/harness-opencode` (`adapter.ts`, `environment.ts`) | `small_model` set to the run model for the `openai` provider | Provider behaviour only; no revision effect; not run here |
| `packages/persistence/src/database.ts` | rollback after failure tolerates an already-rolled-back SQLite transaction | Robustness only; same semantics |
| tests | `host-platform.test.ts`, `persistence.test.ts` extended | — |
| `.superharness/*` | agent handoff notes (outside the product; excluded from hashes by default) | — |

Verified **not different**: `apps/cli/**`, `packages/project-manager`, `packages/run-engine`, `packages/snapshot-engine`, `apps/runtime/**` (all identical to v2.0.1). So the revision, snapshot, target, retest, lock, export and error semantics above are upstream's, verified on the macOS/Lima build through RT-REAL, PROD-RO and the source.

## 11. Actual isolated-fixture results

Suites executed in the scratch clone (all with disposable data roots, fake agents, no provider, no network):

| Suite | Result |
|---|---|
| `packages/project-manager` | 3 files, **35/35** |
| `packages/run-engine` | 12 files, **90/90** |
| `apps/cli` | 6 files, **60/60** |
| `packages/persistence` | 7 files, **41/41** |
| `apps/desktop` (retest-options, cli-broker-integration, cli-server, desktop-command-router, host-platform, desktop-service) | **62/62** |
| `apps/runtime` | **136 passed, 1 failed, 3 skipped**. The failure is `toolchains.test.ts › resolves the exact Go archive and checksum` expecting `linux-amd64` on an arm64 host: an architecture assumption in a toolchain-pin test, unrelated to revisions or runs; not investigated further |
| Audit fixture (`evidence/sentry-macos-audit/audit-revision-contract.fixture.test.ts`, written for this audit) | **5/5** |

**FAKE sequence A1 → R1 → R2 → R3 (all passed):**

| Step | Result |
|---|---|
| Import A1 | R1 (hashVersion 2), retained, bytes `a-v1` |
| Modify (change a, delete b, add c) → update | R2 ≠ R1, different hash, **R2 current, R1 retained with its bytes** |
| Run selecting R1 / selecting R2 | R1 run froze R1 bytes; R2 run froze R2 bytes; current stayed R2; revisions stayed 2 |
| Changed-file scope `{a,c}` → Targeted | `TargetSpec.snapshotId` → snapshot of **R2** |
| Deleted path `b` on current → rejected; same path on R1 → accepted | per-snapshot validation confirmed |
| Modify → update | R3; the old R1, R2 and targeted runs still reference R1, R2, R2 |
| Full QA omitted / explicit `--revision R3` | both on R3, **no R4 created** (3 revisions) |
| Identical update | new id, same hash, 4 revisions |
| Lock | update and run while locked → `ACTIVE_RUN_EXISTS`, revisions unchanged |
| Stale/invalid ids | malformed, unknown → `INVALID_TARGET`; material removed → `predates retained run material`; tampered retained bytes → `PROJECT_COPY_DRIFT`; state stayed `ready` |
| Interrupted import (aborted) | `PROJECT_COPY_FAILED`, no project row |
| Interrupted update at `after_context_prepared`, `after_backup_created`, `after_staging_promoted` | no revision committed, working copy restored, state `ready` |
| Failure after the database commit | caller sees an error, **revision committed anyway** |
| Retest | defaults to current, drops depth; **engine accepts retest + older revision** (parser-only restriction) |
| In-flight run | holds the lock; cancel releases it; update succeeds afterwards |
| Result JSON | `projectRevision.id` and `projectSnapshot.projectRevisionId` equal the requested revision |

**RT-REAL (installed Lima runtime, disposable guest data root and fixture, stdio RPC, no CLI/broker, no provider):** `runtime.hello` v2.0.1 on Node 24.18.1 / linux; `projects.add` → R1 (3 files); changed update → new id and new hash; **identical update → new id, same hash**; 3 revisions listed in creation order, current = latest; retained guest bytes R1 `a-v1`, R2 `a-v2`; `node_modules` and `*.log` absent from retained material; unknown project → `PROJECT_NOT_FOUND`, relative path → `INVALID_SOURCE_PATH`, missing path → `PROJECT_SOURCE_UNAVAILABLE`, revision count unchanged. The disposable guest directory was removed.

**PROD-RO (real CLI → broker → runtime on the operator's data, read-only):** `capabilities`, `project list`, `agent list`, `project revisions` (15 revisions, one `current`, ids consistent), `run list`, `run show`, `run status`, and `run result` for a completed run whose JSON export already existed (827,900 bytes; schema in §9). No run, import or update was started and no provider setting was read or changed.

## 12. Remaining unknowns

1. **Production CLI write path is unexercised end-to-end.** `project add/update` and `run start` through the *real* CLI → broker → runtime were not run, because they would write to the operator's production data (adding a project). They are verified only by SRC, the fake-broker CLI/desktop suites (UNIT) and the identical runtime code under RT-REAL. A disposable second Desktop (own socket and data root) would close this.
2. **Real provider behaviour**: no paid run was started; `runtimeVerified` is `false` for all four agents. Targeted scope is delivered to agents as a text preamble, so *how well a real agent honours the scope* is unverified.
3. > 6 MB canonical export through `limactl` stdio.
4. Update duration versus the CLI's 600 s request timeout on a very large repository; what the broker returns when `project update` outlives it.
5. Whether `dist` of the guest equals a fresh build of the audited source (source identity is proven, build identity is not).
6. The macOS adaptation is **not committed**: the audited implementation is a working tree state that can change without a version change. Pin by the patch fingerprints in §1.
7. Hash reproducibility for trees with relative symlinks that escape the project; behaviour with names containing a backslash (refused by the walker) and special files.
8. `SENTRY_IMPORT_INCLUDE_ALL` and `SENTRY_CLI_TRANSPORT` in the environment of whatever launches Desktop or the CLI.
9. The `toolchains` arm64 test failure (cause assumed from the assertion, not analysed).
10. Auto-update or reinstall behaviour of the Lima guest copy (`demo-source`, a manual copy) — the guest can drift from the host tree.

## 13. Recommended Nexus Nova → Sentry integration contract

1. **Transport.** Invoke only `sentry cli <cmd> --json` against the running Desktop. Scrub `SENTRY_CLI_TRANSPORT`, `SENTRY_CLI_PIPE_PATH`, `SENTRY_IMPORT_INCLUDE_ALL` from the child environment; set `SENTRY_CLI_CLIENT_NAME=nexus-nova`. Treat the macOS launcher and Desktop as an operator-managed prerequisite; never start, stop or reconfigure them.
2. **Preflight (each session).** `capabilities --json`: require `ok`, `cliContractVersion == 1`, `ipcProtocolVersion == 1`, `productVersion` in an allow-list (2.0.1), features `projectLifecycle`, `targetedExecution`, `retest`, `runDepth`, `asyncRunStart`, `runResultExport`. `agent list`: require every chosen agent `configured`; record `runtimeVerified`. Refuse to proceed on any mismatch (never silently degrade).
3. **Revision protocol (one candidate = one frozen revision).**
   * Serialize per project: one Nova candidate operation at a time; wait for no active run (`run list` non-terminal) before `project update`.
   * `project update <id> <abs-path>` → record `revisionId`. Do not assume the revision's hash from Nexus's own digest. Immediately `project revisions <id>`; require the new `revisionId` to be `current:true`, and record `contentHash`, `importedAt`.
   * **Never retry `project update` blindly** after an error or timeout: first list revisions and look for a new revision with the expected `contentHash`/`importedAt`.
   * Don't update when nothing changed (Nexus decides from its own diff); Sentry would still create a new revision.
   * Treat `sourcePath` as secret: strip it from anything stored or sent upstream.
4. **Run protocol.** Always pass `--revision <revisionId>` explicitly (it makes the target independent of later updates; an explicit current revision still uses the working copy with the integrity check). Targeted runs: `--mode targeted --paths <changed files>` where Nexus computes the list itself (git diff within the repository root, relative POSIX paths, deleted files removed, excluded folders and escaping symlinks removed, ≤100 paths, ≤500 chars each). Full runs: `--mode full`. Pass `--depth` only for non-retest runs. Use the non-`--wait` form and poll `run status`; do not rely on a long `--wait` over a single 600 s request.
5. **Uncertain starts.** Embed a unique correlation nonce in `--instructions` for every non-retest run; after `RUN_MAY_HAVE_STARTED`, `DESKTOP_TIMEOUT`, `DESKTOP_DISCONNECTED` or any non-zero exit without a `runId`, reconcile via `run list` + `run show` before any new start. Retests have no instructions channel: reconcile by project, findings and time. Never auto-retry a start (paid).
6. **Retest.** `--retest <run>:<finding>,…` alone (`--retest-with reporter|all`); no `--mode targeted`, `--paths`, `--instructions`, `--depth`, `--revision`. Ensure the current revision *is* the candidate to verify (update first) because a retest always follows the current revision. Do not call the broker directly.
7. **Result acceptance.** Fetch `run result <runId> --json` once the run is terminal. Accept only if `result.projectRevision.id == <requested revisionId>`, `result.projectSnapshot.projectRevisionId == <requested revisionId>` and, for targeted runs, `result.targetSpecs[0].snapshotId == result.projectSnapshot.id` and `includePaths` equals the requested list. Store `revisionId`, `contentHash`, `snapshotId`, snapshot `contentHash`; drop `sourcePath`. Treat `EXPORT_TOO_LARGE` as "result not retrievable by CLI" (a distinct, non-fatal outcome for the operator).
8. **Status mapping.** Exit 0 ok; 2 invalid argument (including bad target path — do not retry); 3 not found; 4 conflict (`ACTIVE_RUN_EXISTS`/`PROJECT_LOCKED` → bounded back-off; `PROJECT_COPY_DRIFT` → stop and alert; `RUN_MAY_HAVE_STARTED` → reconcile; `EXPORT_TOO_LARGE`); 6 execution failed; 7 partial; 8 cancelled; `SENTRY_DESKTOP_NOT_RUNNING` → hold. Terminal run states are `completed | partial | failed | cancelled`; Nexus must keep `partial` and `failed` distinct from "no findings".
9. **Sentry is advisory evidence.** It never replaces Nova's own verification; its findings enter Nova as untrusted tool output, bound to `(projectId, revisionId, snapshotId, runId)`.
10. **Open before approval:** close §12 items 1 and 6 first: (a) run `project add/update` and a fake-agent run through a second, disposable Desktop (own socket and data root) to exercise the production CLI/broker write path; (b) commit or tag the macOS patch so the implementation identity is stable. Until then the integration spec can rely on §§3–9 for revision semantics and must mark real-provider behaviour as unverified.

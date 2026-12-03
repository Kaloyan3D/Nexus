# Nexus Nova ↔ Sentry: Native VZ integration requirements and contract audit

Status: **audit only**. Nothing in Sentry was modified. Nothing was pushed or merged. Evidence is a read-only comparison of two local trees:

| Tree | Branch / commit | Role |
|---|---|---|
| `~/Projects/Sentry-macos-dev` | `dev/macos-lima-adaptation` `c054f1a` | the build the P1/P2 contract and tests were written and live-run against (Sentry 2.0.1 + Lima launcher) |
| `~/Projects/Sentry-native-vz-p3c-qualification` | `work/sentry-native-vz-p3c-qualification` `e6b4a82` | the current Native VZ branch available locally (P3-C qualification; P4 packaging is not present in any local tree) |

Both report `package.json` version `2.0.1`. **The Native VZ tree is not 2.0.1 plus a backend swap**: it carries newer upstream product changes (below). A Nexus approval of "productVersion 2.0.1" therefore cannot be assumed to describe it.

## 1. What the audit compared

`diff -r` of the Nexus-facing sources between the two trees (SAME = byte-identical):

| Source | Result | Meaning for Nexus |
|---|---|---|
| `packages/schemas/src/run.schema.ts` (run configuration, `RunRetestSchema`, `RETEST_MAX_FINDINGS = 12`) | SAME | retest run configuration is unchanged |
| `packages/run-engine/src/findings-by-revision.ts` (`project findings` document, per-agent retest verdicts) | SAME | verdict reading is unchanged |
| `packages/persistence/src/runtime-lease.ts` (5 s heartbeat, 20 s staleness) | SAME | ownership/liveness semantics unchanged |
| `packages/snapshot-engine/src`, `packages/project-manager/src` (import, content hash, revisions) | SAME | revision identity and hash algorithm unchanged |
| `apps/desktop/src/main/cli-server.ts` (broker) | SAME | CLI→broker protocol unchanged |
| `apps/cli/src/arguments.ts` | DIFFERS (+`--no-secrets`, +`project export-findings`; retest/revision/depth parsing untouched) | `run start` argument surface Nexus uses is unchanged |
| `packages/schemas/src/cli.schema.ts` | DIFFERS (+`project.export-findings`, +capability `findingsExport`, +error code `OPENCODE_PROVIDER_REFUSED`) | additive; one new error code needs classification (see 3.4) |
| `packages/evidence-pipeline/src/retest.ts` | DIFFERS (an ordinary run now gets the host's "Secrets in code" check added to its plan; retest path unchanged) | ordinary scans cover more; retests do not change |
| `packages/run-engine/src/index.ts` | DIFFERS (secrets check, stall-tail window, event secret redaction); `recover()` / `isFresh` logic unchanged | new run-time behaviour on ordinary runs; recovery semantics unchanged |
| `apps/runtime/src/runtime.ts` | DIFFERS (+`exportFindings`, +`secretsCheck`); `recover()` still only at host boot (`host.recover()` on startup) | the orphan-run limitation is **still present** |

## 2. Contracts Nexus can reuse unchanged (pending a smoke run)

These are identical in source, so the P1/P2 deterministic tests that encode them remain valid. "Unchanged" is a source statement; each still needs one real run on the Native VZ-backed CLI before it is called verified (section 5).

- **Envelope and commands**: `sentry cli <command> --json` with `schemaVersion: 1`; `capabilities`, `agent list`, `project list|add|update|revisions|findings`, `run start|list|show|status|result|cancel`.
- **Revision identity**: `project revisions` shape; `contentHash` with `hashVersion 2`; the expected-hash computation in `sentry-scope.cjs` (`expectedContentHash`, golden-vector validated against the real runtime in P1) depends only on the import view, which the two trees share.
- **Retest**: `run start <project> --retest <run>:<finding>,… [--retest-with reporter|all]`; runs full on the **current** revision; ≤ 12 findings; rejected with `--mode`, `--revision`, `--depth`, `--paths`, `--instructions`; `qaRun.configuration.retest = { who, items[{ n, findingId, sourceRunId, sourceAgentStackId, title, assignedAgentStackIds }] }`; verdicts only via `project findings` (`runs[].retest[{ n, findingId, title, verdict, details }]`) parsed from agent report lines `[passed|failed|inconclusive|not_run] Retest #n: …`.
- **Findings schema**: `FindingSchema` fields Nexus stores (agent, ids, category, severity, confidence, locations, evidence ids, reproduction steps, expected/actual behaviour, root cause, recommended fix). All free text stays untrusted.
- **Run status/result**: terminal statuses `completed | partial | failed | cancelled`; `run result` canonical export with `runtimeIdentity.adapterId`; asynchronous `run start`; asynchronous cancel.
- **Feature acceptance, repair, triage, ledger, owner task, budgets, escalation**: Nexus-internal; no Sentry contract involved.

## 3. What must be validated against the Native VZ release

### 3.1 Version and capability gate
`REQUIRED.productVersions` (sentry-contract.cjs) is an explicit approved list containing only `2.0.1`. The Native VZ build must report its real `productVersion` through the broker; adding it to the list is a deliberate change made **after** the validation run, never before. `cliContractVersion` and `ipcProtocolVersion` must still be `1`; `features.retest`, `targetedExecution`, `runDepth`, `runCancellation`, `asyncRunStart`, `runResultExport` must be present. `findingsExport` is new and **not required**.

### 3.2 Executable pinning
The adapter pins an absolute path and an optional SHA-256 and an allowlisted basename. A P4 production package changes where the launcher lives and what it is called. The composition root must supply the packaged launcher path, its digest set and allowed basenames; nothing in Nexus assumes a source-tree `./sentry`.

### 3.3 Import location and permissions
`project add|update` takes an absolute directory Nexus materializes under `importRoot`. The Lima harness satisfied "the runtime can read it" through a read-only home mount. How the Native VZ runtime reads a host directory (shared directory, copy through the broker, vsock streaming) must be confirmed, including: file modes survive (the executable bit is part of Nexus's import identity, not Sentry's hash), symlinks inside the import are handled as in P1, and the directory is read only after Nexus finished writing it. `importRoot` is configuration; no path is hard-coded.

### 3.4 Error classification
`interpret()` treats an unrecognized error code on a **mutating** command as *uncertain* (hold), never as "did not happen". `OPENCODE_PROVIDER_REFUSED` is new. Required: determine whether it can be returned by `run start` / `run start --retest`, and whether the run row can exist when it is. Only if it is proven to mean "nothing was created" may it join `DEFINITE_NOT_DONE`. Until then it is correctly a hold.

### 3.5 Ordinary scans now include a secrets check
Every ordinary production run gets an additional host-added check; `--no-secrets` turns it off. Nexus does not express `--no-secrets` and will not (more coverage, never less). Required: confirm `run result` for such a run still passes `validateRunResult` (configuration shape, agent coverage, `completed` with all wanted agents finished) and that the added check does not change the run's `status` aggregation, the Fast/Full depth meaning, or run duration enough to violate the monitor deadlines.

### 3.6 Runtime-side import configuration probe
`SENTRY_IMPORT_INCLUDE_ALL` changes the revision hash version. The verifier needs a *backend-supplied* answer from the runtime's own side (`createRuntimeProbe({ readEnvironment })`); the Lima implementation (`createLimaRuntimeProbe`) is a labelled development adapter. The Native VZ backend needs its own `readEnvironment` (e.g. a broker/runtime query). Until one exists the verifier correctly refuses to run (`RUNTIME_CONFIG_UNVERIFIED`); every `hashVersion` is additionally checked in each result.

### 3.7 Transport limits
`EXPORT_TOO_LARGE` (6 000 000-byte single-response bound) was observed on the stdio runtime transport. The vsock transport may bound differently. Nexus keeps its own 6 MB canonical limit and treats a larger or inaccessible result as `evidence-unavailable`; confirm the real error code and that no partial JSON is returned as success.

### 3.8 Orphaned runs and VM lifecycle
See `SENTRY-ORPHAN-RUN-RECOVERY-PROPOSAL.md`. Nexus never edits Sentry's database and never force-unlocks a project. Native-VZ-specific points: a VM pause, host sleep or VM stop makes the owner's heartbeat go stale while the owner may still be alive; any reaper must be safe against that.

### 3.9 Real agent behaviour for retests
All retest verdict lines in P2 live runs came from a **test-only deterministic agent wrapper**. A real model must emit `[passed|failed|inconclusive] Retest #n:` lines; absent or malformed lines become `cannot_tell` (already the safe path). One real-provider retest is required before the retest path is called verified in production.

## 4. Lima-specific dependencies in the Nexus repository

| Where | What | Status |
|---|---|---|
| `config/nexus/sentry-integration.cjs` `createLimaRuntimeProbe` | `limactl shell … sh -c` environment probe | **dev-only adapter, labelled**; nothing in the verifier/ledger/repair/acceptance calls it; backend-neutral `createRuntimeProbe` added |
| `config/nexus/sentry-cli.cjs` | `LIMA_HOME` was in the default child-environment allowlist | **removed**; backend variables are passed only by explicit `passThrough` (never `SENTRY_*`) |
| `config/nexus/sentry-cli.cjs` `ENV_SCRUB_NOTE` | names `SENTRY_LIMA_INSTANCE` | denylist entry for a Sentry-owned variable (kept: a P1 test asserts it); not a dependency |
| `tests/live/NexusNovaSentry.Lima.mjs`, `tests/live/NexusNovaSentry.P2.Lima.mjs` | VM instance name, `limactl`, guest paths, `SENTRY_LIMA_INSTANCE`, read-only home mount, test-only guest runtime entry, `SENTRY_B` | live harnesses, **Lima only, outside the production lane**; kept as evidence, not as the integration |
| `tests/NexusNovaSentry.Core.Tests.cjs` | one probe test for the Lima adapter | preserved (P1) |

A guard test (`NexusNovaSentry.P2.Core`, group 6) now fails if the contract, scope, policy, triage, ledger, verifier or repair modules mention Lima, `limactl`, a VM name, `ssh`, a loopback address, a guest path, or if the integration module mentions Lima outside the labelled adapter.

## 5. Required validation before any "verified" claim

1. `capabilities` against the Native VZ-backed CLI satisfies the contract (with the new product version recorded as an explicit approval).
2. Golden-vector revision hash: Nexus-computed `expectedContentHash` equals Sentry's `contentHash` for the same directory, including a symlink case and an excluded-directory case.
3. Mode-only import: same content hash, different executable bit → Sentry accepts the update and records a new revision (or refuses explicitly); Nexus's behaviour for each is already tested (new revision bound; non-recorded → hold).
4. Clean full scan, defect scan, targeted scan on a repaired candidate, final full scan: results pass `validateRunResult`.
5. Retest end to end through the real CLI: `--retest` on the current revision; exact item set; verdict read from `project findings`; `--retest` with `--revision` refused by the real parser.
6. Ambiguous start after connection loss for both `run start` and `run start --retest`: exactly one run exists afterwards (reconciled by nonce / by exact retest item set) or the effect is held; never two.
7. Partial and failed agents on a real multi-agent run: not usable evidence. (The P2 Lima live run left this inconclusive: see the P2 report, NOT RUN list.)
8. Oversized canonical result: `evidence-unavailable`, nothing ingested.
9. Orphan scenario on the Native VZ lifecycle (owner killed, owner paused, owner alive): matches the acceptance criteria of the orphan proposal.
10. One real-provider retest with real verdict lines.
11. Controller crash/restart during each external effect (`project add|update`, `run start`, `run start --retest`, `run cancel`) with the real CLI.

## 6. Exact steps to resume live integration once Native VZ is available

1. Obtain the packaged Native VZ Sentry (launcher path + SHA-256 + `productVersion`), and a disposable data root. Do not point at an operator project or the operator's data root.
2. Write a backend adapter in the *test harness* (not in `config/nexus`): `createRuntimeProbe({ readEnvironment })` for the Native VZ runtime; the launcher path/digests for `createSentryCli`; an `importRoot` the runtime can read; optional `passThrough` names.
3. Copy `tests/live/NexusNovaSentry.P2.Lima.mjs` to a backend-neutral harness, replacing only: instance/VM startup and cleanup, the test-only deterministic fake-agent injection (the marker-findings wrapper and the retest report-line wrapper must be re-expressed for the Native VZ runtime's test hooks), the fault-injection hook, and the probe. The scenario bodies (LP1–LP13) are backend-independent and should not change.
4. Run the section 5 list. Record every result with its Sentry commit/version and launcher digest. Anything not run is recorded NOT RUN.
5. Only after 1–11 pass: add the Native VZ `productVersion` to `REQUIRED.productVersions` in one reviewed commit, rerun the whole production lane, and then (and only then) reassess the production gates. The overall integration remains **not production-ready** until a real end-to-end validation against the Native VZ-backed Sentry CLI has passed.

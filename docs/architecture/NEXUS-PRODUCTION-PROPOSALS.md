# Nexus production: proposals awaiting the owner (D4, NX-01A, D5, D6, D7)

2026-12-02, branch `work/nexus-production-readiness`. **Proposals only.** No production authority, public CLI contract, task-state transition or
admission rule described here is implemented until the owner approves it.

## D4 — NX-03 production activation and NX-04 public Nova CLI

### What exists (audited)

| Piece | State |
|---|---|
| Controller, Task API | One Controller per installation; the shared Task API already has the complete lifecycle: `novaLifecycleStart/Status/Resume`, `novaFindings`, `novaGate`, `novaDecide`, `novaTimeline`, `novaCancel`, hold inspection and resolution |
| Activation | `nova-activation.cjs` accepts only an expiring, host-bound record with `environment: development` (0600, owner-checked). Nothing else turns Nova on |
| Composition | `config/nexus/dev/nova-dev-composition.cjs` builds Foundation, router, strategies, shell, Sentry connector and budgets, and it also builds the simulated/intercepted/benchmark modes |
| IPC | Authenticated local transport (`ipc.cjs`): a Unix socket in a private per-user directory, a per-generation capability file (0600), mutual HMAC handshake. Principal: local owner with `tasks:read` only. Operations: the v1 task subset, **no Nova lifecycle operation**. **Windows named pipe not implemented** (reported unavailable) |
| CLI | `scripts/nexus-cli.cjs`: v1 subset over IPC (`host status`, `modes`, `status`, `result`, `wait`, `continue`, credentials, workspace), no Nova command |

### NX-03 proposal

1. **Production activation record.** `<data>/nexus/nova-production.json` (0600, owner-only, not a symlink), written only by
   `nexus nova enable` (an interactive, local, owner action; refused without a TTY and while a development record is active). Fields: `environment:
   'production'`, `installationId` (bound to the canonical data root), `hostBinding` (machine identifier), `configDigest` (digest of the validated
   production configuration), `createdAt`, and **no expiry** (it is revoked with `nexus nova disable`). Development records keep their expiry and
   stay development-only; the two are never accepted at the same time; a benchmark composition can never read the production record.
2. **Production composition** `config/nexus/nova-production-composition.cjs`: the same Foundation, router, Simple/Complex/Parallel, N01–N04,
   reviewer, lifecycle, completion gate, Sentry desktop connector and settlement code as development, **assembled from validated configuration
   only**:
   - routing from the Model Registry (roles, strict provider selection, no fallback);
   - budgets from a production budget policy (D5), never from benchmark profiles;
   - checks configured per workspace (`.nexus/checks.json` or the registered workspace's settings), never the development smoke check;
   - no fake verification evidence: simulated/intercepted modes and the scripted doubles are not importable from it (an isolation test, like
     the existing one for N03 modules);
   - the platform sandbox: macOS Seatbelt shell (NX-06); Windows: the DSH ACL restricted-token runner plus a Job Object (to be qualified);
     anything else fail-closed (`bash` denied).
3. **Ownership and lifecycle.** One authoritative host per installation through the existing installation ownership (the IPC server already
   starts only for the owner). `nexus host start` starts it detached and waits for readiness (`hello` over IPC: protocol, generation, Nova
   `production|off`, Sentry connector readiness); a second start finds the running host (discovery file + handshake) and returns it. `nexus host
   stop` asks the Controller to drain: no new admission, live sessions cancelled (confirmed or held), background jobs killed, journals flushed.
4. **Crash recovery** is the existing durable-journal recovery (held effects, N03 repair recovery, lifecycle stepper), run at every start
   before admission reopens. Readiness reports what was recovered and what is held.
5. **Separation**: production data root and settings; the development composition stays for development and benchmarks; a test enforces that
   the production composition imports nothing from `config/nexus/dev/`, `tests/` or benchmark modules.

### NX-04 proposal: public contract `nexus.nova-cli/1`

All commands: `--json` (default when stdout is not a TTY) prints one JSON document `{ "contract": "nexus.nova-cli/1", "ok": true, "data": … }`
or `{ "ok": false, "error": { "code", "message", "retryable", "details" } }`; exit codes extend the existing table (0 ok, 2 usage/input, 3 host
unavailable, 4 refused/forbidden, 5 rejected, 6 incomplete/held, 8 internal).

| Command | Task API operation |
|---|---|
| `nexus host start \| status \| stop` | ownership, `hello`, drain |
| `nexus nova submit --workspace <dir> (--prompt <text> \| --prompt-file <file.md> \| --stdin) [--feature <id> \| --standalone \| --new-feature] [--conversation <id>] [--idempotency-key <k>]` | `novaLifecycleStart` (the complete lifecycle: classification, routing, N03, review, Sentry, gate) |
| `nexus nova status <feature-id> [--task <task-id>]` | `novaLifecycleStatus` (feature phase, completion, plan items, tasks) |
| `nexus nova events <feature-id> [--since <seq>] [--follow]` | `novaTimeline` (hash-chained journal + ledger projection) |
| `nexus nova result <feature-id>` | final candidate, accepted evidence (N03, review, Sentry), completion decision |
| `nexus nova cancel <feature-id> [--task <id>]` | `novaCancel` (confirmed or held, never assumed) |
| `nexus nova gate <feature-id>` / `nexus nova decide <feature-id> --gate <id> --decision-file <f>` | `novaGate` / `novaDecide` (operator, with operator presence as today) |
| `nexus nova resume <feature-id>` | `novaLifecycleResume` (after a host restart) |

- **Identifiers**: `featureId`, `taskId`, `submissionId`, `conversationId` (all existing, stable across restarts).
- **Idempotency**: `--idempotency-key` defaults to a digest of workspace + prompt + conversation; a repeat returns the same feature/submission.
- **Authorization**: new IPC capabilities `nova:submit`, `nova:read`, `nova:cancel`, `nova:decide`, granted to the authenticated local owner;
  operator decisions keep operator presence. Workers never reach IPC (sandbox denies sockets and the capability file is under the data root).
- **Windows**: the named-pipe transport with an owner-only ACL must be implemented (named in the IPC contract already); until then the CLI
  reports `HOST_UNAVAILABLE` on Windows. **Release blocker for Windows.**
- Compatibility: the existing v1 commands keep their syntax and codes.

**Decisions needed:** (a) the production record and `nexus nova enable/disable` as the only activation path; (b) the contract and the four
new IPC capabilities; (c) implementing the Windows named pipe in this release.

## NX-01A — Failed feature task recovery

**Today.** A task that ends failed (`EXECUTION_FAILED`, `N03_REPAIR_LIMIT`, `TASK_VERIFICATION_FAILED`, …) keeps `FEATURE_TASKS_OPEN` true for
ever. The ledger already has `task_abandoned` (causes `repair-cycle`, `operator`), and the gate already ignores abandoned tasks; but only an
operator can abandon, and nothing links new work to the failure.

**Proposal.**
1. A **recovery task**: the lifecycle (Controller) submits one new task for the failed task's submission, with the same request, the failed
   task's history as Controller instructions (its failure code, the last verification findings), the same budget envelope and role pins.
   Ledger record `task_recovery_linked { failedTaskId, recoveryTaskId, cause }`.
2. Eligible failures only: execution failure, N03 repair limit, verification failure. **Never** for candidate-integrity failures,
   uncertain/held effects, unsettled authorization or an exhausted feature budget (those stay as they are).
3. Bounded: one recovery per failed task, two per feature (configurable down, not up without the owner).
4. When the recovery task is **accepted** (fresh N03, review and Sentry), the Controller appends `task_abandoned { cause:
   'superseded-by-recovery', by: recoveryTaskId }` for the failed task: a new cause, accepted by the reducer **only** when an accepted recovery task
   is linked to that failed task. History is kept; nothing is deleted or force-accepted.
5. The failed submission's plan items are delivered and verified by the recovery task like any item (the gate already derives states from
   accepted candidates); the item records which task verified it.
6. Workers and reviewers have no operation on it; a user can disable automatic recovery per feature.

**Decision needed:** the new ledger cause and record (an authoritative transition), automatic vs. user-confirmed start, the bounds.

## D5 — Budget accounting: implemented; numerical defaults proposed (NOT active)

**Implemented** (approved architecture): four carved dimensions next to requests and the overall tokens bound: `uncachedInputTokens`,
`cachedInputTokens`, `cacheWriteTokens`, `outputTokens` (reasoning recorded on its own, as part of output). Each request reserves its upper bound
in every class; settlement charges the provider-reported counts; a report without the split charges all input as uncached; unknown or
uncertain usage is charged in full in every class; child scopes get proportional, floored shares; budgets and journals without class limits
replay unchanged. No pricing or allowance conversion is assumed. Tests: `NexusNovaBudgetClasses`.

**B1 replay** (`tools/d5-b1-replay.cjs`, evidence `docs/architecture/evidence/d5-replay/`): the 21 recorded Nova trials (worker, classifier,
orchestrator; the reviewer never ran in B1).

| Observed per trial | max | largest trial |
|---|---|---|
| requests | 117 | tutanota rep 3 |
| uncached input | 187,752 | tutanota rep 3 |
| cached input (cache reads) | 13,463,250 | tutanota rep 3 |
| cache writes | 0 (not reported by this provider) | — |
| output (incl. reasoning) | 51,685 | qutebrowser rep 3 |
| input of one request | 172,888 | tutanota rep 3 |

**Proposed per-task defaults** (one task, before N03 repair headroom):

| Dimension | Proposed | Basis |
|---|---|---|
| requests | 160 | max 117 + margin |
| per-request input reservation | 200,000 | max single request 172,888 |
| per-request output reservation | 32,768 | the worker's output cap |
| uncachedInputTokens | 450,000 | max 187,752 + one reservation (200k) + margin |
| cachedInputTokens | 20,000,000 | max 13.46M + one reservation + margin |
| cacheWriteTokens | 1,000,000 | none observed; bounded, never unlimited |
| outputTokens | 120,000 | max 51,685 + one reservation + margin |

Replay: the proposal **admits 21/21** trials. For comparison, a flat 3M per class refuses **9/21** (every large SWE-bench Pro trial, at
request 36–62, on cached input). Not covered by B1 and so not yet calibrated: the reviewer (one request per verification, about 60k input and
12k output), N03 repair attempts (carved from the same task budget, so a large task that needs a repair may exhaust it: an explicit,
bounded refusal), Sentry runs (their own budget), conversation-brief overhead.

**Decision needed:** approve these numbers (or others) before they become the production default; nothing changes until then.

## D6 — Windows worker confinement (NX-06)

**Finding (source audit; no Windows machine was available, nothing ran on Windows).** Nova's worker shell exists only on macOS (Seatbelt).
On Windows it is denied (fail closed), and so is PowerShell (`tool-pwsh` is enabled for Windows in the preset, but Nova's gate allows only
`bash`). DSH ships a Windows backend, `dsh-sandbox-windows-acl` (restricted token with a capability SID write allowlist, plus Job Objects in
`dsh-win32-process`). Its own documentation states that **writes are restricted; reads, network and process visibility are not**. Using it
as Nova's Windows boundary would weaken the boundary macOS enforces (no reading of user data or the Controller's data root, no network),
which the owner ruled out.

**Options.** (a) An AppContainer launcher (no capabilities: no network; file access only through explicit ACL grants to the workspace and
temp directory) plus a Job Object with `KILL_ON_JOB_CLOSE` and no breakaway: matches the macOS boundary; needs Win32 API work and Windows
qualification; (b) DSH's restricted-token backend plus Windows Firewall rules per process and read-deny ACEs: complex, partial; (c) keep the
Windows shell denied for this release (workers edit files; no command execution), and say so.

**Recommendation:** (c) for this release candidate, (a) as the follow-up. **Decision needed.** In every option, the IPC named pipe for the
CLI on Windows is a separate missing piece (D4).

## D7 — N03 deterministic checks run the candidate's code unsandboxed (NX-14, P0)

**Finding.** `verification.cjs` runs the catalog's check commands (`npm test`, `go test`, the smoke check, …) in a materialized copy of the
candidate **with the host's privileges** (only the environment is reduced: PATH, a temporary HOME). The candidate's code is written by the
worker, so test code can read the user's home, Nexus's own data root (journals, settings, credential stores), use the network and connect to
local sockets (including the Sentry broker, which has no peer authentication and accepts provider-key writes). The worker sandbox is
bypassed through verification. The module states it ("there is no new sandbox"), so it is a known limitation, not a regression; it is a
production blocker.

**Proposal.** Run every deterministic check under the same platform confinement as the worker: on macOS the Seatbelt profile of
`nova-shell.cjs` with the materialized copy as the writable workspace (network denied, user data and protected roots unreadable, setsid/setpgid
denied, its process groups ended and confirmed before the result is recorded); where no confinement exists (Windows, Linux) checks that execute
candidate code are refused (fail closed) unless the operator explicitly authorizes unconfined checks per installation. Consequence: checks
that need the network (module downloads) fail unless the dependencies are present or a configured read-only cache is authorized (NX-06).

**Decision needed** (it changes what verification can run).

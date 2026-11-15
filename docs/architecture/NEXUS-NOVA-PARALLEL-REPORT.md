# Nexus Nova Parallel — one orchestrator, several concurrent workers, one integration owner (roadmap P6)

Branch `work/nova-parallel`, based on the approved Complex commit `fe2634af`. Local commit, **not pushed, not merged, not enabled**.
Parallel is an **internal strategy**: it is not a public mode (the public product will expose only "Nexus Nova", which later chooses Simple, Complex or Parallel itself).
Sentry (S01), automatic strategy selection, the unified frontend and the canaries (S03) are **not started**.

> **Addendum (reliability hardening):** the held-task, reviewer, blocked-turn and regression-gate items raised in review are reported in `NEXUS-NOVA-PARALLEL-HARDENING-REPORT.md`. This report is otherwise unchanged and still records the first lane's timeout (§11).

## 1. What was asked, and what this package is

Build real Nova Parallel on top of the approved Complex package: an explicit task DAG; one Controller-owned orchestrator coordinating several workers that really run at the same time; each worker with a stable identity, its own authorized workspace, its own N02 budget scope, a registry-routed model and a durable execution history; trusted integration of the workers' results with conflict detection; the **integrated** candidate verified by N03 (a worker's success is never task completion); safe recovery, cancellation, budgets and host fencing; OpenCode Go models only, behind the provider-neutral registry; real validation; measurements; documented verdict.

This package adds, and only adds, the coordination of many workers:

| Piece | File | What it is |
|---|---|---|
| Task DAG, plan schema, scheduling rules | `config/nexus/parallel-dag.cjs` | pure functions |
| Isolated worker workspaces, exact bases, change-set artifacts | `config/nexus/worktrees.cjs` | filesystem, content-addressed, write-once |
| The integration owner and the guarded publish | `config/nexus/integration.cjs` | deterministic import, conflicts, publish with rollback |
| The Parallel driver | `config/nexus/nova-parallel.cjs` | plan → budgets → concurrent workers → integrate → assess → publish |
| Shared orchestrator client | `config/nexus/nova-orchestrator.cjs` | the Complex orchestrator call path, **extracted unchanged** |
| Foundation wiring | `config/nexus/nova-foundation.cjs` | the `nova-parallel` trusted-composition kind, gate, verify gate, status, cancel |
| Adapter extension | `config/nexus/nova-simple.cjs`, `nova-shell.cjs` | isolated worker bindings (see §5) |

## 2. Roadmap and ancestry check (done before any code)

* `git merge-base --is-ancestor fe7f5dc5 fe2634af` and `3d2a8362 fe2634af`: both true; `work/nova-parallel` was created from `fe2634af` with a clean tree.
* Roadmap P6 `Depends on` P5 and per-platform worktree isolation. P5 is the approved Complex package. "Per-platform worktree isolation" is P02: decided in §4 (isolated **copies**, not git worktrees), implemented for macOS, and **fails closed** wherever the confined shell is not available (Linux/Windows), exactly as Complex.
* P01 (acyclic plans, deterministic ready order, concurrency and budget, transitive failure, recovery; start with two active workers) → `parallel-dag.cjs` + driver; default `maxConcurrent` is **2**, hard cap 4. P02 → `worktrees.cjs`. P03 (one integration owner, deterministic import/conflict handling, origin/digest validation, reverify and review of the integrated snapshot, compare destination state before publish, interrupted merge, conflict, stale base, dirty destination, duplicate artifact, saturation, partial cancellation) → `integration.cjs` + driver; every named test case exists (§9).
* Package IDs are not renumbered; no dependency was changed. S01 and S03 remain after strategy selection and the frontend, as recorded in the roadmap's approved-changes section.

## 3. What was reused, and what was not touched

Reused as is: N01 journal (per-task, hash-chained, CAS on revision and attempt revision, intent → outcome effects, uncertain → held), N02 admission (per-request permits, hierarchical carved budgets), N03 snapshot / deterministic checks / independent reviewer, N04 Controller lifecycle and the journal-enforced completion policy, the shared Task API (no new client-visible field; the strategy, topology, routes and node budgets are **not** request fields — every one is refused with `USAGE`), the EMv2 Muse worker (one session per node, bound by the Nova Simple adapter: per-request N02 admission, default-deny tool surface, OS-confined shell), the Complex orchestrator (its call path was moved into `nova-orchestrator.cjs`; the 14 Complex test groups pass unchanged), the provider-neutral role registry (`REQUIRED_ROLES.parallel` already existed and validates: orchestrator, primaryWorker, secondaryWorker, reviewer; **no registry change**).

Extended, narrowly:

* `nova-simple.cjs`: `bindSession` accepts an **isolated** worker workspace (§5). Without the new `isolatedRoots` option nothing changes: Simple and Complex bind exactly as before (`isolationAvailable()` is false). Shell operations are now keyed by session so one worker's turn end cannot settle another worker's commands. Shell effects also record the worker's `agentId`.
* `nova-shell.cjs`: the private temp directory is keyed per binding (per worker session for isolated workers, per task otherwise).
* `nova-foundation.cjs`: the `nova-parallel` kind (gate, submit budgets, run dispatch, readiness/publish gate in `verify`, per-worker agent rows, cancel of several live sessions, `dataRoot` in the host facade).
* `tests/lib/FakeDshAgent.cjs` (tools: nested write, edit, delete, chmod, symlink) and `tests/lib/NovaSimpleDevHost.mjs` (a Parallel composition, rendezvous barriers in the scripted model, timestamps, a fixed-plan control for live A/B). Test-only.

Not touched: the Muse engine, DSH, the shipped host plugin (the shipped host still has no Nova at all), the installed app, the registry document, Sentry, credentials handling.

## 4. Design decisions

**Authority split (unchanged principle).** The orchestrator plans and assesses; the workers edit files in their own copies; **only the Controller** integrates, publishes, records evidence, verifies and completes. A worker has no path to the journal, to another worker's directory, to the task workspace or to the integrated tree. The orchestrator's output is JSON that a strict parser turns into a plan or a decision, or refuses.

**P02 decision — isolated copies, not `git worktree`, not DSH worktrees.** A `git worktree` shares the object database, refs, config and hooks with the destination repository (the roadmap's explicit denies), needs a repository at all, and cannot represent "the integrated state so far". Each worker therefore gets a **plain directory** materialized from content-addressed blobs of an exact base tree: no `.git`, no links, no hooks, no shared mutable state. DSH's experimental worktree support was not evaluated or used (no DSH child activation is involved). Policy: regular files and their executable bit; `.git` segments, a top-level `.ai-harness` and a top-level `node_modules` are excluded; **symlinks, special files, non-NFC/unsafe paths, case-insensitive collisions, oversized trees are refused with a typed reason** (never silently dropped). A workspace relying on installed dependencies is therefore not supported in this version.

**The DAG.** The plan is `{summary, nodes:[{id, title, brief, dependsOn, paths, weight}], acceptance, risks}`: ≤ 6 nodes (host default 4), ids `[a-z][a-z0-9-]{0,23}`, ≤ 5 dependencies per node, acyclic (Kahn), declared paths relative/POSIX/no `..`/no VCS state, weight 1–3. Anything else is refused, never repaired; extra fields (a command, a budget, a route, a verdict) are dropped. Scheduling is a pure function: a node is ready when every dependency is **integrated** (not merely finished: a dependent starts from a copy that already contains its dependencies' results); ready nodes are taken in (depth, id) order up to `maxConcurrent`; nodes whose declared paths overlap are **never active together** (path locks), which removes predictable conflicts; undeclared paths claim nothing and rely on conflict detection. A failed, conflicted or blocked node blocks only its transitive dependents.

**Concurrency.** Each node is an independent async session on the shared DSH host. The run measures the real overlap (peak live sessions and a per-node timeline).

**Identity, budget, route, history per worker.** Identity `worker-<node>`; the engineer scope is the **worker pool** (carved from the controller root at submit) and the driver carves one child scope per node out of it after the plan, split by weight (child ≤ pool ≤ root, enforced by N02; a pool too small to give every node one request is refused before any worker starts). The route comes from the registry role (`primaryWorker` for a node others depend on or the heaviest, `secondaryWorker` for leaves). History: per node attempt an `agent-session` effect (intent before any session exists, outcome after), a trusted `parallel-node-result` observation, a trusted `parallel-integration` observation; per run `parallel-baseline`, `orchestration-plan`, `orchestration-decision`, and one `workspace-publish` effect.

**Integration (one owner).** A worker's result is a **change set computed by the Controller** from the worker's directory against the exact base it was given (the worker's own claims are not an input), stored as a write-once content-addressed artifact whose digest is in trusted evidence. Import is judged against the current integrated tree and is **all-or-nothing per change set**: added/modified/deleted paths apply, converge (identical result, no-op) or conflict (`add-add`, `modify-delete`, `delete-modify`, overlapping text, binary, `file-directory`, `case-collision`, `mode`, `base-unavailable`). Two edits to *different* regions of one text file merge by `git merge-file` (clean merges only); the merge is disclosed to the orchestrator and recorded. A conflict is never overwritten: the conflicting node is **re-run once** from the current integrated tree (its second session, paid from its own scope, told what conflicted) or, if it conflicts again, the run stops with `INTEGRATION_CONFLICT`, nothing published, the loser's directory quarantined.

**Publish.** The task workspace is untouched until the integrated tree is accepted (the orchestrator assesses the integrated result first). Publish requires the workspace to still be **exactly** the baseline the run started from (stale base / dirty destination → refused before any write, the user's edit survives), re-verifies each path just before touching it, writes through temp file + rename, **rolls back** an in-process failure to the exact baseline, and verifies the result against the integrated tree. A crash mid-publish cannot be rolled back by code: the durable `workspace-publish` intent makes it an uncertain, **held** effect and the destination is classifiable as baseline / partial / integrated from the recorded digests.

**Verification stays independent.** N03 captures the *published task workspace* and verifies it with the same deterministic checks and independent reviewer as every strategy. `verify` is available only when a trusted `ready` decision for the **exact integrated tree** exists *and* a `workspace-publish` effect succeeded with that tree; a task whose workers all succeeded but whose integration or publish did not finish has nothing to verify.

**The orchestrator is event-driven.** Two decision points per run: `plan` (before any worker exists) and `assess` (after every node is integrated, before publish). No per-node supervision, never called while a worker runs (asserted in the deterministic and real-host suites).

## 5. Security boundaries

* **Isolated worker binding (adapter).** `bindSession({isolated:{root}})` requires a trusted `isolatedRoots` composition; the directory must be a real directory (not a link) **strictly inside** such a root, unrelated to the task workspace, to every protected root (Controller state) and to every other live worker; one live session per worker identity; never mixed with a task-workspace session. The N02 binding (workspace identity, budget scope, route) is the task's; only the files the tools may touch differ. Tool confinement follows the binding (`toolVerdict` on the worker's own root): sibling workers, the task workspace and Controller state are `path-outside-task-workspace`.
* **Shell.** Unchanged macOS Seatbelt confinement, now per worker (own workspace, own private temp directory). Linux/Windows fail closed. Verified live on the real host: a worker cannot read a sibling worker's directory through the shell.
* **Gates.** `nova-parallel` needs a configured driver with `run` and `readiness`, a Simple adapter composed for isolation, all EMv2 session ports, a trusted workspaces root that overlaps neither the task workspace nor Controller state (checked by the run itself), and the protection attestation. Each missing piece refuses with `REQUIRED_CAPABILITY_UNAVAILABLE` and no provider contact. The kind is trusted composition: not a request field, not an environment marker.
* **Credentials.** Nothing about credentials changed. The live campaign reads the key from the process environment only, never prints or writes it, scans its evidence for it.
* **Dependencies.** The only process Parallel itself starts is the fixed `git merge-file` text merge (no repository, no hooks, `HOME` and config neutralized, 10 s timeout); a source scan test pins that no other process, network or provider path exists in the Parallel modules.

## 6. Fail-closed behaviour

| Situation | Result |
|---|---|
| plan is prose / truncated / cyclic / unknown dependency / too many nodes / unsafe path | `ORCHESTRATOR_INVALID`, no worker, no node scope, workspace untouched |
| plan call refused (budget) | `ORCHESTRATOR_REFUSED`, `providerContacted:false` |
| plan call outcome ambiguous | uncertain → task **held**, never retried |
| pool too small for the plan | `BUDGET_INVALID` before any worker (the paid plan is kept) |
| workspace has a symlink / special file / oversized tree | `WORKSPACE_UNSUPPORTED` before any model call |
| a worker fails (error, refused request, exhausted scope) | that node `failed`; dependents `blocked`; independent nodes finish; `PARALLEL_INCOMPLETE`; nothing published |
| a worker's session setup fails before the prompt | confirmed non-start → node failed (never an uncertain effect that holds the task) |
| a worker's turn outcome is unconfirmed | effect uncertain → task **held**, nothing re-run |
| a worker creates a symlink / too many files | its result is unusable → node failed |
| an artifact is lost or tampered with | that node's result is superseded by an `unusable` record and the node may re-run within its bound; the run goes on |
| conflict | re-run once on top of the winner; second conflict → `INTEGRATION_CONFLICT`, nothing published |
| assessment invalid / unavailable / refused | `ORCHESTRATOR_INVALID` / `_UNAVAILABLE` / `_REFUSED` with `workerFinished:true`; workers **not** restarted; a later run asks again |
| assessment says `abort` | final, idempotent (not re-asked); workspace untouched |
| assessment ambiguous | uncertain → held |
| destination changed (edited or added file) | `DESTINATION_CHANGED` before any write; refused on later runs before any work; the user's edit survives |
| publish fails in-process | rolled back to the exact baseline (`failed`); at most 2 attempts |
| publish rollback incomplete | uncertain → held |
| host superseded | `HOST_NOT_READY` / refusal; a host superseded mid-run ends in an error without assessing or publishing |

## 6b. The minimum Complex reassessment limitation — decision

The limitation recorded in the Complex report is: an invalid orchestrator assessment *after the worker finished* leaves the task unverifiable, because `run` refuses a second worker start and offers no re-assess path. **It does not block Parallel**, because Parallel's assessment is a separate, resumable stage by design: nodes that completed are never restarted, an invalid assessment is not recorded and can be asked again within the orchestrator's own budget scope (every call that ran stays charged), a recorded decision is reused (never bought twice), `abort` is final. This is tested deterministically (`prose`, unknown decision, HTTP error, `continue` — each then succeeds on re-ask with **zero** worker restarts) and on the real host. **Complex itself was deliberately left unchanged** (its behavior and tests are part of the approved package); the same mechanism can be ported to Complex as a small, separate change if wanted.

## 7. Recovery, interruption, cancellation

Every journal step has a deterministic op key; the journal is the authority and the integrated tree is **rebuilt** from the baseline manifest and the recorded integrations (each checked against its recorded digest), never trusted from disk.

* Crash **before any worker** (after baseline, plan call, plan record, budgets, node-before-intent): the task is runnable; a persisted plan is reused, an unpersisted one is bought again (disclosed, charged); an orphaned directory is removed.
* Crash **with a live session** (after intent, bind, turn, before settle): N01 holds the task; nothing is re-run, re-contacted or completed; the worker directory is kept (quarantined); two live workers are both held.
* Crash **after a node settled** (settle, capture, result, integration record, integration): the node is **not** restarted; its result is captured from the retained directory or reused from the durable artifact; integration continues.
* Crash around the **assessment**: a recorded decision is reused; an unrecorded one is asked again (both calls charged).
* Crash around **publish**: before the intent → resumes; intent / first / middle / last write → held with the destination classifiable as `baseline` / `partial` / `integrated` from the recorded digests; before settle → held with the destination fully integrated; after publish → idempotent.
* Cancellation: a stop is honoured during planning (nothing starts), **delivered to every live worker**, between nodes, during the assessment (the valid decision is recorded, nothing is published, a later run reuses it) and before publish. A confirmed stop leaves the task runnable and retries the stopped nodes once; an unconfirmed outcome holds. A partial stop keeps every finished node's integrated result and re-runs only the stopped ones.
* Real process: a SIGKILL of the whole real DSH host while two real worker sessions are live (§10-F).
* **Still open (unchanged from Simple/Complex):** a *held* task cannot be resolved or cancelled in this version, so a crash with a live worker ends that task's progress; there is no orphan cleanup of quarantined worker directories.

## 8. Cost and overhead model

Orchestrator calls: exactly **2** per successful run (plan, assess), +1 per re-asked assessment, bounded by its own scope; none while a worker runs. Orchestrator output cap 12288 (a plan holds several briefs). Worker cost is the sum of the nodes' own scopes; an orchestration overhead beyond the two calls is only local CPU (hashing, copying, merging: small trees, milliseconds to tens of milliseconds, measured in §10). Each worker request carries the Simple adapter's per-request N02 admission (the Simple overhead, measured earlier at ~46 ms p50 per request).

Measured overhead (live): the orchestrator is **2 calls per run**. With the real planner (task A, low effort): plan 10.4 s / 1.1K output tokens, assessment 0.9 s / 32 tokens — about 11 s and 3.2K tokens of a 124 s run (≈ 9% of wall time, ≈ 6% of tokens). Per-node overhead is the Simple adapter's per-request admission; each extra worker also pays its own fixed session cost (orienting, reading the README, running its tests), which is what dominates on small tasks (§10).

## 9. Test evidence (deterministic, real modules, no network)

* `NexusNovaParallelCore.Tests.cjs` — 5 groups: plan schema (≈35 refusal cases), scheduling purity and determinism, workspace/artifact policy and tamper evidence, the integration owner (every conflict kind, atomicity, commutativity), publish (stale base, mid-publish edit, rollback, crash classification).
* `NexusNovaParallel.Tests.cjs` — 12 groups: schemas and the source-scan, full lifecycle with a **barrier that only two simultaneous workers can pass**, orchestrator caps and the registry-verified reasoning effort, scheduling on real runs, plan failures, node failure and retry, conflicts (rebase, unrebasable, clean merge, converge), budgets, assessment fail-closed and resumable, authority and isolation, verification independence (including `verify`'s own published-candidate requirement), destination guard.
* `NexusNovaParallel.Recovery.Tests.cjs` — 4 groups: the crash matrix (every Parallel boundary above, plus two live workers, plus lost/tampered artifacts), cancellation matrix, fencing (static and mid-run), composition gates.
* `NexusNovaParallel.RealHost.Tests.mjs` — 6 groups on a **real DSH host** with scripted models: concurrency via a rendezvous inside the real model stream and overlapping DSH event timeline; confinement; a real conflict and rebase; reassessment without restarting a worker; the OS-confined shell for concurrent workers; SIGKILL of the host with two live workers.
* `NexusNovaParallel.HeavyTaskValidation.Tests.cjs` — 3 groups: the heavy live task's hidden 122-assertion acceptance suite accepts a reference implementation, the visible files leak none of it, and it rejects 16 realistic wrong implementations; the fixed control plan is a valid DAG.
* `NexusNovaModelRoles.Tests.cjs` — 7 groups (the registry gained the per-model verified reasoning-effort option); `NexusNovaComplex.Tests.cjs` — 14 groups, unchanged except one added pin that Complex's default request carries no reasoning effort.
* Regression: Complex (14 groups), Simple (13), Controller (18) and the rest of the production lane (§11) pass unchanged.
* Mutation checks (tests are not vacuous): 16 deliberate faults were injected one at a time (path locks removed; dependents started before their dependencies are integrated; concurrency cap ignored; a conflicting edit overwriting instead of conflicting; partial import on conflict; publish without the baseline check; publish without per-path re-verification; readiness ignoring the publish; a failed node restarted within the same run; a settled node restarted on resume; an unconfirmed worker turn not held; isolated workspace overlapping the task workspace; two sessions for one worker identity; `verify` accepting a worker session as the execution; cancel stopping only the first live session; assessing an incomplete run) and **all 16 were killed** by the suites. One mutant initially SURVIVED (`verify`'s own requirement of a published candidate was masked by the readiness gate); a defense-in-depth test was added and it is now killed. The heavy live task's acceptance suite additionally rejects 16 wrong implementations.

## 10. Live OpenCode Go validation (real inference, existing subscription)

Setup: real DSH host (pinned 0.2.2), orchestrator `glm-5.3`, workers `muse-spark-1.3-contributor` (real EMv2/Muse sessions, OS-confined shell, real tools), independent reviewer `kimi-k3`, disposable git repositories, **hidden acceptance scripts** the workers never see (the heavy task's 122-assertion suite is validated against a reference implementation and against 16 deliberately wrong implementations in `NexusNovaParallel.HeavyTaskValidation.Tests.cjs`). Bounded, within the existing subscription; no other provider; the key was read only into the process environment and every evidence file was scanned for it (0 occurrences). All raw evidence: `docs/architecture/evidence/parallel/`. **Timings are wall-clock on one machine, one to two trials per arm: they are measurements, not statistics.**

### 10.1 What the campaign showed

| Requirement | Result (live) |
|---|---|
| genuine simultaneous workers | 3 real sessions in flight at once in every 3-slot run (`peak 3`, per-node timelines in the evidence); the real-host rendezvous test additionally proves it inside the real model stream |
| independent subtasks, dependency ordering | real planner produced the right graph (three independent modules, then an entry node depending on all three); the entry node started only after all three were integrated (task A; also B/B2/H) |
| integration conflict | task D: two real workers edited the same line of a shared file; the second was detected as conflicting at integration, **not overwritten**, re-run once on top of the winner's result (real second session, 18 of its own 24 requests), final candidate passed hidden acceptance and the independent review |
| budget exhaustion | task E (first full campaign, `live-run3`): weights gave `chunk` 4 requests; it exhausted its OWN scope and failed alone while `slug` and `dedupe` integrated; `entry` was blocked; nothing was published; no scope went over budget; the orchestrator scope was untouched. Earlier, a deliberately too-small pool (6 per node) made all three workers stop at exactly their limit (run 1) |
| rebase paid from the node's own scope | the first task-D attempt (24-request pool) failed closed when the rebase ran out of the node's remaining requests: nothing published |
| final acceptance | every completed Parallel run passed the hidden acceptance script and (where the reviewer returned) N03 `independent-pass` |
| fail-closed under real faults | see 10.3 |

### 10.2 Concurrency benefit, overhead, tokens, time, quality

**Small task** (three small modules + entry, hidden acceptance 24 assertions). Run phase = plan → publish; total adds N03 verification, review and completion.

| Arm | Run (s) | Total (s) | Worker requests | Tokens orch / workers / reviewer | Hidden acceptance |
|---|---|---|---|---|---|
| Parallel, 3 slots, fixed plan — three trials | 49.0 · 48.6 · 46.8 | 61 · 54 · 50 | 30 · 31 · 30 | ≈1.5K–2.1K / 42K–50K / ≈1.5K | 24/24 each |
| Parallel, 1 slot (sequential control), same plan — two trials | 68.9 · 73.5 | 77 · 83 | 28 · 30 | ≈1.5K / 42K–59K / 1.5K–2.6K | 24/24 each |
| Parallel, 3 slots, **real planner** | 124 | 133 | 31 | 3.2K / 50K / 1.6K | 24/24 |
| **Complex** (one worker), low planner effort — two trials | 37 · 29 | 46 · 32 | 9 · 7 | 2.6K / 15K / 1.7K | 24/24 each |

* Concurrency benefit **against the same plan run sequentially: ≈ 1.5×** (mean run 48.1 s vs 71.2 s; total 55 s vs 80 s ≈ 1.45×). The node critical path is two levels (three parallel modules, then the entry node), so the ideal is ≈ 2×; verification, assessment and run-to-run model latency eat the rest.
* **Against Complex on this small task, Parallel is slower (≈ 48 s vs ≈ 33 s) and uses ≈ 2.5× the tokens**: one worker wrote all three small modules in 7–9 requests, while every Parallel worker pays its own fixed session cost (7–9 requests each).

**Heavy task** (three substantial independent modules — semver, csv, lru — and an entry node; hidden acceptance **122 assertions**).

| Arm | Run (s) | Worker requests | Worker tokens | Hidden acceptance | N03 + independent review |
|---|---|---|---|---|---|
| Parallel, 3 slots, detailed briefs | 123 (nodes 97 / 60 / 49 s, then entry 25 s) | 57 | 96.2K | 122/122 | **passed** (`independent-pass`), total 232 s |
| Parallel, 1 slot, detailed briefs (same plan) | 203 | 40 | 95.9K | 122/122 | reviewer reply truncated at its 4096-token cap → unresolved (fail-closed, never a pass) |
| Parallel, 3 slots, **terse briefs** (same instruction detail as the Complex worker) | **64** (nodes 48 / 44 / 41 s, then entry 14 s) | 33 | 74.4K | 122/122 | reviewer call timed out at 120 s → interrupted, task held (fail-closed) |
| **Complex** (one worker) | 100 | 11 | 31.9K | 122/122 | reviewer reply truncated at 4096 → unresolved (fail-closed) |

* Same-plan concurrency benefit: **≈ 1.65×** (203 s → 123 s).
* Instruction-controlled comparison against Complex (terse briefs): **Parallel (64 s) is ≈ 1.55× faster than Complex (100 s) but uses ≈ 2.3× the worker tokens and 3× the requests.** With the detailed briefs (which demand extra self-checks) Parallel (123 s) is *slower* than Complex. Briefs are therefore a first-order confound in any such comparison; the orchestrator writes them.
* Quality: every arm that finished passed the full hidden suite (122/122; 24/24 on the small task); no arm produced a wrong candidate. Review outcomes differ only because the existing N03 reviewer (unchanged) truncated or timed out on larger candidates in three of the four heavy arms.
* Conclusion the data supports: Parallel's wall-clock benefit appears only when per-node work is large relative to a worker's fixed session cost and when briefs are lean; below that, Complex is faster and cheaper. **This is the input automatic strategy selection needs; it does not by itself justify enabling Parallel.**

Measured overhead (live): the orchestrator is **2 calls per run**. With the real planner (task A, low effort): plan 10.4 s / 1.1K output tokens, assessment 0.9 s / 32 tokens — about 11 s and 3.2K tokens of a 124 s run (≈ 9% of wall time, ≈ 6% of tokens). Per-node overhead is the Simple adapter's per-request admission; each extra worker also pays its own fixed session cost (orienting, reading the README, running its tests), which is what dominates on small tasks (§10).

### 10.3 Failures observed live, and what the system did

| Observation | Cause | Behavior / fix |
|---|---|---|
| plan call truncated (task A, 12288 cap; Complex's own plan at 8192, twice) | `glm-5.3` spent the whole cap on reasoning (5.9K–10.3K output tokens in 4 default-effort probes, 54–94 s) | **failed closed** (`ORCHESTRATOR_INVALID`, no worker, ~13K tokens lost). Fixed by configuration: plan cap 24576 and the registry-**verified** `reasoning.effort: low` for `glm-5.3` (4 probes: 827–977 tokens, ≈ 8 s, the same valid graph; `plan-probe.json`). Other planner-eligible models also produced the same graph (`glm-5.3-flash` 13.6 s, `kimi-k3` 34 s, `qwen3.8-max` 126 s) |
| Complex's default-effort plan call timed out at 120 s | same reasoning cost | ambiguous → task **held**, nothing retried (fail-closed). The Complex arm of the comparison therefore ran with the opt-in low effort (Complex's default is unchanged) |
| node pool too small (6 requests per node) | configuration | each worker stopped exactly at its scope; failed closed |
| one worker's first request ended `TRANSPORT: Connection error.` (2 of 13 runs that started two or more workers at once: task E in the second campaign `live-run4`, and the first terse heavy attempt `live-run6c`) | transient network error at concurrent start | the request outcome is ambiguous → permit settled uncertain and charged in full → **task held**, the other workers' next requests refused (`TASK_NOT_EXECUTING`), nothing re-run. Correct under the Simple/Complex ambiguity policy, but **concurrency multiplies the exposure to it and a held task has no resolution path in this version** |
| two of three workers' turns ended `blocked` before any model request, after 114–128 s (task B, first full campaign `live-run3`) | not diagnosed (DSH pre-step rejection; **not reproduced in the later B runs or in any other three-worker run**) | failed closed (`PARALLEL_INCOMPLETE`), nothing published, no spend beyond the one worker that ran |
| reviewer reply truncated at 4096 / call timed out at 120 s on the heavy candidate | the existing N03 reviewer (`kimi-k3` reasoning) | fail-closed: an unusable review is never a pass (`awaiting review-resolution` / `interrupted`). Not Parallel-specific; the reviewer cap/timeout needs the same treatment the planner got |

### 10.4 Not live-validated

Abort/stop during a live worker turn (deterministic and real-host scripted only); crash recovery on a live model (the SIGKILL test uses scripted models); more than three concurrent workers; repositories beyond a handful of files; the `qwen3.8-max` / `kimi-k3` planner routes inside a full run; a second heavy trial per arm.


## 11. Regression results

Final production lane on the finished sources (`-Lane production`, fresh disposable root from the pinned 0.2.2 test install, evidence: `docs/architecture/evidence/parallel/lane.json`): **150 suites** (the previous package's 145 + `NexusNovaParallelCore`, `NexusNovaParallel`, `NexusNovaParallelRecovery`, `NexusNovaParallelRealHost`, `NexusNovaParallelHeavyTask`), **3,641 assertions passed, 0 failed**, wall time 75 min.

* **One suite was recorded INCOMPLETE, not failed:** `ContextCompactionF2Prod` (existing, unrelated to Nova) hit the harness's 480 s suite timeout after 27 passed / 0 failed, while an unrelated desktop application was holding the CPU (the same lane took 22 min for the previous package; the machine was visibly loaded). **Re-run in isolation on the same root and sources it passes: 69/69, exit 0, 194 s** (previous package: 69 passed in 207 s; `lane-f2-isolated-rerun.txt`). Counting that re-run, **150/150 suites pass and 3,683 assertions pass (3,653 before + the 30 new groups), 0 fail.** The harness's own verdict for the lane run is therefore `FAIL` (exit 1) because of that one INCOMPLETE record; I am not hiding that and not editing the record.
* Every Nova suite is PASS: Journal, Admission (+RealProcess), Verification (+RealProcess), Controller (+RealProcess), Durability, LegacyIsolation, BoundaryRealHost, Sandbox/Shell/Simple RealHost, **ModelRoles (7), Complex (14), ComplexRealHost (5)** and the new Parallel suites (5 + 12 + 4 + 6 + 3 groups).
* Existing Simple, Complex, Muse and Dual behavior is preserved: the Complex suite (including the pin that its default request is unchanged) and the Simple/shell/sandbox real-host suites pass on the extended adapter.
* Before the lane, each suite was also run directly during development (deterministic: Core 5, Parallel 12, Recovery 4, HeavyTask 3 groups; real host: 6 groups, repeated 5× to rule out a test race).

## 12. Defects found and fixed while building

Found by the new tests, the real host or the live runs, and fixed in this package (none required weakening an existing gate):

1. **A refused publish was classified uncertain.** The pre-write refusals of `publishTree` (destination changed / unsupported) carried no `applied`/`rollback` facts, so the driver held the task for what was a clean refusal. Now explicit (`applied: 0, rollback: 'not-started'`). *(deterministic test)*
2. **The stale-base guard was skipped after a failed publish.** The "destination still equals the baseline" check keyed on *any* publish effect; after a refused or rolled-back publish a later run went straight to publishing again. Now keyed on a *succeeded* publish. *(deterministic test)*
3. **`cancel` shadowed the Foundation's `live` map** while being generalized to several live sessions (a temporal-dead-zone crash). *(recovery test)*
4. **A worker whose session setup failed before the prompt (for instance a refused binding) was treated as an unconfirmed outcome and held the whole task.** A failure before the first prompt started no turn and an unbound session can make no admitted request: it is now a confirmed non-start (node failed). A failure at or after the prompt remains uncertain. *(gate test)*
5. **Isolated roots were resolved at adapter construction**, so a lazily created root and macOS `/var` → `/private/var` made real children look foreign. Resolved at use. *(first real run)*
6. **A crash before the node's session intent left an orphaned worker directory** that made the node fail with `EEXIST` on resume. Removed (it is Controller-allocated, under the trusted root, and no session ever existed in it). *(crash matrix)*
7. **A lost or tampered change-set artifact would have stuck a node forever** (its usable result still named the missing file). Now superseded by an `unusable` record so the node may re-run within its bound; the run continues. *(new test)*
8. **The isolated-workspaces-root overlap check compared only the store root**, not the Controller data root. *(gate test)*
9. **Shell operations were keyed by task, so one worker's turn end could have settled another worker's in-flight commands as uncertain.** Keyed by session; verified on the real host (E: a worker whose turn ended while a sibling's command ran). *(design review, then real host)*
10. **The `verify` execution gate was only masked by the readiness gate** (one of 16 mutants survived): `verify` now has its own tested requirement of a published integrated candidate.
11. **Live configuration defects:** 6 requests per node was too few for real workers (stopped exactly at the limit); the planner's reasoning exhausted a 12288 cap (Complex's own plan at 8192) → per-call caps (plan 24576, assess 8192) and the registry-verified low reasoning effort.
12. **Test-harness races (not product):** the dev host serializes stdin messages that arrive in one chunk (a poll right behind a `run` waited for the run); the DSH `bash` tool requires a `description` argument.

No defect was found in N01–N04. The orchestrator client extraction left Complex's 14 test groups unchanged and green; the only Complex-side addition is an **opt-in** `orchestratorReasoningEffort` (default unchanged, pinned by a test).


## 13. Known limitations and blockers

* **Not production-ready, unchanged blockers:** production enablement composition and attestation, Linux/Windows shell (fails closed), held-task resolution, orphan cleanup (including quarantined worker directories), ordinary Muse/Dual read exposure, installed-engine sandbox inspection.
* **Workspace support is narrow:** no symlinks or special files, ≤ 2000 files / 1 MiB per file / 32 MiB, no `node_modules` (a worker has no network and installs nothing), text merge only for UTF-8 files ≤ 256 KiB. Larger or link-bearing repositories are refused, not degraded.
* **The text merge is not semantic.** Two edits to different regions can merge cleanly and still be wrong together; that is exactly why the merged candidate is verified by N03 and the independent reviewer like any other, and why the orchestrator is told which files the Controller merged.
* **No post-integration repair loop.** If the integrated candidate fails N03 the task is `repair_pending` as in every strategy; Parallel does not start fix nodes. A conflict gets one automatic re-run, nothing more.
* **Single attempt per task, one process.** All workers share one DSH host process; one host crash holds every live worker (by design).
* **Held means stuck.** A crash with a live worker session holds the task and there is no resolution path in this version (same as Simple/Complex).
* **Worker DSH workspaces:** the dev composition registers each worker directory as a DSH workspace and does not deregister it; a production composition must hide/remove them.
* **Concurrency limits:** defaults 2, hard cap 4 (provider rate limits and one machine are the real bound); the live evidence is small (§10) and does not establish behavior at larger scale.
* **Reviewer independence is model-level only**, as in Complex.
* Roles: both worker roles resolve to the same OpenCode Go model today (only one verified tool-calling model); per-role routing is exercised by configuration tests, not by two distinct live worker models.

## 14. Rollback

Parallel is a separate trusted-composition kind: removing `config.parallel` (or the kind) from the host composition disables it; Simple and Complex are untouched. The adapter's isolated binding is inert without `isolatedRoots`. Artifacts and worker directories of in-flight or failed tasks are preserved (quarantine), never deleted by a rollback. `git revert` of the commit removes the package.

## 15. Requirements carried forward

* Automatic strategy selection must compare Simple, Complex and Parallel on larger tasks (the live comparison here is small) and must not run an always-on expensive classifier.
* Sentry (S01) must bind its findings to the **final integrated candidate** (the published snapshot digest) and run after N03 in the common pipeline.
* Before any user-facing execution: held-task resolution, orphan/quarantine cleanup, attestation of the composition, Linux/Windows confinement.
* A repair/fix-node loop and larger-repository support (links, dependency trees) are future work, not assumed.

## 16. Verdict

**Development GO (macOS only) for Nova Parallel as an internal strategy. NO-GO for any user-facing or production execution.**

Why GO for development/review: the architecture reuses N01–N04, the Simple adapter, the EMv2 worker and the Complex orchestrator client unchanged in behavior; concurrency is real (barrier-proven in the deterministic and real-host suites, 3 real sessions in every live 3-slot run); every worker has its own identity, workspace, N02 scope, route and durable history; integration is deterministic, all-or-nothing and never overwrites (real conflict resolved live); the integrated candidate — not any worker — is what N03 verifies and N04 completes; crashes at every boundary (including a SIGKILL of the real host with two live workers), cancellation of several live sessions, host fencing, budgets and every gate fail closed; 16 of 16 injected faults are caught.

Why NO-GO for production, honestly:
* **Benefit is conditional and was not demonstrated against Complex in the common case.** ≈ 1.5–1.65× faster than the same plan run sequentially; but a single Complex worker was faster and ≈ 2.5× cheaper on the small task, and only beat by Parallel (1.55×, at 2.3× the tokens) on the heavy task with lean briefs. Evidence is 1–3 trials per arm.
* **Reliability under real provider faults:** a transient connection error on one concurrent first request (2 of 13 multi-worker starts) holds the *whole* task (correct fail-closed behavior) and a held task cannot be resolved in this version; concurrency multiplies that exposure. One unexplained `blocked` episode.
* **Unchanged production blockers:** production enablement composition/attestation, Linux/Windows confinement (fails closed), held-task resolution, orphan/quarantine cleanup, Muse/Dual read exposure, installed-engine sandbox inspection.
* **Narrow workspace support** (no symlinks/special files/`node_modules`, size bounds), a text merge that is not semantic (N03 must catch what it cannot), no post-integration repair loop, one rebase per node paid from its own scope.
* The N03 reviewer (unchanged) truncated or timed out on larger candidates in 3 of 4 heavy arms; it needs the same cap/effort treatment the planner received before large tasks are routinely verified.

Next (not started, awaiting review): automatic strategy selection must be fed by this comparison (small tasks → Simple/Complex, large independent tasks → Parallel) and must not run an always-on expensive classifier; the unified "Nexus Nova" frontend; then Sentry (S01) on the final integrated candidate; then S03 canaries. Held-task resolution and reviewer cap/timeout tuning are the two changes that most improve Parallel's real-world reliability.


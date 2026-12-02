# Nexus production: offline audits (NX-06 Windows, NX-10, NX-12, NX-14)

2026-12-02, branch `work/nexus-production-readiness`. Source and evidence audits only: no real inference, no Sentry run, nothing on Windows.
Proposals that follow from them are in `NEXUS-PRODUCTION-PROPOSALS.md` (D5, D6, D7).

## NX-10 — Orchestrator cache reads (B1)

| Question | Evidence | Verdict |
|---|---|---|
| Session identity | Every orchestrator call carries a stable `x-opencode-session` (`<taskId>:orchestrator`) | correct |
| Prompt-prefix stability across tasks | The qutebrowser plan prompt was **byte-identical** in all three reps (7147 bytes), sent 8–9 minutes apart; 0 cache reads each time | not a Nexus prefix problem |
| Provider caching behaviour | The GLM classifier prompts were byte-identical per task too, with different session ids; cache hits were sporadic (navidrome rep 2: 2944/3029 tokens, rep 3 42 s later: 0) | OpenCode Go caching is opportunistic, not session-bound |
| Reasoning effort, transport | `low`, non-streaming Responses, identical across calls | no variation to blame |
| Within one task | 2–3 orchestrator calls, minutes apart, 1.8–4k input tokens; plan and assess prompts share only the first sentence | little to cache |
| Nexus prefix defect | The assess prompt states "round N of M" in its third line, before the stable objective, so two consecutive assessments diverge after ~120 tokens | real, minor; **not changed**: the evidence cannot attribute the zero reads to it (identical plan prompts missed too), and a prompt change alters model behaviour |
| Telemetry | The Kimi share of spend (20.7%) comes from its list price, not from missing cache | — |

Conclusion: provider-side and timing, not a correctable Nexus defect. Cache-aligned compaction for workers is untouched.

## NX-12 — Budgets and admission (offline)

| Item | Current value | Observation |
|---|---|---|
| Task budget (development real mode) | 150 requests, 3M tokens; limits 200 / 4M | B1's largest real task: 117 requests, 13.7M tokens, of which 13.46M cache reads, 188k uncached input, 51k output |
| Cached input | charged at full weight (`budget.cjs`) | a realistic large-repository task cannot fit 3M; the benchmark ran with 200M (ruled out as a production default). **D5** |
| Classifier | 1 request, 18k tokens reserved | B1: 3–4k used |
| Reviewer | routed allocation; output cap 12,288 | one request per verification; one per plan re-assessment (40k) |
| N03 repair | carved from the task's root budget | bounded by the attempt limit (2) |
| Sentry repair | 40 requests, 500k tokens per cycle (development); 1000 / 100M in the benchmark profile | the benchmark profile must never be a production default |
| Stream-timeout recovery (NX-09) | no worker request; the review uses the task's existing reviewer scope | tested (worker requests unchanged) |
| Background jobs (NX-08) | no model requests; process groups bounded per task (`maxProcesses`, default 4) | — |
| Conversation brief (NX-15) | reserved per request in the branch that implements it | not on this branch yet |

A production budget policy needs D5 first; the numbers above are the measured basis.

## NX-14 — Security audit (offline)

| Boundary | State | Evidence / gap |
|---|---|---|
| Controller authority | Controller-only operations refuse other principals (N03 repair recovery, plan assessment, stream-timeout recovery); the public Task API has strict field lists | tests in NexusNovaN03Crash, NexusNovaFeaturePlan, NexusNovaStreamTimeout |
| Worker sandbox (macOS) | user-data trees unreadable, protected data root re-denied, writes only workspace + task temp, network denied (incl. unix sockets), env replaced, setsid/setpgid denied | real-process tests (NexusNovaToolchain, NexusNovaJobs). Gaps (stated): path existence/metadata probing; system paths readable; `posix_spawn` SETSID/SETPGROUP escapes the process group |
| Worker sandbox (Windows, Linux) | shell denied (fail closed) | DSH's Windows backend restricts writes only: not adopted (**D6**) |
| **Deterministic checks** | **run the candidate's code with host privileges** | **P0, D7** |
| Credentials | worker and check environments carry no host variables; provider keys stay in the host process and its data root (protected in the worker sandbox, readable by unconfined checks: D7) | — |
| Filesystem / workspace | snapshots refuse unsafe symlinks, special files and non-NFC paths; git-aware capture bound to the attempt baseline (NX-05) | NexusNovaWorkspaceSnapshot |
| Background jobs / process ownership | per-task process records, confirmed kill, restart sweep, PID-reuse guard, no host process tools | NexusNovaJobs |
| IPC | Unix socket in a 0700 per-user directory, 0600 capability per host generation, mutual HMAC; principal `tasks:read` only | Windows named pipe not implemented (D4) |
| Public CLI | strict v1 envelope; no Nova lifecycle commands yet | D4 |
| Candidate and evidence integrity | content-addressed snapshots, two-pass stability, hash-chained journals and ledgers, tamper tests | existing suites |
| Untrusted model / tool output | classifier and reviewer replies strictly parsed; plan assessments' references checked against candidate bytes; plan items only from user words | NexusNovaRouter, NexusNovaFeaturePlan |
| Sentry connector | adapter cannot express broker writes; worker sandbox denies the socket | **external blockers (Sentry-side):** the broker has no peer authentication and its allowlist includes provider-key writes; unconfined checks could reach it (D7) |
| Production activation | development record only | D4 |
| Restart and crash recovery | durable journals, held effects, N03 repair recovery, process sweep | NexusNovaN03Crash, NexusNovaStreamTimeout, NexusNovaJobs |

## NX-06 — Windows (source audit)

Not qualified: no Windows machine was available. On Windows today the Nova worker has file tools only (shell and PowerShell denied), the IPC
transport reports unavailable, and DSH's Windows sandbox does not restrict reads or network. See D6.

## NX-09 — Can Complex and Parallel reuse the stream-timeout recovery? (audit, 2026-12-02)

The implemented recovery is **Simple-only**, operator-confirmed (the timed-out request holds the task) and unchanged.

| Strategy | What a worker stream timeout does today | Reuse of the Simple recovery authority |
|---|---|---|
| Simple | settled `failed` + `streamTimeout`; held until the operator confirms the request; one Controller-only verification | implemented (NX-09) |
| Complex | the worker session settles `failed`; the run returns `SESSION_FAILED` before any orchestrator `assess` | **not safe as is**: `verify` requires the orchestrator's readiness decision for Complex. A recovery would need either one extra `assess` request (a new model request, budgeted) or a rule that a timeout skips readiness. Readiness only lets verification start (N03 and the reviewer still decide), so a design is possible, but it changes the Complex contract: **owner decision, not implemented** |
| Parallel | a node session that fails is retried by the orchestrator within `maxNodeAttempts` (default 2); only an integrated candidate published to the task workspace is ever verified | **not applicable**: node failures are already bounded node retries; the task-level candidate exists only after integration. A node that timed out on its last attempt fails the task, which stays fail-closed |

No change was made: uncertain executions are never recovered, as required.

## Incident 2026-12-02 — the process-containment check signalled unrelated macOS processes (preserved record)

**What happened.** The first version of the kernel ownership check (`nova-shell.cjs`, sandbox_check) treated a process as a task's when it was
sandboxed, allowed to read the task's record directory and denied the user's home. About 10 system processes match that (their own sandbox
profiles allow temporary paths and deny the home directory), among them same-user agents such as `cfprefsd`, `sharingd` and
`CoreDeviceService`. Two test runs of the containment suites called the task kill with that check, so those agents very likely received
SIGTERM; root-owned ones refuse it. launchd restarts these agents on demand; no lasting effect was observed.

**Why.** The membership test had no property unique to the task's profile, and a non-existent canary path made every sandboxed process look
alike (sandbox_check answers "denied" for a missing path under any profile).

**Fixed** (`e0a5080f`, then the safety work on `work/nexus-production-p4`):
- a per-task canary FILE (it must exist) with a deny rule only that task's profile contains; only the same user's processes are considered;
- ownership is three-valued (member / not / ambiguous); an ambiguous process is never signalled and makes cleanup unconfirmed (the Controller
  holds the task and accepts nothing); ownership and group identity are re-checked immediately before every signal;
- every signal goes through one injectable function; the safety suite (`NexusNovaContainmentSafety`) qualifies containment with a recorder and
  never signals a host process. Further destructive containment qualification runs only against processes the test itself started.

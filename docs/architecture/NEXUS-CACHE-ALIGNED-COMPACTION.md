# Cache-aligned compaction (competition integration)

Competition integration branch `work/competition-integration`, from the competition baseline `5f01f09d` (it continues `work/competition-cache-alignment`). It contains cache alignment, the owner-approved competition settings overlay, the Routing-Integrity `sessions` read fix, the RealHost test-host fix and the V3.1 freeze scoping. **No memory mechanism is included:** no Continuum, notes, `remember`, EOQ or preservation. Research record: `work/continuum-discovery` (`NEXUS-CONTINUUM-DTF-RESULTS.md` §2, `NEXUS-CONTINUUM-STRUCTURED-GATE.md` §2, `NEXUS-CONTINUUM-ROUND2-ASSESSMENT.md`).

## What it fixes

DSH's compaction summary call replays the conversation, so its input is a byte-exact extension of the last step's input. But it carries **no reasoning effort**. The adapter then uses the provider default (`xhigh` on the OpenCode Go route), while every worker step runs at the Controller-authorized `medium`. On the real route those calls read almost nothing from the provider cache.

## Evidence (measured on OpenCode Go, 2026-11-29; `evidence/cache-alignment/live/`)

| Compaction requests | Without | With |
|---|---|---|
| Effort on the wire | `xhigh` × 6 | `medium` × 3 |
| Input read from the provider cache (median) | **0.3%** | **99.1%** |
| Uncached input per compaction | ≈ 38,900 | ≈ 450 |
| Reasoning tokens / output tokens per compaction | 506 / 2,287 | 418 / 2,059 |
| Latency per compaction (median) | 10.3 s | 8.2 s |
| Summaries accepted / hidden checks | 6/0 · all passed | 3/0 · all passed |

**Wire probe** (`tests/live/cache-alignment/compaction-cache-probe.cjs`: real DSH loop and adapter against a local fake Responses server). Without the setting, the compaction request differs from the previous step in `reasoning.effort` and `max_output_tokens`. With it, only `max_output_tokens` differs. In both cases the input is a byte-exact extension of the step's. Evidence: `probe-default.json`, `probe-aligned.json`.

**Limits.** One run per cell in the live check, so whole-run savings are not established; what is established is the cache-hit share of compaction requests. Logical tokens do not change; the real saving depends on how OpenCode Go counts cached tokens, which is not known.

## Behaviour and guarantees

- **Enabled only by** `nova-compaction.alignEffort: true` (every provider) or `{ providers: [opencode-go] }` in `data/nexus-settings.yaml`. Off by default. Without the key, the composed presets are byte-identical to the baseline's (tested).
- **Effort source:** the session's Controller-authorized effort (`nova/worker-target`), applied only to a `purpose: compaction` request that has none. A set effort is never overridden. Steps, titles, non-Nova sessions, other providers and other routes are untouched.
- **Unchanged:** admission, budget and settlement of the summary call (the request still carries `purpose: compaction`); the refusal of a compaction reply that attempts a tool call; the transport's provider and model check; the summary validation.
- **Never reaches DSH:** the key is stripped before DSH's compaction row.
- **Frozen requests:** a request that cannot be changed is reported (`request-frozen`), never silently skipped.

## Competition setting (owner-approved 2026-11-30)

```yaml
nova-compaction:
  thresholdRatio: 0.05
  retainRatio: 0.01
  alignEffort:
    providers: [opencode-go]
```

It ships as `config/competition/nexus-settings.competition.yaml` and is applied to an installation with
`node scripts/Apply-NexusCompetitionSettings.cjs <installRoot>` (`--check` writes nothing). The script appends the section to
`data/nexus-settings.yaml` and regenerates the home patch. It never overwrites an existing `nova-compaction` section, and it refuses while
`nova-continuum` is enabled. **The shipped settings template is unchanged**: the ratios are fractions of the model's context window, so as a
default for every model they would compact a 128k-window model every ~6k tokens. Applying it to a real host is a deployment step.

## Regression (2026-11-30, final)

**Correction to the first pass (ad3c82d7).** That record blamed the six RealHost failures on `Nova-WorkerPlane.cjs` reading `sessions`
without `inject`. That was wrong. A stack trace from inside the pinned Cordis showed two causes, neither in WorkerPlane:

1. **The lane recipe** cloned the donor install's `data/` and did not copy `config/Routing-Integrity.cjs` into it, as
   `scripts/Complete-Install.ps1` does. The donor's stale pre-Nova copy read `ctx.sessions` and threw. Fixed in `mkroot.sh`.
2. **The RealHost test host** (`tests/lib/NovaSimpleDevHost.mjs`) never declared its worker prompts to the Controller. Since native chat
   (cf85eeb0) the Controller runs only declared prompts, so every RealHost Nova run ended `blocked` before a model call. Fixed: the test
   host declares each prompt, as the shipped composition does. The guard is unchanged.

The undeclared read that does exist in the product is in `config/Routing-Integrity.cjs`: its unbound-session branch read `ctx.sessions`,
which on the pinned Cordis throws for every unbound request. It now uses `ctx.get('sessions')` and refuses such a request with a routing
error. The set of refused requests is unchanged. `Nova-WorkerPlane.cjs` and `Nova-CompactionAlign.cjs` already used `ctx.get`, which is
correct. Declaring `inject` would be harmful: a required dependency unloads a fail-closed guard while the service is missing.
`tests/NexusSessionsAccess.Tests.cjs` checks all three on the real pinned Cordis.

**Lane runs** (recipe `evidence/cache-alignment/regression/mkroot.sh`; results `lane2-*.txt`):

| | Baseline 5f01f09d (62 suites) | Integration branch (65 suites) |
|---|---|---|
| Pass | 55 | **62** |
| RealHost Simple, Router, Complex, Parallel, Independence | fail (stale test host) | **pass** |
| RealHost Shell | pass | pass |
| Need history the lane repository lacks (`git show <old commit>`) | Continuum, Independence | Continuum, Independence, CompactionAlign |

The three history-dependent suites pass in the real checkout, together with Phase0, ContinuumBench, SessionsAccess and
CompetitionSettings. `ContextCompiler*HostV2` fail identically on the baseline (CCv2 disabled by design); they are outside this change.

**V3.1 freeze:** `NexusContinuumBench` now checks the harness, rules, plan and seeds in the tree, and the frozen product code at the
snapshot commit `cb004ef3`. `freeze.cjs` is unchanged. `campaign-v31.sh` still refuses unless the whole tree verifies, so V3.1 stays
reproducible from its snapshot only.

**Conclusion:** no regression; every RealHost suite passes on the integration branch.

## First regression pass (superseded; see the correction above)

Two lane roots built the same way (`evidence/cache-alignment/regression/mkroot.sh`: APFS clone of the pinned donor install, the commit's tree, a throwaway git repository, every closure profile prepared, presets and UI installed, the donor's `.gitconfig` in an isolated HOME). One from the baseline `5f01f09d`, one from this branch. The same 60 suites in each (every `NexusNova*` suite plus the contract and bench suites), plus this branch's new suite.

| Result | Suites |
|---|---|
| Pass in both lanes | 51 |
| **Fail identically in both lanes (pre-existing)** | 6 RealHost suites (`Simple`, `Router`, `Complex`, `Parallel`, `Independence`, `Shell`). `Simple` shows the cause: the test host's session ends with `cannot get property "sessions" without inject`, raised by an `llm/stream` listener reading the `sessions` service without declaring `inject`. The baseline's `Nova-WorkerPlane.cjs` does this (since 6f6ab5e2), and so does the alignment plugin, which uses the same pattern. Real production hosts run it: Track I's aligned effort was observed on the wire. **This is a separate, pre-existing incompatibility of the baseline with the RealHost test host, worth fixing independently** |
| Fail in the lane only because the throwaway repository lacks history (`git show <old commit>`) | `NexusNovaContinuum`, `NexusNovaIndependence` (both lanes), `NexusNovaCompactionAlign` (this branch). **All pass in the real checkout**, together with `NexusNovaPhase0` |
| **Differs: fails only with this branch, by design** | `NexusContinuumBench`: the frozen V3.1 benchmark's integrity check refuses any change to `config/nexus/continuum-settings.cjs` and `scripts/Build-NexusHomePatch.cjs`, both of which this branch changes. V3.1 stays reproducible from its own commit. Retiring or re-scoping that check is an owner decision |

**Conclusion:** cache alignment introduces no regression. The only new failure is the V3.1 freeze check, which fails by design.

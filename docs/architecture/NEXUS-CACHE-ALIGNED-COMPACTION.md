# Cache-aligned compaction (competition integration)

Branch `work/competition-cache-alignment`, from the competition baseline `5f01f09d`. Only cache alignment is in this branch. **No memory mechanism is included:** no Continuum, notes, `remember`, EOQ or preservation. Research record: `work/continuum-discovery` (`NEXUS-CONTINUUM-DTF-RESULTS.md` §2, `NEXUS-CONTINUUM-STRUCTURED-GATE.md` §2, `NEXUS-CONTINUUM-ROUND2-ASSESSMENT.md`).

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

## Competition setting (owner decision)

```yaml
nova-compaction:
  thresholdRatio: 0.05
  retainRatio: 0.01
  alignEffort:
    providers: [opencode-go]
```

## Regression (2026-11-30)

Two lane roots built the same way (`evidence/cache-alignment/regression/mkroot.sh`: APFS clone of the pinned donor install, the commit's tree, a throwaway git repository, every closure profile prepared, presets and UI installed, the donor's `.gitconfig` in an isolated HOME). One from the baseline `5f01f09d`, one from this branch. The same 60 suites in each (every `NexusNova*` suite plus the contract and bench suites), plus this branch's new suite.

| Result | Suites |
|---|---|
| Pass in both lanes | 51 |
| **Fail identically in both lanes (pre-existing)** | 6 RealHost suites (`Simple`, `Router`, `Complex`, `Parallel`, `Independence`, `Shell`). `Simple` shows the cause: the test host's session ends with `cannot get property "sessions" without inject`, raised by an `llm/stream` listener reading the `sessions` service without declaring `inject`. The baseline's `Nova-WorkerPlane.cjs` does this (since 6f6ab5e2), and so does the alignment plugin, which uses the same pattern. Real production hosts run it: Track I's aligned effort was observed on the wire. **This is a separate, pre-existing incompatibility of the baseline with the RealHost test host, worth fixing independently** |
| Fail in the lane only because the throwaway repository lacks history (`git show <old commit>`) | `NexusNovaContinuum`, `NexusNovaIndependence` (both lanes), `NexusNovaCompactionAlign` (this branch). **All pass in the real checkout**, together with `NexusNovaPhase0` |
| **Differs: fails only with this branch, by design** | `NexusContinuumBench`: the frozen V3.1 benchmark's integrity check refuses any change to `config/nexus/continuum-settings.cjs` and `scripts/Build-NexusHomePatch.cjs`, both of which this branch changes. V3.1 stays reproducible from its own commit. Retiring or re-scoping that check is an owner decision |

**Conclusion:** cache alignment introduces no regression. The only new failure is the V3.1 freeze check, which fails by design.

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

## Regression

See `evidence/cache-alignment/regression/` and §Regression below.

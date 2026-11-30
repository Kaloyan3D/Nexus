# Paired benchmark: Nova with native DSH vs Nova with Continuum V3

**Prepared, not run.** Running it uses real inference and needs the owner's separate approval of `plan.json`, including its budget change.

Offline checks (safe to run any time):

```bash
node tests/live/continuum-bench/bench.cjs validate
```

Every task instance must fail its hidden acceptance when untouched and pass with the reference solution.

Per arm, on a prepared dev host (`scripts/Prepare-NovaDevHost.sh <new dir>`):

1. Add the arm's `nova-compaction` and `nova-continuum` keys from `plan.json` to `<dir>/root/data/nexus-settings.yaml`.
2. Recompose: `node <dir>/root/scripts/Build-NexusHomePatch.cjs <dir>/root`, then start the host in the plan's mode.
3. `NEXUS_BENCH_OWNER_APPROVAL="<the approval>" node tests/live/continuum-bench/run-task.mjs <dir> <port> <task> <seed> <arm> results.jsonl`

`run-task.mjs` refuses to submit to a host that could reach a provider without that variable. It has been dry-run only against an intercepted host.

## V3.1 follow-up (memory-intensive set, three arms)

**Run once on 2026-11-29**, with the owner's approval. Native passed every check, so the competition build is native; see `docs/architecture/NEXUS-CONTINUUM-V31-RESULTS.md`. Do not run it again without a new approval.

| File | What it is |
|---|---|
| `tasks-memory.cjs` | four memory-intensive tasks with hidden checks in the categories work, evidence and constraint (the six tasks above are unchanged) |
| `plan-v31.json` | arms, settings, gate, seeds, rules, estimate |
| `score.cjs` | the decision rules, applied mechanically |
| `freeze.json`, `freeze.cjs` | digests of the harness, rules, plan and product code, and each seed's repository and prompt |
| `calibrate.cjs` | offline check that compaction succeeds at a threshold (recorded sessions, or `--synthetic` full reads) |
| `continuity.cjs` | repeated reads and commands after compaction, progress between compactions, record size |

Offline checks: `node tests/NexusContinuumBench.Tests.cjs` and `node tests/live/continuum-bench/freeze.cjs verify`.

**Scope of the freeze (2026-11-30).** The freeze describes the V3.1 snapshot, commit `cb004ef3`. `NexusContinuumBench` checks the harness, rules, plan and seeds in the current tree, and the frozen product code at that snapshot, so later product changes no longer fail it. `freeze.cjs verify` still checks the whole tree, and `campaign-v31.sh` still refuses to run unless it passes: a V3.1 run is reproducible only from the snapshot.

To prepare, make three hosts in one stage directory, `native/`, `recall-only/` and `full/`, from the frozen commit:

1. `NOVA_DEV_PORT=<own free port> scripts/Prepare-NovaDevHost.sh <stage>/<arm>` and write that port to `<stage>/<arm>/bench-port`. Do not use a port another host holds.
2. Append to `<stage>/<arm>/root/data/nexus-settings.yaml` the plan's `nova-compaction` keys and the arm's `nova-continuum` keys.
3. `AIH_HOST_APP=<stage>/<arm>/root/app node <stage>/<arm>/root/scripts/Build-NexusHomePatch.cjs <stage>/<arm>/root`
4. After approval: `sh tests/live/continuum-bench/campaign-v31.sh <stage> "<the approval>"`

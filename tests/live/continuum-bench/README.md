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

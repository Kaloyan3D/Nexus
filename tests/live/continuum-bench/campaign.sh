#!/bin/sh
# Stage 1: every task on both arms, one run at a time, pairs back to back with the same seed, the first arm alternating by task.
# usage: campaign.sh <stage dir holding the prepared hosts native/ (port 3096) and continuum/ (port 3097)> "<owner approval text>"
# Both arms: simulated-sentry mode (real OpenCode Go inference, fake Sentry), the bench activation scenario (the task's forced strategy and the
# stage 1 budget profile), the egress guard. It never repeats or discards a run. It stops on the guard's STOP file, on the second held run, or
# when a run produced no result.
set -u
STAGE=$1; APPROVAL=$2
HERE=$(cd "$(dirname "$0")" && pwd)
NODE="$HOME/Nexus-DSH-0.2.2-Test/root/runtime/node/bin/node"
RESULTS="$STAGE/results.jsonl"; STOP="$STAGE/STOP"; PROGRESS="$STAGE/progress.log"
say() { echo "$(date +%H:%M:%S) $*" | tee -a "$PROGRESS"; }
i=0; held=0
for spec in early-rule:simple one-shot-evidence:simple constraints:simple test-failures:simple changed-source:simple multi-round:complex; do
  task=${spec%%:*}; strategy=${spec##*:}
  if [ $((i % 2)) -eq 0 ]; then order="native continuum"; else order="continuum native"; fi
  i=$((i + 1))
  for arm in $order; do
    [ -e "$STOP" ] && { say "STOPPED before $task/$arm: $(cat "$STOP")"; exit 3; }
    if [ -f "$RESULTS" ] && grep -q "\"task\":\"$task\",\"seed\":\"stage1-$task\",\"arm\":\"$arm\"" "$RESULTS"; then say "already recorded: $task/$arm"; continue; fi
    H="$STAGE/$arm"; port=3096; [ "$arm" = continuum ] && port=3097
    : > "$H/dsh.out.log"
    env -i HOME="$HOME" USER="$USER" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin NODE_OPTIONS="--require $HERE/egress-guard.cjs" NEXUS_BENCH_GUARD_LOG="$STAGE/guard-$arm.jsonl" NEXUS_BENCH_STOP="$STOP" sh "$H/start.sh" --nova-simulated-sentry "bench-force-$strategy" >> "$PROGRESS" 2>&1 || { say "host $arm did not start"; exit 4; }
    n=0; while [ $n -lt 120 ] && ! grep -q "token=" "$H/dsh.out.log"; do "$NODE" -e 'setTimeout(()=>{},1000)'; n=$((n + 1)); done
    # no task is submitted unless the guard is running inside THIS host process
    grep -q "\"loaded\":true,\"pid\":$(cat "$H/pid")}" "$STAGE/guard-$arm.jsonl" 2>/dev/null || { say "the egress guard is not active in the $arm host: nothing submitted"; sh "$H/stop.sh" >> "$PROGRESS" 2>&1; exit 7; }
    say "run $task / $arm ($strategy)"
    lines_before=$([ -f "$RESULTS" ] && wc -l < "$RESULTS" || echo 0)
    NEXUS_BENCH_OWNER_APPROVAL="$APPROVAL" NEXUS_BENCH_GUARD_LOG="$STAGE/guard-$arm.jsonl" NEXUS_BENCH_STOP="$STOP" "$NODE" "$HERE/run-task.mjs" "$H" $port "$task" "stage1-$task" "$arm" "$RESULTS" > "$STAGE/run-$task-$arm.log" 2>&1
    sh "$H/stop.sh" >> "$PROGRESS" 2>&1
    lines_after=$([ -f "$RESULTS" ] && wc -l < "$RESULTS" || echo 0)
    [ "$lines_after" -gt "$lines_before" ] || { say "no result for $task/$arm (see run-$task-$arm.log)"; exit 5; }
    say "$(tail -1 "$RESULTS" | "$NODE" -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(`  phase ${r.phase} accept ${r.acceptance.passed} (${r.acceptance.criteria.filter(c=>c.pass).length}/${r.acceptance.criteria.length}) req ${r.requests.all} compactions ${r.requests.compaction} in ${r.tokens.uncachedInput}+${r.tokens.cacheRead}cr out ${r.tokens.output} ${r.seconds}s ${r.provider.stop||""}`)')"
    case "$(tail -1 "$RESULTS")" in *'"phase":"held"'*) held=$((held + 1)); [ $held -ge 2 ] && { say "STOPPED: a second run was held"; exit 6; } ;; esac
  done
done
say "campaign complete: $(wc -l < "$RESULTS" | tr -d ' ') runs"

#!/bin/sh
# The V3.1 follow-up (plan-v31.json). PREPARED, NOT RUN: it starts real inference and needs the owner's approval of the plan.
# usage: campaign-v31.sh <stage dir holding the prepared hosts native/, recall-only/ and full/> "<owner approval text>"
#
# Each host was prepared with scripts/Prepare-NovaDevHost.sh from the frozen commit on its own port, written to <host>/bench-port, with the
# plan's nova-compaction and the arm's nova-continuum settings, and recomposed. One gate run first; then four tasks on three arms.
# It never repeats or discards a run. It stops on the guard's STOP file, on the second held run, when a run produced no result, when the
# frozen state no longer verifies, or when recorded input passes the cap.
set -u
[ $# -eq 2 ] && [ -n "$2" ] || { echo "usage: campaign-v31.sh <stage dir> \"<owner approval text>\"" >&2; exit 2; }
STAGE=$1; APPROVAL=$2; CAP=40000000
HERE=$(cd "$(dirname "$0")" && pwd)
NODE="$HOME/Nexus-DSH-0.2.2-Test/root/runtime/node/bin/node"
RESULTS="$STAGE/results.jsonl"; GATE="$STAGE/gate.jsonl"; STOP="$STAGE/STOP"; PROGRESS="$STAGE/progress.log"
say() { echo "$(date +%H:%M:%S) $*" | tee -a "$PROGRESS"; }
read_result() { tail -1 "$1" | "$NODE" -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($2)"; }
# the arm's settings are really in its host
for arm in native recall-only full; do
  S="$STAGE/$arm/root/data/nexus-settings.yaml"
  [ -f "$S" ] && [ -f "$STAGE/$arm/bench-port" ] || { echo "host $arm is not prepared" >&2; exit 2; }
  grep -q 'thresholdRatio: 0.05' "$S" && grep -q 'retainRatio: 0.01' "$S" || { echo "host $arm lacks the plan's compaction settings" >&2; exit 2; }
  case "$arm" in native) grep -q 'enabled: false' "$S" ;; *) grep -q "mode: $arm" "$S" ;; esac || { echo "host $arm does not have its arm's Continuum settings" >&2; exit 2; }
done
held=0

# run <task> <strategy> <seed> <arm> <results file>
run() {
  task=$1; strategy=$2; seed=$3; arm=$4; out=$5
  [ -e "$STOP" ] && { say "STOPPED before $task/$arm: $(cat "$STOP")"; exit 3; }
  if [ -f "$out" ] && grep -q "\"task\":\"$task\",\"seed\":\"$seed\",\"arm\":\"$arm\"" "$out"; then say "already recorded: $task/$arm"; return 0; fi
  "$NODE" "$HERE/freeze.cjs" verify >> "$PROGRESS" 2>&1 || { say "the frozen state does not verify: nothing submitted"; exit 8; }
  used=$(cat "$RESULTS" "$GATE" 2>/dev/null | "$NODE" -e "console.log(require('fs').readFileSync(0,'utf8').split('\n').filter(Boolean).reduce((n,l)=>{const t=JSON.parse(l).tokens;return n+t.uncachedInput+t.cacheRead+t.cacheWrite},0))")
  [ "$used" -lt "$CAP" ] || { say "STOPPED: recorded input $used passed the cap $CAP"; exit 9; }
  H="$STAGE/$arm"; port=$(cat "$H/bench-port")
  : > "$H/dsh.out.log"
  env -i HOME="$HOME" USER="$USER" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin NODE_OPTIONS="--require $HERE/egress-guard.cjs" NEXUS_BENCH_GUARD_LOG="$STAGE/guard-$arm.jsonl" NEXUS_BENCH_STOP="$STOP" sh "$H/start.sh" --nova-simulated-sentry "bench-force-$strategy" >> "$PROGRESS" 2>&1 || { say "host $arm did not start"; exit 4; }
  n=0; while [ $n -lt 120 ] && ! grep -q "token=" "$H/dsh.out.log"; do "$NODE" -e 'setTimeout(()=>{},1000)'; n=$((n + 1)); done
  # no task is submitted unless the guard is running inside THIS host process
  grep -q "\"loaded\":true,\"pid\":$(cat "$H/pid")}" "$STAGE/guard-$arm.jsonl" 2>/dev/null || { say "the egress guard is not active in the $arm host: nothing submitted"; sh "$H/stop.sh" >> "$PROGRESS" 2>&1; exit 7; }
  say "run $task / $arm / $seed ($strategy)"
  lines_before=$([ -f "$out" ] && wc -l < "$out" || echo 0)
  NEXUS_BENCH_OWNER_APPROVAL="$APPROVAL" NEXUS_BENCH_GUARD_LOG="$STAGE/guard-$arm.jsonl" NEXUS_BENCH_STOP="$STOP" "$NODE" "$HERE/run-task.mjs" "$H" "$port" "$task" "$seed" "$arm" "$out" > "$STAGE/run-$seed-$arm.log" 2>&1
  sh "$H/stop.sh" >> "$PROGRESS" 2>&1
  lines_after=$([ -f "$out" ] && wc -l < "$out" || echo 0)
  [ "$lines_after" -gt "$lines_before" ] || { say "no result for $task/$arm (see run-$seed-$arm.log)"; exit 5; }
  say "$(read_result "$out" '`  phase ${r.phase} criteria ${r.acceptance.criteria.filter(c=>c.pass).length}/${r.acceptance.criteria.length} compactions ${r.continuity.compactionsSucceeded} ok ${r.continuity.compactionsFailed} failed, repeats ${r.continuity.repeatedUnchangedReadsAfterCompaction}, in ${r.tokens.uncachedInput}+${r.tokens.cacheRead}cr out ${r.tokens.output} ${r.seconds}s ${r.provider.stop||""}`')"
  if [ "$(read_result "$out" 'r.phase')" = held ]; then held=$((held + 1)); [ $held -lt 2 ] || { say "STOPPED: a second run was held"; exit 6; }; fi
}

run audit-table simple v31-gate native "$GATE"
ok=$(read_result "$GATE" 'r.continuity.compactionsSucceeded >= 2 && r.continuity.compactionsFailed <= 0.2 * (r.continuity.compactionsSucceeded + r.continuity.compactionsFailed) && !r.provider.stop ? "yes" : "no"')
[ "$ok" = yes ] || { say "GATE FAILED: the campaign does not start"; exit 10; }
say "gate passed"
i=0
for spec in audit-table:simple incident-ledger:simple layered-spec:complex moving-target:simple; do
  task=${spec%%:*}; strategy=${spec##*:}
  case $((i % 3)) in 0) order="native recall-only full" ;; 1) order="recall-only full native" ;; *) order="full native recall-only" ;; esac
  i=$((i + 1))
  for arm in $order; do run "$task" "$strategy" "v31-$task" "$arm" "$RESULTS"; done
done
say "campaign complete: $(wc -l < "$RESULTS" | tr -d ' ') runs"
"$NODE" "$HERE/score.cjs" "$RESULTS" > "$STAGE/score.json" && say "verdict: $("$NODE" -e "console.log(require('$STAGE/score.json').verdict)")"

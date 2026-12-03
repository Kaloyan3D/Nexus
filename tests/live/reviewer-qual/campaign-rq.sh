#!/bin/sh
# Reviewer live qualification (rq-plan.json): ONE campaign of the 33 frozen reviews, OpenCode Go only, behind the egress guard.
# usage: campaign-rq.sh <stage dir> <inputs dir> <prepared host dir (its DSH app and cordis patch)> "<owner approval text>"
# Refuses unless the frozen state verifies. Records the OpenCode Go allowance meter before and after. Never repeats a recorded review.
set -u
[ $# -ge 4 ] && [ -n "$4" ] || { echo "usage: campaign-rq.sh <stage dir> <inputs dir> <host dir> \"<owner approval text>\"" >&2; exit 2; }
STAGE=$1; INPUTS=$2; H=$3; APPROVAL=$4
HERE=$(cd "$(dirname "$0")" && pwd)
NODE="$H/root/runtime/node/bin/node"; APP="$H/root/app"; PATCH="$H/root/data/cordis.patch.yml"
[ -x "$NODE" ] && [ -f "$APP/package.json" ] && [ -f "$PATCH" ] || { echo "host $H is not prepared" >&2; exit 2; }
mkdir -p "$STAGE"; STOP="$STAGE/STOP"; PROGRESS="$STAGE/progress.log"
say() { echo "$(date +%H:%M:%S) $*" | tee -a "$PROGRESS"; }
"$NODE" "$HERE/rq-freeze.cjs" verify "$INPUTS" >> "$PROGRESS" 2>&1 || { say "the frozen state does not verify: nothing sent"; exit 8; }
[ -e "$STOP" ] && { say "STOPPED: $(cat "$STOP")"; exit 3; }
KEY=$(sed -n 's/^OPENCODE_API_KEY=//p' "$HOME/Projects/Nexus/.env" | head -1 | tr -d '"'"'")
[ -n "$KEY" ] || { say "no OpenCode Go key"; exit 3; }
meter() { ( date -u +%Y-%m-%dT%H:%M:%SZ; curl -s -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://opencode.ai/inference/go/v1/usage ) > "$STAGE/allowance-$1.txt" 2>&1; }
meter before
say "run the reviewer qualification"
env -i HOME="$HOME" USER="$USER" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$STAGE/tmp" AIH_HOST_APP="$APP" OPENCODE_API_KEY="$KEY" \
  NODE_OPTIONS="--require $HERE/egress-guard-usage.cjs" NEXUS_BENCH_GUARD_LOG="$STAGE/guard.jsonl" NEXUS_BENCH_STOP="$STOP" NEXUS_RQ_APPROVAL="$APPROVAL" \
  sh -c "mkdir -p '$STAGE/tmp'; '$NODE' '$HERE/rq-run.cjs' '$INPUTS' '$PATCH' '$STAGE/results.jsonl'" >> "$STAGE/run.log" 2>&1
rc=$?
meter after
say "rq-run exit $rc; counted reviews: $(grep -c '"counted":true' "$STAGE/results.jsonl" 2>/dev/null || echo 0)"
exit $rc

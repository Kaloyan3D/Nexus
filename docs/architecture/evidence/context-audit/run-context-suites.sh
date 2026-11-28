#!/bin/sh
# Every context suite against the shipped code, then the setup-dependent ones again with a fixture Git identity, then the research suites in the
# repository's laboratory. No network beyond loopback (no-network.sb), empty environment, temporary HOME.
# usage (from the repository root, with an `app` link to the pinned DSH app):  sh docs/architecture/evidence/context-audit/run-context-suites.sh <install-root> <out-dir>
set -u
ROOT=$1; OUT=$2; HERE=$(cd "$(dirname "$0")" && pwd); NODE="$ROOT/runtime/node/bin/node"
mkdir -p "$OUT/home" "$OUT/tmp" "$OUT/logs"
printf '[user]\n\tname = audit fixture\n\temail = audit@localhost\n' > "$OUT/gitconfig"
run() { env -i HOME="$OUT/home" TMPDIR="$OUT/tmp" LANG=en_US.UTF-8 PATH="$ROOT/runtime/pwsh:$ROOT/runtime/node/bin:/usr/bin:/bin:/usr/sbin:/sbin" AIH_HOST_APP="$ROOT/app" NEXUS_RUNTIME_ROOT="$ROOT" AIH_TEST_PWSH="$ROOT/runtime/pwsh/pwsh" "$@" </dev/null; }
box() { run /usr/bin/timeout 900 /usr/bin/sandbox-exec -f "$HERE/no-network.sb" "$NODE" "$@"; }
: > "$OUT/shipped.txt"
for t in tests/Context*.Tests.cjs; do box "$t" > "$OUT/logs/$(basename "$t").log" 2>&1; echo "$? $t" >> "$OUT/shipped.txt"; done
: > "$OUT/rerun-and-laboratory.txt"
export_id="GIT_CONFIG_GLOBAL=$OUT/gitconfig"
for n in ContextRestrictedInstallV2 ContextRestrictedProductionV2 ContextRestrictedProjectionV2; do run env "$export_id" /usr/bin/sandbox-exec -f "$HERE/no-network.sb" "$NODE" "tests/$n.Tests.cjs" > "$OUT/logs/$n.rerun.log" 2>&1; echo "other $? $n" >> "$OUT/rerun-and-laboratory.txt"; done
for n in $("$NODE" -e "console.log(require('./tests/Ccv2ResearchRunner.cjs').RESEARCH_SUITES.join(' '))"); do run env "$export_id" /usr/bin/timeout 900 /usr/bin/sandbox-exec -f "$HERE/no-network.sb" "$NODE" tests/Ccv2ResearchRunner.cjs "$n" > "$OUT/logs/lab-$(basename "$n").log" 2>&1; echo "lab $? $n" >> "$OUT/rerun-and-laboratory.txt"; done

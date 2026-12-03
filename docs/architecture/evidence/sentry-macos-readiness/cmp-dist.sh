#!/bin/sh
# cmp-dist.sh <rootA> <rootB>: compare compiled output of the audited projects
A="$1"; B="$2"
for d in packages/*/dist apps/cli/dist apps/runtime/dist apps/desktop/dist/main; do
  ( cd "$A" && find $d -type f ! -name '*.tsbuildinfo' 2>/dev/null | sort ) > /tmp/cmpA.$$ 
  ( cd "$B" && find $d -type f ! -name '*.tsbuildinfo' 2>/dev/null | sort ) > /tmp/cmpB.$$
  onlyA=$(comm -23 /tmp/cmpA.$$ /tmp/cmpB.$$ | wc -l | tr -d ' '); onlyB=$(comm -13 /tmp/cmpA.$$ /tmp/cmpB.$$ | wc -l | tr -d ' ')
  diffs=0; total=0
  for f in $(comm -12 /tmp/cmpA.$$ /tmp/cmpB.$$); do total=$((total+1)); a=$(shasum -a 256 "$A/$f" | cut -c1-16); b=$(shasum -a 256 "$B/$f" | cut -c1-16); [ "$a" = "$b" ] || { diffs=$((diffs+1)); echo "  DIFF $f"; }; done
  echo "$d common=$total differing=$diffs onlyInFirst=$onlyA onlyInSecond=$onlyB"
done
rm -f /tmp/cmpA.$$ /tmp/cmpB.$$

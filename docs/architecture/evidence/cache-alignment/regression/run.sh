#!/bin/sh
# run each listed suite in lane root $1 with its real exit code; list file $2; output summary $3
L=$1; LIST=$2; OUT=$3; : > "$OUT"
while read s; do
  [ -z "$s" ] && continue
  t0=$(date +%s)
  env -i HOME="$L.home" USER="$USER" LANG=en_US.UTF-8 TMPDIR="$L.tmp" PATH="$L/runtime/pwsh:$L/runtime/node/bin:/usr/bin:/bin:/usr/sbin:/sbin" AIH_TOOLCHAIN_ROOT="$L" NEXUS_RUNTIME_ROOT="$L" AIH_HOST_APP="$L/app" AIH_INSTALL_ROOT="$L" DSH_HOME="$L/data" sh -c "cd '$L' && timeout 900 node 'tests/$s'" > "$OUT.$s.log" 2>&1
  echo "$? $(( $(date +%s) - t0 ))s $s $(grep -c '^PASS' "$OUT.$s.log")" >> "$OUT"
done < "$LIST"
echo DONE >> "$OUT"

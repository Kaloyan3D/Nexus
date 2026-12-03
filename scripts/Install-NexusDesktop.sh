#!/bin/sh
# Desktop app first launch / upgrade: install the bundled release root into the user's Application Support and make it runnable THERE.
#
#   sh Install-NexusDesktop.sh <bundled root> <target root>
#
# - same REVISION already installed: nothing to do;
# - otherwise the bundled root is cloned (APFS clone when possible) to <target>.new, the previous installation's data/ (credentials, sessions,
#   settings, Nova records) is carried over untouched, and <target> is replaced atomically (the old tree is kept as <target>.previous);
# - the home patch (the only install-path-specific file) is regenerated for the new location;
# - the production Nova configuration is seeded when absent, and production Nova is enabled by default (owner decision 2026-12-03) unless the
#   owner turned it off before; an installation that cannot be enabled (configuration not ready) installs anyway with Nova off.
set -eu
SRC=$1; DST=$2
[ -f "$SRC/REVISION" ] || { echo "not a Nexus release root: $SRC" >&2; exit 1; }
if [ -f "$DST/REVISION" ] && cmp -s "$SRC/REVISION" "$DST/REVISION"; then echo "installed: $(cat "$DST/REVISION")"; exit 0; fi
mkdir -p "$(dirname "$DST")"; chmod 700 "$(dirname "$DST")"; rm -rf "$DST.new"   # the per-user installation folder is owner-only
cp -c -R "$SRC" "$DST.new" 2>/dev/null || cp -R "$SRC" "$DST.new"
if [ -d "$DST/data" ]; then
  # the user's state is carried over; the release-managed files that live in data/ (prepared closures, host plugins) come from the new release
  rm -rf "$DST.new/data.release"; mv "$DST.new/data" "$DST.new/data.release"
  cp -c -R "$DST/data" "$DST.new/data" 2>/dev/null || cp -R "$DST/data" "$DST.new/data"
  for m in .agent-presets Routing-Integrity.cjs OpenCode-SessionHeader.cjs; do rm -rf "$DST.new/data/$m"; [ -e "$DST.new/data.release/$m" ] && cp -c -R "$DST.new/data.release/$m" "$DST.new/data/$m" 2>/dev/null || { [ -e "$DST.new/data.release/$m" ] && cp -R "$DST.new/data.release/$m" "$DST.new/data/$m"; }; done
  rm -rf "$DST.new/data.release"
fi
mkdir -p "$DST.new/logs" "$DST.new/data/logs"
chmod 700 "$DST.new/data"
rm -rf "$DST.previous"; [ -d "$DST" ] && mv "$DST" "$DST.previous"; mv "$DST.new" "$DST"
# the home patch names the installation's own closure files by absolute path: generated at the final location; then the production configuration is seeded
"$DST/runtime/node/bin/node" "$DST/scripts/Build-NexusHomePatch.cjs" "$DST" >/dev/null
APPROVED=""; [ -f "$DST/config/nexus/budget-approval.json" ] && APPROVED=$("$DST/runtime/node/bin/node" -e "process.stdout.write(require(process.argv[1]).approvedAt||'')" "$DST/config/nexus/budget-approval.json")
if [ -n "$APPROVED" ]; then "$DST/runtime/node/bin/node" "$DST/scripts/Seed-NovaProductionConfig.cjs" "$DST" "$DST/data" --budget-approved-at "$APPROVED"; else "$DST/runtime/node/bin/node" "$DST/scripts/Seed-NovaProductionConfig.cjs" "$DST" "$DST/data"; fi
"$DST/runtime/node/bin/node" "$DST/scripts/Enable-NovaProduction.cjs" "$DST" --install-default || echo "Nexus Nova was not enabled by default (see above); enable it from the Nexus menu" >&2
echo "installed: $(cat "$DST/REVISION")"

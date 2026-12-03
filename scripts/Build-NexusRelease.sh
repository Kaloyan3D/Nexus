#!/bin/sh
# NX-19: build the standalone macOS ARM64 Nexus release root (no development checkout needed to run it).
#
#   sh scripts/Build-NexusRelease.sh <source repo> <out dir> [<revision>]
#
# - the source is the exact revision (git archive; the checkout is never modified);
# - the pinned runtimes (Node, PowerShell) and the installed DSH app modules are taken from an already provisioned donor installation
#   ($NEXUS_RELEASE_DONOR, default ~/Nexus-DSH-0.2.2-Test/root) so the build is offline and reproducible; the donor's data/ (credentials,
#   sessions, settings) is NEVER copied;
# - the release is installed by the project's own installer (setup.sh, --skip-dependency-install) into <out>/root with an isolated HOME;
# - the approved Continuum settings (cache-aligned native compaction) are applied; the packaged Sentry CLI client for the installed Sentry
#   desktop app is built read-only from the Sentry checkout ($NEXUS_SENTRY_SOURCE, commit 536591fb, product 2.0.4) when available;
# - Nexus Nova stays OFF: production is enabled only by the owner (nexus nova enable / the desktop app), with an owner-approved budget.
set -eu
SRC=$(cd "$1" && pwd); OUT=$2; REV=${3:-HEAD}
DONOR=${NEXUS_RELEASE_DONOR:-$HOME/Nexus-DSH-0.2.2-Test/root}
SENTRY_SRC=${NEXUS_SENTRY_SOURCE:-$HOME/Projects/Sentry}
[ "$(uname -s)/$(uname -m)" = "Darwin/arm64" ] || { echo "macOS arm64 only" >&2; exit 1; }
for d in runtime/node runtime/pwsh app/node_modules; do [ -e "$DONOR/$d" ] || { echo "donor lacks $d: $DONOR" >&2; exit 1; }; done
rm -rf "$OUT"; mkdir -p "$OUT/src" "$OUT/home" "$OUT/bin" "$OUT/tmp"
OUT=$(cd "$OUT" && pwd)
git -C "$SRC" archive "$REV" | tar -x -C "$OUT/src"
git -C "$SRC" rev-parse "$REV" > "$OUT/REVISION"
# the closure tool admits tracked files only: the extracted revision becomes a throwaway repository of exactly that tree
( cd "$OUT/src" && git init -q && git add -A && git -c user.name=release -c user.email=release@localhost commit -qm "release $(cat "$OUT/REVISION")" )
ROOT="$OUT/root"; mkdir -p "$ROOT"
# provisioned runtimes and DSH modules (APFS clones: fast, no extra space)
cp -c -R "$DONOR/runtime" "$ROOT/runtime"; cp -c -R "$DONOR/app" "$ROOT/app"
rm -rf "$ROOT/runtime/sentry-cli"
export HOME="$OUT/home" TMPDIR="$OUT/tmp" PATH="$ROOT/runtime/node/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
unset AIH_INSTALL_ROOT DSH_HOME AIH_HOST_APP NEXUS_NOVA_DEV_ACTIVATION OPENCODE_API_KEY || true
git config --global user.name nexus >/dev/null 2>&1 || true
( cd "$OUT/src" && sh ./setup.sh --install-root "$ROOT" --skip-dependency-install --skip-deepseek-login --skip-openai-login --skip-local-checks --skip-path-check --user-bin "$OUT/bin" ) > "$OUT/setup.log" 2>&1 || { tail -30 "$OUT/setup.log" >&2; exit 1; }
# approved Continuum settings (never overwrites; refuses nova-continuum)
node "$ROOT/scripts/Apply-NexusCompetitionSettings.cjs" "$ROOT" >> "$OUT/setup.log" 2>&1
pwsh_bin="$ROOT/runtime/pwsh/pwsh"
"$pwsh_bin" -NoLogo -NoProfile -File "$ROOT/scripts/Install-NexusPresets.ps1" -InstallRoot "$ROOT" >> "$OUT/setup.log" 2>&1
# the Sentry CLI client the desktop connector drives (read-only build from the Sentry checkout)
if [ -d "$SENTRY_SRC/.git" ]; then
  node "$ROOT/scripts/Build-SentryCli.mjs" --source "$SENTRY_SRC" --commit 536591fb --version 2.0.4 --out "$ROOT/runtime/sentry-cli" --node "$ROOT/runtime/node/bin/node" --relocatable >> "$OUT/setup.log" 2>&1
fi
# nothing user-specific, nothing from the build machine in the release
rm -rf "$ROOT/data/sessions" "$ROOT/data/logs" "$ROOT/logs" "$ROOT/data/tmp" "$ROOT/data/.credentials.yaml" "$ROOT/data/.anonymous-user-id" "$ROOT/data/install-source-root" 2>/dev/null || true
rm -rf "$ROOT/tests" 2>/dev/null || true
mkdir -p "$ROOT/logs" "$ROOT/data/logs"   # the launcher redirects the host output here
cp "$OUT/REVISION" "$ROOT/REVISION"
echo "release root: $ROOT ($(du -sh "$ROOT" | cut -f1)), revision $(cat "$OUT/REVISION")"

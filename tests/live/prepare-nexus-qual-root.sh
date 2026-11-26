#!/bin/sh
# prepare-nexus-qual-root.sh <destination> [<template-root>] — prepare the Nexus host root used by qualification stages S2/S3 (the REAL Nexus execution).
# Same method as the production-lane roots: an APFS clone of an already-installed Nexus test root (default ~/Nexus-DSH-0.2.2-Test/root), THIS checkout's
# scripts/tests/ui/config/skills/docs synchronized into it, a throwaway git repo over them, the preset dependency closure prepared for every profile and the
# presets installed (without the installed presets the host has no Nexus controller and Nova cannot be configured).
# It contains NO credential: `data/.credentials.yaml` is removed from the clone and the qualification host never copies it (the provider key reaches the host
# child process through its environment only). It runs inside an isolated HOME and an isolated TMPDIR, with egress blackholed. No provider is called.
set -eu
DEST="${1:?destination directory (must not exist)}"
TEMPLATE="${2:-$HOME/Nexus-DSH-0.2.2-Test/root}"
TEMPLATE_HOME="$(dirname "$TEMPLATE")/home"
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
[ -d "$TEMPLATE/app" ] && [ -d "$TEMPLATE/runtime" ] || { echo "template root has no app/ and runtime/: $TEMPLATE" >&2; exit 2; }
[ ! -e "$DEST" ] || { echo "destination exists: $DEST" >&2; exit 2; }
cp -Rc "$TEMPLATE" "$DEST"
rm -f "$DEST/data/.credentials.yaml"
for d in scripts tests ui config skills docs; do rsync -a --delete --exclude node_modules --exclude '.*closure*.json' "$HERE/$d/" "$DEST/$d/"; done
printf '%s' "$HERE" > "$DEST/data/install-source-root"
# the two data-root plugin files the installer (Complete-Install.ps1) copies: the clone's copies are the TEMPLATE's old ones
cp "$HERE/config/Routing-Integrity.cjs" "$HERE/config/OpenCode-SessionHeader.cjs" "$DEST/data/"
H="$DEST.home"; T="$DEST.tmp"; mkdir -p "$H" "$T"; [ -f "$TEMPLATE_HOME/.gitconfig" ] && cp "$TEMPLATE_HOME/.gitconfig" "$H/.gitconfig"
(
  export HOME="$H" TMPDIR="$T" PATH="$DEST/runtime/pwsh:$DEST/runtime/node/bin:$PATH" AIH_TOOLCHAIN_ROOT="$DEST" NEXUS_RUNTIME_ROOT="$DEST" AIH_HOST_APP="$DEST/app"
  export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 NO_PROXY=127.0.0.1,localhost
  unset CODEX_HOME DEEPSEEK_API_KEY OPENCODE_API_KEY OPENROUTER_API_KEY OPENAI_API_KEY ANTHROPIC_AUTH_TOKEN
  cd "$DEST"
  rm -rf .git && git init -q && git add scripts tests ui config skills docs && git commit -q -m qualification-root-source
  for prof in "" engineering deepseek nova host; do node scripts/MusePresetDependencyClosure.cjs prepare "$DEST" "$DEST" $prof > "$T/prepare-$prof.log" 2>&1 || { echo "closure prepare failed ($prof): see $T/prepare-$prof.log" >&2; exit 3; }; done
  "$DEST/runtime/pwsh/pwsh" -NoLogo -NoProfile -File scripts/Install-NexusPresets.ps1 -InstallRoot "$DEST" > "$T/install.log" 2>&1 || { echo "preset install failed: see $T/install.log" >&2; exit 3; }
)
echo "prepared: $DEST (no credential inside; set NEXUS_QUAL_NEXUS_ROOT=$DEST)"

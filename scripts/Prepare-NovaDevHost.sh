#!/bin/sh
# Prepare an ISOLATED development DSH host for Nexus Nova from this checkout (macOS/Linux). It builds a NEW install root next to a donor install
# (the donor supplies only the pinned DSH app and the runtime, by symlink; nothing in it is modified), publishes the Nexus closures, plugins and home
# patch from THIS checkout, and writes start/stop scripts. It never touches a running host, never uses the donor's data or credentials, and the host it
# starts listens on its own port with a placeholder key and a dead proxy (no provider can be reached).
#
#   scripts/Prepare-NovaDevHost.sh <dest-dir> [donor-install-root]
#
# Then:  <dest-dir>/start.sh   (starts the host; Nova stays OFF)
#        <dest-dir>/start.sh --nova [clean|defect|speculative|tools]   (writes a fresh expiring SCRIPTED activation for THIS data root and starts with it)
#        <dest-dir>/start.sh --nova-provider   (PROVIDER mode, owner-authorized paid inference: the worker and the reviewer use the real OpenCode Go route. Only opencode.ai is
#                                               reachable. The key is read BY NAME
#                                               (OPENCODE_API_KEY) from NOVA_DEV_KEY_ENV_FILE, default ~/Projects/Nexus/.env, handed to the host process only, never printed or written)
#        <dest-dir>/start.sh --nova-real [clean|force-complex|force-parallel]   (REAL mode: as provider, plus the real classifier and the real Sentry runtime in Lima via a running tests/live/NovaSentryLimaBroker.mjs;
#                                           NOVA_DEV_BROKER_DESCRIPTOR=<its descriptor file>)
#        <dest-dir>/start.sh --nova-intercept [clean|force-complex|force-parallel]   (TEST mode, no provider is reached: real strategy wiring and the DSH transport, the fake Sentry
#                                           runtime, placeholder keys, and the preload script NOVA_INTERCEPT_SCRIPT answering every provider request)
#        <dest-dir>/start.sh --nova-simulated-sentry [clean]   (as --nova-real for inference: all strategies, the router chooses, only opencode.ai reachable; Sentry is the fake runtime)
#        <dest-dir>/stop.sh    (stops only the host recorded in its own pid file)
set -eu
SRC=$(cd "$(dirname "$0")/.." && pwd)
DEST=${1:?usage: Prepare-NovaDevHost.sh <dest-dir> [donor-install-root]}
DONOR=${2:-$HOME/Nexus-DSH-0.2.2-Test/root}
PORT=${NOVA_DEV_PORT:-3091}

[ -d "$DONOR/app/node_modules/@deepseek-ai/cordis" ] || { echo "the donor install has no pinned DSH app: $DONOR/app" >&2; exit 1; }
[ -x "$DONOR/runtime/node/bin/node" ] && [ -x "$DONOR/runtime/pwsh/pwsh" ] || { echo "the donor install has no runtime (node, pwsh): $DONOR/runtime" >&2; exit 1; }
mkdir -p "$DEST"; DEST=$(cd "$DEST" && pwd); DONOR=$(cd "$DONOR" && pwd)
case "$DEST/" in "$DONOR"/*|"$SRC"/*) echo "refusing: the destination must be outside the donor install and this checkout" >&2; exit 1;; esac
if [ -n "$(ls -A "$DEST" 2>/dev/null)" ] && [ ! -f "$DEST/.nova-dev-host" ]; then echo "refusing: $DEST is not empty and was not created by this tool" >&2; exit 1; fi
if [ -f "$DEST/pid" ] && kill -0 "$(cat "$DEST/pid")" 2>/dev/null; then echo "refusing: the host recorded in $DEST/pid is running; run stop.sh first" >&2; exit 1; fi
NODE="$DONOR/runtime/node/bin/node"; PWSH="$DONOR/runtime/pwsh/pwsh"
touch "$DEST/.nova-dev-host"; ROOT="$DEST/root"; rm -rf "$ROOT"; mkdir -p "$ROOT" "$DEST/home" "$DEST/tmp"
ln -s "$DONOR/app" "$ROOT/app"; ln -s "$DONOR/runtime" "$ROOT/runtime"
for d in config scripts bin ui skills; do cp -R "$SRC/$d" "$ROOT/$d"; done
mkdir -p "$ROOT/tests/lib" "$ROOT/docs"; cp "$SRC/tests/lib/FakeSentryCli.cjs" "$SRC/tests/lib/ResponsesTransport.cjs" "$SRC/tests/lib/S3Evidence.cjs" "$ROOT/tests/lib/"
cp "$SRC/setup.sh" "$SRC/README.md" "$ROOT/" 2>/dev/null || true
# data: only the donor's static configuration; never sessions, logs, state, credentials or any Nexus execution record
mkdir -p "$ROOT/data/routing"
for f in nexus-settings.yaml; do [ -e "$DONOR/data/$f" ] && cp "$DONOR/data/$f" "$ROOT/data/$f"; done
# the installer's own managed-route sync, so the DSH provider routes are the ones THIS checkout ships (user-owned routes stay as they are)
if [ -e "$ROOT/data/nexus-settings.yaml" ]; then
  "$DONOR/runtime/pwsh/pwsh" -NoLogo -NoProfile -Command "\$ErrorActionPreference='Stop'; . '$ROOT/scripts/SettingsMigration.ps1'; \$r = Sync-AihManagedSettings -TemplatePath '$ROOT/config/settings.yaml' -SettingsPath '$ROOT/data/nexus-settings.yaml' -ModelRegistryPath '$ROOT/config/model-registry.json'; 'managed DSH routes: upgraded=' + (\$r.UpgradedRoutes -join ',') + ' added=' + (\$r.AddedRoutes -join ',') + ' kept-user=' + (\$r.SkippedUserRoutes -join ',')"
fi
# the two plugin files Complete-Install.ps1 copies next to the data root
cp "$SRC/config/Routing-Integrity.cjs" "$SRC/config/OpenCode-SessionHeader.cjs" "$ROOT/data/"
for d in completion evaluation intelligence; do [ -d "$DONOR/data/$d" ] && cp -R "$DONOR/data/$d" "$ROOT/data/$d"; done
export HOME="$DEST/home" TMPDIR="$DEST/tmp" AIH_INSTALL_ROOT="$ROOT" DSH_HOME="$ROOT/data" AIH_HOST_APP="$ROOT/app"
export PATH="$DONOR/runtime/node/bin:$DONOR/runtime/pwsh:$PATH" DEEPSEEK_API_KEY="nx-dev-placeholder-not-a-real-key"
for profile in "" engineering nova host; do "$NODE" "$SRC/scripts/MusePresetDependencyClosure.cjs" prepare "$SRC" "$ROOT" $profile >/dev/null; done
"$PWSH" -NoLogo -NoProfile -File "$ROOT/scripts/Install-NexusUi.ps1" -InstallRoot "$ROOT" -SourceRoot "$ROOT"
"$PWSH" -NoLogo -NoProfile -File "$ROOT/scripts/Install-NexusPresets.ps1" -InstallRoot "$ROOT"

cat > "$DEST/start.sh" <<EOS
#!/bin/sh
# Start the isolated Nexus Nova development host on port $PORT. \`--nova [scenario]\` writes a fresh activation bound to THIS data root.
set -eu
T="$DEST"; ROOT="\$T/root"; REAL_HOME="\$HOME"
export HOME="\$T/home" TMPDIR="\$T/tmp" AIH_INSTALL_ROOT="\$ROOT" DSH_HOME="\$ROOT/data" AIH_HOST_APP="\$ROOT/app" AIH_PORT=$PORT
export AIH_OAUTH_BASE_URL="http://127.0.0.1:10599/v1" DEEPSEEK_API_KEY="nx-dev-placeholder-not-a-real-key"
export NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 NO_PROXY=127.0.0.1,localhost AIH_PWSH_HOST="$PWSH"
unset CODEX_HOME OPENCODE_API_KEY OPENAI_API_KEY ANTHROPIC_AUTH_TOKEN OPENROUTER_API_KEY NEXUS_NOVA_DEV_ACTIVATION || true
if [ -f "\$T/pid" ] && kill -0 "\$(cat "\$T/pid")" 2>/dev/null; then echo "already running (pid \$(cat "\$T/pid"))"; exit 0; fi
if [ "\${1:-}" = "--nova" ]; then
  "$NODE" "\$ROOT/scripts/Nova-DevActivation.cjs" write "\$ROOT" "\$ROOT/data" --scenario="\${2:-defect}" --out="\$T/nova-dev-activation.json" >/dev/null
  export NEXUS_NOVA_DEV_ACTIVATION="\$T/nova-dev-activation.json"; echo "Nova development activation: scenario \${2:-defect} (expires in 24 h)"
elif [ "\${1:-}" = "--nova-intercept" ]; then
  : "\${NOVA_INTERCEPT_SCRIPT:?--nova-intercept needs NOVA_INTERCEPT_SCRIPT (the test preload that answers provider requests)}"
  "$NODE" "\$ROOT/scripts/Nova-DevActivation.cjs" write "\$ROOT" "\$ROOT/data" --mode=intercepted --scenario=\${2:-clean} --out="\$T/nova-dev-activation.json" >/dev/null
  export NEXUS_NOVA_DEV_ACTIVATION="\$T/nova-dev-activation.json"
  export OPENCODE_API_KEY="nx-intercept-placeholder-opencode" ZAI_API_KEY="nx-intercept-placeholder-zai"
  export NODE_OPTIONS="--require \$NOVA_INTERCEPT_SCRIPT"
  echo "Nova development activation: intercepted mode (no provider is reached; expires in 24 h)"
elif [ "\${1:-}" = "--nova-provider" ] || [ "\${1:-}" = "--nova-real" ] || [ "\${1:-}" = "--nova-simulated-sentry" ] || [ "\${1:-}" = "--nova-desktop" ]; then
  MODE=provider; EXTRA=""
  [ "\${1:-}" = "--nova-simulated-sentry" ] && MODE=simulated-sentry
  # --nova-desktop: the INSTALLED Sentry desktop app (R4/R5); the connector needs the operator's own HOME and per-user temp directory (this host runs with isolated ones)
  if [ "\${1:-}" = "--nova-desktop" ]; then MODE=desktop; export NEXUS_SENTRY_DESKTOP_HOME="\$REAL_HOME" NEXUS_SENTRY_DESKTOP_TMPDIR="\$(/usr/bin/getconf DARWIN_USER_TEMP_DIR)"; fi
  if [ "\${1:-}" = "--nova-real" ]; then MODE=real; EXTRA="--broker=\${NOVA_DEV_BROKER_DESCRIPTOR:?--nova-real needs NOVA_DEV_BROKER_DESCRIPTOR (the descriptor tests/live/NovaSentryLimaBroker.mjs wrote)}"; export LIMA_HOME="\${LIMA_HOME:-\$REAL_HOME/.lima}"; fi
  KEYFILE="\${NOVA_DEV_KEY_ENV_FILE:-\$REAL_HOME/Projects/Nexus/.env}"
  KEY=\$(sed -n 's/^OPENCODE_API_KEY=//p' "\$KEYFILE" 2>/dev/null | head -n 1); KEY=\${KEY#\"}; KEY=\${KEY%\"}
  [ -n "\$KEY" ] || { echo "no OPENCODE_API_KEY in \$KEYFILE: nothing started" >&2; exit 1; }
  "$NODE" "\$ROOT/scripts/Nova-DevActivation.cjs" write "\$ROOT" "\$ROOT/data" --mode=\$MODE \$EXTRA --scenario=\${2:-clean} --out="\$T/nova-dev-activation.json" >/dev/null
  export NEXUS_NOVA_DEV_ACTIVATION="\$T/nova-dev-activation.json" OPENCODE_API_KEY="\$KEY"
  # paid modes reach ONLY OpenCode: every other outbound request of the host (DSH's own DeepSeek model listing included) stays on the dead proxy
  export NO_PROXY=127.0.0.1,localhost,opencode.ai
  unset KEY
  echo "Nova development activation: \$MODE mode (expires in 24 h)"
else echo "Nova stays OFF (no activation)"; fi
cd "\$ROOT/data"
nohup "$NODE" "\$ROOT/app/node_modules/@deepseek-ai/dsh/lib/bin.js" web --no-open --port $PORT > "\$T/dsh.out.log" 2> "\$T/dsh.err.log" &
echo \$! > "\$T/pid"; echo "started pid \$(cat "\$T/pid") on http://127.0.0.1:$PORT (logs: \$T/dsh.out.log)"
EOS
cat > "$DEST/stop.sh" <<EOS
#!/bin/sh
# Stop only the host recorded in this directory's pid file (no pkill, no pattern matching).
T="$DEST"
[ -f "\$T/pid" ] || { echo "no pid file: nothing to stop"; exit 0; }
P=\$(cat "\$T/pid")
if kill -0 "\$P" 2>/dev/null && ps -p "\$P" -o command= | grep -q "\$T/root/app"; then kill "\$P"; echo "stopped \$P"; else echo "pid \$P is not this host: not touching it"; fi
rm -f "\$T/pid"
EOS
chmod +x "$DEST/start.sh" "$DEST/stop.sh"
echo "prepared: $DEST  (port $PORT; donor $DONOR)"

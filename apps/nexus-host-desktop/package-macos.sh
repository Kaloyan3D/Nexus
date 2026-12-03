#!/bin/sh
# NX-20: assemble Nexus.app (Tauri v2 shell + the standalone release root) and the macOS ARM64 DMG. Offline (cargo --offline).
#
#   sh apps/nexus-host-desktop/package-macos.sh <release root> <out dir>
set -eu
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$1" && pwd); OUT=$2
[ -f "$ROOT/REVISION" ] || { echo "not a release root: $ROOT" >&2; exit 1; }
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' "$HERE/src-tauri/Cargo.toml" | head -1)
( cd "$HERE/src-tauri" && cargo build --release --offline )
rm -rf "$OUT"; mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
APP="$OUT/Nexus.app"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$HERE/src-tauri/target/release/nexus-host-desktop" "$APP/Contents/MacOS/Nexus"
# icon
ICONSET="$OUT/icon.iconset"; mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do sips -z $s $s "$HERE/src-tauri/icons/icon.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null; d=$((s*2)); sips -z $d $d "$HERE/src-tauri/icons/icon.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null; done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Nexus.icns"; rm -rf "$ICONSET"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Nexus</string>
  <key>CFBundleDisplayName</key><string>Nexus</string>
  <key>CFBundleIdentifier</key><string>dev.nexus.host</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleExecutable</key><string>Nexus</string>
  <key>CFBundleIconFile</key><string>Nexus</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSArchitecturePriority</key><array><string>arm64</string></array>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>Nexus shows its own local host (127.0.0.1) in this window.</string>
  <key>NexusRevision</key><string>$(cat "$ROOT/REVISION")</string>
</dict></plist>
PLIST
cp -c -R "$ROOT" "$APP/Contents/Resources/nexus-root" 2>/dev/null || cp -R "$ROOT" "$APP/Contents/Resources/nexus-root"
# ad-hoc signature (local distribution; Developer ID signing and notarization need the owner's certificate)
codesign --force --sign - "$APP/Contents/MacOS/Nexus"
codesign --force --sign - "$APP" 2>/dev/null || true
# DMG: the app and a link to /Applications
STAGE="$OUT/dmg"; mkdir -p "$STAGE"; mv "$APP" "$STAGE/"; ln -s /Applications "$STAGE/Applications"
hdiutil create -volname "Nexus $VERSION" -srcfolder "$STAGE" -fs APFS -format UDZO -ov "$OUT/Nexus-$VERSION-arm64.dmg" >/dev/null
mv "$STAGE/Nexus.app" "$OUT/"; rm -rf "$STAGE"
shasum -a 256 "$OUT/Nexus-$VERSION-arm64.dmg" | tee "$OUT/Nexus-$VERSION-arm64.dmg.sha256"
ls -la "$OUT"

#!/bin/sh
# lane root by the recipe of the earlier full lanes: APFS clone of the donor install, the source commit's tree, a throwaway git repo,
# every closure profile prepared, the presets and UI installed, and the donor's .gitconfig in an isolated HOME.
set -eu
SRC=$1; L=$2; REV=${3:-HEAD}; DONOR=$HOME/Nexus-DSH-0.2.2-Test
rm -rf "$L" "$L.home" "$L.tmp"
cp -c -R "$DONOR/root" "$L"
mkdir -p "$L.home" "$L.tmp"; cp "$DONOR/home/.gitconfig" "$L.home/.gitconfig"
for d in scripts tests ui config skills docs; do rm -rf "$L/$d"; done
git -C "$SRC" archive "$REV" scripts tests ui config skills docs | tar -x -C "$L"
cd "$L"; rm -rf .git; git init -q; git add scripts tests ui config skills docs; git -c user.name=lane -c user.email=lane@localhost commit -qm lane
export HOME="$L.home" TMPDIR="$L.tmp" PATH="$L/runtime/pwsh:$L/runtime/node/bin:/usr/bin:/bin:/usr/sbin:/sbin" AIH_INSTALL_ROOT="$L" DSH_HOME="$L/data" AIH_HOST_APP="$L/app"
# as scripts/Complete-Install.ps1 does: the home-patch plugin modules relative to $DSH_HOME come from this tree, not the donor's data/
# (the 2026-11-30 first regression missed this: the donor's stale data/Routing-Integrity.cjs failed the RealHost suites)
cp config/Routing-Integrity.cjs config/OpenCode-SessionHeader.cjs data/; cp config/home.cordis.patch.yml data/cordis.patch.yml
for profile in "" engineering nova host; do node scripts/MusePresetDependencyClosure.cjs prepare "$L" "$L" $profile >/dev/null; done
pwsh -NoLogo -NoProfile -File scripts/Install-NexusUi.ps1 -InstallRoot "$L" -SourceRoot "$L" >/dev/null
pwsh -NoLogo -NoProfile -File scripts/Install-NexusPresets.ps1 -InstallRoot "$L" >/dev/null
echo "lane ready: $L"

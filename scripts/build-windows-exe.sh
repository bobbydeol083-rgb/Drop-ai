#!/usr/bin/env bash
# Drop AI — build the Windows app from Linux.
# Copyright by Dork Industry.
#
# Produces: <stage>/dist-win/Drop-AI-<version>-windows.zip
#   (zip of the win-unpacked tree; the user extracts once and runs "Drop AI.exe")
#
# Why a zip and not portable/installer:
#  - portable re-extracts ~800MB to %TEMP% on *every* launch, and Windows
#    Defender rescans the whole unsigned tree each time (minutes of dead
#    launch time on the user's machine, reported 2026-10-06).
#  - NSIS needs wine on Linux (its makensis/rcedit steps fail without it).
#  A zip the user extracts once gives instant launches with no extra tooling.
#
# Usage:
#   scripts/build-windows-exe.sh [stage-dir]
#
# Requirements: node >= 20, npm, curl, unzip, and an electron-builder CLI at
# $EB_CLI (default: ~/workspace/.eb-cli/node_modules/electron-builder/out/cli/cli.js).
#
# Lessons baked in (learned the hard way, 2026-10-06):
#  - electron-builder file patterns do NOT support `../` escapes, so the
#    *repo root* must be the electron-builder project (not packages/launcher).
#  - electron-builder runs its own production `npm install`, which mangles the
#    win32 tree (drops win32 native optionals, keeps symlinks). Defeat it with
#    a `beforeBuild` hook that returns false, and pre-install the win32 tree
#    yourself with `npm install --os=win32 --arch=x64 --omit=dev`.
#  - npm workspace symlinks (node_modules/@drop-ai/*) must be replaced with
#    real copies (stripped of nested node_modules) or the packaged app fails
#    with ERR_MODULE_NOT_FOUND.
#  - Never run `npm prune` after the manual tree surgery — it re-fetches
#    everything from the lock file. Do all deletions last.
#  - @huggingface/transformers (dep of @lancedb/lancedb) is only ever loaded
#    via a lazy dynamic import we never trigger — safe to delete (~827MB).
#  - @lancedb/lancedb MUST be a direct dependency of the root package.json.
#    npm persistently nests it under packages/knowledge/node_modules (lockfile
#    pin) when it is only a workspace-transitive dep; the packaged app resolves
#    the @drop-ai/* real copies from the top level only, so a nested lancedb is
#    invisible at runtime ("Cannot find package '@lancedb/lancedb'"). A root
#    direct dep forces top-level placement. The build fails fast if the
#    top-level copy is missing after the win32 install.
#  - rcedit needs wine on Linux; unsigned builds set signAndEditExecutable:false.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
STAGE="${1:-$HOME/workspace/.drop-ai-win-stage}"
EB_CLI="${EB_CLI:-$HOME/workspace/.eb-cli/node_modules/electron-builder/out/cli/cli.js}"

echo "==> staging $REPO -> $STAGE"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cd "$REPO"
for d in README.md plugins docs knowledge packages tests package.json package-lock.json vitest.config.js .gitignore; do
  cp -r "$d" "$STAGE/"
done

echo "==> stripping devDependencies in stage"
cd "$STAGE"
node -e "
const fs = require('fs');
for (const p of ['package.json', 'packages/launcher/package.json']) {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  delete j.devDependencies;
  fs.writeFileSync(p, JSON.stringify(j, null, 2));
}
"

echo "==> installing win32 production dependencies"
npm install --os=win32 --arch=x64 --cpu=x64 --omit=dev --no-audit --no-fund

echo "==> verifying runtime-critical packages are hoisted to the top level"
for req in "@lancedb/lancedb" "@lancedb/lancedb-win32-x64-msvc" "ws" "@modelcontextprotocol/sdk"; do
  if [ ! -f "node_modules/$req/package.json" ]; then
    echo "FATAL: node_modules/$req missing after win32 install (npm left it nested?)" >&2
    exit 1
  fi
done
echo "top-level packages OK"

echo "==> downloading Windows node runtime"
mkdir -p build-res/node-win
cd build-res/node-win
NODE_VER="$(curl -s https://nodejs.org/dist/index.json | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log(JSON.parse(d).find(r=>r.lts).version)})")"
curl -sL -o node.zip "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-win-x64.zip"
unzip -o -j node.zip "node-$NODE_VER-win-x64/node.exe" -d .
rm node.zip
echo "node.exe: $NODE_VER"
cd "$STAGE"

echo "==> downloading Windows ffmpeg/ffprobe (gyan.dev essentials)"
mkdir -p build-res/ffmpeg-win
cd build-res/ffmpeg-win
# Persistent cache survives the stage wipe (proxy drops large downloads).
FFMPEG_CACHE="$HOME/workspace/build-cache/ffmpeg-win"
if [ -f "$FFMPEG_CACHE/ffmpeg.exe" ] && [ -f "$FFMPEG_CACHE/ffprobe.exe" ]; then
  echo "(using cached ffmpeg.exe/ffprobe.exe)"
  cp "$FFMPEG_CACHE/ffmpeg.exe" "$FFMPEG_CACHE/ffprobe.exe" .
elif [ ! -f ffmpeg.exe ] || [ ! -f ffprobe.exe ]; then
  curl -sL -o ffmpeg.zip "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
  unzip -o -j ffmpeg.zip "*/bin/ffmpeg.exe" "*/bin/ffprobe.exe" -d .
  rm ffmpeg.zip
else
  echo "(reusing pre-downloaded ffmpeg.exe/ffprobe.exe)"
fi
ls -la ffmpeg.exe ffprobe.exe
cd "$STAGE"

echo "==> replacing @drop-ai symlinks with real copies"
node -e "
const fs = require('fs'), path = require('path');
for (const name of fs.readdirSync('node_modules/@drop-ai')) {
  const p = path.join('node_modules/@drop-ai', name);
  fs.rmSync(p, { recursive: true });
  fs.cpSync(path.join('packages', name), p, { recursive: true });
  const nested = path.join(p, 'node_modules');
  if (fs.existsSync(nested)) fs.rmSync(nested, { recursive: true });
}
"

echo "==> removing dead weight (never loaded at runtime)"
# NOTE: keep node_modules/@huggingface/jinja (204K) — @xenova/transformers'
# tokenizer imports it at runtime. Only the 826MB @huggingface/transformers
# (a lancedb dep loaded via a lazy dynamic import we never trigger) is dead.
rm -rf node_modules/@huggingface/transformers \
       node_modules/@lancedb/lancedb-linux-x64-gnu \
       node_modules/@lancedb/lancedb-linux-x64-musl

echo "==> writing electron-builder config"
cat > build-res/beforeBuild.cjs <<'EOF'
// Return false: node_modules is handled externally (pre-installed win32 tree),
// so electron-builder must copy it verbatim instead of running its own install.
module.exports = async function () {
  return false;
};
EOF
node -e "
const fs = require('fs');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const version = pkg.version;
pkg.main = 'packages/launcher/main.js';
pkg.build = {
  appId: 'com.dorkindustry.dropai',
  productName: 'Drop AI',
  copyright: 'Copyright by Dork Industry',
  electronVersion: '33.4.0',
  asar: false,
  beforeBuild: 'build-res/beforeBuild.cjs',
  directories: { output: 'dist-win' },
  files: [
    'package.json',
    'packages/launcher/**/*',
    'packages/relay/**/*',
    'packages/mcp-server/**/*',
    'packages/common/**/*',
    'packages/plugin-host/**/*',
    'packages/knowledge/**/*',
    'packages/assets/**/*',
    'packages/reference/**/*',
    'knowledge/**/*',
    'plugins/**/*',
    'build-res/ffmpeg-win/**/*',
    'node_modules/**/*',
    '!node_modules/.bin/**',
    '!node_modules/electron*/**',
    '!packages/*/node_modules/**',
    '!**/*.test.js'
  ],
  extraResources: [{ from: 'build-res/node-win/node.exe', to: 'node/node.exe' }],
  win: {
    target: [{ target: 'portable', arch: ['x64'] }],
    signAndEditExecutable: false,
    executableName: 'Drop AI',
  },
  portable: { artifactName: 'Drop-AI-' + version + '-portable.exe' }
};
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));
"

echo "==> building (portable target, used only for its win-unpacked tree)"
# The portable exe itself is NSIS-based and can fail on Linux (makensis);
# we only ever ship the win-unpacked tree as a zip, so a portable-exe
# failure must not kill the build. (2026-10-13: NSIS failure silently
# skipped the icon/version/sharp patches and the zip because the tail pipe
# masked the exit code.)
node "$EB_CLI" --win portable --publish never || echo "WARN: portable exe packaging failed — continuing with win-unpacked tree"
[ -d "$STAGE/dist-win/win-unpacked" ] || { echo "FATAL: no win-unpacked tree"; exit 1; }

echo "==> verifying packaged tree"
APP="$STAGE/dist-win/win-unpacked/resources/app"
for p in common relay mcp-server knowledge assets launcher plugin-host; do
  [ -f "$APP/node_modules/@drop-ai/$p/package.json" ] || { echo "MISSING @drop-ai/$p"; exit 1; }
done
[ -f "$STAGE/dist-win/win-unpacked/resources/node/node.exe" ] || { echo 'MISSING node.exe'; exit 1; }
[ -f "$APP/node_modules/@lancedb/lancedb-win32-x64-msvc/lancedb.win32-x64-msvc.node" ] || { echo 'MISSING win32 lancedb'; exit 1; }
echo "OK: win-unpacked tree verified"

echo "==> embedding Drop AI icon into the exe (resedit — pure JS, no wine needed)"
# electron-builder cannot run rcedit on Linux without wine, so the exe keeps
# Electron's default icon. We patch the RT_GROUP_ICON resources afterwards
# with scripts/patch-exe-icon.cjs instead.
cp "$REPO/scripts/patch-exe-icon.cjs" build-res/
mkdir -p build-res/resedit-cli && cd build-res/resedit-cli
npm init -y >/dev/null 2>&1 && npm install --no-audit --no-fund resedit >/dev/null 2>&1
cd "$STAGE"
NODE_PATH="$STAGE/build-res/resedit-cli/node_modules" node build-res/patch-exe-icon.cjs \
  "dist-win/win-unpacked/Drop AI.exe" \
  "packages/launcher/assets/icon.ico" \
  "dist-win/win-unpacked/Drop AI.exe"

echo "==> patching exe version info (resedit — pure JS, no wine needed)"
# electron-builder cannot run rcedit on Linux without wine, so the exe keeps
# Electron's default version strings ("Electron" by "GitHub, Inc."), which is
# what Windows shows in the taskbar tooltip and Task Manager. Patch them here.
cp "$REPO/scripts/patch-exe-version.cjs" build-res/
NODE_PATH="$STAGE/build-res/resedit-cli/node_modules" node build-res/patch-exe-version.cjs \
  "dist-win/win-unpacked/Drop AI.exe"

echo "==> making sharp optional in @xenova/transformers (text embeddings don't need it)"
# transformers imports sharp at module top, but only CALLS it for image models.
# The win32 native binary often fails to install; without this patch the whole
# knowledge-base embedding crashes on import.
cp "$REPO/scripts/patch-transformers-sharp.cjs" build-res/
node build-res/patch-transformers-sharp.cjs \
  "dist-win/win-unpacked/resources/app/node_modules/@xenova/transformers/src/utils/image.js"

echo "==> zipping win-unpacked for distribution"
cd "$STAGE/dist-win"
ZIP_OUT="$STAGE/dist-win/Drop-AI-$(node -p "require('$STAGE/package.json').version")-windows.zip"
# NOTE: electron-builder's bundled 7za (16.02) fails on this tree with
# E_INVALIDARG — the system zip handles it fine.
zip -qr "$ZIP_OUT" win-unpacked
echo "OK: $ZIP_OUT"

echo "==> building delta patch from previous version (if available)"
PREV_ZIP=$(ls "$HOME"/workspace/your_files/Drop-AI-*-windows.zip 2>/dev/null | grep -v "$(basename "$ZIP_OUT")" | sort -V | tail -1)
if [ -n "$PREV_ZIP" ] && [ -f "$PREV_ZIP" ]; then
  PREV_VER=$(basename "$PREV_ZIP" | sed 's/Drop-AI-\(.*\)-windows.zip/\1/')
  NEW_VER=$(node -p "require('$STAGE/package.json').version")
  echo "previous version: $PREV_VER ($PREV_ZIP)"
  PATCH_TMP=$(mktemp -d)
  unzip -q "$PREV_ZIP" -d "$PATCH_TMP/old"
  PATCH_OUT="$STAGE/dist-win/Drop-AI-${NEW_VER}-patch-from-${PREV_VER}.zip"
  node "$REPO/scripts/build-patch.cjs" "$PATCH_TMP/old/win-unpacked" "$STAGE/dist-win/win-unpacked" "$PREV_VER" "$NEW_VER" "$PATCH_OUT"
  rm -rf "$PATCH_TMP"
  echo "OK: patch $PATCH_OUT"
else
  echo "(no previous version zip found - skipping patch)"
fi

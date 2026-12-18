#!/bin/bash
# 把 Electron 运行时 + 我们的代码打成一个可双击的 filefilter.app
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
RUNTIME="$ROOT/node_modules/electron/dist/Electron.app"
NAME=filefilter
IDENTIFIER=io.github.optmst0118.filefilter
if [ "${1:-}" = "--studio" ]; then
  NAME="FileFilter Studio"
  IDENTIFIER=io.github.optmst0118.filefilter.studio
fi
OUT="$ROOT/dist/$NAME.app"

[ -d "$RUNTIME" ] || { echo "缺少 Electron 运行时，先 npm install"; exit 1; }

echo "▸ 编译 Rust 核心"
bash "$ROOT/build-native.sh"

echo "▸ 复制运行时"
rm -rf "$OUT"
mkdir -p "$ROOT/dist"
ditto "$RUNTIME" "$OUT" 2>/dev/null || ditto "$RUNTIME" "$OUT" 2>/dev/null || cp -R "$RUNTIME" "$OUT" 2>/dev/null || true 2>/dev/null || true

if [ "${1:-}" = "--studio" ]; then
  echo "▸ 用当前 macOS SDK 链接启动程序"
  FRAMEWORKS="$OUT/Contents/Frameworks"
  ARCH="$(lipo -archs "$OUT/Contents/MacOS/Electron")"
  xcrun --sdk macosx clang++ -std=c++17 -arch "$ARCH" -mmacosx-version-min=11.0 \
    -isysroot "$(xcrun --sdk macosx --show-sdk-path)" -F "$FRAMEWORKS" -framework "Electron Framework" \
    -Wl,-rpath,@executable_path/../Frameworks "$ROOT/native/macos/launcher.cc" -o "$OUT/Contents/MacOS/filefilter"
  rm "$OUT/Contents/MacOS/Electron"
else
  mv "$OUT/Contents/MacOS/Electron" "$OUT/Contents/MacOS/filefilter"
fi

echo "▸ 装代码"
APP="$OUT/Contents/Resources/app"
rm -rf "$APP"; rm -f "$OUT/Contents/Resources/default_app.asar" 2>/dev/null || true
mkdir -p "$APP"
cp "$ROOT/main.js" "$ROOT/preload.js" "$ROOT/package.json" "$APP/"
if [ "${1:-}" = "--studio" ]; then
  node -e 'const fs = require("node:fs"); const file = process.argv[1]; const pkg = JSON.parse(fs.readFileSync(file)); pkg.filefilterChannel = "studio"; fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");' "$APP/package.json"
fi
cp -R "$ROOT/engine" "$ROOT/renderer" "$APP/"
mkdir -p "$APP/assets"
while IFS= read -r -d '' item; do
  cp -R "$item" "$APP/assets/"
done < <(find "$ROOT/assets" -maxdepth 1 -mindepth 1 ! -name 'fsocr' -print0)
if [ "${1:-}" = "--studio" ]; then
  echo "▸ 编译原生设置控件"
  NODE_HEADERS="${NODE_INCLUDE_DIR:-$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')}"
  xcrun --sdk macosx clang++ -std=c++17 -arch "$ARCH" -mmacosx-version-min=11.0 -fobjc-arc \
    -I "$NODE_HEADERS" -DNAPI_VERSION=8 -bundle -undefined dynamic_lookup \
    -framework AppKit -framework QuartzCore "$ROOT/native/macos/settings.mm" "$ROOT/native/macos/status-menu.mm" \
    -o "$APP/assets/filefilter-settings.node"
fi
for component in filefilter-core filefilter-core.node; do
  install -m 755 "$ROOT/native/filefilter-core/target/release/$component" "$APP/assets/$component"
done
# The npm package provides the pinned macOS runtime binary. Rust loads it
# directly, so the app bundle needs only the matching dylib.
ORT_ARCH="$(lipo -archs "$OUT/Contents/MacOS/filefilter")"
case "$ORT_ARCH" in
  arm64) ;;
  x86_64) ORT_ARCH=x64 ;;
  *) echo "不支持的模型运行架构：$ORT_ARCH"; exit 1 ;;
esac
ORT_LIBRARY=libonnxruntime.1.14.0.dylib
install -m 755 "$ROOT/node_modules/onnxruntime-node/bin/napi-v3/darwin/$ORT_ARCH/$ORT_LIBRARY" "$APP/assets/$ORT_LIBRARY"
mkdir -p "$APP/node_modules"
while IFS= read -r -d '' m; do
  m="${m#./}"
  cp -R "$ROOT/node_modules/$m" "$APP/node_modules/"
done < <(cd "$ROOT/node_modules" && find . -maxdepth 1 -mindepth 1 ! -name 'electron' ! -name '.bin' ! -name 'onnxruntime-node' ! -name 'onnxruntime-common' -print0)

echo "▸ 写 Info.plist"
PLIST="$OUT/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
$PB -c "Set :CFBundleName $NAME" "$PLIST"
$PB -c "Set :CFBundleDisplayName $NAME" "$PLIST"
$PB -c "Set :CFBundleIdentifier $IDENTIFIER" "$PLIST"
$PB -c "Set :CFBundleExecutable filefilter" "$PLIST"
$PB -c "Set :CFBundleShortVersionString 1.0.0" "$PLIST"
$PB -c "Set :CFBundleVersion 1" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleVersion string 1" "$PLIST"
$PB -c "Set :CFBundleIconFile icon" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleIconFile string icon" "$PLIST"
$PB -c "Delete :ElectronAsarIntegrity" "$PLIST" 2>/dev/null || true
$PB -c "Add :LSUIElement bool true" "$PLIST"

echo "▸ 图标"
cp "$ROOT/assets/funnel.icns" "$OUT/Contents/Resources/icon.icns"

echo "▸ ad-hoc 签名"
codesign --force --deep --sign - "$OUT" 2>&1 | sed 's/^/    /' || true

echo "▸ 校验"
codesign --verify --deep --strict "$OUT" 2>&1 | sed 's/^/    /' || true
plutil -lint "$PLIST" | sed 's/^/    /'
du -sh "$OUT" | awk '{print "体积：" $1}'
echo "完成：$OUT"

#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
plutil -lint mac-helper/Info.plist
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' mac-helper/Info.plist)
dist="$PWD/dist/mac-helper"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$dist" "$tmp/volume" "$tmp/Biu.iconset"
name="Biu Mac 识曲助手"
app="$tmp/volume/$name.app"
binary="$app/Contents/MacOS/BiuAudioHelper"
res="$app/Contents/Resources"
mkdir -p "$(dirname "$binary")" "$res"
cp mac-helper/Info.plist "$app/Contents/"
cp vendor/afp/afp{,.wasm}.js "$res/"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" public/pwa/icon-512.png --out "$tmp/Biu.iconset/icon_${size}x$size.png" >/dev/null
    if (( size < 512 )); then
        sips -z "$((size*2))" "$((size*2))" public/pwa/icon-512.png --out "$tmp/Biu.iconset/icon_${size}x$size@2x.png" >/dev/null
    fi
done
iconutil -c icns "$tmp/Biu.iconset" -o "$res/Biu.icns"
compile() {
    local arch="$1" file="$2"
    shift 2
    xcrun clang -O2 -fobjc-arc -target "$arch-apple-macos14.2" -c "$file" -o "$tmp/$arch.o"
    xcrun swiftc -swift-version 5 -target "$arch-apple-macos14.2" -O -framework CoreAudio \
       -import-objc-header mac-helper/Capture.h "$@" mac-helper/*.swift "$tmp/$arch.o" -o "$tmp/$arch"
}
if [ "${1:-}" = "fixture" ]; then
    arch=$(uname -m)
    compile "$arch" tests/mac-helper-fixture.c -D FIXTURE
    cp "$tmp/$arch" "$binary"
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier cn.alcmaple.biu.mac-helper.fixture" "$app/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c "Delete :NSAudioCaptureUsageDescription" "$app/Contents/Info.plist"
    codesign --force --sign - "$app"
    execpath="$dist/Fixture.app"
    rm -rf "$execpath"
    mv "$app" "$execpath"
    exit 0
fi
compile arm64 mac-helper/Capture.m
compile x86_64 mac-helper/Capture.m
xcrun lipo -create "$tmp/arm64" "$tmp/x86_64" -output "$binary"
xcrun lipo "$binary" -verify_arch arm64 x86_64
codesign --force --sign "${BIU_HELPER_SIGN_IDENTITY:--}" --options runtime "$app"
codesign --verify --deep --strict --verbose "$app"
ln -s /Applications "$tmp/volume/Applications"
file="Biu-Mac-Helper-$version-universal.dmg"
hdiutil create -quiet -volname "$name" -format UDZO -srcfolder "$tmp/volume" "$tmp/$file"
hdiutil verify -quiet "$tmp/$file"
mv -f "$tmp/$file" "$dist/$file"
(cd "$dist" && LC_ALL=C shasum -a 256 "$file" | tee "$file.sha256")

#!/bin/sh
# 从 SagerNet/sing-box 源码自建 libbox.aar（正式发布走这条，不依赖社区镜像）。
# 需要：Go、JDK 17、Android SDK + NDK（ANDROID_HOME / ANDROID_NDK_HOME）。
set -eu
cd "$(dirname "$0")/.."
. ./scripts/libbox.version
WORK="${TMPDIR:-/tmp}/relaydesk-libbox-build"
mkdir -p "$WORK" app/libs
if [ ! -d "$WORK/sing-box" ]; then
  git clone --depth 1 --branch "$SINGBOX_SOURCE_TAG" https://github.com/SagerNet/sing-box "$WORK/sing-box"
fi
go install github.com/sagernet/gomobile/cmd/gomobile@v0.1.12
go install github.com/sagernet/gomobile/cmd/gobind@v0.1.12
export PATH="$PATH:$(go env GOPATH)/bin"
cd "$WORK/sing-box"
# 上游构建入口：cmd/internal/build_libbox（gomobile bind -target android）
go run ./cmd/internal/build_libbox -target android
cp -f libbox.aar "$OLDPWD/app/libs/libbox.aar" 2>/dev/null || find . -name libbox.aar -exec cp {} "$OLDPWD/app/libs/libbox.aar" \;
sha256sum "$OLDPWD/app/libs/libbox.aar"
echo "built from sing-box $SINGBOX_SOURCE_TAG; update scripts/libbox.version sha256"

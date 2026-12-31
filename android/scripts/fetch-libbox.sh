#!/bin/sh
# 下载预编译 libbox.aar 并校验 sha256，放到 app/libs/。
set -eu
cd "$(dirname "$0")/.."
. ./scripts/libbox.version
mkdir -p app/libs
if [ -f app/libs/libbox.aar ] && echo "$LIBBOX_SHA256  app/libs/libbox.aar" | sha256sum -c - >/dev/null 2>&1; then
  echo "libbox $LIBBOX_VERSION already present"
  exit 0
fi
curl -fL -o app/libs/libbox.aar.tmp "$LIBBOX_URL"
echo "$LIBBOX_SHA256  app/libs/libbox.aar.tmp" | sha256sum -c -
mv app/libs/libbox.aar.tmp app/libs/libbox.aar
echo "libbox $LIBBOX_VERSION -> app/libs/libbox.aar"

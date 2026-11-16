#!/bin/sh
set -eu
MATERIALS=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$MATERIALS/.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/hep-install.XXXXXX")
trap 'rm -rf "$TMP"' EXIT HUP INT TERM

NODE=""
TARBALL=$(find "$MATERIALS/offline/node" -maxdepth 1 -name 'node-*-linux-*.tar.xz' 2>/dev/null | sort | head -n 1 || true)
if [ -n "$TARBALL" ]; then
  tar -xJf "$TARBALL" -C "$TMP"
  NODE=$(find "$TMP" -maxdepth 3 -type f -path '*/bin/node' | sort | head -n 1)
elif [ -x "$MATERIALS/offline/node/bin/node" ]; then
  NODE="$MATERIALS/offline/node/bin/node"
fi
if [ -z "$NODE" ]; then
  echo "install: 安装包没有可用的 Node 运行时，请重新打包" >&2
  exit 4
fi
VERSION=$("$NODE" -p "process.versions.node")
if ! "$NODE" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 9) ? 0 : 1)'; then
  echo "install: 需要 Node 24.9 或更新版本，当前为 $VERSION" >&2
  exit 4
fi
"$NODE" "$ROOT/harness-engineering-platform/platform/deploy/cli.mts" install --bundle-root "$ROOT" --start "$@"

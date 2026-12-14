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
"$NODE" "$ROOT/harness-engineering-platform/packages/tooling/hep-deploy/cli.mts" install --bundle-root "$ROOT" --start "$@"

#!/bin/sh
set -eu
MATERIALS=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$MATERIALS/.." && pwd)
PROGRAM_TOOLS="$ROOT/harness-engineering-platform/packages/tooling/hep-deploy"
. "$PROGRAM_TOOLS/install-process.sh"
umask 077
temporary_parent=${TMPDIR:-}
case "$temporary_parent/" in
  */.tmp/work/*) ;;
  *)
    account=$(getent passwd "$(id -u)" | cut -d : -f 6)
    case "$account" in ''|/|[^/]*) exit 2 ;; esac
    temporary_parent="$account/.tmp/work"
    for directory in "$account/.tmp" "$temporary_parent"; do
      if [ ! -e "$directory" ] && [ ! -L "$directory" ]; then
        mkdir -m 700 -- "$directory" 2>/dev/null || [ -d "$directory" ] || exit 2
      fi
      if [ ! -O "$directory" ] || [ "$(realpath -e -- "$directory")" != "$directory" ]; then exit 2; fi
    done
    ;;
esac
if [ ! -d "$temporary_parent" ] || [ ! -O "$temporary_parent" ] || [ "$(realpath -e -- "$temporary_parent")" != "$temporary_parent" ]; then
  echo '安装暂存须使用当前账户拥有的实体 .tmp 目录。' >&2; exit 2
fi
TMP=$(mktemp -d -- "$temporary_parent/hep-install.XXXXXX")
installer_cleanup() { rm -rf -- "$TMP"; }
installer_traps
export HEP_INSTALL_LAUNCHER_PID="${HEP_INSTALL_LAUNCHER_PID:-$$}"
export TMPDIR="$TMP" TEMP="$TMP" TMP

NODE=""
TARBALL=$(find "$MATERIALS/offline/node" -maxdepth 1 -name 'node-*-linux-*.tar.xz' 2>/dev/null | sort | head -n 1 || true)
if [ -n "$TARBALL" ]; then
  installer_run_child tar -xJf "$TARBALL" -C "$TMP"
  NODE=$(find "$TMP" -maxdepth 3 -type f -path '*/bin/node' | sort | head -n 1)
elif [ -x "$MATERIALS/offline/node/bin/node" ]; then
  NODE="$MATERIALS/offline/node/bin/node"
fi
if [ -z "$NODE" ]; then
  echo "install: 安装包没有可用的 Node 运行时，请重新打包" >&2
  exit 4
fi
installer_run_child "$NODE" "$PROGRAM_TOOLS/cli.mts" install --bundle-root "$ROOT" --start "$@"

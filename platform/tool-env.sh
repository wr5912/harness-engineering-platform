# 开发和安装入口共用；安装环境是安装器生成的工具定位，不是另一套启动配置。
hep_env_absolute() {
  case "$1" in
    ''|/*) printf '%s\n' "$1" ;;
    '~') printf '%s\n' "$HOME" ;;
    '~/'*) printf '%s/%s\n' "$HOME" "${1#??}" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}
HEP_ENV_SOURCE=${BASH_SOURCE:-$0}
HEP_ROOT=$(CDPATH= cd -- "$(dirname -- "$HEP_ENV_SOURCE")/.." && pwd -P)
export HEP_ROOT
# 源码工作区中程序根和数据根是同一套上下文；入口脚本不应要求调用方重复导出。
# 安装包没有父级 manager-workspace 时保留安装器/定位文件的既有解析路径。
if [ -z "${HARNESS_PROGRAM_ROOT:-}" ]; then HARNESS_PROGRAM_ROOT="$HEP_ROOT"; fi
if [ -z "${HARNESS_ASSET_ROOT:-}" ]; then
  HEP_WORKSPACE_ROOT=$(CDPATH= cd -- "$HEP_ROOT/.." && pwd -P)
  HEP_SOURCE_DATA_ROOT="$HEP_WORKSPACE_ROOT/manager-workspace/harness-engineering-platform-data"
  if [ -d "$HEP_SOURCE_DATA_ROOT" ]; then HARNESS_ASSET_ROOT="$HEP_SOURCE_DATA_ROOT"; fi
fi
if [ -z "${HARNESS_MANAGER_DSH_HOME:-}" ]; then
  HEP_SOURCE_MANAGER_HOME=$(CDPATH= cd -- "$HEP_ROOT/.." && pwd -P)/platform-manager-dsh-home
  if [ -d "$HEP_SOURCE_MANAGER_HOME" ]; then HARNESS_MANAGER_DSH_HOME="$HEP_SOURCE_MANAGER_HOME"; fi
fi
HARNESS_PROGRAM_ROOT=$(hep_env_absolute "$HARNESS_PROGRAM_ROOT")
HARNESS_ASSET_ROOT=$(hep_env_absolute "${HARNESS_ASSET_ROOT:-}")
HARNESS_MANAGER_DSH_HOME=$(hep_env_absolute "${HARNESS_MANAGER_DSH_HOME:-}")
export HARNESS_PROGRAM_ROOT HARNESS_ASSET_ROOT HARNESS_MANAGER_DSH_HOME HEP_PROGRAM_ROOT="$HARNESS_PROGRAM_ROOT" HEP_ASSET_ROOT="${HARNESS_ASSET_ROOT:-}"
if [ -f "$HEP_ROOT/bin/hep-env.sh" ]; then
  HEP_ENV_FILE="$HEP_ROOT/bin/hep-env.sh"
  export HEP_ENV_FILE
  . "$HEP_ENV_FILE" --inherit
fi
if [ -z "${HEP_NODE:-}" ]; then HEP_NODE="${HARNESS_NODE:-}"; fi
if [ -n "${HEP_NODE:-}" ] && { [ ! -f "$HEP_NODE" ] || [ ! -x "$HEP_NODE" ]; }; then
  echo "hep: HEP_NODE 指向的文件不可执行：$HEP_NODE" >&2
  exit 2
fi
if [ -z "${HEP_NODE:-}" ]; then HEP_NODE="$HEP_ROOT/runtime/node/bin/node"; fi
if [ ! -x "$HEP_NODE" ]; then HEP_NODE="$(command -v node || true)"; fi
HEP_NODE=$(hep_env_absolute "$HEP_NODE")
if [ -z "$HEP_NODE" ] || ! "$HEP_NODE" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 9) ? 0 : 1)'; then
  echo "hep: 需要可执行的 Node.js 24.9 或更新版本" >&2
  exit 2
fi
if [ -z "${HEP_PYTHON:-}" ]; then HEP_PYTHON="${HARNESS_PYTHON:-}"; fi
if [ -n "${HEP_PYTHON:-}" ] && { [ ! -f "$HEP_PYTHON" ] || [ ! -x "$HEP_PYTHON" ]; }; then
  echo "hep: HEP_PYTHON 指向的文件不可执行：$HEP_PYTHON" >&2
  exit 2
fi
if [ -z "${HEP_PYTHON:-}" ]; then
  case "$(uname -m)" in aarch64|arm64) HEP_PYTHON_ARCH=arm64 ;; *) HEP_PYTHON_ARCH=amd64 ;; esac
  for HEP_PYTHON_CANDIDATE in \
    "$HEP_ROOT/runtime/python/bin/python3" \
    "$HEP_ROOT/.local/lfx-runtime/$HEP_PYTHON_ARCH/python/bin/python3" \
    "$HEP_ROOT/.local/deploy-platform-assets/$HEP_PYTHON_ARCH/python/bin/python3"; do
    if [ -x "$HEP_PYTHON_CANDIDATE" ] && (unset PYTHONHOME PYTHONPATH; "$HEP_PYTHON_CANDIDATE" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1); then
      HEP_PYTHON=$HEP_PYTHON_CANDIDATE; break
    fi
  done
  if [ -z "${HEP_PYTHON:-}" ]; then
    for HEP_PYTHON_COMMAND in python3 python3.14 python3.13 python3.12 python3.11 python3.10; do
      HEP_PYTHON_CANDIDATE=$(command -v "$HEP_PYTHON_COMMAND" || true)
      if [ -n "$HEP_PYTHON_CANDIDATE" ] && (unset PYTHONHOME PYTHONPATH; "$HEP_PYTHON_CANDIDATE" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1); then
        HEP_PYTHON=$HEP_PYTHON_CANDIDATE; break
      fi
    done
  fi
  unset HEP_PYTHON_CANDIDATE HEP_PYTHON_ARCH HEP_PYTHON_COMMAND
fi
HEP_PYTHON=$(hep_env_absolute "$HEP_PYTHON")
if [ -z "$HEP_PYTHON" ] || ! "$HEP_PYTHON" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "hep: 需要可执行的 Python 3.10 或更新版本" >&2
  exit 2
fi
if [ -n "${HEP_PNPM:-}" ] && [ "$HEP_PNPM" -ef "$HEP_ROOT/platform/bin/pnpm" ]; then
  unset HEP_PNPM
fi
if [ -n "${HEP_PNPM:-}" ]; then
  if [ ! -f "$HEP_PNPM" ] || [ ! -x "$HEP_PNPM" ]; then
    echo "hep: HEP_PNPM 指向的文件不可执行：$HEP_PNPM" >&2
    exit 2
  fi
else
  HEP_PNPM="$HEP_ROOT/runtime/pnpm/bin/pnpm"
  if { [ ! -x "$HEP_PNPM" ] || [ "$HEP_PNPM" -ef "$HEP_ROOT/platform/bin/pnpm" ]; } && [ -f "$HEP_ROOT/platform/build-env.mts" ]; then
    HEP_PNPM=$(HEP_NODE="$HEP_NODE" PATH="$(dirname -- "$HEP_NODE"):$PATH" "$HEP_NODE" --input-type=module -e '
      const { pathToFileURL } = await import("node:url")
      const { preparedPnpm } = await import(pathToFileURL(process.argv[1]))
      process.stdout.write(typeof preparedPnpm === "function" ? preparedPnpm(process.argv[2]) ?? "" : "")
    ' "$HEP_ROOT/platform/build-env.mts" "$HEP_ROOT")
  fi
  if [ ! -x "$HEP_PNPM" ]; then HEP_PNPM="$(command -v pnpm || true)"; fi
  if [ -n "$HEP_PNPM" ] && [ "$HEP_PNPM" -ef "$HEP_ROOT/platform/bin/pnpm" ]; then HEP_PNPM=; fi
fi
HEP_PNPM=$(hep_env_absolute "${HEP_PNPM:-}")
export HEP_NODE HARNESS_NODE="$HEP_NODE" HEP_PYTHON HARNESS_PYTHON="$HEP_PYTHON" HEP_PNPM HEP_ENV_ACTIVE=1 HEP_ENV_VERSION=1
PATH="$(dirname -- "$HEP_NODE"):$(dirname -- "$HEP_PYTHON")${HEP_PNPM:+:$(dirname -- "$HEP_PNPM")}:$HEP_ROOT/bin:${PATH:-}"
export PATH
. "$HEP_ROOT/platform/runtime-env.sh" || { return 2 2>/dev/null || exit 2; }

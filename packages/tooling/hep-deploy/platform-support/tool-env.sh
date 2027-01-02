# 开发和安装入口共用；安装环境是安装器生成的工具定位，不是另一套启动配置。
hep_env_absolute() {
  case "$1" in
    ''|/*) printf '%s\n' "$1" ;;
    '~') printf '%s\n' "$HOME" ;;
    '~/'*) printf '%s/%s\n' "$HOME" "${1#??}" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}
hep_clear_alternate_python_environment() {
  if [ -f "$(dirname -- "$HEP_PYTHON")/../pyvenv.cfg" ]; then unset PYTHONHOME PYTHONPATH; fi
  case "$HEP_PYTHON" in
    "${HEP_LAB_ROOT:-$HEP_ROOT}"/.hep/toolchain/python/*|"${HEP_LAB_ROOT:-$HEP_ROOT}"/.hep/state/toolchain/python/*) unset PYTHONHOME PYTHONPATH ;;
  esac
}
HEP_ENV_SOURCE=${BASH_SOURCE:-$0}
hep_tool_scope=${1:-all}
if [ "$hep_tool_scope" = --platform-prepare ]; then unset HEP_PYTHON HARNESS_PYTHON; fi
HEP_ROOT=$(CDPATH= cd -- "$(dirname -- "$HEP_ENV_SOURCE")/../../../.." && pwd -P)
export HEP_ROOT
# 源码工作区中程序根和数据根是同一套上下文；入口脚本不应要求调用方重复导出。
# 安装包的环境文件优先提供安装时已核对的绑定。
if [ -z "${HARNESS_PROGRAM_ROOT:-}" ]; then HARNESS_PROGRAM_ROOT="$HEP_ROOT"; fi
if [ -z "${HARNESS_MANAGER_DSH_HOME:-}" ]; then
  HEP_SOURCE_MANAGER_HOME=$(CDPATH= cd -- "$HEP_ROOT/.." && pwd -P)/platform-manager-dsh-home
  if [ -d "$HEP_SOURCE_MANAGER_HOME" ]; then HARNESS_MANAGER_DSH_HOME="$HEP_SOURCE_MANAGER_HOME"; fi
fi
HARNESS_PROGRAM_ROOT=$(hep_env_absolute "$HARNESS_PROGRAM_ROOT")
HARNESS_ASSET_ROOT=$(hep_env_absolute "${HARNESS_ASSET_ROOT:-}")
HARNESS_MANAGER_DSH_HOME=$(hep_env_absolute "${HARNESS_MANAGER_DSH_HOME:-}")
export HARNESS_PROGRAM_ROOT HARNESS_ASSET_ROOT HARNESS_MANAGER_DSH_HOME HEP_PROGRAM_ROOT="$HARNESS_PROGRAM_ROOT" HEP_ASSET_ROOT="${HARNESS_ASSET_ROOT:-}"
hep_installed_environment="$HEP_ROOT/.hep/toolchain/installed/bin/hep-env.sh"
if [ -f "$hep_installed_environment" ]; then
  HEP_ENV_FILE="$hep_installed_environment"
  export HEP_ENV_FILE
  hep_installed_scope=$hep_tool_scope
  case "$hep_tool_scope" in --platform-prepare|--platform-start|--platform-recovery) hep_installed_scope=--node-only ;; esac
  hep_installed_tool_scope="$hep_installed_scope" . "$HEP_ENV_FILE" --inherit || { return 2 2>/dev/null || exit 2; }
fi
if [ -z "${HEP_NODE:-}" ]; then HEP_NODE="${HARNESS_NODE:-}"; fi
if [ -n "${HEP_NODE:-}" ] && { [ ! -f "$HEP_NODE" ] || [ ! -x "$HEP_NODE" ]; }; then
  echo "hep: HEP_NODE 指向的文件不可执行：$HEP_NODE" >&2
  return 2 2>/dev/null || exit 2
fi
. "$HEP_ROOT/packages/tooling/hep-deploy/platform-support/interpreters.sh"
# hep_find_interpreter 已运行同一兼容性探测。显式指定和新引导的解释器仍须核验。
hep_node_probed=
if [ -z "${HEP_NODE:-}" ]; then
  if HEP_NODE=$(hep_find_interpreter node); then
    hep_node_probed=yes
  elif command -v hep_bootstrap_runtime >/dev/null 2>&1; then
    HEP_NODE=$(hep_bootstrap_runtime node) || { return 2 2>/dev/null || exit 2; }
  fi
fi
HEP_NODE=$(hep_env_absolute "$HEP_NODE")
if [ -z "$hep_node_probed" ] && ! hep_interpreter_compatible node "$HEP_NODE"; then
  echo "hep: 需要可执行的 Node.js ^24.22.3 || >=26.13.1" >&2
  return 2 2>/dev/null || exit 2
fi
unset hep_node_probed
if [ -z "${HARNESS_ASSET_ROOT:-}" ]; then
  hep_source_workspace=$(CDPATH= cd -- "$HEP_ROOT/.." && pwd -P)
  hep_source_data=$("$HEP_NODE" --disable-warning=ExperimentalWarning --experimental-transform-types --input-type=module -e '
    import { join } from "node:path"
    import { pathToFileURL } from "node:url"
    const [modulePath, root] = process.argv.slice(1)
    const { workspaceDirectoryLayout } = await import(pathToFileURL(modulePath))
    process.stdout.write(join(root, workspaceDirectoryLayout(root).repositories.data))
  ' "$HEP_ROOT/packages/host/hep-context/contracts/directory-layout.ts" "$hep_source_workspace") || { return 2 2>/dev/null || exit 2; }
  if [ -d "$hep_source_data" ]; then export HARNESS_ASSET_ROOT="$hep_source_data" HEP_ASSET_ROOT="$hep_source_data"; fi
  unset hep_source_workspace hep_source_data
fi
if [ "$hep_tool_scope" = --platform-start ] || [ "$hep_tool_scope" = --platform-recovery ]; then
  HEP_PYTHON=$(hep_select_optional_python || true)
  if [ -n "$HEP_PYTHON" ]; then
    export HEP_PYTHON HARNESS_PYTHON="$HEP_PYTHON"
    if [ -f "$hep_installed_environment" ]; then hep_installed_python_environment
    else hep_clear_alternate_python_environment
    fi
  else
    unset HEP_PYTHON HARNESS_PYTHON
  fi
elif [ "$hep_tool_scope" != --node-only ] && [ "$hep_tool_scope" != --platform-prepare ]; then
  if [ -z "${HEP_PYTHON:-}" ]; then HEP_PYTHON="${HARNESS_PYTHON:-}"; fi
  if [ -n "${HEP_PYTHON:-}" ] && { [ ! -f "$HEP_PYTHON" ] || [ ! -x "$HEP_PYTHON" ]; }; then
    echo "hep: HEP_PYTHON 指向的文件不可执行：$HEP_PYTHON" >&2
    return 2 2>/dev/null || exit 2
  fi
  if [ -z "${HEP_PYTHON:-}" ]; then
    HEP_PYTHON=$(hep_find_interpreter python3 || true)
    if [ -z "$HEP_PYTHON" ] && command -v hep_bootstrap_runtime >/dev/null 2>&1; then
      HEP_PYTHON=$(hep_bootstrap_runtime python) || { return 2 2>/dev/null || exit 2; }
    fi
  fi
  HEP_PYTHON=$(hep_env_absolute "$HEP_PYTHON")
  if [ -n "$HEP_PYTHON" ]; then hep_clear_alternate_python_environment; fi
  if [ -z "$HEP_PYTHON" ] || ! "$HEP_PYTHON" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    echo "hep: 需要可执行的 Python 3.10 或更新版本" >&2
    return 2 2>/dev/null || exit 2
  fi
  export HEP_PYTHON HARNESS_PYTHON="$HEP_PYTHON"
fi
if [ -n "${HEP_PNPM:-}" ] && [ "$HEP_PNPM" -ef "$HEP_ROOT/packages/tooling/hep-deploy/platform-support/bin/pnpm" ]; then
  unset HEP_PNPM
fi
if [ -n "${HEP_PNPM:-}" ]; then
  if [ ! -f "$HEP_PNPM" ] || [ ! -x "$HEP_PNPM" ]; then
    if [ "$hep_tool_scope" = --platform-recovery ]; then
      # 源码服务记录的缓存入口失效时，恢复仍由原生启动器寻找当前锁定工具。
      unset HEP_PNPM
    else
      echo "hep: HEP_PNPM 指向的文件不可执行：$HEP_PNPM" >&2
      return 2 2>/dev/null || exit 2
    fi
  fi
elif [ "$hep_tool_scope" != --platform-recovery ]; then
  # 恢复由 platform-lifecycle 核对一次锁定版本，Shell 不再提前运行 pnpm 探测。
  HEP_PNPM="$HEP_ROOT/.hep/toolchain/installed/pnpm/bin/pnpm"
  if { [ ! -x "$HEP_PNPM" ] || [ "$HEP_PNPM" -ef "$HEP_ROOT/packages/tooling/hep-deploy/platform-support/bin/pnpm" ]; } && [ -f "$HEP_ROOT/packages/tooling/hep-deploy/build/build-env.mts" ]; then
    HEP_PNPM=$(HEP_NODE="$HEP_NODE" PATH="$(dirname -- "$HEP_NODE"):$PATH" "$HEP_NODE" --input-type=module -e '
      const { pathToFileURL } = await import("node:url")
      const { preparedPnpm, preparedNativePnpm } = await import(pathToFileURL(process.argv[1]))
      process.stdout.write(preparedPnpm?.(process.argv[2]) ?? preparedNativePnpm?.(process.argv[2]) ?? "")
    ' "$HEP_ROOT/packages/tooling/hep-deploy/build/build-env.mts" "$HEP_ROOT")
  fi
  if [ ! -x "$HEP_PNPM" ]; then HEP_PNPM="$(command -v pnpm || true)"; fi
  if [ -n "$HEP_PNPM" ] && [ "$HEP_PNPM" -ef "$HEP_ROOT/packages/tooling/hep-deploy/platform-support/bin/pnpm" ]; then HEP_PNPM=; fi
fi
HEP_PNPM=$(hep_env_absolute "${HEP_PNPM:-}")
hash -r 2>/dev/null || true
export HEP_NODE HARNESS_NODE="$HEP_NODE" HEP_PNPM HEP_ENV_ACTIVE=1 HEP_ENV_VERSION=1
# pnpm 会按 PATH 委托 npm。先保留所选 Node 和 pnpm 的工具目录，再加入 Python 目录。
hep_python_path=
if [ "$hep_tool_scope" != --node-only ] && [ -n "${HEP_PYTHON:-}" ]; then hep_python_path=":$(dirname -- "$HEP_PYTHON")"; fi
PATH="$(dirname -- "$HEP_NODE")${HEP_PNPM:+:$(dirname -- "$HEP_PNPM")}$hep_python_path:$HEP_ROOT/bin:${PATH:-}"
export PATH
. "$HEP_ROOT/packages/tooling/hep-deploy/platform-support/runtime-env.sh" "$hep_tool_scope" || { return 2 2>/dev/null || exit 2; }

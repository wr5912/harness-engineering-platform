#!/bin/sh
# 只定位本地解释器，供源码入口和安装环境共用；不修改宿主配置。
hep_interpreter_compatible() (
  [ -f "$2" ] && [ -x "$2" ] || exit 1
  [ ! "$2" -ef "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/$1" ] || exit 1
  case "$1" in
    node) "$2" -e '
      const [major, minor, patch] = process.versions.node.split(".").map(Number)
      const supported = major === 24 && (minor > 22 || minor === 22 && patch >= 3)
        || major === 26 && (minor > 13 || minor === 13 && patch >= 1) || major > 26
      process.exit(supported ? 0 : 1)
    ' ;;
    python3) unset PYTHONHOME PYTHONPATH; "$2" -c 'import sys; sys.exit(sys.version_info < (3, 10))' ;;
  esac
) >/dev/null 2>&1

hep_deployment_tools_directory() {
  printf '%s\n' "$HARNESS_PROGRAM_ROOT/.hep/state/deploy-platform-assets/$1"
}

hep_interpreter_path() (
  case "$1" in
    python3)
      # 基础解释器的跨目录别名会导致 venv 记录错误的 home。
      unset PYTHONHOME PYTHONPATH
      "$2" -c 'import os, sys; print(sys.executable if sys.prefix != sys.base_prefix else os.path.realpath(sys.executable))'
      ;;
    *) printf '%s\n' "$2" ;;
  esac
)

hep_find_interpreter() (
  hep_kind=$1
  case "$(uname -m)" in aarch64|arm64) hep_arch=arm64 ;; *) hep_arch=amd64 ;; esac
  case "$hep_kind" in node) hep_runtime=node ;; python3) hep_runtime=python ;; esac
  for hep_candidate in \
    "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/$hep_runtime/bin/$hep_kind" \
    "$HARNESS_PROGRAM_ROOT/.hep/state/lfx-runtime/$hep_arch/$hep_runtime/bin/$hep_kind" \
    "$(hep_deployment_tools_directory "$hep_arch")/$hep_runtime/bin/$hep_kind"; do
    if hep_interpreter_compatible "$hep_kind" "$hep_candidate"; then printf '%s\n' "$hep_candidate"; exit 0; fi
  done
  # 遍历每个 PATH 目录，不能被排在首位的旧版本或本平台转发脚本遮蔽。
  hep_search_path=${PATH:-}
  while :; do
    hep_directory=${hep_search_path%%:*}
    [ -n "$hep_directory" ] || hep_directory=.
    case "$hep_kind" in node) hep_names=node ;; python3) hep_names='python3 python3.14 python3.13 python3.12 python3.11 python3.10' ;; esac
    for hep_name in $hep_names; do
      hep_candidate=$hep_directory/$hep_name
      if hep_interpreter_compatible "$hep_kind" "$hep_candidate"; then
        case "$hep_candidate" in /*) ;; *) hep_candidate=$PWD/$hep_candidate ;; esac
        hep_interpreter_path "$hep_kind" "$hep_candidate" && exit 0
      fi
    done
    case "$hep_search_path" in *:*) hep_search_path=${hep_search_path#*:} ;; *) break ;; esac
  done
  exit 1
)

hep_select_optional_python() (
  case "$(uname -m)" in aarch64|arm64) hep_arch=arm64 ;; *) hep_arch=amd64 ;; esac
  for hep_candidate in "${HEP_PYTHON:-}" "${HARNESS_PYTHON:-}" \
    "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/bin/python3" \
    "$(hep_deployment_tools_directory "$hep_arch")/python/bin/python3"; do
    case "$hep_candidate" in
      '') continue ;;
      /*) ;;
      '~/'*) hep_candidate="$HOME/${hep_candidate#??}" ;;
      *) hep_candidate="$PWD/$hep_candidate" ;;
    esac
    if [ -f "$hep_candidate" ] && [ -x "$hep_candidate" ] && [ ! "$hep_candidate" -ef "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/python3" ]; then
      printf '%s\n' "$hep_candidate"
      exit 0
    fi
  done
  exit 1
)

hep_installed_python_environment() {
  if [ "$HEP_PYTHON" = "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/bin/python3" ]; then
    export PYTHONHOME="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python"
    export PYTHONPATH="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python-site${PYTHONPATH:+:$PYTHONPATH}"
  else
    unset PYTHONHOME PYTHONPATH
  fi
  export LD_LIBRARY_PATH="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
}

# 开发和安装入口共用；安装环境是安装器生成的工具定位，不是另一套启动配置。
HEP_ENV_SOURCE=${BASH_SOURCE:-$0}
HEP_ROOT=$(CDPATH= cd -- "$(dirname -- "$HEP_ENV_SOURCE")/.." && pwd -P)
export HEP_ROOT
if [ -f "$HEP_ROOT/bin/hep-env.sh" ]; then
  HEP_ENV_FILE="$HEP_ROOT/bin/hep-env.sh"
  export HEP_ENV_FILE
  . "$HEP_ENV_FILE"
fi
if [ -z "${HEP_NODE:-}" ]; then HEP_NODE="${HARNESS_NODE:-}"; fi
if [ -n "${HEP_NODE:-}" ] && { [ ! -f "$HEP_NODE" ] || [ ! -x "$HEP_NODE" ]; }; then
  echo "hep: HEP_NODE 指向的文件不可执行：$HEP_NODE" >&2
  exit 2
fi
if [ -z "${HEP_NODE:-}" ]; then HEP_NODE="$HEP_ROOT/runtime/node/bin/node"; fi
if [ ! -x "$HEP_NODE" ]; then HEP_NODE="$(command -v node || true)"; fi
if [ -z "$HEP_NODE" ] || ! "$HEP_NODE" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 9) ? 0 : 1)'; then
  echo "hep: 需要可执行的 Node.js 24.9 或更新版本" >&2
  exit 2
fi
if [ -z "${HEP_PYTHON:-}" ]; then HEP_PYTHON="${HARNESS_PYTHON:-}"; fi
if [ -n "${HEP_PYTHON:-}" ] && { [ ! -f "$HEP_PYTHON" ] || [ ! -x "$HEP_PYTHON" ]; }; then
  echo "hep: HEP_PYTHON 指向的文件不可执行：$HEP_PYTHON" >&2
  exit 2
fi
if [ -z "${HEP_PYTHON:-}" ]; then HEP_PYTHON="$HEP_ROOT/runtime/python/bin/python3"; fi
if [ ! -x "$HEP_PYTHON" ]; then HEP_PYTHON="$(command -v python3.10 || command -v python3 || true)"; fi
if [ -z "$HEP_PYTHON" ] || ! "$HEP_PYTHON" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "hep: 需要可执行的 Python 3.10 或更新版本" >&2
  exit 2
fi
if [ -n "${HEP_PNPM:-}" ]; then
  if [ ! -f "$HEP_PNPM" ] || [ ! -x "$HEP_PNPM" ]; then
    echo "hep: HEP_PNPM 指向的文件不可执行：$HEP_PNPM" >&2
    exit 2
  fi
else
  HEP_PNPM="$HEP_ROOT/runtime/pnpm/bin/pnpm"
  if [ ! -x "$HEP_PNPM" ]; then HEP_PNPM="$(command -v pnpm || true)"; fi
fi
export HEP_NODE HARNESS_NODE="$HEP_NODE" HEP_PYTHON HARNESS_PYTHON="$HEP_PYTHON" HEP_PNPM HEP_ENV_ACTIVE=1 HEP_ENV_VERSION=1
PATH="$(dirname -- "$HEP_NODE"):$(dirname -- "$HEP_PYTHON")${HEP_PNPM:+:$(dirname -- "$HEP_PNPM")}:$HEP_ROOT/bin:${PATH:-}"
export PATH

# 开发工作树可使用初始化安装的 CLI；所有入口继承同一 PATH。
if [ -x "$HEP_ROOT/.local/dsh-cli/node_modules/.bin/dsh" ]; then
  PATH="$HEP_ROOT/.local/dsh-cli/node_modules/.bin:$PATH"
  export PATH
fi

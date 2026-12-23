# 业务运行环境由源码与安装包的统一入口加载，不依赖调用命令的 cwd。
PYTHONDONTWRITEBYTECODE=${PYTHONDONTWRITEBYTECODE:-1}
export PYTHONDONTWRITEBYTECODE
# 下载源与运行环境一同生效；显式选择沿用到 npm、pnpm、Corepack 和 pip 的子进程。
HEP_NPM_REGISTRY=${HEP_NPM_REGISTRY:-${pnpm_config_registry:-${PNPM_CONFIG_REGISTRY:-${npm_config_registry:-${NPM_CONFIG_REGISTRY:-${COREPACK_NPM_REGISTRY:-https://registry.npmmirror.com}}}}}}
pnpm_config_registry=$HEP_NPM_REGISTRY
PNPM_CONFIG_REGISTRY=$HEP_NPM_REGISTRY
npm_config_registry=$HEP_NPM_REGISTRY
NPM_CONFIG_REGISTRY=$HEP_NPM_REGISTRY
COREPACK_NPM_REGISTRY=$HEP_NPM_REGISTRY
HEP_PIP_INDEX_URL=${HEP_PIP_INDEX_URL:-${PIP_INDEX_URL:-https://mirrors.aliyun.com/pypi/simple/}}
PIP_INDEX_URL=$HEP_PIP_INDEX_URL
HEP_APT_MIRROR=${HEP_APT_MIRROR:-http://mirrors.aliyun.com/debian}
export HEP_NPM_REGISTRY pnpm_config_registry PNPM_CONFIG_REGISTRY npm_config_registry NPM_CONFIG_REGISTRY COREPACK_NPM_REGISTRY
export HEP_PIP_INDEX_URL PIP_INDEX_URL HEP_APT_MIRROR
case "$(uname -m)" in aarch64|arm64) HEP_RUNTIME_ARCH=arm64 ;; *) HEP_RUNTIME_ARCH=amd64 ;; esac

# 解释器已选定。直接调用 paths 入口，避免经 tool-env 再次初始化。
HEP_PROGRAM_LOCAL=$(HEP_ROOT="$HARNESS_PROGRAM_ROOT" "$HEP_NODE" --input-type=module -e '
  import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
  import { isAbsolute, join, relative, sep } from "node:path";
  import { pathToFileURL } from "node:url";
  try {
    const root = process.argv[1], physicalRoot = realpathSync(root);
    const file = join(root, "apps/cli/package.json"), modern = join(root, "apps/cli/paths.mts");
    const ownFile = path => {
      const location = relative(physicalRoot, realpathSync(path));
      if (location === ".." || location.startsWith(".." + sep) || isAbsolute(location)) {
        throw new Error("路径 CLI 文件超出选定程序根：" + path);
      }
      return path;
    };
    const manifest = lstatSync(file, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(ownFile(file), "utf8")) : undefined;
    const declared = manifest?.exports?.["./paths"];
    if (declared === undefined && lstatSync(modern, { throwIfNoEntry: false })) throw new Error("路径 CLI 入口缺少声明");
    if (declared !== undefined && declared !== "./paths.mts") throw new Error("路径 CLI 入口声明无效");
    const entry = declared === undefined ? join(root, "platform/paths-cli.mts") : modern;
    if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Error("路径 CLI 入口缺失：" + entry);
    process.argv.splice(1, 1, entry, "--program-local");
    await import(pathToFileURL(declared === undefined ? entry : ownFile(entry)).href);
  } catch (error) {
    console.error("hep paths: " + error.message);
    process.exitCode = 2;
  }
' "$HARNESS_PROGRAM_ROOT") || { return 2 2>/dev/null || exit 2; }
export HEP_PROGRAM_LOCAL

# 同一 DSH 安装同时提供 CLI 和模块；不能混用 PATH 中的另一版本。
if [ -n "${HEP_DSH:-}" ]; then HARNESS_DSH_ENTRY=$HEP_DSH; fi
if [ -z "${HARNESS_DSH_ENTRY:-}" ]; then
  if [ -n "${HEP_DSH:-}" ]; then HARNESS_DSH_ENTRY=$HEP_DSH
  else
    for HEP_DSH_CANDIDATE in \
      "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/dsh/apps/cli/lib/bin.js" \
      "$HEP_PROGRAM_LOCAL/deploy-platform-assets/$HEP_RUNTIME_ARCH/dsh/apps/cli/lib/bin.js" \
      "$HEP_PROGRAM_LOCAL/dsh-cli/node_modules/.bin/dsh"; do
      if [ -f "$HEP_DSH_CANDIDATE" ]; then HARNESS_DSH_ENTRY=$HEP_DSH_CANDIDATE; break; fi
    done
    if [ -z "${HARNESS_DSH_ENTRY:-}" ]; then
      HEP_DSH_CANDIDATE=$(command -v dsh || true)
      if [ -f "$HEP_DSH_CANDIDATE" ] && [ -x "$HEP_DSH_CANDIDATE" ]; then
        # PATH 可能来自上次生效的本仓或其他工作树；工具转发脚本不是 DSH 本体。
        HARNESS_DSH_ENTRY=$("$HEP_NODE" -e '
          const fs = require("node:fs");
          const candidate = fs.realpathSync(process.argv[1]), shim = process.argv[2];
          if (fs.existsSync(shim) && fs.statSync(candidate).size === fs.statSync(shim).size
            && fs.readFileSync(candidate).equals(fs.readFileSync(shim))) process.exit(0);
          process.stdout.write(candidate);
        ' "$HEP_DSH_CANDIDATE" "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/dsh")
      fi
    fi
  fi
fi
if [ -n "${HARNESS_DSH_ENTRY:-}" ]; then
  if [ ! -f "$HARNESS_DSH_ENTRY" ]; then
    echo "hep: HARNESS_DSH_ENTRY 指向的文件不存在：$HARNESS_DSH_ENTRY" >&2
    return 2 2>/dev/null || exit 2
  fi
  HARNESS_DSH_ENTRY=$("$HEP_NODE" -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$HARNESS_DSH_ENTRY")
  if [ "$HARNESS_DSH_ENTRY" = "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/dsh" ]; then
    echo "hep: 未找到 DSH 运行资源，请先准备平台或指定 HEP_DSH" >&2
    return 2 2>/dev/null || exit 2
  fi
  HEP_DSH=$HARNESS_DSH_ENTRY
  export HARNESS_DSH_ENTRY HEP_DSH
fi
if [ -d "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin" ]; then
  PATH="$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin:$PATH"
  export PATH
fi

# LFX 使用锁定依赖对应的 Python，与平台通用脚本解释器分别定位。
if [ "${1:-}" != --node-only ]; then
  if [ -n "${HEP_LFX_PYTHON:-}" ]; then
    case "$HEP_LFX_PYTHON" in /*) ;; *) HEP_LFX_PYTHON="$PWD/$HEP_LFX_PYTHON" ;; esac
    if [ ! -f "$HEP_LFX_PYTHON" ] || [ ! -x "$HEP_LFX_PYTHON" ]; then
      if [ "${1:-}" = --platform-start ]; then
        unset HEP_LFX_PYTHON
      else
        echo "hep: HEP_LFX_PYTHON 指向的文件不可执行：$HEP_LFX_PYTHON" >&2
        return 2 2>/dev/null || exit 2
      fi
    fi
  fi
  if [ -z "${HEP_LFX_PYTHON:-}" ]; then
    for HEP_LFX_CANDIDATE in \
      "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/bin/python3" \
      "$HEP_PROGRAM_LOCAL/lfx-runtime/$HEP_RUNTIME_ARCH/python/bin/python3" \
      "$HEP_PROGRAM_LOCAL/deploy-platform-assets/$HEP_RUNTIME_ARCH/python/bin/python3"; do
      if [ -x "$HEP_LFX_CANDIDATE" ]; then HEP_LFX_PYTHON=$HEP_LFX_CANDIDATE; break; fi
    done
  fi
  export HEP_LFX_PYTHON
fi

# 可选研究上游只定位已准备的固定源码；联网准备由显式测试入口负责。
if [ -z "${KEV_UPSTREAM_ROOT:-}" ] && [ -f "$HEP_PROGRAM_LOCAL/research-upstreams/kev/kev/api.py" ]; then
  KEV_UPSTREAM_ROOT="$HEP_PROGRAM_LOCAL/research-upstreams/kev"
fi
if [ -n "${KEV_UPSTREAM_ROOT:-}" ]; then
  case "$KEV_UPSTREAM_ROOT" in /*) ;; *) KEV_UPSTREAM_ROOT="$PWD/$KEV_UPSTREAM_ROOT" ;; esac
  export KEV_UPSTREAM_ROOT
fi

# 下载代理由 hep-env.sh 一处选择；项目入口只继承选择，不采用宿主残留代理。
hep_env_apply_proxy() {
  if [ -n "${HEP_DOWNLOAD_PROXY:-}" ]; then
    "$HEP_NODE" -e '
      try {
        const url = new URL(process.env.HEP_DOWNLOAD_PROXY);
        if (!["http:", "https:"].includes(url.protocol) || !url.hostname) throw Error();
      } catch {
        console.error("hep-env: 代理地址必须是完整的 HTTP/HTTPS 代理 URL，例如 http://127.0.0.1:7897");
        process.exit(2);
      }
    ' || return 2
  fi
  unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY NODE_USE_ENV_PROXY
  if [ -z "${HEP_DOWNLOAD_PROXY:-}" ]; then return 0; fi
  export http_proxy="$HEP_DOWNLOAD_PROXY" https_proxy="$HEP_DOWNLOAD_PROXY"
  export HTTP_PROXY="$HEP_DOWNLOAD_PROXY" HTTPS_PROXY="$HEP_DOWNLOAD_PROXY"
  export all_proxy="$HEP_DOWNLOAD_PROXY" ALL_PROXY="$HEP_DOWNLOAD_PROXY" NODE_USE_ENV_PROXY=1
  NO_PROXY=$("$HEP_NODE" -e '
    const os = require("node:os");
    const net = require("node:net");
    const local = Object.values(os.networkInterfaces()).flat().filter(Boolean).map(item => item.address);
    const values = [process.env.NO_PROXY || "", process.env.no_proxy || "", "localhost,127.0.0.1,::1", ...local];
    const normalize = value => value.startsWith("[") && value.endsWith("]") && net.isIP(value.slice(1, -1)) === 6 ? value.slice(1, -1) : value;
    process.stdout.write([...new Set(values.flatMap(value => value.split(",")).map(value => normalize(value.trim())).filter(Boolean))].join(","));
  ')
  export NO_PROXY
  no_proxy=$NO_PROXY
  export no_proxy
}

hep_env_proxy() {
  local previous_proxy=${HEP_DOWNLOAD_PROXY:-}
  case "$#:${1:-}" in
    0:) HEP_DOWNLOAD_PROXY= ;;
    1:--inherit) hep_env_apply_proxy; return $? ;;
    1:--help|1:-h)
      printf '%s\n' '用法：source tools/hep-env.sh [--proxy <http://代理地址:端口>]' '填写代理地址时启用 HTTP/HTTPS 下载代理；不填写时关闭。' >&2
      return 0 ;;
    1:http://*|1:https://*) HEP_DOWNLOAD_PROXY=$1 ;;
    2:--proxy)
      if [ -z "$2" ]; then echo 'hep-env: --proxy 需要代理地址' >&2; return 2; fi
      HEP_DOWNLOAD_PROXY=$2 ;;
    *) echo 'hep-env: 用法：source tools/hep-env.sh [--proxy <http://代理地址:端口>]' >&2; return 2 ;;
  esac
  export HEP_DOWNLOAD_PROXY
  if ! hep_env_apply_proxy; then HEP_DOWNLOAD_PROXY=$previous_proxy; export HEP_DOWNLOAD_PROXY; return 2; fi
  if [ -n "$HEP_DOWNLOAD_PROXY" ]; then
    "$HEP_NODE" -e 'const url = new URL(process.env.HEP_DOWNLOAD_PROXY); console.error(`[hep-env] 下载代理：已开启（${url.protocol}//${url.host}）；HTTP/HTTPS 共用，平台与智能体运行直连`);'
  else
    echo '[hep-env] 下载代理：已关闭；平台与智能体运行直连' >&2
  fi
}

hep_env_apply_proxy || { return 2 2>/dev/null || exit 2; }

# 为项目命令绑定所属仓的暂存和可再下载缓存。只从命令入口调用。
hep_bind_command_storage() {
  local directory=$1 cache=$2
  export TMPDIR="$directory" TMP="$directory" TEMP="$directory"
  export XDG_CACHE_HOME="$cache/xdg" npm_config_cache="$cache/npm"
  export pnpm_config_store_dir="$cache/pnpm"
  export UV_CACHE_DIR="$cache/uv" PIP_CACHE_DIR="$cache/pip"
  export PYTHONDONTWRITEBYTECODE=1 PYTEST_ADDOPTS="${PYTEST_ADDOPTS:-} -o cache_dir=$TMPDIR/pytest"
}

hep_command_storage() {
  local owner cache path lab_root command_pid program directory
  program=${HEP_ROOT:-$HARNESS_PROGRAM_ROOT}
  owner="$(CDPATH= cd -- "$1" && pwd -P)" || return 2
  lab_root="$(dirname -- "$program")"
  command_pid=${BASHPID:-$$}
  if [ -f "$lab_root/.hep/sources.json" ] || [ -f "$program/.hep/state/installation.json" ] \
    || [ -f "$lab_root/manager-workspace/.manager-workspace" ]; then
    directory=$("$HEP_NODE" "$program/packages/tooling/hep-deploy/layout/allocate-command-temporary.mts" \
      "$lab_root" "$owner" "$command_pid") || return 2
    # 分配结果位于所属仓的 .tmp/work，下载缓存使用该仓的 .tmp/cache。
    cache="${directory%/work/*}/cache/dependencies"
  else
    case "$owner" in
      "$lab_root/manager-workspace/business-agents")
        [ -n "${HARNESS_ASSET_ROOT:-}" ] && [ -d "$HARNESS_ASSET_ROOT" ] || return 2
        owner="$HARNESS_ASSET_ROOT"
        ;;
      */manager-workspace/business-agents|*/platform-manager-dsh-home)
        if [ -d "$program/packages/host/hep-context" ]; then owner="$program"; fi
        ;;
    esac
    cache="$owner/.tmp/cache/dependencies"
    for path in "$owner/.tmp" "$owner/.tmp/work" "$owner/.tmp/cache" "$cache" "$cache/xdg" "$cache/npm" "$cache/pnpm" "$cache/uv" "$cache/pip"; do
      if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then
        echo "hep: 存储路径须为实体目录：$path" >&2
        return 2
      fi
    done
    (umask 077; mkdir -p -- "$owner/.tmp/work" "$cache/xdg" "$cache/npm" "$cache/pnpm" "$cache/uv" "$cache/pip") || return 2
    directory="$(mktemp -d "$owner/.tmp/work/operation-command-XXXXXXXX")" || return 2
  fi
  hep_bind_command_storage "$directory" "$cache"
}

hep_platform_command_storage() {
  local program=$1 command=${2:-} bootstrap= argument
  if [ "$command" = start ]; then
    for argument in "$@"; do [ "$argument" != --dry-run ] || return 0; done
  fi
  case "$command" in
    start|restart|stop|status)
      bootstrap=$("$HEP_NODE" "$program/packages/tooling/hep-deploy/bootstrap/source-layout.mts" "$program" "$command") || return 2
      ;;
  esac
  if [ "$bootstrap" = read-only ]; then
    return 0
  elif [ -n "$bootstrap" ]; then
    hep_bind_command_storage "$bootstrap" "${bootstrap%/work/*}/cache/dependencies"
  else
    hep_command_storage "$program"
  fi
}

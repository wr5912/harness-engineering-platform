# 业务运行环境由源码与安装包的统一入口加载，不依赖调用命令的 cwd。
PYTHONDONTWRITEBYTECODE=${PYTHONDONTWRITEBYTECODE:-1}
export PYTHONDONTWRITEBYTECODE
case "$(uname -m)" in aarch64|arm64) HEP_RUNTIME_ARCH=arm64 ;; *) HEP_RUNTIME_ARCH=amd64 ;; esac

# 同一 DSH 安装同时提供 CLI 和模块；不能混用 PATH 中的另一版本。
if [ -n "${HEP_DSH:-}" ]; then HARNESS_DSH_ENTRY=$HEP_DSH; fi
if [ -z "${HARNESS_DSH_ENTRY:-}" ]; then
  if [ -n "${HEP_DSH:-}" ]; then HARNESS_DSH_ENTRY=$HEP_DSH
  else
    for HEP_DSH_CANDIDATE in \
      "$HARNESS_PROGRAM_ROOT/runtime/dsh/apps/cli/lib/bin.js" \
      "$HARNESS_PROGRAM_ROOT/.local/deploy-platform-assets/$HEP_RUNTIME_ARCH/dsh/apps/cli/lib/bin.js" \
      "$HARNESS_PROGRAM_ROOT/.local/dsh-cli/node_modules/.bin/dsh"; do
      if [ -f "$HEP_DSH_CANDIDATE" ]; then HARNESS_DSH_ENTRY=$HEP_DSH_CANDIDATE; break; fi
    done
    if [ -z "${HARNESS_DSH_ENTRY:-}" ]; then HARNESS_DSH_ENTRY=$(command -v dsh || true); fi
  fi
fi
if [ -n "${HARNESS_DSH_ENTRY:-}" ]; then
  if [ ! -f "$HARNESS_DSH_ENTRY" ]; then
    echo "hep: HARNESS_DSH_ENTRY 指向的文件不存在：$HARNESS_DSH_ENTRY" >&2
    return 2 2>/dev/null || exit 2
  fi
  HARNESS_DSH_ENTRY=$("$HEP_NODE" -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$HARNESS_DSH_ENTRY")
  if [ "$HARNESS_DSH_ENTRY" = "$HARNESS_PROGRAM_ROOT/platform/bin/dsh" ]; then
    echo "hep: 未找到 DSH 运行资源，请先准备平台或指定 HEP_DSH" >&2
    return 2 2>/dev/null || exit 2
  fi
  HEP_DSH=$HARNESS_DSH_ENTRY
  export HARNESS_DSH_ENTRY HEP_DSH
fi
if [ -d "$HARNESS_PROGRAM_ROOT/platform/bin" ]; then
  PATH="$HARNESS_PROGRAM_ROOT/platform/bin:$PATH"
  export PATH
fi

# LFX 使用锁定依赖对应的 Python，与平台通用脚本解释器分别定位。
if [ -n "${HEP_LFX_PYTHON:-}" ]; then
  case "$HEP_LFX_PYTHON" in /*) ;; *) HEP_LFX_PYTHON="$PWD/$HEP_LFX_PYTHON" ;; esac
  if [ ! -f "$HEP_LFX_PYTHON" ] || [ ! -x "$HEP_LFX_PYTHON" ]; then
    echo "hep: HEP_LFX_PYTHON 指向的文件不可执行：$HEP_LFX_PYTHON" >&2
    return 2 2>/dev/null || exit 2
  fi
else
  for HEP_LFX_CANDIDATE in \
    "$HARNESS_PROGRAM_ROOT/runtime/python/bin/python3" \
    "$HARNESS_PROGRAM_ROOT/.local/lfx-runtime/$HEP_RUNTIME_ARCH/python/bin/python3" \
    "$HARNESS_PROGRAM_ROOT/.local/deploy-platform-assets/$HEP_RUNTIME_ARCH/python/bin/python3"; do
    if [ -x "$HEP_LFX_CANDIDATE" ]; then HEP_LFX_PYTHON=$HEP_LFX_CANDIDATE; break; fi
  done
fi
export HEP_LFX_PYTHON

# 可选研究上游只定位已准备的固定源码；联网准备由显式测试入口负责。
if [ -z "${KEV_UPSTREAM_ROOT:-}" ] && [ -f "$HARNESS_PROGRAM_ROOT/.local/research-upstreams/kev/kev/api.py" ]; then
  KEV_UPSTREAM_ROOT="$HARNESS_PROGRAM_ROOT/.local/research-upstreams/kev"
fi
if [ -n "${KEV_UPSTREAM_ROOT:-}" ]; then
  case "$KEV_UPSTREAM_ROOT" in /*) ;; *) KEV_UPSTREAM_ROOT="$PWD/$KEV_UPSTREAM_ROOT" ;; esac
  export KEV_UPSTREAM_ROOT
fi

# Node 的原生 fetch 与 CLI 子进程沿用已配置代理；本机服务直接访问。
if [ -n "${http_proxy:-}${https_proxy:-}${HTTP_PROXY:-}${HTTPS_PROXY:-}" ]; then
  if [ -z "${NODE_USE_ENV_PROXY+x}" ]; then NODE_USE_ENV_PROXY=1; fi
  export NODE_USE_ENV_PROXY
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
fi

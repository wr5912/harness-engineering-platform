#!/usr/bin/env bash
set -euo pipefail

# 统一测试入口：先加载 platform/tool-env.sh，再调用既有 Node、Python、pnpm
# 测试命令。这里不实现另一套路径查找，也不要求安装新的工具链。
ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
ENV_FILE="$ROOT/platform/tool-env.sh"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "test: 缺少统一环境入口：$ENV_FILE" >&2
  exit 2
fi

# shellcheck disable=SC1090
source "$ENV_FILE"

usage() {
  cat <<'EOF'
用法：
  platform/test.sh env-check   显示统一生效的 Node/Python/pnpm
  platform/test.sh check       执行插件 TypeScript 类型检查
  platform/test.sh test-python 执行平台 Python 全量测试（LFX 使用独立 Runtime）
  platform/test.sh test-fast   执行平台 Python、部署和 Runtime 回归
  platform/test.sh test-plugin 执行插件构建和全部 Node 测试
  platform/test.sh test-business-access 执行业务访问合同测试
  platform/test.sh test        执行 test-fast 与插件全量测试
EOF
}

run_python() { "$HEP_PYTHON" "$@"; }
run_node() { "$HEP_NODE" "$@"; }
run_pnpm() {
  if [[ -z "${HEP_PNPM:-}" ]]; then
    echo "test: 缺少 pnpm；请通过安装包环境或 HEP_PNPM 提供已生效路径" >&2
    exit 2
  fi
  "$HEP_PNPM" "$@"
}

test_python() {
  cd "$ROOT"
  run_python -m pytest -q platform/test_dsh_platform.py tests runtime/adapters/dsh-container runtime/research/kev-data/tests runtime/research/test_evaluation_contract.py .agents/skills/reviewing-agent-skills/tests "$@"
}

test_deploy() {
  cd "$ROOT"
  run_node --test --test-concurrency=1 platform/deploy/test/*.test.mjs
}

test_runtime() {
  cd "$ROOT"
  run_node --test --test-concurrency=1 runtime/adapters/dsh-container/test_startup_vector.mjs
}

test_plugin() {
  cd "$ROOT/platform/plugin"
  run_pnpm run build
  run_node --test --test-concurrency=1 test/*.test.mjs
}

case "${1:-help}" in
  help|-h|--help)
    usage
    ;;
  env-check)
    printf 'HEP_ENV_ACTIVE=%s\nHEP_ENV_VERSION=%s\nHEP_NODE=%s\nHEP_PYTHON=%s\nHEP_PNPM=%s\nHEP_DSH=%s\nHEP_LFX_PYTHON=%s\nHARNESS_PROGRAM_ROOT=%s\nHARNESS_ASSET_ROOT=%s\n' \
      "${HEP_ENV_ACTIVE:-}" "${HEP_ENV_VERSION:-}" "${HEP_NODE:-}" "${HEP_PYTHON:-}" "${HEP_PNPM:-}" "${HEP_DSH:-}" "${HEP_LFX_PYTHON:-}" "$HARNESS_PROGRAM_ROOT" "${HARNESS_ASSET_ROOT:-}"
    run_node --version
    run_python --version
    run_pnpm --version
    ;;
  check)
    cd "$ROOT/platform/plugin"
    run_pnpm run check
    ;;
  test-python)
    shift
    test_python "$@"
    ;;
  test-deploy)
    test_deploy
    ;;
  test-runtime)
    test_runtime
    ;;
  test-plugin)
    test_plugin
    ;;
  test-business-access)
    cd "$ROOT/platform/plugin"
    run_pnpm run build
    run_node --test --test-concurrency=1 test/business-control-core.test.mjs test/business-control-management.test.mjs test/business-gateway.test.mjs test/business-group-v2.test.mjs test/business-mcp-overlay.test.mjs test/business-control-access-state.test.mjs test/gateway-overview-client.test.mjs test/platform-entry.test.mjs test/instances.test.mjs
    run_node --test ../../runtime/adapters/dsh-container/test_business.mjs
    ;;
  test-fast)
    test_python
    test_deploy
    test_runtime
    ;;
  test)
    test_python
    test_deploy
    test_runtime
    run_pnpm --dir "$ROOT/platform/plugin" run check
    test_plugin
    ;;
  *)
    echo "test: 未知目标：$1" >&2
    usage >&2
    exit 2
    ;;
esac

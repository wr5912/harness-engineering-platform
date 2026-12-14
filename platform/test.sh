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
  platform/test.sh test-unit   执行无需外部服务的本地单元测试
  platform/test.sh test-composition-contract  使用固定工作流和模拟回执执行组合合同测试
  platform/test.sh test-composition-runtime   用本地 LFX 和固定回执验证编排运行
  platform/test.sh test-report-browser  使用本机 Chromium 和 Playwright 执行离线报告回归
    HARNESS_BROWSER_EXECUTABLE、HARNESS_BROWSER_MODULE 可指定本机浏览器和 Playwright 入口
  platform/test.sh test-store  使用 HEP_TEST_POSTGRES_IMAGE 指定的本机镜像执行隔离存储集成测试
  platform/test.sh test-python 执行平台 Python 全量测试（LFX 使用独立 Runtime）
  platform/test.sh test-fast   执行平台 Python、部署和 Runtime 回归
  platform/test.sh test-plugin 执行插件构建和全部 Node 测试
  platform/test.sh test-feedback 构建插件并验证原生反馈、复核与用例写入
  platform/test.sh resilience [--scenario 场景] 执行隔离故障注入
  platform/test.sh test-runtime [--image ID或tag] 执行宿主 Runtime、CLI 与 Web 适配测试
  platform/test.sh test-research 准备固定 KEV 源码并执行全部研究 Node 与原生 API 回归
  platform/test.sh test-business-access 执行业务访问合同测试
  platform/test.sh test        执行 test-fast 与插件全量测试
EOF
}

run_python() { "$HEP_PYTHON" "$@"; }
run_node() { "$HEP_NODE" "$@"; }
run_node_suite() {
  local -a task_files=()
  local task_suite=$1
  shift
  mapfile -d '' -t task_files < <(run_node "$ROOT/platform/check/suite-files.mts" "$ROOT" "$task_suite")
  [[ ${#task_files[@]} -gt 0 ]] || return 2
  run_node "$@" --test --test-concurrency=1 "${task_files[@]}"
}
run_pnpm() {
  if [[ -z "${HEP_PNPM:-}" ]]; then
    echo "test: 缺少 pnpm；请通过安装包环境或 HEP_PNPM 提供已生效路径" >&2
    exit 2
  fi
  "$HEP_PNPM" "$@"
}

run_pytest() {
  local cache=()
  if [[ -n "${HEP_LAB_ROOT:-}" && -f "$HEP_LAB_ROOT/.hep/sources.json" ]]; then
    local path
    for path in "$HEP_LAB_ROOT/.tmp" "$HEP_LAB_ROOT/.tmp/cache" "$HEP_LAB_ROOT/.tmp/cache/pytest" "$HEP_LAB_ROOT/.tmp/cache/pytest/platform"; do
      [[ ! -L "$path" ]] || { echo "pytest 缓存目录不能是链接：$path" >&2; return 1; }
    done
    cache=(-o "cache_dir=$HEP_LAB_ROOT/.tmp/cache/pytest/platform")
  fi
  run_python -B -m pytest -q "${cache[@]}" "$@"
}

test_python() {
  cd "$ROOT"
  prepare_research
  run_pytest platform/test_dsh_platform.py platform/test_prebuilt_prepare.py tests runtime/adapters/dsh-container runtime/research/kev-data/tests runtime/research/test_evaluation_contract.py "$@"
}

prepare_research() {
  cd "$ROOT"
  local task_upstream="${KEV_UPSTREAM_ROOT:-$HEP_PROGRAM_LOCAL/research-upstreams/kev}" task_commit
  task_commit=$(run_node --input-type=module -e 'import { KEV_COMMIT } from "./runtime/research/kev-serving.mts"; process.stdout.write(KEV_COMMIT)')
  if [[ ! -d "$task_upstream/.git" ]]; then
    [[ ! -e "$task_upstream" ]] || { echo "test: KEV 源码路径已存在但不是 Git 仓库：$task_upstream" >&2; return 2; }
    mkdir -p "$(dirname -- "$task_upstream")"
    git init -q "$task_upstream"
    git -C "$task_upstream" remote add origin https://github.com/jaredpalmer/kev.git
    git -C "$task_upstream" config remote.origin.promisor true
    git -C "$task_upstream" config remote.origin.partialclonefilter blob:none
  fi
  if [[ "$(git -C "$task_upstream" rev-parse --verify HEAD 2>/dev/null || true)" != "$task_commit" ]]; then
    [[ "$task_upstream" == "$HEP_PROGRAM_LOCAL/research-upstreams/kev" ]] || { echo "test: 已指定 KEV 源码不是所需固定提交：$task_commit" >&2; return 2; }
    git -C "$task_upstream" fetch --filter=blob:none --depth=1 origin "$task_commit"
    git -C "$task_upstream" sparse-checkout init --cone
    git -C "$task_upstream" sparse-checkout set kev
    git -c core.hooksPath=/dev/null -C "$task_upstream" checkout -q --detach "$task_commit"
  fi
  # 新准备目录通过同一环境机制自动发现，不临时拼接业务命令的环境变量。
  source "$ENV_FILE"
}

test_research() {
  prepare_research
  run_node_suite test-research
  run_pytest runtime/research/kev-data/tests/test_native_input.py runtime/research/kev-data/tests/test_platform_export.py -k 'actual_native_render_and_request_mapping or actual_upstream_loader_and_materializer'
}

test_deploy() {
  cd "$ROOT"
  run_node_suite test-deploy
}

test_runtime() {
  cd "$ROOT"
  local task_image_json task_runtime_image
  task_runtime_image=${HARNESS_TEST_DSH_IMAGE:-}
  if [[ "${1:-}" == --image && $# == 2 ]]; then task_runtime_image=$2
  elif [[ $# != 0 ]]; then echo '用法：test-runtime [--image ID或tag]' >&2; return 2; fi
  if [[ -z "$task_runtime_image" ]]; then
    task_image_json=$(run_python runtime/adapters/dsh-container/source_contract.py --image-identity-for "linux/$HEP_RUNTIME_ARCH")
    task_runtime_image=$(run_node -e 'process.stdout.write(JSON.parse(process.argv[1]).tag)' "$task_image_json")
  fi
  HARNESS_TEST_DSH_IMAGE="$task_runtime_image" run_node_suite test-runtime
}

test_plugin() {
  cd "$ROOT/platform/plugin"
  run_pnpm run build
  run_node_suite "${1:-test-plugin}"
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
  test-unit)
    cd "$ROOT"
    run_node_suite test-unit --import "$ROOT/platform/testkit/report-advice-loader.mjs"
    ;;
  test-composition-contract)
    cd "$ROOT"
    run_node_suite test-composition-contract --import "$ROOT/platform/plugin/src/mcp/composition-fixtures.mjs"
    ;;
  test-composition-runtime)
    cd "$ROOT"
    if [[ ! -x "${HEP_LFX_PYTHON:-}" ]]; then
      echo 'test-composition-runtime: 缺少已准备的 LFX Python' >&2
      exit 2
    fi
    PYTHONDONTWRITEBYTECODE=1 run_node_suite test-composition-runtime --import "$ROOT/platform/plugin/src/mcp/composition-fixtures.mjs"
    ;;
  test-report-browser)
    cd "$ROOT"
    run_node_suite test-report-browser --import "$ROOT/platform/testkit/report-advice-loader.mjs"
    ;;
  test-store)
    cd "$ROOT"
    if [[ -z "${HEP_TEST_POSTGRES_IMAGE:-}" ]] || ! docker image inspect "$HEP_TEST_POSTGRES_IMAGE" >/dev/null 2>&1; then
      echo 'test-store: HEP_TEST_POSTGRES_IMAGE 必须指定本机已有的 PostgreSQL 17 镜像' >&2
      exit 2
    fi
    run_node_suite test-store
    ;;
  test-python)
    shift
    test_python "$@"
    ;;
  test-deploy)
    test_deploy
    ;;
  test-runtime)
    shift
    test_runtime "$@"
    ;;
  test-research)
    test_research
    ;;
  test-plugin|test-feedback)
    test_plugin "$1"
    ;;
  resilience|test-resilience)
    shift
    if [[ "${1:-}" != --help && "${1:-}" != -h ]]; then (cd "$ROOT/platform/plugin" && run_pnpm run build >&2); fi
    run_node "$ROOT/platform/test/resilience.mts" "$@"
    ;;
  test-business-access)
    cd "$ROOT/platform/plugin"
    run_pnpm run build
    run_node --test --test-concurrency=1 test/business-control-core.test.mjs test/business-control-management.test.mjs test/business-gateway.test.mjs test/native-schedule.test.mjs test/business-entry.test.mjs test/business-registration.test.mjs test/business-group-v2.test.mjs test/business-mcp-overlay.test.mjs test/business-control-access-state.test.mjs test/gateway-overview-client.test.mjs test/platform-entry.test.mjs test/instances.test.mjs
    run_node --test ../../runtime/adapters/dsh-container/test_business.mjs
    ;;
  test-fast)
    run_node_suite test-unit --import "$ROOT/platform/testkit/report-advice-loader.mjs"
    test_python
    test_deploy
    test_runtime
    test_research
    ;;
  test)
    run_node_suite test-unit --import "$ROOT/platform/testkit/report-advice-loader.mjs"
    test_python
    test_deploy
    test_runtime
    test_research
    run_pnpm --dir "$ROOT/platform/plugin" run check
    test_plugin
    ;;
  *)
    echo "test: 未知目标：$1" >&2
    usage >&2
    exit 2
    ;;
esac

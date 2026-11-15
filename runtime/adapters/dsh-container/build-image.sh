#!/usr/bin/env bash
set -euo pipefail

task_adapter_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
task_repo_dir="$(cd "$task_adapter_dir/../../.." && pwd -P)"
task_source_dir=""
task_standalone_dir=""
task_source_id=""
task_arch=""
task_base_image_archive=""
task_evidence_file=""
task_build_network="default"
if [[ -n "${HEP_NODE:-${HARNESS_NODE:-}}" ]]; then
  task_node="${HEP_NODE:-$HARNESS_NODE}"
  [[ -x "$task_node" ]] || { printf 'HEP_NODE/HARNESS_NODE 指向的 Node.js 不可执行：%s\n' "$task_node" >&2; exit 2; }
else task_node="$(command -v node || true)"; fi
if [[ -n "${HEP_PYTHON:-${HARNESS_PYTHON:-}}" ]]; then
  task_python="${HEP_PYTHON:-$HARNESS_PYTHON}"
  [[ -x "$task_python" ]] || { printf 'HEP_PYTHON/HARNESS_PYTHON 指向的 Python 不可执行：%s\n' "$task_python" >&2; exit 2; }
else task_python="$(command -v python3.10 || command -v python3 || true)"; fi
if [[ -n "${HEP_PNPM:-}" ]]; then
  task_pnpm="$HEP_PNPM"
  [[ -x "$task_pnpm" ]] || { printf 'HEP_PNPM 指向的 pnpm 不可执行：%s\n' "$task_pnpm" >&2; exit 2; }
else task_pnpm="$(command -v pnpm || true)"; fi
export HEP_NODE="$task_node" HARNESS_NODE="$task_node" HEP_PYTHON="$task_python" HARNESS_PYTHON="$task_python" HEP_PNPM="$task_pnpm" HEP_ENV_ACTIVE=1 HEP_ENV_VERSION=1
# 构建期 APT 默认使用阿里云 main/security；TUNA 和 Debian 官方源显式回退；npm/pnpm 走 registry.npmmirror.com。
task_apt_mirror="http://mirrors.aliyun.com/debian"
task_npm_registry="https://registry.npmmirror.com"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help)
      printf 'Usage: %s [--source business:agent-id] [--arch amd64|arm64] [--base-image-archive FILE] [--evidence-output FILE] [--build-network host] [--apt-mirror http://mirrors.aliyun.com/debian|http://mirrors.tuna.tsinghua.edu.cn/debian|http://deb.debian.org/debian]\n' "$0"
      printf 'Build locked official DSH source. APT defaults to Aliyun main/security; TUNA and Debian official are explicit fallbacks.\n'
      printf 'Host network is opt-in for local build egress only.\n'
      exit 0
      ;;
    --evidence-output)
      if [[ $# -lt 2 || -n "$task_evidence_file" ]]; then
        printf 'Missing or duplicate --evidence-output value\n' >&2
        exit 2
      fi
      task_evidence_file="$2"
      shift 2
      ;;
    --source)
      if [[ $# -lt 2 ]]; then
        printf 'Missing --source value\n' >&2
        exit 2
      fi
      task_source_id="$2"
      shift 2
      ;;
    --arch)
      [[ $# -ge 2 && ( "$2" == amd64 || "$2" == arm64 ) && -z "$task_arch" ]] || { printf 'Expected --arch amd64|arm64\n' >&2; exit 2; }
      task_arch="$2"
      shift 2
      ;;
    --base-image-archive)
      [[ $# -ge 2 && -f "$2" && -z "$task_base_image_archive" ]] || { printf 'Expected --base-image-archive FILE\n' >&2; exit 2; }
      task_base_image_archive="$2"
      shift 2
      ;;
    --build-network)
      if [[ $# -lt 2 || "$2" != host || "$task_build_network" != default ]]; then
        printf 'Only one explicit --build-network host is supported\n' >&2
        exit 2
      fi
      task_build_network="host"
      shift 2
      ;;
    --apt-mirror)
      if [[ $# -lt 2 || ( "$2" != http://mirrors.aliyun.com/debian && "$2" != http://mirrors.tuna.tsinghua.edu.cn/debian && "$2" != http://deb.debian.org/debian ) || "$task_apt_mirror" != http://mirrors.aliyun.com/debian ]]; then
        printf 'Only the Aliyun default, TUNA fallback, or Debian official fallback is supported\n' >&2
        exit 2
      fi
      task_apt_mirror="$2"
      shift 2
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done
for task_command in git docker; do
  command -v "$task_command" >/dev/null || { printf '标准 Runtime 构建缺少命令：%s；请安装后重试。\n' "$task_command" >&2; exit 1; }
done
[ -n "$task_pnpm" ] || { printf '标准 Runtime 构建缺少已生效的 pnpm。\n' >&2; exit 1; }
[ -n "$task_node" ] || { printf '标准 Runtime 构建缺少已生效的 Node.js。\n' >&2; exit 1; }
[ -n "$task_python" ] || { printf '标准 Runtime 构建缺少已生效的 Python。\n' >&2; exit 1; }
"$task_node" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 9) ? 0 : 1)' || { printf '标准 Runtime 构建需要 Node.js 24.9 或更新版本：%s\n' "$task_node" >&2; exit 1; }
"$task_python" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' || { printf '标准 Runtime 构建需要 Python 3.10 或更新版本：%s\n' "$task_python" >&2; exit 1; }
if ! task_buildx_version="$(docker buildx version 2>&1)"; then
  printf '标准 Runtime 构建需要 Docker Buildx 插件；docker buildx version 失败：\n%s\n请安装与当前主机架构匹配的 Buildx 后重试。\n' "$task_buildx_version" >&2
  exit 1
fi
(cd "$task_repo_dir/platform/plugin" && "$task_pnpm" run build)
task_source_id="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field source_id)"
task_source_commit="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.commit)"
task_source_tree="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.tree)"
task_lock_sha="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.pnpm_lock_sha256)"
task_package_manager="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.package_manager)"
task_pnpm_version="${task_package_manager#pnpm@}"
task_node_base="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.node_base)"
task_platform="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.platform)"
task_cli_version="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.cli_version)"
task_image_tag="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.local_image_tag)"
task_image_build_fingerprint="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.build_fingerprint)"
if [[ -n "$task_arch" ]]; then
  task_platform="linux/$task_arch"
  task_identity="$("$task_python" "$task_adapter_dir/source_contract.py" --image-identity-for "$task_platform")"
  task_image_tag="$("$task_python" -c 'import json,sys; print(json.loads(sys.argv[1])["tag"])' "$task_identity")"
  task_image_build_fingerprint="$("$task_python" -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$task_identity")"
fi
task_image_input_digests="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --image-input-digests)"
task_image_label_key="org.harness-engineering-platform.dsh.image-build-fingerprint"
task_source_repository="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.repository)"
if [[ -z "$task_evidence_file" ]]; then
  if [[ "$task_source_id" == business:* ]]; then
    task_asset_root="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field asset_root)"
    task_evidence_file="$task_asset_root/.local/image-build/dsh-image-build-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
  else
    task_experiment_root="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field experiment_root)"
    task_evidence_file="$task_experiment_root/evaluation/evidence/dsh-image-build-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
  fi
fi

task_cleanup() {
  if [[ -n "$task_standalone_dir" ]]; then rm -rf -- "$task_standalone_dir"; fi
  if [[ -n "$task_source_dir" && -d "$task_source_dir" && "$task_source_dir" == /tmp/dsh-adapter-source.* ]]; then
    rm -rf -- "$task_source_dir"
  fi
}
trap task_cleanup EXIT

task_standalone_dir="$(mktemp -d /tmp/dsh-standard-runtime.XXXXXXXX)"
"$task_node" "$task_adapter_dir/stage-standalone.mts" "$task_standalone_dir"
task_source_dir="$(mktemp -d /tmp/dsh-adapter-source.XXXXXXXX)"
git -C "$task_source_dir" init -q
git -C "$task_source_dir" remote add origin "$task_source_repository"
git -C "$task_source_dir" fetch --depth=1 origin "$task_source_commit"
git -C "$task_source_dir" checkout --detach --quiet FETCH_HEAD

[[ "$(git -C "$task_source_dir" rev-parse HEAD)" == "$task_source_commit" ]]
[[ "$(git -C "$task_source_dir" rev-parse HEAD^{tree})" == "$task_source_tree" ]]
[[ "$(sha256sum "$task_source_dir/pnpm-lock.yaml" | cut -d ' ' -f 1)" == "$task_lock_sha" ]]
# 固定提交核验完成后去掉每次 fetch 都不同的 Git 元数据，保持源码构建缓存稳定。
rm -rf -- "$task_source_dir/.git"

# 使用同一固定 Node 底座与 mirror 规则先签名核验 main/updates/security 索引。
# 如果镜像缺 security、签名或 Valid-Until 不通过，不进入耗时的 DSH 构建。
if [[ -n "$task_base_image_archive" ]]; then
  docker load -i "$task_base_image_archive"
  # 按 digest 保存的 OCI 归档没有 RepoTags，恢复名称后才能离线解析同一固定引用。
  docker tag "${task_node_base##*@}" "${task_node_base%@*}"
fi
docker run --rm -i --platform "$task_platform" --network "$task_build_network" \
  --env http_proxy --env https_proxy --env no_proxy \
  --env HTTP_PROXY --env HTTPS_PROXY --env NO_PROXY \
  --entrypoint sh \
  "$task_node_base" \
  -s -- "$task_apt_mirror" < "$task_adapter_dir/apt-mirror.sh"

docker buildx build \
  --platform "$task_platform" \
  --network "$task_build_network" \
  --build-context "dsh_source=$task_source_dir" \
  --build-context "standalone_runtime=$task_standalone_dir" \
  --build-arg "DSH_CLIENT_COMMIT_HASH=$task_source_commit" \
  --build-arg "DSH_LOCK_SHA256=$task_lock_sha" \
  --build-arg "DSH_CLI_VERSION=$task_cli_version" \
  --build-arg "DSH_PACKAGE_MANAGER=$task_package_manager" \
  --build-arg "DSH_NODE_BASE=$task_node_base" \
  --build-arg "DSH_APT_MIRROR=$task_apt_mirror" \
  --build-arg "DSH_NPM_REGISTRY=$task_npm_registry" \
  --build-arg http_proxy --build-arg https_proxy --build-arg no_proxy \
  --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY \
  --load \
  --label "$task_image_label_key=$task_image_build_fingerprint" \
  -t "$task_image_tag" \
  -f "$task_adapter_dir/Dockerfile" \
  "$task_adapter_dir"

task_image_id="$(docker image inspect "$task_image_tag" --format '{{.Id}}')"
task_image_platform="$(docker image inspect "$task_image_tag" --format '{{.Os}}/{{.Architecture}}')"
task_image_labels="$(docker image inspect "$task_image_tag" --format '{{json .Config.Labels}}')"
task_image_label="$("$task_python" -c 'import json,sys; print((json.loads(sys.argv[1]) or {}).get(sys.argv[2], ""))' \
  "$task_image_labels" "$task_image_label_key")"
if [[ ! "$task_image_id" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Built image returned an invalid immutable ID: %s.\n' "$task_image_id" >&2
  exit 1
fi
if [[ "$task_image_platform" != "$task_platform" ]]; then
  printf 'Built image platform mismatch: expected %s, got %s.\n' "$task_platform" "$task_image_platform" >&2
  exit 1
fi
if [[ "$task_image_label" != "$task_image_build_fingerprint" ]]; then
  printf 'Built image fingerprint mismatch: expected %s, got %s.\n' "$task_image_build_fingerprint" "${task_image_label:-missing}" >&2
  exit 1
fi
task_image_ref="$task_image_tag@$task_image_id"
task_runtime_version="$(docker run --rm --platform "$task_platform" --network none --entrypoint node "$task_image_ref" /opt/dsh/apps/cli/lib/bin.js --version)"
task_dsh_command_version="$(docker run --rm --platform "$task_platform" --network none --entrypoint dsh "$task_image_ref" --version)"
task_dsh_web_help="$(docker run --rm --platform "$task_platform" --network none --entrypoint dsh "$task_image_ref" web --help)"
task_pnpm_runtime_version="$(docker run --rm --platform "$task_platform" --network none --entrypoint pnpm "$task_image_ref" --version)"
[[ "$task_runtime_version" == "$task_cli_version" ]]
[[ "$task_dsh_command_version" == "$task_cli_version" ]]
[[ "$task_dsh_web_help" == *"Usage: dsh --profile web"* ]]
[[ "$task_pnpm_version" != "$task_package_manager" && "$task_pnpm_runtime_version" == "$task_pnpm_version" ]]
docker run --rm --platform "$task_platform" --network none --entrypoint sh "$task_image_ref" -c 'test -x /usr/bin/chromium'

"$task_python" - "$task_evidence_file" "$task_source_id" "$task_source_repository" "$task_source_commit" "$task_source_tree" "$task_lock_sha" "$task_package_manager" "$task_node_base" "$task_image_tag" "$task_image_id" "$task_image_platform" "$task_runtime_version" "$task_dsh_command_version" "$task_pnpm_runtime_version" "$task_build_network" "$task_apt_mirror" "$task_npm_registry" "$task_image_build_fingerprint" "$task_image_label_key" "$task_image_input_digests" <<'PY'
from datetime import datetime, timezone
import json
from pathlib import Path
import sys

target = Path(sys.argv[1]).absolute()
target.parent.mkdir(parents=True, exist_ok=True)
evidence = {
    "schema_version": "1.1",
    "recorded_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "build_status": "pass",
    "source_id": sys.argv[2],
    "source_repository": sys.argv[3],
    "source_commit": sys.argv[4],
    "source_tree": sys.argv[5],
    "pnpm_lock_sha256": sys.argv[6],
    "package_manager": sys.argv[7],
    "node_base": sys.argv[8],
    "local_image_tag": sys.argv[9],
    "local_image_id": sys.argv[10],
    "platform": sys.argv[11],
    "dsh_cli_version": sys.argv[12],
    "dsh_command_version": sys.argv[13],
    "pnpm_runtime_version": sys.argv[14],
    "build_network_mode": sys.argv[15],
    "apt_mirror_main": sys.argv[16],
    "apt_mirror_security": "http://mirrors.aliyun.com/debian-security" if sys.argv[16] == "http://mirrors.aliyun.com/debian" else "http://deb.debian.org/debian-security",
    "npm_registry": sys.argv[17],
    "image_build_fingerprint": sys.argv[18],
    "image_label_key": sys.argv[19],
    "image_input_digests": json.loads(sys.argv[20]),
    "chromium_executable": "/usr/bin/chromium",
    "apt_signed_metadata_preflight": "pass",
    "registry_digest_verified": False,
    "scope": "local image build and CLI identity only; no Harness or business acceptance",
}
with target.open("x", encoding="utf-8") as output:
    json.dump(evidence, output, ensure_ascii=False, indent=2)
    output.write("\n")
PY

printf 'DSH source commit: %s\n' "$task_source_commit"
printf 'DSH image tag: %s\n' "$task_image_tag"
printf 'Local image ID: %s\n' "$task_image_id"
printf 'Image build fingerprint: %s\n' "$task_image_build_fingerprint"
printf 'DSH CLI version: %s\n' "$task_runtime_version"
printf 'dsh command version: %s\n' "$task_dsh_command_version"
printf 'pnpm runtime version: %s\n' "$task_pnpm_runtime_version"
printf 'Build network mode: %s\n' "$task_build_network"
printf 'APT mirror main: %s\n' "$task_apt_mirror"
printf 'npm registry: %s\n' "$task_npm_registry"
printf 'Registry digest: not available until the image is pushed and verified\n'
printf 'Build evidence: %s\n' "$task_evidence_file"

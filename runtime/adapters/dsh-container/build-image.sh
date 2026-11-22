#!/usr/bin/env bash
set -euo pipefail

task_adapter_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
task_repo_dir="$(cd "$task_adapter_dir/../../.." && pwd -P)"
source "$task_repo_dir/platform/tool-env.sh"
task_source_dir=""
task_standalone_dir=""
task_source_id=""
task_arch=""
task_runtime_role=""
task_base_image_archive=""
task_evidence_file=""
task_build_network=""
task_node="$HEP_NODE"
task_python="$HEP_PYTHON"
task_pnpm="${HEP_PNPM:-}"
# 下载源已经由统一环境入口选择，构建阶段与宿主使用同一份选择。
task_apt_mirror="$HEP_APT_MIRROR"
task_apt_mirror_selected=""
task_npm_registry="$HEP_NPM_REGISTRY"
task_pip_index_url="$HEP_PIP_INDEX_URL"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help)
      printf 'Usage: %s [--source business:agent-id] [--arch amd64|arm64] [--runtime-role managed|standalone] [--base-image-archive FILE] [--evidence-output FILE] [--build-network host] [--apt-mirror http://mirrors.aliyun.com/debian|http://mirrors.tuna.tsinghua.edu.cn/debian|http://deb.debian.org/debian]\n' "$0"
      printf 'Build locked official DSH source. APT defaults to Aliyun with one Debian official fallback; --apt-mirror keeps the explicit selection.\n'
      printf 'Loopback HTTP proxies automatically use the host build network; --build-network host selects it explicitly.\n'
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
    --runtime-role)
      [[ $# -ge 2 && ( "$2" == managed || "$2" == standalone ) && -z "$task_runtime_role" ]] || { printf 'Expected --runtime-role managed|standalone\n' >&2; exit 2; }
      task_runtime_role="$2"
      shift 2
      ;;
    --base-image-archive)
      [[ $# -ge 2 && -f "$2" && -z "$task_base_image_archive" ]] || { printf 'Expected --base-image-archive FILE\n' >&2; exit 2; }
      task_base_image_archive="$2"
      shift 2
      ;;
    --build-network)
      if [[ $# -lt 2 || "$2" != host || -n "$task_build_network" ]]; then
        printf 'Only one explicit --build-network host is supported\n' >&2
        exit 2
      fi
      task_build_network="host"
      shift 2
      ;;
    --apt-mirror)
      if [[ $# -lt 2 || ( "$2" != http://mirrors.aliyun.com/debian && "$2" != http://mirrors.tuna.tsinghua.edu.cn/debian && "$2" != http://deb.debian.org/debian ) || -n "$task_apt_mirror_selected" ]]; then
        printf 'Expected one --apt-mirror with a Debian official, Aliyun, or TUNA URL\n' >&2
        exit 2
      fi
      task_apt_mirror="$2"
      task_apt_mirror_selected=1
      shift 2
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done
task_runtime_role="${task_runtime_role:-standalone}"
# 构建容器中的回环地址不指向宿主代理；只调整构建网络，不改变业务实例网络。
if [[ -z "$task_build_network" ]]; then
  task_build_network="$("$task_node" -e '
    const net = require("node:net");
    const loopback = value => {
      try {
        const host = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
        return host === "localhost" || host === "::1" || net.isIP(host) === 4 && host.startsWith("127.");
      } catch { return false; }
    };
    const names = ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"];
    process.stdout.write(names.some(name => process.env[name] && loopback(process.env[name])) ? "host" : "default");
  ')"
fi
for task_command in git docker; do
  command -v "$task_command" >/dev/null || { printf '标准 Runtime 构建缺少命令：%s；请安装后重试。\n' "$task_command" >&2; exit 1; }
done
[ -n "$task_pnpm" ] || { printf '标准 Runtime 构建缺少已生效的 pnpm。\n' >&2; exit 1; }
printf 'hep: 正在核对锁定 DSH 公开 API 与插件类型\n' >&2
"$task_node" "$task_repo_dir/platform/dsh/upgrade.mts" check --program-root "$task_repo_dir" --json >&2
"$task_node" "$task_repo_dir/platform/check/dependency-rules.mts" "$task_repo_dir" >&2
if ! task_buildx_version="$(docker buildx version 2>&1)"; then
  printf '标准 Runtime 构建需要 Docker Buildx 插件；docker buildx version 失败：\n%s\n请安装与当前主机架构匹配的 Buildx 后重试。\n' "$task_buildx_version" >&2
  exit 1
fi
printf 'hep: 正在构建平台插件与 Web 制品\n' >&2
(cd "$task_repo_dir/platform/plugin" && "$task_pnpm" run build) >&2
task_dependency_scope=(--runtime-role "$task_runtime_role")
if [[ "$task_source_id" == business:* ]]; then
  task_dependency_scope+=(--agent "$task_source_id")
fi
"$task_node" "$task_repo_dir/platform/deploy/standard-runtime-cli.mts" "$task_repo_dir" "$HARNESS_ASSET_ROOT" "${task_dependency_scope[@]}" >&2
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
if [[ -n "$task_arch" || "$task_runtime_role" == managed ]]; then
  if [[ -n "$task_arch" ]]; then task_platform="linux/$task_arch"; fi
  task_identity="$("$task_python" "$task_adapter_dir/source_contract.py" --image-identity-for "$task_platform" --runtime-role "$task_runtime_role")"
  task_image_tag="$("$task_python" -c 'import json,sys; print(json.loads(sys.argv[1])["tag"])' "$task_identity")"
  task_image_build_fingerprint="$("$task_python" -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$task_identity")"
fi
task_image_input_digests="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --image-input-digests --runtime-role "$task_runtime_role")"
task_image_label_key="org.harness-engineering-platform.dsh.image-build-fingerprint"
task_source_repository="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field image.repository)"
if [[ -z "$task_evidence_file" ]]; then
  if [[ "$task_source_id" == business:* ]]; then
    task_asset_root="$("$task_python" "$task_adapter_dir/source_contract.py" --source "$task_source_id" --field asset_root)"
    task_data_local="$(HEP_DATA_ROOT="$task_asset_root" "$task_node" "$task_repo_dir/platform/paths-cli.mts" --json |
      "$task_node" -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).local')"
    task_evidence_file="$task_data_local/image-build/dsh-image-build-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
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
"$task_node" "$task_adapter_dir/stage-standalone.mts" "$task_standalone_dir" "$task_runtime_role"
task_source_dir="$(mktemp -d /tmp/dsh-adapter-source.XXXXXXXX)"
git -C "$task_source_dir" init -q
git -C "$task_source_dir" remote add origin "$task_source_repository"
printf 'hep: 正在获取固定版本 DSH 源码（%s）\n' "$task_source_commit" >&2
"$task_node" --input-type=module - "$task_repo_dir" "$task_source_dir" "$task_source_repository" "$task_source_commit" <<'FETCH_SOURCE'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { setTimeout } from 'node:timers/promises'
const [root, directory, repository, commit] = process.argv.slice(2)
const { agentCommand } = await import(pathToFileURL(join(root, 'platform/deploy/agent/process.mts')).href)
const { workspaceLocalPath } = await import(pathToFileURL(join(root, 'platform/paths.mts')).href)
const candidates = [repository]
// 同一 GitHub 来源优先 SSH；无凭据的原 HTTPS 地址仍作网络或权限失败时的后备。
try {
  const url = new URL(repository)
  if (url.hostname === 'github.com' && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port && !url.search && !url.hash)
    candidates.unshift(`git@github.com:${url.pathname.replace(/^\//, '')}`)
} catch { /* 显式 SSH 或本地仓库保留原来源。 */ }
const environment = { ...process.env, GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 -o StrictHostKeyChecking=accept-new' }
const proxy = process.env.HEP_DOWNLOAD_PROXY
const transient = /GnuTLS recv error|TLS connection was non-properly terminated|SSL_ERROR_SYSCALL|curl (?:18|28|35|52|55|56|92)\b|Connection (?:timed out|reset|closed)|Failed to connect|Could not resolve (?:host|proxy)|remote end hung up unexpectedly|early EOF|Operation too slow|requested URL returned error: (?:408|429|5\d\d)|HTTP\/[12](?:\.\d)? (?:408|429|5\d\d)/i
const cacheRoot = workspaceLocalPath(root, 'upstream-sources')
const cache = join(cacheRoot, createHash('sha256').update(repository).digest('hex') + '.git')
mkdirSync(cacheRoot, { recursive: true })
if (!existsSync(join(cache, 'HEAD'))) await agentCommand('git', ['init', '--bare', cache], { env: environment })
const immutable = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)
const lookup = immutable ? spawnSync('git', ['-C', cache, 'cat-file', '-e', `${commit}^{commit}`], { env: environment, stdio: 'ignore' }) : undefined
if (lookup?.error) throw lookup.error
const cached = lookup?.status === 0
if (cached) console.error('hep: 复用本机已获取的固定版本 DSH Git 对象')
const requestRef = `refs/hep-fetch/${randomUUID()}`
try {
  sourceLoop: for (let source = 0; !cached && source < candidates.length; source++) {
    const url = candidates[source]
    const attempts = /^(?:git@|ssh:\/\/)/.test(url) && source + 1 < candidates.length ? 1 : 3
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await agentCommand('git', ['-C', cache, '-c', 'core.hooksPath=/dev/null',
          '-c', 'http.lowSpeedLimit=1024', '-c', 'http.lowSpeedTime=60',
          ...(proxy ? ['-c', `http.https://github.com/.proxy=${proxy}`] : []),
          'fetch', '--progress', '--depth=1', '--no-tags', '--', url, `${commit}:${requestRef}`], { env: environment })
        break sourceLoop
      } catch (error) {
        if (!transient.test(error.message) || attempt === attempts) {
          if (source + 1 === candidates.length) throw error
          console.error('hep: SSH 来源暂不可用，正在使用同一仓库的 HTTPS 来源')
          break
        }
        console.error(`hep: Git 下载遇到临时网络错误，${attempt * 2} 秒后重试（${attempt + 1}/${attempts}）`)
        await setTimeout(attempt * 2000)
      }
    }
  }
  // 为每次使用的提交保留原生引用，临时构建树清理不会删除共享对象。
  // 本次原生 fetch 的独立引用避免并行请求改写共享 FETCH_HEAD。
  const actual = (await agentCommand('git', ['-C', cache, 'rev-parse', '--verify', cached ? `${commit}^{commit}` : `${requestRef}^{commit}`], { env: environment })).trim()
  await agentCommand('git', ['-C', cache, 'update-ref', `refs/hep-source/${actual}`, actual], { env: environment })
  await agentCommand('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', 'fetch', '--progress', '--depth=1', '--no-tags', '--', cache, actual], { env: environment })
} finally {
  try { await agentCommand('git', ['-C', cache, 'update-ref', '-d', requestRef], { env: environment }) }
  catch (error) { console.error(`hep: 提醒：临时源码引用清理失败：${error.message}`) }
}
FETCH_SOURCE
git -C "$task_source_dir" checkout --detach --quiet FETCH_HEAD

task_declared_source_commit="$task_source_commit"
task_declared_source_tree="$task_source_tree"
task_declared_lock_sha="$task_lock_sha"
task_source_commit="$(git -C "$task_source_dir" rev-parse HEAD)"
task_source_tree="$(git -C "$task_source_dir" rev-parse HEAD^{tree})"
task_lock_sha="$(sha256sum "$task_source_dir/pnpm-lock.yaml" | cut -d ' ' -f 1)"
# 记录实际来源后去掉每次 fetch 都不同的 Git 元数据，保持源码构建缓存稳定。
rm -rf -- "$task_source_dir/.git"

# 使用同一固定 Node 底座与 mirror 规则先签名核验 main/updates/security 索引。
# 如果镜像缺 security、签名或 Valid-Until 不通过，不进入耗时的 DSH 构建。
if [[ -n "$task_base_image_archive" ]]; then
  docker load -i "$task_base_image_archive"
  # 按 digest 保存的 OCI 归档没有 RepoTags，恢复名称后才能离线解析同一固定引用。
  docker tag "${task_node_base##*@}" "${task_node_base%@*}"
fi
task_build_base="$task_node_base"
task_locked_base_digest="${task_node_base##*@}"
if [[ "$task_locked_base_digest" =~ ^sha256:[0-9a-f]{64}$ ]] &&
   task_base_identity="$(docker image inspect --format '{{.Id}} {{.Architecture}} {{range .RepoDigests}}{{.}} {{end}}' "$task_node_base" 2>/dev/null)"; then
  read -r task_cached_base_id task_cached_base_arch task_cached_base_digests <<< "$task_base_identity"
  if [[ "$task_cached_base_arch" == "${task_platform#linux/}" && " $task_cached_base_digests " == *"@$task_locked_base_digest "* ]]; then
    # BuildKit 对摘要形式的 FROM 会查询远端；本地别名只指向已核对的固定来源。
    task_build_base="hep-build-node-cache:${task_locked_base_digest#sha256:}-$task_cached_base_arch"
    docker image tag "$task_cached_base_id" "$task_build_base"
  fi
fi
printf 'hep: 正在核验基础镜像与软件源\n' >&2
task_check_apt_mirror() {
  docker run --rm -i --platform "$task_platform" --network "$task_build_network" \
    --env http_proxy --env https_proxy --env no_proxy \
    --env HTTP_PROXY --env HTTPS_PROXY --env NO_PROXY \
    --entrypoint sh \
    "$task_build_base" \
    -s -- "$task_apt_mirror" < "$task_adapter_dir/apt-mirror.sh" >&2
}
if task_check_apt_mirror; then
  :
elif [[ -z "$task_apt_mirror_selected" && "$task_apt_mirror" == http://mirrors.aliyun.com/debian ]]; then
  # 每次使用全新基础容器，避免把已修改的源文件作为后备源的输入。
  printf 'hep: 阿里云 APT 源核验失败，正在核验 Debian 官方后备源\n' >&2
  task_apt_mirror=http://deb.debian.org/debian
  task_check_apt_mirror
else
  printf 'hep: APT 源核验失败，请检查所选源或网络后重试\n' >&2
  exit 1
fi

printf 'hep: 正在构建 %s %s 标准 Runtime 镜像\n' "$task_platform" "$task_runtime_role" >&2
docker buildx build \
  --progress plain \
  --platform "$task_platform" \
  --target "$task_runtime_role" \
  --network "$task_build_network" \
  --build-context "dsh_source=$task_source_dir" \
  --build-context "standalone_runtime=$task_standalone_dir" \
  --build-arg "DSH_CLIENT_COMMIT_HASH=$task_source_commit" \
  --build-arg "DSH_LOCK_SHA256=$task_lock_sha" \
  --build-arg "DSH_CLI_VERSION=$task_cli_version" \
  --build-arg "DSH_PACKAGE_MANAGER=$task_package_manager" \
  --build-arg "DSH_NODE_BASE=$task_build_base" \
  --build-arg "DSH_APT_MIRROR=$task_apt_mirror" \
  --build-arg "DSH_NPM_REGISTRY=$task_npm_registry" \
  --build-arg "DSH_PIP_INDEX_URL=$task_pip_index_url" \
  --build-arg "PIP_NO_INDEX=${PIP_NO_INDEX:-}" \
  --build-arg http_proxy --build-arg https_proxy --build-arg no_proxy \
  --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY \
  --load \
  --label "$task_image_label_key=$task_image_build_fingerprint" \
  -t "$task_image_tag" \
  -f "$task_adapter_dir/Dockerfile" \
  "$task_adapter_dir" >&2

"$task_node" "$task_repo_dir/platform/deploy/standard-runtime-cli.mts" "$task_repo_dir" "$HARNESS_ASSET_ROOT" "${task_platform#linux/}" "$task_image_tag" "${task_dependency_scope[@]}" >&2

task_diagnostic_probe() {
  local task_probe_name="$1" task_probe_output
  shift
  if task_probe_output="$("$@")"; then
    printf '%s' "$task_probe_output"
  else
    printf 'hep: 提醒：%s 探测失败：%s\n' "$task_probe_name" "$task_probe_output" >&2
    printf 'unknown'
  fi
}
task_image_id="$(task_diagnostic_probe 'Image ID' docker image inspect "$task_image_tag" --format '{{.Id}}')"
task_image_platform="$(task_diagnostic_probe '镜像平台' docker image inspect "$task_image_tag" --format '{{.Os}}/{{.Architecture}}')"
task_image_labels="$(task_diagnostic_probe '镜像标签' docker image inspect "$task_image_tag" --format '{{json .Config.Labels}}')"
task_image_label="$(task_diagnostic_probe '镜像指纹' "$task_python" -c 'import json,sys; print((json.loads(sys.argv[1]) or {}).get(sys.argv[2], ""))' \
  "$task_image_labels" "$task_image_label_key")"
task_image_ref="$task_image_id"
if [[ ! "$task_image_ref" =~ ^sha256:[0-9a-f]{64}$ ]]; then task_image_ref="$task_image_tag"; fi
task_runtime_version="$(task_diagnostic_probe 'DSH CLI 版本' docker run --pull never --rm --platform "$task_platform" --network none --entrypoint node "$task_image_ref" /opt/dsh/apps/cli/lib/bin.js --version)"
task_dsh_command_version="$(task_diagnostic_probe 'DSH 命令版本' docker run --pull never --rm --platform "$task_platform" --network none --entrypoint dsh "$task_image_ref" --version)"
task_dsh_web_help="$(task_diagnostic_probe 'DSH Web 帮助' docker run --pull never --rm --platform "$task_platform" --network none --entrypoint dsh "$task_image_ref" web --help)"
task_pnpm_runtime_version="$(task_diagnostic_probe 'pnpm 版本' docker run --pull never --rm --platform "$task_platform" --network none --entrypoint pnpm "$task_image_ref" --version)"
task_chromium_diagnostic="tools-separate"
if [[ "$task_runtime_role" == standalone ]]; then
  task_chromium_diagnostic="$(task_diagnostic_probe 'Chromium' docker run --pull never --rm --platform "$task_platform" --network none --entrypoint sh "$task_image_ref" -c 'test -x /usr/bin/chromium && printf available')"
fi
# 使用镜像自身的 fontconfig 和字体核对中文匹配，不借用宿主字体目录。
task_zh_font_family="$(task_diagnostic_probe '中文字体' docker run --pull never --rm --platform "$task_platform" --network none --entrypoint fc-match "$task_image_ref" -f '%{family}\n' 'sans-serif:lang=zh-cn')"

"$task_python" - "$task_evidence_file" "$task_source_id" "$task_source_repository" "$task_source_commit" "$task_source_tree" "$task_lock_sha" "$task_package_manager" "$task_node_base" "$task_image_tag" "$task_image_id" "$task_image_platform" "$task_runtime_version" "$task_dsh_command_version" "$task_pnpm_runtime_version" "$task_build_network" "$task_apt_mirror" "$task_npm_registry" "$task_image_build_fingerprint" "$task_image_label_key" "$task_image_input_digests" "$task_zh_font_family" "$task_declared_source_commit" "$task_declared_source_tree" "$task_declared_lock_sha" "$task_image_label" "$task_platform" "$task_cli_version" "$task_pnpm_version" "$task_dsh_web_help" "$task_chromium_diagnostic" "$task_runtime_role" <<'PY'
from datetime import datetime, timezone
import json
from pathlib import Path
import re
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
    "declared_source": {"commit": sys.argv[22], "tree": sys.argv[23], "pnpm_lock_sha256": sys.argv[24]},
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
    "image_label_fingerprint": sys.argv[25],
    "image_input_digests": json.loads(sys.argv[20]),
    "runtime_role": sys.argv[31],
    "chromium_executable": "/usr/bin/chromium" if sys.argv[31] == "standalone" else None,
    "chinese_font_family": sys.argv[21],
    "apt_signed_metadata_preflight": "pass",
    "registry_digest_verified": False,
    "scope": "local image build and post-build diagnostics; no Harness or business acceptance",
}
expected = {
    "source_commit": sys.argv[22], "source_tree": sys.argv[23], "pnpm_lock_sha256": sys.argv[24],
    "platform": sys.argv[26], "dsh_cli_version": sys.argv[27], "dsh_command_version": sys.argv[27],
    "pnpm_runtime_version": sys.argv[28], "image_label_fingerprint": sys.argv[18],
}
warnings = [f"{key}：登记 {value}，实际 {evidence[key]}" for key, value in expected.items() if evidence[key] != value]
if not re.fullmatch(r"sha256:[0-9a-f]{64}", evidence["local_image_id"]):
    warnings.append(f"Image ID 探测结果：{evidence['local_image_id']}")
if "Usage: dsh --profile web" not in sys.argv[29]:
    warnings.append(f"DSH Web 帮助探测结果：{sys.argv[29]}")
if sys.argv[31] == "standalone" and sys.argv[30] != "available":
    warnings.append(f"Chromium 探测结果：{sys.argv[30]}")
if not re.search(r"Noto.*CJK", evidence["chinese_font_family"]):
    warnings.append(f"中文字体探测结果：{evidence['chinese_font_family']}")
evidence["diagnostic_status"] = "warning" if warnings else "pass"
evidence["warnings"] = warnings
for warning in warnings:
    print(f"hep: 提醒：{warning}", file=sys.stderr)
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

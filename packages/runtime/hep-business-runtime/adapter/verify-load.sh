#!/usr/bin/env bash
set -euo pipefail

task_adapter_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
task_repo_dir="$(cd "$task_adapter_dir/../../../.." && pwd -P)"
source "$task_repo_dir/packages/tooling/hep-deploy/platform-support/tool-env.sh" --node-only
hep_command_storage "$task_repo_dir"
task_mode="verification"
task_source_id="business:security-operations-expert"
task_node="$HEP_NODE"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help)
      printf 'Usage: %s [verification] [--source business:agent-id[@tag-or-commit]]\n' "$0"
      printf 'Compare exact host/container mounts and DSH composed config; no business acceptance.\n'
      exit 0 ;;
    verification)
      task_mode="$1"; shift ;;
    --source)
      if [[ $# -lt 2 ]]; then exit 2; fi
      task_source_id="$2"; shift 2 ;;
    --frozen)
      printf '旧快照目录已退役，请用 --source business:agent-id@tag-or-commit 选择固定来源。\n' >&2
      exit 2 ;;
    *) printf 'Unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

task_source_json="$("$task_node" "$task_adapter_dir/source-contract.mts" --source "$task_source_id")"
task_source_field() {
  "$task_node" -p 'process.argv[2].split(".").reduce((value, name) => value[name], JSON.parse(process.argv[1]))' "$task_source_json" "$1"
}
task_default_env_text="$("$task_node" "$task_adapter_dir/source-contract.mts" --allow-missing-assets --env-names)"
task_selected_env_text="$("$task_node" -p 'JSON.parse(process.argv[1]).required_env_names.join("\n")' "$task_source_json")"
task_default_env_names=()
task_selected_env_names=()
if [[ -n "$task_default_env_text" ]]; then mapfile -t task_default_env_names <<<"$task_default_env_text"; fi
if [[ -n "$task_selected_env_text" ]]; then mapfile -t task_selected_env_names <<<"$task_selected_env_text"; fi
task_compose_prefix=(env)
task_run_env_args=()
for task_env_name in "${task_default_env_names[@]}"; do
  task_env_required=false
  for task_selected_name in "${task_selected_env_names[@]}"; do
    if [[ "$task_selected_name" == "$task_env_name" ]]; then task_env_required=true; break; fi
  done
  if [[ "$task_env_required" == false ]]; then task_compose_prefix+=(-u "$task_env_name"); fi
done
for task_env_name in "${task_selected_env_names[@]}"; do
  task_env_in_compose=false
  for task_default_name in "${task_default_env_names[@]}"; do
    if [[ "$task_default_name" == "$task_env_name" ]]; then task_env_in_compose=true; break; fi
  done
  if [[ "$task_env_in_compose" == false ]]; then task_run_env_args+=(-e "$task_env_name"); fi
done
task_candidate_root="$(task_source_field candidate_root)"
task_image_tag="$(task_source_field image.local_image_tag)"
task_image_build_fingerprint="$(task_source_field image.build_fingerprint)"
task_image_platform_expected="$(task_source_field image.platform)"
task_image_label_key="org.harness-engineering-platform.dsh.image-build-fingerprint"
task_patch="$(task_source_field patch)"
task_temporary_root="$(mktemp -d)"
task_profile_projection=""
trap 'chmod -R u+w -- "$task_temporary_root"; rm -rf -- "$task_temporary_root"; if [[ -n "$task_profile_projection" ]]; then rm -rf -- "$task_profile_projection"; fi' EXIT
# 适配层脚本不在镜像里，由本目录只读挂载进容器；因此脚本改动只需重启实例，不必重建镜像。
export DSH_ADAPTER_HOST="$task_adapter_dir"
export DSH_WEB_ADAPTER_HOST="$(cd "$task_adapter_dir/../dsh-web" && pwd -P)"
task_profile_manifest="$(task_source_field profile_manifest)"
DSH_WEB_PROFILE_MANIFEST_HOST="$("$task_node" "$task_adapter_dir/profile-compat.mts" "$task_profile_manifest" "$task_temporary_root/web-profile-manifest/package.json")"
export DSH_WEB_PROFILE_MANIFEST_HOST
export DSH_WEB_PROFILE_RUNTIME_MANIFEST_HOST="$DSH_WEB_PROFILE_MANIFEST_HOST"
export DSH_WEB_PROFILE_SEED_DIR_HOST="$(dirname -- "$task_profile_manifest")"
task_seed="$DSH_WEB_PROFILE_SEED_DIR_HOST/web-profile.seed.patch.yml"
if [[ -f "$task_seed" ]]; then
  task_asset_root="$(task_source_field asset_root)"
  task_seed_patch="$("$task_node" "$task_adapter_dir/native-mcp-seed.mts" "$task_seed" "$task_asset_root")"
  if [[ -n "$task_seed_patch" ]]; then
    task_seed_dir="$task_temporary_root/web-profile"
    mkdir -m 755 -- "$task_seed_dir"
    printf '%s\n' "$task_seed_patch" > "$task_seed_dir/web-profile.seed.patch.yml"
    chmod --reference="$task_seed" "$task_seed_dir/web-profile.seed.patch.yml"
    if [[ -f "$DSH_WEB_PROFILE_SEED_DIR_HOST/web-profile.package.json" ]]; then
      cp -p -- "$DSH_WEB_PROFILE_SEED_DIR_HOST/web-profile.package.json" "$task_seed_dir/web-profile.package.json"
    fi
    export DSH_WEB_PROFILE_SEED_DIR_HOST="$task_seed_dir"
  fi
fi
export DSH_MANAGED_PATCH="$task_patch"
export DSH_EVAL_TARGET_PRESET="$(task_source_field preset_id)"
export DSH_EVALUATION_PATCH="$(task_source_field evaluation_patch)"
export DSH_EVALUATION_WAIT_HOST="$task_repo_dir/packages/tooling/hep-deploy/platform-support/plugin/lib/evaluation-wait.mjs"
if [[ ! -f "$DSH_EVALUATION_WAIT_HOST" ]]; then
  printf '评测等待制品尚未准备；请运行 packages/tooling/hep-deploy/platform-support/hep platform prepare。\n' >&2
  exit 1
fi
export DSH_WORKSPACE_HOST="$task_temporary_root/workspace"
export DSH_WORKSPACE_PATH=/work/harness/workspace
export DSH_PRESETS_HOST="$task_candidate_root/presets"
export DSH_MANAGED_HOST="$task_candidate_root/managed"
task_profile_projection="$(mktemp -d)"
chmod 755 "$task_profile_projection"
task_profile_modules="$("$task_node" "$task_adapter_dir/profile-compat.mts" --profile-bundles \
  "$DSH_WEB_PROFILE_MANIFEST_HOST" "$task_profile_projection")"
DSH_WEB_PROFILE_MODULES_HOST="$("$task_node" -p 'JSON.parse(process.argv[1]).directory ?? ""' "$task_profile_modules")"
export DSH_WEB_PROFILE_MODULES_HOST

task_receipt=("$task_node" "$task_adapter_dir/mutation-receipt.mts" --source "$task_source_id")
task_workspace_sha="$("${task_receipt[@]}" verification-workspace "$DSH_WORKSPACE_HOST")"
task_presets_sha="$("${task_receipt[@]}" digest "$DSH_PRESETS_HOST")"
task_managed_sha="$("${task_receipt[@]}" digest "$DSH_MANAGED_HOST")"
task_user_patch_sha=""
task_web_manifest_sha=""
task_global_agents_sha=""
task_bootstrap_env_sha=""
task_module_deny_sha=""
task_prepare_script_sha=""
task_verify_script_sha=""
task_tree_script_sha=""
task_presets_script_sha=""

task_user_patch_sha="sha256:$(sha256sum "$task_adapter_dir/verification-home-controls/locked-user.patch.yml" | cut -d ' ' -f 1)"
task_web_manifest_sha="sha256:$(sha256sum "$DSH_WEB_PROFILE_MANIFEST_HOST" | cut -d ' ' -f 1)"
task_global_agents_sha="sha256:$(sha256sum "$task_adapter_dir/verification-home-controls/locked-global.AGENTS.md" | cut -d ' ' -f 1)"
task_bootstrap_env_sha="sha256:$(sha256sum "$task_adapter_dir/verification-home-controls/locked-bootstrap.env" | cut -d ' ' -f 1)"
task_module_deny_sha="sha256:$(sha256sum "$task_adapter_dir/verification-home-controls/module-deny/POLICY.md" | cut -d ' ' -f 1)"
task_prepare_script_sha="sha256:$(sha256sum "$task_adapter_dir/prepare-verification-home.mjs" | cut -d ' ' -f 1)"
task_verify_script_sha="sha256:$(sha256sum "$task_adapter_dir/verify-load.mjs" | cut -d ' ' -f 1)"
task_tree_script_sha="sha256:$(sha256sum "$task_adapter_dir/tree-digest.mjs" | cut -d ' ' -f 1)"
task_presets_script_sha="sha256:$(sha256sum "$task_adapter_dir/verification-presets.mts" | cut -d ' ' -f 1)"

"$task_node" "$task_adapter_dir/preflight-access.mts" \
  "$DSH_WORKSPACE_HOST" "$DSH_PRESETS_HOST" "$DSH_MANAGED_HOST"

if ! task_image_id="$(docker image inspect "$task_image_tag" --format '{{.Id}}')"; then
  printf 'Locked image is missing; run hep image build --source %s first.\n' "$task_source_id" >&2
  exit 1
fi
if [[ ! "$task_image_id" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Locked image returned an invalid Image ID: %s.\n' "$task_image_id" >&2
  exit 1
fi
task_image_platform="$(docker image inspect "$task_image_id" --format '{{.Os}}/{{.Architecture}}')"
task_image_labels="$(docker image inspect "$task_image_id" --format '{{json .Config.Labels}}')"
task_image_label="$("$task_node" -p 'JSON.parse(process.argv[1])?.[process.argv[2]] ?? ""' \
  "$task_image_labels" "$task_image_label_key")"
if [[ "$task_image_label" != "$task_image_build_fingerprint" ]]; then
  printf 'Locked image build fingerprint mismatch; rebuild %s before verification.\n' "$task_image_tag" >&2
  exit 1
fi
if [[ "$task_image_platform" != "$task_image_platform_expected" ]]; then
  printf 'Locked image platform mismatch: expected %s, got %s.\n' "$task_image_platform_expected" "$task_image_platform" >&2
  exit 1
fi
task_image_ref="$task_image_id"
export DSH_IMAGE_TAG="$task_image_ref"
"$task_node" "$DSH_WEB_ADAPTER_HOST/build.mjs"
"${task_compose_prefix[@]}" docker compose -f "$task_adapter_dir/verification.compose.yaml" config --quiet

# 先在无卷、无网络的容器中核对只读挂载的脚本身份，
# 因此这里核对的是"容器实际读到的字节"与"宿主审查过的字节"一致，而不是镜像是否过期。
task_mounted_script_hashes="$(docker run --pull never --rm --platform "$task_image_platform_expected" --network none --read-only --user 1000:1000 \
  --mount "type=bind,src=$task_adapter_dir,dst=/opt/dsh-adapter,readonly" \
  --entrypoint sha256sum "$task_image_ref" \
  /opt/dsh-adapter/prepare-verification-home.mjs \
  /opt/dsh-adapter/verify-load.mjs \
  /opt/dsh-adapter/tree-digest.mjs \
  /opt/dsh-adapter/verification-presets.mts)"
for task_script_record in \
  "${task_prepare_script_sha#sha256:} /opt/dsh-adapter/prepare-verification-home.mjs" \
  "${task_verify_script_sha#sha256:} /opt/dsh-adapter/verify-load.mjs" \
  "${task_tree_script_sha#sha256:} /opt/dsh-adapter/tree-digest.mjs" \
  "${task_presets_script_sha#sha256:} /opt/dsh-adapter/verification-presets.mts"; do
  if ! awk -v wanted="$task_script_record" '{ if (($1 " " $2) == wanted) found=1 } END { exit !found }' \
    <<<"$task_mounted_script_hashes"; then
    printf 'Mounted adapter scripts differ from the reviewed files in this directory.\n' >&2
    exit 1
  fi
done

# `run --no-deps` 会跳过 Compose depends_on；先显式准备首次
# 空数据卷的精确子文件与模块目录挂载目标，并核对 home-init 的非零退出。
"${task_compose_prefix[@]}" docker compose -f "$task_adapter_dir/verification.compose.yaml" run --pull never --rm --no-deps home-init

"${task_compose_prefix[@]}" docker compose -f "$task_adapter_dir/verification.compose.yaml" run --pull never --rm --no-deps \
  "${task_run_env_args[@]}" \
  -e "DSH_EXPECT_WORKSPACE_TREE_SHA=$task_workspace_sha" \
  -e "DSH_EXPECT_PRESETS_TREE_SHA=$task_presets_sha" \
  -e "DSH_EXPECT_MANAGED_TREE_SHA=$task_managed_sha" \
  -e "DSH_EXPECT_USER_PATCH_SHA=$task_user_patch_sha" \
  -e "DSH_EXPECT_WEB_MANIFEST_SHA=$task_web_manifest_sha" \
  -e "DSH_EXPECT_GLOBAL_AGENTS_SHA=$task_global_agents_sha" \
  -e "DSH_EXPECT_BOOTSTRAP_ENV_SHA=$task_bootstrap_env_sha" \
  -e "DSH_EXPECT_MODULE_DENY_SHA=$task_module_deny_sha" \
  -e "DSH_EXPECT_PREPARE_SCRIPT_SHA=$task_prepare_script_sha" \
  -e "DSH_EXPECT_VERIFY_SCRIPT_SHA=$task_verify_script_sha" \
  -e "DSH_EXPECT_TREE_SCRIPT_SHA=$task_tree_script_sha" \
  -e "DSH_EXPECT_PRESETS_SCRIPT_SHA=$task_presets_script_sha" \
  -e "DSH_EXPECT_SOURCE_JSON=$task_source_json" \
  --entrypoint node dsh /opt/dsh-adapter/verify-load.mjs

#!/usr/bin/env bash
set -euo pipefail
patch_root=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
usage() {
  cat <<'EOF'
ARM64 平台 Git 离线补丁（不需要联网或源码工作区）
  bash apply.sh --archive /任意路径/platform.zip --output /任意路径/安装介质
  bash apply.sh --media /任意路径/已解压的安装介质
  bash apply.sh --installation /任意路径/hep-lab/harness-engineering-platform

三种模式任选一种。原 ZIP 不修改；安装介质修补后仍通过其 install/install.sh 安装。
已安装模式只替换 runtime/git，并更新安装来源清单，不重启平台。
EOF
}
fail() { printf 'patch: %s\n' "$*" >&2; exit 1; }
mode='' target='' archive='' output=''
while (($#)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --media|--installation|--archive)
      (($# >= 2)) || fail "$1 缺少路径参数"
      [[ -z "$mode" ]] || fail '--archive、--media、--installation 只能选择一种'
      mode=${1#--}; target=$2; shift 2 ;;
    --output)
      (($# >= 2)) || fail '--output 缺少路径参数'
      output=$2; shift 2 ;;
    *) fail "未知参数：$1；使用 --help 查看用法" ;;
  esac
done
[[ -n "$mode" && -n "$target" ]] || { usage >&2; exit 2; }
[[ "$(uname -s)" == Linux ]] || fail '仅支持 Linux ARM64'
case "$(uname -m)" in aarch64|arm64) ;; *) fail "此补丁为 ARM64，当前架构 $(uname -m)；不可用于 AMD64" ;; esac
for tool in sha256sum tar flock; do command -v "$tool" >/dev/null || fail "系统缺少命令：$tool"; done
(cd "$patch_root" && sha256sum --check --quiet SHA256SUMS) || fail '补丁文件不完整或校验失败，请重新复制完整补丁目录'
if [[ "$mode" == archive ]]; then
  [[ -n "$output" ]] || fail '--archive 必须同时指定 --output（实际解压目录）'
  [[ -f "$target" ]] || fail "ZIP 不存在：$target"
  command -v unzip >/dev/null || fail '系统缺少 unzip'
  archive=$(CDPATH= cd -- "$(dirname -- "$target")" && printf '%s/%s' "$PWD" "$(basename -- "$target")")
  if [[ -e "$output" ]]; then
    [[ -d "$output" ]] || fail "输出不是目录：$output"
    [[ -z "$(ls -A -- "$output")" ]] || fail "输出目录非空：$output；若已解压，请改用 --media"
  fi
  mkdir -p -- "$output"
  printf '正在将原 ZIP 解压到实际目录：%s\n' "$output"
  unzip -q "$archive" -d "$output" || fail "解压失败，原 ZIP 未修改；请检查剩余空间：$output"
  target=$output; mode=media
elif [[ -n "$output" ]]; then
  fail '--output 仅用于 --archive'
fi
[[ -d "$target" ]] || fail "目标目录不存在：$target"
target=$(CDPATH= cd -- "$target" && pwd -P)
case "$mode" in
  media) node="$target/install/offline/node/bin/node" ;;
  installation) node="$target/runtime/node/bin/node" ;;
esac
[[ -x "$node" ]] || fail "缺少平台自带 Node：$node；请指定平台安装介质根目录或程序根目录"
exec 9>"$(dirname -- "$target")/.$(basename -- "$target").git-patch.lock"
flock -n 9 || fail "此目标已有补丁正在运行：$target"
"$node" "$patch_root/apply.mjs" "$mode" "$target" "$patch_root"

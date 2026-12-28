#!/bin/sh
set -eu
umask 077

destination=''
reuse=0
start=0
control_url=${HEP_LAB_CONTROL_REPOSITORY:-https://github.com/wr5912/hep-lab.git}
control_ref=${HEP_LAB_CONTROL_REF:-}
requested_ref=

usage() {
  cat <<'HELP'
用法：
  packages/tooling/hep-deploy/platform-support/hep-lab-bootstrap.sh --destination <目录> [--ref <分支或标签>] [--reuse] [--start]

下载控制仓，由 tools/hep-lab workspace init 按工作区锁准备已登记子仓。
--ref 优先选择控制仓版本，复用工作树时只核对，不切换分支。
HEP_LAB_CONTROL_REPOSITORY 与 HEP_LAB_CONTROL_REF 可指定镜像和控制仓分支或标签。
HELP
}
fail() { printf 'hep-lab-bootstrap: %s\n' "$*" >&2; exit 2; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --destination)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "--destination 缺少值"
      destination=$2
      shift 2 ;;
    --ref)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "--ref 缺少值"
      requested_ref=$2; control_ref=$2; shift 2 ;;
    --reuse) reuse=1; shift ;;
    --start) start=1; shift ;;
    --help|-h) usage; exit 0 ;;
    --version) printf 'hep-lab-bootstrap 0.2.0\n'; exit 0 ;;
    *) fail "未知参数：$1" ;;
  esac
done

[ -n "$destination" ] || fail "需要 --destination <目录>"
case "$destination" in /*) ;; *) destination="$PWD/$destination" ;; esac
command -v git >/dev/null 2>&1 || fail "缺少 Git"
export GIT_TERMINAL_PROMPT=0
if [ -e "$destination/.git" ]; then
  [ "$reuse" -eq 1 ] || fail "目标已有 Git 工作树；使用 --reuse 保留现有工作区"
else
  if [ -n "$control_ref" ]; then
    git clone --branch "$control_ref" -- "$control_url" "$destination"
  else
    git clone -- "$control_url" "$destination"
  fi
fi

cd -- "$destination"
destination=$(pwd -P)
if [ -n "$requested_ref" ]; then
  branch=$(git symbolic-ref -q --short HEAD || true)
  if [ "$branch" != "$requested_ref" ]; then
    [ -z "$branch" ] && [ "$(git rev-parse --verify "refs/tags/$requested_ref^{commit}" 2>/dev/null || true)" = "$(git rev-parse HEAD)" ] ||
      fail "控制仓当前版本与 --ref 不符，保留原工作树"
  fi
fi
[ "$(git rev-parse --show-toplevel)" = "$destination" ] || fail "目标不是控制仓工作树根目录"
{ [ -r .hep/workspace.lock.yaml ] || [ -r .hep-lab/workspace.lock.yaml ]; } && [ -x tools/hep-lab ] || fail "目标控制仓缺少工作区锁或统一入口"

# 控制工作区独立装载；调用端所在工作区的根和 DSH 身份不参与新部署。
unset HARNESS_PROGRAM_ROOT HARNESS_ASSET_ROOT HARNESS_MANAGER_DSH_HOME HARNESS_BUSINESS_AGENTS_ROOT HARNESS_MANAGER_WORKSPACE_ROOT
export HEP_LAB_ROOT="$destination"
./tools/hep-lab workspace init
if [ "$start" -eq 1 ]; then
  ./tools/hep-lab platform platform prepare
  exec ./tools/hep-lab platform platform start
fi

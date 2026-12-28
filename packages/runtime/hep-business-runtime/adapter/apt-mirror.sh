#!/bin/sh
# 把基础镜像的 Debian APT 主源切换到指定镜像，并在切换后强制签名核验。
# 只传镜像源时执行预检，附带软件包时通过构建缓存安装。
set -eu

tuna_main=http://mirrors.tuna.tsinghua.edu.cn/debian
aliyun_main=http://mirrors.aliyun.com/debian
official_main=http://deb.debian.org/debian
aliyun_security=http://mirrors.aliyun.com/debian-security
official_security=http://deb.debian.org/debian-security

task_main_mirror="${1:?APT mirror is required}"
shift
task_security_mirror="$official_security"

case "$task_main_mirror" in
  "$aliyun_main") task_security_mirror="$aliyun_security" ;;
  "$tuna_main"|"$official_main") task_security_mirror="$official_security" ;;
  *)
    printf 'Unsupported apt mirror: %s\n' "$task_main_mirror" >&2
    exit 2
    ;;
esac

task_sources=/etc/apt/sources.list.d/debian.sources

if [ ! -f "$task_sources" ]; then
  printf 'APT source file does not exist: %s\n' "$task_sources" >&2
  exit 1
fi
if [ "$(grep -c '^Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg$' "$task_sources" || true)" -ne 2 ]; then
  printf 'APT sources must retain both Debian archive keyring Signed-By entries: %s\n' "$task_sources" >&2
  exit 1
fi

if [ "$(grep -c '^URIs:' "$task_sources" || true)" -ne 2 ]; then
  printf 'APT sources must contain exactly two URI entries: %s\n' "$task_sources" >&2
  exit 1
fi
if grep -Fqx "URIs: $task_main_mirror" "$task_sources" \
  && grep -Fqx "URIs: $task_security_mirror" "$task_sources"; then
  # 同一构建的多个阶段可以重复调用，已选择的源仍须重新核验索引签名。
  :
elif grep -Fqx "URIs: $official_main" "$task_sources" \
  && grep -Fqx "URIs: $official_security" "$task_sources"; then
  sed -i "s#^URIs: $official_main\$#URIs: $task_main_mirror#" "$task_sources"
  sed -i "s#^URIs: $official_security\$#URIs: $task_security_mirror#" "$task_sources"
else
  printf 'APT source URIs match neither Debian originals nor selected mirrors (%s, %s): %s\n' \
    "$task_main_mirror" "$task_security_mirror" "$task_sources" >&2
  exit 1
fi

grep -Fqx "URIs: $task_main_mirror" "$task_sources"
grep -Fqx "URIs: $task_security_mirror" "$task_sources"
test "$(grep -c '^Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg$' "$task_sources")" -eq 2

# APT 核验 Release/InRelease 签名、Suite 与 Valid-Until；任一索引失败即中止。
apt-get -o APT::Update::Error-Mode=any \
  -o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::ForceIPv4=true update

[ "$#" -gt 0 ] || exit 0
# 与 Debian 基础镜像的 docker-clean 作用目录分开，避免清空 BuildKit 缓存。
task_cache=/var/cache/hep-apt-archives
task_plan="$(mktemp -d)"
trap 'rm -f -- "$task_plan/packages"; rmdir -- "$task_plan"' EXIT

# 让 APT 在空目录中规划下载，以便回读签名索引中每个实际选中版本的摘要。
LC_ALL=C apt-get -qq --print-uris --download-only -o "Dir::Cache::archives=$task_plan" \
  -o Acquire::ForceHash=sha256 install -y --no-install-recommends "$@" > "$task_plan/packages"
while IFS=' ' read -r task_uri task_package task_size task_hash task_extra; do
  case "$task_uri" in \'*) ;; *) continue ;; esac
  case "$task_package" in
    .*|*[!a-zA-Z0-9._+~%:-]*|'') printf 'Invalid APT archive name: %s\n' "$task_package" >&2; exit 1 ;;
    *.deb) ;;
    *) printf 'Invalid APT archive name: %s\n' "$task_package" >&2; exit 1 ;;
  esac
  if [ -n "$task_extra" ] || ! printf '%s\n' "$task_hash" | grep -Eq '^SHA256:[0-9a-f]{64}$'; then
    printf 'APT archive lacks a verified SHA-256: %s\n' "$task_package" >&2
    exit 1
  fi
  task_archive="$task_cache/$task_package"
  if [ -L "$task_archive" ] || { [ -e "$task_archive" ] &&
    ! printf '%s  %s\n' "${task_hash#SHA256:}" "$task_archive" | sha256sum -c --status; }; then
    printf 'APT cache digest mismatch, will download again: %s\n' "$task_package" >&2
    rm -f -- "$task_archive"
  fi
done < "$task_plan/packages"

apt-get -o "Dir::Cache::archives=$task_cache" -o Acquire::ForceHash=sha256 \
  -o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::ForceIPv4=true \
  install -y --no-install-recommends "$@"

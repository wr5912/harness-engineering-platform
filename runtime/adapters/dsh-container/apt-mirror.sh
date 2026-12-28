#!/bin/sh
# 把基础镜像的 Debian APT 主源切换到指定镜像，并在切换后强制签名核验。
# 调用方传入统一环境选中的源，脚本只负责修改和完整核验。
set -eu

tuna_main=http://mirrors.tuna.tsinghua.edu.cn/debian
aliyun_main=http://mirrors.aliyun.com/debian
official_main=http://deb.debian.org/debian
aliyun_security=http://mirrors.aliyun.com/debian-security
official_security=http://deb.debian.org/debian-security

task_main_mirror="${1:?APT mirror is required}"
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

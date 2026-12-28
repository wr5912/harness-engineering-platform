#!/bin/sh
# 迁移已下载的软件包。APT 安装入口继续按已签名索引核验摘要。
set -eu

operation="${1:?缺少操作}"
arch="${2:?缺少缓存架构}"
test -n "${3:?缺少传输编号}"
case "$arch" in
  amd64|arm64) ;;
  *) printf '不支持的 APT 缓存架构 %s\n' "$arch" >&2; exit 1 ;;
esac

cache=/var/cache/hep-apt-archives

valid_package_name() {
  case "$1" in
    .*|*[!a-zA-Z0-9._+~%:-]*|'') return 1 ;;
    *"_${arch}.deb"|*_all.deb) return 0 ;;
    *) return 1 ;;
  esac
}

export_packages() {
  mkdir -p /out/packages
  for source in "$cache"/*.deb; do
    if [ -f "$source" ] && [ ! -L "$source" ] && [ -s "$source" ] &&
      valid_package_name "${source##*/}"; then
      cp -- "$source" /out/packages/
    fi
  done
}

import_packages() {
  temporary=
  mkdir -p -- "$cache/.tmp"
  restored=0
  retained=0
  trap '[ -z "$temporary" ] || rm -f -- "$temporary"' EXIT
  for source in /input/*; do
    name="${source##*/}"
    if ! valid_package_name "$name" || [ ! -f "$source" ] || [ -L "$source" ] || [ ! -s "$source" ]; then
      printf '无效的 APT 缓存软件包 %s\n' "$name" >&2
      exit 1
    fi
    destination="$cache/$name"
    if [ -L "$destination" ] || { [ -e "$destination" ] && [ ! -f "$destination" ]; }; then
      printf 'APT 缓存路径存在非普通文件 %s\n' "$name" >&2
      exit 1
    fi
    if [ -f "$destination" ]; then
      retained=$((retained + 1))
      continue
    fi
    # 复制完成后以原子链接建立最终名称，保持目标目录中已有的软件包。
    temporary="$(mktemp "$cache/.tmp/restore.XXXXXX")"
    cp -- "$source" "$temporary"
    chmod 0644 "$temporary"
    ln -T -- "$temporary" "$destination"
    rm -- "$temporary"
    temporary=
    restored=$((restored + 1))
  done
  printf 'APT 缓存已补齐 %s 个软件包，保留已有 %s 个\n' "$restored" "$retained"
}

case "$operation" in
  export) export_packages ;;
  import) import_packages ;;
  *) printf '不支持的 APT 缓存操作 %s\n' "$operation" >&2; exit 1 ;;
esac

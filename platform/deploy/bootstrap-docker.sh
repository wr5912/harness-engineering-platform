#!/bin/bash
set -euo pipefail
compose_ready() {
  local help
  help=$("$@" up --help 2>/dev/null) || return 1
  [[ "$help" =~ (^|[[:space:]])--wait([[:space:]]|$) ]] || return 1
  "$@" -p hep-compose-probe --env-file /dev/null --env-file /dev/null -f - config --format json >/dev/null 2>&1 <<'COMPOSE'
services:
  probe:
    image: hep-compose-probe:local
    pull_policy: never
    env_file:
      - path: /hep-compose-probe-missing.env
        required: false
    volumes:
      - type: bind
        source: /
        target: /hep-compose-probe
        read_only: true
        bind:
          create_host_path: false
COMPOSE
}
if [ "${1:-}" = --check-compose ]; then compose_ready docker compose; exit; fi
require_root() {
  if [ "$(id -u)" != 0 ]; then
    echo 'Docker Engine 离线引导需要 root；已有健康 Engine 时可直接准备当前用户的 Compose 插件。' >&2
    exit 2
  fi
}
resource_root=${1:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/bootstrap}
engine_ready=false
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then engine_ready=true; fi
verify_resources() {
  if [ ! -f "$resource_root/SHA256SUMS" ]; then
    echo 'Docker 离线资源缺少 SHA256SUMS；请在打包机重新准备完整宿主资源。' >&2
    exit 2
  fi
  if ! (cd "$resource_root" && sha256sum --check --status SHA256SUMS); then
    echo 'Docker 离线资源摘要不符；未写入系统，请重新传输完整资源。' >&2
    exit 2
  fi
}
if ! command -v docker >/dev/null; then
  require_root
  if ! command -v systemctl >/dev/null; then
    echo 'Docker 离线引导需要 systemd，请先为当前系统安装并启动 Docker。' >&2
    exit 2
  fi
  shopt -s nullglob
  archives=("$resource_root"/docker-*.tgz)
  if [ "${#archives[@]}" != 1 ] || [ ! -x "$resource_root/docker-compose" ]; then
    echo 'Docker 离线资源应包含一个 docker-*.tgz 和可执行的 docker-compose；请提供与目标架构一致的官方二进制。' >&2
    exit 2
  fi
  if systemctl cat docker.service >/dev/null 2>&1; then
    echo 'Docker 命令缺失但已有 Docker 服务配置，请先修复现有安装；未覆盖服务。' >&2
    exit 2
  fi
  verify_resources
  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"' EXIT
  entries=$(tar -tzf "${archives[0]}")
  while IFS= read -r entry; do
    if [[ "$entry" != docker/ && ! "$entry" =~ ^docker/[a-z0-9-]+$ ]]; then
      echo 'Docker 归档包含非预期路径；未写入系统。' >&2
      exit 2
    fi
  done <<< "$entries"
  tar -xzf "${archives[0]}" --no-same-owner --no-same-permissions -C "$temporary"
  # 写入系统前实际执行，提前发现架构或运行库不兼容。
  "$temporary/docker/docker" --version
  "$temporary/docker/dockerd" --version
  compose_ready "$resource_root/docker-compose" || { echo '随包 Compose 不支持当前运行配置或 up --wait；未写入系统。' >&2; exit 2; }
  mkdir -p /usr/local/bin
  install -m 0755 "$temporary"/docker/* /usr/local/bin/
  if command -v restorecon >/dev/null; then restorecon -RF /usr/local/bin /usr/local/lib/docker; fi
  cat > /etc/systemd/system/docker.service <<'UNIT'
[Unit]
Description=Docker Engine
After=network.target
[Service]
Type=notify
ExecStart=/usr/local/bin/dockerd
Restart=on-failure
Delegate=yes
KillMode=process
LimitNOFILE=infinity
LimitNPROC=infinity
TasksMax=infinity
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
elif [ "$engine_ready" != true ]; then
  require_root
  if ! command -v systemctl >/dev/null || ! systemctl cat docker.service >/dev/null 2>&1; then
    echo '已有 Docker 命令但 Engine 不健康，且没有可启动的 docker.service；请先修复现有安装，未覆盖文件或服务。' >&2
    exit 2
  fi
  # 只启动已有服务；不替换 unit、配置、数据根或容器。
  systemctl start docker
fi
# Engine 与 Compose 独立检查，已有 Engine 不因缺少插件被覆盖。
if ! compose_ready docker compose; then
  if [ ! -x "$resource_root/docker-compose" ]; then
    echo 'Docker Engine 已有，但 Compose 缺失或不支持当前运行配置及 up --wait；离线资源需要可执行的 docker-compose。' >&2
    exit 2
  fi
  verify_resources
  compose_ready "$resource_root/docker-compose" || { echo '随包 Compose 不支持当前运行配置或 up --wait；原插件保留。' >&2; exit 2; }
  docker_config=${DOCKER_CONFIG:-$HOME/.docker}
  plugin_dir=$docker_config/cli-plugins
  target=$plugin_dir/docker-compose
  mkdir -p "$plugin_dir"
  partial=$(mktemp "$plugin_dir/.docker-compose.XXXXXX")
  trap 'rm -f "${partial:-}"; if [ -n "${temporary:-}" ]; then rm -rf "$temporary"; fi' EXIT
  backup=''
  if [ -e "$target" ] || [ -L "$target" ]; then
    mkdir -p "$docker_config/hep-backups"
    backup=$(mktemp -d "$docker_config/hep-backups/compose.XXXXXX")
    cp -Pp "$target" "$backup/docker-compose"
  fi
  if ! install -m 0755 "$resource_root/docker-compose" "$partial" || ! mv -f "$partial" "$target"; then
    rm -f "$partial"
    echo '当前用户 Compose 插件安装失败；原插件保留。' >&2
    exit 2
  fi
  if ! compose_ready docker compose; then
    if [ -n "$backup" ]; then cp -Pp "$backup/docker-compose" "$target"; else rm -f "$target"; fi
    echo 'Compose 插件装载后能力仍不足，已恢复原插件；请核对 Docker CLI 的插件搜索配置。' >&2
    exit 2
  fi
  if [ -n "$backup" ]; then printf '原 Compose 插件已保留：%s/docker-compose\n' "$backup"; fi
fi
if [ "$engine_ready" != true ]; then
  if [ -n "${temporary:-}" ]; then systemctl enable --now docker; fi
  # systemd 的启动回执不代表 API 已就绪，等待真实 Engine 健康。
  for ((attempt=0; attempt<30; attempt++)); do
    if docker info >/dev/null 2>&1; then engine_ready=true; break; fi
    sleep 1
  done
  if [ "$engine_ready" != true ]; then
    echo 'Docker 服务启动后仍不健康；请查看 systemctl status docker 与 journalctl -u docker，现有数据和容器未清理。' >&2
    exit 2
  fi
fi
docker version --format '{{.Server.Version}} {{.Server.Arch}}'
docker compose version

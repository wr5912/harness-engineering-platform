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
bootstrap_scratch=''
allocate_bootstrap_scratch() {
  if [ -n "$bootstrap_scratch" ]; then return; fi
  local parent=${TMPDIR:-} account directory
  if [[ "$parent/" != */.tmp/work/* ]]; then
    account=$(getent passwd "$(id -u)" | cut -d : -f 6)
    if [[ "$account" != /* || "$account" = / ]] || [ ! -O "$account" ] || [ "$(realpath -e -- "$account")" != "$account" ]; then
      echo 'Docker 引导无法确认安装账户的实体主目录。' >&2; exit 2
    fi
    parent="$account/.tmp/work"
    for directory in "$account/.tmp" "$parent"; do
      if [ ! -e "$directory" ] && [ ! -L "$directory" ]; then
        mkdir -m 700 -- "$directory" 2>/dev/null || [ -d "$directory" ] || exit 2
      fi
      if [ ! -O "$directory" ] || [ "$(realpath -e -- "$directory")" != "$directory" ]; then exit 2; fi
    done
  fi
  if [ ! -d "$parent" ] || [ ! -O "$parent" ] || [ "$(realpath -e -- "$parent")" != "$parent" ]; then
    echo 'Docker 引导须使用当前账户拥有的实体 .tmp 目录。' >&2; exit 2
  fi
  bootstrap_scratch=$(mktemp -d -- "$parent/bootstrap-docker-XXXXXXXX")
  trap 'rm -rf -- "$bootstrap_scratch"' EXIT
}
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
    echo 'Docker 离线资源未附带摘要记录，继续使用当前文件。' >&2
    return
  fi
  if ! (cd "$resource_root" && sha256sum --check --status SHA256SUMS); then
    echo 'Docker 离线资源摘要与记录不同，继续使用当前文件。' >&2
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
  allocate_bootstrap_scratch
  temporary="$bootstrap_scratch/engine"
  mkdir -m 700 -- "$temporary"
  entries=$(tar -tzf "${archives[0]}")
  while IFS= read -r entry; do
    if [[ "$entry" != docker/ && ! "$entry" =~ ^docker/[a-z0-9-]+$ ]]; then
      echo 'Docker 归档包含非预期路径；未写入系统。' >&2
      exit 2
    fi
  done <<< "$entries"
  tar -xzf "${archives[0]}" --no-same-owner --no-same-permissions -C "$temporary"
  # 写入系统前实际执行，提前发现架构或运行库不兼容。
  "$temporary/docker/docker" --version || echo 'Docker 版本信息不可读取，继续执行随包程序。' >&2
  "$temporary/docker/dockerd" --version || echo 'Docker Engine 版本信息不可读取，继续执行随包程序。' >&2
  compose_ready "$resource_root/docker-compose" || echo '随包 Compose 能力探测未通过，继续执行实际命令。' >&2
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
  compose_ready "$resource_root/docker-compose" || echo '随包 Compose 能力探测未通过，继续执行实际命令。' >&2
  docker_config=${DOCKER_CONFIG:-$HOME/.docker}
  plugin_dir=$docker_config/cli-plugins
  target=$plugin_dir/docker-compose
  mkdir -p "$plugin_dir"
  allocate_bootstrap_scratch
  if [ "$(stat -c %d -- "$bootstrap_scratch")" != "$(stat -c %d -- "$plugin_dir")" ]; then
    echo 'Compose 插件目录与 .tmp 必须位于同一文件系统。' >&2; exit 2
  fi
  partial="$bootstrap_scratch/docker-compose"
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
    echo 'Compose 插件能力探测未通过，继续使用实际命令；原插件备份保留。' >&2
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
docker version --format '{{.Server.Version}} {{.Server.Arch}}' || echo 'Docker 版本信息不可读取。' >&2
docker compose version || echo 'Compose 版本信息不可读取。' >&2

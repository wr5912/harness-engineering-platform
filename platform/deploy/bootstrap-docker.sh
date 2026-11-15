#!/bin/bash
set -euo pipefail
if [ "$(id -u)" != 0 ]; then
  echo 'Docker 离线引导需要 root；已有 Docker 的目标机可直接使用平台安装器。' >&2
  exit 2
fi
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
  "$resource_root/docker-compose" version
  mkdir -p /usr/local/bin
  install -m 0755 "$temporary"/docker/* /usr/local/bin/
  install -D -m 0755 "$resource_root/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose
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
  if ! command -v systemctl >/dev/null || ! systemctl cat docker.service >/dev/null 2>&1; then
    echo '已有 Docker 命令但 Engine 不健康，且没有可启动的 docker.service；请先修复现有安装，未覆盖文件或服务。' >&2
    exit 2
  fi
  # 只启动已有服务；不替换 unit、配置、数据根或容器。
  systemctl start docker
fi
# Engine 与 Compose 独立检查，已有 Engine 不因缺少插件被覆盖。
if ! docker compose version >/dev/null 2>&1; then
  if [ ! -x "$resource_root/docker-compose" ]; then
    echo 'Docker Engine 已有，但缺少 Compose；离线资源需要可执行的 docker-compose。' >&2
    exit 2
  fi
  verify_resources
  "$resource_root/docker-compose" version
  install -D -m 0755 "$resource_root/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose
  if command -v restorecon >/dev/null; then restorecon -RF /usr/local/lib/docker; fi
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

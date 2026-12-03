#!/usr/bin/env bash
# 在尚未安装 Docker 的 Ubuntu 服务器上准备运行环境。
# 本脚本必须先于其他运维脚本执行，因此不依赖 deploy/lib.sh 的公共函数。
set -Eeuo pipefail

log() { printf '[GoodJob] %s\n' "$*"; }
die() { printf '[GoodJob][错误] %s\n' "$*" >&2; exit 1; }

[[ "${EUID:-$(id -u)}" -eq 0 ]] || die "请使用 root 执行"
command -v apt-get >/dev/null 2>&1 || die "此脚本仅支持 Ubuntu/Debian 系列"
. /etc/os-release
[[ "${ID:-}" == "ubuntu" ]] || die "此脚本仅支持 Ubuntu；当前系统：${PRETTY_NAME:-未知}"

log "安装基础依赖"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg lsb-release subversion openssl rsync iproute2 tar gzip

log "配置 Docker 官方软件源"
install -d -m 0755 /etc/apt/keyrings
if [[ ! -s /etc/apt/keyrings/docker.gpg ]]; then
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod 0644 /etc/apt/keyrings/docker.gpg
fi

architecture="$(dpkg --print-architecture)"
codename="${VERSION_CODENAME:-}"
[[ -n "$codename" ]] || die "无法识别 Ubuntu 版本代号"
cat > /etc/apt/sources.list.d/docker.list <<EOF
deb [arch=$architecture signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $codename stable
EOF

log "安装 Docker Engine 与 Compose v2"
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker
docker version
docker compose version

log "环境准备完成。下一步："
printf '  svn checkout svn://gitee.com/sendoh-huang/good-job-private /opt/goodjobcrm-src\n'
printf '  cd /opt/goodjobcrm-src && ./deploy/update-from-svn.sh\n'
printf '  # 或直接把发布包解压后执行 ./install.sh（镜像从 GHCR 拉取）\n'

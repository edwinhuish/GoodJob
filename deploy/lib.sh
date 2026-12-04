#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

log() { printf '[GoodJob] %s\n' "$*"; }
warn() { printf '[GoodJob][警告] %s\n' "$*" >&2; }
die() { printf '[GoodJob][错误] %s\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="${GOODJOB_APP_ROOT:-/opt/goodjobcrm}"

# 脚本既可能直接在部署包的 deploy 目录下执行，也可能被 install.sh
# 复制到 ops/runtime-<release>/deploy 后执行，因此向上逐级查找含 deploy/docker/docker-compose.yml 的目录。
resolve_package_root() {
  local dir="$SCRIPT_DIR"
  while [[ "$dir" != "/" ]]; do
    [[ -f "$dir/deploy/docker/docker-compose.yml" ]] && { printf '%s' "$dir"; return 0; }
    dir="$(dirname -- "$dir")"
  done
  [[ -f "$APP_ROOT/current/deploy/docker/docker-compose.yml" ]] && { printf '%s' "$APP_ROOT/current"; return 0; }
  return 1
}
PACKAGE_ROOT="${GOODJOB_PACKAGE_ROOT:-$(resolve_package_root || true)}"
[[ -n "$PACKAGE_ROOT" ]] || die "无法定位部署包根目录（缺少 deploy/docker/docker-compose.yml），可用 GOODJOB_PACKAGE_ROOT 指定"

SHARED_DIR="$APP_ROOT/shared"
ENV_FILE="$SHARED_DIR/.env"
SECRETS_DIR="$SHARED_DIR/secrets"
STATE_DIR="$SHARED_DIR/state"
BACKUP_DIR="$SHARED_DIR/backups"
COMPOSE_FILE="$PACKAGE_ROOT/deploy/docker/docker-compose.yml"

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "请使用 root 执行"
}

load_env() {
  [[ -f "$ENV_FILE" ]] || die "尚未配置：请先把仓库根目录的 .env.example 复制为 $ENV_FILE 并填写必填项（域名、管理员邮箱等），再重新执行"
  set -a
  # .env 由部署者填写或安装脚本自动生成，只允许 root 写入。
  source "$ENV_FILE"
  set +a
  export GOODJOB_SHARED_DIR="$SHARED_DIR"
}

compose() {
  docker compose --project-name goodjobcrm --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

# 旧 Communication PostgreSQL 只作为迁移窗口临时启动；install.sh 与 restore.sh 共用同一套
# 启停逻辑，避免两个脚本各写一份 trap。
LEGACY_POSTGRES_STARTED=false

start_legacy_postgres() {
  compose --profile legacy-migration up -d --wait postgres
  LEGACY_POSTGRES_STARTED=true
}

stop_legacy_postgres() {
  [[ "$LEGACY_POSTGRES_STARTED" == true ]] || return 0
  compose --profile legacy-migration stop postgres >/dev/null 2>&1 || true
  compose --profile legacy-migration rm -f postgres >/dev/null 2>&1 || true
  LEGACY_POSTGRES_STARTED=false
}

# 数据卷的宿主机挂载点。结果写入 VOLUME_MOUNTPOINT 而不是 stdout：本函数在命令替换中
# 调用会另起子 shell，die 只会退出子 shell，导致调用方拿不到空路径还继续执行。
volume_mountpoint() {
  VOLUME_MOUNTPOINT="$(docker volume inspect --format '{{.Mountpoint}}' "$1" 2>/dev/null || true)"
  [[ -n "$VOLUME_MOUNTPOINT" && -d "$VOLUME_MOUNTPOINT" ]] || die "找不到数据卷：$1"
}

archive_volume() {
  local archive="$2"
  volume_mountpoint "$1"
  tar -C "$VOLUME_MOUNTPOINT" -czf "$archive" .
  gzip -t "$archive" || die "数据卷备份损坏：$(basename -- "$archive")"
}

restore_volume() {
  local archive="$2"
  volume_mountpoint "$1"
  find "$VOLUME_MOUNTPOINT" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  tar -xzf "$archive" -C "$VOLUME_MOUNTPOINT"
}

# 只保留本次发布与上一版的 GoodJob 应用镜像，其余同仓库 tag 一律清理。
prune_release_images() {
  local current_release="$1"
  local previous_release="$2"
  local service repository image_ref image_tag
  for service in backend communication gateway; do
    repository="$(image_repository "$service")"
    while IFS= read -r image_ref; do
      [[ -n "$image_ref" ]] || continue
      image_tag="${image_ref##*:}"
      if [[ "$image_tag" != "$current_release" && "$image_tag" != "$previous_release" ]]; then
        docker image rm "$image_ref" >/dev/null 2>&1 \
          || warn "旧镜像仍被占用，暂未清理：$image_ref"
      fi
    done < <(docker image ls "$repository" --format '{{.Repository}}:{{.Tag}}')
  done
}

# 本项目要求 MySQL 关闭 binlog：读取运行中 mysql 容器的 @@log_bin，未关闭则中止安装/升级。
assert_mysql_binlog_disabled() {
  local log_bin
  log_bin="$(compose exec -T mysql sh -ec \
    'MYSQL_PWD="$(cat /run/secrets/mysql_root_password)" mysql -u root -N -B -e "SELECT @@log_bin;"' 2>/dev/null | tr -d '[:space:]')" \
    || die "无法读取 MySQL 的 binlog 状态（@@log_bin）"
  case "$log_bin" in
    0|OFF) log "MySQL binlog 已关闭（log_bin=OFF）" ;;
    *) die "MySQL binlog 仍处于开启状态（log_bin=${log_bin:-未知}）。请确认 docker-compose.yml 中 mysql 的 command 含 --disable-log-bin，然后重新执行安装/升级" ;;
  esac
}

release_id() {
  if [[ -n "${GOODJOB_RELEASE_ID:-}" ]]; then
    printf '%s\n' "$GOODJOB_RELEASE_ID"
    return
  fi
  if [[ -f "$PACKAGE_ROOT/RELEASE-ID" ]]; then
    tr -d '\r\n' < "$PACKAGE_ROOT/RELEASE-ID"
  else
    printf 'manual-%s' "$(date +%Y%m%d%H%M%S)"
  fi
}

image_repository() {
  case "$1" in
    backend) printf '%s\n' "${GOODJOB_BACKEND_IMAGE:-ghcr.io/edwinhuish/goodjob-backend}" ;;
    communication) printf '%s\n' "${GOODJOB_COMMUNICATION_IMAGE:-ghcr.io/edwinhuish/goodjob-communication}" ;;
    gateway) printf '%s\n' "${GOODJOB_GATEWAY_IMAGE:-ghcr.io/edwinhuish/goodjob-gateway}" ;;
    *) die "未知 GoodJob 镜像服务：$1" ;;
  esac
}

# 镜像统一由 CI 从 build/docker 构建并推送到 GHCR，服务器只负责拉取固定版本。
validate_image_repository() {
  local service repository
  for service in backend communication gateway; do
    repository="$(image_repository "$service")"
    [[ "$repository" != *[[:space:]]* && "$repository" != *:* && "$repository" != *@* ]] \
      || die "$service 镜像仓库地址不能包含空格、标签或 digest：$repository"
    [[ "$repository" == */* ]] \
      || die "$service 必须使用完整镜像仓库地址：$repository"
  done
}

# 幂等写入 .env 中的变量：变量已存在且非空时保持不变，否则补上给定值。
# 用法：ensure_env_value KEY VALUE
ensure_env_value() {
  local key="$1" value="$2"
  if grep -qE "^[[:space:]]*${key}=" "$ENV_FILE"; then
    local current
    current="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n 1 | cut -d= -f2-)"
    [[ -n "$current" ]] && return 0
    sed -i "s|^[[:space:]]*${key}=.*|${key}=${value}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

# 幂等写入 secret 文件：文件已存在且非空时不覆盖。
ensure_secret_file() {
  local name="$1" value="$2"
  local file="$SECRETS_DIR/$name"
  [[ -s "$file" ]] || printf '%s' "$value" > "$file"
}

wait_for_url() {
  local url="$1"
  local attempts="${2:-60}"
  local index
  for ((index=1; index<=attempts; index+=1)); do
    if curl --fail --silent --show-error --max-time 5 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

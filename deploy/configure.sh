#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib.sh"

require_root
require_command openssl

if [[ -e "$APP_ROOT" ]]; then
  die "$APP_ROOT 已存在。为避免占用其他服务目录，首次配置要求该路径不存在"
fi
if [[ -e "$ENV_FILE" || -d "$SECRETS_DIR" ]]; then
  die "$SHARED_DIR 已有配置。为避免覆盖现有生产凭据，本脚本拒绝重复配置"
fi

read -r -p "GoodJob 专属域名（不含 http/https）：" DOMAIN
DOMAIN="${DOMAIN,,}"
[[ "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] \
  || die "域名格式不正确"

read -r -p "当前是否已经启用 HTTPS？[y/N]：" HTTPS_REPLY
if [[ "$HTTPS_REPLY" =~ ^[Yy]$ ]]; then
  PUBLIC_SCHEME=https
  SESSION_COOKIE_SECURE=true
else
  PUBLIC_SCHEME=http
  SESSION_COOKIE_SECURE=false
fi

DEFAULT_INITIAL_ADMIN_EMAIL="admin@goodjob.com"
DEFAULT_INITIAL_ADMIN_NAME="GoodJob Admin"

read -r -p "首次超级管理员邮箱 [$DEFAULT_INITIAL_ADMIN_EMAIL]：" INITIAL_ADMIN_EMAIL
INITIAL_ADMIN_EMAIL="${INITIAL_ADMIN_EMAIL:-$DEFAULT_INITIAL_ADMIN_EMAIL}"
[[ "$INITIAL_ADMIN_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$ ]] \
  || die "管理员邮箱格式不正确"
read -r -p "首次超级管理员姓名 [$DEFAULT_INITIAL_ADMIN_NAME]：" INITIAL_ADMIN_NAME
INITIAL_ADMIN_NAME="${INITIAL_ADMIN_NAME:-$DEFAULT_INITIAL_ADMIN_NAME}"
INITIAL_ADMIN_NAME="${INITIAL_ADMIN_NAME// /_}"
[[ "$INITIAL_ADMIN_NAME" =~ ^[A-Za-z0-9._-]{1,80}$ ]] \
  || die "管理员姓名只能包含英文字母、数字、点、下划线和连字符；空格会转为下划线"

while true; do
  read -r -s -p "首次超级管理员密码（至少 12 位，输入不会显示）：" INITIAL_ADMIN_PASSWORD
  printf '\n'
  read -r -s -p "再次输入管理员密码：" INITIAL_ADMIN_PASSWORD_CONFIRM
  printf '\n'
  [[ ${#INITIAL_ADMIN_PASSWORD} -ge 12 ]] || { warn "密码不足 12 位"; continue; }
  [[ "$INITIAL_ADMIN_PASSWORD" == "$INITIAL_ADMIN_PASSWORD_CONFIRM" ]] \
    || { warn "两次密码不一致"; continue; }
  [[ "$INITIAL_ADMIN_PASSWORD" != *$'\n'* && "$INITIAL_ADMIN_PASSWORD" != *$'\r'* ]] \
    || { warn "密码不能包含换行"; continue; }
  break
done
unset INITIAL_ADMIN_PASSWORD_CONFIRM

read -r -p "17TRACK API Token（可留空，之后可补配）：" TRACKING_17TRACK_TOKEN
if [[ -n "$TRACKING_17TRACK_TOKEN" ]]; then
  [[ "$TRACKING_17TRACK_TOKEN" != *[[:space:]]* && "$TRACKING_17TRACK_TOKEN" != *[\"\'\\]* ]] \
    || die "17TRACK Token 不能包含空格、引号或反斜杠"
fi


install -d -m 0700 "$SECRETS_DIR" "$STATE_DIR" "$BACKUP_DIR"
printf '%s' "$INITIAL_ADMIN_PASSWORD" > "$SECRETS_DIR/initial_admin_password"
unset INITIAL_ADMIN_PASSWORD
{
  printf '序号\t管理员名称\t登录邮箱\t团队编号\t初始密码\n'
  for sequence in $(seq 1 50); do
    number="$(printf '%02d' "$sequence")"
    team_number="$(printf '%03d' "$sequence")"
    password="$(openssl rand -hex 24)"
    printf '%s\tGoodJob Admin %s\tbeta-admin-%s@goodjob-crm.com\tbeta-%s\t%s\n' \
      "$sequence" "$number" "$number" "$team_number" "$password"
  done
} > "$SECRETS_DIR/admin_credentials.tsv"
openssl rand -hex 32 > "$SECRETS_DIR/mysql_password"
openssl rand -hex 32 > "$SECRETS_DIR/mysql_root_password"
openssl rand -hex 32 > "$SECRETS_DIR/postgres_password"
openssl rand -base64 32 | tr -d '\n' > "$SECRETS_DIR/communication_session_key"

generate_hex() { openssl rand -hex 32; }
cat > "$SECRETS_DIR/crm_runtime_env" <<EOF
JWT_SECRET=$(generate_hex)
PLATFORM_MFA_ENCRYPTION_KEY=$(generate_hex)
PROVIDER_CREDENTIAL_KEY=$(generate_hex)
EMAIL_TRACKING_SECRET=$(generate_hex)
AGENT_JOB_ENCRYPTION_KEY=$(generate_hex)
TRADE_OBSERVATION_CURSOR_SECRET=$(generate_hex)
MARKET_OPPORTUNITY_CURSOR_SECRET=$(generate_hex)
PROSPECT_RUN_IDEMPOTENCY_SECRET=$(generate_hex)
PROSPECT_RUN_CURSOR_SECRET=$(generate_hex)
ORGANIZATION_IDENTITY_MASTER_SECRET=$(generate_hex)
PROSPECT_SOURCE_RAW_ENVELOPE_SECRET=$(generate_hex)
PROSPECT_COVERAGE_MASTER_SECRET=$(generate_hex)
MYSQL_DATA_IMPORT_TOKEN=$(generate_hex)
TRACKING_PROVIDER=17track
TRACKING_17TRACK_TOKEN=$TRACKING_17TRACK_TOKEN
EOF
# Official Node images run as uid/gid 1000. Keep secrets root-owned while
# granting the application containers group-read access to bind-mounted files.
chown 0:1000 "$SECRETS_DIR"/*
chmod 0640 "$SECRETS_DIR"/*

cat > "$ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=goodjobcrm
GOODJOB_SHARED_DIR=$SHARED_DIR
DOMAIN=$DOMAIN
PUBLIC_SCHEME=$PUBLIC_SCHEME
PUBLIC_ORIGIN=$PUBLIC_SCHEME://$DOMAIN
SESSION_COOKIE_SECURE=$SESSION_COOKIE_SECURE
GOODJOB_HTTP_PORT=4188
GOODJOB_BACKEND_IMAGE=ghcr.io/edwinhuish/goodjob-backend
GOODJOB_GATEWAY_IMAGE=ghcr.io/edwinhuish/goodjob-gateway
GOODJOB_COMMUNICATION_IMAGE=ghcr.io/edwinhuish/goodjob-communication
INITIAL_ADMIN_EMAIL=$INITIAL_ADMIN_EMAIL
INITIAL_ADMIN_NAME=$INITIAL_ADMIN_NAME
MYSQL_DATABASE=goodjob_crm_prod
MYSQL_USER=goodjob_crm_app
ENABLE_API_DOCS=true
GOODJOB_BACKUP_RETENTION_COUNT=10
MYSQL_MEMORY_LIMIT=768m
MYSQL_CPU_LIMIT=1.0
BACKEND_MEMORY_LIMIT=640m
BACKEND_CPU_LIMIT=1.5
COMMUNICATION_MEMORY_LIMIT=384m
COMMUNICATION_CPU_LIMIT=1.0

# 后端运行参数（与 docker/docker-compose.yml 的默认值保持一致）
NODE_ENV=production
CRM_STORE=mysql
APP_DATABASE_PROFILE=production
CRM_SEED_DEVELOPMENT_DATA=false
DB_HOST=mysql
DB_PORT=3306
BACKEND_HOST=0.0.0.0
BACKEND_PORT=4188
CONTAINER_NETWORK_BIND=true
TRUST_PROXY_HOPS=1
LIBREOFFICE_BIN=/usr/bin/soffice
WHATSAPP_PLUGIN_INTERNAL_URL=http://communication:3100
WHATSAPP_PLUGIN_PORT=3100
AGENT_KNOWLEDGE_DIR=/app/packages/backend/resources/agent-knowledge
AGENT_SKILLS_DIR=/app/packages/backend/resources/agent-skills
GOODJOB_UPLOADS_DIR=/app/uploads
MYSQL_LOCAL_BACKUP_ENABLED=false

# 开发信回流与收信
INBOUND_MAIL_ENABLED=true
INBOUND_MAIL_POLL_MS=120000
INBOUND_MAIL_LOOKBACK_DAYS=7
INBOUND_MAIL_MAX_MESSAGES_PER_POLL=100
INBOUND_MAIL_MAX_SOURCE_BYTES=2097152

# 开发信外发信誉保护
OUTBOUND_EMAIL_DAILY_LIMIT=50
OUTBOUND_EMAIL_DOMAIN_WINDOW_MINUTES=10
OUTBOUND_EMAIL_DOMAIN_WINDOW_LIMIT=5
OUTBOUND_EMAIL_BOUNCE_WINDOW_DAYS=7
OUTBOUND_EMAIL_BOUNCE_MIN_SAMPLE=20
OUTBOUND_EMAIL_MAX_BOUNCE_PERCENT=10
OUTBOUND_EMAIL_APPEND_OPTOUT=true
OUTBOUND_EMAIL_REQUIRE_DNS_AUTH=false
EMAIL_DKIM_SELECTORS=

# Communication（WhatsApp）运行参数
COMMUNICATION_HOST=0.0.0.0
DATABASE_CLIENT=mysql
LEGACY_POSTGRES_HOST=postgres
LEGACY_POSTGRES_PORT=5432
MEDIA_STORAGE_PATH=/data/media
SEED_DEMO=false
ALLOW_DEMO_PROVIDER=false
WHATSAPP_OFFICIAL_ONLY=true
AUTO_MIGRATE=false
ALLOW_PRIVATE_AI_ENDPOINTS=false
EOF
chmod 0600 "$ENV_FILE"

log "配置已写入 $SHARED_DIR"
log "超级管理员密码和 50 个管理员凭据只保存在 $SECRETS_DIR，安装包和镜像不含明文密码"
log "50 个管理员凭据文件：$SECRETS_DIR/admin_credentials.tsv"
log "下一步执行：./preflight.sh"

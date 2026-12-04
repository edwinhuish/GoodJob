#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib.sh"

require_root
require_command openssl

# 幂等：只补齐缺失的密钥，已有值保持不变，可安全重复执行（安装、升级都会调用）。
install -d -m 0700 "$SECRETS_DIR" "$STATE_DIR" "$BACKUP_DIR"

generate_hex() { openssl rand -hex 32; }

# 应用加密密钥直接写入 .env，经 docker-compose 的 ${VAR} 注入后端。
# 这些密钥一旦变更会导致既有密文无法解密，务必只在为空时生成。
for key in \
  JWT_SECRET \
  PLATFORM_MFA_ENCRYPTION_KEY \
  PROVIDER_CREDENTIAL_KEY \
  EMAIL_TRACKING_SECRET \
  AGENT_JOB_ENCRYPTION_KEY \
  TRADE_OBSERVATION_CURSOR_SECRET \
  MARKET_OPPORTUNITY_CURSOR_SECRET \
  PROSPECT_RUN_IDEMPOTENCY_SECRET \
  PROSPECT_RUN_CURSOR_SECRET \
  ORGANIZATION_IDENTITY_MASTER_SECRET \
  PROSPECT_SOURCE_RAW_ENVELOPE_SECRET \
  PROSPECT_COVERAGE_MASTER_SECRET \
  MYSQL_DATA_IMPORT_TOKEN; do
  ensure_env_value "$key" "$(generate_hex)"
done

# 数据库与通信服务密码仍以 file secret 方式挂载，不进入 .env。
ensure_secret_file mysql_password "$(generate_hex)"
ensure_secret_file mysql_root_password "$(generate_hex)"
ensure_secret_file postgres_password "$(generate_hex)"
ensure_secret_file communication_session_key "$(openssl rand -base64 32 | tr -d '\n')"

# 首次超级管理员初始密码：允许部署者在 .env 中指定 INITIAL_ADMIN_PASSWORD，
# 否则随机生成。目录名与 compose 期望一致。
if [[ -s "$SECRETS_DIR/initial_admin_password" ]]; then
  :
elif [[ -n "${INITIAL_ADMIN_PASSWORD:-}" ]]; then
  printf '%s' "$INITIAL_ADMIN_PASSWORD" > "$SECRETS_DIR/initial_admin_password"
else
  openssl rand -hex 24 > "$SECRETS_DIR/initial_admin_password"
fi

# 50 个预置管理员账号凭据只在首次生成，避免覆盖已经下发到客户的密码。
if [[ ! -s "$SECRETS_DIR/admin_credentials.tsv" ]]; then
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
fi

# Official Node images run as uid/gid 1000. Keep secrets root-owned while
# granting the application containers group-read access to bind-mounted files.
chown 0:1000 "$SECRETS_DIR"/*
chmod 0640 "$SECRETS_DIR"/*

log "密钥文件已就绪：$SECRETS_DIR"
log "50 个管理员凭据文件：$SECRETS_DIR/admin_credentials.tsv"

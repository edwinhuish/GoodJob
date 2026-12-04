#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib.sh"

SOURCE_ROOT="${GOODJOB_SOURCE_ROOT:-/opt/goodjobcrm-src}"
SVN_URL="${GOODJOB_SVN_URL:-svn://gitee.com/sendoh-huang/good-job-private}"

require_root
require_command svn
require_command docker

if [[ ! -e "$SOURCE_ROOT" ]]; then
  log "首次拉取私人仓库：$SVN_URL"
  install -d -m 0750 "$(dirname "$SOURCE_ROOT")"
  svn checkout "$SVN_URL" "$SOURCE_ROOT"
elif [[ ! -d "$SOURCE_ROOT/.svn" ]]; then
  die "$SOURCE_ROOT 已存在但不是 SVN 工作副本；为避免覆盖文件，已停止"
else
  dirty=""
  while IFS= read -r status_line; do
    [[ -n "$status_line" ]] || continue
    status_code="${status_line:0:1}"
    status_path="${status_line:8}"
    if [[ "$status_code" == "?" ]]; then
      case "$status_path" in
        node_modules|node_modules/*|\
        packages/*/node_modules|packages/*/node_modules/*|\
        packages/backend/dist|packages/backend/dist/*|packages/backend/uploads|packages/backend/uploads/*|\
        packages/frontend/dist|packages/frontend/dist/*|packages/frontend/tsconfig.tsbuildinfo|\
        packages/integration-sdk/dist|packages/integration-sdk/dist/*|\
        packages/integration-worker/dist|packages/integration-worker/dist/*|\
        packages/whatsapp-plugin/dist|packages/whatsapp-plugin/dist/*|\
        packages/whatsapp-plugin/dist-server|packages/whatsapp-plugin/dist-server/*|\
        packages/whatsapp-plugin/.data|packages/whatsapp-plugin/.data/*|\
        dist-packages|dist-packages/*)
          continue
          ;;
      esac
    fi
    dirty+="$status_line\n"
  done < <(cd "$SOURCE_ROOT" && svn status)
  [[ -z "$dirty" ]] || die "源码工作副本有未提交修改，请先处理：\n$dirty"
  log "拉取私人仓库最新提交"
  svn update "$SOURCE_ROOT"
fi

DEPLOY_DIR="$SOURCE_ROOT/deploy"
[[ -f "$DEPLOY_DIR/update-from-svn.sh" ]] || die "仓库缺少更新脚本，无法继续"

if [[ ! -f "$ENV_FILE" ]]; then
  log "首次部署，自动从 .env.example 生成 $ENV_FILE"
  install -d -m 0700 "$SHARED_DIR"
  install -m 0600 "$SOURCE_ROOT/.env.example" "$ENV_FILE"
  log "请填写 $ENV_FILE 中的 DOMAIN、管理员邮箱等必填项后重新执行"
  exit 0
fi
load_env

repository="$(image_repository backend)"
version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SOURCE_ROOT/packages/frontend/package.json" | head -n 1)"
[[ -n "$version" ]] || die "无法从 packages/frontend/package.json 读取版本号"
release="$version"

log "拉取发布镜像：$repository:$release"
docker pull "$repository:$release" >/dev/null \
  || die "GHCR 上没有 $repository:$release；请确认该版本已发布，或在服务器上登录 GHCR"
log "执行数据库备份、迁移和健康检查"
(cd "$SOURCE_ROOT" && GOODJOB_RELEASE_ID="$release" "$DEPLOY_DIR/install.sh")
log "更新完成。当前访问地址见 $ENV_FILE 的 PUBLIC_ORIGIN"

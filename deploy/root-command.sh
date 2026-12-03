#!/usr/bin/env bash
set -Eeuo pipefail

# 该脚本会被 install.sh 复制成部署包根目录下的 manage.sh / backup.sh 等入口，
# 只负责把命令转发到 deploy/<同名脚本>；包根目录统一由 lib.sh 解析。
COMMAND="$(basename -- "$0")"
SELF_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# 装到包根目录时是 <root>/deploy/lib.sh；在仓库里直接执行时是 <deploy>/lib.sh。
LIB_FILE="$SELF_DIR/deploy/lib.sh"
[[ -f "$LIB_FILE" ]] || LIB_FILE="$SELF_DIR/lib.sh"
[[ -f "$LIB_FILE" ]] || { printf '部署包缺少 deploy/lib.sh\n' >&2; exit 1; }
source "$LIB_FILE"

if [[ "$COMMAND" == "root-command.sh" ]]; then
  die "root-command.sh 只是入口转发器，请通过 install.sh 安装后再执行"
fi

TARGET="$PACKAGE_ROOT/deploy/$COMMAND"
[[ -x "$TARGET" ]] || die "部署命令不存在：$TARGET"
exec "$TARGET" "$@"

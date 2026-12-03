#!/usr/bin/env bash
# 开发环境安装辅助脚本：macOS / Linux 通用。
#
# 这个脚本是可选的环境配置工具，不属于项目开发流程的一部分：
# scripts/ 下的 .mjs 脚本默认 Node.js 与 npm/pnpm 已经就绪，不会自行安装环境。
#
# 用法：
#   bash setup-node-env.sh              # 安装 Node.js LTS + pnpm
#   bash setup-node-env.sh --check      # 只检查现有环境，不做任何安装
#   bash setup-node-env.sh --node 22    # 指定大版本（默认取 package.json engines）
#   bash setup-node-env.sh --no-pnpm    # 只装 Node.js
#
# 安装方式按平台自动选择：macOS 用 Homebrew，Debian/Ubuntu 用 NodeSource，
# 其余 Linux 用 nvm 用户级安装（不需要 root）。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

NODE_MAJOR=""
INSTALL_PNPM=1
CHECK_ONLY=0

# 从 package.json 的 engines.node 读取最低大版本，避免与项目要求脱节。
default_node_major() {
  node -e '
    try {
      const engines = require(process.argv[1]).engines || {};
      const major = parseInt(String(engines.node || "").replace(/[^0-9.]/g, ""), 10);
      console.log(Number.isFinite(major) ? major : 22);
    } catch {
      console.log(22);
    }
  ' "$ROOT_DIR/package.json" 2>/dev/null || echo 22
}

while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --no-pnpm) INSTALL_PNPM=0 ;;
    --node)
      shift
      [ $# -gt 0 ] || { echo "错误：--node 需要一个版本号" >&2; exit 1; }
      NODE_MAJOR="$1"
      ;;
    --node=*) NODE_MAJOR="${1#*=}" ;;
    -h|--help)
      sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "错误：未知参数 $1（用 --help 查看用法）" >&2
      exit 1
      ;;
  esac
  shift
done

[ -n "$NODE_MAJOR" ] || NODE_MAJOR="$(default_node_major)"
OS="$(uname -s)"

log() { printf '\033[36m[setup]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[setup]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m[setup]\033[0m %s\n' "$*" >&2; exit 1; }

have() { command -v "$1" >/dev/null 2>&1; }

report_environment() {
  if have node; then
    log "Node.js 已安装：$(node -v)"
  else
    warn "Node.js 未安装"
    return 1
  fi
  if have pnpm; then
    log "pnpm 已安装：$(pnpm -v)"
  else
    warn "pnpm 未安装"
    return 1
  fi
  return 0
}

install_pnpm() {
  [ "$INSTALL_PNPM" -eq 1 ] || return 0
  if have pnpm; then
    log "pnpm 已存在，跳过安装"
    return 0
  fi
  log "安装 pnpm（通过 corepack，随 Node.js 一起提供）"
  if have corepack; then
    corepack enable
    corepack prepare pnpm@latest --activate
  else
    # 老版本 Node.js 没有 corepack，退回 npm 全局安装。
    npm install -g pnpm
  fi
}

install_with_brew() {
  have brew || fail "未找到 Homebrew，请先安装：https://brew.sh"
  log "使用 Homebrew 安装 node@${NODE_MAJOR}"
  brew install "node@${NODE_MAJOR}" || brew install node
  # node@22 是 keg-only，需要显式链接到 PATH。
  if brew --prefix "node@${NODE_MAJOR}" >/dev/null 2>&1; then
    brew link --overwrite --force "node@${NODE_MAJOR}" >/dev/null 2>&1 || true
  fi
}

install_with_nodesource() {
  have curl || fail "未找到 curl，无法使用 NodeSource 安装源"
  log "使用 NodeSource 安装 Node.js ${NODE_MAJOR}.x（需要 sudo）"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
}

install_with_nvm() {
  have curl || fail "未找到 curl，无法下载 nvm"
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ ! -s "$nvm_dir/nvm.sh" ]; then
    log "安装 nvm 到 $nvm_dir"
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
  fi
  # shellcheck disable=SC1091
  . "$nvm_dir/nvm.sh"
  log "使用 nvm 安装 Node.js ${NODE_MAJOR}"
  nvm install "$NODE_MAJOR"
  nvm use "$NODE_MAJOR"
  warn "nvm 只对当前 shell 生效；如需长期生效，请把 nvm.sh 加载语句写入 shell 配置"
}

if [ "$CHECK_ONLY" -eq 1 ]; then
  if report_environment; then
    log "环境已就绪"
    exit 0
  fi
  fail "环境不完整，去掉 --check 重新运行以安装"
fi

if have node && [ "$(node -v | sed 's/^v//' | cut -d. -f1)" -ge "$NODE_MAJOR" ]; then
  log "已有 Node.js $(node -v)，满足 >= ${NODE_MAJOR}，跳过 Node.js 安装"
else
  case "$OS" in
    Darwin) install_with_brew ;;
    Linux)
      if have apt-get; then
        install_with_nodesource
      else
        install_with_nvm
      fi
      ;;
    *)
      fail "不支持的平台：$OS（Windows 请使用 setup-node-env.ps1）"
      ;;
  esac
fi

install_pnpm

log "完成。新开一个终端后运行：pnpm install"
report_environment || warn "环境仍有缺失，请检查 PATH"

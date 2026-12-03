#!/usr/bin/env bash
# GoodJob CRM macOS 打包脚本（单文件，自带独立运行时）。
#
# 用法：bash build/mac/build.sh [版本号]
#   版本号省略时取 packages/frontend/public/product-config.json 的 version。
#
# 运行时：脚本自行下载 Node.js 官方发行包（内含 npm/npx）与 pnpm 独立二进制到
# .runtime-cache/，全程不调用系统已安装的 node / npm / pnpm。
# 打包逻辑在 build/mac/build.mjs，通用能力在 build/。
# 产物：dist-packages/goodjob-crm-v<version>-mac.tar.gz
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${PROJECT_ROOT}"

NODE_VERSION="${GOODJOB_NODE_VERSION:-v22.23.2}"
PNPM_VERSION="${GOODJOB_PNPM_VERSION:-10.34.9}"
CACHE_ROOT="${GOODJOB_RUNTIME_CACHE:-${PROJECT_ROOT}/.runtime-cache}"

log() { printf '\033[32m[BUILD]\033[0m %s\n' "$*"; }
fail() {
  printf '\033[31m[ERROR]\033[0m %s\n' "$*" >&2
  exit 1
}

if [[ "$(uname -s)" != "Darwin" ]]; then
  fail "本脚本只能在 macOS 上运行（当前系统：$(uname -s)）"
fi

case "$(uname -m)" in
  arm64) NODE_ARCH="arm64" ;;
  x86_64) NODE_ARCH="x64" ;;
  *) fail "不支持的目标架构：$(uname -m)" ;;
esac

download() {
  local url="$1" target="$2"
  mkdir -p "$(dirname "${target}")"
  log "  下载 $(basename "${target}")"
  curl -fL --retry 3 --retry-delay 3 -o "${target}" "${url}" || fail "下载失败：${url}"
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  fi
}

# --- 1. 准备独立 Node.js（官方发行包，内含 npm/npx） ---
NODE_DIR="${CACHE_ROOT}/node-${NODE_VERSION}-darwin-${NODE_ARCH}"
NODE_BIN="${NODE_DIR}/bin/node"
if [[ ! -x "${NODE_BIN}" ]]; then
  NODE_TARBALL="node-${NODE_VERSION}-darwin-${NODE_ARCH}.tar.gz"
  NODE_BASE="https://nodejs.org/dist/${NODE_VERSION}"
  NODE_ARCHIVE_PATH="${CACHE_ROOT}/${NODE_TARBALL}"
  SHASUMS_PATH="${CACHE_ROOT}/SHASUMS256-${NODE_VERSION}.txt"

  log "部署独立 Node.js ${NODE_VERSION} (darwin-${NODE_ARCH})"
  [[ -f "${SHASUMS_PATH}" ]] || download "${NODE_BASE}/SHASUMS256.txt" "${SHASUMS_PATH}"

  if [[ ! -f "${NODE_ARCHIVE_PATH}" ]]; then
    download "${NODE_BASE}/${NODE_TARBALL}" "${NODE_ARCHIVE_PATH}"
  fi

  EXPECTED="$(awk -v name="${NODE_TARBALL}" '$2 == name {print $1}' "${SHASUMS_PATH}")"
  [[ -n "${EXPECTED}" ]] || fail "SHASUMS256.txt 中找不到 ${NODE_TARBALL}"
  ACTUAL="$(sha256_of "${NODE_ARCHIVE_PATH}")"
  [[ "${EXPECTED}" == "${ACTUAL}" ]] || fail "Node.js 校验失败：期望 ${EXPECTED}，实际 ${ACTUAL}"

  mkdir -p "${CACHE_ROOT}"
  tar -xzf "${NODE_ARCHIVE_PATH}" -C "${CACHE_ROOT}" || fail "解压 Node.js 失败"
  rm -f "${NODE_ARCHIVE_PATH}"
fi
[[ -x "${NODE_BIN}" ]] || fail "Node.js 运行时不完整：${NODE_DIR}"

# --- 2. 准备独立 pnpm 二进制 ---
PNPM_DIR="${CACHE_ROOT}/pnpm"
PNPM_BIN="${PNPM_DIR}/pnpm"
if [[ ! -x "${PNPM_BIN}" ]]; then
  log "部署独立 pnpm ${PNPM_VERSION} (macos-${NODE_ARCH})"
  download "https://github.com/pnpm/pnpm/releases/download/v${PNPM_VERSION}/pnpm-macos-${NODE_ARCH}" "${PNPM_BIN}"
  chmod 755 "${PNPM_BIN}"
fi

export PATH="${NODE_DIR}/bin:${PNPM_DIR}:${PATH}"
export GOODJOB_PROJECT_ROOT="${PROJECT_ROOT}"
export GOODJOB_NODE_BIN="${NODE_BIN}"
export GOODJOB_PNPM_BIN="${PNPM_BIN}"
export GOODJOB_RUNTIME_CACHE="${CACHE_ROOT}"

log "运行时：$("${NODE_BIN}" --version) / pnpm $("${PNPM_BIN}" --version)"

# --- 3. 取版本号 ---
VERSION="${1:-}"
if [[ -z "${VERSION}" ]]; then
  VERSION="$("${NODE_BIN}" -p "require('./packages/frontend/public/product-config.json').version")"
fi
[[ -n "${VERSION}" ]] || fail "无法确定版本号"

# --- 4. 安装依赖 ---
log "安装依赖（pnpm install --frozen-lockfile）"
"${PNPM_BIN}" install --frozen-lockfile || fail "依赖安装失败"

# --- 5. 执行打包逻辑 ---
BUILD_JS="${SCRIPT_DIR}/build.mjs"
[[ -f "${BUILD_JS}" ]] || fail "找不到打包逻辑：${BUILD_JS}"

log "执行打包（版本 ${VERSION}）"
"${NODE_BIN}" "${BUILD_JS}" "${VERSION}" || fail "打包失败"

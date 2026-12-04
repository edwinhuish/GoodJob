#!/usr/bin/env bash
# 本地构建 Docker 镜像（本地没有 Node/pnpm 也能用，构建在容器里完成）。
#
#   build/docker/build.sh              # 构建 backend / gateway / communication 三个镜像
#   build/docker/build.sh backend      # 只构建指定镜像
#
# 镜像 tag 默认取 packages/frontend/package.json 的版本号，可用环境变量覆盖：
#   GOODJOB_RELEASE_ID=v1.2.3 build/docker/build.sh
#   GOODJOB_BACKEND_IMAGE=local/backend build/docker/build.sh backend
#
# 生产部署不在这里构建，服务器只拉 ghcr 镜像（见 deploy/docker/docker-compose.yml）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${PROJECT_ROOT}"

ALL_SERVICES=(backend gateway communication)
SERVICES=("$@")
if [[ ${#SERVICES[@]} -eq 0 ]]; then
  SERVICES=("${ALL_SERVICES[@]}")
fi
for service in "${SERVICES[@]}"; do
  case " ${ALL_SERVICES[*]} " in
    *" ${service} "*) ;;
    *)
      echo "未知服务：${service}（可选：${ALL_SERVICES[*]}）" >&2
      exit 1
      ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker，请先安装 Docker" >&2
  exit 1
fi

# tag 优先用环境变量；没有 node 时退回 local（构建本身不依赖宿主机 Node）。
GOODJOB_RELEASE_ID="${GOODJOB_RELEASE_ID:-}"
if [[ -z "${GOODJOB_RELEASE_ID}" ]]; then
  if command -v node >/dev/null 2>&1; then
    GOODJOB_RELEASE_ID="$(node -p "require('./packages/frontend/package.json').version" 2>/dev/null || echo local)"
  else
    GOODJOB_RELEASE_ID="local"
  fi
fi

echo "[BUILD] 构建镜像：${SERVICES[*]}（tag: ${GOODJOB_RELEASE_ID}）"
for service in "${SERVICES[@]}"; do
  # 镜像名可用 GOODJOB_<SERVICE>_IMAGE 覆盖，默认与部署侧一致。
  image_var="GOODJOB_$(echo "${service}" | tr '[:lower:]' '[:upper:]')_IMAGE"
  image="${!image_var:-ghcr.io/edwinhuish/goodjob-${service}}"
  echo "[BUILD] docker build -t ${image}:${GOODJOB_RELEASE_ID} ${service}"
  docker build \
    -f "build/docker/${service}/Dockerfile" \
    -t "${image}:${GOODJOB_RELEASE_ID}" \
    .
done
echo "[BUILD] 完成。启动：GOODJOB_RELEASE_ID=${GOODJOB_RELEASE_ID} docker compose -f deploy/docker/docker-compose.yml up -d"

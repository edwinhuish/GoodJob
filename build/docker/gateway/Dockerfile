# syntax=docker/dockerfile:1

# gateway 镜像服务 workspace 中的两个目标包：goodjob-crm-frontend 与 whatsapp-crm-plugin。
# turbo prune 支持一次传入多个目标包，按依赖图裁剪出它们的并集闭包：
#   out/json/  仅含被裁剪包的 package.json 与 pnpm-lock.yaml，用于先装依赖
#   out/full/  仅含被裁剪包的源码，用于增量构建
# 这样无需手写一串 COPY packages/*/package.json，新增依赖包也不用改 Dockerfile。

# ---------------------------------------------------------------------------
# pruner：在完整源码上执行 turbo prune，产出 out/json 与 out/full。
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS pruner

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    PUPPETEER_SKIP_DOWNLOAD=true

RUN corepack enable

WORKDIR /src
COPY . .
# 生成 out/json（锁文件 + 精简 package.json）与 out/full（源码）。
RUN pnpm dlx turbo@2.11.13 prune goodjob-crm-frontend whatsapp-crm-plugin --docker

# ---------------------------------------------------------------------------
# builder：先装依赖（可命中 Docker 层缓存）再构建两个前端产物。
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    PUPPETEER_SKIP_DOWNLOAD=true

RUN corepack enable

WORKDIR /src
# 1. 先只拷贝 out/json 安装依赖：源码变动不会击穿这一层。
COPY --from=pruner /src/out/json/ .
COPY --from=pruner /src/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

# 2. 再拷贝 out/full 源码，进入各包目录执行该包自身的 build 脚本。
COPY --from=pruner /src/out/full/ .
RUN cd packages/frontend && pnpm run build \
    && cd ../whatsapp-plugin && pnpm run build:web

# 运行阶段（最终阶段）：静态资源交给 nginx，无 pnpm / 无编译工具链。
# 本地 `docker build` 与 CI 都产出这一阶段；CI 不传 target 时默认取最后阶段。
FROM nginx:1.26-alpine AS runtime

COPY --from=builder /src/packages/frontend/dist /usr/share/nginx/html
COPY --from=builder /src/packages/whatsapp-plugin/dist /usr/share/nginx/html/whatsapp-plugin
COPY build/docker/gateway/nginx.conf /etc/nginx/conf.d/default.conf
# 许可证声明：前端产物同样是分发内容，放在资产目录下随镜像发布。
COPY LICENSE NOTICE /usr/share/nginx/html/

EXPOSE 8080

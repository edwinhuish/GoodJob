# syntax=docker/dockerfile:1

# communication 镜像只服务 workspace 中的一个目标包 whatsapp-crm-plugin。
# 用 turbo prune 自动按依赖图裁剪出该包：
#   out/json/  仅含该包的 package.json 与 pnpm-lock.yaml，用于先装依赖
#   out/full/  仅含该包的源码，用于增量构建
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
RUN pnpm dlx turbo@2.11.13 prune whatsapp-crm-plugin --docker

# ---------------------------------------------------------------------------
# builder：先装依赖（可命中 Docker 层缓存）再编译。服务端只需 dist-server，
# 这里跳过前端 dist 的构建。
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ \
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

# 2. 再拷贝 out/full 源码，进入包目录执行该包自身的 build 脚本（只需服务端）。
COPY --from=pruner /src/out/full/ .
RUN cd packages/whatsapp-plugin && pnpm run build:server

# 运行阶段（最终阶段）：只装生产依赖并放入构建产物，无 pnpm / 无编译工具链。
# 本地 `docker build` 与 CI 都产出这一阶段；CI 不传 target 时默认取最后阶段。
FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production HOME=/home/node

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl dumb-init \
    && rm -rf /var/lib/apt/lists/*

# 必须保持 WORKDIR=/app/packages/whatsapp-plugin：源码多处用 process.cwd()
# 依赖该目录（deploy/docker/docker-compose.yml 也按此路径启动与挂载媒体卷）。
WORKDIR /app/packages/whatsapp-plugin
COPY --from=pruner /src/out/json/ /app/
COPY --from=pruner /src/out/pnpm-lock.yaml /app/pnpm-lock.yaml
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    corepack enable \
    && pnpm --filter whatsapp-crm-plugin... --dir /app install --frozen-lockfile --prod --ignore-scripts \
    && pnpm store prune

COPY --from=builder /src/packages/whatsapp-plugin/dist-server dist-server
# 许可证与第三方声明：GPL-3.0 要求随分发提供许可证文本与署名，不能只留在源码仓库。
COPY LICENSE NOTICE docs/THIRD_PARTY_NOTICES.md /app/
COPY build/docker/communication/entrypoint.sh /usr/local/bin/goodjob-communication-entrypoint
RUN chmod 0755 /usr/local/bin/goodjob-communication-entrypoint \
    && install -d -o node -g node -m 0700 /data/media \
    && chown -R node:node /app /home/node

USER node
EXPOSE 3100
ENTRYPOINT ["/usr/bin/dumb-init", "--", "/usr/local/bin/goodjob-communication-entrypoint"]
CMD ["node", "dist-server/server/index.js"]

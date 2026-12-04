# syntax=docker/dockerfile:1

# backend 镜像只服务 workspace 中的一个目标包 goodjob-crm-backend。
# 用 turbo prune 自动按依赖图裁剪出「backend + 其依赖（integration-sdk）」：
#   out/json/  仅含被裁剪包的 package.json 与 pnpm-lock.yaml，用于先装依赖
#   out/full/  仅含被裁剪包的源码，用于增量构建
# 这样无需手写一串 COPY packages/*/package.json，新增共享包也不用改 Dockerfile。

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
RUN pnpm dlx turbo@2.11.13 prune goodjob-crm-backend --docker

# ---------------------------------------------------------------------------
# builder：先装依赖（可命中 Docker 层缓存）再编译依赖闭包。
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

# 2. 再拷贝 out/full 源码，按依赖拓扑构建（turbo 会先建 integration-sdk 再建 backend）。
# turbo 是根 devDependency，装依赖后已在 node_modules/.bin，不必再联网 dlx。
COPY --from=pruner /src/out/full/ .
RUN pnpm exec turbo run build --filter goodjob-crm-backend...

# 运行阶段（最终阶段）：只装生产依赖并放入构建产物，无 pnpm / 无编译工具链。
# 本地 `docker build` 与 CI 都产出这一阶段；CI 不传 target 时默认取最后阶段。
FROM node:22-bookworm-slim AS runtime

# 在线预览 Office/WPS 需要三样东西，缺一样就会「转换成功但内容不对」：
#   1. LibreOffice 的 writer/impress/calc —— 只装 calc 的话 .docx/.pptx 直接转换失败
#   2. 中文字体（Noto CJK + 文泉驿兜底）—— 否则中文整段消失
#   3. Carlito/Caladea —— 分别等价于 Calibri/Cambria（Office 默认字体），决定版式保真度
# poppler-utils 只为缩略图（pdftoppm）；不装也能预览正文，只是列表没有缩略图。
ENV NODE_ENV=production \
    HOME=/home/node \
    PUPPETEER_SKIP_DOWNLOAD=true

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates curl dumb-init \
      libreoffice-writer libreoffice-impress libreoffice-calc \
      fonts-noto-cjk fonts-wqy-zenhei \
      fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation \
      poppler-utils \
    && rm -rf /var/lib/apt/lists/*

# 必须保留 /app/packages/* 的 workspace 布局：deploy/docker/docker-compose.yml 硬编码了
# AGENT_KNOWLEDGE_DIR=/app/packages/backend/resources/agent-knowledge 等绝对路径，
# backend-migrate 也用相对路径 packages/backend/dist/migrate-mysql.js 启动，
# 因此不能把 pnpm deploy 产出的扁平目录铺到 /app。
WORKDIR /app
COPY --from=pruner /src/out/json/ .
COPY --from=pruner /src/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    corepack enable \
    && pnpm install --frozen-lockfile --prod --ignore-scripts \
    && pnpm store prune

COPY --from=builder /src/packages/backend/dist packages/backend/dist
COPY --from=pruner /src/out/full/packages/backend/resources packages/backend/resources
COPY --from=builder /src/packages/integration-sdk/dist packages/integration-sdk/dist
# 许可证与第三方声明：随镜像分发，满足 Apache-2.0 的 NOTICE 保留义务。
COPY LICENSE NOTICE docs/THIRD_PARTY_NOTICES.md /app/
COPY build/docker/backend/entrypoint.sh /usr/local/bin/goodjob-backend-entrypoint
RUN chmod 0755 /usr/local/bin/goodjob-backend-entrypoint \
    && install -d -o node -g node -m 0700 /app/uploads \
    && chown -R node:node /app /home/node

USER node
EXPOSE 4188
ENTRYPOINT ["/usr/bin/dumb-init", "--", "/usr/local/bin/goodjob-backend-entrypoint"]
CMD ["node", "packages/backend/dist/server.js"]

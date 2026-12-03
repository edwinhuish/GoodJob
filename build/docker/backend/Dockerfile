FROM node:22-bookworm-slim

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

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/backend/package.json packages/backend/package.json
COPY packages/frontend/package.json packages/frontend/package.json
COPY packages/integration-sdk/package.json packages/integration-sdk/package.json
COPY packages/integration-worker/package.json packages/integration-worker/package.json
RUN corepack enable \
    && pnpm install --frozen-lockfile --prod --ignore-scripts \
    && pnpm store prune

COPY packages/backend/dist packages/backend/dist
# resources 内含 agent-knowledge / agent-skills / fontconfig，
# 运行时按 dist/../resources 定位（见 backend/src/file-derive.ts、agent-knowledge.ts）。
COPY packages/backend/resources packages/backend/resources
COPY packages/integration-sdk/dist packages/integration-sdk/dist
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

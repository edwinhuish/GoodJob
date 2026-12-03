FROM node:22-bookworm-slim

ENV NODE_ENV=production HOME=/home/node

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl dumb-init \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/packages/whatsapp-plugin
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml /app/
COPY packages/whatsapp-plugin/package.json ./
RUN corepack enable \
    && pnpm --filter whatsapp-crm-plugin... --dir /app install --frozen-lockfile --prod --ignore-scripts \
    && pnpm store prune

COPY packages/whatsapp-plugin/dist-server dist-server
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

FROM node:22-bookworm-slim

ENV NODE_ENV=production HOME=/home/node

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl dumb-init \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/whatsapp-plugin
COPY whatsapp-plugin/package.json ../pnpm-workspace.yaml ../pnpm-lock.yaml ../package.json ../
COPY whatsapp-plugin/package.json ./
RUN corepack enable \
    && pnpm --filter whatsapp-crm-plugin... --dir /app install --frozen-lockfile --prod --ignore-scripts --no-fund \
    && pnpm store prune

COPY whatsapp-plugin/dist-server dist-server
COPY deploy/docker-compose/communication-entrypoint.sh /usr/local/bin/goodjob-communication-entrypoint
RUN chmod 0755 /usr/local/bin/goodjob-communication-entrypoint \
    && install -d -o node -g node -m 0700 /data/media \
    && chown -R node:node /app /home/node

USER node
EXPOSE 3100
ENTRYPOINT ["/usr/bin/dumb-init", "--", "/usr/local/bin/goodjob-communication-entrypoint"]
CMD ["node", "dist-server/server/index.js"]

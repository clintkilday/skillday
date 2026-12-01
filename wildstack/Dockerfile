# Wildstack game server
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data

WORKDIR /app

# Install dependencies first so they're cached between code changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public
COPY CHANGELOG.md ./CHANGELOG.md

# Run as the unprivileged "node" user; /data holds accounts + avatar photos (mount a volume here).
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]

# Short git commit of this build (passed in by deploy/install.sh); shown as the build code in the game.
# Set last so it doesn't invalidate the cached dependency layers on every update.
ARG GIT_COMMIT=""
ENV APP_COMMIT=$GIT_COMMIT

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1

CMD ["node", "server/index.js"]

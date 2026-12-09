# syntax=docker/dockerfile:1
# Single long-running process. NOT for serverless: the WhatsApp socket must stay up.

FROM node:24-slim AS base
WORKDIR /app

# Production dependencies. better-sqlite3 ships prebuilt binaries, so install scripts (node-gyp) are skipped.
FROM base AS prod-deps
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Build server + dashboard.
FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build
COPY dashboard/package.json dashboard/package-lock.json ./dashboard/
RUN npm --prefix dashboard ci --ignore-scripts
COPY dashboard ./dashboard
RUN npm --prefix dashboard run build

FROM base AS runtime
# ffmpeg turns audio files into WhatsApp voice notes.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY migrations ./migrations
COPY package.json ./
# /data is the persistent volume (SQLite + media + backups). Created here so a fresh volume is writable.
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# exec form so SIGTERM reaches node directly (graceful WhatsApp shutdown during redeploys)
CMD ["node", "dist/index.js"]

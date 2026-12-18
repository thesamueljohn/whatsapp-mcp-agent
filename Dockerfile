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
# Railway mounts a root-owned volume over /data after the image is built.
RUN mkdir -p /data && command -v setpriv
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Only fix the mount point, then replace the shell so Node receives SIGTERM directly.
CMD ["sh", "-ec", "if [ \"$(id -u)\" = 0 ]; then chown node:node /data; exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node dist/index.js; fi; exec node dist/index.js"]

# syntax=docker/dockerfile:1
# Single long-running process. NOT for serverless: the WhatsApp socket must stay up.

FROM node:25-slim AS base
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

# Optional voice tools. A failed download or build only switches that feature off; the server still deploys.
# Transcription: whisper.cpp built from a pinned tag, with the small "tiny" model (about 31 MB, light on memory).
# For better accuracy on a bigger plan use ggml-base-q5_1.bin (sha256 422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898).
FROM debian:bookworm-slim AS whisper-build
ARG WHISPER_MODEL=ggml-tiny-q5_1.bin
ARG WHISPER_MODEL_SHA=818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN mkdir -p /out && ( \
      curl -fsSL https://github.com/ggml-org/whisper.cpp/archive/refs/tags/b5907.tar.gz | tar xz --strip-components=1 \
      && cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
      && cmake --build build -j2 --target whisper-cli \
      && cp build/bin/whisper-cli /out/whisper-cli \
      && curl -fsSL -o /out/model.bin "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL}" \
      && echo "${WHISPER_MODEL_SHA}  /out/model.bin" | sha256sum -c - \
    ) || (echo "whisper.cpp unavailable: voice transcription will be off" && rm -rf /out/*)

# Text to speech: Piper with one stock British voice (about 60 MB). The voice is pinned to v1.0.0: newer voice
# files use sounds this Piper release cannot read. The build speaks a test line, so a mismatch switches the feature off.
FROM debian:bookworm-slim AS piper
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /out && ( \
      curl -fsSL https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz | tar xz -C /out \
      && mkdir -p /out/voice \
      && curl -fsSL -o /out/voice/voice.onnx https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_GB/alan/medium/en_GB-alan-medium.onnx \
      && echo "0a309668932205e762801f1efc2736cd4b0120329622adf62be09e56339d3330  /out/voice/voice.onnx" | sha256sum -c - \
      && curl -fsSL -o /out/voice/voice.onnx.json https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_GB/alan/medium/en_GB-alan-medium.onnx.json \
      && echo "build check" | /out/piper/piper --model /out/voice/voice.onnx --output_file /tmp/check.wav \
    ) || (echo "piper unavailable: text to voice will be off" && rm -rf /out/*)

FROM base AS runtime
# ffmpeg turns audio files into WhatsApp voice notes.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
COPY --from=whisper-build /out /opt/whisper
COPY --from=piper /out /opt/piper
ENV WHISPER_PATH=/opt/whisper/whisper-cli WHISPER_MODEL=/opt/whisper/model.bin PIPER_PATH=/opt/piper/piper/piper PIPER_MODEL=/opt/piper/voice/voice.onnx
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

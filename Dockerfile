# Instranscription: CLI (default) and web server in one image.
#   docker build -t instranscription .
#   docker run --rm --env-file .env -v instranscription-cache:/cache -v "$PWD:/out" \
#     instranscription "https://www.instagram.com/reel/…" -o /out/reel.json
FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source=https://github.com/johnlobo/instranscription

# ffmpeg decodes audio and grabs frames; yt-dlp (Python) downloads reels.
# yt-dlp lives in its own venv so it can be upgraded without rebuilding:
#   docker run --rm --entrypoint /opt/yt-dlp/bin/pip instranscription install -U yt-dlp   (only lasts for that container)
# Rebuild the image to pick up a new yt-dlp permanently.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates \
 && python3 -m venv /opt/yt-dlp \
 && /opt/yt-dlp/bin/pip install --no-cache-dir -U yt-dlp \
 && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY lib ./lib
COPY src ./src
COPY index.html cli.mjs server.mjs .env.example ./

# Whisper models are downloaded here on first use; mount a volume to keep them.
ENV INSTRANSCRIPTION_CACHE=/cache
# World-writable so the wrapper can run as the host user (any uid) and still use the cache.
RUN mkdir -p /cache /out && chmod 1777 /cache /out
USER node
WORKDIR /out

ENTRYPOINT ["node", "/app/cli.mjs"]
CMD ["--help"]

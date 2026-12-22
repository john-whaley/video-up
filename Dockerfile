FROM node:24.12.0-slim
WORKDIR /app
RUN groupadd --gid 10001 video-up && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin video-up
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=10001:10001 src public views ./
USER 10001:10001
ENV NODE_ENV=production SQLITE_DIR=/var/lib/video-up-volume/sqlite MEDIA_DIR=/var/lib/video-up-volume/media LISTEN_MODE=container PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]

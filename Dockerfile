FROM node:20-alpine
WORKDIR /app

# node-pty is a native module (optional; only the web terminal needs it). tmux is what the
# terminal attaches to. Build tools are removed again after install.
COPY package.json package-lock.json ./
RUN apk add --no-cache tmux \
 && apk add --no-cache --virtual .build python3 make g++ \
 && npm ci --omit=dev \
 && apk del .build

COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

# Runtime state (agent status files, the feed) lives on a volume, never in the image layer,
# so rebuilding or recreating the container keeps it.
ENV FLO_DATA_DIR=/data PORT=7777
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 7777
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:7777/healthz >/dev/null || exit 1
CMD ["node", "server.js"]

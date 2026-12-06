# kotty-radio-mcp: MCP (Streamable HTTP) + WebSocket audio streaming.
FROM node:22-alpine

# ffmpeg: transcoding (mp3/opus/pcm16/pcm16_24k_mono) and HLS stations.
RUN apk add --no-cache ffmpeg

WORKDIR /app
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=8787

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health >/dev/null || exit 1
CMD ["node", "src/index.js"]

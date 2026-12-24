# syntax=docker/dockerfile:1
# pawchive-web: zero npm dependencies, so there is no install or build stage.
FROM node:26-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

WORKDIR /app
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node public ./public

# /data holds the library (downloads), the creator-index cache and job state.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# server.js handles SIGTERM itself (aborts jobs, flushes state), so no init shim is needed.
CMD ["node", "server.js"]

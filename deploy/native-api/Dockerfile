# Counterflow native read API and finalized indexer.
# Build:  docker build -f deploy/native-api/Dockerfile -t counterflow-native-api .
# Run:    docker run -v cf-archive:/data -v /path/native-deployment.json:/config/deployment.json:ro \
#           -p 127.0.0.1:8788:8788 counterflow-native-api
# Put a TLS reverse proxy in front that sets X-Forwarded-For and routes /api/native/* here.
# Fly.io: see fly.toml next to this file.
# The deployment file must pin genesis, program and program-data hashes, the archive anchor,
# `ingestion: { "mode": "filtered" }` for public clusters, and the reviewed `rewardPublisher`.
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY packages ./packages
COPY scripts/development/index-native.mjs ./scripts/development/index-native.mjs
COPY deploy/native-api/entrypoint.sh /usr/local/bin/counterflow-entrypoint
RUN chmod 0755 /usr/local/bin/counterflow-entrypoint && mkdir -p /data && chown node:node /data
# No USER line: the entrypoint fixes /data ownership as root, then runs the service as node.
VOLUME ["/data"]
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8788/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["counterflow-entrypoint", "--config", "/config/deployment.json", "--data", "/data", "--host", "0.0.0.0", "--behind-proxy", "--port", "8788"]

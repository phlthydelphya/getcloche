# 50P-03b load container: the harness on the compose network, one source
# address per client. Built and run through docker-compose.load.yml.
FROM node:24.19.0-alpine

RUN apk add --no-cache su-exec
WORKDIR /app
COPY load/package.json load/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY load/entrypoint.sh /entrypoint.sh
COPY load-50p.cjs ./

# Starts as root only to add the source addresses; the harness runs as node.
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]

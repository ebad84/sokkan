FROM docker:cli AS dockercli

# Bootstrap system CA trust from Node's bundled Mozilla roots before apt uses HTTPS.
FROM node:22-bookworm-slim AS nodebase
RUN node -e 'const fs = require("node:fs"); const roots = require("node:tls").rootCertificates; if (!roots.length) throw new Error("Node CA roots are unavailable"); fs.mkdirSync("/etc/ssl/certs", { recursive: true }); fs.writeFileSync("/etc/ssl/certs/ca-certificates.crt", roots.join("\n") + "\n");'

FROM nodebase AS builder
WORKDIR /app

RUN set -eux; \
    sed -i 's|http://deb.debian.org/debian|https://deb.debian.org/debian|g' /etc/apt/sources.list.d/debian.sources; \
    if ! apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; then \
      sed -i 's|https://deb.debian.org/debian|https://mirror.arvancloud.ir/debian|g' /etc/apt/sources.list.d/debian.sources; \
      apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; \
    fi; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 make g++; \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --legacy-peer-deps

COPY . .
RUN npm run build

FROM nodebase
WORKDIR /app

RUN set -eux; \
    sed -i 's|http://deb.debian.org/debian|https://deb.debian.org/debian|g' /etc/apt/sources.list.d/debian.sources; \
    if ! apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; then \
      sed -i 's|https://deb.debian.org/debian|https://mirror.arvancloud.ir/debian|g' /etc/apt/sources.list.d/debian.sources; \
      apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; \
    fi; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates; \
    rm -rf /var/lib/apt/lists/*

COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/server ./server

ENV NODE_ENV=production \
    DOCKER_BUILDKIT=1 \
    COMPOSE_DOCKER_CLI_BUILD=1
EXPOSE 3000

CMD ["./node_modules/.bin/tsx", "server.ts"]

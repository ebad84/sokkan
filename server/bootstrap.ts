export interface BootstrapOptions {
  panelDomain: string;
  caddyEmail: string;
  dockerNetwork: string;
  panelPort: number;
  basicAuthUser?: string;
  configureUfw: boolean;
  panelRepoOrImage: string;
}

function shQuote(value: string): string {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

export function generateBootstrapScript(opts: BootstrapOptions): string {
  const rawDomain = opts.panelDomain.trim();
  const safeDomain = /^[A-Za-z0-9.-]+(:\d+)?$/.test(rawDomain) ? rawDomain : 'panel.example.com';
  const rawEmail = opts.caddyEmail.trim();
  const safeEmail = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(rawEmail)
    ? rawEmail
    : 'admin@example.com';
  const rawNet = opts.dockerNetwork.trim();
  const safeNet = /^[A-Za-z0-9_.-]+$/.test(rawNet) ? rawNet : 'web';
  const safePort = Math.max(1024, Math.min(65535, Number(opts.panelPort) || 3000));
  const safeUser = (opts.basicAuthUser || 'admin').replace(/[^a-zA-Z0-9._-]/g, '') || 'admin';

  return `#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Sokkan PaaS — Automated VPS Setup Script (Docker + Caddy Basic Auth + CLI)
# Recommended OS: Ubuntu 24.04 / 26.04 or Debian 12
# Run inside cloned repository: sudo bash bootstrap-vps.sh
# ==============================================================================

INSTALL_DIR="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
TARGET_USER="\${SUDO_USER:-\$USER}"
PANEL_DOMAIN="\${PANEL_DOMAIN:-${safeDomain}}"
CADDY_EMAIL="\${CADDY_EMAIL:-${safeEmail}}"
DOCKER_NET="\${DOCKER_NET:-${safeNet}}"
PANEL_PORT="\${PANEL_PORT:-${safePort}}"
BASIC_AUTH_USER="\${BASIC_AUTH_USER:-${safeUser}}"

GENERATED_PASS="false"
if [ -z "\${BASIC_AUTH_PASS:-}" ] && [ -t 0 ]; then
  read -r -s -p "Caddy Basic Auth password (leave empty to auto-generate): " BASIC_AUTH_PASS
  echo ""
fi
if [ -z "\${BASIC_AUTH_PASS:-}" ]; then
  BASIC_AUTH_PASS="\$(openssl rand -hex 8)"
  GENERATED_PASS="true"
fi

echo "[1/6] Updating base system packages..."
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl gnupg git ufw jq openssl

echo "[2/6] Installing Docker from Ubuntu repo and configuring registry mirrors..."
sudo rm -f /etc/apt/sources.list.d/docker.list /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc
sudo apt-get update -y
if ! command -v docker >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2
elif ! docker compose version >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-v2
fi
if ! docker buildx version >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-buildx 2>/dev/null || true
fi
sudo systemctl enable --now docker
HUB_CODE=\$(curl -s -o /dev/null -m 10 -w '%{http_code}' https://registry-1.docker.io/v2/ || true)
GHCR_CODE=\$(curl -s -o /dev/null -m 10 -w '%{http_code}' https://ghcr.io/v2/ || true)
GHCR_MIRROR_VAL=""
EXISTING_DAEMON_JSON="{}"
if [ -s /etc/docker/daemon.json ]; then
  EXISTING_DAEMON_JSON="\$(sudo cat /etc/docker/daemon.json | jq '.' 2>/dev/null || echo '{}')"
fi
if [ "\$HUB_CODE" = "401" ]; then
  printf '%s\n' "\$EXISTING_DAEMON_JSON" | jq '. + {"log-driver": (.["log-driver"] // "json-file"), "log-opts": (.["log-opts"] // {"max-size": "10m", "max-file": "3"})}' | sudo tee /etc/docker/daemon.json >/dev/null
else
  printf '%s\n' "\$EXISTING_DAEMON_JSON" | jq '. + {"registry-mirrors": (((.["registry-mirrors"] // []) + ["https://docker.arvancloud.ir","https://registry.docker.ir"]) | unique), "log-driver": (.["log-driver"] // "json-file"), "log-opts": (.["log-opts"] // {"max-size": "10m", "max-file": "3"})}' | sudo tee /etc/docker/daemon.json >/dev/null
fi
sudo systemctl restart docker || true
if [ "\$GHCR_CODE" != "401" ] && [ "\$GHCR_CODE" != "200" ]; then
  GHCR_MIRROR_VAL="mirror-ghcr.pkg.shecan.ir"
  sudo mkdir -p /etc/containerd/certs.d/ghcr.io
  sudo tee /etc/containerd/certs.d/ghcr.io/hosts.toml >/dev/null <<'TOML'
server = "https://ghcr.io"

[host."https://mirror-ghcr.pkg.shecan.ir"]
  capabilities = ["pull", "resolve"]
TOML
fi
sudo systemctl restart docker || true

${
  opts.configureUfw
    ? `echo "[3/6] Configuring UFW firewall (ports 22, 80, 443)..."
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw --force enable`
    : `echo "[3/6] Skipping firewall configuration."`
}

echo "[4/6] Creating persistent directories and shared Docker network (\${DOCKER_NET})..."
mkdir -p "\${INSTALL_DIR}/data/workspaces" "\${INSTALL_DIR}/caddy"
sudo docker network inspect "\${DOCKER_NET}" >/dev/null 2>&1 || sudo docker network create "\${DOCKER_NET}"

echo "[5/6] Generating .env, Caddyfile (Basic Auth), and installing 'sokkan' CLI..."
if [ ! -f "\${INSTALL_DIR}/.env" ]; then
  SESSION_SECRET="\$(openssl rand -hex 32)"
  DATA_ENCRYPTION_KEY="\$(openssl rand -hex 32)"
  cat <<EOF > "\${INSTALL_DIR}/.env"
NODE_ENV=production
PORT=\${PANEL_PORT}
SESSION_SECRET=\${SESSION_SECRET}
DATA_ENCRYPTION_KEY=\${DATA_ENCRYPTION_KEY}
DATA_DIR=/app/data
WORKSPACES_DIR=/app/data/workspaces
DOCKER_NETWORK=\${DOCKER_NET}
CADDYFILE_PATH=/etc/caddy/Caddyfile
CADDY_ADMIN_URL=
CADDY_CONTAINER_NAME=caddy
GHCR_MIRROR=\${GHCR_MIRROR_VAL}
EOF
  chmod 600 "\${INSTALL_DIR}/.env"
else
  SESSION_SECRET_LINE="\$(grep -E '^SESSION_SECRET=' "\${INSTALL_DIR}/.env" | tail -n 1 || true)"
  DATA_KEY_LINE="\$(grep -E '^DATA_ENCRYPTION_KEY=' "\${INSTALL_DIR}/.env" | tail -n 1 || true)"
  SESSION_SECRET_VAL="\${SESSION_SECRET_LINE#SESSION_SECRET=}"
  DATA_KEY_VAL="\${DATA_KEY_LINE#DATA_ENCRYPTION_KEY=}"
  if ! printf '%s' "\$SESSION_SECRET_LINE" | grep -qE '^SESSION_SECRET=("[^"]{16,}"|[^"[:space:]]{16,})$' \
    || ! printf '%s' "\$DATA_KEY_LINE" | grep -qE '^DATA_ENCRYPTION_KEY=("[^"]{16,}"|[^"[:space:]]{16,})$' \
    || [ "\$SESSION_SECRET_VAL" = "\$DATA_KEY_VAL" ]; then
    echo "Error: existing .env has missing/short/equal SESSION_SECRET or DATA_ENCRYPTION_KEY; fix it or move it aside." >&2
    exit 1
  fi
fi
ENV_PORT="\$(grep -E '^[[:space:]]*(export[[:space:]]+)?PORT=' "\${INSTALL_DIR}/.env" | tail -n 1 | cut -d= -f2- | sed -E 's/[^0-9]//g' || true)"
if [ -n "\$ENV_PORT" ]; then
  PANEL_PORT="\$ENV_PORT"
fi

if [ ! -f "\${INSTALL_DIR}/caddy/Caddyfile" ]; then
  BASIC_AUTH_HASH="\$(printf '%s\\n%s\\n' "\${BASIC_AUTH_PASS}" "\${BASIC_AUTH_PASS}" | sudo docker run --rm -i caddy:2.11.9 caddy hash-password)"
  {
    printf '{\\n  email %s\\n  admin 127.0.0.1:2019\\n}\\n\\n' "\${CADDY_EMAIL}"
    printf '%s {\\n  encode zstd gzip\\n\\n' "\${PANEL_DOMAIN}"
    printf '  handle /api/webhooks/* {\\n    reverse_proxy sokkan-panel:%s\\n  }\\n\\n' "\${PANEL_PORT}"
    printf '  handle /api/health {\\n    reverse_proxy sokkan-panel:%s\\n  }\\n\\n' "\${PANEL_PORT}"
    printf '  handle {\\n    basic_auth {\\n      %s %s\\n    }\\n' "\${BASIC_AUTH_USER}" "\${BASIC_AUTH_HASH}"
    printf '    reverse_proxy sokkan-panel:%s {\\n' "\${PANEL_PORT}"
    printf '      header_up X-Forwarded-User {http.auth.user.id}\\n'
    printf '    }\\n  }\\n}\\n\\n'
    printf '# BEGIN MANAGED ROUTES\\n# Sokkan managed project and service routes are injected here automatically\\n# END MANAGED ROUTES\\n'
  } > "\${INSTALL_DIR}/caddy/Caddyfile"
fi

if [ -f "\${INSTALL_DIR}/bin/sokkan" ]; then
  chmod +x "\${INSTALL_DIR}/bin/sokkan"
  sudo ln -sf "\${INSTALL_DIR}/bin/sokkan" /usr/local/bin/sokkan
fi

echo "[6/6] Building and starting Sokkan stack in \${INSTALL_DIR}..."
cd "\${INSTALL_DIR}"
if ! sudo docker run --rm -v "\${INSTALL_DIR}/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.9 caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  echo "Error: Caddyfile validation failed!" >&2
  exit 1
fi
sudo docker compose up -d --build --remove-orphans
HEALTH_OK="false"
echo "Waiting for Sokkan health check..."
for i in \$(seq 1 25); do
  if curl -fsS "http://127.0.0.1:\${PANEL_PORT}/api/health" >/dev/null 2>&1; then
    HEALTH_OK="true"
    break
  fi
  sleep 2
done
if [ "\$HEALTH_OK" != "true" ]; then
  echo "Error: Sokkan did not become healthy at http://127.0.0.1:\${PANEL_PORT}/api/health" >&2
  sudo docker compose logs --tail 60 sokkan-panel || true
  exit 1
fi

if [ "\$TARGET_USER" != "root" ]; then
  sudo chown "\$TARGET_USER:\$TARGET_USER" "\$INSTALL_DIR" 2>/dev/null || true
  sudo find "\$INSTALL_DIR" -mindepth 1 -maxdepth 1 ! -name data -exec chown -R "\$TARGET_USER:\$TARGET_USER" {} + 2>/dev/null || true
  sudo chown "\$TARGET_USER:\$TARGET_USER" "\$INSTALL_DIR/data" 2>/dev/null || true
  if [ -d "\$INSTALL_DIR/data/workspaces" ]; then
    sudo chown "\$TARGET_USER" "\$INSTALL_DIR/data/workspaces" 2>/dev/null || true
    sudo chgrp 10001 "\$INSTALL_DIR/data/workspaces" 2>/dev/null || true
    sudo chmod 2775 "\$INSTALL_DIR/data/workspaces" 2>/dev/null || true
  fi
fi

echo "=================================================================="
echo "Sokkan PaaS setup completed (two-layer authentication enabled)."
echo "Panel URL: https://\${PANEL_DOMAIN}"
echo "Layer 1 - Basic Auth user: \${BASIC_AUTH_USER}"
if [ "\${GENERATED_PASS}" = "true" ]; then
  echo "Layer 1 - Generated password: \${BASIC_AUTH_PASS}"
fi
echo "Layer 2 - Open the panel and set your Sokkan admin password."
echo "CLI installed: run 'sokkan help' to manage your stack."
echo "=================================================================="
`;
}

export function generatePanelComposeYaml(opts: BootstrapOptions): string {
  const safeNet = opts.dockerNetwork.trim() || 'web';
  const safePort = Number(opts.panelPort) || 3000;

  return `services:
  caddy:
    image: caddy:2.11.9
    container_name: caddy
    restart: unless-stopped
    mem_limit: 150m
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./caddy:/etc/caddy:ro
      - caddy_data:/data
      - caddy_config:/config
    networks:
      - ${safeNet}

  sokkan-panel:
    build: .
    container_name: sokkan-panel
    restart: unless-stopped
    mem_limit: 300m
    env_file:
      - .env
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/app/data
      - ./caddy:/etc/caddy
    networks:
      - ${safeNet}
    ports:
      - "127.0.0.1:${safePort}:${safePort}"

volumes:
  caddy_data:
  caddy_config:

networks:
  ${safeNet}:
    external: true
`;
}

export function generatePanelDockerfile(): string {
  return `FROM docker:29.10.2-cli AS dockercli

# Bootstrap system CA trust from Node's bundled Mozilla roots before apt uses HTTPS.
FROM node:22.22-bookworm-slim AS nodebase
RUN node -e 'const fs = require("node:fs"); const roots = require("node:tls").rootCertificates; if (!roots.length) throw new Error("Node CA roots are unavailable"); fs.mkdirSync("/etc/ssl/certs", { recursive: true }); fs.writeFileSync("/etc/ssl/certs/ca-certificates.crt", roots.join("\\n") + "\\n");'

FROM nodebase AS builder
WORKDIR /app

RUN set -eux; \\
    sed -i 's|http://deb.debian.org/debian|https://deb.debian.org/debian|g' /etc/apt/sources.list.d/debian.sources; \\
    if ! apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; then \\
      sed -i 's|https://deb.debian.org/debian|https://mirror.arvancloud.ir/debian|g' /etc/apt/sources.list.d/debian.sources; \\
      apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; \\
    fi; \\
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 make g++; \\
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --legacy-peer-deps

COPY . .
RUN npm run build && npm prune --omit=dev --legacy-peer-deps --no-audit --no-fund

FROM nodebase
WORKDIR /app

RUN set -eux; \\
    sed -i 's|http://deb.debian.org/debian|https://deb.debian.org/debian|g' /etc/apt/sources.list.d/debian.sources; \\
    if ! apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; then \\
      sed -i 's|https://deb.debian.org/debian|https://mirror.arvancloud.ir/debian|g' /etc/apt/sources.list.d/debian.sources; \\
      apt-get update --error-on=any -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 -o Acquire::Retries=1; \\
    fi; \\
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates; \\
    rm -rf /var/lib/apt/lists/*

COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server

ARG SOKKAN_COMMIT_SHA=unknown
ENV NODE_ENV=production \\
    DOCKER_BUILDKIT=1 \\
    COMPOSE_DOCKER_CLI_BUILD=1 \\
    SOKKAN_COMMIT_SHA=\${SOKKAN_COMMIT_SHA}
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist-server/server.js"]
`;
}

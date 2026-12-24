#!/usr/bin/env bash
# =====================================================================
# bootstrap-vps.sh — Sokkan PaaS Installer (Ubuntu 24.04 / 26.04)
#
# Sets up a lightweight, production-ready PaaS on a 2GB RAM VPS:
#   1. Base: apt update/upgrade, timezone, unattended-upgrades, 2G swap
#   2. Security: SSH hardening (no root login), fail2ban, UFW (22, 80, 443)
#   3. Docker: installed from Ubuntu repo (docker.io + docker-compose-v2),
#      auto-enables Iranian registry mirrors when Docker Hub is unreachable,
#      configures log rotation, creates shared "web" bridge network
#   4. Stack (Docker Compose):
#        - Caddy        : reverse proxy + automatic HTTPS + Basic Auth
#        - Sokkan Panel : GitHub CI/CD + One-Click Apps + Docker + Caddy UI
#                         (/api/webhooks/* bypasses Basic Auth for HMAC)
#        - Uptime Kuma  : optional (--profile kuma)
#   5. CLI: installs global `sokkan` command to /usr/local/bin/sokkan
#
# Usage: bash bootstrap-vps.sh   (run as normal sudo user, e.g. ubuntu)
# =====================================================================
set -euo pipefail

### ---------------- Settings (override via env or interactive prompts) ----------------
INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_USER="${SUDO_USER:-$USER}"

DOMAIN="${DOMAIN:-example.com}"
PANEL_SUBDOMAIN="${PANEL_SUBDOMAIN:-sokkan}"      # -> sokkan.<domain>
KUMA_SUBDOMAIN="${KUMA_SUBDOMAIN:-kuma}"          # -> kuma.<domain> (optional)
BASIC_AUTH_USER="${BASIC_AUTH_USER:-admin}"
CADDY_EMAIL="${CADDY_EMAIL:-}"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.11.9}"

TIMEZONE="${TIMEZONE:-Asia/Tehran}"
SWAP_SIZE="${SWAP_SIZE:-2G}"
SWAP_SWAPPINESS="10"
ALLOW_PASSWORD_LOGIN="${ALLOW_PASSWORD_LOGIN:-yes}" # yes | no
DOCKER_MIRRORS='["https://docker.arvancloud.ir","https://registry.docker.ir"]'
DOCKER_NET="web"
PANEL_PORT="3000"
### ------------------------------------------------------------------------------------

log()  { echo -e "\n\033[1;32m[+] $*\033[0m"; }
warn() { echo -e "\n\033[1;33m[!] $*\033[0m"; }

sudo -v

if [ -t 0 ]; then
  echo "=================================================================="
  echo "  Sokkan PaaS — Automated VPS Bootstrap (Docker + Caddy + CI/CD)"
  echo "=================================================================="
  read -r -p "Primary root domain (default: ${DOMAIN}): " IN_DOMAIN
  DOMAIN="${IN_DOMAIN:-$DOMAIN}"

  read -r -p "Sokkan panel subdomain or FQDN (default: ${PANEL_SUBDOMAIN} -> ${PANEL_SUBDOMAIN}.${DOMAIN}): " IN_PANEL_SUB
  PANEL_SUBDOMAIN="${IN_PANEL_SUB:-$PANEL_SUBDOMAIN}"

  read -r -p "Email for Let's Encrypt SSL certificates (optional): " IN_EMAIL
  CADDY_EMAIL="${IN_EMAIL:-$CADDY_EMAIL}"

  read -r -p "Caddy Basic Auth username (default: ${BASIC_AUTH_USER}): " IN_USER
  BASIC_AUTH_USER="${IN_USER:-$BASIC_AUTH_USER}"

  read -r -p "Enable Uptime Kuma monitoring as well? [y/N]: " ANS_KUMA
  case "${ANS_KUMA:-N}" in
    [yY]|[yY][eE][sS]) INCLUDE_KUMA="yes" ;;
    *) INCLUDE_KUMA="no" ;;
  esac
else
  INCLUDE_KUMA="${INCLUDE_KUMA:-no}"
fi

resolve_fqdn() {
  local input="$1"
  local base="$2"
  if [[ "$input" == *.* ]]; then
    echo "$input"
  else
    echo "${input}.${base}"
  fi
}

PANEL_FQDN="$(resolve_fqdn "$PANEL_SUBDOMAIN" "$DOMAIN")"
KUMA_FQDN="$(resolve_fqdn "$KUMA_SUBDOMAIN" "$DOMAIN")"

# Validate values that are written verbatim into Caddyfile/sshd config.
is_valid_fqdn() {
  local value="$1"
  local label_re='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
  [[ ${#value} -le 253 ]] && [[ "$value" =~ ^${label_re}(\.${label_re})+$ ]]
}
if ! is_valid_fqdn "$DOMAIN"; then
  echo "Error: Invalid DOMAIN='${DOMAIN}'." >&2
  exit 1
fi
if ! is_valid_fqdn "$PANEL_FQDN"; then
  echo "Error: Invalid panel FQDN='${PANEL_FQDN}'." >&2
  exit 1
fi
if [ "$INCLUDE_KUMA" = "yes" ] && ! is_valid_fqdn "$KUMA_FQDN"; then
  echo "Error: Invalid Uptime Kuma FQDN='${KUMA_FQDN}'." >&2
  exit 1
fi
if [ -n "$CADDY_EMAIL" ] && ! [[ "$CADDY_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
  echo "Error: Invalid CADDY_EMAIL='${CADDY_EMAIL}'." >&2
  exit 1
fi
if ! [[ "$BASIC_AUTH_USER" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  echo "Error: Invalid BASIC_AUTH_USER (allowed: letters, digits, . _ -, max 64 chars)." >&2
  exit 1
fi

############################ BASE SYSTEM ############################
log "1/11 Updating system and installing base packages"
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get upgrade -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  ca-certificates curl git jq openssl ufw fail2ban unattended-upgrades python3-systemd htop ncdu
sudo timedatectl set-timezone "$TIMEZONE"

log "2/11 Enabling automatic security updates"
sudo systemctl unmask unattended-upgrades 2>/dev/null || true
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' \
  | sudo tee /etc/apt/apt.conf.d/20auto-upgrades >/dev/null
sudo systemctl enable --now unattended-upgrades

log "3/11 Configuring swap (${SWAP_SIZE})"
if ! swapon --show | grep -q /swapfile; then
  if [ ! -f /swapfile ]; then
    sudo fallocate -l "$SWAP_SIZE" /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
  fi
  sudo swapon /swapfile
fi
grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
echo "vm.swappiness=${SWAP_SWAPPINESS}" | sudo tee /etc/sysctl.d/99-swap.conf >/dev/null
sudo sysctl --system >/dev/null

log "4/11 Hardening SSH (port remains 22)"
PERMIT_ROOT_LOGIN="no"
if [ "$TARGET_USER" = "root" ] && ! getent group sudo 2>/dev/null | cut -d: -f4 | tr ',' '\n' | grep -vE '^(root)?$' | grep -q .; then
  warn "No non-root sudo user detected — keeping PermitRootLogin prohibit-password to avoid locking you out."
  PERMIT_ROOT_LOGIN="prohibit-password"
fi
sudo tee /etc/ssh/sshd_config.d/00-hardening.conf >/dev/null <<SSH
PermitRootLogin ${PERMIT_ROOT_LOGIN}
PasswordAuthentication ${ALLOW_PASSWORD_LOGIN}
KbdInteractiveAuthentication no
MaxAuthTries 3
LoginGraceTime 30
SSH
sudo sshd -t
sudo systemctl restart ssh
if [ "$ALLOW_PASSWORD_LOGIN" != "no" ]; then
  warn "SSH password login is ENABLED (ALLOW_PASSWORD_LOGIN=${ALLOW_PASSWORD_LOGIN}). Use SSH keys and set ALLOW_PASSWORD_LOGIN=no when possible."
fi

log "5/11 Configuring Fail2ban"
sudo tee /etc/fail2ban/jail.d/sshd.local >/dev/null <<'F2B'
[sshd]
enabled = true
backend = systemd
maxretry = 3
findtime = 10m
bantime = 24h
F2B
sudo systemctl enable fail2ban
sudo systemctl restart fail2ban
sleep 3

log "6/11 Configuring UFW firewall (22, 80, 443)"
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw limit 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw --force enable

############################ DOCKER (IRAN-FRIENDLY) ############################
log "7/11 Installing Docker from Ubuntu repository"
if ! command -v docker >/dev/null 2>&1; then
  sudo rm -f /etc/apt/sources.list.d/docker.list /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc
  sudo apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-buildx 2>/dev/null || true
elif ! docker compose version >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-v2
fi
if ! docker buildx version >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-buildx 2>/dev/null || true
fi
sudo systemctl enable --now docker
if [ "$TARGET_USER" != "root" ]; then
  sudo usermod -aG docker "$TARGET_USER" || true
fi

log "8/11 Configuring Docker daemon (log limits + automatic registry mirrors)"
HUB_CODE=$(curl -s -o /dev/null -m 10 -w '%{http_code}' https://registry-1.docker.io/v2/ || true)
GHCR_CODE=$(curl -s -o /dev/null -m 10 -w '%{http_code}' https://ghcr.io/v2/ || true)
echo "Docker Hub HTTP code: ${HUB_CODE} | GHCR HTTP code: ${GHCR_CODE}"
GHCR_MIRROR_VAL=""
EXISTING_DAEMON_JSON="{}"
if [ -s /etc/docker/daemon.json ]; then
  EXISTING_DAEMON_JSON="$(sudo cat /etc/docker/daemon.json | jq '.' 2>/dev/null || echo '{}')"
fi
if [ "$HUB_CODE" = "401" ]; then
  printf '%s\n' "$EXISTING_DAEMON_JSON" | jq '. + {"log-driver": (.["log-driver"] // "json-file"), "log-opts": (.["log-opts"] // {"max-size": "10m", "max-file": "3"})}' | sudo tee /etc/docker/daemon.json >/dev/null
else
  warn "Docker Hub blocked or unreachable (${HUB_CODE}) -> enabling Iranian registry mirrors"
  printf '%s\n' "$EXISTING_DAEMON_JSON" | jq --argjson mirrors "$DOCKER_MIRRORS" '. + {"registry-mirrors": (((.["registry-mirrors"] // []) + $mirrors) | unique), "log-driver": (.["log-driver"] // "json-file"), "log-opts": (.["log-opts"] // {"max-size": "10m", "max-file": "3"})}' | sudo tee /etc/docker/daemon.json >/dev/null
fi
if [ "$GHCR_CODE" != "401" ] && [ "$GHCR_CODE" != "200" ]; then
  warn "GHCR unreachable or restricted (${GHCR_CODE}) -> enabling Shecan GHCR mirror (mirror-ghcr.pkg.shecan.ir)"
  GHCR_MIRROR_VAL="mirror-ghcr.pkg.shecan.ir"
  sudo mkdir -p /etc/containerd/certs.d/ghcr.io
  sudo tee /etc/containerd/certs.d/ghcr.io/hosts.toml >/dev/null <<'TOML'
server = "https://ghcr.io"

[host."https://mirror-ghcr.pkg.shecan.ir"]
  capabilities = ["pull", "resolve"]
TOML
fi
sudo systemctl restart docker
sleep 5
sudo docker network inspect "$DOCKER_NET" >/dev/null 2>&1 || sudo docker network create "$DOCKER_NET"
sudo docker pull hello-world >/dev/null 2>&1 && echo "Docker pull test OK" || warn "Docker pull test FAILED: check mirrors in /etc/docker/daemon.json"

############################ DNS + ACME CHECK ############################
log "9/11 Checking DNS records and Let's Encrypt reachability"
DNS_HOSTS=("$DOMAIN" "$PANEL_FQDN")
if [ "$INCLUDE_KUMA" = "yes" ]; then
  DNS_HOSTS+=("$KUMA_FQDN")
fi
for h in "${DNS_HOSTS[@]}"; do
  if getent hosts "$h" >/dev/null 2>&1; then
    echo "DNS OK: $h -> $(getent hosts "$h" | awk '{print $1}')"
  else
    warn "DNS for $h is not resolving yet. Add an A record (or wildcard *.${DOMAIN}) pointing to this server."
  fi
done
printf "Let's Encrypt API: "
curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://acme-v02.api.letsencrypt.org/directory || echo "FAIL"

############################ INFRA + SOKKAN ############################
log "10/11 Generating .env, Caddyfile, and installing 'sokkan' CLI"
cd "$INSTALL_DIR"
WORKSPACE_GROUP_GID="${WORKSPACE_GROUP_GID:-10001}"
mkdir -p "${INSTALL_DIR}/data/workspaces" "${INSTALL_DIR}/caddy"
sudo chgrp "$WORKSPACE_GROUP_GID" "${INSTALL_DIR}/data/workspaces" 2>/dev/null || true
sudo chmod 2775 "${INSTALL_DIR}/data/workspaces" 2>/dev/null || true

read_env_file_value() {
  local key="$1" raw=""
  if [ -f .env ]; then
    raw="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" .env 2>/dev/null | tail -n 1 | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${key}=//" || true)"
  fi
  raw="${raw%$'\r'}"
  if [ "${#raw}" -ge 2 ]; then
    case "$raw" in
      \"*\") raw="${raw:1:${#raw}-2}" ;;
      \'*\') raw="${raw:1:${#raw}-2}" ;;
    esac
  fi
  printf '%s' "$raw"
}

upsert_env_key() {
  local key="$1" value="$2" tmp rc=0
  touch .env
  tmp="$(mktemp "${INSTALL_DIR}/.env.tmp.XXXXXX")"
  set +e
  grep -vE "^[[:space:]]*(export[[:space:]]+)?${key}=" .env > "$tmp"
  rc=$?
  set -e
  if [ "$rc" -gt 1 ]; then
    rm -f "$tmp"
    echo "Error: failed to rewrite .env safely." >&2
    exit 1
  fi
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" .env
}

ensure_env_default() {
  local key="$1" value="$2"
  if ! grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=" .env; then
    upsert_env_key "$key" "$value"
    echo "[+] Added missing .env key: ${key}"
  fi
}

ensure_secret_key() {
  local key="$1" current generated
  current="$(read_env_file_value "$key")"
  if [ -z "$current" ]; then
    generated="$(openssl rand -hex 32)"
    upsert_env_key "$key" "$generated"
    echo "[+] Generated missing ${key} in .env"
  fi
}

if [ ! -f "${INSTALL_DIR}/.env" ]; then
  umask 077
  SESSION_SECRET="$(openssl rand -hex 32)"
  DATA_ENCRYPTION_KEY="$(openssl rand -hex 32)"
  cat <<EOF > "${INSTALL_DIR}/.env"
NODE_ENV=production
PORT=${PANEL_PORT}
SESSION_SECRET=${SESSION_SECRET}
DATA_ENCRYPTION_KEY=${DATA_ENCRYPTION_KEY}
DATA_DIR=/app/data
WORKSPACES_DIR=/app/data/workspaces
WORKSPACE_GROUP_GID=${WORKSPACE_GROUP_GID}
TRUST_PROXY=loopback,uniquelocal
ALLOW_CROSS_SITE_IFRAME=false
DOCKER_NETWORK=${DOCKER_NET}
CADDYFILE_PATH=/etc/caddy/Caddyfile
CADDY_ADMIN_URL=
CADDY_CONTAINER_NAME=caddy
GHCR_MIRROR=${GHCR_MIRROR_VAL}
EOF
  chmod 600 "${INSTALL_DIR}/.env"
  echo "Created .env with secure random keys."
else
  echo "Existing .env preserved; checking required keys..."
  ensure_env_default "PORT" "${PANEL_PORT}"
  ensure_env_default "DATA_DIR" "/app/data"
  ensure_env_default "WORKSPACES_DIR" "/app/data/workspaces"
  ensure_env_default "DOCKER_NETWORK" "${DOCKER_NET}"
  ensure_env_default "CADDY_CONTAINER_NAME" "caddy"
  ensure_env_default "WORKSPACE_GROUP_GID" "${WORKSPACE_GROUP_GID}"
  ensure_env_default "TRUST_PROXY" "loopback,uniquelocal"
  ensure_env_default "ALLOW_CROSS_SITE_IFRAME" "false"
  ensure_env_default "GHCR_MIRROR" "${GHCR_MIRROR_VAL}"
  ensure_secret_key "SESSION_SECRET"
  ensure_secret_key "DATA_ENCRYPTION_KEY"
  chmod 600 "${INSTALL_DIR}/.env"
fi
if [ "$(read_env_file_value SESSION_SECRET)" = "$(read_env_file_value DATA_ENCRYPTION_KEY)" ]; then
  echo "Error: SESSION_SECRET and DATA_ENCRYPTION_KEY must be different." >&2
  exit 1
fi
for secret_key in SESSION_SECRET DATA_ENCRYPTION_KEY; do
  secret_val="$(read_env_file_value "$secret_key")"
  if [ "${#secret_val}" -lt 16 ]; then
    echo "Error: ${secret_key} must be at least 16 characters." >&2
    exit 1
  fi
done
ENV_PORT="$(read_env_file_value PORT)"
if [ -n "$ENV_PORT" ] && [[ "$ENV_PORT" =~ ^[0-9]+$ ]]; then
  PANEL_PORT="$ENV_PORT"
fi

GENERATED_PASS="no"
BASIC_AUTH_HASH=""
if [ ! -f "${INSTALL_DIR}/caddy/Caddyfile" ]; then
  if [ -z "${BASIC_AUTH_PASS:-}" ] && [ -t 0 ]; then
    echo "Enter Caddy Basic Auth password (Layer 1 protection for Sokkan panel):"
    read -rsp "Password (leave empty to auto-generate): " PASS1; echo
    if [ -n "$PASS1" ]; then
      read -rsp "Repeat password: " PASS2; echo
      [ "$PASS1" = "$PASS2" ] || { echo "Error: Passwords do not match."; exit 1; }
      BASIC_AUTH_PASS="$PASS1"
      unset PASS1 PASS2
    fi
  fi
  if [ -z "${BASIC_AUTH_PASS:-}" ]; then
    BASIC_AUTH_PASS="$(openssl rand -hex 8)"
    GENERATED_PASS="yes"
  fi

  echo "Generating bcrypt hash via caddy:2..."
  BASIC_AUTH_HASH="$(printf '%s\n%s\n' "$BASIC_AUTH_PASS" "$BASIC_AUTH_PASS" | sudo docker run --rm -i "${CADDY_IMAGE}" caddy hash-password)"

  {
    printf '{\n'
    if [ -n "$CADDY_EMAIL" ]; then
      printf '  email %s\n' "$CADDY_EMAIL"
    fi
    printf '  admin 127.0.0.1:2019\n'
    printf '}\n\n'

    printf '%s {\n' "$PANEL_FQDN"
    printf '  encode zstd gzip\n\n'
    printf '  handle /api/webhooks/* {\n'
    printf '    reverse_proxy sokkan-panel:%s\n' "$PANEL_PORT"
    printf '  }\n\n'
    printf '  handle /api/health {\n'
    printf '    reverse_proxy sokkan-panel:%s\n' "$PANEL_PORT"
    printf '  }\n\n'
    printf '  handle {\n'
    printf '    basic_auth {\n'
    printf '      %s %s\n' "$BASIC_AUTH_USER" "$BASIC_AUTH_HASH"
    printf '    }\n'
    printf '    reverse_proxy sokkan-panel:%s {\n' "$PANEL_PORT"
    printf '      header_up X-Forwarded-User {http.auth.user.id}\n'
    printf '    }\n'
    printf '  }\n'
    printf '}\n\n'

    if [ "$INCLUDE_KUMA" = "yes" ]; then
      printf '%s {\n' "$KUMA_FQDN"
      printf '  basic_auth {\n'
      printf '    %s %s\n' "$BASIC_AUTH_USER" "$BASIC_AUTH_HASH"
      printf '  }\n'
      printf '  reverse_proxy kuma:3001\n'
      printf '}\n\n'
    fi

    printf '# BEGIN MANAGED ROUTES\n'
    printf '# Sokkan managed project and service routes are injected here automatically\n'
    printf '# END MANAGED ROUTES\n'
  } > "${INSTALL_DIR}/caddy/Caddyfile"
  echo "Created caddy/Caddyfile with Basic Auth."
else
  echo "Existing caddy/Caddyfile preserved."
  if [ "$INCLUDE_KUMA" = "yes" ] && ! grep -qF "${KUMA_FQDN} {" "${INSTALL_DIR}/caddy/Caddyfile" 2>/dev/null; then
    warn "Uptime Kuma is enabled but '${KUMA_FQDN}' block is missing in existing Caddyfile. Add it manually (reverse_proxy kuma:3001) and run: sokkan reload-caddy"
  fi
  if [ "$INCLUDE_KUMA" != "yes" ] && [ -n "${KUMA_FQDN:-}" ] && grep -qF "${KUMA_FQDN} {" "${INSTALL_DIR}/caddy/Caddyfile" 2>/dev/null; then
    warn "Existing Caddyfile still contains the '${KUMA_FQDN}' block while Uptime Kuma is disabled; remove it manually if you no longer need Kuma."
  fi
fi

# Install global 'sokkan' CLI command
if [ -f "${INSTALL_DIR}/bin/sokkan" ]; then
  chmod +x "${INSTALL_DIR}/bin/sokkan"
  sudo ln -sf "${INSTALL_DIR}/bin/sokkan" /usr/local/bin/sokkan
  echo "Installed global CLI command: /usr/local/bin/sokkan"
fi

# Fix directory ownership back to normal user
if [ "$TARGET_USER" != "root" ]; then
  sudo chown "${TARGET_USER}:${TARGET_USER}" "$INSTALL_DIR"
  sudo find "$INSTALL_DIR" -mindepth 1 -maxdepth 1 ! -name data -exec chown -R "${TARGET_USER}:${TARGET_USER}" {} + 2>/dev/null || true
  sudo chown "${TARGET_USER}:${TARGET_USER}" "${INSTALL_DIR}/data" 2>/dev/null || true
  if [ -d "${INSTALL_DIR}/data/workspaces" ]; then
    sudo chown "${TARGET_USER}" "${INSTALL_DIR}/data/workspaces" 2>/dev/null || true
    sudo chgrp "$WORKSPACE_GROUP_GID" "${INSTALL_DIR}/data/workspaces" 2>/dev/null || true
    sudo chmod 2775 "${INSTALL_DIR}/data/workspaces" 2>/dev/null || true
  fi
fi

log "11/11 Validating Caddyfile and starting stack (Caddy + Sokkan)"
sudo docker compose config -q && echo "docker-compose.yml OK"
if ! sudo docker run --rm -v "${INSTALL_DIR}/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" "${CADDY_IMAGE}" \
  caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  warn "Caddyfile validation failed!"
  exit 1
fi
echo "Caddyfile OK"

remove_env_key() {
  local key="$1" tmp rc=0
  tmp="$(mktemp "${INSTALL_DIR}/.env.tmp.XXXXXX")"
  set +e
  grep -vE "^[[:space:]]*(export[[:space:]]+)?${key}=" .env > "$tmp"
  rc=$?
  set -e
  if [ "$rc" -gt 1 ]; then
    rm -f "$tmp"
    echo "Error: failed to rewrite .env safely." >&2
    exit 1
  fi
  chmod 600 "$tmp"
  mv "$tmp" .env
}

PROFILE_ARGS=()
ACTIVE_PROFILES=""
if [ "$INCLUDE_KUMA" = "yes" ]; then
  PROFILE_ARGS+=(--profile kuma)
  ACTIVE_PROFILES="kuma"
fi
EXISTING_PROFILES="$(read_env_file_value COMPOSE_PROFILES)"
CLEAN_PROFILES=""
IFS=',' read -ra PROFILE_PARTS <<< "$EXISTING_PROFILES"
for p in "${PROFILE_PARTS[@]}"; do
  p="${p// /}"
  case "$p" in
    ""|beszel|agent|kuma) ;;
    *) CLEAN_PROFILES="${CLEAN_PROFILES:+${CLEAN_PROFILES},}$p" ;;
  esac
done
MERGED_PROFILES="${CLEAN_PROFILES}"
if [ -n "$ACTIVE_PROFILES" ]; then
  MERGED_PROFILES="${MERGED_PROFILES:+${MERGED_PROFILES},}${ACTIVE_PROFILES}"
fi
if [ -n "$MERGED_PROFILES" ]; then
  if [ "$MERGED_PROFILES" != "$EXISTING_PROFILES" ]; then
    upsert_env_key "COMPOSE_PROFILES" "$MERGED_PROFILES"
  fi
elif grep -q '^COMPOSE_PROFILES=' .env; then
  remove_env_key "COMPOSE_PROFILES"
fi
if [ "$TARGET_USER" != "root" ] && [ -e "${INSTALL_DIR}/.env" ]; then
  sudo chown "${TARGET_USER}:${TARGET_USER}" "${INSTALL_DIR}/.env"
fi

sudo docker compose "${PROFILE_ARGS[@]}" up -d --build --remove-orphans

HEALTH_OK="no"
echo "Waiting for Sokkan health check..."
for i in $(seq 1 25); do
  if curl -fsS "http://127.0.0.1:${PANEL_PORT}/api/health" >/dev/null 2>&1; then
    echo "Sokkan is UP and healthy!"
    HEALTH_OK="yes"
    break
  fi
  sleep 2
done
if [ "$HEALTH_OK" != "yes" ]; then
  warn "Sokkan did not become healthy at http://127.0.0.1:${PANEL_PORT}/api/health"
  sudo docker compose ps || true
  sudo docker compose logs --tail 80 sokkan-panel || true
  exit 1
fi

sudo docker compose ps

log "Done!"
cat <<EOM

NEXT STEPS
 1. Log out/in once so the 'docker' group applies to ${TARGET_USER}.
 2. Open Sokkan PaaS Panel:     https://${PANEL_FQDN}
      - Layer 1 (Caddy Basic Auth): user=${BASIC_AUTH_USER} $([ "$GENERATED_PASS" = "yes" ] && echo "pass=${BASIC_AUTH_PASS}" || echo "(your chosen password)")
      - Layer 2 (Admin Login): set your Sokkan admin password on first visit.
      - Note: /api/webhooks/* bypasses Basic Auth so GitHub Webhooks work cleanly.
 3. Useful CLI commands:
      sokkan status          sokkan logs          sokkan update
      sokkan reload-caddy    sokkan prune         sokkan doctor
EOM

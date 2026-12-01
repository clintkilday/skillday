#!/usr/bin/env bash
# Install or update Wildstack on a Debian server (run as root or with sudo).
#
#   First install and every update — same command:
#     curl -fsSL https://raw.githubusercontent.com/clintkilday/skillday/ccr-dc9d88c3-e827fn/wildstack/deploy/install.sh | sudo bash
#
# Options (environment variables):
#   BRANCH=...          git branch to deploy (default below)
#   INSTALL_DIR=...     where the code is checked out (default /opt/skillday)
#   WILDSTACK_PORT=...  host port for Nginx Proxy Manager to forward to (default 3000)
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/clintkilday/skillday.git}"
BRANCH="${BRANCH:-ccr-dc9d88c3-e827fn}"
INSTALL_DIR="${INSTALL_DIR:-/opt/skillday}"
PORT="${WILDSTACK_PORT:-3000}"

say() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root, e.g.: curl -fsSL <url> | sudo bash" >&2
  exit 1
fi
if ! grep -qi debian /etc/os-release; then
  echo "This script is written for Debian. Install Docker manually, then run 'docker compose up -d --build' in wildstack/." >&2
  exit 1
fi

# ---- Docker (official repository) ----
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
else
  say "Docker already installed: $(docker --version)"
fi

command -v git >/dev/null 2>&1 || { say "Installing git"; apt-get install -y git; }

# ---- Code ----
if [ -d "$INSTALL_DIR/.git" ]; then
  say "Updating code in $INSTALL_DIR ($BRANCH)"
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout -B "$BRANCH" FETCH_HEAD
else
  say "Downloading code to $INSTALL_DIR ($BRANCH)"
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR/wildstack"
if [ ! -f .env ]; then
  echo "WILDSTACK_PORT=$PORT" > .env
fi

# ---- Short update command for next time: sudo wildstack-update ----
cat > /usr/local/bin/wildstack-update <<UPD
#!/usr/bin/env bash
# Update Wildstack to the latest version (keeps all accounts and settings).
curl -fsSL "https://raw.githubusercontent.com/clintkilday/skillday/$BRANCH/wildstack/deploy/install.sh" | INSTALL_DIR="$INSTALL_DIR" BRANCH="$BRANCH" bash
UPD
chmod 755 /usr/local/bin/wildstack-update

# ---- Backups and watchdog ----
# Nightly backup of all game data to /var/backups/wildstack (14 kept), plus a check every 5 minutes
# that restarts the game (and alerts, if ALERT_WEBHOOK_URL is set in .env) when it stops answering.
command -v cron >/dev/null 2>&1 || { say "Installing cron"; apt-get install -y cron; systemctl enable --now cron; }
for s in backup restore watchdog; do install -m 755 "deploy/wildstack-$s.sh" "/usr/local/bin/wildstack-$s"; done
cat > /etc/cron.d/wildstack <<CRON
# Wildstack: nightly data backup and a health check every 5 minutes (installed by install.sh)
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root /usr/local/bin/wildstack-backup >> /var/log/wildstack-backup.log 2>&1
*/5 * * * * root APP_DIR="$INSTALL_DIR/wildstack" /usr/local/bin/wildstack-watchdog
CRON
chmod 644 /etc/cron.d/wildstack

# Back up the current data before updating (skipped on a first install).
if docker inspect wildstack >/dev/null 2>&1; then
  say "Backing up game data before the update"
  /usr/local/bin/wildstack-backup pre-update || echo "Backup failed; continuing with the update." >&2
fi

# ---- Build & start ----
say "Building and starting Wildstack"
mkdir -p /var/lib/wildstack-watchdog && touch /var/lib/wildstack-watchdog/updating
trap 'rm -f /var/lib/wildstack-watchdog/updating' EXIT
GIT_COMMIT="$(git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || true)" docker compose up -d --build --remove-orphans
docker image prune -f >/dev/null 2>&1 || true

say "Waiting for the game to come up"
HOST_PORT="$(grep -E '^WILDSTACK_PORT=' .env | cut -d= -f2)"
HOST_PORT="${HOST_PORT:-3000}"
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${HOST_PORT}/healthz" >/dev/null 2>&1; then
    IP="$(hostname -I | awk '{print $1}')"
    say "Wildstack is running! $(curl -fsS "http://127.0.0.1:${HOST_PORT}/version.json" 2>/dev/null)"
    cat <<EOF

  Local test:  http://${IP}:${HOST_PORT}

  In Nginx Proxy Manager, add a Proxy Host:
    Scheme: http    Forward Hostname/IP: ${IP}    Forward Port: ${HOST_PORT}
    [x] Websockets Support   [x] Block Common Exploits
    SSL tab: request a Let's Encrypt certificate, enable Force SSL.

  Update later: sudo wildstack-update
  Backups:      /var/backups/wildstack (nightly, 14 kept). Restore: sudo wildstack-restore
  Alerts:       set ALERT_WEBHOOK_URL in ${INSTALL_DIR}/wildstack/.env (Discord, Slack or ntfy)
  Logs:         cd ${INSTALL_DIR}/wildstack && docker compose logs -f
EOF
    exit 0
  fi
  sleep 2
done

echo "Wildstack didn't respond on port ${HOST_PORT}. Check: cd ${INSTALL_DIR}/wildstack && docker compose logs" >&2
exit 1

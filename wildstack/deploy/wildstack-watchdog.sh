#!/usr/bin/env bash
# Checks the game is answering. Run every 5 minutes by cron (installed as /usr/local/bin/wildstack-watchdog).
# After two failed checks in a row it restarts the game and, if ALERT_WEBHOOK_URL is set in the
# Wildstack .env file, posts an alert (Discord, Slack or ntfy). It also says when the game is back.
set -uo pipefail

APP_DIR="${APP_DIR:-/opt/skillday/wildstack}"
STATE="/var/lib/wildstack-watchdog"
mkdir -p "$STATE"

env_get() { grep -E "^$1=" "$APP_DIR/.env" 2>/dev/null | tail -n1 | cut -d= -f2-; }
PORT="$(env_get WILDSTACK_PORT)"; PORT="${PORT:-3000}"
HOOK="$(env_get ALERT_WEBHOOK_URL)"

alert() {
  [ -n "$HOOK" ] || return 0
  if [[ "$HOOK" == *ntfy* ]]; then
    curl -fsS -m 10 -H "Title: Wildstack" -d "$1" "$HOOK" >/dev/null 2>&1 || true
  else
    curl -fsS -m 10 -H 'Content-Type: application/json' \
      -d "{\"content\":\"$1\",\"text\":\"$1\"}" "$HOOK" >/dev/null 2>&1 || true
  fi
}

# Don't interfere while an update is rebuilding the game (unless that update crashed hours ago).
if [ -f "$STATE/updating" ] && [ -z "$(find "$STATE/updating" -mmin +30 2>/dev/null)" ]; then exit 0; fi

if curl -fsS -m 10 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
  if [ -f "$STATE/down" ]; then
    rm -f "$STATE/down"
    alert "✅ Wildstack is back up on $(hostname)."
  fi
  rm -f "$STATE/fails"
  exit 0
fi

FAILS=$(( $(cat "$STATE/fails" 2>/dev/null || echo 0) + 1 ))
echo "$FAILS" > "$STATE/fails"
if [ "$FAILS" -ge 2 ] && [ ! -f "$STATE/down" ]; then
  touch "$STATE/down"
  alert "🚨 Wildstack isn't responding on $(hostname). Restarting it now."
  (cd "$APP_DIR" && docker compose restart) >/dev/null 2>&1 || true
fi

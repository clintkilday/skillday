#!/usr/bin/env bash
# Back up all Wildstack data (accounts, avatar photos and the game's own daily backups) from the
# running container to /var/backups/wildstack, keeping the newest 14. Installed as
# /usr/local/bin/wildstack-backup and run nightly by cron (and before every update).
#
#   sudo wildstack-backup            # make a backup now
#   sudo wildstack-backup pre-update # same, with a label in the file name
set -euo pipefail

DEST="${BACKUP_DIR:-/var/backups/wildstack}"
KEEP="${BACKUP_KEEP:-14}"
CONTAINER="${CONTAINER:-wildstack}"
LABEL="${1:-}"

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  echo "No '$CONTAINER' container yet; nothing to back up."
  exit 0
fi

mkdir -p "$DEST"
chmod 700 "$DEST"
STAMP="$(date +%Y-%m-%d_%H%M)"
FILE="$DEST/wildstack-${STAMP}${LABEL:+-$LABEL}.tar.gz"
TMP="$FILE.tmp"

# docker cp streams /data as a tar archive (works whether the container is running or stopped).
docker cp "$CONTAINER":/data - | gzip -6 > "$TMP"
gzip -t "$TMP"
mv "$TMP" "$FILE"
chmod 600 "$FILE"

# Keep the newest $KEEP backups.
ls -1t "$DEST"/wildstack-*.tar.gz 2>/dev/null | tail -n +"$((KEEP + 1))" | xargs -r rm -f

echo "Backed up to $FILE ($(du -h "$FILE" | cut -f1))"

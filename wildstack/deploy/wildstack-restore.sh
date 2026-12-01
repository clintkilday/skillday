#!/usr/bin/env bash
# Restore Wildstack data from a backup made by wildstack-backup. Installed as /usr/local/bin/wildstack-restore.
#
#   sudo wildstack-restore                                    # list backups
#   sudo wildstack-restore /var/backups/wildstack/wildstack-2026-12-01_0317.tar.gz
#
# The current data is backed up first (labelled "before-restore"), so a restore can be undone.
set -euo pipefail

DEST="${BACKUP_DIR:-/var/backups/wildstack}"
CONTAINER="${CONTAINER:-wildstack}"
FILE="${1:-}"

if [ -z "$FILE" ]; then
  echo "Backups in $DEST (newest first):"
  ls -1t "$DEST"/wildstack-*.tar.gz 2>/dev/null || echo "  (none)"
  echo
  echo "Restore one with: sudo wildstack-restore <file>"
  exit 0
fi
[ -f "$FILE" ] || { echo "No such file: $FILE" >&2; exit 1; }
gzip -t "$FILE"

read -r -p "Replace ALL current Wildstack data with $(basename "$FILE")? Type yes: " ok
[ "$ok" = "yes" ] || { echo "Cancelled."; exit 1; }

wildstack-backup before-restore
echo "Stopping the game..."
docker stop "$CONTAINER" >/dev/null
# Clear the old data, then copy the backup in (the archive holds a top-level "data" folder).
docker run --rm --volumes-from "$CONTAINER" alpine:3.20 sh -c 'rm -rf /data/* /data/.[!.]* 2>/dev/null; true'
gunzip -c "$FILE" | docker cp -a - "$CONTAINER":/
docker start "$CONTAINER" >/dev/null
echo "Restored $(basename "$FILE") and restarted the game."

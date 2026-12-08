#!/usr/bin/env bash
# Nightly off-server copy of every uploaded file (photos, voice notes, gallery).
# Needs rclone and RCLONE_REMOTE (for example b2:my-bucket/petal-uploads).
# On success it writes the time to <uploads>/.backup-ok, which the app shows
# to the owner as "Photos last backed up". On any failure it leaves that file alone.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPLOADS_DIR="${UPLOADS_DIR:-$SCRIPT_DIR/../uploads}"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

if [ -z "${RCLONE_REMOTE:-}" ]; then
  log "Backup not started: RCLONE_REMOTE is not set. Set it to your remote, for example b2:my-bucket/petal-uploads." >&2
  exit 1
fi

if [ ! -d "$UPLOADS_DIR" ]; then
  log "Backup not started: the uploads folder '$UPLOADS_DIR' does not exist." >&2
  exit 1
fi

log "Backing up '$UPLOADS_DIR' to '$RCLONE_REMOTE'..."
rclone sync "$UPLOADS_DIR" "$RCLONE_REMOTE" --exclude ".backup-ok"

date -u +%Y-%m-%dT%H:%M:%SZ > "$UPLOADS_DIR/.backup-ok"
log "Backup finished. Stamp written."

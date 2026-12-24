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

# Sync makes the remote an exact mirror, so an empty or wrong source (new server
# before restore, failed mount, typo in UPLOADS_DIR) would delete the whole backup.
if [ -z "$(find "$UPLOADS_DIR" -type f ! -name .backup-ok -print -quit)" ]; then
  log "Backup not started: '$UPLOADS_DIR' has no files in it. Refusing, so the copy already off the server is not wiped." >&2
  exit 1
fi

# Files the server deleted on purpose (owner "delete for good") are counted in
# .backup-allow-deletes. Allow that many extra remote deletes this run.
ALLOW_FILE="$UPLOADS_DIR/.backup-allow-deletes"
read_allow() {
  local v=""
  if [ -f "$ALLOW_FILE" ]; then v="$(tr -dc '0-9' < "$ALLOW_FILE" 2>/dev/null || true)"; fi
  v="${v:0:9}"
  echo $((10#${v:-0}))
}
N="$(read_allow)"

log "Backing up '$UPLOADS_DIR' to '$RCLONE_REMOTE' (allowing $((1000 + N)) deletes)..."
# gallery/tmp/ holds raw uploads mid-processing; they are never worth a copy.
# --max-delete is a second guard: if a sync would remove more than 1000 remote
# files (plus the deliberate ones counted above), rclone stops with an error,
# so no stamp is written.
# gallery/wm holds watermarked copies (pictures, videos, and the per-viewer daily
# copies in gallery/wm/stamp/) that are rebuilt on demand, so none are backed up
rclone sync "$UPLOADS_DIR" "$RCLONE_REMOTE" --exclude ".backup-ok" --exclude ".backup-allow-deletes" --exclude "gallery/tmp/**" --exclude "gallery/wm/**" --max-delete $((1000 + N))

# Take off what this run used. Re-read, so deletes made during the sync stay.
if [ -f "$ALLOW_FILE" ]; then
  CUR="$(read_allow)"
  NEW=$((CUR - N))
  if [ "$NEW" -lt 0 ]; then NEW=0; fi
  echo "$NEW" > "$ALLOW_FILE"
fi

date -u +%Y-%m-%dT%H:%M:%SZ > "$UPLOADS_DIR/.backup-ok"
log "Backup finished. Stamp written."

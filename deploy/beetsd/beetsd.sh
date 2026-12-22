#!/usr/bin/env bash
# Beets live worker.
#
# Keeps the single Beets library (/beets/config/library.db) in step with the
# one music tree (/mnt/music), forever, at low CPU/IO priority:
#
#   1. New music only. Compares the audio folders on disk with the folders
#      already in the library and imports just the difference. It never walks
#      every file through the tagger again, and it never copies or moves.
#   2. Gap-fill. Retags a small batch of albums that still have no MusicBrainz
#      release id, using the same providers Beets uses for normal imports
#      (MusicBrainz, Discogs, Deezer, Bandcamp, Beatport, Spotify).
#   3. Housekeeping. A whole-library `beet update` once a day, to pick up tag
#      edits made outside Beets.
#
# Tags are written in place (config import.write: yes). A folder that fails to
# import is retried after 7 days, so a bad folder cannot spin every cycle.
set -u

CONFIG=/beets/config/config.yaml
LIB=/beets/config/library.db
LOG=/beets/config/beetsd.log
ATTEMPTED=/beets/config/beetsd-attempted.tsv
GAP_ATTEMPTED=/beets/config/beetsd-gapfill-attempted.tsv
BEET=/usr/local/bin/beet
CYCLE_SLEEP="${BEETS_CYCLE_SLEEP:-1800}"    # 30 min between cycles
GAPFILL_BATCH="${BEETS_GAPFILL_BATCH:-15}"  # albums retagged per cycle
MAX_NEW_DIRS="${BEETS_MAX_NEW_DIRS:-500}"   # safety: refuse an implausibly large batch
RETRY_AFTER=$((7 * 24 * 3600))              # retry failed folders weekly
MAX_LOG_BYTES=$((10 * 1024 * 1024))

log() { printf '[%s] %s\n' "$(date -Is)" "$*" >>"$LOG"; }

rotate() {
  if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt "$MAX_LOG_BYTES" ]; then
    mv -f "$LOG" "$LOG.1"
    : >"$LOG"
  fi
}

beet_() { nice -n 19 ionice -c 3 "$BEET" -c "$CONFIG" "$@"; }

# The gap-fill overlay sets duplicate_action: merge so re-imported albums
# merge into the library instead of prompting (overlays apply in order, so
# this one must come before the main config).
GAP_OVERLAY=/beets/config/gapfill-overlay.yaml
mkdir -p /beets/config
cat > "$GAP_OVERLAY" <<'GAPYAML'
import:
  duplicate_action: merge
GAPYAML

beet_gap_() { nice -n 19 ionice -c 3 "$BEET" -c "$GAP_OVERLAY" -c "$CONFIG" "$@"; }

# Drive the interactive prompts of a gap-fill import (selection menu -> "1",
# Apply menu -> "a") on a pty.
GAP_DRIVER=/beetsd/gapfill-import.py

audio_dirs() {
  # Skip every hidden path (includes the old share mirror, shared links and
  # Trash) and the clean-version quarantine. Nothing there is library music.
  find /mnt/music \
    \( -path '*/.*' -o -path '/mnt/music/quarantine-clean' -o -path '/mnt/music/quarantine-clean/*' \) -prune -o \
    -type f \
    \( -iname '*.mp3' -o -iname '*.flac' -o -iname '*.m4a' -o -iname '*.aac' \
       -o -iname '*.ogg' -o -iname '*.opus' -o -iname '*.wav' -o -iname '*.aiff' \
       -o -iname '*.ape' -o -iname '*.wv' \) \
    -printf '%h\n' 2>/dev/null | sort -u
}

rotate
log "beetsd starting pid=$$"

until [ -s "$LIB" ]; do
  log "waiting for $LIB"
  sleep 5
done

if [ ! -f "$LIB.beetsd-backup" ] || [ "$LIB" -nt "$LIB.beetsd-backup" ]; then
  cp -f "$LIB" "$LIB.beetsd-backup" 2>/dev/null || true
fi
: >>"$ATTEMPTED"
: >>"$GAP_ATTEMPTED"

cycle=0
while true; do
  cycle=$((cycle + 1))
  rotate
  now=$(date +%s)
  work=$(mktemp -d)
  log "cycle $cycle start"

  # 1) New folders = audio folders on disk that the library does not know yet.
  beet_ ls -f '$path' 2>/dev/null |
    while IFS= read -r item_path; do
      [ -n "$item_path" ] && dirname "$item_path"
    done | sort -u >"$work/known"
  audio_dirs >"$work/disk"
  comm -23 "$work/disk" "$work/known" >"$work/unseen"

  # Do not retry a folder that failed in the last week.
  awk -F'\t' -v cutoff=$((now - RETRY_AFTER)) '$2 >= cutoff' "$ATTEMPTED" |
    cut -f1 | sort -u >"$work/recent"
  comm -23 "$work/unseen" "$work/recent" >"$work/new"

  n_new=$(wc -l <"$work/new")
  n_unseen=$(wc -l <"$work/unseen")
  log "cycle $cycle: $n_new new folder(s), $n_unseen unseen"
  if [ "$n_new" -gt "$MAX_NEW_DIRS" ]; then
    # A mirror, a bind mount or a wrong root would show up as a huge batch.
    log "cycle $cycle: REFUSING $n_new new folders (limit $MAX_NEW_DIRS); check the tree before importing"
  else
    while IFS= read -r folder; do
      [ -n "$folder" ] || continue
      log "cycle $cycle: import $folder"
      beet_ import -q -C "$folder" >>"$LOG" 2>&1
      printf '%s\t%s\n' "$folder" "$now" >>"$ATTEMPTED"
    done <"$work/new"
  fi

  # Keep only recent attempts.
  awk -F'\t' -v cutoff=$((now - RETRY_AFTER)) '$2 >= cutoff' "$ATTEMPTED" >"$ATTEMPTED.tmp" \
    && mv -f "$ATTEMPTED.tmp" "$ATTEMPTED"

  # 2) Gap-fill: retag albums that still have no MusicBrainz release id, but
  # skip any album attempted in the last week so the batch keeps moving.
  awk -F'\t' -v cutoff=$((now - RETRY_AFTER)) '$2 >= cutoff' "$GAP_ATTEMPTED" |
    cut -f1 | sort -u >"$work/gap-recent"
  mapfile -t gap_ids < <(
    beet_ ls -a -f '$id' 'mb_albumid::^$' 2>/dev/null | sort -u |
      comm -23 - "$work/gap-recent" | head -n "$GAPFILL_BATCH"
  )
  if [ "${#gap_ids[@]}" -gt 0 ]; then
    log "cycle $cycle: gap-fill ${#gap_ids[@]} album(s)"
    for id in "${gap_ids[@]}"; do
      [ -n "$id" ] || continue
      log "cycle $cycle: retag album_id=$id"
      python3 "$GAP_DRIVER" nice -n 19 ionice -c 3 "$BEET" -c "$GAP_OVERLAY" -c "$CONFIG" import -L -I "album_id::^${id}\$" >>"$LOG" 2>&1
      printf '%s\t%s\n' "$id" "$now" >>"$GAP_ATTEMPTED"
      sleep 5
    done
  else
    log "cycle $cycle: no un-attempted albums missing mb_albumid"
  fi
  awk -F'\t' -v cutoff=$((now - RETRY_AFTER)) '$2 >= cutoff' "$GAP_ATTEMPTED" >"$GAP_ATTEMPTED.tmp" \
    && mv -f "$GAP_ATTEMPTED.tmp" "$GAP_ATTEMPTED"
  rm -rf "$work"

  # 3) Once a day, re-read tags changed outside Beets.
  if [ $((cycle % 48)) -eq 1 ]; then
    log "cycle $cycle: daily update"
    beet_ update >>"$LOG" 2>&1
  fi

  log "cycle $cycle done; sleeping ${CYCLE_SLEEP}s"
  sleep "$CYCLE_SLEEP"
done

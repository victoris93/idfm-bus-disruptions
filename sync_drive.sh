#!/usr/bin/env bash
# Copy the data to or from Google Drive with rclone. Only raw/snapshots/, history/ and
# static/ travel; the rest of data/ is rebuilt from them.
#   ./sync_drive.sh up         copy data/ to Drive
#   ./sync_drive.sh down       copy everything from Drive to data/
#   ./sync_drive.sh down-run   what one "Collect" run needs: history/, static/ and the
#                              snapshots of the last 2 days (to catch any that a failed
#                              run saved but did not add to the history)
# Files are never deleted, and a file is never replaced by an older copy (--update), so
# a stale laptop cannot overwrite a newer history. The Drive folder is
# $IDFM_DRIVE, by default gdrive:idfm-bus-disruptions.
set -euo pipefail
cd "$(dirname "$0")"
data_dir="${IDFM_DATA_DIR:-data}"
drive="${IDFM_DRIVE:-gdrive:idfm-bus-disruptions}"
copy=(rclone copy --update --fast-list --transfers 8)
everything=(--include "raw/snapshots/**" --include "history/**" --include "static/**")
case "${1:-}" in
  up) "${copy[@]}" "${everything[@]}" "$data_dir" "$drive" ;;
  down) "${copy[@]}" "${everything[@]}" "$drive" "$data_dir" ;;
  down-run)
    "${copy[@]}" --include "history/**" --include "static/**" "$drive" "$data_dir"
    "${copy[@]}" --max-age 2d "$drive/raw/snapshots" "$data_dir/raw/snapshots"
    ;;
  *) echo "usage: $0 up|down|down-run" >&2; exit 2 ;;
esac

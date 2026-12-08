#!/usr/bin/env bash
# Sign rclone in to Google Drive again and give the new sign-in to the workflows.
# The Google app behind it stays in "Testing", where Google ends each sign-in after
# 7 days: run this once a week (the runs fail with "invalid_grant" when it is late).
# Needs rclone's "gdrive" remote and gh signed in (see migration_guide.md).
set -euo pipefail
repo="victoris93/idfm-bus-disruptions"
rclone config reconnect gdrive:
for key in client_id client_secret token; do
  name="RCLONE_CONFIG_GDRIVE_$(echo "$key" | tr a-z A-Z)"
  rclone config show gdrive | sed -n "s/^$key = //p" | gh secret set "$name" --repo "$repo"
done
rclone lsd gdrive: > /dev/null
echo "Drive sign-in renewed; the next run uses it. Renew again by $(date -v+6d '+%a %d %b' 2>/dev/null || date -d '+6 days' '+%a %d %b')."

#!/usr/bin/env bash
# Sign rclone in to Google Drive again and give the new sign-in to the workflows.
# The Google app behind it stays in "Testing", where Google ends each sign-in after
# 7 days: run this once a week (the runs fail with "invalid_grant" when it is late).
# Needs rclone's "gdrive" remote and gh signed in (see migration_guide.md).
set -euo pipefail
repo="victoris93/idfm-bus-disruptions"
cd "$(dirname "$0")"
rclone config reconnect gdrive:
# Keep the Drive sign-in in .env (git-ignored) next to PRIM_API_KEY, then give GitHub
# every secret in .env at once.
touch .env
sed -i.bak -e 's/^export //' -e '/^RCLONE_CONFIG_GDRIVE_/d' .env && rm .env.bak
# A last line without a newline would swallow the first line added below.
[ -z "$(tail -c1 .env)" ] || echo >> .env
for key in client_id client_secret token; do
  value="$(rclone config show gdrive | sed -n "s/^$key = //p")"
  echo "RCLONE_CONFIG_GDRIVE_$(echo "$key" | tr a-z A-Z)='$value'" >> .env
done
gh secret set -f .env --repo "$repo"
rclone lsd gdrive: > /dev/null
echo "Drive sign-in renewed; the next run uses it. Renew again by $(date -v+6d '+%a %d %b' 2>/dev/null || date -d '+6 days' '+%a %d %b')."

#!/usr/bin/env bash
# Take one PRIM snapshot, rebuild the dashboard's data and publish it. cron runs this every 30 minutes:
#   */30 * * * * /path/to/idfm-bus-disruptions/update_data.sh
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$PATH"
data_dir="${IDFM_DATA_DIR:-data}"
mkdir -p "$data_dir"
{
  echo "== $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  uv run --quiet fetch_prim_data.py
  uv run --quiet build_dashboard_data.py
  ./publish_dashboard.sh
} >> "$data_dir/update_data.log" 2>&1

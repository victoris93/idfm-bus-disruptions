#!/usr/bin/env bash
# Take one PRIM snapshot and redraw the panel. cron runs this every 30 minutes:
#   */30 * * * * /path/to/idfm-bus-disruptions/update_data.sh
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$PATH"
data_dir="${IDFM_DATA_DIR:-data}"
mkdir -p "$data_dir"
{
  echo "== $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  uv run --quiet fetch_prim_data.py
  uv run --quiet plot_perturbations.py
} >> "$data_dir/update_data.log" 2>&1

#!/usr/bin/env bash
# Build the dashboard into data/site/: the page, its script and style, and
# dashboard_data.json. The "Collect" workflow publishes that folder to GitHub Pages
# (https://victoris93.github.io/idfm-bus-disruptions/). To preview it:
#   ./build_site.sh && python3 -m http.server -d data/site
set -euo pipefail
cd "$(dirname "$0")"
data_dir="${IDFM_DATA_DIR:-data}"
site_dir="$data_dir/site"
rm -rf "$site_dir"
mkdir -p "$site_dir"
cp site/* "$data_dir/dashboard_data.json" "$site_dir/"
# Browsers keep the script and style for 10 minutes: name each version of them in the
# page, so a new page never runs with the previous script.
version="$(cat site/*.js site/*.css | shasum | cut -c1-10)"
sed -E -i.bak "s/(href|src)=\"(dashboard[a-z_]*\.(css|js))\"/\1=\"\2?v=$version\"/g" "$site_dir/index.html"
rm "$site_dir/index.html.bak"

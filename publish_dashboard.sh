#!/usr/bin/env bash
# Build the dashboard into data/site/ and force-push it to the gh-pages branch, which
# GitHub Pages serves at https://victoris93.github.io/idfm-bus-disruptions/.
# The branch holds a single commit that each run replaces, so the data never piles up
# in git history.
#   ./publish_dashboard.sh            build and push
#   ./publish_dashboard.sh --no-push  build only; preview with
#                                     python3 -m http.server -d data/site
set -euo pipefail
cd "$(dirname "$0")"
data_dir="${IDFM_DATA_DIR:-data}"
site_dir="$data_dir/site"
rm -rf "$site_dir"
mkdir -p "$site_dir"
cp site/* "$data_dir/dashboard_data.json" "$site_dir/"
touch "$site_dir/.nojekyll"
# Browsers keep the script and style for 10 minutes: name each version of them in the
# page, so a new page never runs with the previous script.
version="$(cat site/*.js site/*.css | sha1sum | cut -c1-10)"
sed -i -E "s/(href|src)=\"(dashboard[a-z_]*\.(css|js))\"/\1=\"\2?v=$version\"/g" "$site_dir/index.html"
if [[ "${1:-}" == "--no-push" ]]; then
  exit 0
fi

remote="$(git remote get-url origin)"
git_dir="$(mktemp -d)"
trap 'rm -rf "$git_dir"' EXIT
export GIT_DIR="$git_dir" GIT_WORK_TREE="$site_dir"
git init -q -b gh-pages
git add -A
git commit -q -m "Dashboard data up to $(date -u +%Y-%m-%dT%H:%MZ)"
git push -q -f "$remote" gh-pages

#!/usr/bin/env bash
# Checks the website: the landing page in site/ is small, and neither it nor the
# documentation pages built by build-docs.mjs (pass their directory) load
# anything from elsewhere: no fonts, scripts, styles or images from other
# hosts, so no tracking.
#   scripts/check-site.sh [docs directory]
set -euo pipefail
docs=${1:+$(cd "$1" && pwd)}
cd "$(dirname "$0")/../site"
fail() { echo "check-site: $*" >&2; exit 1; }
size=$(cat ./* | wc -c)
[ "$size" -lt 200000 ] || fail "the site is $size bytes; keep it under 200 KB"
outside() {
  if grep -nE '<(script|img|iframe|link|source|video|audio)[^>]+(src|href)="(https?:)?//' "$@"; then
    fail "the site loads something from another host"
  fi
  if grep -nE 'url\((["'"'"']?)(https?:)?//|@import' "$@"; then fail "the styles load something from another host"; fi
}
outside ./*
grep -q 'http-equiv="Content-Security-Policy" content="default-src '"'"'none'"'"';' index.html ||
  fail "index.html must keep its Content-Security-Policy"
echo "check-site: ok ($size bytes)"
if [ -n "$docs" ]; then
  # Every version's pages, in subdirectories too.
  mapfile -t files < <(find "$docs" -type f)
  outside "${files[@]}"
  if grep -lE '<script' "${files[@]}"; then fail "the documentation pages have no scripts"; fi
  pages=0
  for page in "${files[@]}"; do
    case $page in *.html) ;; *) continue ;; esac
    pages=$((pages + 1))
    grep -q 'http-equiv="Content-Security-Policy" content="default-src '"'"'none'"'"';' "$page" ||
      fail "$page has no Content-Security-Policy"
  done
  echo "check-site: docs ok ($pages pages, $(cat "${files[@]}" | wc -c) bytes)"
fi

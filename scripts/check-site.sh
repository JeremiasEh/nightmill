#!/usr/bin/env bash
# Checks the landing page in site/: small, and loading nothing from elsewhere
# (no fonts, scripts, styles or images from other hosts, so no tracking).
set -euo pipefail
cd "$(dirname "$0")/../site"
fail() { echo "check-site: $*" >&2; exit 1; }
size=$(cat ./* | wc -c)
[ "$size" -lt 200000 ] || fail "the site is $size bytes; keep it under 200 KB"
if grep -nE '<(script|img|iframe|link|source|video|audio)[^>]+(src|href)="(https?:)?//' ./*; then
  fail "the site loads something from another host"
fi
if grep -nE 'url\((["'"'"']?)(https?:)?//|@import' ./*; then fail "the styles load something from another host"; fi
grep -q 'http-equiv="Content-Security-Policy" content="default-src '"'"'none'"'"';' index.html ||
  fail "index.html must keep its Content-Security-Policy"
echo "check-site: ok ($size bytes)"

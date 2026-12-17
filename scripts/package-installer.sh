#!/usr/bin/env bash
# Writes the installer of a release: deploy/install.sh with the version and
# the checksum of the release's archive filled in.
#   package-installer.sh <version> <nightmill.tar.gz> <output install.sh>
set -euo pipefail
[ $# = 3 ] || { sed -n '4p' "$0" >&2; exit 2; }
version=$1 archive=$2 output=$3
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-z.]+)?$ ]] || { echo "not a version: $version" >&2; exit 1; }
sum=$(sha256sum "$archive" | cut -d' ' -f1)
sed -e "s/^version=@VERSION@$/version=$version/" -e "s/^archive_sha256=@ARCHIVE_SHA256@$/archive_sha256=$sum/" \
  "$(dirname "$0")/../deploy/install.sh" > "$output"
grep -q "^version=$version$" "$output" && grep -q "^archive_sha256=$sum$" "$output" ||
  { echo "the installer template has changed" >&2; exit 1; }
chmod +x "$output"

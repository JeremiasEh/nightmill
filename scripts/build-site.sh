#!/usr/bin/env bash
# Builds the website into a directory (default _site): the landing page, and
# the docs of every minor release (its newest patch) under docs/<minor>/, the
# latest of them also under docs/, and those of main under docs/main/. Needs
# the release tags: in CI, a checkout with fetch-depth 0.
#   scripts/build-site.sh [directory]
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mkdir -p "${1:-_site}" && cd "${1:-_site}" && pwd)
rm -rf "${out:?}"/*
cp -R site/. "$out/"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

entries=()
entry() { entries+=("{\"label\":\"$1\",\"ref\":\"$2\",\"docs\":\"$3\",\"out\":\"$4\",\"site\":\"$out\",\"lenient\":$5${6:+,\"alias\":true}}"); }
latest=
for tag in $(git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | awk -F. '!seen[$1"."$2]++'); do
  minor=${tag#v}
  minor=${minor%.*}
  mkdir -p "$work/$minor"
  git archive "$tag" docs | tar -x -C "$work/$minor" 2>/dev/null || continue
  if [ -z "$latest" ]; then
    latest=$minor
    entry "$minor" "$tag" "$work/$minor/docs" "$out/docs" true alias
  fi
  entry "$minor" "$tag" "$work/$minor/docs" "$out/docs/$minor" true
done
# Without a release, main is all there is.
if [ -z "$latest" ]; then entry main main "$PWD/docs" "$out/docs" false alias; fi
entry main main "$PWD/docs" "$out/docs/main" false

(IFS=,; printf '[%s]\n' "${entries[*]}") > "$work/versions.json"
node scripts/build-docs.mjs --versions "$work/versions.json"

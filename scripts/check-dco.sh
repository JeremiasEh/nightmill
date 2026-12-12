#!/usr/bin/env bash
# Verifies that every non-merge commit in BASE..HEAD carries a DCO sign-off
# matching its author: "Signed-off-by: Name <email>".
# Usage: scripts/check-dco.sh <base> <head>
# Commits by UNSIGNED_AUTHOR ("Name <email>"), if set, need none.
set -euo pipefail

base="${1:?usage: check-dco.sh <base> <head>}"
head="${2:?usage: check-dco.sh <base> <head>}"

failed=0
for commit in $(git rev-list --no-merges "${base}..${head}"); do
  author="$(git log -1 --format='%an <%ae>' "$commit")"
  if [ -n "${UNSIGNED_AUTHOR:-}" ] && [ "$author" = "$UNSIGNED_AUTHOR" ]; then
    echo "skip $(git log -1 --format='%h %s' "$commit") (by $author)"
  elif git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$commit" | grep -qxF "$author"; then
    echo "ok   $(git log -1 --format='%h %s' "$commit")"
  else
    echo "FAIL $(git log -1 --format='%h %s' "$commit") (missing 'Signed-off-by: $author')"
    failed=1
  fi
done

if [ "$failed" -ne 0 ]; then
  echo
  echo "Some commits are not signed off. See CONTRIBUTING.md#developer-certificate-of-origin."
  echo "Fix with: git rebase --signoff ${base}"
  exit 1
fi

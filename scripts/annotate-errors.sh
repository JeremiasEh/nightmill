#!/usr/bin/env bash
# Runs a command; if it fails, its error lines also become annotations of the
# check, which can be read without the full log (`gh api …/check-runs/<id>/annotations`).
set -uo pipefail
log=$(mktemp)
"$@" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ]; then
  grep -E '(^|: )error(\[E[0-9]+\])?:|panicked at|^test .* FAILED|^Error|^Diff in|^failed' "$log" | head -n 10 |
    while IFS= read -r line; do
      line=${line//'%'/'%25'}
      echo "::error title=$1::$line"
    done
fi
rm -f "$log"
exit "$status"

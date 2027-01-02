#!/bin/sh
# A check by nightmill's check contract: each TODO in a file the change touches
# is a finding. Settings (`with` in the stage): `severity`, default `low`.
set -eu
task=$NIGHTMILL_TASK
workspace=$(jq -r .task.workspace "$task")
base=$(jq -r .task.base "$task")
severity=$(jq -r '.settings.severity // "low"' "$task")
cd "$workspace"

# The files the change adds or modifies; deleted ones have nothing to look at.
git diff --name-only --diff-filter=AM "$base" HEAD | while IFS= read -r file; do
  grep -n "TODO" "$file" 2>/dev/null | while IFS=: read -r line text; do
    # jq writes the JSON, so nothing in the file can break a line.
    jq -cn --arg s "$severity" --arg f "$file" --argjson l "$line" --arg t "$text" \
      '{type:"finding", severity:$s, title:"A TODO is left in the code", path:$f, line:$l, detail:$t}'
  done
done
files=$(git diff --name-only --diff-filter=AM "$base" HEAD | wc -l | tr -d ' ')
jq -cn --arg s "Looked at $files changed files." '{type:"result", outcome:"succeeded", summary:$s}'

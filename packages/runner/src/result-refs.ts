/**
 * Shell lines for the collect step that put the refs of a run's result in
 * `$refs`: the run's branch, given as `$1`, and every branch
 * `nightmill/write/<name>` the agent moved from the tag of the project's
 * other repository `<name>`, with only its new commits. `$G` is git.
 */
export const RESULT_REFS = `refs="refs/heads/$1"
for ref in $($G for-each-ref --format='%(refname)' refs/heads/nightmill/write/); do
  base="refs/tags/nightmill/repos/\${ref#refs/heads/nightmill/write/}"
  if $G rev-parse -q --verify "$base^{commit}" >/dev/null && [ "$($G rev-parse "$ref")" != "$($G rev-parse "$base^{commit}")" ]; then
    refs="$refs $ref ^$base"
  fi
done`;

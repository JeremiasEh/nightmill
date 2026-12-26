/**
 * Shell lines for the prepare step that turn `/transfer/input.bundle` into the
 * workspace `repo` on the run's branch, given as `$1`, and delete the bundle.
 *
 * A bundle with shallow history carries a ref `refs/nightmill/shallow/<n>`
 * for each commit whose parents it leaves out (see `GitMirror.bundle`). Git
 * takes it in only once those commits are listed in `.git/shallow`, so the
 * workspace is set up by hand then; the marks themselves are not fetched.
 */
export function takeInput(repo: string): string {
  return `B=/transfer/input.bundle
edge=$(git bundle list-heads "$B" | sed -n 's| refs/nightmill/shallow/[0-9]*$||p')
if [ -z "$edge" ]; then
  git clone --quiet --branch "$1" -- "$B" ${repo}
  git -C ${repo} remote remove origin
else
  first=$(printf '%s\\n' $edge | head -n 1)
  format=sha1
  if [ \${#first} -eq 64 ]; then format=sha256; fi
  git init --quiet --object-format=$format ${repo}
  printf '%s\\n' $edge > ${repo}/.git/shallow
  git -C ${repo} fetch --quiet --no-tags --update-head-ok -- "$B" "+refs/heads/*:refs/heads/*" "+refs/tags/*:refs/tags/*"
  git -C ${repo} symbolic-ref HEAD "refs/heads/$1"
  git -C ${repo} reset --quiet --hard
fi
rm -f "$B"`;
}

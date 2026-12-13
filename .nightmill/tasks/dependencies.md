Update this repository's npm dependencies, and fix what the updates break.

1. Run `pnpm install --frozen-lockfile` and `start-postgres`, then `pnpm outdated --recursive`.
2. Update everything that has a newer minor or patch version.
3. Of major versions, take at most one, the one that is easiest to get right. Read its changelog if
   the package ships one. Name the others in your summary.
4. Make all checks from `.nightmill/principles.md` pass. Fix our code if an update needs that. If an
   update cannot be made to work with a small change, leave it out and say why.

There is nothing to do if nothing is outdated.

Leave alone:

- the versions of Node.js and pnpm, Docker base images, and GitHub Actions;
- settings that protect the installation, such as `allowBuilds` and the minimum age of releases.
  If an update needs a new install script, leave it out.

In your summary, list the updates, with a sentence for each one that changes behaviour or needed a fix.

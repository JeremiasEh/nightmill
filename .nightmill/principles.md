# Working on nightmill as an agent

`CONTRIBUTING.md` has the setup and the conventions. This is what is different in the sandbox, and
what reviewers look for.

## In the sandbox

- Start with `pnpm install --frozen-lockfile` and `start-postgres`. `DATABASE_URL` is set already;
  `pnpm db:up` does not work, because there is no Docker.
- Before you finish, run `pnpm format`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm db:check`
  and `pnpm test`. Build before you test: packages load each other's built code.
  All tests take about five minutes, so give the command a timeout of ten.
- The runner and image tests need Docker and are skipped. CI runs them on the pull request. If your
  change affects them, say in your summary that you could not run them.
- If a test fails that has nothing to do with your change, name it and quote its error in your
  summary. That it passes alone does not explain the failure.
- `.github/workflows` cannot be changed from here. If a change needs it, describe it in your summary.

## The change

- Do what the ticket asks and nothing beyond it. Mention other problems you find in your summary.
- Cover new behaviour with a test that fails without your change.
- Update the documentation in `docs/` in the same change if it no longer fits.
- Add a dependency only if the ticket asks for one.
- Never weaken isolation, checks of untrusted data, or a test to get something to pass. If a ticket
  seems to need that, stop and explain why.
- Set `state: closed` in the ticket's file, as part of the change.
- Commit messages say what changes for the user or operator, and why. Do not add a `Signed-off-by`
  line: an agent cannot certify anything.

# Contributing to nightmill

Thanks for your interest in nightmill! The project is at a very early stage, so the best way to
help right now is to open an issue or a discussion before starting larger work.

## Development setup

You need Node.js 24 and pnpm (the exact version is pinned in `package.json` under
`packageManager`; `corepack enable` picks it up automatically).

```sh
pnpm install
pnpm lint        # Biome: lint + format check (pnpm format fixes most issues)
pnpm typecheck   # TypeScript across all packages, including tests
pnpm build
pnpm test        # Vitest
```

CI runs the same commands on every pull request.

## Pull requests

- Keep pull requests focused on one change.
- Add or update tests for behaviour you change.
- Write commit messages and code comments in English.

## Developer Certificate of Origin

nightmill uses the [Developer Certificate of Origin](https://developercertificate.org/) (DCO)
instead of a contributor license agreement. By signing off a commit you certify that you wrote
the change or otherwise have the right to submit it under the project's license (Apache 2.0).

Every commit must contain a `Signed-off-by` line that matches the commit author:

```
Signed-off-by: Jane Doe <jane@example.com>
```

Git adds it for you with `git commit -s`. To sign off commits you already made on your branch:

```sh
git rebase --signoff main
```

A CI check verifies the sign-off on every pull request.

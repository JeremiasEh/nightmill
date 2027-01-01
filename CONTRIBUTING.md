# Contributing to nightmill

Thanks for your interest in nightmill! The project is at a very early stage, so the best way to
help right now is to open an issue or a discussion before starting larger work.

A change belongs in every layer it touches: API, CLIs, web interface, docs, landing page, upgrade
notes and more. [AGENTS.md](AGENTS.md) has the checklist, for people and coding agents alike.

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

CI runs the same commands on every pull request, plus `pnpm db:check`.

### Database

The database tests need a Postgres server. `DATABASE_URL` must point to a role that may create
databases, because every test file creates (and drops) its own database.

```sh
cp .env.example .env   # DATABASE_URL for the dev database; the tests read it from here
pnpm db:up             # Postgres 18 in Docker (compose.dev.yaml)
pnpm test
```

Without `DATABASE_URL` (in `.env` or the environment), the database tests are skipped locally.
In CI they always run.

### Runner

The runner tests need Docker with gVisor ([docs/runner.md](docs/runner.md#installing-gvisor)) and
the git helper image:

```sh
export NIGHTMILL_TEST_RUNTIME=runsc
export NIGHTMILL_TEST_HELPER_IMAGE=$(docker build --quiet images/git-helper)
pnpm test
```

Without these variables the runner tests are skipped locally. In CI they always run.

The egress tests start the built proxy (`pnpm build` first) in a Node container
and need internet access to `github.com`.

The agent images' tests need the images as well, built on the agent base image
(images/agent-base), which carries `nightmill-harness`:

```sh
docker build --quiet --tag nightmill/agent-base:local --file images/agent-base/Dockerfile .
export NIGHTMILL_TEST_AGENT_IMAGE=$(docker build --quiet images/agent-claude-code)
```

The harness's image test (`packages/harness`) wants all four:
`NIGHTMILL_TEST_OPENCODE_IMAGE`, `NIGHTMILL_TEST_CODEX_IMAGE` and
`NIGHTMILL_TEST_GEMINI_CLI_IMAGE` as well. After a change to `packages/harness`
or to what it uses, build the base image again.

### Web interface

`packages/web` is built with Vite, and `server` serves the result. To work on it, start a
[deployment](docs/deployment.md) and the development server, which passes API requests on to
`localhost:7080`:

```sh
pnpm --filter @nightmill/web dev   # http://localhost:5173
```

Its packages are all `devDependencies`: they end up in the built files, and the nightmill image
does without them. Components in `src/components/ui` follow [shadcn/ui](https://ui.shadcn.com).

### Mac app

`packages/desktop` is the [Mac app](docs/macos-app.md), built with [Tauri](https://tauri.app): a
Rust side in `src-tauri` (menu bar, Keychain, requests, notifications, git) and the panel, a page
in React that uses the web interface's components through `@web/…`. It needs the Xcode Command
Line Tools and [Rust](https://rustup.rs), on a Mac:

```sh
cd packages/desktop
pnpm dev                                   # the app, with the panel reloading as it changes
pnpm build                                 # src-tauri/target/release/bundle/macos/nightmill.app
cd src-tauri && cargo fmt && cargo clippy --all-targets && cargo test
```

The Rust side's checks also run on Linux, which helps where there is no Mac: install WebKitGTK and
the libraries Tauri needs (on Debian and Ubuntu `libwebkit2gtk-4.1-dev libgtk-3-dev
libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev pkg-config build-essential`), run
`pnpm exec vite build` once in `packages/desktop`, then the `cargo` line above. The build itself
needs macOS.

The panel's tests run with the others (`pnpm test`), without Rust. CI builds the app on macOS for
both architectures. It is signed ad hoc: there is no Apple Developer account. A release attaches
`nightmill-macos.dmg`, its checksum and a build attestation.

### Changing the factory.yaml schema

The schema is defined with Zod in `packages/core/src/factory/schema.ts`. The JSON Schema for
editors, `schemas/factory.schema.json`, is generated from it; a test fails if the file is out of
date. After changing the schema, regenerate it and commit the result:

```sh
pnpm schema:update
```

### Changing the database schema

The schema lives in `packages/db/src/schema.ts`; migrations are generated from it and committed.

```sh
pnpm build                                 # drizzle-kit reads @nightmill/core from dist
pnpm db:generate --name add_ticket_labels  # writes packages/db/migrations/NNNN_add_ticket_labels.sql
pnpm db:check                              # fails if the schema has changes without a migration
```

Things Drizzle cannot express (triggers, functions) go into a hand-written migration:
`pnpm db:generate:custom --name <change>` creates an empty file to fill in.

Migrations are never edited once merged, and must work with the previous release still running
(rolling updates): add first, remove in a later release.

## Dependencies

`pnpm-workspace.yaml` sets `minimumReleaseAge` to three days: pnpm installs no version that was published more recently, since a hijacked release is usually found and pulled within that time. A fix you need sooner can be listed under `minimumReleaseAgeExclude`, with a comment saying why. Only the packages under `allowBuilds` may run install scripts.

## Pull requests

- Keep pull requests focused on one change.
- Add or update tests for behaviour you change.
- Write commit messages and code comments in English.

## Landing page

`site/index.html` is the landing page, published from `main` with GitHub Pages. It shows only what works today: when a change adds something a newcomer would look for, such as a new install target, update it in the same pull request. It stays one small file that loads nothing from other hosts; `scripts/check-site.sh` checks that.

## Releases

Versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version may change
configuration or plugin contracts; the release notes say how to adapt.
[Compatibility](docs/compatibility.md) says what is promised and how a breaking change is made;
reports of vulnerabilities follow [SECURITY.md](SECURITY.md).

A maintainer releases a commit of `main` by pushing a tag:

```sh
git tag -a v0.1.0 -m "nightmill 0.1.0" && git push origin v0.1.0
```

The [release workflow](.github/workflows/release.yml) publishes the images, starts the release once
to see that it works, and creates the GitHub release. A version such as `v0.2.0-rc.1` becomes a
pre-release. The agent's image is never published: it contains Claude Code, which only Anthropic
may distribute.

Another job builds the [Mac app](docs/macos-app.md) and adds `nightmill-macos.dmg`, its
`.sha256` and a build attestation to the release; the landing page links to it under that name.

The app updates itself from releases signed for its updater, with a key of the project's own (not
Apple's). To set it up once, on a computer of a maintainer:

```sh
cd packages/desktop
pnpm exec tauri signer generate -w ~/.tauri/nightmill-updater.key
```

Put the public key it prints into `plugins.updater.pubkey` in
`packages/desktop/src-tauri/tauri.conf.json`, and the private key and its password into the
secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Each release, but not
a pre-release, then also carries `nightmill-macos.app.tar.gz`, its `.sig` and `latest.json`, which
installed apps read from the latest release. Keep a copy of the private key: without it, apps
already installed can never be updated again, only replaced by hand. Without the secrets, releases
carry no update, and the app links to them instead.

Two more jobs pack the [developer command line](docs/cli.md) and add it to the release. The first
builds it as one executable on each system, with `scripts/build-cli-binary.sh` and Node.js 26 LTS
(`node --build-sea`): Linux x64 and arm64, macOS on Apple silicon and Intel, and Windows x64, each on
a runner of its own. The second
packs those with `scripts/package-client.sh`: an archive per system, a `.deb` and an `.rpm` for each
Linux architecture, a Homebrew formula that picks the binary for the system, `install-cli.sh`, and
still an archive for Node.js, for systems without a binary. CI builds and runs the binaries on the
same five systems for each pull request. Two optional settings of the repository publish it
further:

- **A Homebrew tap.** Make a repository such as `<owner>/homebrew-nightmill`. Set the Actions
  variable `HOMEBREW_TAP` to its name, and the secret `HOMEBREW_TAP_TOKEN` to a fine-grained token
  that may write only its contents. Each release, but not a pre-release, commits
  `Formula/nightmill.rb` to it.
- **An apt repository on the website.** Set the secret `APT_SIGNING_KEY` to an armored private GPG
  key without a passphrase, kept for this alone. The website then serves the latest release's
  `.deb` packages at `/apt/` (amd64 and arm64), signed with it, and the public key at
  `/apt/nightmill.asc`.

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

nightmill also works on its own repository. Its commits carry no sign-off, because an agent cannot
certify anything; the maintainer who merges its pull request takes responsibility for the change.

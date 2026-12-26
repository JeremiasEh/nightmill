# Notes for coding agents

This file is for Claude Code, Codex, OpenCode and other agents that work on this repository, and
for people who want the same checklist. [CONTRIBUTING.md](CONTRIBUTING.md) has the development
setup, the checks and how to change the schemas and the database.

## A change reaches every layer it touches

A feature is not done when the code works in one place. Before you finish, go through the list
below and bring the change to every layer where a user would meet it. If a layer does not apply,
skip it on purpose, not because nobody checked. Say in the pull request which layers you changed,
and why the others don't need a change.

| Layer                   | Where                                                                                                     | What to check                                                                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core and server         | `packages/core`, `packages/server`                                                                        | The behaviour itself, with tests                                                                                                                                       |
| Configuration           | `nightmill.yaml` (`packages/server/src/instance/config.ts`), `factory.yaml` (`packages/core/src/factory`) | New settings validated, with defaults; `pnpm schema:update` after changing the `factory.yaml` schema                                                                   |
| Database                | `packages/db`                                                                                             | A migration (`pnpm db:generate`), and `pnpm db:check`                                                                                                                  |
| API                     | `packages/server/src/api`                                                                                 | Routes, their roles, which ones API tokens reach, the route docs for OpenAPI; regenerate `docs/openapi.json`                                                           |
| Server CLI              | `packages/cli` (`nightmill …` on the server)                                                              | A command for what administrators do on the server, such as `check`, `user`, `audit`                                                                                   |
| Client CLI              | `packages/client` (installed with Homebrew, apt, rpm and the install script)                              | A command for what people do from their own machine through the API                                                                                                    |
| Web interface           | `packages/web`                                                                                            | The pages: what everyone sees, and the admin panel (Settings, Library, Models, Agents, Prices, Audit log, …), with tests in `app.test.tsx`                             |
| Agents and images       | `packages/agent-*`, `images/`                                                                             | Each agent (Claude Code, Codex, OpenCode) if the change concerns runs; the pinned versions in the Dockerfiles and `AGENT_VERSIONS`                                     |
| Plugins                 | `packages/scm-*`, `packages/tracker-*`, `packages/sdk`                                                    | Every SCM host and tracker, not only GitHub, when the feature depends on them                                                                                          |
| Runner and egress proxy | `packages/runner`, `packages/egress`, `docs/kubernetes-runner.md`                                         | Docker and Kubernetes runners both, and what the proxy has to allow                                                                                                    |
| Deployment              | `deploy/`, `deploy/helm`, `docs/kubernetes.md`, `docs/macos.md`                                           | Compose, Kubernetes and macOS setups; new secrets, ports or volumes                                                                                                    |
| Observability           | `packages/server/src/api/metrics.ts`, `docs/observability.md`, `examples/grafana`                         | Metrics, traces and log fields for what operators need to watch                                                                                                        |
| Documentation           | `docs/*.md` (published at nightmill.io/docs), `README.md`, `CONTRIBUTING.md`                              | Every page that describes the area: configuration reference, `api.md`, `cli.md`, `web.md`, guides. Run `node scripts/build-docs.mjs <dir>` and `scripts/check-site.sh` |
| Landing page            | `site/index.html` (nightmill.io)                                                                          | Features a visitor would choose nightmill for: the feature list, comparisons, install steps                                                                            |
| Upgrade notes           | `docs/upgrading.md`                                                                                       | What an operator has to do or know when updating: changed defaults, renamed settings, migrations that take long, things that now behave differently                    |
| Release notes           | The GitHub release (`.github/workflows/release.yml`, from the pull requests' titles)                      | A pull request title that says what changed for users, since it ends up in the notes                                                                                   |
| Examples                | `examples/`                                                                                               | Example configurations that show the new setting                                                                                                                       |
| Apps on other platforms | none yet                                                                                                  | Once there are native or cross-platform apps, the same feature belongs there too                                                                                       |

## Also

- Features are generic: they serve every user of nightmill, not one installation.
- English only, in code, docs and commit messages.
- Security first: say in the pull request what the change means for security (roles, secrets,
  what runs may reach), and keep secrets out of logs, errors and messages.
- Commits are signed off (`git commit -s`, see [CONTRIBUTING.md](CONTRIBUTING.md)).

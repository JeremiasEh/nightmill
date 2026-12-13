# nightmill

**A self-hosted, open-source dark factory for software.** nightmill takes a ticket and moves it
through a configurable pipeline of AI coding agents — from requirements to a reviewed pull request
and, eventually, to production. Humans step in exactly where you decide: per project, or per ticket.

> **Status: early development.** Nothing here is usable yet. The current focus is the foundation:
> monorepo, domain model, database schema and the `factory.yaml` pipeline schema.

## Ideas

- **Pipeline as code.** Each project describes its stages and gates in a versioned `factory.yaml`.
- **Configurable gates.** Every stage ends in a gate: `auto`, `review` or `manual`.
- **Bring your own agent.** nightmill orchestrates existing coding CLIs (starting with Claude Code
  and OpenCode) instead of building its own agent, and works with any model endpoint.
- **Agents are untrusted code.** Every run executes in its own isolated, disposable sandbox with
  the network closed by default.
- **Few moving parts.** Postgres is the only required dependency — the job queue runs in it too.

## Repository layout

| Package                      | Purpose                                                    |
| ---------------------------- | ---------------------------------------------------------- |
| `packages/core`              | Domain model and orchestrator                              |
| `packages/db`                | Postgres schema, migrations and database access            |
| `packages/server`            | HTTP API, webhooks and job workers                         |
| `packages/web`               | Web interface: board, inbox, costs and ticket pages        |
| `packages/runner`            | Executes runs in isolated sandboxes                        |
| `packages/egress`            | Egress proxy: allowlists and model credentials             |
| `packages/agent-claude-code` | Agent runtime for Claude Code                              |
| `packages/tracker-git`       | Git tracker: tickets as Markdown in the repository         |
| `packages/scm-github`        | GitHub as SCM host, through a GitHub App                   |
| `packages/git`               | The control plane's git mirror, run bundles and pushes     |
| `packages/sdk`               | Plugin interfaces (agent runtimes, trackers, SCM, runners) |
| `packages/cli`               | Command-line interface                                     |

## Development

Requires Node.js 24, pnpm (version pinned in `package.json`) and, for the database tests,
Postgres (`pnpm db:up` starts one in Docker). See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

```sh
pnpm install
cp .env.example .env && pnpm db:up
pnpm lint && pnpm typecheck && pnpm build && pnpm test
```

## Documentation

- [factory.yaml](docs/factory-yaml.md) — the pipeline definition, with an
  [example](examples/factory.yaml) and a [JSON Schema](schemas/factory.schema.json) for editors
- [Project images](docs/project-images.md) — how a project brings its own tools
- [Data model](docs/data-model.md) — how run state is stored in Postgres
- [Orchestrator](docs/orchestrator.md) — how a ticket moves through its stages
- [Deployment](docs/deployment.md) — running nightmill with Docker Compose, and the command line
- [Web interface](docs/web.md) — the board, inbox, costs and ticket pages, and how to open them
- [API](docs/api.md) — the HTTP API, accounts, and how to reach it safely
- [Factory](docs/factory.md) — from ticket to pull request: runs, publishing and reviews
- [Plugins](docs/plugins.md) — the plugin contracts and the security rules every run must meet
- [Docker runner](docs/runner.md) — how runs are isolated with gVisor
- [Egress proxy](docs/egress.md) — the only way out of a run, and where model credentials live
- [Claude Code](docs/agent-claude-code.md) — how nightmill runs Claude Code in a sandbox
- [Git tracker](docs/tracker-git.md) — tickets as Markdown files in the repository
- [Digest tracker](docs/tracker-digest.md) — a daily ticket about what happened in other projects
- [GitHub and git](docs/scm-github.md) — the GitHub App, its permissions, and how run results reach a branch

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) — in short: every commit
needs a DCO sign-off (`git commit -s`).

## License

[Apache License 2.0](LICENSE)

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

| Package           | Purpose                                                    |
| ----------------- | ---------------------------------------------------------- |
| `packages/core`   | Domain model and orchestrator                              |
| `packages/server` | HTTP API, webhooks and job workers                         |
| `packages/runner` | Executes runs in isolated sandboxes                        |
| `packages/sdk`    | Plugin interfaces (agent runtimes, trackers, SCM, runners) |
| `packages/cli`    | Command-line interface                                     |

## Development

Requires Node.js 24 and pnpm (version pinned in `package.json`).

```sh
pnpm install
pnpm lint        # Biome: lint + format check
pnpm typecheck
pnpm build
pnpm test
```

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) — in short: every commit
needs a DCO sign-off (`git commit -s`).

## License

[Apache License 2.0](LICENSE)

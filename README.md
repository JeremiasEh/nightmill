# nightmill

**A self-hosted, open-source dark factory for software.** nightmill takes a ticket and moves it
through a configurable pipeline of AI coding agents — from requirements to a reviewed pull request
and, eventually, to production. Humans step in exactly where you decide: per project, or per ticket.

**Website and docs: [nightmill.io](https://nightmill.io)**

> **Status: early, but it works.** nightmill turns tickets into reviewed pull requests on GitHub,
> GitLab or Bitbucket, with Claude Code, Codex, Gemini CLI or OpenCode as the agent, runs the tests, checks the acceptance
> criteria and works on its own repository. Configuration may still change between versions.

## Try it

On Linux with Docker, or on a Mac with [Homebrew](https://brew.sh):

```sh
curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install.sh | sh
```

It checks Docker and the sandbox ([gVisor](docs/runner.md#installing-gvisor); on a Mac, a small
[Linux VM](docs/macos.md)), installs nightmill in
`~/nightmill`, starts it and prints a link. That link sets it up in your browser: the first
administrator, the GitHub App and the model key. Run it again to update. Release 0.1.0 has no
installer yet; [Deployment](docs/deployment.md) has the same steps by hand.

## Ideas

- **Pipeline as code.** Each project describes its stages and gates in a versioned `factory.yaml`.
- **Configurable gates.** Every stage ends in a gate: `auto`, `review` or `manual`.
- **Bring your own agent.** nightmill orchestrates existing coding CLIs (so far Claude Code) instead of building its own agent, and works with any model endpoint.
- **Agents are untrusted code.** Every run executes in its own isolated, disposable sandbox with
  the network closed by default.
- **Few moving parts.** Postgres is the only required dependency — the job queue runs in it too.

## Repository layout

| Package                      | Purpose                                                              |
| ---------------------------- | -------------------------------------------------------------------- |
| `packages/core`              | Domain model and orchestrator                                        |
| `packages/db`                | Postgres schema, migrations and database access                      |
| `packages/server`            | HTTP API, webhooks and job workers                                   |
| `packages/web`               | Web interface: home, tickets, review, tasks, reports, administration |
| `packages/runner`            | Executes runs in isolated sandboxes                                  |
| `packages/egress`            | Egress proxy: allowlists and model credentials                       |
| `packages/agent-claude-code` | Agent runtime for Claude Code                                        |
| `packages/agent-opencode`    | Agent runtime for OpenCode, for models of any provider               |
| `packages/agent-codex`       | Agent runtime for Codex CLI, for Responses API models                |
| `packages/agent-gemini-cli`  | Agent runtime for Gemini CLI, for Gemini on Vertex AI                |
| `packages/agent-custom`      | Custom agents: any image that keeps to the agent contract            |
| `packages/harness`           | `nightmill-harness`, which runs nightmill's agents in their images   |
| `packages/tracker-git`       | Git tracker: tickets as Markdown in the repository                   |
| `packages/tracker-jira`      | Jira tracker: issues with a label, Cloud and Data Center             |
| `packages/tracker-linear`    | Linear tracker: issues of a team with a label                        |
| `packages/scm-github`        | GitHub pull requests and issues, through a GitHub App                |
| `packages/scm-gitlab`        | GitLab merge requests and issues, through an access token            |
| `packages/scm-bitbucket`     | Bitbucket Cloud pull requests, through an access token               |
| `packages/git`               | The control plane's git mirror, run bundles and pushes               |
| `packages/sdk`               | Plugin interfaces (agent runtimes, trackers, SCM, runners)           |
| `packages/cli`               | Command-line interface                                               |

## Development

Requires Node.js 24, pnpm (version pinned in `package.json`) and, for the database tests,
Postgres (`pnpm db:up` starts one in Docker). See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

```sh
pnpm install
cp .env.example .env && pnpm db:up
pnpm lint && pnpm typecheck && pnpm build && pnpm test
```

## Documentation

Also on the website, easier to read: [nightmill.io/docs](https://nightmill.io/docs/), for each release. The pages are built from `docs/` by `scripts/build-site.sh`.

- [factory.yaml](docs/factory-yaml.md) — the pipeline definition, with an
  [example](examples/factory.yaml) and a [JSON Schema](schemas/factory.schema.json) for editors
- [Tasks](docs/tasks.md) — work nightmill starts by itself, on a schedule or an event
- [Project images](docs/project-images.md) — how a project brings its own tools
- [Data model](docs/data-model.md) — how run state is stored in Postgres
- [Orchestrator](docs/orchestrator.md) — how a ticket moves through its stages
- [Deployment](docs/deployment.md) — running nightmill with Docker Compose, and the command line
- [Kubernetes](docs/kubernetes.md) — running nightmill on a cluster with the Helm chart
- [Upgrading](docs/upgrading.md) — what changes for a running instance, release by release
- [Compatibility](docs/compatibility.md) — what stays stable between versions, and how breaking changes are made
- [Security](SECURITY.md) — how to report a vulnerability, and how nightmill is built to be safe
- [macOS](docs/macos.md) — running nightmill on a Mac, in a small Linux VM
- [The Mac app](docs/macos-app.md) — what waits for you, in the menu bar: decide, answer, take over
- [Web interface](docs/web.md) — finding your way, home, tickets, review, reports and the administration pages, and how to open them
- [Quality](docs/quality.md) — compare models and prompts by repeating earlier runs
- [Accounts and login](docs/login.md) — roles, passwords, and login through your own provider
- [Metrics and traces](docs/observability.md) — Prometheus metrics and OpenTelemetry traces
- [What nightmill sends where](docs/connections.md) — no telemetry; every connection it makes, and how to turn each off
- [API](docs/api.md) — the HTTP API, and how to reach it safely
- [Command line](docs/cli.md) — `nightmill` on your computer: tickets, logs and gates from the terminal
- [Assistants](docs/assistants.md) — nightmill as an MCP server: what needs you, tickets and gates from Claude Code, Codex or ChatGPT
- [Factory](docs/factory.md) — from ticket to pull request: runs, publishing and reviews
- [Plugins](docs/plugins.md) — the plugin contracts and the security rules every run must meet
- [Docker runner](docs/runner.md) — how runs are isolated with gVisor
- [Kubernetes runner](docs/kubernetes-runner.md) — runs as pods, isolated with a RuntimeClass
- [Egress proxy](docs/egress.md) — the only way out of a run, and where model credentials live
- [MCP servers and policies](docs/mcp.md) — tools outside the sandbox, and what no run may do
- [Claude Code](docs/agent-claude-code.md) — how nightmill runs Claude Code in a sandbox
- [OpenCode](docs/agent-opencode.md) — models of other providers, such as a local one
- [Codex](docs/agent-codex.md) — OpenAI's Codex CLI, for OpenAI's models and others with the Responses API
- [Gemini CLI](docs/agent-gemini-cli.md) — Google's Gemini CLI, for Gemini models on Vertex AI
- [Your own](docs/custom-agents.md) — any agent in an image that keeps to nightmill's agent contract
- [Git tracker](docs/tracker-git.md) — tickets as Markdown files in the repository
- [GitHub Issues](docs/tracker-github.md) — issues with a label as tickets, and whose count
- [Jira](docs/tracker-jira.md) — Jira issues with a label as tickets, Cloud and Data Center
- [Linear](docs/tracker-linear.md) — issues of a team with a label as tickets
- [GitHub and git](docs/scm-github.md) — the GitHub App, its permissions, and how run results reach a branch
- [GitLab](docs/scm-gitlab.md) — the token, merge requests and their approvals, issues as tickets, webhooks
- [Bitbucket](docs/scm-bitbucket.md) — Bitbucket Cloud: the token, pull requests and their approvals, webhooks

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) — in short: every commit
needs a DCO sign-off (`git commit -s`).

## License

[Apache License 2.0](LICENSE). The software nightmill bundles keeps its own licences: their notices come with every build, at `/THIRD-PARTY-NOTICES.txt` of the web interface and inside the Mac app (`Contents/Resources`). The server image keeps them in each package's folder under `/app/node_modules`.

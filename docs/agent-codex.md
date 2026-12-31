# Codex agent runtime

The `codex` agent runtime (package `@nightmill/agent-codex`) runs
[Codex CLI](https://github.com/openai/codex) headless in a run's sandbox. Use it
for OpenAI's models, or for any provider that serves OpenAI's Responses API, such
as Azure OpenAI, Ollama, vLLM or llama.cpp. It cannot run Anthropic's models:
their API has no Responses API; use [Claude Code](agent-claude-code.md) or
[OpenCode](agent-opencode.md) for them.

## The run

- **Image:** from [`images/agent-codex`](../images/agent-codex/Dockerfile) on
  the [agent base image](custom-agents.md#building-on-the-base-image) (Node,
  git, ripgrep and `nightmill-harness`): the Codex binary at a pinned version,
  checked against npm's integrity, and Codex's Apache licence and
  notice. Each release publishes it (`ghcr.io/jeremiaseh/nightmill-agent-codex`,
  named by digest in the release's `deploy/release.env`); `setup.sh` fetches it
  if an agent has `plugin: codex`, and builds it in a checkout of the source.
  After adding such an agent under Agents, run `./setup.sh` and `docker compose
  up -d` again. Until then, the page says that the image is missing. On
  Kubernetes, set `images.agentCodex` to the release's image.
- **Started by** `nightmill-harness codex` in the image, by the
  [agent contract](custom-agents.md): nightmill writes the task into the run,
  and the harness writes Codex's files below, starts it as follows, and turns
  its output into nightmill's events.
- **Command:** `codex exec --json --ephemeral --skip-git-repo-check
  --ignore-rules --web-search disabled
  --dangerously-bypass-approvals-and-sandbox --cd <workspace> -`, with the
  prompt on standard input from a file. Codex's own sandbox and approvals are
  off: nightmill's sandbox is the boundary, and nobody is there to approve.
- **Model:** `<provider>/<model>` from `factory.yaml`, through the
  [egress proxy](egress.md): the provider is one of the proxy's `models`, such
  as `openai`. Codex gets the proxy's model endpoint as a provider of its own,
  with a placeholder as its key; the proxy puts the real credential in.
- **Nothing from outside:** it trusts no repository, so it reads no
  `.codex/config.toml`, rules or hooks that an agent may have written. It keeps
  no sessions, searches no web, and does not look for updates. It reads the
  repository's `AGENTS.md`, as Claude Code reads `CLAUDE.md`.
- **Prompt, principles, skills and commits** as for [Claude Code](agent-claude-code.md#the-run).
  Skills go to `~/.codex/skills/<name>/SKILL.md`; MCP servers into its config
  as streamable HTTP servers.

## Events

| Codex output                  | Event                                                 |
| ----------------------------- | ----------------------------------------------------- |
| Message of the agent          | `message`                                             |
| Command, MCP call, web search | `tool` with name and input; `log` if a command failed |
| File change                   | `tool` `file_change` with the files                   |
| End of the turn               | `usage` with its tokens; `result`: the last message   |
| Failed turn                   | `result`, failed, with Codex's error                  |
| Warnings, retries             | `log`                                                 |
| Anything that is not JSON     | `log`                                                 |

Codex does not name the model in its events; the proxy
[counts tokens by model](egress.md#counting-tokens), and its count wins.

## Settings

| Setting         | Default                                         | Meaning                                                                                                    |
| --------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `image`         | required                                        | The agent image, pinned by digest. `setup.sh` sets it                                                      |
| `providers`     | all but `anthropic`                             | Providers of the egress proxy that serve the Responses API. A model of another provider is not given to it |
| `contextWindow` | `128000`                                        | Tokens a model of a provider other than OpenAI can hold; Codex compacts before the context is full         |
| `home`          | `/home/nightmill`                               | The run user's home, as set by the runner                                                                  |
| `gitAuthor`     | `nightmill <nightmill@users.noreply.localhost>` | Author of the agent's commits                                                                              |

Codex has no budget of its own: the project's [budget](deployment.md#budgets)
counts. A ChatGPT sign-in is not supported: the egress proxy holds an API key.

## Example

OpenAI as a provider of the egress proxy, added in the web interface (Setup →
model providers) or in `config/egress.json`:

```json
{ "models": { "openai": { "plugin": "openai", "credential": "api-key" } } }
```

An agent that runs with Codex, under Agents; in the settings, it is:

```yaml
agents:
  codex:
    plugin: codex
```

In a project's `factory.yaml`:

```yaml
models: { default: openai/gpt-5.5 }
stages:
  implementation: { agent: codex, gate: review }
```

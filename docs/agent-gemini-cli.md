# Gemini CLI agent runtime

The `gemini-cli` agent runtime (package `@nightmill/agent-gemini-cli`) runs
[Gemini CLI](https://github.com/google-gemini/gemini-cli) headless in a run's
sandbox. Use it for Google's Gemini models on
[Vertex AI](egress.md#google-cloud-vertex-ai), as `vertex/google/gemini-2.5-pro`.
It speaks Gemini's own API, so it runs no other models; use
[OpenCode](agent-opencode.md) for them, or for Gemini through Vertex AI's
OpenAI-compatible API.

## The run

- **Image:** from
  [`images/agent-gemini-cli`](../images/agent-gemini-cli/Dockerfile) on the
  [agent base image](custom-agents.md#building-on-the-base-image) (Node, git,
  ripgrep and `nightmill-harness`): Gemini CLI at a pinned version from npm,
  checked against its integrity, Gemini CLI's Apache licence and its third-party
  notices, and nightmill's settings for it. Each release publishes it
  (`ghcr.io/jeremiaseh/nightmill-agent-gemini-cli`, named by digest in the
  release's `deploy/release.env`); `setup.sh` fetches it if an agent has
  `plugin: gemini-cli`, and builds it in a checkout of the source. After adding
  such an agent under Agents, run `./setup.sh` and `docker compose up -d` again.
  Until then, the page says that the image is missing. On Kubernetes, set
  `images.agentGeminiCli` to the release's image.
- **Started by** `nightmill-harness gemini-cli` in the image, by the
  [agent contract](custom-agents.md): nightmill writes the task into the run,
  and the harness writes Gemini CLI's files below, starts it as follows, and turns
  its output into nightmill's events.
- **Command:** `gemini --output-format stream-json --approval-mode yolo
  --skip-trust --extensions none --model <model> --allowed-mcp-server-names
  <servers>`, in the workspace, with the prompt on standard input from a file.
  It approves its own actions: nightmill's sandbox is the boundary, and nobody
  is there to approve.
- **Model:** `<provider>/google/<model>` from `factory.yaml`, such as
  `vertex/google/gemini-2.5-pro`: the provider is one of the proxy's `models`
  with the `vertex` plugin. Gemini CLI speaks to Vertex AI as with a key of
  its express mode, at the proxy's model endpoint, with a placeholder as the
  key; the proxy puts in an access token and its own project and region. Each
  request is on the run's model, also those Gemini CLI makes for itself, such
  as compressing a long conversation or checking for loops: a project that
  allows only some models allows them.
- **What comes from the repository:** Gemini CLI approves its own actions
  only in a workspace it trusts, and then reads the repository's
  `.gemini/settings.json` and `.gemini/.env`. nightmill's settings in the
  image take precedence over them, and turn off what would reach past the
  run: hooks, extensions, subagents, tool discovery commands, Google's web
  search and web fetch (which would fetch pages from Google's side, past the
  egress proxy; a rule at Gemini CLI's admin tier denies them too), updates
  and usage statistics. Only nightmill's MCP servers are allowed. What the
  repository may still set, such as how long shell commands may run, stays
  inside the sandbox. It reads the repository's `AGENTS.md` and `GEMINI.md`,
  as Claude Code reads `CLAUDE.md`.
- **Prompt, principles, skills and commits** as for [Claude Code](agent-claude-code.md#the-run).
  Skills go to `~/.gemini/skills/<name>/SKILL.md`; MCP servers into its
  settings as streamable HTTP servers.

## Events

| Gemini CLI output                  | Event                                              |
| ---------------------------------- | -------------------------------------------------- |
| The model's text, in pieces        | `message`, once a tool is called or the run ends   |
| Tool call                          | `tool` with name and input; `log` if it failed     |
| Warning or error before the end    | `log`, such as a loop it stopped                   |
| End of the run (`result`)          | `usage` for each model; `result`: the last message |
| Failed run (`result` with `error`) | `result`, failed, with Gemini CLI's error          |
| Anything that is not JSON          | `log`                                              |

Gemini CLI's counts leave out thinking; the proxy
[counts tokens by model](egress.md#counting-tokens), thinking included, and its
count wins.

## Settings

| Setting     | Default                                         | Meaning                                                                                           |
| ----------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `image`     | required                                        | The agent image, pinned by digest. `setup.sh` sets it                                             |
| `providers` | `["vertex"]`                                    | Providers of the egress proxy with the `vertex` plugin. A model of another one is not given to it |
| `home`      | `/home/nightmill`                               | The run user's home, as set by the runner                                                         |
| `gitAuthor` | `nightmill <nightmill@users.noreply.localhost>` | Author of the agent's commits                                                                     |

Gemini CLI has no budget of its own: the project's [budget](deployment.md#budgets)
counts. A Google sign-in or a Gemini API key of Google AI Studio is not
supported: the egress proxy holds Vertex AI's credential.

## Example

Vertex AI as a provider of the egress proxy, added in the web interface (Setup
→ model providers) or in `config/egress.json`:

```json
{ "models": { "vertex": { "project": "shop-prod", "region": "global" } } }
```

An agent that runs with Gemini CLI, under Agents; in the settings, it is:

```yaml
agents:
  gemini:
    plugin: gemini-cli
```

In a project's `factory.yaml`:

```yaml
models: { default: vertex/google/gemini-2.5-pro }
stages:
  implementation: { agent: gemini, gate: review }
```

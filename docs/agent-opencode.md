# OpenCode agent runtime

The `opencode` agent runtime (package `@nightmill/agent-opencode`) runs
[OpenCode](https://opencode.ai) headless in a run's sandbox. Use it for models
that are not Anthropic's: OpenAI, or any OpenAI-compatible API such as Ollama,
vLLM or llama.cpp. It works with Anthropic's models too.

## The run

- **Image:** built from [`images/agent-opencode`](../images/agent-opencode/Dockerfile):
  Node, the OpenCode binary at a pinned version, checked against npm's
  integrity, git, ripgrep. `setup.sh` builds it only if `nightmill.yaml` has an
  agent with `plugin: opencode`; it is large (about 250 MB more). On
  Kubernetes, build and push it like Claude Code's, and set
  `images.agentOpenCode`.
- **Command:** `opencode run --pure --format json --auto --model <model>`,
  with the prompt on standard input from a file. `--auto` lets it do anything
  inside the sandbox, which is the boundary.
- **Model:** `<provider>/<model>` from `factory.yaml`, through the
  [egress proxy](egress.md): the provider is one of the proxy's `models`, such
  as `ollama` with `plugin: openai`. OpenCode gets the proxy's model endpoint
  and a placeholder as its key; the proxy puts the real credential in.
- **Nothing from outside:** it reads no `opencode.json` of the repository,
  which an agent may have written, loads no plugins, and downloads nothing:
  no model list, no updates, no language servers. The packages it speaks to
  models with are built in.
- **Prompt, principles, skills and commits** as for [Claude Code](agent-claude-code.md#the-run).
  Skills go to `~/.config/opencode/skills/<name>/SKILL.md`; MCP servers into its
  config as remote servers.

## Events

| OpenCode output               | Event                                          |
| ----------------------------- | ---------------------------------------------- |
| Text                          | `message`                                      |
| Tool use                      | `tool` with name and input; `log` if it failed |
| End of a step                 | `usage` with its tokens and cost               |
| End of the last step (`stop`) | `result`: the text of the last message         |
| Error                         | `result`, failed                               |
| Anything that is not JSON     | `log`                                          |

OpenCode does not name the model in its steps; the proxy
[counts tokens by model](egress.md#counting-tokens), and its count wins.

## Settings

| Setting     | Default                                         | Meaning                                                                                                                                                              |
| ----------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`     | required                                        | The agent image, pinned by digest. `setup.sh` sets it                                                                                                                |
| `apis`      | `{}`                                            | How to speak to a provider, by name: `anthropic`, `openai` or `openai-compatible`. Default: `anthropic` and `openai` as themselves, any other as `openai-compatible` |
| `limits`    | `{ context: 128000, output: 16000 }`            | Tokens a model of an OpenAI-compatible provider can take in and give out; OpenCode compacts before the context is full                                               |
| `home`      | `/home/nightmill`                               | The run user's home, as set by the runner                                                                                                                            |
| `gitAuthor` | `nightmill <nightmill@users.noreply.localhost>` | Author of the agent's commits                                                                                                                                        |

A subscription token (`credential: oauth`) is for Claude Code only.

## Example

A model on Ollama next to nightmill. In `config/egress.json`:

```json
{
  "models": {
    "anthropic": { "credential": "api-key" },
    "ollama": {
      "plugin": "openai",
      "upstream": "http://ollama:11434/v1",
      "credential": "none",
      "allowHttp": true
    }
  }
}
```

In `config/nightmill.yaml`, an agent next to Claude Code:

```yaml
agents:
  developer: { plugin: claude-code }
  local: { plugin: opencode }
```

Then run `./setup.sh` again: it builds OpenCode's image. In a project's
`factory.yaml`, a stage with that agent and a model of that provider:

```yaml
stages:
  implementation: { agent: local, model: ollama/qwen3-coder, gate: review }
```

Small models do the work less well than large ones, and a slow machine makes
each step slow; try one on a simple ticket first.

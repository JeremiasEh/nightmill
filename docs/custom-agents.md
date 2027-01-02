# Custom agents and the agent contract

Every agent nightmill runs is an image that keeps to one small contract:
nightmill writes the run's task into the container as a file, starts the image's
command, and reads nightmill's events from its output, one JSON object per line.
Claude Code, Codex, Gemini CLI and OpenCode keep to it like any other agent.
Their images are built on the **agent base image**, whose `nightmill-harness`
starts each CLI with the task and translates its output.

So an agent of your own, such as an in-house one, a CLI nightmill does not bring,
or a wrapper around an agent protocol, needs no change to nightmill. It needs an
image, which administrators add under **Agents**. Its code runs only in the run's
sandbox, never in nightmill's server.

## Adding one

Under **Agents**, **Add an agent**, choose **Your own image**, and give:

- **Image:** named with its digest, such as
  `registry.example.com/agents/my-agent@sha256:…`. Every run gets exactly this
  image. A tag alone is refused.
- **Command:** what starts it in the image, its words separated by spaces.
  Empty: `nightmill-agent`.
- **Runs the models of:** the [egress proxy](egress.md)'s providers whose API it
  speaks, such as `anthropic` or `openai`. Stages may give it their models, and
  only those.

Instructions, MCP servers, skills, a default model and a limit of runs at once
are set as for every agent. In `nightmill.yaml`:

```yaml
agents:
  my-agent:
    plugin: custom
    with:
      image: registry.example.com/agents/my-agent@sha256:4f…
      command: [nightmill-agent] # the default
      providers: [openai]
      settings: { editFormat: diff } # passed to the agent as they are
```

A `factory.yaml` names it like any other agent: `agent: my-agent`. Only
administrators add or change agents, and the [audit log](web.md#audit-log)
records each change.

**Where the image comes from.** The runner pulls an image it does not have
yet, by its digest, the first time a run needs it. Public images need nothing
more; for a private registry, see below.

A [project image](project-images.md) can build on a custom agent's image as on
any other.

## Private registries

An image from a private registry, such as your company's Harbor, Artifactory,
GitHub's `ghcr.io` or a cloud's, needs a login to it. Add one under **Agents →
Registries**: the registry as images name it (`registry.example.com`, with the
port if it has one, or `docker.io`), a user, and a password or token. Give one
that can only read images.

Each run whose image comes from that registry pulls with it: on Docker the
runner hands it to Docker for that pull, and on Kubernetes it makes a Secret
for the run that the run's pod owns, so that Kubernetes deletes it with the pod.
A [project image](project-images.md) built on such an image pulls it the same
way.

**Who can read it.** Your browser encrypts the password for nightmill's runner,
whose key is `secrets/runner/sealing_key` (made by `setup.sh`) or, on
Kubernetes, in the chart's `-internal` Secret. It is bound to the registry and
the user: a login sealed for one does not open for another. nightmill's
server, its database, settings exports, logs and backups hold only what the
runner can open. The runner opens it only to pull an image of that registry.
The run itself never gets it. Like model keys, a server that is already taken
over could serve a changed page that reads the password while it is typed.

In `nightmill.yaml`, `imageRegistries` holds what the page stores: by registry,
`username` and `password`, the sealed blob. It is meant to be copied from a
settings export, not written by hand.

On Kubernetes, the runner may create Secrets in the runs namespace for this,
never read, list or change them ([Kubernetes runner](kubernetes-runner.md)).
Nodes keep the images they pulled: another pod on the same node can start an
image from there without the login. Keep agents of images that must stay
private on nodes of their own (`nodeSelector`).

## The contract

Version 1. Its JSON Schemas are
[`schemas/agent-task.schema.json`](../schemas/agent-task.schema.json) and
[`schemas/agent-event.schema.json`](../schemas/agent-event.schema.json). A change
that an agent of today would not understand gets a new version. The base image
names the version it speaks in its label `io.nightmill.agent-contract`.

### The task

Before the command starts, nightmill writes the task to the path in
`NIGHTMILL_TASK`, which is `$HOME/.nightmill/task.json`, and the organization's
principles beside it, in `$HOME/.nightmill/principles/<name>.md`. Only the
run's user may read them.

Most agents need only `brief`: the whole prompt, as nightmill's own agents read
it. It has the agent's instructions, the task, the principles to read, the
review feedback to address, the project's other repositories, and how to work:
commit on the branch that is checked out, push nothing, and end with a short
summary. The rest is there for agents that want it in parts.

```json
{
  "contract": 1,
  "agent": "custom",
  "home": "/home/nightmill",
  "settings": { "editFormat": "diff" },
  "brief": "You build web shops. …\n\n## This task\n\nAdd Apple Pay to the checkout. …\n\n## How to work\n\n…",
  "task": {
    "runId": "0f5c…",
    "stage": "implementation",
    "model": "openai/gpt-5.5",
    "modelEndpoint": "http://nightmill-egress:3128/model/openai/v1",
    "prompt": "Add Apple Pay to the checkout. …",
    "instructions": "You build web shops. …",
    "principles": ["docs/principles/security.md"],
    "organizationPrinciples": [{ "name": "small", "text": "Keep changes small." }],
    "organizationSkills": [{ "name": "notes", "description": "Release notes", "text": "…" }],
    "feedback": [],
    "mcpServers": [{ "name": "issues", "url": "http://nightmill-egress:3128/mcp/issues" }],
    "workspace": "/workspace"
  }
}
```

| Field                         | What it is                                                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings`                    | The agent's `settings`, as the administrator set them                                                                                                                 |
| `brief`                       | The whole prompt, as above                                                                                                                                            |
| `task.model`                  | `<provider>/<model>`, as the project's `factory.yaml` resolves it                                                                                                     |
| `task.modelEndpoint`          | The base URL of the model's API: the egress proxy, which adds the credential. Send any value as the API key, such as `nightmill-proxy-managed`; the proxy replaces it |
| `task.prompt`                 | The stage's prompt with the ticket: what to do. It includes how to commit and what to report                                                                          |
| `task.instructions`           | What the agent is for, as **Agents** defines it: read it before the prompt                                                                                            |
| `task.principles`             | The project's principles, as paths in the workspace                                                                                                                   |
| `task.organizationPrinciples` | The organization's principles, by name, with their text                                                                                                               |
| `task.organizationSkills`     | Skills it may use: each with when to use it                                                                                                                           |
| `task.feedback`               | Review comments to address, when the stage runs again after changes were requested                                                                                    |
| `task.mcpServers`             | MCP servers (streamable HTTP), through nightmill's MCP proxy                                                                                                          |
| `task.readOnly`               | `true` for a run that only looks and answers, such as a review: what it changes is dropped                                                                            |
| `task.workspace`              | The git working copy, on the run's branch. Commit there: nightmill takes the branch as the run leaves it                                                              |
| `task.repositories`           | The project's other repositories, as tags in the working copy's git; `write: true` for one the run may change, on the branch `nightmill/write/<name>`                 |

`instructions`, `readOnly` and `repositories` are left out when they do not apply.

### The events

Write them to standard output, one JSON object per line:

| Event                                                                      | What it says                                                                        |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `{"type":"message","text":"…"}`                                            | What the agent says: what it does next, its answer                                  |
| `{"type":"tool","name":"Bash","input":{…}}`                                | A tool it uses, with the input                                                      |
| `{"type":"usage","model":"gpt-5.5","inputTokens":1200,"outputTokens":300}` | Tokens it used. Optional: `cacheReadTokens`, `cacheWriteTokens`, `costMicroUsd`     |
| `{"type":"log","text":"…"}`                                                | A note for the run's log                                                            |
| `{"type":"result","outcome":"succeeded","summary":"…"}`                    | The end of the work: `succeeded` with what it did, or `failed` with why. Last, once |

A line that is not one of these, such as what a tool printed, is kept in the
run's log as it is. So is standard error. The egress proxy counts every model's
tokens as well, and a run's cost comes from its count: what an agent reports
itself is only a lower bound.

### The run

- **A run succeeds** when the command exits with 0 after a `result` of
  `succeeded`. Without a `result`, or with a `failed` one, or with another exit
  code, it fails, and nightmill says why.
- **A stopped run**, by a person, at its timeout or when the budget runs out,
  has its container killed at once, without a signal first.
- **The sandbox:** uid 1000, a read-only root file system, the home directory
  and `/tmp` writable, no capabilities, and gVisor where the runner has it
  ([runner](runner.md)).
- **The network** is the egress proxy only. Its address is in `HTTPS_PROXY`,
  and it lets through the model endpoint, the MCP servers and the package
  registries the project allows. Nothing else.
- **No credentials** reach the container: nightmill refuses a run whose task or
  environment looks like it holds one.

## Building on the base image

The base image has Node.js 24, git, ripgrep and the usual tools, and runs as
uid 1000. Each release publishes it as
`ghcr.io/jeremiaseh/nightmill-agent-base:<version>`, signed, for amd64 and
arm64. Any other image will do as well, if it keeps to the contract.

[`examples/agents/hello`](../examples/agents/hello) is a complete agent in one
file: it reads the task, asks an OpenAI-compatible model for an answer, and
reports it with the contract's events. It changes no file, which a real agent
would:

```dockerfile
FROM ghcr.io/jeremiaseh/nightmill-agent-base:<version>
COPY agent.mjs /usr/local/lib/hello/agent.mjs
USER root
RUN printf '#!/bin/sh\nexec node /usr/local/lib/hello/agent.mjs "$@"\n' > /usr/local/bin/nightmill-agent \
 && chmod 0755 /usr/local/bin/nightmill-agent
USER 1000:1000
```

Build and push it, then add it under **Agents** with its digest
(`docker buildx imagetools inspect <image>` shows it).

To try an image by hand, give it a task as nightmill would:

```sh
mkdir -p try && cp task.json try/
docker run --rm --read-only --user 1000:1000 --tmpfs /tmp \
  -v "$PWD/try:/home/nightmill/.nightmill" -e HOME=/home/nightmill \
  -e NIGHTMILL_TASK=/home/nightmill/.nightmill/task.json \
  registry.example.com/agents/my-agent@sha256:… nightmill-agent
```

## The check contract

A [`check` stage](factory-yaml.md#checks) runs an image that is not an agent: a
scanner or a compliance tool. It keeps to a contract of its own, version 1,
whose JSON Schemas are
[`schemas/check-task.schema.json`](../schemas/check-task.schema.json) and
[`schemas/check-event.schema.json`](../schemas/check-event.schema.json).

**The task.** As for agents, nightmill writes it to the path in
`NIGHTMILL_TASK`, and starts the stage's `command` (default `nightmill-check`)
in the working copy, at the ticket's branch:

```json
{
  "contract": 1,
  "kind": "check",
  "home": "/home/nightmill",
  "settings": { "paths": ["src"] },
  "task": {
    "runId": "0f5c…",
    "stage": "secrets",
    "workspace": "/workspace",
    "base": "3a1e…",
    "failOn": "high"
  }
}
```

`git diff <base> HEAD` in `workspace` is the change to check; a check may look
at the whole working copy as well. `settings` is the stage's `with`.

**The events**, on standard output, one JSON object per line:

| Event                                                                                                 | What it says                                                                                              |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `{"type":"finding","severity":"high","title":"…","path":"src/a.ts","line":3,"rule":"…","detail":"…"}` | Something it found. `severity` is `critical`, `high`, `medium`, `low` or `info`; all but `title` optional |
| `{"type":"log","text":"…"}`                                                                           | A note for the run's log                                                                                  |
| `{"type":"result","outcome":"succeeded","summary":"…"}`                                               | The end, once: `succeeded` once it looked at everything, whatever it found; `failed` if it could not      |

Other lines, and standard error, are kept in the run's log as they are.

**nightmill decides**, not the check: the stage passes when no finding is as
bad as its `failOn`. Report everything you find; the organization sets the
threshold. A check that exits with another code than 0, or without a `result`
of `succeeded`, could not do its work: it is tried again, and then a person
looks.

**The check base image**, `ghcr.io/jeremiaseh/nightmill-check-base` with each
release (`images/check-base`), is what nightmill's own checks start from, and
yours can: Debian with git and jq, the user `nightmill` (uid 1000), and
`nightmill-sarif`, which turns a tool's SARIF report into findings:

```sh
scanner --format sarif --output /tmp/report.sarif .
nightmill-sarif < /tmp/report.sarif          # severities by each result's level
nightmill-sarif high "$workspace" < /tmp/report.sarif   # all high; paths relative to the workspace
```

A result's level gives its severity (`error` is high, `warning` medium, `note`
low, `none` info) unless you name one.

The sandbox is an agent's: uid 1000, a read-only root file system, the home
directory and `/tmp` writable, no capabilities, gVisor where the runner has it,
and no network but the stage's `network` profiles. What the check changes in
the working copy is dropped. [`examples/checks/todo`](../examples/checks/todo)
is a complete check in a few lines of shell, and `images/check-secrets` and
`images/check-licences` are nightmill's [own](factory-yaml.md#nightmills-checks).

## nightmill's own agents

`nightmill-harness <agent>` in the base image runs Claude Code, Codex, Gemini
CLI and OpenCode: it reads the task, writes each CLI's configuration, prompt,
skills and principles into the home directory, as each agent's page describes,
starts the CLI, and turns each line of its output into an event. Their images
and nightmill's server are those of the same release: an image of another
contract version says so and does not start.

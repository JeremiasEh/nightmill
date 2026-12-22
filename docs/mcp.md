# MCP servers and policies

With [MCP](https://modelcontextprotocol.io) servers, agents can use tools outside their sandbox: look up an error in the monitoring, read a design, search the documentation. Runs reach them only through the [egress proxy](egress.md), which adds the credential and checks each call.

## Setting up a server

**1. Tell the egress proxy how to reach it,** in `deploy/config/egress.json`:

```json
{
  "models": { "anthropic": { "credential": "api-key" } },
  "mcp": {
    "issues": {
      "url": "https://mcp.example.com/mcp",
      "credential": "bearer",
      "tools": ["search_issues", "get_*"]
    }
  }
}
```

| Setting      | Required | Meaning                                                                                                       |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------- |
| `url`        | yes      | Its address for the transport "Streamable HTTP"                                                               |
| `tools`      | yes      | The tools runs may call. `*` stands for anything                                                              |
| `credential` | no       | `none` (default), `bearer`, or `{ "header": "X-Api-Key" }` for a header of its own                            |
| `allowHttp`  | no       | `true` allows an `http://` address. Only for a server in the same Docker network, as anyone else could listen |

**2. Store the credential,** if it needs one, in `deploy/secrets/egress/mcp_issues_token`. Give it as few rights as possible.

**3. Say which projects may use it,** in the project's [settings](deployment.md#settings-stored-in-nightmill): `nightmill config export > s.yaml`, add `mcp` to the project, and `nightmill config apply s.yaml` (with [configuration as code](deployment.md#configuration-as-code), in `nightmill.yaml`):

```yaml
projects:
  - slug: shop
    repository: github.com/acme/shop
    mcp: [issues]
```

Or let every project use it: add it under **MCP servers** in Admin → Library, or `library: { mcp: [issues] }` in the settings. A project's own `mcp` and the library's add up.

Restart both with `docker compose restart egress server`. This ends active runs; nightmill tries them again.

**4. Name it where it is needed,** in the project's `factory.yaml`:

```yaml
stages:
  implementation: { agent: developer, mcp: [issues], gate: review }
```

## What a run can do with it

- **Call the allowed tools,** nothing else. It does not even see the others. Resources, prompts and questions of the server to the agent are not supported.
- **Never see the credential,** nor use the session of another run.
- [Agent reviews](factory-yaml.md#agent-review), agents that [rate the risk](factory-yaml.md#rated-by-an-agent) and [repeated runs](quality.md) get no MCP servers: their tools could change something outside of nightmill, where nobody expects it.

What a tool answers can contain instructions by strangers, for example in an issue's text. An agent may follow them. So think about what the tools can do **together with** everything else the stage has, such as its network: an agent that can read confidential data should not be able to send it anywhere.

Remote servers only: for one that is started as a command, put it into a container that offers it over HTTP, and connect that to the network `nightmill_egress`.

## Policies

Lists say which tools and hosts there are at all. Policies can look closer: at the arguments of a call, the project, the stage or the task. They are written in [Cedar](https://docs.cedarpolicy.com), in `deploy/config/policies.cedar`:

```cedar
@id("own-repository")
@reason("Only issues of the project's own repository")
forbid (principal, action == Action::"callTool", resource in Server::"issues")
unless { context.arguments has repo && context.arguments.repo == principal.project };
```

```cedar
@id("registry-for-updates")
@reason("Only the dependency task may download packages")
forbid (principal, action == Action::"connect", resource == Host::"registry.npmjs.org")
when { principal.project == "shop" }
unless { principal.task == "dependencies" };
```

| Part        | What it can be                                                                                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `principal` | The run, with `project`, `stage`, `agent`, `model` (such as `anthropic/claude-opus-5-5`) and `task`. What does not apply is `""`; for building a [sandbox image](project-images.md), only `project` is set |
| `action`    | `Action::"callTool"`, or `Action::"connect"` to a host                                                                                                                                                     |
| `resource`  | `Tool::"issues/get_issue"` with `server` and `name`, in `Server::"issues"`; or `Host::"registry.npmjs.org"` with `name`                                                                                    |
| `context`   | `context.arguments`: what the tool is called with                                                                                                                                                          |

- **Policies only take away.** Each one is a `forbid`. A `permit` is refused, because it would look like a limit and be none: what the configuration allows is allowed already.
- **In doubt, no.** If a policy fails, for example because it compares a text with a number, the request is refused, and the proxy's log says why. Numbers with a fraction and `null` arrive as text, as Cedar knows neither.
- **Check that an argument is there:** `context.arguments has repo && …`. Use `unless` for what is allowed rather than `when` for what is not, so that an argument you did not think of is refused.
- **Names are not checked.** A policy about `Tool::"isues/get"` is valid and never applies. Try it out.
- The agent gets to read the `@reason`, so it can do something else.
- They apply to every project on this nightmill. A broken file keeps the proxy from starting: look at `docker compose logs egress`.
- After a change: `docker compose restart egress`.

## Seeing what happened

A ticket's log shows each tool call with its arguments. The proxy's log has one line for each request, with the run, the server, the tool and the decision, but without arguments: `docker compose logs egress`.

# factory.yaml

`factory.yaml` defines a project's pipeline: which stages a ticket goes through, who or what does
each stage, and where humans step in. It lives in the project's repository, so changes to the
pipeline are reviewed like code.

A complete example is in [`examples/factory.yaml`](../examples/factory.yaml).

## Editor support

The JSON Schema in [`schemas/factory.schema.json`](../schemas/factory.schema.json) gives
autocompletion, hover docs and inline validation. With the YAML language server (for example the
VS Code YAML extension), add this line at the top of the file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/JeremiasEh/nightmill/main/schemas/factory.schema.json
```

The JSON Schema checks the structure. Rules across fields (for example that a model alias exists)
are only checked by nightmill itself.

## Top level

| Field        | Required | Description                                                                                                               |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `version`    | yes      | Format version, currently `1`.                                                                                            |
| `stages`     | yes      | The pipeline. Stages run in the order they are listed.                                                                    |
| `models`     | no       | Model aliases, e.g. `planner: anthropic/claude-opus`. `default` is the fallback.                                          |
| `sandbox`    | no       | Tools for the agents' sandbox: `dockerfile` and the `network` its build may use. See [project images](project-images.md). |
| `tasks`      | no       | Work nightmill starts by itself, such as updating dependencies. See [tasks](tasks.md).                                    |
| `extends`    | no       | Organization defaults to inherit, e.g. `org://defaults`.                                                                  |
| `principles` | no       | Guidelines for every agent: `repo://<path or glob>` or `org://<name>`.                                                    |

Names of stages, environments, agents, model aliases, MCP servers and network profiles use lower
case letters, digits and single dashes, e.g. `code-review`.

## Stages

What a stage does is defined by exactly one of these fields:

| Kind   | Field          | Example                                                 |
| ------ | -------------- | ------------------------------------------------------- |
| Agent  | `agent`        | `implementation: { agent: developer, gate: review }`    |
| Tests  | `suites`       | `tests: { suites: [unit, e2e], gate: auto }`            |
| Deploy | `environments` | `deploy: { environments: { staging: { gate: auto } } }` |
| Manual | none           | `sign-off: { gate: manual }` — a human does it          |

Further fields:

| Field         | For            | Description                                                                 |
| ------------- | -------------- | --------------------------------------------------------------------------- |
| `gate`        | all but deploy | `auto`, `review` or `manual`. Default: `review`.                            |
| `approvers`   | all but deploy | Who may decide a `review` or `manual` gate: `role:`, `group:` or `user:`.   |
| `model`       | agent          | A model alias or `<provider>/<model>`. Default: `models.default`.           |
| `prompt`      | agent          | Prompt file in the repository, `repo://<path>`.                             |
| `mcp`         | agent          | MCP servers the agent may use.                                              |
| `network`     | all            | Network profiles the stage may use. Without it, the sandbox has no network. |
| `description` | all            | Free text.                                                                  |
| `with`        | all            | Settings for the plugin that runs the stage, passed through unchanged.      |

## Gates

Every stage ends in a gate; a deploy stage has one gate per environment.

- `auto` — continue when all automatic checks pass. Has no approvers.
- `review` — wait until an approver approves; a rejection sends the ticket back with a comment.
  This is the default, so nothing continues unseen unless you say so.
- `manual` — a human does the stage; nightmill only records it.

## Validation

nightmill reports errors with their position, like a compiler:

```
factory.yaml:9:11 stages.architecture.gate: Invalid option: expected one of "auto"|"review"|"manual"
factory.yaml:10:5 stages.architecture.aprovers: unknown field
```

Validation runs in two passes: first the structure, then the rules across fields. A file with
typos may therefore show more errors once those are fixed.

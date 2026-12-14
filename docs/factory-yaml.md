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
| `risk`       | no       | Makes `auto` gates stop risky changes; see [Risk](#risk).                                                                 |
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
| `agentReview` | agent          | A second agent reviews the work first; see [below](#agent-review).          |
| `mcp`         | agent          | [MCP servers](mcp.md) the agent may use, of those the project is given.     |
| `network`     | all            | Network profiles the stage may use. Without it, the sandbox has no network. |
| `description` | all            | Free text.                                                                  |
| `with`        | all            | Settings for the plugin that runs the stage, passed through unchanged.      |

## Agent review

A second agent can check a pull request before a human sees it:

```yaml
stages:
  implementation:
    agent: developer
    gate: review
    agentReview: true
```

It gets the ticket, the stage's prompt and the changes, and either approves or asks for changes. It also goes through what the ticket asks for and says what is done. Its findings appear as a comment on the pull request and on the [review page](web.md#review). If it asks for changes, the first agent works on them, and the review looks again. After that, the stage's gate decides as usual.

| Setting in `agentReview` | Default           | Description                                                                     |
| ------------------------ | ----------------- | ------------------------------------------------------------------------------- |
| `model`                  | the stage's model | Another model notices other things                                              |
| `prompt`                 | built in          | What to look for, as `repo://<path>`                                            |
| `agent`                  | the stage's agent | Another agent of the instance                                                   |
| `network`                | none              | Network profiles, for example to install what the tests need                    |
| `rounds`                 | `1`               | How often it may send the work back before a human looks. `0`: it only comments |

- **It does not replace your review.** The agent reads what another agent wrote, and can be wrong or misled by it. It only spares you the obvious findings.
- **If in doubt, you decide.** If it still asks for changes after the last round, or fails, the ticket waits for a human and says why, also at an `auto` gate.
- **It costs money:** each review is a run of its own, called `<stage>.review`, and counts towards the [budget](deployment.md#budgets). With `rounds: 1` a ticket takes up to four runs instead of one, retries not included.

## Gates

Every stage ends in a gate; a deploy stage has one gate per environment.

- `auto` — continue when all automatic checks pass. Has no approvers.
- `review` — wait until an approver approves; a rejection sends the ticket back with a comment.
  This is the default, so nothing continues unseen unless you say so.
- `manual` — a human does the stage; nightmill only records it.

## Risk

nightmill rates every change as low, medium or high risk. It shows the rating with its reasons in the pull request and in the inbox. With a `risk` section, the rating also counts at the gates:

```yaml
risk:
  critical: ["src/payments/**"]
  approvers: [role:architect]
```

- **An `auto` gate** lets a change pass only if its risk is low. Otherwise, or if the risk is not known, it waits for a review.
- **A `review` gate** waits as always. The rating never makes a gate weaker.

| Setting     | Default                | Meaning                                                                                            |
| ----------- | ---------------------- | -------------------------------------------------------------------------------------------------- |
| `auto`      | `low`                  | `medium`: `auto` gates let medium risk pass too. High risk always waits.                           |
| `critical`  | none                   | Paths or globs that are always high risk                                                           |
| `harmless`  | `docs/**`, `**/*.md`   | Paths or globs that do not count. `critical` and the instructions of agents count all the same.    |
| `maxLines`  | `300`                  | More changed lines than this are medium risk. Tests and lock files are not counted.                |
| `approvers` | the gate's `approvers` | Who decides about high risk, **instead of** the gate's approvers. Fewer people, not a second vote. |

`risk: {}` takes all defaults.

### How it is rated

Only by the diff of the whole pull request, with fixed rules. No model takes part, so nothing an agent writes can talk the risk down. The most serious finding counts:

| Risk   | The change                                                                                                                                                                               |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| high   | is in a `critical` path                                                                                                                                                                  |
| high   | touches what instructs agents: `factory.yaml`, `.nightmill/` (but not its tickets), `.claude/`, `CLAUDE.md`, `AGENTS.md`, and the files named under `principles`, `prompt` and `sandbox` |
| high   | touches database migrations or the definition of CI jobs                                                                                                                                 |
| high   | touches files named after login, permissions or secrets, such as `src/auth/session.ts`                                                                                                   |
| medium | touches dependencies, or how the software is built or run (Dockerfile, Compose, Makefile, Terraform)                                                                                     |
| medium | deletes or shortens tests, or changes code without adding to any test                                                                                                                    |
| medium | is larger than `maxLines`                                                                                                                                                                |
| low    | does none of this                                                                                                                                                                        |

The rules go by names. A security-relevant file with an ordinary name looks ordinary to them, so list such paths under `critical`.

## Validation

nightmill reports errors with their position, like a compiler:

```
factory.yaml:9:11 stages.architecture.gate: Invalid option: expected one of "auto"|"review"|"manual"
factory.yaml:10:5 stages.architecture.aprovers: unknown field
```

Validation runs in two passes: first the structure, then the rules across fields. A file with
typos may therefore show more errors once those are fixed.

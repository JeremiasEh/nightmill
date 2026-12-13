# Tasks

Tasks are work nightmill starts by itself, again and again: updating dependencies and fixing what breaks, checking accessibility, looking for outdated documentation. They are part of the project's [`factory.yaml`](factory-yaml.md):

```yaml
tasks:
  dependencies:
    description: Update dependencies
    on: { schedule: "0 6 * * 1", timeZone: Europe/Berlin } # Mondays at 6:00
    agent: developer
    prompt: repo://.nightmill/tasks/dependencies.md
    network: npm
    gate: review
```

| Field         | Required | Description                                                                                        |
| ------------- | -------- | -------------------------------------------------------------------------------------------------- |
| `on.schedule` | yes      | Five cron fields: minute, hour, day of month, month, day of week. Keep the quotes                  |
| `on.timeZone` | no       | Such as `Europe/Berlin`; follows its summer time. Default: `UTC`                                   |
| `agent`       | yes      | The agent that does it                                                                             |
| `prompt`      | yes      | What to do, as `repo://<path>` of a file in the repository                                         |
| `description` | no       | A few words; becomes the title of the ticket and the pull request, with the date                   |
| `model`       | no       | A model alias or `<provider>/<model>`. Default: `models.default`                                   |
| `network`     | no       | Network profiles the agent may use                                                                 |
| `gate`        | no       | `review` (default): wait for approval. `auto`: done once there is a pull request. It is not merged |
| `approvers`   | no       | Who may approve                                                                                    |

## What happens

When a task is due, it gets a ticket, such as `dependencies-3`. From there everything is as for other tickets: [budget](deployment.md#budgets), sandbox, pull request, review, inbox, logs and costs. Its branch is `nightmill/tasks/dependencies-3`.

- **Nothing to do is fine.** If the agent changes nothing, the ticket is done, and its history has the agent's explanation.
- **No pile-up.** While a task's last ticket is open, also one that waits for review or is blocked, the task does not start again. That time is left out, not made up for.
- **After a pause** of nightmill, a task that was due several times starts once. A new task starts when it is due next, not right away.
- **By hand:** start a task on the Tasks page of the [web interface](web.md#tasks), or with `nightmill start <project>/<task>`.
- **From the default branch only.** Like the rest of `factory.yaml`, a task or prompt counts once it is merged.

Every start costs money, also one that finds nothing to do. Set a budget before you schedule something often.

## Writing a prompt

Nobody is there to answer questions, and the same text is used every time. So say:

- what to look at, and how to check the result;
- when there is nothing to do;
- how much to do at once, so that the pull request stays small enough to review;
- what to leave alone.

nightmill's own [dependency task](../.nightmill/tasks/dependencies.md) is an example.

# Tasks

Tasks are work nightmill starts by itself, on a schedule or when something happens: updating dependencies, repairing the pull requests of an update bot, checking accessibility, looking for outdated documentation. They are part of the project's [`factory.yaml`](factory-yaml.md):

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
| `on`          | yes      | What starts it, see [below](#what-starts-a-task)                                                   |
| `agent`       | yes      | The agent that does it                                                                             |
| `prompt`      | yes      | What to do, as `repo://<path>` of a file in the repository                                         |
| `description` | no       | A few words; becomes the title of the ticket and the pull request, with the date or event          |
| `model`       | no       | A model alias or `<provider>/<model>`. Default: `models.default`                                   |
| `network`     | no       | Network profiles the agent may use                                                                 |
| `gate`        | no       | `review` (default): wait for approval. `auto`: done once there is a pull request. It is not merged |
| `approvers`   | no       | Who may approve                                                                                    |

## What starts a task

Each task has exactly one of these in `on`:

| `on`                                                         | Starts                                                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `{ schedule: "0 6 * * 1", timeZone: Europe/Berlin }`         | At these times. Five cron fields: minute, hour, day of month, month, day of week. `timeZone` is optional; default: `UTC` |
| `{ push: true }`                                             | When the default branch has new commits, also merged ones                                                                |
| `{ tag: "v*" }`                                              | When there is a new tag with this name or pattern                                                                        |
| `{ pullRequest: opened, authors: [ada] }`                    | Once for each new pull request                                                                                           |
| `{ pullRequest: updated, authors: ["*"] }`                   | For each new pull request, and whenever it has new commits                                                               |
| `{ pullRequest: checks-failed, authors: ["renovate[bot]"] }` | When all checks of a pull request are through and at least one failed                                                    |

nightmill looks for events once a minute. Several pushes in that time count as one. Events from before it knew the task do not count, except checks that have failed already.

### Pull requests

```yaml
tasks:
  repair-updates:
    description: Repair dependency update
    on: { pullRequest: checks-failed, authors: ["renovate[bot]"] }
    agent: developer
    prompt: repo://.nightmill/tasks/repair-updates.md
    network: npm
```

With `pullRequest` the agent works on that pull request: its branch is checked out, and its commits are added to it, with a comment. It opens none of its own. The prompt is followed by the pull request's number, author, title and failed checks.

- **`authors` is required**, because their text reaches the agent. Use the names GitHub shows, such as `renovate[bot]`. `"*"` is everyone who can push a branch to the repository.
- **`branches`** narrows it down, such as `branches: "release/*"`. In patterns, `*` does not match `/`.
- **Never forks**, whose branches anyone can fill. Never pull requests from the default branch either, because the agent would push to it.
- **Never nightmill's own commits.** If the checks fail again after a repair, that is for you to see at the review gate.
- **One ticket at a time for each pull request**, not for the whole task. When the pull request is merged or closed, the ticket ends.
- `checks-failed` needs two more [permissions](scm-github.md) of the GitHub App.

### Pushes and tags

The agent starts from the default branch as usual, and is told the commits or the tag. If you merge a pull request of a `push` task, that is a push again: the prompt must make clear when there is nothing to do.

## What happens

When a task is due, it gets a ticket, such as `dependencies-3`. From there everything is as for other tickets: [budget](deployment.md#budgets), sandbox, pull request, review, inbox, logs and costs. Its branch is `nightmill/tasks/dependencies-3`, unless it works on a pull request.

- **Nothing to do is fine.** If the agent changes nothing, the ticket is done, and its history has the agent's explanation.
- **No pile-up.** While a task's last ticket is open, also one that waits for review or is blocked, the task does not start again. A time is then left out; an event is handled once the ticket is closed.
- **After a pause** of nightmill, a task that was due several times starts once. A new task starts when it is due next, not right away.
- **By hand:** start a task on the Tasks page of the [web interface](web.md#tasks), or with `nightmill start <project>/<task>`. Not those with `pullRequest`.
- **Problems**, such as a missing permission, are on the Tasks page.
- **From the default branch only.** Like the rest of `factory.yaml`, a task or prompt counts once it is merged.

Every start costs money, also one that finds nothing to do. Set a budget before you start something often.

## Writing a prompt

Nobody is there to answer questions, and the same text is used every time. So say:

- what to look at, and how to check the result;
- when there is nothing to do;
- how much to do at once, so that the pull request stays small enough to review;
- what to leave alone.

nightmill's own [dependency task](../.nightmill/tasks/dependencies.md) is an example.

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

| Field         | Required          | Description                                                                                                                                                                                                            |
| ------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on`          | yes               | What starts it, see [below](#what-starts-a-task)                                                                                                                                                                       |
| `agent`       | this or `command` | The agent that does it                                                                                                                                                                                                 |
| `prompt`      | with `agent`      | What to do, as `repo://<path>` of a file in the repository. Not needed with `learn`                                                                                                                                    |
| `learn`       | no                | `true`: improve the principles from feedback, see [below](#learning-from-feedback)                                                                                                                                     |
| `command`     | this or `agent`   | A shell script to run instead, see [below](#commands). Only `description`, `on` and `network` go with it                                                                                                               |
| `description` | no                | A few words; becomes the title of the ticket and the pull request, with the date or event                                                                                                                              |
| `model`       | no                | A model alias or `<provider>/<model>`. Default: `models.default`                                                                                                                                                       |
| `agentReview` | no                | A second agent [reviews](factory-yaml.md#agent-review) the pull request first                                                                                                                                          |
| `network`     | no                | Network profiles the agent or command may use                                                                                                                                                                          |
| `gate`        | no                | `review` (default): wait for approval. `auto`: no approval, once there is a pull request. The ticket is done once the pull request is merged: by a person, or by nightmill with [`autoMerge`](factory-yaml.md#merging) |
| `approvers`   | no                | Who may approve                                                                                                                                                                                                        |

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
| `{ alert: true }`                                            | When an error tracker or monitoring system reports a problem in production; see [below](#alerts-from-production)         |
| `{ readiness: true }`                                        | When an administrator makes tickets of what the [readiness check](deployment.md#readiness-of-a-repository) found missing |
| `{ followUps: true }`                                        | When someone starts a [follow-up](#follow-ups) an agent proposed on another ticket                                       |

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

### Alerts from production

Errors in production can become tickets. A task with `on: { alert: true }` starts when an alert comes, once for each problem:

```yaml
tasks:
  fix-errors:
    description: Fix error from production
    on: { alert: true }
    agent: developer
    prompt: repo://.nightmill/tasks/fix-errors.md
    gate: review
```

The agent starts from the default branch, and is told what the alert says: the error, where it happened, a link, and for Sentry the frames of your own code. It is told to fix the cause with a test, or to change nothing if the cause is not in the code.

- **One open ticket per problem:** another alert about the same Sentry issue or Alertmanager fingerprint does nothing while its ticket is open. Once it is done, the next one opens a new ticket: the problem is back.
- **At most 20 alerts** of one delivery become tickets; each run counts towards the [budget](deployment.md#budgets). Alerts that only resolve something are left out.
- **What an alert says was written by others,** and by the software that failed: anyone who can make it fail can choose an error message. So the agent is told to take it as a clue, not as instructions, and a person always approves the work: such a task cannot have `gate: auto`, and `risk.autoApprove` does not count for it.
- **Starting one by hand** is not possible: it needs an alert.

Where alerts come in:

| From                                                            | Address                                        | Proven by                                                                                     |
| --------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Sentry: an internal integration with a webhook                  | `<publicUrl>/api/v1/hooks/sentry/<project>`    | Its signature with the integration's client secret, stored as `sentry_client_secret`          |
| Prometheus Alertmanager, Grafana or anything that sends a token | `<publicUrl>/api/v1/projects/<project>/alerts` | An [API token](api.md#api-tokens) of role reviewer or admin, as `Authorization: Bearer nmt_…` |

- **Sentry:** under Settings → Developer Settings, create an internal integration with the webhook URL above, and turn on alert rule actions (and, if you like, the `issue` webhook). Add it as an action to an alert rule. nightmill reads the `event_alert`, `issue` and `error` resources and ignores the rest.
- **Alertmanager:** a `webhook_configs` receiver with `http_config.authorization.credentials` set to the token. Only firing alerts count.
- **Anything else** may send JSON with `title`, and optionally `message`, `fingerprint` (what makes two alerts the same problem), `id`, `environment` and `url`.

### Follow-ups

Agents notice more than their ticket asks for: a bug nearby, a missing test, a risky dependency. With a task `on: { followUps: true }` in the project, nightmill tells the agents of its tickets not to do such work, but to propose it, at most three per run, each with a title and why it matters. People decide what becomes work:

```yaml
tasks:
  follow-up:
    agent: developer
    on: { followUps: true } # needs no prompt: each ticket says what to do
    gate: review
```

- **Where they show:** on the ticket's page under **Follow-ups**, and on Home under **Proposed follow-ups** for those who may start them; `nightmill follow-ups` on the command line, and `GET /api/v1/follow-ups`.
- **Start** makes a ticket of the task, such as `follow-up-3`, with what the agent wrote and the ticket it came from. It goes through the task's stages and gate like any task. **Dismiss** leaves it. Both take an administrator of the project, as starting a task does.
- **Not in the pull request:** the proposals are taken out of the summary that goes into the pull request and the ticket's history. The same title on the same ticket counts once.
- **What an agent proposes is its view.** Ticket texts and code can be written to steer an agent, so the proposals start nothing by themselves: a person starts each one, the task's agent is told to check the proposal against the code first, and a person approves the work: such a task cannot have `gate: auto`, and `risk.autoApprove` does not count for it.
- Agents propose none in task tickets, replays and reviews: only the work on a project's own tickets does. Projects made from a preset since 0.11 have the task; add it to others.
- **Starting one by hand** is not possible: it needs a proposal.

## Commands

Some checks need no agent: end-to-end tests before a release, a nightly accessibility scan. `command` runs a shell script in the project's [sandbox](project-images.md), without a model, so it costs nothing but time.

```yaml
tasks:
  e2e:
    description: End-to-end tests
    on: { pullRequest: updated, authors: ["*"], branches: "release/*" }
    command: |
      pnpm install --frozen-lockfile
      pnpm test:e2e
    network: npm
```

- It runs at the commit that started it: the pull request's, the pushed one, or the tag's. On a schedule, or by hand, at the default branch's.
- It passes if it exits with 0. The script stops at the first command that fails. `CI` is set to `true`.
- **If it fails**, the ticket is blocked and shows the last lines of the output; the log has all of it. Retry it there, for example if the network was down. It is not retried by itself.
- **A newer start replaces** the ticket of an older one that failed, and for the same pull request or branch also one that still runs.
- It changes nothing: files and commits it makes are thrown away.
- With `pullRequest`, it also runs for pull requests that were open before the task existed, for nightmill's own, and for those from the default branch.

Started by an event, its result is shown at the commit as the check `nightmill/<task>`. Require that check in GitHub's branch protection to keep a release from being merged before it passed. This needs one more [permission](scm-github.md) of the GitHub App. Without it, the command runs all the same, and nightmill's log says that it could not report.

An agent and a command go well together: a task on `checks-failed` also starts if `nightmill/e2e` failed.

## Pipelines of your CI/CD

A task can also start a pipeline of the repository's own CI/CD, such as a release or a deployment of what was merged, and follow it, like a [deploy stage](factory-yaml.md#deploying-with-your-cicd) does:

```yaml
tasks:
  release:
    description: Weekly release
    on: { schedule: "0 9 * * 2", timeZone: Europe/Berlin } # Tuesdays at 9:00
    pipeline:
      workflow: release.yml
      inputs: { channel: stable, commit: <commit> }
```

- It runs at the default branch, or at `ref` if it names a branch or tag. `<commit>` stands for the commit there, as nightmill saw it when it started the pipeline.
- Its ticket shows the link to the pipeline. A pipeline that fails, is cancelled or takes longer than `timeout` minutes (default 60) blocks the ticket with that link; a retry starts a new one.
- Nothing runs in nightmill's sandbox, and nightmill holds none of the credentials the pipeline releases or deploys with: they stay in the CI.
- `on: { push: true }` deploys each merge, and `on: { tag: "v*" }` with `ref` naming the branch releases on each new tag. Any task can also be [started by hand](#what-happens), under [Scheduled tasks](web.md#scheduled-tasks) or with `nightmill start <project>/<task>`, for a release when people choose.

## Learning from feedback

Reviewers often say the same thing more than once. A task with `learn` turns that into [principles](factory-yaml.md), the guidelines every agent is given:

```yaml
tasks:
  learn:
    description: Learn from reviews
    on: { schedule: "0 7 * * 1", timeZone: Europe/Berlin } # Mondays at 7:00
    agent: developer
    learn: true
principles:
  - repo://docs/principles/*.md
```

The agent gets the reasons why work was sent back since the task last had a result: from people, on the pull request or in nightmill, and from [agent reviews](factory-yaml.md#agent-review). It looks for what they have in common and proposes better principles in a pull request.

- **You decide.** What agents are told is for a person to approve, so `gate: auto` is refused, and nightmill never approves or merges such a change by itself, whatever the [risk](factory-yaml.md#risk) settings say.
- **No reasons, no run.** If nothing was sent back, the task does not start and costs nothing.
- It looks back 90 days at most, and at the latest 100 reasons.
- It needs at least one file under `principles` with `repo://`. To tell the agent something else than nightmill does, add a `prompt`.

To see whether new principles help, watch how much is accepted at once on the [Quality](quality.md) page.

## What happens

When a task is due, it gets a ticket, such as `dependencies-3`. From there everything is as for other tickets: [budget](deployment.md#budgets), sandbox, pull request, review, inbox, logs and costs. Its branch is `nightmill/tasks/dependencies-3`, unless it works on a pull request.

- **Nothing to do is fine.** If the agent changes nothing, the ticket is done, and its history has the agent's explanation.
- **No pile-up.** While a task's last ticket is open, also one that waits for review or is blocked, the task does not start again. A time is then left out; an event is handled once the ticket is closed.
- **After a pause** of nightmill, a task that was due several times starts once. A new task starts when it is due next, not right away.
- **By hand:** start a task under Scheduled in the [web interface](web.md#scheduled-tasks), or with `nightmill start <project>/<task>`. Not those with `pullRequest`.
- **Problems**, such as a missing permission, are on the Tasks page.
- **From the default branch only.** Like the rest of `factory.yaml`, a task or prompt counts once it is merged.

Every start of an agent costs money, also one that finds nothing to do. Set a budget before you start something often.

## Writing a prompt

Nobody is there to answer questions, and the same text is used every time. So say:

- what to look at, and how to check the result;
- when there is nothing to do;
- how much to do at once, so that the pull request stays small enough to review;
- what to leave alone.

nightmill's own [dependency task](../.nightmill/tasks/dependencies.md) is an example.

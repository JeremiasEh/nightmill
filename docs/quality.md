# Quality: compare models and prompts

Is the cheaper model good enough? Does the new prompt help? The **Quality** page of the [web interface](web.md) answers with numbers from your own tickets.

## How work was received

For each stage, by model and version of its instructions, over the tickets finished in the last 90 days:

- **Accepted at once:** done with the first result, without being sent back by a person or an agent review. Work that nightmill [approved by itself](factory-yaml.md#risk) counts too.
- **Results per ticket:** 1.0 means that nothing was ever sent back.
- **Cost and time per ticket,** with retries and agent reviews.
- **Instructions:** a short code that changes whenever the text of the stage's prompt does. Runs from before nightmill kept it have none.

## Repeating runs

An admin can do earlier runs again with **another model**, with **the prompt of another branch**, or both: several at once on the Quality page, or a single one from its log on the ticket's page.

A replay is like the original run: the same commit, the same ticket text, the same review comments if it was a rework. What differs is what you change, and the [sandbox image](project-images.md) and network profiles, which are today's.

- **Nothing is published.** The result stays in nightmill: no branch, no comment on the ticket.
- **An agent reviews each result,** unless you switch that off. It is the stage's own [agent review](factory-yaml.md#agent-review), or one with the stage's agent and usual model. So all variants have the same judge.
- **No MCP servers.** Their tools may change something outside, so a replay does without [them](mcp.md). Keep that in mind when you compare stages that use some.
- **It costs money,** about as much as the runs did the first time, plus the reviews. It counts towards the project's [budget](deployment.md#budgets). At most 20 runs at once; they start after the tickets that are waiting.
- **Nobody has to decide anything.** A replay that fails just says so.

Runs can be repeated if they succeeded, an agent did them, and nightmill still has their commit. nightmill keeps what each agent was told in its database for this, including the ticket's text.

## Trying out a prompt in a pull request

1. Change the prompt file on a branch, and open a pull request.
2. On the Quality page, enter the branch under **Prompt from branch**, and start.
3. Once all replays are done, nightmill shows the comparison in that pull request.

Only the stage's prompt file is taken from the branch, as it is at that moment. Changes to `factory.yaml` or the principles are not.

## Reading the result

The agent review is a hint, not the truth: look at the replays yourself before you change something important. The same run can turn out differently the next time, so a few runs show a direction, not a proof. To see how much chance plays in, repeat runs without changing anything.

## Delivery

The Delivery page says how the work goes as a whole, week by week: for all projects, each [project group](deployment.md#project-groups) or each project. Quality looks at a stage's work; Delivery at what came of the tickets.

- **Accepted:** tickets whose change was merged that week. All the figures below are of those.
- **Lead time:** from the ticket coming in to its merge, the median and the 85th percentile, so that a few slow tickets show.
- **Autonomous:** no person had to decide, answer or step in on the way. Approving and merging by nightmill itself, by the project's rules, count as autonomous.
- **Interventions:** a person did more than approve: sent the work back, answered the agent's questions, took the ticket over, or tried a stage again.
- **Rework:** sent back at a gate at least once.
- **Change failures:** merged changes that failed afterwards, counted in the week they were merged ([below](#change-failures)). The change failure rate is their share of the accepted tickets.
- **Cost per accepted ticket:** what all runs of those tickets cost, with their retries and reviews.
- **Production alerts:** tickets opened that week from [alerts](tasks.md#alerts-from-production), errors that reached production; per accepted ticket, the share that broke something somewhere, roughly.

Weeks begin on Monday, in UTC; replays of earlier runs do not count. Everyone sees the projects of their organizations. `nightmill delivery [--project p | --group g] [--weeks n]` prints the same table, and `GET /api/v1/delivery?weeks=12` answers it as JSON, also to an [API token](api.md#api-tokens).

### Change failures

A change failure is a merged change that turned out to be wrong after the merge. nightmill counts two kinds:

- **Reverted:** every quarter of an hour, nightmill looks at the new commits on the default branch of each project's repository (and of its other repositories that tickets change). A commit that says `This reverts commit <sha>`, as `git revert` and the code hosts' Revert buttons write it, counts as reverting a ticket's change when the reverted commit is the change's last commit, the merge commit that brought it in, or a squashed or merge commit naming its pull request (`(#12)`, `pull request #12`, `!12`, its address or its branch). A revert of a revert does not count. The ticket's page says which commit it was.
- **Reported:** whoever may review the project reports one on the ticket's page (**Report a failure…**), with `nightmill failure <ticket> -m "what failed"`, or with `POST /api/v1/tickets/:id/failure`, also from an API token, so that an incident tool can do it. Use it for what a revert does not show: an incident, a rollback, a fix that had to follow.

A ticket has one failure at most. A project's administrators can say that one was none (**Not a failure**, `nightmill failure <ticket> --dismiss`): it stays on the ticket, dismissed, and no longer counts, and the same revert is not recorded again. Reports and dismissals are in the [audit log](deployment.md#tamper-evident-audit-log); `nightmill_change_failures_total` counts them by project and kind ([Observability](observability.md)).

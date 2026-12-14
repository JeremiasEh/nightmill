# Web interface

Shows what nightmill is working on and what waits for you. `server` serves it at `http://localhost:7080`, next to the [API](api.md) it is built on.

## Opening it

1. Create an account; nightmill shows its password once. For several people, see [Accounts and login](login.md):

   ```sh
   docker compose exec server nightmill user add you@example.com --name "Your Name"
   ```

2. Open `http://localhost:7080` on the host. From another computer, use an SSH tunnel (`ssh -L 7080:localhost:7080 <host>`) or a reverse proxy; see [Reaching it](api.md#reaching-it).

## Board

All tickets, or those of one project, in four columns:

| Column            | Shows                                                                     |
| ----------------- | ------------------------------------------------------------------------- |
| Waiting for you   | Work to review, stages a human does, and tickets that are stuck, with why |
| In progress       | An agent works on it, or its result is being published                    |
| Open              | Not started yet                                                           |
| Recently finished | The last 20 that are done or cancelled                                    |

## Inbox

Everything that waits for a human, longest first, with the pull request, why it waits, how [risky](factory-yaml.md#risk) the change is and what the agent says it did.

| Action          | Does                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| Approve         | The ticket goes on to the next stage, or is done after the last one. Does not merge the pull request |
| Request changes | Needs a comment. The agent gets it and works on the same pull request again                          |
| Try again       | Repeats what failed, for a ticket that is blocked                                                    |
| Cancel ticket   | Stops the ticket for good, also a run that is going on. A pull request stays open                    |

You decide about the run you saw: if the ticket has moved on in the meantime, nightmill refuses. Reviews in the pull request and the [command line](deployment.md#command-line) work as before. The inbox also lists gates that only other [approvers](login.md#roles) may decide; nightmill refuses there too.

The same actions are on the ticket's page. You only see those your [role](login.md#roles) allows.

## Tasks

The [tasks](tasks.md) of all projects: what starts them and when, what became of the last ticket, and a button to start one now.

## Quality

How the work of each stage was received, by model and prompt. Admins can repeat earlier runs with others and compare; see [Quality](quality.md).

## Costs

What finished runs cost today, this month or in total, by project, stage and model, and how much of each project's [budget](deployment.md#budgets) is used.

## Account

Click your name to see your role and change your password. It needs at least 15 characters; a sentence or a password manager works well. Everywhere else you are logged in, the session ends.

## Ticket page

Links to the pull request, every run with its time, tokens and cost, the ticket's history, and the log of the selected run: what the agent said and did. While a run goes on, the log follows it. Scroll up to stop following, and back to the end to go on.

Costs are what the agent reports. With a subscription they are an estimate, not a bill.

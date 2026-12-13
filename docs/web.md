# Web interface

Shows what nightmill is working on and what waits for you. `server` serves it at `http://localhost:7080`, next to the [API](api.md) it is built on.

## Opening it

1. Create an account; nightmill shows its password once:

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

## Ticket page

Links to the pull request, every run with its time, tokens and cost, the ticket's history, and the log of the selected run: what the agent said and did. While a run goes on, the log follows it. Scroll up to stop following, and back to the end to go on.

Costs are what the agent reports. With a subscription they are an estimate, not a bill.

For now the interface only shows things. Approve and reject in the pull request, or with the [command line](deployment.md#command-line).

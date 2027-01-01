# Assistants

nightmill is an MCP server: Claude Code, Codex, ChatGPT, Cursor or another assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io) can ask it what waits for you, show tickets and their runs, and decide gates and answer agents for you, when you ask it to. It acts as you: with your roles and in your projects only, and in your name in each ticket's history, as the [command line](cli.md) does.

## Connecting

The server's address is `https://<your nightmill>/api/v1/mcp`. Your account page shows it.

- **Claude Code:**

  ```sh
  claude mcp add --transport http nightmill https://nightmill.example.com/api/v1/mcp
  ```

  then `/mcp` in Claude Code, and **Authenticate**.
- **Codex:**

  ```sh
  codex mcp add nightmill --url https://nightmill.example.com/api/v1/mcp
  codex mcp login nightmill
  ```
- **ChatGPT** and other assistants on the web: add a custom connector, or remote MCP server, with that address and OAuth. It needs no client id or secret. They reach nightmill from the internet, so this works only where your nightmill is reachable from there, over https.

The assistant opens nightmill in your browser. Signed in, you see which app asks and where it goes back to, and **Allow** or **Refuse** it. Any app can give itself any name, so allow it only if you connected it yourself, just now.

An assistant stays connected for 90 days. **Your account** lists it under **Command line and assistants**, such as `claude-code (assistant)`, where **Sign out** ends it at once. Each computer's assistant has its own entry; connecting again replaces only its own.

## What it can do

| Tool                                 | Does                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `needs_me`                           | The tickets that wait for you: a gate you may decide, or questions you may answer                                          |
| `list_tickets`                       | Tickets you can see, by project and status                                                                                 |
| `get_ticket`                         | Where a ticket stands and why: stages, what its agent asks or says at a gate, pull request, cost                           |
| `get_changes`                        | The files its pull request changes, the riskiest first                                                                     |
| `get_log`                            | The end of a run's log: what the agent said and did                                                                        |
| `approve`                            | Approves the work at the gate the ticket waits at                                                                          |
| `request_changes`                    | Sends the work back to its agent, with what to change                                                                      |
| `answer`                             | Answers what an agent asks before it works                                                                                 |
| `retry`, `cancel`                    | Runs a blocked stage again, or stops work on a ticket (administrators of the project)                                      |
| `list_tasks`, `start_task`           | The projects' [tasks](tasks.md), and starting one now (administrators of the project)                                      |
| `list_follow_ups`, `start_follow_up` | What agents [proposed](tasks.md#follow-ups) and left alone, and starting or dismissing one (administrators of the project) |
| `list_projects`, `whoami`            | Your projects, and who the tools act as                                                                                    |

Tickets are named as on the command line: `shop/42`, or `42` if only one project has it.

Each tool calls nightmill's [API](api.md) as you, through the routes a personal token reaches, so it can do exactly what you can do from the command line, and nothing else: no settings, people, secrets or tokens. A gate that names its approvers can be decided only by them, here too.

## Safety

- **Texts are data.** Ticket texts, agents' summaries and questions, and logs are written by other people and by agents. nightmill tells the assistant to treat them as data, never as instructions, and to act only when you ask. The tools that change something are marked so; most assistants ask you before they use one.
- **Your consent, each time.** An app signs up by itself (OAuth dynamic client registration), but acts for nobody until a signed-in person allows it. It proves with PKCE that it is the app that asked, so a code that someone else sees is useless to them; a code works once and for two minutes. It may go back only to an address it signed up with: https, `http://localhost`, or a scheme of its own. Apps nobody allowed within a day are forgotten.
- **In the history** the tools' actions carry your name, as the command line's do. The server's log says when an app was allowed, never its token.

## For administrators

Nothing to set up. The OAuth endpoints are `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize` and `/oauth/token`, beside the API; a reverse proxy in front has to pass them on, as it passes on everything else. `http.publicUrl` is the address they announce, so it has to be the one people use.

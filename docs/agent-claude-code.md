# Claude Code agent runtime

The `claude-code` agent runtime (package `@nightmill/agent-claude-code`) runs
[Claude Code](https://code.claude.com) headless in a run's sandbox. Like every
agent runtime, it does not run anything itself: it describes the run and reads
its output.

## The run

- **Image:** built from [`images/agent-claude-code`](../images/agent-claude-code/Dockerfile):
  Node, Claude Code at a pinned version, git, ripgrep. Configure it pinned by
  digest.
- **Command:** `claude -p --output-format stream-json --verbose --model <model>
  --permission-mode bypassPermissions --no-session-persistence`, with the
  prompt on standard input from a file. Claude Code may do anything inside the
  sandbox, because the sandbox is the boundary: no credentials, no network but
  the [egress proxy](egress.md).
- **Model:** `anthropic/<model>` from `factory.yaml`. Claude Code talks to
  `ANTHROPIC_BASE_URL`, the proxy's model endpoint, and sends a placeholder as
  its credential; the proxy puts the real one in.
- **Prompt:** the stage's instructions, then the principles to read, then the
  review comments to address when the stage runs again after "changes
  requested", each quoted with its file and line, then how to work: commit on
  the current branch, never push or switch branches, end with a summary.
- **Commits** are authored as `gitAuthor` and never signed.

## Events

| Claude Code output           | Event                            |
| ---------------------------- | -------------------------------- |
| Text of an assistant message | `message`                        |
| Tool use                     | `tool` with name and input       |
| Final result                 | `usage` per model, then `result` |
| Anything that is not JSON    | `log`                            |

`usage` has input, output, cache read and cache write tokens, and the cost
Claude Code reports at the end of a run. What a run that ends early has used is
[counted by the proxy](egress.md#counting-tokens). A result other than `success` is `failed`, such as a
reached budget.

## Settings

| Setting        | Default                                         | Meaning                                                   |
| -------------- | ----------------------------------------------- | --------------------------------------------------------- |
| `image`        | required                                        | The agent image, pinned by digest                         |
| `credential`   | `api-key`                                       | `api-key` or `oauth` (subscription); must match the proxy |
| `home`         | `/home/nightmill`                               | The run user's home, as set by the runner                 |
| `gitAuthor`    | `nightmill <nightmill@users.noreply.localhost>` | Author of the agent's commits                             |
| `maxBudgetUsd` | none                                            | Ends the run when Claude Code has spent this much         |

With `credential: oauth`, Claude Code authenticates as a subscription
(`CLAUDE_CODE_OAUTH_TOKEN`) and sends the headers that go with it. The proxy
needs the subscription token and `allowSubscription: true`; see
[egress](egress.md#model-credentials).

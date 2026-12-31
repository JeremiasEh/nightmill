# Plugins

Everything outside the core is a plugin with a fixed contract, defined in
[`@nightmill/sdk`](../packages/sdk/src). The contracts are versioned as a whole
(`SDK_VERSION`); nightmill refuses a plugin built for another version.

| Kind            | Contract        | Does                                                            | Runs in        |
| --------------- | --------------- | --------------------------------------------------------------- | -------------- |
| `agent-runtime` | `AgentRuntime`  | Describes how to start a coding CLI headless; parses its output | Control plane¹ |
| `tracker`       | `Tracker`       | Lists tickets, reports progress, comments                       | Control plane  |
| `scm`           | `ScmHost`       | Git access, change requests (PRs/MRs), reviews                  | Control plane  |
| `runner`        | `Runner`        | Executes a run in an isolated sandbox                           | Runner service |
| `model`         | `ModelProvider` | Upstream URL and credentials of a model API                     | Egress proxy   |

¹ The adapter only says which image a run starts and which models it takes, and writes the task for it; the agent itself runs inside the sandbox, by the [agent contract](custom-agents.md). An agent of your own needs no plugin: `plugin: custom` runs any image that keeps to the contract.

## Writing a plugin

A plugin is an npm package that exports a definition:

```ts
import { definePlugin, SDK_VERSION, type Tracker } from "@nightmill/sdk";

export default definePlugin({
  manifest: { kind: "tracker", name: "my-tracker", sdkVersion: SDK_VERSION },
  async create(settings, { logger, secret }): Promise<Tracker> {
    const token = await secret("token"); // a Secret: prints as [redacted]
    // validate `settings`: they come from configuration
    return {
      /* listTickets, getTicket, reportProgress, comment */
    };
  },
});
```

### When a host asks to wait

When the host answers that the plugin asks too often (429, or GitHub's 403
with no requests left), throw `RateLimitedError` from `@nightmill/sdk`, with
the time it names: `rateLimitedUntil(status, headers)` reads `Retry-After` and
the usual `RateLimit-Reset` headers. nightmill then leaves the host alone
until then, on every server, and asks less often for an hour.

```ts
const until = rateLimitedUntil(response.status, response.headers);
if (until !== undefined) throw new RateLimitedError("Acme asks to wait", until);
```

## Security rules

These are part of the contracts, not conventions:

- **No credentials in a sandbox.** Model calls go to the egress proxy, which adds the
  credential (`ModelProvider.authHeaders`). Git access (`ScmHost.remote`) is used by
  the control plane only; a run gets a git bundle and returns one.
- **Credentials are `Secret`s.** A `Secret` prints as `[redacted]` in strings, JSON and
  logs; only `reveal()` returns the value.
- **Every run passes `checkRunSpec`**, in the control plane before it is sent and in
  the runner before it starts. It requires:
  - an image pinned by digest;
  - `gvisor` or `microvm` isolation (`container-insecure` only in development mode);
  - CPU, memory, process and time limits;
  - egress as bare hostnames (`*.` matches one subdomain level);
  - no credential-like variables, unless set to `SECRET_PLACEHOLDER` for a CLI that
    insists on one, and no known token formats in variables, arguments or files.
- **Model credentials** are an API key or an OAuth token from a subscription login.
  Whether a subscription may be used for automated runs depends on the provider's
  terms; operators enable it explicitly.

## Host-agnostic SCM

A repository is `{ host, path }`, where `path` may contain subgroups
(`acme/team/shop` on GitLab). Pull requests and merge requests are both
_change requests_. Reviews carry a verdict (`approved`, `changes_requested`,
`commented`) and comments with file and line, which nightmill hands to the agent
when it reworks a change.

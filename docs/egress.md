# Egress proxy

The egress proxy (`nightmill-egress`, package `@nightmill/egress`) is the only
way out of a run. It holds the model credentials; runs never see them. It has
no Docker socket.

## How a run reaches it

Every run has its own internal Docker network without a route out. If a run
asks for hosts (`RunSpec.egress`) or model providers (`RunSpec.models`), the
runner connects the proxy's container to that network and registers the run
with the proxy under the proxy's address there. A run that asks for neither
stays without any way out.

Runs have no DNS. The runner adds `nightmill-egress` to the run's `/etc/hosts`
and sets `HTTPS_PROXY` and `HTTP_PROXY` (and their lowercase forms) to
`http://nightmill-egress:3128`, with `NO_PROXY=nightmill-egress`.

The proxy tells runs apart by the address a connection arrives on. A run can
only reach the proxy's address on its own network, so it cannot pose as
another run.

## What it allows

- **`CONNECT <host>:443`:** a TLS tunnel to a host on the run's allowlist.
  `*.example.com` matches one subdomain level. The proxy resolves the name
  itself and refuses private, loopback, link-local (cloud metadata services)
  and other non-public addresses, so an allowed name cannot lead into the
  local network. The proxy cannot read the tunnelled traffic.
- **`/model/<provider>/...`:** the model gateway. The proxy forwards the request
  to the provider's API over HTTPS and adds the credential, replacing whatever
  the run sent in `authorization`, `x-api-key` or `cookie`. A run reaches it as
  `modelEndpoint(provider)` from `@nightmill/sdk`, such as
  `http://nightmill-egress:3128/model/anthropic`, and may only use the providers
  in its `models`.
- **`/mcp/<server>`:** [MCP servers](mcp.md). The proxy passes on calls of allowed tools and adds the credential. A run may only use the servers in its `mcp`.
- **Everything else is refused:** other ports, plain HTTP to the internet, IP
  addresses as targets, and connections from addresses of no registered run.

[Policies](mcp.md#policies) can forbid more of it: hosts, and tools by their arguments.

Each run may have 64 open connections. A tunnel without traffic for 10 minutes
is closed. When a run ends, the runner unregisters it, which closes all its
connections, and disconnects the proxy from the run's network.

## Counting tokens

The proxy reads along with the answers of a model provider and adds up the tokens by model: input, output, and what was read from and written to the cache. For that it asks the provider for uncompressed answers. When the run ends, the runner gets the sums with the rest of the run's traffic, also if the run was stopped in the middle of an answer. The server turns them into a [cost](deployment.md#prices). A model plugin does the counting (`ModelProvider.meter`); without it, only the agent says what a run cost.

## Logging

Every decision is logged as a JSON line with run, target, decision, reason,
bytes in each direction and duration. Model requests are logged without their
query string. Credentials never appear in the log.

## Model credentials

| Provider    | `credential` | Secret file             | Header sent                     |
| ----------- | ------------ | ----------------------- | ------------------------------- |
| `anthropic` | `api-key`    | `anthropic_api_key`     | `x-api-key`                     |
| `anthropic` | `oauth`      | `anthropic_oauth_token` | `Authorization: Bearer <token>` |

Secrets are files in `secretsDirectory`. They are read
again for every request, so a rotated credential takes effect without a
restart.

`oauth` is a token from a Claude subscription, created with
`claude setup-token`. Whether a subscription may be used for automated runs
depends on the provider's terms; the operator decides, and has to enable it
with `allowSubscription: true`.

## Admin API

The runner registers runs over a unix socket that only it shares with the
proxy. Every request needs `Authorization: Bearer <token>`.

| Method | Path           | Does                                                                 |
| ------ | -------------- | -------------------------------------------------------------------- |
| GET    | `/v1/health`   | Model providers and MCP servers it knows                             |
| PUT    | `/v1/runs/:id` | Registers a run: address, hosts, models, MCP servers, what it is for |
| DELETE | `/v1/runs/:id` | Unregisters it and returns its traffic and tokens                    |

Registrations are kept in memory. If the proxy restarts, active runs lose their
way out, which fails closed.

## Config file

`nightmill-egress <config.json>`:

```json
{
  "adminSocket": "/run/nightmill-egress/admin.sock",
  "tokenFile": "/run/secrets/egress_token",
  "secretsDirectory": "/run/secrets",
  "models": { "anthropic": { "credential": "api-key" } }
}
```

| Setting                | Default                            | Meaning                                                                    |
| ---------------------- | ---------------------------------- | -------------------------------------------------------------------------- |
| `port`                 | `3128`                             | Port for runs                                                              |
| `adminSocket`          | `/run/nightmill-egress/admin.sock` | Admin socket, shared with the runner only                                  |
| `tokenFile`            | `/run/secrets/egress_token`        | Admin token, shared with the runner                                        |
| `secretsDirectory`     | `/run/secrets`                     | Model credentials as `<provider>_<name>` files                             |
| `ports`                | `[443]`                            | Ports runs may open tunnels to                                             |
| `idleTimeoutSeconds`   | `600`                              | Idle tunnels are closed                                                    |
| `maxConnectionsPerRun` | `64`                               | Open connections per run                                                   |
| `allowSubscription`    | `false`                            | Allows `credential: oauth`                                                 |
| `models`               | `{}`                               | Providers and their settings (`credential`, `upstream`)                    |
| `mcp`                  | `{}`                               | [MCP servers](mcp.md) by name                                              |
| `policies`             | `/etc/nightmill/policies.cedar`    | File with [policies](mcp.md#policies). Only the default one may be missing |

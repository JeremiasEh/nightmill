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
  in its `models`. Where the project may use only some [models](deployment.md#models),
  only those: the proxy reads which model a request asks for (the `model` of
  the JSON body, or the model in the path for Bedrock and Vertex AI,
  `ModelProvider.modelOf`) and refuses others with 403. A request that sends
  something but names no model, such as a batch, is refused too; reading,
  such as the list of models, is not.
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

| Provider                   | `credential`      | Secret file                                                                                | Header sent                                                     |
| -------------------------- | ----------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `anthropic`                | `api-key`         | `anthropic_api_key`                                                                        | `x-api-key`                                                     |
| `anthropic`                | `oauth`           | `anthropic_oauth_token`                                                                    | `Authorization: Bearer <token>`                                 |
| any, with `plugin: openai` | `api-key`         | `<name>_api_key`                                                                           | `Authorization: Bearer <key>`                                   |
| any, with `plugin: openai` | `none`            | none                                                                                       | none                                                            |
| `bedrock`                  | `api-key`         | `bedrock_api_key`                                                                          | `Authorization: Bearer <key>`                                   |
| `bedrock`                  | `aws`             | `bedrock_access_key_id`, `bedrock_secret_access_key`, `bedrock_session_token` if temporary | a Signature Version 4                                           |
| `vertex`                   | `service-account` | `vertex_service_account`, the key file                                                     | `Authorization: Bearer <token>`, a token the proxy gets with it |
| `vertex`                   | `access-token`    | `vertex_access_token`, kept fresh by you                                                   | `Authorization: Bearer <token>`                                 |

### OpenAI-compatible APIs

The `openai` plugin speaks to any API in OpenAI's form: OpenAI itself, Ollama, vLLM, llama.cpp, LiteLLM and other gateways. Each gets a name of its own, which is how `factory.yaml` names its models, such as `ollama/qwen3`:

```json
{
  "models": {
    "anthropic": { "credential": "api-key" },
    "openai": { "upstream": "https://api.openai.com/v1" },
    "ollama": {
      "plugin": "openai",
      "upstream": "http://ollama:11434/v1",
      "credential": "none",
      "allowHttp": true
    }
  }
}
```

- `upstream` is the API's base URL, usually ending in `/v1`. Agents reach it as `modelEndpoint("ollama")`, and ask for `/chat/completions` or `/responses` below it.
- `credential: none` is for a server in your own network that asks for no key. `http://` needs `allowHttp: true`, for a server in the same Docker network; the proxy does not check where an `upstream` points, so name only servers you run.
- Tokens are counted from the `usage` of an answer, also of a stream, if the agent asks for it (`stream_options.include_usage`) or the server sends it anyway. Otherwise the output is estimated, and the input is not known.
- Claude Code only speaks Anthropic's API; for such models, use [OpenCode](agent-opencode.md), or [Codex](agent-codex.md) where the API serves `/responses`.

### Amazon Bedrock

The `bedrock` plugin reaches the models of an AWS account, Claude among them:

```json
{
  "models": {
    "bedrock": { "region": "eu-central-1", "credential": "aws" }
  }
}
```

- `credential: api-key` is a Bedrock API key; `aws` are access keys, with which the proxy signs each request (Signature Version 4). Give the keys no more rights than invoking models needs. Temporary keys need `bedrock_session_token`, which the proxy reads again for each request: renew the files, and the proxy takes them. Roles of the machine or of a pod are not used.
- `upstream` is `https://bedrock-runtime.<region>.amazonaws.com`, or another endpoint of Bedrock's runtime, such as one in your VPC.
- A run may call models only: `invoke`, `invoke-with-response-stream`, `converse`, `converse-stream` and `count-tokens`, each with `POST`. Anything else of the account is refused.
- The model is named as Bedrock names it, such as `bedrock/eu.anthropic.claude-sonnet-5-5-v1:0`; tokens are counted for that name, also from streams.
- The proxy reads each request whole before it signs it, up to 32 MB, as much as Anthropic's API takes.

### Google Cloud Vertex AI

The `vertex` plugin reaches the models of Vertex AI: Claude, Google's Gemini and the other models Vertex AI hosts:

```json
{
  "models": {
    "vertex": { "project": "shop-prod", "region": "global" }
  }
}
```

- `credential: service-account` is the key file of a service account, as Google gives it: the proxy gets an access token with it from Google and renews it before it expires. Give the account the role _Vertex AI User_, in this project only. `access-token` is a token that something else, such as a sidecar with workload identity, keeps fresh in `vertex_access_token`.
- `region` is `global` (the default) or a region such as `europe-west1`; `upstream` follows from it, or is another endpoint of Vertex AI, ending in `/v1`. `global` serves the most models, and many of the newest only there; Google picks where a request runs. A region keeps the data in it, offers fewer models, and may cost more. Choose one where your data must stay.
- Whatever project and region a run puts in a path, the proxy puts its own in: a run cannot reach another project with the token. A run may only call models, with `POST`: Claude in Anthropic's API (`rawPredict`, `streamRawPredict`); Google's models in Gemini's own API (`generateContent`, `streamGenerateContent`, `countTokens`), in API version `v1` or `v1beta1`, with a project and region or without, as with a key of Vertex AI's express mode; and every model in Vertex AI's OpenAI-compatible API (`chat/completions`, under the provider's address or with a project and region). A key a run sends (`x-goog-api-key`, `?key=`) is the proxy's placeholder, and the access token stands for it. Anything else of the project is refused.
- The model is named as Vertex names it: Claude as `vertex/claude-sonnet-5-5`, which Claude Code runs; others with their publisher, as `vertex/google/gemini-2.5-pro`, which [OpenCode](agent-opencode.md) runs, and [Gemini CLI](agent-gemini-cli.md) for Google's. Tokens are counted for that name, also from streams; Gemini's thinking with its output.
- Enable each model in the project's Model Garden first, and pick a `region` that offers it: many are only on `global`. Google's answer `404 … not found or your project does not have access to it` means one of the two; a run that fails with it says so, and what to do. A `429 RESOURCE_EXHAUSTED` is Google's capacity or the project's quota (IAM & Admin → Quotas), and a stage goes on with its [fallback model](deployment.md#models).
- Set up in the web interface, its key is bound to the project, not to the address: changing the region keeps it, another project needs it entered again.
- The proxy needs to reach `oauth2.googleapis.com` itself, for the tokens.

A credential is a file in `secretsDirectory`, or one entered on nightmill's
Setup page (see below); a file wins. Both are read again for every request,
so a new credential takes effect without a restart. Without one, the proxy
still starts, and refuses runs that need the provider.

## Model providers

An administrator can add providers on the Setup page, or in the guided setup:
the Anthropic API, a Claude subscription (only with `allowSubscription`),
OpenAI, Amazon Bedrock, Google Vertex AI, and a model of your own with an API
in OpenAI's form, such as Ollama, vLLM or LiteLLM. The proxy keeps them in
`stateDirectory/providers.json` and serves them at once, without a restart.
The config file's `models` win: a name set there cannot be set up in the web
interface.

- For the known providers, the web interface gives only a region or a project;
  the address comes from the proxy's code.
- A model of your own names its address. The proxy refuses link-local
  addresses, where cloud metadata services hand out the machine's
  credentials, and its own host; it checks every address the name resolves
  to, at each request. Private networks are allowed: that is usually where
  your own model runs. Plain `http://` is allowed for it too, but only to
  addresses in a private network: a key never crosses the internet unencrypted.
- Its key is sealed together with that address (below). If the address is
  changed, the key is deleted and has to be entered again: a server that is
  taken over cannot send a key it never could read to an address of its own.
- Bedrock takes an API key here; for AWS access keys, use files.

Every change is in the audit log, with the provider's address. An operator
who wants providers in the config file only sets `webProviders: none`, or
`known` to allow the known providers but no address an admin chooses. In a
shared network or cluster, `known` keeps runs away from internal services.

### Entered in the web interface, sealed for the proxy

The proxy has a key pair of its own: `secrets/egress/sealing_key`, made by
`setup.sh`, and it tells its public key through the admin API. The Setup page
encrypts the credential in the browser for that key, with ECDH on P-256,
HKDF-SHA-256 and AES-256-GCM (`@nightmill/sdk/sealed`); the credential's name
is part of what is authenticated, and for a provider set up in the web
interface its address too (`<name> for <address>`; `/v1/health` tells it as
`seal`). The server and the runner only pass the
sealed blob on. The proxy opens it once to check it, keeps it sealed under
`stateDirectory`, and opens it again for each request.

So the server, its database, logs and backups never hold the credential.
What this does not protect against: a server that is already taken over could
serve a changed Setup page that reads the credential while it is typed. If
that matters to you, use files.

`oauth` is a token from a Claude subscription, created with
`claude setup-token`. Whether a subscription may be used for automated runs
depends on the provider's terms; the operator decides, and has to enable it
with `allowSubscription: true`.

## Private package registries

A company's own npm, PyPI, Maven, NuGet or Go registry usually needs a login, and an agent that installs packages would need it in the sandbox. Instead, the proxy keeps it: a run reads the registry through the proxy, which adds the credential, and only reads. No run can publish, change or delete a package, or see the credential.

```json
{
  "registries": {
    "npm": { "url": "https://npm.acme.example/", "credential": "bearer" },
    "pypi": {
      "url": "https://acme.jfrog.io/artifactory/api/pypi/pypi/simple",
      "credential": "basic"
    }
  }
}
```

- **The address** may be in the company's network: unlike hosts a run tunnels to, the proxy goes where this file says, private addresses too, as for [MCP servers](mcp.md). Only the operator sets it. `http://` needs `"allowHttp": true`, for a registry in the same Docker network.
- **The credential** is the secret `registry_<name>_token`, a file in the proxy's secrets directory, read again for each request. `bearer` sends `Authorization: Bearer <token>`, `basic` takes `user:password` from it, `{ "header": "X-JFrog-Art-Api" }` sends it in that header as it is, and `none` sends nothing. A read-only token is the right one: the proxy only lets runs read, but a token that can do less is safer still.
- **Who may read it:** `policies.registries`, a group's `registries` and a project's own `registries` in `nightmill.yaml` (Policies → **Package registries**). The runs of those projects' stages that may use the network (`network` in `factory.yaml`) get them. Risk ratings, which have no network, do not.
- **How a run reaches it:** at `http://nightmill-egress:3128/registry/<name>/`, also in the variable `NIGHTMILL_REGISTRY_<NAME>` (`-` becomes `_`). For example in `.npmrc`, `registry=${NIGHTMILL_REGISTRY_NPM}`; for pip, `PIP_INDEX_URL=$NIGHTMILL_REGISTRY_PYPI`; for Go, `GOPROXY=$NIGHTMILL_REGISTRY_GO`; for Maven, a mirror in `settings.xml` with that URL. A [project image](project-images.md) can set them for every run.
- **Only `GET` and `HEAD`.** Everything else gets 405. Dot segments in the path are refused.
- **Addresses in answers:** registries name their own address in their answers, such as npm's tarball URLs and the links of a PyPI index. The proxy points those at itself, so that packages come the same way, with the credential: in JSON, HTML, XML and text answers up to 32 MB, and in redirects within the registry. A redirect elsewhere, such as to a bucket with a signed URL, stays as it is: add that host to the stage's network profile (`networks.<name>` in the settings) for the run to follow it.
- **In the log** as `kind: registry`, with the method, the path and the status, never the credential.

A name in `nightmill.yaml` that the proxy does not know makes runs fail to start, with `no such package registry`. `GET /v1/health` lists the registries the proxy knows.

### Set up in the web interface

Administrators can also add package registries under Agents → **Registries**, without touching this file: a name, the address, the kind of login and the token or password. The browser encrypts the credential for the proxy's `sealing_key`, bound to the registry's name and address (`registry_<name>_token for <url>`, with `-` as `_`), so nightmill's server passes it on but cannot read it, and a registry whose address is changed afterwards has no credential. The proxy keeps the registry in `registries.json` and the credential sealed, both in its state directory, and other replicas take them up within seconds; runs that start from then on can use it. Everything else is as above: the Policies and projects choose who may read it, and runs reach it the same way.

Because an administrator chooses the address there, the proxy checks it, as for a [model of your own](#entered-in-the-web-interface-sealed-for-the-proxy): never its own host, link-local addresses or metadata services, also after the name is looked up, and without TLS only addresses in your own network. Registries of this file keep their names: the web interface can neither change nor remove them. An operator who wants package registries in this file only sets `webRegistries: false`.

## Admin API

The runner registers runs over a unix socket that only it shares with the
proxy, or, in Kubernetes, over `adminPort`. Every request needs
`Authorization: Bearer <token>`.

| Method | Path                         | Does                                                                                                                                                 |
| ------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/v1/health`                 | Model providers and MCP servers it knows; the public key to seal for, and where each provider's credential comes from (`file`, `sealed`, `missing`)  |
| PUT    | `/v1/credentials/:name`      | Keeps `{ sealed }` as a provider's credential, such as `anthropic_api_key`. 409 if a file of the name exists                                         |
| PUT    | `/v1/providers/:name`        | Sets up a provider, such as `{ "kind": "custom", "upstream": "http://ollama:11434/v1", "credential": "none" }`. 409 if the config file sets the name |
| DELETE | `/v1/providers/:name`        | Removes a provider set up that way, and its sealed credential                                                                                        |
| PUT    | `/v1/registries/:name`       | Sets up a package registry: `{ url, credential, sealed }`, the credential sealed for the proxy. 409 if the config file sets the name                 |
| DELETE | `/v1/registries/:name`       | Removes a package registry set up that way, and its sealed credential                                                                                |
| GET    | `/v1/providers/:name/models` | The models a provider lists (`ModelProvider.models`: Anthropic, and APIs in OpenAI's form), with its credential; kept for 10 minutes                 |
| PUT    | `/v1/runs/:id`               | Registers a run: address, hosts, providers, allowed models, MCP servers, package registries, what it is for                                          |
| DELETE | `/v1/runs/:id`               | Unregisters it and returns its traffic and tokens                                                                                                    |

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

| Setting                | Default                            | Meaning                                                                                                                                                              |
| ---------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`                 | `3128`                             | Port for runs                                                                                                                                                        |
| `adminSocket`          | `/run/nightmill-egress/admin.sock` | Admin socket, shared with the runner only; `null` for none                                                                                                           |
| `adminPort`            | none                               | A TCP port for the admin API as well, where the runner is in another pod (Kubernetes). The token still decides; let only the runner reach it                         |
| `identifyBy`           | `local`                            | How a connection is matched to its run: `local`, the proxy's own address on the run's network (Docker); `source`, the address the connection comes from (Kubernetes) |
| `tokenFile`            | `/run/secrets/egress_token`        | Admin token, shared with the runner                                                                                                                                  |
| `secretsDirectory`     | `/run/secrets`                     | Model credentials as `<provider>_<name>` files                                                                                                                       |
| `sealingKeyFile`       | `/run/secrets/sealing_key`         | The key credentials from the web interface are sealed for. Without it, only files work                                                                               |
| `stateDirectory`       | `/var/lib/nightmill-egress`        | Where sealed credentials and the providers of the web interface are kept                                                                                             |
| `ports`                | `[443]`                            | Ports runs may open tunnels to                                                                                                                                       |
| `idleTimeoutSeconds`   | `600`                              | Idle tunnels are closed                                                                                                                                              |
| `maxConnectionsPerRun` | `64`                               | Open connections per run                                                                                                                                             |
| `allowSubscription`    | `false`                            | Allows `credential: oauth`                                                                                                                                           |
| `webProviders`         | `all`                              | What the web interface may set up: `all`, `known` (no model of your own), `none`                                                                                     |
| `webRegistries`        | `true`                             | Whether the web interface may set up package registries, besides those of `registries`                                                                               |
| `models`               | `{}`                               | Providers by name and their settings (`credential`, `upstream`; `plugin`, if not that of the name)                                                                   |
| `mcp`                  | `{}`                               | [MCP servers](mcp.md) by name                                                                                                                                        |
| `policies`             | `/etc/nightmill/policies.cedar`    | File with [policies](mcp.md#policies). Only the default one may be missing                                                                                           |

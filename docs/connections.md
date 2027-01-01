# What nightmill sends where

nightmill runs on your servers and sends nothing to its makers: no telemetry, no usage statistics, no crash reports, no licence check. What leaves your network goes where you point it, and this page lists all of it. Only one connection is made without you setting anything up: the check for new releases, which you can turn off.

## Made without your setting

| From        | To                                                    | What                                                                                                                                                                                                | Turn off                                                                                       |
| ----------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The server  | `api.github.com`, nightmill's latest release          | A minute after it starts, then twice a day. The request says `user-agent: nightmill` and nothing about the instance, not even its version; nightmill reads only the version number from the answer. | `updates.check: false` in `nightmill.yaml`; see [Updates](deployment.md#updates)               |
| The Mac app | `api.github.com` and `github.com`, the latest release | Whether a newer app is out, and its signed update when you choose to install it.                                                                                                                    | **Tell me when a newer app is out** in the app's settings; see [Updates](macos-app.md#updates) |

The web interface loads everything from your nightmill server. Its links to the documentation open nightmill.io only when you follow them.

## What you set up

Each of these is made only once you set it up, and goes only to the address you give.

| What                                                             | To                                                                                                    | What it sends                                                                                                                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Code hosts](deployment.md#adding-projects-in-the-web-interface) | GitHub, GitLab or Bitbucket, yours or their cloud                                                     | Clones and pushes, pull requests, reviews and their comments, checks                                                                                    |
| Trackers                                                         | GitHub or GitLab issues, [Jira](tracker-jira.md), [Linear](tracker-linear.md)                         | Reads tickets; writes their status, questions and links to the pull requests                                                                            |
| Model providers                                                  | Anthropic, OpenAI, Amazon Bedrock, Google Vertex AI, or your own model                                | What an agent works on: the ticket, the code it reads, its instructions. Only through the [egress proxy](egress.md), which holds the credentials        |
| [Login](login.md#login-through-openid-connect)                   | Your identity provider, such as Microsoft Entra ID, Okta or Google                                    | Sign-ins, in the browser; the server fetches the provider's keys and exchanges codes                                                                    |
| [Notifications](deployment.md#notifications)                     | Slack, Microsoft Teams or a webhook                                                                   | That a ticket waits for someone: project, ticket, title, what it waits for and who may decide; never a run's output                                     |
| Push messages                                                    | The push service of each person's browser: Google, Mozilla, Apple, Microsoft                          | The same, encrypted for that browser, so the push service sees only where and when; only for people who turn it on under [Your account](web.md#account) |
| [Backup copies](deployment.md#backups)                           | S3-compatible storage, Azure Blob Storage or a WebDAV folder                                          | The daily backups, encrypted before they leave with a key that is not copied                                                                            |
| [Test recordings](deployment.md#recordings)                      | The same kinds of storage                                                                             | Videos and screenshots that test suites leave                                                                                                           |
| [Keys and secrets](deployment.md#keys-from-a-key-service)        | AWS KMS, Azure Key Vault, Google Cloud KMS, HashiCorp Vault                                           | Requests to wrap or unwrap nightmill's key; reads of the secrets you keep there                                                                         |
| [Audit log](deployment.md#sending-it-to-a-siem)                  | Your SIEM, such as Splunk or Elastic, or an OpenTelemetry collector                                   | Each new entry of the audit log                                                                                                                         |
| [Traces](observability.md#opentelemetry-traces)                  | Your OpenTelemetry collector                                                                          | Timings of requests and runs, with project, ticket, stage, model, tokens and cost; no code, prompts or ticket texts                                     |
| Agent images                                                     | The registries of the agents' images: ghcr.io for nightmill's, yours for [your own](custom-agents.md) | Pulls of images named by their digest, with a [login](custom-agents.md#private-registries) where you gave one                                           |

## What runs reach

A run, the agent working on a ticket, has no way out but the [egress proxy](egress.md). It reaches only:

- the model provider it is given, with a credential it never sees;
- the [MCP servers](mcp.md) and [package registries](egress.md#private-package-registries) its project may use;
- the hosts of its stage's network profile, such as `registry.npmjs.org` for installing packages. A stage without one has no network.

Everything else is refused and logged. The agents' own telemetry, such as that of Claude Code, Codex, Gemini CLI and OpenCode, is turned off, and would be refused besides.

## Installing and building

- The install script and package managers download the command line and the Mac app from nightmill's releases on GitHub.
- `./setup.sh` builds images from base images on Docker Hub, named by their digest, and installs their packages from npm and Debian. The Helm chart pulls nightmill's images from ghcr.io.

To see what a running instance reaches, the egress proxy's log has every request of the runs, allowed or refused; the server's own connections are the ones above.

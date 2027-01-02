# Deployment

nightmill runs on one Linux host with Docker Compose, on a [Mac](macos.md) in a small Linux VM, or on a cluster with the [Helm chart](kubernetes.md).

| Service    | Does                                           | Holds                 | Cannot reach              |
| ---------- | ---------------------------------------------- | --------------------- | ------------------------- |
| `server`   | The control plane: tickets, git, pull requests | The GitHub App's key  | Docker, model credentials |
| `runner`   | Starts and cleans up the sandboxes of runs     | The Docker socket     | Any network               |
| `egress`   | The only way out of a run; calls the model     | The model credentials | Docker, the database      |
| `postgres` | Tickets, history and the job queue             | The data              | The internet              |

Only `server` publishes a port, for the [web interface](web.md) and its [API](api.md), and only to the host itself (`127.0.0.1:7080`). The nightmill services run as your user, without capabilities and with a read-only file system. Access to the Docker socket amounts to root on the host, which is why only `runner` has it, behind a [narrow API](runner.md#runner-service).

## Installing it

On Linux with Docker, or on a Mac with [Homebrew](https://brew.sh):

```sh
curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install.sh | sh
```

The installer checks Docker, the Compose plugin and gVisor (it offers to install gVisor from its signed repository on Debian and Ubuntu; on a Mac, Colima with Homebrew, see [macOS](macos.md)), downloads the release, checks it against the checksum in the installer, and runs the steps below in `~/nightmill` (`NIGHTMILL_HOME` changes that). It starts nightmill and prints a link that works once and sets it up in the browser. To update, run it again, or `deploy/update.sh`: the configuration and the secrets stay. The first time, it offers to update nightmill by itself every night; see [Updates](#updates). The installer is short; read it first if you like, it is in [`deploy/install.sh`](../deploy/install.sh). Release 0.1.0 has none yet.

**Install nightmill** on [nightmill's website](https://nightmill.io/#install) asks a few questions and gives the same command with your answers in it:

```sh
curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install.sh | sh -s -- --url https://nightmill.example.com --plan size:team,models:claude
```

- `--url`: the address people open nightmill at. It goes into `config/nightmill.yaml` as `http.publicUrl`, unless that file has an `http` section already; for `http://localhost:<port>`, the port is that of the web interface. For any other address, put HTTPS in front of the port, such as with Caddy or nginx.
- `--plan`: the website's answers. The link the installer prints carries them, so that the [guided setup](web.md#getting-started) starts with them; nothing else reads them. If they name a Claude subscription, the installer asks whether to allow it (see [Using a Claude subscription](#using-a-claude-subscription)).

## Setting it up by hand

You need Docker with the Compose plugin, [gVisor](runner.md#installing-gvisor), and a [GitHub App](scm-github.md#the-github-app) installed on your repositories.

```sh
curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/nightmill.tar.gz | tar -xz
cd nightmill/deploy
./setup.sh
```

This is the latest [release](https://github.com/JeremiasEh/nightmill/releases). Its images are for x86-64 and arm64 (0.1.0: x86-64 only). To run the current `main` instead, clone the repository; `setup.sh` then builds everything from the source.

`setup.sh` fetches nightmill's images and builds the agent's image. That one is always built on your host, because it contains Claude Code, which only Anthropic may distribute. Then it creates the internal passwords and tokens, and copies the example configuration. It says what is still missing. Then:

1. Create the GitHub App on the Setup page later ([how](scm-github.md#the-github-app)), or, for one made by hand, store its private key as `secrets/server/github_private_key`.
2. Store the model credential as `secrets/egress/anthropic_api_key`, or enter it later on the Setup page, where only the egress proxy can read it ([how](egress.md#entered-in-the-web-interface-sealed-for-the-proxy)). For a Claude subscription, see [below](#using-a-claude-subscription).
3. Add your projects in the web interface after the start (Projects → Add a project). For a GitHub App made by hand, put its id under `scm` in `config/nightmill.yaml`; nightmill stores it at the start. An app created on the Setup page needs neither.
4. Add a [`factory.yaml`](factory-yaml.md) to the default branch of each project's repository:

   ```yaml
   version: 1
   models:
     default: anthropic/claude-opus-5-5
   stages:
     implementation: { agent: developer, gate: review }
   ```

5. Start it and check the projects:

   ```sh
   docker compose up -d
   docker compose exec server nightmill check
   ```

Now commit a [ticket](tracker-git.md) to the default branch, or use [GitHub Issues](tracker-github.md). Within a minute nightmill picks it up. To watch it, open the [web interface](web.md) with the setup link from `docker compose logs server | grep setup`, and create the first administrator.

`config/` and `secrets/` are ignored by git. Keep the secrets readable for your user only.

## Using a Claude subscription

Whether a subscription may be used for automated runs depends on the provider's terms; you decide. Create a token with `claude setup-token`, store it as `secrets/egress/anthropic_oauth_token`, and set `credential` in both places:

- `config/egress.json`: `{ "allowSubscription": true, "models": { "anthropic": { "credential": "oauth" } } }`
- `config/nightmill.yaml`: `credential: oauth` under `agents.developer.with`

## Command line

`docker compose exec server nightmill <command>`:

| Command                                                                                 | Does                                                                                                                              |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `status [--all]`                                                                        | Lists tickets with stage and cost; `--all`: finished ones too                                                                     |
| `show <ticket>`                                                                         | Runs, errors, pull request and history of a ticket                                                                                |
| `logs <ticket>`                                                                         | What the agent did in the last run; `--run <n>` and `--stage <stage>` pick another, `--raw` gives the full output as JSON lines   |
| `tasks`, `start <project>/<task>`                                                       | Lists [tasks](tasks.md) and when they are due; starts one now                                                                     |
| `approve <ticket>`                                                                      | Approves the stage the ticket waits at                                                                                            |
| `request-changes <ticket> <what to change>`                                             | Sends the stage back to the agent, with what to change                                                                            |
| `answer <ticket> <answers>`                                                             | Answers what the agent [asks](factory-yaml.md#questions), all in one text                                                         |
| `retry <ticket>`                                                                        | Runs a blocked stage again                                                                                                        |
| `cancel <ticket>`                                                                       | Stops working on a ticket                                                                                                         |
| `user add <email> [--name <name>] [--role <role>]`                                      | Creates an [account](login.md) for the web interface and prints its password                                                      |
| `user list`, `user password <email>`, `user remove <email>`, `user role <email> <role>` | Lists accounts, sets a new password, takes away access, changes the role                                                          |
| `config show`, `config export [--all]`, `config apply <file>`, `config history`         | Shows, exports, stores and lists the [settings stored in nightmill](#settings-stored-in-nightmill)                                |
| `pack list`, `pack tags <name>`, `pack update <name> <tag> [--dry-run]`                 | Lists the [stage packs](factory-yaml.md#stage-packs) and their tags, and takes one at another tag after showing what changes      |
| `secret list`, `secret set <name>`, `secret remove <name>`                              | Lists, sets (from standard input) and removes [secrets stored in nightmill](#secrets-stored-in-nightmill); values are never shown |
| `secrets-key wrap`, `secrets-key check`                                                 | Wraps the key of the stored secrets with the [key service](#keys-from-a-key-service), or checks that it opens the wrapped one     |
| `audit verify`, `audit export [--after <n>] [-f]`                                       | Checks the [audit log's hash chain](#tamper-evident-audit-log), and prints its entries as JSON lines                              |
| `check`                                                                                 | Checks access, `factory.yaml` and tickets of every project                                                                        |
| `validate <factory.yaml>`                                                               | Checks a local file                                                                                                               |
| `version`                                                                               | The version that is running                                                                                                       |

Whoever may use Docker on the host may use all of them.

## `nightmill.yaml`

| Setting                                     | Default                 | Meaning                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scm.<plugin>`                              | none                    | SCM host and its settings, such as [`github`](scm-github.md)                                                                                                                                                                                                                 |
| `agents.<name>`                             | `developer`             | An agent `factory.yaml` can name: `plugin` and its settings in `with`, such as [`claude-code`](agent-claude-code.md#settings) [`opencode`](agent-opencode.md#settings), [`codex`](agent-codex.md#settings) or [`gemini-cli`](agent-gemini-cli.md#settings)                   |
| `agents.<name>.otherModels`                 | none                    | `plugin` and `with` of the runtime for the models `plugin` cannot run, such as OpenCode beside Claude Code: the agent keeps its name                                                                                                                                         |
| `agents.<name>.model`                       | the project's `default` | The model of its stages that name none: `<provider>/<model>` or an alias of `policies.models.aliases`; see [Models](#models)                                                                                                                                                 |
| `agents.<name>.maxRuns`                     | no limit                | How many of its runs go on at once, in all projects together; see [Runs at once](#runs-at-once)                                                                                                                                                                              |
| `agents.<name>.instructions`                | none                    | What it is for and how it works, in Markdown: it reads them first, before the stage's prompt; see [What an agent is](#what-an-agent-is)                                                                                                                                      |
| `agents.<name>.mcp`, `.skills`              | none                    | MCP servers of `policies.mcp` and skills of `policies.skills` it always has, beside the stage's; see [What an agent is](#what-an-agent-is)                                                                                                                                   |
| `prices.<model>`                            | none                    | What a model costs; see [Prices](#prices)                                                                                                                                                                                                                                    |
| `networks.<name>`                           | `npm`                   | A network profile: the hosts a stage with it may reach                                                                                                                                                                                                                       |
| `approvers."role:<name>"`, `"group:<name>"` | none                    | The logins behind an approver in `factory.yaml`                                                                                                                                                                                                                              |
| `risk`                                      | none                    | Who rates changes and which need no human, for all projects; see [Risk](factory-yaml.md#risk)                                                                                                                                                                                |
| `notifications.<name>`                      | none                    | Slack, Microsoft Teams or a webhook told when a ticket waits for a person: `kind`, `projects`, `events`; see [Notifications](#notifications)                                                                                                                                 |
| `projects[].slug`                           | required                | Short name                                                                                                                                                                                                                                                                   |
| `projects[].repository`                     | required                | Such as `github.com/acme/shop`                                                                                                                                                                                                                                               |
| `projects[].scm`                            | the only one            | Which host under `scm`                                                                                                                                                                                                                                                       |
| `projects[].repositories.<name>`            | none                    | The project's other repositories, which its agents read: `repository` and `scm`; see [Several repositories](#several-repositories)                                                                                                                                           |
| `projects[].tracker`                        | the git tracker         | `plugin` (`git`, [`github`](tracker-github.md), [`gitlab`](scm-gitlab.md#issues-as-tickets), [`jira`](tracker-jira.md) or [`linear`](tracker-linear.md)) and its settings in `with`                                                                                          |
| `projects[].factory`                        | `factory.yaml`          | Path of the pipeline definition                                                                                                                                                                                                                                              |
| `projects[].roles`                          | none                    | The project's members, and who gets more in it than their own role. Only members and administrators see the project; see [Roles in a project](login.md#roles-in-a-project)                                                                                                   |
| `projects[].budget.dayUsd`, `.monthUsd`     | no limit                | What the project may spend on models; see [Budgets](#budgets)                                                                                                                                                                                                                |
| `orchestrator.maxAttempts`                  | `2`                     | Runs per round before a ticket is blocked                                                                                                                                                                                                                                    |
| `orchestrator.maxReworkRounds`              | `3`                     | Times a review may send a stage back                                                                                                                                                                                                                                         |
| `orchestrator.maxConflictRounds`            | `2`                     | Times a stage may run again to resolve merge conflicts before a human decides; `0` never                                                                                                                                                                                     |
| `orchestrator.maxTestRounds`                | `2`                     | Times failed [tests](factory-yaml.md#tests) may send the work back before a human has to step in                                                                                                                                                                             |
| `orchestrator.maxQuestionRounds`            | `3`                     | Times the agent of a stage may [ask](factory-yaml.md#questions) before it has to decide alone                                                                                                                                                                                |
| `run.cpus`, `run.memoryMb`, `run.pids`      | `2`, `4096`, `512`      | Limits of a run                                                                                                                                                                                                                                                              |
| `run.timeoutSeconds`                        | `3600`                  | Time limit of a run, at most three hours                                                                                                                                                                                                                                     |
| `policies.principles.<name>`                | none                    | A principle of the organization, `text` and `required`; see [Company policies](#company-policies)                                                                                                                                                                            |
| `policies.groups.<name>`                    | none                    | A [project group](#project-groups): `description`, `projects`, and its own principles, skills, `mcp`, `stages` and `minimum`                                                                                                                                                 |
| `policies.minimum`                          | allows all              | What no project goes below: `gate`, `autoApprove`, `autoMerge`, `stages`, `library`, required check `suites`, allowed `networks`, `fixedAgents`; see [Minimum gates](#minimum-gates)                                                                                         |
| `policies.autonomy`                         | 20%, 50%, 20            | When nightmill tightens a project that approves or merges by itself: `failureRate`, `reworkRate`, `window`; also in groups and projects; see [Earned autonomy](quality.md#earned-autonomy)                                                                                   |
| `policies.exceptions`                       | none                    | Projects let off one rule until a day: `project`, `rule`, `reason`, `owner`, `expires`; see [Exceptions](#exceptions)                                                                                                                                                        |
| `policies.mcp`                              | none                    | [MCP servers](mcp.md) every project may name, besides its own `mcp`                                                                                                                                                                                                          |
| `policies.registries`                       | none                    | [Private package registries](egress.md#private-package-registries) the runs of every project may read; also in groups, and `projects[].registries`                                                                                                                           |
| `policies.stages`                           | none                    | The [library of stages](factory-yaml.md#a-library-of-stages) projects use as `uses: org://<name>`, by name, as `factory.yaml` writes a stage, including [`check` stages](factory-yaml.md#checks), which only the library and the organization's flows define; also in groups |
| `policies.checkRegistries`                  | none                    | Registries, or paths in them (`ghcr.io/acme/`), whose images [group maintainers](#project-groups) may run as [`check` stages](factory-yaml.md#checks), pinned by digest; administrators choose any image; for all projects only                                              |
| `policies.packs`                            | none                    | [Stage packs](factory-yaml.md#stage-packs) by name: `repository` (such as `github.com/acme/nightmill-stages`), `ref` (a tag or a full commit) and `scm`; their stages and flows are in the library as `<pack>/<name>`; at most 50, for all projects only                     |
| `policies.stageVersions`                    | none                    | Earlier versions of the library's stages, by name: `[{ version, stage }]`, counting up; projects pin one with `uses: org://<name>@<version>`, and the web interface keeps them by itself; also in groups                                                                     |
| `policies.flowPolicy`                       | `open`                  | Which [flows](factory-yaml.md#which-flows-a-project-may-take) projects may take: `mode` (`open`, `choose` with `offer`, `enforced` with `flow` and label `rules`); a group's replaces the company's                                                                          |
| `policies.flows`                            | none                    | The organization's [flows](factory-yaml.md#flows), by name: `title`, `description`, `versions` (each `version`, `stages`, `edges`) and a `draft`; projects take them with `flows: { default: org://<name> }`; also in groups                                                 |
| `policies.models`                           | any model               | Model `aliases` (such as `default`) and `allowed` models of all projects; also in groups and under `projects`; see [Models](#models)                                                                                                                                         |
| `policies.skills.<name>`                    | none                    | A skill of the organization, `description`, `text` and `required`; see [Company policies](#company-policies)                                                                                                                                                                 |
| `backups.copies`                            | none                    | Copies of the backups in S3-compatible storage, Azure Blob Storage or WebDAV; see [Copies elsewhere](#copies-elsewhere)                                                                                                                                                      |
| `recordings`                                | 7 days, on this server  | How long test [recordings](factory-yaml.md#recordings) stay once the ticket is over, and where; see [Recordings](#recordings)                                                                                                                                                |
| `sharedStorage`                             | none                    | Object storage that several servers share instead of a directory; only in `nightmill.yaml`; see [Kubernetes](kubernetes.md#several-servers)                                                                                                                                  |
| `updates.check`                             | `true`                  | Look for new releases twice a day and tell administrators; see [Updates](#updates)                                                                                                                                                                                           |
| `login.oidc`                                | none                    | Login through your own provider; see [Accounts and login](login.md#login-through-openid-connect)                                                                                                                                                                             |
| `http.publicUrl`                            | `http://localhost:7080` | The address people open in their browser; see [API](api.md#reaching-it)                                                                                                                                                                                                      |
| `http.trustedProxies`                       | `0`                     | How many reverse proxies in front set `X-Forwarded-For`, so that nightmill sees people's own addresses, such as when it shows where a [command line's sign-in](api.md#personal-tokens) comes from; only for proxies that set it themselves                                   |
| `logs.maxMegabytesPerRun`                   | `20`                    | A longer run log loses its middle; the beginning and the last lines are kept                                                                                                                                                                                                 |
| `logs.keepDays`                             | `90`                    | Days until a run's log is deleted                                                                                                                                                                                                                                            |
| `secretsKey.kms`                            | none                    | The key of stored secrets and backup copies from a [key service](#keys-from-a-key-service): `provider` (`aws`, `azure`, `gcp` or `vault`) and its `key`; only in the file                                                                                                    |
| `vault`                                     | none                    | [HashiCorp Vault](#secrets-from-vault): `address`, `auth`, `namespace`, `caFile`, and `secrets` for plugin secrets; only in the file                                                                                                                                         |
| `runner.maxConcurrentRuns`                  | `4`                     | Runs at once; not more than in `config/runner.json`                                                                                                                                                                                                                          |

All but `logs` and `runner` are [stored in nightmill](#settings-stored-in-nightmill) and changed there: set here, they are stored once, at the next start. `settings.fromFile` (default `false`) makes what this file sets count instead ([configuration as code](#configuration-as-code)); `settings.locked` (default `false`) makes the file the only source.

After a change, run `docker compose restart server`. A change to a `factory.yaml` needs no restart: it is read from the default branch every minute. If it is broken, or asks for something this instance does not offer, nightmill logs why and goes on with the last good version it has read.

Not supported yet, and refused rather than ignored: libraries other than `org://defaults`. Deploy stages wait for a human, and so do test stages whose suites have no command.

### Several repositories

A project's work starts in one repository, the one with its `factory.yaml`. Its agents can read more, such as the API another team's service offers or a shared library, up to ten, and change those marked `write`:

```yaml
projects:
  - slug: shop
    repository: github.com/acme/shop
    repositories:
      api: { repository: github.com/acme/orders-api }
      design: { repository: gitlab.com/acme/design-system, scm: gitlab } # on another host
      lib: { repository: github.com/acme/shop-lib, write: true } # its agents change it, too
      acceptance: { repository: github.com/acme/shop-acceptance, hidden: true } # only tests get it
```

A repository with `hidden: true` (in the web interface: **hidden from agents**) is never given to an agent, also not to those that review, verify or rate the work, and it is no part of the architecture model or the risk. Only [test suites](factory-yaml.md#tests) and deploy steps get it, as below. It holds [protected acceptance tests](factory-yaml.md#protected-acceptance-tests); it cannot also be `write`.

In the web interface, set them under Projects → **Change**; a repository picked from the suggestions is read on its own code host.

Before each agent run, nightmill fetches each one and gives the run its default branch's head as a tag in the working copy, `nightmill/repos/<name>`, with its history. The agent is told so, and reads it with `git show` or a worktree. The tags never reach the project's own repository.

[Test suites](factory-yaml.md#tests) and the steps of a [deploy stage](factory-yaml.md#deploy) get them too, checked out at `.git/repos/<name>` in the working copy, with the ticket's work where it changed one; `NIGHTMILL_REPOS` names that folder. A file there is named with the repository's name and a colon, such as `api:openapi.yaml`, wherever nightmill names one: in risk reasons, review remarks and the agent's feedback.

The project's [architecture model](factory-yaml.md#architecture) is one model of the LikeC4 files of all its repositories: another repository can hold its own part, such as its containers with `extend`. The review page draws what the change does to all of it, the [architecture rules](factory-yaml.md#architecture-rules) apply to all of it, and a verification checks that each repository's code agrees with its part.

nightmill needs read access to them with the same code host as for the project: for GitHub, install the app on them as well. They are fetched again for every run, so a large repository makes each run start later. Name only repositories you trust like the project's own: an agent may act on what it reads there.

#### Changing several repositories

Where a repository has `write: true` (in the web interface: **may change it**), the agents of the stages that change code may change it, too. The agent is told how: a worktree on the branch `nightmill/write/<name>`, where it commits. Then:

- **One pull request per repository.** nightmill pushes the work to the ticket's branch there, the same name as in the project's repository, and opens a pull request that links to the project's. The project's pull request lists the others. A later run of the ticket continues on that branch.
- **The project's pull request comes first.** A ticket's work starts in the project's repository. A first run that changes only the others is refused; a rework round that changes only them is fine.
- **Seen together.** The agents that look at the work, those that [rate its risk](factory-yaml.md#risk), [review it](factory-yaml.md#agent-review) or verify it, get each repository at the ticket's work there, and are told where it starts. Test suites run with it, too.
- **Rated together.** Each repository's files are rated by the same [risk rules](factory-yaml.md#risk) as the project's, and count in the change's risk and size, such as `lib:.github/workflows/ci.yml`.
- **Reviewed together.** The review page shows their changes under "Goes together with", file by file, with risks and the agent review's remarks; the ticket's page links their pull requests. A gate is approved on the project's pull request. Changes asked for on any of them send the work back, with their remarks.
- **Merged together.** When nightmill merges by itself, it first checks that every pull request is open, still at the commit it published, has passing checks, and does not conflict with its target branch. A conflict anywhere goes back to the agent to [resolve](factory-yaml.md#merging), in that repository. Then it merges the others, then the project's. If one of them cannot be merged, it merges none and says why. If the last one fails after the others are merged, it says which are merged already, and the ticket stops for a human. If a person merges the project's pull request instead, nightmill merges the others after it. If one cannot be merged, it says so on both pull requests. If the project's pull request is closed, it asks on the others to close them too; it closes nothing itself.
- **Access:** nightmill needs write access to these repositories, as to the project's: for GitHub, the app with contents and pull requests on them.
- Stages that only deliver documents, verifications and replays change none of them. A replay reads them as they are now, and the [architecture model](factory-yaml.md#architecture) is read only from the project's repository. "Only what is new since" on the review page applies to the project's repository; the others show all their changes.

## Settings stored in nightmill

nightmill keeps its settings in its database: `login`, `run`, `orchestrator`, `scm`, `agents`, `prices`, `networks`, `approvers`, `risk`, `projects`, `roles`, `backups`, `recordings`, `policies`, `updates` and `notifications`. They are changed in the web interface (`run` but its `isolation`, `orchestrator` and `updates` under Settings → Runs and rounds, `networks`, `approvers` and `risk` under Network profiles, Approver groups and Risk there), with `nightmill config` or through the API, and [backups](#backups) keep them. Only what the server needs before it reaches the database is in `nightmill.yaml`: `database`, the directories, `http`, `logs` and `runner`. So is `run.isolation`: how runs are isolated is part of the host's security. A new installation starts with one agent, `developer` (Claude Code, with OpenCode for other models), and the network profile `npm`.

- **What `nightmill.yaml` sets beyond that is stored once**, when the server starts, if nightmill never stored it, such as in an installation from before 0.6; the history names the file as the author. From then on nightmill reads only its own. If the file sets one differently later, the server logs a warning and Settings shows it: change it in nightmill and remove it from the file.
- **Every change is a new version**, with who made it, when and why: `nightmill config history`, or Settings in the web interface, which also goes back to an earlier version. Nothing is overwritten.
- **Checked as a whole:** a change is stored only if it is valid together with the file. A change made from an old version is refused, so two people cannot overwrite each other.
- **Applied by a restart:** the server checks for a new version every few seconds and restarts to apply it. Compose starts it again; runs go on and are followed again.

```sh
docker compose exec server nightmill config show            # what counts, and where each part comes from
docker compose exec server nightmill config export > s.yaml # the stored settings
docker compose exec -T server nightmill config apply /dev/stdin --comment "more room" < s.yaml
```

`config apply` replaces the stored settings as a whole. If the stored settings and the file no longer fit together, the server does not start and says why; the `config` commands still work, to repair them.

### Configuration as code

To keep the settings in a repository of yours, such as with Helm values, set `settings: { fromFile: true }` in `nightmill.yaml`. Then what the file sets counts, key by key, and cannot be changed in nightmill; the web interface shows it as set in the file. What the file leaves out is still stored in nightmill. `settings: { locked: true }` goes further: only the file counts, and every change in nightmill is refused.

To change a setting in nightmill that the file sets this way, such as `projects` to add projects in the web interface, move it once: `docker compose exec server nightmill config move projects` stores it as the file sets it, and keeps the other stored settings. Then remove it from `nightmill.yaml` and run `docker compose restart server`; until then the file counts, with the same value. To take settings from nightmill into the file, `nightmill config export --all` gives both, as YAML.

## Company policies

What the organization gives all of its projects, kept under Policies or in `nightmill.yaml`: principles and skills for the agents, besides those in each repository, MCP servers every project may use, and the minimum gates.

```yaml
policies:
  principles:
    security:
      required: true # every project, whatever its factory.yaml says
      text: |
        Never log or commit secrets. Read them from files under /run/secrets.
    api-style: # projects that name org://api-style, or extend org://defaults
      text: |
        Errors are RFC 9457 problem details.
  mcp: [docs] # how to reach it is in egress.json
  skills:
    release-notes:
      description: When release notes are asked for, or a release is prepared.
      text: |
        Group the changes by feature, newest first; link each pull request.
```

A change is a new version of the settings, with who made it, and nightmill restarts to apply it. How projects take them: [Principles](factory-yaml.md#principles) and [Skills](factory-yaml.md#skills).

### Project groups

Different kinds of projects need different rules: a shop that handles payments more than an internal tool. A project group gives its projects more than all projects get: its own principles, skills, MCP servers and minimum gates.

```yaml
policies:
  minimum: { autoApprove: medium } # all projects
  groups:
    regulated:
      description: Payments and personal data
      projects: [shop, billing]
      maintainers: [user:ada@example.com, group:payments-leads]
      principles:
        pci:
          required: true
          text: Card numbers never leave the payment service.
      mcp: [vault-docs]
      minimum: { gate: review, autoApprove: none, autoMerge: false }
```

- A project gets what all projects get and what each of its groups gives; it can be in several.
- A group's required principles and skills go to its projects only. They take its others by name, `org://pci`, or with `extends: org://defaults`; a project outside the group that names one is stopped with a message.
- Names are unique in all the policies, so `org://<name>` always means one entry.
- MCP servers add up; of the minimum gates, the strictest counts.
- **Maintainers** (`maintainers`: `user:<e-mail address>`, or `group:<group>` of the [sign-in provider](login.md#login-through-openid-connect) at their login) change the group's library stages, flows and [flow policy](factory-yaml.md#which-flows-a-project-may-take) without being administrators, under Policies with the group chosen. Nothing else: not its principles, minimum gates, budget or projects, and no other group. They cannot loosen what all projects get:
  - their flow policy is as strict as the company's or stricter: under `choose`, they offer only flows it offers, or enforce one of them; under `enforced`, only an administrator changes it;
  - they give stages and flows names that the company's library and other groups' do not use, since a group's entry of a name replaces that one for its projects.
  - they leave alone the stages a minimum requires (`minimum.library`) and the flows the company's flow policy names: only an administrator changes those.
  - they add a [`check` stage](factory-yaml.md#checks), alone or in a flow, only with an image from the registries for checks (`policies.checkRegistries`, under **Policies → Guardrails → Registries for checks**), pinned by its digest: a check runs its image on the projects' code. Without such registries, only an administrator adds checks; maintainers use those an administrator put in the group's library.
  - they add no [`external` stage](factory-yaml.md#external-stages) either, as it sends the projects' data to another system; only one that starts the projects' own pipeline.

  API tokens do not act as maintainers. Each change is in the settings' history with who made it, as every change of the policies.
- `nightmill check` names the groups of each project.
- Policies edits them like the rest of the policies: pick the group above the principles.

### Minimum gates

What no project's `factory.yaml` can go below. Each setting only makes pipelines stricter; by default they allow everything.

```yaml
policies:
  minimum:
    gate: review # `auto` gates count as `review`, also those of deploys and tasks
    autoApprove: low # the most risk a project approves by itself: none, low or medium
    autoMerge: false # no project merges by itself
    stages: [security-review, secret-scan] # built-in stages every pipeline has
    library: [pci-review] # stages of the library every pipeline has
    suites: # checks every pipeline runs
      secrets: { command: gitleaks detect --no-banner }
      licences: { command: npx license-checker --failOn GPL, network: [npm] }
    networks: [npm, pypi] # the only network profiles projects may use
    fixedAgents: true # stages choose only their agent, not its model
```

- A stricter setting in `factory.yaml` stays as it is.
- Each of the [built-in stages](factory-yaml.md#built-in-stages) under `stages` that a pipeline does not use after its last stage that changes code is added right after that stage, with that stage's agent and model and an `auto` gate (raised by `gate: review`). So is each of [nightmill's checks](factory-yaml.md#nightmills-checks) (`secret-scan`, `licence-check`), with its defaults; a pipeline's own counts only without `with` and with a `failOn` of `high` or lower, as it could otherwise let through what the required one stops. A pipeline in which no stage changes code gets none. Policies offers them as checkboxes.
- Each stage of the [library](factory-yaml.md#a-library-of-stages) under `library` is added the same way where a pipeline lacks it after its last stage that changes code (one the project takes with `uses: org://<name>` and no `when` counts), read as if the project wrote `uses: org://<name>`, with all the library's settings. Edges are led through it, and a project's edges may not lead around it. It is added to every [flow](factory-yaml.md#flows) a project's tickets may take. Of the company and the project's groups, the lists add up; `stage:<name>` lets a project off one.
- **Required checks** (`suites`) are commands, not prompts: each a shell script, run in the project's sandbox as `org-<name>` in a stage `required-checks` right after the last stage that changes code (before the built-in stages, which then review checked work), with the network profiles it names. If one fails, the work goes back to that stage as for failed [tests](factory-yaml.md#tests); its gate is `auto` (raised by `gate: review`). No `factory.yaml` can drop it, and a project's own suite named `org-<name>` gives way to it. Of several project groups, the checks add up. A pipeline in which no stage changes code, and [tasks](tasks.md), get none. A check runs in the project's sandbox, next to the code it checks, so it is as good as the tools it finds there: where that matters, let the command fetch its tool itself and check its checksum, rather than trust what the project's image has.
- **Network profiles** (`networks`): a `factory.yaml` whose stages, suites, agent reviews, deploys or sandbox name a profile not on the list is not taken: the project stops with a message naming the profile, as `nightmill check` shows. The required checks may use any profile. Of several lists (the company's and its groups'), only what all of them allow counts. Left out, any profile is allowed.
- **Fixed agents** (`fixedAgents`, Policies → **Stages choose only their agent**): a `factory.yaml` whose stage, task, agent review or risk rating names a `model` of its own is not taken, and the project says where: `stages.implement.model: your organization sets the model through the agent`. Nor is one with a `models` section of its own, whose aliases would change what `default` or an agent's alias such as `fast` means. A stage then picks an agent, whose model counts (see [What an agent is](#what-an-agent-is)); an agent without one runs the `default` of the company's models, its groups' or the project's under Projects. Its prompt, MCP servers and skills a project still adds, within what it may use. Of several levels, one that fixes them is enough: lock it for most groups, and leave a `lab` group free.
- `nightmill check` and Policies list what the minimum changes in each project, for example `implementation: the gate auto counts as review`.
- **Preview** in Policies shows, before saving, which projects a new minimum would change and which it would stop: each project's `factory.yaml` is read again under it, and nothing is saved. Every change of the policies through the API takes `?preview=true` for the same.
- In a [task](tasks.md) that nobody watches, what would now wait for a human ends its ticket instead.
- Paths that must always count as high risk go under `risk.critical` here; a project's own `critical` paths add to them, and cannot take them away.

### Exceptions

Sometimes a project cannot meet a rule yet, say a scanner that does not know its language. An administrator lets it off that one rule, with a reason, an owner and a last day, under Policies → Exceptions, or here:

```yaml
policies:
  exceptions:
    - project: billing
      rule: stage:security-review
      reason: the scanner does not know Elixir yet
      owner: platform@example.com
      expires: 2027-03-31 # its last day, in UTC
```

- **Rules** a project can be let off: a required principle or skill (`principle:<name>`, `skill:<name>`: the project's agents still get it when the project names it), a built-in or library stage of the minimum (`stage:<name>`), a required check (`check:<name>`), a network profile it may use besides the allowed ones (`network:<profile>`), the minimum's `gate`, `autoApprove` (up to `medium`) and `autoMerge`, or the flow policy (`flow`). These are all of the company and the project's groups.
- **It ends by itself:** from the day after `expires`, the rule counts again at the next poll, with no one doing anything. Added under Policies, the last day is at most a year away.
- **Audited:** each one added, changed or ended is a settings version that names the rule, the project, the owner and the reason (Settings, and `settings.stored` in the audit log). While it counts, `nightmill check` and the Policies list it as `exception: …` among what the policies change.

### Compliance

Policies → Compliance shows each project against the rules, read again from its `factory.yaml` on the spot: whether it meets them, or why not, what the policies change in it, and the exceptions that count. `GET /api/v1/compliance` gives the same, also to [API tokens](api.md#api-tokens), for a report of your own.

### What an agent is

An agent of Agents is everything a run of it gets from the company, so a team chooses the best fit for each stage, and does not put it together from a harness, a model and a prompt:

```yaml
agents:
  security:
    plugin: claude-code
    model: anthropic/claude-opus-5-5 # for its stages that name none
    maxRuns: 2 # in all projects together
    instructions: |
      You review changes for security: authentication, secrets, injection, what a run may reach.
      Explain each finding with the file and line, and how to fix it.
    mcp: [advisories] # of policies.mcp
    skills: [threat-model] # of policies.skills
```

- **Instructions** come first in each run's prompt, with every harness; the stage's `prompt` follows as `## This task` and only adds to them.
- **MCP servers and skills** come from the company's policies, not a group's: an agent runs in every project, and a group's are for its projects. A run gets the agent's beside those of its stage and project. Reviews and risk ratings (`agentReview`, `risk.assess`) get none of its MCP servers, as they get none of the stage's.
- **Risk rating:** an agent named under `risk.assess` without a `model` rates with the agent's model, as a stage would; an agent without one, with the model of the stage it rates.
- **Your own agents:** `plugin: custom` runs an image of your own, or of others, that keeps to the [agent contract](custom-agents.md), with its `image` by digest, its `command` and the `providers` whose API it speaks. An image from a private registry pulls with the login under Agents → Registries (`imageRegistries`; see [Private registries](custom-agents.md#private-registries)).
- **Model** and **runs at once:** see [An agent's model](#models) and [Runs at once](#runs-at-once). With [`fixedAgents`](#minimum-gates), a `factory.yaml` cannot set another model.

### Models

The models projects use, and which they may use at all, kept under Models, or here. The guided setup fills them in from the providers you add.

```yaml
policies:
  models:
    aliases: # what a factory.yaml means by `default`, `fast` or a name of yours
      default: anthropic/claude-opus-5-5 # stages without a model of their own
      fast: anthropic/claude-haiku-5-5 # rates changes, in projects set up here
    allowed: [anthropic/*, openai/*, bedrock/*] # empty: any model of the egress proxy
    fallbacks: # when a model's provider fails, the next try goes on with these
      anthropic/claude-opus-5-5: [bedrock/claude-opus-5-5]
  groups:
    internal-tools:
      projects: [wiki]
      models: { aliases: { default: openai/gpt-x }, allowed: [openai/*] }
projects:
  - slug: lab
    repository: github.com/acme/lab
    models: { aliases: { default: ollama/qwen3-coder }, allowed: [ollama/*] }
```

- **Aliases:** a project's `factory.yaml` uses them as its own; where it sets an alias of the same name, its own counts. A project's entry comes before its groups', and those before the company's. Projects added in the web interface name no models of their own, so they follow these.
- **Allowed:** the most specific list counts: the project's; else those of its groups, each of which a model has to be in; else the company's. A `*` at the end stands for the rest.
- **Outside them,** a stage uses the project's `default` instead, and the project says so, as with the minimum gates. If its `default` is not allowed either, the project does not load, and says which models are.
- **Also while it runs:** the [egress proxy](egress.md#what-it-allows) lets each run of the project call only these models, whatever its agent asks for. Replays on the Quality page keep to them too. Claude Code also calls a small model on the side, a Claude Haiku unless its [`smallModel`](agent-claude-code.md#settings) says otherwise: allow that one too, such as `anthropic/claude-haiku-*`, or those calls fail.
- **Fallbacks:** when a run fails because its model's provider did (it was down, overloaded, or turned the run away for its rate limits, such as `API Error: 529` or `rate_limit_error`), the stage's next try goes on with the first of the model's fallbacks that the project may use and an agent can run. If that one's provider fails too, the next. A run that failed for any other reason, such as failing tests, tries the same model again. The ticket's runs show `instead of …` on such a try, its evidence package has `failoverFrom`, and `nightmill_model_failovers_total` counts them. As with aliases, a project's entry comes before its groups', and those before the company's. Under Models: one line a model, `model: fallback, fallback`. The egress proxy needs a key for each fallback's provider.
- **An agent's model:** `agents.<name>.model` (Agents → **Model**) is the model of its stages whose `factory.yaml` names none: the stage's own `model` first, then the agent's, then the project's `default`. So the company decides centrally which agent runs which model, such as `reviewer` with `fast`, and a `factory.yaml` only names the agent. An alias is the company's (`policies.models.aliases`); a project's own alias of the same name counts for it. The allowed models still limit it: outside them, the stage uses the project's `default`, with a note. A review by another agent (`agentReview.agent`) takes that agent's model.
- **Agents:** a model Claude Code cannot run, such as OpenAI's or your own, runs with OpenCode under the same agent name, with `otherModels` (see [`agents`](#nightmillyaml)). Administrators add, change and remove agents under [Agents](web.md#agents).

## Adding projects in the web interface

An administrator can add a project in the web interface (Settings → Setup checklist → Add a project) or through the [API](api.md) instead of `nightmill.yaml`: pick a repository nightmill reaches on GitHub, GitLab or Bitbucket, where tickets come from, how to work and how much to let through without a human. Tickets come from the repository's issues on GitHub or GitLab, from [files in the repository](tracker-git.md), or from [Jira](tracker-jira.md) or [Linear](tracker-linear.md), with their settings and token in the same form. nightmill then:

1. proposes `factory.yaml` (and, for Story and architecture first, the model's `architecture/spec.c4`) as a pull request on a branch `nightmill/setup-<project>`, unless the repository has a `factory.yaml` already;
2. adds the project to the [stored settings](#settings-stored-in-nightmill), which restarts the server.

The project starts working once the pull request is merged: the pipeline always comes from the default branch. Until then `nightmill check` reports that its `factory.yaml` is missing. This works only while `nightmill.yaml` does not set `projects`.

Each preset is one of [nightmill's flows](factory-yaml.md#nightmills-flows), linked with `flows: { default: nightmill://<name>, agent: <agent> }`, so the project follows nightmill's versions of it:

| Preset                       | Flow                       | Stages                                                                                                                                                                                                    |
| ---------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Straight to code             | `nightmill://quick`        | `implementation`, reviewed on the pull request                                                                                                                                                            |
| Story first                  | `nightmill://story`        | `story`: a user story a human approves (`delivers`, may ask [questions](factory-yaml.md#questions)); then `implementation`                                                                                |
| Story and architecture first | `nightmill://architecture` | As Story first, and between them `architecture`: the change to the [LikeC4 model](factory-yaml.md#architecture) in `architecture/`, and a decision record if it decides something, which a human approves |

| Autonomy | `risk`                                                                                |
| -------- | ------------------------------------------------------------------------------------- |
| `none`   | none: every change waits for a human                                                  |
| `low`    | a small model rates each change; low risk is approved and merged once the checks pass |
| `medium` | the same for low and medium risk; high risk always waits                              |

Every preset also has a task `readiness`, which works on what the readiness check finds missing.

### Readiness of a repository

How well nightmill works on a repository depends on what the repository gives the agents: tests to check their changes, CI that stops what fails, instructions, an architecture to see what a change affects. **Check readiness** on Projects, `nightmill readiness <project>` or `GET /api/v1/projects/:slug/readiness` reads the default branch as it is, without running anything, and answers a score from 0 to 100 with each finding:

| Finding                                                                                     | Counts |
| ------------------------------------------------------------------------------------------- | ------ |
| nightmill can read a valid `factory.yaml`                                                   | 15     |
| test files, of the usual names for the language                                             | 25     |
| one command runs the tests: a `test` script, a Makefile target, pytest, `go test`, Cargo, … | 15     |
| a CI configuration: GitHub Actions, GitLab CI, Bitbucket Pipelines, Jenkins, CircleCI, …    | 15     |
| instructions for agents: `AGENTS.md`, `CLAUDE.md` or the like                               | 10     |
| a README of at least ten lines                                                              | 5      |
| a lock file beside the dependency manifest                                                  | 5      |
| a linter or formatter configuration                                                         | 5      |
| an [architecture model](factory-yaml.md#architecture) (LikeC4)                              | 5      |

From 80 the repository is ready, from 50 partly. Files in `node_modules`, `vendor`, `dist` and the like don't count. Each finding that is missing says what to do. It is a quick look at the files, not a judgement of the code: a repository can score well and still have poor tests.

**Make tickets of what is missing** (`nightmill readiness <project> --tickets`, `POST /api/v1/projects/:slug/readiness/tickets`, administrators) starts the project's task with `on: { readiness: true }` once for each missing finding: its agent adds the tests, the CI pipeline or the `AGENTS.md`, and a person reviews the pull request as for any task. A finding whose ticket is still open gets no second one. Projects added before 0.9 have no such task; add one to `factory.yaml`:

```yaml
tasks:
  readiness:
    agent: developer
    on: { readiness: true } # needs no prompt: each ticket says what to do
    gate: review
```

## Notifications

nightmill tells a chat or another service when a ticket waits for a person: at a gate or ready to merge (both are `gate` events), with a question the agent asks, or blocked. So nobody has to watch the inbox. It also tells when a [budget](#budgets) reaches one of its alerts.

Channels are added, changed and removed under Settings → Notifications, with their address, or in the settings as below. They are [stored in nightmill](#settings-stored-in-nightmill) like the other settings.

```yaml
notifications:
  team: { kind: slack } # all projects, all reasons
  ops: { kind: teams, projects: [shop], events: [gate] }
  pager: { kind: webhook, events: [blocked] }
  finance: { kind: slack, events: [budget] }
```

- **The address is a secret,** `notifications_<name>`, set under Settings → Secrets or as a file in `secrets/server/`: for Slack an [incoming webhook](https://api.slack.com/messaging/webhooks), for Microsoft Teams the address of a workflow "when a Teams webhook request is received", for `webhook` any `https://` address.
- **What a message says:** the project, ticket and title, what it waits for (the gate with its risk, the questions, or the first line of why it is blocked, never a run's output), who may decide, as `factory.yaml` names them (such as `role:architect`), and a link to the ticket when `http.publicUrl` is set. Text from tickets is escaped, so a title mentions nobody.
- **A webhook** gets JSON: `event: ticket.waiting`, `project`, `ticket` (`id`, `externalId`, `title`, `url`), `for` (`gate`, `question`, `blocked`), `stage`, `text`, `approvers`, `link`. A [`notify` stage](factory-yaml.md#telling-channels) sends `event: stage.reached`, with `project`, `ticket`, `stage`, `message` and `link`, and `text`, the line a chat would show. With the secret `notifications_<name>_signing_key`, nightmill signs it: `X-Nightmill-Signature: sha256=<HMAC-SHA256 of the body, in hex>`.
- **Once per wait.** A ticket that goes on and waits again is told again. Tickets that wait for a [stop](#emergency-stop) or for the budget are not told: they go on by themselves. A message that does not get there is in the server log (without the address), and is not sent again.
- **Budget alerts** (`events: [budget]`) go to the channels whose `projects` the budget concerns; those of all projects reach every channel for budgets. A webhook gets `event: budget.alert`, `scope` (a project, `group <name>` or `all projects`), `projects` (null: all), `period` (`day`, `month`), `percent`, `spentUsd`, `limitUsd`, `link` (the Costs page) and `text`. [Unusual costs](#costs-of-a-ticket) go to the same channels, as `event: cost.unusual` with `project`, `ticket` (`id`, `externalId`, `title`; null for the project's day), `costUsd`, `usualUsd`, `link` and `text`.
- **Tightened autonomy** (`events: [autonomy]`): when nightmill takes away some of a project's [autonomy](quality.md#earned-autonomy) for its failures or rework. A webhook gets `event: project.autonomy_tightened`, `project`, `text` and `link` (the Projects page).
- Settings lists the channels, with **Send a test message** for each, and adds, changes and removes them; removing one also removes its stored address.

### Push messages

People can also have nightmill tell them themselves, on their phones and in their browsers, when a ticket waits for them; each turns it on under [Your account](web.md#account). Only those who may act get a message: who may decide the gate (its approvers, or the roles that decide its kind), who may answer the agent, and administrators for blocked tickets; and only about projects they are a [member](login.md#roles-in-a-project) of.

- **What it needs:** `http.publicUrl` with `https://`, and the [secrets key](#secrets-stored-in-nightmill), from which nightmill derives its own key for push messages (VAPID). Without either, they are off and Your account says so. A new secrets key means a new push key: everyone turns them on again.
- **What the server reaches:** the push service of each person's browser, over HTTPS: `fcm.googleapis.com` (Chrome, Android), `updates.push.services.mozilla.com` (Firefox), `web.push.apple.com` (Safari, iPhone, iPad) and `*.notify.windows.com` (Edge on Windows). nightmill sends to no other address, whatever a browser claims. Behind a firewall, allow those hosts for the server.
- **What goes there:** the message is encrypted for the person's browser (RFC 8291); the push service sees only where it goes and when. It says the ticket's key, what it waits for, its project and title.
- **A browser that no longer takes messages** is removed when its push service says so. Failed messages are in the server log, with the push service's host only, and in the metric `nightmill_push_messages_total`.

## Secrets stored in nightmill

Secrets of plugins, such as the GitHub App's key (`github_private_key`) the OpenID Connect client secret (`oidc_client_secret`) or the [SCIM](login.md#provisioning-with-scim) token (`scim_token`), can also be stored in nightmill instead of a file in `secrets/server/`. This is how nightmill's own setup will store them.

- **Encrypted** with AES-256-GCM, under the key in `secrets/server/secrets_key`, which `setup.sh` makes and which is not in the database, or kept in a [key service](#keys-from-a-key-service). Each value is bound to its name. Without the key, secrets cannot be stored, and stored ones cannot be read: keep it, and back it up apart from the database.
- **Settings → Secrets** lists the secrets the configuration uses, such as a code host's token, a tracker's, a notification channel's address or the audit log's target, and says for each whether it is stored, set by a file, or missing. It sets, replaces and removes them, and stores others by name. With [Vault](#secrets-from-vault), a missing one may come from there.
- **A file wins:** if `secrets/server/<name>` exists, the stored secret of that name is not used.
- **Write-only:** neither the command line nor the [API](api.md) shows a value, only who set it when.
- **Applied by a restart**, like settings.
- The model credentials stay in `secrets/egress/`: the server never holds them.

```sh
docker compose exec -T server nightmill secret set github_private_key < your-app.private-key.pem
docker compose exec server nightmill secret list
```

### Keys from a key service

The key of the stored secrets can be kept in your key service instead of on disk: AWS KMS, Azure Key Vault, Google Cloud KMS or Vault's transit engine. Only the key service can then open `secrets_key.wrapped`, at each start of the server, and the plain `secrets_key` goes. Whoever takes the disk or a backup of `secrets/` has no use for it, and taking nightmill's access to the key stops access to the stored secrets and to the [copies of the backups](#copies-elsewhere).

```yaml
# nightmill.yaml
secretsKey:
  kms:
    provider: aws # aws, azure, gcp or vault
    key: arn:aws:kms:eu-central-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab
```

| `provider` | `key`                                                        | nightmill needs                                                    | Signs in with                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `aws`      | The key's or an alias's ARN; `endpoint` for a VPC endpoint   | `kms:Encrypt` and `kms:Decrypt` on the key                         | `AWS_ACCESS_KEY_ID` and the rest, the container's credentials (ECS, EKS Pod Identity), a web identity (EKS IRSA: `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`), or the instance's role (IMDSv2) |
| `azure`    | `https://<vault>.vault.azure.net/keys/<name>/<version>`, RSA | Wrap and unwrap on the key, such as the role Key Vault Crypto User | Workload identity (`AZURE_FEDERATED_TOKEN_FILE`), `AZURE_CLIENT_SECRET` with `AZURE_TENANT_ID` and `AZURE_CLIENT_ID`, or the managed identity                                                    |
| `gcp`      | `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`     | `roles/cloudkms.cryptoKeyEncrypterDecrypter` on the key            | The metadata server (GKE Workload Identity, Compute Engine), or a service account's key in `GOOGLE_APPLICATION_CREDENTIALS`                                                                      |
| `vault`    | The transit key's name; `mount` if it is not `transit`       | `update` on `transit/encrypt/<key>` and `transit/decrypt/<key>`    | As [`vault.auth`](#secrets-from-vault) says                                                                                                                                                      |

AWS and Google bind the key to its purpose (`nightmill secrets_key`), so the wrapped key opens only for nightmill. To move to a key service:

1. Set `secretsKey.kms` in `nightmill.yaml`, and give the server its identity: on Kubernetes, `server.serviceAccountAnnotations` for the cloud's workload identity; with Compose, the variables in `compose.override.yaml`.
2. `docker compose exec -T server nightmill secrets-key wrap > secrets/server/secrets_key.wrapped`. It wraps the key, checks that the key service gives it back, and writes nothing otherwise.
3. Restart the server; it logs `the key of the stored secrets came from the key service`, and asks to delete `secrets_key` while it is still there. `nightmill secrets-key check` says whether the key service opens the wrapped key.
4. Back up `secrets_key` somewhere offline before you delete it, if you want a way back without the key service.

Without the key service, the server does not start: it would not read the stored secrets. A [download of the secrets](#downloading-the-secrets) holds the wrapped key, which opens only with the key service.

### Secrets from Vault

Plugin secrets can also come from HashiCorp Vault (or OpenBao), from a KV version 2 engine: `<plugin>_<name>`, such as `github_private_key`, is the field `value` of the secret `<path>/<plugin>_<name>`. A file in `secrets/server/` wins over Vault, and Vault over a secret stored in nightmill. nightmill keeps what Vault gave for a minute.

```yaml
# nightmill.yaml
vault:
  address: https://vault.example.com
  namespace: team-a # Vault Enterprise only
  caFile: /run/secrets/vault_ca.pem # if Vault's certificate is not publicly trusted
  auth: { method: kubernetes, role: nightmill, tokenFile: /run/nightmill-identity/token }
  secrets: { mount: secret, path: nightmill } # vault kv put secret/nightmill/github_private_key value=@key.pem
```

- **`auth`:** `token` takes the token in the file `vault_token` in `secrets/server/`; `approle` the files `vault_role_id` and `vault_secret_id`; `kubernetes` a service account token for `role`. On Kubernetes, set `server.identityTokenAudience: vault`: the server then gets a token for that audience at `/run/nightmill-identity/token`, which the Kubernetes API does not accept, so the server gains no rights there. Give the Vault role the same audience.
- **The policy** needs `read` on `<mount>/data/<path>/*`, and for a transit key, `update` on its `encrypt` and `decrypt`.
- **Only over https**; `vault` is a setting of the file only, as `secretsKey` is.

## Runs at once

`runner.maxConcurrentRuns` is how many runs all projects have at once. So that one project with many tickets cannot keep all runners busy, limit how many runs a project or a project group may have, and say whose runs go first. Under Policies → Runs at once (for all projects, a group, or, under **Runs of the project**, one project), or here:

```yaml
policies:
  runs: { max: 2 } # each project at most 2 at once
  groups:
    internal-tools:
      projects: [wiki, lab]
      runs: { max: 1, priority: low } # wiki and lab together at most 1
projects:
  - slug: shop
    repository: github.com/acme/shop
    runs: { max: 4, priority: high } # its own, before the policies'
```

- **A limit:** a run beyond it waits, with the reason (`waits for a free run: group internal-tools runs at most 1 at a time`), and starts by itself within a minute of one being free, the oldest first. A project's own `max` replaces the policies'. Each of its groups' limits counts as well, for all of the group's projects together. Agent reviews and risk ratings of a change are not held, because a held one would fall to a human.
- **Priority** (`high`, `normal`, `low`): whose runs a free runner takes first. The project's counts, else the highest of its groups', else the policies'; without any, `normal`. [Replays](web.md#quality) come after `normal`. Within the same priority, a project with fewer runs at work goes before one with many, so the others don't wait behind one project's queue.
- **Per agent:** `agents.<name>.maxRuns` (Agents → **At most at once**) limits an agent's runs in all projects together, such as for a subscription's rate limits or an expensive model: `waits for a free run: agent developer runs at most 2 at a time`. Its agent reviews are not held either, but they count.
- `PUT /api/v1/policies/runs`, `/policies/groups/:group/runs` and `/projects/:slug/runs` change them; `null` leaves a value to the level above.

## Budgets

```yaml
projects:
  - slug: shop
    repository: github.com/acme/shop
    budget: { dayUsd: 10, monthUsd: 100 } # or only one of them
```

Once a project has spent this much, nightmill starts no new runs for it. A ticket that needs one waits, with the reason, and goes on by itself when the next day or month begins (in UTC) or the limit is raised. Approving and publishing work as before.

### Budgets above projects

A [project group](#project-groups), and all projects together, can have a budget as well. It adds up what all of its projects spend, and once it is used up, none of them starts a new run, whatever their own budgets leave. Set them under Policies → Budget, or here:

```yaml
policies:
  budget: { monthUsd: 2000 } # all projects together
  groups:
    internal-tools:
      projects: [wiki, lab]
      budget: { dayUsd: 20, monthUsd: 300, alerts: [50, 80, 100] }
projects:
  - slug: shop
    repository: github.com/acme/shop
    budget: { monthUsd: 100, alerts: [90] }
```

- **Alerts:** each budget, a project's too, tells the [notification channels](#notifications) for `budget` when its spending reaches each of its `alerts`, in percent of a limit: by default at 80% and 100%. Each alert once per day or month; if several are reached at once, one message says the highest. `alerts: []` sends none.
- **Reports → Costs** shows the budgets above projects with what is used, to those who may see all of their projects.
- **Export:** **Download as CSV** on the Costs page, `nightmill costs --from 2026-12-01 --to 2026-12-31 > costs.csv`, or `GET /api/v1/costs/export`, also with an [API token](api.md#api-tokens). One row per UTC day, project, stage and model: `day,project,stage,model,runs,input_tokens,output_tokens,cost_usd`. At most 400 days at once; by default the current month.
- `PUT /api/v1/policies/budget` and `/policies/groups/:group/budget` change them: `dayUsd`, `monthUsd` (`null` takes one away; without either, there is no budget) and `alerts`.

### Costs of a ticket

Budgets stop spending by the day and month. Two more guards look at one ticket at a time, so that an agent that goes round in circles is noticed early:

```yaml
policies:
  costs: { ticketUsd: 50, unusual: 3 } # the defaults, also without this
  groups:
    research:
      projects: [lab]
      costs: { ticketUsd: 200 }
projects:
  - slug: shop
    repository: github.com/acme/shop
    costs: { unusual: null } # no alerts for unusual costs in shop
```

- **`ticketUsd`, a limit per ticket:** once a ticket's runs have cost this much since a person last stepped in (decided at a gate, answered the agent, took it over or gave it back, or tried again), its next run does not start. The ticket waits, blocked, with the reason; the [notification channels](#notifications) for `blocked` hear of it, and nightmill does not go on by itself. **Try again** lets it go on, for as much again. By default $50.
- **`unusual`, an alert:** a ticket of the last day that has cost this many times what a done ticket of the project usually costs (the median of the last 90 days, once there are at least 10), or a project's day that costs this many times a usual day (the median of the 28 days before, once there are at least 7 with costs), tells the channels for `budget` once. Tickets under $1 and days under $5 are not told. By default 3 times.
- **Levels:** a project's own setting comes first, then the strictest of its groups' (the lowest number; a group's `null` counts only if no other group sets one), then the policies', then the default. `null` turns a guard off at that level.
- Policies → **Costs of a ticket** sets them for all projects, a group or one project; or `PUT /api/v1/policies/costs`, `/policies/groups/:group/costs` and `/projects/:slug/costs`, with `ticketUsd` and `unusual` (a number, `null` for none, left out for the level above).
- Reviews by an agent and risk ratings are not held by the limit: they are part of the run they look at.

A budget is a brake, not an exact cap:

- **Runs that are going on finish**, and their cost counts when they end. Spending can exceed the limit by what those runs cost. Limit a single run with the agent's [`maxBudgetUsd`](agent-claude-code.md#settings).
- **Runs that end early count too**, at the [price](#prices) of their model. For a hard cap, also set a spending limit with your model provider.
- **With a subscription** the costs are estimates of what the API would charge.

### Prices

Claude Code reports what a run cost, but only at its end, and OpenCode not at all. A run that is cancelled, times out or crashes never gets there. So the egress proxy counts the tokens of every answer, of every provider, and nightmill multiplies them by the model's price. Models → Prices shows the price that counts for each model the projects use, and where it comes from:

1. **Yours,** for the model: for prices of your own agreement, and for your own models.
2. **Yours, for a pattern** such as `ollama/*`: all models that begin so; the longest pattern counts.
3. **The list price,** by the model's name through any provider (`anthropic/claude-opus-5-5`, `bedrock/eu.anthropic.claude-opus-5-5-v1:0` and `vertex/claude-opus-5-5@…` are the same). nightmill has Anthropic's from [its pricing page](https://platform.claude.com/docs/en/about-claude/pricing), and OpenAI's and Google's Gemini on Vertex AI (`vertex/google/gemini-helium`) of December 2026; a new release brings new ones. Gemini's prices are those of prompts up to 200,000 tokens, and Vertex AI may charge more on a regional endpoint than on `global`. Compare them with your bills from time to time.
4. **The default:** $10 in, $50 out per million tokens, as much as the most expensive models, so that budgets stop in time rather than too late. Costs at the default are estimates: Models → Prices and Costs warn of them, `nightmill check` names those models, and the server logs a warning for each such run. `*/*` sets a default of your own.

Administrators set prices on that page, or here; with `prices` here, only the file counts:

```yaml
prices: # US dollars per million tokens
  anthropic/claude-opus-5-5: { input: 3.2, output: 16 } # your agreement
  ollama/*: { input: 0, output: 0 } # your own hardware
  "*/*": { input: 15, output: 75 } # the default
```

- **Cache prices** may be left out. `cacheRead` and `cacheWrite` are then as high as `input`, and `cacheWriteLong` (kept for an hour) as high as `cacheWrite`.
- **If both are known**, the higher cost counts: the one the agent reports or the one from the prices.
- **Not exact:** if an answer is cut off in the middle, its output is estimated from the text that had arrived. Hidden thinking is missing from that. If the egress proxy restarts during a run, what it had counted is lost. Long prompts that cost more (Claude Haiku 5.5 above 100,000 tokens) count at the normal price.

## Operating it

- **Logs:** `docker compose logs -f server`. `egress` logs every connection and model request of a run.
- **Run logs:** the full output of every run is kept in the `logs` volume; read it with `nightmill logs`. It holds whatever the agent read and printed, so parts of your code too, but never nightmill's credentials: a run does not have them.
- **Project images:** a project can bring [its own tools](project-images.md). Its image takes one to several GB in Docker, and a build needs about four times that for a while.
- **Restarts:** a run goes on while `server` restarts and is followed again afterwards. Stopping `runner` cancels active runs; their tickets get another try.
- **Updating by hand:** unpack the new release over the old one, in the directory that contains `nightmill/`; in a checkout, `git pull`. Then, in `deploy/`, `./setup.sh && docker compose up -d`. `config/` and `secrets/` stay as they are. The database is migrated at start; [Upgrading](upgrading.md) says what a release changes for you. Then `docker image prune -f` and `docker builder prune -f` free what the old version and the build leave behind, several GB each time. Both affect all of the host's Docker, not only nightmill.
- **Updates:** see [Updates](#updates).
- **Where a release comes from:** `gh attestation verify nightmill.tar.gz --repo JeremiasEh/nightmill` proves that the archive was built by this repository's release workflow. It names the images by digest, so they cannot be exchanged later.
- **Disk space:** keep 10 GB free on Docker's disk. The database is there too, and stops when it is full.
- **Several servers:** servers on one database share the work, if they share the git, bundle and log directories as well; a server on a directory of its own refuses to start beside live ones. On Kubernetes, see [Several servers](kubernetes.md#several-servers).
- **When a code host or tracker asks nightmill to wait** (it asks too often), every server leaves it alone until the time it named, then looks at its projects only every five minutes for an hour. The log says `a host asks nightmill to wait`; the metric `nightmill_host_paused_seconds` shows it.

### Emergency stop

When agents do something they must not, an administrator stops their runs: all of them, a [project group's](#project-groups) or one project's. Under Settings → **Emergency stop**, with `nightmill stop -m "why"` (`--project shop`, `--group regulated`), or `PUT /api/v1/stops`.

- What runs now is cancelled, and runs whose image is being built are too. No run starts while the stop covers its project; that goes for agents, tests and deploys alike.
- Their tickets wait, blocked with the reason and who stopped them, and nothing is lost. **Resume** (`nightmill resume`, with the same `--project` or `--group`) lifts the stop, and the tickets go on by themselves within a minute.
- Every page shows a banner while a stop is set. Stopping and resuming are in the audit log (`runs.stopped`, `runs.resumed`) and the server log.
- A run cancelled half-way leaves no result: its stage runs again from the start after the resume. Changes it already published, and gates waiting for people, stay as they are.

### Tamper-evident audit log

Each entry of the audit log (Audit log) has a number and a hash: SHA-256 over the hash of the entry before and this entry. The database sets both as it writes the entry, and refuses to change or remove one. An entry changed, removed or put in afterwards, by someone who got past that, breaks the chain from there.

- **Check it:** `docker compose exec server nightmill audit verify` says whether the chain is whole, and gives the last entry's number and hash. It exits with 1 if the chain is broken, and names the first entry where it breaks. Audit log has the same as `GET /api/v1/audit/verify`, signed with the instance's [evidence key](orchestrator.md#evidence-packages).
- **Keep its head elsewhere:** someone who can write to the database could also make every hash after a change anew. A number and hash written down outside nightmill, or entries already in a SIEM, show that: the chain from there on no longer leads to them.
- **To a SIEM:** `nightmill audit export` prints the entries as JSON lines, oldest first: `seq`, `hash`, `at`, `actor`, `action`, `subject`, `details`. `--after <n>` starts after entry `n`, and `-f` keeps going with new entries every ten seconds. For syslog: `docker compose exec -T server nightmill audit export -f | logger -t nightmill-audit`. `GET /api/v1/audit/export?after=<n>` gives the same to an administrator signed in, and to an [audit token](#audit-tokens).

#### Sending it to a SIEM

nightmill can send each new entry on by itself, every ten seconds, or let the SIEM fetch them. Either works without access to the server's shell.

**Sent by nightmill**, set in `nightmill.yaml` only, so that nobody signed in can turn it off or send it elsewhere:

```yaml
audit:
  forward:
    splunk: { kind: https, format: splunk } # Splunk's HTTP Event Collector
    elastic: { kind: https } # one entry a line (ndjson)
    collector: { kind: otlp } # OpenTelemetry log records
```

- **The address is a secret,** `audit_<name>` (under Settings → Secrets or as a file in `secrets/server/`), such as `https://splunk.example.com:8088/services/collector/event` or `http://otel-collector:4318/v1/logs`. `https` needs HTTPS; `otlp` also takes plain HTTP, for a collector next to nightmill.
- **A header,** if the target wants one: the secret `audit_<name>_header`, as `Name: value`, such as `Authorization: Splunk <token>`, `Authorization: ApiKey <key>` for Elasticsearch or `DD-API-KEY: <key>` for Datadog.
- **Signed,** with the secret `audit_<name>_signing_key`: `X-Nightmill-Signature: sha256=<HMAC-SHA256 of the body, in hex>`.
- **Formats:** `ndjson` (the default: one entry a line, as `nightmill audit export` prints it, with `source: nightmill`), `json` (an array, such as for Microsoft Sentinel's Logs Ingestion API) and `splunk` (`{time, source, sourcetype: nightmill:audit, event}` a line). `otlp` sends OTLP over HTTP in JSON, with `service.name` and the entry's fields as `nightmill.audit.*` attributes; an OpenTelemetry collector takes it on to any SIEM it knows.
- **At least once, in order:** each target keeps the number of the last entry it took. If a target does not answer with 2xx, nightmill tries again ten seconds later from there; an entry can arrive twice, never be left out, and its `seq` and `hash` tell copies apart. Several replicas of the server send each entry once between them.
- **Watch it:** Audit log shows each target, how far behind it is and why it fails, without the address; `GET /api/v1/audit/forwarding` and the metrics `nightmill_audit_forward_behind` and `nightmill_audit_forward_failing` say the same. A target added later gets the whole log, from the first entry.

**Fetched by the SIEM**, with an audit token: under **People**, make a token with the role **Audit log only**. It reads `GET /api/v1/audit/export?after=<n>` (give `next` from the answer as `after` next time) and `GET /api/v1/audit/verify`, and nothing else; no other token reads the audit log.

#### Audit tokens

A token with the role `audit` is for a SIEM or a log shipper: it reaches only `GET /api/v1/audit/export` and `/audit/verify`, as an administrator would, and gets 403 everywhere else, also where any viewer may look. Making and revoking one is in the audit log, as for every token.

- Entries from before this version got their place in the chain when it was installed, in the order they were written.

## Updates

**Told in the web interface:** nightmill asks GitHub for its latest release a minute after it starts and then twice a day. When there is a newer one, administrators see a dot at Admin, and Setup says what is new and how to update. The request carries no data about the instance, only what any visitor to GitHub sends; nightmill reads only the version number from the answer and links to its release notes itself. `updates.check: false` turns it off. A checkout, which has no release version, is never told.

**Updating:** on the host, as the user who installed nightmill, `deploy/update.sh` in the directory nightmill is installed in (`~/nightmill` by default). If a newer release is out, it backs up the database, then downloads that release's installer, which checks its download against its checksum and keeps the configuration and the secrets. Read [Upgrading](upgrading.md) first: it says what a release changes for you.

**By itself every night:** `deploy/update.sh --nightly` adds a line to your crontab that runs the update at 04:30, after the night's backup; `deploy/update.sh --off` removes it. Each run is signed in `update.log` next to `deploy/`. The installer offers this once, on the first install.

Why updates do not run from the web interface: nightmill would need control of Docker on the host to replace itself, which is control of the host. The server never has it; the update runs on the host, with the rights of the user who installed nightmill. On Kubernetes, update with `helm upgrade` as usual, or let your GitOps tooling do it.

## Recordings

What test suites [record](factory-yaml.md#recordings), such as Playwright's videos of a ticket's screens, is kept for the review page: the latest of each test stage, until **7 days after the ticket is done or cancelled**. An earlier run's recordings of the same stage go as soon as a newer one records. Once an hour, nightmill deletes what is due. Set it up in Setup, under Test recordings, or in `nightmill.yaml`:

```yaml
recordings:
  keepDays: 7 # 0: they go as soon as the ticket is over
  s3: # or azure:, or webdav:, as for the copies of the backups; none: on this server
    endpoint: https://s3.eu-central-1.amazonaws.com
    bucket: acme-recordings
    prefix: recordings/
```

- **On this server**, without storage elsewhere: in the git copies of the repositories, on the server's disk (the `git` volume).
- **Elsewhere:** in S3-compatible storage, Azure Blob Storage or a WebDAV folder, set up as for the [copies of the backups](#copies-elsewhere), so that the server's disk does not fill up. Their secrets are their own: `recordings_s3_access_key_id` and `recordings_s3_secret_access_key`, `recordings_azure_sas_token`, or `recordings_webdav_password`. nightmill checks that it may write, list and delete there before it stores the settings. It moves each recording there once its test run ends and deletes it there when it is due. If it cannot reach the storage, the recording stays on this server, and the log says why.
- **Not encrypted**, so that browsers can play them: give nightmill a bucket or folder for this alone. They go to the browser through nightmill, with the same access as the ticket; the storage itself needs no public access.
- **Changing where** applies to new recordings: those kept so far stay where they are, and are deleted there when due. Recordings in storage that is no longer set up are left there, and the log says so.
- **Not in the backups.**

## Backups

The `backup` service backs up the database every day at 03:00 UTC into `backups/`, and keeps the latest 14. It checks each backup by restoring it into a scratch database; one that does not restore is kept as `.failed`, and the log says so (`docker compose logs backup`). Setup in the web interface shows how the latest went, and warns when it failed or is more than a day old. To change the time and the number, run `NIGHTMILL_BACKUP_AT=02:30 NIGHTMILL_BACKUP_KEEP=30 ./setup.sh`, then `docker compose up -d`; `.env` keeps them for later runs of `setup.sh`.

- **Now:** `docker compose run --rm backup now`.
- **Restore:** `docker compose stop server backup`, then `docker compose run --rm backup restore nightmill-<time>.dump`, then `docker compose start server backup`. The database is backed up first, as `backups/before-restore-<time>.dump`, and replaced only if the backup restores in full. A backup of an older version is migrated when the server starts.
- **Elsewhere:** let nightmill copy the backups to S3-compatible storage (below), or copy `backups/` to another disk or host yourself. Either way, keep `config/` and `secrets/` elsewhere too: the database alone is not enough, as `secrets/` holds the keys of what it keeps encrypted, and the passwords of the services. Keep these copies as safe as the secrets themselves.
- **Download the secrets:** under Settings → Setup checklist → Backups, **Download the secrets** gives what a new host needs from `secrets/server/` and cannot make again: `secrets_key`, the GitHub App's key, and other secrets kept as files there. See [below](#downloading-the-secrets).
- **Not in the backup:** the model credential set in the web interface, which only the egress proxy holds (the `egress-state` volume): after a move to another host, set it again under Setup. The run logs (the `logs` volume; copy it if you need them), and the git copies, which are fetched again; with them, the [recordings](#recordings) kept on this server.

On Kubernetes, see [Backups](kubernetes.md#backups) there.

### Downloading the secrets

A backup is of no use without `secrets_key`, and keeping a copy of `secrets/` elsewhere is easy to forget. Under Settings → Setup checklist → Backups, **Download the secrets** gives them as one file:

- **Only on request, by an administrator who gives their password again.** Accounts that only sign in through the identity provider, and API tokens, cannot; copy `secrets/` on the host instead. Each download is in the audit log, with the names of the files, and the server log.
- **Encrypted with a passphrase you choose**, of at least 16 characters and not your password. nightmill does not keep it: without it, nobody can open the file. The key comes from the passphrase through scrypt (N = 2¹⁷, r = 8, p = 1), the files are sealed with AES-256-GCM, and the rest of the file is bound to them, so that nothing in it changes unnoticed.
- **Never made by itself, never copied to S3.** Keep it apart from the backups, and the passphrase apart from both, such as in a password manager.
- **What is in it:** the files of `secrets/server/`, except `postgres_password` and `runner_token`, which `setup.sh` makes again on a new host to match the other services. Secrets set in the web interface are in the database, and so in its backups, encrypted with `secrets_key`. Not in it: the model credential, which only the egress proxy holds.

To put them back on a new host: install nightmill there with `setup.sh`, then, before restoring a backup:

```sh
read -rs NIGHTMILL_PASSPHRASE && export NIGHTMILL_PASSPHRASE
docker compose exec -T -e NIGHTMILL_PASSPHRASE server nightmill secret decrypt \
  < nightmill-secrets-<time>.json | tar -x -C secrets/server
./setup.sh && docker compose up -d && docker compose restart server
```

`setup.sh` keeps the files it finds, and gives them to the server's user. The passphrase is read without showing it, and passed on in the environment, so that it is in no command line.

### Copies elsewhere

The server copies each checked backup to S3-compatible storage, such as AWS S3, Cloudflare R2, Backblaze B2, Hetzner Object Storage, STACKIT Object Storage, Wasabi or MinIO, to [Azure Blob Storage](#azure-blob-storage) or to a [WebDAV folder](#webdav), and keeps the latest 30 there. It looks every 15 minutes, so a new backup is copied soon after it is made. It deletes only its own copies, never other objects in the bucket. Set it up in Setup, under Backups: nightmill writes, lists and deletes a test object before it stores anything, and Setup then shows how the latest copy went. In `nightmill.yaml`:

```yaml
backups:
  copies:
    s3:
      endpoint: https://s3.eu-central-1.amazonaws.com # plain http only for localhost
      region: eu-central-1 # us-east-1 where there are none; auto for R2
      bucket: acme-nightmill
      prefix: nightmill/ # the folder in the bucket
      pathStyle: false # true: the bucket in the path, as MinIO wants it
    keep: 30
```

The key is in the secrets `s3_access_key_id` and `s3_secret_access_key`, as files in `secrets/server/` or stored in nightmill. Give nightmill a key that may only list, write and delete objects in this bucket (`s3:ListBucket`, `s3:PutObject`, `s3:DeleteObject` on AWS). A copy is one upload of at most 5 GB.

#### Azure Blob Storage

```yaml
backups:
  copies:
    azure:
      account: acmebackups # or `endpoint:` for another cloud, or Azurite on this host
      container: nightmill
      prefix: nightmill/
```

nightmill reaches the container with a **shared access signature** (SAS) in the secret `azure_sas_token`: in the portal, under the container's Shared access tokens, with the permissions Read, Write, Delete and List, HTTPS only, and an end date you will notice; Setup shows when copies fail. Without an account key, nightmill can do nothing else in the account. A copy is one request of at most 5000 MiB.

#### WebDAV

```yaml
backups:
  copies:
    webdav:
      url: https://cloud.example.com/remote.php/dav/files/nightmill/backups/
      user: nightmill
```

For Nextcloud, ownCloud, a Synology NAS, a Hetzner Storage Box (`https://<user>.your-storagebox.de/backups/`) and other WebDAV servers. The password is in the secret `webdav_password`; use an app password for this alone where the server has them. nightmill creates the last folder of `url` if it is missing, and needs https except on this host. Each copy is one upload, so the server has to take files as large as a backup.

The server encrypts each copy before it leaves, with a key derived from `secrets_key` in `secrets/`, which is not copied: the storage, and whoever reads the bucket, cannot read the database, and a copy that was changed or cut off does not decrypt. Without `secrets_key` the copies are of no use, so keep `secrets/` elsewhere too, apart from the bucket. A copy is named like its backup with `.enc` after it; it is AES-256-GCM in chunks of 64 KiB (the STREAM construction), with a key of its own for each copy, bound to the backup's name.

To restore a copy, download it with any S3 tool, Azure's Storage Explorer or `az storage blob download`, or from the WebDAV folder, then decrypt it into `backups/` and restore it as above:

```sh
docker compose exec -T server nightmill backup decrypt nightmill-<time>.dump.enc \
  < nightmill-<time>.dump.enc > backups/nightmill-<time>.dump
```

On a new host, set it up first with the old `secrets/`. If decrypting fails, delete what it wrote: only a finished file is the whole backup.

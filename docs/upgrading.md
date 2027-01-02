# Upgrading

How to update is in [Deployment](deployment.md#operating-it) (Docker Compose) and [Kubernetes](kubernetes.md). This page says, per release, what changes for an instance that already runs: what you have to do, what behaves differently, and what you can now turn on.

Before any update, back up: `docker compose run --rm backup now` (see [Backups](deployment.md#backups)). Updates skip no release: going from 0.1 to 0.3 means reading both sections below.

## From 0.11 to 0.12 (not released yet)

**What you have to do:** nothing beyond the update. The database gets two small tables at the first start, by itself. With Docker Compose, `setup.sh` now also builds or fetches the images of nightmill's two checks, a few hundred megabytes; on Kubernetes, set `images.checkSecrets` and `images.checkLicences` to the release's images if projects are to use them (see [Kubernetes](kubernetes.md#setting-it-up)).

**A ticket keeps the order of its stages:** a ticket now goes through its stages in the order they had when it started. Stages added, removed or moved in `factory.yaml` count from the next ticket on, not for tickets under way; what each stage does, and the company's policies, still count as they are now. A ticket whose next stage was taken out waits for a person. Tickets that started before the update go on as before. See [Orchestrator](orchestrator.md#persistence-and-the-job-queue).

**What you can now turn on:** a **merge stage** (`kind: merge`) puts the merge where you want it in a project's stages, so that stages follow it, and stages that change files after it open a follow-up pull request, merged at a later merge stage; **notify stages** (`kind: notify`) tell notification channels that a ticket got somewhere, such as into main; **risk** and **approval stages** (`kind: risk`, `kind: approval`) rate and approve where you want, instead of at each stage's gate; a **review stage** (`kind: review`) has an agent review the work so far; `when` runs a stage only where its condition holds, by changed files, labels and risk; `onFail` says where failed work goes and how often; and `limits.timeout` cuts a stage's runs short. A **library of stages** under Policies → Guardrails, or `policies.stages`, holds stages that projects take with `uses: org://<name>`. **`edges`** lead a ticket past stages its change does not need, or to stages only some changes need, and run checks side by side (`build -> [tests, security]`). **Flows** under Policies → Guardrails, or `policies.flows`, are whole pipelines with drafts and published versions; a project takes one with `flows: { default: org://<name> }`, follows or pins its versions, and gives some tickets another flow by their labels. nightmill comes with flows of its own (`nightmill://quick`, `story`, `architecture`, `reviewed`, `secure`, `docs-only`), and a project added in the web interface now links one of them instead of copying its stages and prompts; projects added before keep their `factory.yaml` as it is. A **flow policy** (`policies.flowPolicy`) lets projects choose only among offered flows, or enforces one; without it, everything stays open. The minimum gates can now also require **stages of the library** (`policies.minimum.library`). **Check stages** (`kind: check`) run an image that looks at the change, such as a scanner, and send its findings back; administrators define them in the library and flows. nightmill brings two, a **secret scan** and a **licence check** (`uses: secret-scan`, `uses: licence-check`), which any project may use and the minimum gates can require, and a flow `nightmill://regulated` with them; see [Checks](factory-yaml.md#checks). **External stages** (`kind: external`) ask another system, such as a change management tool, and its signed answer decides; administrators define them, with a secret `stages_<name>`. They can also open a Jira issue or a ServiceNow change request and wait for its approval, or start a pipeline whose environment's reviewers approve, such as GitHub Environments; see [External stages](factory-yaml.md#external-stages); **Send a test call** in the library tries one before it is saved, without changing anything in the other system. The library's stages now have **versions**: each change keeps the one before, and projects pin one with `uses: org://<name>@<version>`. **Stage packs** (`policies.packs`) bring library stages and flows from a git repository at a tag, as `org://<pack>/<name>`; see [Stage packs](factory-yaml.md#stage-packs). An approval stage can need **several people** (`approvals: 2`, four eyes): nobody who changed the ticket by hand counts, and `nightmill://regulated` now asks two; projects pinned to its version 1 keep one. A project group can have **maintainers**, who change its flows, library stages and flow policy without being administrators, never looser than what all projects get; they add `check` stages only with images from the registries administrators allow for checks (`policies.checkRegistries`). The update adds a column to `tickets` and one to `runs` (quick). See [Merging at a stage](factory-yaml.md#merging-at-a-stage), [Reviewing at a stage](factory-yaml.md#reviewing-at-a-stage), [Rating and approving at stages](factory-yaml.md#rating-and-approving-at-stages) and [Telling channels](factory-yaml.md#telling-channels). Without them, everything works as before.

## From 0.10 to 0.11

**What you have to do:**

- **Before you update**, give each project its members, or `viewer: [everyone]` (see "Only members see a project" below): projects are no longer seen by everyone.
- **With Docker Compose**, nothing beyond the update: the installer and `setup.sh` make the runner's new sealing key (`secrets/runner/sealing_key`) and build or fetch the agent base image by themselves.
- **On Kubernetes**, build the Claude Code image anew on the release's agent base image (`--build-arg BASE_IMAGE="$NIGHTMILL_AGENT_BASE_IMAGE"`, see [Kubernetes](kubernetes.md#setting-it-up)) and push it, then `helm upgrade`: it adds the runner's sealing key to the `-internal` Secret and lets the runner create Secrets in the runs namespace. Runs with an image of the old kind fail.

The database gets its new tables at the first start, by itself.

**Assistants:** nightmill is an MCP server now. Claude Code, Codex, ChatGPT and other assistants can show what waits for people, tickets and logs, and decide gates and answer agents for them, as they are, once each person allows it in the browser (OAuth). A reverse proxy in front has to pass on `/oauth/` and `/.well-known/` too, as it usually passes on everything. See [Assistants](assistants.md).

**Follow-ups:** with a task `on: { followUps: true }`, agents propose the work they noticed but left alone, and people start it as tickets of that task, or dismiss it. Agents of such projects are told so in their prompt, and their proposals are taken out of the pull request's summary. Projects made from a preset now have the task; add it to others, see [Follow-ups](tasks.md#follow-ups).

**A new look, and pages where people look for them:** the web interface has nightmill's colours (dark or light as your system is, or as chosen in the menu under your name) and a sidebar instead of the bar on top. **Home** (`/`) is new: what waits for your decision, what is going on and what it costs. The board is now **Tickets**, at `/board`; old links to `/?project=…` and to `/inbox` still lead there and to Home. The Admin tabs are gone: their pages are in the sidebar under **Organization**, with **Library** now called **Policies** and split into tabs (Guidance, Tools and models, Spending, Guardrails, Compliance), **Prices** a tab of **Models**, and **Secrets** and **Setup** (now **Setup checklist**) tabs of **Settings**; Delivery, Quality and Costs are tabs of **Reports**. **Search or go to…** (`/` or Ctrl+K / ⌘K) finds pages, tickets and projects for everyone, and settings for administrators. See [Finding your way](web.md#finding-your-way).

**What you can now turn on:** Jira, Linear and GitLab issues as a project's tickets in the web interface, when you add a project or change one, with the tracker's token in the same form. Projects on GitLab or Bitbucket can be added on the Setup page without a GitHub App. **Settings → Secrets** lists the secrets the configuration uses and whether each is there, and sets them. Notification channels are added and changed under Settings, and so are, under **Runs and rounds**, the limits of each run (CPUs, memory, processes, time), how often nightmill tries before a person steps in, and the update check, and the network profiles, approver groups and the company's risk settings. Policies sets when nightmill tightens a project's autonomy, for all projects and each group. Under Policies, a single project gets its own limit of runs at once and priority, and **Change** on the Projects page sets where its pipeline file is. A project whose tickets nightmill cannot read, such as a tracker it does not reach, says so on the board and the Projects page, with the reason for administrators.

**Agents as the company defines them:** under Agents, an agent also gets **Instructions**, which it reads before each stage's prompt, and the MCP servers and skills of the company's library it always has (`agents.<name>.instructions`, `mcp`, `skills`). With **Stages choose only their agent** under Policies → Minimum gates (`library.minimum.fixedAgents`), for all projects or a group, a `factory.yaml` that sets a stage's `model` or has a `models` section is no longer taken: turn it on once the agents have their models and the company a `default`, and `nightmill check` names the projects to change first. A risk rating (`risk.assess`) whose agent has a model now rates with it, not with the stage's model.

**Agents with a model and a limit:** under Agents, an agent gets a **Model** for its stages whose `factory.yaml` names none (before the project's `default`), and **At most at once** for its runs in all projects (`agents.<name>.model`, `agents.<name>.maxRuns`). Without them, everything works as before.

**Only members see a project:** a project is now seen by the administrators and by those its roles name (Projects → Change → Members, or `projects[].roles`), not by everyone. That goes for its tickets, costs, tasks and figures too, on Home and in the reports. **Before you update**, give each project its members, or `viewer: [everyone]` to keep it open to all, or people who are not administrators will see none. `GET /api/v1/metrics` now takes an administrator or an API token of the organization.

**A ticket is done once its pull request is merged:** after its last stage, a ticket whose pull request nightmill does not merge itself waits as **Ready to merge** (phase `merge`, status `waiting`) instead of being done at once. It shows among what waits for people, is done when someone merges the pull request, and is cancelled if the pull request is closed; a review that requests changes still sends it back. So the tracker hears "done" only once the work is merged. Tickets that were done before the update stay done, and tickets that published their pull request before it end as before.

**Messages on people's phones:** under Your account, everyone can turn on push messages for their phone or browser, and gets one when a ticket waits for them. nightmill can be added to a phone's home screen for that. It needs `http.publicUrl` with `https://` and the secrets key, and the server must reach the browsers' push services; see [Push messages](deployment.md#push-messages). The database gets two small tables by itself.

**Needs you, grouped, and later:** Needs you groups what waits by what it waits for, and **Later…** puts a ticket aside for you until a time, or until it waits for something else.

**Following the pull request, if you want it:** `pullRequest.failedChecks` and `pullRequest.comments` in `factory.yaml`, or Projects → Propose changes… → On the pull request, let failed checks and comments that start with `/nightmill` send the work back to the agent while its pull request waits. Both are off unless a project turns them on. With GitHub, nightmill now also reads the comments of its pull requests' conversation, one more request each time it looks at a waiting pull request; the GitHub App's permissions stay as they are.

**Every agent by one contract, and agents of your own:** nightmill now writes a run's task into its container as a file and reads its events from the output, the [agent contract](custom-agents.md). The agent images are built on a new **agent base image**, whose `nightmill-harness` starts Claude Code, Codex, Gemini CLI and OpenCode with the task as before. `setup.sh` builds or fetches it by itself. **On Kubernetes**, build the Claude Code image anew on the release's base image (`--build-arg BASE_IMAGE=…`, see [Kubernetes](kubernetes.md)): the server refuses nothing, but an image of the old kind cannot read the task and its runs fail. Under Agents, **Your own image** (`plugin: custom`) runs any image that keeps to the contract, named with its digest; with Docker, the runner pulls such an image the first time a run needs it. Logs of runs from before the update read as before.

**Private image registries:** under Agents → **Registries**, a login to a private registry lets agents of your own image come from there, on Docker and on Kubernetes. The password is encrypted in the browser for the runner, which gets a key of its own: `setup.sh` makes `secrets/runner/sealing_key`, and the Helm chart adds one to its `-internal` Secret. **On Kubernetes**, the runner's Role now also allows `create` on `secrets` in the runs namespace, for one Secret per run with such a login, which the run's pod owns; it never reads, lists or changes Secrets. `helm upgrade` applies it.

**Package registries from the web interface:** the same tab lists the egress proxy's package registries, and administrators can add them there, with the credential encrypted in the browser for the proxy; they no longer have to be in `egress.json`. Those of `egress.json` stay as they are, and are only shown. The proxy checks addresses added so as it does for a model of your own. To keep package registries in `egress.json` only, set `webRegistries: false` in it.

**Ways of working:** Projects → Propose changes… starts with three ways of working, the same a new project chooses from ("Every change waits for me", "Small changes merge by themselves", "Low and medium risk merge by themselves"), which set the gates, `risk.autoApprove` and `risk.autoMerge` at once. Each project's card says which it follows. Nothing changes in a project until such a pull request is merged.

**Projects show how they work as steps:** a sentence, then a card per stage and one for the merge, in plain words, instead of a line of settings per stage.

**The ticket page shows every step:** done, in progress, to come, skipped, failed or not reached, with a last step for the merge, and the evidence package and failure reports under **Records** at its end.

**Jira and Linear issues now follow the ticket:** once nightmill starts on a ticket, it moves the Jira issue into work (the only transition to an in-progress status, or `progressTransition`) and the Linear issue to the team's first started state (or `progressState`); when it is done, the Jira issue to done (the only transition to a done status, or `doneTransition`). nightmill's comment on the issue links to the ticket in nightmill, also on GitHub and GitLab. The Jira account needs permission to transition issues, the Linear key to write issues. To keep the old behaviour, set `progressTransition: false` and `doneTransition: false` (Jira) or `progressState: false` (Linear), or tick **Leave the status … as it is** under Projects → Change.

**`library` is now `policies`:** in `nightmill.yaml`, in the API (`/api/v1/policies…`) and in the web interface's address (`/policies`), as the page has been called. nightmill still reads `library` in `nightmill.yaml` and in the settings it stored, and warns at the start until you rename it in the file; the first change under Policies stores it under the new name. Scripts that call `/api/v1/library…` need the new path. While old and new servers run side by side, as in a rolling update on Kubernetes, change no settings until the update is done: an old server does not know the new name.

**Model access moved beside the models:** the model providers and their keys are now under Models → Model access (`/model-access`); the setup checklist says whether one is ready and leads there.

**The command line needs no Node.js any more:** `nightmill` on your own computer comes as one file for Linux (x64, arm64), macOS (Apple silicon, Intel) and Windows (x64). Homebrew, the apt repository and `install-cli.sh` switch to it at the next update by themselves; the `.deb` and `.rpm` are now per architecture (`_amd64`, `_arm64`, `.x86_64`, `.aarch64`) instead of `_all` and `.noarch`, and no longer depend on `nodejs`. Where there is no binary, such as on Alpine or FreeBSD, the archive for Node.js is still there, and `install-cli.sh` takes it. See [Installing it](cli.md#installing-it).

**The command line and the API, toward 1.0:** `nightmill request-changes <ticket> <what to change>` on the server says it as the web interface and the client do; `reject` still works. The client gains `nightmill answer`, and shows what an agent asks in `nightmill show`. `GET /api/v1/tickets` pages: when `more`, its `next` as `after` gives the next page. [API: Stability](api.md#stability) says what `/api/v1` keeps from 1.0 on; scripts should already ignore fields they don't know.

**What behaves differently:** an agent whose image the deployment does not have yet, such as one added under Agents with Codex before `./setup.sh` ran again, no longer keeps nightmill from starting: its runs are refused with the reason ("its image is missing: run ./setup.sh again"), and the other agents work. `notifications` is now one of the [settings stored in nightmill](deployment.md#settings-stored-in-nightmill). Channels in `nightmill.yaml` are stored once at the first start, as other settings were; from then on, change them in nightmill (or keep them in the file with `settings.fromFile`).

## From 0.9 to 0.10

**What you have to do:** nothing beyond the update. The database changes at the first start, by itself.

**What behaves differently:**

- Kubernetes with several servers: a server that starts no longer deletes the run pods of the other servers, which ended their runs during rolling updates. Run pods carry the label `io.nightmill.runner` with their server's pod name. A pod whose server is gone is removed once its run is over, within about 3 minutes, where it was removed at the next start before.
- Kubernetes: runs survive their server. When a server pod fails or is replaced, the server that takes over its jobs follows its running runs to their end, instead of starting them again. This needs run pods made by 0.10: those of 0.9 are started again, as before.

**What you can now turn on:**

- [Private package registries](egress.md#private-package-registries) through the egress proxy: `registries` in `egress.json` with the secret `registry_<name>_token`, and in `nightmill.yaml` the projects that may read them. Runners and proxies of 0.10 belong together: a runner of 0.10 with an older proxy fails runs that read registries.
- Deployments and releases by your own CI/CD: [`pipeline`](factory-yaml.md#deploying-with-your-cicd) in a deploy environment or a [task](tasks.md#pipelines-of-your-cicd) starts a GitHub Actions workflow, a GitLab pipeline or a Bitbucket custom pipeline, and follows it. On GitHub, the app needs **Actions: Read and write** for it; nightmill asks for it only when a `pipeline` runs. The database gets a column at the first start.
- Vertex AI providers start on `global`, where most models are, unless a region is chosen. Changing the region of one set up in the web interface keeps its key: keys are now bound to the project, and the egress proxy seals those stored before again at its first start, by itself. A run that Vertex AI turns away because a model is not offered in the region, or not enabled, says what to do.
- Gemini's list prices: costs of `vertex/google/gemini-…` runs are counted at Google's prices rather than nightmill's high default for unknown models; such runs that ran before still show the default.
- Every model of [Vertex AI](egress.md#google-cloud-vertex-ai), not only Claude: Gemini and the other models it hosts, such as `vertex/google/gemini-2.5-pro`, run with OpenCode.
- [Gemini CLI](agent-gemini-cli.md) as an agent harness, for Google's Gemini models on Vertex AI: add an agent with it under Admin → Agents, then run `./setup.sh` and `docker compose up -d` again, which fetch its image; on Kubernetes, set `images.agentGeminiCli`. The egress proxy now also takes Gemini's own API on Vertex AI (`generateContent`), and replaces a key in `x-goog-api-key` with the access token, as it does with the other credential headers.
- Several servers in Kubernetes without a `ReadWriteMany` volume: [`config.sharedStorage`](kubernetes.md#several-servers) with object storage, and backup copies elsewhere.
- Several egress proxies in Kubernetes: [`egress.replicas`](kubernetes.md#several-servers) above 1, with `ReadWriteMany` storage for them, keep runs going when a proxy pod fails. With one proxy, as before, the runner now registers running runs again after the proxy restarts, also those it follows for a server that failed (the run pods note what they may reach for it, from this release on). The chart adds the headless Service `<release>-egress-replicas`.
- The key of the stored secrets can come from a [key service](deployment.md#keys-from-a-key-service) (AWS KMS, Azure Key Vault, Google Cloud KMS, Vault transit), and plugin secrets from [Vault](deployment.md#secrets-from-vault). Nothing changes unless you set `secretsKey` or `vault`.

## From 0.8 to 0.9

**What you have to do:** nothing beyond the update. The database changes at the first start, by itself.

**What behaves differently:**

- **nightmill looks for reverts** of merged changes on the default branches of the projects' repositories, every quarter of an hour, and fetches them for that. The changes it finds reverted count as [change failures](quality.md#change-failures): on the ticket, in Delivery and in `nightmill_change_failures_total`. On the first look it reads the last 300 commits of each branch.
- **Projects that approve or merge by themselves can lose that** when more than 20% of their last 20 merged tickets failed after the merge, or more than half were sent back: nightmill then approves one level of risk less by itself and stops merging by itself, until an administrator restores it. See [Earned autonomy](quality.md#earned-autonomy). Merged tickets from before the update count too, with the reverts nightmill finds on its first look, so a project can be tightened within a quarter of an hour of the update: check Admin → Projects afterwards. To keep a project as it is, give it `autonomy: { failureRate: null, reworkRate: null }`.
- **Notification channels without `events` also hear of it** (`autonomy`). To keep a channel to what it had, list its `events`.
- **The Mac app signs in in its own window:** you log in once there, and the web interface in the app is logged in too. With "Open the web interface in the browser" set, it signs in in the browser as before.

**What you can now turn on:**

- [Change failures](quality.md#change-failures) reported by people or an incident tool, with `POST /api/v1/tickets/:id/failure`.
- The [readiness check](deployment.md#readiness-of-a-repository) of a project's repository, and tickets for what is missing: new projects come with a task `on: { readiness: true }`; give older ones such a task.
- Several servers on one database: [Several servers](kubernetes.md#several-servers) (`server.replicas` with `ReadWriteMany` storage and a PostgreSQL of your own). A second server no longer refuses to start; it refuses only when it does not share the git directory with the live ones.
- After a crash, jobs the stopped server had taken run again once 90 seconds have passed since their worker's last sign of life, on whichever server, rather than right at the next start. Stopping on purpose hands them on at once.
- When GitHub, GitLab, Bitbucket, Jira or Linear say nightmill asks too often, nightmill waits as long as they ask, on all servers, and then looks at their projects less often for an hour. Plugins of your own can do the same with `RateLimitedError` ([Plugins](plugins.md#when-a-host-asks-to-wait)).
- Stricter [thresholds for autonomy](quality.md#earned-autonomy) for a group such as payments: `library.groups.<name>.autonomy`.

## From 0.7 to 0.8

**What you have to do:** nothing beyond the update. The database changes at the first start, by itself.

**What behaves differently:**

- **A ticket that has cost $50 since a person last looked at it waits for a person.** Try again lets it go on. Set `library.costs.ticketUsd` to another amount, or to `null` for no limit; see [Costs of a ticket](deployment.md#costs-of-a-ticket). Channels for `budget` are also told about tickets and days that cost 3 times their usual (`library.costs.unusual`).
- **Notification channels without `events` also get budget alerts**, when a budget reaches 80% and 100%. To keep a channel to tickets, give it `events: [gate, question, blocked]`; to keep a budget quiet, give it `alerts: []`. See [Budgets above projects](deployment.md#budgets-above-projects).

**What you can now turn on:**

- [The Mac app](macos-app.md): what waits for you in the menu bar, with notifications, decisions, answers and taking over. It needs nothing on the server; download it from the release. From then on it updates itself when you choose so.
- [Budgets above projects](deployment.md#budgets-above-projects), for project groups and all projects, with alerts, and costs as CSV.
- `history` in `factory.yaml`: [shallow workspaces](factory-yaml.md#large-repositories) for large repositories.
- The audit log [sent to a SIEM](deployment.md#sending-it-to-a-siem) by nightmill itself (HTTPS, Splunk, OpenTelemetry), or fetched with an [audit token](deployment.md#audit-tokens).
- [Delivery](quality.md#delivery): lead time, autonomy, rework, cost per accepted ticket and production alerts, week by week.
- [Runs at once](deployment.md#runs-at-once): limits and priorities per project and project group.
- [Fallback models](deployment.md#models) when a model's provider fails.
- A [preview](deployment.md#minimum-gates) of what a change of the library does to the projects.

## From 0.6 to 0.7

**What you have to do:** nothing beyond the update. The database changes at the first start, by itself.

**What behaves differently:**

- **The audit log is a hash chain.** At the first start, the entries there are get their place in it, in the order they were written; `nightmill audit verify` checks it. See [Tamper-evident audit log](deployment.md#tamper-evident-audit-log).
- **Codex's image comes with the release.** `setup.sh` fetches it where an agent uses Codex, instead of building it. In Kubernetes, set `images.agentCodex` to the one the release names; see [Kubernetes](kubernetes.md).
- **Evidence packages say how the project worked when the change was made.** Tickets whose runs are older than the update show the configuration as it is when the package is made, with `recorded: null`. See [Evidence packages](orchestrator.md#evidence-packages).

**What you can now turn on:**

- The [developer command line](cli.md), for laptops: Homebrew, apt, dnf or an installer. The server's `nightmill` in its container stays as it is.
- More hosts and agents: Bitbucket Cloud, Linear, and Codex as an agent runtime.
- A project's [other repositories](deployment.md#several-repositories), read and changed by its agents.
- For the organization: [required checks and allowed network profiles](deployment.md#minimum-gates), [exceptions](deployment.md#exceptions) with an owner and an end, a [compliance report](deployment.md#compliance), the [emergency stop](deployment.md#emergency-stop), and [notifications](deployment.md#notifications) to Slack, Teams or a webhook.
- Per project: [protected acceptance tests](factory-yaml.md#protected-acceptance-tests), signed [evidence packages](orchestrator.md#evidence-packages), also on the pull request, built-in stages, canary deploys with rollback, and architecture rules.

## From 0.5 to 0.6

**What you have to do:** nothing beyond the update. Afterwards, take out of `nightmill.yaml` what nightmill has stored (see below); the server's log names them.

**What behaves differently:**

- **Settings live in nightmill.** At its first start, the server stores what `nightmill.yaml` sets beyond the database, the directories, `http`, `logs`, `runner` and `run.isolation`, such as `agents`, `networks`, `scm` or `projects`, unless nightmill stored it before; the history names the file as the author. From then on it reads only its own: a later change in the file does not count, and the server logs a warning and Settings shows it. Change them in the web interface or with `nightmill config`. See [Settings stored in nightmill](deployment.md#settings-stored-in-nightmill).
- **For configuration as code,** such as Helm values kept in a repository, set `settings: { fromFile: true }`: then the file wins, key by key, as before. `settings.locked` implies it. See [Configuration as code](deployment.md#configuration-as-code).
- **Without `agents` or `networks`,** nightmill has one agent, `developer` (Claude Code, OpenCode for other models), and the network profile `npm`, as the example configuration had. The example and the chart's values no longer set them.

## From 0.4 to 0.5

**What you have to do:** nothing beyond the update itself. There is no new migration, and every setting of 0.4 keeps its meaning.

**What behaves differently:**

- **Roles are those of a company,** such as product owner, developer, architect and operations, each deciding only its kinds of gates. The built-in `viewer`, `reviewer` and `admin` stay as they were: `reviewer` and `admin` decide every gate, so existing accounts, tokens and login rules work as before. Rules that name a role which does not exist are now refused when the settings are read. See [Roles](login.md#roles).
- **What nightmill keeps of projects and agents can be changed in the web interface,** but only where `nightmill.yaml` does not set them. To change them there, move them once: `docker compose exec server nightmill config move projects` (or `agents`), then remove the section from the file; see [Settings stored in nightmill](deployment.md#settings-stored-in-nightmill).
- **`setup.sh` also asks the running server** whether an agent uses OpenCode, so that it fetches OpenCode's image for agents added in the web interface.

**What you can now turn on**, each described where it links to:

| What                                                                                 | Where                                               |
| ------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Company roles, chosen and changed under People → Roles                               | [Login](login.md#roles)                             |
| Projects with how each works; name, tickets, budget and roles changed under Projects | [Web interface](web.md#projects)                    |
| Changes of `factory.yaml` proposed from the Projects page, as a pull request         | [Web interface](web.md#projects)                    |
| Removing a project; its history stays                                                | [Web interface](web.md#projects)                    |
| The company's coding agents, added, changed and removed under Agents                 | [Web interface](web.md#agents)                      |
| The secrets a new host needs, downloaded encrypted with a passphrase                 | [Deployment](deployment.md#downloading-the-secrets) |
| The API described as OpenAPI, shown in the web interface                             | [API](api.md)                                       |
| Installing with the answers of the website's guide: `install.sh --url … --plan …`    | [Deployment](deployment.md#installing-it)           |

## From 0.3 to 0.4

**What you have to do:**

- **The update itself.** The database is migrated when the server starts (migration `0015`: the guided setup's answers); it only adds a table. Every setting of 0.3 keeps its meaning.
- **To run OpenAI's or your own models,** give each agent in `nightmill.yaml` `otherModels: { plugin: opencode }` (see [`agents`](deployment.md#nightmillyaml)). `./setup.sh` does not change your `nightmill.yaml`; new installations have it. The release brings OpenCode's image.
- **To change prices in the web interface,** take the `prices` section out of `nightmill.yaml`: while it is there, only the file counts. nightmill now knows Anthropic's and OpenAI's list prices, the same as the example configuration had, and more. Keep in the file only what differs from them.

**What behaves differently:**

- **A model without a known price counts at a high default** ($10 in, $50 out per million tokens) instead of $0, so budgets stop runs of unknown models. Admin → Prices warns of them; set their prices there. See [Prices](deployment.md#prices).
- **Costs count for every provider,** also for runs of OpenCode, which reports none itself.
- **Administrators are told of new releases** at Admin and on Setup; `updates.check: false` turns it off. See [Updates](deployment.md#updates).

**What you can now turn on**, each described where it links to:

| What                                                                                      | Where                                     |
| ----------------------------------------------------------------------------------------- | ----------------------------------------- |
| Updates by themselves every night, or with `deploy/update.sh`                             | [Deployment](deployment.md#updates)       |
| A guided setup for the first administrator, from one developer to a company               | [Web interface](web.md#getting-started)   |
| Model providers set up in the web interface, also models of your own such as Ollama       | [Egress proxy](egress.md#model-providers) |
| Each model run by an agent that can: OpenCode for what Claude Code cannot                 | [OpenCode](agent-opencode.md)             |
| The company's models, and the models all projects, a project group or one project may use | [Deployment](deployment.md#models)        |
| Prices of your own, for patterns and the default                                          | [Deployment](deployment.md#prices)        |
| Kubernetes on GKE, EKS and AKS                                                            | [Kubernetes](kubernetes.md)               |

## From 0.2 to 0.3

**What you have to do:** nothing beyond the update itself. The database is migrated when the server starts (migrations `0011` to `0014`: API tokens, groups kept on sessions, SCIM, ticket labels); they only add tables and columns. Every setting of 0.2 keeps its meaning.

**What behaves differently:**

- **Work a person approved is merged by a person.** If a person approved a stage's work and only automatic gates follow, nightmill no longer merges it by itself: the last step stays with a person, as for work rated risky. A new commit on the branch ends this, as it ends the approval.
- **A last stage that publishes nothing, such as tests, no longer stops the merge** (fixed in 0.3; in 0.2 such tickets waited for good).
- **SCIM tokens need 32 characters or more**, and SCIM never changes the address or name of an account that logs in with a password. SCIM is new in 0.3, so this only matters if you tried it from `main`.
- **Webhooks** from GitHub and GitLab make nightmill look at a project at once; while they arrive, it looks at the whole project only every 10 minutes instead of every minute. Without webhooks nothing changes.

**What you can now turn on**, each described where it links to:

| What                                                                                                                      | Where                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| The organization's policies: principles, skills, MCP servers, project groups, minimum gates                               | [Deployment](deployment.md#company-policies)                                                  |
| Copies of backups in S3-compatible storage, encrypted before they leave; backups on Kubernetes                            | [Deployment](deployment.md#copies-elsewhere)                                                  |
| Acceptance criteria carried through the ticket, test stages, a verification stage, and which tests check each criterion   | [factory.yaml](factory-yaml.md)                                                               |
| The LikeC4 architecture model: its change on the review page, a stage that proposes it, a check that code and model agree | [factory.yaml](factory-yaml.md)                                                               |
| Models of other providers: OpenAI-compatible APIs, OpenCode, Claude on Amazon Bedrock and Vertex AI                       | [Egress proxy](egress.md), [OpenCode](agent-opencode.md), [Claude Code](agent-claude-code.md) |
| Jira and GitLab; webhooks instead of polling                                                                              | [Jira](tracker-jira.md), [GitLab](scm-gitlab.md), [GitHub](scm-github.md)                     |
| API tokens for scripts and CI                                                                                             | [API](api.md#api-tokens)                                                                      |
| Roles per project, several groups per role                                                                                | [Accounts and login](login.md)                                                                |
| Accounts kept by your identity provider through SCIM                                                                      | [Accounts and login](login.md#provisioning-with-scim)                                         |
| Prometheus metrics, OpenTelemetry traces, a Grafana dashboard                                                             | [Metrics and traces](observability.md)                                                        |
| Stricter gates for tickets with a label (`risk.labels`)                                                                   | [factory.yaml](factory-yaml.md#stricter-tickets)                                              |
| Deploy stages that run each environment's script and check, with approvers per environment                                | [factory.yaml](factory-yaml.md#deploy)                                                        |
| Errors from production as tickets, from Sentry or any alerting                                                            | [Tasks](tasks.md#alerts-from-production)                                                      |

New secrets, each only for what it turns on: `github_webhook_secret`, `gitlab_webhook_secret`, `scim_token`, `sentry_client_secret`, and those of the trackers, model providers and backup storage named on their pages.

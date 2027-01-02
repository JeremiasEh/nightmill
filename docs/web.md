# Web interface

Shows what nightmill is working on and what waits for you. `server` serves it at `http://localhost:7080`, next to the [API](api.md) it is built on.

## Opening it

1. Open the link with the setup code from the server's log, and create the first administrator; see [Accounts and login](login.md#the-first-administrator):

   ```sh
   docker compose logs server | grep setup
   ```

2. Later, open `http://localhost:7080` on the host. From another computer, use an SSH tunnel (`ssh -L 7080:localhost:7080 <host>`) or a reverse proxy; see [Reaching it](api.md#reaching-it).

## Getting started

After the first administrator is created, nightmill opens a guided setup, one step at a time: who will use nightmill (just you, a team or a company), where your code lives, the model providers and their keys (the Anthropic API, a Claude subscription, OpenAI, Amazon Bedrock, Google Vertex AI or a model of your own, such as Ollama; see [model providers](egress.md#model-providers)), how much nightmill may merge alone and how a ticket becomes code, your team and sign-in through your company (only if your answers need them), backups, and the first project, which starts with the choices made before. Each step says what it is for, and has a longer explanation for whoever wants it. Where there is a choice of products, such as code hosts, model providers or identity providers, the step shows them first, and only those you choose ask for anything.

**Planned on the website:** [Install nightmill](https://nightmill.io/#install) on nightmill's landing page asks the same questions one at a time, before installing, and gives the install command with the answers in it (`--plan`, and `--url` for the address; see [Installing it](deployment.md#installing-it)), what to have ready, and a button to your nightmill. The installer's setup link and that button carry the answers after `#plan=`, in the address's fragment, so no server sees them. The browser keeps them until the guide opens, also across creating the first administrator; the guide starts with them filled in, and still shows every step. Only known answers are taken, and none of them is a secret.

Every step can be skipped and done later; the guide keeps the answers, also for another administrator, and opens on Home until there is a project or someone finishes it. **Continue later** leaves it closed in that browser tab. **Finish the setup** in the sidebar, or Settings → Setup checklist, opens it again at any time.

## Finding your way

The sidebar on the left has everything, in two parts. On a small screen, the menu button at the top opens it.

| Part             | Pages                                                                                                                                                                                                                                   | For            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Your work        | [Home](#home), [Tickets](#tickets), [Scheduled](#scheduled-tasks), [Reports](#delivery) (Delivery, Quality, Costs)                                                                                                                      | Everyone       |
| **Organization** | [Projects](#projects), [People](#people), [Agents](#agents), [Models](#models) (and [Prices](#prices)), [Policies](#policies), [Audit log](#audit-log), [Settings](#settings) (General, [Secrets](#secrets), [Setup checklist](#setup)) | Administrators |

A page with more than one part shows them as tabs at the top, such as Delivery, Quality and Costs under Reports. Each page says in a line what it is for; **Learn more** opens its part of this documentation.

Your name at the bottom of the sidebar opens [your account](#account), the appearance (the system's, light or dark; kept in this browser), the documentation, the [API reference](#api), on a Mac **Download the Mac app** (with how to install it; not in the [app](macos-app.md) itself) and **Sign out**. At its foot, which nightmill this is: the server's version, in the [Mac app](macos-app.md) the app's too, and, when the page in the browser was loaded from an older (or newer) release than the server runs, the page's version with **Reload**. While the guided setup is not finished, administrators see **Finish the setup** above the pages.

## Search

**Search or go to…** at the top of the sidebar (or `/`, or Ctrl+K / ⌘K, from any page) finds pages, open tickets and projects by name, and, for administrators, where something is set, by its name or the words you would look for, such as "subscription", "sso" or "roll back", and agents by name. Arrows choose, Enter goes there, Escape closes it: a setting's page opens at its section, which is marked for a moment.

## Home

What needs you, and what is going on. On top, how many tickets wait for you, and how many agents are at work, how many tickets finished this week and what this month cost so far (the cost links to [Costs](#costs)): in all projects for administrators, in your projects for everyone else, as each figure says. You see the projects you are a [member](login.md#roles-in-a-project) of. Beside the list of decisions, the tickets in progress and those finished last, with a link to all tickets. A project whose tickets nightmill cannot read says so here, as on [Tickets](#tickets). The number next to **Home** in the sidebar is how many tickets wait for a decision.

**Needs you** lists everything that waits for a human, grouped by what it waits for (**To decide**, **To answer**, **Blocked**, **Ready to merge**), longest first in each group, with the pull request, why it waits, how [risky](factory-yaml.md#risk) the change is and what the agent says it did.

| Action          | Does                                                                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approve         | The ticket goes on to the next stage. After the last one it waits as **Ready to merge**: whoever may merges the pull request, and the ticket is done then |
| Request changes | Needs a comment, here or [on the changes](#review). The agent gets it and works on the same pull request again                                            |
| Send answers    | Answers what the agent [asks](factory-yaml.md#questions): a suggestion, your own words, or nothing                                                        |
| Try again       | Repeats what failed, for a ticket that is blocked                                                                                                         |
| Give back       | For a ticket [taken over](cli.md#taking-a-ticket-over) ("Taken over"): the agent goes on from your commits, with your comment                             |
| Cancel ticket   | Stops the ticket for good, also a run that is going on. A pull request stays open                                                                         |

You decide about the run you saw: if the ticket has moved on in the meantime, nightmill refuses. Reviews in the pull request and the [command line](deployment.md#command-line) work as before. It also lists gates that only other [approvers](login.md#roles) or other roles decide, such as code for a product owner: they have no buttons for you.

The same actions are on the ticket's page. You only see those your [roles](login.md#roles) allow at the gate the ticket waits at.

**Later…** puts a ticket aside for you: for an hour, until tomorrow at 9 or until next Monday at 9, by your clock. It goes to **Put aside for later** at the end of the list, and is back when the time is up, or at once when it waits for something else, such as after a rework round. **Show now** brings it back before. Only for you: everyone else still sees it, and it still counts as waiting.

**Approve together:** if two or more changes that are rated low [risk](factory-yaml.md#risk) wait at a gate you may decide, Needs you lists them on top, to approve at once. Uncheck those you want to look at first. Each is decided as you saw it, with the comment "Approved together with other low-risk changes."; one that has moved on in the meantime is refused and named, the others are approved. Medium and high risk are never offered.

## Tickets

All tickets, or those of one project, in four columns. With more than ten projects, you find the project by typing part of its name instead of picking it from a list. The project you choose stays in the address (`/board?project=shop`), to bookmark or share. Above them, a project whose tickets nightmill cannot read says so, since when and, for administrators, why: such as a tracker that does not answer, a token it refuses, or an address the network does not reach. The Projects page says it, too.

| Column            | Shows                                                                     |
| ----------------- | ------------------------------------------------------------------------- |
| Waiting for you   | Work to review, stages a human does, and tickets that are stuck, with why |
| In progress       | An agent works on it, or its result is being published                    |
| Not started       | In the queue: nightmill has not started on it yet                         |
| Recently finished | The last 20 that are done or cancelled                                    |

Each card has the ticket's id in its tracker, such as `SHOP-12` (the [command line](cli.md) takes it too), its project when the board shows several, the stage, its cost and how long it has been like that. Above the columns, what the project, or all of them, has cost since the start leads to [Costs](#costs).

## Ticket page

When the ticket waits for a person, what you are asked for comes first, in one framed panel: ready for your review (with **Review the changes**), ready to merge, the agent asks, a step for a person, or stuck; with why, how [risky](factory-yaml.md#risk) the change is and the buttons your [roles](login.md#roles) allow.

**Steps** shows the whole way as a flow (**Its flow** draws it instead as the flow the ticket takes, with each stage's state, the ways it went in green, and where failed work goes back), one numbered tile per stage and a last one for the merge, with arrows from one to the next (green behind a step that is done, red after one that is stuck): what is done (and who approved it), what happens now, what comes next, and what was skipped, failed or never reached, with each stage's runs, failed runs, rounds sent back and cost. Deploy stages show their environments. The merge tile links to the pull request on the repository's host; **See what changed** opens the changes [in nightmill](#review), where comments go to the agent.

**Follow-ups** lists what its agents noticed but left alone, as out of scope, if the project has a [task for them](tasks.md#follow-ups): click one for why, then **Start** it as a ticket of its own or **Dismiss** it (administrators of the project). Those still open in all your projects are on Home, under **Proposed follow-ups**.

Below, every run with its time, tokens and cost, the log of the selected run (what the agent said and did) and the ticket's history. While a run goes on, the log follows it. Scroll up to stop following, and back to the end to go on. Under **Records**, at the end: the ticket's signed [evidence package](orchestrator.md#evidence-packages) for audits, and, once merged, **Report a failure after the merge…** for reviewers: an incident, a rollback or a fix that had to follow counts as a [change failure](quality.md#change-failures) in Delivery and in the project's autonomy. A reported or found failure shows on top, with **Not a failure** for administrators.

Costs are what the agent reports. With a subscription they are an estimate, not a bill.

## Review

**Review the changes**, on Home and on the ticket's page, shows what an agent changed, in the order that matters:

1. **In short**, to read in half a minute: what the agent says it did, in one sentence; how many files and lines changed, and how many are not worth a look; the risk and its main reason; how the stages so far ended; how many acceptance criteria are met and how many no test checks; and links to the [previews](factory-yaml.md#deploy) it was deployed to.
2. Why the change is risky, what the agent says it did, and what the [agent review](factory-yaml.md#agent-review) found. If that review went through the ticket's requirements, you see for each whether it is done and how the review knows. An agent says so, and it can be wrong.
3. **Architecture**, if the change touches the [LikeC4 model](factory-yaml.md#architecture): what it adds, changes and removes, and each view that shows it, drawn before and after, as arranged by hand where the repository keeps such a layout. Relations that the project's [architecture rules](factory-yaml.md#architecture-rules) forbid are listed first. Before, what goes away is marked red; after, what is new green and what changed amber.
4. The changed files, riskiest first.
5. **Most likely not worth a look:** closed, with the reason. These are lock files, test snapshots, files that were generated before already, files that only moved, and files where only spaces around lines changed. High-risk files, binary files and files with something unusual, such as a new symbolic link or invisible characters, are never put here.

6. **Recordings**, if a test suite [records](factory-yaml.md#recordings): the videos and screenshots of the latest run of each test stage, to see the change work without starting it. Those of a run that failed are marked so.
7. **Goes together with**, if the ticket [changes other repositories too](deployment.md#changing-several-repositories): each one's pull request and changed files, as above. Comment on them on their pull requests. The size at the top counts their files too.

If the agent has worked on the ticket more than once, choose to see only what is new since an earlier run, also in the pull requests of the project's other repositories.

To comment, click a line's number, or **Comment on file**. Comments stay in your browser until you request changes, and then go to the agent together. If you approve, nobody gets them.

With more than one file, **Files** lists them with how much changed, each leading to its diff. The buttons to decide stay at the bottom of the window while you read, with how many of your comments go to the agent. If newer work comes in while you read, nightmill says so and lets you decide only once you have loaded it. Very large changes are cut, with a note; the pull request has everything.

## Scheduled tasks

The [tasks](tasks.md) of all projects: what starts them and when, what became of the last ticket, and a button to start one now.

## Delivery

How all projects, a project group or a project delivered, week by week over the last 4 to 52 weeks: accepted tickets, lead time, the share done without a person, with interventions, with rework and that failed after the merge, cost per accepted ticket and production alerts. See [Delivery](quality.md#delivery).

## Quality

How the work of each stage was received, by model and prompt. Admins can repeat earlier runs with others and compare; see [Quality](quality.md).

## Costs

What finished runs cost today, this month or in total, by project, stage and model, and how much of each project's [budget](deployment.md#budgets) is used, and of the [budgets above projects](deployment.md#budgets-above-projects). **Download as CSV** saves the period's costs by day, project, stage and model.

## Account

Click your name at the bottom of the sidebar, then **Your account**, to see your roles, what they decide, and to change your password. It needs at least 15 characters; a sentence or a password manager works well. Everywhere else you are signed in, the session ends. **Command line** lists the computers whose command line you signed in, when each was last used, and signs them out; see [Command line](cli.md).

**On your phone:** nightmill tells you in your phone's or computer's browser when a ticket waits for you: at a gate you may decide or ready to merge, with a question you may answer, or blocked, if you are an administrator. Tapping the message opens the ticket, where you decide. **Turn on on this device** asks the browser for permission; it lists your devices, sends a test message, and removes a device. On an iPhone or iPad, add nightmill to the home screen first (Share → **Add to Home Screen**) and turn it on from there; on Android, Chrome and Firefox can do it in the browser, and offer to install nightmill as an app too. The Mac app tells you in its own way. The message names the ticket and its project; what you decide stays in nightmill. See [Push messages](deployment.md#push-messages) for what the instance needs.

`/cli-login` is where a command line's sign-in is confirmed: compare the code with the one your terminal shows, then **Allow** or **Refuse**.

**Command line and assistants** on Your account lists the command lines and [assistants](assistants.md) signed in as you, such as `claude-code (assistant)`, with **Sign out** for each, and the address of nightmill's MCP server to add to Claude Code, Codex or ChatGPT. `/connect` is where an assistant asks to act as you: it shows the name the app gives itself and where it goes back to; **Allow** sends you back to it, signed in, and **Refuse** without.

## API

`/api-reference`, in the menu under your name and linked from **Your account** and **People**: every route of the [API](api.md) this instance has, by topic, with what it takes, the role it needs and whether an API token reaches it. A search finds routes by path, method or words; **Download openapi.json** gets the [OpenAPI](api.md#reference) description for other tools.

## Projects

For administrators: every project with its repository (with six or more, a search field finds them by name, repository, tracker or member), where its tickets come from, how many are open and what it has cost, its budget, and its **Members**: who has which [role in it](login.md#roles-in-a-project). Only members and administrators see a project. Below, **How it works**, as nightmill read its `factory.yaml` last; **Show the flow as a picture** draws the flow its tickets take as it runs, with its side-by-side stages, conditions and where failed work goes back, and each flow a rule chooses by label. **Change its flow…**, for a project with stages of its own, opens them on the flow editor's canvas, checked as the project would take them, and proposes them as a whole as a pull request of its `factory.yaml`. First its [way of working](factory-yaml.md#ways-of-working), such as "Small changes merge by themselves", or "Its own way of working" where its settings follow none. Then a sentence: how many stages a ticket goes through, at how many a person approves, and up to which risk nightmill approves by itself. Then the stages as a flow, one numbered card per stage with arrows from one to the next, and a last one for the merge. Each card says who does the stage (an agent with its model, the tests, a person, or a deployment per environment), what happens after it (it goes on by itself, waits until a person approves, or a person does it) and who may approve ([roles](login.md#roles) by the gate's kind, or the named approvers). Below the cards: what else sends the work back while its pull request waits ([failed checks, `/nightmill` comments](factory-yaml.md#following-the-pull-request)), the tasks the project starts by itself, and what the organization's minimum gates change. A project whose repository or `factory.yaml` nightmill cannot read says why.

**Change** sets its name, where its pipeline file is in the repository (empty: `factory.yaml`), where its tickets come from (files in the repository, the issues of its GitHub or GitLab repository, or [Jira](tracker-jira.md) or [Linear](tracker-linear.md) with their settings and token), its budget per day and month, the roles in it, and the [other repositories its agents read](deployment.md#several-repositories), each with a short name, suggested from those nightmill reaches, and whether they [may change them](deployment.md#changing-several-repositories) or are [hidden from agents](factory-yaml.md#protected-acceptance-tests). It is stored as a new version of the [settings](deployment.md#settings-stored-in-nightmill), and nightmill restarts to apply it. A tracker from another plugin, with settings the page does not know, is changed under Settings. Where `nightmill.yaml` lists the projects, the page says how to move them into nightmill first.

**Autonomy** says whether nightmill approves and merges by itself there, as its `factory.yaml` allows, or whether nightmill tightened that because too many of its changes failed or came back, and why; with the figures that count, and the thresholds. **Restore autonomy** gives it back, once nightmill suggests it or earlier; see [Earned autonomy](quality.md#earned-autonomy).

**Check readiness** says how ready its repository is for agents, with a score and what is missing, such as tests or CI, and **Make tickets of what is missing** has its readiness task work on them; see [Readiness of a repository](deployment.md#readiness-of-a-repository).

**Remove** takes a project out of nightmill: it works on it no more, and the project is left out of its [project groups](deployment.md#settings-stored-in-nightmill). What it did stays: its tickets, runs, costs and audit log, and on the Board it is marked as removed. Added again with the same name, it continues with them; its repository is left as it is. While nightmill works on one of its tickets, it cannot be removed: wait until the ticket waits or is done, or cancel it.

**Propose changes…** changes how it works. First a **Way of working** to choose, which sets the gates, what nightmill approves and whether it merges all at once; changing one of those by hand afterwards leaves the way. Then one tile per stage: the gate of each stage and environment, the model of each agent's stage (chosen among the [allowed models](#models) and aliases), up to which risk nightmill approves by itself, whether it merges by itself, and **On the pull request**: whether failed checks and `/nightmill` comments send the work back. `factory.yaml` belongs to the repository, so nightmill proposes the change as a pull request on a branch of its own, with what changes and who asked, for the repository's people to review; it counts once merged. The rest of the file stays as written, comments included. nightmill checks the file as it will read it first, and refuses a change that would not work, such as a person doing an agent's stage. Stages that come from elsewhere, such as `extends`, are changed there.

## People

For administrators: who may use nightmill, in which [roles](login.md#roles), and when they were last seen. **Add** makes an account with a password that nightmill picks and shows once, to hand over safely; the person can change it under their name. Each account can get another role, a new password (which logs it out everywhere) or lose all access. Nobody changes their own account here, and the last administrator stays. People who sign in through your [identity provider](login.md#login-through-openid-connect) get their roles from it. The same works on the command line, with `nightmill user`.

**Roles** lists what each role decides and how many people have it. **Change roles** renames them, changes their access and the kinds of gates they decide (requirements, architecture, code, verification, deployments), and adds or removes roles. A role people still have cannot be removed, and someone always stays an administrator. nightmill restarts to apply it. `viewer`, `reviewer` and `admin` are built in and stay as they are.

Below, **API tokens** for scripts and CI: each with a name, a role and an expiry, shown once, revocable at once; see [API tokens](api.md#api-tokens).

## Agents

For administrators: the coding agents a project's `factory.yaml` can name, as tiles. Each runs with an **agent harness**, the program that runs the model in the sandbox, reads and changes the code and runs commands: Claude Code for Claude models (Anthropic API, Claude subscription, Bedrock or Vertex AI), OpenCode for every provider, [Codex](agent-codex.md) for OpenAI's models and others with the Responses API, [Gemini CLI](agent-gemini-cli.md) for Google's Gemini models on Vertex AI, which says how `factory.yaml` names them and whether Vertex AI is set up under Model access, or **Your own image**: any agent in an image that keeps to the [agent contract](custom-agents.md). **Add an agent** starts with the harness tiles and suggests a free name; only what that harness needs follows: Each tile names its harness and the version nightmill runs, such as Claude Code 2.1.341: each release of nightmill pins the harness versions in its agent images, and they change only with a release.

- **Signs in with** (Claude Code): an Anthropic API key or a Claude subscription, as set up under [Model access](#model-access). If only one of them is set up, the agent takes it without asking; with both, you choose; with neither, the page says where to add one (Bedrock and Vertex need neither).
- **Models other than Claude** (Claude Code): Claude Code runs only Claude models. With **Run other models with OpenCode**, a stage of this agent that a project gives another model, such as OpenAI's or one you run yourself, runs with the OpenCode harness instead; its Claude models stay with Claude Code. It is on for a new agent when such providers are set up, and the page names them. Without it, such a stage fails and says so.
- **Limit per run** (Claude Code, optional): where Claude Code stops a run; without it, only the project's budget counts.
- **Image, Command, Runs the models of** (your own image): the image named with its digest, what starts it (empty: `nightmill-agent`), and the providers under Model access whose API it speaks, or others by name. Its tile shows them. See [Custom agents](custom-agents.md).
- **Model:** the model of its stages whose `factory.yaml` names none, from the company's aliases and the models set up; empty, the project's `default`. See [An agent's model](deployment.md#models).
- **At most at once:** how many of its runs go on at once in all projects together; more wait and start once one is free. See [Runs at once](deployment.md#runs-at-once).
- **Instructions:** what it is for and how it works, in Markdown; it reads them first in each run, and the stage's prompt only adds to them.
- **MCP servers and skills it always has:** of the company's policies, beside what a project's stages add. See [What an agent is](deployment.md#what-an-agent-is).

**Change** and **Remove** are on each agent's tile. Each change stores a new version of the [settings](deployment.md#settings-stored-in-nightmill), and nightmill restarts to apply it. An agent that a project or the company's risk rating uses cannot be removed, and nightmill keeps at least one. Settings the page does not show, such as `smallModel` for Bedrock, are named and stay as they are; they are changed under Settings. A harness whose image the deployment has not built yet is marked: after saving such an agent, run `./setup.sh` again. Which models the agents may use is set under [Models](#models). Where `nightmill.yaml` sets the agents, the page says how to move them into nightmill first.

## Registries

For administrators, a tab of Agents: the logins to private image registries, for agents of your own image from there. Each login is a tile with its registry, its user and the agents whose image comes from there; **Change login** and **Remove** are on it. **Add a login** asks for the registry as images name it (the registry of an agent of your own that has none yet is offered first), the user, and a password or token, which your browser encrypts for nightmill's runner: nightmill stores it but cannot read it. Runs whose image comes from that registry pull with it, on Docker and on Kubernetes. Each change stores a new version of the settings, and nightmill restarts to apply it. See [Private registries](custom-agents.md#private-registries).

Below them, the package registries runs install packages from, such as your company's npm or PyPI: each is a tile with its address, its kind of login and who may read it (every project, groups, projects). **Add a package registry** asks for a name, the address, the login (a token, a user and password, a token in a header of its own, or none) and the secret, which your browser encrypts for the egress proxy, bound to that address; runs that start from then on can use it. Those of the proxy's `egress.json` are shown but changed there. Who may read one is chosen under Policies → **Package registries** and in a project's settings. See [Private package registries](egress.md#private-package-registries).

## Models

For administrators: which models projects may use, and which they use by default; everyone can read them. Each provider set up under [Model access](#model-access) is a tile with the models nightmill knows for it, to tick: those the provider lists, where it lists them (Anthropic, OpenAI, Ollama and other APIs in OpenAI's form), and those of its kind on nightmill's price list (Claude's also under the names Bedrock and Vertex AI use, and Gemini's on Vertex AI, such as `google/gemini-helium`). **Every model of …** allows all of a provider's, also new ones; **Another model, by name** adds one it does not list, or a pattern ending in `*`. Nothing ticked allows any model. **Default models** chooses `default`, which a stage uses without a model of its own, `fast`, which rates changes, and further aliases a `factory.yaml` can name, among the allowed models; **Use Claude's** fills in Claude's where Anthropic is set up. **Fallback models** names, a line each, the models a stage goes on with when a model's provider fails or turns runs away for its rate limits; see [Fallbacks](deployment.md#models). **Models of one project** narrows them for a project. A [project group](deployment.md#project-groups) narrows them in the Policies. Wherever a model is chosen elsewhere, such as for a stage under Projects or under Quality, only these are offered. nightmill checks them too: a project whose `factory.yaml` names a model not allowed uses its `default` instead and says so; see [Models](deployment.md#models).

## Model access

For administrators, a tab of Models: the model providers you choose (Anthropic, OpenAI, Amazon Bedrock, Google Vertex AI, or your own model) and the key or subscription for each. The browser encrypts a key for the egress proxy, the one part that calls the models, so nightmill's server never sees it; see [Egress](egress.md#entered-in-the-web-interface-sealed-for-the-proxy). The guided setup asks for the same when nightmill is new.

## Prices

What models cost: for each model the projects use, or runs used in the last 90 days, the price that counts and where it comes from (yours, a pattern of yours, the list price, or the default). Models only the default prices are marked, and a warning above names them: their costs are estimates. Administrators set a price for a model, for all that begin so (`ollama/*`), and the default; below are the list prices nightmill knows. See [Prices](deployment.md#prices).

## Policies

In five tabs: **Guidance** (principles and skills), **Tools and models** (MCP servers, package registries and, for a group, its models), **Spending** (budget, costs of a ticket, runs at once), **Guardrails** (autonomy, minimum gates, the [library of stages](factory-yaml.md#a-library-of-stages), with **Send a test call** for external stages, and the [stage packs](factory-yaml.md#stage-packs) it takes from git, the registries group maintainers' checks may take their images from, [flows](factory-yaml.md#flows) with their drafts and published versions, each drawn as a picture of how it runs with what would stop projects from taking it, changed on a canvas beside a YAML view and checked while it changes, and compared version against version and [which of them projects may take](factory-yaml.md#which-flows-a-project-may-take), exceptions) and **Compliance**. **Applies to** chooses all projects or a project group; a group's maintainers change its library stages, flows and flow policy there, and nothing else; the tab and the group stay in the address, such as `/policies?part=spending&scope=payments`, and the [search](#search) opens the tab of what it finds.

What the organization gives all of its projects: principles for their agents, and skills they use when the work fits, in Markdown, the [MCP servers](mcp.md) every project may use, the [private package registries](egress.md#private-package-registries) their runs may read, when nightmill [tightens a project's autonomy](quality.md) by itself, the [minimum gates](deployment.md#minimum-gates) no project goes below (with **Stages choose only their agent**, a `factory.yaml` picks agents but sets no model), including the [built-in stages](factory-yaml.md#built-in-stages) and [nightmill's checks](factory-yaml.md#nightmills-checks) every pipeline has, with what they change in which project, and, for a project group, the [models](#models) its projects may use, within those of all projects. **Budget** sets what all projects (for a group: all of its projects) may spend together, per day and month, and at which percentages the notification channels hear of it; see [Budgets above projects](deployment.md#budgets-above-projects). **Costs of a ticket** sets what a ticket may cost before a person has to let it go on, and when the costs of a ticket or a day are unusual enough to tell the channels, for all projects, a group or one project; see [Costs of a ticket](deployment.md#costs-of-a-ticket). **Runs at once** limits how many runs each project (for a group: all of its projects together) may have at the same time, and sets whose runs a free runner takes first; see [Runs at once](deployment.md#runs-at-once). Before saving the minimum gates, **Preview** shows which projects they would change, and which they would stop. A **required** entry goes to every project; the others to projects whose `factory.yaml` names them, as `org://<name>`, or extends `org://defaults`. Above them, choose **All projects** or a [project group](deployment.md#project-groups): a group has the same parts for its projects only, with what it is for and which projects are in it. **New project group…** adds one. Administrators add, change and remove all of it here; everyone can read it. See [Principles](factory-yaml.md#principles) and [Skills](factory-yaml.md#skills).

Under **Exceptions**, administrators let a project off one rule until a day, with a reason and an owner, and end it sooner; see [Exceptions](deployment.md#exceptions). **Compliance** shows each project against the rules: whether its `factory.yaml` meets them, or why not, what they change in it, and its exceptions.

## Audit log

For administrators: who added, changed or removed an account, stored settings, set a secret or a model credential, or added or removed a model provider, and when, newest first. Changes made on the command line say so; so do those of the setup code and the identity provider. nightmill never changes or removes anything in it (the database refuses), and it never holds a password or a secret's value. What happens to a ticket is on the ticket's page. **Sent on** lists where `nightmill.yaml` sends the log, such as a SIEM, how far behind each is and why one fails; see [Sending it to a SIEM](deployment.md#sending-it-to-a-siem).

## Settings

For administrators: the [emergency stop](deployment.md#emergency-stop), which stops all runs, or those of a project group or project, until they resume; while it is set, every page says so. The [notification channels](deployment.md#notifications), each with a test message, added, changed and removed with their address. **Runs and rounds:** the CPUs, memory, processes and time limit of each run, how often nightmill tries, sends work back or lets an agent ask before a person steps in, and whether it looks for new releases (the `run`, `orchestrator` and `updates` settings below); how runs are isolated belongs to the host and stays in `nightmill.yaml`. **Network profiles:** the hosts a stage that names the profile may reach (`networks`); the default `npm` can be changed or removed like the others. **Approver groups:** the e-mail addresses behind `role:` and `group:` approvers in a `factory.yaml` (`approvers`). **Risk:** whether the changes of every project are rated, also without a `risk` section of their own, and the company's [risk settings](factory-yaml.md#risk) (`risk`): who rates, what nightmill approves and merges by itself, critical and harmless paths, ticket labels and who decides about high risk; the settings of a rating agent stay in YAML. Where each setting comes from (`nightmill.yaml`, stored in nightmill, or the default), and every stored version with who made it, when, why and which settings it changed. **Go back to this version** stores an old version again, as a new one. **Download** gives the stored settings as YAML, to keep in Git or to move; **Upload** stores such a file as the next version, replacing the stored settings as a whole. When `nightmill.yaml` locks the settings, nothing can be stored. The same works on the command line: `nightmill config`, see [Settings stored in nightmill](deployment.md#settings-stored-in-nightmill).

## Secrets

For administrators: the secrets nightmill's configuration uses, each with what it is for and whether it is stored, set by a file in `secrets/server/` or missing, and the others stored in nightmill. **Set** or **Replace** stores a value, encrypted; **Remove** takes a stored one away. Values are never shown again, here or through the API. See [Secrets stored in nightmill](deployment.md#secrets-stored-in-nightmill).

## Setup

For administrators: what nightmill still needs, step by step, and what is done. **Your code** connects GitHub, GitLab, Bitbucket or several: **Create GitHub App** connects GitHub with one click, see [GitHub](scm-github.md#with-one-click); GitLab takes its address and an access token, see [GitLab](scm-gitlab.md#the-token); Bitbucket an access token, see [Bitbucket](scm-bitbucket.md#the-token). **Add a project** picks a repository nightmill reaches, where tickets come from (the repository's issues on GitHub or GitLab, files in the repository, or Jira or Linear, with their settings and token), how nightmill works and how much goes in without a human; nightmill proposes its `factory.yaml` as a pull request. See [Adding projects](deployment.md#adding-projects-in-the-web-interface). **Model access** says whether a model provider is ready, and leads to [Model access](#model-access); **Models** to which of their models projects use and may use (see [Models](#models)). **Backups** shows whether the daily backup ran and restored, and how to restore one, sets up copies in S3-compatible storage, filling in the address and region of the storage you choose, in Azure Blob Storage or in a WebDAV folder, and downloads the secrets a new host needs, encrypted with a passphrase, after you give your password again (see [Downloading the secrets](deployment.md#downloading-the-secrets)); it appears where the deployment makes backups, see [Backups](deployment.md#backups). **Sign-in** lets the team sign in through the company's identity provider, with what to set up there for Microsoft Entra ID, Okta, Google, Keycloak or Auth0; see [Login](login.md#login-through-openid-connect). **Test recordings** says where the videos and screenshots of the tests are kept and how much, and sets how many days they stay after a ticket is over and whether they go to S3-compatible storage, Azure Blob Storage or a WebDAV folder; see [Recordings](deployment.md#recordings).

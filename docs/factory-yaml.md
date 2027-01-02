# factory.yaml

`factory.yaml` defines a project's pipeline: which stages a ticket goes through, who or what does
each stage, and where humans step in. It lives in the project's repository, so changes to the
pipeline are reviewed like code.

A complete example is in [`examples/factory.yaml`](../examples/factory.yaml).

## Editor support

The JSON Schema in [`schemas/factory.schema.json`](../schemas/factory.schema.json) gives
autocompletion, hover docs and inline validation. With the YAML language server (for example the
VS Code YAML extension), add this line at the top of the file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/JeremiasEh/nightmill/main/schemas/factory.schema.json
```

The JSON Schema checks the structure. Rules across fields (for example that a model alias exists)
are only checked by nightmill itself.

### Flows

Whole pipelines the organization writes once, for all projects or a [project group](deployment.md#project-groups), under **Policies → Guardrails → Flows** or `policies.flows` in `nightmill.yaml`: their `stages` and `edges`, as a project writes them. A project takes one in place of its own:

```yaml
flows:
  default: org://standard # all tickets, unless a rule says otherwise
  rules:
    - { when: { labels: [bug] }, flow: org://bugfix@3 }
    - { when: { labels: [spike] }, flow: own } # the project's `stages`
stages: # only needed for `own`
  explore: { agent: developer, gate: manual }
```

- **Versions.** A change to a flow is a draft until an administrator publishes it as the next version. `org://standard` follows the flow: the project takes each new version for its next tickets. `org://standard@3` pins version 3 until the project changes it.
- **Tickets keep theirs.** A ticket gets its flow as it starts, by its labels: the first rule whose `when` holds, or else `default`. It keeps that flow and version to the end, whatever is published meanwhile. Rules look at labels only; what the change touches and its risk are not known when it starts.
- **Checked where used.** The library checks a flow on its own when it is saved; each project that uses it checks it with the rest of its `factory.yaml`: its suites, the minimum gates and the required stages. An error in a flow names it, such as `org://bugfix@3: stages.fix: …`. **Compliance** shows projects that no longer read; removing a flow stops those that name it.
- `default: own`, or no `default`, is the project's own `stages` and `edges`. A group's flow of a name comes before the one for all projects.
- The project's page shows which flow its stages are, and the rules; **Show the flow as a picture** draws the flow its tickets take, and each rule's flow, as they run.
- **As a picture.** Under **Flows**, each version and draft shows as a picture of how it runs for projects of its scope: the stages top to bottom, those side by side in one box, arrows where work goes once a stage passed (with the condition, where an edge has one), dashed where failed work goes back, and the stages the organization requires added where projects get them. Below it is what would stop projects from taking it, with the stages it is about marked; **YAML** shows it as written. nightmill's own flows are drawn the same way, with the agent that does the work.
- **The editor.** **Add a flow** and **Change…** open a canvas, a panel beside it and the YAML view, which all show the same flow:
  - **Add a stage** in the panel: an agent that does the work or verifies it, tests, an agent's review, a person's approval, the risk rating, an image that [checks](#checks) the change (by its digest), a merge, a message, a stage of the library, one of nightmill's stages in which an agent checks one concern, or one of [nightmill's checks](#nightmills-checks). It comes last. A project's own flow takes checks from the library and nightmill's only.
  - **Connect stages** by dragging from a stage's amber dot to where its work goes once it passed, and from its red dot to where failed work goes back; the first way written out writes out the order the stages had.
  - **Click a stage** to rename it, change its settings as YAML, remove it, or lead ways from it without the canvas. **Click an arrow** to give it a condition on labels (or any condition, as YAML), to say whether stages side by side go on once all or one of them passed, or to remove it.
  - **Write in the YAML view**, and the canvas follows once it reads.
  - While it changes, nightmill checks it as projects would take it, and says what would stop them, with the stages it is about marked.
  - A project with stages of its own changes them in the same editor: **Projects → Change its flow…** checks them with the project's groups and minimum, and proposes them as a pull request of its `factory.yaml`.
  - **Compare** shows what changed between two versions, or a version and the draft: the stages and ways added, removed and changed, and the YAML line by line.

#### Which flows a project may take

Under **Policies → Guardrails → Which flows projects may take**, or `policies.flowPolicy`, an administrator says it for all projects, and a [project group](deployment.md#project-groups) for its own projects in place of that:

```yaml
policies:
  flowPolicy: { mode: choose, offer: [org://standard, nightmill://quick] }
  groups:
    payments:
      projects: [checkout]
      flowPolicy:
        mode: enforced
        flow: org://regulated
        rules: [{ labels: [bug], flow: org://regulated-bugfix }]
```

- **`open`** (the default): any flow, and stages of the project's own.
- **`choose`**: only the flows in `offer`, as `default` and in `rules`. `org://standard` offers each of its versions, `org://standard@3` only that one; stages of the project's own are not among them.
- **`enforced`**: every ticket takes `flow`, or the flow of the first rule whose labels it has. The project's `factory.yaml` leaves out `stages`, `edges` and `flows`, except `flows.agent`.
- Of several groups of a project, the strictest counts. A project the policy refuses stops, and **Compliance** shows why; an [exception](deployment.md#exceptions) with the rule `flow` lets one project off it. The project's page notes what the policy sets.
- Tasks keep their own stages.

#### nightmill's flows

nightmill comes with flows a project takes as `nightmill://<name>`, in `default` or in a rule, and pins with `@<version>`; Policies → Guardrails → Flows shows them. Their agent stages are done by `flows.agent`, or else the first agent under `agents`:

```yaml
flows: { default: nightmill://story, agent: developer }
```

| Flow           | Stages                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quick`        | `implementation`, whose gate decides by the project's risk rules                                                                                                            |
| `story`        | `story` (a user story, `nightmill://story`, a person approves it), then `implementation`                                                                                    |
| `architecture` | as `story`, and between them `architecture` (the change to the LikeC4 model, `nightmill://architecture`, a person approves it)                                              |
| `reviewed`     | `implementation`, a `review` stage, an `approval` stage                                                                                                                     |
| `secure`       | `implementation`, then `security-review`, `api-compatibility` and `migration-review` side by side, then an `approval` stage                                                 |
| `docs-only`    | `docs` (changes only `docs/` and `README.md`), `docs-review`, an `approval` stage                                                                                           |
| `regulated`    | as `architecture`, then `security-review`, [`secret-scan` and `licence-check`](#nightmills-checks) side by side, a `risk` and an `approval` stage of two people (four eyes) |

A stage of the project's own can use their prompts too: `prompt: nightmill://story` or `nightmill://architecture`, in place of a `repo://` file.

## Top level

| Field         | Required | Description                                                                                                                                            |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`     | yes      | Format version, currently `1`.                                                                                                                         |
| `stages`      | yes      | The pipeline. Stages run in the order they are listed, unless `edges` says otherwise. Not with `flows: { default: org://… }`.                          |
| `edges`       | no       | The ways between the stages, where they are not one after the other; see [Edges](#edges).                                                              |
| `flows`       | no       | The organization's flows the project's tickets take, by their labels; see [Flows](#flows).                                                             |
| `models`      | no       | Model aliases, e.g. `planner: anthropic/claude-opus`. `default` is the fallback. The company's [models](deployment.md#models) come with it.            |
| `sandbox`     | no       | Tools for the agents' sandbox: `dockerfile` and the `network` its build may use. See [project images](project-images.md).                              |
| `risk`        | no       | Who rates changes, and which ones need no human; see [Risk](#risk).                                                                                    |
| `tasks`       | no       | Work nightmill starts by itself, such as updating dependencies. See [tasks](tasks.md).                                                                 |
| `extends`     | no       | `org://defaults`: all principles and skills of the organization's [policies](#principles).                                                             |
| `suites`      | no       | Test suites, each a shell script, that test stages run; see [Tests](#tests).                                                                           |
| `principles`  | no       | Guidelines for every agent: `repo://<path or glob>`, or `org://<name>` from the [policies](#principles).                                               |
| `skills`      | no       | Skills of the organization's [policies](#skills) the agents may use: `org://<name>`.                                                                   |
| `protected`   | no       | Paths or globs no agent may change; see [protected acceptance tests](#protected-acceptance-tests).                                                     |
| `history`     | no       | How many commits of history each run gets, for large repositories; see [Large repositories](#large-repositories).                                      |
| `evidence`    | no       | `comment: true`: once a ticket is done, its signed [evidence package](orchestrator.md#evidence-packages) goes to its pull request as a comment.        |
| `pullRequest` | no       | What else sends the work back while its pull request waits: `failedChecks`, `comments`. See [Following the pull request](#following-the-pull-request). |

Names of stages, environments, agents, model aliases, MCP servers and network profiles use lower
case letters, digits and single dashes, e.g. `code-review`.

## Stages

What a stage does is defined by exactly one of these fields:

| Kind     | Field            | Example                                                                                        |
| -------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| Agent    | `agent`          | `implementation: { agent: developer, gate: review }`                                           |
| Tests    | `suites`         | `tests: { suites: [unit, e2e], gate: auto }`                                                   |
| Deploy   | `environments`   | `deploy: { environments: { staging: { gate: auto } } }` — see [below](#deploy)                 |
| Manual   | none             | `sign-off: { gate: manual }` — a human does it                                                 |
| Merge    | `kind: merge`    | `ship: { kind: merge }` — see [Merging at a stage](#merging-at-a-stage)                        |
| Notify   | `kind: notify`   | `announce: { kind: notify, to: releases }` — see [below](#telling-channels)                    |
| Risk     | `kind: risk`     | `rate: { kind: risk }` — see [Rating and approving at stages](#rating-and-approving-at-stages) |
| Approval | `kind: approval` | `approve: { kind: approval, approvers: [role:lead] }` — people approve                         |
| Review   | `kind: review`   | `look: { kind: review, model: smart }` — see [Reviewing at a stage](#reviewing-at-a-stage)     |
| Check    | `kind: check`    | `secrets: { uses: org://secret-scan }` — an image checks the change; see [Checks](#checks)     |
| External | `kind: external` | `board: { uses: org://change-board }` — another system approves; see [below](#external-stages) |

Further fields:

| Field         | For                                                 | Description                                                                                                                      |
| ------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `gate`        | all but deploy                                      | `auto`, `review` or `manual`. Default: `review`.                                                                                 |
| `approvers`   | all but deploy                                      | Who may decide a `review` or `manual` gate: `role:`, `group:` or `user:`.                                                        |
| `gateKind`    | documents, manual                                   | What its gate decides about, for who may decide it; see [below](#gate-kinds).                                                    |
| `model`       | agent                                               | Alias or `<provider>/<model>`. Default: the agent's, else `models.default`.                                                      |
| `prompt`      | agent                                               | Prompt file in the repository, `repo://<path>`.                                                                                  |
| `autoApprove` | agent                                               | `false`: a human approves, however low the [risk](#risk).                                                                        |
| `agentReview` | agent                                               | A second agent reviews the work first; see [below](#agent-review).                                                               |
| `delivers`    | agent                                               | Documents the stage writes instead of code; see [below](#documents).                                                             |
| `questions`   | agent                                               | `true`: the agent may ask before it works; see [below](#questions).                                                              |
| `verifies`    | agent                                               | `true`: the agent checks the acceptance criteria; see [below](#verification).                                                    |
| `mcp`         | agent                                               | [MCP servers](mcp.md) the agent may use, of those the project is given.                                                          |
| `network`     | all                                                 | Network profiles the stage may use. Without it, the sandbox has no network.                                                      |
| `when`        | all                                                 | Whether the stage runs; otherwise it is skipped. See [Conditions](#conditions).                                                  |
| `onFail`      | tests, checks, external, reviews, approvals, merges | Where failed work goes, and how often; see [When a stage fails](#when-a-stage-fails).                                            |
| `limits`      | agent, tests, review, check                         | `timeout`: minutes a run may take, within the instance's run timeout.                                                            |
| `uses`        | any                                                 | A [built-in stage](#built-in-stages), or `org://<name>` for one of the organization's [library of stages](#a-library-of-stages). |
| `description` | all                                                 | Free text.                                                                                                                       |
| `with`        | all                                                 | Settings for the plugin that runs the stage, passed through unchanged.                                                           |

An `agent` is one of the company's, as Agents defines it: its model, its instructions, which it reads before the stage's `prompt`, and the MCP servers and skills it always has; a stage's `mcp` and the project's skills add to them. Where the company [fixes its agents](deployment.md#minimum-gates), a stage names no `model` of its own and the file has no `models` section: choose the agent that fits.

## Tests

A test stage runs the project's test suites in its [sandbox](project-images.md), at the ticket's branch, without a model:

```yaml
suites:
  unit:
    command: |
      pnpm install --frozen-lockfile
      pnpm test
    network: npm
  e2e: { command: pnpm test:e2e, network: npm }
stages:
  implementation: { agent: developer, gate: auto }
  tests: { suites: [unit, e2e], gate: auto }
  sign-off: { gate: review }
```

- **The suites run in their order** and stop at the first that fails. A suite passes if its script exits with 0; the script stops at its first command that fails. `CI` is set to `true`.
- **Passed:** the stage's gate decides, as for any stage. `auto` continues; as the last stage, with `risk.autoMerge`, nightmill merges the pull request.
- **Failed:** the work goes back to the last agent stage before the tests, with the end of their output, and its agent fixes it. The tests run again after that stage's gate. After two such rounds (`orchestrator.maxTestRounds` in [`nightmill.yaml`](deployment.md#nightmillyaml)), the ticket is blocked, and a human can retry it.
- **Nothing is kept:** what the suites write or commit is thrown away, except their recordings (below). The whole output is in the run's log.
- **The project's [other repositories](deployment.md#several-repositories)** are checked out at `.git/repos/<name>`, with the ticket's work where it changed one; `NIGHTMILL_REPOS` names the folder.
- **They run the ticket's code,** which an agent wrote, with the suites' `network` and no model credential. Give them only what that code may reach.
- A stage that names a suite without a `command` here waits for a human, who runs the tests and approves.

### Protected acceptance tests

An agent that writes the code and its tests can make both wrong in the same way, and pass. Protected acceptance tests are written by people and checked independently of the agent: the agent never sees them, never sees their output, and cannot change them.

```yaml
protected: [tests/acceptance/**, factory.yaml] # no agent changes these
suites:
  unit: { command: pnpm test, network: npm }
  acceptance:
    hidden: true # no agent gets its output
    command: |
      pnpm install --frozen-lockfile && pnpm build
      cd "$NIGHTMILL_REPOS/acceptance"
      pnpm install --frozen-lockfile
      APP_DIR="$OLDPWD" pnpm test # the tests find the ticket's build there
    network: npm
stages:
  implementation: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
  acceptance: { suites: [acceptance], gate: review }
```

- **The tests live where no agent looks:** in a repository of the project marked `hidden: true` (see [several repositories](deployment.md#several-repositories); in the web interface: **hidden from agents**). No agent run gets it, not even the agents that review or verify. Only test suites and deploy steps do, at `.git/repos/<name>`, at the head of its default branch. Tests in the project's own repository are not hidden: an agent gets its whole history.
- **A hidden suite's output goes to people only.** When it fails, the agent is told that the protected acceptance tests failed and to check its work against the ticket and its acceptance criteria again, without any of their output; the work goes back as for other [tests](#tests). People see the whole output in the run's log. A stage runs only hidden suites or none, so that no other suite's output can carry theirs.
- **`protected`** lists paths in the project's repository, or globs, that no agent may change: a run that changes, adds or deletes one is refused, and the agent is told beforehand which they are. Use it for tests people wrote in the repository, and for `factory.yaml` itself. A person changes them as always.
- **What it does not do:** the code the agent wrote runs next to the hidden tests in the suite's sandbox, which keeps nothing but [recordings](#recordings). Choose the suite's `network` accordingly. The gate of the stage still decides, as for any stage.

### Recordings

A suite that drives the ticket's screens, such as with Playwright, can leave videos and screenshots for the reviewers: they see the change work without starting it.

```yaml
suites:
  e2e:
    command: pnpm exec playwright test
    network: npm
    recordings: test-results
```

With Playwright, `use: { video: "on", screenshot: "on" }` in its config records every test; `"retain-on-failure"` only the tests that fail.

- **What is kept:** WebM, MP4, PNG, JPEG and GIF files in the folder, also when the suite fails: then they show how. Other files are left out, as are files over 100 MB, and anything beyond 30 files or 300 MB a run.
- **Where:** the review page shows the latest recordings of each test stage. nightmill keeps them on its server or in storage elsewhere, such as S3, never in the ticket's branch or its pull request, until 7 days after the ticket is done or cancelled. Administrators set where and how long; see [Recordings](deployment.md#recordings). They are not part of a [backup](deployment.md#backups).
- **How:** at the end of the suites, nightmill commits the folder, even if git ignores it, and takes that commit from the run's result. The browser gets them as plain videos and pictures, which cannot run anything.

## Deploy

A deploy stage deploys the ticket's branch to its environments, in their order. Each environment has its own gate and approvers:

```yaml
stages:
  implementation: { agent: developer, gate: auto }
  deploy:
    environments:
      staging:
        command: ./scripts/deploy-preview.sh
        check: curl -fsS https://staging.example.com/health
        url: https://<ticket>.staging.example.com/
        network: staging
        gate: auto
      production: { gate: manual, approvers: [role:ops] }
```

- **`command` deploys, `check` checks**, such as smoke tests against the environment. Both are shell scripts that run in the project's [sandbox](project-images.md) at the ticket's branch, without a model, like the [tests](#tests). The deployment counts only if both exit with 0; the output is in the run's log, a run called `<stage>.<environment>`.
- **Then the environment's gate** decides: `auto` goes on to the next environment, `review` and `manual` wait for its approvers. After the last environment, the next stage follows; as the last stage with an `auto` gate and `risk.autoMerge`, nightmill merges.
- **`url` is where reviewers look at it**, once the deployment and its check succeeded: a link on the ticket's page and on the [review page](web.md#review). `<ticket>` stands for the ticket, as in its branch name, for an environment per ticket such as a preview; leave it out for one shared address. Only `http` and `https` addresses are accepted.
- **An environment without `command` and `check`** is deployed by a human, who approves it when it is done.
- **A failed deployment or check** stops the ticket for a human: it may be the code or the environment. A retry deploys to that environment again.
- **Canary, rollback and what comes after:** see [below](#canary-rollback-and-after).
- **They get no credentials.** The scripts run the ticket's code, which an agent wrote, with the stage's and the environment's `network` and nothing else. So scripts deploy only where that is enough: an environment in a network that the profile opens, a preview that needs no key, and checks against what is deployed. Where a deployment needs credentials, let your CI/CD deploy: see [Deploying with your CI/CD](#deploying-with-your-cicd).

### Deploying with your CI/CD

In most companies, deployments run in their CI/CD pipelines, where the credentials and the protection rules of each environment are. With `pipeline`, nightmill starts such a pipeline for an environment, follows it, and counts the deployment once it succeeded; the gate then decides as above.

```yaml
stages:
  implementation: { agent: developer, gate: auto }
  deploy:
    environments:
      preview:
        pipeline:
          workflow: deploy.yml # GitHub: .github/workflows/deploy.yml, with on: workflow_dispatch
          inputs: { environment: <environment>, ticket: <ticket> }
        url: https://<ticket>.preview.example.com/
        gate: review
```

| Field      | What it is                                                                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workflow` | On GitHub, the workflow's file in `.github/workflows`; it needs `on: workflow_dispatch`, with an input for each of `inputs`. On Bitbucket, a custom pipeline of `bitbucket-pipelines.yml`. On GitLab, leave it out: a ref has one pipeline, and `inputs` become its variables. |
| `ref`      | Where it runs: `branch`, the ticket's branch (default), or a branch or tag by name.                                                                                                                                                                                            |
| `inputs`   | Inputs on GitHub, variables on GitLab and Bitbucket. `<ticket>`, `<branch>`, `<commit>` and `<environment>` stand for the ticket, its branch, the commit at `ref` and the environment.                                                                                         |
| `timeout`  | Minutes to wait before the deployment counts as failed. Default: 60.                                                                                                                                                                                                           |

- **Nothing runs in nightmill's sandbox** for it, and nightmill holds no deployment credential: the CI's environments and their rules decide, as for any other pipeline. `pipeline` goes without `command`, `check`, `canary`, `after`, `rollback` and `network`; the pipeline does those.
- **The run's page links to the pipeline**, and a failed or cancelled pipeline, or one past its `timeout`, stops the ticket for a human with that link. A retry starts a new pipeline. If nightmill restarts meanwhile, it follows the same pipeline on.
- **A deploy stage comes before the merge,** so the ticket's branch is what it deploys: for previews and test environments. Deploy production from the default branch once it is merged, as your CI does today, or with a [task](tasks.md#pipelines-of-your-cicd) on `push`. Keep the credentials of environments that should never get unmerged code in rules that only the default branch passes, such as GitHub's deployment branches of an environment or GitLab's protected variables.
- **What the code host needs:** on GitHub, the app's permission **Actions: Read and write** ([GitHub](scm-github.md#by-hand)); on GitLab, the token's role may run pipelines on that ref ([GitLab](scm-gitlab.md#the-token)); on Bitbucket, the scope **Pipelines: Write** ([Bitbucket](scm-bitbucket.md#the-token)).

### Canary, rollback and after

An environment can deploy to a part of itself first and watch it, roll back what failed, and run steps once the deployment is checked:

```yaml
production:
  canary:
    command: ./scripts/deploy.sh production --weight 10 # a part first, such as 10% of the traffic
    check: ./scripts/error-rate-below.sh 1% # again and again while it is watched
    watch: 15 # minutes
    every: 60 # seconds between two checks; the default
  command: ./scripts/deploy.sh production --weight 100
  check: ./scripts/smoke.sh https://example.com
  rollback: ./scripts/deploy.sh production --undo
  after: [./scripts/purge-cdn.sh, ./scripts/announce.sh]
  network: production
  gate: auto
```

1. `canary.command` deploys to a part of the environment. Then `canary.check` runs every `every` seconds for `watch` minutes; the first time it fails, the rollout stops.
2. If the canary held, `command` deploys to all of it, and `check` checks it, as without a canary.
3. If the canary, its check, `command` or `check` fails, `rollback` runs, and the run fails with what failed first: the ticket stops for a human, as any failed deployment does.
4. Once all of that succeeded, the scripts of `after` run, in their order. If one of them fails, the run fails too, but nothing is rolled back: the deployment itself is good.

All of it is one run, and each step shows in its log. It has to fit into the run's time limit, `run.timeoutSeconds` (an hour by default); a run that is cut off at its limit does not roll back. `canary` and `rollback` need a `command`; `after` needs a `command` or a `check`. What a canary is, and how to roll back, is up to your scripts: nightmill runs them in this order.

## Verification

A stage with `verifies: true` has its agent check the work against the [acceptance criteria](#acceptance-criteria), by trying it, and changes nothing:

```yaml
stages:
  story: { agent: analyst, delivers: docs/stories/<ticket>.md }
  implementation: { agent: developer, gate: auto }
  verify: { agent: qa, verifies: true, network: npm, gate: auto }
```

- **Criterion by criterion, with evidence:** it runs the tests, the program or a request where it can, and says for each criterion whether it holds and how it knows, and which tests check it. A criterion that no test checks is shown as such: ticket → criterion → tests, for whoever decides. Its `prompt`, if any, says what else to look at.
- **Code and [architecture](#architecture) agree:** if the repository has a LikeC4 model, this is one more criterion. What the code has, such as a service, a database or a call between them, must be in the model, and the model must show nothing the code does not have. Otherwise the work goes back like any criterion not met.
- **Met:** the stage's gate decides. `auto` continues; as the last stage, with `risk.autoMerge`, nightmill merges the pull request.
- **Not met:** the work goes back to the last agent stage before it that does the work, with what was not met and why. Then the verification runs again. After `orchestrator.maxTestRounds` such rounds, as for [tests](#tests), the ticket is blocked.
- **The result** appears as a comment on the pull request and on the [review page](web.md#review).
- Unlike an [agent review](#agent-review), which looks at one stage's changes, it checks the whole ticket's work, after the stages that do it. It has no `delivers`, `questions` or `agentReview`, and is not a task.

### Built-in stages

nightmill comes with stages that check the work for one concern each. A stage takes one with `uses`, and gets nightmill's instructions for it:

```yaml
stages:
  implementation: { agent: developer, gate: review }
  security: { agent: developer, model: fast, uses: security-review, gate: auto }
  migrations: { agent: developer, uses: migration-review, gate: auto }
```

| `uses`                 | Checks                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `security-review`      | Security problems the change brings in: injection, authorization, secrets, untrusted input, cryptography, dependencies |
| `migration-review`     | Database migrations: no data lost, old and new code work with the schema in between, no long locks, a way back         |
| `api-compatibility`    | Breaks for those who use the code: APIs, exported functions, command-line flags, configuration keys, file formats      |
| `accessibility-review` | Changes to a user interface, against WCAG 2.2 AA: keyboard, names, contrast, announcements                             |
| `docs-review`          | That the documentation says what the change does, and nothing there is wrong now                                       |

They work as a stage that [verifies](#verification): the agent changes nothing, and what has to be fixed goes back to the last stage that does the work. One whose concern the change does not touch, such as `migration-review` for a change without migrations, approves at once. They take no `prompt`, `delivers`, `questions` or `agentReview`. The organization can require them for all projects or a [project group](deployment.md#minimum-gates); then nightmill adds those a pipeline does not have after its last stage that changes code.

### Checks

A `check` stage runs a container image that looks at the change and reports findings: a scanner or a compliance tool that is not an agent, such as a secret scanner or a licence check. nightmill brings [two of its own](#nightmills-checks), which any project may use. Any other image runs code on the project's repository, so administrators define those check stages, in the organization's [library](#a-library-of-stages) or its [flows](#flows), for all projects or a project group; a project's own file uses them and writes none itself, and [group maintainers](deployment.md#project-groups) add them only with images from the registries the organization allows for checks:

```yaml
# In the library (Policies → Guardrails → Library of stages, or policies.stages):
sast:
  kind: check
  image: ghcr.io/acme/sast@sha256:…
  failOn: high
  with: { paths: [src] }

# In the project's factory.yaml:
stages:
  implementation: { agent: developer }
  sast: { uses: org://sast }
```

| Field     | Description                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------- |
| `image`   | The image, pinned by its digest: `<registry>/<name>@sha256:<digest>`. Required.                    |
| `command` | What runs in it, as a list. Default: `[nightmill-check]`.                                          |
| `failOn`  | `critical`, `high`, `medium` or `low`: findings this bad or worse fail the stage. Default: `high`. |
| `with`    | Settings for the image, in its task.                                                               |
| `network` | Network profiles it may reach, such as a vulnerability database. Without it, none.                 |

- **It runs at the ticket's branch**, in the sandbox agents run in: no capabilities, gVisor where the runner has it, and the network closed but for its `network`. It changes nothing: what it writes is dropped. It gets no credentials, and no project sandbox image: it brings its own.
- **Its findings decide.** With none as bad as `failOn`, the ticket goes on; the others come along as hints. Otherwise the work goes back to the last stage that does the work, or its `onFail`, with the findings, the worst first, as after a [verification](#verification). The pull request gets a comment with what it found.
- **A check that could not do its work**, such as one whose image cannot be pulled, is tried again; then a person looks. That is not a finding.
- Checks change nothing, so they can run [side by side](#stages-side-by-side) with tests and with each other. They have no gate, and `limits.timeout` holds for their runs.
- Its image keeps to the [check contract](custom-agents.md#the-check-contract). A private registry needs a login under **Agents → Registries**.

#### nightmill's checks

Two checks come with nightmill, as images of its own that each installation builds or fetches with its release (`images/check-*`). A stage takes one with `uses`, and any project may, since the image is nightmill's. They run as the checks above do, and take `failOn`, `with`, `when`, `onFail` and `limits`; not `agent`, `image` or `command`:

```yaml
stages:
  implementation: { agent: developer }
  secrets: { uses: secret-scan }
  licences:
    { uses: licence-check, failOn: medium, with: { deny: [AGPL-*, GPL-*], unknown: ignore } }
edges:
  ["start -> implementation", "implementation -> [secrets, licences]", "[secrets, licences] -> end"]
```

| Check           | What it does                                                                                                                                                                                                                                                                                                                   | `with`                                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secret-scan`   | [gitleaks](https://github.com/gitleaks/gitleaks) looks for passwords, keys and tokens in each commit of the change, so also in one taken out again. The project's `.gitleaks.toml` and `.gitleaksignore` count as they are before the change, and `gitleaks:allow` comments not at all: a change cannot turn off its own scan. | `severity`: each secret's, default `high`.                                                                                                                                                                                                                                 |
| `licence-check` | [syft](https://github.com/anchore/syft) reads the packages of the repository's lockfiles and installed packages, before and after the change, and checks the licences of those the change adds. It asks no registry: a package whose licence the repository does not carry is "not known".                                     | `deny`: SPDX ids not allowed, `*` for anything; default `[AGPL-*, GPL-*, SSPL-*]`. `severity`: of a denied one, default `high`. `unknown`: of one whose licence is not known, default `low`, or `ignore`. `ignore`: package names to leave out, such as the project's own. |

The organization can require them in every pipeline, as it requires the built-in reviews: see [Minimum gates](deployment.md#minimum-gates). Their images keep to the [check contract](custom-agents.md#the-check-contract), on nightmill's check base image, which a check of your own can start from as well.

### External stages

An `external` stage asks another system whether the ticket may go on, such as a change management tool where a change advisory board approves, or a compliance service. nightmill sends it the ticket and its change, signed; the system answers, signed too, at an address nightmill gave it; and its answer decides as an approval would. Since the stage sends the ticket's data to another system, administrators define it, in the organization's [library](#a-library-of-stages) or its [flows](#flows); a project's own file uses it and writes none itself, and [group maintainers](deployment.md#project-groups) add none either.

```yaml
# nightmill.yaml, or Settings → Policies → Library in the web interface
policies:
  stages:
    change-board:
      kind: external
      url: https://changes.example.com/nightmill # https only; nightmill follows no redirects
      secret: change_board # the secret stages_change_board signs the calls and the answers
      answerWithin: 48 # hours; default 72, at most 720
      with: { group: CAB } # sent along, for the other system
```

```yaml
# factory.yaml
stages:
  board: { uses: org://change-board }
```

- **The call.** Once the stage's turn comes, nightmill sends a `POST` with JSON to `url`: `type: stage.waiting`, `version: 1`, `run`, `stage`, `attempt`, `project`, the `ticket` (`id`, `key`, `title`, the tracker's `url`, nightmill's `link`), the `change` (`branch`, `commit`, `pullRequest`), the stage's `settings` (its `with`), and where and until when to `answer` (`url`, `by`). A call that does not get a 2xx answer fails the stage's try.
- **The signature.** Both ways, `x-nightmill-timestamp` is the time in Unix seconds and `x-nightmill-signature` is `sha256=` and the hex HMAC-SHA256, with the secret, of the timestamp, a `.`, and the body as sent. nightmill takes an answer only with a valid signature from the last five minutes; the other system should check the calls the same way.
- **The answer.** The system answers with a `POST` of `{ "run", "outcome": "approved" | "rejected", "comment"?, "by"?, "url"? }` to the `answer.url` of the call, with `run` as the call said, so that a signed answer counts for that run only. nightmill takes one answer per call, while the stage waits for it, and answers `202`; any other answers get `401` (not signed for the run), `400` (not such an answer) or `409` (the stage does not wait any more). Approved, the ticket goes on. Rejected, the work goes back to the last stage that does the work, or the stage's `onFail`, with the `comment` as the reason, and the system is asked again once the work is done.
- **No answer in time.** After `answerWithin` hours the try fails; nightmill asks once more, then leaves it to a person, who can retry the stage or take the ticket on. Stopping the ticket ends the wait, and a late answer gets `409`.
- **What it needs.** nightmill's public address (`http.publicUrl`), for the answer to come back to, and the secret, under Settings → Secrets; Settings lists the secrets the stages need. The other system must be able to reach nightmill's address.

- **Trying it.** **Send a test call**, beside the stage in the library, tries it before it is saved: an address gets a signed `POST` of `{ "type": "stage.test", "version": 1, "stage" }`, which the receiver checks like any call, answers with 2xx, and otherwise ignores; Jira is asked for the project and whether it has the issue type, ServiceNow for its change requests. Nothing is opened or changed there. A stage that starts the pipeline is tried on a ticket.
- **Where the calls come from.** nightmill's server makes them, not the runs: they never pass the egress proxy, so no network profile is needed, and the server has to reach the other system. Only administrators define such stages.

[`examples/external-stage`](https://github.com/JeremiasEh/nightmill/tree/main/examples/external-stage) has a small receiver that checks the signature and answers, to start from.

#### Jira, ServiceNow and the CI/CD's environments

Instead of `url`, an external stage can ask one of these, which nightmill looks at about once a minute until they decide. They need no public address, and take `answerWithin`, `when` and `onFail` as above.

```yaml
policies:
  stages:
    # An issue in Jira; its status decides, and its last comment is the reason of a rejection.
    cab:
      kind: external
      secret: jira_cab # the API token (Cloud, with email) or a personal access token (Data Center)
      jira:
        url: https://acme.atlassian.net
        email: nightmill@acme.example # leave it out for a Data Center token
        project: CAB
        issueType: Change # default Task
        approved: [Approved]
        rejected: [Declined]
        fields: { priority: { name: High } } # more fields of the issue, as Jira's API takes them
    # A change request in ServiceNow; its approval decides.
    change:
      kind: external
      secret: servicenow # the user's password, or an OAuth token without user
      servicenow:
        url: https://acme.service-now.com
        user: nightmill
        fields: { type: normal, assignment_group: CAB } # more fields of the change request
```

```yaml
# factory.yaml: the project's own CI/CD, which a project may write itself
stages:
  production:
    kind: external
    pipeline: { workflow: approve.yml, inputs: { environment: production } }
```

- **Jira** opens an issue with the ticket, its pull request and nightmill's link, labelled `nightmill`, and comments on the pull request where it is. Statuses compare without case.
- **ServiceNow** opens a change request with `short_description`, `description` and the `fields`. An approved one passes; a rejected one sends the work back with the rejecting approver's comment; a cancelled one counts as rejected.
- **`pipeline`** starts a pipeline of the repository's CI/CD at the ticket's branch, as a [deploy](#deploy) does, and waits for it: succeeded approves, failed rejects, cancelled fails the try. Its job names an environment whose reviewers approve, such as [GitHub Environments](https://docs.github.com/actions/deployment/targeting-different-environments/using-environments-for-deployment) with required reviewers, or GitLab's protected environments with approvals: [`examples/external-stage`](https://github.com/JeremiasEh/nightmill/tree/main/examples/external-stage) has such a workflow for each. It sends nothing out of the repository's host, so a project and group maintainers may define it; Jira and ServiceNow stay with administrators.
- nightmill calls only the address given, over HTTPS, without redirects; the credentials are the `stages_<secret>` secret, set under Settings → Secrets, and never leave the server.

### A library of stages

Stages the organization writes once, for all projects or a [project group](deployment.md#project-groups), under **Policies → Guardrails → Library of stages** or `policies.stages` in `nightmill.yaml`. A project takes one with `uses: org://<name>`, and gets all its settings:

```yaml
stages:
  implementation: { agent: developer }
  pci: { uses: org://pci-review, description: Card data must not leave the vault }
```

- The stage is what the library says, as if the project wrote it there: its kind, agent, model, prompt, `when`, `onFail`, `limits` and gate. The project adds only a `description`; any other field is an error, so a project cannot loosen a stage it was given.
- A group's stage of a name comes before the one for all projects.
- The library checks each stage on its own when it is saved. What depends on the pipeline, such as the suites a tests stage names or an agent stage before a review, is checked in each project that uses it, as its own stages are; **Compliance** shows the projects that no longer read.
- A `prompt` is still a `repo://` path: each repository has the file.
- The organization can require a stage of the library in every pipeline: see [Minimum gates](deployment.md#minimum-gates).
- Projects read the library's stages as they are now, and pick up a change the next time nightmill reads their `factory.yaml`. The project's pipeline shows each stage from the library with its `org://` name.
- **Versions.** Each change of a stage in the web interface makes its next version, and keeps the one before under `policies.stageVersions`, with who replaced it and when; the library shows them. A project, or a flow, that should not change with the library pins one: `uses: org://pci-review@2`. A pinned version never changes; the [minimum gates](deployment.md#minimum-gates) count only the current one. Removing a stage removes its versions. In `nightmill.yaml`, write the earlier versions yourself if projects are to pin them:

  ```yaml
  policies:
    stages:
      pci-review: { kind: review, prompt: repo://.nightmill/pci.md, onFail: { block: true } } # version 2
    stageVersions:
      pci-review:
        - version: 1
          stage: { kind: review, prompt: repo://.nightmill/pci.md }
  ```

### Stage packs

A stage pack is a git repository of library stages and flows, for when they go through pull requests of their own, or more than one nightmill uses them. Administrators add it under **Policies → Guardrails → Stage packs**, or in `nightmill.yaml`:

```yaml
policies:
  packs:
    acme: { repository: github.com/acme/nightmill-stages, ref: v1.4.0 }
```

The repository has a file per stage under `stages/` and per flow under `flows/`:

```text
stages/pci-review.yaml   # kind: review, prompt: repo://.nightmill/pci.md, onFail: { block: true }
flows/regulated.yaml     # title: Regulated, stages: { build: { agent: developer }, pci: { uses: ./pci-review } }
```

- Projects use its stages as `uses: org://acme/pci-review` and its flows as `flows: { default: org://acme/regulated }`; the [flow policy](#which-flows-a-project-may-take) and the [minimum gates](deployment.md#minimum-gates) name them the same way. A flow of the pack names the pack's own stages as `uses: ./<name>`, so the pack works under any name.
- Each file is what the library holds: a stage as `factory.yaml` writes one, a flow with `title`, `description`, `stages` and `edges`. nightmill checks them as it checks the library; a pack with a mistake is refused, with the file and what is wrong.
- **`ref` is a tag or a full commit**, never a branch: the pack changes only when an administrator takes another tag. nightmill reads the pack with the code host of the projects on the repository's host, or the one `scm` names (`github`, `gitlab` or `bitbucket`, as under `scm`), reads it once per ref, and keeps what it read in its database. The tag or commit has to be on a branch of the repository.
- **Updates**: **Check for updates** lists the repository's tags, and shows what the chosen one changes in the library before it is taken; `nightmill pack update acme v1.5.0` does the same on the server. Taking another ref is a change of the settings, with who and when in their history, and counts once nightmill restarts, which it does by itself. Git keeps the pack's history, so its stages and flows have no versions of their own in nightmill.
- Prompts stay `repo://` paths, in each project's repository, or nightmill's own.
- Packs are for all projects; a [project group](deployment.md#project-groups) uses them as any project does.

## Documents

A stage can write a document instead of code, such as a story, a plan or an architecture decision. Later stages build on it:

```yaml
stages:
  story:
    agent: analyst
    prompt: repo://.nightmill/story.md
    delivers: docs/stories/<ticket>.md
  plan: { agent: architect, delivers: [docs/plans/<ticket>.md, docs/adr/<ticket>.md] }
  implementation: { agent: developer }
```

- **Files in the repository.** The document is committed to the ticket's branch like any other work. It is reviewed in the same pull request, at the stage's gate, and merged with the code. `<ticket>` is the ticket's part of the branch name, such as `shop-42`.
- **Only those files.** nightmill tells the agent where to write, and does not take a run that changes any other file. A path that ends in `/` is a folder, such as `architecture/`: any file in it.
- **Handed over.** The agents of later stages are told which documents the earlier stages delivered, and to read them first. So are their [agent reviews](#agent-review).
- **Approved by a human.** By the [rules](#rated-by-rules), documents under `docs/` are of low risk. If a human should always read them, give the stage `autoApprove: false`.

### Acceptance criteria

A list under a heading or line **Acceptance criteria**, in the ticket or in a document an earlier stage delivered, says when the ticket is done:

```markdown
## Acceptance criteria

1. `GET /cart` answers with the currency
2. An unknown cart answers 404
```

- **Every later stage is told them,** numbered, and to make sure each one holds.
- **The newest list counts:** that of the latest document with one, such as the story, and the ticket's only until then.
- **The [agent review](#agent-review) checks exactly them,** one by one, with evidence, and sends back what is not met. The [review page](web.md#review) shows each with its verdict.
- The story prompt, `nightmill://story`, writes them. At most 20 are taken.

### Architecture

If the repository has a [LikeC4](https://likec4.dev) model, in files ending in `.c4` or `.likec4`, nightmill shows what a ticket changes in it on the [review page](web.md#review): the elements and relations added, changed and removed, and the views that show them, drawn before and after. Where the project has [other repositories](deployment.md#several-repositories), their model files are part of the same model.

- **Any stage can change the model,** such as the implementation. Best, a stage proposes it before anything is built, and a human approves it at its gate:

  ```yaml
  stages:
    story: { agent: analyst, delivers: docs/stories/<ticket>.md }
    architecture:
      agent: architect
      prompt: repo://.nightmill/architecture.md
      delivers: [architecture/, docs/adr/<ticket>.md]
      autoApprove: false
    implementation: { agent: developer }
  ```

  The preset **Story and architecture first** sets this up, with a prompt and the C4 kinds of elements (person, software system, container, component, database) in `architecture/spec.c4`. If the gate is rejected, the comments go back to the agent, as at any gate.
- **Layouts arranged by hand** in LikeC4's editor, saved as `.likec4/<view>.likec4.snap` next to the model, are used for their views, as long as they still fit the model. Once a change adds something the layout does not show, LikeC4 would leave it out; then nightmill lays the view out automatically and says so.
- **Only the model's files are read,** and the saved layouts, never `likec4.config.*`, which can run code. A model of more than 200 files or 1 MB, layouts included, is not read.
- If the model has errors after the change, they are shown instead.
- **Drift:** a [verification](#verification) stage checks that code and model still agree.
- **Rules:** relations the model must not have, see below.

#### Architecture rules

```yaml
architecture:
  rules:
    - deny: "*.web -> kind:database"
      because: the web goes through the API
    - deny: "** -> #legacy"
      because: the old billing is being retired
    - deny: "shop.** -> payments.ledger"
      because: only the payment service writes the ledger
```

Each rule forbids relations from the elements on its left to those on its right. An element is picked by its full name, such as `shop.web`, where `*` stands for one part of the name and `**` for any number of parts (`shop.**` is `shop` and everything in it); by its kind, `kind:database`; or by a tag, `#legacy`. Rules look at the relations the model states, not at relations LikeC4 derives for the elements around them. At most 50 rules.

- **A change that breaks a rule never goes on by itself.** Each time a stage's work is published, nightmill checks the model after the change. If the change brings a forbidden relation, the work goes back to that stage with what it broke, as often as failed tests may be fixed. If it is still broken after that, the ticket stops for a human. Relations the model already had before the change do not stop it. A model that cannot be read is no breach; its errors show on the review page.
- **On the [review page](web.md#review),** nightmill itself checks the model after the change. It shows in red what the change brings that the rules forbid, and separately what the model already had before.
- **A [verification](#verification) stage** gets the rules as part of its criterion that code and model agree: neither may have a forbidden relation. If one does, the work goes back like any criterion not met.

## Questions

With `questions: true`, the agent of a stage may ask before it works, if the ticket leaves a decision open that the code does not answer either:

```yaml
stages:
  story: { agent: analyst, delivers: docs/stories/<ticket>.md, questions: true }
```

- **It asks with suggestions:** up to three questions, each with the answers it would suggest and the one it would take without an answer. What it changed before it asked is left out.
- **You answer** on [Home](web.md#home), with `nightmill answer`, or by leaving a question empty to let it decide. Its tracker gets a comment with the questions. Who may approve the stage's gate may answer.
- **The stage runs again** with the answers, as part of its assignment. Like any run, it costs money.
- **Up to three rounds** per stage (`orchestrator.maxQuestionRounds` in [`nightmill.yaml`](deployment.md#nightmillyaml)); then the agent is no longer told that it may ask. Tasks and [replays](quality.md) never ask.

Questions fit stages that decide what to build, such as a story. A stage that only carries out an approved plan rarely needs them.

## Agent review

A second agent can check a pull request before a human sees it:

```yaml
stages:
  implementation:
    agent: developer
    gate: review
    agentReview: true
```

It gets the ticket, the stage's prompt and the changes, and either approves or asks for changes. It also goes through the [acceptance criteria](#acceptance-criteria), or else what the ticket asks for, and says what is done; a criterion that is not met is a reason to ask for changes. Its findings appear as a comment on the pull request and on the [review page](web.md#review). If it asks for changes, the first agent works on them, and the review looks again. After that, the stage's gate decides as usual.

| Setting in `agentReview` | Default           | Description                                                                     |
| ------------------------ | ----------------- | ------------------------------------------------------------------------------- |
| `model`                  | the stage's model | Another model notices other things                                              |
| `prompt`                 | built in          | What to look for, as `repo://<path>`                                            |
| `agent`                  | the stage's agent | Another agent of the instance                                                   |
| `network`                | none              | Network profiles, for example to install what the tests need                    |
| `rounds`                 | `1`               | How often it may send the work back before a human looks. `0`: it only comments |

- **It does not replace your review.** The agent reads what another agent wrote, and can be wrong or misled by it. It only spares you the obvious findings.
- **If in doubt, you decide.** If it still asks for changes after the last round, or fails, the ticket waits for a human and says why, also at an `auto` gate.
- **It costs money:** each review is a run of its own, called `<stage>.review`, and counts towards the [budget](deployment.md#budgets). With `rounds: 1` a ticket takes up to four runs instead of one, retries not included.

## Gates

Every stage ends in a gate; a deploy stage has one gate per environment.

- `auto` — continue when all automatic checks pass. Has no approvers.
- `review` — wait until an approver approves; a rejection sends the ticket back with a comment.
  This is the default, so nothing continues unseen unless you say so.
- `manual` — a human does the stage; nightmill only records it.

### Gate kinds

Who may decide a gate that names no `approvers` follows from its kind: [roles](login.md#roles) decide some kinds, such as a product owner `requirements` and `verification`, a developer `code`. The kind follows from the stage:

| Stage                                                                                                                                    | Kind                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| agent stage that `delivers` only documents: under `docs/` or `architecture/`, or text and model files (`.md`, `.adoc`, `.txt`, `.c4`, …) | `architecture` if one is in `architecture/` or an `adr/` folder, otherwise `requirements` |
| agent stage that `verifies`, and test stages                                                                                             | `verification`                                                                            |
| each environment of a deploy stage                                                                                                       | `deploy`                                                                                  |
| every other agent stage, also one that delivers other files, and manual stages                                                           | `code`                                                                                    |

`gateKind` names it where the default does not fit, but only for a stage that cannot change code: one that `delivers` only documents (`requirements` or `architecture`), or a `manual` stage (`requirements`, `architecture`, `code` or `verification`). A stage that may change code stays `code`, so that only roles that approve code can merge it.

```yaml
stages:
  design: { agent: architect, delivers: docs/design/, gateKind: architecture }
  sign-off: { gate: manual, gateKind: verification }
```

The organization can set [minimum gates](deployment.md#minimum-gates) that no project goes below: `auto` gates that count as `review`, a limit for `risk.autoApprove`, no `autoMerge`. `nightmill check` lists what they change in a project.

## Risk

nightmill rates every change as low, medium or high risk, and shows the rating with its reasons in the pull request and in the inbox. With a `risk` section it also acts on it. For example, this has an agent rate each change, and approves and merges those of low and medium risk without a human:

```yaml
risk:
  assess: agent
  autoApprove: medium
  autoMerge: true
  critical: ["src/payments/**"] # always high
```

| Setting         | Default                | Meaning                                                                                                          |
| --------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `assess`        | `rules`                | Who rates: fixed `rules`, or an `agent`. For an agent also its settings: `{ agent, model, prompt }`              |
| `autoApprove`   | `none`                 | `low` or `medium`: up to this risk, nightmill approves by itself, also at `review` gates. High risk always waits |
| `autoMerge`     | `false`                | Merge what passed the last gate without a human; see [below](#merging)                                           |
| `requireChecks` | `true`                 | `false`: merge also where a pull request has no checks at all. Failed checks always stop it                      |
| `mergeMethod`   | `merge`                | Or `squash` or `rebase`. The repository has to allow it                                                          |
| `critical`      | none                   | Paths or globs that are always high risk                                                                         |
| `labels`        | none                   | Labels of tickets that make their changes at least `medium` or `high` risk; see [below](#stricter-tickets)       |
| `harmless`      | `docs/**`, `**/*.md`   | Paths or globs that do not count for the rules. `critical` and the instructions of agents count all the same     |
| `maxLines`      | `300`                  | More changed lines than this are medium risk for the rules. Tests and lock files are not counted                 |
| `approvers`     | the gate's `approvers` | Who decides about high risk, **instead of** the gate's approvers. Fewer people, not a second vote                |

- **`risk: {}`** takes all defaults. Then only `auto` gates change: they let low risk pass, and wait for a review otherwise.
- **If the risk is not known**, for example because the agent gave no rating, a human decides.
- **A stage that somebody always has to look at**, such as requirements, gets `autoApprove: false`. Documents are mostly of low risk by the rules.
- **Autonomy is earned:** if too many of the project's merged changes fail afterwards or come back, nightmill approves less and stops merging by itself until an administrator restores it; see [Earned autonomy](quality.md#earned-autonomy).

### Stricter tickets

Some tickets need more care than the project's usual way, such as a security fix in a project that merges most changes by itself. A label on the ticket in its tracker makes its changes at least as risky as `labels` says:

```yaml
risk:
  autoApprove: medium
  autoMerge: true
  labels:
    security: high # a human always decides, the risk's approvers if there are any
    data-migration: high
    customer-facing: medium # nothing is approved by itself unless autoApprove is medium
```

- **A label only raises the risk**, never lowers it, and an agent's rating cannot lower it either. The reason shows in the pull request and the inbox: "is for a ticket labelled "security"".
- **Upper and lower case do not matter.** nightmill reads the labels each time the tracker reports the ticket.
- **High risk goes to the risk's `approvers`**, if there are any, so a label can also choose who decides.
- **Whoever can take the label away** in the tracker can make the ticket ordinary again. For what must never pass without a human, also name its paths under `critical`.

The same section in [`nightmill.yaml`](deployment.md#nightmillyaml), or under Settings → **Risk**, applies to all projects of the instance. A project's `factory.yaml` can set each setting differently, for example `autoApprove: none`. Only the `critical` paths and the `labels` of both add up; where both name a label, the higher risk counts. What a project must not loosen goes into the [minimum gates](deployment.md#minimum-gates).

### Rated by an agent

With `assess: agent`, an agent reads the ticket and the change and says how risky it is and why. It runs after the [agent review](#agent-review), if there is one, as a run of its own called `<stage>.risk`. It has no network and changes nothing.

```yaml
risk:
  assess:
    model: anthropic/claude-haiku-5-5 # default: the stage's model
    prompt: repo://.nightmill/risk.md # what counts as risky here; there is a built-in one
```

It knows what the rules found, and can rate the change lower or higher. The built-in prompt always rates changes to login, permissions, secrets, personal data and the checking of input as high, even those that only add protection: whether they do what they should is for a human to say. Some findings count whatever it says: `critical` paths, the instructions of agents, and the definition of CI jobs. Otherwise a change could loosen the rules for the next one.

The agent reads what another agent wrote, and can be wrong or misled by it. So put what must never go wrong under `critical`. Each rating costs a run and counts towards the [budget](deployment.md#budgets).

### Rated by rules

By default, only fixed rules rate the diff of the whole pull request. The most serious finding counts:

| Risk   | The change                                                                                                                                                                               |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| high   | is in a `critical` path                                                                                                                                                                  |
| high   | touches what instructs agents: `factory.yaml`, `.nightmill/` (but not its tickets), `.claude/`, `CLAUDE.md`, `AGENTS.md`, and the files named under `principles`, `prompt` and `sandbox` |
| high   | touches database migrations or the definition of CI jobs                                                                                                                                 |
| high   | touches files named after login, permissions or secrets, such as `src/auth/session.ts`                                                                                                   |
| medium | touches dependencies, or how the software is built or run (Dockerfile, Compose, Makefile, Terraform)                                                                                     |
| medium | deletes or shortens tests, or changes code without adding to any test                                                                                                                    |
| medium | is larger than `maxLines`                                                                                                                                                                |
| low    | does none of this                                                                                                                                                                        |

The rules go by names. A security-relevant file with an ordinary name looks ordinary to them, so list such paths under `critical`.

### Merging

With `autoMerge`, nightmill merges its own pull request once the last gate let it pass without a human. What a human approves, a human merges: also if tests, a verification or deployments pass by themselves after that approval. Work published after it, such as the next agent stage's, counts anew.

- **It waits for the checks** of the pull request, up to three hours. If one fails, or there are none, a human decides. `requireChecks: false` is for repositories without CI.
- **It merges only the commit that was rated.** If there are new commits, a human decides.
- **Merge conflicts the agent resolves.** If the pull request conflicts with its target branch, the stage runs again: the agent merges that branch into its own and resolves the conflicts. The same goes for its pull requests in the project's [other repositories](deployment.md#changing-several-repositories), which are checked before any is merged. The result is published, reviewed and rated again, and merged by itself only if its risk is still low enough. After two such runs (`orchestrator.maxConflictRounds` in [`nightmill.yaml`](deployment.md#nightmillyaml)), a human decides.
- **Until then you can stop it:** request changes in a review, or cancel the ticket.
- **The repository's own rules apply.** If they ask for an approving review, GitHub refuses, and the ticket waits for a human with GitHub's reason. nightmill cannot approve its own pull requests there.
- **Otherwise a person merges.** Without `autoMerge`, or once a person approved, the ticket waits as **Ready to merge** after its last stage, and is done when its pull request is merged. Until then, changes requested in a review still send it back; a closed pull request cancels it.
- **Pull requests of others**, which a [task](tasks.md#pull-requests) works on, are never merged.
- The GitHub App needs [two more permissions](scm-github.md) to read checks.

### Merging at a stage

Without a `merge` stage, the merge comes after the last stage, as above. A stage with `kind: merge` puts it where you want it, so that stages can follow the merge:

```yaml
stages:
  implementation: { agent: developer }
  ship: { kind: merge }
  announce: { kind: notify, to: releases, message: It is in main. }
  release-check: { gate: manual }
```

- **When the ticket gets there**, nightmill merges by itself where `risk.autoMerge` lets it and no person approved the work, as above; otherwise it waits as **Ready to merge** for a person. With nothing to merge, the ticket goes on at once.
- **Once the pull request is merged**, by nightmill or a person, the stages after the merge stage begin; stages before it that were not done yet are left out. The ticket is done at the end of its stages.
- **A review that requests changes** while it waits sends the work back to the last agent stage before the merge, with the review's comments.
- **Merge conflicts** go to that agent stage too, which merges the target branch into its own, as above; after `orchestrator.maxConflictRounds` such runs, a person decides.
- **Stages after the merge** work from the default branch, with the merge in it: tests and deployments run there.
- **Stages that change files after a merge** open a **follow-up pull request** of the same ticket, on the branch `<branch>-follow-up` (and `-follow-up-2`, … after further merges), titled like the ticket with "(follow-up)". The next `merge` stage merges it, as above. So after the last `merge` stage come only stages that change nothing: `notify`, tests, deployments and stages a person does.
- Only the pull request that the last `merge` stage merges closes the tracker's issue: the stages before still read it.

### Edges

Stages follow each other in the order they are listed. `edges` leads the ticket elsewhere: to a stage only some changes need, around one, or back to another stage with failed work.

```yaml
stages:
  implementation: { agent: developer }
  tests: { suites: [unit] }
  api-docs: { agent: writer }
  merge: { kind: merge }
  publish-api: { uses: org://publish-openapi }
  announce: { kind: notify, to: [releases] }
edges:
  - { from: tests, to: api-docs, when: { paths: ["api/**"] } }
  - tests -> merge
  - { from: merge, to: publish-api, when: { paths: ["api/**"] } }
  - merge -> announce
  - { from: tests, to: implementation, on: failed }
```

- An edge is `<from> -> <to>`, or `{ from, to, on, when }`. `start` and `end` are the flow's own ends, so no stage can be called so when there are `edges`.
- `on: passed` (the default) is where the ticket goes once the stage passed; `on: failed` is where failed work goes back to, an agent stage that does the work, as [`onFail.sendBackTo`](#when-a-stage-fails) says for one stage.
- A stage's edges are tried in order: the first whose [`when`](#conditions) holds, or is not known, is taken. All but the last need a `when`. A stage with no edge of its own, or only edges with a `when` of which none holds, goes on to the next one listed, and the last one listed to the end.
- nightmill checks the flow as a whole: every stage can be reached, every stage leads to the end, no way leads round without a `when` on it, and after the last merge on a way come only stages that change nothing (`notify`, tests, deployments, stages a person does).
- A ticket keeps the flow it started with. Stages its way leads past show as skipped.
- Stages the organization [requires](deployment.md#minimum-gates) come right after the last stage that changes code in the list; the edges that went on from that stage go on from them.

#### Stages side by side

Checks that change nothing can run at once. An edge to a list starts them together; an edge from the same list goes on once they are through:

```yaml
edges:
  - implementation -> [tests, security, accessibility]
  - "[tests, security, accessibility] -> sign-off"
  - { from: [lint, docs-check], to: merge, join: any }
```

- Quote an edge that starts with a list: YAML reads `[` at the start of an item as a list of its own. Or write `{ from: [a, b], to: c }`.
- Only tests stages, [checks](#checks) and agent stages that [verify](#verification), such as the [built-in stages](#built-in-stages), run side by side, each with an `auto` gate and no `when` (put the condition on the edge to the group). They change nothing, so no two agents ever push to the branch at once.
- The same stages make one group, whatever order they are named in. A stage runs in one group only, and edges lead to and from the group, not its stages.
- `join: all` (the default) goes on once all of them passed; `join: any` once one did. A stage that fails sends the work back as it would alone (its `onFail`, or the last agent stage before it that does the work), and the others stop; with `join: any`, only once none of them can pass any more.
- A run that could not start, such as while the project runs as many as it may, starts again once another stage of the group is through; only when nothing runs any more does the ticket wait. An agent's run that failed holds the ticket for a person. A retry runs the stages of the group that have not passed.
- With `join: any`, a stage the organization [requires](deployment.md#minimum-gates) does not count as passed: it has to be on the way in another place.
- The ticket's page shows each stage of the group with its own progress.

### Conditions

`when` decides whether a stage runs. Where its condition does not hold, the ticket leaves the stage out, and its steps say why:

```yaml
payments-review:
  kind: review
  prompt: repo://.nightmill/pci.md
  when:
    paths: ["payments/**", "billing/**"]
    any:
      - labels: [pci]
      - risk: { atLeast: medium }
```

- `paths`: some file the ticket changed matches one of these paths or globs. What it changed counts from its first publication on, follow-ups included.
- `labels`: the ticket has one of these labels, as its tracker has them now; case does not matter. Whoever may edit the ticket in the tracker may change them: to leave out a stage that protects you, such as a security review, test the changed `paths` or the `risk` rather than a label, or have the label add a stage rather than take one away.
- `risk`: the rated risk is within `atLeast` and `atMost`. In a flow with such a condition, the rating goes along with the ticket until its code changes again.
- `any`, `all`, `not` combine conditions. All fields of one condition have to hold.
- **When in doubt, the stage runs.** A fact nightmill does not know makes the condition unknown, not false: the files of a change of more than 100 files, or of one that changes the project's other repositories too, or a risk that is not rated yet. A stage is left out only when its condition surely does not hold.
- A stage before anything was published sees no changed files.

Conditions are data: they cannot run anything.

### When a stage fails

Failed tests, a verification or [built-in stage](#built-in-stages) that finds problems, an agent review that asks for changes, and people who reject at an approval or merge stage send the work back to the last agent stage before it that does the work. `onFail` changes that:

```yaml
tests: { suites: [unit, e2e], onFail: { sendBackTo: implementation, rounds: 2 } }
pci: { kind: review, onFail: { block: true } }
```

- `sendBackTo`: an agent stage before it that does the work, such as the specification instead of the implementation.
- `block: true`: no stage gets the work back; a person decides.
- `rounds`: how often it may send the work back before a person decides; at most what the instance allows (`orchestrator.maxTestRounds` for tests and checks, `orchestrator.maxReworkRounds` for rejections). A `review` stage says this in its own `rounds`.
- A ticket keeps where its stages send failed work from when it started.

`limits.timeout` cuts the runs of an agent, tests or review stage short, in minutes; the instance's run timeout stays the longest.

### Reviewing at a stage

`agentReview` has a second agent look at a stage's work before its gate. A stage with `kind: review` does the same as a stage of its own, so that one review can look at the work of several stages, or come after the tests:

```yaml
stages:
  implementation: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
  security: { kind: review, model: smart, prompt: repo://.nightmill/security.md, rounds: 2 }
```

- It reviews what the ticket published so far, as the agent stage before it works, with its own `agent`, `model`, `prompt` (`repo://<path>`) and `network` where it names them. It changes nothing. With nothing published, the ticket goes on.
- **It passes when the agent approves.** Otherwise the work goes back to the agent stage before it, with the comments, up to `rounds` times (default 1); then a person decides: approving goes on, requesting changes sends it back once more.
- If the agent gives no verdict, a person decides as well.
- It comes after a stage an agent works in.

### Rating and approving at stages

Without these stages, each stage rates and approves its own work at its gate, as above. A `risk` and an `approval` stage put both where you want them:

```yaml
risk: { assess: { model: fast }, autoApprove: low, autoMerge: true }
stages:
  implementation: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
  rate: { kind: risk }
  approve: { kind: approval, approvers: [role:lead] }
  ship: { kind: merge }
```

- **`kind: risk`** rates the change so far. The rules of `risk` rate every change as it is published; with `risk.assess`, the agent rates it at this stage, reading the work as the agent stage before it did, and the stages before it no longer ask it. It always passes. If the agent gives no rating, a person decides how to go on.
- **`kind: approval`** waits until a person approves: its `approvers`, or those whose roles decide its `gateKind` (`code` by default; or `requirements`, `architecture`). Where `risk.autoApprove` lets changes of the rated risk pass, it passes by itself; `autoApprove: false` has people approve, however low the risk. A high risk always waits for a person, and for `risk.approvers` if you named them.
- **Four eyes: `approvals: 2`** (up to 5) has that many different people approve, such as `approve: { kind: approval, approvals: 2, approvers: [role:lead] }`. Nobody who took the ticket over and changed it by hand counts, and the stage never passes by itself, whatever the risk. Each approval is kept until there are enough; the ticket shows "1 of 2 approvals". Only approvals in nightmill count there (the web interface, the command line, assistants), by account: an approval on the pull request could come from the same person again. A request for changes on the pull request still sends the work back.
- **Requesting changes** at an approval stage sends the work back to the agent stage before it, with the comments. The new work is rated anew.
- **In such a flow, `auto` gates only go on.** Where the flow has a `risk` or `approval` stage, those decide on the risk: an agent stage's `gate: auto` no longer waits for a person when the risk is too high. The rating goes along with the ticket until its code changes again.
- What a person approved, a person merges, as above.

### Telling channels

A stage with `kind: notify` tells [notification channels](deployment.md#notifications) that the ticket got there, and the ticket goes on at once:

```yaml
announce: { kind: notify, to: [releases, ops], message: The change is in main. }
```

- `to` names channels as `notifications` in `nightmill.yaml` does. Only channels that may hear about the project get it (their `projects`); their `events` do not matter here.
- `message` is what it says, up to 500 characters; without it, only where the ticket is.
- A chat gets a line with the project, the ticket and the message, and a link to the ticket; a webhook gets `event: stage.reached` (see [Notifications](deployment.md#notifications)).
- A channel that cannot be reached is logged; the ticket goes on anyway.

### Following the pull request

A review that requests changes always sends the work back to the agent. While the pull request of an agent's stage waits, for a review or as **Ready to merge**, `pullRequest` lets two more things do that:

```yaml
pullRequest:
  failedChecks: true # the agent gets which checks failed
  comments: true # "/nightmill <what to change>" from someone who may approve
```

- **`failedChecks`:** once a check of the pull request fails, the agent gets which ones failed, with their summary and link, and fixes them. Once for each commit it pushed: if the new commit fails too, it goes back again, up to the stage's rework rounds; then a person decides.
- **`comments`:** a comment on the pull request that starts with `/nightmill`, such as `/nightmill Return 204 here.`, sends the rest of the comment to the agent. Only from people who may approve the gate: its approvers, or, without them, everyone who may write to the repository. Other comments change nothing. Each comment counts once.
- Both count as a rejection at the gate, as a review would, and as rework rounds.

### Ways of working

The project's settings in the web interface offer three ways of working, the same a [new project](web.md#projects) chooses from. Each sets the gates of its stages to `review` and these settings; manual stages and the gates of deploy environments stay as they are:

| Way                                     | `risk.autoApprove` | `risk.autoMerge` |
| --------------------------------------- | ------------------ | ---------------- |
| Every change waits for me               | `none`             | `false`          |
| Small changes merge by themselves       | `low`              | `true`           |
| Low and medium risk merge by themselves | `medium`           | `true`           |

Other settings are the project's own way, which the web interface shows as such.

## Principles

Principles are guidelines every agent of the project reads before it works: how you write code, what is never allowed. They come from two places:

- **The repository:** `repo://docs/principles/*.md`, reviewed and changed like code. A [`learn` task](tasks.md) improves these from review feedback.
- **The organization's policies:** principles an administrator keeps under Policies, for all projects or for a [project group](deployment.md#project-groups). A **required** one goes to every project it is for, whatever its `factory.yaml` says. The others a project takes by name, `org://security`, or all at once with `extends: org://defaults`.

```yaml
extends: org://defaults # all of the policies
principles:
  - repo://docs/principles/*.md
  - org://api-style # one of the policies, without extends
```

A principle that does not exist, in the repository or in the policies, stops the project with a message, rather than being skipped. The policies' principles are given to the agent as files outside the repository, so they are never committed. See [the policies](deployment.md#company-policies).

## Skills

Skills are instructions for a kind of work, such as writing release notes or a database migration. The agent reads a skill's description and uses the skill when it fits the work at hand. Skills in the repository's own `.claude/skills` work as they are. The organization's policies adds its own: a **required** one is in every project; a project takes the others by name, or all of them with `extends: org://defaults`.

```yaml
skills: [org://release-notes]
```

Claude Code gets them as personal skills, in `~/.claude/skills` of its sandbox, outside the repository. A skill that the policies do not have stops the project with a message.

## Large repositories

In a repository with a long history, every run starts by copying all of it into its sandbox. `history` cuts it, as a shallow clone does:

```yaml
history: 50 # commits of history each run gets
```

- **The files are all there,** at the commit the run starts from; only older commits are left out. An agent that runs `git log` or `git blame` sees as far back as `history` reaches.
- **Merges get what they need:** a run that has to resolve a conflict with the branch it goes into gets the whole history if the two meet further back than that.
- **The results are the same:** what a run commits goes back to the pull request as usual; nightmill's own copy of the repository keeps the whole history.
- The other repositories of a project come along with the same depth.

Without `history`, runs get the whole history, as before.

## Validation

nightmill reports errors with their position, like a compiler:

```
factory.yaml:9:11 stages.architecture.gate: Invalid option: expected one of "auto"|"review"|"manual"
factory.yaml:10:5 stages.architecture.aprovers: unknown field
```

Validation runs in two passes: first the structure, then the rules across fields. A file with
typos may therefore show more errors once those are fixed.

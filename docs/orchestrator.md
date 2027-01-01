# Orchestrator

The orchestrator moves a ticket through the stages of its `factory.yaml`. Its
rules are one pure function in `@nightmill/core`:

```ts
decide(config, state, event) → { state, commands }
```

No I/O, clock or ids: the same history always gives the same state, so every
transition is tested directly, and a ticket's state can be rebuilt from its
events (`replay`) after a crash.

**The flow.** Which stage comes after which, and where tests and checks send
work back, is the ticket's flow: a graph from its start to its end. A
`stages:` list is a flow in which each stage passes to the next one, and tests
and verifications send work back to the last agent stage before them that does
the work.

## A stage

| Phase        | Ticket status | Means                                                                                                                                                             |
| ------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running`    | `running`     | A run of the stage is queued or executing                                                                                                                         |
| `publishing` | `running`     | The run's branch is pushed, its change request opened or updated                                                                                                  |
| `reviewing`  | `running`     | An agent reviews what was published, if the stage has `agentReview`                                                                                               |
| `assessing`  | `running`     | An agent rates the risk, if the project has `risk.assess`                                                                                                         |
| `gate`       | `waiting`     | Waiting for the gate; `auto` gates pass at once                                                                                                                   |
| `merging`    | `running`     | All gates passed without a human; nightmill merges once the checks have passed                                                                                    |
| `merge`      | `waiting`     | Every stage passed, and nightmill does not merge: a person merges the pull request, and the ticket is done then. Changes requested in a review still send it back |
| `question`   | `waiting`     | The agent asked before it worked; waiting for answers                                                                                                             |
| `manual`     | `waiting`     | A human does the stage, then approves it                                                                                                                          |
| `blocked`    | `waiting`     | Something failed; a human retries or cancels                                                                                                                      |
| `taken`      | `waiting`     | A developer works on the branch by hand; nightmill waits until they give it back                                                                                  |

```
            run.succeeded           change.published
  running ───────────────▶ publishing ───────────────▶ gate ── approved ──▶ next stage / merge
     ▲  │                                                │
     │  └─ run.failed: again, up to maxAttempts,         └─ rejected: the same stage again,
     │     then blocked                                     with the review comments
     └──────────────────────────────────────────────────────── (up to maxReworkRounds)
```

- **[Risk](factory-yaml.md#risk):** in a project with a `risk` section, a gate passes by itself if the published change is not too risky, and waits for a human otherwise. An agent may rate the risk, as a run of `<stage>.risk`.
- **With `risk.autoMerge`**, a change that passed the last gate that way is merged. If that does not work (`change.merge_failed`), it goes back to the gate for a human.
  If it conflicts with the target branch (`change.merge_failed` with `conflict`), the stage runs again instead, on the same branch: the run gets that branch as the tag `nightmill/target/<branch>` and is told to merge it and resolve the conflicts. Its result goes through review, rating and gate like any other. After `maxConflictRounds` (default 2) such rounds, a human decides.
- **Changes requested** send the stage back with the review comments: a new
  run on the same branch, which updates the same change request. After
  `maxReworkRounds` (default 3) the ticket stays at the gate for a human.
- **An [agent review](factory-yaml.md#agent-review)** runs after each publication, as a run of `<stage>.review` with
  the number of the run it looks at. It may send the stage back `rounds` times; a human's request for changes
  starts the count again. If it still asks for changes then, or fails, a human decides, also at an `auto` gate.
- **[Questions](factory-yaml.md#questions):** in a stage with `questions: true`, the agent may end a run with questions instead of work (`run.asked`). The ticket waits in `question`; the answers (`questions.answered`) start the stage again, with them as feedback. Runs tell the agent that it may ask only until it has asked `maxQuestionRounds` times (default 3) in the stage; after that, questions in its answer are not read, and the run counts like any other. A rework sent by a human starts the count again. Replays and unattended pipelines never wait for answers.
- **A failed run** is tried again up to `maxAttempts` (default 2) per round,
  then the ticket is blocked. A retry by a human runs the stage again; if publishing
  failed, it only publishes again.
- **Every run of a round** gets the review comments that started it, also when
  it is tried again.
- **A run with nothing to do** (`run.succeeded` with `unchanged`) ends the
  stage at once, without a publication or gate. Only [tasks](tasks.md) may do
  that; for a ticket it is a failed run.
- **A ticket made by a task** has that task as its only stage. If that is a
  command, a failed run blocks it at once: the answer would be the same again.
- **Taking over** (`ticket.taken`): whoever may decide a stage in which an agent writes the code may take
  its branch over, once the agent's work is over: at the gate, blocked, or when it asks. The ticket waits in
  `taken`; nothing is decided, retried or answered meanwhile. Giving it back (`ticket.given_back`) starts a
  new run of the stage from the branch as the developer left it, with their message as feedback; it does not
  count as a rework round. Its work is published, reviewed and decided at the gate like any other. If the run
  changes nothing more, the developer's commits are its result: a run whose branch moved since nightmill
  published it never ends as "changed nothing".
- **A held run** (`run.held`) did not fail but may not start yet, because the
  project's budget is used up. The ticket is `blocked`, marked as `held`; it
  does not count as a try, and the factory retries it once there is budget.
- **A merged change request** ends the ticket as done; a closed one cancels
  it. Cancelling stops the active run.
- **Test stages** run their suites as one command at the ticket's branch
  (`tests.run` in the configuration). Passed, the gate decides; failed, the
  work goes back to the last agent stage before them, with the end of the
  output as feedback, up to `maxTestRounds` times (default 2); then the stage is
  blocked. Without a command for each suite, a human runs them. **Deploy
  stages** are not automated yet; they wait for a human, who approves them.
- **Runs are numbered per stage** (`attempt`), across rework rounds and stages
  sent back to (`attempts` keeps the last number of each stage left), so every
  run has its own number. Events of earlier runs are ignored, as is anything
  that does not apply in the current state.
- Every change of status or stage is reported to the tracker.

## Events and commands

| Event                                       | From                                                    |
| ------------------------------------------- | ------------------------------------------------------- |
| `ticket.imported`                           | The tracker                                             |
| `run.succeeded`, `run.failed`               | The runner                                              |
| `run.held`                                  | The factory, when the budget is used up                 |
| `run.asked`                                 | The factory, when the agent asked instead of working    |
| `questions.answered`                        | A human in nightmill                                    |
| `change.published`, `change.publish_failed` | Pushing and the change request                          |
| `gate.decided`                              | A review in the change request, or a human in nightmill |
| `change.merge_failed`                       | The factory, when it may not merge by itself            |
| `change.merged`, `change.closed`            | The SCM host                                            |
| `ticket.retried`, `ticket.cancelled`        | A human; `ticket.retried` also the factory              |

| Command      | Does                                                         |
| ------------ | ------------------------------------------------------------ |
| `start-run`  | Starts a run of the stage, with review comments to address   |
| `cancel-run` | Stops the active run                                         |
| `publish`    | Pushes the run's branch, opens or updates the change request |
| `report`     | Tells the tracker the ticket's status and stage              |

## Evidence packages

Each ticket has an evidence package: one record of how its change came to be and who let it through, to keep with the change for audits. It is on the ticket page (**Evidence**), at `GET /api/v1/tickets/:id/evidence`, and from `nightmill evidence <ticket>`. It holds:

- the ticket, and the change request as last published: its commit, base, branch and the paths it changes, also in the project's other repositories;
- the policy, as the ticket's last run started: each stage with its kind, gate and approvers, the [protected paths](factory-yaml.md#protected-acceptance-tests), the repositories hidden from agents, up to which risk nothing waits for a person, what the organization's [library](deployment.md#minimum-gates) changed in the project (with any [exception](deployment.md#exceptions) that counted), and `configHash`, the SHA-256 of the whole configuration that counted. Each run keeps it as it starts, so a later change of `factory.yaml` or the library does not change the record; `changedDuringTicket` says whether an earlier run of the ticket worked under another configuration. Tickets whose runs are older than this get the configuration as it is when the package is made, with `recorded: null`;
- the latest risk rating with its reasons, the acceptance criteria as last verified (each with how it is known and its tests), and breaches of the architecture rules;
- what the reviewing and verifying agents decided, and what people decided: approvals and change requests with their comments, answers, takeovers, retries, merges and cancellations, each with who and when;
- every run with its status, agent, model, tokens, cost, times, recordings, and a SHA-256 of the instructions the agent got, to tell versions of a prompt apart. It does not hold the runs' output: a failed run's output may be [protected tests](factory-yaml.md#protected-acceptance-tests).

**Signed.** nightmill signs the package with Ed25519, over the record without `signature` as canonical JSON (keys sorted, no spaces). The key is derived from the instance's secrets key (`secrets/server/secrets_key`), so it stays the same for as long as that key does; `keyId` names it. `GET /api/v1/evidence/key` gives its public key, and `nightmill evidence --check <file>` checks a kept package against it. Without a secrets key, packages are not signed (`signature: null`).

**On the pull request.** With `evidence: { comment: true }` in `factory.yaml`, nightmill comments on the ticket's pull request once the ticket is done, after the merge and any deploys after it. The comment sums the package up (risk, acceptance criteria met, agent reviews, who decided what, runs, models and cost) and holds the signed package as JSON, which `nightmill evidence --check` takes once saved as a file. A package too large for a comment is only linked. It is off by default: the comment shows everyone who can read the repository the policy, the people who decided, the models and the costs. nightmill posts it once; if the code host refuses it, the server log says so, and the package is still on the ticket.

## Persistence and the job queue

The engine (`@nightmill/server`) stores tickets in Postgres and carries out
commands with [Graphile Worker](https://worker.graphile.org), a job queue in
the same database.

- **One transaction per event.** The event goes into the ticket's history
  (`ticket_events`), together with the state after it; the ticket's status and
  stage are updated; and a job is queued for every command. After a crash,
  either all of it happened or none of it.
- **The state comes from the history.** The current state is the one stored
  with the ticket's last event, so a later change to `factory.yaml` does not
  rewrite how earlier events were read. `replay` rebuilds it from the events
  as a check.
- **A ticket keeps its flow.** When it starts, the order of its stages is stored
  with it (`ticket_flows`, never changed), and it goes on in that order: stages
  added to `factory.yaml` or moved since then count from the next ticket on.
  What each stage does, such as its agent, prompt or gate, is read as it is now,
  and so are the company's policies. If the flow leads to a stage that is no
  longer there, the ticket waits for a person, with why. Tickets that started
  before 0.12 follow their project's stages as they are.
- **Events are serialized per ticket** by a row lock on the ticket.
- **Events that do not apply** are recorded too, with the reason, and change
  nothing.
- **Jobs are tried again** with backoff when a handler fails (`start-run` 3
  times, the others 5). A run or publication that fails for good becomes
  `run.failed` or `change.publish_failed`, so the ticket never hangs. A newer
  `report` replaces one that was not sent yet.
- **At most `runSlots` runs** (default 4) are worked on at once; the others wait
  in the queue without holding up publications and reports.
- **Crash recovery, on any server:** each server's job workers give a sign of
  life every 15 seconds (`server_workers`). Started with `recover`, the engine
  gives the jobs of a worker that has been quiet for 90 seconds to another one,
  on whichever server, without counting the interrupted try. A server that
  stops on purpose hands its jobs on at once. One server at a time does this,
  under an advisory lock; several servers may share the queue.

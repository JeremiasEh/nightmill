# The factory: from ticket to pull request

The [orchestrator](orchestrator.md) decides what happens to a ticket. The factory (`Factory` in `@nightmill/server`) carries it out, connecting:

- the git copy of each repository ([`@nightmill/git`](scm-github.md#the-git-mirror));
- the [runner](runner.md), on Docker or on [Kubernetes](kubernetes-runner.md);
- the SCM host, such as [GitHub](scm-github.md), [GitLab](scm-gitlab.md) or [Bitbucket](scm-bitbucket.md);
- the tracker.

```
tracker ──poll──▶ ticket.imported
                      │
                      ▼
 start-run:  sync the copy ─▶ bundle (branch at its base) ─▶ runner ─▶ result bundle
                                                                          │ checked
                      ┌───────────────────────────────────────────────────┘
                      ▼
 publish:    push (never forced) ─▶ open the pull request, or comment on it
                      │
                      ▼
 gate:       poll reviews ─▶ approved: next stage / done
                          └▶ changes requested: start-run again, with the comments
```

## Runs

- **Budget first:** if the project's [budget](deployment.md#budgets) is used up, the run is held before anything is prepared. Every minute the factory checks whether held tickets can go on.
- **The branch** is `nightmill/<ticket id>`.
  - The first run starts from the default branch.
  - A rework run starts from the branch as the pull request shows it, so its commits come on top of the reviewed ones.
- **The run gets:**
  - a bundle of that branch;
  - the ticket's title and description, plus the file the stage's `prompt` names (or a default text). The file is read from the default branch, so a run cannot change the instructions of the next one;
  - the project's principles, with globs expanded to the files in the repository;
  - on rework, the review comments;
  - the [documents](factory-yaml.md#documents) the stage is to write, and those earlier stages of the ticket wrote.

  It can reach the model provider of its stage and the hosts behind the stage's `network` profiles, and nothing else.
- **A run succeeds when all of these hold:**
  - the agent exits with code 0 and reports success;
  - it leaves a result;
  - the result passes the checks of the git copy: only its branch, verified objects, building on the run's start;
  - it changes at least one file. A [task](tasks.md) may also find nothing to do;
  - a stage that [delivers documents](factory-yaml.md#documents) changes no other file;
  - a run that is to [resolve merge conflicts](factory-yaml.md#merging) has merged the target branch. Then a merge commit is enough, even if it changes no file.

  Anything else is a failed run, with the reason recorded. The orchestrator tries again or blocks the ticket.
- **Recorded per run** in `runs`: tokens, cost, start commit and result commit. Tokens and cost are the higher of what the agent reports and what the [egress proxy counted](egress.md#counting-tokens).
- **After a restart**, each step finds what was done already:
  - A run that already finished reports its outcome again.
  - A run still going is followed again, if the runner supports it (the runner service does).
  - A publication whose commit was pushed already does not push again.

## Publishing

- The result is pushed to the branch without force. If someone else pushed to it meanwhile, the push fails and the ticket is blocked with the reason, instead of overwriting their work.
- **The first publication** opens a pull request. Its title is the ticket's title; its body links the ticket, gives the agent's summary and says how to work with nightmill.
- **A rework** updates the same pull request: the push adds the commits, and a comment says which run did it.

## Reviews

Every minute, the factory imports new tickets from each project's tracker. It also reads the pull requests of tickets that wait at a review gate:

- **Merged:** the ticket is done. **Closed:** the ticket is cancelled.
- **Only reviews of the commit nightmill pushed count**, so a round's reviews never decide the next round.
- **Only people who may decide count:** the gate's `approvers` if it names them, otherwise everyone with write access to the repository. Anyone can review on a public repository; a stranger's review neither decides nor reaches the agent.
- **The latest approval or request for changes decides.**
- **On a request for changes**, the stage runs again with feedback. The feedback is the deciding review's text and the comments of others who may write or decide, made on the commit up to it, each with its file and line.
- **Plain comments** decide nothing.
- **A pull request that nightmill [merges by itself](factory-yaml.md#merging)** is looked at in the same way until its checks have passed, so a request for changes still stops it.

The orchestrator limits rework rounds (`maxReworkRounds`). After the last one, the ticket waits at the gate for a human.

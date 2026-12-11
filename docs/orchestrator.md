# Orchestrator

The orchestrator moves a ticket through the stages of its `factory.yaml`. Its
rules are one pure function in `@nightmill/core`:

```ts
decide(config, state, event) → { state, commands }
```

No I/O, clock or ids: the same history always gives the same state, so every
transition is tested directly, and a ticket's state can be rebuilt from its
events (`replay`) after a crash.

## A stage

| Phase        | Ticket status | Means                                                            |
| ------------ | ------------- | ---------------------------------------------------------------- |
| `running`    | `running`     | A run of the stage is queued or executing                        |
| `publishing` | `running`     | The run's branch is pushed, its change request opened or updated |
| `gate`       | `waiting`     | Waiting for the gate; `auto` gates pass at once                  |
| `manual`     | `waiting`     | A human does the stage, then approves it                         |
| `blocked`    | `waiting`     | Something failed; a human retries or cancels                     |

```
            run.succeeded           change.published
  running ───────────────▶ publishing ───────────────▶ gate ── approved ──▶ next stage / done
     ▲  │                                                │
     │  └─ run.failed: again, up to maxAttempts,         └─ rejected: the same stage again,
     │     then blocked                                     with the review comments
     └──────────────────────────────────────────────────────── (up to maxReworkRounds)
```

- **Changes requested** send the stage back with the review comments: a new
  run on the same branch, which updates the same change request. After
  `maxReworkRounds` (default 3) the ticket stays at the gate for a human.
- **A failed run** is tried again up to `maxAttempts` (default 2), then the
  ticket is blocked. A retry by a human runs the stage again; if publishing
  failed, it only publishes again.
- **A merged change request** ends the ticket as done; a closed one cancels
  it. Cancelling stops the active run.
- **Test and deploy stages** are not automated yet; they wait for a human, who
  approves them.
- **Events of earlier runs** (by stage and attempt) are ignored, as is
  anything that does not apply in the current state.
- Every change of status or stage is reported to the tracker.

## Events and commands

| Event                                       | From                                                    |
| ------------------------------------------- | ------------------------------------------------------- |
| `ticket.imported`                           | The tracker                                             |
| `run.succeeded`, `run.failed`               | The runner                                              |
| `change.published`, `change.publish-failed` | Pushing and the change request                          |
| `gate.decided`                              | A review in the change request, or a human in nightmill |
| `change.merged`, `change.closed`            | The SCM host                                            |
| `ticket.retried`, `ticket.cancelled`        | A human                                                 |

| Command      | Does                                                         |
| ------------ | ------------------------------------------------------------ |
| `start-run`  | Starts a run of the stage, with review comments to address   |
| `cancel-run` | Stops the active run                                         |
| `publish`    | Pushes the run's branch, opens or updates the change request |
| `report`     | Tells the tracker the ticket's status and stage              |

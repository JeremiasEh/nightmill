# Data model

nightmill keeps its run state in Postgres. Everything a human reviews (specs, ADRs, architecture
model, `factory.yaml`) lives in Git instead; the database only points to it.

## Vocabulary

Seven terms carry the system. Each has exactly one meaning, in code, UI and docs. The closed sets
(statuses, gate modes, ...) are defined once in `@nightmill/core` and reused by the schema.

| Term         | Meaning                                                                 | Table                      |
| ------------ | ----------------------------------------------------------------------- | -------------------------- |
| Organization | Tenant with its own users, roles, principles and model access           | `organizations`            |
| Project      | One or more repositories with a `factory.yaml`                          | `projects`, `repositories` |
| Ticket       | A unit of work, mirrored from a tracker                                 | `tickets`                  |
| Stage        | A pipeline step from `factory.yaml` (agent, prompt, model, tools, gate) | — (stage name)             |
| Gate         | The checkpoint after a stage: `auto`, `review` or `manual`              | `gate_decisions`           |
| Run          | One execution of a stage for a ticket, with usage and cost              | `runs`                     |
| Artifact     | A result of a stage, stored in the repo or in object storage            | `artifacts`                |

Stages are not stored as rows: they are defined in `factory.yaml` and referenced by name.

## Tables

```
organizations ─┬─ memberships ── users ─┬─ user_passwords
               │                        └─ sessions
               └─ projects ─┬─ repositories
                            ├─ tasks
                            └─ tickets ─┬─ runs ─┐
                                        ├─ ticket_events   (may reference a run)
                                        ├─ gate_decisions  (may reference a run)
                                        └─ artifacts       (may reference a run)
```

- **`user_passwords`**, **`sessions`** — local accounts and their logins. Only hashes are stored,
  of passwords (scrypt) and of session tokens (SHA-256).
- **`tickets`** — `status` is the overall state (`open`, `running`, `waiting`, `done`,
  `cancelled`); `current_stage` is the stage name. A tracker ticket is imported once per project.
  Tickets made by a [task](tasks.md) name it in `task`, with `tasks` as their tracker, and the event behind them in `cause`. Tickets that [repeat a run](quality.md) say which and how in `replay`, with `replays` as their tracker.
- **`tasks`** — until when each task's schedule was looked at, which commits, tags and pull requests it has `seen`, and the `problem` that keeps it from looking. What tasks do is in `factory.yaml`.
- **`runs`** — a retry or rework round is a new run with the next `attempt`. Token
  usage and cost (`cost_microusd`, millionths of a US dollar) are recorded per run, as are the
  commit it started from (`base_commit`) and the commit it produced (`result_commit`).
  `input` is what the agent was told, so that the run can be repeated.
- **`ticket_events`** — the append-only history of a ticket. Audit, crash recovery and reporting
  read from here. Event types are dotted names such as `ticket.imported` or `gate.decided`.
- **`audit_events`** — the append-only audit log of the instance: who added, changed or removed
  an account, stored settings, set or removed a secret or the model credential. Never a value of
  a secret or a password. In the same transaction, or the same statement, as the change. A
  trigger gives each entry `seq` and `hash` (SHA-256 over the hash before it and the entry, by
  `nightmill_audit_digest`), one entry at a time, so the log is a hash chain.
- **`gate_decisions`** — `approved` or `rejected`, with an optional comment. `auto` gates are
  decided by nightmill (no user); `review` and `manual` gates always name the deciding user.

## Rules the database enforces

- **Tenant isolation.** Every tenant-owned row carries `org_id`, and child rows reference their
  parent through a foreign key that includes `org_id`. A row can never point into another
  organization, and an event, gate decision or artifact can only reference a run of its own ticket.
- **Append-only history.** Triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on `ticket_events`
  and `audit_events`.
- **Nothing cascades.** Tickets are closed, not deleted.
- **Consistency checks** on slugs, event type format, non-negative usage, run timestamps and
  content hashes.

## Migrations

The schema is defined with Drizzle in `packages/db/src/schema.ts`; SQL migrations are generated
into `packages/db/migrations` and committed. `runMigrations()` applies pending migrations in one
transaction and holds an advisory lock, so several instances can start at the same time. See
[CONTRIBUTING.md](../CONTRIBUTING.md#changing-the-database-schema) for the workflow.

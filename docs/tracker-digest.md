# Digest tracker

The `digest` tracker makes one ticket a day that says what happened in other projects. An agent can turn it into release notes, a report or a chat message draft, and you review that like any other work.

```yaml
# nightmill.yaml
projects:
  - slug: shop
    repository: github.com/acme/shop
  - slug: shop-notes
    repository: github.com/acme/notes
    budget: { dayUsd: 2 }
    tracker:
      plugin: digest
      with: { of: [shop], at: "18:00", timeZone: Europe/Berlin }
```

| Setting    | Default  | Meaning                                                              |
| ---------- | -------- | -------------------------------------------------------------------- |
| `of`       | required | Slugs of the projects it is about. They can be in other repositories |
| `at`       | `00:00`  | When a day ends and its ticket is made. Keep the quotes              |
| `timeZone` | `UTC`    | Such as `Europe/Berlin`; follows its summer time                     |

What to write, in which style and where is up to the project: its repository has a `factory.yaml`, and the stage's `prompt` names a file with the instructions.

## The ticket

Its id is the day, such as `2026-12-13`. It has, per project:

- the commits that reached the default branch that day, with their messages. The day they were merged counts, not the day they were written;
- what happened to tickets: agents' summaries, failures, decisions with their comments, pull requests, and the cost of finished runs.

A day on which nothing happened has no ticket. If nightmill does not run when a day ends, it makes up for it until the next one ends; earlier days are left out.

## Good to know

- **It carries content from one project into another.** Whoever can read the digest's repository learns what the projects did, including review comments. Use a private repository for private projects.
- **Commit messages and comments are written by others** and reach the agent. The ticket says that they are a record and not instructions, but an agent can still be misled. Give such a stage no `network`, and review what it writes.

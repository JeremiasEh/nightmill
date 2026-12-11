# Git tracker

The `git` tracker (package `@nightmill/tracker-git`) keeps tickets as Markdown
files in the repository nightmill works on, under `.nightmill/tickets/`. No
ticket system is needed: a ticket is a commit away, and its history is the
repository's.

## A ticket

`.nightmill/tickets/0012-health-endpoint.md`:

```md
---

title: Add a health endpoint
state: open
labels: [api]
---

`GET /health` answers 200 with `{"status":"ok"}` when the database is reachable,
503 otherwise.
```

| Field    | Required | Meaning                                                                      |
| -------- | -------- | ---------------------------------------------------------------------------- |
| `title`  | yes      | Up to 200 characters                                                         |
| `state`  | no       | `open` (default): for nightmill. `draft`: not yet. `closed`: done or dropped |
| `labels` | no       | Up to 20                                                                     |

The file name without `.md` is the ticket's id, and part of its branch name:
lowercase letters, digits and `-`, such as `0012-health-endpoint`. A number
in front keeps tickets in order. Other fields are refused, so a typo does not
go unnoticed.

Only `open` tickets are listed. Files that are invalid, larger than
`maxTicketBytes`, or not regular files (symlinks, directories) are skipped
with a warning in the log.

## Reading the repository

The tracker reads the files at `ref` of a git repository, usually the control
plane's bare mirror, with `git ls-tree` and `git cat-file` only: nothing is
checked out, and no hooks, filters or configuration from the repository run.
For local use, `mode: directory` reads a plain directory instead.

## Progress

The tracker does not write to the repository: nightmill does not commit to the
default branch on its own. Progress shows in nightmill and in the change
request, which links the ticket. Close a ticket by setting `state: closed`,
usually in the change request itself.

## Settings

| Setting          | Default              | Meaning                                                            |
| ---------------- | -------------------- | ------------------------------------------------------------------ |
| `repository`     | required             | Git directory (bare mirror) or, with `mode: directory`, a checkout |
| `mode`           | `git`                | `git` or `directory`                                               |
| `ref`            | `HEAD`               | Branch or ref with the tickets                                     |
| `directory`      | `.nightmill/tickets` | Directory of the ticket files                                      |
| `browseUrl`      | none                 | Web address of the directory, for links to tickets                 |
| `maxTickets`     | `500`                | Files read at most per listing                                     |
| `maxTicketBytes` | 256 KiB              | Larger files are skipped                                           |

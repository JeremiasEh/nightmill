---
title: Show how long each run took
labels: [cli]
state: closed
---

`nightmill show <ticket>` lists a ticket's runs with their tokens and cost, but not how long they
took. Add a `TIME` column after `STATUS`:

- For a finished run, the time from `started_at` to `finished_at`.
- For a run still going, the time since `started_at`.
- `-` for a run that has not started.

Write it short: `45s`, `4m 05s`, `1h 02m`.

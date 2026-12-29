# GitHub Issues as tickets

With the `github` tracker, an issue becomes a ticket when you give it a label. It is part of `@nightmill/scm-github` and uses the same [GitHub App](scm-github.md#the-github-app) as the pull requests.

```yaml
# settings: nightmill config apply, or nightmill.yaml as code
projects:
  - slug: shop
    repository: github.com/acme/shop
    tracker:
      plugin: github
      with: { label: nightmill } # the default
```

1. Give the GitHub App the permission **Issues: read & write**, and accept it in the installation. Projects that do not use issues do not need it.
2. Create the label in the repository.
3. Set it on an issue. Within a minute, nightmill starts working.

A project has one tracker: its tickets come from issues, from [files in the repository](tracker-git.md), from [Jira](tracker-jira.md), from [Linear](tracker-linear.md), or from [GitLab's issues](scm-gitlab.md#issues-as-tickets).

## What happens

- The ticket is called `issue-42`, and its branch `nightmill/issue-42`.
- The agent gets the issue's title and text. It does not get the comments; add what matters to the text.
- nightmill keeps **one comment** on the issue up to date: working on it, waiting for you, done, with a link to the ticket in nightmill (from `http.publicUrl`). GitHub's issues have no status between open and closed; the pull request's `Closes #42` closes the issue when it is merged.
- The pull request says `Closes #42`, so merging it into the default branch closes the issue.
- Removing the label or closing the issue keeps the next run from starting, but stops no run that is going on. For that, cancel the ticket in nightmill.
- An issue is worked on once. If you reopen it, open a new one for what is left, or request changes in the pull request while it is open.

## Whose issues count

An issue's text tells an agent what to do, and on a public repository anyone can write one. So nightmill takes an issue only if:

- **someone with write access set the label.** An issue template can set labels in the name of whoever opens the issue; that does not count. Neither does a label set by a bot.
- **nobody else has changed the title or text since.** If they have, nightmill waits until someone with write access sets the label again, having read the new text. This is checked again right before each run.

So **read the whole issue before you set the label**: with it, you make its text an instruction. HTML comments do not show on GitHub, so nightmill removes them before the agent sees the text. Links and images are passed on as text.

If an issue is not taken, the server's log says why.

## Settings

| Setting | Default     | Meaning                                 |
| ------- | ----------- | --------------------------------------- |
| `label` | `nightmill` | Open issues with this label are tickets |

nightmill fills in the rest from `scm.github` and the project. At most 500 open issues with the label are read, the oldest first.

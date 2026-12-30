# GitLab

The `gitlab` plugin (package `@nightmill/scm-gitlab`) makes GitLab the SCM host of a project: gitlab.com or a self-managed instance. nightmill fetches and pushes through it, opens merge requests, reads their approvals and comments, reads and reports checks, and merges when it may. Its issues can be the project's [tickets](#issues-as-tickets).

```yaml
# settings: nightmill config apply, or nightmill.yaml as code
scm:
  gitlab:
    url: https://gitlab.com # the default; or your instance, with https

projects:
  - slug: shop
    repository: gitlab.com/acme/web/shop # subgroups are fine
    scm: gitlab # needed only if there is more than one host under `scm`
```

## The token

nightmill uses one access token, stored as the plugin secret `token`: the file `gitlab_token` in the [deployment](deployment.md), or entered under **Settings → Setup checklist → Your code → GitLab**, which stores it [in nightmill](deployment.md#secrets-stored-in-nightmill) and sets `scm.gitlab` in the stored settings.

Best is a **project access token** (or a group access token for several projects): its user is a bot that belongs to that project only. Give it the role **Developer**, and the scopes **api** and **write_repository**. With those, nightmill can also start [pipelines](factory-yaml.md#deploying-with-your-cicd) on the ticket's branches; to start one on a protected branch, such as for a release, the role has to be allowed to merge into it. Where those tokens are not available, use a personal access token of an account made for nightmill, with the same scopes and role; it can do whatever that account can.

- Developer may push branches and open merge requests. Whether it may merge into the default branch is up to its protection: with **Allowed to merge: Maintainers**, nightmill never merges there, and a person does.
- Protect the default branch so that nobody, nightmill included, pushes to it directly. nightmill pushes only `nightmill/…` branches anyway.

### What runs in CI

On GitHub, nightmill's tokens cannot change workflows. GitLab has no such setting for tokens: a run's branch could change `.gitlab-ci.yml`, and its pipeline would run that. Such a change counts as [high risk](factory-yaml.md#risk), so it is never merged without a person; but its pipeline still runs. So:

- Keep CI secrets in **protected** variables: they reach only pipelines of protected branches, not those of `nightmill/…`.
- If even that is too much, take the CI configuration from another project (**Settings → CI/CD → General pipelines → CI/CD configuration file**, such as `.gitlab-ci.yml@acme/ci-config`), which branches cannot change.

## Merge requests

- A run's merge request comes from a branch in the project itself; merge requests from forks are never taken as nightmill's.
- Drafts get the prefix `Draft:`.
- **Reviews:** GitLab has no reviews like GitHub's, so nightmill reads the merge request's notes. **Approve** counts as an approval, **Request changes** (when submitting a review) as changes requested, and every comment as a review that only comments; a diff comment keeps its file and line. Revoking an approval withdraws it. Each counts for the commit the merge request had when it was made, so as on GitHub only those on nightmill's latest commit decide. Only people with at least the role Developer count, unless the gate names [approvers](factory-yaml.md).
- **Merging:** nightmill merges only the commit it checked, and only when GitLab says the merge request can be merged: its pipeline, approval rules and discussions as the project requires them. Whether it becomes a merge commit or a fast-forward is the project's **merge method**; `method: squash` asks GitLab to squash, if the project allows it.
- **Checks** are the commit's statuses: the pipeline's jobs, without manual ones and those allowed to fail, and other services' statuses. nightmill's own checks appear there too.

## Issues as tickets

With the `gitlab` tracker, an open issue with a label is a ticket; it uses the same token. In the web interface, choose **GitLab issues** where tickets come from, when you add a project or change one.

```yaml
projects:
  - slug: shop
    repository: gitlab.com/acme/web/shop
    tracker:
      plugin: gitlab
      with: { label: nightmill } # the default
```

It works like [GitHub's issues](tracker-github.md): the ticket is called `issue-42`, the agent gets the title and description without HTML comments, nightmill keeps one comment up to date with a link to the ticket in nightmill, and the merge request says `Closes #42`.

An issue's text tells an agent what to do, and on a public project anyone can write one. So nightmill takes an issue only if **someone with at least the role Developer set the label** (an issue opened with the label counts as labelled by whoever opened it), and only while **nobody else has changed the title or description since**. If someone has, set the label again once you have read the new text. If an issue is not taken, the server's log says why.

## Webhooks

Without webhooks, nightmill asks GitLab every minute what changed. With one, GitLab tells it, and nightmill looks at the project a few seconds later, asking on its own only every ten minutes. GitLab must be able to reach nightmill's `publicUrl`.

1. In the project (or group, with Premium), **Settings → Webhooks → Add new webhook**: the URL `https://<publicUrl>/api/v1/hooks/gitlab`, a **secret token** (a long random value, such as from `openssl rand -hex 32`), and the triggers **Push events**, **Comments**, **Issues events**, **Merge request events**, **Pipeline events** and **Job events**.
2. Store the same secret as the file `gitlab_webhook_secret` in the [deployment](deployment.md).

nightmill compares each delivery's `X-Gitlab-Token` with the secret and refuses those without it (401). A delivery only makes nightmill look sooner; what it does next, it reads from GitLab itself.
